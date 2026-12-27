import {
  isMethodology, type BlueprintEntry, type CapabilityAvailability, type CapabilityId,
  type OnboardingRecommendationsResponse,
} from '@knowledge/contracts'

export type ProjectStart =
  | { kind: 'blueprint'; key: string; entry: BlueprintEntry }
  | { kind: 'freeform' | 'import' | 'blank'; key: string }

export type WorkingStyle = 'discovery' | 'construction' | 'custom' | 'freeform' | 'import'

/** A new project has no projectId yet. The server offers create-project for
 * project-scoped tools and setup for the workspace's blueprint catalogue. */
export function projectStarts(
  capabilities: CapabilityAvailability[],
  entries: BlueprintEntry[],
  admin: boolean,
  blocked: CapabilityAvailability[] = [],
): ProjectStart[] {
  // The two reads can straddle a permission change. Neither can override a
  // refusal by the other. A missing project can itself be the offered action.
  function offered(id: CapabilityId, action: 'create-project' | 'setup') {
    const current = capabilities.find(c => c.capabilityId === id)
    const constraint = blocked.find(c => c.capabilityId === id)
    if (!current?.actions.includes(action) || (constraint && !constraint.actions.includes(action))) return false
    if (action === 'setup') return current.status === 'enabled'
    return current.status === 'missing-prerequisite' && current.reason === 'project'
  }

  const choices: ProjectStart[] = []
  if (offered('project-blueprints', 'setup')) {
    for (const entry of entries) {
      // Blank always uses plain project creation, even if a workspace overrides the built-in.
      if (!entry.enabled || entry.key === 'blank') continue
      // project-scaffold-admin: a linked methodology doesn't copy trusted prompt text.
      if (!admin && entry.blueprint.conventions?.styleguide && !isMethodology(entry.blueprint)) continue
      choices.push({ kind: 'blueprint', key: entry.key, entry })
    }
  }
  if (offered('page-writing', 'create-project')) choices.push({ kind: 'freeform', key: 'freeform' })
  if (offered('file-import', 'create-project')) choices.push({ kind: 'import', key: 'import' })
  if (choices.length) choices.push({ kind: 'blank', key: 'blank' })
  return choices
}

function capabilityFor(start: ProjectStart): CapabilityId | undefined {
  if (start.kind === 'blueprint') return 'project-blueprints'
  if (start.kind === 'import') return 'file-import'
  if (start.kind === 'freeform') return 'page-writing'
}

/** Hiding a tool suppresses suggestions, never access to an explicit alternative.
 * Only match saved preferences by stable key, never by translated display text. */
export function suggestStart(
  choices: ProjectStart[],
  style: WorkingStyle | undefined,
  capabilities: CapabilityAvailability[],
  advice: OnboardingRecommendationsResponse,
  preferred?: string,
) {
  const suppressed = new Set([...advice.deferred, ...advice.rejected])
  for (const row of capabilities) if (row.hidden) suppressed.add(row.capabilityId)
  const eligible = choices.filter(choice => {
    const id = capabilityFor(choice)
    return !id || !suppressed.has(id)
  })
  const preset = advice.suggestions.find(item => item.reason.source === 'methodology')?.reason
  const saved = preferred?.trim().toLowerCase() || (preset?.source === 'methodology' && preset.methodology)
  const wanted = style ?? saved
  const match = wanted === 'custom'
    ? eligible.find(c => c.kind === 'blueprint' && !c.entry.builtIn)
    : eligible.find(c => c.key === wanted)
  if (match) return { choice: match, reason: style ?? 'saved' }
  const choice = eligible.find(c => c.kind === 'freeform') ?? eligible.find(c => c.kind === 'blank')
  return { choice, reason: wanted ? 'unavailable' : 'default' }
}
