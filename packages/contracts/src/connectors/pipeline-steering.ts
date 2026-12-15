// ---------------------------------------------------------------------------
// `.knowledge/pipeline.yml` — how a repository narrows its own pipeline
// (#1734, docs/features/91 § Scope inheritance and the repository file).
//
// The connector decides; the repository narrows. The contract holds the file's
// shape and one pure function every reader calls — the worker host, the
// effective-pipeline view and the scope "apply to children" action — so they
// cannot disagree about what the file means. Parsing the YAML is the API
// loader's job (`adapters/pipeline-steering.ts`), which hands this module a
// value it already capped, parsed and validated field by field.
//
// Nothing here may import Node built-ins or a runtime dependency: the package
// is buildless and the web bundle imports it too. It is re-exported from the
// package root (`@knowledge/contracts`) and its own subpath, never from the
// connectors barrel or `pipeline.ts`: this module reads the catalogue out of
// `pipeline.ts` at runtime, and `pipeline.ts` reaches the barrel type-only, so
// either re-export would close a cycle dependency-cruiser refuses.
// ---------------------------------------------------------------------------

import { CONNECTOR_BUILDERS, CONNECTOR_PARSERS, type ConnectorPipeline } from '@knowledge/contracts/connectors/pipeline';
import { isConnectorPluginId, isConnectorPluginVersion } from '@knowledge/contracts/connectors/plugin-refs';

/** The repository-side pipeline file, at the repository root, independent of `subdir`. */
export const PIPELINE_CONFIG_PATH = '.knowledge/pipeline.yml';

/** Before parsing. An alias bomb or a pasted log is refused by size, not by a parser running out of memory. */
export const PIPELINE_CONFIG_MAX_BYTES = 64 * 1024;

/**
 * One entry in the file's `parsers` or `builders` list. `version` is legal only
 * for a plugin id (strict `major.minor.patch`); a built-in takes the
 * catalogue's version and a version key on it is refused.
 */
export interface PipelineSteeringEntry {
  id: string;
  /** The parser's or builder's own settings. A repository may narrow them; the connector's value always wins. */
  config?: Record<string, unknown>;
  /** A plugin id's pinned version, or absent for "the newest approved" the host resolves. */
  version?: string;
}

/**
 * The parsed file. An absent `parsers` / `builders` key means "no narrowing in
 * that slot"; an empty list disables every optional selection there.
 */
export interface PipelineSteeringFile {
  version?: 1;
  parsers?: PipelineSteeringEntry[];
  builders?: PipelineSteeringEntry[];
}

/**
 * Why the file's entry was not applied. Stable and machine-readable on purpose:
 * the run warning and the effective view both render it, and a client may act
 * on it. A disabled optional is not one of these — narrowing is the point, and
 * it is reported through `disabled` instead.
 */
export const PIPELINE_STEERING_WARNING_CODES = [
  /** The id is neither a built-in catalogue id nor a plugin id. */
  'unknown-id',
  /** A built-in the connector did not select — the connector's selection wins. */
  'not-selected',
  /** A plugin id the connector did not select, and its `pipelineSource` is not `'repo'`. */
  'plugin-not-allowed',
  /** A `version` key on a built-in entry; the catalogue's version is used and the key ignored. */
  'built-in-version',
  /** A plugin entry's `version` that is not a strict `major.minor.patch`; treated as bare. */
  'plugin-version',
  /** A plugin the connector already selected with another version — the file never bumps a version. */
  'plugin-version-locked',
  /** The same id listed twice in one slot; the first entry wins. */
  'duplicate',
] as const;
export type PipelineSteeringWarningCode = (typeof PIPELINE_STEERING_WARNING_CODES)[number];

export interface PipelineSteeringWarning {
  code: PipelineSteeringWarningCode;
  /** Which list the entry appeared in. */
  slot: 'parsers' | 'builders';
  /** The id the entry named. */
  id: string;
}

/** Which side decides whether a plugin id may be chosen: the connector, or the repository file. */
export type RepoPipelineSource = 'connector' | 'repo';

/**
 * One selection of the pipeline the file leaves. `version` is `null` only for a
 * bare plugin id the file named — the host resolves the newest approved version
 * of it in 7.2.
 */
export interface RepoPipelineSelection {
  id: string;
  version: number | string | null;
  config: Record<string, unknown>;
}

/** What `applyRepoPipeline` decided: the applied selections, what was disabled, and every refusal. */
export interface RepoPipelineApplication {
  parsers: RepoPipelineSelection[];
  builders: RepoPipelineSelection[];
  /** Ids a present file list left out, in base order. No warning: narrowing is what the file is for. */
  disabled: string[];
  /** Refusals and ignored keys, parsers before builders, in file order. Data, never a throw. */
  warnings: PipelineSteeringWarning[];
}

/** The base pipeline the file narrows. Both a stored pipeline and a resolved one satisfy it. */
export type RepoPipelineBase = Pick<ConnectorPipeline, 'parsers' | 'builders'>;

const REQUIRED_PARSERS: ReadonlySet<string> = new Set(CONNECTOR_PARSERS.filter((p) => p.required).map((p) => p.id));
const BUILT_IN_PARSERS: ReadonlySet<string> = new Set(CONNECTOR_PARSERS.map((p) => p.id));
const BUILT_IN_BUILDERS: ReadonlySet<string> = new Set(CONNECTOR_BUILDERS.map((b) => b.id));

/** What each slot's catalogue says: its built-in ids, and the ones that stay even when the file omits them. */
const SLOTS = {
  // Builders are all opt-in, so no builder id is ever required.
  parsers: { builtIns: BUILT_IN_PARSERS, required: REQUIRED_PARSERS },
  builders: { builtIns: BUILT_IN_BUILDERS, required: new Set<string>() },
} as const satisfies Record<'parsers' | 'builders', { builtIns: ReadonlySet<string>; required: ReadonlySet<string> }>;

/**
 * Narrow a connector's pipeline with a repository's file. Pure, and never throws:
 * every refusal is a warning in the result, and the connector's pipeline applies.
 *
 * The rules (docs/features/91):
 *
 * - An absent `parsers` / `builders` key means no narrowing in that slot; an
 *   empty list disables every optional selection there. A required parser
 *   (`knowledge.repo-map`) always stays.
 * - A built-in id the connector did not select is refused — the file can never
 *   add a selection the admin did not make, and never bumps a version.
 * - A plugin the connector already selected is kept when the file restates it,
 *   whatever `pipelineSource` is; the connector's pinned version stands.
 * - Any other plugin id is honoured only when `pipelineSource` is `'repo'`; a
 *   bare id carries no version and the host resolves the newest approved one.
 * - Config merges field-wise with the connector's value winning: `{ ...file, ...selection }`.
 */
export function applyRepoPipeline(
  base: RepoPipelineBase,
  file: PipelineSteeringFile | null,
  options: { pipelineSource: RepoPipelineSource },
): RepoPipelineApplication {
  const pluginAllowed = options.pipelineSource === 'repo';
  const parsers = narrowSlot('parsers', base.parsers, file?.parsers, pluginAllowed);
  const builders = narrowSlot('builders', base.builders, file?.builders, pluginAllowed);
  return {
    parsers: parsers.selections,
    builders: builders.selections,
    disabled: [...parsers.disabled, ...builders.disabled],
    warnings: [...parsers.warnings, ...builders.warnings],
  };
}

function narrowSlot(
  slot: keyof typeof SLOTS,
  base: readonly { id: string; version: number | string; config: Record<string, unknown> }[],
  entries: readonly PipelineSteeringEntry[] | undefined,
  pluginAllowed: boolean,
): { selections: RepoPipelineSelection[]; disabled: string[]; warnings: PipelineSteeringWarning[] } {
  const warnings: PipelineSteeringWarning[] = [];
  const disabled: string[] = [];
  const { builtIns, required } = SLOTS[slot];
  if (entries === undefined) {
    return {
      selections: base.map((selection) => ({ id: selection.id, version: selection.version, config: { ...selection.config } })),
      disabled,
      warnings,
    };
  }

  const baseById = new Map(base.map((selection) => [selection.id, selection]));
  const chosen = new Map<string, PipelineSteeringEntry>();
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.id)) {
      warnings.push({ code: 'duplicate', slot, id: entry.id });
      continue;
    }
    seen.add(entry.id);
    if (builtIns.has(entry.id)) {
      if (entry.version !== undefined) warnings.push({ code: 'built-in-version', slot, id: entry.id });
      if (!baseById.has(entry.id)) {
        warnings.push({ code: 'not-selected', slot, id: entry.id });
        continue;
      }
      chosen.set(entry.id, entry);
      continue;
    }
    if (!isConnectorPluginId(entry.id)) {
      warnings.push({ code: 'unknown-id', slot, id: entry.id });
      continue;
    }
    const existing = baseById.get(entry.id);
    // Restating a plugin the connector already selected is not asking for a
    // capability, so it is never refused and the connector's selection stands.
    if (!pluginAllowed && !existing) {
      warnings.push({ code: 'plugin-not-allowed', slot, id: entry.id });
      continue;
    }
    if (entry.version !== undefined && !isConnectorPluginVersion(entry.version)) {
      warnings.push({ code: 'plugin-version', slot, id: entry.id });
    }
    if (existing && typeof existing.version === 'string' && entry.version !== undefined && entry.version !== existing.version) {
      warnings.push({ code: 'plugin-version-locked', slot, id: entry.id });
    }
    chosen.set(entry.id, entry);
  }

  const result: RepoPipelineSelection[] = [];
  for (const selection of base) {
    const entry = chosen.get(selection.id);
    if (!entry && !required.has(selection.id)) {
      disabled.push(selection.id);
      continue;
    }
    result.push({
      id: selection.id,
      version: selection.version,
      // Field-wise, connector wins: the file narrows settings, it never overrides them.
      config: entry?.config ? { ...entry.config, ...selection.config } : { ...selection.config },
    });
  }
  // Only a plugin can reach here without being in `base`: a built-in the connector
  // did not select was refused above. A bare id keeps `null` for the host to resolve.
  for (const entry of chosen.values()) {
    if (baseById.has(entry.id)) continue;
    const version = entry.version !== undefined && isConnectorPluginVersion(entry.version) ? entry.version : null;
    result.push({ id: entry.id, version, config: { ...(entry.config ?? {}) } });
  }
  return { selections: result, disabled, warnings };
}
