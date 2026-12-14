/**
 * The connector plugin host's contract (#1716, docs/features/91 § Plugin host).
 *
 * The sandbox itself lives in `plugin-host.ts`; this module owns every shape
 * around it — the run input the 6.3 worker hands over, the result the worker
 * persists, the failure vocabulary the admin UI renders, and the caps the
 * host enforces — so the two can be read, reviewed and tested independently.
 * A cap that lives nowhere else is a cap nobody can review.
 */

import type {
  ConnectorPluginKind,
  ConnectorPluginManifest,
  RelationEdgeType,
} from '@knowledge/contracts';
import type { CodeImportIndex, ExternalRef } from '../connector.types.js';

/**
 * The QuickJS heap ceiling for one run, in bytes.
 *
 * A plugin that allocates past this is killed as a `memory` failure, never
 * as an OOM of the API process: the limit is per runtime and the runtime is
 * shared, so the ceiling is a process-wide constant, not a per-run knob.
 */
export const PLUGIN_MEMORY_LIMIT_BYTES = 128 * 1024 * 1024;

/**
 * The QuickJS call-stack ceiling for one run, in bytes.
 *
 * Bounds unbounded recursion (a plugin that recurses forever gets a stack
 * overflow, not a crash) without giving a runaway plugin room to eat the
 * heap; the memory limit is still the backstop.
 */
export const PLUGIN_STACK_SIZE_BYTES = 1024 * 1024;

/**
 * The hard wall-clock ceiling for one run, in milliseconds.
 *
 * The interrupt handler fires at `min(timeoutMs, this)` — a manifest that
 * asks for a longer budget than the wall gets the wall, because one plugin
 * must never hold the worker's turn longer than this.
 */
export const PLUGIN_RUN_WALL_MS = 30_000;

/** The most units one run may emit; the 501st refuses the whole run. */
export const PLUGIN_MAX_UNITS = 500;

/**
 * The most bytes one emitted unit may serialize to, counted over its JSON.
 *
 * The cap stands in for the markdown the unit would become: a unit is a page
 * claim, and a page claim over 256 KB is a bug or an abuse, not content.
 */
export const PLUGIN_MAX_UNIT_BYTES = 256 * 1024;

/** The most edges one run may emit; the 50 001st refuses the whole run. */
export const PLUGIN_MAX_EDGES = 50_000;

/** The most bytes a run may log in total; past it the run refuses as a cap. */
export const PLUGIN_MAX_LOG_BYTES = 20 * 1024;

/**
 * The most bytes one `host.readText` may return.
 *
 * Mirrors the archive's own per-file ceiling (`MAX_FILE_BYTES` in
 * `repo-archive.ts`), so a file the archive kept is always readable and the
 * cap is a backstop, not a second gate the plugin can trip over.
 */
export const PLUGIN_MAX_READ_BYTES = 1_000_000;

/**
 * How deep emitted objects may nest before the host refuses them.
 *
 * Cycles and exponentially shared structures both die here: the converter
 * tracks visited objects, so a revisit refuses rather than recursing.
 */
export const PLUGIN_MAX_DEPTH = 32;

/**
 * The most entries one array or object may carry when the host converts an
 * emitted value — array length or object property count.
 *
 * The converter runs on the host, outside the interrupt handler's reach, and a
 * QuickJS array can carry a length up to 2^32-1 with no elements behind it
 * (`a.length = n`), so an uncapped `Array.from({ length })` plus a fill loop
 * would be a host DoS. Breaching the cap refuses the run like every other cap
 * — it never truncates.
 */
export const PLUGIN_MAX_ENTRIES = 10_000;

/**
 * What `host.repo()` hands back — the archive's identity, nothing more.
 *
 * A plugin gets the repo's name and the commit it is reading; it never gets
 * a token, a URL, or anything that could reach the network.
 */
export interface PluginRepoInfo {
  /** The bound repository's name (slug). */
  name: string;
  /** The branch the archive was cut from. */
  branch: string;
  /** The head commit the archive was cut at, or null when the host did not say. */
  headSha: string | null;
}

/**
 * The edge shape `host.emitEdge` accepts — a `CodeEdge` without the parts the
 * writer stamps.
 *
 * `documentId` and `title` are absent on purpose: a plugin runs before any
 * page exists, so `source` anchors the claim to a unit it emitted (or a repo
 * path) and 6.3 resolves it to a page when it persists the edge. Everything
 * else is validated at the bridge: the type against the relation catalogue,
 * the target through `codeEdgeProblem`, the shape closed to these five keys.
 */
export interface PluginEdge {
  /** Where the edge starts: an emitted unit's `externalId`, or a repo path. */
  source: string;
  /** A `RELATION_EDGE_TYPES` member; anything else refuses the run. */
  type: RelationEdgeType;
  /** The entity the edge points at, canonical: `file:<path>`, `component:<key>`, … */
  target: { key: string; type: string; name: string };
  /** The plugin's own confidence, a finite number in [0, 1]. */
  confidence: number;
  /** Provenance a person reads instead of opening the page; at most 1000 chars. */
  snippet?: string;
}

/**
 * The six host functions a plugin may call, and nothing else.
 *
 * Which emitters exist is gated by the manifest: `emitUnit` only exists when
 * `capabilities.units`, `emitEdge` only when `capabilities.edges`. The three
 * readers (`repo`, `listFiles`, `readText`) and `log` always exist. This
 * interface is the contract 6.3 and the docs read — the host builds the real
 * QuickJS functions from it.
 */
export interface PluginHostFunctions {
  /** The archive's identity ({@link PluginRepoInfo}); no token, no URL. */
  repo(): PluginRepoInfo;
  /** Every archive path, sorted; the plugin's file list. */
  listFiles(): string[];
  /** One file's text, or null when the path is not in the archive. */
  readText(path: string): string | null;
  /** Claims a unit; refuses the run on a shape or size violation. */
  emitUnit(unit: Partial<ExternalRef>): void;
  /** Claims an edge; refuses the run on a shape, type or size violation. */
  emitEdge(edge: PluginEdge): void;
  /** Appends a line to the run's warnings; refuses past 20 KB in total. */
  log(text: string): void;
}

/**
 * Why a run failed, in the vocabulary the admin UI renders.
 *
 * - `timeout` — the interrupt budget (or the wall) fired mid-run.
 * - `memory` — the plugin allocated past the runtime's heap ceiling.
 * - `cap` — a unit, edge, log or read cap was breached; nothing partial survives.
 * - `escape-refusal` — an emitted value, or a call, broke the sandbox's rules.
 * - `checksum` — the artifact's sha256 does not match the stored checksum.
 * - `manifest` — the manifest failed validation, or disagrees with the row.
 * - `error` — the plugin's own code threw.
 */
export type PluginFailureKind =
  | 'timeout'
  | 'memory'
  | 'cap'
  | 'escape-refusal'
  | 'checksum'
  | 'manifest'
  | 'error';

/**
 * What one run produced, or why it failed.
 *
 * Success carries everything the worker persists — units, edges, the code
 * index, and the warnings the plugin logged. Failure carries the plugin it
 * belongs to and a reason that names the cap, the timeout or the field, so a
 * person can act on it without reading the log.
 */
export type PluginRunResult =
  | {
      ok: true;
      /** The units the plugin claimed, in emission order. */
      units: ExternalRef[];
      /** The edges the plugin claimed, in emission order. */
      edges: PluginEdge[];
      /** The code-import index from the completion value, or null. */
      codeIndex: CodeImportIndex | null;
      /** Everything the plugin logged, in order. */
      warnings: string[];
    }
  | {
      ok: false;
      /** The plugin the failure belongs to, as `id@version`. */
      plugin: string;
      failure: PluginFailureKind;
      /** The reason, naming the cap, timeout or field that refused the run. */
      reason: string;
    };

/**
 * Everything one run needs, and nothing it must not have.
 *
 * The input is the approved row's artifact plus the archive the run reads —
 * no database handle, no credentials, no network. `timeoutMs` is the budget
 * 6.3 read from the environment; the host clamps it to the wall and never
 * reads the environment itself.
 */
export interface PluginRunInput {
  /** The plugin's id, from the approved row. */
  pluginId: string;
  /** The plugin's version, from the approved row. */
  version: string;
  /** The row's kind; must agree with the manifest's kind. */
  kind: ConnectorPluginKind;
  /** The manifest the artifact was approved under. */
  manifest: ConnectorPluginManifest;
  /** The artifact's bytes, exactly as stored. */
  artifact: Uint8Array;
  /** The stored sha256 of the artifact, re-checked before the code runs. */
  checksum: string;
  /** The archive's files, keyed by path; what `listFiles` and `readText` read. */
  files: Map<string, Uint8Array>;
  /** The branch the archive was cut from. */
  branch: string;
  /** The head commit the archive was cut at, or null. */
  headSha: string | null;
  /** The bound repository's name, for `host.repo()`. */
  repo: string;
  /** The per-plugin budget in milliseconds; clamped to {@link PLUGIN_RUN_WALL_MS}. */
  timeoutMs: number;
}
