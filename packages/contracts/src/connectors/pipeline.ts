// ---------------------------------------------------------------------------
// The binding pipeline (#1694, docs/features/91 § The binding pipeline).
//
// One catalogue and one set of pure functions. The API's `PUT :id/pipeline`,
// the worker's adapter host (session 4.2) and the phase 7 editor all read this
// module, so they cannot disagree about which parsers exist, what a valid
// pipeline is, or what the legacy pipeline derived from `config` was.
//
// Nothing here may import Node built-ins or a runtime dependency: the package
// is buildless and the web bundle imports it too.
// ---------------------------------------------------------------------------

import type { ConnectorConfigField } from '@knowledge/contracts/connectors';

/**
 * The stored pipeline's format version. A stored pipeline is
 * `{ version: 1, parsers }` and nothing else — a second version is a new
 * format, never a widened first one.
 */
export const CONNECTOR_PIPELINE_VERSION = 1;

/**
 * The parsers that exist in phase 4. A plugin (phase 6) joins the catalogue
 * only through the registry, never by an id a caller invents.
 */
export const CONNECTOR_PARSER_IDS = [
  'knowledge.repo-map',
  'knowledge.wiki',
  'knowledge.changelog',
  'knowledge.api-specs',
  'knowledge.imports',
] as const;
export type ConnectorParserId = (typeof CONNECTOR_PARSER_IDS)[number];

/**
 * What a parser contributes: `units` are pages (`ExternalRef`s), `code-facts`
 * are the import index the graph and component pages read, `both` is a parser
 * that emits each.
 */
export type ConnectorParserEmits = 'units' | 'code-facts' | 'both';

export interface ConnectorParserInfo {
  id: ConnectorParserId;
  /**
   * The parser's own version. Bumping it re-derives exactly this parser's
   * units and leaves every other parser's alone, so it is mixed into their
   * unit hashes in session 4.2.
   */
  version: number;
  label: string;
  description: string;
  /**
   * A required parser that is missing from a stored pipeline is refused, and
   * one that throws at run time fails the run — nothing is staged half-built.
   */
  required: boolean;
  emits: ConnectorParserEmits;
  /**
   * The parser's own settings, in the `ConnectorConfigField` shape the settings
   * form already renders. Phase 4's catalogue is deliberately small: only what
   * today's derivation reads.
   */
  configFields: readonly ConnectorConfigField[];
}

const REPO_MAP_PARSER: ConnectorParserInfo = {
  id: 'knowledge.repo-map',
  version: 1,
  label: 'Repository map',
  description: 'The overview page and one page per module, largest modules first.',
  required: true,
  emits: 'units',
  configFields: [
    {
      key: 'subdir',
      label: 'Subdirectory',
      kind: 'text',
      required: false,
      placeholder: 'src',
      help: 'Only code under this path is read. Leave empty for the whole repository.',
    },
    {
      key: 'maxModules',
      label: 'Module limit',
      kind: 'text',
      required: false,
      placeholder: '24',
      help: 'At most this many module pages, largest first. Defaults to 24.',
    },
  ],
};

const WIKI_PARSER: ConnectorParserInfo = {
  id: 'knowledge.wiki',
  version: 1,
  label: 'Repository wiki',
  description: 'Architecture, data-flow and API pages with diagrams, steered by .knowledge/wiki.yml.',
  required: false,
  emits: 'units',
  // The steering file and the effort stay adapter-side inputs (session 4.2),
  // not connector settings: a pipeline selects the parser, the repository
  // configures it.
  configFields: [],
};

const CHANGELOG_PARSER: ConnectorParserInfo = {
  id: 'knowledge.changelog',
  version: 1,
  label: 'Release notes',
  description: 'One page per release tag plus Unreleased, from commits and merged pull requests.',
  required: false,
  emits: 'units',
  configFields: [],
};

const API_SPECS_PARSER: ConnectorParserInfo = {
  id: 'knowledge.api-specs',
  version: 1,
  label: 'API specs',
  description: 'One page per OpenAPI or AsyncAPI file in the repository.',
  required: false,
  emits: 'units',
  configFields: [
    {
      key: 'globs',
      label: 'API specs',
      kind: 'text',
      required: false,
      placeholder: 'openapi.yaml, specs/**/*.json',
      help: 'Spec files to read, matched from the repository root, separated by commas or newlines.',
    },
  ],
};

const IMPORTS_PARSER: ConnectorParserInfo = {
  id: 'knowledge.imports',
  version: 1,
  label: 'Import index',
  description: 'The code-import and file facts the graph and component pages read. Emits no pages of its own.',
  required: false,
  emits: 'code-facts',
  configFields: [],
};

/**
 * The closed catalogue of built-in parsers. Ids and versions are permanent
 * once a connector can store them: `connector_links` keys are derived from the
 * units a parser emits, so an id is never renamed and a version never moves
 * backwards.
 *
 * Each entry is declared once above and selected by its own object, so a
 * selection's version is always the catalogue's version and there is no
 * by-id lookup that could miss.
 */
export const CONNECTOR_PARSERS: readonly ConnectorParserInfo[] = [
  REPO_MAP_PARSER,
  WIKI_PARSER,
  CHANGELOG_PARSER,
  API_SPECS_PARSER,
  IMPORTS_PARSER,
];

/**
 * One parser selected on a binding. `version` must equal the catalogue's
 * version for the id: an id the catalogue does not know, or a version it never
 * shipped, is refused rather than run with a silent fallback.
 */
export interface ConnectorParserSelection {
  id: ConnectorParserId;
  version: number;
  /** The parser's own settings; validated by the parser, not by this module. */
  config: Record<string, unknown>;
}

/** A stored pipeline. `null` on the connector — not `{ parsers: [] }` — means the legacy pipeline. */
export interface ConnectorPipeline {
  version: typeof CONNECTOR_PIPELINE_VERSION;
  parsers: ConnectorParserSelection[];
}

/**
 * What a connector's row resolves to: the stored selections (`explicit`), or
 * the derivation today's `config` implies (`legacy`). Session 4.2's plan cache
 * hashes this instead of `ctx.config`.
 */
export interface ConnectorPipelineResolution {
  source: 'legacy' | 'explicit';
  parsers: ConnectorParserSelection[];
}

/** An accepted pipeline, or the stable machine reason it was refused. */
export type ConnectorPipelineValidation =
  | { ok: true; pipeline: ConnectorPipeline }
  | { ok: false; reason: string };

/** The keys a stored pipeline may carry. `builders` is phase 5 — a field nothing reads here. */
const PIPELINE_KEYS: readonly string[] = ['version', 'parsers'];
/** The keys one parser selection may carry. */
const SELECTION_KEYS: readonly string[] = ['id', 'version', 'config'];

/**
 * A plain JSON object and nothing else. Array, class instance, `Date` and
 * prototype-carrying objects are refused: `Object.keys` sees only own keys, so
 * an inherited key would otherwise walk past the unknown-key refusals.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function unknownKey(value: Record<string, unknown>, allowed: readonly string[]): string | null {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) return key;
  }
  return null;
}

/**
 * The one validator for a stored pipeline, and strict on purpose: no partial
 * acceptance and no silent fallback. Refuses, with a stable reason string (what
 * the route surfaces verbatim, so a client can act on it):
 *
 * - `pipeline-not-object` — not a plain object (an array, a string, `null`);
 * - `pipeline-unknown-key:<key>` — a key nothing reads, `builders` included;
 * - `pipeline-version` — `version` is not {@link CONNECTOR_PIPELINE_VERSION};
 * - `pipeline-empty` — `parsers` is missing, not an array, or empty;
 * - `pipeline-invalid-parser` — an entry that is not an object with a string id;
 * - `pipeline-invalid-config:<id>` — a `config` that is not a plain object;
 * - `pipeline-unknown-parser:<id>` — an id not in {@link CONNECTOR_PARSERS};
 * - `pipeline-unknown-version:<id>@<n>` — a version the catalogue never shipped;
 * - `pipeline-duplicate-parser:<id>` — the same parser selected twice;
 * - `pipeline-missing-required:<id>` — a required parser left out.
 *
 * It returns the known parser's own version rather than the caller's, so a
 * caller cannot store `"1"` where the catalogue says `1`. A version is not
 * coerced: the string `"1"` is refused as an unknown version, not read as `1`.
 */
export function validateConnectorPipeline(value: unknown): ConnectorPipelineValidation {
  if (!isRecord(value)) return { ok: false, reason: 'pipeline-not-object' };
  const topLevel = unknownKey(value, PIPELINE_KEYS);
  if (topLevel !== null) return { ok: false, reason: `pipeline-unknown-key:${topLevel}` };
  if (value.version !== CONNECTOR_PIPELINE_VERSION) return { ok: false, reason: 'pipeline-version' };
  if (!Array.isArray(value.parsers) || value.parsers.length === 0) return { ok: false, reason: 'pipeline-empty' };

  const parsers: ConnectorParserSelection[] = [];
  const selected = new Set<ConnectorParserId>();
  for (const entry of value.parsers) {
    if (!isRecord(entry) || typeof entry.id !== 'string') return { ok: false, reason: 'pipeline-invalid-parser' };
    const extra = unknownKey(entry, SELECTION_KEYS);
    if (extra !== null) return { ok: false, reason: `pipeline-unknown-key:${extra}` };
    const info = CONNECTOR_PARSERS.find((parser) => parser.id === entry.id);
    if (!info) return { ok: false, reason: `pipeline-unknown-parser:${entry.id}` };
    if (entry.version !== info.version) return { ok: false, reason: `pipeline-unknown-version:${info.id}@${String(entry.version)}` };
    const config = entry.config === undefined ? {} : entry.config;
    if (!isRecord(config)) return { ok: false, reason: `pipeline-invalid-config:${info.id}` };
    if (selected.has(info.id)) return { ok: false, reason: `pipeline-duplicate-parser:${info.id}` };
    selected.add(info.id);
    parsers.push({ id: info.id, version: info.version, config });
  }
  for (const info of CONNECTOR_PARSERS) {
    if (info.required && !selected.has(info.id)) return { ok: false, reason: `pipeline-missing-required:${info.id}` };
  }
  return { ok: true, pipeline: { version: CONNECTOR_PIPELINE_VERSION, parsers } };
}

/**
 * One selection from the catalogue's own row — the version can only be the
 * parser's, because there is no by-id lookup to miss.
 */
function select(info: ConnectorParserInfo, config: Record<string, unknown> = {}): ConnectorParserSelection {
  return { id: info.id, version: info.version, config };
}

/**
 * Whether a connector `config` value means on. The settings form writes
 * `on` / `off` and an older client may have written `true`, so those are the
 * two on words — everything else (including the string `'false'`) is off. This
 * deliberately matches `wikiEnabled`'s reading rather than JavaScript truthiness,
 * which would turn the string `'false'` on.
 */
function configOn(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return false;
  const word = value.trim().toLowerCase();
  return word === 'on' || word === 'true';
}

/** {@link repoSubdir}'s parse, as a pure value: trimmed, slashes stripped, empty omitted. */
function configSubdir(value: unknown): string | null {
  const raw = typeof value === 'string' ? value.trim().replace(/^\/+|\/+$/g, '') : '';
  return raw === '' ? null : raw;
}

/** {@link positiveInt}'s parse, as a pure value: a finite integer > 0, or null. */
function configPositiveInt(value: unknown): number | null {
  if (typeof value === 'number') return Number.isInteger(value) && value > 0 ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export const API_SPECS_CONFIG_KEY = 'apiSpecs';
/** More patterns than this is a typo, not a configuration. */
export const MAX_API_SPEC_GLOBS = 20;

/**
 * The connector's spec globs, `[]` when unset — which is every connector that
 * existed before this, so they sync exactly what they did. Config values are
 * strings, so the list is written comma- or newline-separated.
 *
 * Lives here rather than in `connectors/index.ts` because the legacy resolver
 * below is its second reader, and a contracts module cannot runtime-import its
 * own entry (the package is buildless; Node does not map `./x.js` to `./x.ts`).
 * The public name and behaviour are unchanged — `connectors/index.ts` re-exports
 * this module.
 */
export function apiSpecGlobs(config: Record<string, unknown> | null | undefined): string[] {
  const raw = config?.[API_SPECS_CONFIG_KEY];
  if (typeof raw !== 'string') return [];
  return [...new Set(raw.split(/[\n,]/u).map((g) => g.trim()).filter(Boolean))].slice(0, MAX_API_SPEC_GLOBS);
}

/**
 * The pipeline a `pipeline = null` connector runs: today's derivation, expressed
 * in the catalogue so it can be selected explicitly without changing a unit.
 *
 * `knowledge.repo-map` and `knowledge.api-specs` always; `knowledge.wiki` and
 * `knowledge.changelog` when their config keys are on; `knowledge.imports`
 * always. Parser config carries only what today's derivation reads — the repo
 * map's `subdir` / `maxModules` (an unreadable value is omitted, not defaulted)
 * and the spec globs (omitted when empty) — so an explicit pipeline built from
 * this resolver hashes identically to the legacy one. The wiki effort and
 * `.knowledge/wiki.yml` stay adapter-side inputs in session 4.2.
 */
export function pipelineFromConfig(config: Record<string, unknown> | null | undefined): ConnectorPipeline {
  const source = config ?? {};
  const repoMap: Record<string, unknown> = {};
  const subdir = configSubdir(source.subdir);
  if (subdir !== null) repoMap.subdir = subdir;
  const maxModules = configPositiveInt(source.maxModules);
  if (maxModules !== null) repoMap.maxModules = maxModules;

  const parsers: ConnectorParserSelection[] = [select(REPO_MAP_PARSER, repoMap)];
  if (configOn(source.wiki)) parsers.push(select(WIKI_PARSER));
  if (configOn(source.changelog)) parsers.push(select(CHANGELOG_PARSER));
  const globs = apiSpecGlobs(source);
  parsers.push(select(API_SPECS_PARSER, globs.length > 0 ? { globs } : {}));
  parsers.push(select(IMPORTS_PARSER));
  return { version: CONNECTOR_PIPELINE_VERSION, parsers };
}

/**
 * Serialise a value the way the pipeline hash needs it: object keys sorted at
 * every depth, arrays kept in order (a parser's `globs` order is its config, and
 * a pipeline's parsers are sorted by id before this runs). Two values with the
 * same meaning produce the same string whatever order their keys were written.
 */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) {
    const entries = Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * SHA-256, hex, of a UTF-8 string — hand-written because `@knowledge/contracts`
 * is buildless, bundle-shared with the web, and has no runtime dependency to
 * spend on a digest. Standard FIPS 180-4; the cases in
 * `apps/api/test/connector-pipeline.spec.ts` pin it against known vectors.
 */
function sha256Hex(text: string): string {
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  const bytes = new TextEncoder().encode(text);
  // Message + 0x80 + a 64-bit big-endian bit length, padded to a 64-byte block.
  const padded = new Uint8Array(Math.ceil((bytes.length + 9) / 64) * 64);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  const bits = bytes.length * 8;
  view.setUint32(padded.length - 8, Math.floor(bits / 0x1_0000_0000));
  view.setUint32(padded.length - 4, bits >>> 0);

  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  const rotr = (value: number, by: number): number => (value >>> by) | (value << (32 - by));

  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h[0]!;
    let b = h[1]!;
    let c = h[2]!;
    let d = h[3]!;
    let e = h[4]!;
    let f = h[5]!;
    let g = h[6]!;
    let hh = h[7]!;
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + s1 + ch + K[i]! + w[i]!) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0]! + a) >>> 0;
    h[1] = (h[1]! + b) >>> 0;
    h[2] = (h[2]! + c) >>> 0;
    h[3] = (h[3]! + d) >>> 0;
    h[4] = (h[4]! + e) >>> 0;
    h[5] = (h[5]! + f) >>> 0;
    h[6] = (h[6]! + g) >>> 0;
    h[7] = (h[7]! + hh) >>> 0;
  }
  return [...h].map((word) => word.toString(16).padStart(8, '0')).join('');
}

/**
 * The pipeline's identity for the plan cache (session 4.2): SHA-256 over
 * canonical JSON of the parsers, each reduced to `{ id, version, config }`,
 * sorted by id and with config keys sorted.
 *
 * Only the parsers count, never `source`: a legacy resolution and an explicit
 * pipeline selecting the same parsers are the same plan, which is what makes
 * the feature additive. Key order never moves the hash; a parser version or a
 * parser config change does.
 */
export function pipelineHash(resolved: ConnectorPipelineResolution): string {
  const canonical = [...resolved.parsers]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((parser) => ({ id: parser.id, version: parser.version, config: parser.config }));
  return sha256Hex(canonicalJson(canonical));
}
