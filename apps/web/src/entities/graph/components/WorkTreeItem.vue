<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { FileCode2, FileText, ListChecks, CornerDownLeft } from 'lucide-vue-next'
import { useRouteScope } from '@/shared/route-scope'
import type { WorkTreeItem as Item } from '../model/work-tree'

defineProps<{ projectId: string; item: Item }>()
const scope = useRouteScope()
const { t } = useI18n()
</script>

<template>
  <li class="relative min-w-0 pt-2.5 before:absolute before:-left-3 before:top-5 before:w-2 before:border-t">
    <div v-for="{ edge, incoming } in item.edges" :key="edge.relation + incoming" class="flex flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
      <CornerDownLeft v-if="item.reference" class="size-3" :aria-label="t('workGraph.reference')" />
      <span>{{ t(`workGraph.${incoming ? 'incoming' : 'outgoing'}.${edge.relation}`) }}</span>
      <code v-if="edge.names?.length" class="text-[11px]">{{ edge.names.join(', ') }}</code>
    </div>
    <RouterLink v-if="item.node.kind === 'document'" class="flex items-start gap-1.5 text-primary hover:underline"
      :to="scope.projectPath(projectId, '/documents/' + encodeURIComponent(item.node.urlSlug))">
      <FileText class="mt-0.5 size-4 shrink-0" />{{ item.node.title }}
    </RouterLink>
    <RouterLink v-else-if="item.node.kind === 'task'" class="flex items-start gap-1.5 text-primary hover:underline"
      :to="{ path: scope.projectPath(projectId, '/board'), query: { task: item.node.taskId } }">
      <ListChecks class="mt-0.5 size-4 shrink-0" />
      <span>#{{ item.node.taskId }} · {{ item.node.title }} · {{ t(`board.statuses.${item.node.status}`) }}</span>
    </RouterLink>
    <div v-else class="flex min-w-0 items-start gap-1.5">
      <FileCode2 class="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <div class="min-w-0">
        <code class="select-all text-xs">{{ item.node.title }}</code>
        <p class="text-xs text-muted-foreground">
          {{ item.node.repository }} · {{ item.node.branch || t('workGraph.defaultBranch') }}
          · <span :title="item.node.headSha ?? undefined">{{ item.node.headSha?.slice(0, 8) || t('workGraph.unknownHead') }}</span>
        </p>
      </div>
    </div>
    <ul v-if="item.children.length" class="ml-2 border-l pl-3">
      <WorkTreeItem v-for="(child, index) in item.children" :key="index" :project-id="projectId" :item="child" />
    </ul>
  </li>
</template>
