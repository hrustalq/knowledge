<script setup lang="ts">
/**
 * Link what a connection reaches to projects (#564). Each picked resource
 * gets one or more destinations, and every resource↔project pair becomes its
 * own connector — 1-1, one repository into two projects from two folders,
 * several spaces into one project. Nothing here deletes: a pair already
 * linked is shown, and removing one is the connector's own delete.
 *
 * A kind the connection can list (repositories, spaces, Jira projects, Notion
 * databases) is a searchable list; any other kind is the typed fields it has
 * always had, as many entries as needed.
 */
import { computed, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/vue-query'
import { refDebounced } from '@vueuse/core'
import { Loader2, Lock, Plus, Search, X, ArrowLeft } from 'lucide-vue-next'
import {
  CONNECTOR_RESOURCE_KEYS,
  connectionKindsFor,
  connectorKindInfo,
  type CodeLinksResponse,
  type ConnectionLinkResult,
  type ConnectionNamespace,
  type ConnectionResource,
  type ConnectionResourcesResponse,
  type ConnectionSummary,
  type ConnectorKind,
  type ConnectorScopeKind,
  type ConnectorScopeSummary,
  type ListConnectorsResponse,
} from '@knowledge/contracts'
import { api } from '@/shared/api/client'
import { apiQueryOptions } from '@/shared/api/queries'
import { errorMessage } from '@/shared/api/errors'
import { Button } from '@knowledge/ui/button'
import { Checkbox } from '@knowledge/ui/checkbox'
import { Input } from '@knowledge/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@knowledge/ui/select'
import { getWorkspaceId, relativeTime } from '@/shared/api/api'
import { INTERCOM_REGIONS } from '@/entities/connector/model/connection-providers'
import { useProjectsStore } from '@/stores/projects'
import CodeLinksList from './CodeLinksList.vue'
import ConnectionBranchSelect from './ConnectionBranchSelect.vue'
import ConnectionNamespaceTree from './ConnectionNamespaceTree.vue'
import RepositoryScopeCard from './RepositoryScopeCard.vue'
import RepositoryScopeForm from './RepositoryScopeForm.vue'
import { crumbs } from '../model/namespace-tree'

const props = defineProps<{ connection: ConnectionSummary; projectId?: string }>()
const emit = defineEmits<{ linked: [ConnectionLinkResult[]]; skip: [] }>()

const { t } = useI18n()
const workspaceId = getWorkspaceId()
const projects = useProjectsStore()
if (!projects.loaded) void projects.fetchList()

const kinds = computed(() => connectionKindsFor(props.connection.provider))
const kind = ref<ConnectorKind>(kinds.value[0])
const isRepo = computed(() => kind.value === 'codebase' || kind.value === 'markdown-git')

const supportsIndex = computed(() => kind.value === 'codebase' && ['github', 'gitlab'].includes(props.connection.provider))
const publish = ref(false)
const indexOnly = computed(() => supportsIndex.value && !publish.value)
const saved = ref(false)
const queryClient = useQueryClient()
function refreshLinks() {
  void indexes.refetch()
  void queryClient.invalidateQueries({ queryKey: ['/v1/connections'] })
  void queryClient.invalidateQueries({ queryKey: ['/v1/documents/{id}/component/usages'] })
}
const indexes = useQuery(computed(() => ({
  ...apiQueryOptions('/v1/connections/{id}/code-links', { path: { id: props.connection.id } }),
  enabled: supportsIndex.value,
  refetchInterval: (query: { state: { data?: CodeLinksResponse } }) => query.state.data?.links.some(link => link.status === 'indexing') ? 3000 : false,
})))
const codeLinks = computed(() => indexes.data.value?.links ?? [])

// --- what the connection reaches ---

const search = ref('')
const q = refDebounced(search, 300)
/** The tree's choice: null is **All repositories**, today's namespace-less flat listing. */
const selected = ref<ConnectionNamespace | null>(null)
/**
 * What the namespaces read says about the tree. `null` while it decides, and
 * after a transport failure, so the two panes render with the tree's own error
 * and the list beside them stays usable; `false` is a kind with no tree, which
 * keeps today's single flat listing.
 */
const treeListable = ref<boolean | null>(null)
const twoPane = computed(() => isRepo.value && treeListable.value !== false)
const trail = computed(() => (selected.value ? crumbs(selected.value.id) : []))

/**
 * The selected node's repositories, page by page. The API reads `page` only
 * with a namespace, so **All repositories** asks today's flat, one-page
 * listing; the next page exists only where the server answered `hasMore`.
 */
const resourcesQuery = useInfiniteQuery(
  computed(() => {
    const namespace = selected.value?.id ?? null
    return {
      // The url template first, so an invalidation by family prefix still reaches this entry.
      queryKey: ['/v1/connections/{id}/resources', { path: { id: props.connection.id }, query: { kind: kind.value, namespace, q: q.value } }, 'pages'] as const,
      queryFn: ({ signal, pageParam }: { signal: AbortSignal; pageParam: number }) => {
        const query: { kind: ConnectorKind; q: string; namespace?: string; page?: number } = { kind: kind.value, q: q.value }
        if (namespace) {
          query.namespace = namespace
          query.page = pageParam
        }
        return api.get('/v1/connections/{id}/resources', { path: { id: props.connection.id }, query, signal })
      },
      initialPageParam: 1,
      getNextPageParam: (last: ConnectionResourcesResponse) => (last.hasMore ? (last.page ?? 1) + 1 : undefined),
    }
  }),
)
const pages = computed(() => (resourcesQuery.data.value?.pages ?? []) as ConnectionResourcesResponse[])
/** A node's list accumulates the pages asked for; the flat listing is one page by construction. */
const resources = computed(() => pages.value.flatMap((page) => page.resources))
const firstPage = computed(() => pages.value[0])
const listable = computed(() => firstPage.value?.listable ?? true)
const listError = computed(() => firstPage.value?.error ?? null)
/** The page cap stopped a listing that had more — a sentence, not an error. */
const truncated = computed(() => pages.value.some((page) => page.truncated === true))
const hasMore = computed(() => selected.value !== null && resourcesQuery.hasNextPage.value)
function loadMore() {
  if (hasMore.value && !resourcesQuery.isFetchingNextPage.value) void resourcesQuery.fetchNextPage()
}

/** The connectors already reading through this connection — the pairs that exist. */
const connectors = useQuery(apiQueryOptions('/v1/connectors', { query: { workspaceId } }))
const linked = computed(() =>
  ((connectors.data.value as ListConnectorsResponse | undefined)?.connectors ?? []).filter((c) => c.connectionId === props.connection.id),
)
const projectName = (id: string) => projects.items.find((p) => p.projectId === id)?.name ?? id

// --- picks: a resource (or a typed entry) and where it lands ---

const scopes = ['workspace', 'project', 'document'] as const
interface Destination {
  scope: typeof scopes[number]
  documentId: string
  projectId: string
  folder: string
}
interface Pick {
  key: string
  label: string
  resource: ConnectionResource | null
  config: Record<string, string>
  branch: string
  destinations: Destination[]
}
const picks = reactive<Pick[]>([])
// Started from a project's page, that project; otherwise a deliberate choice, never a guess.
const destination = (): Destination => ({
  scope: props.projectId ? 'project' : 'workspace', projectId: props.projectId ?? '', documentId: '', folder: '',
})
const nav = useQuery(computed(() => ({
  ...apiQueryOptions('/v1/documents/nav', { query: { workspaceId } }),
  enabled: indexOnly.value && (codeLinks.value.some(l => l.documentId) || picks.some(p => p.destinations.some(d => d.scope === 'document'))),
})))
const documents = computed(() => nav.data.value?.pages ?? [])
const documentName = (id: string) => documents.value.find(p => p.documentId === id)?.title ?? id
/** A typed repository URL is on the connection's own host, so say so rather than github.com. */
function placeholderOf(field: { key: string; placeholder?: string }): string | undefined {
  return field.key === 'repoUrl' && props.connection.site ? `${props.connection.site}/group/repository` : field.placeholder
}

function picked(resource: ConnectionResource) {
  return picks.some((p) => p.key === resource.id)
}
function toggle(resource: ConnectionResource) {
  const at = picks.findIndex((p) => p.key === resource.id)
  if (at >= 0) picks.splice(at, 1)
  else picks.push({ key: resource.id, label: resource.label, resource, config: { ...resource.config }, branch: '', destinations: [destination()] })
}

/** Typed fields: the kind's own text fields, minus the long tail the connector page sets later. */
const LATER = new Set(['apiSpecs', 'maxModules', 'figmaTokenExpires'])
const typedFields = computed(() =>
  (connectorKindInfo(kind.value)?.fields ?? []).filter(
    (f) => f.kind === 'text' && !LATER.has(f.key) && !(isRepo.value && (f.key === 'branch' || f.key === 'subdir')),
  ),
)
/** What a typed entry starts with: the connection already fixes the site (or region). */
function seed(): Record<string, string> {
  const site = props.connection.site ?? ''
  const region = Object.entries(INTERCOM_REGIONS).find(([, host]) => host === site)?.[0]
  if (kind.value === 'intercom') return region ? { region } : {}
  if (kind.value === 'zendesk' || kind.value === 'confluence-server') return { baseUrl: site }
  if (kind.value === 'confluence') return { baseUrl: `${site}/wiki` }
  if (kind.value === 'jira') return { baseUrl: site }
  return {}
}
function addTyped() {
  picks.push({ key: `typed-${picks.length}-${Date.now()}`, label: '', resource: null, config: seed(), branch: '', destinations: [destination()] })
}

// --- the scope sub-view: the selected namespace bound to a project, instead of hand-picked rows ---

/** The node **Link this group/org** was pressed for: the form is open for it. */
const scopeNode = ref<ConnectionNamespace | null>(null)
/** The scope being edited from this step's card. */
const scopeEdit = ref<ConnectorScopeSummary | null>(null)
/** The scope just created here — its card replaces the form until Back (decision 1). */
const scopeCard = ref<ConnectorScopeSummary | null>(null)
const scopeOpen = computed(() => scopeNode.value !== null || scopeEdit.value !== null || scopeCard.value !== null)
/** The form's read-only namespace header: the chosen node, or the scope's own id when editing. */
const scopeFormNode = computed(() => (scopeEdit.value ? namespaceOf(scopeEdit.value) : scopeNode.value))
/**
 * The form's kind is a scope kind. The tree it opens from renders only for
 * `codebase` / `markdown-git`, which are exactly the scope kinds; an edit
 * always carries the stored one.
 */
const scopeFormKind = computed<ConnectorScopeKind>(() => {
  if (scopeEdit.value) return scopeEdit.value.kind
  return kind.value === 'markdown-git' ? 'markdown-git' : 'codebase'
})

/** A stored scope as the namespace object the form reads — its own id and kind, never a guess. */
function namespaceOf(scope: ConnectorScopeSummary): ConnectionNamespace {
  return { id: scope.externalId, label: scope.externalId, type: scope.scopeType, hasChildren: false, projectCount: null, url: null }
}

function openScope() {
  if (!selected.value) return
  scopeEdit.value = null
  scopeCard.value = null
  scopeNode.value = selected.value
}
/**
 * Back to the tree and the list, with every piece of state they had: the picks
 * live outside this branch, so nothing here rebuilt them.
 */
function closeScope() {
  scopeNode.value = null
  scopeEdit.value = null
  scopeCard.value = null
}
function scopeCreated(scope: ConnectorScopeSummary) {
  scopeNode.value = null
  scopeCard.value = scope
}
function scopeSaved(scope: ConnectorScopeSummary) {
  scopeEdit.value = null
  scopeCard.value = scope
}
function scopeEditOpen(scope: ConnectorScopeSummary) {
  scopeCard.value = null
  scopeNode.value = null
  scopeEdit.value = scope
}

watch(kind, () => {
  picks.splice(0)
  selected.value = null
  treeListable.value = null
  search.value = ''
  closeScope()
})
// A kind with no listing opens with one entry to fill in, not an empty screen.
watch(listable, (yes) => {
  if (!yes && !picks.length) addTyped()
})

// --- submit ---

const pairs = computed(() =>
  picks.flatMap((p) =>
    p.destinations
      .filter((d) => d.projectId)
      .map((d) => ({
        kind: kind.value,
        projectId: d.projectId,
        // The folder is part of the name: one repository into one project from two folders is two connectors.
        label: `${p.label || labelOf(p.config)}${isRepo.value && d.folder.trim() ? ` (${d.folder.trim().replace(/^\/+|\/+$/g, '')})` : ''}`,
        config: {
          ...p.config,
          ...(isRepo.value && p.branch ? { branch: p.branch } : {}),
          ...(isRepo.value && d.folder.trim() ? { subdir: d.folder.trim().replace(/^\/+|\/+$/g, '') } : {}),
        },
      })),
  ),
)
/** A typed entry's name is its first resource value: the repo path, the space key, the tag. */
function labelOf(config: Record<string, string>): string {
  const first = CONNECTOR_RESOURCE_KEYS[kind.value].map((k) => config[k]?.trim()).find(Boolean) ?? kind.value
  return first.replace(/^https?:\/\/[^/]+\//, '')
}
const codeRequests = computed(() => picks.flatMap(p => p.destinations.map(d => ({
  repoUrl: p.config.repoUrl?.trim(), scope: d.scope, branch: p.branch.trim(), folder: d.folder.trim(),
  ...(d.scope !== 'workspace' && { projectId: d.projectId }),
  ...(d.scope === 'document' && { documentId: d.documentId }),
}))))
const ready = computed(() => {
  if (indexOnly.value) return codeRequests.value.length > 0 && codeRequests.value.every(r =>
    r.repoUrl && (r.scope === 'workspace' || r.projectId) && (r.scope !== 'document' || r.documentId))
  return pairs.value.length > 0 && picks.every((p) => p.resource || typedFields.value.every((f) => !f.required || p.config[f.key]?.trim()))
})

const saving = ref(false)
const error = ref<string | null>(null)
async function link() {
  saving.value = true
  error.value = null
  try {
    if (indexOnly.value) {
      saved.value = false
      for (const body of codeRequests.value) {
        await api.post('/v1/connections/{id}/code-links', { path: { id: props.connection.id }, body })
      }
      saved.value = true
      picks.splice(0)
      if (!listable.value) addTyped()
      return
    }
    const res = await api.post('/v1/connections/{id}/links', { path: { id: props.connection.id }, body: { links: pairs.value } })
    emit('linked', res.results)
  } catch (e) {
    error.value = errorMessage(e, t)
  } finally {
    if (indexOnly.value) refreshLinks()
    saving.value = false
  }
}
</script>

<template>
  <div class="space-y-4">
    <!-- One provider can feed two kinds: code or prose from one repository, Confluence or Jira from one site. -->
    <div v-if="kinds.length > 1" role="group" :aria-label="t('connectors.link.kindLabel')" class="bg-muted inline-flex rounded-lg p-0.5">
      <button
        v-for="k in kinds"
        :key="k"
        type="button"
        :aria-pressed="kind === k"
        class="focus-visible:ring-ring rounded-md px-3 py-1.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:outline-none"
        :class="kind === k ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
        @click="kind = k"
      >
        {{ connectorKindInfo(k)?.label ?? k }}
      </button>
    </div>

    <template v-if="supportsIndex && !scopeOpen">
      <label class="flex cursor-pointer items-center gap-2 text-sm">
        <Checkbox v-model="publish" :disabled="saving" />
        {{ t('connectors.link.code.publish') }}
      </label>
      <p class="text-muted-foreground text-xs">{{ t(publish ? 'connectors.link.code.publishHint' : 'connectors.link.code.hint') }}</p>
      <template v-if="indexOnly">
        <p v-if="indexes.isError.value" role="alert" class="text-destructive text-xs">{{ errorMessage(indexes.error.value, t) }}</p>
        <CodeLinksList :links="codeLinks" :connection-id="connection.id" :project-name="projectName" :document-name="documentName" @changed="refreshLinks" />
      </template>
    </template>

    <details v-if="linked.length" class="rounded-lg border px-3 py-2 text-xs">
      <summary class="text-muted-foreground hover:text-foreground cursor-pointer select-none">
        {{ t('connectors.link.alreadyLinked', { count: linked.length }, linked.length) }}
      </summary>
      <ul class="mt-2 space-y-1">
        <li v-for="c in linked" :key="c.id" class="flex min-w-0 items-center gap-1.5">
          <RouterLink :to="`/settings/connectors/${c.id}`" class="truncate underline-offset-2 hover:underline">{{ c.name }}</RouterLink>
          <span class="text-muted-foreground shrink-0">→ {{ projectName(c.projectId) }}</span>
        </li>
      </ul>
    </details>

    <!-- A namespace bound to a project: the form, then that scope's card, in place of the tree + list.
         The dialog stays open (decision 1): a card here is the end of this sub-view, never its `done` step. -->
    <template v-if="scopeCard">
      <RepositoryScopeCard :scope="scopeCard" :connection="connection" :can-manage="true" @edit="scopeEditOpen(scopeCard)" @deleted="closeScope" />
      <div>
        <Button variant="outline" size="sm" @click="closeScope">
          <ArrowLeft class="size-3.5" aria-hidden="true" /> {{ t('connectors.scopes.backToRepositories') }}
        </Button>
      </div>
    </template>
    <RepositoryScopeForm
      v-else-if="scopeFormNode"
      :connection="connection"
      :kind="scopeFormKind"
      :node="scopeFormNode"
      :project-id="projectId"
      :scope="scopeEdit ?? undefined"
      @created="scopeCreated"
      @saved="scopeSaved"
      @cancel="closeScope"
    />

    <!-- A listable kind: the namespace tree beside the list, or today's flat listing alone. -->
    <template v-else-if="listable">
      <div :class="twoPane ? 'grid gap-3 sm:grid-cols-[minmax(10rem,14rem)_minmax(0,1fr)]' : 'space-y-3'">
        <div v-if="isRepo" class="min-w-0 space-y-2">
          <ConnectionNamespaceTree
            :key="`${connection.id}:${kind}`"
            v-model:selected="selected"
            :connection-id="connection.id"
            :kind="kind"
            @listable="treeListable = $event"
          />
          <!-- The other half of the picker: the whole node as a scope, rather than its rows one by one. -->
          <Button v-if="selected && !indexOnly" size="sm" variant="outline" class="w-full" @click="openScope">
            {{ selected.type === 'user' ? t('connectors.scopes.linkAccount') : t('connectors.scopes.linkNamespace') }}
          </Button>
        </div>

        <div class="min-w-0 space-y-2">
          <label class="relative block">
            <span class="sr-only">{{ t('connectors.link.search') }}</span>
            <Search class="text-muted-foreground pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2" aria-hidden="true" />
            <Input v-model="search" type="search" class="ps-8" :placeholder="t('connectors.link.search')" />
          </label>

          <!-- The selected node's path, with **All repositories** as its root and the way back. -->
          <nav v-if="twoPane" :aria-label="t('connectors.link.tree.breadcrumb')" class="text-muted-foreground flex min-w-0 flex-wrap items-center gap-1 text-xs">
            <button type="button" class="hover:text-foreground underline-offset-2 hover:underline" @click="selected = null">
              {{ t('connectors.link.tree.allRepositories') }}
            </button>
            <template v-for="(crumb, i) in trail" :key="i">
              <span aria-hidden="true">/</span>
              <span class="truncate" :class="i === trail.length - 1 ? 'text-foreground font-medium' : ''" :title="crumb">{{ crumb }}</span>
            </template>
          </nav>

          <div class="rounded-lg border">
            <div class="max-h-64 overflow-y-auto">
              <div v-if="resourcesQuery.isPending.value" class="text-muted-foreground flex items-center gap-2 p-3 text-sm">
                <Loader2 class="size-4 animate-spin" aria-hidden="true" /> {{ t('connectors.link.loading') }}
              </div>
              <p v-else-if="listError" class="text-destructive p-3 text-xs" role="alert">{{ listError }}</p>
              <p v-else-if="!resources.length" class="text-muted-foreground p-3 text-sm">
                {{ q ? t('connectors.link.none') : t('connectors.link.tree.noRepositories') }}
              </p>
              <ul v-else class="divide-y">
                <li v-for="r in resources" :key="r.id">
                  <label class="hover:bg-muted/60 flex cursor-pointer items-start gap-2.5 px-3 py-2">
                    <Checkbox :model-value="picked(r)" class="mt-0.5" @update:model-value="toggle(r)" />
                    <span class="min-w-0 flex-1">
                      <span class="flex min-w-0 items-center gap-1.5 text-sm">
                        <span class="truncate" :class="{ 'font-mono text-xs': isRepo }" :title="r.label">{{ r.label }}</span>
                        <Lock v-if="r.private" class="text-muted-foreground size-3 shrink-0" :aria-label="t('connectors.link.private')" />
                      </span>
                      <span class="text-muted-foreground block truncate text-xs">
                        <template v-if="r.defaultBranch">{{ r.defaultBranch }}</template>
                        <template v-if="r.defaultBranch && r.updatedAt"> · </template>
                        <template v-if="r.updatedAt">{{ relativeTime(r.updatedAt) }}</template>
                        <template v-if="r.description && !r.defaultBranch"> {{ r.description }}</template>
                      </span>
                    </span>
                  </label>
                </li>
              </ul>
            </div>
            <!-- Paging exists only under a namespace: the flat listing is one page by construction. -->
            <div v-if="hasMore" class="border-t p-2 text-center">
              <Button size="sm" variant="ghost" :disabled="resourcesQuery.isFetchingNextPage.value" @click="loadMore">
                <Loader2 v-if="resourcesQuery.isFetchingNextPage.value" class="size-4 animate-spin" aria-hidden="true" />
                {{ t('connectors.link.tree.loadMore') }}
              </Button>
            </div>
          </div>
          <p v-if="truncated" class="text-muted-foreground text-xs" role="status">{{ t('connectors.link.tree.truncated') }}</p>
        </div>
      </div>
    </template>

    <!-- Nowhere to land: say so before anyone fills in a form that cannot be sent. -->
    <p v-if="!indexOnly && projects.loaded && !projects.items.length" class="text-panel-warning-ink text-sm" role="status">
      {{ t('connectors.link.noProjects') }}
      <RouterLink to="/settings/projects" class="underline underline-offset-2">{{ t('connectors.link.createProject') }}</RouterLink>
    </p>

    <!-- Each pick and where it lands. Picks are listed in the order they were made.
         They are hidden while a scope sub-view is open: the rows unmount, but their
         state lives in `picks`, so Back returns to every row exactly as it was left. -->
    <section v-if="picks.length && !scopeOpen" class="space-y-3">
      <h3 class="text-sm font-medium">{{ t(indexOnly ? 'connectors.link.code.scope' : 'connectors.link.destinations') }}</h3>
      <div v-for="(p, i) in picks" :key="p.key" class="space-y-2.5 rounded-lg border p-3">
        <div class="flex min-w-0 items-center gap-2">
          <p v-if="p.resource" class="min-w-0 flex-1 truncate text-sm font-medium" :class="{ 'font-mono text-xs': isRepo }" :title="p.label">
            {{ p.label }}
          </p>
          <p v-else class="text-muted-foreground min-w-0 flex-1 text-xs">{{ t('connectors.link.typedEntry', { n: i + 1 }) }}</p>
          <Button size="sm" variant="ghost" class="size-7 p-0" :aria-label="t('connectors.link.removePick')" @click="picks.splice(i, 1)">
            <X class="size-3.5" />
          </Button>
        </div>

        <!-- Typed fields, for a kind the connection cannot list. -->
        <div v-if="!p.resource" class="grid gap-2 sm:grid-cols-2">
          <label v-for="f in typedFields" :key="f.key" class="block min-w-0 space-y-1">
            <span class="text-muted-foreground text-xs">{{ f.label }}<template v-if="f.required"> *</template></span>
            <Input v-model="p.config[f.key]" class="h-8 text-xs" :placeholder="placeholderOf(f)" :required="f.required" />
          </label>
        </div>

        <ConnectionBranchSelect
          v-if="p.resource && isRepo"
          v-model="p.branch"
          :connection-id="connection.id"
          :repo="p.resource.id"
          :default-branch="p.resource.defaultBranch"
          :label="t('connectors.link.branch')"
        />
        <label v-if="!p.resource && isRepo" class="block space-y-1">
          <span class="text-muted-foreground text-xs">{{ t('connectors.link.branch') }}</span>
          <Input v-model="p.branch" class="h-8 font-mono text-xs" :placeholder="t('connectors.link.code.default')" />
        </label>
        <label v-if="p.resource && kind === 'jira'" class="block space-y-1">
          <span class="text-muted-foreground text-xs">{{ t('connectors.link.jql') }}</span>
          <Input v-model="p.config.jql" class="h-8 font-mono text-xs" />
        </label>

        <!-- Where it lands: one row per project. Same resource, two projects, two folders is two connectors. -->
        <div class="space-y-1.5">
          <div v-for="(d, j) in p.destinations" :key="j" class="relative flex min-w-0 flex-wrap items-end gap-2">
            <label v-if="indexOnly" class="block min-w-0 flex-1 basis-full space-y-1 sm:basis-32" :class="{ 'max-sm:pe-10': p.destinations.length > 1 }">
              <span class="text-muted-foreground text-xs">{{ t('connectors.link.code.scope') }}</span>
              <Select v-model="d.scope">
                <SelectTrigger class="h-8 w-full text-xs"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem v-for="scope in scopes" :key="scope" :value="scope">{{ t(`connectors.link.code.${scope}`) }}</SelectItem>
                </SelectContent>
              </Select>
            </label>
            <label v-if="!indexOnly || d.scope !== 'workspace'" class="block min-w-0 flex-1 basis-40 space-y-1">
              <span class="text-muted-foreground text-xs">{{ t('connectors.link.project') }}</span>
              <Select v-model="d.projectId" @update:model-value="d.documentId = ''">
                <SelectTrigger class="h-8 w-full min-w-0 text-xs"><SelectValue :placeholder="t('connectors.link.pickProject')" /></SelectTrigger>
                <SelectContent>
                  <SelectItem v-for="proj in projects.items" :key="proj.projectId" :value="proj.projectId">{{ proj.name }}</SelectItem>
                </SelectContent>
              </Select>
            </label>
            <label v-if="indexOnly && d.scope === 'document'" class="block min-w-0 flex-1 basis-44 space-y-1">
              <span class="text-muted-foreground text-xs">{{ t('connectors.link.code.document') }}</span>
              <Select v-model="d.documentId" :disabled="!d.projectId || nav.isPending.value">
                <SelectTrigger class="h-8 w-full min-w-0 text-xs"><SelectValue :placeholder="t('connectors.link.code.choose')" /></SelectTrigger>
                <SelectContent>
                  <SelectItem v-for="page in documents.filter(doc => doc.projectId === d.projectId)" :key="page.documentId" :value="page.documentId">{{ page.title }} · {{ page.slug }}</SelectItem>
                </SelectContent>
              </Select>
              <span v-if="nav.isError.value" role="alert" class="text-destructive text-xs">{{ errorMessage(nav.error.value, t) }}</span>
            </label>
            <label v-if="isRepo" class="block min-w-0 flex-1 basis-32 space-y-1">
              <span class="text-muted-foreground text-xs">{{ t('connectors.link.folder') }}</span>
              <Input v-model="d.folder" class="h-8 font-mono text-xs" :placeholder="t('connectors.link.folderPlaceholder')" />
            </label>
            <Button
              v-if="p.destinations.length > 1"
              size="sm"
              variant="ghost"
              class="size-8 p-0"
              :class="{ 'max-sm:absolute max-sm:end-0 max-sm:top-5': indexOnly }"
              :aria-label="t(indexOnly ? 'connectors.link.code.unlink' : 'connectors.link.removeDestination')"
              @click="p.destinations.splice(j, 1)"
            >
              <X class="size-3.5" />
            </Button>
          </div>
          <button type="button" class="text-muted-foreground hover:text-foreground flex items-center gap-1 text-xs" @click="p.destinations.push(destination())">
            <Plus class="size-3" aria-hidden="true" /> {{ t(indexOnly ? 'connectors.link.code.add' : 'connectors.link.addDestination') }}
          </button>
        </div>
      </div>
    </section>

    <button v-if="!listable" type="button" class="text-muted-foreground hover:text-foreground flex items-center gap-1 text-xs" @click="addTyped">
      <Plus class="size-3" aria-hidden="true" /> {{ t('connectors.link.addTyped') }}
    </button>

    <p v-if="saved && indexOnly && !error" class="text-sm" role="status">{{ t('connectors.link.code.saved') }}</p>
    <p v-if="error" class="text-destructive text-xs" role="alert">{{ error }}</p>
    <div v-if="!scopeOpen" class="flex flex-wrap items-center justify-end gap-2">
      <Button variant="ghost" @click="emit('skip')">{{ t(saved && indexOnly ? 'connectors.link.code.done' : 'connectors.link.skip') }}</Button>
      <Button :disabled="!ready || saving" @click="link">
        <Loader2 v-if="saving" class="size-4 animate-spin" aria-hidden="true" />
        {{ indexOnly ? t('connectors.link.code.submit') : t('connectors.link.submit', { count: pairs.length }, pairs.length) }}
      </Button>
    </div>
  </div>
</template>
