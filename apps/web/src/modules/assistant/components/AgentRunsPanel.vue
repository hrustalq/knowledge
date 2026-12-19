<script setup lang="ts">
import { AgentIcon } from '@/entities/person'
// Background agent runs (docs/features/20). A run proposes; it never writes.
// Each row expands to its findings and their verbs (AgentRunFindings) and
// links to the run's own page (#1247), where its step log lives.
import { useI18n } from 'vue-i18n'
import { computed, ref } from 'vue'
import { useInfiniteQuery } from '@tanstack/vue-query'
import { ArrowRight, Clock } from 'lucide-vue-next'
import type { AgentRunSummary, ListAgentRunsResponse } from '@knowledge/contracts'
import { apiInfiniteQueryOptions } from '@/shared/api/queries'
import { getWorkspaceId } from '@/shared/api/api'
import { formatDateTime } from '@/shared/utils/format'
import { Button } from '@knowledge/ui/button'
import { Badge } from '@knowledge/ui/badge'
import { Skeleton } from '@knowledge/ui/skeleton'
import { labelFor } from '@/shared/i18n/labels'
import { AiEmptyState } from '@knowledge/ui/empty-state'
import AgentRunFindings from './AgentRunFindings.vue'
import { RUN_STATUS_ICON, isLiveRun, runStatusClass } from '../model/agent-run-ui'

const { t } = useI18n()

const workspaceId = getWorkspaceId()
const query = useInfiniteQuery({
  ...apiInfiniteQueryOptions('/v1/ai/agents/runs', { query: { workspaceId, findings: true } }),
  // A run writes its stage as it goes (docs/features/29), which is only worth
  // anything if the page asks again. Polled while something is in flight and
  // not otherwise: a finished list is finished, and a background tab of settled
  // runs should not be re-fetching every five seconds forever.
  refetchInterval: (q) => {
    const pages = (q.state.data?.pages ?? []) as ListAgentRunsResponse[]
    return pages.some((p) => p.runs.some((r) => isLiveRun(r.status))) ? 5_000 : false
  },
})
const pages = computed(() => (query.data.value?.pages ?? []) as ListAgentRunsResponse[])
const runs = computed<AgentRunSummary[]>(() => pages.value.flatMap((page) => page.runs))
const counts = computed(() => pages.value[0]?.counts)

const expanded = ref<string | null>(null)
function toggle(id: string) {
  expanded.value = expanded.value === id ? null : id
}
</script>

<template>
  <div class="space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-3 border-b pb-3">
      <p class="text-muted-foreground text-sm">{{ t('ai.runs.subtitle') }}</p>
      <div v-if="counts" class="flex flex-wrap gap-1.5">
        <Badge v-for="(n, status) in counts" :key="status" variant="outline" class="font-normal">
          {{ t(`ai.runs.status.${status}`) }} {{ n }}
        </Badge>
      </div>
    </div>

    <div v-if="query.isPending.value" class="space-y-2">
      <Skeleton v-for="i in 3" :key="i" class="h-12 w-full" />
    </div>

    <Button v-else-if="query.isError.value && !runs.length" variant="outline" @click="query.refetch()">
      {{ t('common.retry') }}
    </Button>

    <AiEmptyState
      v-else-if="runs.length === 0"
      :icon="Clock"
      :title="t('ai.runs.emptyTitle')"
      :body="t('ai.runs.emptyBody')"
    />

    <ul v-else class="space-y-2">
      <li v-for="run in runs" :key="run.id" class="rounded-md border">
        <button
          class="flex w-full items-start gap-3 p-3 text-left"
          :disabled="!run.findingCount"
          :aria-expanded="run.findingCount ? expanded === run.id : undefined"
          @click="toggle(run.id)"
        >
          <component
            :is="RUN_STATUS_ICON[run.status]"
            class="mt-0.5 size-4 shrink-0"
            aria-hidden="true"
            :class="runStatusClass(run.status)"
          />
          <span class="min-w-0 flex-1">
            <span class="flex flex-wrap items-center gap-2">
              <AgentIcon :agent-key="run.agentKey" class="size-5" />
              <span class="min-w-0 font-medium wrap-anywhere">{{ run.agentName }}</span>
              <Badge variant="secondary" class="font-normal">{{ t(`ai.runs.status.${run.status}`) }}</Badge>
              <span v-if="run.findingCount" class="text-muted-foreground text-xs">
                {{ t('ai.runs.findings', { count: run.findingCount }) }}
              </span>
            </span>
            <span class="text-muted-foreground mt-0.5 block text-xs">
              {{ formatDateTime(run.createdAt) }} · {{ t(`ai.runs.trigger.${run.trigger}`) }}
            </span>
            <!-- Why it has not started (#1248): another run is working on the
                 same page, and this one starts when that one settles. -->
            <span v-if="run.status === 'pending' && run.queuedBehind" class="text-muted-foreground text-caption mt-1.5 block">
              {{ t('ai.runs.queuedBehind', { agent: run.queuedBehind.agentName }) }}
            </span>
            <span v-if="run.status === 'running' && run.stage" class="mt-1.5 flex items-center gap-2">
              <span class="text-muted-foreground text-caption">{{ labelFor(t, 'ai.runs.stage', run.stage) }}</span>
              <span v-if="run.progress !== null" class="bg-muted h-1 w-20 overflow-hidden rounded-full">
                <span
                  class="bg-primary block h-full rounded-full transition-[width] duration-500 motion-reduce:transition-none"
                  :style="{ width: `${Math.round(run.progress * 100)}%` }"
                />
              </span>
            </span>
          </span>
        </button>
        <RouterLink
          :to="`/agents/runs/${run.id}`"
          class="text-primary flex min-h-10 items-center gap-1 border-t px-3 py-2 text-sm hover:underline focus-visible:ring-2"
        >
          {{ t('ai.runs.openRun') }} <ArrowRight class="size-3" />
        </RouterLink>

        <AgentRunFindings v-if="expanded === run.id" :run="run" />
      </li>
    </ul>
    <Button v-if="query.hasNextPage.value" variant="outline" :disabled="query.isFetching.value" @click="query.fetchNextPage()">
      {{ query.isFetchNextPageError.value ? t('common.retry') : t('common.loadMore') }}
    </Button>
  </div>
</template>
