// ---------------------------------------------------------------------------
// Private skill package storage keys and helpers (#1906, milestone 17 "Install
// and reuse Agent Skills across Knowledge agents", Phase 1 "Package format and
// access").
//
// Pure module: the two disjoint key namespaces a package's bytes live under
// (upload staging and an immutable final snapshot), the typed storage errors
// the service raises, and the small validation helpers both share. No Nest,
// no Prisma, no filesystem: the service owns database rows and object I/O, and
// the sweeper shares the staging key builder and cleanup marker.
//
// Nothing here accepts a key from a client, and no key or object version id is
// ever returned in a public shape — keys exist only in `objectPointers` and
// inside the service. Error messages are fixed strings: a miss in one tenant
// and a miss in another carry the same type and the same message.
// ---------------------------------------------------------------------------
import { createHash } from 'node:crypto';
import { SKILL_FILE_KINDS } from '@knowledge/contracts/ai/skills';
import type { SkillFileDescriptor } from '@knowledge/contracts/ai/skills';
import { SKILL_TREE_MAX_PATH_DEPTH, SKILL_TREE_MAX_PATH_LENGTH } from './skill-tree.js';

/** Durable marker for a claimed job whose staging purge has not completed yet. */
export const SKILL_STAGING_CLEANUP_PENDING = 'staging-purge-pending';

/**
 * The server-private pointer recorded for one manifest path in `object_pointers`.
 * The column is a JSON object `{ entries: SkillObjectPointer[] }` whose entries
 * carry `path` as data, never as an object key: the column CHECK requires a
 * JSON object, while Prisma drops an own `__proto__` key when serializing or
 * reading JSON, and `__proto__` is a valid manifest path.
 */
export interface SkillObjectPointer {
  /** The manifest path this object holds bytes for. */
  path: string;
  /** Full object key, always under the version's own prefix. */
  key: string;
  /** Bucket version id the row was verified against; null when versioning is off. */
  versionId: string | null;
}

/**
 * The referenced installation, version row, manifest path, object or object
 * version does not exist (or the version belongs to a different installation).
 * The message is fixed so one tenant's miss is indistinguishable from another's.
 */
export class SkillStorageMissingError extends Error {
  constructor() {
    super('skill storage object not found');
    this.name = 'SkillStorageMissingError';
  }
}

/**
 * Stored data disagrees with what was recorded: a size or SHA-256 mismatch, a
 * malformed manifest or pointer map, a pointer key outside the version's own
 * prefix, or a candidate row whose manifest differs for the same digest.
 * The message names no key, workspace id or version id.
 */
export class SkillStorageCorruptError extends Error {
  constructor() {
    super('skill storage data is corrupt');
    this.name = 'SkillStorageCorruptError';
  }
}

/**
 * The target or input cannot hold private skill bytes: a built-in installation
 * (shipped with the release, no tenant), an installation that belongs to
 * another workspace, or an invalid identifier/path. The message names no
 * key, workspace id or version id.
 */
export class SkillStorageTargetError extends Error {
  constructor() {
    super('skill storage target is not eligible');
    this.name = 'SkillStorageTargetError';
  }
}

/** Whether `value` is well-formed Unicode: false for an unpaired surrogate (ES2024 `String.prototype.isWellFormed`). */
function isWellFormed(value: string): boolean {
  return (value as string & { isWellFormed(): boolean }).isWellFormed();
}

/** Whether `value` holds a Unicode Cc control character (C0, DEL or C1). */
function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/** The stored `object_pointers` JSON object envelope. */
interface SkillObjectPointerEnvelope {
  entries: SkillObjectPointer[];
}

/** A plain JSON object (no array, class instance or prototype-carrying value). */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

/**
 * Whether `value` can stand as one path segment in a server-generated key: a
 * non-empty, well-formed string of at most 200 characters with no whitespace,
 * control character, slash, backslash, or `.`/`..` segment. Scope ids and
 * upload ids are UUIDs; validation here is what keeps a request-supplied id
 * from escaping the prefix it is placed in.
 */
export function skillStorageSegment(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200) return false;
  if (!isWellFormed(value)) return false;
  if (value === '.' || value === '..') return false;
  if (value.includes('/') || value.includes('\\')) return false;
  if (/\s/.test(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) return false;
  }
  return true;
}

/**
 * Whether `value` is a valid manifest path: a POSIX path relative to the
 * package root, following the same rules as `skill-tree.ts`'s path validator
 * (no leading `/`, backslash, `:`, control character, trailing `/`, empty,
 * `.` or `..` segment, non-NFC form, over 255 code units or over 12 segments).
 */
export function isSkillManifestPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (!isWellFormed(value)) return false;
  if (value.startsWith('/') || value.includes('\\') || value.includes(':') || hasControlChar(value)) return false;
  if (value.endsWith('/')) return false;
  const segments = value.split('/');
  if (segments.includes('')) return false;
  if (segments.some((segment) => segment === '.' || segment === '..')) return false;
  if (value.normalize('NFC') !== value) return false;
  if (value.length > SKILL_TREE_MAX_PATH_LENGTH) return false;
  return segments.length <= SKILL_TREE_MAX_PATH_DEPTH;
}

/**
 * Upload staging prefix:
 * `workspaces/{workspaceId}/skills/staging/{uploadId}` (`uploadId` is the
 * `SkillImportJob` id). Deliberately not nested under the installation:
 * `skill_import_jobs.installation_id` is `ON DELETE SET NULL`, while the
 * job's workspace id and upload id survive installation deletion, so a pending
 * cleanup can always rebuild this prefix. Structurally disjoint from
 * {@link skillVersionPrefix}, so cleaning staging can never touch a version.
 * Callers that purge this prefix must append `/` so a shorter id or an id
 * sharing a prefix string can never match another upload's objects.
 */
export function skillStagingPrefix(workspaceId: string, uploadId: string): string {
  if (!skillStorageSegment(workspaceId) || !skillStorageSegment(uploadId)) {
    throw new SkillStorageTargetError();
  }
  return `workspaces/${workspaceId}/skills/staging/${uploadId}`;
}

/** All immutable versions of one installation. Purge only after removal commits. */
export function skillVersionsPrefix(workspaceId: string, installationId: string): string {
  if (!skillStorageSegment(workspaceId) || !skillStorageSegment(installationId)) throw new SkillStorageTargetError();
  return `workspaces/${workspaceId}/skills/installations/${installationId}/versions`;
}

/**
 * Immutable final snapshot prefix:
 * `workspaces/{workspaceId}/skills/installations/{installationId}/versions/{versionId}`.
 * A version's objects are written once under a fresh `versionId` and are never
 * swept by staging cleanup. A caller purging a candidate prefix appends `/`
 * so the boundary is part of the match.
 */
export function skillVersionPrefix(workspaceId: string, installationId: string, versionId: string): string {
  if (!skillStorageSegment(versionId)) throw new SkillStorageTargetError();
  return `${skillVersionsPrefix(workspaceId, installationId)}/${versionId}`;
}

/**
 * `${prefix}/${path}` for a validated manifest path. Both the prefix and the
 * path are validated here so no caller can join a traversal or an absolute
 * path onto a prefix.
 */
export function skillObjectKey(prefix: string, path: string): string {
  if (!isSkillStoragePrefix(prefix)) throw new SkillStorageTargetError();
  if (!isSkillManifestPath(path)) throw new SkillStorageTargetError();
  return `${prefix}/${path}`;
}

/**
 * Whether `prefix` is a safe relative key prefix made of validated single
 * segments: no leading or trailing slash, no empty segment, no `.`/`..`
 * traversal, no backslash, control character or whitespace in a segment.
 */
function isSkillStoragePrefix(prefix: unknown): prefix is string {
  if (typeof prefix !== 'string' || prefix.length === 0) return false;
  if (prefix.startsWith('/') || prefix.endsWith('/') || prefix.includes('\\')) return false;
  return prefix.split('/').every((segment) => skillStorageSegment(segment));
}

/** Lowercase hex SHA-256 of the bytes — the encoding a descriptor records. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** UTF-8 byte order — the manifest's sort order and the digest's line order. */
function compareUtf8(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/**
 * A sorted copy of `files` in UTF-8 byte order of path. The comparator matches
 * `skill-tree.ts`'s digest ordering, so a manifest handed in any order stores
 * and hashes identically to the validator's own sorted manifest.
 */
export function sortSkillManifest(files: readonly SkillFileDescriptor[]): SkillFileDescriptor[] {
  return [...files].sort((a, b) => compareUtf8(a.path, b.path));
}

/**
 * Whether `value` has the complete `SkillFileDescriptor` shape: a valid
 * manifest path, a kind from `SKILL_FILE_KINDS`, a non-negative safe-integer
 * size, a lowercase-hex 64-character SHA-256, a non-empty media type and a
 * boolean executable flag. Only those six own keys are accepted, so an extra
 * key is refused rather than ignored.
 */
export function isSkillFileDescriptor(value: unknown): value is SkillFileDescriptor {
  if (!isPlainRecord(value)) return false;
  if (Object.keys(value).length !== 6) return false;
  if (typeof value.path !== 'string' || !isSkillManifestPath(value.path)) return false;
  if (typeof value.kind !== 'string' || !(SKILL_FILE_KINDS as readonly string[]).includes(value.kind)) return false;
  if (typeof value.size !== 'number' || !Number.isSafeInteger(value.size) || value.size < 0) return false;
  if (typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sha256)) return false;
  if (typeof value.mediaType !== 'string' || value.mediaType.length === 0) return false;
  return typeof value.executable === 'boolean';
}

/**
 * Whether a stored `manifest` JSON value deep-equals the expected sorted
 * descriptors field by field (`path`, `kind`, `size`, `sha256`, `mediaType`,
 * `executable`, in order). Used to tell an idempotent retry from a same-digest
 * row that describes different files (which is corruption, never a no-op).
 */
export function sameSkillManifest(stored: unknown, expected: readonly SkillFileDescriptor[]): boolean {
  if (!Array.isArray(stored) || stored.length !== expected.length) return false;
  for (let index = 0; index < expected.length; index += 1) {
    const actual = stored[index];
    const want = expected[index];
    if (want === undefined || !isPlainRecord(actual)) return false;
    if (Object.keys(actual).length !== 6) return false;
    if (actual.path !== want.path || actual.kind !== want.kind || actual.size !== want.size) return false;
    if (actual.sha256 !== want.sha256 || actual.mediaType !== want.mediaType) return false;
    if (actual.executable !== want.executable) return false;
  }
  return true;
}

/**
 * Parse a stored `manifest` JSON value into validated descriptors, throwing
 * {@link SkillStorageCorruptError} when it is not an array of well-formed
 * descriptors with unique paths. Used by the reader: a malformed manifest is
 * corruption, never a missing path.
 */
export function readSkillManifest(value: unknown): SkillFileDescriptor[] {
  if (!Array.isArray(value)) throw new SkillStorageCorruptError();
  const seen = new Set<string>();
  const files: SkillFileDescriptor[] = [];
  for (const item of value) {
    if (!isSkillFileDescriptor(item)) throw new SkillStorageCorruptError();
    if (seen.has(item.path)) throw new SkillStorageCorruptError();
    seen.add(item.path);
    files.push(item);
  }
  return files;
}

/**
 * Parse a stored `object_pointers` JSON value into a map keyed by manifest
 * path, throwing {@link SkillStorageCorruptError} when it is not the
 * `{ entries: [...] }` envelope, or when any entry is not a complete pointer
 * ({@link isSkillObjectPointer}) or paths repeat. Entries carry `path` as
 * data, so a `Map` keeps every path (including `__proto__`) intact. The
 * version-prefix rule on a pointer key belongs to the reader, which alone
 * knows the expected prefix.
 */
export function readSkillObjectPointers(value: unknown): Map<string, SkillObjectPointer> {
  if (!isPlainRecord(value) || Object.keys(value).length !== 1 || !Array.isArray(value.entries)) {
    throw new SkillStorageCorruptError();
  }
  const pointers = new Map<string, SkillObjectPointer>();
  for (const entry of (value as unknown as SkillObjectPointerEnvelope).entries) {
    if (!isSkillObjectPointer(entry)) throw new SkillStorageCorruptError();
    if (pointers.has(entry.path)) throw new SkillStorageCorruptError();
    pointers.set(entry.path, entry);
  }
  return pointers;
}

/**
 * Whether `value` is exactly one recorded pointer: a plain object with the
 * three own keys `path` (a valid manifest path), `key` (non-empty string) and
 * `versionId` (non-empty string or null), and nothing else.
 */
export function isSkillObjectPointer(value: unknown): value is SkillObjectPointer {
  if (!isPlainRecord(value)) return false;
  if (Object.keys(value).length !== 3) return false;
  if (typeof value.path !== 'string' || !isSkillManifestPath(value.path)) return false;
  if (typeof value.key !== 'string' || value.key.length === 0) return false;
  if (value.versionId === null) return true;
  return typeof value.versionId === 'string' && value.versionId.length > 0;
}
