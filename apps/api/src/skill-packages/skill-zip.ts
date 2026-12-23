// ---------------------------------------------------------------------------
// Bounded ZIP-to-skill-package adapter (#1907, milestone 17 "Install and reuse
// Agent Skills across Knowledge agents", Phase 2 "Source adapters").
//
// One pure, in-memory decoder: archive bytes in, a validated portable skill
// package out (enclosing folder name, declared root name, file entries, the
// sorted tree manifest with its digest, and the parsed SKILL.md). Nothing is
// extracted to disk and nothing is written anywhere — no `node:fs`, no
// `node:path`, no Nest, no database, no network. A `.zip` nested inside the
// package stays an ordinary file whose bytes are hashed by the tree
// validator; it is never decoded recursively.
//
// The archive is inspected structurally before a single byte is inflated: the
// End Of Central Directory record and every central directory entry are read
// from the buffer, and names, entry types, duplicates and declared limits are
// refused before any map keyed by name can exist (fflate's `unzipSync` map
// would silently collapse duplicate names). Each local file header is then
// checked against its central record — the local name must be byte-identical,
// the flags must agree on encryption / data-descriptor / UTF-8 and the method
// must match, and the local sizes must match unless the data-descriptor bit 3
// is set (then the central sizes are authoritative and the local sizes may be
// zero). Entry data ranges must stay inside the archive and before the
// central directory, and must not overlap each other.
//
// Inflate is bounded inside the inflater itself: each deflated payload is
// handed to Node's raw inflate with `maxOutputLength` set to the declared
// uncompressed size (a one-byte ceiling for a declared zero, which Node
// refuses as a cap), so a lying header cannot make zlib allocate or produce
// more than that ceiling; the exceeding-stream error becomes
// `archive-size-mismatch`, and the final length must still equal the declared
// length exactly. `info: true` also reports how many input bytes the stream
// consumed, and that must equal the declared compressed payload length — a
// stream that stops early and leaves trailing bytes unconsumed is refused as
// `archive-malformed`. That is why `common/unzip-bounded.ts` (`unzipSync` with
// a declared-size output buffer) is deliberately not reused for the inflate
// pass: fflate truncates to that buffer silently and hides the mismatch.
//
// Every file's decoded bytes are verified against the CRC-32 in its central
// directory record (`archive-crc-mismatch` on disagreement), and the local
// header's CRC must equal that value unless the data-descriptor bit 3 is set.
// With bit 3, the descriptor that follows the compressed payload — with or
// without its optional `0x08074b50` signature — must carry the central CRC
// and both sizes, and the descriptor is included in the entry's range so it
// cannot be replaced by another header. Extra-field blocks that end in a
// partial header or declare bytes past the block are refused as malformed.
//
// ZIP64 is refused (`archive-zip64-unsupported`), encryption is refused
// (`archive-encrypted`), only stored (method 0) and deflate (method 8) are
// accepted, and only names carrying the UTF-8 flag are decoded as UTF-8 — an
// unflagged name with any byte >= 0x80 is refused (`path-non-utf8`) instead of
// being guessed as CP437. The full original entry path is checked against the
// shared path syntax rules (including `:` and non-NFC) before layout B strips
// an enclosing folder or a directory entry is skipped.
//
// Root resolution accepts exactly two layouts: SKILL.md at the archive root
// (`folderName` null), or SKILL.md directly inside the one enclosing directory
// that holds every file entry (`folderName` is that directory, stripped from
// every path). Anything else is `missing-skill-md`, `duplicate-skill-md` or
// `ambiguous-root`. The stripped tree is validated by `validateSkillTree`
// (#1903) and SKILL.md is parsed by `parseSkillManifest` (#1902); their
// refusals pass through unchanged.
// ---------------------------------------------------------------------------

import { crc32, inflateRawSync } from 'node:zlib';
import type { SkillPackageErrorCode } from '@knowledge/contracts/ai/skills';
import { parseSkillManifest, type ParsedSkillManifest } from './skill-manifest.js';
import {
  SKILL_TREE_MAX_FILE_BYTES,
  SKILL_TREE_MAX_FILES,
  SKILL_TREE_MAX_PATH_DEPTH,
  SKILL_TREE_MAX_PATH_LENGTH,
  SKILL_TREE_MAX_TOTAL_BYTES,
  validateSkillTree,
  type SkillTreeEntry,
  type SkillTreeManifest,
} from './skill-tree.js';

/** Hard cap on the compressed archive input: 24 MiB. A longer input is refused before it is parsed. */
export const SKILL_ZIP_MAX_ARCHIVE_BYTES = 25_165_824;

/** The decoded, validated package: everything the caller needs to install one skill. */
export interface SkillZipPackage {
  /** Physical enclosing folder name when the archive had one; null when SKILL.md sat at the archive root. */
  folderName: string | null;
  /** Declared name from SKILL.md (`skill.virtualRoot`) — the install root. */
  rootName: string;
  /** Validated file entries, paths relative to the package root (archive order), bytes preserved exactly. */
  entries: SkillTreeEntry[];
  /** Sorted file descriptors and the tree digest produced by `validateSkillTree`. */
  manifest: SkillTreeManifest;
  /** Parsed SKILL.md: metadata, exact body, warnings and `explicitOnly`. */
  skill: ParsedSkillManifest;
}

/** The adapter's answer: a complete package, or a stable refusal. */
export type SkillZipResult =
  | { ok: true; package: SkillZipPackage }
  | { ok: false; code: SkillPackageErrorCode; reason: string };

/** A refusal carrying one of the closed package error codes and a stable reason. */
type Refusal = { ok: false; code: SkillPackageErrorCode; reason: string };

/**
 * Total central-directory entries (files, directories and skipped types)
 * allowed: the file cap plus the 100 directory entries a normal archive adds.
 */
const SKILL_ZIP_MAX_ENTRIES = SKILL_TREE_MAX_FILES + 100;

/** Little-endian record signatures read from the archive. */
const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const DATA_DESCRIPTOR_SIGNATURE = 0x08074b50;

/** Data-descriptor lengths: CRC-32 plus both 32-bit sizes, with or without the optional signature. */
const DATA_DESCRIPTOR_BYTES = 12;
const DATA_DESCRIPTOR_SIGNED_BYTES = 16;

/** The only extra-field header id that marks ZIP64; refused rather than parsed. */
const ZIP64_EXTRA_ID = 0x0001;

/** Fixed record sizes and the maximum EOCD comment length. */
const EOCD_MIN_BYTES = 22;
const EOCD_MAX_COMMENT_BYTES = 0xffff;
const CENTRAL_HEADER_MIN_BYTES = 46;
const LOCAL_HEADER_MIN_BYTES = 30;

/** General purpose flag bits this adapter reads. */
const FLAG_ENCRYPTED = 0x0001;
const FLAG_DATA_DESCRIPTOR = 0x0008;
const FLAG_STRONG_ENCRYPTION = 0x0040;
const FLAG_UTF8_NAME = 0x0800;

/** Flag bits that must agree between the local header and the central record. */
const HEADER_FLAG_MASK = FLAG_ENCRYPTED | FLAG_DATA_DESCRIPTOR | FLAG_STRONG_ENCRYPTION | FLAG_UTF8_NAME;

/** 16-bit and 32-bit ZIP64 sentinels in the EOCD / central record. */
const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffffffff;

/** Unix file-type mask and the type values the adapter distinguishes. */
const TYPE_MASK = 0o170000;
const TYPE_REGULAR = 0o100000;
const TYPE_DIRECTORY = 0o040000;
const TYPE_SYMLINK = 0o120000;

/** Execute-bit mask inside the unix permission bits. */
const EXECUTE_BITS = 0o111;

/** Strict UTF-8 decoder for names; invalid bytes are refused, never replaced. `ignoreBOM` keeps a BOM literal. */
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** One central-directory entry that survived the structural pass. */
interface ZipRecord {
  /** Raw name bytes from the central record, compared byte-for-byte with the local header. */
  nameBytes: Uint8Array;
  /** Path relative to the archive root (trailing slash removed), as the central record named it. */
  path: string;
  /** True for a directory entry (trailing `/` or `S_IFDIR`) — validated, skipped, never emitted. */
  directory: boolean;
  /** General purpose flags from the central record. */
  flags: number;
  /** Stored (0) or deflate (8). */
  method: number;
  /** CRC-32 of the uncompressed file bytes from the central record (authoritative). */
  crc32: number;
  /** Declared compressed size from the central record (authoritative). */
  compressedSize: number;
  /** Declared uncompressed size from the central record (authoritative). */
  uncompressedSize: number;
  /** Central directory offset of the local file header. */
  localOffset: number;
  /** Unix permission bits from the high 16 bits of `externalFileAttributes`. */
  mode: number;
  /** Offset of the compressed data inside the archive, set by the local-header pass. */
  dataStart: number;
}

/** One decoded file entry after inflation: path relative to the archive root and exact bytes. */
interface DecodedFile {
  path: string;
  bytes: Uint8Array;
  executable: boolean;
}

/** Builds a refusal without repeating its shape at every branch. */
function refuse(code: SkillPackageErrorCode, reason: string): Refusal {
  return { ok: false, code, reason };
}

/**
 * Finds the single End Of Central Directory record that ends exactly at the
 * end of the buffer: the signature must sit 22 bytes plus its comment before
 * the end and the comment length must account for every remaining byte. Runs
 * backwards from the last possible position over at most the 64 KiB a comment
 * can occupy; `null` when no such record exists (empty, garbage or truncated
 * input, or a record whose comment length disagrees with the remaining bytes).
 */
function findEndOfCentralDirectory(view: DataView, length: number): number | null {
  if (length < EOCD_MIN_BYTES) return null;
  const lowest = Math.max(0, length - EOCD_MIN_BYTES - EOCD_MAX_COMMENT_BYTES);
  for (let offset = length - EOCD_MIN_BYTES; offset >= lowest; offset -= 1) {
    if (view.getUint32(offset, true) !== EOCD_SIGNATURE) continue;
    if (view.getUint16(offset + 20, true) !== length - offset - EOCD_MIN_BYTES) continue;
    return offset;
  }
  return null;
}

/** Result of walking one extra-field block: clean, ZIP64-bearing or structurally incomplete. */
type ExtraFieldStatus = 'ok' | 'zip64' | 'malformed';

/**
 * Walks each `(id, size, data)` triple in the extra block `[start, start +
 * length)`. A ZIP64 header (id `0x0001`) is reported `zip64` — refused rather
 * than parsed; a trailing partial header or a payload that declares bytes past
 * the end of the block is `malformed` instead of reading as a clean block.
 */
function extraFieldStatus(view: DataView, start: number, length: number): ExtraFieldStatus {
  let cursor = 0;
  while (cursor < length) {
    if (cursor + 4 > length) return 'malformed';
    const id = view.getUint16(start + cursor, true);
    const size = view.getUint16(start + cursor + 2, true);
    if (id === ZIP64_EXTRA_ID) return 'zip64';
    cursor += 4 + size;
    if (cursor > length) return 'malformed';
  }
  return 'ok';
}

/** The refusal for a non-clean extra-field status, or `null` when the block is clean. */
function extraFieldRefusal(status: ExtraFieldStatus): Refusal | null {
  if (status === 'zip64') return refuse('invalid-manifest', 'archive-zip64-unsupported');
  if (status === 'malformed') return refuse('invalid-manifest', 'archive-malformed');
  return null;
}

/**
 * Decodes one entry name from its central-directory bytes. With the UTF-8
 * flag (bit 11) the bytes must be strictly valid UTF-8; without it only
 * pure-ASCII bytes are accepted — any byte >= 0x80 is `path-non-utf8` rather
 * than an encoding guess. A BOM, if present, stays a literal character.
 */
function decodeEntryName(nameBytes: Uint8Array, flags: number): { ok: true; name: string } | Refusal {
  if ((flags & FLAG_UTF8_NAME) === 0) {
    for (let index = 0; index < nameBytes.length; index += 1) {
      if (nameBytes[index] >= 0x80) return refuse('invalid-path', 'path-non-utf8');
    }
  }
  try {
    return { ok: true, name: STRICT_UTF8.decode(nameBytes) };
  } catch {
    return refuse('invalid-path', 'path-non-utf8');
  }
}

/**
 * Whether `value` holds a Unicode `Cc` control character — C0 (`\u0000`–
 * `\u001f`), DEL (`\u007f`) or C1 (`\u0080`–`\u009f`). Never legal in a
 * package path; NUL is the common one.
 */
function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/**
 * The path-syntax refusal for one normalized ZIP entry name, or `null` when
 * the path is safe to hand to `validateSkillTree`. Check order is fixed so a
 * composite bad name reports one reason predictably: empty, leading `/`,
 * backslash, `:` (a Windows drive prefix or an alternate data stream, reported
 * as `path-absolute`), control character, trailing slash, length over 255,
 * empty segment (`a//b`), `.` or `..` segment, non-NFC, depth over 12. It
 * mirrors the shared tree syntax rules so layout B's enclosing folder and
 * skipped directory entries are checked on the full original path before any
 * component is stripped or discarded; lone surrogates cannot reach here
 * because the strict UTF-8 decoder refuses them first.
 */
function zipPathRefusal(path: string): string | null {
  if (path === '') return 'path-empty';
  if (path.startsWith('/')) return 'path-absolute';
  if (path.includes('\\')) return 'path-backslash';
  if (path.includes(':')) return 'path-absolute';
  if (hasControlChar(path)) return 'path-control';
  if (path.endsWith('/')) return 'path-trailing-slash';
  if (path.length > SKILL_TREE_MAX_PATH_LENGTH) return 'path-too-long';
  const segments = path.split('/');
  if (segments.includes('')) return 'path-empty-segment';
  if (segments.some((segment) => segment === '.' || segment === '..')) return 'path-traversal';
  if (path.normalize('NFC') !== path) return 'path-not-nfc';
  if (segments.length > SKILL_TREE_MAX_PATH_DEPTH) return 'path-too-deep';
  return null;
}

/** Shape returned by `inflateRawSync` with `info: true` (`@types/node` omits this overload). */
interface InflateInfo {
  buffer: Buffer;
  engine: { bytesWritten: number };
}

/**
 * A bounded deflate decode of one entry through Node's raw inflater: the
 * output ceiling is passed to zlib as `maxOutputLength` equal to the declared
 * uncompressed size (one byte for a declared zero, since Node refuses a zero
 * cap), so the inflater itself stops instead of expanding a lying stream into
 * memory. `info: true` exposes the engine's input counter, which must equal
 * the declared compressed length — a complete DEFLATE stream followed by
 * trailing bytes inside the declared payload is refused rather than accepted
 * on the strength of the earlier output. Node's `ERR_BUFFER_TOO_LARGE` means
 * the stream exceeds the declared size and is refused as
 * `archive-size-mismatch`, as is any shorter output; malformed deflate
 * streams, an empty payload or an incompletely consumed payload are
 * `archive-malformed`. Returns freshly allocated bytes on success; never
 * touches the input buffer.
 */
function inflateBounded(compressed: Uint8Array, expectedBytes: number): { ok: true; bytes: Uint8Array } | Refusal {
  if (compressed.length === 0) return refuse('invalid-manifest', 'archive-malformed');

  const maxOutputLength = expectedBytes === 0 ? 1 : expectedBytes;
  let result: InflateInfo;
  try {
    result = inflateRawSync(compressed, { maxOutputLength, info: true }) as unknown as InflateInfo;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
      return refuse('invalid-manifest', 'archive-size-mismatch');
    }
    return refuse('invalid-manifest', 'archive-malformed');
  }
  if (result.engine.bytesWritten !== compressed.length) {
    return refuse('invalid-manifest', 'archive-malformed');
  }
  const inflated = result.buffer;
  if (inflated.length !== expectedBytes) return refuse('invalid-manifest', 'archive-size-mismatch');
  const bytes = new Uint8Array(inflated.length);
  bytes.set(inflated);
  return { ok: true, bytes };
}

/**
 * Reads the data descriptor that follows a compressed payload when general
 * purpose bit 3 is set: an optional `0x08074b50` signature followed by the
 * CRC-32 and both 32-bit sizes (12 or 16 bytes, little-endian). The values
 * must equal the central directory record — the authoritative copy — and the
 * descriptor must fit before the central directory; a missing or truncated
 * descriptor is `archive-malformed`, contradicting values (or bytes occupied
 * by another header) are `archive-inconsistent-headers`.
 */
function parseDataDescriptor(
  view: DataView,
  start: number,
  limit: number,
  record: ZipRecord,
): { ok: true; length: number } | Refusal {
  const matches = (offset: number): boolean =>
    view.getUint32(offset, true) === record.crc32 &&
    view.getUint32(offset + 4, true) === record.compressedSize &&
    view.getUint32(offset + 8, true) === record.uncompressedSize;

  if (
    start + DATA_DESCRIPTOR_SIGNED_BYTES <= limit &&
    view.getUint32(start, true) === DATA_DESCRIPTOR_SIGNATURE &&
    matches(start + 4)
  ) {
    return { ok: true, length: DATA_DESCRIPTOR_SIGNED_BYTES };
  }
  if (start + DATA_DESCRIPTOR_BYTES <= limit && matches(start)) {
    return { ok: true, length: DATA_DESCRIPTOR_BYTES };
  }
  if (start + DATA_DESCRIPTOR_BYTES > limit) return refuse('invalid-manifest', 'archive-malformed');
  return refuse('invalid-manifest', 'archive-inconsistent-headers');
}

/**
 * Validates every local file header against its central record, bounds every
 * data range inside the archive and before the central directory, and keeps
 * entries from overlapping. Sets `record.dataStart` for the inflate pass.
 *
 * Order per record: the header must sit wholly before the central directory
 * with the local signature; the local name must be byte-identical to the
 * central name; the flags must agree on encryption, data-descriptor and UTF-8
 * bits and the method must match; local extra fields must be complete; CRC
 * and sizes must match unless bit 3 is set, where the local CRC and sizes may
 * be zero (or match) and the central values are authoritative; the compressed
 * data range must end before the central directory, and a bit-3 entry's data
 * descriptor must follow immediately and agree with the central record. The
 * record's range includes its descriptor, so the overlap pass catches a next
 * header sitting in descriptor bytes. Any disagreement in names, flags,
 * method, CRC, sizes or descriptor values is `archive-inconsistent-headers`;
 * a range, incomplete extra block or missing descriptor is
 * `archive-malformed`.
 */
function validateLocalHeaders(
  bytes: Uint8Array,
  view: DataView,
  records: readonly ZipRecord[],
  centralOffset: number,
): Refusal | null {
  const ranges: Array<{ start: number; end: number }> = [];
  for (const record of records) {
    const offset = record.localOffset;
    if (offset + LOCAL_HEADER_MIN_BYTES > centralOffset || offset + LOCAL_HEADER_MIN_BYTES > bytes.length) {
      return refuse('invalid-manifest', 'archive-malformed');
    }
    if (view.getUint32(offset, true) !== LOCAL_SIGNATURE) {
      return refuse('invalid-manifest', 'archive-inconsistent-headers');
    }
    const localFlags = view.getUint16(offset + 6, true);
    const localMethod = view.getUint16(offset + 8, true);
    const localCrc32 = view.getUint32(offset + 14, true);
    const localCompressedSize = view.getUint32(offset + 18, true);
    const localUncompressedSize = view.getUint32(offset + 22, true);
    const localNameLength = view.getUint16(offset + 26, true);
    const localExtraLength = view.getUint16(offset + 28, true);

    const localNameStart = offset + LOCAL_HEADER_MIN_BYTES;
    const localNameEnd = localNameStart + localNameLength;
    const localHeaderEnd = localNameEnd + localExtraLength;
    if (localHeaderEnd > centralOffset) return refuse('invalid-manifest', 'archive-malformed');

    if (localNameLength !== record.nameBytes.length) {
      return refuse('invalid-manifest', 'archive-inconsistent-headers');
    }
    for (let index = 0; index < record.nameBytes.length; index += 1) {
      if (bytes[localNameStart + index] !== record.nameBytes[index]) {
        return refuse('invalid-manifest', 'archive-inconsistent-headers');
      }
    }
    if (((localFlags ^ record.flags) & HEADER_FLAG_MASK) !== 0) {
      return refuse('invalid-manifest', 'archive-inconsistent-headers');
    }
    if (localMethod !== record.method) {
      return refuse('invalid-manifest', 'archive-inconsistent-headers');
    }
    const localExtraRefusal = extraFieldRefusal(extraFieldStatus(view, localNameEnd, localExtraLength));
    if (localExtraRefusal !== null) return localExtraRefusal;

    const dataDescriptor = (record.flags & FLAG_DATA_DESCRIPTOR) !== 0;
    if (dataDescriptor) {
      const compressedAgrees = localCompressedSize === 0 || localCompressedSize === record.compressedSize;
      const uncompressedAgrees = localUncompressedSize === 0 || localUncompressedSize === record.uncompressedSize;
      const crcAgrees = localCrc32 === 0 || localCrc32 === record.crc32;
      if (!compressedAgrees || !uncompressedAgrees || !crcAgrees) {
        return refuse('invalid-manifest', 'archive-inconsistent-headers');
      }
    } else if (
      localCompressedSize !== record.compressedSize ||
      localUncompressedSize !== record.uncompressedSize ||
      localCrc32 !== record.crc32
    ) {
      return refuse('invalid-manifest', 'archive-inconsistent-headers');
    }

    const dataEnd = localHeaderEnd + record.compressedSize;
    if (dataEnd > centralOffset || dataEnd > bytes.length) {
      return refuse('invalid-manifest', 'archive-malformed');
    }
    let recordEnd = dataEnd;
    if (dataDescriptor) {
      const descriptor = parseDataDescriptor(view, dataEnd, centralOffset, record);
      if (!descriptor.ok) return descriptor;
      recordEnd = dataEnd + descriptor.length;
    }
    record.dataStart = localHeaderEnd;
    ranges.push({ start: offset, end: recordEnd });
  }

  ranges.sort((a, b) => a.start - b.start);
  for (let index = 1; index < ranges.length; index += 1) {
    const previous = ranges[index - 1];
    const current = ranges[index];
    if (current.start < previous.end) return refuse('invalid-manifest', 'archive-malformed');
  }
  return null;
}

/**
 * Decodes a manual ZIP upload into a validated skill package, purely in
 * memory. Never throws and never returns a partial package: malformed or
 * hostile input is `{ ok: false, code, reason }` with a stable kebab-case
 * reason.
 *
 * Refusals, in the order they are decided:
 *
 * 1. archive byte length over {@link SKILL_ZIP_MAX_ARCHIVE_BYTES} —
 *    `limit-exceeded` / `archive-too-large`; missing, misplaced or
 *    inconsistent End Of Central Directory, ZIP64 locator, ZIP64 sentinel
 *    fields or ZIP64 extra fields, a malformed extra-field block, or a
 *    multi-disk record — `invalid-manifest` / `archive-malformed` /
 *    `archive-zip64-unsupported`;
 * 2. per central entry: more than 1000 files or 1100 entries in total —
 *    `limit-exceeded` / `too-many-entries`; encryption flags —
 *    `invalid-manifest` / `archive-encrypted`; any method but stored (0) and
 *    deflate (8) — `invalid-manifest` / `archive-method-unsupported`; name
 *    decoding and path rules (including `:` and non-NFC, checked on the full
 *    original path before any enclosing folder is stripped or directory entry
 *    skipped) — `invalid-path` (`path-non-utf8`, `path-empty`,
 *    `path-absolute`, `path-backslash`, `path-control`, `path-trailing-slash`,
 *    `path-too-long`, `path-empty-segment`, `path-traversal`, `path-not-nfc`,
 *    `path-too-deep`); symlinks and
 *    special types —
 *    `unsupported-entry` / `entry-symlink` / `entry-special`, while directory
 *    entries (trailing `/` or `S_IFDIR`) are skipped and never emitted;
 *    repeated names — `duplicate-path` / `duplicate-path:<path>`, and a file
 *    and a directory sharing a name — `path-conflict`; a declared file size
 *    over 2 MiB — `limit-exceeded` / `file-too-large`; a declared total over
 *    16 MiB — `limit-exceeded` / `archive-too-large`; a stored entry whose
 *    two sizes differ — `invalid-manifest` / `archive-size-mismatch`;
 * 3. local headers: name / flags / method / size / CRC disagreement or a
 *    descriptor whose values disagree with the central record —
 *    `invalid-manifest` / `archive-inconsistent-headers`; an incomplete
 *    extra-field block, a missing or truncated descriptor, or ranges outside
 *    the buffer, past the central directory or overlapping (a data
 *    descriptor included) — `invalid-manifest` / `archive-malformed`;
 *    inflated length not equal to the declared size — `invalid-manifest` /
 *    `archive-size-mismatch`; a DEFLATE stream that leaves declared payload
 *    bytes unconsumed — `invalid-manifest` / `archive-malformed`; decoded
 *    bytes whose CRC-32 differs from the central record — `invalid-manifest` /
 *    `archive-crc-mismatch`;
 * 4. root resolution: no SKILL.md at the archive root or exactly one level
 *    deep — `missing-skill-md` / `skill-md-missing`; more than one candidate,
 *    or a root SKILL.md plus a nested one — `duplicate-skill-md` /
 *    `skill-md-duplicate:<path>`; an enclosing directory that does not hold
 *    every file entry — `invalid-manifest` / `ambiguous-root`;
 * 5. the stripped tree — `validateSkillTree`'s own refusal (for example
 *    `path-conflict`, `duplicate-skill-md`, `invalid-path` / `path-not-nfc`),
 *    then `parseSkillManifest`'s own refusal for the root `SKILL.md`.
 *
 * `folderName` is the physical enclosing directory of layout B and `null` for
 * layout A; `rootName` is always the declared name (`skill.virtualRoot`), and
 * `skill.folderName` carries the physical folder for provenance so a mismatch
 * warns with `folder-name-mismatch`.
 */
export function decodeSkillZip(bytes: Uint8Array): SkillZipResult {
  if (bytes.length > SKILL_ZIP_MAX_ARCHIVE_BYTES) {
    return refuse('limit-exceeded', 'archive-too-large');
  }
  if (bytes.length < EOCD_MIN_BYTES) return refuse('invalid-manifest', 'archive-malformed');

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findEndOfCentralDirectory(view, bytes.length);
  if (eocdOffset === null) return refuse('invalid-manifest', 'archive-malformed');

  // A ZIP64 locator sits immediately before the EOCD; refused, never parsed.
  if (eocdOffset >= 20 && view.getUint32(eocdOffset - 20, true) === ZIP64_LOCATOR_SIGNATURE) {
    return refuse('invalid-manifest', 'archive-zip64-unsupported');
  }

  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const centralDisk = view.getUint16(eocdOffset + 6, true);
  const entriesOnDisk = view.getUint16(eocdOffset + 8, true);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralSize = view.getUint32(eocdOffset + 12, true);
  const centralOffset = view.getUint32(eocdOffset + 16, true);

  if (
    totalEntries === UINT16_MAX ||
    entriesOnDisk === UINT16_MAX ||
    centralSize === UINT32_MAX ||
    centralOffset === UINT32_MAX
  ) {
    return refuse('invalid-manifest', 'archive-zip64-unsupported');
  }
  if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== totalEntries) {
    return refuse('invalid-manifest', 'archive-malformed');
  }
  if (centralOffset > eocdOffset || centralSize > eocdOffset - centralOffset) {
    return refuse('invalid-manifest', 'archive-malformed');
  }
  if (totalEntries > SKILL_ZIP_MAX_ENTRIES) {
    return refuse('limit-exceeded', 'too-many-entries');
  }

  const centralEnd = centralOffset + centralSize;
  const records: ZipRecord[] = [];
  /** Normalized path -> whether the earlier entry with that path was a directory. */
  const seenKinds = new Map<string, boolean>();
  const filePaths = new Set<string>();
  const directoryPaths = new Set<string>();
  let fileCount = 0;
  let totalUncompressedBytes = 0;
  let cursor = centralOffset;

  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + CENTRAL_HEADER_MIN_BYTES > centralEnd) {
      return refuse('invalid-manifest', 'archive-malformed');
    }
    if (view.getUint32(cursor, true) !== CENTRAL_SIGNATURE) {
      return refuse('invalid-manifest', 'archive-malformed');
    }
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const centralCrc = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const diskStart = view.getUint16(cursor + 34, true);
    const externalAttrs = view.getUint32(cursor + 38, true);
    const localOffset = view.getUint32(cursor + 42, true);

    const nameStart = cursor + CENTRAL_HEADER_MIN_BYTES;
    const nameEnd = nameStart + nameLength;
    const extraEnd = nameEnd + extraLength;
    const recordEnd = extraEnd + commentLength;
    if (recordEnd > centralEnd) return refuse('invalid-manifest', 'archive-malformed');
    cursor = recordEnd;

    if ((flags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTION)) !== 0) {
      return refuse('invalid-manifest', 'archive-encrypted');
    }
    if (method !== 0 && method !== 8) {
      return refuse('invalid-manifest', 'archive-method-unsupported');
    }
    if (diskStart !== 0) return refuse('invalid-manifest', 'archive-malformed');
    if (compressedSize === UINT32_MAX || uncompressedSize === UINT32_MAX) {
      return refuse('invalid-manifest', 'archive-zip64-unsupported');
    }
    const centralExtraRefusal = extraFieldRefusal(extraFieldStatus(view, nameEnd, extraLength));
    if (centralExtraRefusal !== null) return centralExtraRefusal;

    const nameBytes = bytes.subarray(nameStart, nameEnd);
    const decodedName = decodeEntryName(nameBytes, flags);
    if (!decodedName.ok) return decodedName;
    const rawName = decodedName.name;

    const trailingSlash = rawName.endsWith('/');
    const mode = (externalAttrs >>> 16) & 0xffff;
    const typeBits = mode & TYPE_MASK;
    if (typeBits === TYPE_SYMLINK) return refuse('unsupported-entry', 'entry-symlink');
    if (typeBits !== 0 && typeBits !== TYPE_DIRECTORY && typeBits !== TYPE_REGULAR) {
      return refuse('unsupported-entry', 'entry-special');
    }
    if (rawName.startsWith('/')) return refuse('invalid-path', 'path-absolute');
    const directory = trailingSlash || typeBits === TYPE_DIRECTORY;
    const normalized = trailingSlash ? rawName.slice(0, -1) : rawName;

    const pathReason = zipPathRefusal(normalized);
    if (pathReason !== null) return refuse('invalid-path', pathReason);

    const existingKind = seenKinds.get(normalized);
    if (existingKind !== undefined && existingKind !== directory) {
      const existingSuffix = existingKind ? '/' : '';
      const currentSuffix = directory ? '/' : '';
      return refuse('path-conflict', `path-conflict:${normalized}${existingSuffix}|${normalized}${currentSuffix}`);
    }
    if (existingKind !== undefined) {
      return refuse('duplicate-path', `duplicate-path:${normalized}`);
    }
    seenKinds.set(normalized, directory);

    if (directory) directoryPaths.add(normalized);

    if (!directory) {
      if (uncompressedSize > SKILL_TREE_MAX_FILE_BYTES) {
        return refuse('limit-exceeded', 'file-too-large');
      }
      totalUncompressedBytes += uncompressedSize;
      if (totalUncompressedBytes > SKILL_TREE_MAX_TOTAL_BYTES) {
        return refuse('limit-exceeded', 'archive-too-large');
      }
      if (method === 0 && compressedSize !== uncompressedSize) {
        return refuse('invalid-manifest', 'archive-size-mismatch');
      }
      fileCount += 1;
      if (fileCount > SKILL_TREE_MAX_FILES) {
        return refuse('limit-exceeded', 'too-many-entries');
      }
      filePaths.add(normalized);
    }

    records.push({
      nameBytes,
      path: normalized,
      directory,
      flags,
      method,
      crc32: centralCrc,
      compressedSize,
      uncompressedSize,
      localOffset,
      mode,
      dataStart: 0,
    });
  }
  if (cursor !== centralEnd) return refuse('invalid-manifest', 'archive-malformed');

  // A directory entry may not sit under, or share the name of, a file path.
  for (const directoryPath of directoryPaths) {
    let slash = directoryPath.indexOf('/');
    while (slash !== -1) {
      const prefix = directoryPath.slice(0, slash);
      if (filePaths.has(prefix)) {
        return refuse('path-conflict', `path-conflict:${prefix}|${directoryPath}/`);
      }
      slash = directoryPath.indexOf('/', slash + 1);
    }
  }

  const localRefusal = validateLocalHeaders(bytes, view, records, centralOffset);
  if (localRefusal !== null) return localRefusal;

  // Inflate every file with bounded output; directories carry nothing to emit.
  const files: DecodedFile[] = [];
  for (const record of records) {
    if (record.directory) continue;
    const compressed = bytes.subarray(record.dataStart, record.dataStart + record.compressedSize);
    let data: Uint8Array;
    if (record.method === 0) {
      data = compressed.slice();
    } else {
      const inflated = inflateBounded(compressed, record.uncompressedSize);
      if (!inflated.ok) return inflated;
      data = inflated.bytes;
    }
    const executable = (record.mode & EXECUTE_BITS) !== 0;
    if (crc32(data) !== record.crc32) return refuse('invalid-manifest', 'archive-crc-mismatch');
    files.push({ path: record.path, bytes: data, executable });
  }

  const rootSkill = files.find((file) => file.path === 'SKILL.md');
  const topSkills = files.filter((file) => {
    if (!file.path.endsWith('/SKILL.md')) return false;
    return !file.path.slice(0, -'/SKILL.md'.length).includes('/');
  });

  let folderName: string | null = null;
  let stripped: DecodedFile[];

  if (rootSkill !== undefined) {
    if (topSkills.length > 0) {
      return refuse('duplicate-skill-md', `skill-md-duplicate:${topSkills[0].path}`);
    }
    stripped = files;
  } else {
    if (topSkills.length === 0) return refuse('missing-skill-md', 'skill-md-missing');
    if (topSkills.length > 1) {
      return refuse('duplicate-skill-md', `skill-md-duplicate:${topSkills[1].path}`);
    }
    const candidate = topSkills[0];
    const enclosing = candidate.path.slice(0, -'/SKILL.md'.length);
    const prefix = `${enclosing}/`;
    for (const file of files) {
      if (!file.path.startsWith(prefix)) return refuse('invalid-manifest', 'ambiguous-root');
    }
    for (const directoryPath of directoryPaths) {
      if (directoryPath.split('/')[0] !== enclosing) {
        return refuse('invalid-manifest', 'ambiguous-root');
      }
    }
    folderName = enclosing;
    stripped = files.map((file) => ({
      path: file.path.slice(prefix.length),
      bytes: file.bytes,
      executable: file.executable,
    }));
  }

  const treeEntries: SkillTreeEntry[] = stripped.map((file) => ({
    path: file.path,
    type: 'file',
    bytes: file.bytes,
    executable: file.executable,
  }));

  const validated = validateSkillTree(treeEntries);
  if (!validated.ok) return { ok: false, code: validated.code, reason: validated.reason };

  const skillEntry = treeEntries.find((entry) => entry.path === 'SKILL.md');
  if (skillEntry === undefined || skillEntry.bytes === undefined) {
    return refuse('missing-skill-md', 'skill-md-missing');
  }
  const parsed = parseSkillManifest({ rootName: folderName, bytes: skillEntry.bytes });
  if (!parsed.ok) return parsed;

  return {
    ok: true,
    package: {
      folderName,
      rootName: parsed.manifest.virtualRoot,
      entries: treeEntries,
      manifest: validated.manifest,
      skill: parsed.manifest,
    },
  };
}
