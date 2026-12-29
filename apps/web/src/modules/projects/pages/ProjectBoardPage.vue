<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import { Badge } from '@knowledge/ui/badge'
import {
  Ban, Bug, CheckCircle2, Circle, CircleDashed, CircleDot, CircleEllipsis, FileText,
  GitBranch, Layers, ListChecks, Pin, Plus, RefreshCw, Search, SquareCheck, X,
} from 'lucide-vue-next'
import { BOARD_STATUSES, type BoardStatus, type BoardTaskInfo } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { Input } from '@knowledge/ui/input'
import { Skeleton } from '@knowledge/ui/skeleton'
import { useRouteScope } from '@/shared/route-scope'
import { BoardSelect, TaskSheet, newTask, useBoard } from '@/entities/board'
import { errorMessage } from '@/shared/api/errors'
const route = useRoute()
const router = useRouter()
const scope = useRouteScope()
const { t } = useI18n()
const projectId = computed(() => scope.projectId!)
const { editable, board, error, refetch, isFetching, tasks, byId, busy, failure, blocked, save } = useBoard(projectId)
const icons = { backlog: CircleDashed, ready: Circle, 'in-progress': CircleDot, review: CircleEllipsis, done: CheckCircle2 }
const kinds = { task: SquareCheck, bug: Bug, epic: Layers }
const releases = computed(() => new Map(board.value?.releases.map(x => [x.id, x.name])))
const children = computed(() => {
  const index = new Map<number, BoardTaskInfo[]>()
  for (const task of tasks.value) {
    if (!task.parentId) continue
    const list = index.get(task.parentId) ?? []
    list.push(task)
    index.set(task.parentId, list)
  }
  return index
})
const search = ref('')
const area = ref('')
const tag = ref('')
const release = ref('')
const epic = ref(0)
const blockers = ref(false)
const areas = computed(() => [...new Set(tasks.value.map(x => x.area).filter(Boolean))].sort())
const tags = computed(() => [...new Set(tasks.value.flatMap(x => x.tags))].sort())
const epics = computed(() => tasks.value.filter(x => x.kind === 'epic'))
const document = computed(() => board.value?.documents.find(x => x.id === route.query.document))
const filtered = computed(() => !!(search.value || area.value || tag.value || release.value || epic.value || blockers.value || route.query.document))
function reset() {
  search.value = area.value = tag.value = release.value = ''
  epic.value = 0
  blockers.value = false
  if (route.query.document) void router.replace({ query: {} })
}
function inEpic(task: BoardTaskInfo) {
  let current: BoardTaskInfo | undefined = task
  while (current) {
    if (current.id === epic.value) return true
    current = byId.value.get(current.parentId ?? 0)
  }
  return false
}
const visible = computed(() => {
  const q = search.value.trim().toLowerCase()
  return tasks.value.filter(task =>
    (!area.value || task.area === area.value) && (!release.value || task.releaseId === release.value)
    && (!tag.value || task.tags.includes(tag.value)) && (!blockers.value || blocked(task))
    && (!epic.value || inEpic(task)) && (!route.query.document || task.documentIds.includes(document.value?.id ?? ''))
    && (!q || [task.title, task.description, '#' + task.id, ...task.tags].join(' ').toLowerCase().includes(q)),
  )
})
const lanes = computed(() => BOARD_STATUSES.map(status => ({
  status, tasks: visible.value.filter(task => task.status === status),
})))
const source = computed(() => board.value?.documents.find(x => x.id === route.query.from))
const current = computed(() => {
  if (route.query.task) return byId.value.get(Number(route.query.task))
  if (!editable.value) return
  if (source.value) return newTask('backlog', source.value)
  const status = BOARD_STATUSES.find(s => s === route.query.new)
  if (!status) return
  const draft = newTask(status, document.value)
  draft.area = area.value
  draft.releaseId = release.value || null
  draft.tags = tag.value ? [tag.value] : []
  draft.parentId = epic.value || null
  return draft
})
function open(query: { task: number } | { new: BoardStatus } | Record<string, never>) {
  void router.replace({ query: { document: route.query.document, ...query } })
}
const dragging = ref<BoardTaskInfo>()
const over = ref<BoardStatus>()
watch(projectId, () => {
  reset()
  endDrag()
  failure.value = ''
})
function startDrag(event: DragEvent, task: BoardTaskInfo) {
  if (!editable.value || busy.value) return event.preventDefault()
  dragging.value = task
  event.dataTransfer?.setData('text/plain', '#' + task.id)
}
function endDrag() {
  dragging.value = undefined
  over.value = undefined
}
function drop(status: BoardStatus) {
  const task = dragging.value
  endDrag()
  if (task && task.status !== status) void save({ ...task, status })
}
watch(() => route.fullPath, () => { failure.value = '' })
</script>

<template>
  <div class="flex h-full min-h-0 flex-col gap-4 p-4 lg:px-7 lg:pt-6">
    <header class="flex flex-wrap items-center gap-2">
      <h1 class="font-display text-2xl font-semibold tracking-tight">{{ t('board.title') }}</h1>
      <span v-if="board" class="mr-auto text-sm tabular-nums text-muted-foreground"><template v-if="filtered">{{ visible.length }} / </template>{{ tasks.length }}</span>
      <Button variant="ghost" size="icon-sm" :aria-label="t('board.refresh')" :disabled="isFetching" @click="refetch()">
        <RefreshCw class="size-4" :class="{ 'motion-safe:animate-spin': isFetching }" />
      </Button>
      <Button v-if="editable && board" size="sm" @click="open({ new: 'backlog' })"><Plus />{{ t('board.add') }}</Button>
    </header>
    <p v-if="error || (failure && !current)" role="alert" class="text-sm text-destructive">
      {{ error ? errorMessage(error, t) : failure }}
      <Button v-if="error" variant="outline" size="sm" @click="refetch()">{{ t('common.retry') }}</Button>
    </p>
    <Skeleton v-if="!board && !error" class="h-60" />
    <template v-if="board">
      <div class="flex max-h-[30%] shrink-0 flex-wrap items-center gap-2 overflow-y-auto text-sm">
        <label class="relative min-w-40 flex-1 sm:max-w-72">
          <Search class="absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
          <Input v-model="search" type="search" class="bg-card pl-8" :aria-label="t('board.search')" :placeholder="t('board.search')" />
        </label>
        <BoardSelect
          v-if="epics.length" v-model="epic" compact :label="t('board.epics')"
          :options="[{ value: 0, label: t('board.epics') }, ...epics.map(x => ({ value: x.id, label: x.title }))]"
        />
        <BoardSelect
          v-if="areas.length" v-model="area" compact :label="t('board.areas')"
          :options="[{ value: '', label: t('board.areas') }, ...areas.map(x => ({ value: x, label: x }))]"
        />
        <BoardSelect
          v-if="tags.length" v-model="tag" compact :label="t('board.tags')"
          :options="[{ value: '', label: t('board.tags') }, ...tags.map(x => ({ value: x, label: x }))]"
        />
        <BoardSelect
          v-if="board.releases.length" v-model="release" compact :label="t('board.releases')"
          :options="[{ value: '', label: t('board.releases') }, ...board.releases.map(x => ({ value: x.id, label: x.name }))]"
        />
        <Button :variant="blockers ? 'secondary' : 'outline'" :aria-pressed="blockers" size="sm" @click="blockers = !blockers">
          <Ban />{{ t('board.blocked') }}
        </Button>
        <span v-if="document" class="max-w-60 truncate text-primary">{{ document.title }}</span>
        <Button v-if="filtered" size="sm" variant="ghost" @click="reset"><X />{{ t('board.reset') }}</Button>
      </div>
      <p v-if="(route.query.from && !source) || (route.query.task && !current)" role="alert">{{ t('board.missing') }}</p>
      <p v-if="!visible.length" class="text-sm text-muted-foreground">
        {{ filtered ? t('board.noMatches') : t('board.empty') }}
      </p>
      <div class="grid min-h-0 flex-1 auto-cols-[minmax(min(16rem,88%),1fr)] lg:auto-cols-[minmax(11.5rem,1fr)] grid-flow-col gap-3 overflow-x-auto pb-2">
        <section
          v-for="lane in lanes" :key="lane.status" :data-status="lane.status"
          class="flex min-h-0 flex-col rounded-xl bg-muted/60 p-2"
          :class="{ 'ring-2 ring-inset ring-primary': over === lane.status }"
          @dragover.prevent="dragging && (over = lane.status)" @drop.prevent="drop(lane.status)"
        >
          <header class="mb-2 flex items-center gap-2 px-1">
            <component :is="icons[lane.status]" class="size-4" :class="lane.status === 'in-progress' ? 'text-primary' : 'text-muted-foreground'" />
            <h2 class="text-sm font-semibold">{{ t(`board.statuses.${lane.status}`) }}</h2>
            <span class="mr-auto text-xs tabular-nums text-muted-foreground">{{ lane.tasks.length }}</span>
            <Button v-if="editable" variant="ghost" size="icon-sm" :aria-label="t('board.addIn', { lane: t(`board.statuses.${lane.status}`) })" @click="open({ new: lane.status })"><Plus /></Button>
          </header>
          <div class="min-h-0 space-y-2 overflow-y-auto p-0.5">
            <Button variant="outline"
              v-for="task in lane.tasks" :key="task.id" type="button" :draggable="editable && !busy" :data-task="task.id"
              class="block h-auto w-full space-y-2 whitespace-normal rounded-lg border bg-card p-3 text-left text-sm [overflow-wrap:anywhere] transition-colors hover:border-primary/60 focus-visible:outline-2 focus-visible:outline-primary"
              :class="{ 'opacity-50': dragging?.id === task.id }"
              @dragstart="startDrag($event, task)" @dragend="endDrag" @click="open({ task: task.id })"
            >
              <span class="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                <component :is="kinds[task.kind]" class="size-3.5 shrink-0 text-primary" />{{ t(`board.kinds.${task.kind}`) }} #{{ task.id }}
                <span v-if="blocked(task)" class="ml-auto flex items-center gap-1 font-medium text-destructive"><Ban class="size-3.5" />{{ t('board.blocked') }}</span>
              </span>
              <span class="block font-medium leading-snug">{{ task.title }}</span>
              <span v-if="task.parentId" class="flex items-center gap-1 text-xs text-primary">
                <GitBranch class="size-3.5 shrink-0" /><span class="truncate">{{ byId.get(task.parentId)?.title }}</span>
              </span>
              <span v-if="task.area || task.tags.length" class="flex flex-wrap items-center gap-1 text-xs">
                <span v-if="task.area" class="rounded bg-primary/10 px-1.5 py-0.5 text-primary">{{ task.area }}</span>
                <Badge v-for="label in task.tags" :key="label" variant="secondary" class="max-w-full whitespace-normal break-all">{{ label }}</Badge>
              </span>
              <span v-if="task.releaseId || task.documentIds.length || children.has(task.id)" class="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span v-if="task.releaseId" class="flex min-w-0 items-center gap-1"><Pin class="size-3.5 shrink-0" />{{ releases.get(task.releaseId) }}</span>
                <span v-if="task.documentIds.length" class="flex items-center gap-1"><FileText class="size-3.5" />{{ task.documentIds.length }}</span>
                <span v-if="children.has(task.id)" class="flex items-center gap-1"><ListChecks class="size-3.5" />{{ children.get(task.id)?.filter(x => x.status === 'done').length }}/{{ children.get(task.id)?.length }}</span>
              </span>
            </Button>
            <p v-if="!lane.tasks.length" class="py-6 text-center text-xs text-muted-foreground">{{ t('board.noTasks') }}</p>
          </div>
        </section>
      </div>
      <TaskSheet
        v-if="current" :key="route.fullPath" :project-id="projectId" :task="current" :board="board" :editable="editable"
        :busy="busy" :failure="failure" routed :persist="save" :refresh-error="!!error" @retry="refetch()" @close="open({})" @navigate="open({ task: $event })"
      />
    </template>
  </div>
</template>
