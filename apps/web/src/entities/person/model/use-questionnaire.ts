import { computed, ref, shallowRef } from 'vue'
import { api, isApiRequestError } from '@/shared/api/queries'
import { differences, projection, type Attempt, type Draft } from './questionnaire'

export type Context = { workspaceId: string; projectId?: string }

const personal = '/v1/me/personalization/attempts'
const workspace = '/v1/me/personalization/workspaces/{id}/attempts'

export function openAttempt(context?: Context, resumeResults = false, expectedUserId?: string): Promise<Attempt> {
  if (!context) return api.post(personal, { body: { expectedUserId }, query: { resumeResults: resumeResults || undefined } })
  return api.post(workspace, { path: { id: context.workspaceId }, query: { projectId: context.projectId }, body: {} })
}

type Action = 'save' | 'review' | 'skip'

function request(saved: Attempt, local?: Attempt, action: Action = 'save'): Promise<Attempt> {
  const { id: attemptId, workspaceId, projectId, revision } = saved
  const scoped = workspaceId && { path: { id: workspaceId, attemptId }, query: { projectId: projectId ?? undefined } }
  if (!local) {
    if (scoped) return api.get(`${workspace}/{attemptId}`, scoped)
    return api.get(`${personal}/{attemptId}`, { path: { attemptId } })
  }
  const body = {
    revision, action, changes: differences(saved, local),
    depth: action === 'skip' ? 'explore' as const : local.depth,
    cursor: action === 'save' ? local.cursor : null,
  }
  if (scoped) return api.patch(`${workspace}/{attemptId}`, { ...scoped, body })
  return api.patch(`${personal}/{attemptId}`, { path: { attemptId }, body })
}

function editable(attempt: Attempt) {
  return !attempt.hasActions && ['not-started', 'in-progress', 'needs-attention', 'ready-for-review'].includes(attempt.state)
}

export type QuestionnaireSession = ReturnType<typeof useQuestionnaire>

export function useQuestionnaire(initial: Attempt) {
  // Immutable snapshots: a response acknowledges just the edits it sent.
  // Keystrokes and navigation during the request belong to the next revision.
  let saved = initial
  const local = shallowRef(initial)
  const latest = shallowRef<Attempt>()
  const saving = ref(false)
  const failed = ref(false)
  const confirming = ref(false)
  const closed = ref(!editable(initial))
  const finished = shallowRef<Attempt | undefined>(initial.hasActions ? initial : undefined)
  let inFlight: Promise<void> | undefined
  const action = ref<Action>('save')
  const view = computed(() => projection(local.value))

  function close(result?: Attempt) {
    closed.value = true
    latest.value = undefined
    failed.value = false
    finished.value = result
  }

  function reconcile(remote: Attempt, sent: Action) {
    // The server may have committed a terminal action before its reply was
    // lost. Only acknowledge the requested result, never a different review.
    if (sent === 'skip' && remote.state === 'skipped' && remote.depth === 'explore') {
      close(remote)
    } else if (sent === 'review' && remote.state === 'ready-for-review' && !remote.missing.length
      && remote.depth === local.value.depth && !Object.keys(differences(remote, local.value)).length) {
      close(remote)
    } else if (!editable(remote)) close()
    else latest.value = remote
    failed.value = false
    action.value = 'save'
  }

  // Returning to a workspace must recheck ownership and access before any
  // suspended answers are displayed. Never recreate a deleted attempt.
  let read = 0
  async function resume() {
    const current = ++read
    await inFlight
    let remote: Attempt
    try {
      remote = await request(saved)
    } catch (error) {
      if (current !== read) return
      if (isApiRequestError(error) && [403, 404].includes(error.status)) return close()
      throw error
    }
    if (current !== read) return
    if (finished.value && remote.revision === finished.value.revision) return
    finished.value = undefined
    closed.value = !editable(remote)
    if (remote.revision !== saved.revision || !editable(remote)) {
      reconcile(remote, action.value)
    } else if (!failed.value && !latest.value) {
      saved = remote
      local.value = remote
    } else {
      local.value = { ...local.value, unavailable: remote.unavailable }
    }
  }

  async function flush() {
    if (saving.value || latest.value || closed.value || failed.value) return
    saving.value = true
    try {
      do {
        const snapshot = local.value
        const sent = action.value
        try {
          saved = await request(saved, snapshot, sent)
        } catch (error) {
          // A policy change can also make a previously valid review incomplete.
          if (!isApiRequestError(error) || ![400, 409].includes(error.status)) throw error
          reconcile(await request(saved), sent)
          return
        }
        if (sent !== 'save') {
          close(saved)
          return
        }
        // Workspace availability can change independently of the revision.
        const pending = snapshot !== local.value
        const current = { ...local.value, revision: saved.revision, state: saved.state, unavailable: saved.unavailable }
        if (!projection(current).active.some(q => q.id === current.cursor)) current.cursor = null
        local.value = current
        if (!pending) return
      } while (true)
    } catch (error) {
      if (isApiRequestError(error) && [403, 404].includes(error.status)) close()
      else failed.value = true
    } finally {
      saving.value = false
    }
  }

  function save(patch: Partial<Pick<Attempt, 'depth' | 'draft' | 'cursor'>>, next: Action = 'save') {
    local.value = { ...local.value, ...patch }
    action.value = next
    if (!saving.value) inFlight = flush()
  }

  // A conflict might only concern provider settings. Compare a newer draft
  // without replacing local edits made while the AI request was in flight.
  async function compareDraft() {
    const snapshot = local.value
    if (saving.value || failed.value || closed.value || latest.value) return
    const remote = await request(saved)
    if (snapshot === local.value && !closed.value && remote.revision !== saved.revision) reconcile(remote, 'save')
  }

  // Confirmation is itself a revision-checked draft save. Serialize it with
  // autosave and use the returned revision for the next ordinary manual edit.
  async function confirmSuggestion(request: () => Promise<Attempt>) {
    if (saving.value || failed.value || closed.value || latest.value) throw new Error('Draft not ready')
    confirming.value = saving.value = true
    try {
      const result = await request()
      if (result.id !== saved.id || result.workspaceId !== saved.workspaceId || result.projectId !== saved.projectId) {
        throw new Error('Unexpected draft')
      }
      local.value = saved = result
    } finally {
      confirming.value = saving.value = false
    }
  }

  function editReview() {
    if (finished.value?.state !== 'ready-for-review') return
    saved = finished.value
    local.value = saved
    finished.value = undefined
    action.value = 'save'
    closed.value = false
  }

  function retry() {
    failed.value = false
    if (!saving.value) inFlight = flush()
  }

  function resolve(draft: Draft, depth: Attempt['depth']) {
    if (!latest.value) return
    saved = latest.value
    latest.value = undefined
    local.value = { ...saved, draft, depth }
    // Keeping the server version needs no write and preserves its review state.
    if (depth === saved.depth && !Object.keys(differences(saved, local.value)).length) return
    save({ cursor: view.value.sections[0]?.[0]?.id ?? null })
  }

  return { local, latest, view, saving, failed, closed, finished, action, save, retry, resolve, resume, editReview, confirming, confirmSuggestion, compareDraft }
}
