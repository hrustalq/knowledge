<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowUpRight, Plus, RefreshCw } from 'lucide-vue-next'
import { Badge } from '@knowledge/ui/badge'
import { Button } from '@knowledge/ui/button'
import { Card, CardContent, CardHeader } from '@knowledge/ui/card'
import { Skeleton } from '@knowledge/ui/skeleton'
import { useRouteScope } from '@/shared/route-scope'
import { useProjectsStore } from '@/stores/projects'
import { newTask } from '../model/board'
import { useBoard } from '../model/use-board'
import TaskBlockers from './TaskBlockers.vue'
import TaskSheet from './TaskSheet.vue'

// Chat supplies identifiers only. Resolve access and content for the current reader.
defineOptions({ inheritAttrs: false })
const props = defineProps<{ projectId: string; taskId?: number }>()
const scope = useRouteScope()
const projects = useProjectsStore()
const { t } = useI18n()
const project = computed(() => projects.items.find(p => p.workspaceId === scope.workspaceId && p.projectId === props.projectId))
const id = computed(() => project.value?.projectId ?? '')
const selected = ref<number>()
const { editable, board, tasks, byId, error, isFetching, refetch, save, failure, busy } = useBoard(id)
const rows = computed(() => props.taskId === undefined ? tasks.value : tasks.value.filter(task => task.id === props.taskId))
const current = computed(() => selected.value === 0 ? newTask('backlog') : byId.value.get(selected.value ?? -1))
watch([id, () => props.taskId], () => { selected.value = undefined })
watch(selected, () => { failure.value = '' })
</script>

<template>
  <Card class="min-w-0 gap-2 py-3 text-sm">
    <CardHeader class="flex flex-wrap items-center gap-1 px-3">
      <RouterLink v-if="project" :to="scope.projectPath(id, '/board')" class="mr-auto flex min-w-0 items-center gap-1 font-medium hover:underline">
        <span class="truncate">{{ project.name }} · {{ t('board.title') }}</span><ArrowUpRight class="size-4 shrink-0" />
      </RouterLink>
      <Button v-if="project" variant="ghost" size="icon-sm" :aria-label="t('board.refresh')" :disabled="isFetching" @click="refetch()">
        <RefreshCw class="size-4" :class="{ 'motion-safe:animate-spin': isFetching }" />
      </Button>
      <Button v-if="project && board && !error && editable && taskId === undefined" variant="outline" size="sm" @click="selected = 0"><Plus />{{ t('board.add') }}</Button>
    </CardHeader>
    <CardContent class="px-3">
      <p v-if="(error && !board) || !project" role="status">{{ t('board.missing') }}</p>
      <Skeleton v-else-if="!board" class="h-12" />
      <template v-else>
        <p v-if="error" role="alert">{{ t('board.refreshError') }}</p>
        <p v-if="!rows.length" class="text-muted-foreground">{{ t(taskId === undefined ? 'board.noTasks' : 'board.missing') }}</p>
        <div class="max-h-80 divide-y overflow-y-auto">
          <Button v-for="task in rows" :key="task.id" variant="ghost" class="block h-auto w-full space-y-1 whitespace-normal p-2 text-left [overflow-wrap:anywhere]" @click="selected = task.id">
            <span class="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
              <span v-if="task.kind !== 'task'">{{ t(`board.kinds.${task.kind}`) }}</span> #{{ task.id }}
              <Badge variant="secondary">{{ t(`board.statuses.${task.status}`) }}</Badge>
              <TaskBlockers v-if="task.blockedBy.length" :task="task" :by-id="byId" />
              {{ task.area }}
            </span>
            <span class="block">{{ task.title }}</span>
            <span v-if="taskId && task.description" class="line-clamp-4 whitespace-pre-wrap font-normal text-muted-foreground">{{ task.description }}</span>
          </Button>
        </div>
        <TaskSheet
          v-if="current" :key="current.id" :project-id="id" :task="current" :board="board" :editable="editable"
          :busy="busy" :failure="failure" :persist="save" :refresh-error="!!error" @retry="refetch()" @close="selected = undefined" @navigate="selected = $event"
        />
      </template>
    </CardContent>
  </Card>
</template>
