<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { GitFork, RefreshCw } from 'lucide-vue-next'
import { Button } from '@knowledge/ui/button'
import type { WorkGraphResponse } from '@knowledge/contracts'
import { api } from '@/shared/api/queries'
import { errorMessage } from '@/shared/api/errors'
import { workTree } from '../model/work-tree'
import WorkTreeItem from './WorkTreeItem.vue'

const props = defineProps<{ projectId: string; documentId?: string; taskId?: number }>()
const { t } = useI18n()
const open = ref(false)
const depth = ref(3)
const reload = ref(0)
const graph = ref<WorkGraphResponse>()
const tree = computed(() => graph.value && workTree(graph.value))
const problem = ref('')

// Only load when expanded, and drop any result from a previous selection.
watch([open, depth, reload, () => props.projectId, () => props.documentId, () => props.taskId], async (_, __, onCleanup) => {
  let current = true
  onCleanup(() => { current = false })
  graph.value = undefined
  problem.value = ''
  if (!open.value) return
  try {
    const result = await api.get('/v1/projects/{id}/work-graph', {
      path: { id: props.projectId },
      query: { documentId: props.documentId, taskId: props.taskId, depth: depth.value, limit: 24, budget: 4000 },
    })
    if (current) graph.value = result
  } catch (err) {
    if (current) problem.value = errorMessage(err, t)
  }
})
</script>

<template>
  <details class="min-w-0 border-t pt-3 text-sm [overflow-wrap:anywhere]" @toggle="open = ($event.target as HTMLDetailsElement).open">
    <summary class="cursor-pointer font-semibold focus-visible:outline-ring">
      <GitFork class="mr-1 inline size-4" />{{ t('workGraph.title') }}
    </summary>
    <div v-if="open" class="mt-2">
      <div class="flex flex-wrap items-center gap-1">
        <span class="mr-1 text-xs text-muted-foreground">{{ t('graph.depth') }}</span>
        <Button v-for="n in [1, 2, 3, 4]" :key="n" type="button" size="icon-sm" :variant="n === depth ? 'secondary' : 'ghost'"
          :aria-pressed="depth === n" :aria-label="t('graph.hops', { n }, n)" @click="depth = n">{{ n }}</Button>
        <Button type="button" class="ml-auto" size="icon-sm" variant="ghost" :aria-label="t('workGraph.refresh')" @click="reload++">
          <RefreshCw />
        </Button>
      </div>
      <p v-if="problem" role="alert" class="text-destructive">{{ problem }}</p>
      <p v-else-if="!graph" role="status" class="text-muted-foreground">{{ t('common.loading') }}</p>
      <template v-else>
        <ul v-if="tree?.children.length" class="ml-1 border-l pl-3">
          <WorkTreeItem v-for="(child, index) in tree.children" :key="index" :item="child" :project-id="projectId" />
        </ul>
        <p v-else class="py-2 text-muted-foreground">{{ t('workGraph.empty') }}</p>
        <p v-for="notice in graph.notices" :key="notice" class="mt-2 text-xs text-panel-warning-ink">
          {{ t(`workGraph.notices.${notice}`) }}
        </p>
        <p v-if="graph.truncated" class="mt-2 text-xs text-muted-foreground">{{ t('workGraph.truncated') }}</p>
      </template>
    </div>
  </details>
</template>
