// ---------------------------------------------------------------------------
// SKILL.md manifest reader (#1902, milestone 17 "Install and reuse Agent
// Skills across Knowledge agents", Phase 1 "Package format and access").
//
// A leaf module: bytes and a root name in, validated metadata, the exact
// Markdown body and compatibility warnings out. Nothing here touches Nest,
// the filesystem, the network, a database, `eval` or a shell, so the later
// tasks that read a skill package (#1907 ZIP adapter, #1912 preview, #1918
// bundled catalog) can import it freely.
//
// NOT `common/frontmatter.ts`: that is a tolerant Markdown page reader built
// on gray-matter, which accepts `---js` engines and coerces whatever YAML
// hands back. This parser reads only the Agent Skills frontmatter
// (https://agentskills.io/specification) and is strict on purpose: exactly
// `---` fences, plain JSON-typed YAML under `JSON_SCHEMA`, no explicit tags,
// no anchors or aliases, no duplicate keys, no second document, a plain
// mapping root. Anything it cannot read plainly is refused with a stable
// reason — never coerced, never thrown: a parser exception is a `{ ok: false }`
// result, never an exception escaping `parseSkillManifest`.
//
// The body is inert text. It is returned exactly as it appears after the
// closing fence line — no trimming, no rewrap, no template expansion, no
// `$(…)`, backtick or HTML processing — and nothing in the frontmatter
// grants a tool, registers a hook, starts a service or expands an expression.
// `allowed-tools` is kept as the raw experimental string and never split;
// `disable-model-invocation: true` — and the YAML 1.2 Core boolean-true
// spellings `True` and `TRUE` — can only narrow (explicit-only), never
// auto-invoke; unknown top-level keys are preserved for inspection and never
// interpreted. Metadata keys must be written as strings: a numeric, boolean
// or null key is refused before the loader can stringify it.
// ---------------------------------------------------------------------------

import { JSON_SCHEMA, SCALAR_STYLE, eventsToAst, load, parseEvents } from 'js-yaml';
import type { Document as YamlDocument, MappingNode, Node as YamlNode } from 'js-yaml';
import type { SkillPackageErrorCode } from '@knowledge/contracts';

/** Hard cap on the SKILL.md bytes this parser accepts: 256 KiB. */
export const SKILL_MD_MAX_BYTES = 262_144;

/**
 * Hard cap on the YAML text between the two fences: 64 KiB. Counted as UTF-8
 * bytes over the exact slice between the fences, which includes the block's
 * final line terminator when there is one.
 */
export const SKILL_FRONTMATTER_MAX_BYTES = 65_536;

/** Maximum length of the declared `name` (JavaScript string length: ASCII only, so characters). */
export const SKILL_NAME_MAX_LENGTH = 64;

/**
 * Maximum length of `description`, counted as JavaScript string length — the
 * UTF-16 code-unit count `.length` reports, consistently with every other
 * length limit here, so an emoji counts as two.
 */
export const SKILL_DESCRIPTION_MAX_LENGTH = 1024;

/**
 * Maximum length of `compatibility`, counted as JavaScript string length
 * (UTF-16 code units). When the field is present it must hold 1–500
 * characters: an empty string is refused as `compatibility-empty`.
 */
export const SKILL_COMPATIBILITY_MAX_LENGTH = 500;

/**
 * The closed vocabulary of compatibility warnings. Every one is a note about a
 * harness difference, never a refusal: the manifest is usable and the caller
 * may surface the warning.
 *
 * - `folder-name-mismatch` — the physical folder name differs from the declared `name`;
 * - `explicit-only-invocation` — `disable-model-invocation` was declared boolean-true (`true`, or the YAML 1.2 Core plain spellings `True`/`TRUE`): never auto-invoke;
 * - `experimental-allowed-tools` — `allowed-tools` is present (experimental, support varies by harness, Knowledge ignores it);
 * - `unknown-frontmatter-key` — one per unknown top-level key, sorted by key.
 */
export const SKILL_MANIFEST_WARNING_CODES = [
  'folder-name-mismatch',
  'explicit-only-invocation',
  'experimental-allowed-tools',
  'unknown-frontmatter-key',
] as const;
export type SkillManifestWarningCode = (typeof SKILL_MANIFEST_WARNING_CODES)[number];

/** What the parser receives: the bytes of one SKILL.md and the folder they came from. */
export interface SkillManifestInput {
  /** The physical folder name the package came from; `null` for a pasted SKILL.md, whose virtual root is the declared name. */
  rootName: string | null;
  bytes: Uint8Array;
}

/** The validated frontmatter fields, as written — nothing trimmed, split or interpreted. */
export interface SkillManifestMetadata {
  name: string;
  description: string;
  license: string | null;
  compatibility: string | null;
  /** Flat string-to-string map with string keys, entries preserved as written (no trimming). Empty when absent. */
  metadata: Record<string, string>;
  /** Raw experimental `allowed-tools` string as written; never split, granted or executed. */
  allowedTools: string | null;
}

/** One non-fatal harness compatibility note. */
export interface SkillManifestWarning {
  code: SkillManifestWarningCode;
  /** The frontmatter key when the warning is about one key. */
  field?: string;
  message: string;
}

/** A SKILL.md that passed every rule. */
export interface ParsedSkillManifest {
  metadata: SkillManifestMetadata;
  /** Exact Markdown after the frontmatter fence: no trimming, original line endings kept, nothing expanded. */
  body: string;
  /** The install root: always the declared `name`. */
  virtualRoot: string;
  /** The supplied physical folder name, kept for provenance on mismatch; null for a pasted file. */
  folderName: string | null;
  /** Unknown top-level frontmatter keys, preserved verbatim as parsed (JSON-safe), never interpreted. */
  unknownFields: Record<string, unknown>;
  /** True when the frontmatter carries an explicit-only invocation restriction (see below); never auto-invoked. */
  explicitOnly: boolean;
  warnings: SkillManifestWarning[];
}

/** The parser's answer: a manifest with warnings, or a stable refusal. */
export type SkillManifestResult =
  | { ok: true; manifest: ParsedSkillManifest }
  | { ok: false; code: SkillPackageErrorCode; reason: string };

/** The Agent Skills name rule: 1–64 ASCII `[a-z0-9-]`, no leading/trailing `-`, no `--`. */
const SKILL_NAME_PATTERN = /^(?!-)[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Top-level keys this parser reads; everything else is an unknown field. */
const KNOWN_FIELDS: ReadonlySet<string> = new Set([
  'name',
  'description',
  'license',
  'compatibility',
  'metadata',
  'allowed-tools',
]);

/** The one invocation-restriction key this parser recognises, and only as a boolean-true value. */
const EXPLICIT_ONLY_FIELD = 'disable-model-invocation';

/**
 * The YAML 1.2 Core schema boolean-true spellings. `JSON_SCHEMA` resolves only
 * the lowercase `true` to a boolean and leaves `True` and `TRUE` as strings,
 * but a harness reading the same frontmatter under YAML 1.2 Core sees a
 * boolean — so every one of those plain scalars must narrow invocation, or a
 * package marked explicit-only elsewhere would become auto-selectable here.
 */
const CORE_TRUE_SPELLINGS: ReadonlySet<string> = new Set(['true', 'True', 'TRUE']);

/**
 * Plain-scalar spellings YAML 1.2 Core resolves to null or a boolean: never a
 * string, so never a valid metadata key. `JSON_SCHEMA` leaves all but
 * `null`/`true`/`false` as plain strings, which is why the AST text is checked.
 */
const CORE_NULL_OR_BOOL_SPELLINGS: ReadonlySet<string> = new Set([
  '~',
  'null',
  'Null',
  'NULL',
  'true',
  'True',
  'TRUE',
  'false',
  'False',
  'FALSE',
]);

/**
 * YAML 1.2 Core integer spellings — includes the unsigned `0x10`, `0o17` and
 * `02` that `JSON_SCHEMA` leaves as strings. Only decimals take a sign, so a
 * signed `-0x10` or `+0o7` is a string key and stays accepted.
 */
const CORE_INT_SPELLING = /^(?:[-+]?[0-9]+|0o[0-7]+|0x[0-9a-fA-F]+)$/;

/** YAML 1.2 Core float spellings — includes `.inf`, `.nan`, `1.` and `02.5`, which `JSON_SCHEMA` leaves as strings. */
const CORE_FLOAT_SPELLING =
  /^(?:[-+]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][-+]?[0-9]+)?|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;

/**
 * The strict decoder every input goes through: invalid UTF-8 is a refusal,
 * never U+FFFD. `ignoreBOM: true` keeps a leading BOM in the decoded text so
 * {@link decodeUtf8} strips exactly one itself, instead of the decoder's
 * silent strip hiding a second one.
 */
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Used only to measure UTF-8 byte lengths without importing a Node built-in. */
const UTF8_ENCODER = new TextEncoder();

/**
 * Whether `value` is a valid Agent Skills skill name: a 1–64 character ASCII
 * string of `[a-z0-9-]` that starts and ends with an alphanumeric character
 * and contains no consecutive hyphens (`a-b`, never `-a`, `a-`, `a--b`, `A_b`).
 * The length is JavaScript string length, which equals characters here because
 * the rule admits ASCII only.
 */
export function isValidSkillName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= SKILL_NAME_MAX_LENGTH &&
    SKILL_NAME_PATTERN.test(value)
  );
}

/** A refusal carrying one of the closed package error codes and a stable machine reason. */
type Refusal = { ok: false; code: SkillPackageErrorCode; reason: string };

/** Builds a refusal result without repeating its shape at every branch. */
function refuse(code: SkillPackageErrorCode, reason: string): Refusal {
  return { ok: false, code, reason };
}

/** Own-property test that cannot be fooled by an inherited `Object.prototype` key. */
function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

/**
 * A plain mapping: an array, `null` or a class instance is not one. js-yaml
 * builds mappings with a null prototype, while a JSON round-trip gives
 * `Object.prototype`; both are accepted, anything else is not JSON.
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

/** UTF-8 byte length of `value`, the unit every limit in this module is measured in. */
function utf8Length(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength;
}

/**
 * Decodes `bytes` strictly and drops exactly one leading UTF-8 BOM, so the BOM
 * never reaches the fence check or the body (a second BOM stays and fails the
 * fence check). `null` means the bytes are not valid UTF-8.
 */
function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    const text = STRICT_UTF8.decode(bytes);
    return text.startsWith('\uFEFF') ? text.slice(1) : text;
  } catch {
    return null;
  }
}

/** The two slices a well-framed SKILL.md is cut into. */
interface FrontmatterSlice {
  /** The YAML text between the opening fence's line ending and the closing fence line, as written. */
  yaml: string;
  /** Everything after the closing fence line's line ending, byte-for-byte. */
  body: string;
}

/**
 * Cuts `text` into its frontmatter block and body. The file must open on a
 * line that is exactly `---` (LF or CRLF) — `---js`, `---json`, `--- ` and a
 * leading blank line are all `frontmatter-missing`. The closing fence is the
 * next line that is exactly `---` (a `---` line at end of file with no
 * terminator also closes, leaving an empty body). The block between the
 * fences is capped at {@link SKILL_FRONTMATTER_MAX_BYTES} UTF-8 bytes; a block
 * that holds nothing but whitespace is `frontmatter-empty`. No closing fence
 * is `frontmatter-unterminated`.
 */
function sliceFrontmatter(text: string): (FrontmatterSlice & { ok: true }) | Refusal {
  let openEnd: number;
  if (text.startsWith('---\n')) openEnd = 4;
  else if (text.startsWith('---\r\n')) openEnd = 5;
  else return refuse('invalid-frontmatter', 'frontmatter-missing');

  let lineStart = openEnd;
  for (;;) {
    const newline = text.indexOf('\n', lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    const contentEnd = lineEnd > lineStart && text[lineEnd - 1] === '\r' ? lineEnd - 1 : lineEnd;
    if (text.slice(lineStart, contentEnd) === '---') {
      const yaml = text.slice(openEnd, lineStart);
      if (utf8Length(yaml) > SKILL_FRONTMATTER_MAX_BYTES) {
        return refuse('limit-exceeded', 'frontmatter-too-large');
      }
      if (yaml.trim() === '') return refuse('invalid-frontmatter', 'frontmatter-empty');
      const bodyStart = newline === -1 ? text.length : newline + 1;
      return { ok: true, yaml, body: text.slice(bodyStart) };
    }
    if (newline === -1) return refuse('invalid-frontmatter', 'frontmatter-unterminated');
    lineStart = newline + 1;
  }
}

/**
 * The JS property name js-yaml's object mapper would use for a mapping key,
 * so the duplicate scan names the same key the parser would have refused.
 * `JSON_SCHEMA` resolves only finite decimal numbers, so `Number()` always
 * mirrors the resolved value there — and a value it could not read stays the
 * raw spelling instead of colliding on `NaN` (`1_000` is a plain string key
 * under this schema). A non-scalar key falls back to its structural JSON.
 */
function keyFingerprint(node: YamlNode): string {
  if (node.kind !== 'scalar') return `complex:${JSON.stringify(node)}`;
  switch (node.tag) {
    case 'tag:yaml.org,2002:int':
    case 'tag:yaml.org,2002:float': {
      const numeric = Number(node.value);
      return Number.isFinite(numeric) ? String(numeric) : node.value;
    }
    case 'tag:yaml.org,2002:bool':
      return node.value.toLowerCase();
    case 'tag:yaml.org,2002:null':
      return 'null';
    default:
      return node.value;
  }
}

/**
 * The first structural refusal in a parsed node, in document order: an
 * explicit tag (`!!binary`, `!!timestamp`, `!!set`, `!foo`, even `!!str` — the
 * format is plain JSON-typed YAML and a tag asks for another type), an anchor
 * (`&x`) or an alias (`*x`), or a mapping with a duplicate key, named
 * `frontmatter-duplicate-key:<key>` after the first repeated key.
 */
function structuralIssue(node: YamlNode): string | null {
  if (node.kind === 'alias') return 'frontmatter-anchor';
  if (node.anchor !== undefined) return 'frontmatter-anchor';
  if (node.tagged) return 'frontmatter-tag';

  if (node.kind === 'sequence') {
    for (const item of node.items) {
      const issue = structuralIssue(item);
      if (issue !== null) return issue;
    }
    return null;
  }
  if (node.kind === 'mapping') {
    const seen = new Set<string>();
    for (const pair of node.items) {
      const keyIssue = structuralIssue(pair.key);
      if (keyIssue !== null) return keyIssue;
      const fingerprint = keyFingerprint(pair.key);
      if (seen.has(fingerprint)) return `frontmatter-duplicate-key:${fingerprint}`;
      seen.add(fingerprint);
      const valueIssue = structuralIssue(pair.value);
      if (valueIssue !== null) return valueIssue;
    }
  }
  return null;
}

/**
 * Screens the YAML block over js-yaml's event/AST layer before any value is
 * constructed: zero documents (comments only) is `frontmatter-empty`, more
 * than one document is `frontmatter-document`, a root that is not a mapping
 * is `frontmatter-not-mapping`, then {@link structuralIssue} runs over the
 * root. A parser exception here is classified by its reason and never thrown.
 * On success the root mapping node is returned so field rules that depend on
 * how a scalar was written (plain vs quoted, YAML 1.2 Core spellings) can run
 * before `load` stringifies anything.
 */
function screenYaml(yaml: string): { ok: true; root: MappingNode } | Refusal {
  let documents: YamlDocument[];
  try {
    documents = eventsToAst(parseEvents(yaml, {}), { source: yaml, schema: JSON_SCHEMA });
  } catch (error) {
    return refuse('invalid-frontmatter', yamlErrorReason(error));
  }
  if (documents.length === 0) return refuse('invalid-frontmatter', 'frontmatter-empty');
  if (documents.length > 1) return refuse('invalid-frontmatter', 'frontmatter-document');
  const contents = documents[0].contents;
  if (contents === null) return refuse('invalid-frontmatter', 'frontmatter-empty');
  if (contents.kind !== 'mapping') return refuse('invalid-frontmatter', 'frontmatter-not-mapping');
  const issue = structuralIssue(contents);
  if (issue !== null) return refuse('invalid-frontmatter', issue);
  return { ok: true, root: contents };
}

/**
 * Whether a plain scalar would be resolved to null, a boolean or a number by
 * YAML 1.2 Core — and so is not a string. An empty plain scalar is Core-null;
 * quoted, block and otherwise-plain scalars are strings and return false here.
 */
function coreNonStringScalar(value: string): boolean {
  if (value === '' || CORE_NULL_OR_BOOL_SPELLINGS.has(value)) return true;
  return CORE_INT_SPELLING.test(value) || CORE_FLOAT_SPELLING.test(value);
}

/**
 * Refuses a `metadata` mapping whose keys are not strings (Agent Skills
 * specification: a map from string keys to string values). The check runs on
 * the AST before `load` can turn a key into a JavaScript property name:
 * `metadata: {1e2: foo}` becomes `{"100": "foo"}` once it is an object, so a
 * numeric, boolean or null key is refused as `metadata-type` instead. A key
 * stays a string when it is quoted (kept exactly: `"1e2"` is `1e2`) or is a
 * plain scalar YAML 1.2 Core would not resolve to another type; a value that
 * is not a mapping is left to the field reader, and a non-string value is
 * `metadata-type` there.
 */
function metadataKeyIssue(root: MappingNode): Refusal | null {
  for (const pair of root.items) {
    if (pair.key.kind !== 'scalar' || pair.key.value !== 'metadata') continue;
    if (pair.value.kind !== 'mapping') return null;
    for (const entry of pair.value.items) {
      const key = entry.key;
      if (key.kind !== 'scalar') return refuse('invalid-frontmatter', 'metadata-type');
      if (key.style === SCALAR_STYLE.PLAIN && coreNonStringScalar(key.value)) {
        return refuse('invalid-frontmatter', 'metadata-type');
      }
    }
    return null;
  }
  return null;
}

/**
 * Whether the top-level `disable-model-invocation` pair marks the skill
 * explicit-only, read from the AST. Under `JSON_SCHEMA` only lowercase `true`
 * resolves to a boolean; YAML 1.2 Core also reads the plain scalars `True`
 * and `TRUE` as boolean true, so those narrow invocation too. A quoted
 * `"true"` or `"True"`, a block scalar, `false`, `1` or any other value is a
 * string (or a non-true boolean) and does not.
 */
function astExplicitOnly(root: MappingNode): boolean {
  for (const pair of root.items) {
    if (pair.key.kind !== 'scalar' || pair.key.value !== EXPLICIT_ONLY_FIELD) continue;
    const value = pair.value;
    if (value.kind !== 'scalar' || value.style !== SCALAR_STYLE.PLAIN) return false;
    if (value.tag === 'tag:yaml.org,2002:bool') return value.value.toLowerCase() === 'true';
    return value.tag === 'tag:yaml.org,2002:str' && CORE_TRUE_SPELLINGS.has(value.value);
  }
  return false;
}

/**
 * The stable reason for a js-yaml exception, read from its `reason` text.
 * The AST screen above catches anchors, tags and every duplicate key first,
 * so this is the backstop that keeps any parser exception a refusal: it names
 * the same documented reasons when the text identifies one and
 * `frontmatter-syntax` otherwise. A duplicate it sees is reported as
 * `frontmatter-syntax`: the AST screen is the one path that can name the
 * repeated key, so `frontmatter-duplicate-key:<key>` never arrives keyless.
 */
function yamlErrorReason(error: unknown): string {
  const reason =
    typeof (error as { reason?: unknown } | null)?.reason === 'string'
      ? (error as { reason: string }).reason
      : '';
  if (reason.includes('expected a single document')) return 'frontmatter-document';
  if (reason.includes('input is empty')) return 'frontmatter-empty';
  if (reason.includes('alias')) return 'frontmatter-anchor';
  if (reason.includes('tag')) return 'frontmatter-tag';
  return 'frontmatter-syntax';
}

/**
 * Loads the block under `JSON_SCHEMA` only, with `maxAliases: 0` so an alias
 * is refused by the parser as well as by the AST screen. A root that does not
 * come back as a plain mapping is `frontmatter-not-mapping`; a thrown parser
 * exception is classified, never rethrown.
 */
function loadFrontmatter(yaml: string): { ok: true; value: Record<string, unknown> } | Refusal {
  let parsed: unknown;
  try {
    parsed = load(yaml, { schema: JSON_SCHEMA, maxAliases: 0 });
  } catch (error) {
    return refuse('invalid-frontmatter', yamlErrorReason(error));
  }
  if (!isPlainRecord(parsed)) return refuse('invalid-frontmatter', 'frontmatter-not-mapping');
  return { ok: true, value: parsed };
}

/**
 * Deep-copies `value` into plain JSON data — `null`, string, finite number,
 * boolean, arrays and `Object.prototype` records — or reports `{ ok: false }`
 * for anything JSON cannot carry (a `Date`, `Set`, `Uint8Array`, any other
 * prototype) and for a YAML merge key (`<<`) at any depth: `JSON_SCHEMA` does
 * not merge, so keeping the operator as data would silently misread it.
 * Defining the copies through `Object.fromEntries` keeps a `__proto__` key an
 * own data property instead of a prototype assignment.
 */
function jsonCopy(value: unknown): { ok: true; value: unknown } | { ok: false } {
  if (value === null) return { ok: true, value: null };
  if (typeof value === 'string' || typeof value === 'boolean') return { ok: true, value };
  if (typeof value === 'number') return Number.isFinite(value) ? { ok: true, value } : { ok: false };
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    for (const item of value) {
      const copied = jsonCopy(item);
      if (!copied.ok) return copied;
      items.push(copied.value);
    }
    return { ok: true, value: items };
  }
  if (!isPlainRecord(value)) return { ok: false };
  const entries: Array<[string, unknown]> = [];
  for (const [key, item] of Object.entries(value)) {
    if (key === '<<') return { ok: false };
    const copied = jsonCopy(item);
    if (!copied.ok) return copied;
    entries.push([key, copied.value]);
  }
  return { ok: true, value: Object.fromEntries(entries) };
}

/** The validated fields plus everything that becomes {@link ParsedSkillManifest}. */
interface ManifestFields {
  metadata: SkillManifestMetadata;
  unknownFields: Record<string, unknown>;
  explicitOnly: boolean;
  warnings: SkillManifestWarning[];
}

/**
 * Reads the six known frontmatter fields and the unknown keys out of the
 * JSON-safe root, in a fixed order, and builds the ordered warning list:
 * `folder-name-mismatch`, `explicit-only-invocation`, `experimental-allowed-tools`,
 * then one `unknown-frontmatter-key` per unknown key sorted by key.
 *
 * Field-to-reason map: `name` absent → `name-missing`, anything but a valid
 * name → `name-invalid` (both `invalid-name`); `description` absent →
 * `description-missing`, non-string → `description-type`, blank →
 * `description-empty`, over 1024 → `description-too-long`; `license` non-string
 * → `license-type`; `compatibility` non-string → `compatibility-type`, empty →
 * `compatibility-empty`, over 500 → `compatibility-too-long`; `metadata` not a
 * flat string→string map → `metadata-type` (its keys are checked on the AST by
 * {@link metadataKeyIssue}); `allowed-tools` non-string → `allowed-tools-type`
 * (all `invalid-frontmatter`).
 *
 * `disable-model-invocation` always stays an unknown field; only a
 * boolean-true value — lowercase `true`, or the YAML 1.2 Core plain spellings
 * `True`/`TRUE` that {@link astExplicitOnly} reads from the AST — sets
 * `explicitOnly` and emits `explicit-only-invocation`; quoted `"true"`,
 * `false`, `1` and other values are ordinary unknown values. The warning list
 * is deterministic; the unknown map keeps document order while its warnings
 * sort by key.
 */
function readFields(
  root: Record<string, unknown>,
  rootName: string | null,
  explicitOnly: boolean,
): { ok: true; fields: ManifestFields } | Refusal {
  if (!hasOwn(root, 'name')) return refuse('invalid-name', 'name-missing');
  if (!isValidSkillName(root.name)) return refuse('invalid-name', 'name-invalid');
  const name = root.name;

  if (!hasOwn(root, 'description')) return refuse('invalid-frontmatter', 'description-missing');
  const description = root.description;
  if (typeof description !== 'string') return refuse('invalid-frontmatter', 'description-type');
  if (description.trim() === '') return refuse('invalid-frontmatter', 'description-empty');
  if (description.length > SKILL_DESCRIPTION_MAX_LENGTH) {
    return refuse('invalid-frontmatter', 'description-too-long');
  }

  let license: string | null = null;
  if (hasOwn(root, 'license')) {
    const value = root.license;
    if (typeof value !== 'string') return refuse('invalid-frontmatter', 'license-type');
    license = value;
  }

  let compatibility: string | null = null;
  if (hasOwn(root, 'compatibility')) {
    const value = root.compatibility;
    if (typeof value !== 'string') return refuse('invalid-frontmatter', 'compatibility-type');
    if (value.length === 0) return refuse('invalid-frontmatter', 'compatibility-empty');
    if (value.length > SKILL_COMPATIBILITY_MAX_LENGTH) {
      return refuse('invalid-frontmatter', 'compatibility-too-long');
    }
    compatibility = value;
  }

  const metadataEntries: Array<[string, string]> = [];
  if (hasOwn(root, 'metadata')) {
    const value = root.metadata;
    if (!isPlainRecord(value)) return refuse('invalid-frontmatter', 'metadata-type');
    for (const [key, entry] of Object.entries(value)) {
      if (typeof entry !== 'string') return refuse('invalid-frontmatter', 'metadata-type');
      metadataEntries.push([key, entry]);
    }
  }

  let allowedTools: string | null = null;
  if (hasOwn(root, 'allowed-tools')) {
    const value = root['allowed-tools'];
    if (typeof value !== 'string') return refuse('invalid-frontmatter', 'allowed-tools-type');
    allowedTools = value;
  }

  const unknownEntries: Array<[string, unknown]> = [];
  const unknownKeys: string[] = [];
  for (const [key, value] of Object.entries(root)) {
    if (KNOWN_FIELDS.has(key)) continue;
    unknownEntries.push([key, value]);
    unknownKeys.push(key);
  }
  unknownKeys.sort();

  const warnings: SkillManifestWarning[] = [];
  if (rootName !== null && rootName !== name) {
    warnings.push({
      code: 'folder-name-mismatch',
      message: `Folder "${rootName}" differs from the declared name "${name}"; the declared name is the install root.`,
    });
  }
  if (explicitOnly) {
    warnings.push({
      code: 'explicit-only-invocation',
      field: EXPLICIT_ONLY_FIELD,
      message: 'disable-model-invocation: true marks this skill explicit-only; it is never invoked automatically.',
    });
  }
  if (allowedTools !== null) {
    warnings.push({
      code: 'experimental-allowed-tools',
      field: 'allowed-tools',
      message: 'allowed-tools is experimental: harness support varies and Knowledge ignores it.',
    });
  }
  for (const key of unknownKeys) {
    warnings.push({
      code: 'unknown-frontmatter-key',
      field: key,
      message: `Unknown frontmatter field "${key}"; harnesses may ignore it.`,
    });
  }

  return {
    ok: true,
    fields: {
      metadata: {
        name,
        description,
        license,
        compatibility,
        metadata: Object.fromEntries(metadataEntries) as Record<string, string>,
        allowedTools,
      },
      unknownFields: Object.fromEntries(unknownEntries),
      explicitOnly,
      warnings,
    },
  };
}

/**
 * Parses one SKILL.md into validated metadata, the exact Markdown body and
 * harness compatibility warnings. Pure: bytes and a root name in, data out.
 *
 * Refusals, in check order (code / reason):
 * - `limit-exceeded` / `skill-md-too-large` (input over {@link SKILL_MD_MAX_BYTES} bytes) or `frontmatter-too-large` (the YAML block over {@link SKILL_FRONTMATTER_MAX_BYTES} bytes);
 * - `invalid-encoding` / `utf8-invalid` — bytes that are not valid UTF-8 (one leading BOM is stripped; CRLF is accepted);
 * - `invalid-frontmatter` / `frontmatter-missing` | `frontmatter-unterminated` | `frontmatter-empty`;
 * - `invalid-frontmatter` / `frontmatter-document` (more than one YAML document), `frontmatter-not-mapping`, `frontmatter-syntax` (malformed YAML), `frontmatter-tag` (any explicit YAML tag), `frontmatter-anchor` (anchor or alias), `frontmatter-duplicate-key:<key>`, `frontmatter-type` (a merge key `<<` or a value JSON cannot carry);
 * - `invalid-name` / `name-missing` | `name-invalid`;
 * - `invalid-frontmatter` / `description-missing` | `description-type` | `description-empty` | `description-too-long`, `license-type`, `compatibility-type` | `compatibility-empty` | `compatibility-too-long`, `metadata-type` (not a flat string→string map, or a key YAML 1.2 Core reads as a non-string), `allowed-tools-type`.
 *
 * On success `virtualRoot` is always the declared `name`; `folderName` keeps
 * the supplied `rootName` (`null` for a pasted SKILL.md) and never becomes a
 * path. A `rootName` that differs from `name` only warns
 * (`folder-name-mismatch`), it is not refused. Warnings are ordered
 * `folder-name-mismatch`, `explicit-only-invocation`, `experimental-allowed-tools`,
 * then one `unknown-frontmatter-key` per unknown key sorted by key.
 */
export function parseSkillManifest(input: SkillManifestInput): SkillManifestResult {
  if (input.bytes.byteLength > SKILL_MD_MAX_BYTES) return refuse('limit-exceeded', 'skill-md-too-large');

  const text = decodeUtf8(input.bytes);
  if (text === null) return refuse('invalid-encoding', 'utf8-invalid');

  const sliced = sliceFrontmatter(text);
  if (!sliced.ok) return sliced;

  const screened = screenYaml(sliced.yaml);
  if (!screened.ok) return screened;

  const keyIssue = metadataKeyIssue(screened.root);
  if (keyIssue !== null) return keyIssue;

  const loaded = loadFrontmatter(sliced.yaml);
  if (!loaded.ok) return loaded;

  const copied = jsonCopy(loaded.value);
  if (!copied.ok) return refuse('invalid-frontmatter', 'frontmatter-type');

  const read = readFields(
    copied.value as Record<string, unknown>,
    input.rootName,
    astExplicitOnly(screened.root),
  );
  if (!read.ok) return read;

  const manifest: ParsedSkillManifest = {
    metadata: read.fields.metadata,
    body: sliced.body,
    virtualRoot: read.fields.metadata.name,
    folderName: input.rootName,
    unknownFields: read.fields.unknownFields,
    explicitOnly: read.fields.explicitOnly,
    warnings: read.fields.warnings,
  };
  return { ok: true, manifest };
}
