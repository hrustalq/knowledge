import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { deflateSync, zipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import type { SkillFileDescriptor, SkillPackageErrorCode } from '@knowledge/contracts/ai/skills';
import {
  decodeSkillZip,
  SKILL_ZIP_MAX_ARCHIVE_BYTES,
  type SkillZipPackage,
  type SkillZipResult,
} from '../src/skill-packages/skill-zip.js';
import {
  SKILL_TREE_MAX_FILE_BYTES,
  SKILL_TREE_MAX_FILES,
  SKILL_TREE_MAX_PATH_DEPTH,
  SKILL_TREE_MAX_PATH_LENGTH,
  SKILL_TREE_MAX_TOTAL_BYTES,
} from '../src/skill-packages/skill-tree.js';

/**
 * Records the `maxOutputLength` each inflate call received while delegating
 * to Node's real `inflateRawSync`, so the spec proves the output ceiling is
 * passed inside the inflater rather than only checked after expansion.
 */
const inflateLimits = vi.hoisted(() => [] as Array<number | undefined>);

vi.mock('node:zlib', async () => {
  const actual = await vi.importActual<typeof import('node:zlib')>('node:zlib');
  return {
    ...actual,
    crc32: actual.crc32,
    inflateRawSync: (buffer: Uint8Array, options?: { maxOutputLength?: number }) => {
      inflateLimits.push(options?.maxOutputLength);
      return actual.inflateRawSync(buffer, options);
    },
  };
});

/**
 * Acceptance spec for the bounded ZIP-to-skill-package adapter (#1907,
 * milestone 17 "Install and reuse Agent Skills across Knowledge agents",
 * Phase 2 "Source adapters").
 *
 * Every archive is built in memory by the small raw writer below (local
 * header + central directory + EOCD) so each case controls entry names,
 * methods, flags, external attributes, duplicates and local-header fields
 * exactly. No fixture archive is written to disk. The valid layouts are
 * checked against the shared release-notes fixture and its pinned tree
 * digests; every refusal is pinned to its code and stable reason.
 */

const FIXTURE_ROOT = join(import.meta.dirname, 'fixtures', 'skills', 'release-notes');
const FIXTURE_PACKAGE = 'release-notes';

/** Pinned tree digests of the shared release-notes fixture (see test/skill-tree.spec.ts). */
const V1_DIGEST = '99af8ad1871e4568eab1405d0e5ebefffa865ed4d872f3bd756b6d03988bc2c5';
const V2_DIGEST = '8e29112139ba0043b8ffcd9cb5aa894c4088b479a8b56f04fd8c1f4a796c9d2d';

interface ExpectedFixture {
  name: string;
  versions: Record<'v1' | 'v2', { files: SkillFileDescriptor[] }>;
}

const expected = JSON.parse(readFileSync(join(FIXTURE_ROOT, 'expected.json'), 'utf8')) as ExpectedFixture;

const encoder = new TextEncoder();

/** UTF-8 bytes of a literal. */
function utf8(value: string): Uint8Array {
  return encoder.encode(value);
}

/** Concatenates byte arrays in order. */
function concat(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const output = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

/** One entry the raw ZIP writer emits; every field defaults to a plain deflated or stored regular file. */
interface ZipEntrySpec {
  name?: string;
  nameBytes?: Uint8Array;
  data?: Uint8Array;
  /** Compression method written to both headers; 0 stored, 8 deflate, anything else passed through raw. */
  method?: number;
  flags?: number;
  /** Unix mode written into the high 16 bits of externalFileAttributes (default regular 0o100644). */
  mode?: number;
  /** Full externalFileAttributes override (takes precedence over `mode`). */
  externalAttrs?: number;
  /** Declared uncompressed size in both headers (defaults to `data.length`). */
  declaredUncompressedSize?: number;
  /** Declared compressed size in both headers (defaults to the compressed payload length). */
  declaredCompressedSize?: number;
  /** Local-header-only overrides used to build inconsistent-header cases. */
  localName?: string;
  localFlags?: number;
  localMethod?: number;
  localCrc32?: number;
  localCompressedSize?: number;
  localUncompressedSize?: number;
  localExtra?: Uint8Array;
  centralExtra?: Uint8Array;
  /** Central-directory CRC-32 override (defaults to the real CRC-32 of `data`). */
  crc32?: number;
  /**
   * Data-descriptor override for a bit-3 entry. Defaults to the signed form
   * with the entry's real CRC and sizes; `false` omits the descriptor.
   */
  descriptor?: false | { crc32?: number; compressedSize?: number; uncompressedSize?: number; signed?: boolean };
  /** Pre-compressed payload override. */
  payload?: Uint8Array;
}

interface BuildZipOptions {
  totalEntries?: number;
  centralSize?: number;
  centralOffset?: number;
}

/**
 * Writes a raw little-endian ZIP archive in memory: a local file header,
 * payload and (when bit 3 is set) data descriptor per entry, a central
 * directory record per entry, then the End Of Central Directory record. Both
 * headers carry the real CRC-32 of the entry's data unless overridden, and
 * `local*` / `descriptor` overrides let a case make a header or descriptor
 * disagree with the central record.
 */
function buildZip(specs: readonly ZipEntrySpec[], options: BuildZipOptions = {}): Uint8Array {
  const locals: Uint8Array[] = [];
  const records: Array<{
    nameBytes: Uint8Array;
    flags: number;
    method: number;
    crc: number;
    compressedSize: number;
    uncompressedSize: number;
    localOffset: number;
    externalAttrs: number;
    centralExtra: Uint8Array;
  }> = [];
  let offset = 0;

  for (const spec of specs) {
    const nameBytes = spec.nameBytes ?? utf8(spec.name ?? '');
    const data = spec.data ?? new Uint8Array(0);
    const method = spec.method ?? 0;
    const payload = spec.payload ?? (method === 8 ? deflateSync(data) : data);
    const flags = spec.flags ?? 0;
    const entryCrc = spec.crc32 ?? crc32(data);
    const uncompressedSize = spec.declaredUncompressedSize ?? data.length;
    const compressedSize = spec.declaredCompressedSize ?? payload.length;

    const localNameBytes = spec.localName === undefined ? nameBytes : utf8(spec.localName);
    const localFlags = spec.localFlags ?? flags;
    const localMethod = spec.localMethod ?? method;
    const localCrc = spec.localCrc32 ?? ((flags & 0x0008) !== 0 ? 0 : entryCrc);
    const localCompressedSize = spec.localCompressedSize ?? compressedSize;
    const localUncompressedSize = spec.localUncompressedSize ?? uncompressedSize;
    const localExtra = spec.localExtra ?? new Uint8Array(0);
    const centralExtra = spec.centralExtra ?? new Uint8Array(0);

    let descriptor: Uint8Array | undefined;
    if ((flags & 0x0008) !== 0 && spec.descriptor !== false) {
      const descriptorSpec = spec.descriptor ?? {};
      const signed = descriptorSpec.signed ?? true;
      descriptor = new Uint8Array(signed ? 16 : 12);
      const dv = new DataView(descriptor.buffer);
      if (signed) dv.setUint32(0, 0x08074b50, true);
      const base = signed ? 4 : 0;
      dv.setUint32(base, descriptorSpec.crc32 ?? entryCrc, true);
      dv.setUint32(base + 4, descriptorSpec.compressedSize ?? compressedSize, true);
      dv.setUint32(base + 8, descriptorSpec.uncompressedSize ?? uncompressedSize, true);
    }

    let mode = spec.mode;
    if (mode === undefined) {
      if (spec.name !== undefined && spec.name.endsWith('/')) mode = 0o040755;
      else mode = 0o100644;
    }
    let externalAttrs = spec.externalAttrs;
    if (externalAttrs === undefined) externalAttrs = (mode << 16) >>> 0;

    const header = new Uint8Array(30);
    const hv = new DataView(header.buffer);
    hv.setUint32(0, 0x04034b50, true);
    hv.setUint16(4, 20, true);
    hv.setUint16(6, localFlags, true);
    hv.setUint16(8, localMethod, true);
    hv.setUint16(12, 0, true);
    hv.setUint32(14, localCrc, true);
    hv.setUint32(18, localCompressedSize, true);
    hv.setUint32(22, localUncompressedSize, true);
    hv.setUint16(26, localNameBytes.length, true);
    hv.setUint16(28, localExtra.length, true);

    const localOffset = offset;
    locals.push(header, localNameBytes, localExtra, payload);
    offset += header.length + localNameBytes.length + localExtra.length + payload.length;
    if (descriptor !== undefined) {
      locals.push(descriptor);
      offset += descriptor.length;
    }
    records.push({
      nameBytes,
      flags,
      method,
      crc: entryCrc,
      compressedSize,
      uncompressedSize,
      localOffset,
      externalAttrs,
      centralExtra,
    });
  }

  const centralOffset = offset;
  const centrals: Uint8Array[] = [];
  for (const record of records) {
    const header = new Uint8Array(46);
    const cv = new DataView(header.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, (3 << 8) | 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, record.flags, true);
    cv.setUint16(10, record.method, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, record.crc, true);
    cv.setUint32(20, record.compressedSize, true);
    cv.setUint32(24, record.uncompressedSize, true);
    cv.setUint16(28, record.nameBytes.length, true);
    cv.setUint16(30, record.centralExtra.length, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, record.externalAttrs, true);
    cv.setUint32(42, record.localOffset, true);
    centrals.push(header, record.nameBytes, record.centralExtra);
    offset += header.length + record.nameBytes.length + record.centralExtra.length;
  }

  const centralSize = offset - centralOffset;
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, records.length, true);
  ev.setUint16(10, options.totalEntries ?? records.length, true);
  ev.setUint32(12, options.centralSize ?? centralSize, true);
  ev.setUint32(16, options.centralOffset ?? centralOffset, true);
  ev.setUint16(20, 0, true);

  return concat([...locals, ...centrals, eocd]);
}

/** Copies the archive and lets the callback patch its bytes in place. */
function patched(archive: Uint8Array, mutate: (view: DataView) => void): Uint8Array {
  const copy = archive.slice();
  mutate(new DataView(copy.buffer, copy.byteOffset, copy.byteLength));
  return copy;
}

/** One regular deflated file with a name and bytes, overridable per case. */
function fileSpec(name: string, data: Uint8Array = utf8('x'), extra: Partial<ZipEntrySpec> = {}): ZipEntrySpec {
  return { name, data, method: 8, ...extra };
}

/** A minimal valid SKILL.md declaring `name`. */
function minimalSkillMd(name = 'sample-skill'): Uint8Array {
  return utf8(`---\nname: ${name}\ndescription: Sample package used by the ZIP adapter spec.\n---\n# Sample\n`);
}

/** A root-level layout A archive with one valid SKILL.md plus `extra`. */
function rootArchive(extra: readonly ZipEntrySpec[] = []): Uint8Array {
  return buildZip([fileSpec('SKILL.md', minimalSkillMd()), ...extra]);
}

/** The shared release-notes fixture files as ZIP specs, optionally under an enclosing folder. */
function fixtureSpecs(version: 'v1' | 'v2', prefix: string, method: 0 | 8): ZipEntrySpec[] {
  const root = join(FIXTURE_ROOT, version, FIXTURE_PACKAGE);
  return expected.versions[version].files.map((file) => {
    const absolute = join(root, file.path);
    const stat = statSync(absolute);
    return {
      name: `${prefix}${file.path}`,
      data: readFileSync(absolute),
      method,
      mode: (stat.mode & 0o777) | 0o100000,
    };
  });
}

/** expected.json's descriptors in the manifest's own UTF-8 byte order. */
function sortedExpected(version: 'v1' | 'v2'): SkillFileDescriptor[] {
  return [...expected.versions[version].files].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
}

/** Returns the accepted package or fails the case with the refusal. */
function expectOk(result: SkillZipResult): SkillZipPackage {
  if (!result.ok) throw new Error(`expected an accepted package, got ${result.code} / ${result.reason}`);
  return result.package;
}

/** Asserts one refusal: exact code, a non-empty reason, and the exact or matched reason when given. */
function expectRefusal(result: SkillZipResult, code: SkillPackageErrorCode, reason?: string | RegExp): void {
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.code).toBe(code);
  expect(result.reason.length).toBeGreaterThan(0);
  if (typeof reason === 'string') expect(result.reason).toBe(reason);
  else if (reason !== undefined) expect(result.reason).toMatch(reason);
}

/** The manifest descriptor for `path`, failing when it is absent. */
function descriptorOf(pkg: SkillZipPackage, path: string): SkillFileDescriptor {
  const found = pkg.manifest.files.find((file) => file.path === path);
  if (found === undefined) throw new Error(`no manifest descriptor for ${path}`);
  return found;
}

describe('central limits', () => {
  it('pins the archive cap at 24 MiB', () => {
    expect(SKILL_ZIP_MAX_ARCHIVE_BYTES).toBe(25_165_824);
    expect(SKILL_ZIP_MAX_ARCHIVE_BYTES).toBe(24 * 1024 * 1024);
  });
});

describe('shared release-notes fixture — valid layouts', () => {
  it('accepts layout A (SKILL.md at the archive root) and reproduces expected.json v1 and its digest', () => {
    const archive = buildZip(fixtureSpecs('v1', '', 8));
    const pkg = expectOk(decodeSkillZip(archive));

    expect(pkg.folderName).toBeNull();
    expect(pkg.rootName).toBe('release-notes');
    expect(pkg.skill.virtualRoot).toBe('release-notes');
    expect(pkg.skill.folderName).toBeNull();
    expect(pkg.skill.metadata.name).toBe('release-notes');
    expect(pkg.skill.warnings.map((warning) => warning.code)).toEqual(['experimental-allowed-tools']);
    expect(pkg.manifest.files).toHaveLength(7);
    expect(pkg.manifest.files).toEqual(sortedExpected('v1'));
    expect(pkg.manifest.digest).toBe(V1_DIGEST);
    expect(pkg.entries).toHaveLength(7);
    expect(pkg.entries.every((entry) => entry.type === 'file')).toBe(true);
    expect(pkg.entries.map((entry) => entry.path).sort()).toEqual(expected.versions.v1.files.map((file) => file.path).sort());

    // Binary asset bytes round-trip exactly.
    const badge = pkg.entries.find((entry) => entry.path === 'assets/badge.png');
    if (badge === undefined || badge.bytes === undefined) throw new Error('assets/badge.png entry is missing');
    const fixtureBadge = readFileSync(join(FIXTURE_ROOT, 'v1', FIXTURE_PACKAGE, 'assets', 'badge.png'));
    expect(Buffer.from(badge.bytes).equals(fixtureBadge)).toBe(true);
    expect(descriptorOf(pkg, 'assets/badge.png').sha256).toBe(createHash('sha256').update(fixtureBadge).digest('hex'));
    expect(descriptorOf(pkg, 'scripts/format.py').executable).toBe(true);
    expect(descriptorOf(pkg, 'LICENSE').executable).toBe(false);
  });

  it('accepts layout B (one enclosing folder, stored entries) and strips the folder from every path', () => {
    const archive = buildZip(fixtureSpecs('v1', `${FIXTURE_PACKAGE}/`, 0));
    const pkg = expectOk(decodeSkillZip(archive));

    expect(pkg.folderName).toBe(FIXTURE_PACKAGE);
    expect(pkg.rootName).toBe('release-notes');
    expect(pkg.skill.folderName).toBe(FIXTURE_PACKAGE);
    expect(pkg.skill.virtualRoot).toBe('release-notes');
    expect(pkg.skill.warnings.map((warning) => warning.code)).toEqual(['experimental-allowed-tools']);
    expect(pkg.manifest.files).toHaveLength(7);
    expect(pkg.manifest.files).toEqual(sortedExpected('v1'));
    expect(pkg.manifest.digest).toBe(V1_DIGEST);
    expect(pkg.entries.map((entry) => entry.path)).not.toContain(`${FIXTURE_PACKAGE}/SKILL.md`);

    const badge = pkg.entries.find((entry) => entry.path === 'assets/badge.png');
    if (badge === undefined || badge.bytes === undefined) throw new Error('assets/badge.png entry is missing');
    const fixtureBadge = readFileSync(join(FIXTURE_ROOT, 'v1', FIXTURE_PACKAGE, 'assets', 'badge.png'));
    expect(Buffer.from(badge.bytes).equals(fixtureBadge)).toBe(true);
  });

  it('warns folder-name-mismatch when the enclosing folder differs from the declared name, keeping both', () => {
    const archive = buildZip(fixtureSpecs('v1', 'release-notes-upload/', 8));
    const pkg = expectOk(decodeSkillZip(archive));

    expect(pkg.folderName).toBe('release-notes-upload');
    expect(pkg.rootName).toBe('release-notes');
    expect(pkg.skill.folderName).toBe('release-notes-upload');
    expect(pkg.skill.virtualRoot).toBe('release-notes');
    expect(pkg.manifest.files).toEqual(sortedExpected('v1'));
    expect(pkg.manifest.digest).toBe(V1_DIGEST);
    expect(pkg.skill.warnings.map((warning) => warning.code)).toEqual([
      'folder-name-mismatch',
      'experimental-allowed-tools',
    ]);
    expect(pkg.skill.warnings[0]?.message).toContain('release-notes-upload');
    expect(pkg.skill.warnings[0]?.message).toContain('release-notes');
  });

  it('derives the v2 digest when only the script bytes differ', () => {
    const pkg = expectOk(decodeSkillZip(buildZip(fixtureSpecs('v2', '', 8))));
    expect(pkg.manifest.files).toHaveLength(7);
    expect(pkg.manifest.files).toEqual(sortedExpected('v2'));
    expect(pkg.manifest.digest).toBe(V2_DIGEST);
    expect(pkg.manifest.digest).not.toBe(V1_DIGEST);
    expect(descriptorOf(pkg, 'scripts/format.py').size).toBe(1130);
  });
});

describe('executable bit and directory entries', () => {
  it('marks 0o100755 executable, 0o100644 not executable and a Windows mode 0 file accepted non-executable', () => {
    const executable = expectOk(
      decodeSkillZip(rootArchive([fileSpec('scripts/run.py', utf8('print(1)\n'), { mode: 0o100755 })])),
    );
    expect(descriptorOf(executable, 'scripts/run.py').executable).toBe(true);
    expect(executable.entries.find((entry) => entry.path === 'scripts/run.py')?.executable).toBe(true);

    const plain = expectOk(
      decodeSkillZip(rootArchive([fileSpec('scripts/run.py', utf8('print(1)\n'), { mode: 0o100644 })])),
    );
    expect(descriptorOf(plain, 'scripts/run.py').executable).toBe(false);

    const windows = expectOk(decodeSkillZip(rootArchive([fileSpec('scripts/run.py', utf8('print(1)\n'), { mode: 0 })])));
    expect(descriptorOf(windows, 'scripts/run.py').executable).toBe(false);
    expect(descriptorOf(windows, 'scripts/run.py').size).toBe(9);
  });

  it('skips directory entries however they are marked and never emits them', () => {
    const archive = buildZip([
      fileSpec('SKILL.md', minimalSkillMd()),
      { name: 'references/', method: 0, mode: 0o040755 },
      fileSpec('references/guide.md', utf8('guide')),
      { name: 'empty-dir', method: 0, mode: 0o040000 },
      { name: 'windows-dir/', method: 0, mode: 0 },
    ]);
    const pkg = expectOk(decodeSkillZip(archive));
    expect(pkg.manifest.files.map((file) => file.path)).toEqual(['SKILL.md', 'references/guide.md']);
    expect(pkg.entries.map((entry) => entry.path)).toEqual(['SKILL.md', 'references/guide.md']);
  });

  it('skips a trailing-slash entry as a directory even when its mode says regular file', () => {
    const archive = rootArchive([fileSpec('references/not-a-dir/', utf8('x'), { mode: 0o100644 })]);
    const pkg = expectOk(decodeSkillZip(archive));
    expect(pkg.manifest.files.map((file) => file.path)).toEqual(['SKILL.md']);
    expect(pkg.entries.map((entry) => entry.path)).toEqual(['SKILL.md']);
  });
});

describe('archive structure refusals', () => {
  it('refuses empty input and garbage bytes as invalid-manifest archive-malformed', () => {
    expectRefusal(decodeSkillZip(new Uint8Array(0)), 'invalid-manifest', 'archive-malformed');
    expectRefusal(
      decodeSkillZip(utf8('this is definitely not a ZIP archive, it is just plain text bytes')),
      'invalid-manifest',
      'archive-malformed',
    );
  });

  it('refuses a truncated archive and a bad EOCD as invalid-manifest archive-malformed', () => {
    const valid = rootArchive();
    expectRefusal(decodeSkillZip(valid.slice(0, valid.length - 5)), 'invalid-manifest', 'archive-malformed');
    expectRefusal(decodeSkillZip(valid.slice(0, 40)), 'invalid-manifest', 'archive-malformed');

    const badComment = patched(valid, (view) => {
      view.setUint16(valid.length - 2, 1, true);
    });
    expectRefusal(decodeSkillZip(badComment), 'invalid-manifest', 'archive-malformed');
  });

  it('refuses a ZIP64 locator and ZIP64 sentinel fields as archive-zip64-unsupported', () => {
    const valid = rootArchive();
    const eocdStart = valid.length - 22;
    const locator = new Uint8Array(20);
    const lv = new DataView(locator.buffer);
    lv.setUint32(0, 0x07064b50, true);
    const withLocator = concat([valid.subarray(0, eocdStart), locator, valid.subarray(eocdStart)]);
    expectRefusal(decodeSkillZip(withLocator), 'invalid-manifest', 'archive-zip64-unsupported');

    const sentinelEntries = buildZip([fileSpec('SKILL.md', minimalSkillMd())], { totalEntries: 0xffff });
    expectRefusal(decodeSkillZip(sentinelEntries), 'invalid-manifest', 'archive-zip64-unsupported');

    const sentinelCentralSize = buildZip([fileSpec('SKILL.md', minimalSkillMd())], { centralSize: 0xffffffff });
    expectRefusal(decodeSkillZip(sentinelCentralSize), 'invalid-manifest', 'archive-zip64-unsupported');

    const sentinelCentralOffset = buildZip([fileSpec('SKILL.md', minimalSkillMd())], { centralOffset: 0xffffffff });
    expectRefusal(decodeSkillZip(sentinelCentralOffset), 'invalid-manifest', 'archive-zip64-unsupported');
  });

  it('refuses a ZIP64 extra field in the central directory or the local header as archive-zip64-unsupported', () => {
    const zip64Extra = new Uint8Array([0x01, 0x00, 0x08, 0x00, 0, 0, 0, 0, 0, 0, 0, 0]);
    const centralExtra = rootArchive([fileSpec('references/a.md', utf8('x'), { centralExtra: zip64Extra })]);
    expectRefusal(decodeSkillZip(centralExtra), 'invalid-manifest', 'archive-zip64-unsupported');

    const localExtra = rootArchive([fileSpec('references/a.md', utf8('x'), { localExtra: zip64Extra })]);
    expectRefusal(decodeSkillZip(localExtra), 'invalid-manifest', 'archive-zip64-unsupported');
  });

  it('refuses central-directory offsets or sizes outside the archive as archive-malformed', () => {
    const outsideOffset = buildZip([fileSpec('SKILL.md', minimalSkillMd())], { centralOffset: 0x7fffffff });
    expectRefusal(decodeSkillZip(outsideOffset), 'invalid-manifest', 'archive-malformed');

    const oversizedDirectory = buildZip([fileSpec('SKILL.md', minimalSkillMd())], { centralSize: 0x7fffffff });
    expectRefusal(decodeSkillZip(oversizedDirectory), 'invalid-manifest', 'archive-malformed');

    const wrongEntryCount = buildZip([fileSpec('SKILL.md', minimalSkillMd())], { totalEntries: 2 });
    expectRefusal(decodeSkillZip(wrongEntryCount), 'invalid-manifest', 'archive-malformed');
  });
});

describe('root resolution', () => {
  it('refuses two top-level candidate directories as duplicate-skill-md', () => {
    const result = decodeSkillZip(
      buildZip([
        fileSpec('A/SKILL.md', minimalSkillMd('alpha')),
        fileSpec('A/notes.md'),
        fileSpec('B/SKILL.md', minimalSkillMd('beta')),
      ]),
    );
    expectRefusal(result, 'duplicate-skill-md', 'skill-md-duplicate:B/SKILL.md');
  });

  it('refuses a root SKILL.md plus a one-level nested one as duplicate-skill-md', () => {
    const result = decodeSkillZip(
      rootArchive([fileSpec('A/SKILL.md', minimalSkillMd('alpha')), fileSpec('A/notes.md')]),
    );
    expectRefusal(result, 'duplicate-skill-md', 'skill-md-duplicate:A/SKILL.md');
  });

  it('refuses a root SKILL.md plus a deeper nested one through validateSkillTree', () => {
    const result = decodeSkillZip(rootArchive([fileSpec('a/b/SKILL.md', minimalSkillMd('deep'))]));
    expectRefusal(result, 'duplicate-skill-md', 'skill-md-duplicate:a/b/SKILL.md');
  });

  it('refuses SKILL.md only at depth three or deeper as missing-skill-md', () => {
    expectRefusal(decodeSkillZip(buildZip([fileSpec('a/b/SKILL.md', minimalSkillMd())])), 'missing-skill-md', 'skill-md-missing');
    expectRefusal(decodeSkillZip(buildZip([fileSpec('references/a.md')])), 'missing-skill-md', 'skill-md-missing');
    expectRefusal(decodeSkillZip(buildZip([])), 'missing-skill-md', 'skill-md-missing');
  });

  it('refuses a layout-B candidate whose directory does not hold every file or directory as ambiguous-root', () => {
    const siblingFile = buildZip([fileSpec('release-notes/SKILL.md', minimalSkillMd('release-notes')), fileSpec('notes.md')]);
    expectRefusal(decodeSkillZip(siblingFile), 'invalid-manifest', 'ambiguous-root');

    const otherDirFile = buildZip([
      fileSpec('release-notes/SKILL.md', minimalSkillMd('release-notes')),
      fileSpec('other/notes.md'),
    ]);
    expectRefusal(decodeSkillZip(otherDirFile), 'invalid-manifest', 'ambiguous-root');

    const siblingDirectory = buildZip([
      fileSpec('release-notes/SKILL.md', minimalSkillMd('release-notes')),
      { name: 'other/', method: 0, mode: 0o040755 },
    ]);
    expectRefusal(decodeSkillZip(siblingDirectory), 'invalid-manifest', 'ambiguous-root');
  });

  it('accepts layout B with explicit directory entries inside the enclosing folder', () => {
    const archive = buildZip([
      { name: 'release-notes/', method: 0, mode: 0o040755 },
      fileSpec('release-notes/SKILL.md', minimalSkillMd('release-notes')),
      { name: 'release-notes/scripts/', method: 0, mode: 0o040755 },
      fileSpec('release-notes/scripts/run.py', utf8('print(1)\n'), { mode: 0o100755 }),
    ]);
    const pkg = expectOk(decodeSkillZip(archive));
    expect(pkg.folderName).toBe('release-notes');
    expect(pkg.rootName).toBe('release-notes');
    expect(pkg.manifest.files.map((file) => file.path)).toEqual(['SKILL.md', 'scripts/run.py']);
    expect(descriptorOf(pkg, 'scripts/run.py').executable).toBe(true);
  });
});

describe('entry paths and duplicates', () => {
  it('refuses duplicate entry names before any map can collapse them, stored or deflated', () => {
    const bothDeflated = decodeSkillZip(
      rootArchive([fileSpec('references/a.md', utf8('one')), fileSpec('references/a.md', utf8('two'))]),
    );
    expectRefusal(bothDeflated, 'duplicate-path', 'duplicate-path:references/a.md');

    const mixed = decodeSkillZip(
      rootArchive([
        fileSpec('references/a.md', utf8('one'), { method: 0 }),
        fileSpec('references/a.md', utf8('two'), { method: 8 }),
      ]),
    );
    expectRefusal(mixed, 'duplicate-path', 'duplicate-path:references/a.md');

    const duplicateRoot = decodeSkillZip(
      buildZip([fileSpec('SKILL.md', minimalSkillMd()), fileSpec('SKILL.md', minimalSkillMd())]),
    );
    expectRefusal(duplicateRoot, 'duplicate-path', 'duplicate-path:SKILL.md');
  });

  const pathCases: Array<{ label: string; spec: ZipEntrySpec; reason: string }> = [
    { label: 'a parent traversal segment', spec: fileSpec('../evil', utf8('x')), reason: 'path-traversal' },
    { label: 'a nested parent traversal segment', spec: fileSpec('a/../evil', utf8('x')), reason: 'path-traversal' },
    { label: 'a dot segment', spec: fileSpec('./notes.md', utf8('x')), reason: 'path-traversal' },
    { label: 'a leading slash', spec: fileSpec('/etc/x', utf8('x')), reason: 'path-absolute' },
    { label: 'a backslash', spec: fileSpec('a\\b', utf8('x')), reason: 'path-backslash' },
    { label: 'a NUL character', spec: fileSpec('a\u0000b', utf8('x')), reason: 'path-control' },
    { label: 'a C0 control character', spec: fileSpec('a\u0007b', utf8('x')), reason: 'path-control' },
    { label: 'a C1 control character', spec: fileSpec('a\u0085b', utf8('x'), { flags: 0x0800 }), reason: 'path-control' },
    { label: 'an empty segment', spec: fileSpec('a//b', utf8('x')), reason: 'path-empty-segment' },
    { label: 'an empty name', spec: fileSpec('', utf8('x')), reason: 'path-empty' },
  ];

  for (const item of pathCases) {
    it(`refuses ${item.label} as invalid-path ${item.reason}`, () => {
      expectRefusal(decodeSkillZip(rootArchive([item.spec])), 'invalid-path', item.reason);
    });
  }

  it('refuses a name with a non-ASCII byte and no UTF-8 flag as path-non-utf8, never guessing CP437', () => {
    const latin1Name = new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x2e, 0x6d, 0x64]);
    expectRefusal(
      decodeSkillZip(rootArchive([{ nameBytes: latin1Name, data: utf8('x'), method: 8 }])),
      'invalid-path',
      'path-non-utf8',
    );

    const invalidUtf8 = new Uint8Array([0x61, 0x2f, 0xff, 0xfe, 0x2e, 0x6d, 0x64]);
    expectRefusal(
      decodeSkillZip(rootArchive([{ nameBytes: invalidUtf8, flags: 0x0800, data: utf8('x'), method: 8 }])),
      'invalid-path',
      'path-non-utf8',
    );
  });

  it('accepts a valid UTF-8 flagged name and refuses a non-NFC one through validateSkillTree', () => {
    const valid = expectOk(decodeSkillZip(rootArchive([fileSpec('references/привет.md', utf8('x'), { flags: 0x0800 })])));
    expect(valid.manifest.files.map((file) => file.path)).toContain('references/привет.md');

    const decomposed = decodeSkillZip(rootArchive([fileSpec('references/e\u0301.md', utf8('x'), { flags: 0x0800 })]));
    expectRefusal(decomposed, 'invalid-path', 'path-not-nfc');
  });

  it('refuses a colon path through validateSkillTree once the entry is otherwise valid', () => {
    const result = decodeSkillZip(rootArchive([fileSpec('references/a:b.md', utf8('x'))]));
    expectRefusal(result, 'invalid-path', 'path-absolute');
  });

  it('refuses a file and a directory conflict as path-conflict in both shapes', () => {
    const fileAndChild = decodeSkillZip(
      rootArchive([fileSpec('references/a', utf8('file')), fileSpec('references/a/b.md', utf8('child'))]),
    );
    expectRefusal(fileAndChild, 'path-conflict', /^path-conflict:/);

    const fileAndDirectoryEntry = decodeSkillZip(
      rootArchive([fileSpec('notes', utf8('file')), { name: 'notes/', method: 0, mode: 0o040755 }]),
    );
    expectRefusal(fileAndDirectoryEntry, 'path-conflict', /^path-conflict:/);

    const fileAndNestedDirectory = decodeSkillZip(
      rootArchive([fileSpec('notes', utf8('file')), { name: 'notes/sub/', method: 0, mode: 0o040755 }]),
    );
    expectRefusal(fileAndNestedDirectory, 'path-conflict', /^path-conflict:/);
  });

  it('accepts a 255-character path and refuses 256 as path-too-long', () => {
    const atCap = 'a'.repeat(SKILL_TREE_MAX_PATH_LENGTH);
    expect(atCap).toHaveLength(255);
    const pkg = expectOk(decodeSkillZip(rootArchive([fileSpec(atCap, utf8('x'))])));
    expect(pkg.manifest.files.map((file) => file.path)).toContain(atCap);

    const overCap = 'a'.repeat(SKILL_TREE_MAX_PATH_LENGTH + 1);
    expect(overCap).toHaveLength(256);
    expectRefusal(decodeSkillZip(rootArchive([fileSpec(overCap, utf8('x'))])), 'invalid-path', 'path-too-long');
  });

  it('accepts a depth-12 path and refuses depth 13 as path-too-deep', () => {
    const segmentsAtCap = Array.from({ length: SKILL_TREE_MAX_PATH_DEPTH - 1 }, (_, index) => `d${index}`);
    const atCap = `${segmentsAtCap.join('/')}/f.txt`;
    expect(atCap.split('/')).toHaveLength(12);
    const pkg = expectOk(decodeSkillZip(rootArchive([fileSpec(atCap, utf8('x'))])));
    expect(pkg.manifest.files.map((file) => file.path)).toContain(atCap);

    const segmentsOverCap = Array.from({ length: SKILL_TREE_MAX_PATH_DEPTH }, (_, index) => `d${index}`);
    const overCap = `${segmentsOverCap.join('/')}/f.txt`;
    expect(overCap.split('/')).toHaveLength(13);
    expectRefusal(decodeSkillZip(rootArchive([fileSpec(overCap, utf8('x'))])), 'invalid-path', 'path-too-deep');
  });
});

describe('entry types', () => {
  it('refuses a symlink entry as unsupported-entry entry-symlink', () => {
    const result = decodeSkillZip(
      rootArchive([fileSpec('references/link.md', utf8('/etc/passwd'), { mode: 0o120777 })]),
    );
    expectRefusal(result, 'unsupported-entry', 'entry-symlink');
  });

  it('refuses FIFO, block, char and socket entries as unsupported-entry entry-special', () => {
    const specialModes = [0o010644, 0o060644, 0o020644, 0o140644];
    for (const mode of specialModes) {
      const result = decodeSkillZip(rootArchive([fileSpec('references/special', utf8('x'), { mode })]));
      expectRefusal(result, 'unsupported-entry', 'entry-special');
    }
  });
});

describe('flags and compression methods', () => {
  it('refuses encrypted entries (flag bit 0 and strong-encryption bit 6) as archive-encrypted', () => {
    expectRefusal(
      decodeSkillZip(rootArchive([fileSpec('references/a.md', utf8('x'), { flags: 0x0001 })])),
      'invalid-manifest',
      'archive-encrypted',
    );
    expectRefusal(
      decodeSkillZip(rootArchive([fileSpec('references/a.md', utf8('x'), { flags: 0x0040 })])),
      'invalid-manifest',
      'archive-encrypted',
    );
  });

  it('refuses method 99 and any other unsupported compression method as archive-method-unsupported', () => {
    expectRefusal(
      decodeSkillZip(rootArchive([fileSpec('references/a.md', utf8('x'), { method: 99 })])),
      'invalid-manifest',
      'archive-method-unsupported',
    );
    const method12 = decodeSkillZip(rootArchive([fileSpec('references/a.md', utf8('x'), { method: 12 })]));
    expectRefusal(method12, 'invalid-manifest', 'archive-method-unsupported');
  });

  it('accepts a stored (method 0) entry and preserves its bytes exactly', () => {
    const data = new Uint8Array([0, 1, 2, 3, 250, 251, 252, 253, 254, 255]);
    const pkg = expectOk(decodeSkillZip(rootArchive([fileSpec('assets/raw.bin', data, { method: 0 })])));
    const entry = pkg.entries.find((item) => item.path === 'assets/raw.bin');
    if (entry === undefined || entry.bytes === undefined) throw new Error('stored entry is missing');
    expect(Buffer.from(entry.bytes).equals(Buffer.from(data))).toBe(true);
    expect(descriptorOf(pkg, 'assets/raw.bin').size).toBe(data.length);
  });

  it('accepts a data-descriptor entry whose local sizes are zero, with a signed or unsigned descriptor', () => {
    const data = minimalSkillMd();
    for (const signed of [true, false]) {
      const archive = buildZip([
        {
          name: 'SKILL.md',
          data,
          method: 8,
          flags: 0x0808,
          localCompressedSize: 0,
          localUncompressedSize: 0,
          descriptor: { signed },
        },
      ]);
      const pkg = expectOk(decodeSkillZip(archive));
      expect(pkg.rootName).toBe('sample-skill');
      const entry = pkg.entries.find((item) => item.path === 'SKILL.md');
      if (entry === undefined || entry.bytes === undefined) throw new Error('SKILL.md entry is missing');
      expect(Buffer.from(entry.bytes).equals(Buffer.from(data))).toBe(true);
    }
  });

  it('refuses a data-descriptor entry whose local sizes disagree with the central sizes', () => {
    const data = minimalSkillMd();
    const archive = buildZip([
      {
        name: 'SKILL.md',
        data,
        method: 8,
        flags: 0x0008,
        localCompressedSize: 0,
        localUncompressedSize: 5,
      },
    ]);
    expectRefusal(decodeSkillZip(archive), 'invalid-manifest', 'archive-inconsistent-headers');
  });

  it('refuses a local name that differs from the central name as archive-inconsistent-headers', () => {
    const archive = rootArchive([fileSpec('references/a.md', utf8('x'), { localName: 'references/b.md' })]);
    expectRefusal(decodeSkillZip(archive), 'invalid-manifest', 'archive-inconsistent-headers');
  });

  it('refuses local flags or method disagreeing with the central record as archive-inconsistent-headers', () => {
    const flagMismatch = rootArchive([fileSpec('references/a.md', utf8('x'), { localFlags: 0x0001 })]);
    expectRefusal(decodeSkillZip(flagMismatch), 'invalid-manifest', 'archive-inconsistent-headers');

    const descriptorMismatch = rootArchive([fileSpec('references/a.md', utf8('x'), { flags: 0x0008, localFlags: 0 })]);
    expectRefusal(decodeSkillZip(descriptorMismatch), 'invalid-manifest', 'archive-inconsistent-headers');

    const utf8FlagMismatch = rootArchive([
      fileSpec('references/привет.md', utf8('x'), { flags: 0x0800, localFlags: 0 }),
    ]);
    expectRefusal(decodeSkillZip(utf8FlagMismatch), 'invalid-manifest', 'archive-inconsistent-headers');

    const methodMismatch = rootArchive([fileSpec('references/a.md', utf8('x'), { localMethod: 0 })]);
    expectRefusal(decodeSkillZip(methodMismatch), 'invalid-manifest', 'archive-inconsistent-headers');
  });

  it('refuses local sizes that disagree without the data-descriptor flag', () => {
    const uncompressedMismatch = rootArchive([
      fileSpec('references/a.md', utf8('x'), { localUncompressedSize: 2 }),
    ]);
    expectRefusal(decodeSkillZip(uncompressedMismatch), 'invalid-manifest', 'archive-inconsistent-headers');

    const compressedMismatch = rootArchive([
      fileSpec('references/a.md', utf8('x'), { localCompressedSize: 1 }),
    ]);
    expectRefusal(decodeSkillZip(compressedMismatch), 'invalid-manifest', 'archive-inconsistent-headers');
  });

  it('refuses a bad local header signature as archive-inconsistent-headers and an out-of-range offset as malformed', () => {
    const valid = rootArchive();
    const badSignature = patched(valid, (view) => {
      view.setUint32(0, 0, true);
    });
    expectRefusal(decodeSkillZip(badSignature), 'invalid-manifest', 'archive-inconsistent-headers');

    const badOffset = patched(valid, (view) => {
      const eocdOffset = valid.length - 22;
      const centralOffset = view.getUint32(eocdOffset + 16, true);
      view.setUint32(centralOffset + 42, valid.length + 50, true);
    });
    expectRefusal(decodeSkillZip(badOffset), 'invalid-manifest', 'archive-malformed');
  });
});

describe('size limits and bounded inflate', () => {
  it('refuses an archive larger than the 24 MiB cap as limit-exceeded archive-too-large', () => {
    const oversized = new Uint8Array(SKILL_ZIP_MAX_ARCHIVE_BYTES + 1);
    expectRefusal(decodeSkillZip(oversized), 'limit-exceeded', 'archive-too-large');
  });

  it('accepts 1000 files and refuses 1001 as limit-exceeded too-many-entries', () => {
    const atCap: ZipEntrySpec[] = [fileSpec('SKILL.md', minimalSkillMd(), { method: 0 })];
    for (let index = 1; index < SKILL_TREE_MAX_FILES; index += 1) {
      atCap.push({ name: `references/file-${index}.md`, method: 0 });
    }
    expect(atCap).toHaveLength(1000);
    const accepted = expectOk(decodeSkillZip(buildZip(atCap)));
    expect(accepted.manifest.files).toHaveLength(1000);

    const overCap: ZipEntrySpec[] = [fileSpec('SKILL.md', minimalSkillMd(), { method: 0 })];
    for (let index = 1; index <= SKILL_TREE_MAX_FILES; index += 1) {
      overCap.push({ name: `references/file-${index}.md`, method: 0 });
    }
    expect(overCap).toHaveLength(1001);
    expectRefusal(decodeSkillZip(buildZip(overCap)), 'limit-exceeded', 'too-many-entries');
  });

  it('accepts exactly 1100 total entries (1000 files and 100 directories) and refuses 1101', () => {
    const atCap: ZipEntrySpec[] = [fileSpec('SKILL.md', minimalSkillMd(), { method: 0 })];
    for (let index = 1; index < SKILL_TREE_MAX_FILES; index += 1) {
      atCap.push({ name: `references/file-${index}.md`, method: 0 });
    }
    for (let index = 0; index < 100; index += 1) {
      atCap.push({ name: `dir-${index}/`, method: 0, mode: 0o040755 });
    }
    expect(atCap).toHaveLength(1100);
    const accepted = expectOk(decodeSkillZip(buildZip(atCap)));
    expect(accepted.manifest.files).toHaveLength(1000);

    const overCap = [...atCap, { name: 'one-more-dir/', method: 0, mode: 0o040755 } as ZipEntrySpec];
    expect(overCap).toHaveLength(1101);
    expectRefusal(decodeSkillZip(buildZip(overCap)), 'limit-exceeded', 'too-many-entries');
  });

  it('refuses more than 1100 total entries (directories included) as too-many-entries', () => {
    const specs: ZipEntrySpec[] = [fileSpec('SKILL.md', minimalSkillMd(), { method: 0 })];
    for (let index = 0; index < 1100; index += 1) {
      specs.push({ name: `dir-${index}/`, method: 0, mode: 0o040755 });
    }
    expect(specs).toHaveLength(1101);
    expectRefusal(decodeSkillZip(buildZip(specs)), 'limit-exceeded', 'too-many-entries');
  });

  it('refuses one file declaring more than 2 MiB as limit-exceeded file-too-large', () => {
    const overFileCap = rootArchive([
      fileSpec('assets/big.bin', utf8('x'), {
        declaredUncompressedSize: SKILL_TREE_MAX_FILE_BYTES + 1,
        localUncompressedSize: SKILL_TREE_MAX_FILE_BYTES + 1,
      }),
    ]);
    expectRefusal(decodeSkillZip(overFileCap), 'limit-exceeded', 'file-too-large');
  });

  it('refuses a declared total over 16 MiB as limit-exceeded archive-too-large', () => {
    const specs: ZipEntrySpec[] = [fileSpec('SKILL.md', minimalSkillMd())];
    for (let index = 0; index < 8; index += 1) {
      specs.push(
        fileSpec(`assets/blob-${index}.bin`, utf8('x'), {
          declaredUncompressedSize: SKILL_TREE_MAX_FILE_BYTES,
          localUncompressedSize: SKILL_TREE_MAX_FILE_BYTES,
        }),
      );
    }
    expect(8 * SKILL_TREE_MAX_FILE_BYTES).toBe(SKILL_TREE_MAX_TOTAL_BYTES);
    expectRefusal(decodeSkillZip(buildZip(specs)), 'limit-exceeded', 'archive-too-large');
  });

  it('accepts actual bytes totalling exactly 16 MiB', () => {
    const zeros = new Uint8Array(SKILL_TREE_MAX_FILE_BYTES);
    const compressedZeros = deflateSync(zeros);
    const skillMd = minimalSkillMd();
    const remaining = SKILL_TREE_MAX_TOTAL_BYTES - skillMd.length - 7 * SKILL_TREE_MAX_FILE_BYTES;
    expect(remaining).toBeGreaterThan(0);
    expect(remaining).toBeLessThanOrEqual(SKILL_TREE_MAX_FILE_BYTES);

    const specs: ZipEntrySpec[] = [fileSpec('SKILL.md', skillMd)];
    for (let index = 0; index < 7; index += 1) {
      specs.push({ name: `assets/blob-${index}.bin`, data: zeros, method: 8, payload: compressedZeros });
    }
    const tail = zeros.subarray(0, remaining);
    specs.push({ name: 'assets/tail.bin', data: tail, method: 8, payload: deflateSync(tail) });

    const pkg = expectOk(decodeSkillZip(buildZip(specs)));
    const total = pkg.manifest.files.reduce((sum, file) => sum + file.size, 0);
    expect(total).toBe(SKILL_TREE_MAX_TOTAL_BYTES);
    expect(total).toBe(16_777_216);
    expect(pkg.manifest.files).toHaveLength(9);
  });

  it('inflates a 2 MiB deflated all-zero entry (zip-bomb sized, exactly at the cap) and preserves its bytes', () => {
    const zeros = new Uint8Array(SKILL_TREE_MAX_FILE_BYTES);
    const compressed = deflateSync(zeros);
    expect(compressed.length).toBeLessThan(5_000);
    const pkg = expectOk(
      decodeSkillZip(
        buildZip([
          fileSpec('SKILL.md', minimalSkillMd()),
          { name: 'assets/bomb.bin', data: zeros, method: 8, payload: compressed },
        ]),
      ),
    );
    const descriptor = descriptorOf(pkg, 'assets/bomb.bin');
    expect(descriptor.size).toBe(SKILL_TREE_MAX_FILE_BYTES);
    expect(descriptor.sha256).toBe(createHash('sha256').update(zeros).digest('hex'));
    const entry = pkg.entries.find((item) => item.path === 'assets/bomb.bin');
    if (entry === undefined || entry.bytes === undefined) throw new Error('bomb entry is missing');
    expect(entry.bytes.length).toBe(SKILL_TREE_MAX_FILE_BYTES);
    expect(entry.bytes[0]).toBe(0);
    expect(entry.bytes[entry.bytes.length - 1]).toBe(0);
  });

  it('inflates a deflated entry whose compressed stream spans several inflate chunks', () => {
    const big = new Uint8Array(60_000);
    let state = 123_456_789;
    for (let index = 0; index < big.length; index += 1) {
      state = (state * 1_103_515_245 + 12_345) >>> 0;
      big[index] = (state >>> 16) & 0xff;
    }
    expect(deflateSync(big, { level: 6 }).length).toBeGreaterThan(8192);
    const pkg = expectOk(decodeSkillZip(rootArchive([fileSpec('assets/big.bin', big)])));
    const entry = pkg.entries.find((item) => item.path === 'assets/big.bin');
    if (entry === undefined || entry.bytes === undefined) throw new Error('large entry is missing');
    expect(entry.bytes.length).toBe(big.length);
    expect(Buffer.from(entry.bytes).equals(Buffer.from(big))).toBe(true);
    expect(descriptorOf(pkg, 'assets/big.bin').sha256).toBe(createHash('sha256').update(big).digest('hex'));
  });

  it('accepts a 2 MiB stored entry at the cap and refuses 2 MiB + 1 as file-too-large', () => {
    const zeros = new Uint8Array(SKILL_TREE_MAX_FILE_BYTES);
    const stored = expectOk(
      decodeSkillZip(buildZip([fileSpec('SKILL.md', minimalSkillMd()), { name: 'assets/stored.bin', data: zeros, method: 0 }])),
    );
    expect(descriptorOf(stored, 'assets/stored.bin').size).toBe(SKILL_TREE_MAX_FILE_BYTES);

    const overCap = new Uint8Array(SKILL_TREE_MAX_FILE_BYTES + 1);
    const refused = rootArchive([{ name: 'assets/stored.bin', data: overCap, method: 0 }]);
    expectRefusal(decodeSkillZip(refused), 'limit-exceeded', 'file-too-large');
  });

  it('refuses a stored entry whose declared compressed size differs from its uncompressed size', () => {
    const result = rootArchive([
      fileSpec('references/stored.bin', utf8('hello'), {
        method: 0,
        declaredUncompressedSize: 6,
        localUncompressedSize: 6,
      }),
    ]);
    expectRefusal(decodeSkillZip(result), 'invalid-manifest', 'archive-size-mismatch');
  });

  it('refuses a lying header that declares less than the real inflated output as archive-size-mismatch', () => {
    const real = utf8('x'.repeat(1000));
    const lyingSmall = rootArchive([
      fileSpec('references/liar.md', real, {
        declaredUncompressedSize: 10,
        localUncompressedSize: 10,
      }),
    ]);
    expectRefusal(decodeSkillZip(lyingSmall), 'invalid-manifest', 'archive-size-mismatch');

    const lyingLarge = rootArchive([
      fileSpec('references/liar.md', real, {
        declaredUncompressedSize: 2000,
        localUncompressedSize: 2000,
      }),
    ]);
    expectRefusal(decodeSkillZip(lyingLarge), 'invalid-manifest', 'archive-size-mismatch');
  });

  it('refuses a deflated entry whose declared payload has bytes after the DEFLATE stream', () => {
    const data = minimalSkillMd();
    const payload = concat([deflateSync(data), new Uint8Array([0xde, 0xad, 0xbe, 0xef])]);
    const archive = buildZip([fileSpec('SKILL.md', data, { payload })]);
    expectRefusal(decodeSkillZip(archive), 'invalid-manifest', 'archive-malformed');
  });
});

describe('archive integrity: CRC-32, data descriptors and extra fields', () => {
  it('refuses a stored archive with one flipped payload byte as archive-crc-mismatch (fflate.zipSync)', () => {
    const logo = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef]);
    const archive = zipSync({ 'SKILL.md': minimalSkillMd(), 'assets/logo.png': logo }, { level: 0 });
    expectOk(decodeSkillZip(archive));

    const damaged = archive.slice();
    const payloadAt = Buffer.from(damaged).indexOf(Buffer.from(logo));
    expect(payloadAt).toBeGreaterThan(0);
    damaged[payloadAt + 1] ^= 0xff;
    expectRefusal(decodeSkillZip(damaged), 'invalid-manifest', 'archive-crc-mismatch');
  });

  it('verifies the CRC-32 of inflated bytes, not only stored bytes and header fields', () => {
    // Same inflated length (5 bytes) so the size check passes and only the
    // CRC-32 distinguishes the real payload from the declared bytes.
    const deflated = rootArchive([
      fileSpec('references/a.md', utf8('hello'), { payload: deflateSync(utf8('world')) }),
    ]);
    expectRefusal(decodeSkillZip(deflated), 'invalid-manifest', 'archive-crc-mismatch');

    const storedZeroCrc = rootArchive([fileSpec('references/a.md', utf8('hello'), { method: 0, crc32: 0 })]);
    expectRefusal(decodeSkillZip(storedZeroCrc), 'invalid-manifest', 'archive-crc-mismatch');
  });

  it('refuses a local header CRC that disagrees with the central record as archive-inconsistent-headers', () => {
    const plain = rootArchive([fileSpec('references/a.md', utf8('x'), { localCrc32: 0 })]);
    expectRefusal(decodeSkillZip(plain), 'invalid-manifest', 'archive-inconsistent-headers');

    const bit3Wrong = rootArchive([
      fileSpec('references/a.md', utf8('x'), {
        flags: 0x0008,
        localCrc32: 0xdeadbeef,
        localCompressedSize: 0,
        localUncompressedSize: 0,
      }),
    ]);
    expectRefusal(decodeSkillZip(bit3Wrong), 'invalid-manifest', 'archive-inconsistent-headers');
  });

  it('refuses a bit-3 entry whose data descriptor is missing or replaced by the next header', () => {
    const missingLast = buildZip([
      {
        name: 'SKILL.md',
        data: minimalSkillMd(),
        method: 8,
        flags: 0x0008,
        localCompressedSize: 0,
        localUncompressedSize: 0,
        descriptor: false,
      },
    ]);
    expectRefusal(decodeSkillZip(missingLast), 'invalid-manifest', 'archive-malformed');

    const occupiedByNextHeader = rootArchive([
      {
        name: 'references/a.md',
        data: utf8('x'),
        method: 8,
        flags: 0x0008,
        localCompressedSize: 0,
        localUncompressedSize: 0,
        descriptor: false,
      },
      fileSpec('references/b.md', utf8('y')),
    ]);
    expectRefusal(decodeSkillZip(occupiedByNextHeader), 'invalid-manifest', 'archive-inconsistent-headers');
  });

  it('refuses a data descriptor whose CRC or sizes contradict the central record', () => {
    const base = { method: 8, flags: 0x0008, localCompressedSize: 0, localUncompressedSize: 0 };
    for (const descriptor of [{ crc32: 0 }, { compressedSize: 1 }, { uncompressedSize: 1 }]) {
      const archive = rootArchive([fileSpec('references/a.md', utf8('hello'), { ...base, descriptor })]);
      expectRefusal(decodeSkillZip(archive), 'invalid-manifest', 'archive-inconsistent-headers');
    }
  });

  it('refuses incomplete central or local extra fields as archive-malformed', () => {
    const declaresMissingPayload = new Uint8Array([0x34, 0x12, 0x08, 0x00]);
    const trailingPartialHeader = new Uint8Array([0x34, 0x12]);
    for (const extra of [declaresMissingPayload, trailingPartialHeader]) {
      const central = rootArchive([fileSpec('references/a.md', utf8('x'), { centralExtra: extra })]);
      expectRefusal(decodeSkillZip(central), 'invalid-manifest', 'archive-malformed');
      const local = rootArchive([fileSpec('references/a.md', utf8('x'), { localExtra: extra })]);
      expectRefusal(decodeSkillZip(local), 'invalid-manifest', 'archive-malformed');
    }
  });

  it('accepts a well-formed non-ZIP64 extra field in the central record and the local header', () => {
    const extra = new Uint8Array([0x34, 0x12, 0x02, 0x00, 0xaa, 0xbb]);
    expectOk(decodeSkillZip(rootArchive([fileSpec('references/a.md', utf8('x'), { centralExtra: extra })])));
    expectOk(decodeSkillZip(rootArchive([fileSpec('references/a.md', utf8('x'), { localExtra: extra })])));
  });
});

describe('bounded inflation', () => {
  it('passes each declared uncompressed size as the inflater output ceiling', () => {
    inflateLimits.length = 0;
    const pkg = expectOk(
      decodeSkillZip(rootArchive([fileSpec('references/notes.md', utf8('hello'))])),
    );
    expect(descriptorOf(pkg, 'references/notes.md').size).toBe(5);
    expect(inflateLimits).toEqual([minimalSkillMd().length, 5]);
  });

  it('bounds a zero-byte declared entry to a one-byte ceiling and refuses a one-byte stream', () => {
    inflateLimits.length = 0;
    const empty = expectOk(
      decodeSkillZip(rootArchive([fileSpec('references/empty.txt', new Uint8Array(0))])),
    );
    expect(descriptorOf(empty, 'references/empty.txt').size).toBe(0);
    expect(inflateLimits).toEqual([minimalSkillMd().length, 1]);

    const liar = rootArchive([
      fileSpec('references/liar.txt', utf8('x'), { declaredUncompressedSize: 0, localUncompressedSize: 0 }),
    ]);
    expectRefusal(decodeSkillZip(liar), 'invalid-manifest', 'archive-size-mismatch');
  });

  it('stops inflation at the declared limit inside the inflater for a lying zip-bomb header', () => {
    const zeros = new Uint8Array(4 * 1024 * 1024);
    const compressed = deflateSync(zeros);
    expect(compressed.length).toBeLessThan(8_192);

    inflateLimits.length = 0;
    const archive = rootArchive([
      fileSpec('assets/bomb.bin', zeros, {
        declaredUncompressedSize: 1024,
        localUncompressedSize: 1024,
        payload: compressed,
      }),
    ]);
    expectRefusal(decodeSkillZip(archive), 'invalid-manifest', 'archive-size-mismatch');
    expect(inflateLimits).toEqual([minimalSkillMd().length, 1024]);
  });
});

describe('path syntax on the original entry name', () => {
  it('refuses a drive-qualified enclosing folder (C:/SKILL.md) before layout B strips it', () => {
    const archive = buildZip([fileSpec('C:/SKILL.md', minimalSkillMd())]);
    expectRefusal(decodeSkillZip(archive), 'invalid-path', 'path-absolute');
  });

  it('refuses a non-NFC enclosing folder before layout B strips it', () => {
    const archive = buildZip([fileSpec('e\u0301/SKILL.md', minimalSkillMd(), { flags: 0x0800 })]);
    expectRefusal(decodeSkillZip(archive), 'invalid-path', 'path-not-nfc');
  });

  it('refuses colon and non-NFC explicit directory entries instead of silently skipping them', () => {
    const colonDirectory = rootArchive([{ name: 'references/a:b/', method: 0, mode: 0o040755 }]);
    expectRefusal(decodeSkillZip(colonDirectory), 'invalid-path', 'path-absolute');

    const nonNfcDirectory = rootArchive([
      { name: 'references/e\u0301/', method: 0, mode: 0o040755, flags: 0x0800 },
    ]);
    expectRefusal(decodeSkillZip(nonNfcDirectory), 'invalid-path', 'path-not-nfc');
  });
});

describe('nested archives and purity', () => {
  it('keeps a nested .zip file as an ordinary file and never decodes it recursively', () => {
    const inner = buildZip([fileSpec('SKILL.md', minimalSkillMd('inner-skill'))]);
    const outer = rootArchive([{ name: 'assets/inner.zip', data: inner, method: 0 }]);
    const pkg = expectOk(decodeSkillZip(outer));
    expect(pkg.manifest.files.map((file) => file.path)).toEqual(['SKILL.md', 'assets/inner.zip']);
    const descriptor = descriptorOf(pkg, 'assets/inner.zip');
    expect(descriptor.size).toBe(inner.length);
    expect(descriptor.sha256).toBe(createHash('sha256').update(inner).digest('hex'));
    expect(descriptor.mediaType).toBe('application/octet-stream');
    const entry = pkg.entries.find((item) => item.path === 'assets/inner.zip');
    if (entry === undefined || entry.bytes === undefined) throw new Error('nested archive entry is missing');
    expect(Buffer.from(entry.bytes).equals(Buffer.from(inner))).toBe(true);
    expect(pkg.manifest.files.some((file) => file.path.includes('inner-skill'))).toBe(false);
  });

  it('does not mutate its input and is deterministic across calls', () => {
    const archive = buildZip(fixtureSpecs('v1', 'release-notes/', 8));
    const snapshot = archive.slice();
    const first = decodeSkillZip(archive);
    const second = decodeSkillZip(archive);
    expect(Buffer.from(archive).equals(Buffer.from(snapshot))).toBe(true);
    expect(first.ok).toBe(true);
    expect(second).toEqual(first);
  });

  it('imports no filesystem module and performs no writes', () => {
    const source = readFileSync(join(import.meta.dirname, '..', 'src', 'skill-packages', 'skill-zip.ts'), 'utf8');
    expect(source).not.toMatch(/\bfrom\s+['"](?:node:)?fs(?:\/promises)?['"]/);
    expect(source).not.toMatch(/\bfrom\s+['"]node:path['"]/);
    expect(source).not.toMatch(/\brequire\(\s*['"](?:node:)?fs['"]\s*\)/);
    expect(source).not.toMatch(/\b(?:writeFile|appendFile|mkdtemp|createWriteStream|writeFileSync)(?:Sync)?\s*\(/);
  });
});
