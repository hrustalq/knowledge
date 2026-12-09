import {
  defaultConnectorBuilders,
  pipelineFromConfig,
  pipelineHash,
  type ConnectorPipeline,
  type ConnectorPipelineResolution,
} from '@knowledge/contracts';

/**
 * The two connector columns the resolver reads, as a row shape rather than a
 * Prisma model: the processor, the adapter and the API all hold a `Connector`
 * (or a narrowed select of one), and none of them needs the other columns.
 */
export interface ConnectorPipelineRow {
  /** `Connector.config` — free text written by the settings form and older clients. */
  config: unknown;
  /** `Connector.pipeline` — a stored, validated pipeline, or SQL NULL. */
  pipeline: unknown;
}

function configOf(row: ConnectorPipelineRow): Record<string, unknown> | null {
  const value = row.config;
  // `config` is a JSON object by construction; a hand-edited scalar reads as no
  // config rather than crashing the resolver the worker calls on every run.
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * What a connector row runs: the stored pipeline (`explicit`), or the derivation
 * today's `config` implies (`legacy`) when the column is NULL.
 *
 * Pure and Nest-free on purpose: session 4.2's adapter host and the worker's
 * processor both call it, and neither has a request or an injector to give it.
 * A stored pipeline is returned as stored — it was validated on write by
 * `PUT /v1/connectors/:id/pipeline`, and nothing else writes the column, so a
 * read does not re-validate and cannot turn a row written by an older image
 * into a refusal.
 *
 * `builders` is the one exception: a row written before phase 5 has no key, and
 * it reads as `[knowledge.component-usage]` — the builder such a connector
 * already runs — without rewriting the column. An explicit list, empty
 * included, is returned as stored.
 */
export function resolveConnectorPipeline(row: ConnectorPipelineRow): ConnectorPipelineResolution {
  const stored = row.pipeline;
  if (stored === null || stored === undefined) {
    const legacy = pipelineFromConfig(configOf(row));
    return { source: 'legacy', parsers: legacy.parsers, builders: legacy.builders };
  }
  const pipeline = stored as ConnectorPipeline;
  return {
    source: 'explicit',
    parsers: pipeline.parsers,
    builders: Array.isArray(pipeline.builders) ? pipeline.builders : defaultConnectorBuilders(),
  };
}

/**
 * The plan-cache identity of a connector's pipeline (session 4.2 keys on
 * `connectorId + headSha + this`). Two rows with the same stored pipeline and
 * two that resolve to the same parsers hash alike: `source` is provenance, not
 * behaviour, which is what makes `pipeline = null` and an explicit copy of the
 * legacy pipeline reuse one plan.
 */
export function resolvedPipelineHash(row: ConnectorPipelineRow): string {
  return pipelineHash(resolveConnectorPipeline(row));
}
