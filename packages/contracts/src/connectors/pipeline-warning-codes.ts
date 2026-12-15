// ---------------------------------------------------------------------------
// The stable warning codes `.knowledge/pipeline.yml` raises (#1735, #1736,
// docs/features/91 § Scope inheritance and the repository file).
//
// A leaf module on purpose: `pipeline-steering.ts` owns the narrowing and
// `connectors/index.ts` owns the effective-view response, and the barrel must
// not import `pipeline-steering.ts` (it already reaches the barrel type-only
// through `pipeline.ts`, so a runtime edge would close a cycle dependency-cruiser
// refuses). Nothing here imports anything: plain constants and one union.
// ---------------------------------------------------------------------------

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
