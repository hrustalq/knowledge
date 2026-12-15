<script setup lang="ts">
/**
 * One connector, as something you read and operate (docs/features/32).
 *
 * The counterpart to the card on `/settings/connectors`, which is the form you
 * configure it in — the split feature 24 already made between `/projects/:id`
 * and `/settings/projects/:id`. Configuration stays in the setup dialog, and
 * this page is where you watch what the connection is actually doing.
 *
 * Main column is the tabs, rail is the facts about the connection — the split
 * `PageLayout variant="detail"` exists to make, and the one the document page
 * uses. The work-items tab is the widest thing here, which is why the page is
 * top-level rather than a settings child: a settings nav beside a table of
 * issues is a column of links nobody follows from here.
 */
import { computed, watch } from 'vue'
import { useRoute } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'
import { useInfiniteQuery, useQuery } from '@tanstack/vue-query'
import { BookOpenText, CircleAlert, GitPullRequest, Link2, RefreshCw, ScrollText, Send, ShieldCheck, Tag, Workflow } from 'lucide-vue-next'
import { CHANGELOG_CONFIG_KEY, connectorKindInfo, pipelineFromConfig, wikiEnabled } from '@knowledge/contracts'
import type {
  ConnectorConflictPolicy,
  ConnectorPipeline,
  ConnectorPipelineEffectiveResponse,
  ConnectorResponse,
  ConnectorScopeResponse,
  ConnectorScopeSummary,
  ConnectorSyncMode,
  ListConnectorLinksResponse,
  ListConnectorPluginsResponse,
  ListConnectorRunsResponse,
} from '@knowledge/contracts'
import { apiInfiniteQueryOptions, apiQueryOptions, useApiMutation } from '@/shared/api/queries'
import { errorMessage } from '@/shared/api/errors'
import { Badge } from '@knowledge/ui/badge'
import { Button } from '@knowledge/ui/button'
import { Skeleton } from '@knowledge/ui/skeleton'
import {
  PageLayout,
  PageScrollList,
  PageState,
  PageTabs,
  panelId,
  tabId,
  usePageTabs,
} from '@knowledge/ui/layout'
import type { PageTab } from '@knowledge/ui/layout'
import ConnectorAccessMirroring from '@/modules/connectors/components/ConnectorAccessMirroring.vue'
import ConnectorReleases from '@/modules/connectors/components/ConnectorReleases.vue'
import ConnectorWiki from '@/modules/connectors/components/ConnectorWiki.vue'
import ConnectorWorkItems from '@/modules/connectors/components/ConnectorWorkItems.vue'
import ConnectorTrackerSettings from '@/modules/connectors/components/ConnectorTrackerSettings.vue'
import GithubAccessCard from '@/modules/connectors/components/GithubAccessCard.vue'
import FigmaAccessCard from '@/modules/connectors/components/FigmaAccessCard.vue'
import ConnectorGuidanceCard from '@/modules/connectors/components/ConnectorGuidanceCard.vue'
import { PipelineEditor, PipelineEffectiveView, PluginCandidatesCard } from '@/entities/connector'
import { RUN_STATUS_CLASS, RUN_STATUS_LABEL } from '@/modules/connectors/model/connector-ui'
import { usePermission } from '@/stores/permissions'
import { getWorkspaceId, relativeTime } from '@/shared/api/api'
import { formatDateTime } from '@/shared/utils/format'

type TabKey = 'work-items' | 'tracker' | 'wiki' | 'releases' | 'links' | 'runs' | 'access' | 'pipeline'

const route = useRoute()
const { t } = useI18n()
const canContribute = usePermission('workspace:contribute')

const connectorId = computed(() => route.params.id as string)
const canManage = usePermission('workspace:admin')

const detail = useQuery(
  computed(() => apiQueryOptions('/v1/connectors/{id}', { path: { id: connectorId.value } })),
)
const connector = computed(() => (detail.data.value as ConnectorResponse | undefined)?.connector)

/**
 * The scope a reconcile discovered this connector through (#1690). The rail's
 * card reads the scope itself: its settings are what the children it creates
 * get, and nothing on the connector can stand in for them. Enabled only when
 * scoped, and only for an admin — the route is admin-only, like the rest of a
 * scope's configuration.
 */
const scope = useQuery(
  computed(() => ({
    ...apiQueryOptions('/v1/scopes/{id}', { path: { id: connector.value?.scopeId ?? '' } }),
    enabled: canManage.value && connector.value?.scopeId !== null && connector.value?.scopeId !== undefined,
  })),
)
const inherit = computed<ConnectorScopeSummary | null>(() => (scope.data.value as ConnectorScopeResponse | undefined)?.scope ?? null)

/** The scope's own words for the settings it hands its children — the same keys the setup form's selects use. */
const SYNC_MODE_LABEL: Record<ConnectorSyncMode, string> = {
  auto: 'connectors.syncModeAuto',
  review: 'connectors.syncModeReview',
  step: 'connectors.syncModeStep',
}
const CONFLICT_LABEL: Record<ConnectorConflictPolicy, string> = {
  manual: 'connectors.conflictManual',
  'external-wins': 'connectors.conflictExternal',
  'local-wins': 'connectors.conflictLocal',
}

/**
 * Work items are only a thing on a connector whose kind has them, so the tab
 * is absent rather than empty — the rule `visibleWidgets` follows on the
 * document page. `usePageTabs` falls back when `?tab=` names a tab that is not
 * in the list, so an old link to a hidden tab lands somewhere real.
 */
const tabs = computed<PageTab<TabKey>[]>(() => {
  const list: PageTab<TabKey>[] = []
  if (connector.value?.capabilities.tasks) {
    list.push({ key: 'work-items', label: t('connectors.tabWorkItems'), icon: GitPullRequest })
    // #424: where projects hand off to and how statuses map — an admin's, like the connector.
    if (canManage.value) list.push({ key: 'tracker', label: t('workItems.settings.tab'), icon: Send })
  }
  // The repo wiki and its release notes (docs/features/46): a codebase
  // connector's, and only once turned on — read through the same predicate the
  // adapter uses, so the tab exists exactly when the pages do.
  if (connector.value?.kind === 'codebase') {
    if (wikiEnabled(connector.value.config)) list.push({ key: 'wiki', label: t('connectors.tabWiki'), icon: BookOpenText })
    if (connector.value.config[CHANGELOG_CONFIG_KEY] === 'on') {
      list.push({ key: 'releases', label: t('connectors.tabReleases'), icon: Tag })
    }
  }
  list.push({ key: 'links', label: t('connectors.tabLinks'), icon: Link2, count: connector.value?.linkCount ?? null })
  list.push({ key: 'runs', label: t('connectors.tabRuns'), icon: ScrollText })
  // Access mirroring (#76): an admin's setting, so an admin's tab.
  if (canManage.value) list.push({ key: 'access', label: t('connectors.tabAccess'), icon: ShieldCheck })
  // The pipeline editor (#1737): a codebase connector's, and an admin's — it
  // decides what the next run derives, and a plugin approval is admin-only.
  if (connector.value?.kind === 'codebase' && canManage.value) {
    list.push({ key: 'pipeline', label: t('connectors.tabPipeline'), icon: Workflow })
  }
  return list
})
const tab = usePageTabs<TabKey>(tabs, 'links')

// Links and runs load only when their tab is open: this page's reason to exist
// is the work-items table, and two list requests nobody asked for would delay it.
// Both page in as the list scrolls (PageScrollList), keyset on the last row id.
const links = useInfiniteQuery(
  computed(() => ({
    ...apiInfiniteQueryOptions('/v1/connectors/{id}/links', { path: { id: connectorId.value } }),
    enabled: tab.value === 'links',
  })),
)
const linkRows = computed(() =>
  ((links.data.value?.pages ?? []) as ListConnectorLinksResponse[]).flatMap((page) => page.links),
)

const runs = useInfiniteQuery(
  computed(() => ({
    ...apiInfiniteQueryOptions('/v1/connectors/{id}/runs', { path: { id: connectorId.value } }),
    enabled: tab.value === 'runs',
    // A run in flight advances; this is a live view of it, like the Runs tab.
    // A refetch walks every loaded page, which is what keeps the keyset cursors
    // honest when a new run lands at the head.
    refetchInterval: 4000,
  })),
)
const runRows = computed(() =>
  ((runs.data.value?.pages ?? []) as ListConnectorRunsResponse[]).flatMap((page) => page.runs),
)

function nextPage(query: typeof links | typeof runs) {
  if (query.hasNextPage.value && !query.isFetchingNextPage.value) void query.fetchNextPage()
}
/* ---------------------------------------------------------------- pipeline */
const workspaceId = getWorkspaceId()
const pipelineTab = computed(
  () => tab.value === 'pipeline' && connector.value?.kind === 'codebase' && canManage.value,
)
const effective = useQuery(
  computed(() => ({
    ...apiQueryOptions('/v1/connectors/{id}/pipeline/effective', { path: { id: connectorId.value } }),
    enabled: pipelineTab.value,
  })),
)
const effectiveData = computed(() => effective.data.value as ConnectorPipelineEffectiveResponse | undefined)
/** The editor's plugin options: the workspace registry, approved only. */
const plugins = useQuery(
  computed(() => ({
    ...apiQueryOptions('/v1/connector-plugins', { query: { workspaceId } }),
    enabled: pipelineTab.value,
    // A deployment without CONNECTOR_PLUGIN_SCRIPTS answers 404; the editor
    // then simply has no plugins to offer, so no retry and no error banner.
    retry: false,
  })),
)
const approvedPlugins = computed(() =>
  ((plugins.data.value as ListConnectorPluginsResponse | undefined)?.plugins ?? []).filter(
    (plugin) => plugin.status === 'approved',
  ),
)
/**
 * The document the editor opens: the stored pipeline, or the legacy
 * derivation from `config` for a connector that never saved one (#1694).
 */
const basePipeline = computed<ConnectorPipeline>(() => {
  const stored = effectiveData.value?.stored
  if (stored) return stored
  return pipelineFromConfig(connector.value?.config)
})
/** A scoped child that has not overridden its pipeline yet (#1736). */
const pipelineInherited = computed(
  () => connector.value?.scopeId !== null && connector.value?.scopeId !== undefined && connector.value.pipelineInherited,
)
const savePipelineMutation = useApiMutation('put', '/v1/connectors/{id}/pipeline', {
  invalidates: () => [['/v1/connectors'], ['/v1/connectors/{id}/pipeline/effective']],
})
/**
 * The generated client types the DTO's `pipeline` as a plain record (the API
 * validates it by hand); the contract type is the narrower one.
 */
function pipelineBody(pipeline: ConnectorPipeline): Record<string, unknown> {
  return pipeline as unknown as Record<string, unknown>
}
async function savePipeline(pipeline: ConnectorPipeline) {
  try {
    await savePipelineMutation.mutateAsync({ path: { id: connectorId.value }, body: { pipeline: pipelineBody(pipeline) } })
    toast.success(t('connectors.pipeline.saved'))
  } catch (e) {
    toast.error(errorMessage(e, t))
  }
}
/**
 * Take the child's own copy of what runs today. The server marks
 * `pipelineInherited = false` on any `PUT :id/pipeline`, so saving the current
 * document is the override.
 */
async function overridePipeline() {
  try {
    await savePipelineMutation.mutateAsync({
      path: { id: connectorId.value },
      body: { pipeline: pipelineBody(basePipeline.value) },
    })
    toast.success(t('connectors.pipeline.overridden'))
  } catch (e) {
    toast.error(errorMessage(e, t))
  }
}

const sync = useApiMutation('post', '/v1/connectors/{id}/sync', {
  invalidates: () => [['/v1/connectors'], ['/v1/connectors/{id}/runs']],
})

async function startSync(direction: 'pull' | 'push') {
  try {
    await sync.mutateAsync({ path: { id: connectorId.value }, body: { direction } })
    toast.success(t('connectors.syncStarted'))
  } catch (e) {
    toast.error(errorMessage(e, t))
  }
}

/**
 * A repository on github.com (docs/features/36). The access card is about the
 * GitHub App and GitHub's OAuth, so a GitLab or self-hosted remote has nothing
 * for it to show — absent, not empty, the Work items tab rule.
 */
// The connector kinds a repository archive is read from (REPO_CONNECTOR_KINDS on the API).
const isRepository = computed(() => connector.value?.kind === 'codebase' || connector.value?.kind === 'markdown-git')
const onGithub = computed(() => /^https:\/\/github\.com\//i.test(connector.value?.config.repoUrl ?? ''))

// The route component is reused across ids, so a navigation between two
// connectors has to reset the tab-scoped queries rather than show the last one's.
watch(connectorId, () => {
  void links.refetch()
  void runs.refetch()
})
</script>

<template>
  <PageState v-if="detail.isError.value" state="error" :error="detail.error.value" />
  <div v-else-if="!connector" class="space-y-4">
    <Skeleton class="h-9 w-64" />
    <div class="grid gap-6 xl:grid-cols-[minmax(0,1fr)_24rem]">
      <Skeleton class="h-64 w-full" />
      <Skeleton class="h-40 w-full" />
    </div>
  </div>

  <PageLayout v-else variant="detail" :title="connector.name">
    <template #status>
      <Badge variant="outline">{{ connectorKindInfo(connector.kind)?.label ?? connector.kind }}</Badge>
      <Badge v-if="!connector.enabled" variant="outline">{{ t('connectors.disabled') }}</Badge>
      <!-- Provenance (#1690): the same two badges the list carries, so the page says
           what the row said before it was opened. -->
      <Badge
        v-if="connector.scopeId !== null"
        variant="outline"
        :title="connector.scopeName ?? undefined"
        :aria-label="t('connectors.scopes.badgeAria', { scope: connector.scopeName ?? '' })"
      >
        {{ t('connectors.scopes.badge') }}
      </Badge>
      <Badge v-if="connector.scopePaused" variant="outline">{{ t('connectors.scopes.paused') }}</Badge>
    </template>

    <template #actions>
      <Button
        v-if="connector.capabilities.pull && connector.direction !== 'push'"
        size="sm"
        variant="outline"
        :disabled="sync.isPending.value"
        @click="startSync('pull')"
      >
        <RefreshCw class="size-3.5" /> {{ t('connectors.syncNow') }}
      </Button>
      <Button
        v-if="connector.capabilities.push && connector.direction !== 'pull'"
        size="sm"
        variant="outline"
        :disabled="sync.isPending.value"
        @click="startSync('push')"
      >
        {{ t('connectors.pushNow') }}
      </Button>
    </template>

    <template #tabs>
      <PageTabs v-model="tab" :tabs="tabs" :label="t('connectors.tabsLabel')" />
    </template>

    <template #rail>
      <!-- kn-widget-rail: sticky and bounded to the viewport above xl (#1047), so the
           rail scrolls itself beside a list that already fills the page. -->
      <aside class="kn-widget-rail space-y-3">
        <div class="rounded-lg border p-4">
          <h2 class="mb-3 text-sm font-medium">{{ t('connectors.overview') }}</h2>
          <dl class="space-y-2 text-sm">
            <div class="flex justify-between gap-3">
              <dt class="text-muted-foreground">{{ t('connectors.fieldDirection') }}</dt>
              <dd>
                {{
                  connector.direction === 'both'
                    ? t('connectors.directionBoth')
                    : connector.direction === 'push'
                      ? t('connectors.directionPush')
                      : t('connectors.directionPull')
                }}
              </dd>
            </div>
            <div class="flex justify-between gap-3">
              <dt class="text-muted-foreground">{{ t('connectors.fieldSchedule') }}</dt>
              <dd>
                {{
                  connector.syncIntervalMinutes
                    ? t(
                        'connectors.everyMinutes',
                        { count: connector.syncIntervalMinutes },
                        connector.syncIntervalMinutes,
                      )
                    : t('connectors.manualOnly')
                }}
              </dd>
            </div>
            <div class="flex justify-between gap-3">
              <dt class="text-muted-foreground">{{ t('connectors.fieldLastSync') }}</dt>
              <dd>
                <template v-if="connector.lastSyncedAt">
                  <span :title="formatDateTime(connector.lastSyncedAt)">
                    {{ relativeTime(connector.lastSyncedAt) }}
                  </span>
                </template>
                <span v-else class="text-muted-foreground">{{ t('connectors.never') }}</span>
              </dd>
            </div>
            <div v-if="connector.lastRun" class="flex justify-between gap-3">
              <dt class="text-muted-foreground">{{ t('connectors.fieldLastRun') }}</dt>
              <dd :class="RUN_STATUS_CLASS[connector.lastRun.status]">
                {{ t(RUN_STATUS_LABEL[connector.lastRun.status]) }}
              </dd>
            </div>
          </dl>

          <p v-if="connector.lastRun?.error" class="text-destructive mt-3 flex gap-1.5 text-xs">
            <CircleAlert class="mt-0.5 size-3.5 shrink-0" />
            {{ connector.lastRun.error.message }}
          </p>
        </div>

        <!-- What a reconcile supplies, read from the scope itself (#1690). The
             pipeline half of inheritance — its Override — lives in the Pipeline tab (#1737). -->
        <div v-if="canManage && connector.scopeId !== null && inherit" class="rounded-lg border p-4">
          <h2 class="mb-3 text-sm font-medium">{{ t('connectors.scopes.inherited', { scope: connector.scopeName ?? inherit.externalId }) }}</h2>
          <dl class="space-y-2 text-sm">
            <div class="flex justify-between gap-3">
              <dt class="text-muted-foreground">{{ t('connectors.syncMode') }}</dt>
              <dd>{{ t(SYNC_MODE_LABEL[inherit.settings.syncMode]) }}</dd>
            </div>
            <div class="flex justify-between gap-3">
              <dt class="text-muted-foreground">{{ t('connectors.conflict') }}</dt>
              <dd>{{ t(CONFLICT_LABEL[inherit.settings.conflict]) }}</dd>
            </div>
            <div class="flex justify-between gap-3">
              <dt class="text-muted-foreground">{{ t('connectors.acl.title') }}</dt>
              <dd>{{ t(`connectors.acl.mode.${inherit.settings.aclMode}`) }}</dd>
            </div>
            <div class="flex justify-between gap-3">
              <dt class="text-muted-foreground">{{ t('connectors.scopes.subdir') }}</dt>
              <dd class="min-w-0 truncate font-mono text-xs" :title="inherit.settings.subdir ?? undefined">
                {{ inherit.settings.subdir ?? t('connectors.scopes.subdirRoot') }}
              </dd>
            </div>
            <div class="flex justify-between gap-3">
              <dt class="text-muted-foreground">{{ t('connectors.fieldSchedule') }}</dt>
              <dd>
                {{
                  inherit.syncIntervalMinutes
                    ? t('connectors.everyMinutes', { count: inherit.syncIntervalMinutes }, inherit.syncIntervalMinutes)
                    : t('connectors.manualOnly')
                }}
              </dd>
            </div>
          </dl>
          <p class="text-muted-foreground mt-3 text-xs">{{ t('connectors.scopes.inheritedHint') }}</p>
        </div>

        <GithubAccessCard v-if="canManage && onGithub" :connector-id="connectorId" />
        <FigmaAccessCard v-if="canManage && connector.kind === 'figma'" :connector="connector" />
        <ConnectorGuidanceCard v-if="canManage && isRepository" :connector-id="connectorId" />

        <!-- Said once, on the connector, rather than as an empty state inside a
             tab that is not offered: the reason there is no Work items tab is a
             property of the connection, not of this moment. -->
        <p v-if="!connector.capabilities.tasks" class="text-muted-foreground px-1 text-xs">
          {{ t('connectors.workItemsUnsupported') }}
        </p>
      </aside>
    </template>

    <div :id="panelId(tab)" role="tabpanel" :aria-labelledby="tabId(tab)" class="min-w-0">
      <ConnectorWorkItems v-if="tab === 'work-items'" :connector-id="connectorId" :can-manage="canManage" />
      <ConnectorWiki v-else-if="tab === 'wiki'" :connector-id="connectorId" :can-edit="canContribute" />
      <ConnectorReleases v-else-if="tab === 'releases'" :connector-id="connectorId" />
      <ConnectorAccessMirroring v-else-if="tab === 'access'" :connector-id="connectorId" />
      <ConnectorTrackerSettings v-else-if="tab === 'tracker' && connector" :connector="connector" />
      <div v-else-if="tab === 'pipeline'" class="space-y-6">
        <PageState v-if="effective.isPending.value" state="loading" />
        <PageState v-else-if="effective.isError.value" state="error" :error="effective.error.value" />
        <template v-else>
          <!-- Inheritance (#1736): a scoped child runs the scope's pipeline until a
               person overrides it; Override saves today's document as its own. -->
          <div v-if="pipelineInherited" class="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3">
            <div class="min-w-0">
              <Badge variant="outline">
                {{ t('connectors.scopes.inherited', { scope: connector.scopeName ?? connector.scopeId ?? '' }) }}
              </Badge>
              <p class="text-muted-foreground mt-1 text-xs">{{ t('connectors.pipeline.inheritedHint') }}</p>
            </div>
            <Button
              size="sm"
              variant="outline"
              :disabled="savePipelineMutation.isPending.value"
              @click="overridePipeline"
            >
              {{ t('connectors.pipeline.override') }}
            </Button>
          </div>
          <PipelineEditor
            :pipeline="basePipeline"
            :plugins="approvedPlugins"
            :disabled="pipelineInherited"
            :saving="savePipelineMutation.isPending.value"
            @save="savePipeline"
          />
          <PipelineEffectiveView v-if="effectiveData" :response="effectiveData" />
          <PluginCandidatesCard :connector-id="connectorId" />
        </template>
      </div>

      <div v-else-if="tab === 'links'">
        <PageState v-if="links.isPending.value" state="loading" />
        <PageState v-else-if="!linkRows.length" state="empty" :title="t('connectors.linksEmpty')" />
        <PageScrollList
          v-else
          :items="linkRows"
          :item-key="(link) => link.id"
          :estimate-size="45"
          :has-more="links.hasNextPage.value"
          :loading-more="links.isFetchingNextPage.value"
          :label="t('connectors.tabLinks')"
          @load-more="nextPage(links)"
        >
          <template #default="{ item: link }">
          <div class="flex items-center justify-between gap-3 p-3 text-sm">
            <RouterLink :to="`/documents/${link.documentId}`" class="min-w-0 truncate hover:underline">
              {{ link.documentTitle ?? link.externalTitle ?? link.externalId }}
            </RouterLink>
            <a
              v-if="link.externalUrl"
              :href="link.externalUrl"
              target="_blank"
              rel="noopener noreferrer"
              class="text-muted-foreground shrink-0 text-xs hover:underline"
            >
              {{ t('connectors.openExternal') }}
            </a>
          </div>
          </template>
        </PageScrollList>
      </div>

      <div v-else>
        <PageState v-if="runs.isPending.value" state="loading" />
        <PageState v-else-if="!runRows.length" state="empty" :title="t('connectors.runsEmpty')" />
        <PageScrollList
          v-else
          :items="runRows"
          :item-key="(run) => run.id"
          :estimate-size="45"
          :has-more="runs.hasNextPage.value"
          :loading-more="runs.isFetchingNextPage.value"
          :label="t('connectors.tabRuns')"
          @load-more="nextPage(runs)"
        >
          <template #default="{ item: run }">
          <div class="flex items-center justify-between gap-3 p-3 text-sm">
            <RouterLink :to="`/settings/connectors/runs/${run.id}`" class="min-w-0 hover:underline">
              <span :class="RUN_STATUS_CLASS[run.status]">{{ t(RUN_STATUS_LABEL[run.status]) }}</span>
              <span class="text-muted-foreground ml-2 text-xs">
                {{ t('connectors.runCounts', { created: run.created, updated: run.updated, skipped: run.skipped }) }}
              </span>
            </RouterLink>
            <span class="text-muted-foreground shrink-0 text-xs" :title="formatDateTime(run.createdAt)">
              {{ relativeTime(run.createdAt) }}
            </span>
          </div>
          </template>
        </PageScrollList>
      </div>
    </div>
  </PageLayout>
</template>
