<script setup lang="ts">
import { AgentIcon } from '@/entities/person'
import { computed, watch } from 'vue'
import { useEventsStore } from '@/stores/events'
import { useI18n } from 'vue-i18n'
import { useRoute } from 'vue-router'
import { useInfiniteQuery, useQuery } from '@tanstack/vue-query'
import { toast } from 'vue-sonner'
import { Loader2, RefreshCw, XCircle } from 'lucide-vue-next'
import type { AgentRunStep, AgentRunSummary, DocumentDetailResponse, ListAgentRunStepsResponse } from '@knowledge/contracts'
import { apiInfiniteQueryOptions, apiQueryOptions, useApiMutation } from '@/shared/api/queries'
import { getWorkspaceId } from '@/shared/api/api'
import { formatCosts, formatDate, formatDuration, formatNumber, formatTime } from '@/shared/utils/format'
import { labelFor } from '@/shared/i18n/labels'
import { usePermission } from '@/stores/permissions'
import { documentDetailQuery } from '@/entities/document'
import { Badge } from '@knowledge/ui/badge'
import { Button } from '@knowledge/ui/button'
import { confirm } from '@knowledge/ui/confirm'
import { PageState } from '@knowledge/ui/layout'
import AgentRunFindings from '../components/AgentRunFindings.vue'
import { RUN_STATUS_ICON, isLiveRun, runStatusClass } from '../model/agent-run-ui'

const { t } = useI18n()
const route = useRoute()
const canContribute = usePermission('workspace:contribute')
const workspaceId = getWorkspaceId()
const runId = computed(() => String(route.params.id))

const runQuery = useQuery(
  computed(() => ({
    ...apiQueryOptions('/v1/ai/agents/runs/{id}', { path: { id: runId.value }, query: { workspaceId, findings: true } }),
    refetchInterval: (q: { state: { data: unknown } }) => {
      const current = q.state.data as AgentRunSummary | undefined
      return current && isLiveRun(current.status) ? 5_000 : false
    },
  })),
)
const run = computed(() => runQuery.data.value as AgentRunSummary | undefined)

const stepsQuery = useInfiniteQuery(
  computed(() => ({
    ...apiInfiniteQueryOptions('/v1/ai/agents/runs/{id}/steps', { path: { id: runId.value }, query: { workspaceId } }),
    enabled: !!run.value,
    retry: false,
    refetchInterval: run.value && isLiveRun(run.value.status) ? 5_000 : false,
  })),
)
const pages = computed(() => (stepsQuery.data.value?.pages ?? []) as ListAgentRunStepsResponse[])
const steps = computed(() => pages.value.flatMap((p) => p.steps))
const events = useEventsStore()
function refresh() {
  void runQuery.refetch()
  if (run.value) void stepsQuery.refetch()
}
watch(() => events.reconnects, refresh)
// The status poll may see settlement just after a step read. Always take one final snapshot.
watch(() => run.value?.status, (status, before) => {
  if (before && isLiveRun(before) && status && !isLiveRun(status)) void stepsQuery.refetch()
})

async function showLatest() {
  const id = runId.value
  while (runId.value === id && stepsQuery.hasNextPage.value) {
    const next = await stepsQuery.fetchNextPage({ cancelRefetch: false })
    if (next.isError || !next.hasNextPage) break
  }
}

const partial = computed(() => stepsQuery.hasNextPage.value || stepsQuery.isError.value)
const outcomes = computed(() => new Set(steps.value.flatMap(s =>
  s.callId && (s.kind === 'model' || s.kind === 'tool') ? [s.callId] : [],
)))
const activity = computed(() => steps.value.filter(s => !s.kind.endsWith('-start') || !s.callId || !outcomes.value.has(s.callId)))
const last = computed(() => activity.value.filter(s => !['succeeded', 'failed', 'cancelled'].includes(s.kind)).at(-1))
const failedTools = computed(() => steps.value.filter(s => s.kind === 'tool' && !s.ok).length)
const truncated = computed(() => steps.value.some(s => s.kind === 'truncated'))

/** Every page answers with the run's spend so far; the latest one is the freshest. */
const usage = computed(() => pages.value.at(-1)?.usage ?? null)

/** What the run is about: a page (titled through the page query everyone shares) or a merge request. */
const subject = computed(() => {
  const [kind, id] = run.value?.subjectKey?.split(':') ?? []
  if (kind === 'doc' && id) return { to: `/documents/${id}`, docId: id }
  if (kind === 'mr' && id) return { to: `/merge-requests/${id}`, docId: null }
  return null
})
const subjectDoc = useQuery(
  computed(() => ({ ...documentDetailQuery(subject.value?.docId ?? ''), enabled: !!subject.value?.docId })),
)
const subjectLabel = computed(() =>
  subject.value?.docId
    ? ((subjectDoc.data.value as DocumentDetailResponse | undefined)?.document.title ?? t('ai.runs.page.subjectPage'))
    : t('ai.runs.page.subjectMergeRequest'),
)

const timestamp = (at: string) => `${formatDate(at)} · ${formatTime(at)}`

const spend = computed(() => {
  const u = usage.value
  if (!u || u.calls === 0) return ''
  const tokens = t('ai.runs.page.tokens', { n: formatNumber(u.totalTokens) }, u.totalTokens)
  return `${u.estimated ? '≈ ' : ''}${tokens}${u.costs.length ? ` · ${formatCosts(u.costs)}` : ''}`
})

const cancelRun = useApiMutation('post', '/v1/ai/agents/runs/{id}/cancel', {
  invalidates: () => [['/v1/ai/agents/runs'], ['/v1/ai/agents/runs/{id}']],
})
async function cancel() {
  const ok = await confirm({
    title: t('ai.runs.page.cancelTitle'),
    description: t('ai.runs.page.cancelBody'),
    action: t('ai.runs.page.cancel'),
    // Two buttons both reading "Cancel" would be a guess.
    cancel: t('ai.runs.page.keepRunning'),
    destructive: true,
  })
  if (!ok) return
  try {
    await cancelRun.mutateAsync({ path: { id: runId.value }, query: { workspaceId } })
    toast.success(t('ai.runs.page.cancelled'))
  } catch (e) {
    toast.error((e as Error).message)
  }
}

function describe(step: AgentRunStep) {
  const start = step.kind.endsWith('-start')
  const kind = start ? step.kind.slice(0, -6) : step.kind
  const label = t(`ai.runs.page.kind.${kind}`)
  if (kind !== 'model' && kind !== 'tool') return label
  const active = run.value?.status === 'running' && run.value.attempt === step.attempt
  const pending = partial.value || active ? 'began' : 'unknown'
  const state = start ? pending : step.ok ? 'ok' : 'failed'
  const name = step.name === 'run_skill_script' ? t('scriptAccess.execution') : step.name
  return [label, name, t(`ai.runs.page.${state}`)].filter(Boolean).join(' · ')
}

const stepMeta = (s: AgentRunStep) => [
  s.attempt != null ? t('ai.runs.page.attempt', { n: s.attempt + 1 }) : null,
  s.tokens != null ? t('ai.runs.page.tokens', { n: formatNumber(s.tokens) }, s.tokens) : null,
  s.durationMs != null ? formatDuration(s.durationMs) : null,
].filter(Boolean).join(' · ')
</script>

<template>
  <div class="flex w-full min-w-0 max-w-4xl flex-col gap-6">
    <PageState v-if="runQuery.isPending.value" state="loading" :rows="4" />
    <PageState v-else-if="runQuery.isError.value || !run" state="error" :error="runQuery.error.value" />

    <template v-else>
      <header class="flex flex-wrap items-start justify-between gap-3">
        <div class="min-w-0 max-w-full space-y-1">
          <h1 class="font-display wrap-anywhere text-2xl font-bold tracking-tight"><AgentIcon :agent-key="run.agentKey" class="mr-2 inline-block size-6" />{{ run.agentName }}</h1>
          <!-- The status is said, not only drawn. -->
          <p class="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm">
            <component :is="RUN_STATUS_ICON[run.status]" class="size-4 shrink-0" :class="runStatusClass(run.status)" aria-hidden="true" />
            <span class="font-medium">{{ t(`ai.runs.status.${run.status}`) }}</span>
            <span class="text-muted-foreground">·</span>
            <Badge variant="secondary" class="font-normal">
              {{ t(`ai.runs.trigger.${run.trigger}`) }}
            </Badge>
            <RouterLink v-if="subject" :to="subject.to" class="text-primary max-w-72 truncate hover:underline">
              {{ subjectLabel }}
            </RouterLink>
          </p>
          <p class="text-muted-foreground flex flex-wrap gap-x-3 gap-y-1 text-xs tabular-nums">
            <span>{{ t('ai.runs.page.queued', { when: timestamp(run.createdAt) }) }}</span>
            <span v-if="run.startedAt">{{ t('ai.runs.page.started', { when: timestamp(run.startedAt) }) }}</span>
            <span v-if="run.finishedAt">{{ t('ai.runs.page.finished', { when: timestamp(run.finishedAt) }) }}</span>
            <span v-if="run.attempt">{{ t('ai.runs.page.attempt', { n: run.attempt + 1 }) }}</span>
            <span v-if="spend"> {{ spend }}</span>
          </p>
        </div>
        <Button
          v-if="canContribute && isLiveRun(run.status)"
          variant="outline"
          size="sm"
          class="text-destructive hover:text-destructive"
          :disabled="cancelRun.isPending.value"
          @click="cancel"
        >
          <Loader2 v-if="cancelRun.isPending.value" class="size-3.5 animate-spin motion-reduce:animate-none" />
          <XCircle v-else class="size-3.5" />
          {{ t('ai.runs.page.cancel') }}
        </Button>
      </header>

      <!-- Where it is (docs/features/29), while it is there. -->
      <div v-if="run.status === 'running' && run.stage" class="flex items-center gap-3">
        <span class="text-muted-foreground text-sm">{{ labelFor(t, 'ai.runs.stage', run.stage) }}</span>
        <span v-if="run.progress !== null" class="bg-muted h-1 w-32 overflow-hidden rounded-full">
          <span
            class="bg-primary block h-full rounded-full transition-[width] duration-500 motion-reduce:transition-none"
            :style="{ width: `${Math.round(run.progress * 100)}%` }"
          />
        </span>
      </div>
      <p v-else-if="run.status === 'pending' && run.queuedBehind" class="text-muted-foreground text-sm">
        {{ t('ai.runs.queuedBehind', { agent: run.queuedBehind.agentName }) }}
      </p>

      <section aria-labelledby="run-steps" class="min-w-0 space-y-2">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h2 id="run-steps" class="text-sm font-semibold">{{ t('ai.runs.page.steps') }}</h2>
          <Button variant="ghost" size="sm" :disabled="stepsQuery.isFetching.value || runQuery.isFetching.value" @click="refresh">
            <RefreshCw class="size-3.5" /> {{ t('ai.runs.page.refresh') }}
          </Button>
        </div>
        <PageState v-if="stepsQuery.isPending.value" state="loading" :rows="3" row-class="h-8" />
        <div v-else-if="stepsQuery.isError.value" role="alert" class="flex flex-wrap items-center gap-2 text-sm">
          {{ t('ai.runs.page.unavailable') }}
          <Button variant="outline" size="sm" @click="refresh">{{ t('common.retry') }}</Button>
        </div>
        <p v-else-if="steps.length === 0" class="text-muted-foreground text-sm">
          {{ isLiveRun(run.status) ? t('ai.runs.page.stepsEmptyLive') : t('ai.runs.page.stepsEmpty') }}
        </p>
        <div v-else-if="partial" class="flex flex-wrap items-center gap-2 text-sm">
          {{ t('ai.runs.page.partial') }}
          <Button variant="outline" size="sm" :disabled="stepsQuery.isFetching.value" @click="showLatest">
            {{ t('ai.runs.page.latest') }}
          </Button>
        </div>
        <p v-else-if="last" role="status" class="text-sm wrap-anywhere">
          <span class="text-muted-foreground">{{ t('ai.runs.page.last') }} · {{ formatTime(last.createdAt) }} ·</span>
          {{ describe(last) }}
        </p>
        <p v-if="truncated" class="text-panel-warning-ink text-sm">{{ t('ai.runs.page.kind.truncated') }}</p>
        <p v-if="failedTools" class="text-panel-warning-ink text-sm">{{ t('ai.runs.page.failures', { n: failedTools }) }}</p>
        <ol v-if="activity.length" class="divide-y rounded-md border">
          <li v-for="s in activity" :key="s.id" class="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-3 py-2 text-sm">
            <time :datetime="s.createdAt" :title="timestamp(s.createdAt)" class="text-muted-foreground text-caption tabular-nums">
              {{ formatTime(s.createdAt) }}
            </time>
            <span class="min-w-0 wrap-anywhere" :class="{
              'text-destructive dark:text-destructive-foreground': s.ok === false || s.kind === 'failed' || s.kind === 'exhausted',
              'text-panel-warning-ink': s.kind === 'warning' || s.kind === 'requeued' || s.kind.endsWith('-start'),
            }">{{ describe(s) }}</span>
            <span class="text-muted-foreground ml-auto text-caption tabular-nums">{{ stepMeta(s) }}</span>
          </li>
        </ol>
        <Button v-if="stepsQuery.hasNextPage.value" variant="ghost" size="sm"
          :disabled="stepsQuery.isFetching.value" @click="stepsQuery.fetchNextPage()">
          {{ t('ai.runs.page.loadMore') }}
        </Button>
      </section>

      <p v-if="run.maintenanceSummary" class="text-sm wrap-anywhere">{{ run.maintenanceSummary }}</p>
      <section v-if="run.findingCount" aria-labelledby="run-findings" class="rounded-md border">
        <h2 id="run-findings" class="px-3 py-2 text-sm font-semibold">
          {{ t('ai.runs.findings', { count: run.findingCount }) }}
        </h2>
        <AgentRunFindings :run="run" />
      </section>
    </template>
  </div>
</template>
