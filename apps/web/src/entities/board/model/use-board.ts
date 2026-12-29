import { computed, ref, watch, type ComputedRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuery } from '@tanstack/vue-query'
import type { BoardTaskInfo } from '@knowledge/contracts'
import { usePermission } from '@/stores/permissions'
import { api, apiQueryOptions, isApiRequestError } from '@/shared/api/queries'
import { errorMessage } from '@/shared/api/errors'

export function useBoard(projectId: ComputedRef<string>) {
  const { t } = useI18n()
  const editable = usePermission('project:edit', projectId)
  const { data, error, refetch, isFetching } = useQuery(computed(() => ({
    ...apiQueryOptions('/v1/projects/{id}/board', { path: { id: projectId.value } }),
    enabled: !!projectId.value, staleTime: 0,
  })))
  // Keep an open draft on transient failures, but never render cached data after an access refusal.
  const board = computed(() => {
    const e = error.value
    if (!e || (isApiRequestError(e) && (e.status === 0 || e.status >= 500 || [408, 429].includes(e.status)))) return data.value
    return undefined
  })
  const tasks = computed(() => board.value?.tasks ?? [])
  const byId = computed(() => new Map(tasks.value.map(x => [x.id, x])))
  const busy = ref(false)
  const failure = ref('')
  watch(projectId, () => { failure.value = '' })
  function blocked(task: BoardTaskInfo) {
    return task.blockedBy.some(id => byId.value.get(id)?.status !== 'done')
  }
  async function save(task: BoardTaskInfo, children: string[] = [], unlinkDocumentIds: string[] = []) {
    if (busy.value || !editable.value || !projectId.value) return false
    const id = projectId.value
    const { id: taskId, version, ...fields } = task
    busy.value = true
    failure.value = ''
    try {
      if (taskId) await api.put('/v1/projects/{id}/board/{taskId}', { path: { id, taskId }, body: { ...fields, version, children, unlinkDocumentIds } })
      else await api.post('/v1/projects/{id}/board', { path: { id }, body: { ...fields, children } })
      return projectId.value === id
    } catch (e) {
      if (projectId.value === id) failure.value = errorMessage(e, t)
      return false
    } finally {
      if (projectId.value === id) await refetch()
      busy.value = false
    }
  }
  return { editable, board, error, refetch, isFetching, tasks, byId, busy, failure, blocked, save }
}
