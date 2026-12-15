// ---------------------------------------------------------------------------
// The pipeline editor's model (#1737, docs/features/91 § Connector page).
//
// The editor form edits a draft (selections that may be temporarily invalid —
// an empty list, a stale version, a duplicated id) and the one contract
// validator (`validateConnectorPipeline`) decides whether it may be saved. The
// failure reason is a stable machine string; `pipelineError` maps it to the
// i18n key and the row it belongs to, so a bad version is refused before save
// and shown inline where the field is.
//
// Nothing here touches Vue or the API: the component holds the draft, and the
// spec in this folder proves the round-trip and the reason mapping.
// ---------------------------------------------------------------------------
import {
  CONNECTOR_PIPELINE_VERSION,
  validateConnectorPipeline,
  type ConnectorPipeline,
  type ConnectorPluginSummary,
} from '@knowledge/contracts'

export type PipelineSlot = 'parsers' | 'builders'

/** One selection as the editor holds it: the stored shape, nothing derived. */
export interface PipelineSelection {
  id: string
  version: number | string
  config: Record<string, unknown>
}

/** What the form reads and writes. The catalogue's rows are derived from it. */
export interface PipelineDraft {
  parsers: PipelineSelection[]
  builders: PipelineSelection[]
}

/** Deep enough that editing a draft never mutates a cached server answer. */
function cloneSelection(selection: { id: string; version: number | string; config: Record<string, unknown> }): PipelineSelection {
  return { id: selection.id, version: selection.version, config: { ...selection.config } }
}

/** The draft a pipeline opens as. A legacy pipeline derived from `config` opens the same way. */
export function draftFromPipeline(pipeline: ConnectorPipeline): PipelineDraft {
  return {
    parsers: pipeline.parsers.map(cloneSelection),
    builders: pipeline.builders.map(cloneSelection),
  }
}

/** The document the draft means, before validation. */
function pipelineFromDraft(draft: PipelineDraft): unknown {
  return {
    version: CONNECTOR_PIPELINE_VERSION,
    parsers: draft.parsers.map(cloneSelection),
    builders: draft.builders.map(cloneSelection),
  }
}

/** Validate the draft through the one contract validator the API uses. */
export function validateDraft(draft: PipelineDraft): ReturnType<typeof validateConnectorPipeline> {
  return validateConnectorPipeline(pipelineFromDraft(draft))
}

/**
 * One mapped refusal: the i18n key under `connectors.pipeline.errors`, the
 * row it belongs to (a reason that names an id and a slot) and the params the
 * message interpolates. `key` is the leaf, not the full path.
 */
export interface PipelineError {
  key: string
  slot: PipelineSlot | null
  id: string | null
  params: Record<string, string>
}

function inSlot(slot: PipelineSlot, key: string, detail: string): PipelineError {
  return { key, slot, id: detail, params: { id: detail } }
}

/** `pipeline-unknown-version:<id>@<n>` / `pipeline-unknown-builder-version:<id>@<n>`. */
function unknownVersion(slot: PipelineSlot, key: string, detail: string): PipelineError {
  const at = detail.lastIndexOf('@')
  const id = at === -1 ? detail : detail.slice(0, at)
  const version = at === -1 ? '' : detail.slice(at + 1)
  return { key, slot, id, params: { id, version } }
}

/**
 * The stable reason string `validateConnectorPipeline` returns → the message
 * the editor renders. An unrecognised reason still renders something rather
 * than swallowing the refusal: the raw string is shown under `unknown`.
 */
export function pipelineError(reason: string): PipelineError {
  const colon = reason.indexOf(':')
  const code = colon === -1 ? reason : reason.slice(0, colon)
  const detail = colon === -1 ? '' : reason.slice(colon + 1)
  switch (code) {
    case 'pipeline-not-object':
      return { key: 'notObject', slot: null, id: null, params: {} }
    case 'pipeline-unknown-key':
      return { key: 'unknownKey', slot: null, id: null, params: { key: detail } }
    case 'pipeline-version':
      return { key: 'version', slot: null, id: null, params: {} }
    case 'pipeline-empty':
      return { key: 'empty', slot: 'parsers', id: null, params: {} }
    case 'pipeline-invalid-parser':
      return { key: 'invalidParser', slot: 'parsers', id: null, params: {} }
    case 'pipeline-invalid-config':
      return inSlot('parsers', 'invalidConfig', detail)
    case 'pipeline-unknown-parser':
      return inSlot('parsers', 'unknownParser', detail)
    case 'pipeline-unknown-version':
      return unknownVersion('parsers', 'unknownVersion', detail)
    case 'pipeline-plugin-version':
      return { key: 'pluginVersion', slot: null, id: detail, params: { id: detail } }
    case 'pipeline-duplicate-parser':
      return inSlot('parsers', 'duplicate', detail)
    case 'pipeline-missing-required':
      return inSlot('parsers', 'missingRequired', detail)
    case 'pipeline-builders-not-array':
      return { key: 'buildersNotArray', slot: 'builders', id: null, params: {} }
    case 'pipeline-invalid-builder':
      return { key: 'invalidBuilder', slot: 'builders', id: null, params: {} }
    case 'pipeline-invalid-builder-config':
      return inSlot('builders', 'invalidConfig', detail)
    case 'pipeline-unknown-builder':
      return inSlot('builders', 'unknownBuilder', detail)
    case 'pipeline-unknown-builder-version':
      return unknownVersion('builders', 'unknownBuilderVersion', detail)
    case 'pipeline-duplicate-builder':
      return inSlot('builders', 'duplicate', detail)
    default:
      return { key: 'unknown', slot: null, id: null, params: { reason } }
  }
}

/** Whether `candidate` is a strictly newer `major.minor.patch` than `current`. */
export function isNewerVersion(candidate: string, current: string): boolean {
  const a = candidate.split('.').map(Number)
  const b = current.split('.').map(Number)
  for (let i = 0; i < 3; i += 1) {
    const left = a[i] ?? 0
    const right = b[i] ?? 0
    if (left !== right) return left > right
  }
  return false
}

/**
 * The newest APPROVED version of one plugin id that is newer than the selected
 * one, or null. Reads the registry list the editor already holds — a disabled
 * row is not an upgrade, so only `approved` counts.
 */
export function newestApprovedVersion(
  plugins: readonly ConnectorPluginSummary[],
  pluginId: string,
  current: string,
): string | null {
  let newest: string | null = null
  for (const plugin of plugins) {
    if (plugin.pluginId !== pluginId || plugin.status !== 'approved') continue
    if (!isNewerVersion(plugin.version, current)) continue
    if (newest === null || isNewerVersion(plugin.version, newest)) newest = plugin.version
  }
  return newest
}

/** Whether a plugin row can be chosen in the given slot (`both` fits either). */
export function pluginFitsSlot(plugin: ConnectorPluginSummary, slot: PipelineSlot): boolean {
  return plugin.status === 'approved' && (plugin.manifest.kind === 'both' || plugin.manifest.kind === slot.slice(0, -1))
}
