import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import { useQuery } from '@tanstack/vue-query'
import type { BoardTaskInfo } from '@knowledge/contracts'
import { useAuthStore } from '@/stores/auth'
import { useProjectsStore } from '@/stores/projects'
import { canKeepBoard, useBoard, writeTask } from '@/entities/board'
import { useRouteScope } from '@/shared/route-scope'
import { apiQueryOptions } from '@/shared/api/queries'
import { errorMessage } from '@/shared/api/errors'

export function useBoardPage() {
  const scope = useRouteScope()
  const route = useRoute()
  const router = useRouter()
  const roster = useProjectsStore()
  const { t } = useI18n()
  const key = `kn_board_project:${scope.workspaceId}:${useAuthStore().me?.userId}`
  const saved = ref('')
  const ready = ref(false)
  const workspace = computed(() => !scope.projectId)
  function remember(id: string) {
    saved.value = id
    try {
      if (id) localStorage.setItem(key, id)
      else localStorage.removeItem(key)
    } catch { /* The in-memory selection still works without storage. */ }
  }
  onMounted(() => {
    try {
      const id = localStorage.getItem(key)
      if (id && roster.items.some(p => p.projectId === id && p.workspaceId === scope.workspaceId)) saved.value = id
      else if (id) remember('')
    } catch { /* Storage can be unavailable. */ }
    ready.value = true
  })
  // Project bookmarks and document actions take precedence over the user's workspace default.
  const filter = computed(() => scope.projectId ?? saved.value)
  function selectProject(id: string) {
    remember(id)
    if (!workspace.value) void router.push('/projects/board')
  }
  const query = useQuery(computed(() => ({
    ...apiQueryOptions('/v1/workspaces/{id}/board', {
      path: { id: scope.workspaceId }, query: { projectId: saved.value || undefined },
    }),
    enabled: ready.value && workspace.value, staleTime: 0,
  })))
  const summary = computed(() => canKeepBoard(query.error.value) ? query.data.value : undefined)
  watch(summary, data => {
    if (data && saved.value && !data.projects.some(p => p.id === saved.value)) remember('')
  })
  const projectOptions = computed(() => {
    if (workspace.value) return summary.value?.projects.map(p => ({ value: p.id, label: p.name })) ?? []
    return roster.items.map(p => ({ value: p.projectId, label: p.name }))
  })
  const projectById = computed(() => new Map(summary.value?.projects.map(p => [p.id, p])))
  const owners = computed(() => new Map(summary.value?.tasks.map(task => [task.id, task.projectId])))
  const projectId = computed(() => {
    if (scope.projectId) return scope.projectId
    if (route.query.task) return owners.value.get(Number(route.query.task)) ?? ''
    if (route.query.new) return projectById.value.get(filter.value || String(route.query.owner ?? ''))?.id ?? ''
    return ''
  })
  // Only the open task needs the project's document picker, full relations and edit grant.
  const detail = useBoard(projectId)
  const board = computed(() => workspace.value ? summary.value : detail.board.value)
  const tasks = computed<BoardTaskInfo[]>(() => board.value?.tasks ?? [])
  const byId = computed(() => new Map(tasks.value.map(x => [x.id, x])))
  const blocked = (task: BoardTaskInfo) => task.blockedBy.some(id => byId.value.get(id)?.status !== 'done')
  const error = computed(() => query.error.value && workspace.value ? query.error.value : detail.error.value)
  const isFetching = computed(() => (workspace.value && query.isFetching.value) || detail.isFetching.value)
  async function refetch() {
    await Promise.all([workspace.value && query.refetch(), projectId.value && detail.refetch()])
  }
  function owner(task: BoardTaskInfo) {
    return projectById.value.get(owners.value.get(task.id) ?? '')
  }
  function projectName(task: BoardTaskInfo) {
    return workspace.value ? owner(task)?.name : roster.activeName ?? undefined
  }
  function canMove(task: BoardTaskInfo) {
    return workspace.value ? !!owner(task)?.editable : detail.editable.value
  }
  const writable = computed(() => summary.value?.projects.filter(p => p.editable && (!filter.value || p.id === filter.value)) ?? [])
  const editable = computed(() => workspace.value ? writable.value.length > 0 : detail.editable.value)
  const moving = ref(false)
  const busy = computed(() => moving.value || detail.busy.value)
  async function move(task: BoardTaskInfo) {
    if (!canMove(task) || busy.value) return
    if (!workspace.value) return detail.save({ ...task, documentIds: [] })
    const id = owners.value.get(task.id)!
    moving.value = true
    detail.failure.value = ''
    try {
      // Document edits are deltas. A move must never resend source links.
      await writeTask(id, { ...task, documentIds: [] })
    } catch (e) {
      detail.failure.value = errorMessage(e, t)
    } finally {
      await query.refetch()
      moving.value = false
    }
  }
  return {
    workspace, filter, selectProject, projectOptions, writable, projectName, canMove, move, projectId, detailBoard: detail.board,
    detailEditable: detail.editable, editable, board, error, refetch, isFetching, tasks, byId, busy, failure: detail.failure, blocked, save: detail.save,
  }
}
