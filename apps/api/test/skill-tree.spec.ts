import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SkillFileDescriptor, SkillPackageErrorCode } from '@knowledge/contracts/ai/skills';
import {
  classifySkillFilePath,
  mediaTypeForSkillPath,
  SKILL_TREE_DIGEST_VERSION,
  SKILL_TREE_MAX_FILE_BYTES,
  SKILL_TREE_MAX_FILES,
  SKILL_TREE_MAX_PATH_DEPTH,
  SKILL_TREE_MAX_PATH_LENGTH,
  SKILL_TREE_MAX_TOTAL_BYTES,
  skillTreeDigest,
  validateSkillTree,
  type SkillTreeEntry,
  type SkillTreeManifest,
} from '../src/skill-packages/skill-tree.js';

/**
 * The skill package tree validator and digest (#1903, milestone 17 "Install
 * and reuse Agent Skills across Knowledge agents").
 *
 * The shared release-notes fixture is validated against expected.json and two
 * pinned tree digests; every refusal code carries a stable reason and a
 * non-empty message; every central limit is proven at its boundary (exact cap
 * passes, cap + 1 fails) against actual bytes and counts.
 */

const FIXTURE_ROOT = join(import.meta.dirname, 'fixtures', 'skills', 'release-notes');
const PACKAGE_NAME = 'release-notes';

/** The tree digests of the shared fixture that later specs may pin. */
const V1_DIGEST = '99af8ad1871e4568eab1405d0e5ebefffa865ed4d872f3bd756b6d03988bc2c5';
const V2_DIGEST = '8e29112139ba0043b8ffcd9cb5aa894c4088b479a8b56f04fd8c1f4a796c9d2d';

interface ExpectedFixture {
  name: string;
  versions: Record<'v1' | 'v2', { files: SkillFileDescriptor[] }>;
}

const expected = JSON.parse(readFileSync(join(FIXTURE_ROOT, 'expected.json'), 'utf8')) as ExpectedFixture;

/** UTF-8 bytes of a literal, for small in-memory entries. */
function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** One regular file entry; `bytes` defaults to empty so a case names only what it varies. */
function entry(path: string, bytes: Uint8Array = new Uint8Array(0), extra: Partial<SkillTreeEntry> = {}): SkillTreeEntry {
  return { path, bytes, ...extra };
}

/** The smallest valid tree: a root SKILL.md and nothing else. */
function minimalTree(): SkillTreeEntry[] {
  return [entry('SKILL.md', utf8('# Skill\n'))];
}

/** The shared release-notes fixture as validator input: expected.json's paths, real bytes and mode bits from disk. */
function fixtureEntries(version: 'v1' | 'v2'): SkillTreeEntry[] {
  const root = join(FIXTURE_ROOT, version, PACKAGE_NAME);
  const entries: SkillTreeEntry[] = [];
  for (const file of expected.versions[version].files) {
    const absolute = join(root, file.path);
    entries.push({
      path: file.path,
      bytes: readFileSync(absolute),
      executable: (statSync(absolute).mode & 0o111) !== 0,
    });
  }
  return entries;
}

/** expected.json's descriptors in the manifest's own UTF-8 byte order. */
function sortedExpected(version: 'v1' | 'v2'): SkillFileDescriptor[] {
  return [...expected.versions[version].files].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
}

/** The manifest of a tree that must validate; throws with the refusal otherwise. */
function manifestOf(entries: readonly SkillTreeEntry[]): SkillTreeManifest {
  const result = validateSkillTree(entries);
  if (!result.ok) throw new Error(`expected a valid tree, got ${result.code}: ${result.reason}`);
  return result.manifest;
}

/** Asserts one refusal: exact code, a non-empty reason, and the expected reason when given. */
function expectRefusal(entries: readonly SkillTreeEntry[], code: SkillPackageErrorCode, reason?: string | RegExp): void {
  const result = validateSkillTree(entries);
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.code).toBe(code);
  expect(result.reason.length).toBeGreaterThan(0);
  if (typeof reason === 'string') expect(result.reason).toBe(reason);
  else if (reason !== undefined) expect(result.reason).toMatch(reason);
}

/** The entry with this exact path in a fixture-derived list. */
function findEntry(entries: SkillTreeEntry[], path: string): SkillTreeEntry {
  const found = entries.find((item) => item.path === path);
  if (found === undefined) throw new Error(`no entry for ${path}`);
  return found;
}

describe('central limits', () => {
  it('pins the exported constants later tasks rely on', () => {
    expect(SKILL_TREE_MAX_FILES).toBe(1000);
    expect(SKILL_TREE_MAX_FILE_BYTES).toBe(2_097_152);
    expect(SKILL_TREE_MAX_TOTAL_BYTES).toBe(16_777_216);
    expect(SKILL_TREE_MAX_PATH_LENGTH).toBe(255);
    expect(SKILL_TREE_MAX_PATH_DEPTH).toBe(12);
    expect(SKILL_TREE_DIGEST_VERSION).toBe(1);
  });
});

describe('classifySkillFilePath', () => {
  it('maps the format paths to their kinds and everything else safe to other', () => {
    expect(classifySkillFilePath('SKILL.md')).toBe('skill-md');
    expect(classifySkillFilePath('LICENSE')).toBe('license');
    expect(classifySkillFilePath('references/release-checklist.md')).toBe('reference');
    expect(classifySkillFilePath('references/nested/notes.md')).toBe('reference');
    expect(classifySkillFilePath('templates/release-note.md')).toBe('template');
    expect(classifySkillFilePath('assets/badge.png')).toBe('asset');
    expect(classifySkillFilePath('scripts/format.py')).toBe('script');
    expect(classifySkillFilePath('agents/openai.yaml')).toBe('agent-config');
    // Everything else is `other`, including a nested LICENSE, a sibling
    // agents/ file and a file named references; a nested SKILL.md takes its
    // directory's kind (the validator refuses it as duplicate-skill-md).
    expect(classifySkillFilePath('sub/LICENSE')).toBe('other');
    expect(classifySkillFilePath('agents/other.yaml')).toBe('other');
    expect(classifySkillFilePath('references')).toBe('other');
    expect(classifySkillFilePath('data/nested/dir/file.csv')).toBe('other');
    expect(classifySkillFilePath('README.md')).toBe('other');
    expect(classifySkillFilePath('references/SKILL.md')).toBe('reference');
  });
});

describe('mediaTypeForSkillPath', () => {
  it('pins the media type table, with root LICENSE special and a default octet-stream', () => {
    expect(mediaTypeForSkillPath('LICENSE')).toBe('text/plain');
    expect(mediaTypeForSkillPath('SKILL.md')).toBe('text/markdown');
    expect(mediaTypeForSkillPath('references/release-checklist.md')).toBe('text/markdown');
    expect(mediaTypeForSkillPath('assets/badge.png')).toBe('image/png');
    expect(mediaTypeForSkillPath('scripts/format.py')).toBe('text/x-python');
    expect(mediaTypeForSkillPath('agents/openai.yaml')).toBe('application/yaml');
    expect(mediaTypeForSkillPath('agents/openai.yml')).toBe('application/yaml');
    expect(mediaTypeForSkillPath('data/package.json')).toBe('application/json');
    expect(mediaTypeForSkillPath('notes.txt')).toBe('text/plain');
    expect(mediaTypeForSkillPath('scripts/run.sh')).toBe('text/x-shellscript');
    expect(mediaTypeForSkillPath('scripts/tool.js')).toBe('text/javascript');
    expect(mediaTypeForSkillPath('scripts/tool.mjs')).toBe('text/javascript');
    expect(mediaTypeForSkillPath('scripts/tool.cjs')).toBe('text/javascript');
    // Unknown extensions, no extension and a dot in a directory name all fall back.
    expect(mediaTypeForSkillPath('assets/blob.bin')).toBe('application/octet-stream');
    expect(mediaTypeForSkillPath('assets/README')).toBe('application/octet-stream');
    expect(mediaTypeForSkillPath('releases.v1/README')).toBe('application/octet-stream');
    expect(mediaTypeForSkillPath('releases.v1/notes.json')).toBe('application/json');
    // Only the root LICENSE is the license file; a nested one has no extension.
    expect(mediaTypeForSkillPath('sub/LICENSE')).toBe('application/octet-stream');
  });
});

describe('release-notes fixture', () => {
  it('validates all 7 files and reproduces expected.json descriptors exactly for v1', () => {
    const manifest = manifestOf(fixtureEntries('v1'));
    expect(manifest.files).toHaveLength(7);
    expect(manifest.files.map((file) => file.path)).toEqual(sortedExpected('v1').map((file) => file.path));
    expect(manifest.files).toEqual(sortedExpected('v1'));
    for (const file of manifest.files) {
      expect(Object.keys(file).sort()).toEqual(['executable', 'kind', 'mediaType', 'path', 'sha256', 'size']);
      expect(file.sha256).toMatch(/^[a-f0-9]{64}$/);
    }
    expect(manifest.digest).toBe(V1_DIGEST);
    expect(manifest.digest).toBe(skillTreeDigest(manifest.files));
  });

  it('validates all 7 files and reproduces expected.json descriptors exactly for v2', () => {
    const manifest = manifestOf(fixtureEntries('v2'));
    expect(manifest.files).toHaveLength(7);
    expect(manifest.files).toEqual(sortedExpected('v2'));
    expect(manifest.digest).toBe(V2_DIGEST);
  });

  it('keeps the v1 and v2 digests apart: the script change is the only difference', () => {
    const v1 = manifestOf(fixtureEntries('v1'));
    const v2 = manifestOf(fixtureEntries('v2'));
    expect(v1.digest).not.toBe(v2.digest);
    const changed = v1.files.filter((file, index) => {
      const other = v2.files[index];
      return other === undefined || file.path !== other.path || file.sha256 !== other.sha256 || file.size !== other.size;
    });
    expect(changed.map((file) => file.path)).toEqual(['scripts/format.py']);
  });

  it('is order-insensitive: reversed and shuffled entries produce the same manifest and digest', () => {
    const forward = manifestOf(fixtureEntries('v1'));
    const reversed = manifestOf([...fixtureEntries('v1')].reverse());
    expect(reversed).toEqual(forward);
    expect(reversed.digest).toBe(V1_DIGEST);
    const rotated = fixtureEntries('v1');
    rotated.push(rotated.shift() as SkillTreeEntry);
    expect(manifestOf(rotated).digest).toBe(V1_DIGEST);
  });

  it('ignores source metadata such as timestamps and source URLs', () => {
    // A source adapter will carry its own metadata beside an entry; the
    // validator's input type does not name it and the digest must not read it.
    const decorated = fixtureEntries('v1').map((item) => ({
      ...item,
      modifiedAt: '2026-12-01T00:00:00.000Z',
      sourceUrl: 'https://example.test/release-notes.zip',
    }));
    const manifest = manifestOf(decorated);
    expect(manifest.digest).toBe(V1_DIGEST);
    expect(manifest.files).toEqual(sortedExpected('v1'));
  });
});

describe('digest sensitivity', () => {
  it('changes when an executable bit flips on', () => {
    const entries = fixtureEntries('v1');
    findEntry(entries, 'LICENSE').executable = true;
    const manifest = manifestOf(entries);
    expect(manifest.digest).not.toBe(V1_DIGEST);
    expect(manifest.files).toHaveLength(7);
  });

  it('changes when an executable bit flips off', () => {
    const entries = fixtureEntries('v1');
    expect(findEntry(entries, 'scripts/format.py').executable).toBe(true);
    findEntry(entries, 'scripts/format.py').executable = false;
    expect(manifestOf(entries).digest).not.toBe(V1_DIGEST);
  });

  it('changes when one asset byte changes', () => {
    const entries = fixtureEntries('v1');
    const asset = findEntry(entries, 'assets/badge.png');
    const bytes = new Uint8Array(asset.bytes as Uint8Array);
    bytes[0] = bytes[0] ^ 0xff;
    asset.bytes = bytes;
    expect(manifestOf(entries).digest).not.toBe(V1_DIGEST);
  });

  it('changes when one script byte changes', () => {
    const entries = fixtureEntries('v1');
    const script = findEntry(entries, 'scripts/format.py');
    const bytes = new Uint8Array(script.bytes as Uint8Array);
    bytes[bytes.length - 1] = bytes[bytes.length - 1] ^ 0xff;
    script.bytes = bytes;
    expect(manifestOf(entries).digest).not.toBe(V1_DIGEST);
  });

  it('changes when a path is renamed', () => {
    const entries = fixtureEntries('v1');
    findEntry(entries, 'references/release-checklist.md').path = 'references/checklist.md';
    const manifest = manifestOf(entries);
    expect(manifest.digest).not.toBe(V1_DIGEST);
    expect(manifest.files.map((file) => file.path)).toContain('references/checklist.md');
  });
});

describe('skillTreeDigest', () => {
  const descriptors: SkillFileDescriptor[] = [
    {
      path: 'LICENSE',
      kind: 'license',
      size: 4,
      sha256: createHash('sha256').update(utf8('MIT\n')).digest('hex'),
      mediaType: 'text/plain',
      executable: false,
    },
    {
      path: 'SKILL.md',
      kind: 'skill-md',
      size: 8,
      sha256: createHash('sha256').update(utf8('# Skill\n')).digest('hex'),
      mediaType: 'text/markdown',
      executable: false,
    },
  ];

  it('returns lowercase hex SHA-256 of the versioned encoding for the fixture manifests', () => {
    expect(skillTreeDigest(sortedExpected('v1'))).toBe(V1_DIGEST);
    expect(skillTreeDigest(sortedExpected('v2'))).toBe(V2_DIGEST);
    expect(skillTreeDigest(descriptors)).toMatch(/^[a-f0-9]{64}$/);
  });

  it('is order-insensitive and changes with path, mode, size or hash', () => {
    const base = skillTreeDigest(descriptors);
    const reversed = [...descriptors].reverse();
    expect(skillTreeDigest(reversed)).toBe(base);
    const variant = (change: Partial<SkillFileDescriptor>): string =>
      skillTreeDigest(descriptors.map((file, index) => (index === 0 ? { ...file, ...change } : file)));
    expect(variant({ executable: true })).not.toBe(base);
    expect(variant({ path: 'LICENCE' })).not.toBe(base);
    expect(variant({ size: 5 })).not.toBe(base);
    expect(variant({ sha256: '0'.repeat(64) })).not.toBe(base);
  });
});

describe('path refusals', () => {
  const cases: Array<{ name: string; path: string; reason: string }> = [
    { name: 'an empty path', path: '', reason: 'path-empty' },
    { name: 'an absolute path', path: '/etc/passwd', reason: 'path-absolute' },
    { name: 'a windows drive prefix', path: 'C:/data/notes.md', reason: 'path-absolute' },
    { name: 'a colon inside a segment', path: 'references/a:b.md', reason: 'path-absolute' },
    { name: 'a backslash', path: 'references\\a.md', reason: 'path-backslash' },
    { name: 'a NUL control character', path: 'references/a\u0000.md', reason: 'path-control' },
    { name: 'a newline control character', path: 'references/a\nb.md', reason: 'path-control' },
    { name: 'a DEL character', path: 'references/a\u007f.md', reason: 'path-control' },
    { name: 'a NEL C1 control character', path: 'read\u0085me', reason: 'path-control' },
    { name: 'a CSI C1 control character', path: 'references/a\u009b.md', reason: 'path-control' },
    { name: 'an unpaired high surrogate', path: 'bad\ud800', reason: 'path-not-well-formed' },
    { name: 'an unpaired low surrogate', path: 'references/tail\udfff.md', reason: 'path-not-well-formed' },
    { name: 'a trailing slash', path: 'references/', reason: 'path-trailing-slash' },
    { name: 'an empty segment', path: 'references//a.md', reason: 'path-empty-segment' },
    { name: 'a dot segment', path: './notes.md', reason: 'path-traversal' },
    { name: 'a leading parent segment', path: '../notes.md', reason: 'path-traversal' },
    { name: 'a nested parent segment', path: 'references/../a.md', reason: 'path-traversal' },
    { name: 'a non-NFC path', path: 'references/e\u0301.md', reason: 'path-not-nfc' },
  ];

  for (const item of cases) {
    it(`refuses ${item.name} as invalid-path ${item.reason}`, () => {
      expectRefusal([...minimalTree(), entry(item.path, utf8('x'))], 'invalid-path', item.reason);
    });
  }

  it('reports the first per-entry refusal in input order', () => {
    const symlink: SkillTreeEntry = { path: 'references/link.md', type: 'symlink' };
    const early = validateSkillTree([...minimalTree(), symlink, entry('references//a.md', utf8('x'))]);
    expect(early).toMatchObject({ ok: false, code: 'unsupported-entry', reason: 'entry-symlink' });
    const late = validateSkillTree([...minimalTree(), entry('references//a.md', utf8('x')), symlink]);
    expect(late).toMatchObject({ ok: false, code: 'invalid-path', reason: 'path-empty-segment' });
  });

  it('reports path-backslash for a drive path with backslashes, since backslash precedes colon', () => {
    // The brief orders "any backslash" before "a drive prefix / `:`"; a colon
    // with no backslash (C:/...) is the path-absolute case in the table above.
    expectRefusal([...minimalTree(), entry('C:\\data\\notes.md', utf8('x'))], 'invalid-path', 'path-backslash');
    expectRefusal([...minimalTree(), entry('C:/data/notes.md', utf8('x'))], 'invalid-path', 'path-absolute');
  });

  it('refuses a directory entry with a trailing slash even when it carries no bytes', () => {
    expectRefusal([...minimalTree(), { path: 'references/' }], 'invalid-path', 'path-trailing-slash');
  });
});

describe('malformed Unicode and control characters', () => {
  it('refuses an unpaired surrogate as invalid-path path-not-well-formed in either half of the range', () => {
    expectRefusal([...minimalTree(), entry('bad\ud800', utf8('x'))], 'invalid-path', 'path-not-well-formed');
    expectRefusal([...minimalTree(), entry('references/tail\udfff.md', utf8('x'))], 'invalid-path', 'path-not-well-formed');
  });

  it('refuses the full Cc category: C0, DEL and C1 controls as invalid-path path-control', () => {
    expectRefusal([...minimalTree(), entry('read\u0005me', utf8('x'))], 'invalid-path', 'path-control');
    expectRefusal([...minimalTree(), entry('read\u0085me', utf8('x'))], 'invalid-path', 'path-control');
    expectRefusal([...minimalTree(), entry('read\u009bme', utf8('x'))], 'invalid-path', 'path-control');
    expectRefusal([...minimalTree(), entry('read\u009fme', utf8('x'))], 'invalid-path', 'path-control');
  });

  it('accepts a valid supplementary character in a path', () => {
    const path = 'references/astra\u{20000}.md';
    const manifest = manifestOf([...minimalTree(), entry(path, utf8('x'))]);
    expect(manifest.files.map((file) => file.path)).toContain(path);
    expect(manifest.files.find((file) => file.path === path)?.size).toBe(1);
  });
});

describe('path limits', () => {
  it('accepts a path of exactly 255 UTF-16 code units and refuses 256', () => {
    const atCap = 'a'.repeat(SKILL_TREE_MAX_PATH_LENGTH);
    expect(atCap).toHaveLength(255);
    const manifest = manifestOf([...minimalTree(), entry(atCap, utf8('x'))]);
    expect(manifest.files.map((file) => file.path)).toContain(atCap);

    const overCap = 'a'.repeat(SKILL_TREE_MAX_PATH_LENGTH + 1);
    expect(overCap).toHaveLength(256);
    expectRefusal([...minimalTree(), entry(overCap, utf8('x'))], 'invalid-path', 'path-too-long');
  });

  it('accepts a path of depth 12 and refuses depth 13', () => {
    const atCap = 'a/b/c/d/e/f/g/h/i/j/k/f.txt';
    expect(atCap.split('/')).toHaveLength(SKILL_TREE_MAX_PATH_DEPTH);
    expect(manifestOf([...minimalTree(), entry(atCap, utf8('x'))]).files.map((file) => file.path)).toContain(atCap);

    const overCap = 'a/b/c/d/e/f/g/h/i/j/k/l/f.txt';
    expect(overCap.split('/')).toHaveLength(SKILL_TREE_MAX_PATH_DEPTH + 1);
    expectRefusal([...minimalTree(), entry(overCap, utf8('x'))], 'invalid-path', 'path-too-deep');
  });

  it('refuses a path far over both limits before any prefix walk', () => {
    const huge = 'segment/'.repeat(20_000);
    expect(huge).toHaveLength(160_000);
    expect(huge.split('/')).toHaveLength(20_001);
    expectRefusal([...minimalTree(), entry(huge, utf8('x'))], 'invalid-path', 'path-too-long');

    const deepWithinLength = 'a/'.repeat(20) + 'f.txt';
    expect(deepWithinLength.length).toBeLessThanOrEqual(SKILL_TREE_MAX_PATH_LENGTH);
    expectRefusal([...minimalTree(), entry(deepWithinLength, utf8('x'))], 'invalid-path', 'path-too-deep');
  });
});

describe('whole-set limits', () => {
  /** A valid tree with exactly `count` entries, SKILL.md included; the rest are empty references. */
  function treeOfFiles(count: number): SkillTreeEntry[] {
    const entries: SkillTreeEntry[] = [entry('SKILL.md', utf8('# Skill\n'))];
    for (let index = 1; index < count; index += 1) entries.push(entry(`references/file-${index}.md`));
    return entries;
  }

  it('accepts 1000 files and refuses 1001 as limit-exceeded', () => {
    const atCap = treeOfFiles(SKILL_TREE_MAX_FILES);
    expect(atCap).toHaveLength(1000);
    const manifest = manifestOf(atCap);
    expect(manifest.files).toHaveLength(1000);
    expect(manifest.files[0]?.path).toBe('SKILL.md');

    const overCap = treeOfFiles(SKILL_TREE_MAX_FILES + 1);
    expect(overCap).toHaveLength(1001);
    expectRefusal(overCap, 'limit-exceeded', /file-count/);
  });

  it('accepts a file of exactly 2 MiB and refuses 2 MiB + 1', () => {
    const atCap = new Uint8Array(SKILL_TREE_MAX_FILE_BYTES);
    const manifest = manifestOf([...minimalTree(), entry('assets/big.bin', atCap)]);
    expect(manifest.files.find((file) => file.path === 'assets/big.bin')?.size).toBe(2_097_152);

    const overCap = new Uint8Array(SKILL_TREE_MAX_FILE_BYTES + 1);
    expectRefusal([...minimalTree(), entry('assets/big.bin', overCap)], 'limit-exceeded', /file-size/);
  });

  it('accepts a total of exactly 16 MiB and refuses 16 MiB + 1', () => {
    // SKILL.md is empty so the tree lands on the byte exactly; 8 x 2 MiB blobs.
    const atCap: SkillTreeEntry[] = [entry('SKILL.md')];
    for (let index = 0; index < 8; index += 1) {
      atCap.push(entry(`assets/blob-${index}.bin`, new Uint8Array(SKILL_TREE_MAX_FILE_BYTES)));
    }
    expect(atCap).toHaveLength(9);
    const manifest = manifestOf(atCap);
    const total = manifest.files.reduce((sum, file) => sum + file.size, 0);
    expect(total).toBe(SKILL_TREE_MAX_TOTAL_BYTES);
    expect(total).toBe(16_777_216);

    const overCap: SkillTreeEntry[] = [...atCap, entry('assets/one-more.bin', new Uint8Array(1))];
    expectRefusal(overCap, 'limit-exceeded', /total-bytes/);
  });
});

describe('whole-set refusals', () => {
  it('refuses the same path twice, even with identical bytes, as duplicate-path', () => {
    expectRefusal(
      [...minimalTree(), entry('references/a.md', utf8('same')), entry('references/a.md', utf8('same'))],
      'duplicate-path',
      'duplicate-path:references/a.md',
    );
    expectRefusal(
      [...minimalTree(), entry('references/a.md', utf8('one')), entry('references/a.md', utf8('two'))],
      'duplicate-path',
      /^duplicate-path:/,
    );
  });

  it('refuses a second root SKILL.md as duplicate-path', () => {
    expectRefusal(
      [entry('SKILL.md', utf8('# One\n')), entry('SKILL.md', utf8('# Two\n'))],
      'duplicate-path',
      'duplicate-path:SKILL.md',
    );
  });

  it('refuses a case-fold collision as path-conflict', () => {
    expectRefusal(
      [...minimalTree(), entry('References/A.md', utf8('one')), entry('references/a.md', utf8('two'))],
      'path-conflict',
      /^path-conflict:/,
    );
  });

  it('refuses an NFC alias collision as path-conflict', () => {
    expectRefusal(
      [...minimalTree(), entry('references/e\u0301.md', utf8('one')), entry('references/\u00e9.md', utf8('two'))],
      'path-conflict',
      /^path-conflict:/,
    );
  });

  it('refuses a file and a directory prefix in either input order as path-conflict', () => {
    expectRefusal(
      [...minimalTree(), entry('references/a', utf8('file')), entry('references/a/b.md', utf8('child'))],
      'path-conflict',
      /^path-conflict:/,
    );
    expectRefusal(
      [...minimalTree(), entry('references/a/b.md', utf8('child')), entry('references/a', utf8('file'))],
      'path-conflict',
      /^path-conflict:/,
    );
  });

  it('requires a root SKILL.md and refuses a nested one', () => {
    expectRefusal([entry('references/a.md', utf8('x'))], 'missing-skill-md', 'skill-md-missing');
    expectRefusal([], 'missing-skill-md', 'skill-md-missing');
    expectRefusal([entry('skill.md', utf8('# Not the root SKILL.md\n'))], 'missing-skill-md', 'skill-md-missing');
    expectRefusal([entry('nested/SKILL.md', utf8('# Nested only\n'))], 'missing-skill-md', 'skill-md-missing');
    expectRefusal(
      [...minimalTree(), entry('sub/SKILL.md', utf8('# Second\n'))],
      'duplicate-skill-md',
      'skill-md-duplicate:sub/SKILL.md',
    );
    expectRefusal(
      [...minimalTree(), entry('references/SKILL.md', utf8('# Second\n'))],
      'duplicate-skill-md',
      'skill-md-duplicate:references/SKILL.md',
    );
  });
});

describe('Unicode case folding conflicts', () => {
  // Pairs that Unicode 16 Default Case Folding equates but plain
  // toLowerCase() leaves apart: sharp s, final sigma, the ffi ligature, micro
  // sign, capital sharp s, and a Deseret capital and its small letter.
  const aliases: Array<{ name: string; first: string; second: string }> = [
    { name: 'sharp s', first: 'straße.md', second: 'STRASSE.md' },
    { name: 'final sigma', first: 'Σ.txt', second: 'ς.txt' },
    { name: 'ffi ligature', first: 'ﬃ.md', second: 'FFI.md' },
    { name: 'micro sign', first: 'µ.md', second: 'μ.md' },
    { name: 'capital sharp s', first: 'ẞ.md', second: 'ss.md' },
    { name: 'Deseret capital', first: '\u{10400}.md', second: '\u{10428}.md' },
  ];

  for (const item of aliases) {
    it(`refuses the ${item.name} alias pair in either input order`, () => {
      expectRefusal(
        [...minimalTree(), entry(item.first, utf8('one')), entry(item.second, utf8('two'))],
        'path-conflict',
        /^path-conflict:/,
      );
      expectRefusal(
        [...minimalTree(), entry(item.second, utf8('two')), entry(item.first, utf8('one'))],
        'path-conflict',
        /^path-conflict:/,
      );
      expect(manifestOf([...minimalTree(), entry(item.first, utf8('one'))]).files.map((file) => file.path)).toContain(
        item.first,
      );
      expect(manifestOf([...minimalTree(), entry(item.second, utf8('two'))]).files.map((file) => file.path)).toContain(
        item.second,
      );
    });
  }

  it('refuses file and directory prefix conflicts across case folding in either input order', () => {
    expectRefusal(
      [...minimalTree(), entry('straße', utf8('file')), entry('STRASSE/child.md', utf8('child'))],
      'path-conflict',
      /^path-conflict:/,
    );
    expectRefusal(
      [...minimalTree(), entry('STRASSE/child.md', utf8('child')), entry('straße', utf8('file'))],
      'path-conflict',
      /^path-conflict:/,
    );
    expectRefusal(
      [...minimalTree(), entry('Σ/child.md', utf8('child')), entry('ς', utf8('file'))],
      'path-conflict',
      /^path-conflict:/,
    );
    expectRefusal(
      [...minimalTree(), entry('ς', utf8('file')), entry('Σ/child.md', utf8('child'))],
      'path-conflict',
      /^path-conflict:/,
    );
  });
});

describe('unsupported entries', () => {
  it('refuses a symlink as unsupported-entry entry-symlink, never reading bytes', () => {
    expectRefusal(
      [...minimalTree(), { path: 'references/link.md', type: 'symlink' }],
      'unsupported-entry',
      'entry-symlink',
    );
    expectRefusal(
      [...minimalTree(), { path: 'references/link.md', type: 'symlink', bytes: utf8('/etc/passwd') }],
      'unsupported-entry',
      'entry-symlink',
    );
  });

  it('refuses a special entry as unsupported-entry entry-special', () => {
    expectRefusal(
      [...minimalTree(), { path: 'references/fifo', type: 'special' }],
      'unsupported-entry',
      'entry-special',
    );
    const unknownType = { path: 'references/fifo', type: 'fifo', bytes: utf8('x') } as unknown as SkillTreeEntry;
    expectRefusal([...minimalTree(), unknownType], 'unsupported-entry', 'entry-special');
  });

  it('refuses a file entry without bytes as unsupported-entry entry-file-no-bytes', () => {
    expectRefusal([...minimalTree(), { path: 'references/data.bin' }], 'unsupported-entry', 'entry-file-no-bytes');
    expectRefusal(
      [...minimalTree(), { path: 'references/data.bin', type: 'file' }],
      'unsupported-entry',
      'entry-file-no-bytes',
    );
  });
});

describe('acceptance and manifest shape', () => {
  it('accepts arbitrary safe support paths, nested data and binary content without dropping them', () => {
    const binary = new Uint8Array([0, 1, 2, 255, 128]);
    const entries: SkillTreeEntry[] = [
      ...minimalTree(),
      entry('data/nested/dir/table.csv', utf8('a,b\n1,2\n')),
      entry('assets/logo.svg', utf8('<svg/>')),
      entry('references/deep/notes.json', utf8('{"a":1}\n')),
      entry('LICENSE', utf8('MIT\n')),
      entry('binary.bin', binary),
      entry('scripts/run.sh', utf8('#!/bin/sh\n'), { executable: true }),
    ];
    const manifest = manifestOf(entries);
    expect(manifest.files).toHaveLength(entries.length);
    const byPath = new Map(manifest.files.map((file) => [file.path, file]));
    expect(byPath.get('data/nested/dir/table.csv')).toMatchObject({ kind: 'other', mediaType: 'application/octet-stream' });
    expect(byPath.get('assets/logo.svg')).toMatchObject({ kind: 'asset', mediaType: 'application/octet-stream' });
    expect(byPath.get('references/deep/notes.json')).toMatchObject({ kind: 'reference', mediaType: 'application/json' });
    expect(byPath.get('LICENSE')).toMatchObject({ kind: 'license', mediaType: 'text/plain' });
    expect(byPath.get('binary.bin')).toMatchObject({ kind: 'other', size: 5, executable: false });
    expect(byPath.get('binary.bin')?.sha256).toBe(createHash('sha256').update(binary).digest('hex'));
    expect(byPath.get('scripts/run.sh')).toMatchObject({ kind: 'script', executable: true, mediaType: 'text/x-shellscript' });
  });

  it('sorts the manifest by UTF-8 byte order, not UTF-16 code units', () => {
    const entries = [...minimalTree(), entry('\u{1F600}.md', utf8('emoji')), entry('\uFF5C.md', utf8('fullwidth'))];
    const manifest = manifestOf(entries);
    expect(manifest.files.map((file) => file.path)).toEqual(['SKILL.md', '\uFF5C.md', '\u{1F600}.md']);
    // The two orders differ on this fixture, so the assertion above is load-bearing.
    expect(['\u{1F600}.md', '\uFF5C.md'].sort()).toEqual(['\u{1F600}.md', '\uFF5C.md']);
  });

  it('does not mutate its input entries', () => {
    const entries = fixtureEntries('v1');
    const snapshot = entries.map((item) => `${item.path}:${item.bytes?.length}:${String(item.executable)}`);
    validateSkillTree(entries);
    expect(entries.map((item) => `${item.path}:${item.bytes?.length}:${String(item.executable)}`)).toEqual(snapshot);
  });
});
