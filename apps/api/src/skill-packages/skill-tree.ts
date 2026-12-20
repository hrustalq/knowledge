// ---------------------------------------------------------------------------
// Portable skill package tree validator and content digest (#1903, milestone
// 17 "Install and reuse Agent Skills across Knowledge agents").
//
// One source-independent validator over an ordered sequence of entries, before
// any source (ZIP, tarball, folder listing) converts its result to a map. It
// returns a sorted manifest and one SHA-256 for the whole tree. Archive
// decoding lives elsewhere (#1907 owns the ZIP adapter and calls this).
//
// Pure TypeScript: no Nest, no fs, no database, no network, no ZIP decoding.
// The vocabulary (SkillFileDescriptor, SkillFileKind, SkillPackageErrorCode)
// comes from @knowledge/contracts/ai/skills (#1901) so the refusals and the
// manifest read the same everywhere.
// ---------------------------------------------------------------------------
import { createHash } from 'node:crypto';
import type { SkillFileDescriptor, SkillFileKind, SkillPackageErrorCode } from '@knowledge/contracts/ai/skills';

/** The most entries one package tree may carry; cap + 1 is `limit-exceeded`, never a skipped file. */
export const SKILL_TREE_MAX_FILES = 1000;

/** The largest single file accepted, in actual bytes: 2 MiB. */
export const SKILL_TREE_MAX_FILE_BYTES = 2_097_152;

/** The largest complete tree accepted, in actual bytes: 16 MiB. */
export const SKILL_TREE_MAX_TOTAL_BYTES = 16_777_216;

/** Path length ceiling in UTF-16 code units (`path.length`). */
export const SKILL_TREE_MAX_PATH_LENGTH = 255;

/** Path depth ceiling in `/`-separated segments. */
export const SKILL_TREE_MAX_PATH_DEPTH = 12;

/**
 * The version of the tree digest encoding. It is written into the hashed
 * header, so a future change to the encoding can never collide with v1.
 */
export const SKILL_TREE_DIGEST_VERSION = 1;

export interface SkillTreeEntry {
  /** Path relative to the package root, as the source supplied it (ZIP entries arrive here after #1907 strips the enclosing folder). */
  path: string;
  /** Default `file`. `symlink` and `special` are refused, never read. */
  type?: 'file' | 'symlink' | 'special';
  /** Required for `file`; ignored for the refused kinds. */
  bytes?: Uint8Array;
  /** Source permission bit; default false. */
  executable?: boolean;
}

export interface SkillTreeManifest {
  /** Sorted by path in UTF-8 byte order; every file, binary included. */
  files: SkillFileDescriptor[];
  /** SHA-256 hex of the versioned tree encoding (see {@link skillTreeDigest}). */
  digest: string;
}

export type SkillTreeValidation =
  | { ok: true; manifest: SkillTreeManifest }
  | { ok: false; code: SkillPackageErrorCode; reason: string };

/** The digest header prefix, versioned: `knowledge.skill-tree.v1`. */
const DIGEST_HEADER = `knowledge.skill-tree.v${SKILL_TREE_DIGEST_VERSION}`;

/** The media types the package format pins, keyed by lowercase extension. */
const MEDIA_TYPES: Record<string, string> = {
  '.md': 'text/markdown',
  '.png': 'image/png',
  '.py': 'text/x-python',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.json': 'application/json',
  '.txt': 'text/plain',
  '.sh': 'text/x-shellscript',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
};

/** Whether `value` holds a C0 control (`\u0000`–`\u001f`) or DEL (`\u007f`): never legal in a package path. */
function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** UTF-8 byte order — the manifest's sort order and the digest's line order. */
function compareUtf8(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/** The fold a conflict is judged on: Unicode NFC, then full lower-casing. */
function foldPath(path: string): string {
  return path.normalize('NFC').toLowerCase();
}

/**
 * The file kind for one package path, derived from the path alone and never
 * from the bytes: `SKILL.md` (root) is `skill-md`, root `LICENSE` is
 * `license`, `references/*`, `templates/*`, `assets/*` and `scripts/*` map to
 * their directory's kind, `agents/openai.yaml` is `agent-config`, and every
 * other safe support path is `other`. A nested `LICENSE` is `other` — only the
 * root license file is recognised.
 */
export function classifySkillFilePath(path: string): SkillFileKind {
  if (path === 'SKILL.md') return 'skill-md';
  if (path === 'LICENSE') return 'license';
  if (path.startsWith('references/')) return 'reference';
  if (path.startsWith('templates/')) return 'template';
  if (path.startsWith('assets/')) return 'asset';
  if (path.startsWith('scripts/')) return 'script';
  if (path === 'agents/openai.yaml') return 'agent-config';
  return 'other';
}

/**
 * The media type for one package path: root `LICENSE` (and `.txt`) read as
 * `text/plain`, the pinned extensions map to their types (`.yaml` and `.yml`
 * alike; the extension is matched case-insensitively), and everything else —
 * including a path with no extension — is `application/octet-stream`. The
 * lookup uses only the last path segment, so a dot in a directory name never
 * reads as the file's extension.
 */
export function mediaTypeForSkillPath(path: string): string {
  if (path === 'LICENSE') return 'text/plain';
  const base = path.slice(path.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return 'application/octet-stream';
  const extension = base.slice(dot).toLowerCase();
  return MEDIA_TYPES[extension] ?? 'application/octet-stream';
}

/**
 * The versioned, order-insensitive tree digest: SHA-256 hex of the encoding
 *
 *     knowledge.skill-tree.v1\n
 *     path\0mode\0size\0sha256\n
 *     …
 *
 * one line per file in UTF-8 byte order (`mode` is `100755` when executable,
 * else `100644`; `size` decimal; `sha256` lowercase hex). Paths cannot hold a
 * control byte or newline, so the encoding is unambiguous. `files` is sorted on
 * a copy before hashing, so an unsorted manifest and the validator's sorted one
 * produce the same digest; nothing else — entry order, directory entries,
 * timestamps, source URLs — enters the hash.
 */
export function skillTreeDigest(files: readonly SkillFileDescriptor[]): string {
  const sorted = [...files].sort((a, b) => compareUtf8(a.path, b.path));
  let encoding = `${DIGEST_HEADER}\n`;
  for (const file of sorted) {
    const mode = file.executable ? '100755' : '100644';
    encoding += `${file.path}\0${mode}\0${file.size}\0${file.sha256}\n`;
  }
  return createHash('sha256').update(encoding, 'utf8').digest('hex');
}

/**
 * The stable reason a path is refused, or null when it is safe. The checks
 * run in a fixed order so a composite bad path reports one reason
 * predictably: empty, absolute, backslash, `:` (a Windows drive prefix or an
 * NTFS alternate data stream, reported as `path-absolute`), control character,
 * trailing slash, empty segment, `.`/`..` segment, non-NFC, too long, too deep.
 */
function pathRefusal(path: string): string | null {
  if (path === '') return 'path-empty';
  if (path.startsWith('/')) return 'path-absolute';
  if (path.includes('\\')) return 'path-backslash';
  if (path.includes(':')) return 'path-absolute';
  if (hasControlChar(path)) return 'path-control';
  if (path.endsWith('/')) return 'path-trailing-slash';
  const segments = path.split('/');
  if (segments.includes('')) return 'path-empty-segment';
  if (segments.some((segment) => segment === '.' || segment === '..')) return 'path-traversal';
  if (path.normalize('NFC') !== path) return 'path-not-nfc';
  if (path.length > SKILL_TREE_MAX_PATH_LENGTH) return 'path-too-long';
  if (segments.length > SKILL_TREE_MAX_PATH_DEPTH) return 'path-too-deep';
  return null;
}

/** The refusal shape; every refusal carries a stable code and a non-empty reason. */
function refuse(code: SkillPackageErrorCode, reason: string): SkillTreeValidation {
  return { ok: false, code, reason };
}

/**
 * The whole-set rules that cannot be decided entry by entry, run before any
 * per-entry path check so an aliased or duplicate path reads as
 * `path-conflict`/`duplicate-path` rather than whatever the first entry's own
 * path would report. Returns the first refusal in input order, or null.
 */
function wholeSetRefusal(entries: readonly SkillTreeEntry[]): SkillTreeValidation | null {
  // `duplicate-path` first: the same path twice, even with identical bytes.
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.path)) return refuse('duplicate-path', `duplicate-path:${entry.path}`);
    seen.add(entry.path);
  }

  // `path-conflict`: two distinct paths equal after NFC + lower-casing, or one
  // a directory prefix of another (file `a` and file `a/b`).
  const foldedFirst = new Map<string, string>();
  for (const entry of entries) {
    const path = entry.path;
    const folded = foldPath(path);
    const clash = foldedFirst.get(folded);
    if (clash !== undefined) return refuse('path-conflict', `path-conflict:${clash}|${path}`);
    for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1)) {
      const ancestor = foldedFirst.get(foldPath(path.slice(0, slash)));
      if (ancestor !== undefined) return refuse('path-conflict', `path-conflict:${ancestor}|${path}`);
    }
    for (const [existingFolded, existingPath] of foldedFirst) {
      if (existingFolded.startsWith(`${folded}/`)) {
        return refuse('path-conflict', `path-conflict:${existingPath}|${path}`);
      }
    }
    foldedFirst.set(folded, path);
  }

  // Root `SKILL.md` is required exactly once; any other basename `SKILL.md`
  // in any directory is a duplicate. Missing root wins over a nested-only
  // tree, which is a package with no root SKILL.md at all.
  if (!seen.has('SKILL.md')) return refuse('missing-skill-md', 'skill-md-missing');
  for (const entry of entries) {
    if (entry.path !== 'SKILL.md' && entry.path.endsWith('/SKILL.md')) {
      return refuse('duplicate-skill-md', `skill-md-duplicate:${entry.path}`);
    }
  }
  return null;
}

/**
 * Validate one complete package tree and return its sorted manifest plus the
 * content digest. Refuses with a stable `code` and non-empty `reason`; never
 * skips or drops an entry, so an oversized file is an error and an incomplete
 * tree cannot pass.
 *
 * Check order (first refusal wins):
 *
 * 1. whole-set: the file-count cap, `duplicate-path`, `path-conflict`, then
 *    `missing-skill-md` / `duplicate-skill-md`;
 * 2. per entry in input order: `unsupported-entry` (`entry-symlink`,
 *    `entry-special`), `invalid-path` (see the path rules), then
 *    `entry-file-no-bytes`, then `limit-exceeded` for the per-file and running
 *    total caps.
 *
 * Caps are compared against actual bytes and counts, never declared metadata.
 * Exact caps pass; cap + 1 fails. `SKILL.md` content is not decoded here — the
 * parser (#1902) owns its bytes; only its path and presence are checked.
 */
export function validateSkillTree(entries: readonly SkillTreeEntry[]): SkillTreeValidation {
  if (entries.length > SKILL_TREE_MAX_FILES) {
    return refuse('limit-exceeded', `file-count: ${entries.length} exceeds ${SKILL_TREE_MAX_FILES}`);
  }

  const wholeSet = wholeSetRefusal(entries);
  if (wholeSet !== null) return wholeSet;

  let totalBytes = 0;
  const files: SkillFileDescriptor[] = [];
  for (const entry of entries) {
    const type = entry.type ?? 'file';
    if (type === 'symlink') return refuse('unsupported-entry', 'entry-symlink');
    if (type !== 'file') return refuse('unsupported-entry', 'entry-special');

    // Path validity comes before the bytes check so a directory entry — a
    // trailing `/`, typically carrying no bytes — is refused as
    // `invalid-path` `path-trailing-slash` rather than `entry-file-no-bytes`.
    const pathReason = pathRefusal(entry.path);
    if (pathReason !== null) return refuse('invalid-path', pathReason);

    const bytes = entry.bytes;
    if (bytes === undefined) return refuse('unsupported-entry', 'entry-file-no-bytes');

    if (bytes.length > SKILL_TREE_MAX_FILE_BYTES) {
      return refuse('limit-exceeded', `file-size: ${entry.path} is ${bytes.length} bytes, limit ${SKILL_TREE_MAX_FILE_BYTES}`);
    }
    totalBytes += bytes.length;
    if (totalBytes > SKILL_TREE_MAX_TOTAL_BYTES) {
      return refuse('limit-exceeded', `total-bytes: ${totalBytes} exceeds ${SKILL_TREE_MAX_TOTAL_BYTES}`);
    }

    files.push({
      path: entry.path,
      kind: classifySkillFilePath(entry.path),
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      mediaType: mediaTypeForSkillPath(entry.path),
      executable: entry.executable === true,
    });
  }

  files.sort((a, b) => compareUtf8(a.path, b.path));
  return { ok: true, manifest: { files, digest: skillTreeDigest(files) } };
}
