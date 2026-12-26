import { computed, ref, shallowRef } from 'vue'
import { api, isApiRequestError } from '@/shared/api/queries'
import { differences, projection, type Attempt, type Draft } from './questionnaire'

export type Context = { workspaceId: string; projectId?: string }

const personal = '/v1/me/personalization/attempts'
const workspace = '/v1/me/personalization/workspaces/{id}/attempts'

export function openAttempt(context?: Context): Promise<Attempt> {
  if (!context) return api.post(personal, { body: {} })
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
  return ['not-started', 'in-progress', 'needs-attention', 'ready-for-review'].includes(attempt.state)
}

export function useQuestionnaire(initial: Attempt, finish: (attempt: Attempt) => void) {
  // Immutable snapshots: a response acknowledges just the edits it sent.
  // Keystrokes and navigation during the request belong to the next revision.
  let saved = initial
  const local = shallowRef(initial)
  const latest = shallowRef<Attempt>()
  const saving = ref(false)
  const failed = ref(false)
  const closed = ref(!editable(initial))
  const finished = ref(false)
  const action = ref<Action>('save')
  const view = computed(() => projection(local.value))

  async function compare() {
    const remote = await request(saved)
    if (!editable(remote)) closed.value = true
    else latest.value = remote
    action.value = 'save'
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
          await compare()
          return
        }
        if (sent !== 'save') {
          closed.value = true
          finished.value = true
          finish(saved)
          return
        }
        // Workspace availability can change independently of the revision.
        const pending = snapshot !== local.value
        const current = { ...local.value, state: saved.state, unavailable: saved.unavailable }
        if (!projection(current).active.some(q => q.id === current.cursor)) current.cursor = null
        local.value = current
        if (!pending) return
      } while (true)
    } catch (error) {
      if (isApiRequestError(error) && [403, 404].includes(error.status)) closed.value = true
      else failed.value = true
    } finally {
      saving.value = false
    }
  }

  function save(patch: Partial<Pick<Attempt, 'depth' | 'draft' | 'cursor'>>, next: Action = 'save') {
    local.value = { ...local.value, ...patch }
    action.value = next
    void flush()
  }

  function retry() {
    failed.value = false
    void flush()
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

  return { local, latest, view, saving, failed, closed, finished, action, save, retry, resolve }
}
