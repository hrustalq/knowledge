<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRafFn } from '@vueuse/core'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import { Badge } from '@knowledge/ui/badge'
import {
  Ban, Bug, CheckCircle2, Circle, CircleDashed, CircleDot, CircleEllipsis, FileText,
  GitBranch, Layers, ListChecks, Pin, Plus, RefreshCw, Search, SlidersHorizontal, SquareCheck, X,
} from 'lucide-vue-next'
import { BOARD_STATUSES, type BoardStatus, type BoardTaskInfo } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { Input } from '@knowledge/ui/input'
import { Skeleton } from '@knowledge/ui/skeleton'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@knowledge/ui/dialog'
import { useBoardPage } from '../model/use-board-page'
import { BoardSelect, TaskSheet, TaskBlockers, newTask } from '@/entities/board'
import { errorMessage } from '@/shared/api/errors'
const route = useRoute()
const router = useRouter()
const { t } = useI18n()
const {
  workspace, filter, selectProject, projectOptions, writable, projectName, canMove, move, projectId, detailBoard, detailEditable,
  editable, board, error, refetch, isFetching, tasks, byId, busy, failure, blocked, save,
} = useBoardPage()
const choosing = ref<BoardStatus>()
function create(status: BoardStatus) {
  if (!workspace.value) return open({ new: status })
  if (writable.value.length === 1) return open({ new: status, owner: writable.value[0]!.id })
  choosing.value = status
}
function choose(id: string) {
  if (choosing.value) open({ new: choosing.value, owner: id })
  choosing.value = undefined
}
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
const document = computed(() => detailBoard.value?.documents.find(x => x.id === route.query.document))
const expanded = ref(false)
const activeFilters = computed(() => [area.value, tag.value, release.value, epic.value, blockers.value, route.query.document].filter(Boolean).length)
const filtered = computed(() => !!(search.value || activeFilters.value))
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
const source = computed(() => detailBoard.value?.documents.find(x => x.id === route.query.from))
const current = computed(() => {
  if (route.query.task) return detailBoard.value?.tasks.find(task => task.id === Number(route.query.task))
  if (!detailBoard.value || !detailEditable.value) return
  if (source.value) return newTask('backlog', source.value)
  const status = BOARD_STATUSES.find(s => s === route.query.new)
  if (!status) return
  const draft = newTask(status, document.value)
  draft.area = area.value
  draft.releaseId = detailBoard.value.releases.find(x => x.id === release.value)?.id ?? null
  draft.tags = tag.value ? [tag.value] : []
  draft.parentId = detailBoard.value.tasks.find(x => x.id === epic.value)?.id ?? null
  return draft
})
function open(query: { task: number } | { new: BoardStatus; owner?: string } | Record<string, never>) {
  void router.replace({ query: { document: route.query.document, ...query } })
}
const dragging = ref<BoardTaskInfo>()
const over = ref<BoardStatus>()
const track = ref<HTMLElement>()
let direction = 0
const scrolling = useRafFn(({ delta }) => {
  if (track.value) track.value.scrollLeft += direction * Math.min(delta, 32) * 0.7
}, { immediate: false })
function scrollAtEdge(event: DragEvent) {
  if (!dragging.value || !track.value) return
  const { left, right } = track.value.getBoundingClientRect()
  direction = Number(event.clientX > right - 48) - Number(event.clientX < left + 48)
  if (direction) scrolling.resume()
  else scrolling.pause()
}
function leaveTrack(event: DragEvent) {
  if (event.relatedTarget instanceof Node && track.value?.contains(event.relatedTarget)) return
  scrolling.pause()
  over.value = undefined
}
watch(filter, () => {
  reset()
  endDrag()
  failure.value = ''
})
function startDrag(event: DragEvent, task: BoardTaskInfo) {
  if (!canMove(task) || busy.value) return event.preventDefault()
  dragging.value = task
  event.dataTransfer?.setData('text/plain', '#' + task.id)
}
function endDrag() {
  scrolling.pause()
  dragging.value = undefined
  over.value = undefined
}
function drop(status: BoardStatus) {
  const task = dragging.value
  endDrag()
  if (task && task.status !== status) void move({ ...task, status })
}
watch(() => route.fullPath, () => { failure.value = '' })
</script>

<template>
  <div class="flex h-full min-h-0 flex-col gap-4 p-4 lg:px-7 lg:pt-6">
    <header class="flex flex-wrap items-center gap-2">
      <h1 class="font-display text-2xl font-semibold tracking-tight">{{ t('board.title') }}</h1>
      <div class="mr-auto min-w-0">
        <BoardSelect
          v-if="board" :model-value="filter" compact :label="t('board.project')" :disabled="busy"
          :options="[{ value: '', label: t('board.allProjects') }, ...projectOptions]"
          @update:model-value="selectProject"
        />
      </div>
      <Button variant="ghost" size="icon-sm" :aria-label="t('board.refresh')" :disabled="isFetching" @click="refetch()">
        <RefreshCw class="size-4" :class="{ 'motion-safe:animate-spin': isFetching }" />
      </Button>
      <Button v-if="editable && board" size="sm" :aria-label="t('board.add')" @click="create('backlog')">
        <Plus /><span class="hidden sm:inline">{{ t('board.add') }}</span>
      </Button>
    </header>
    <p v-if="error || (failure && !current)" role="alert" class="text-sm text-destructive">
      {{ error ? errorMessage(error, t) : failure }}
      <Button v-if="error" variant="outline" size="sm" @click="refetch()">{{ t('common.retry') }}</Button>
    </p>
    <Skeleton v-if="!board && !error" class="h-60" />
    <template v-if="board">
      <div class="flex max-h-[30%] shrink-0 flex-wrap items-center gap-2 overflow-y-auto text-sm">
        <Button class="order-1 sm:hidden" variant="outline" :aria-expanded="expanded" @click="expanded = !expanded">
          <SlidersHorizontal />{{ t('board.filters') }}<span v-if="activeFilters" class="tabular-nums">{{ activeFilters }}</span>
        </Button>
        <label class="relative min-w-0 flex-1 sm:min-w-40 sm:max-w-72">
          <Search class="absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
          <Input v-model="search" type="search" class="bg-card pl-8" :aria-label="t('board.search')" :placeholder="t('board.search')" />
        </label>
        <div class="order-2 w-full flex-wrap items-center gap-2 sm:contents" :class="expanded ? 'flex' : 'hidden'">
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
          <span v-if="filtered" class="text-xs tabular-nums text-muted-foreground">{{ visible.length }} / {{ tasks.length }}</span>
          <Button v-if="filtered" size="sm" variant="ghost" @click="reset"><X />{{ t('board.reset') }}</Button>
        </div>
      </div>
      <p v-if="!isFetching && ((route.query.from && !source) || (route.query.task && !current))" role="alert">{{ t('board.missing') }}</p>
      <p v-if="!visible.length" class="text-sm text-muted-foreground">
        {{ filtered ? t('board.noMatches') : t('board.empty') }}
      </p>
      <div
        ref="track" class="grid min-h-0 flex-1 auto-cols-[18.25rem] grid-flow-col gap-3 overflow-x-auto pb-2"
        @dragenter.prevent="scrollAtEdge" @dragover.prevent="scrollAtEdge" @dragleave="leaveTrack"
      >
        <section
          v-for="lane in lanes" :key="lane.status" :data-status="lane.status"
          class="flex min-h-0 flex-col rounded-xl bg-muted/60 p-2"
          :class="{ 'ring-2 ring-inset ring-primary': over === lane.status }"
          @dragover.prevent="dragging && (over = lane.status)" @drop.prevent="drop(lane.status)"
        >
          <header class="mb-1 flex min-h-9 items-center gap-1.5 px-1">
            <component :is="icons[lane.status]" class="size-4" :class="lane.status === 'in-progress' ? 'text-primary' : 'text-muted-foreground'" />
            <h2 class="text-sm font-semibold leading-tight">{{ t(`board.statuses.${lane.status}`) }}</h2>
            <span class="mr-auto text-xs tabular-nums text-muted-foreground">{{ lane.tasks.length }}</span>
            <Button v-if="editable" variant="ghost" size="icon-sm" :aria-label="t('board.addIn', { lane: t(`board.statuses.${lane.status}`) })" @click="create(lane.status)"><Plus /></Button>
          </header>
          <div class="min-h-0 space-y-2 overflow-y-auto p-0.5 [scrollbar-width:none]">
            <Button variant="outline"
              v-for="task in lane.tasks" :key="task.id" type="button" :draggable="canMove(task) && !busy" :data-task="task.id"
              class="flex h-40 w-[17rem] flex-col items-stretch justify-start gap-1.5 overflow-hidden whitespace-normal rounded-lg border bg-card p-3 text-left text-sm shadow-none [overflow-wrap:anywhere] transition-colors hover:border-primary/60 focus-visible:outline-2 focus-visible:outline-primary"
              :class="{ 'opacity-50': dragging?.id === task.id }"
              @dragstart="startDrag($event, task)" @dragend="endDrag" @click="open({ task: task.id })"
            >
              <span class="flex h-4 shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                <component :is="kinds[task.kind]" class="size-3.5 shrink-0 text-primary" :aria-label="t(`board.kinds.${task.kind}`)" />
                <span class="mr-auto truncate" :title="projectName(task)">{{ projectName(task) }}</span>
                <TaskBlockers v-if="task.blockedBy.length" :task="task" :by-id="byId" />
                <span class="shrink-0 tabular-nums">#{{ task.id }}</span>
              </span>
              <span class="line-clamp-2 shrink-0 font-semibold leading-[1.125rem]" :title="task.title">{{ task.title }}</span>
              <span v-if="task.parentId" class="flex items-center gap-1 text-xs text-primary">
                <GitBranch class="size-3.5 shrink-0" /><span class="truncate">{{ byId.get(task.parentId)?.title }}</span>
              </span>
              <span v-else-if="task.description" class="line-clamp-1 text-xs font-normal text-muted-foreground">{{ task.description }}</span>
              <span v-if="task.area || task.tags.length" class="mt-auto flex shrink-0 items-center gap-1 text-xs">
                <span v-if="task.area" class="max-w-28 truncate rounded bg-primary/10 px-1.5 py-0.5 text-primary" :title="task.area">{{ task.area }}</span>
                <Badge v-for="label in task.tags.slice(0, 3)" :key="label" variant="secondary" class="min-w-0 shrink" :title="label">
                  <span class="truncate">{{ label }}</span>
                </Badge>
                <span v-if="task.tags.length > 3" class="shrink-0 text-muted-foreground">+{{ task.tags.length - 3 }}</span>
              </span>
              <span
                v-if="task.releaseId || task.documentIds.length || children.has(task.id)"
                class="flex shrink-0 items-center gap-2 text-xs text-muted-foreground" :class="{ 'mt-auto': !task.area && !task.tags.length }"
              >
                <span v-if="task.releaseId" class="flex min-w-0 items-center gap-1"><Pin class="size-3.5 shrink-0" /><span class="truncate" :title="releases.get(task.releaseId)">{{ releases.get(task.releaseId) }}</span></span>
                <span v-if="task.documentIds.length" class="flex shrink-0 items-center gap-1"><FileText class="size-3.5" />{{ task.documentIds.length }}</span>
                <span v-if="children.has(task.id)" class="flex shrink-0 items-center gap-1"><ListChecks class="size-3.5" />{{ children.get(task.id)?.filter(x => x.status === 'done').length }}/{{ children.get(task.id)?.length }}</span>
              </span>
            </Button>
            <p v-if="!lane.tasks.length" class="py-6 text-center text-xs text-muted-foreground">{{ t('board.noTasks') }}</p>
          </div>
        </section>
      </div>
      <Dialog :open="!!choosing" @update:open="!$event && (choosing = undefined)">
        <DialogContent class="sm:max-w-sm" :aria-describedby="undefined">
          <DialogHeader><DialogTitle>{{ t('board.chooseProject') }}</DialogTitle></DialogHeader>
          <div class="max-h-[60vh] space-y-1 overflow-y-auto">
            <Button v-for="p in writable" :key="p.id" variant="ghost" class="w-full justify-start" @click="choose(p.id)">
              <span class="truncate">{{ p.name }}</span>
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      <TaskSheet
        v-if="current && detailBoard" :key="route.fullPath" :project-id="projectId" :task="current" :board="detailBoard" :editable="detailEditable"
        :busy="busy" :failure="failure" routed :persist="save" :refresh-error="!!error" @retry="refetch()" @close="open({})" @navigate="open({ task: $event })"
      />
    </template>
  </div>
</template>
