<script setup lang="ts">
import TaskCheckpoint from './TaskCheckpoint.vue'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { Ban, FileText } from 'lucide-vue-next'
import type { BoardTaskInfo, ProjectBoardResponse } from '@knowledge/contracts'
import { LazyWorkTree as WorkTree } from '@/entities/graph'
import { Badge } from '@knowledge/ui/badge'
import { Button } from '@knowledge/ui/button'
import { useRouteScope } from '@/shared/route-scope'

const props = defineProps<{ editable: boolean; task: BoardTaskInfo; board: ProjectBoardResponse; projectId: string }>()
defineEmits<{ navigate: [id: number] }>()
const scope = useRouteScope()
const { t } = useI18n()
const release = computed(() => props.board.releases.find(x => x.id === props.task.releaseId))
const documents = computed(() => props.board.documents.filter(x => props.task.documentIds.includes(x.id)))
const links = computed(() => {
  const { task, board } = props
  return {
    blockedBy: board.tasks.filter(x => task.blockedBy.includes(x.id)),
    parent: board.tasks.filter(x => task.parentId === x.id),
    children: board.tasks.filter(x => x.parentId === task.id),
    blocks: board.tasks.filter(x => x.blockedBy.includes(task.id)),
    related: board.tasks.filter(x => task.related.includes(x.id)),
  }
})
</script>

<template>
  <div class="min-h-0 flex-1 space-y-6 overflow-y-auto p-5 text-sm [overflow-wrap:anywhere]">
    <div class="space-y-3">
      <h2 class="font-display text-xl font-semibold leading-snug">{{ task.title }}</h2>
      <div class="flex flex-wrap gap-1.5">
        <Badge variant="secondary">{{ t(`board.statuses.${task.status}`) }}</Badge>
        <Badge v-for="tag in task.tags" :key="tag" variant="outline" class="max-w-full whitespace-normal">{{ tag }}</Badge>
      </div>
      <dl v-if="task.area || release" class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
        <template v-if="task.area"><dt class="text-muted-foreground">{{ t('board.area') }}</dt><dd>{{ task.area }}</dd></template>
        <template v-if="release"><dt class="text-muted-foreground">{{ t('board.releaseName') }}</dt><dd>{{ release.name }}</dd></template>
      </dl>
    </div>
    <p v-if="task.description" class="whitespace-pre-wrap leading-relaxed">{{ task.description }}</p>
    <section v-for="(items, key) in links" v-show="items.length" :key="key">
      <h3 class="mb-1 font-semibold">{{ t(`board.${key}`) }}</h3>
      <Button v-for="item in items" :key="item.id" variant="link" class="flex h-auto w-full justify-start whitespace-normal px-0 text-left" @click="$emit('navigate', item.id)">
        <Ban v-if="key === 'blockedBy' && item.status !== 'done'" class="shrink-0 text-destructive" />
        <span class="min-w-0">#{{ item.id }} · {{ item.title }}</span>
        <span class="ml-auto shrink-0 text-xs text-muted-foreground">{{ t(`board.statuses.${item.status}`) }}</span>
      </Button>
    </section>
    <WorkTree :project-id="projectId" :task-id="task.id" />
    <section v-if="documents.length">
      <h3 class="mb-1 font-semibold">{{ t('board.documents') }}</h3>
      <RouterLink v-for="doc in documents" :key="doc.id" class="flex items-center gap-2 py-2 text-primary hover:underline" :to="scope.projectPath(projectId, '/documents/' + encodeURIComponent(doc.urlSlug))">
        <FileText class="size-4 shrink-0" />{{ doc.title }}
      </RouterLink>
    </section>
    <TaskCheckpoint :key="projectId + ':' + task.id" :project-id="projectId" :task-id="task.id" :editable="editable" />
  </div>
</template>
