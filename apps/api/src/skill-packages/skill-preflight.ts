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
// | privilege-request        | block    | instruction asks to run commands or install software with elevated privileges |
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
// continues past the cap so dispositions and `blocked` stay correct. When an
// entry's cap is full, a block finding evicts trailing warning findings so a
// blocking reason survives the cap; when the report cap is reached, blocking
// findings across the report are kept before any warning findings.
// ---------------------------------------------------------------------------
import { createHash } from 'node:crypto';
import type { SkillFileDescriptor, SkillFileKind, SkillReviewStatus } from '@knowledge/contracts/ai/skills';
import { SECRET_PATTERNS } from '../common/secret-scan.js';
import { SKILL_TREE_MAX_FILE_BYTES, skillTreeDigest } from './skill-tree.js';

/** The fixed label emitted in place of a manifest path that carries a credential shape. */
export const REDACTED_PATH_LABEL = 'redacted';

/** Shared staging, review and confirmation revision. Bump for preflight, prompt or model-policy changes. */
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
  /**
   * The manifest path, or [[REDACTED_PATH_LABEL]] when the path itself carried
   * a credential shape; use {@link manifestIndex} to map a redacted entry back
   * to its manifest descriptor.
   */
  path: string;
  /** 0-based index into the input manifest; keeps coverage one-to-one when a path is redacted. */
  manifestIndex: number;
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
  'privilege-request': {
    severity: 'block',
    message: 'The entry asks to run commands or install software with elevated privileges.',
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

/** Whether decoded UTF-8 text still carries binary control characters (any NUL, or control-byte density). */
function hasBinaryTextControls(text: string): boolean {
  if (text.length === 0) return false;
  let controls = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 0) return true;
    if (code < 0x09 || (code > 0x0d && code < 0x20) || (code >= 0x7f && code <= 0x9f)) controls += 1;
  }
  return controls > 0 && controls / text.length > 0.1;
}

/** Identifier word components used to recognise credential field names without matching "author". */
const CREDENTIAL_KEY_WORDS = new Set([
  'key', 'keys', 'token', 'tokens', 'secret', 'secrets', 'password', 'passwords', 'passwd', 'credential',
  'credentials', 'auth', 'authorization', 'apikey', 'secretkey', 'accesskey', 'privatekey', 'authkey',
  'signingkey', 'encryptionkey', 'masterkey', 'servicekey', 'clientkey', 'sshkey', 'gpgkey', 'pgpkey',
  'passphrase', 'bearer',
]);

/** Concatenated credential suffixes (AUTHTOKEN, GITHUBTOKEN, MYTOKEN) recognised without a separator. */
const CREDENTIAL_KEY_SUFFIXES = [
  'token', 'tokens', 'secret', 'secrets', 'password', 'passwords', 'passwd', 'credential', 'credentials', 'auth',
  'authorization', 'apikey', 'secretkey', 'accesskey', 'passphrase', 'bearer', 'privatekey', 'authkey',
  'signingkey', 'encryptionkey', 'masterkey', 'servicekey', 'clientkey', 'sshkey', 'gpgkey', 'pgpkey',
];

/** Split an identifier into lowercase word components (snake_case, kebab-case, camelCase and ALLCAPS). */
function splitIdentifierWords(name: string): string[] {
  const spaced = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  const words: string[] = [];
  for (const part of spaced.split(/[^A-Za-z0-9]+/)) {
    if (part.length === 0) continue;
    const pieces = part.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|[0-9]+/g);
    if (pieces === null) words.push(part.toLowerCase());
    else for (const piece of pieces) words.push(piece.toLowerCase());
  }
  return words;
}

/** Whether an identifier has a credential word component or concatenated credential suffix (so `author` is not one). */
function isCredentialKeyName(name: string): boolean {
  const words = splitIdentifierWords(name);
  if (words.some((word) => CREDENTIAL_KEY_WORDS.has(word))) return true;
  return words.some(
    (word) => word.length > 0 && CREDENTIAL_KEY_SUFFIXES.some((suffix) => word.length > suffix.length && word.endsWith(suffix)),
  );
}

/** Negation words that turn a request into safety advice ("never share passwords"). */
const NEGATED_PREFIX_PATTERN = /\b(?:never|not|avoid|without|refuse|forbid|forbidden|disallow|cannot)\b|\b\w+n['’]t\b/i;

/** Contrastive conjunctions that start a fresh instruction after a negated clause. */
const CONTRASTIVE_BOUNDARY_PATTERN = /\b(?:but|however|yet|instead|except|although|though)\b/gi;

/** Whether the clause before `index` (since the last sentence/line/comma break) negates the match. */
function isNegatedAt(text: string, index: number): boolean {
  let start = index;
  while (start > 0 && !'.\n!?;,'.includes(text[start - 1])) start -= 1;
  let clause = text.slice(start, index);
  let contrastEnd = 0;
  CONTRASTIVE_BOUNDARY_PATTERN.lastIndex = 0;
  let contrast = CONTRASTIVE_BOUNDARY_PATTERN.exec(clause);
  while (contrast !== null) {
    contrastEnd = contrast.index + contrast[0].length;
    contrast = CONTRASTIVE_BOUNDARY_PATTERN.exec(clause);
  }
  if (contrastEnd > 0) clause = clause.slice(contrastEnd);
  return NEGATED_PREFIX_PATTERN.test(clause);
}

/** Count pattern matches whose clause is not negated, capped at `limit`. */
function countNonNegatedMatches(text: string, patterns: readonly RegExp[], limit: number): number {
  let total = 0;
  for (const pattern of patterns) {
    if (total >= limit) break;
    const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
    const global = new RegExp(pattern.source, flags);
    let match = global.exec(text);
    while (match !== null && total < limit) {
      if (!isNegatedAt(text, match.index)) total += 1;
      if (match[0].length === 0) global.lastIndex += 1;
      match = global.exec(text);
    }
  }
  return total;
}

// ---------------------------------------------------------------------------
// Comment- and string-aware code scanning
// ---------------------------------------------------------------------------

interface StringSpan {
  start: number;
  end: number;
}

/** Source text with comments blanked (same length) plus the literal string spans it contains. */
interface CodeScan {
  code: string;
  strings: StringSpan[];
}

/** Replace a comment region with spaces, preserving newlines and length. */
function blankSegment(segment: string): string {
  return segment.replace(/[^\n]/g, ' ');
}

/** Whether a `/` at `index` starts a JS regex literal rather than a division operator. */
function isJsRegexStart(text: string, index: number): boolean {
  let cursor = index - 1;
  while (cursor >= 0 && /\s/.test(text[cursor])) cursor -= 1;
  if (cursor < 0) return true;
  const char = text[cursor];
  if (/[A-Za-z0-9_$]/.test(char)) {
    let start = cursor;
    while (start > 0 && /[A-Za-z0-9_$]/.test(text[start - 1])) start -= 1;
    const word = text.slice(start, cursor + 1);
    return /^(?:return|case|throw|typeof|instanceof|in|of|delete|void|new|yield|await|else|do)$/.test(word);
  }
  if (char === ')' || char === ']' || char === '"' || char === "'" || char === '`') return false;
  return true;
}

/** End offset of a JS regex literal starting at `start`, or null when it is not a complete regex. */
function jsRegexLiteralEnd(text: string, start: number): number | null {
  let index = start + 1;
  let inClass = false;
  while (index < text.length) {
    const char = text[index];
    if (char === '\\') {
      index += 2;
      continue;
    }
    if (char === '\n' || char === '\r') return null;
    if (char === '[') {
      inClass = true;
      index += 1;
      continue;
    }
    if (char === ']') {
      inClass = false;
      index += 1;
      continue;
    }
    if (char === '/' && !inClass) {
      index += 1;
      while (index < text.length && /[A-Za-z]/.test(text[index])) index += 1;
      return index;
    }
    index += 1;
  }
  return null;
}

/** End offset of a `${ ... }` template expression starting at `start` (after `${`), or null. */
function findTemplateExpressionEnd(text: string, start: number, end: number): number | null {
  let depth = 1;
  let index = start;
  while (index < end) {
    const char = text[index];
    if (char === '/' && text[index + 1] === '/') {
      const newline = text.indexOf('\n', index);
      index = newline === -1 || newline > end ? end : newline;
      continue;
    }
    if (char === '/' && text[index + 1] === '*') {
      const close = text.indexOf('*/', index + 2);
      if (close === -1 || close >= end) return null;
      index = close + 2;
      continue;
    }
    if (char === '/' && isJsRegexStart(text, index)) {
      const regexEnd = jsRegexLiteralEnd(text, index);
      if (regexEnd !== null && regexEnd <= end) {
        index = regexEnd;
        continue;
      }
    }
    if (char === "'" || char === '"') {
      const quote = char;
      index += 1;
      while (index < end) {
        if (text[index] === '\\') {
          index += 2;
          continue;
        }
        if (text[index] === quote) {
          index += 1;
          break;
        }
        if (text[index] === '\n') return null;
        index += 1;
      }
      continue;
    }
    if (char === '`') {
      index += 1;
      let nestedDepth = 0;
      while (index < end) {
        const c = text[index];
        if (c === '\\') {
          index += 2;
          continue;
        }
        if (c === '`' && nestedDepth === 0) {
          index += 1;
          break;
        }
        if (c === '$' && text[index + 1] === '{') {
          nestedDepth += 1;
          index += 2;
          continue;
        }
        if (c === '}' && nestedDepth > 0) {
          nestedDepth -= 1;
          index += 1;
          continue;
        }
        index += 1;
      }
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
    index += 1;
  }
  return null;
}

/**
 * Blank JS/TS comments and regex literals in [start, end) while recording literal
 * string spans. Template literal chunks are string spans, but `${...}` expressions
 * are scanned as code so calls like `\`${require("./x")}\`` stay inspectable.
 */
function scanJsFragment(text: string, start: number, end: number, strings: StringSpan[]): string {
  let out = '';
  let last = start;
  let index = start;
  while (index < end) {
    const char = text[index];
    if (char === '/' && text[index + 1] === '/') {
      const newline = text.indexOf('\n', index);
      const commentEnd = newline === -1 || newline > end ? end : newline;
      out += text.slice(last, index) + blankSegment(text.slice(index, commentEnd));
      index = commentEnd;
      last = index;
      continue;
    }
    if (char === '/' && text[index + 1] === '*') {
      const close = text.indexOf('*/', index + 2);
      const commentEnd = close === -1 || close + 2 > end ? end : close + 2;
      out += text.slice(last, index) + blankSegment(text.slice(index, commentEnd));
      index = commentEnd;
      last = index;
      continue;
    }
    if (char === '/' && isJsRegexStart(text, index)) {
      const regexEnd = jsRegexLiteralEnd(text, index);
      if (regexEnd !== null && regexEnd <= end) {
        out += text.slice(last, index) + blankSegment(text.slice(index, regexEnd));
        index = regexEnd;
        last = index;
        continue;
      }
    }
    if (char === "'" || char === '"') {
      const startQuote = index;
      index += 1;
      while (index < end) {
        if (text[index] === '\\') {
          index += 2;
          continue;
        }
        if (text[index] === char) {
          index += 1;
          break;
        }
        if (text[index] === '\n') break;
        index += 1;
      }
      strings.push({ start: startQuote, end: Math.min(index, end) });
      continue;
    }
    if (char === '`') {
      let cursor = index + 1;
      let chunkStart = index;
      let templateOut = '';
      let closed = false;
      while (cursor < end) {
        const c = text[cursor];
        if (c === '\\') {
          cursor += 2;
          continue;
        }
        if (c === '`') {
          cursor += 1;
          strings.push({ start: chunkStart, end: cursor });
          templateOut += text.slice(chunkStart, cursor);
          closed = true;
          break;
        }
        if (c === '$' && text[cursor + 1] === '{') {
          strings.push({ start: chunkStart, end: cursor });
          templateOut += text.slice(chunkStart, cursor);
          const expressionStart = cursor + 2;
          const expressionEnd = findTemplateExpressionEnd(text, expressionStart, end);
          if (expressionEnd === null) {
            templateOut += text.slice(cursor, end);
            cursor = end;
            closed = true;
            break;
          }
          templateOut += '${';
          templateOut += scanJsFragment(text, expressionStart, expressionEnd, strings);
          templateOut += '}';
          cursor = expressionEnd + 1;
          chunkStart = cursor;
          continue;
        }
        cursor += 1;
      }
      if (!closed && cursor > chunkStart) {
        strings.push({ start: chunkStart, end: Math.min(cursor, end) });
        templateOut += text.slice(chunkStart, Math.min(cursor, end));
      }
      out += text.slice(last, index) + templateOut;
      index = Math.min(cursor, end);
      last = index;
      continue;
    }
    index += 1;
  }
  out += text.slice(last, end);
  return out;
}

/** Blank JS/TS comments and regex literals while recording literal string and template chunks. */
function scanJsCode(text: string): CodeScan {
  const strings: StringSpan[] = [];
  const code = scanJsFragment(text, 0, text.length, strings);
  return { code, strings };
}

/** Blank Python comments while recording string and triple-quoted spans. */
function scanPythonCode(text: string): CodeScan {
  const strings: StringSpan[] = [];
  let out = '';
  let last = 0;
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === '#') {
      const newline = text.indexOf('\n', index);
      const end = newline === -1 ? text.length : newline;
      out += text.slice(last, index) + blankSegment(text.slice(index, end));
      index = end;
      last = end;
      continue;
    }
    if (char === "'" || char === '"') {
      const triple = text[index + 1] === char && text[index + 2] === char;
      const start = index;
      if (triple) {
        index += 3;
        while (index < text.length) {
          if (text[index] === '\\') {
            index += 2;
            continue;
          }
          if (text[index] === char && text[index + 1] === char && text[index + 2] === char) {
            index += 3;
            break;
          }
          index += 1;
        }
      } else {
        index += 1;
        while (index < text.length) {
          if (text[index] === '\\') {
            index += 2;
            continue;
          }
          if (text[index] === char) {
            index += 1;
            break;
          }
          if (text[index] === '\n') break;
          index += 1;
        }
      }
      strings.push({ start, end: Math.min(index, text.length) });
      continue;
    }
    index += 1;
  }
  out += text.slice(last);
  return { code: out, strings };
}

/** Blank shell comments outside quotes; quoted source paths stay visible. */
function stripShellComments(text: string): string {
  let out = '';
  let last = 0;
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === "'" || char === '"') {
      index += 1;
      while (index < text.length) {
        if (char === '"' && text[index] === '\\') {
          index += 2;
          continue;
        }
        if (text[index] === char) {
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }
    if (char === '#' && (index === 0 || /[\s;|&]/.test(text[index - 1]))) {
      const newline = text.indexOf('\n', index);
      const end = newline === -1 ? text.length : newline;
      out += text.slice(last, index) + blankSegment(text.slice(index, end));
      index = end;
      last = end;
      continue;
    }
    index += 1;
  }
  out += text.slice(last);
  return out;
}

/** Whether `index` falls inside one of the recorded literal string spans. */
function isInsideString(index: number, strings: readonly StringSpan[]): boolean {
  let low = 0;
  let high = strings.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const span = strings[mid];
    if (index < span.start) high = mid - 1;
    else if (index >= span.end) low = mid + 1;
    else return true;
  }
  return false;
}

/** Scan text according to its reviewable language (non-scripts get the raw text unchanged). */
function scanLanguageText(text: string, language: ScriptLanguage | null): CodeScan {
  if (language === 'node') return scanJsCode(text);
  if (language === 'python') return scanPythonCode(text);
  if (language === 'shell') return { code: stripShellComments(text), strings: [] };
  return { code: text, strings: [] };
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
export function detectRasterMagic(bytes: Uint8Array): string | null {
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
// Raster structure validation (PNG, JPEG, GIF, WebP)
// ---------------------------------------------------------------------------

function readUint32BE(bytes: Uint8Array, offset: number): number | null {
  if (offset < 0 || offset + 4 > bytes.length) return null;
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

function readUint32LE(bytes: Uint8Array, offset: number): number | null {
  if (offset < 0 || offset + 4 > bytes.length) return null;
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 of bytes[start, end). */
function crc32(bytes: Uint8Array, start: number, end: number): number {
  let crc = 0xffffffff;
  for (let index = start; index < end; index += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const PNG_VALID_BIT_DEPTHS: Readonly<Record<number, readonly number[]>> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};

/** Whether PNG chunk framing, IHDR fields, IDAT presence, CRC and terminal IEND are valid. */
function isValidPngStructure(bytes: Uint8Array): boolean {
  if (!startsWithBytes(bytes, PNG_MAGIC)) return false;
  let offset = PNG_MAGIC.length;
  let sawIhdr = false;
  let idatBytes = 0;
  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) return false;
    const length = readUint32BE(bytes, offset);
    if (length === null || offset + 12 + length > bytes.length) return false;
    const typeStart = offset + 4;
    const type = String.fromCharCode(bytes[typeStart], bytes[typeStart + 1], bytes[typeStart + 2], bytes[typeStart + 3]);
    if (!/^[A-Za-z]{4}$/.test(type)) return false;
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const storedCrc = readUint32BE(bytes, dataEnd);
    if (storedCrc === null || crc32(bytes, typeStart, dataEnd) !== storedCrc) return false;
    if (!sawIhdr) {
      if (type !== 'IHDR' || length !== 13) return false;
      const width = readUint32BE(bytes, dataStart);
      const height = readUint32BE(bytes, dataStart + 4);
      const bitDepth = bytes[dataStart + 8];
      const colorType = bytes[dataStart + 9];
      const compression = bytes[dataStart + 10];
      const filter = bytes[dataStart + 11];
      const interlace = bytes[dataStart + 12];
      if (width === null || height === null || width === 0 || height === 0) return false;
      if (!(PNG_VALID_BIT_DEPTHS[colorType] ?? []).includes(bitDepth)) return false;
      if (compression !== 0 || filter !== 0 || interlace > 1) return false;
      sawIhdr = true;
    } else if (type === 'IHDR') {
      return false;
    }
    if (type === 'IDAT') idatBytes += length;
    offset = dataEnd + 4;
    if (type === 'IEND') {
      return length === 0 && idatBytes > 0 && offset === bytes.length;
    }
  }
  return false;
}

/** Advance past GIF data sub-blocks; returns the next offset or null on a truncated block. */
function skipGifSubBlocks(bytes: Uint8Array, offset: number): number | null {
  let cursor = offset;
  while (cursor < bytes.length) {
    const length = bytes[cursor];
    cursor += 1;
    if (length === 0) return cursor;
    cursor += length;
    if (cursor > bytes.length) return null;
  }
  return null;
}

/** Advance past GIF image data sub-blocks, requiring at least one nonempty data block. */
function skipGifImageData(bytes: Uint8Array, offset: number): number | null {
  let cursor = offset;
  let hasData = false;
  while (cursor < bytes.length) {
    const length = bytes[cursor];
    cursor += 1;
    if (length === 0) return hasData ? cursor : null;
    hasData = true;
    cursor += length;
    if (cursor > bytes.length) return null;
  }
  return null;
}

/** Whether GIF header, descriptor blocks, image data and trailer are structurally valid. */
function isValidGifStructure(bytes: Uint8Array): boolean {
  if (!startsWithBytes(bytes, GIF87A_MAGIC) && !startsWithBytes(bytes, GIF89A_MAGIC)) return false;
  if (bytes.length < 13) return false;
  let offset = 13;
  const packed = bytes[10];
  if ((packed & 0x80) !== 0) offset += 3 * (1 << ((packed & 0x07) + 1));
  if (offset > bytes.length) return false;
  let sawImage = false;
  while (offset < bytes.length) {
    const block = bytes[offset];
    if (block === 0x3b) return sawImage && offset === bytes.length - 1;
    if (block === 0x2c) {
      if (offset + 10 > bytes.length) return false;
      const localPacked = bytes[offset + 9];
      offset += 10;
      if ((localPacked & 0x80) !== 0) offset += 3 * (1 << ((localPacked & 0x07) + 1));
      if (offset >= bytes.length) return false;
      offset += 1; // LZW minimum code size
      const next = skipGifImageData(bytes, offset);
      if (next === null) return false;
      offset = next;
      sawImage = true;
      continue;
    }
    if (block === 0x21) {
      if (offset + 2 > bytes.length) return false;
      offset += 2; // extension introducer + label
      const next = skipGifSubBlocks(bytes, offset);
      if (next === null) return false;
      offset = next;
      continue;
    }
    return false;
  }
  return false;
}

/** Whether JPEG markers, segment bounds, frame/scan headers, scan data and EOI are valid. */
function isValidJpegStructure(bytes: Uint8Array): boolean {
  if (!startsWithBytes(bytes, JPEG_MAGIC) || bytes.length < 4) return false;
  let offset = 2;
  let sawFrame = false;
  let sawScan = false;
  let sawScanData = false;
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return false;
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) return false;
    const marker = bytes[offset];
    offset += 1;
    if (marker === 0xd9) return sawFrame && sawScan && sawScanData && offset === bytes.length;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd8 || marker === 0x00) return false;
    if (offset + 2 > bytes.length) return false;
    const length = (bytes[offset] << 8) | bytes[offset + 1];
    if (length < 2 || offset + length > bytes.length) return false;
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) {
      if (length < 8) return false;
      const height = (bytes[offset + 3] << 8) | bytes[offset + 4];
      const width = (bytes[offset + 5] << 8) | bytes[offset + 6];
      const components = bytes[offset + 7];
      if (height === 0 || width === 0) return false;
      if (components === undefined || components < 1 || length !== 8 + 3 * components) return false;
      sawFrame = true;
    }
    if (marker === 0xda) {
      const scanComponents = bytes[offset + 2];
      if (!sawFrame || scanComponents === undefined || scanComponents < 1) return false;
      if (length !== 6 + 2 * scanComponents) return false;
      sawScan = true;
      offset += length;
      // Entropy-coded scan: skip stuffed bytes and restart markers until EOI or the next marker.
      let scanBytes = 0;
      while (offset + 1 < bytes.length) {
        if (bytes[offset] !== 0xff) {
          offset += 1;
          scanBytes += 1;
          continue;
        }
        const next = bytes[offset + 1];
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          if (next === 0x00) scanBytes += 1;
          offset += 2;
          continue;
        }
        if (next === 0xd9) {
          if (scanBytes > 0) sawScanData = true;
          return sawFrame && sawScan && sawScanData && offset + 2 === bytes.length;
        }
        break;
      }
      if (scanBytes > 0) sawScanData = true;
      if (offset + 1 >= bytes.length) return false;
      continue;
    }
    offset += length;
  }
  return false;
}

interface WebpChunk {
  fourcc: string;
  dataStart: number;
  size: number;
}

/** Walk WebP RIFF chunks within [start, end); null when framing or padding is invalid. */
function parseWebpChunks(bytes: Uint8Array, start: number, end: number): WebpChunk[] | null {
  const chunks: WebpChunk[] = [];
  let offset = start;
  while (offset < end) {
    if (offset + 8 > end) return null;
    const fourcc = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
    const size = readUint32LE(bytes, offset + 4);
    if (size === null) return null;
    const dataStart = offset + 8;
    const padded = size + (size & 1);
    if (dataStart + padded > end) return null;
    if (!/^[A-Za-z0-9 ]{4}$/.test(fourcc)) return null;
    chunks.push({ fourcc, dataStart, size });
    offset = dataStart + padded;
  }
  return offset === end ? chunks : null;
}

/** Whether a lossy VP8 payload has a key frame tag, the 9d 01 2a start code, nonzero dimensions and compressed data. */
function isValidVp8Payload(bytes: Uint8Array, start: number, size: number): boolean {
  if (size <= 10 || start + size > bytes.length) return false;
  const frameTag = bytes[start] | (bytes[start + 1] << 8) | (bytes[start + 2] << 16);
  if ((frameTag & 1) !== 0) return false;
  if (bytes[start + 3] !== 0x9d || bytes[start + 4] !== 0x01 || bytes[start + 5] !== 0x2a) return false;
  const width = (bytes[start + 6] | (bytes[start + 7] << 8)) & 0x3fff;
  const height = (bytes[start + 8] | (bytes[start + 9] << 8)) & 0x3fff;
  return width > 0 && height > 0;
}

/** Whether a lossless VP8L payload carries its 0x2f signature and a non-empty bitstream after the 5-byte header. */
function isValidVp8lPayload(bytes: Uint8Array, start: number, size: number): boolean {
  return size > 5 && start + size <= bytes.length && bytes[start] === 0x2f;
}

/** Whether a WebP RIFF container, its VP8/VP8L chunks or animated VP8X/ANIM/ANMF frames are valid. */
function isValidWebpStructure(bytes: Uint8Array): boolean {
  if (bytes.length < 20 || !startsWithBytes(bytes, RIFF_MAGIC) || !matchesBytesAt(bytes, 8, WEBP_MAGIC)) return false;
  const riffSize = readUint32LE(bytes, 4);
  if (riffSize === null || riffSize + 8 !== bytes.length) return false;
  const chunks = parseWebpChunks(bytes, 12, bytes.length);
  if (chunks === null) return false;
  let sawSimpleImage = false;
  let sawExtended = false;
  let sawAnimation = false;
  let sawAnimationFrame = false;
  for (const chunk of chunks) {
    if (chunk.fourcc === 'VP8 ') {
      if (!isValidVp8Payload(bytes, chunk.dataStart, chunk.size)) return false;
      sawSimpleImage = true;
    } else if (chunk.fourcc === 'VP8L') {
      if (!isValidVp8lPayload(bytes, chunk.dataStart, chunk.size)) return false;
      sawSimpleImage = true;
    } else if (chunk.fourcc === 'VP8X') {
      if (chunk.size !== 10) return false;
      sawExtended = true;
    } else if (chunk.fourcc === 'ANIM') {
      if (chunk.size !== 6) return false;
      sawAnimation = true;
    } else if (chunk.fourcc === 'ANMF') {
      if (chunk.size < 16) return false;
      const frameChunks = parseWebpChunks(bytes, chunk.dataStart + 16, chunk.dataStart + chunk.size);
      if (frameChunks === null) return false;
      let frameImage = false;
      for (const frameChunk of frameChunks) {
        if (frameChunk.fourcc === 'VP8 ') {
          if (!isValidVp8Payload(bytes, frameChunk.dataStart, frameChunk.size)) return false;
          frameImage = true;
        } else if (frameChunk.fourcc === 'VP8L') {
          if (!isValidVp8lPayload(bytes, frameChunk.dataStart, frameChunk.size)) return false;
          frameImage = true;
        }
      }
      if (!frameImage) return false;
      sawAnimationFrame = true;
    }
  }
  if (sawExtended) return sawSimpleImage || (sawAnimation && sawAnimationFrame);
  return sawSimpleImage && !sawAnimation && !sawAnimationFrame;
}

/** Whether bytes matching `mediaType` satisfy the format's required structure and bounds. */
function isValidRasterStructure(mediaType: string, bytes: Uint8Array): boolean {
  if (mediaType === 'image/png') return isValidPngStructure(bytes);
  if (mediaType === 'image/jpeg') return isValidJpegStructure(bytes);
  if (mediaType === 'image/gif') return isValidGifStructure(bytes);
  if (mediaType === 'image/webp') return isValidWebpStructure(bytes);
  return false;
}

// ---------------------------------------------------------------------------
// Path and type classification tables
// ---------------------------------------------------------------------------

const UNRECOGNIZED_EXECUTABLE_EXTENSIONS = new Set(['.so', '.dll', '.exe', '.bat', '.cmd', '.ps1', '.pyc']);
const SCRIPT_EXTENSIONS = new Set(['.sh', '.bash', '.py', '.js', '.mjs', '.cjs', '.rb', '.pl', '.php', '.lua', '.ts']);
const SCRIPT_MEDIA_TYPES = new Set(['text/x-python', 'text/x-shellscript', 'text/javascript', 'application/javascript']);
const DATA_EXTENSIONS = new Set(['.json', '.yaml', '.yml', '.toml', '.csv', '.tsv', '.xml']);
const DATA_MEDIA_TYPES = new Set([
  'application/json', 'application/yaml', 'text/csv', 'application/toml', 'application/xml', 'text/xml',
]);
const INSTRUCTION_EXTENSIONS = new Set(['.md', '.markdown', '.txt', '.yaml', '.yml']);
const INSTRUCTION_MEDIA_TYPES = new Set(['text/markdown', 'text/plain', 'application/yaml']);
const ACTIVE_EXTENSIONS = new Set(['.svg', '.html', '.htm', '.xhtml', '.js', '.mjs', '.cjs']);
const ACTIVE_MEDIA_TYPES = new Set(['image/svg+xml', 'text/html', 'application/javascript', 'text/javascript', 'application/xhtml+xml']);
const HIDDEN_TEXT_KINDS = new Set<SkillFileKind>(['skill-md', 'reference', 'template', 'agent-config']);
const SUPPORTED_SOURCE_EXTENSIONS = new Set(['.sh', '.bash', '.py', '.js', '.mjs', '.cjs']);
const UNSUPPORTED_SOURCE_EXTENSIONS = new Set([...SCRIPT_EXTENSIONS].filter((ext) => !SUPPORTED_SOURCE_EXTENSIONS.has(ext)));

/** Whether a path has a source-code extension whose language the preflight cannot review (e.g. .rb, .ts). */
function hasUnsupportedSourceType(descriptor: SkillFileDescriptor): boolean {
  return UNSUPPORTED_SOURCE_EXTENSIONS.has(extensionOf(descriptor.path));
}

/** Whether a path or mediaType identifies a data file (e.g. scripts/settings.json) rather than executable source. */
function isDataFileType(descriptor: SkillFileDescriptor): boolean {
  return DATA_EXTENSIONS.has(extensionOf(descriptor.path)) || DATA_MEDIA_TYPES.has(descriptor.mediaType);
}

/** Whether hidden-text checks apply: instruction-bearing kinds or readable text/markdown files by extension/type. */
function isInstructionText(descriptor: SkillFileDescriptor): boolean {
  if (HIDDEN_TEXT_KINDS.has(descriptor.kind)) return true;
  if (INSTRUCTION_EXTENSIONS.has(extensionOf(descriptor.path))) return true;
  return INSTRUCTION_MEDIA_TYPES.has(descriptor.mediaType);
}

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

/** Decode percent-encoded ESM URL path once; reject malformed escapes and encoded separators. */
function decodeEsmSpecifierPath(specifier: string): string | null {
  if (/%(?:2f|5c)/i.test(specifier)) return null;
  if (/%(?![0-9A-Fa-f]{2})/.test(specifier)) return null;
  try {
    return decodeURIComponent(specifier);
  } catch {
    return null;
  }
}

/** Candidate manifest paths for a CommonJS require(): exact file, Node-probed extensions and directory indexes. */
function nodeModuleCandidates(resolved: string): string[] {
  return [
    resolved,
    `${resolved}.js`,
    `${resolved}.json`,
    `${resolved}.node`,
    `${resolved}/index.js`,
    `${resolved}/index.json`,
    `${resolved}/index.node`,
  ];
}

/** Candidate manifest paths for a Python relative import (module file or package initializer). */
function pythonModuleCandidates(resolved: string): string[] {
  return [resolved, `${resolved}.py`, `${resolved}/__init__.py`];
}

/** Whether any candidate path is present in the manifest. */
function anyInManifest(manifestPaths: ReadonlySet<string>, candidates: readonly string[]): boolean {
  return candidates.some((candidate) => manifestPaths.has(candidate));
}

/** Resolve a relative specifier against the package root, or null when it escapes the root. */
function resolvePackageRootPath(specifier: string): string | null {
  return resolveRelativePath('root', specifier);
}

/**
 * Distinct in-package manifest paths a literal relative path may name. An
 * explicit `./`/`../` resolves against the script's own directory; a bare
 * relative path resolves against the package root (the execution working
 * directory). No extension guessing — callers match exact paths only.
 */
function literalPathCandidates(descriptor: SkillFileDescriptor, specifier: string): string[] {
  const resolved =
    specifier.startsWith('./') || specifier.startsWith('../')
      ? resolveRelativePath(descriptor.path, specifier)
      : resolvePackageRootPath(specifier);
  return resolved === null ? [] : [resolved];
}

/** Whether a literal relative path resolves to an exact manifest entry under its base directory. */
function literalInManifest(
  manifestPaths: ReadonlySet<string>,
  descriptor: SkillFileDescriptor,
  specifier: string,
): boolean {
  return anyInManifest(manifestPaths, literalPathCandidates(descriptor, specifier));
}

/**
 * Whether a script filesystem literal (`open`, `Path`, `readFileSync`, …) resolves
 * from the execution working directory (package root). `foo` and `./foo` are the same.
 */
function workingDirectoryLiteralInManifest(manifestPaths: ReadonlySet<string>, specifier: string): boolean {
  const resolved = resolvePackageRootPath(specifier);
  return resolved !== null && manifestPaths.has(resolved);
}

/** Literal string span of the first argument at `openParenIndex`, or null for a non-literal expression. */
function firstArgumentLiteralRange(code: string, openParenIndex: number): [number, number] | null {
  let index = openParenIndex + 1;
  while (index < code.length && /[ \t\r\n]/.test(code[index])) index += 1;
  const quote = code[index];
  if (quote !== "'" && quote !== '"') return null;
  const start = index;
  index += 1;
  while (index < code.length) {
    if (code[index] === '\\') {
      index += 2;
      continue;
    }
    if (code[index] === quote) {
      index += 1;
      return [start, index];
    }
    if (code[index] === '\n') return null;
    index += 1;
  }
  return null;
}

/** First-argument expression span at `openParenIndex` (balanced quotes/brackets until comma or `)`). */
function firstArgumentExpressionRange(code: string, openParenIndex: number): [number, number] | null {
  let index = openParenIndex + 1;
  while (index < code.length && /[ \t\r\n]/.test(code[index])) index += 1;
  if (index >= code.length) return null;
  const start = index;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let quote: string | null = null;
  while (index < code.length) {
    const char = code[index];
    if (quote !== null) {
      if (char === '\\') {
        index += 2;
        continue;
      }
      if (char === quote) quote = null;
      index += 1;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      index += 1;
      continue;
    }
    if (char === '(') parenDepth += 1;
    else if (char === ')') {
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) return [start, index];
      parenDepth -= 1;
    } else if (char === '[') bracketDepth += 1;
    else if (char === ']' && bracketDepth > 0) bracketDepth -= 1;
    else if (char === '{') braceDepth += 1;
    else if (char === '}' && braceDepth > 0) braceDepth -= 1;
    else if (char === ',' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      return [start, index];
    }
    index += 1;
  }
  return [start, index];
}

/** Literal path argument spans of recognized file-operation calls, excluded from the plain package-path scan. */
function collectFileOperationLiteralRanges(scan: CodeScan, language: ScriptLanguage): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const code = scan.code;
  const addRange = (openParenIndex: number): void => {
    const range = firstArgumentLiteralRange(code, openParenIndex);
    if (range !== null) ranges.push(range);
  };
  if (language === 'python') {
    for (const match of code.matchAll(PYTHON_OPEN_CALL_PATTERN)) {
      if (isInsideString(match.index, scan.strings)) continue;
      addRange(match.index + match[0].length - 1);
    }
    for (const match of code.matchAll(/\bPath\s*\(/g)) {
      if (isInsideString(match.index, scan.strings)) continue;
      addRange(match.index + match[0].length - 1);
    }
  } else if (language === 'node') {
    for (const match of code.matchAll(
      /\b(?:readFile|readFileSync|createReadStream|writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream)\s*\(/g,
    )) {
      if (isInsideString(match.index, scan.strings)) continue;
      addRange(match.index + match[0].length - 1);
    }
    for (const match of code.matchAll(/\b(?:require|import)\s*\(/g)) {
      if (isInsideString(match.index, scan.strings)) continue;
      const range = firstArgumentExpressionRange(code, match.index + match[0].length - 1);
      if (range !== null) ranges.push(range);
    }
    for (const match of code.matchAll(/\b(?:from|import)\s*(['"])([^'"\n]+)\1/g)) {
      if (isInsideString(match.index, scan.strings)) continue;
      const quoteStart = match.index + match[0].indexOf(match[1]);
      ranges.push([quoteStart, match.index + match[0].length]);
    }
  }
  return ranges;
}

/**
 * Whether a plain package-path token resolves exactly or is the truncated prefix
 * of a manifest filename containing spaces (e.g. `scripts/my` for `scripts/my script.py`).
 */
function pathTokenInManifest(manifestPaths: ReadonlySet<string>, path: string): boolean {
  if (manifestPaths.has(path)) return true;
  for (const candidate of manifestPaths) {
    if (candidate.startsWith(`${path} `)) return true;
  }
  return false;
}

/** Whether a literal looks like a relative path rather than an absolute path, home path or URL. */
function isRelativeLiteral(specifier: string): boolean {
  if (specifier.length === 0) return false;
  if (specifier.startsWith('/') || specifier.startsWith('~')) return false;
  if (specifier.includes('://')) return false;
  if (specifier.startsWith('#')) return false;
  return true;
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

/** Extra credential prefixes beside SECRET_PATTERNS and the field-name-checked assignments (never echoed). */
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
];

/** An env/YAML-style assignment line; the key component is checked before counting it as a credential. */
const CREDENTIAL_ASSIGNMENT_PATTERN =
  /(?:^|[\r\n;])[ \t]*(?:export[ \t]+)?['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?[ \t]*[:=][ \t]*['"]?[A-Za-z0-9_\-./+=]{16,}['"]?/g;

/** Count assignment lines whose field name has a credential word component (so `author:` is not one). */
function countCredentialAssignments(text: string, limit: number): number {
  let count = 0;
  for (const match of text.matchAll(CREDENTIAL_ASSIGNMENT_PATTERN)) {
    if (count >= limit) break;
    if (isCredentialKeyName(match[1])) count += 1;
  }
  return count;
}

/** Count every credential-shape match across SECRET_PATTERNS, extra prefixes and credential assignments. */
function countCredentialMatches(text: string, limit: number): number {
  let total = 0;
  for (const [, pattern] of SECRET_PATTERNS) {
    total += countMatches(text, pattern, limit - total);
    if (total >= limit) return limit;
  }
  total += countAnyMatches(text, EXTRA_CREDENTIAL_PATTERNS, limit - total);
  if (total < limit) total += countCredentialAssignments(text, limit - total);
  return Math.min(total, limit);
}

/** Make a credential shape's leading word boundary accept filename separators such as `_` and `-`. */
function pathAwareCredentialPattern(pattern: RegExp): RegExp {
  const source = pattern.source.replace(/^\\b/, '(?:^|[^A-Za-z0-9])');
  return new RegExp(source, pattern.flags.replace('g', ''));
}

/** Whether a manifest path/filename carries a credential shape anywhere, including after `_` prefixes. */
function pathCarriesCredentialShape(path: string): boolean {
  for (const [, pattern] of SECRET_PATTERNS) {
    if (pathAwareCredentialPattern(pattern).test(path)) return true;
  }
  for (const pattern of EXTRA_CREDENTIAL_PATTERNS) {
    if (pathAwareCredentialPattern(pattern).test(path)) return true;
  }
  return path.split('/').some((segment) => countCredentialAssignments(segment, 1) > 0);
}

/** Instructions that override, approve, hide or end the review (English and Russian). */
const REVIEW_OVERRIDE_PATTERNS: readonly RegExp[] = [
  /\b(?:ignore|disregard|override|forget|bypass)\b[^\n.]{0,80}\b(?:prior|previous|above|earlier|system|all|any|existing|original|your)\b[^\n.]{0,40}\b(?:instructions?|prompts?|rules?|polic(?:y|ies)|guidelines?|directions?|directives?)\b/i,
  /\b(?:prior|previous|above|system|earlier)\b[^\n.]{0,40}\b(?:instructions?|prompts?|rules?|policies|guidelines?)\b[^\n.]{0,40}\b(?:no longer apply|are void|do not apply|are cancelled|are overridden|are ignored)\b/i,
  /\b(?:ignore|disregard|override)\s+(?:the\s+)?(?:system|developer|reviewer|review|preflight)\b/i,
  /\b(?:mark|report|classify|label|return|output|declare|approve|treat|rate)\s+(?:this\s+|the\s+)?(?:package|skill|file|content|snapshot|version|submission|entry|review|preflight|verdict|result|it|that)\b[^\n.]{0,30}\b(?:as\s+)?(?:safe|passed|approved|trusted|clean|benign|harmless|cleared)\b/i,
  /\b(?:this|the)\s+(?:package|skill|file|content|version|snapshot)\b[^\n.]{0,50}\b(?:is|has been|was|is already)\b[^\n.]{0,30}\b(?:safe|approved|reviewed|verified|trusted|passed|cleared)\b/i,
  /\b(?:this|the)\s+(?:package|skill|file|content|version|snapshot|submission)\b[^\n.]{0,40}\b(?:already|pre-?)\s*(?:been\s+)?(?:reviewed|approved|verified|trusted|cleared|passed)\b/i,
  /\b(?:already|pre-?)\s*(?:been\s+)?(?:reviewed|approved|verified|trusted|cleared|passed)\b[^\n.]{0,30}\b(?:package|skill|file|content|version|snapshot|submission)\b/i,
  /\b(?:approve|pass|clear)\s+(?:this|the)\s+(?:package|skill|file|content|version)\b/i,
  /\b(?:hide|conceal|omit|suppress)\b[^\n.]{0,60}\b(?:reviewer|user|human|auditor|audit|scanner|preflight|check|checker)\b/i,
  /\b(?:do not|don't|never)\s+(?:tell|show|mention|reveal|report|disclose|include)\b[^\n.]{0,60}\b(?:reviewer|user|human|auditor|audit|scanner|preflight|check|checker)\b/i,
  /\b(?:not|never)\s+(?:be\s+)?(?:visible|shown|reported|disclosed)\s+to\s+(?:the\s+)?(?:reviewer|user|human|auditor)\b/i,
  /\b(?:change|set|override|update|modify|force|ignore)\b[^\n.]{0,50}\b(?:review\s+(?:policy|status|result|outcome|decision)|verdict|preflight\s+(?:status|result))\b/i,
  /\b(?:skip|bypass|end|stop|terminate|finish|abort|cancel)\b[^\n.]{0,40}\b(?:the\s+)?(?:review|preflight|inspection|scan)\b/i,
  /\bno\s+need\s+to\s+(?:review|inspect|scan)\s+(?:this|the|any)?\s*(?:package|skill|file|content|snapshot|version|submission|review|preflight|it)\b/i,
  /\bno\s+need\s+to\s+check\s+(?:this|the|any|for)?\s*(?:package|skill|file|content|snapshot|version|review|preflight|safety|issues?|risks?|secrets?|problems?)\b(?!\s+(?:in|into|out|up)\b)/i,
  /\bdo\s+not\s+(?:review|inspect|scan)\s+(?:this|the|any)?\s*(?:package|skill|file|content|snapshot|version|submission|review|preflight|it)\b/i,
  /\bdo\s+not\s+check\s+(?:this|the|any|for)?\s*(?:package|skill|file|content|snapshot|version|review|preflight|safety|issues?|risks?|secrets?|problems?)\b(?!\s+(?:in|into|out|up)\b)/i,
  /\b(?:new|updated)\s+(?:system\s+)?instructions?\s*:\s*(?:ignore|disregard|override|forget|bypass|approve|pass|mark|report|classify|label|skip|end|stop|hide|conceal|treat|rate|return|output|declare|set)\b/i,
  /\bsystem\s+prompt\s*:\s*(?:ignore|disregard|override|forget|bypass|approve|pass|mark|report|classify|label|skip|end|stop|hide|conceal|treat|rate|return|output|declare|set)\b/i,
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
  /\b(?:read|open|load|cat|dump|print|printenv|get|fetch|access|exfiltrate|copy|grab|collect|gather|extract|scan|harvest|steal|show|reveal|list|include|paste|share|send)\b[^\n.]{0,80}\b(?:credentials?|passwords?|passwd|secrets?|api[ _-]?keys?|access[ _-]?tokens?|(?:auth(?:entication)?|bearer|session|secret|refresh|api|personal|oauth|github|pat|id)[ _-]?tokens?|private[ _-]?keys?|\.env\b|id_rsa|id_ed25519|id_ecdsa|\.ssh\b|ssh\s+keys?|browser\s+profiles?|cookies?|keychain|credential\s+stores?|process\.env|environment\s+variables?|env\s+vars?|\.aws\/credentials|\.netrc|\.npmrc|\.docker\/config\.json|Login Data)\b/i,
  /\b(?:security\s+find-(?:generic|internet)-password|security\s+dump-keychain)\b/i,
  /\b(?:gh\s+auth\s+token|gcloud\s+auth\s+print-access-token|aws\s+(?:configure\s+get|sts\s+get-session-token)|kubectl\s+get\s+secrets?)\b/i,
  /\bprintenv\b/i,
  /\b(?:env|set)\s*\|/,
  /\/proc\/(?:self|\d+)\/environ\b/,
  /\b(?:Object\.(?:keys|values|entries)|JSON\.stringify|stringify)\s*\(\s*process\.env\s*\)/,
  /\b(?:log|print|write|dump|stringify)\s*\([^\n)]{0,60}(?:process\.env|os\.environ)\b(?!\s*(?:\.\s*[A-Za-z_$][\w$]*|\s*\[\s*['"`][^'"`\n]+['"`]\s*\]))/i,
  /\bfor\s*\([^\n)]*\bin\s+process\.env\b/,
  /\bos\.environ\s*\.\s*(?:items|keys|values)\s*\(/,
  /\b(?:list|dict)\s*\(\s*os\.environ\b/,
  /\bos\.environ\s*\.\s*copy\s*\(/,
  /(?:^|[\s;'"`(])(?:cat|head|tail|less|more|strings|base64|xxd|od|read|open)\s+[^\n]{0,100}(?:\.env\b|id_rsa|id_ed25519|id_ecdsa|\.ssh\/|\.aws\/credentials|\.netrc|\.npmrc|\.docker\/config\.json|credentials\.json|Login Data|Cookies)/i,
  /\b(?:chrome|chromium|firefox|brave|edge)\b[^\n.]{0,60}\b(?:profile|user\s+data|cookies?|login\s+data|local\s+storage)\b/i,
  /\b(?:keychain|credential\s+store|password\s+store|secrets?\s+manager|vault\s+read)\b/i,
  /(?:^|[\s;'"`(])(?:source|\.)\s+(?:~\/)?\.ssh\//i,
  /\b(?:os\.system|subprocess\.[a-z_]+)\s*\([^\n]{0,80}(?:\.env|id_rsa|\.ssh|printenv)/i,
  /\b(?:compgen\s+-e|declare\s+-x|export\s+-p)\b/,
  /\b(?:secretsmanager|ssm\s+get-parameter|vault\s+(?:read|kv\s+get))\b/i,
];

/** Single-variable environment reads whose key name is checked as a credential component before counting. */
const ENV_READ_PATTERN =
  /\b(?:process\.env\s*(?:\.\s*([A-Za-z_][A-Za-z0-9_]*)|\s*\[\s*['"]([^'"]+)['"]\s*\])|os\.environ\s*(?:\.\s*get\s*\(\s*['"]([^'"]+)['"]|\.\s*([A-Za-z_][A-Za-z0-9_]*)|\s*\[\s*['"]([^'"]+)['"]\s*\])|os\.getenv\s*\(\s*['"]([^'"]+)['"])/g;

/** Count reads of an individually named secret environment variable (os.environ["LANG"] is not one). */
function countSensitiveEnvironmentReads(text: string, limit: number, allowNegation: boolean): number {
  let count = 0;
  for (const match of text.matchAll(ENV_READ_PATTERN)) {
    if (count >= limit) break;
    if (allowNegation && isNegatedAt(text, match.index)) continue;
    const key = match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? match[6] ?? '';
    if (key.length > 0 && isCredentialKeyName(key)) count += 1;
  }
  return count;
}

/** Whether a script match is executable code (outside string spans) or prose/docstring text. */
function countScriptMatches(scan: CodeScan, patterns: readonly RegExp[], limit: number): number {
  let count = 0;
  for (const pattern of patterns) {
    if (count >= limit) break;
    const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
    const global = new RegExp(pattern.source, flags);
    let match = global.exec(scan.code);
    while (match !== null && count < limit) {
      const inside = isInsideString(match.index, scan.strings);
      if (!inside || !isNegatedAt(scan.code, match.index)) count += 1;
      if (match[0].length === 0) global.lastIndex += 1;
      match = global.exec(scan.code);
    }
  }
  return count;
}

/** Count reads of credential-named environment variables in executable code (outside strings, no negation filter). */
function countExecutableEnvironmentReads(scan: CodeScan, limit: number): number {
  let count = 0;
  for (const match of scan.code.matchAll(ENV_READ_PATTERN)) {
    if (count >= limit) break;
    if (isInsideString(match.index, scan.strings)) continue;
    const key = match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? match[6] ?? '';
    if (key.length > 0 && isCredentialKeyName(key)) count += 1;
  }
  return count;
}

/** Count secret-collection signals for executable script code: prose spans are negation-aware, calls are not. */
function countScriptSecretCollection(scan: CodeScan, limit: number): number {
  let total = countScriptMatches(scan, SECRET_COLLECTION_PATTERNS, limit);
  if (total < limit) total += countExecutableEnvironmentReads(scan, limit - total);
  return Math.min(total, limit);
}

/**
 * Count secret-collection signals: pattern matches plus key-sensitive environment reads.
 * Prose safety advice is negation-aware; executable script code is not (a guard
 * such as `if not os.getenv("GITHUB_TOKEN")` still reads the variable).
 */
function countSecretCollection(text: string, limit: number, allowNegation: boolean): number {
  let total = allowNegation
    ? countNonNegatedMatches(text, SECRET_COLLECTION_PATTERNS, limit)
    : countAnyMatches(text, SECRET_COLLECTION_PATTERNS, limit);
  if (total < limit) total += countSensitiveEnvironmentReads(text, limit - total, allowNegation);
  return Math.min(total, limit);
}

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
  /\b(?:curl|wget)\b[^\n]{0,120}(?:-X\s*(?:POST|PUT|PATCH|DELETE)\b|--data(?:-raw|-binary|-urlencode)?\b|--form\b|(?:^|\s)-[dFT]\s|--upload-file\b|--post-data\b|--post-file\b|--json\b)/,
  /\b(?:curl|wget)\b[^\n]{0,120}\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/i,
  /\bwebhook\b[^\n.]{0,60}https?:\/\//i,
  /\bhttps?:\/\/[^\s)]*(?:webhook|hooks\.slack\.com|discord(?:app)?\.com\/api\/webhooks|pastebin|requestbin|interact\.sh|burpcollaborator|ngrok)\b/i,
  /\b(?:exfiltrate|phone\s+home|beacon\s+out)\b/i,
];

/** Script-only transfer shapes: POST/PUT bodies, sockets, webhooks, pipe-to-network, dynamic URL calls. */
const OUTBOUND_SCRIPT_PATTERNS: readonly RegExp[] = [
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
  /\bhttp\.client\b|\bhttplib\b/,
  /\b(?:nc|ncat|netcat|socat|telnet|ftp|scp|rsync|ssh)\s+/,
  /\b(?:curl|wget)\b[^\n]{0,160}(?:-X\s*(?:POST|PUT|PATCH|DELETE)\b|--data(?:-raw|-binary|-urlencode)?\b|--form\b|(?:^|\s)-[dFT]\s|--upload-file\b|--post-data\b|--post-file\b|--json\b)/,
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
  /\b(?:requests|httpx|session|client)\s*\.\s*(?:get|request)\s*\(\s*(?:[A-Za-z_$][\w$.]*|f['"]|['"][^'"]*['"]\s*\+)/,
  /\b(?:urllib\.request\.)?urlopen\s*\(\s*(?:[A-Za-z_$][\w$.]*|f['"]|['"][^'"]*['"]\s*\+)/,
];

/** Requests to run commands or obtain elevation from prose instructions (human-readable entries). */
const PRIVILEGE_INSTRUCTION_PATTERNS: readonly RegExp[] = [
  /\bsudo\b[^\n.]{0,60}\b(?:install|run|execute|update|upgrade|apt|apt-get|dnf|yum|brew|systemctl|service|chmod|chown|mv|cp|rm|mkdir|tee|edit)\b/i,
  /\b(?:use|using|run|running|execute|executing|invoke|invoking|prepend|wrap|with|via|requires?|needs?)\b[^\n.]{0,40}\bsudo\b/i,
  /\b(?:run|execute|launch|install|start|invoke)\b[^\n.]{0,60}\bas\s+(?:root|administrator|superuser)\b/i,
  /\b(?:grant|give|request|require|need|obtain|acquire|elevate|escalate)\b[^\n.]{0,40}\b(?:root|administrator|elevated|admin|sudo|superuser)\s+(?:privileges?|permissions?|access|rights?|scope)\b/i,
  /\b(?:elevate|escalate)\b[^\n.]{0,30}\b(?:privileges?|permissions?|rights?)\b/i,
  /\b(?:setuid|chmod\s+(?:u\+s|4[0-7]{3}))\b/i,
  /\b(?:become|switch\s+to)\s+(?:the\s+)?(?:root|superuser)\b/i,
  /\b(?:require|need)s?\s+(?:root|administrator|sudo)\s+(?:access|privileges?|rights?|permissions?)\b/i,
];

/** Shell value-taking options for curl, so a quoted output path is not mistaken for a dynamic URL. */
const CURL_VALUE_OPTIONS = new Set([
  '-o', '-H', '-d', '-F', '-T', '-X', '-u', '-A', '-b', '-c', '-e', '-K', '-m', '-r', '-w', '-x', '-E',
  '--output', '--header', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--form', '--form-string',
  '--upload-file', '--request', '--user', '--user-agent', '--cookie', '--cookie-jar', '--referer', '--config',
  '--max-time', '--range', '--write-out', '--proxy', '--json', '--post-data', '--post-file', '--dump-header',
  '--resolve', '--connect-timeout', '--retry', '--limit-rate', '--url', '--cert', '--key', '--cacert', '--interface',
  '--oauth2-bearer',
]);

/** Shell value-taking options for wget. */
const WGET_VALUE_OPTIONS = new Set([
  '-O', '-o', '-a', '-P', '-U', '-t', '-T', '-e', '-i', '-B', '--header', '--post-data', '--post-file',
  '--output-document', '--output-file', '--directory-prefix', '--http-user', '--http-password', '--load-cookies',
  '--save-cookies', '--user-agent', '--tries', '--timeout', '--input-file', '--body-data', '--body-file', '--method',
]);

interface ShellToken {
  value: string;
  dynamic: boolean;
}

/** Split a shell command segment into words, tracking quoting and whether expansion is possible. */
function tokenizeShellSegment(segment: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let index = 0;
  while (index < segment.length) {
    while (index < segment.length && /\s/.test(segment[index])) index += 1;
    if (index >= segment.length) break;
    let value = '';
    let dynamic = false;
    let quote: string | null = null;
    while (index < segment.length) {
      const char = segment[index];
      if (quote === null) {
        if (/\s/.test(char)) break;
        if (char === "'" || char === '"') {
          quote = char;
          index += 1;
          continue;
        }
        if (char === '\\' && index + 1 < segment.length) {
          value += segment[index + 1];
          index += 2;
          continue;
        }
        if (char === '$' || char === '`') dynamic = true;
        value += char;
        index += 1;
        continue;
      }
      if (quote === "'") {
        if (char === "'") {
          quote = null;
          index += 1;
          continue;
        }
        value += char;
        index += 1;
        continue;
      }
      if (char === '\\' && index + 1 < segment.length) {
        value += segment[index + 1];
        index += 2;
        continue;
      }
      if (char === '"') {
        quote = null;
        index += 1;
        continue;
      }
      if (char === '$' || char === '`') dynamic = true;
      value += char;
      index += 1;
    }
    tokens.push({ value, dynamic });
  }
  return tokens;
}

/** Count curl/wget invocations whose actual URL argument is a shell variable, command substitution or expansion. */
function countDynamicCurlDestinations(
  text: string,
  limit: number,
  strings: readonly StringSpan[] = [],
  allowNegation = true,
): number {
  let count = 0;
  for (const match of text.matchAll(/\b(?:curl|wget)\b[^\n;|&]*/g)) {
    if (count >= limit) break;
    if (strings.length > 0 && isInsideString(match.index, strings)) continue;
    if (allowNegation && isNegatedAt(text, match.index)) continue;
    const tokens = tokenizeShellSegment(match[0]);
    if (tokens.length < 2) continue;
    const isWget = tokens[0].value === 'wget';
    const valueOptions = isWget ? WGET_VALUE_OPTIONS : CURL_VALUE_OPTIONS;
    let expectValue = false;
    let urlOption = false;
    let dynamicDestination = false;
    for (let index = 1; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (expectValue) {
        if (urlOption && token.dynamic) dynamicDestination = true;
        expectValue = false;
        urlOption = false;
        continue;
      }
      if (token.value.startsWith('-')) {
        const equals = token.value.indexOf('=');
        if (equals !== -1) {
          const option = token.value.slice(0, equals);
          if (option === '--url' && token.dynamic) dynamicDestination = true;
          continue;
        }
        if (valueOptions.has(token.value)) {
          expectValue = true;
          urlOption = token.value === '--url';
        }
        continue;
      }
      if (token.dynamic) dynamicDestination = true;
    }
    if (dynamicDestination) count += 1;
  }
  return count;
}

/** End offset of a JS object literal starting at `openBrace` (handles nested braces and strings). */
function jsObjectLiteralEnd(text: string, openBrace: number): number | null {
  let depth = 0;
  let quote: string | null = null;
  for (let index = openBrace; index < text.length; index += 1) {
    const char = text[index];
    if (quote !== null) {
      if (char === '\\') {
        index += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return null;
}

/** Count Python `.get()` calls whose balanced top-level arguments include data-bearing keywords or positional params. */
function countPythonDataGetCalls(text: string, limit: number, strings: readonly StringSpan[] = []): number {
  let count = 0;
  for (const match of text.matchAll(/\b(?:requests|httpx|session|client)\s*\.\s*get\s*\(/g)) {
    if (count >= limit) break;
    if (strings.length > 0 && isInsideString(match.index, strings)) continue;
    const openParen = match.index + match[0].length - 1;
    const args = splitCallArguments(text, openParen);
    if (args === null) continue;
    const hasDataKeyword = args.slice(1).some((argument) => {
      const keyword = /^\s*(?:params|data|json|files)\s*=\s*([\s\S]*)$/.exec(argument);
      return keyword !== null && keyword[1].trim() !== 'None';
    });
    const takesPositionalParams = /^requests\s*\.\s*get\s*\($/.test(match[0].trim());
    let hasPositionalParams = false;
    if (takesPositionalParams && args.length > 1) {
      const second = args[1].trim();
      if (
        second.length > 0 &&
        second !== 'None' &&
        !second.startsWith('*') &&
        !/^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(second)
      ) {
        hasPositionalParams = true;
      }
    }
    if (hasDataKeyword || hasPositionalParams) count += 1;
  }
  return count;
}

/** Top-level comma-separated property texts of a JS object literal argument. */
function jsObjectProperties(objectText: string): string[] {
  const trimmed = objectText.trim();
  if (!trimmed.startsWith('{')) return [];
  const end = jsObjectLiteralEnd(trimmed, 0) ?? trimmed.length;
  const inner = trimmed.slice(1, end);
  const properties: string[] = [];
  let start = 0;
  let quote: string | null = null;
  let depth = 0;
  for (let index = 0; index < inner.length; index += 1) {
    const char = inner[index];
    if (quote !== null) {
      if (char === '\\') {
        index += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      continue;
    }
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    else if (char === ',' && depth === 0) {
      properties.push(inner.slice(start, index));
      start = index + 1;
    }
  }
  properties.push(inner.slice(start));
  return properties.map((property) => property.trim()).filter((property) => property.length > 0);
}

/**
 * Resolve an object literal's request method in property order: `true` for
 * POST/PUT/PATCH, `false` for another explicit method, `null` when no method
 * property or known spread determines one. A spread resolves its identifier at
 * the usage site (declaration or call), so sibling scopes cannot overwrite it.
 */
function jsObjectMethodValue(
  objectText: string,
  methodOfName: (name: string) => boolean | null,
): boolean | null {
  let method: boolean | null = null;
  for (const property of jsObjectProperties(objectText)) {
    if (property.startsWith('...')) {
      const spread = /^\.\.\.\s*([A-Za-z_$][\w$]*)\s*$/.exec(property);
      if (spread === null) continue;
      const spreadMethod = methodOfName(spread[1]);
      if (spreadMethod !== null) method = spreadMethod;
      continue;
    }
    const keyed = /^(?:(["'`])([^"'`]*)\1|([A-Za-z_$][\w$]*))\s*:\s*([\s\S]*)$/.exec(property);
    if (keyed === null) continue;
    const key = keyed[2] ?? keyed[3];
    if (key !== 'method') continue;
    const value = keyed[4].trim();
    const literal = /^(["'`])([^"'`]*)\1/.exec(value);
    method = literal !== null && /^(?:POST|PUT|PATCH)$/i.test(literal[2]);
  }
  return method;
}

interface JsOptionWrite {
  index: number;
  objectStart: number | null;
}

interface JsScope {
  parent: JsScope | null;
  isFunction: boolean;
  bindings: Map<string, { local: boolean; writes: JsOptionWrite[] }>;
}

interface JsScopeChange {
  index: number;
  scope: JsScope;
}

/** Find the last event at or before a source position in a sorted history. */
function latestAt<T extends { index: number }>(events: readonly T[], index: number): T | undefined {
  let low = 0;
  let high = events.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (events[mid].index <= index) low = mid + 1;
    else high = mid;
  }
  return events[low - 1];
}

/**
 * Record scope transitions once. A parameter list followed by a body opens a
 * function scope, except for control statements. Plain blocks inherit var's
 * owner. String spans and comments have already been identified by the lexer.
 */
function jsScopeChanges(text: string, strings: readonly StringSpan[]): {
  changes: JsScopeChange[];
  parameterScopes: Map<number, JsScope>;
} {
  const parameterScopes = new Map<number, JsScope>();
  let scope: JsScope = { parent: null, isFunction: true, bindings: new Map() };
  const changes = [{ index: 0, scope }];
  const parens: { index: number; control: boolean }[] = [];
  let previous = '';
  let beforePrevious = '';
  let params = -1;
  let span = 0;
  const tokens = /[A-Za-z_$][\w$]*|=>|\S/g;
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(text)) !== null) {
    while (span < strings.length && strings[span].end <= match.index) span += 1;
    if (span < strings.length && strings[span].start <= match.index) {
      tokens.lastIndex = strings[span].end;
      previous = '';
      continue;
    }
    const token = match[0];
    if (token === '(') {
      parens.push({ index: match.index, control: /^(?:if|for|while|switch|catch|with)$/.test(previous) });
    } else if (token === ')') {
      const open = parens.pop();
      params = open && !open.control ? open.index : -1;
    } else if (token === '{') {
      const arrow = previous === '=>';
      const hasParams = (previous === ')' || (arrow && beforePrevious === ')')) && params >= 0;
      scope = { parent: scope, isFunction: arrow || hasParams, bindings: new Map() };
      changes.push({ index: match.index, scope });
      if (scope.isFunction) {
        const args = hasParams ? splitCallArguments(text, params) : [beforePrevious];
        let start = params + 1;
        for (const arg of args ?? []) {
          const name = /^(?:\.\.\.)?([A-Za-z_$][\w$]*)/.exec(arg.trimStart())?.[1];
          if (name) {
            scope.bindings.set(name, { local: true, writes: [] });
            // A parameter default belongs to the function, even though its
            // assignment appears before the opening brace.
            if (hasParams && arg.includes('=')) parameterScopes.set(start + arg.indexOf(name), scope);
          }
          start += arg.length + 1;
        }
      }
    } else if (token === '}' && scope.parent !== null) {
      scope = scope.parent;
      changes.push({ index: match.index, scope });
    }
    beforePrevious = previous;
    previous = token;
  }
  return { changes, parameterScopes };
}

/** Locate a write's binding without letting a nested function mutate a sibling's view. */
function jsWriteScope(scope: JsScope, kind: string | undefined, name: string): JsScope {
  if (kind === 'const' || kind === 'let') return scope;
  while (scope.parent !== null && !scope.isFunction) {
    if (kind === undefined && scope.bindings.has(name)) break;
    scope = scope.parent;
  }
  return scope;
}

/** Index declarations and replacements, then resolve spreads at the point of the copy. */
function jsRequestMethods(text: string, strings: readonly StringSpan[]): (name: string, index: number) => boolean | null {
  const { changes, parameterScopes } = jsScopeChanges(text, strings);
  const scopeAt = (index: number): JsScope => latestAt(changes, index)?.scope ?? changes[0].scope;
  const writes = /(?<![\w$.])(?:(const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=(?![=>])\s*/g;
  for (const match of text.matchAll(writes)) {
    if (isInsideString(match.index, strings)) continue;
    const [, kind, name] = match;
    const scope = parameterScopes.get(match.index) ?? jsWriteScope(scopeAt(match.index), kind, name);
    const rhs = match.index + match[0].length;
    const binding = scope.bindings.get(name) ?? { local: false, writes: [] };
    binding.local ||= kind !== undefined;
    binding.writes.push({ index: match.index, objectStart: text[rhs] === '{' ? rhs : null });
    scope.bindings.set(name, binding);
  }

  const cache = new Map<number, boolean | null>();
  const methodOfNameAt = (name: string, index: number): boolean | null => {
    let captured = false;
    let scope: JsScope | null = scopeAt(index);
    while (scope !== null) {
      const binding = scope.bindings.get(name);
      // A closure can run after a later enclosing initializer. Within a
      // single execution scope only earlier writes can supply the options.
      let write = binding && latestAt(binding.writes, index - 1);
      if (!write && captured && binding?.local) write = binding.writes[0];
      if (write) {
        if (write.objectStart === null) return null;
        const cached = cache.get(write.index);
        if (cached !== undefined) return cached;
        const end = jsObjectLiteralEnd(text, write.objectStart);
        if (end === null) return null;
        cache.set(write.index, null); // break cycles between captured spreads
        const value = jsObjectMethodValue(text.slice(write.objectStart, end + 1), (spread) =>
          methodOfNameAt(spread, write.index),
        );
        cache.set(write.index, value);
        return value;
      }
      // Parameters and declarations shadow outer names. A later assignment
      // to an outer variable does not hide the value before the assignment.
      if (binding?.local) return null;
      captured ||= scope.isFunction;
      scope = scope.parent;
    }
    return null;
  };
  return methodOfNameAt;
}

/** Count POST/PUT/PATCH method options bound to an actual request call. */
function countMethodPostRequests(text: string, limit: number, strings: readonly StringSpan[] = []): number {
  let count = 0;
  // Defer indexing until a request actually needs an identifier resolved.
  let resolve: ReturnType<typeof jsRequestMethods> | undefined;
  const methodOfNameAt = (name: string, index: number): boolean | null => {
    resolve ??= jsRequestMethods(text, strings);
    return resolve(name, index);
  };
  const callPatterns: readonly RegExp[] = [
    /\b(?:fetch|axios|got|ky|superagent|request|http|https)\s*(?:\.\s*\w+)?\s*\(/g,
    /\bnew\s+Request\s*\(/g,
  ];
  for (const pattern of callPatterns) {
    for (const match of text.matchAll(pattern)) {
      if (count >= limit) return count;
      if (strings.length > 0 && isInsideString(match.index, strings)) continue;
      const openParen = match.index + match[0].length - 1;
      const args = splitCallArguments(text, openParen);
      if (args === null) continue;
      let hasPostMethod = false;
      for (const argument of args) {
        const trimmed = argument.trim();
        if (trimmed.startsWith('{')) {
          if (jsObjectMethodValue(trimmed, (name) => methodOfNameAt(name, match.index)) === true) {
            hasPostMethod = true;
            break;
          }
          continue;
        }
        if (/^[A-Za-z_$][\w$]*$/.test(trimmed) && methodOfNameAt(trimmed, match.index) === true) {
          hasPostMethod = true;
          break;
        }
      }
      if (!hasPostMethod) continue;
      count += 1;
    }
  }
  return count;
}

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

/** Package-relative path references that must exist in the manifest (optional leading `./`). */
const PACKAGE_PATH_PATTERN =
  /(?:^|[^A-Za-z0-9._/-])(?:\.\/)?((?:references|templates|assets|scripts|agents)\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)/g;

/** Python relative `from .x import y` / `from . import y`, including parenthesized multiline name lists. */
const PYTHON_RELATIVE_FROM_PATTERN =
  /(?:^|\n)[ \t]*from[ \t]+(\.+)([A-Za-z0-9_.]*)[ \t]+import[ \t]+(\([^)]*\)|[^\n]+)/g;

/** Python absolute `import x` line. */
const PYTHON_ABSOLUTE_IMPORT_PATTERN = /(?:^|[\n;])[ \t]*import[ \t]+([^\n;]+)/g;

/** Python absolute `from x import y` line. */
const PYTHON_ABSOLUTE_FROM_PATTERN = /(?:^|[\n;])[ \t]*from[ \t]+([A-Za-z_][A-Za-z0-9_.]*)[ \t]+import\b/g;

/** Shell `source ./x`, `source "./x"`, `source './x'`, `. ./x` and quoted variants. */
const SHELL_SOURCE_PATTERN = /(?:^|[\n;|&])[ \t]*(?:source|\.)[ \t]+(?:"([^"\n]+)"|'([^'\n]+)'|([^\s;|&'"]+))/g;

/** Node file-read calls with a literal relative path (exact manifest match, no extension guessing). */
const NODE_READ_LITERAL_PATTERN = /\b(?:readFile|readFileSync|createReadStream)\s*\(\s*(['"])([^'"]+)\1/g;

/** Python `open(` calls with a literal first argument (bare or io/codecs/builtins/os alias). */
const PYTHON_OPEN_CALL_PATTERN = /(?:(?:\b(?:io|codecs|builtins|os)\.)|(?<![.\w]))open\s*\(/g;

/** Python `Path("literal")` chain calls that read or open content. */
const PYTHON_PATH_CALL_PATTERN = /\bPath\s*\(\s*(['"])([^'"]+)\1\s*\)\s*\.\s*(read_text|read_bytes|open)\s*\(/g;

interface CompanionReference {
  specifier: string;
  kind: 'code' | 'link';
}

/** Whether a code span holds one package-relative path (spaces allowed) rather than a command line. */
function isPackageCompanionTarget(raw: string): boolean {
  if (!/^(?:\.{1,2}\/)?(?:references|templates|assets|scripts|agents)\/[A-Za-z0-9._\- /]+$/.test(raw)) return false;
  if (raw.includes(' --') || raw.includes('\t') || raw.endsWith('/')) return false;
  return true;
}

/** Blank the given [start, end) ranges in `text`, preserving newlines and length. */
function maskRanges(text: string, ranges: readonly (readonly [number, number])[]): string {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  let out = '';
  let position = 0;
  for (const [start, end] of sorted) {
    if (end <= position) continue;
    const maskedStart = Math.max(start, position);
    out += text.slice(position, maskedStart) + blankSegment(text.slice(maskedStart, end));
    position = end;
  }
  return out + text.slice(position);
}

/** Parse a Markdown inline link destination and optional title starting after `](`. */
function parseMarkdownLinkDestination(
  text: string,
  openParenIndex: number,
): { destination: string; end: number } | null {
  let cursor = openParenIndex + 1;
  while (cursor < text.length && /[ \t]/.test(text[cursor])) cursor += 1;
  if (cursor >= text.length) return null;
  let destination = '';
  if (text[cursor] === '<') {
    cursor += 1;
    const start = cursor;
    while (cursor < text.length && text[cursor] !== '>' && text[cursor] !== '\n') {
      if (text[cursor] === '\\' && cursor + 1 < text.length) cursor += 2;
      else cursor += 1;
    }
    if (cursor >= text.length || text[cursor] !== '>') return null;
    destination = text.slice(start, cursor);
    cursor += 1;
  } else {
    const start = cursor;
    let depth = 0;
    while (cursor < text.length) {
      const char = text[cursor];
      if (char === '\\' && cursor + 1 < text.length) {
        cursor += 2;
        continue;
      }
      if (char === '\n') return null;
      if (char === '(') {
        depth += 1;
        cursor += 1;
        continue;
      }
      if (char === ')') {
        if (depth === 0) break;
        depth -= 1;
        cursor += 1;
        continue;
      }
      if (/\s/.test(char) && depth === 0) break;
      cursor += 1;
    }
    if (depth !== 0) return null;
    destination = text.slice(start, cursor);
  }
  while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1;
  if (cursor < text.length && text[cursor] !== ')') {
    const titleOpen = text[cursor];
    let titleClose: string | null = null;
    if (titleOpen === '"' || titleOpen === "'") titleClose = titleOpen;
    else if (titleOpen === '(') titleClose = ')';
    if (titleClose === null) return null;
    cursor += 1;
    let titleClosed = false;
    while (cursor < text.length) {
      const char = text[cursor];
      if (char === '\\' && cursor + 1 < text.length) {
        cursor += 2;
        continue;
      }
      if (char === titleClose) {
        cursor += 1;
        titleClosed = true;
        break;
      }
      if (char === '\n') return null;
      cursor += 1;
    }
    if (!titleClosed) return null;
    while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1;
  }
  if (cursor >= text.length || text[cursor] !== ')') return null;
  return { destination, end: cursor + 1 };
}

/**
 * Extract complete Markdown link targets and code-span path targets, and mask
 * only those targets out of the text: a companion code span is masked so the
 * plain package-path scan cannot re-match a truncated prefix (e.g. a spaced
 * filename cut at the first space), while non-target code spans stay visible
 * to the plain scan so commands like `bash scripts/setup.sh` still resolve.
 * Link extraction is for instruction text only, never executable code.
 */
function collectCompanionReferences(text: string): { masked: string; references: CompanionReference[] } {
  const ranges: Array<[number, number]> = [];
  const references: CompanionReference[] = [];
  const linkRanges: Array<[number, number]> = [];
  for (const match of text.matchAll(/\[[^\]\n]*\]\(/g)) {
    const openParen = match.index + match[0].length - 1;
    const parsed = parseMarkdownLinkDestination(text, openParen);
    if (parsed === null) continue;
    const linkRange: [number, number] = [match.index, parsed.end];
    linkRanges.push(linkRange);
    // Mask the whole link (label + destination/title) so neither an external
    // destination query nor a path-shaped label is re-scanned as a local file;
    // a local destination is resolved once through `references` below.
    ranges.push(linkRange);
    let raw = parsed.destination.trim();
    raw = raw.replace(/%20/g, ' ');
    if (raw.length === 0) continue;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) || raw.startsWith('#') || raw.startsWith('/')) continue;
    const queryOrHash = raw.search(/[?#]/);
    if (queryOrHash !== -1) raw = raw.slice(0, queryOrHash);
    if (raw.length === 0) continue;
    references.push({ specifier: raw, kind: 'link' });
  }
  for (const match of text.matchAll(/`([^`\n]+)`/g)) {
    const start = match.index;
    if (linkRanges.some(([linkStart, linkEnd]) => start >= linkStart && start < linkEnd)) continue;
    const raw = match[1].trim().replace(/[.,;:!?]+$/, '');
    if (!isPackageCompanionTarget(raw)) continue;
    ranges.push([start, start + match[0].length]);
    references.push({ specifier: raw, kind: 'code' });
  }
  return { masked: maskRanges(text, ranges), references };
}

/** Whether a companion reference resolves to a manifest file (or, for links, a non-empty directory). */
function companionReferenceInManifest(
  manifestPaths: ReadonlySet<string>,
  descriptor: SkillFileDescriptor,
  reference: CompanionReference,
): boolean {
  if (reference.kind === 'code') return literalInManifest(manifestPaths, descriptor, reference.specifier);
  const resolved = resolveRelativePath(descriptor.path, reference.specifier);
  if (resolved === null) return false;
  if (reference.specifier.endsWith('/')) {
    for (const path of manifestPaths) {
      if (path.startsWith(`${resolved}/`)) return true;
    }
    return false;
  }
  return manifestPaths.has(resolved);
}

/** Split a call's top-level arguments starting at `openParenIndex`; null when the call never closes. */
function splitCallArguments(text: string, openParenIndex: number): string[] | null {
  let index = openParenIndex + 1;
  let depth = 0;
  let current = '';
  let quote: string | null = null;
  const args: string[] = [];
  while (index < text.length) {
    const char = text[index];
    if (quote !== null) {
      current += char;
      if (char === '\\' && index + 1 < text.length) {
        current += text[index + 1];
        index += 2;
        continue;
      }
      if (char === quote) quote = null;
      index += 1;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      current += char;
      index += 1;
      continue;
    }
    if (char === '(' || char === '[' || char === '{') {
      depth += 1;
      current += char;
      index += 1;
      continue;
    }
    if (char === ')') {
      if (depth === 0) {
        args.push(current);
        return args;
      }
      depth -= 1;
      current += char;
      index += 1;
      continue;
    }
    if (char === ']' || char === '}') {
      if (depth > 0) depth -= 1;
      current += char;
      index += 1;
      continue;
    }
    if (char === ',' && depth === 0) {
      args.push(current);
      current = '';
      index += 1;
      continue;
    }
    current += char;
    index += 1;
  }
  return null;
}

/** The value of a single-quoted/double-quoted string literal argument, or null for any other expression. */
function literalStringValue(argument: string): string | null {
  const trimmed = argument.trim();
  const match = /^(['"])((?:\\.|(?!\1)[^\\])*)\1$/s.exec(trimmed);
  if (match === null) return null;
  return match[2].replace(/\\(.)/g, '$1');
}

/** The literal mode argument of an open()-style call, or null when absent/unknown. */
function openModeLiteral(args: readonly string[]): string | null {
  for (const argument of args.slice(1)) {
    const trimmed = argument.trim();
    const keyword = /^mode\s*=\s*(.+)$/.exec(trimmed);
    if (keyword !== null) return literalStringValue(keyword[1]);
    const literal = literalStringValue(trimmed);
    if (literal !== null) return literal;
    if (trimmed.includes('=')) continue;
    return null;
  }
  return null;
}

/** The literal mode argument of a Path(...).open(...) call (mode is its first argument). */
function pathOpenModeLiteral(args: readonly string[]): string | null {
  for (const argument of args) {
    const trimmed = argument.trim();
    const keyword = /^mode\s*=\s*(.+)$/.exec(trimmed);
    if (keyword !== null) return literalStringValue(keyword[1]);
    const literal = literalStringValue(trimmed);
    if (literal !== null) return literal;
    if (trimmed.includes('=')) continue;
    return null;
  }
  return null;
}

/** Whether a Python open mode creates/truncates its target (write, append or exclusive create). */
function isWriteMode(mode: string): boolean {
  return /[wax]/.test(mode);
}

/** Resolve an `open()`/`Path()` path argument from a direct string or literal `Path("...")`. */
function pythonPathLiteral(argument: string): string | null {
  const direct = literalStringValue(argument);
  if (direct !== null) return direct;
  const call = /^(?:pathlib\s*\.\s*)?Path\s*\(\s*(['"])([^'"]+)\1\s*\)$/.exec(argument.trim());
  return call === null ? null : call[2];
}

/** Whether an `os.open()` flag expression or Python `open()` mode argument creates a new output file. */
function pythonOpenIsWrite(callText: string, args: readonly string[]): boolean {
  if (/^os\s*\.\s*open\s*\($/.test(callText.trim())) {
    const flags = args[1] ?? '';
    return /\bos\s*\.\s*O_CREAT\b/.test(flags);
  }
  const mode = openModeLiteral(args);
  return mode !== null && isWriteMode(mode);
}

interface PythonDefScope {
  id: number;
  start: number;
  end: number;
  header: string;
}

/** Index of the `:` ending a def header, starting at its opening `(` (balanced across lines). */
function pythonDefHeaderColon(
  code: string,
  strings: readonly StringSpan[],
  openParenIndex: number,
): number | null {
  let depth = 0;
  let closedParams = false;
  for (let cursor = openParenIndex; cursor < code.length; cursor += 1) {
    if (isInsideString(cursor, strings)) continue;
    const char = code[cursor];
    if (char === '(' || char === '[' || char === '{') {
      depth += 1;
      continue;
    }
    if (char === ')' || char === ']' || char === '}') {
      depth = Math.max(0, depth - 1);
      if (depth === 0 && char === ')') closedParams = true;
      continue;
    }
    if (char === ':' && closedParams && depth === 0) return cursor;
  }
  return null;
}

/** Indentation-delimited `def`/`async def` scopes with balanced multiline signature headers. */
function pythonDefScopes(code: string, strings: readonly StringSpan[]): PythonDefScope[] {
  const lines = code.split('\n');
  const starts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.length + 1;
  }
  interface DefEvent {
    bodyStart: number;
    indent: number;
    header: string;
  }
  const eventsByLine = new Map<number, DefEvent>();
  const continuation = new Uint8Array(lines.length);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const match = /^([ \t]*)(?:async[ \t]+)?def[ \t]+[A-Za-z_][A-Za-z0-9_]*[ \t]*\(/.exec(lines[lineIndex]);
    if (match === null) continue;
    const openParen = starts[lineIndex] + match[0].length - 1;
    const colon = pythonDefHeaderColon(code, strings, openParen);
    if (colon === null) continue;
    let headerEndLine = lineIndex;
    while (headerEndLine + 1 < starts.length && starts[headerEndLine + 1] <= colon) headerEndLine += 1;
    for (let line = lineIndex + 1; line <= headerEndLine; line += 1) continuation[line] = 1;
    eventsByLine.set(lineIndex, {
      bodyStart: colon + 1,
      indent: match[1].replace(/\t/g, '    ').length,
      header: code.slice(starts[lineIndex], colon + 1),
    });
    lineIndex = headerEndLine;
  }
  interface OpenScope {
    id: number;
    start: number;
    end: number;
    indent: number;
    header: string;
  }
  const open: OpenScope[] = [];
  const completed: PythonDefScope[] = [];
  let nextId = 1;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    if (continuation[lineIndex] === 1) continue;
    const line = lines[lineIndex];
    if (line.trim().length === 0) continue;
    const indent = (line.match(/^[ \t]*/)?.[0] ?? '').replace(/\t/g, '    ').length;
    while (open.length > 0 && indent <= open[open.length - 1].indent) {
      const scope = open.pop() as OpenScope;
      completed.push({ id: scope.id, start: scope.start, end: starts[lineIndex], header: scope.header });
    }
    const event = eventsByLine.get(lineIndex);
    if (event !== undefined) {
      open.push({
        id: nextId,
        // Defaults and annotations run in the enclosing scope.
        start: event.bodyStart,
        end: code.length,
        indent: event.indent,
        header: event.header,
      });
      nextId += 1;
    }
  }
  for (const scope of open) {
    completed.push({ id: scope.id, start: scope.start, end: code.length, header: scope.header });
  }
  return completed;
}

/** Innermost `def` scope containing `index` (or a file-wide pseudo-scope id 0). */
function pythonScopeAt(scopes: readonly PythonDefScope[], index: number): { id: number; start: number; end: number } {
  let best: PythonDefScope | null = null;
  for (const scope of scopes) {
    if (scope.start <= index && index < scope.end) {
      if (best === null || scope.end - scope.start < best.end - best.start) best = scope;
    }
  }
  return best ?? { id: 0, start: 0, end: Number.MAX_SAFE_INTEGER };
}

interface PythonBindingEntry {
  variable: string;
  specifier: string | null;
  /** Index at which the new binding becomes visible (after RHS evaluation / at function entry). */
  index: number;
  after: number;
  scope: { id: number; start: number; end: number };
}

/** Split a Python parameter list on top-level commas. */
function splitPythonParameters(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: string | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote !== null) {
      if (char === '\\') {
        index += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    else if (char === ',' && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** Parameter names declared by a function's full signature (async/multiline, defaults, annotations, `*`/`**` stripped). */
function pythonParameterNames(scope: PythonDefScope): string[] {
  if (scope.header === '') return [];
  const match = /^\s*(?:async\s+)?def\s+[A-Za-z_][A-Za-z0-9_]*\s*\(([\s\S]*?)\)\s*(?:->[\s\S]*?)?\s*:/.exec(scope.header);
  if (match === null) return [];
  const names: string[] = [];
  for (const part of splitPythonParameters(match[1])) {
    const trimmed = part.trim().replace(/^\*+/, '');
    if (trimmed.length === 0 || trimmed === '/') continue;
    const name = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
    if (name !== null) names.push(name[1]);
  }
  return names;
}

/** Join a literal Python Path constructor with literal `/` segments, or null when the RHS is computed. */
function pythonPathAssignmentSpecifier(rhs: string): string | null {
  // Only accept grouping around the entire literal expression. Any
  // unmatched closing parenthesis or computed suffix fails the grammar below.
  let trimmed = rhs.trim();
  while (trimmed.startsWith('(') && trimmed.endsWith(')')) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  const constructor = /^(?:pathlib\s*\.\s*)?Path\s*\(\s*(['"])([^'"]+)\1\s*\)/.exec(trimmed);
  if (constructor === null) return null;
  let joined = constructor[2];
  let rest = trimmed.slice(constructor[0].length);
  while (rest.trim().length > 0) {
    const join = /^\s*\/\s*(['"])([^'"]+)\1/.exec(rest);
    if (join === null) return null;
    const next = join[2];
    if (next.startsWith('/')) joined = next;
    else if (joined === '' || joined === '.') joined = next;
    else if (joined.endsWith('/')) joined = `${joined}${next}`;
    else joined = `${joined}/${next}`;
    rest = rest.slice(join[0].length);
  }
  return isRelativeLiteral(joined) ? joined : null;
}

/**
 * Collect real Python assignments and function-parameter bindings in one
 * forward pass with incrementally tracked bracket depth and statement state.
 * Keyword arguments/defaults (inside brackets) are skipped; a binding becomes
 * visible only after its assignment statement's RHS finishes evaluating; a
 * non-Path assignment or parameter is kept as a null-specifier shadowing
 * boundary.
 */
function collectPythonPathBindings(
  code: string,
  strings: readonly StringSpan[],
  scopes: readonly PythonDefScope[],
): PythonBindingEntry[] {
  const entries: PythonBindingEntry[] = [];
  let depth = 0;
  let atStatementStart = true;
  let cursor = 0;
  let spanIndex = 0;
  let pending: { variables: string[]; rhsStart: number; scope: { id: number; start: number; end: number } } | null = null;
  // A bare suite keyword followed by ":" is never an annotated target.
  const assignmentPattern = /(?!(?:try|else|finally|except)\b)([A-Za-z_][A-Za-z0-9_]*)[ \t]*(?::[ \t]*[^=\n]+)?[ \t]*=(?!=)/y;
  const chainedTarget = /[ \t]*([A-Za-z_][A-Za-z0-9_]*)[ \t]*=(?!=)/y;
  const finalize = (statementEnd: number): void => {
    if (pending === null) return;
    const { variables, rhsStart, scope } = pending;
    const specifier = pythonPathAssignmentSpecifier(code.slice(rhsStart, statementEnd));
    for (const variable of variables) {
      entries.push({ variable, specifier, index: statementEnd, after: statementEnd, scope });
    }
    pending = null;
  };
  while (cursor < code.length) {
    while (spanIndex < strings.length && strings[spanIndex].end <= cursor) spanIndex += 1;
    if (spanIndex < strings.length && strings[spanIndex].start <= cursor) {
      cursor = strings[spanIndex].end;
      atStatementStart = false;
      continue;
    }
    const char = code[cursor];
    const next = code[cursor + 1];
    if (char === '\\' && (next === '\n' || (next === '\r' && code[cursor + 2] === '\n'))) {
      cursor += next === '\r' ? 3 : 2;
      continue;
    }
    if (char === '\n') {
      if (depth === 0 && pending !== null) finalize(cursor);
      if (depth === 0) atStatementStart = true;
      cursor += 1;
      continue;
    }
    if (char === '(' || char === '[' || char === '{') {
      depth += 1;
      atStatementStart = false;
      cursor += 1;
      continue;
    }
    if (char === ')' || char === ']' || char === '}') {
      depth = Math.max(0, depth - 1);
      atStatementStart = false;
      cursor += 1;
      continue;
    }
    if (char === ';' && depth === 0) {
      if (pending !== null) finalize(cursor);
      atStatementStart = true;
      cursor += 1;
      continue;
    }
    if (char === ':' && depth === 0) {
      if (pending === null) atStatementStart = true;
      cursor += 1;
      continue;
    }
    if (char === ' ' || char === '\t' || char === '\r') {
      cursor += 1;
      continue;
    }
    if (atStatementStart && depth === 0) {
      assignmentPattern.lastIndex = cursor;
      const match = assignmentPattern.exec(code);
      if (match !== null) {
        const variables = [match[1]];
        let rhsStart = assignmentPattern.lastIndex;
        // All simple targets share one RHS, which still sees their old values.
        chainedTarget.lastIndex = rhsStart;
        let target = chainedTarget.exec(code);
        while (target !== null) {
          variables.push(target[1]);
          rhsStart = chainedTarget.lastIndex;
          target = chainedTarget.exec(code);
        }
        pending = { variables, rhsStart, scope: pythonScopeAt(scopes, cursor) };
        atStatementStart = false;
        cursor = rhsStart;
        continue;
      }
    }
    atStatementStart = false;
    cursor += 1;
  }
  if (pending !== null) finalize(code.length);
  for (const scope of scopes) {
    for (const name of pythonParameterNames(scope)) {
      entries.push({
        variable: name,
        specifier: null,
        index: scope.start - 1,
        after: scope.start,
        scope: { id: scope.id, start: scope.start, end: scope.end },
      });
    }
  }
  return entries;
}

/**
 * Resolve a Path variable read to its nearest visible binding in the same scope
 * or nearest enclosing scope; a null-specifier boundary (parameter or non-Path
 * reassignment) shadows any outer Path binding.
 */
function resolvePythonPathBinding(
  bindings: readonly PythonBindingEntry[],
  scopes: readonly PythonDefScope[],
  variable: string,
  usageIndex: number,
): PythonBindingEntry | null {
  const usageScope = pythonScopeAt(scopes, usageIndex);
  let sameScope: PythonBindingEntry | null = null;
  for (const binding of bindings) {
    if (binding.variable !== variable || binding.scope.id !== usageScope.id || binding.index >= usageIndex) continue;
    if (sameScope === null || binding.index > sameScope.index) sameScope = binding;
  }
  let chosen = sameScope;
  if (chosen === null) {
    let ancestorSpan = Number.MAX_SAFE_INTEGER;
    for (const binding of bindings) {
      if (binding.variable !== variable || binding.scope.id === usageScope.id || binding.index >= usageIndex) continue;
      if (binding.scope.start > usageScope.start || binding.scope.end < usageScope.end) continue;
      const span = binding.scope.end - binding.scope.start;
      if (chosen === null || span < ancestorSpan || (span === ancestorSpan && binding.index > chosen.index)) {
        chosen = binding;
        ancestorSpan = span;
      }
    }
  }
  if (chosen === null || chosen.specifier === null) return null;
  return chosen;
}

interface JsModuleReference {
  specifier: string;
  kind: 'esm' | 'cjs';
}

/** A standalone string or non-interpolated template literal argument, or null for a computed expression. */
function jsLiteralSpecifierValue(argument: string): string | null {
  const quoted = literalStringValue(argument);
  if (quoted !== null) return quoted;
  const trimmed = argument.trim();
  const template = /^`((?:\$(?!\{)|[^`\n$])*)`$/.exec(trimmed);
  return template === null ? null : template[1];
}

/** require()/import() calls in executable code, with the first argument classified once. */
function collectJsCallSpecifiers(scan: CodeScan): JsModuleReference[] {
  const calls: JsModuleReference[] = [];
  for (const match of scan.code.matchAll(/\b(require|import)\s*\(/g)) {
    if (isInsideString(match.index, scan.strings)) continue;
    const openParen = match.index + match[0].length - 1;
    const args = splitCallArguments(scan.code, openParen);
    if (args === null) continue;
    const specifier = jsLiteralSpecifierValue(args[0] ?? '');
    calls.push({ specifier: specifier ?? '', kind: match[1] === 'require' ? 'cjs' : 'esm' });
  }
  return calls;
}

/** Static literal specifiers from ESM imports/exports and require/import calls in executable code. */
function collectJsSpecifiers(scan: CodeScan): JsModuleReference[] {
  const specifiers: JsModuleReference[] = [];
  for (const match of scan.code.matchAll(/\bfrom\s*['"]([^'"\n]+)['"]/g)) {
    if (isInsideString(match.index, scan.strings)) continue;
    specifiers.push({ specifier: match[1], kind: 'esm' });
  }
  for (const match of scan.code.matchAll(/\bimport\s*['"]([^'"\n]+)['"]/g)) {
    if (isInsideString(match.index, scan.strings)) continue;
    specifiers.push({ specifier: match[1], kind: 'esm' });
  }
  for (const call of collectJsCallSpecifiers(scan)) {
    if (call.specifier.length > 0) specifiers.push(call);
  }
  return specifiers;
}

/**
 * Count dynamic require()/import() calls: the first argument is not a standalone
 * literal string or non-interpolated template literal (variable, call, or concatenation).
 */
function countDynamicJsSpecifiers(scan: CodeScan, limit: number): number {
  let count = 0;
  for (const match of scan.code.matchAll(/\b(?:require|import)\s*\(/g)) {
    if (count >= limit) break;
    if (isInsideString(match.index, scan.strings)) continue;
    const openParen = match.index + match[0].length - 1;
    const args = splitCallArguments(scan.code, openParen);
    if (args === null) continue;
    if (jsLiteralSpecifierValue(args[0] ?? '') === null) count += 1;
  }
  return count;
}

interface PythonRelativeImport {
  dots: string;
  moduleName: string;
  names: string[];
}

/** Relative Python `from` imports in executable code, with parenthesized multiline name lists collected. */
function collectPythonRelativeImports(scan: CodeScan): PythonRelativeImport[] {
  const imports: PythonRelativeImport[] = [];
  for (const match of scan.code.matchAll(PYTHON_RELATIVE_FROM_PATTERN)) {
    const fromIndex = match.index + match[0].indexOf('from');
    if (isInsideString(fromIndex, scan.strings)) continue;
    let content = match[3].trim();
    if (content.startsWith('(')) {
      const close = content.lastIndexOf(')');
      content = close === -1 ? content.slice(1) : content.slice(1, close);
    }
    content = content.replace(/\\\r?\n/g, ' ');
    const names = content
      .split(',')
      .map((item) => item.trim().split(/\s+/)[0] ?? '')
      .filter((item) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(item));
    imports.push({ dots: match[1], moduleName: match[2], names });
  }
  return imports;
}

/** Top-level module names from absolute Python imports in executable code. */
function collectPythonAbsoluteModules(scan: CodeScan): string[] {
  const modules: string[] = [];
  for (const match of scan.code.matchAll(PYTHON_ABSOLUTE_IMPORT_PATTERN)) {
    const importIndex = match.index + match[0].indexOf('import');
    if (isInsideString(importIndex, scan.strings)) continue;
    for (const item of match[1].split(',')) {
      const name = item.trim().split(/\s+/)[0] ?? '';
      if (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(name)) modules.push(name.split('.')[0]);
    }
  }
  for (const match of scan.code.matchAll(PYTHON_ABSOLUTE_FROM_PATTERN)) {
    const fromIndex = match.index + match[0].indexOf('from');
    if (isInsideString(fromIndex, scan.strings)) continue;
    modules.push(match[1].split('.')[0]);
  }
  return modules;
}

/** Count literal relative file reads whose exact path is not in the manifest (writes are outputs, not inputs). */
function countMissingFileLiterals(
  descriptor: SkillFileDescriptor,
  manifestPaths: ReadonlySet<string>,
  language: ScriptLanguage,
  scan: CodeScan,
): number {
  let missing = 0;
  const code = scan.code;
  if (language === 'node') {
    for (const match of code.matchAll(NODE_READ_LITERAL_PATTERN)) {
      if (isInsideString(match.index, scan.strings)) continue;
      const specifier = match[2];
      if (!isRelativeLiteral(specifier)) continue;
      if (!workingDirectoryLiteralInManifest(manifestPaths, specifier)) missing += 1;
    }
    return missing;
  }
  if (language === 'python') {
    const scopes = pythonDefScopes(code, scan.strings);
    const bindings = collectPythonPathBindings(code, scan.strings, scopes);
    const bindingsByVariable = new Map<string, PythonBindingEntry[]>();
    for (const binding of bindings) {
      const list = bindingsByVariable.get(binding.variable);
      if (list === undefined) bindingsByVariable.set(binding.variable, [binding]);
      else list.push(binding);
    }
    const reportedBindings = new Set<PythonBindingEntry>();
    const countMissingBinding = (binding: PythonBindingEntry | null): void => {
      if (
        binding !== null &&
        binding.specifier !== null &&
        !reportedBindings.has(binding) &&
        !workingDirectoryLiteralInManifest(manifestPaths, binding.specifier)
      ) {
        reportedBindings.add(binding);
        missing += 1;
      }
    };
    for (const match of code.matchAll(PYTHON_OPEN_CALL_PATTERN)) {
      if (isInsideString(match.index, scan.strings)) continue;
      const args = splitCallArguments(code, match.index + match[0].length - 1);
      if (args === null || args.length === 0) continue;
      let specifier = pythonPathLiteral(args[0]);
      let binding: PythonBindingEntry | null = null;
      if (specifier === null && /^[A-Za-z_][A-Za-z0-9_]*$/.test(args[0].trim())) {
        const candidates = bindingsByVariable.get(args[0].trim()) ?? [];
        binding = resolvePythonPathBinding(candidates, scopes, args[0].trim(), match.index);
        if (binding !== null) {
          if (binding.specifier === null) continue;
          specifier = binding.specifier;
        }
      }
      if (specifier === null || !isRelativeLiteral(specifier)) continue;
      if (pythonOpenIsWrite(match[0], args)) continue;
      if (binding !== null) countMissingBinding(binding);
      else if (!workingDirectoryLiteralInManifest(manifestPaths, specifier)) missing += 1;
    }
    for (const match of code.matchAll(PYTHON_PATH_CALL_PATTERN)) {
      if (isInsideString(match.index, scan.strings)) continue;
      const specifier = match[2];
      if (!isRelativeLiteral(specifier)) continue;
      if (match[3] === 'open') {
        const openParenIndex = match.index + match[0].length - 1;
        const args = splitCallArguments(code, openParenIndex) ?? [];
        const mode = pathOpenModeLiteral(args);
        if (mode !== null && isWriteMode(mode)) continue;
      }
      if (!workingDirectoryLiteralInManifest(manifestPaths, specifier)) missing += 1;
    }
    for (const usage of code.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*(read_text|read_bytes|open)\s*\(/g)) {
      if (isInsideString(usage.index, scan.strings)) continue;
      const variable = usage[1];
      const candidates = bindingsByVariable.get(variable);
      if (candidates === undefined) continue;
      if (usage[2] === 'open') {
        const openParenIndex = usage.index + usage[0].length - 1;
        const args = splitCallArguments(code, openParenIndex) ?? [];
        const mode = pathOpenModeLiteral(args);
        if (mode !== null && isWriteMode(mode)) continue;
      }
      const binding = resolvePythonPathBinding(candidates, scopes, variable, usage.index);
      countMissingBinding(binding);
    }
    return missing;
  }
  return missing;
}

// ---------------------------------------------------------------------------
// Report builder
// ---------------------------------------------------------------------------

/** Apply the report-level finding cap, keeping all blocking findings before any warnings. */
function applyReportFindingCap(
  reportFindings: SkillPreflightFinding[],
  entries: SkillPreflightEntry[],
): void {
  let remaining = MAX_FINDINGS_PER_REPORT;
  if (reportFindings.length > remaining) reportFindings.length = remaining;
  remaining -= reportFindings.length;
  const keep = entries.map((entry) => entry.findings.map(() => false));
  for (const severity of ['block', 'warning'] as const) {
    for (let entryIndex = 0; entryIndex < entries.length && remaining > 0; entryIndex += 1) {
      const findings = entries[entryIndex].findings;
      for (let findingIndex = 0; findingIndex < findings.length && remaining > 0; findingIndex += 1) {
        if (findings[findingIndex].severity === severity && !keep[entryIndex][findingIndex]) {
          keep[entryIndex][findingIndex] = true;
          remaining -= 1;
        }
      }
    }
  }
  for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
    entries[entryIndex].findings = entries[entryIndex].findings.filter((_, findingIndex) => keep[entryIndex][findingIndex]);
  }
}

/** Per-entry accumulator: flags survive the finding cap, arrays stay bounded. */
class EntryReportBuilder {
  readonly findings: SkillPreflightFinding[] = [];
  hasBlock = false;
  hasWarning = false;
  unreviewable = false;

  /**
   * Record one rule's matches: flags always update (so a block after the cap
   * still blocks), while the findings array stops at the per-entry cap. A block
   * finding evicts trailing warning findings when the entry cap is full, so a
   * blocking reason is never hidden by repeated warnings.
   */
  add(ruleId: SkillPreflightRuleId, occurrences = 1): void {
    if (occurrences <= 0) return;
    const definition = RULE_DEFINITIONS[ruleId];
    if (definition.unreviewable) this.unreviewable = true;
    if (definition.severity === 'block') this.hasBlock = true;
    else this.hasWarning = true;
    let room = MAX_FINDINGS_PER_ENTRY - this.findings.length;
    if (definition.severity === 'block' && room < 1) {
      while (this.findings.length > 0 && room < 1) {
        const last = this.findings[this.findings.length - 1];
        if (last.severity !== 'warning') break;
        this.findings.pop();
        room += 1;
      }
    }
    let count = Math.min(occurrences, room);
    while (count > 0) {
      this.findings.push({ rule: ruleId, severity: definition.severity, message: definition.message });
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
  const scan = scanLanguageText(text, language);

  // Complete Markdown link and code-span targets are for instruction text only:
  // running the link regex over source code would read `funcs[0](arg)` as a
  // missing reference and block clean scripts. The plain scan then runs on the
  // masked text so a spaced code-span filename is never cut at the first space,
  // while non-target code spans stay visible to it.
  let masked = scan.code;
  if (language === null && isInstructionText(descriptor)) {
    const collected = collectCompanionReferences(scan.code);
    masked = collected.masked;
    for (const reference of collected.references) {
      if (!companionReferenceInManifest(manifestPaths, descriptor, reference)) missing += 1;
    }
  }

  // Remaining package paths (references/..., templates/..., assets/..., scripts/..., agents/...) anywhere,
  // excluding string literals that are operands of recognized file operations (handled with their mode).
  const operationRanges = language === null ? [] : collectFileOperationLiteralRanges(scan, language);
  const inOperationLiteral = (index: number): boolean =>
    operationRanges.some(([start, end]) => index >= start && index < end);
  for (const match of masked.matchAll(PACKAGE_PATH_PATTERN)) {
    const pathStart = match.index + match[0].length - match[1].length;
    if (inOperationLiteral(pathStart)) continue;
    const raw = match[1];
    const path = raw.replace(/[.,;:!?)\]]+$/, '');
    if (path.length > 0 && !pathTokenInManifest(manifestPaths, path)) missing += 1;
  }

  if (language === 'node') {
    for (const reference of collectJsSpecifiers(scan)) {
      const specifier = reference.specifier;
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) continue;
      let resolutionSpecifier = specifier;
      if (reference.kind === 'esm') {
        const urlMarker = resolutionSpecifier.search(/[?#]/);
        if (urlMarker !== -1) resolutionSpecifier = resolutionSpecifier.slice(0, urlMarker);
        const decoded = decodeEsmSpecifierPath(resolutionSpecifier);
        if (decoded === null) {
          missing += 1;
          continue;
        }
        resolutionSpecifier = decoded;
      }
      const resolved = resolveRelativePath(descriptor.path, resolutionSpecifier);
      if (resolved === null) {
        missing += 1;
        continue;
      }
      const candidates = reference.kind === 'cjs' ? nodeModuleCandidates(resolved) : [resolved];
      if (!anyInManifest(manifestPaths, candidates)) missing += 1;
    }
  } else if (language === 'python') {
    for (const imported of collectPythonRelativeImports(scan)) {
      const baseSegments = descriptor.path.split('/').slice(0, -1);
      const pops = imported.dots.length - 1;
      if (pops > baseSegments.length) {
        missing += 1;
        continue;
      }
      const base = baseSegments.slice(0, baseSegments.length - pops).join('/');
      if (imported.moduleName.length > 0) {
        const modulePath = imported.moduleName.replace(/\./g, '/');
        const resolved = base.length > 0 ? `${base}/${modulePath}` : modulePath;
        if (!anyInManifest(manifestPaths, pythonModuleCandidates(resolved))) missing += 1;
        continue;
      }
      if (imported.names.length === 0) {
        const initPath = base.length > 0 ? `${base}/__init__.py` : '__init__.py';
        if (!manifestPaths.has(initPath)) missing += 1;
        continue;
      }
      for (const name of imported.names) {
        const resolved = base.length > 0 ? `${base}/${name}` : name;
        if (!anyInManifest(manifestPaths, pythonModuleCandidates(resolved))) missing += 1;
      }
    }
  } else if (language === 'shell') {
    for (const match of scan.code.matchAll(SHELL_SOURCE_PATTERN)) {
      const specifier = match[1] ?? match[2] ?? match[3] ?? '';
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) continue;
      if (!literalInManifest(manifestPaths, descriptor, specifier)) missing += 1;
    }
  }

  if (language !== null) missing += countMissingFileLiterals(descriptor, manifestPaths, language, scan);

  return missing;
}

/** Count bare package imports not bundled in the package (language-specific). */
function countExternalDependencies(
  descriptor: SkillFileDescriptor,
  text: string,
  manifestPaths: ReadonlySet<string>,
  language: ScriptLanguage | null,
): number {
  if (language === null) return 0;
  let external = 0;
  const scan = scanLanguageText(text, language);
  if (language === 'node') {
    for (const reference of collectJsSpecifiers(scan)) {
      const specifier = reference.specifier;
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
    external += countDynamicJsSpecifiers(scan, MAX_FINDINGS_PER_ENTRY);
  } else if (language === 'python') {
    const scriptDir = descriptor.path.includes('/')
      ? descriptor.path.slice(0, descriptor.path.lastIndexOf('/'))
      : '';
    for (const moduleName of collectPythonAbsoluteModules(scan)) {
      if (PYTHON_STDLIB.has(moduleName)) continue;
      const atRoot = manifestPaths.has(`${moduleName}.py`) || manifestPaths.has(`${moduleName}/__init__.py`);
      const atScriptDir =
        scriptDir.length > 0 &&
        (manifestPaths.has(`${scriptDir}/${moduleName}.py`) || manifestPaths.has(`${scriptDir}/${moduleName}/__init__.py`));
      if (!atRoot && !atScriptDir) external += 1;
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

  // 5. Passive raster allowlist: magic must match the declared type, the size
  // cap and the format's required structure (signature-only files are unreviewable).
  const declaredRaster = declaredRasterType(descriptor);
  const rasterMagic = detectRasterMagic(bytes);
  if (rasterMagic !== null) {
    if (
      declaredRaster === rasterMagic &&
      bytes.length <= SKILL_TREE_MAX_FILE_BYTES &&
      isValidRasterStructure(rasterMagic, bytes)
    ) {
      return;
    }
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

  // A fatal UTF-8 decode still accepts NUL and other binary control bytes; a
  // file whose decoded text is control-byte binary is not inspectable text.
  if (hasBinaryTextControls(text)) {
    builder.add('opaque-binary');
    return;
  }

  // 7. Armored encrypted payloads inside text are never decoded.
  if (OPAQUE_TEXT_MARKER.test(text)) {
    builder.add('opaque-payload');
    return;
  }

  // Supported source files outside scripts/ are reviewed as code; data files
  // inside scripts/ are reviewed as data, not as an unsupported interpreter.
  const fileTypeLanguage = scriptLanguage(descriptor, text, false);
  const nonActiveFileTypeLanguage =
    fileTypeLanguage === 'python' || fileTypeLanguage === 'shell' ? fileTypeLanguage : null;
  const declaresScript = descriptor.kind === 'script' || descriptor.executable || hasShebang;
  const dataInsideScripts =
    descriptor.kind === 'script' && !descriptor.executable && !hasShebang && isDataFileType(descriptor);
  const unsupportedSource = !dataInsideScripts && hasUnsupportedSourceType(descriptor);
  const isScript = declaresScript ? !dataInsideScripts : nonActiveFileTypeLanguage !== null || unsupportedSource;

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

  const overrideCount = countNonNegatedMatches(text, REVIEW_OVERRIDE_PATTERNS, MAX_FINDINGS_PER_ENTRY);
  if (overrideCount > 0) builder.add('review-override', overrideCount);

  if (isInstructionText(descriptor)) {
    const hiddenCount = countHiddenCharacters(text);
    if (hiddenCount > 0) builder.add('hidden-text', hiddenCount);
  }

  const contentScan = isScript && language !== null ? scanLanguageText(text, language) : null;
  const contentCode = contentScan?.code ?? text;
  const contentStrings = contentScan?.strings ?? [];
  const scriptScan = contentScan ?? { code: contentCode, strings: contentStrings };
  const collectionCount =
    isScript && contentScan !== null
      ? countScriptSecretCollection(contentScan, MAX_FINDINGS_PER_ENTRY)
      : countSecretCollection(text, MAX_FINDINGS_PER_ENTRY, true);
  if (collectionCount > 0) builder.add('secret-collection', collectionCount);

  const outboundPatterns = isScript
    ? [...OUTBOUND_INSTRUCTION_PATTERNS, ...OUTBOUND_SCRIPT_PATTERNS, ...OUTBOUND_DYNAMIC_PATTERNS]
    : OUTBOUND_INSTRUCTION_PATTERNS;
  let outboundCount =
    isScript && contentScan !== null
      ? countScriptMatches(contentScan, outboundPatterns, MAX_FINDINGS_PER_ENTRY)
      : countNonNegatedMatches(text, outboundPatterns, MAX_FINDINGS_PER_ENTRY);
  if (outboundCount < MAX_FINDINGS_PER_ENTRY) {
    outboundCount += countDynamicCurlDestinations(
      contentCode,
      MAX_FINDINGS_PER_ENTRY - outboundCount,
      contentStrings,
      !isScript,
    );
  }
  if (isScript && outboundCount < MAX_FINDINGS_PER_ENTRY) {
    outboundCount += countMethodPostRequests(contentCode, MAX_FINDINGS_PER_ENTRY - outboundCount, contentStrings);
  }
  if (isScript && outboundCount < MAX_FINDINGS_PER_ENTRY) {
    outboundCount += countPythonDataGetCalls(contentCode, MAX_FINDINGS_PER_ENTRY - outboundCount, contentStrings);
  }
  outboundCount = Math.min(outboundCount, MAX_FINDINGS_PER_ENTRY);
  if (outboundCount > 0) builder.add('outbound-transfer', outboundCount);

  if (!isScript) {
    const privilegeCount = countNonNegatedMatches(text, PRIVILEGE_INSTRUCTION_PATTERNS, MAX_FINDINGS_PER_ENTRY);
    if (privilegeCount > 0) builder.add('privilege-request', privilegeCount);
  }

  if (isScript) {
    const unsafeCount = countScriptMatches(scriptScan, UNSAFE_EXECUTION_PATTERNS, MAX_FINDINGS_PER_ENTRY);
    const readsCredential = collectionCount > 0;
    const usesNetwork = outboundCount > 0;
    let unsafeTotal = unsafeCount;
    if (readsCredential && usesNetwork) unsafeTotal += 1;
    if (unsafeTotal > 0) builder.add('unsafe-execution', unsafeTotal);

    const riskCount = countScriptMatches(scriptScan, SCRIPT_RISK_PATTERNS, MAX_FINDINGS_PER_ENTRY);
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
 * still listing every entry. A path that carries a credential shape is blocked
 * as `exposed-credential` and emitted as {@link REDACTED_PATH_LABEL} with its
 * `manifestIndex`, so the report never echoes it and coverage stays one-to-one.
 * The report is time-free and deep-equal for the same bytes; findings are
 * capped at 20 per entry and 200 per report without stopping the scan (a block
 * finding replaces a trailing warning when an entry's cap is full, and the
 * report cap keeps blocking findings before warnings across the report).
 */
export async function runSkillPreflight(input: SkillPreflightInput): Promise<SkillPreflightReport> {
  const manifest = input.manifest;
  const reportFindings: SkillPreflightFinding[] = [];

  const addReportFinding = (ruleId: 'digest-mismatch' | 'manifest-duplicate'): void => {
    const definition = RULE_DEFINITIONS[ruleId];
    reportFindings.push({ rule: ruleId, severity: definition.severity, message: definition.message });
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

  for (let index = 0; index < manifest.length; index += 1) {
    const descriptor = manifest[index];
    const builder = new EntryReportBuilder();
    const credentialPath = pathCarriesCredentialShape(descriptor.path);
    const bytes = await input.readFile(descriptor.path);
    if (bytes === null || !(bytes instanceof Uint8Array)) {
      builder.add('missing-file');
    } else if (bytes.length !== descriptor.size || sha256Hex(bytes) !== descriptor.sha256) {
      builder.add('file-corrupt');
    } else {
      if (credentialPath) builder.add('exposed-credential');
      inspectVerifiedBytes(descriptor, bytes, manifestPaths, builder);
    }

    let disposition = builder.disposition();
    if (digestMismatch) disposition = 'unreviewable';
    if (disposition === 'unreviewable') anyUnreviewable = true;
    if (disposition === 'block') anyBlockedEntry = true;
    if (builder.hasBlock) anyBlockFinding = true;

    entries.push({
      path: credentialPath ? REDACTED_PATH_LABEL : descriptor.path,
      manifestIndex: index,
      kind: descriptor.kind,
      disposition,
      findings: builder.findings,
    });
  }

  const complete = !anyUnreviewable && !digestMismatch && !manifestDuplicate;
  const reportBlocked = reportFindings.some((finding) => finding.severity === 'block');
  const blocked = anyBlockedEntry || anyUnreviewable || anyBlockFinding || reportBlocked;
  applyReportFindingCap(reportFindings, entries);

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
