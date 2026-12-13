// ---------------------------------------------------------------------------
// The plugin registry (#1710, docs/features/91 § Plugins).
//
// A repository may ship a parser or a relation-builder script under
// `.knowledge/plugins/<id>/`; an admin publishes one exact `id@version` into
// the `connector_plugins` registry, and the pipeline selects it by that ref.
// This module is the manifest's contract: the vocabulary, the id rules and
// the one validator that decides what may be approved. The approval service
// (#1713) is the table's first reader; nothing here stores or executes
// anything — the QuickJS sandbox is 6.2.
//
// Nothing here may import Node built-ins or a runtime dependency: the package
// is buildless and the web bundle imports it too (the rule `connectors/
// pipeline.ts` states), so the validator is hand-written with stable reason
// strings, mirroring `validateConnectorPipeline` — no zod.
// ---------------------------------------------------------------------------

import type { ConnectorConfigField } from '@knowledge/contracts/connectors';

/**
 * The host API version a manifest must speak: the `parse` / `build` shape
 * this image runs. A manifest carrying any other number is refused — there
 * is no negotiation and no graceful degradation in the first cut.
 */
export const CONNECTOR_PLUGIN_API_VERSION = 1;

/**
 * What a plugin is: `parser` turns the repository archive into units and code
 * facts, `builder` turns code facts and declaring pages into graph edges,
 * `both` is one script that does each. The kind decides which host contract
 * runs it and which capabilities it may claim ({@link
 * validateConnectorPluginManifest}).
 */
export const CONNECTOR_PLUGIN_KINDS = ['parser', 'builder', 'both'] as const;
export type ConnectorPluginKind = (typeof CONNECTOR_PLUGIN_KINDS)[number];

/**
 * A plugin id: two or more dot-separated lowercase segments of letters,
 * digits and dashes, each starting with a letter or digit (`acme.terraform-
 * docs`). A single segment is not an id — the dot is what namespaces a plugin
 * under its publisher. The `knowledge.` prefix is reserved for the built-in
 * catalogue, so an id matching this but starting with `knowledge.` is still
 * refused; {@link isConnectorPluginId} and the validator both check it.
 */
export const CONNECTOR_PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$/;

/** The prefix {@link CONNECTOR_PLUGIN_ID_RE} ids may not carry: built-ins own it. */
const CONNECTOR_PLUGIN_RESERVED_PREFIX = 'knowledge.';

/**
 * A strict `major.minor.patch` triple — no prerelease, no build metadata, no
 * `v`. The version is the plugin's generator salt and the half of the
 * `id@version` ref, so a prerelease or a build tag would make one ref name
 * two artifacts.
 */
const CONNECTOR_PLUGIN_VERSION_RE = /^\d+\.\d+\.\d+$/;

/**
 * What a plugin says it emits. The three keys are the whole vocabulary: a
 * manifest carrying `model` — or anything else — is refused. A plugin that
 * calls a model is a deliberately deferred direction (doc 91), and the kind
 * rule refuses a capability the kind cannot produce.
 */
export interface ConnectorPluginCapabilities {
  /** The plugin emits pages (`ExternalRef`s). */
  units?: boolean;
  /** The plugin emits relation edges. */
  edges?: boolean;
  /** The plugin emits the code-import index the graph and component pages read. */
  codeIndex?: boolean;
}

/**
 * The `plugin.json` a repository ships under `.knowledge/plugins/<id>/`.
 * Exactly the eight keys below, every one required: the validator refuses an
 * unknown key at the top level and inside `capabilities`, so a manifest can
 * never carry a field the host would silently drop.
 */
export interface ConnectorPluginManifest {
  /** Dotted, lowercase; `knowledge.` is reserved for built-ins. */
  id: string;
  /** Strict `major.minor.patch`; the version is the generator salt. */
  version: string;
  kind: ConnectorPluginKind;
  /** Exactly {@link CONNECTOR_PLUGIN_API_VERSION}. */
  apiVersion: typeof CONNECTOR_PLUGIN_API_VERSION;
  /** A single `.js` file name inside the plugin directory — no path, no `..`. */
  entry: string;
  /** The plugin's own settings fields, in the shape the settings form renders. */
  config: ConnectorConfigField[];
  capabilities: ConnectorPluginCapabilities;
  /** What the plugin does, for the card; at most 500 characters. */
  description: string;
}

/**
 * A registry row's lifecycle: `approved` is the only state a row is born in,
 * and `disabled` is final — a disabled version is never re-enabled, a new
 * version is the way forward.
 */
export type ConnectorPluginStatus = 'approved' | 'disabled';

/**
 * Where an approved artifact came from. Every row in phase 6 is `repo` — a
 * repository the workspace has bound; `registry` is the future marketplace
 * value, and nothing writes it yet.
 */
export type ConnectorPluginSource = 'repo' | 'registry';

/**
 * One registry row without its bytes — what the list route and the plugin
 * card render. `manifest` is the stored, validated manifest; `artifact` is
 * deliberately absent, so a list never selects the entry bytes.
 */
export interface ConnectorPluginSummary {
  /** The row's uuid — what `PATCH /v1/connector-plugins/:id` addresses. */
  id: string;
  pluginId: string;
  version: string;
  kind: ConnectorPluginKind;
  manifest: ConnectorPluginManifest;
  /** SHA-256 hex of the artifact bytes. */
  checksum: string;
  source: ConnectorPluginSource;
  /** The repository the bytes came from. */
  sourceRepo: string;
  /** The commit they were read at. */
  sourceCommit: string;
  sizeBytes: number;
  status: ConnectorPluginStatus;
  /** The admin who published it; no FK, as for every user id. */
  approvedBy: string | null;
  /** ISO-8601. */
  createdAt: string;
  /** ISO-8601; null while the row is `approved`. */
  disabledAt: string | null;
}

/**
 * `POST /v1/connector-plugins` — approve one exact version. The bytes are not
 * sent: the service downloads the repository archive at `commit`, reads the
 * manifest and the entry itself, and refuses a checksum that does not match.
 */
export interface ApproveConnectorPluginRequest {
  workspaceId: string;
  /** The binding whose `config.repoUrl` the artifact must come from. */
  connectorId: string;
  pluginId: string;
  version: string;
  /** The commit the manifest and the entry were read at. */
  commit: string;
  /** SHA-256 hex of the entry bytes; a mismatch refuses the approval. */
  checksum: string;
}

/**
 * `PATCH /v1/connector-plugins/:id` — the only move a row makes. `disabled`
 * is the only value; an approved row is never re-enabled, and every other
 * field is immutable.
 */
export interface UpdateConnectorPluginRequest {
  status: 'disabled';
}

/** `GET /v1/connector-plugins` — the workspace's rows, newest first. */
export interface ListConnectorPluginsResponse {
  plugins: ConnectorPluginSummary[];
}

/** `POST` and `PATCH /v1/connector-plugins` — the row as stored. */
export interface ConnectorPluginResponse {
  plugin: ConnectorPluginSummary;
}

/** An accepted manifest, or the stable machine reason it was refused. */
export type ConnectorPluginManifestValidation =
  | { ok: true; manifest: ConnectorPluginManifest }
  | { ok: false; reason: string };

/**
 * Whether `value` is a plugin id this platform may store: it matches
 * {@link CONNECTOR_PLUGIN_ID_RE} and does not carry the reserved `knowledge.`
 * prefix. The validator refuses the two cases with separate reasons
 * (`manifest-id`, `manifest-id-reserved`); this is the caller's yes/no.
 */
export function isConnectorPluginId(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    CONNECTOR_PLUGIN_ID_RE.test(value) &&
    !value.startsWith(CONNECTOR_PLUGIN_RESERVED_PREFIX)
  );
}

/**
 * The one unambiguous key of an approved plugin: `id@version`. The version is
 * a strict triple with no prerelease or build metadata, so a ref never names
 * two artifacts. A formatter, not a validator: the inputs are the row's own
 * columns, checked when they were stored.
 */
export function formatConnectorPluginRef(id: string, version: string): string {
  return `${id}@${version}`;
}

/** The eight keys a manifest may carry — the whole contract. */
const MANIFEST_KEYS: readonly string[] = [
  'id',
  'version',
  'kind',
  'apiVersion',
  'entry',
  'config',
  'capabilities',
  'description',
];
/** The keys one `config` field may carry: exactly `ConnectorConfigField`'s. */
const CONFIG_FIELD_KEYS: readonly string[] = [
  'key',
  'label',
  'kind',
  'required',
  'placeholder',
  'help',
  'options',
];
/** The whole capabilities vocabulary; `model` and everything else is refused. */
const CAPABILITY_KEYS: readonly string[] = ['units', 'edges', 'codeIndex'];

/** More config fields than this is a typo, not a plugin (#1713 mirrors it as MAX_PLUGIN_CONFIG_FIELDS). */
const MAX_CONFIG_FIELDS = 32;
/** More description than this is a typo, not a card. */
const MAX_DESCRIPTION_LENGTH = 500;

/**
 * A plain JSON object and nothing else — the rule `connectors/pipeline.ts`
 * holds: an array, a class instance, a `Date` or a prototype-carrying object
 * is refused, because `Object.keys` sees only own keys and an inherited key
 * would otherwise walk past the unknown-key refusals.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

/** The first key of `value` that `allowed` does not carry, or null. */
function unknownKey(value: Record<string, unknown>, allowed: readonly string[]): string | null {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) return key;
  }
  return null;
}

/**
 * Whether `entry` is a single `.js` file name inside the plugin directory: a
 * non-empty string ending in `.js`, carrying no `/`, no `\` and no `..`. A
 * path is the one thing an entry must never be — the host reads the file from
 * the plugin's own directory and nothing else.
 */
function isPluginEntry(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.endsWith('.js') &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !value.includes('..')
  );
}

/** Whether `options` is an array of `{ value, label }` string pairs. */
function isConfigOptions(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.every(
    (option) => isRecord(option) && typeof option.value === 'string' && typeof option.label === 'string',
  );
}

/** The validated config fields, or the stable reason they were refused. */
type ConfigFieldsResult = { ok: true; fields: ConnectorConfigField[] } | { ok: false; reason: string };

/**
 * `config` as a list of `ConnectorConfigField`s: at most 32, unique keys, and
 * only that type's keys and shapes. A field that is not a plain object, or
 * whose `key`/`label`/`kind`/`required`/`placeholder`/`help`/`options` break
 * the type, is `manifest-config-fields`; an unknown key inside a field, or a
 * repeated `key`, names the key as `manifest-config-key:<key>`.
 */
function validateConfigFields(value: unknown): ConfigFieldsResult {
  if (!Array.isArray(value)) return { ok: false, reason: 'manifest-config' };
  if (value.length > MAX_CONFIG_FIELDS) return { ok: false, reason: 'manifest-config-fields' };
  const fields: ConnectorConfigField[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry)) return { ok: false, reason: 'manifest-config-fields' };
    const extra = unknownKey(entry, CONFIG_FIELD_KEYS);
    if (extra !== null) return { ok: false, reason: `manifest-config-key:${extra}` };
    const key = entry.key;
    if (typeof key !== 'string' || key === '') return { ok: false, reason: 'manifest-config-fields' };
    if (typeof entry.label !== 'string') return { ok: false, reason: 'manifest-config-fields' };
    if (entry.kind !== 'text' && entry.kind !== 'select') return { ok: false, reason: 'manifest-config-fields' };
    if (typeof entry.required !== 'boolean') return { ok: false, reason: 'manifest-config-fields' };
    if (entry.placeholder !== undefined && typeof entry.placeholder !== 'string') {
      return { ok: false, reason: 'manifest-config-fields' };
    }
    if (entry.help !== undefined && typeof entry.help !== 'string') {
      return { ok: false, reason: 'manifest-config-fields' };
    }
    if (entry.options !== undefined && !isConfigOptions(entry.options)) {
      return { ok: false, reason: 'manifest-config-fields' };
    }
    if (seen.has(key)) return { ok: false, reason: `manifest-config-key:${key}` };
    seen.add(key);
    // The shape checks above cover every key of the type; TS cannot see it
    // through `Record<string, unknown>`, hence the double cast.
    fields.push(entry as unknown as ConnectorConfigField);
  }
  return { ok: true, fields };
}

/** The validated capabilities, or the stable reason they were refused. */
type CapabilitiesResult = { ok: true; capabilities: ConnectorPluginCapabilities } | { ok: false; reason: string };

/**
 * `capabilities` as the closed vocabulary: a plain object whose keys are all
 * in `units`/`edges`/`codeIndex` (`model` is the deliberate refusal) and
 * whose values are all booleans.
 */
function validateCapabilities(value: unknown): CapabilitiesResult {
  if (!isRecord(value)) return { ok: false, reason: 'manifest-capabilities' };
  for (const key of Object.keys(value)) {
    if (!CAPABILITY_KEYS.includes(key)) return { ok: false, reason: `manifest-capabilities-key:${key}` };
    if (typeof value[key] !== 'boolean') return { ok: false, reason: 'manifest-capabilities' };
  }
  return { ok: true, capabilities: value as ConnectorPluginCapabilities };
}

/**
 * The kind↔capabilities agreement: a `parser` may claim only `units` and
 * `codeIndex` and needs one of them true; a `builder` may claim only `edges`
 * and needs it true; `both` needs `edges` plus one of `units`/`codeIndex`. A
 * manifest cannot claim a capability its kind cannot produce (doc 91), and a
 * kind cannot run without what it says it does.
 */
function kindCapabilitiesAgree(kind: ConnectorPluginKind, capabilities: ConnectorPluginCapabilities): boolean {
  const units = capabilities.units === true;
  const edges = capabilities.edges === true;
  const codeIndex = capabilities.codeIndex === true;
  if (kind === 'parser') return (units || codeIndex) && !edges;
  if (kind === 'builder') return edges && !units && !codeIndex;
  return edges && (units || codeIndex);
}

/**
 * The one validator for a plugin manifest, and strict on purpose: no partial
 * acceptance and no silent fallback, mirroring `validateConnectorPipeline`.
 * Refuses, with a stable reason string (what the route surfaces verbatim, so
 * a client can act on it):
 *
 * - `manifest-not-object` — not a plain object (an array, a string, `null`);
 * - `manifest-unknown-key:<key>` — a key nothing reads, at the top level;
 * - `manifest-id` — `id` is not a string matching {@link CONNECTOR_PLUGIN_ID_RE};
 * - `manifest-id-reserved` — `id` starts with the reserved `knowledge.`;
 * - `manifest-version` — `version` is not a strict `\d+\.\d+\.\d+` triple;
 * - `manifest-kind` — `kind` is not in {@link CONNECTOR_PLUGIN_KINDS};
 * - `manifest-api-version` — `apiVersion` is not {@link CONNECTOR_PLUGIN_API_VERSION};
 * - `manifest-entry` — `entry` is not a single `.js` file name (a slash, a
 *   backslash, `..`, or no `.js` suffix);
 * - `manifest-config` — `config` is missing or not an array;
 * - `manifest-config-fields` — more than 32 fields, or a field that is not a
 *   plain object carrying `ConnectorConfigField`'s shape (an empty or
 *   non-string `key`, a non-string `label`, a `kind` other than `text`/
 *   `select`, a non-boolean `required`, a non-string `placeholder`/`help`,
 *   or an `options` that is not an array of `{ value, label }` strings);
 * - `manifest-config-key:<key>` — a config field carrying a key outside
 *   `ConnectorConfigField`'s, or the same field `key` twice;
 * - `manifest-description` — `description` is not a string over 500 characters;
 * - `manifest-capabilities` — `capabilities` is not a plain object, or a
 *   known key's value is not a boolean;
 * - `manifest-capabilities-key:<key>` — a capabilities key outside
 *   `units`/`edges`/`codeIndex` (`model` is the deliberate refusal);
 * - `manifest-kind-capabilities` — the kind and the capabilities disagree
 *   (see {@link kindCapabilitiesAgree}).
 *
 * The first refusal wins: fields are checked in manifest key order, and the
 * kind↔capabilities agreement last. Nothing is coerced: the string `"1"` is
 * refused as an api version, not read as `1`. The accepted manifest carries
 * the catalogue's own `apiVersion` and the caller's other values as sent.
 */
export function validateConnectorPluginManifest(value: unknown): ConnectorPluginManifestValidation {
  if (!isRecord(value)) return { ok: false, reason: 'manifest-not-object' };
  const unknown = unknownKey(value, MANIFEST_KEYS);
  if (unknown !== null) return { ok: false, reason: `manifest-unknown-key:${unknown}` };

  const id = value.id;
  if (typeof id !== 'string' || !CONNECTOR_PLUGIN_ID_RE.test(id)) {
    return { ok: false, reason: 'manifest-id' };
  }
  if (id.startsWith(CONNECTOR_PLUGIN_RESERVED_PREFIX)) {
    return { ok: false, reason: 'manifest-id-reserved' };
  }
  const version = value.version;
  if (typeof version !== 'string' || !CONNECTOR_PLUGIN_VERSION_RE.test(version)) {
    return { ok: false, reason: 'manifest-version' };
  }
  const kind = CONNECTOR_PLUGIN_KINDS.find((candidate) => candidate === value.kind);
  if (kind === undefined) return { ok: false, reason: 'manifest-kind' };
  if (value.apiVersion !== CONNECTOR_PLUGIN_API_VERSION) return { ok: false, reason: 'manifest-api-version' };
  const entry = value.entry;
  if (!isPluginEntry(entry)) return { ok: false, reason: 'manifest-entry' };

  const config = validateConfigFields(value.config);
  if (!config.ok) return config;

  const capabilities = validateCapabilities(value.capabilities);
  if (!capabilities.ok) return capabilities;

  const description = value.description;
  if (typeof description !== 'string' || description.length > MAX_DESCRIPTION_LENGTH) {
    return { ok: false, reason: 'manifest-description' };
  }

  if (!kindCapabilitiesAgree(kind, capabilities.capabilities)) {
    return { ok: false, reason: 'manifest-kind-capabilities' };
  }

  return {
    ok: true,
    manifest: {
      id,
      version,
      kind,
      apiVersion: CONNECTOR_PLUGIN_API_VERSION,
      entry,
      config: config.fields,
      capabilities: capabilities.capabilities,
      description,
    },
  };
}