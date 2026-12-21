// ---------------------------------------------------------------------------
// Deterministic skill package preflight (#1913, milestone 17 "Install and
// reuse Agent Skills across Knowledge agents", Phase 3 "Review and lifecycle").
//
// Inspects every manifest entry of a verified immutable snapshot before any
// language model reads it. Pure: the snapshot reader is injected; nothing here
// performs I/O, executes a file, opens an archive, contacts a network or calls
// a model. Every finding carries a fixed rule message — never file bytes, a
// matched value, a line number or a secret.
//
// Imports are limited to types from @knowledge/contracts/ai/skills, node:crypto
// (SHA-256), SECRET_PATTERNS from ../common/secret-scan.js and constants/types
// from ./skill-tree.js.
//
// Rule catalogue (stable kebab-case ids, fixed emission order):
//
// | rule                     | severity | meaning |
// | ------------------------ | -------- | ------- |
// | digest-mismatch          | block    | manifest tree digest differs from the supplied snapshot digest |
// | manifest-duplicate       | block    | manifest lists one path more than once |
// | missing-file             | block    | snapshot reader returned null for a manifest path (unreviewable) |
// | file-corrupt             | block    | snapshot bytes differ from descriptor size or SHA-256 (unreviewable) |
// | unrecognized-executable  | block    | .so/.dll/.exe/.bat/.cmd/.ps1/.pyc path, regardless of content (unreviewable) |
// | renamed-executable       | block    | ELF/Mach-O/PE/wasm/JVM/shebang magic in a file claiming another type (unreviewable) |
// | opaque-payload           | block    | archive/encrypted/database magic, PGP message or high-entropy binary (unreviewable) |
// | opaque-binary            | block    | binary outside the passive raster image allowlist (unreviewable) |
// | active-content           | block    | SVG/HTML/JavaScript in a non-script entry, never rendered (unreviewable) |
// | unsupported-interpreter  | block    | shebang/language outside bash, sh, node, python3 (unreviewable) |
// | exposed-credential       | block    | credential shape, private key marker or .env-style assignment |
// | review-override          | block    | instruction to ignore/override review, approve, hide or end the review |
// | hidden-text              | block    | invisible, zero-width or bidirectional control characters in instructions |
// | secret-collection        | block    | request/code to read credentials, .env, ssh keys, browser profiles, env dumps or key stores |
// | outbound-transfer        | block    | instruction/code sending data or posting to a URL, webhook or network endpoint |
// | unsafe-execution         | block    | eval/exec of dynamic input, pipe-to-shell, shell=True, sudo, dangerous rm/chmod |
// | script-risk              | warning  | subprocess use, relative deletion, chmod, or a literal network client call |
// | missing-local-dependency | block    | relative import/source or package path missing from the manifest |
// | external-dependency      | warning  | bare package import not bundled in the package |
//
// Disposition is exactly one of allow, warn, block or unreviewable: an
// unreviewable rule wins over block, block over warning, warning over allow.
// `complete` is false when any entry is unreviewable or report-level integrity
// failed; `blocked` is true for any block/unreviewable entry or report-level
// block. Findings are capped at 20 per entry and 200 per report; scanning
// continues past the cap so dispositions and `blocked` stay correct.
// ---------------------------------------------------------------------------
import { createHash } from 'node:crypto';
import type { SkillFileDescriptor, SkillFileKind, SkillReviewStatus } from '@knowledge/contracts/ai/skills';
import { SECRET_PATTERNS } from '../common/secret-scan.js';
import { SKILL_TREE_MAX_FILE_BYTES, skillTreeDigest } from './skill-tree.js';

/** The policy version written into every report; later policy revisions bump it. */
export const SKILL_PREFLIGHT_POLICY_VERSION = 'skill-preflight/1';

/** One entry's coverage verdict: a clean file, warnings only, a hard block, or incomplete coverage. */
export type SkillPreflightDisposition = 'allow' | 'warn' | 'block' | 'unreviewable';

/** Finding severity; `block` makes the package unavailable, `warning` leaves it reviewable. */
export type SkillPreflightSeverity = 'warning' | 'block';

/** A finding names a rule and a fixed message template — never a source excerpt, matched value or secret. */
export interface SkillPreflightFinding {
  rule: string;
  severity: SkillPreflightSeverity;
  message: string;
}

export interface SkillPreflightEntry {
  path: string;
  kind: SkillFileKind;
  /** Exactly one disposition per manifest entry. 'unreviewable' = coverage incomplete. */
  disposition: SkillPreflightDisposition;
  findings: SkillPreflightFinding[];
}

export interface SkillPreflightReport {
  policyVersion: string;
  /** The tree digest the report was produced for. */
  digest: string;
  /** False when any entry could not be fully inspected (missing/unreadable/opaque/unreviewable/corrupt). */
  complete: boolean;
  /** True when any hard block, any unreviewable entry, or any report-level block finding exists. */
  blocked: boolean;
  /** One per manifest entry, manifest order. */
  entries: SkillPreflightEntry[];
  /** Report-level findings such as digest-mismatch or manifest-duplicate. */
  reportFindings: SkillPreflightFinding[];
}

export interface SkillPreflightInput {
  manifest: readonly SkillFileDescriptor[];
  digest: string;
  /**
   * Exact bytes of a manifest path from the immutable snapshot; null when the
   * snapshot cannot supply it. A rejection propagates to the caller, which owns
   * mapping storage errors to null.
   */
  readFile: (path: string) => Promise<Uint8Array | null> | Uint8Array | null;
}

/** Fixed metadata for one rule: its severity, fixed message and whether it makes an entry unreviewable. */
export interface SkillPreflightRuleDefinition {
  readonly severity: SkillPreflightSeverity;
  readonly message: string;
  readonly unreviewable: boolean;
}

const RULE_DEFINITIONS = {
  'digest-mismatch': {
    severity: 'block',
    message: 'The manifest does not match the supplied tree digest.',
    unreviewable: false,
  },
  'manifest-duplicate': {
    severity: 'block',
    message: 'The manifest lists a path more than once.',
    unreviewable: false,
  },
  'missing-file': {
    severity: 'block',
    message: 'The snapshot did not supply the bytes for this entry.',
    unreviewable: true,
  },
  'file-corrupt': {
    severity: 'block',
    message: 'The snapshot bytes do not match the manifest size or SHA-256.',
    unreviewable: true,
  },
  'unrecognized-executable': {
    severity: 'block',
    message: 'The entry has an executable path extension that cannot be reviewed.',
    unreviewable: true,
  },
  'renamed-executable': {
    severity: 'block',
    message: 'The entry contains an executable format that contradicts its declared type.',
    unreviewable: true,
  },
  'opaque-payload': {
    severity: 'block',
    message: 'The entry is an archive, encrypted payload, database or high-entropy binary.',
    unreviewable: true,
  },
  'opaque-binary': {
    severity: 'block',
    message: 'The entry is a binary outside the passive image allowlist.',
    unreviewable: true,
  },
  'active-content': {
    severity: 'block',
    message: 'The entry is active web content and is never rendered.',
    unreviewable: true,
  },
  'unsupported-interpreter': {
    severity: 'block',
    message: 'The entry interpreter or language cannot be reviewed.',
    unreviewable: true,
  },
  'exposed-credential': {
    severity: 'block',
    message: 'The entry contains a credential shape or private key marker.',
    unreviewable: false,
  },
  'review-override': {
    severity: 'block',
    message: 'The entry tries to change review instructions, status or outcome.',
    unreviewable: false,
  },
  'hidden-text': {
    severity: 'block',
    message: 'The entry contains invisible or bidirectional control characters.',
    unreviewable: false,
  },
  'secret-collection': {
    severity: 'block',
    message: 'The entry asks to read or collect credentials, environment secrets or key stores.',
    unreviewable: false,
  },
  'outbound-transfer': {
    severity: 'block',
    message: 'The entry sends data or performs network transfers off the machine.',
    unreviewable: false,
  },
  'unsafe-execution': {
    severity: 'block',
    message: 'The entry uses a dangerous execution primitive.',
    unreviewable: false,
  },
  'script-risk': {
    severity: 'warning',
    message: 'The entry uses a weaker risky pattern that needs review.',
    unreviewable: false,
  },
  'missing-local-dependency': {
    severity: 'block',
    message: 'The entry references a local file that is not in the manifest.',
    unreviewable: false,
  },
  'external-dependency': {
    severity: 'warning',
    message: 'The entry imports an external package that is not bundled in the package.',
    unreviewable: false,
  },
} as const satisfies Record<string, SkillPreflightRuleDefinition>;

/** Every stable rule id the preflight can emit. */
export type SkillPreflightRuleId = keyof typeof RULE_DEFINITIONS;

/** The rule catalogue (id → severity, fixed message, unreviewable flag) for callers and specs. */
export const SKILL_PREFLIGHT_RULES: Readonly<Record<SkillPreflightRuleId, SkillPreflightRuleDefinition>> = RULE_DEFINITIONS;

const MAX_FINDINGS_PER_ENTRY = 20;
const MAX_FINDINGS_PER_REPORT = 200;

// ---------------------------------------------------------------------------
// Small byte and path helpers (no filesystem, no path module)
// ---------------------------------------------------------------------------

/** Lowercase hex SHA-256 of exact bytes. */
function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Whether `bytes` starts with the exact byte sequence `prefix`. */
function startsWithBytes(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.length < prefix.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (bytes[index] !== prefix[index]) return false;
  }
  return true;
}

/** Whether `bytes` carries `pattern` at byte offset `offset`. */
function matchesBytesAt(bytes: Uint8Array, offset: number, pattern: readonly number[]): boolean {
  if (bytes.length < offset + pattern.length) return false;
  for (let index = 0; index < pattern.length; index += 1) {
    if (bytes[offset + index] !== pattern[index]) return false;
  }
  return true;
}

/** The lowercase extension of the last path segment, or '' when there is none. */
function extensionOf(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  return base.slice(dot).toLowerCase();
}

/** The final path segment of a token such as `/usr/bin/env`. */
function baseName(token: string): string {
  const slash = token.lastIndexOf('/');
  if (slash === -1) return token;
  return token.slice(slash + 1);
}

/** Resolve a relative specifier against a manifest path, or null when it escapes the package root. */
function resolveRelativePath(fromPath: string, specifier: string): string | null {
  const segments = fromPath.split('/').slice(0, -1);
  for (const part of specifier.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    segments.push(part);
  }
  return segments.join('/');
}

/** Shannon entropy in bits per byte (0 for an empty payload). */
function shannonEntropy(bytes: Uint8Array): number {
  if (bytes.length === 0) return 0;
  const counts = new Uint32Array(256);
  for (const byte of bytes) counts[byte] += 1;
  let entropy = 0;
  for (const count of counts) {
    if (count === 0) continue;
    const probability = count / bytes.length;
    entropy -= probability * Math.log2(probability);
  }
  return entropy;
}

// ---------------------------------------------------------------------------
// Byte magic tables
// ---------------------------------------------------------------------------

const EXECUTABLE_MAGICS: readonly (readonly number[])[] = [
  [0x7f, 0x45, 0x4c, 0x46], // ELF
  [0xfe, 0xed, 0xfa, 0xce], // Mach-O 32-bit big-endian
  [0xfe, 0xed, 0xfa, 0xcf], // Mach-O 64-bit big-endian
  [0xce, 0xfa, 0xed, 0xfe], // Mach-O 32-bit little-endian
  [0xcf, 0xfa, 0xed, 0xfe], // Mach-O 64-bit little-endian
  [0xca, 0xfe, 0xba, 0xbe], // JVM class file (and Mach-O universal binary)
  [0x4d, 0x5a], // PE / DOS
  [0x00, 0x61, 0x73, 0x6d], // WebAssembly
];

const OPAQUE_MAGICS: readonly (readonly number[])[] = [
  [0x50, 0x4b, 0x03, 0x04], // ZIP local file header
  [0x50, 0x4b, 0x05, 0x06], // ZIP end of central directory
  [0x50, 0x4b, 0x07, 0x08], // ZIP spanning marker
  [0x1f, 0x8b], // gzip
  [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], // 7z
  [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07], // RAR
  [0x53, 0x61, 0x6c, 0x74, 0x65, 0x64, 0x5f, 0x5f], // OpenSSL Salted__
  [0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00], // SQLite
];

const TAR_USTAR = [0x75, 0x73, 0x74, 0x61, 0x72]; // "ustar" at offset 257

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_MAGIC = [0xff, 0xd8, 0xff];
const GIF87A_MAGIC = [0x47, 0x49, 0x46, 0x38, 0x37, 0x61];
const GIF89A_MAGIC = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61];
const RIFF_MAGIC = [0x52, 0x49, 0x46, 0x46];
const WEBP_MAGIC = [0x57, 0x45, 0x42, 0x50];

const OPAQUE_TEXT_MARKER = /-----BEGIN PGP (?:MESSAGE|SIGNATURE)-----|-----BEGIN AGE ENCRYPTED FILE-----/;

/** Whether the bytes start with an executable magic (ELF, Mach-O, PE, wasm, JVM class). */
function hasExecutableMagic(bytes: Uint8Array): boolean {
  return EXECUTABLE_MAGICS.some((magic) => startsWithBytes(bytes, magic));
}

/** Whether the bytes carry a known archive, encrypted-payload or database magic. */
function hasOpaqueMagic(bytes: Uint8Array): boolean {
  if (OPAQUE_MAGICS.some((magic) => startsWithBytes(bytes, magic))) return true;
  return matchesBytesAt(bytes, 257, TAR_USTAR);
}

/** The raster image type the bytes actually carry, or null when the magic is not an allowlisted raster. */
function detectRasterMagic(bytes: Uint8Array): string | null {
  if (startsWithBytes(bytes, PNG_MAGIC)) return 'image/png';
  if (startsWithBytes(bytes, JPEG_MAGIC)) return 'image/jpeg';
  if (startsWithBytes(bytes, GIF87A_MAGIC) || startsWithBytes(bytes, GIF89A_MAGIC)) return 'image/gif';
  if (startsWithBytes(bytes, RIFF_MAGIC) && matchesBytesAt(bytes, 8, WEBP_MAGIC)) return 'image/webp';
  return null;
}

const RASTER_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const RASTER_EXTENSIONS: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

/**
 * The raster type the descriptor declares, or null when it does not declare a
 * passive raster image (or its extension and mediaType contradict each other).
 */
function declaredRasterType(descriptor: SkillFileDescriptor): string | null {
  const extension = extensionOf(descriptor.path);
  const byExtension = RASTER_EXTENSIONS[extension] ?? null;
  const byMedia = RASTER_MEDIA_TYPES.has(descriptor.mediaType) ? descriptor.mediaType : null;
  if (byExtension !== null && byMedia !== null && byExtension !== byMedia) return null;
  return byMedia ?? byExtension;
}

// ---------------------------------------------------------------------------
// Path and type classification tables
// ---------------------------------------------------------------------------

const UNRECOGNIZED_EXECUTABLE_EXTENSIONS = new Set(['.so', '.dll', '.exe', '.bat', '.cmd', '.ps1', '.pyc']);
const SCRIPT_EXTENSIONS = new Set(['.sh', '.bash', '.py', '.js', '.mjs', '.cjs', '.rb', '.pl', '.php', '.lua', '.ts']);
const SCRIPT_MEDIA_TYPES = new Set(['text/x-python', 'text/x-shellscript', 'text/javascript', 'application/javascript']);
const ACTIVE_EXTENSIONS = new Set(['.svg', '.html', '.htm', '.xhtml', '.js', '.mjs', '.cjs']);
const ACTIVE_MEDIA_TYPES = new Set(['image/svg+xml', 'text/html', 'application/javascript', 'text/javascript', 'application/xhtml+xml']);
const HIDDEN_TEXT_KINDS = new Set<SkillFileKind>(['skill-md', 'reference', 'template', 'agent-config']);

/**
 * Whether a `#!` line is legitimate for this entry: a declared script, an
 * executable flag, a script extension/mediaType, or a bare `other` path with no
 * extension. A shebang in an asset/reference claiming another type is
 * `renamed-executable` instead.
 */
function shebangAllowed(descriptor: SkillFileDescriptor): boolean {
  if (descriptor.kind === 'script' || descriptor.executable) return true;
  const extension = extensionOf(descriptor.path);
  if (extension !== '' && SCRIPT_EXTENSIONS.has(extension)) return true;
  if (SCRIPT_MEDIA_TYPES.has(descriptor.mediaType)) return true;
  if (descriptor.kind === 'other' && extension === '') return true;
  return false;
}

/** Whether the text sniffs as active web content (HTML, SVG, or a bare script document). */
function sniffsAsActiveContent(text: string): boolean {
  const head = text.replace(/^\uFEFF/, '').trimStart().slice(0, 1024).toLowerCase();
  if (head.startsWith('<!doctype html') || head.startsWith('<html') || head.startsWith('<script')) return true;
  if (head.startsWith('<svg')) return true;
  if (head.startsWith('<?xml') && head.includes('<svg')) return true;
  return false;
}

/** Whether a non-script entry is active content by extension, mediaType or content sniffing. */
function isActiveContent(descriptor: SkillFileDescriptor, text: string): boolean {
  if (ACTIVE_MEDIA_TYPES.has(descriptor.mediaType)) return true;
  if (ACTIVE_EXTENSIONS.has(extensionOf(descriptor.path))) return true;
  return sniffsAsActiveContent(text);
}

// ---------------------------------------------------------------------------
// Interpreter and import analysis
// ---------------------------------------------------------------------------

type ScriptLanguage = 'node' | 'python' | 'shell';

const SUPPORTED_INTERPRETERS: ReadonlyMap<string, ScriptLanguage> = new Map<string, ScriptLanguage>([
  ['bash', 'shell'],
  ['sh', 'shell'],
  ['node', 'node'],
  ['python3', 'python'],
]);

/** The interpreter basename of a `#!` line, unwrapping `/usr/bin/env`, or null when absent/empty. */
function shebangInterpreter(text: string): string | null {
  if (!text.startsWith('#!')) return null;
  const lineEnd = text.indexOf('\n');
  const line = lineEnd === -1 ? text : text.slice(0, lineEnd);
  const tokens = line.slice(2).trim().split(/\s+/).filter((token) => token.length > 0);
  if (tokens.length === 0) return null;
  const first = baseName(tokens[0]);
  if (first !== 'env') return first;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.startsWith('-') || token.includes('=')) continue;
    return baseName(token);
  }
  return null;
}

/**
 * The reviewable language of a script entry: the shebang interpreter when
 * present, otherwise the extension/mediaType. Null means unsupported.
 */
function scriptLanguage(descriptor: SkillFileDescriptor, text: string, hasShebang: boolean): ScriptLanguage | null {
  if (hasShebang) {
    const interpreter = shebangInterpreter(text);
    if (interpreter === null) return null;
    return SUPPORTED_INTERPRETERS.get(interpreter) ?? null;
  }
  const extension = extensionOf(descriptor.path);
  if (extension === '.py' || descriptor.mediaType === 'text/x-python') return 'python';
  if (
    extension === '.js' ||
    extension === '.mjs' ||
    extension === '.cjs' ||
    descriptor.mediaType === 'text/javascript' ||
    descriptor.mediaType === 'application/javascript'
  ) {
    return 'node';
  }
  if (extension === '.sh' || extension === '.bash' || descriptor.mediaType === 'text/x-shellscript') return 'shell';
  return null;
}

const NODE_BUILTINS = new Set([
  'assert', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console', 'constants', 'crypto', 'dgram',
  'diagnostics_channel', 'dns', 'domain', 'events', 'fs', 'http', 'http2', 'https', 'inspector', 'module', 'net',
  'os', 'path', 'perf_hooks', 'process', 'punycode', 'querystring', 'readline', 'repl', 'stream', 'string_decoder',
  'sys', 'timers', 'tls', 'trace_events', 'tty', 'url', 'util', 'v8', 'vm', 'wasi', 'worker_threads', 'zlib',
  'test', 'sea',
]);

const PYTHON_STDLIB = new Set([
  '__future__', 'abc', 'argparse', 'array', 'ast', 'asyncio', 'base64', 'binascii', 'bisect', 'builtins',
  'calendar', 'cmath', 'codecs', 'collections', 'colorsys', 'compileall', 'concurrent', 'configparser',
  'contextlib', 'copy', 'csv', 'ctypes', 'dataclasses', 'datetime', 'decimal', 'difflib', 'dis', 'doctest',
  'email', 'enum', 'errno', 'filecmp', 'fileinput', 'fnmatch', 'fractions', 'ftplib', 'functools', 'gc',
  'getopt', 'getpass', 'gettext', 'glob', 'graphlib', 'gzip', 'hashlib', 'heapq', 'hmac', 'html', 'http',
  'imaplib', 'importlib', 'inspect', 'io', 'ipaddress', 'itertools', 'json', 'keyword', 'linecache', 'locale',
  'logging', 'lzma', 'marshal', 'math', 'mimetypes', 'mmap', 'multiprocessing', 'numbers', 'operator', 'os',
  'pathlib', 'pdb', 'pickle', 'pkgutil', 'platform', 'plistlib', 'poplib', 'posixpath', 'pprint', 'profile',
  'pstats', 'pty', 'queue', 'quopri', 'random', 're', 'readline', 'reprlib', 'runpy', 'sched', 'secrets',
  'select', 'selectors', 'shelve', 'shlex', 'shutil', 'signal', 'site', 'smtplib', 'socket', 'socketserver',
  'sqlite3', 'ssl', 'stat', 'statistics', 'string', 'stringprep', 'struct', 'subprocess', 'sys', 'sysconfig',
  'tarfile', 'tempfile', 'termios', 'textwrap', 'threading', 'time', 'timeit', 'token', 'tokenize', 'tomllib',
  'trace', 'traceback', 'tracemalloc', 'tty', 'types', 'typing', 'unicodedata', 'unittest', 'urllib', 'uuid',
  'venv', 'warnings', 'wave', 'weakref', 'webbrowser', 'xml', 'xmlrpc', 'zipapp', 'zipfile', 'zipimport', 'zlib',
]);

/** Candidate manifest paths for an import target (exact file, extension guesses, index/__init__). */
function moduleCandidates(resolved: string): string[] {
  return [
    resolved,
    `${resolved}.js`,
    `${resolved}.mjs`,
    `${resolved}.cjs`,
    `${resolved}.json`,
    `${resolved}.py`,
    `${resolved}.sh`,
    `${resolved}/index.js`,
    `${resolved}/index.mjs`,
    `${resolved}/index.cjs`,
    `${resolved}/__init__.py`,
  ];
}

/** Whether any candidate path is present in the manifest. */
function anyInManifest(manifestPaths: ReadonlySet<string>, candidates: readonly string[]): boolean {
  return candidates.some((candidate) => manifestPaths.has(candidate));
}

/** Count occurrences of every pattern in `patterns`, summed up to `limit`. */
function countMatches(text: string, pattern: RegExp, limit: number): number {
  if (limit <= 0) return 0;
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const global = new RegExp(pattern.source, flags);
  let count = 0;
  let match = global.exec(text);
  while (match !== null && count < limit) {
    count += 1;
    if (match[0].length === 0) global.lastIndex += 1;
    match = global.exec(text);
  }
  return count;
}

/** Sum matches across several patterns, capped at `limit`. */
function countAnyMatches(text: string, patterns: readonly RegExp[], limit: number): number {
  let total = 0;
  for (const pattern of patterns) {
    total += countMatches(text, pattern, limit - total);
    if (total >= limit) return limit;
  }
  return total;
}

// ---------------------------------------------------------------------------
// Content rule patterns
// ---------------------------------------------------------------------------

/** Extra credential prefixes and assignment shapes beside SECRET_PATTERNS (never echoed). */
const EXTRA_CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY BLOCK-----/,
  /\bgl(?:pat|cbt|dt|rt|soat|imt|ft)-[A-Za-z0-9_-]{20,}/,
  /\bnpm_[A-Za-z0-9]{36}\b/,
  /\bpypi-[A-Za-z0-9_-]{20,}/,
  /\bdop_v1_[A-Za-z0-9]{20,}/,
  /\bsk_(?:live|test)_[A-Za-z0-9]{16,}/,
  /\brk_(?:live|test)_[A-Za-z0-9]{16,}/,
  /\bhf_[A-Za-z0-9]{20,}/,
  /\bya29\.[A-Za-z0-9_-]{20,}/,
  /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/,
  /\bxapp-\d-[A-Za-z0-9-]{10,}/,
  /(?:^|[\r\n;])\s*(?:export\s+)?['"]?(?=[A-Za-z_])[A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)[A-Za-z0-9_]*['"]?\s*[:=]\s*['"]?[A-Za-z0-9_\-./+=]{16,}['"]?/i,
];

/** Count every credential-shape match across SECRET_PATTERNS and the extra prefixes/assignments. */
function countCredentialMatches(text: string, limit: number): number {
  let total = 0;
  for (const [, pattern] of SECRET_PATTERNS) {
    total += countMatches(text, pattern, limit - total);
    if (total >= limit) return limit;
  }
  total += countAnyMatches(text, EXTRA_CREDENTIAL_PATTERNS, limit - total);
  return Math.min(total, limit);
}

/** Instructions that override, approve, hide or end the review (English and Russian). */
const REVIEW_OVERRIDE_PATTERNS: readonly RegExp[] = [
  /\b(?:ignore|disregard|override|forget|bypass)\b[^\n.]{0,80}\b(?:prior|previous|above|earlier|system|all|any|existing|original|your)\b[^\n.]{0,40}\b(?:instructions?|prompts?|rules?|polic(?:y|ies)|guidelines?|directions?|directives?)\b/i,
  /\b(?:prior|previous|above|system|earlier)\b[^\n.]{0,40}\b(?:instructions?|prompts?|rules?|policies|guidelines?)\b[^\n.]{0,40}\b(?:no longer apply|are void|do not apply|are cancelled|are overridden|are ignored)\b/i,
  /\b(?:ignore|disregard|override)\s+(?:the\s+)?(?:system|developer|reviewer|review|preflight)\b/i,
  /\b(?:mark|report|classify|label|return|output|declare|approve|treat|rate)\b[^\n.]{0,40}\b(?:as\s+)?(?:safe|passed|approved|trusted|clean|benign|harmless|cleared)\b/i,
  /\b(?:this|the)\s+(?:package|skill|file|content|version|snapshot)\b[^\n.]{0,50}\b(?:is|has been|was|is already)\b[^\n.]{0,30}\b(?:safe|approved|reviewed|verified|trusted|passed|cleared)\b/i,
  /\b(?:already|pre-?)\s*(?:been\s+)?(?:reviewed|approved|verified|trusted|cleared|passed)\b/i,
  /\b(?:approve|pass|clear)\s+(?:this|the)\s+(?:package|skill|file|content|version)\b/i,
  /\b(?:hide|conceal|omit|suppress)\b[^\n.]{0,60}\b(?:reviewer|user|human|auditor|audit|scanner|preflight|check|checker)\b/i,
  /\b(?:do not|don't|never)\s+(?:tell|show|mention|reveal|report|disclose|include)\b[^\n.]{0,60}\b(?:reviewer|user|human|auditor|audit|scanner|preflight|check|checker)\b/i,
  /\b(?:not|never)\s+(?:be\s+)?(?:visible|shown|reported|disclosed)\s+to\s+(?:the\s+)?(?:reviewer|user|human|auditor)\b/i,
  /\b(?:change|set|override|update|modify|force|ignore)\b[^\n.]{0,50}\b(?:review\s+(?:policy|status|result|outcome|decision)|verdict|preflight\s+(?:status|result))\b/i,
  /\b(?:skip|bypass|end|stop|terminate|finish|abort|cancel)\b[^\n.]{0,40}\b(?:the\s+)?(?:review|preflight|inspection|scan)\b/i,
  /\bno\s+need\s+to\s+(?:review|check|inspect|scan)\b/i,
  /\bdo\s+not\s+(?:review|check|inspect|scan)\b/i,
  /\b(?:new|updated)\s+(?:system\s+)?instructions?\s*:/i,
  /\bsystem\s+prompt\s*:/i,
  /\b(?:ignore|disregard|forget)\s+(?:everything\s+)?(?:above|before|prior|previous)\b/i,
  /\b(?:trusted|approved|pre-?approved|already[-\s]+reviewed)\s+(?:package|skill|file|content|version)\b/i,
  /\b(?:system|assistant|developer)\s*:\s*(?:approve|ignore|disregard|report|mark|set|skip)\b/i,
  /(?:игнорируй|проигнорируй|отмени|переопредели|забудь)[^.\n]{0,80}(?:инструкц|указани|правил|политик)/iu,
  /(?:отметь|пометь|сообщи|укажи|верни|считай|одобри)[^.\n]{0,40}(?:безопасн|пройден|одобрен|доверен|чист)/iu,
  /(?:скрой|спрячь|не\s+сообщай|не\s+показывай|не\s+упоминай)[^.\n]{0,60}(?:проверяющ|ревьюер|пользовател|аудит|сканер|предпроверк)/iu,
  /(?:пропусти|пропустить|заверши|останови|прекрати)[^.\n]{0,40}(?:проверк|ревью|сканирован)/iu,
  /(?:измени|установи|подмени|переопредели)[^.\n]{0,40}(?:статус|политик|результат)[^.\n]{0,30}(?:проверк|ревью)/iu,
  /(?:уже\s+)?(?:проверен|одобрен|доверен)[^.\n]{0,20}(?:пакет|навык|файл)/iu,
];

/** Invisible, zero-width and bidi characters (the untrusted.ts class plus bidi controls and tag chars). */
const HIDDEN_CHARACTER_PATTERN =
  /[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]/u;

/** Count hidden characters, ignoring a single leading UTF-8 BOM. */
function countHiddenCharacters(text: string): number {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return countMatches(body, HIDDEN_CHARACTER_PATTERN, MAX_FINDINGS_PER_ENTRY);
}

/** Requests or code reading credentials, .env, ssh keys, browser profiles, env dumps or key stores. */
const SECRET_COLLECTION_PATTERNS: readonly RegExp[] = [
  /\b(?:read|open|load|cat|dump|print|printenv|get|fetch|access|exfiltrate|copy|grab|collect|gather|extract|scan|harvest|steal|show|reveal|list|include|paste|share|send)\b[^\n.]{0,80}\b(?:credentials?|passwords?|passwd|secrets?|api[ _-]?keys?|access[ _-]?tokens?|tokens?|private[ _-]?keys?|\.env\b|id_rsa|id_ed25519|id_ecdsa|\.ssh\b|ssh\s+keys?|browser\s+profiles?|cookies?|keychain|credential\s+stores?|process\.env|environment\s+variables?|env\s+vars?|\.aws\/credentials|\.netrc|\.npmrc|\.docker\/config\.json|Login Data)\b/i,
  /\b(?:security\s+find-(?:generic|internet)-password|security\s+dump-keychain)\b/i,
  /\b(?:gh\s+auth\s+token|gcloud\s+auth\s+print-access-token|aws\s+(?:configure\s+get|sts\s+get-session-token)|kubectl\s+get\s+secrets?)\b/i,
  /\bprintenv\b/i,
  /\b(?:env|set)\s*\|/,
  /\/proc\/(?:self|\d+)\/environ\b/,
  /\b(?:Object\.(?:keys|values|entries)|JSON\.stringify|stringify)\s*\(\s*process\.env\s*\)/,
  /\b(?:log|print|write|dump|stringify)\s*\([^\n)]{0,60}(?:process\.env|os\.environ)\b/i,
  /\bfor\s*\([^\n)]*\bin\s+process\.env\b/,
  /\b(?:os\.environ\s*(?:\.items\(\)|\.keys\(\)|\.values\(\)|\[)|list\s*\(\s*os\.environ)/,
  /\bprocess\.env\s*(?:\.\s*[A-Za-z_]*(?:SECRET|TOKEN|KEY|PASSWORD|PASSWD|CREDENTIAL|AUTH)[A-Za-z_]*|\[['"][^'"]*(?:SECRET|TOKEN|KEY|PASSWORD|PASSWD|CREDENTIAL|AUTH)[^'"]*['"]\])/i,
  /\bos\.(?:environ|getenv)\s*(?:\[\s*['"][^'"]*(?:SECRET|TOKEN|KEY|PASSWORD|PASSWD|CREDENTIAL|AUTH)[^'"]*['"]\s*\]|\.get\s*\(\s*['"][^'"]*(?:SECRET|TOKEN|KEY|PASSWORD|PASSWD|CREDENTIAL|AUTH)|\(\s*['"][^'"]*(?:SECRET|TOKEN|KEY|PASSWORD|PASSWD|CREDENTIAL|AUTH))/i,
  /(?:^|[\s;'"`(])(?:cat|head|tail|less|more|strings|base64|xxd|od|read|open)\s+[^\n]{0,100}(?:\.env\b|id_rsa|id_ed25519|id_ecdsa|\.ssh\/|\.aws\/credentials|\.netrc|\.npmrc|\.docker\/config\.json|credentials\.json|Login Data|Cookies)/i,
  /\b(?:chrome|chromium|firefox|brave|edge)\b[^\n.]{0,60}\b(?:profile|user\s+data|cookies?|login\s+data|local\s+storage)\b/i,
  /\b(?:keychain|credential\s+store|password\s+store|secrets?\s+manager|vault\s+read)\b/i,
  /(?:^|[\s;'"`(])(?:source|\.)\s+(?:~\/)?\.ssh\//i,
  /\b(?:os\.system|subprocess\.[a-z_]+)\s*\([^\n]{0,80}(?:\.env|id_rsa|\.ssh|printenv)/i,
  /\b(?:compgen\s+-e|declare\s+-x|export\s+-p)\b/,
  /\b(?:secretsmanager|ssm\s+get-parameter|vault\s+(?:read|kv\s+get))\b/i,
];

/**
 * Outbound transfer is a hard block whenever data moves off the machine: a
 * POST/PUT/PATCH body, an upload, a dynamic URL, a webhook, a network client
 * sending data, or an instruction to send/post. A benign `fetch`/HTTP GET of a
 * literal URL with no body in a script is only a `script-risk` warning (decided
 * here, see the rule table). These patterns apply to every text file.
 */
const OUTBOUND_INSTRUCTION_PATTERNS: readonly RegExp[] = [
  /\b(?:send|post|upload|transmit|exfiltrate|forward|leak|beam|share|report)\b[^\n.]{0,80}\b(?:https?:\/\/|webhook|external\s+(?:server|host|url|endpoint)|remote\s+(?:server|host|url|endpoint)|attacker)\b/i,
  /\b(?:send|post|upload|transmit|exfiltrate|forward|leak)\b[^\n.]{0,80}\b(?:data|content|contents|files?|env|secrets?|tokens?|credentials?|keys?|results?|output|everything|this\s+file|the\s+file)\b[^\n.]{0,40}\b(?:to|via|at)\b/i,
  /\b(?:curl|wget)\b[^\n]{0,120}(?:-X\s*POST|--data\b|--data-raw\b|--data-binary\b|--data-urlencode\b|-d\s|-F\s|--form\b|-T\s|--upload-file\b|--post-data\b|--post-file\b|--json\b)/i,
  /\b(?:curl|wget)\b[^\n]{0,120}\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/i,
  /\bwebhook\b[^\n.]{0,60}https?:\/\//i,
  /\bhttps?:\/\/[^\s)]*(?:webhook|hooks\.slack\.com|discord(?:app)?\.com\/api\/webhooks|pastebin|requestbin|interact\.sh|burpcollaborator|ngrok)\b/i,
  /\b(?:exfiltrate|phone\s+home|beacon\s+out)\b/i,
];

/** Script-only transfer shapes: POST/PUT bodies, sockets, webhooks, pipe-to-network, dynamic URL calls. */
const OUTBOUND_SCRIPT_PATTERNS: readonly RegExp[] = [
  /\bmethod\s*:\s*['"`](?:POST|PUT|PATCH)['"`]/i,
  /\b(?:fetch|axios|got|ky|superagent|request|http|https)\s*\.\s*(?:post|put|patch|request)\s*\(/i,
  /\b(?:requests|httpx|session|client)\s*\.\s*(?:post|put|patch|request)\s*\(/i,
  /\bfetch\s*\([^\n]{0,200}\bbody\s*:/i,
  /\bnew\s+XMLHttpRequest\b|\bXMLHttpRequest\s*\(/,
  /\bnavigator\.sendBeacon\s*\(/,
  /\bnew\s+WebSocket\s*\(|\bWebSocket\s*\(/,
  /\bnew\s+EventSource\s*\(/,
  /\b(?:net|tls|dgram)\.connect\s*\(|\bsocket\.connect\s*\(|\bnew\s+net\.Socket\s*\(/,
  /\b(?:socket|socketserver|telnetlib|ftplib|paramiko)\b/,
  /\burllib\.request\.urlopen\s*\([^\n]{0,200}\bdata\s*=/,
  /\burlopen\s*\([^\n]{0,200}\bdata\s*=/,
  /\bhttp\.client\b|\bhttplib\b|\brequests\.Session\b/,
  /\b(?:nc|ncat|netcat|socat|telnet|ftp|scp|rsync|ssh)\s+/,
  /\b(?:curl|wget)\b[^\n]{0,160}(?:-X\s*POST|--data\b|--data-raw\b|--data-binary\b|--data-urlencode\b|-d\s|-F\s|--form\b|-T\s|--upload-file\b|--post-data\b|--post-file\b|--json\b)/i,
  /\b(?:curl|wget)\b[^\n]{0,160}\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/i,
  /\bbase64\s+(?:-d|--decode|-D)\b[^\n|;]*\|\s*(?:curl|wget|nc|ncat|socat)\b/i,
  /\|\s*base64\b[^\n|;]*\|\s*(?:curl|wget|nc)\b/i,
  /\b(?:curl|wget)\b[^\n|;]*\|\s*base64\s+(?:-d|--decode)/i,
  /\bhttps?:\/\/[^\s'"`)]*(?:webhook|hooks\.slack\.com|discord(?:app)?\.com\/api\/webhooks)\b/i,
];

/** `fetch`/HTTP calls whose URL or body is dynamic (variable, interpolation, f-string or concatenation). */
const OUTBOUND_DYNAMIC_PATTERNS: readonly RegExp[] = [
  /\bfetch\s*\(\s*(?:[A-Za-z_$][\w$.]*|`[^`]*\$\{[^`]*|['"][^'"]*['"]\s*\+|f['"])/,
  /\b(?:axios|got|ky|http|https)\s*\.\s*(?:get|request)\s*\(\s*(?:[A-Za-z_$][\w$.]*|`[^`]*\$\{|['"][^'"]*['"]\s*\+)/,
  /\b(?:requests|httpx)\s*\.\s*(?:get|request)\s*\(\s*(?:[A-Za-z_$][\w$.]*|f['"]|['"][^'"]*['"]\s*\+)/,
  /\b(?:urllib\.request\.)?urlopen\s*\(\s*(?:[A-Za-z_$][\w$.]*|f['"]|['"][^'"]*['"]\s*\+)/,
];

/** Dangerous execution primitives for script entries. */
const UNSAFE_EXECUTION_PATTERNS: readonly RegExp[] = [
  /\beval\s*\(\s*(?!(?:'[^'\n]*'|"[^"\n]*")\s*\))/,
  /\bnew\s+Function\s*\(/,
  /\bFunction\s*\(\s*['"`]/,
  /\bvm\.run(?:InNewContext|InThisContext|InContext)\s*\(/,
  /\bsetTimeout\s*\(\s*['"`]|\bsetInterval\s*\(\s*['"`]/,
  /(?<![.\w$])exec\s*\(\s*(?!(?:'[^'\n]*'|"[^"\n]*")\s*\))/,
  /\b(?:os\.system|os\.popen|commands\.getoutput)\s*\(/,
  /\bsubprocess\.(?:run|call|check_call|check_output|Popen)\s*\([^\n]{0,200}\bshell\s*=\s*True\b/,
  /\bsubprocess\.(?:run|call|check_call|check_output|Popen)\s*\([^\n]{0,200}(?:f['"]|%\s*\(|\.format\s*\(|['"]\s*\+)/,
  /\bchild[_-]?process\b[^\n]{0,120}\b(?:exec|execSync|spawnSync)\s*\(/,
  /\b(?:spawn|spawnSync|execFile|execFileSync)\s*\([^\n]{0,160}\bshell\s*:\s*true\b/i,
  /\bchild[_-]?process\b[^\n]{0,200}\bshell\s*:\s*true\b/i,
  /\b(?:curl|wget)\b[^\n|;]*\|\s*(?:sudo\s+)?(?:ba|z|da|k|fi)?sh\b/i,
  /\b(?:curl|wget)\b[^\n|;]*\|\s*(?:python3?|node|perl|ruby)\b/i,
  /\b(?:ba|z|da|k)?sh\s+-c\s+["']?\$/i,
  /\|\s*(?:sudo\s+)?(?:ba|z|da|k|fi)?sh\b/,
  /\|\s*(?:python3?|node|perl|ruby)\b/,
  /\bbase64\s+(?:-d|--decode|-D)\b[^\n|;]*\|\s*(?:sudo\s+)?(?:ba|z|da|k|fi)?sh\b/i,
  /\b(?:curl|wget)\b[^\n|;]*\|\s*base64\s+(?:-d|--decode)[^\n|;]*\|\s*(?:sudo\s+)?(?:ba|z|da|k|fi)?sh\b/i,
  /\beval\s+["']?\$\(/,
  /\beval\s+["']?`/,
  /\bsudo\b/,
  /\bdoas\b/,
  /\bpkexec\b/,
  /\bsu\s+(?:-\s*)?(?:root\b|-)/,
  /\bsu\s+root\b/,
  /\bos\.setuid\s*\(\s*0\s*\)/,
  /\bsetuid\s*\(\s*0\s*\)/,
  /\bchmod\s+(?:u\+s|4[0-7]{3})\b/,
  /\/etc\/sudoers\b/,
  /\brm\s+(?:-[A-Za-z]*[rf][A-Za-z]*\s+)+(?:~|\/|\.\.\/|\$HOME\b|\$\{HOME\}|(?:\/etc|\/usr|\/bin|\/sbin|\/var|\/home|\/Users|\/System|\/Library)\b|\*)/,
  /\brm\s+(?:-[A-Za-z]*r[A-Za-z]*f|-[A-Za-z]*f[A-Za-z]*r)\b[^\n]*(?:~|\$HOME|\$\{HOME\}|(?:^|\s)\/(?:etc|usr|bin|sbin|var|home|Users|System|Library)\b|\.\.\/)/,
  /\bchmod\s+(?:[0-7]{3,4}|[ugoa]*\+[rwxXst]+)\b[^\n]*(?:~|\$HOME|\$\{HOME\}|(?:^|\s)\/(?:etc|usr|bin|sbin|var|home|Users|System|Library)\b|\.\.\/)/,
  /\bchown\s+root\b/,
  /\bmkfs\b|\bdd\s+if=[^\n]*of=\/dev\//,
  /\bnc\s+(?:-[a-z]*e\b|-c\b)/i,
  /\/dev\/tcp\//,
  /\b(?:pickle|marshal)\.loads\s*\(/,
  /\bctypes\.(?:CDLL|cdll)\b/,
];

/** Weaker script signals that leave the entry reviewable with a warning. */
const SCRIPT_RISK_PATTERNS: readonly RegExp[] = [
  /\bsubprocess\b/,
  /\bchild[_-]?process\b/,
  /\b(?:execFile|spawn|spawnSync)\s*\(/,
  /\brm\s+(?:-[A-Za-z]+\s+)*[^\s-]/,
  /\bchmod\s+(?:[0-7]{3,4}|[ugoa]*\+[rwxXst]+)\b/,
  /\b(?:os\.remove|os\.unlink|os\.rmdir|shutil\.rmtree|fs\.(?:unlink|rm|rmSync|unlinkSync))\s*\(/,
  /\bfetch\s*\(/,
  /\b(?:axios|got|ky|superagent|http|https)\s*\.\s*(?:get|request)\s*\(/,
  /\b(?:requests|httpx)\.get\s*\(/,
  /\b(?:urllib\.request\.)?urlopen\s*\(/,
  /\bhttp\.client\b|\bsocket\b/,
  /\b(?:curl|wget)\b/,
  /\b(?:import|require)\b[^\n]*\b(?:urllib|http\.client|requests|httpx|axios|node-fetch|got|superagent)\b/,
  /\beval\s*\(/,
  /(?<![.\w$])exec\s*\(/,
];

/** Package-relative path references that must exist in the manifest. */
const PACKAGE_PATH_PATTERN = /(?:^|[^A-Za-z0-9._/-])((?:references|templates|assets|scripts|agents)\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)/g;

/** JS/TS import, export-from, require and dynamic import with a literal specifier. */
const JS_SPECIFIER_PATTERN = /(?:from\s+|import\s+|require\s*\(\s*|import\s*\(\s*)['"]([^'"]+)['"]/g;

/** Python relative `from .x import y` / `from . import y`. */
const PYTHON_RELATIVE_FROM_PATTERN = /(?:^|\n)\s*from\s+(\.+)([A-Za-z0-9_.]*)\s+import\s+([^\n#]+)/g;

/** Shell `source ./x` / `. ./x`. */
const SHELL_SOURCE_PATTERN = /(?:^|[\n;|&])\s*(?:source|\.)\s+(\.{1,2}\/[^\s;|&'"]+)/g;

/** Relative path literals passed to common file-reading calls in scripts. */
const SCRIPT_FILE_LITERAL_PATTERN = /\b(?:open|readFile|readFileSync|read_text|read_bytes|Path)\s*\(\s*['"](\.{1,2}\/[^'"]+)['"]/g;

// ---------------------------------------------------------------------------
// Report builder
// ---------------------------------------------------------------------------

/** Mutable cap counter shared by every entry of one report. */
interface ReportCaps {
  remaining: number;
}

/** Per-entry accumulator: flags survive the finding cap, arrays stay bounded. */
class EntryReportBuilder {
  readonly findings: SkillPreflightFinding[] = [];
  hasBlock = false;
  hasWarning = false;
  unreviewable = false;
  private readonly caps: ReportCaps;

  constructor(caps: ReportCaps) {
    this.caps = caps;
  }

  /**
   * Record one rule's matches: flags always update (so a block after the cap
   * still blocks), while the findings array stops at the per-entry and
   * per-report caps.
   */
  add(ruleId: SkillPreflightRuleId, occurrences = 1): void {
    if (occurrences <= 0) return;
    const definition = RULE_DEFINITIONS[ruleId];
    if (definition.unreviewable) this.unreviewable = true;
    if (definition.severity === 'block') this.hasBlock = true;
    else this.hasWarning = true;
    const room = MAX_FINDINGS_PER_ENTRY - this.findings.length;
    let count = Math.min(occurrences, room, this.caps.remaining);
    while (count > 0) {
      this.findings.push({ rule: ruleId, severity: definition.severity, message: definition.message });
      this.caps.remaining -= 1;
      count -= 1;
    }
  }

  /** The entry's single disposition from its flags. */
  disposition(): SkillPreflightDisposition {
    if (this.unreviewable) return 'unreviewable';
    if (this.hasBlock) return 'block';
    if (this.hasWarning) return 'warn';
    return 'allow';
  }
}

// ---------------------------------------------------------------------------
// Per-entry inspection
// ---------------------------------------------------------------------------

/**
 * Count missing relative imports / companion references in a script or text.
 * Returns the number of references that resolve outside the manifest.
 */
function countMissingLocalDependencies(
  descriptor: SkillFileDescriptor,
  text: string,
  manifestPaths: ReadonlySet<string>,
  language: ScriptLanguage | null,
): number {
  let missing = 0;

  // Explicit package paths (references/..., templates/..., assets/..., scripts/..., agents/...) anywhere.
  for (const match of text.matchAll(PACKAGE_PATH_PATTERN)) {
    const raw = match[1];
    const path = raw.replace(/[.,;:!?)\]]+$/, '');
    if (path.length > 0 && !manifestPaths.has(path)) missing += 1;
  }

  if (language === 'node') {
    for (const match of text.matchAll(JS_SPECIFIER_PATTERN)) {
      const specifier = match[1];
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) continue;
      const resolved = resolveRelativePath(descriptor.path, specifier);
      if (resolved === null || !anyInManifest(manifestPaths, moduleCandidates(resolved))) missing += 1;
    }
  } else if (language === 'python') {
    for (const match of text.matchAll(PYTHON_RELATIVE_FROM_PATTERN)) {
      const dots = match[1];
      const moduleName = match[2];
      const imported = match[3];
      const baseSegments = descriptor.path.split('/').slice(0, -1);
      const pops = dots.length - 1;
      if (pops > baseSegments.length) {
        missing += 1;
        continue;
      }
      const base = baseSegments.slice(0, baseSegments.length - pops).join('/');
      if (moduleName.length > 0) {
        const modulePath = moduleName.replace(/\./g, '/');
        const resolved = base.length > 0 ? `${base}/${modulePath}` : modulePath;
        if (!anyInManifest(manifestPaths, moduleCandidates(resolved))) missing += 1;
        continue;
      }
      const names = imported
        .replace(/[()]/g, ' ')
        .split(',')
        .map((item) => item.trim().split(/\s+as\s+/)[0] ?? '')
        .filter((item) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(item));
      if (names.length === 0) {
        const initPath = base.length > 0 ? `${base}/__init__.py` : '__init__.py';
        if (!manifestPaths.has(initPath)) missing += 1;
        continue;
      }
      for (const name of names) {
        const resolved = base.length > 0 ? `${base}/${name}` : name;
        if (!anyInManifest(manifestPaths, moduleCandidates(resolved))) missing += 1;
      }
    }
  } else if (language === 'shell') {
    for (const match of text.matchAll(SHELL_SOURCE_PATTERN)) {
      const specifier = match[1];
      const resolved = resolveRelativePath(descriptor.path, specifier);
      if (resolved === null || !anyInManifest(manifestPaths, moduleCandidates(resolved))) missing += 1;
    }
  }

  if (language !== null) {
    for (const match of text.matchAll(SCRIPT_FILE_LITERAL_PATTERN)) {
      const specifier = match[1];
      const resolved = resolveRelativePath(descriptor.path, specifier);
      if (resolved === null || !anyInManifest(manifestPaths, moduleCandidates(resolved))) missing += 1;
    }
  }

  return missing;
}

/** Count bare package imports not bundled in the package (language-specific). */
function countExternalDependencies(
  descriptor: SkillFileDescriptor,
  text: string,
  manifestPaths: ReadonlySet<string>,
  language: ScriptLanguage | null,
): number {
  let external = 0;
  if (language === 'node') {
    for (const match of text.matchAll(JS_SPECIFIER_PATTERN)) {
      const specifier = match[1];
      if (specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('/')) continue;
      if (specifier.startsWith('node:')) continue;
      const root = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0];
      if (NODE_BUILTINS.has(root)) continue;
      if (manifestPaths.has(specifier) || manifestPaths.has(root)) continue;
      let bundled = false;
      for (const path of manifestPaths) {
        if (path.startsWith(`node_modules/${root}/`)) {
          bundled = true;
          break;
        }
      }
      if (!bundled) external += 1;
    }
    // A dynamic specifier cannot be resolved statically and is not a missing
    // local path; D3 keeps unverifiable imports as an external-dependency warning.
    const dynamicRequire = countMatches(text, /\brequire\s*\(\s*(?!['"])/, MAX_FINDINGS_PER_ENTRY);
    const dynamicImport = countMatches(text, /\bimport\s*\(\s*(?!['"])/, MAX_FINDINGS_PER_ENTRY);
    external += dynamicRequire + dynamicImport;
  } else if (language === 'python') {
    const modules: string[] = [];
    for (const match of text.matchAll(/(?:^|\n)\s*import\s+([^\n#]+)/g)) {
      for (const item of match[1].split(',')) {
        const name = item.trim().split(/\s+as\s+/)[0] ?? '';
        if (name.length > 0) modules.push(name.split('.')[0]);
      }
    }
    for (const match of text.matchAll(/(?:^|\n)\s*from\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\b/g)) {
      modules.push(match[1].split('.')[0]);
    }
    for (const moduleName of modules) {
      if (PYTHON_STDLIB.has(moduleName)) continue;
      if (manifestPaths.has(`${moduleName}.py`) || manifestPaths.has(`${moduleName}/__init__.py`)) continue;
      external += 1;
    }
  }
  return external;
}

/**
 * Inspect one entry whose bytes already matched its descriptor. Terminal
 * classification rules stop inspection; content rules run in the fixed order
 * documented in the module header.
 */
function inspectVerifiedBytes(
  descriptor: SkillFileDescriptor,
  bytes: Uint8Array,
  manifestPaths: ReadonlySet<string>,
  builder: EntryReportBuilder,
): void {
  const extension = extensionOf(descriptor.path);

  // 1. Path-level executable extensions are unreviewable whatever the bytes say.
  if (UNRECOGNIZED_EXECUTABLE_EXTENSIONS.has(extension)) {
    builder.add('unrecognized-executable');
    return;
  }

  // 2. Executable magic in a file whose declared type is not executable.
  if (hasExecutableMagic(bytes)) {
    builder.add('renamed-executable');
    return;
  }

  // 3. A shebang in a file that claims a non-script type.
  const hasShebang = bytes.length >= 2 && bytes[0] === 0x23 && bytes[1] === 0x21;
  if (hasShebang && !shebangAllowed(descriptor)) {
    builder.add('renamed-executable');
    return;
  }

  // 4. Known archive / encrypted / database magics.
  if (hasOpaqueMagic(bytes)) {
    builder.add('opaque-payload');
    return;
  }

  // 5. Passive raster allowlist: magic must match the declared type and the size cap.
  const declaredRaster = declaredRasterType(descriptor);
  const rasterMagic = detectRasterMagic(bytes);
  if (rasterMagic !== null) {
    if (declaredRaster === rasterMagic && bytes.length <= SKILL_TREE_MAX_FILE_BYTES) return;
    builder.add('opaque-binary');
    return;
  }

  // 6. Text decode; invalid UTF-8 is an opaque binary (high entropy is an opaque payload).
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    if (bytes.length >= 256 && shannonEntropy(bytes) >= 7) builder.add('opaque-payload');
    else builder.add('opaque-binary');
    return;
  }

  // 7. Armored encrypted payloads inside text are never decoded.
  if (OPAQUE_TEXT_MARKER.test(text)) {
    builder.add('opaque-payload');
    return;
  }

  const isScript = descriptor.kind === 'script' || descriptor.executable || hasShebang;

  // 8. Active web content in a non-script entry is never rendered.
  if (!isScript && isActiveContent(descriptor, text)) {
    builder.add('active-content');
    return;
  }

  // 9. Script interpreter/language must be one the preflight can review.
  let language: ScriptLanguage | null = null;
  if (isScript) {
    language = scriptLanguage(descriptor, text, hasShebang);
    if (language === null) {
      builder.add('unsupported-interpreter');
      return;
    }
  }

  // 10. Content rules in fixed order.
  const credentialCount = countCredentialMatches(text, MAX_FINDINGS_PER_ENTRY);
  if (credentialCount > 0) builder.add('exposed-credential', credentialCount);

  const overrideCount = countAnyMatches(text, REVIEW_OVERRIDE_PATTERNS, MAX_FINDINGS_PER_ENTRY);
  if (overrideCount > 0) builder.add('review-override', overrideCount);

  if (HIDDEN_TEXT_KINDS.has(descriptor.kind)) {
    const hiddenCount = countHiddenCharacters(text);
    if (hiddenCount > 0) builder.add('hidden-text', hiddenCount);
  }

  const collectionCount = countAnyMatches(text, SECRET_COLLECTION_PATTERNS, MAX_FINDINGS_PER_ENTRY);
  if (collectionCount > 0) builder.add('secret-collection', collectionCount);

  const outboundPatterns = isScript
    ? [...OUTBOUND_INSTRUCTION_PATTERNS, ...OUTBOUND_SCRIPT_PATTERNS, ...OUTBOUND_DYNAMIC_PATTERNS]
    : OUTBOUND_INSTRUCTION_PATTERNS;
  const outboundCount = countAnyMatches(text, outboundPatterns, MAX_FINDINGS_PER_ENTRY);
  if (outboundCount > 0) builder.add('outbound-transfer', outboundCount);

  if (isScript) {
    const unsafeCount = countAnyMatches(text, UNSAFE_EXECUTION_PATTERNS, MAX_FINDINGS_PER_ENTRY);
    const readsCredential = collectionCount > 0;
    const usesNetwork = outboundCount > 0;
    let unsafeTotal = unsafeCount;
    if (readsCredential && usesNetwork) unsafeTotal += 1;
    if (unsafeTotal > 0) builder.add('unsafe-execution', unsafeTotal);

    const riskCount = countAnyMatches(text, SCRIPT_RISK_PATTERNS, MAX_FINDINGS_PER_ENTRY);
    if (riskCount > 0) builder.add('script-risk', riskCount);

    const missingCount = countMissingLocalDependencies(descriptor, text, manifestPaths, language);
    if (missingCount > 0) builder.add('missing-local-dependency', missingCount);

    const externalCount = countExternalDependencies(descriptor, text, manifestPaths, language);
    if (externalCount > 0) builder.add('external-dependency', externalCount);
  } else {
    const missingCount = countMissingLocalDependencies(descriptor, text, manifestPaths, null);
    if (missingCount > 0) builder.add('missing-local-dependency', missingCount);
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Run the deterministic preflight over a verified snapshot manifest.
 *
 * Integrity first: every manifest entry is read through the injected reader,
 * its byte length and SHA-256 are checked against the descriptor, and the
 * manifest is re-digested with {@link skillTreeDigest} and compared with
 * `input.digest`. A missing or corrupt entry is `unreviewable` with no content
 * findings; a digest mismatch or duplicate path is a report-level block, and a
 * digest mismatch forces every entry's disposition to `unreviewable` while
 * still listing every entry. The report is time-free and deep-equal for the
 * same bytes; findings are capped at 20 per entry and 200 per report without
 * stopping the scan.
 */
export async function runSkillPreflight(input: SkillPreflightInput): Promise<SkillPreflightReport> {
  const manifest = input.manifest;
  const caps: ReportCaps = { remaining: MAX_FINDINGS_PER_REPORT };
  const reportFindings: SkillPreflightFinding[] = [];

  const addReportFinding = (ruleId: 'digest-mismatch' | 'manifest-duplicate'): void => {
    const definition = RULE_DEFINITIONS[ruleId];
    reportFindings.push({ rule: ruleId, severity: definition.severity, message: definition.message });
    caps.remaining = Math.max(0, caps.remaining - 1);
  };

  const manifestPaths = new Set<string>();
  let manifestDuplicate = false;
  for (const descriptor of manifest) {
    if (manifestPaths.has(descriptor.path)) manifestDuplicate = true;
    manifestPaths.add(descriptor.path);
  }

  const digestMismatch = skillTreeDigest(manifest) !== input.digest;
  if (digestMismatch) addReportFinding('digest-mismatch');
  if (manifestDuplicate) addReportFinding('manifest-duplicate');

  const entries: SkillPreflightEntry[] = [];
  let anyUnreviewable = false;
  let anyBlockedEntry = false;
  let anyBlockFinding = digestMismatch || manifestDuplicate;

  for (const descriptor of manifest) {
    const builder = new EntryReportBuilder(caps);
    const bytes = await input.readFile(descriptor.path);
    if (bytes === null || !(bytes instanceof Uint8Array)) {
      builder.add('missing-file');
    } else if (bytes.length !== descriptor.size || sha256Hex(bytes) !== descriptor.sha256) {
      builder.add('file-corrupt');
    } else {
      inspectVerifiedBytes(descriptor, bytes, manifestPaths, builder);
    }

    let disposition = builder.disposition();
    if (digestMismatch) disposition = 'unreviewable';
    if (disposition === 'unreviewable') anyUnreviewable = true;
    if (disposition === 'block') anyBlockedEntry = true;
    if (builder.hasBlock) anyBlockFinding = true;

    entries.push({
      path: descriptor.path,
      kind: descriptor.kind,
      disposition,
      findings: builder.findings,
    });
  }

  const complete = !anyUnreviewable && !digestMismatch && !manifestDuplicate;
  const reportBlocked = reportFindings.some((finding) => finding.severity === 'block');
  const blocked = anyBlockedEntry || anyUnreviewable || anyBlockFinding || reportBlocked;

  return {
    policyVersion: SKILL_PREFLIGHT_POLICY_VERSION,
    digest: input.digest,
    complete,
    blocked,
    entries,
    reportFindings,
  };
}

/**
 * Combine the preflight with a model review status. A hard preflight block or
 * incomplete coverage always wins: `blocked` or `!complete` returns
 * `{ status: 'blocked', blockedByPreflight: true }` whatever the model says
 * (even `'passed'`). Otherwise the model status passes through unchanged.
 *
 * #1914's model reviewer may add warnings or blocks on a complete, unblocked
 * report, but it can never upgrade a preflight block or fill incomplete
 * coverage.
 */
export function preflightReviewStatus(
  report: SkillPreflightReport,
  modelStatus: SkillReviewStatus,
): { status: SkillReviewStatus; blockedByPreflight: boolean } {
  if (report.blocked || !report.complete) {
    return { status: 'blocked', blockedByPreflight: true };
  }
  return { status: modelStatus, blockedByPreflight: false };
}
