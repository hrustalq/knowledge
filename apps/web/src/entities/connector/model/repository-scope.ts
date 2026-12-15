import {
  pipelineFromConfig,
  type ConnectorPipeline,
  type ConnectorScopeKind,
  type ConnectorScopePreviewResponse,
  type ConnectorScopeRunStatus,
  type ConnectorScopeSummary,
  type ConnectorScopeType,
  type ConnectorSummary,
  type ConnectionNamespace,
} from '@knowledge/contracts'

/**
 * The pure decisions behind a repository scope's surface (#1690,
 * docs/features/91): what a namespace becomes on the wire, when a preview has
 * earned **Create**, whether a reconcile is still in flight, and which children
 * have never synced.
 *
 * Kept out of the components because `apps/web/vitest.config.ts` stubs `.vue`:
 * the form, the card and the section are proven by the phase's browser gate,
 * and everything decidable without a DOM is pinned here.
 */

/** How many repository names a preview prints before it counts the rest. */
export const PREVIEW_NAMES = 10

/**
 * A scope's namespace as the create/preview requests carry it. `recursive` is
 * part of the fingerprint even on GitHub, where the request omits it: the form
 * still holds the checkbox's value, and two forms that differ only there are
 * not the same membership.
 */
export interface ScopeMembership {
  kind: ConnectorScopeKind
  scopeType: ConnectorScopeType
  /** A namespace id from `GET /v1/connections/:id/namespaces`. */
  externalId: string
  recursive: boolean
  include: string[]
  exclude: string[]
  includeArchived: boolean
  includeForks: boolean
}

/**
 * The `scopeType` a namespace node may be stored as: a GitLab group and its
 * subgroups are both `group` (recursion is its own flag), and a GitHub org or
 * personal account keeps its own kind. Never guesses: an unknown node type
 * would be a contract break, not something to default.
 */
export function scopeTypeOf(node: Pick<ConnectionNamespace, 'type'>): ConnectorScopeType {
  if (node.type === 'group' || node.type === 'subgroup') return 'group'
  return node.type
}

/**
 * A textarea's globs: one per line, each trimmed, blanks dropped, duplicates
 * collapsed in first-seen order. The order is the person's — two previews of
 * the same set stay the same request.
 */
export function parseGlobs(text: string): string[] {
  const seen = new Set<string>()
  const globs: string[] = []
  for (const line of text.split('\n')) {
    const glob = line.trim()
    if (glob === '' || seen.has(glob)) continue
    seen.add(glob)
    globs.push(glob)
  }
  return globs
}

/**
 * One stable string over the membership fields a preview answers for. Create is
 * gated on the preview's key equalling the form's, so any edit — a glob, a
 * checkbox, the kind — changes the key and disables the button again. Include
 * and exclude are sorted: the same set typed in another order is one preview.
 */
export function scopeMembershipKey(membership: ScopeMembership): string {
  return JSON.stringify([
    membership.kind,
    membership.scopeType,
    membership.externalId,
    membership.recursive,
    [...membership.include].sort(),
    [...membership.exclude].sort(),
    membership.includeArchived,
    membership.includeForks,
  ])
}

/** A stored scope's membership, so its own key can be compared with an edit's. */
export function scopeMembershipOf(
  scope: Pick<ConnectorScopeSummary, 'kind' | 'scopeType' | 'externalId' | 'recursive' | 'include' | 'exclude' | 'includeArchived' | 'includeForks'>,
): ScopeMembership {
  return {
    kind: scope.kind,
    scopeType: scope.scopeType,
    externalId: scope.externalId,
    recursive: scope.recursive,
    include: scope.include,
    exclude: scope.exclude,
    includeArchived: scope.includeArchived,
    includeForks: scope.includeForks,
  }
}

/** The preview facts the gate reads; `null` means nothing was answered yet. */
export interface ScopePreviewFacts {
  overCap: boolean
  error: string | null
}

/**
 * Whether **Create** (or **Save**) may run.
 *
 * A preview must have answered for exactly the current membership, with no
 * over-cap refusal and no upstream error; `matched === 0` is fine — an empty
 * namespace can gain repositories later. In edit mode a preview is required
 * only when the membership changed: `baseKey` is the loaded scope's own key,
 * and a schedule-only edit saves without one. `preview` is `null` until a
 * preview answers, which is why the create path can never enable on a stale
 * key left over from a previous render.
 */
export function canCreateScope(input: {
  projectId: string | null
  currentKey: string
  previewedKey: string | null
  /** Edit mode: the key the loaded scope was read with. */
  baseKey?: string | null
  preview: ScopePreviewFacts | null
}): boolean {
  if (!input.projectId) return false
  if (input.baseKey != null && input.currentKey === input.baseKey) return true
  if (input.previewedKey !== input.currentKey) return false
  if (input.preview === null) return false
  if (input.preview.overCap) return false
  return input.preview.error === null
}

/**
 * Whether a reconcile run is still moving — the card polls on this and disables
 * **Reconcile now** for it. A settled run (`succeeded`, `failed`) is terminal
 * even when `succeeded` carries per-repository errors.
 */
export function isScopeRunActive(run: { status: ConnectorScopeRunStatus } | null | undefined): boolean {
  return run?.status === 'queued' || run?.status === 'running'
}

/**
 * A scope's children that have never synced — what **Sync now** enqueues.
 *
 * `lastSyncedAt === null` is the only "never synced" the wire carries; a child
 * of another scope, or a hand-linked connector with the same null, is not this
 * scope's to sync, and an adopted child's own date excludes it. A paused child
 * is included on purpose: whether to run it is the server's call.
 */
export function neverSyncedChildren<T extends Pick<ConnectorSummary, 'scopeId' | 'lastSyncedAt'>>(
  connectors: readonly T[],
  scopeId: string,
): T[] {
  return connectors.filter((connector) => connector.scopeId === scopeId && connector.lastSyncedAt === null)
}

/**
 * The preview's first names and how many matched repositories they leave
 * unnamed. `more` counts against `matched`, not `resources`: the request is the
 * answer's `matched`, and a server that ever returns fewer rows must not hide
 * the difference.
 */
export function previewNames(preview: Pick<ConnectorScopePreviewResponse, 'matched' | 'resources'>): { names: string[]; more: number } {
  const names = preview.resources.slice(0, PREVIEW_NAMES).map((resource) => resource.label)
  return { names, more: Math.max(0, preview.matched - names.length) }
}

/**
 * A scope's stored pipeline template (#1736), or null when it carries none. The
 * API validated the document on write, so the stored record is the contract shape.
 */
export function scopeTemplateOf(scope: { pipeline: Record<string, unknown> | null }): ConnectorPipeline | null {
  return (scope.pipeline ?? null) as ConnectorPipeline | null
}

/**
 * The document the template editor opens with: the stored template, or the
 * legacy derivation a fresh codebase child runs, so a person starts from today's
 * pipeline rather than an empty form.
 */
export function scopeTemplateDraft(scope: { pipeline: Record<string, unknown> | null } | undefined): ConnectorPipeline {
  return (scope ? scopeTemplateOf(scope) : null) ?? pipelineFromConfig({})
}

/** A template's parsers and builders as `id@version` labels — the card's summary. */
export function templateEntries(pipeline: ConnectorPipeline): { parsers: string[]; builders: string[] } {
  const label = (selection: { id: string; version: number | string }) => `${selection.id}@${selection.version}`
  return {
    parsers: pipeline.parsers.map(label),
    builders: pipeline.builders.map(label),
  }
}

/**
 * A scope's children that chose their own pipeline — the ones **Apply to children
 * without an override** leaves alone. Counted before the call so the confirm can
 * say how many will be skipped.
 */
export function overriddenChildren<T extends Pick<ConnectorSummary, 'scopeId' | 'pipelineInherited'>>(
  connectors: readonly T[],
  scopeId: string,
): T[] {
  return connectors.filter((connector) => connector.scopeId === scopeId && !connector.pipelineInherited)
}
