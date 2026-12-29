import { computed, ref, watch, type ComputedRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuery, useQueryClient } from '@tanstack/vue-query'
import type { BoardTaskInfo } from '@knowledge/contracts'
import { usePermission } from '@/stores/permissions'
import { api, apiQueryOptions, isApiRequestError } from '@/shared/api/queries'
import { errorMessage } from '@/shared/api/errors'

export function canKeepBoard(error: unknown) {
  return !error || (isApiRequestError(error) && (error.status === 0 || error.status >= 500 || [408, 429].includes(error.status)))
}

export async function writeTask(id: string, task: BoardTaskInfo & { projectId?: string }, children: string[] = [], unlinkDocumentIds: string[] = []) {
  const { id: taskId, version, projectId: _projectId, ...fields } = task
  if (taskId) await api.put('/v1/projects/{id}/board/{taskId}', { path: { id, taskId }, body: { ...fields, version, children, unlinkDocumentIds } })
  else await api.post('/v1/projects/{id}/board', { path: { id }, body: { ...fields, children } })
}

export function useBoard(projectId: ComputedRef<string>) {
  const { t } = useI18n()
  const client = useQueryClient()
  const editable = usePermission('project:edit', projectId)
  const { data, error, refetch, isFetching } = useQuery(computed(() => ({
    ...apiQueryOptions('/v1/projects/{id}/board', { path: { id: projectId.value } }),
    enabled: !!projectId.value, staleTime: 0,
  })))
  // Keep an open draft on transient failures, but never render cached data after an access refusal.
  const board = computed(() => {
    if (canKeepBoard(error.value)) return data.value
    return undefined
  })
  const tasks = computed(() => board.value?.tasks ?? [])
  const byId = computed(() => new Map(tasks.value.map(x => [x.id, x])))
  const busy = ref(false)
  const failure = ref('')
  watch(projectId, () => { failure.value = '' })
  async function save(task: BoardTaskInfo, children: string[] = [], unlinkDocumentIds: string[] = []) {
    if (busy.value || !editable.value || !projectId.value) return false
    const id = projectId.value
    busy.value = true
    failure.value = ''
    try {
      await writeTask(id, task, children, unlinkDocumentIds)
      return projectId.value === id
    } catch (e) {
      if (projectId.value === id) failure.value = errorMessage(e, t)
      return false
    } finally {
      // Refresh active views together and keep the submit button locked until both settle.
      await Promise.all([
        projectId.value === id && refetch(),
        client.invalidateQueries({ queryKey: ['/v1/workspaces/{id}/board'] }),
      ])
      busy.value = false
    }
  }
  return { editable, board, error, refetch, isFetching, tasks, byId, busy, failure, save }
}
