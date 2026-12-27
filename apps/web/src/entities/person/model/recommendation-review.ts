import { reactive } from 'vue'
import type { QueryClient } from '@tanstack/vue-query'
import {
  evaluateQuestionnaire, isCapabilityId,
  type CapabilityAvailabilityResponse, type CapabilityId, type PersonalizationAnswer,
} from '@knowledge/contracts'
import { recommendationsV1 } from '@knowledge/contracts/onboarding/recommendations'
import { projectStarts, suggestStart } from '@/entities/project'
import { api, fetchApi } from '@/shared/api/queries'
import { getThemePreference } from '@/shared/utils/theme'
import type { Attempt } from './questionnaire'

export type ReviewContext = { workspaceId: string; workspaceSlug: string } | { workspaceId?: never; workspaceSlug?: never }

// The personal attempt is independent of the target workspace. Never infer a
// workspace from the first membership, a persisted selection or the demo ID.
export async function readReview(client: QueryClient, { workspaceId }: ReviewContext, attempt: Attempt) {
  const path = { attemptId: attempt.id }
  const [current, access, profile] = await Promise.all([
    api.get('/v1/me/personalization/attempts/{attemptId}', { path }),
    reviewAccess(client, workspaceId),
    api.get('/v1/me/personalization/answers'),
  ])
  if (current.id !== attempt.id || current.revision !== attempt.revision || current.state !== 'ready-for-review') {
    throw new Error('Stale questionnaire')
  }
  const { availability } = access
  if (availability.workspaceId !== (workspaceId ?? null) || availability.projectId !== null) {
    throw new Error('Unexpected review context')
  }
  const interests = [...profile.answers, ...access.overrides].filter(item => item.key.startsWith('interests.'))
  const style = profile.answers.find(item => item.key === 'preferredMethodology')?.value
  const preferred = typeof style === 'string' ? style : undefined
  return { ...access, theme: getThemePreference(), preferred, interests, profileRevision: profile.revision }
}

async function reviewAccess(client: QueryClient, workspaceId?: string) {
  if (!workspaceId) {
    const availability = await api.get('/v1/me/personalization/capabilities')
    const allowed = availability.capabilities.some(row => row.reason === 'workspace' && row.actions.includes('create-workspace'))
    return { availability, allowed, choices: [], overrides: [], overrideRevision: null }
  }
  const query = { workspaceId }
  const [availability, grants, local] = await Promise.all([
    api.get('/v1/me/personalization/workspaces/{id}/capabilities', { path: { id: workspaceId } }),
    fetchApi(client, '/v1/me/permissions', { query }, { fresh: true }),
    api.get('/v1/me/personalization/workspaces/{id}/answers', { path: { id: workspaceId } }),
  ])
  if (!grants['workspace:view'] || local.workspaceId !== workspaceId) throw new Error('Workspace access changed')
  const allowed = grants['workspace:contribute'] === true
  const entries = allowed ? (await api.get('/v1/blueprints', { query })).blueprints : []
  const choices = allowed ? projectStarts(availability.capabilities, entries, grants['workspace:admin']) : []
  return { availability, allowed: choices.length > 0, choices, overrides: local.answers, overrideRevision: local.revision }
}

export type ReviewAccess = Awaited<ReturnType<typeof readReview>>

export function reviewEdits() {
  return reactive({
    tools: {} as Partial<Record<CapabilityId, string>>,
    display: {} as Record<string, string>,
    connections: {} as Partial<Record<CapabilityId, boolean>>,
    name: '', skip: false, start: undefined as string | undefined,
  })
}
export type ReviewEdits = ReturnType<typeof reviewEdits>

// Preserve review edits across regeneration except when the person has
// explicitly replaced the underlying answer since the previous preview.
export function reconcileEdits(edits: ReviewEdits, before: Attempt, after: Attempt) {
  for (const q of after.form.questions) {
    if (JSON.stringify(before.draft[q.id]) === JSON.stringify(after.draft[q.id])) continue
    if (q.key === 'preferredMethodology') edits.start = undefined
    if (q.key === 'ecosystem') {
      const previous = before.draft[q.id]
      const current = after.draft[q.id]
      for (const [source, id] of Object.entries(integrations)) {
        const wasSelected = Array.isArray(previous) && previous.includes(source)
        const selected = Array.isArray(current) && current.includes(source)
        if (wasSelected !== selected) delete edits.connections[id]
      }
    }
    if (q.type === 'select') delete edits.display[q.key]
    if (q.type !== 'choice') continue
    const id = q.key.slice('interests.'.length)
    if (!isCapabilityId(id)) continue
    delete edits.tools[id]
    delete edits.connections[id]
  }
}

const integrations = {
  clients: 'connected-clients', repositories: 'repository-import', web: 'web-sources',
} as const

function toolsForReview(answers: PersonalizationAnswer[], access: ReviewAccess, edits: ReviewEdits) {
  const values = new Map<string, string | string[]>()
  for (const { key, value } of access.interests) values.set(key, value)
  for (const { key, value } of answers) values.set(key, value)
  for (const [id, choice] of Object.entries(edits.tools)) {
    if (choice) values.set('interests.' + id, choice === 'omit' ? 'not-relevant' : choice)
  }
  return values
}

function rank(availability: CapabilityAvailabilityResponse, values: Map<string, string | string[]>) {
  return recommendationsV1(availability, Array.from(values, ([key, value]) => ({ key, value })))
}

export function reviewPlan(attempt: Attempt, access: ReviewAccess, edits: ReviewEdits) {
  const result = evaluateQuestionnaire(attempt.form, attempt.draft, attempt)
  if (!result.ok) throw new Error('Invalid review')
  const questions = attempt.form.questions.filter(q => result.active.includes(q.id))
  const answer = (key: string) => {
    const question = questions.find(q => q.key === key)
    return question && attempt.draft[question.id]
  }
  const ecosystem = answer('ecosystem')
  const values = toolsForReview(result.answers, access, edits)
  const { availability, choices } = access
  const style = answer('preferredMethodology')
  const preferred = typeof style === 'string' ? style : access.preferred
  if (preferred) values.set('preferredMethodology', preferred)
  const initial = rank(availability, values)
  const suggestion = suggestStart(choices, undefined, availability.capabilities, initial, preferred)
  const key = edits.start ?? suggestion.choice?.key
  const start = choices.find(choice => choice.key === key)
  // A manual methodology change must also refresh reasons and conflicts.
  if (edits.start !== undefined) values.set('preferredMethodology', edits.start)
  const advice = edits.start === undefined ? initial : rank(availability, values)
  const tools = toolRows(availability, values, advice, edits)
  // Owning a tool is neither an interest nor consent. Keep ecosystem-only
  // candidates out of the personal navigation ranking.
  const connections = Object.entries(integrations).flatMap(([source, id]) => {
    const tool = tools.find(row => row.id === id)
    const row = availability.capabilities.find(item => item.capabilityId === id)
    if (!row || row.hidden || tool?.suppressed) return []
    if (!tool && !(Array.isArray(ecosystem) && ecosystem.includes(source))) return []
    const ready = row.status === 'enabled' && row.actions.includes('setup')
    return [{ id, row, tool, ready }]
  })
  const display = questions.flatMap(q => {
    if (q.type !== 'select' || !['theme', 'density', 'guidance'].includes(q.key)) return []
    const value = attempt.draft[q.id]
    if (typeof value !== 'string') return []
    const manual = q.key === 'theme' && access.theme !== 'system' && access.theme !== value
    return [{ q, value, manual, choice: edits.display[q.key] ?? (manual ? 'omit' : value) }]
  })
  // A saved methodology can fall back to Freeform or Blank. Only the
  // project actually included in the preview can have project conflicts.
  const conflicts = advice.conflicts.filter(conflict => conflict.kind === 'optional')
    .filter(conflict => !edits.skip && conflict.methodology === start?.key)
  return { tools, connections, display, conflicts, start, suggestion }
}

function toolRows(
  availability: CapabilityAvailabilityResponse, values: Map<string, string | string[]>,
  advice: ReturnType<typeof rank>, edits: ReviewEdits,
) {
  const ids = new Set(advice.suggestions.map(item => item.capabilityId))
  for (const key of values.keys()) {
    if (!key.startsWith('interests.')) continue
    const id = key.slice('interests.'.length)
    if (isCapabilityId(id)) ids.add(id)
  }
  for (const conflict of advice.conflicts) if (conflict.kind === 'optional') ids.add(conflict.omitted)
  return Array.from(ids, id => {
    const row = availability.capabilities.find(item => item.capabilityId === id)
    const reason = advice.suggestions.find(item => item.capabilityId === id)?.reason
    const dependency = advice.conflicts.find(item => item.kind === 'dependency' && item.capabilityId === id)
    const interest = values.get('interests.' + id)
    const choice = edits.tools[id] ?? (typeof interest === 'string' ? interest : 'interested')
    const suppressed = !row || row.hidden || ['omit', 'later', 'not-relevant'].includes(choice)
    return {
      id, availability: row, reason, choice, suppressed,
      requires: dependency?.kind === 'dependency' ? dependency.requires : undefined,
      ready: !suppressed && !!reason && !dependency,
    }
  })
}
