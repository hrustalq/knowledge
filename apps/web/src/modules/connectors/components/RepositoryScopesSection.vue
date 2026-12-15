<script setup lang="ts">
/**
 * The **Repository scopes** section of the Connections tab (#1690,
 * docs/features/91 § What a person sees).
 *
 * A scope belongs to a connection, so the tab reads one scope list per
 * repository-hosting account and flattens them — one query per connection,
 * through the same cache the account list above it already filled. A scope
 * nobody has created renders nothing at all; a connection whose read failed
 * gets a line that says so, because "no scopes" and "could not ask" are
 * different answers and the tab must not dress one as the other.
 *
 * Editing happens in place: the card becomes the same form the connect flow
 * uses, with the scope's own values as its base. The section owns the
 * invalidation: a saved template or an apply makes the scope list and every
 * child view (the connector page, its effective pipeline) stale.
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQueries, useQuery, useQueryClient } from '@tanstack/vue-query'
import type { ConnectionNamespace, ConnectionSummary, ConnectorScopeSummary, ListConnectionsResponse, ListConnectorScopesResponse } from '@knowledge/contracts'
import { apiQueryOptions } from '@/shared/api/queries'
import { errorMessage } from '@/shared/api/errors'
import { getWorkspaceId } from '@/shared/api/api'
import { providerMeta, RepositoryScopeCard, RepositoryScopeForm } from '@/entities/connector'

const props = defineProps<{ canManage: boolean }>()

const { t } = useI18n()
const workspaceId = getWorkspaceId()

const connectionsQuery = useQuery(apiQueryOptions('/v1/connections', { query: { workspaceId } }))
/** Scopes exist only for a provider with a repository tree; every other account is not asked. */
const repoConnections = computed(() =>
  ((connectionsQuery.data.value as ListConnectionsResponse | undefined)?.connections ?? []).filter(
    (connection) => connection.provider === 'gitlab' || connection.provider === 'github',
  ),
)

const scopeResults = useQueries({
  queries: computed(() => repoConnections.value.map((connection) => apiQueryOptions('/v1/connections/{id}/scopes', { path: { id: connection.id } }))),
})

interface ScopeRow {
  scope: ConnectorScopeSummary
  connection: ConnectionSummary
}
/** One row per scope, paired with the account it reads through; the query order is the connection order. */
const rows = computed<ScopeRow[]>(() => {
  const out: ScopeRow[] = []
  repoConnections.value.forEach((connection, index) => {
    const answer = scopeResults.value[index]?.data as ListConnectorScopesResponse | undefined
    for (const scope of answer?.scopes ?? []) out.push({ scope, connection })
  })
  return out
})
/** The connections whose scope list could not be read — an error line each, never a silent gap. */
const failed = computed(() =>
  repoConnections.value.filter((_connection, index) => scopeResults.value[index]?.isError === true),
)
const shows = computed(() => connectionsQuery.isError.value || failed.value.length > 0 || rows.value.length > 0)

function accountName(connection: ConnectionSummary): string {
  return connection.accountLabel ?? providerMeta(connection.provider).label ?? connection.provider
}

/** The edit form reads a namespace object, and a stored scope is one without the tree's extra fields. */
function nodeOf(scope: ConnectorScopeSummary): ConnectionNamespace {
  return { id: scope.externalId, label: scope.externalId, type: scope.scopeType, hasChildren: false, projectCount: null, url: null }
}

const editing = ref<string | null>(null)
const queryClient = useQueryClient()

/**
 * A template edit changes the scope row; an Apply also rewrites children. Both
 * invalidate the scope lists and every connector view — a child's detail and its
 * effective pipeline read the pipeline that just moved.
 */
function refreshFamilies() {
  void queryClient.invalidateQueries({ queryKey: ['/v1/scopes'] })
  void queryClient.invalidateQueries({ queryKey: ['/v1/connections/{id}/scopes'] })
  void queryClient.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith('/v1/connectors') })
}

function stopEditing() {
  editing.value = null
}
/**
 * A delete of another row is not this form's to close: an open edit keeps its
 * unsaved filters until the person saves or backs out of it.
 */
function onDeleted(scopeId: string) {
  if (editing.value === scopeId) stopEditing()
}
</script>

<template>
  <section v-if="shows" class="space-y-3" :aria-label="t('connectors.scopes.title')">
    <div class="flex flex-wrap items-baseline justify-between gap-3 border-b pb-3">
      <h2 class="text-sm font-medium">{{ t('connectors.scopes.title') }}</h2>
      <p class="text-muted-foreground max-w-prose text-sm">{{ t('connectors.scopes.intro') }}</p>
    </div>

    <p v-if="connectionsQuery.isError.value" role="alert" class="text-destructive text-sm">
      {{ errorMessage(connectionsQuery.error.value, t) }}
    </p>
    <p v-for="connection in failed" :key="connection.id" role="alert" class="text-destructive text-sm">
      {{ t('connectors.scopes.readFailed', { account: accountName(connection) }) }}
    </p>

    <div class="space-y-3">
      <!-- The edited row renders the same form in its own place, keyed by the row: a
           switch from one scope to another mounts a fresh instance, never the last one's values. -->
      <template v-for="row in rows" :key="row.scope.id">
        <RepositoryScopeForm
          v-if="editing === row.scope.id"
          :connection="row.connection"
          :kind="row.scope.kind"
          :node="nodeOf(row.scope)"
          :scope="row.scope"
          @saved="stopEditing"
          @changed="refreshFamilies"
          @cancel="stopEditing"
        />
        <RepositoryScopeCard
          v-else
          :scope="row.scope"
          :connection="row.connection"
          :can-manage="props.canManage"
          @edit="editing = row.scope.id"
          @deleted="onDeleted"
          @applied="refreshFamilies"
        />
      </template>
    </div>
  </section>
</template>
