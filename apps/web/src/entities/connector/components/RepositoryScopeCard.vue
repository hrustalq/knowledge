<script setup lang="ts">
/**
 * One repository scope, as the Connections tab operates it (#1690,
 * docs/features/91 § What a person sees): where it links, what it holds, how
 * its last reconcile went, and the four things a person does to it.
 *
 * The counts are the summary's (three grouped queries on the server), never
 * read per repository here. The card makes exactly two requests of its own —
 * this scope's newest run, and the connector list it already shares with the
 * page — so a tab with ten scopes is ten run reads, not ten lists.
 *
 * **Reconcile now** is the only writer that starts a run, and it never starts a
 * second: the server answers the in-flight row and the button is disabled while
 * the lease is held. **Sync now** is never a route of its own — it enqueues the
 * children with no `lastSyncedAt`, one request at a time, so a click on a large
 * scope cannot stampede the queue.
 */
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'
import { useQuery, useQueryClient } from '@tanstack/vue-query'
import { Loader2, RefreshCw, Trash2, Zap } from 'lucide-vue-next'
import type {
  ConnectionSummary,
  ConnectorScopeRunStatus,
  ConnectorScopeSummary,
  ConnectorSummary,
  ListConnectorScopeRunsResponse,
  ListConnectorsResponse,
} from '@knowledge/contracts'
import { api } from '@/shared/api/client'
import { apiQueryOptions, useApiMutation } from '@/shared/api/queries'
import { errorMessage } from '@/shared/api/errors'
import { getWorkspaceId, relativeTime } from '@/shared/api/api'
import { formatDateTime } from '@/shared/utils/format'
import { Badge } from '@knowledge/ui/badge'
import { Button } from '@knowledge/ui/button'
import { confirm } from '@knowledge/ui/confirm'
import { useProjectsStore } from '@/stores/projects'
import { providerMeta } from '../model/connection-providers'
import { isScopeRunActive, neverSyncedChildren, overriddenChildren, scopeTemplateOf, templateEntries } from '../model/repository-scope'

const props = defineProps<{
  scope: ConnectorScopeSummary
  /** The account the scope reads through — its label and provider badge come from here. */
  connection: ConnectionSummary
  canManage: boolean
}>()
const emit = defineEmits<{ edit: []; deleted: [string]; applied: [] }>()

const { t } = useI18n()
const workspaceId = getWorkspaceId()
const queryClient = useQueryClient()
const projects = useProjectsStore()
if (!projects.loaded) void projects.fetchList()

const projectName = computed(() => projects.items.find((p) => p.projectId === props.scope.projectId)?.name ?? props.scope.projectId)
const providerLabel = computed(() => providerMeta(props.scope.provider).label ?? props.scope.provider)

/** The stored template (#1736): what a new child copies, summarised as parsers and builders. */
const template = computed(() => scopeTemplateOf(props.scope))
const entries = computed(() => (template.value ? templateEntries(template.value) : null))

/** The same message keys the connector run page uses: one vocabulary for a run's state. */
const RUN_STATUS_LABEL: Record<ConnectorScopeRunStatus, string> = {
  queued: 'connectors.status.queued',
  running: 'connectors.status.running',
  succeeded: 'connectors.status.succeeded',
  failed: 'connectors.status.failed',
}
const RUN_STATUS_CLASS: Record<ConnectorScopeRunStatus, string> = {
  queued: 'text-muted-foreground',
  running: 'text-panel-tip',
  succeeded: 'text-panel-tip',
  failed: 'text-destructive',
}

// --- the newest run, and the poll that starts while one is in flight ---

const runs = useQuery(
  computed(() => ({
    ...apiQueryOptions('/v1/scopes/{id}/runs', { path: { id: props.scope.id }, query: { limit: 1 } }),
    // Poll only while the run moves; a settled card asks nothing.
    refetchInterval: (q: { state: { data?: unknown } }) => {
      const first = (q.state.data as ListConnectorScopeRunsResponse | undefined)?.runs[0]
      return isScopeRunActive(first) ? 3000 : (false as const)
    },
  })),
)
const newest = computed(() => ((runs.data.value as ListConnectorScopeRunsResponse | undefined)?.runs[0] ?? null))

/** Set once this card has watched a run move, so a settled answer on first load is not a transition. */
const sawActive = ref(false)
watch(newest, (run) => {
  if (!run) return
  if (isScopeRunActive(run)) {
    sawActive.value = true
    return
  }
  if (!sawActive.value) return
  sawActive.value = false
  void refreshFamilies()
})

/**
 * Every family a reconcile or a delete changes: the scope rows, this
 * connection's scope list (what the Connections tab renders), and the
 * connector list — a reconcile creates, adopts and pauses children.
 */
async function refreshFamilies() {
  await queryClient.invalidateQueries({ queryKey: ['/v1/scopes'] })
  await queryClient.invalidateQueries({ queryKey: ['/v1/connections/{id}/scopes'] })
  void queryClient.invalidateQueries({ queryKey: ['/v1/connectors'] })
}

const reconciling = ref(false)
const reconcileBlocked = computed(() => reconciling.value || props.scope.lockedAt !== null || isScopeRunActive(newest.value))

async function reconcileNow() {
  if (reconcileBlocked.value) return
  reconciling.value = true
  try {
    await api.post('/v1/scopes/{id}/reconcile', { path: { id: props.scope.id } })
    toast.success(t('connectors.scopes.reconcileQueued'))
    // The poll reads the run from this query, so it starts from the queued row.
    sawActive.value = true
    void runs.refetch()
    void queryClient.invalidateQueries({ queryKey: ['/v1/connections/{id}/scopes'] })
  } catch (e) {
    toast.error(errorMessage(e, t))
  } finally {
    reconciling.value = false
  }
}

// --- never-synced children: the one write that is a loop of connector calls ---

const connectors = useQuery(apiQueryOptions('/v1/connectors', { query: { workspaceId } }))
const neverSynced = computed<ConnectorSummary[]>(() =>
  neverSyncedChildren((connectors.data.value as ListConnectorsResponse | undefined)?.connectors ?? [], props.scope.id),
)
const syncing = ref(false)

async function syncNow() {
  if (syncing.value || !neverSynced.value.length) return
  syncing.value = true
  let started = 0
  try {
    // One at a time: two hundred syncs at once is a stampede, not a click.
    for (const child of neverSynced.value) {
      await api.post('/v1/connectors/{id}/sync', { path: { id: child.id }, body: { direction: 'pull' } })
      started++
    }
    toast.success(t('connectors.scopes.syncQueued', { count: started }, started))
  } catch (e) {
    toast.error(errorMessage(e, t))
  } finally {
    syncing.value = false
    // Every child queued before a failure has a run now, so the list is stale either way.
    void queryClient.invalidateQueries({ queryKey: ['/v1/connectors'] })
  }
}

// --- template: apply to the children that still inherit it ---

/** Children that chose their own pipeline — the ones Apply skips, counted before the call. */
const overridden = computed(() =>
  overriddenChildren((connectors.data.value as ListConnectorsResponse | undefined)?.connectors ?? [], props.scope.id).length,
)
const applyMutation = useApiMutation('post', '/v1/scopes/{id}/pipeline/apply')
const applying = computed(() => applyMutation.isPending.value)

async function applyTemplate() {
  if (!template.value || applying.value) return
  if (overridden.value > 0) {
    const ok = await confirm({
      title: t('connectors.scopes.applyConfirmTitle'),
      description: t('connectors.scopes.applyConfirmBody', { count: overridden.value }, overridden.value),
      action: t('connectors.scopes.applyToChildren'),
    })
    if (!ok) return
  }
  try {
    const res = await applyMutation.mutateAsync({ path: { id: props.scope.id } })
    toast.success(t('connectors.scopes.pipelineApplied', { updated: res.updated, skipped: res.skipped }))
    // The scope list and every child view may have moved: the section refreshes both.
    emit('applied')
  } catch (e) {
    toast.error(errorMessage(e, t))
  }
}

// --- delete: the connectors stay, only the link goes ---

const deleting = ref(false)

async function remove() {
  const ok = await confirm({
    title: t('connectors.scopes.deleteTitle'),
    description: t('connectors.scopes.deleteBody'),
    action: t('common.delete'),
    destructive: true,
  })
  if (!ok) return
  deleting.value = true
  try {
    await api.delete('/v1/scopes/{id}', { path: { id: props.scope.id } })
    toast.success(t('connectors.scopes.deleted'))
    await refreshFamilies()
    emit('deleted', props.scope.id)
  } catch (e) {
    toast.error(errorMessage(e, t))
  } finally {
    deleting.value = false
  }
}
</script>

<template>
  <article class="rounded-lg border p-4">
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div class="min-w-0 space-y-1">
        <p class="flex min-w-0 flex-wrap items-center gap-2">
          <span class="truncate font-mono text-sm" :title="scope.externalId">{{ scope.externalId }}</span>
          <Badge variant="outline">{{ providerLabel }}</Badge>
          <Badge v-if="scope.recursive" variant="outline">{{ t('connectors.scopes.recursiveBadge') }}</Badge>
        </p>
        <p class="text-muted-foreground text-xs">
          {{ projectName }}
          <template v-if="connection.accountLabel"> · {{ connection.accountLabel }}</template>
        </p>
        <p class="text-muted-foreground flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs">
          <span>{{ t('connectors.scopes.countConnectors', { count: scope.connectorCount }, scope.connectorCount) }}</span>
          <template v-if="scope.pausedCount">
            <span aria-hidden="true">·</span>
            <span>{{ t('connectors.scopes.pausedCount', { count: scope.pausedCount }, scope.pausedCount) }}</span>
          </template>
          <template v-if="scope.neverSyncedCount">
            <span aria-hidden="true">·</span>
            <span>{{ t('connectors.scopes.neverSyncedCount', { count: scope.neverSyncedCount }, scope.neverSyncedCount) }}</span>
          </template>
        </p>
      </div>

      <div v-if="canManage" class="flex flex-wrap items-center gap-1.5">
        <Button size="sm" variant="outline" :disabled="reconcileBlocked" @click="reconcileNow">
          <Loader2 v-if="reconciling" class="size-3.5 animate-spin" aria-hidden="true" />
          <Zap v-else class="size-3.5" aria-hidden="true" />
          {{ t('connectors.scopes.reconcile') }}
        </Button>
        <Button size="sm" variant="outline" :disabled="syncing || !neverSynced.length" @click="syncNow">
          <Loader2 v-if="syncing" class="size-3.5 animate-spin" aria-hidden="true" />
          <RefreshCw v-else class="size-3.5" aria-hidden="true" />
          {{ t('connectors.scopes.syncNow') }}
        </Button>
        <Button v-if="template" size="sm" variant="outline" :disabled="applying" @click="applyTemplate">
          <Loader2 v-if="applying" class="size-3.5 animate-spin" aria-hidden="true" />
          {{ t('connectors.scopes.applyToChildren') }}
        </Button>
        <Button size="sm" variant="ghost" @click="emit('edit')">{{ t('common.edit') }}</Button>
        <Button size="sm" variant="ghost" :disabled="deleting" :aria-label="t('common.deleteNamed', { name: scope.externalId })" @click="remove">
          <Trash2 class="text-destructive size-3.5" aria-hidden="true" />
        </Button>
      </div>
    </div>

    <p class="text-muted-foreground mt-2 text-xs" role="status">
      <span>{{ t('connectors.scopes.lastRun') }}</span>
      <template v-if="newest">
        <span aria-hidden="true">·</span>
        <span :class="RUN_STATUS_CLASS[newest.status]">{{ t(RUN_STATUS_LABEL[newest.status]) }}</span>
        <span aria-hidden="true">·</span>
        <span>
          {{ t('connectors.scopes.runCounts', { added: newest.added, resumed: newest.resumed, paused: newest.paused, unchanged: newest.unchanged }) }}
        </span>
        <span aria-hidden="true">·</span>
        <span :title="formatDateTime(newest.finishedAt ?? newest.createdAt)">{{ relativeTime(newest.finishedAt ?? newest.createdAt) }}</span>
      </template>
      <span v-else>{{ t('connectors.scopes.neverReconciled') }}</span>
    </p>

    <p class="text-muted-foreground mt-1.5 text-xs">
      <span>{{ t('connectors.scopes.templateTitle') }}</span>
      <template v-if="template">
        <span aria-hidden="true">·</span>
        <span>{{ t('connectors.scopes.templateParsers', { count: template.parsers.length }, template.parsers.length) }}</span>
        <span aria-hidden="true">·</span>
        <span>{{ t('connectors.scopes.templateBuilders', { count: template.builders.length }, template.builders.length) }}</span>
      </template>
      <template v-else>
        <span aria-hidden="true">·</span>
        <span>{{ t('connectors.scopes.templateNone') }}</span>
      </template>
    </p>
    <div v-if="entries" class="text-muted-foreground mt-1 space-y-0.5 text-caption">
      <p v-if="entries.parsers.length" class="break-words">
        <span class="text-foreground font-sans font-medium">{{ t('connectors.pipeline.parsersTitle') }}:</span>
        <span class="font-mono">{{ entries.parsers.join(' · ') }}</span>
      </p>
      <p v-if="entries.builders.length" class="break-words">
        <span class="text-foreground font-sans font-medium">{{ t('connectors.pipeline.buildersTitle') }}:</span>
        <span class="font-mono">{{ entries.builders.join(' · ') }}</span>
      </p>
    </div>
  </article>
</template>
