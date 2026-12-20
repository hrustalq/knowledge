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

/**
 * Whether `value` holds a control character of Unicode category `Cc` — C0
 * (`\u0000`–`\u001f`), DEL (`\u007f`) or C1 (`\u0080`–`\u009f`): never legal
 * in a package path.
 */
function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/** UTF-8 byte order — the manifest's sort order and the digest's line order. */
function compareUtf8(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/**
 * `value.isWellFormed()` (ES2024, present in every Node this API supports):
 * false for a string holding an unpaired surrogate, which survives JavaScript
 * but encodes to U+FFFD in UTF-8 and is rejected by PostgreSQL's JSONB. The
 * cast exists only because the workspace typechecks against the ES2023 lib,
 * which does not declare the method.
 */
function isWellFormed(value: string): boolean {
  return (value as string & { isWellFormed(): boolean }).isWellFormed();
}

/**
 * Unicode 16.0 Default Case Folding overrides — every code point whose full
 * case fold (`CaseFolding.txt`, statuses C and F) differs from its single-code
 * point `toLowerCase()`. `from=target` tokens, targets are `.`-separated hex
 * code points; the identity entries keep code points a runtime `toLowerCase()`
 * changes but Unicode 16 folding leaves alone (Cherokee capitals). Generated
 * from https://www.unicode.org/Public/16.0.0/ucd/CaseFolding.txt: `ß`→`ss`,
 * `ẞ`→`ss`, `ς`→`σ`, `µ`→`μ`, the Greek iota-subscript forms and the
 * `ﬀ`-style ligatures live here.
 */
const CASE_FOLD_OVERRIDE_TOKENS = [
  'b5=3bc df=73.73 149=2bc.6e 17f=73 1f0=6a.30c 345=3b9 390=3b9.308.301 3b0=3c5.308.301 3c2=3c3',
  '3d0=3b2 3d1=3b8 3d5=3c6 3d6=3c0 3f0=3ba 3f1=3c1 3f5=3b5 587=565.582 13a0=13a0 13a1=13a1',
  '13a2=13a2 13a3=13a3 13a4=13a4 13a5=13a5 13a6=13a6 13a7=13a7 13a8=13a8 13a9=13a9 13aa=13aa',
  '13ab=13ab 13ac=13ac 13ad=13ad 13ae=13ae 13af=13af 13b0=13b0 13b1=13b1 13b2=13b2 13b3=13b3',
  '13b4=13b4 13b5=13b5 13b6=13b6 13b7=13b7 13b8=13b8 13b9=13b9 13ba=13ba 13bb=13bb 13bc=13bc',
  '13bd=13bd 13be=13be 13bf=13bf 13c0=13c0 13c1=13c1 13c2=13c2 13c3=13c3 13c4=13c4 13c5=13c5',
  '13c6=13c6 13c7=13c7 13c8=13c8 13c9=13c9 13ca=13ca 13cb=13cb 13cc=13cc 13cd=13cd 13ce=13ce',
  '13cf=13cf 13d0=13d0 13d1=13d1 13d2=13d2 13d3=13d3 13d4=13d4 13d5=13d5 13d6=13d6 13d7=13d7',
  '13d8=13d8 13d9=13d9 13da=13da 13db=13db 13dc=13dc 13dd=13dd 13de=13de 13df=13df 13e0=13e0',
  '13e1=13e1 13e2=13e2 13e3=13e3 13e4=13e4 13e5=13e5 13e6=13e6 13e7=13e7 13e8=13e8 13e9=13e9',
  '13ea=13ea 13eb=13eb 13ec=13ec 13ed=13ed 13ee=13ee 13ef=13ef 13f0=13f0 13f1=13f1 13f2=13f2',
  '13f3=13f3 13f4=13f4 13f5=13f5 13f8=13f0 13f9=13f1 13fa=13f2 13fb=13f3 13fc=13f4 13fd=13f5',
  '1c80=432 1c81=434 1c82=43e 1c83=441 1c84=442 1c85=442 1c86=44a 1c87=463 1c88=a64b 1e96=68.331',
  '1e97=74.308 1e98=77.30a 1e99=79.30a 1e9a=61.2be 1e9b=1e61 1e9e=73.73 1f50=3c5.313',
  '1f52=3c5.313.300 1f54=3c5.313.301 1f56=3c5.313.342 1f80=1f00.3b9 1f81=1f01.3b9 1f82=1f02.3b9',
  '1f83=1f03.3b9 1f84=1f04.3b9 1f85=1f05.3b9 1f86=1f06.3b9 1f87=1f07.3b9 1f88=1f00.3b9',
  '1f89=1f01.3b9 1f8a=1f02.3b9 1f8b=1f03.3b9 1f8c=1f04.3b9 1f8d=1f05.3b9 1f8e=1f06.3b9',
  '1f8f=1f07.3b9 1f90=1f20.3b9 1f91=1f21.3b9 1f92=1f22.3b9 1f93=1f23.3b9 1f94=1f24.3b9',
  '1f95=1f25.3b9 1f96=1f26.3b9 1f97=1f27.3b9 1f98=1f20.3b9 1f99=1f21.3b9 1f9a=1f22.3b9',
  '1f9b=1f23.3b9 1f9c=1f24.3b9 1f9d=1f25.3b9 1f9e=1f26.3b9 1f9f=1f27.3b9 1fa0=1f60.3b9',
  '1fa1=1f61.3b9 1fa2=1f62.3b9 1fa3=1f63.3b9 1fa4=1f64.3b9 1fa5=1f65.3b9 1fa6=1f66.3b9',
  '1fa7=1f67.3b9 1fa8=1f60.3b9 1fa9=1f61.3b9 1faa=1f62.3b9 1fab=1f63.3b9 1fac=1f64.3b9',
  '1fad=1f65.3b9 1fae=1f66.3b9 1faf=1f67.3b9 1fb2=1f70.3b9 1fb3=3b1.3b9 1fb4=3ac.3b9 1fb6=3b1.342',
  '1fb7=3b1.342.3b9 1fbc=3b1.3b9 1fbe=3b9 1fc2=1f74.3b9 1fc3=3b7.3b9 1fc4=3ae.3b9 1fc6=3b7.342',
  '1fc7=3b7.342.3b9 1fcc=3b7.3b9 1fd2=3b9.308.300 1fd3=3b9.308.301 1fd6=3b9.342 1fd7=3b9.308.342',
  '1fe2=3c5.308.300 1fe3=3c5.308.301 1fe4=3c1.313 1fe6=3c5.342 1fe7=3c5.308.342 1ff2=1f7c.3b9',
  '1ff3=3c9.3b9 1ff4=3ce.3b9 1ff6=3c9.342 1ff7=3c9.342.3b9 1ffc=3c9.3b9 a7ce=a7ce a7d2=a7d2',
  'a7d4=a7d4 a7dd=a7dd a7e2=a7e2 ab6c=ab6c ab6d=ab6d ab70=13a0 ab71=13a1 ab72=13a2 ab73=13a3',
  'ab74=13a4 ab75=13a5 ab76=13a6 ab77=13a7 ab78=13a8 ab79=13a9 ab7a=13aa ab7b=13ab ab7c=13ac',
  'ab7d=13ad ab7e=13ae ab7f=13af ab80=13b0 ab81=13b1 ab82=13b2 ab83=13b3 ab84=13b4 ab85=13b5',
  'ab86=13b6 ab87=13b7 ab88=13b8 ab89=13b9 ab8a=13ba ab8b=13bb ab8c=13bc ab8d=13bd ab8e=13be',
  'ab8f=13bf ab90=13c0 ab91=13c1 ab92=13c2 ab93=13c3 ab94=13c4 ab95=13c5 ab96=13c6 ab97=13c7',
  'ab98=13c8 ab99=13c9 ab9a=13ca ab9b=13cb ab9c=13cc ab9d=13cd ab9e=13ce ab9f=13cf aba0=13d0',
  'aba1=13d1 aba2=13d2 aba3=13d3 aba4=13d4 aba5=13d5 aba6=13d6 aba7=13d7 aba8=13d8 aba9=13d9',
  'abaa=13da abab=13db abac=13dc abad=13dd abae=13de abaf=13df abb0=13e0 abb1=13e1 abb2=13e2',
  'abb3=13e3 abb4=13e4 abb5=13e5 abb6=13e6 abb7=13e7 abb8=13e8 abb9=13e9 abba=13ea abbb=13eb',
  'abbc=13ec abbd=13ed abbe=13ee abbf=13ef fb00=66.66 fb01=66.69 fb02=66.6c fb03=66.66.69',
  'fb04=66.66.6c fb05=73.74 fb06=73.74 fb13=574.576 fb14=574.565 fb15=574.56b fb16=57e.576',
  'fb17=574.56d 16ea0=16ea0 16ea1=16ea1 16ea2=16ea2 16ea3=16ea3 16ea4=16ea4 16ea5=16ea5 16ea6=16ea6',
  '16ea7=16ea7 16ea8=16ea8 16ea9=16ea9 16eaa=16eaa 16eab=16eab 16eac=16eac 16ead=16ead 16eae=16eae',
  '16eaf=16eaf 16eb0=16eb0 16eb1=16eb1 16eb2=16eb2 16eb3=16eb3 16eb4=16eb4 16eb5=16eb5 16eb6=16eb6',
  '16eb7=16eb7 16eb8=16eb8 1df40=1df40 1df48=1df48 1df4a=1df4a 1df4d=1df4d 1df51=1df51 1df68=1df68',
  '1df6a=1df6a 1df6c=1df6c 1df6e=1df6e 1df72=1df72 1df74=1df74 1df76=1df76 1df78=1df78 1df7a=1df7a',
  '1df7c=1df7c 1df7e=1df7e',
];

/** Code point character to its folded replacement, parsed once from {@link CASE_FOLD_OVERRIDE_TOKENS}. */
const CASE_FOLD_OVERRIDES: ReadonlyMap<string, string> = new Map(
  CASE_FOLD_OVERRIDE_TOKENS.join(' ')
    .split(' ')
    .map((token) => {
      const [from, target] = token.split('=');
      const folded = target
        .split('.')
        .map((hex) => String.fromCodePoint(parseInt(hex, 16)))
        .join('');
      return [String.fromCodePoint(parseInt(from, 16)), folded] as const;
    }),
);

/**
 * The fold a conflict is judged on: Unicode NFC, then the Unicode 16 Default
 * Case Folding of every code point (not plain `toLowerCase()`, which misses
 * `ß`→`ss`, `ẞ`→`ss` and `ς`→`σ`), then NFC again so the representative is
 * canonical. Exact-path and ancestor checks both use this one representation.
 */
function foldPath(path: string): string {
  let folded = '';
  for (const char of path.normalize('NFC')) {
    const override = CASE_FOLD_OVERRIDES.get(char);
    folded += override ?? char.toLowerCase();
  }
  return folded.normalize('NFC');
}

/**
 * The length and depth caps alone, in linear time: run before the path-conflict
 * walk so an oversized path is refused before any prefix is normalized, folded
 * or sliced, and the walk's prefix work stays bounded. Length is checked first
 * so a path far over both limits is refused without counting separators.
 */
function pathBoundRefusal(path: string): string | null {
  if (path.length > SKILL_TREE_MAX_PATH_LENGTH) return 'path-too-long';
  let depth = 1;
  for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1)) depth += 1;
  if (depth > SKILL_TREE_MAX_PATH_DEPTH) return 'path-too-deep';
  return null;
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
 * predictably: empty, malformed Unicode (`isWellFormed`), absolute, backslash,
 * `:` (a Windows drive prefix or an NTFS alternate data stream, reported as
 * `path-absolute`), control character (`Cc`: C0, DEL, C1), trailing slash,
 * empty segment, `.`/`..` segment, non-NFC, too long, too deep.
 */
function pathRefusal(path: string): string | null {
  if (path === '') return 'path-empty';
  // A lone surrogate survives JavaScript but encodes to U+FFFD in UTF-8 and
  // is rejected by PostgreSQL's JSONB, so it can never become a path.
  if (!isWellFormed(path)) return 'path-not-well-formed';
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
 *
 * Paths over the length or depth cap are refused right after `duplicate-path`
 * and before the conflict walk; within those caps the duplicate and alias
 * precedence is unchanged.
 */
function wholeSetRefusal(entries: readonly SkillTreeEntry[]): SkillTreeValidation | null {
  // `duplicate-path` first: the same path twice, even with identical bytes.
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.path)) return refuse('duplicate-path', `duplicate-path:${entry.path}`);
    seen.add(entry.path);
  }

  // Length and depth are bounded before any prefix is normalised or folded, so
  // a long path with many separators cannot drive quadratic prefix work.
  for (const entry of entries) {
    const boundReason = pathBoundRefusal(entry.path);
    if (boundReason !== null) return refuse('invalid-path', boundReason);
  }

  // `path-conflict`: two distinct paths equal after Unicode default case
  // folding, or one a directory prefix of another (file `a` and file `a/b`).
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
 * 1. whole-set: the file-count cap, `duplicate-path`, the path length and
 *    depth caps, `path-conflict`, then `missing-skill-md` /
 *    `duplicate-skill-md`;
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
