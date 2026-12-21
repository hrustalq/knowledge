<script setup lang="ts">
/**
 * The pages landing.
 *
 * A knowledge base's index used to be a tree, which answers "where does this
 * page live" and nothing else. But containment is the least interesting thing
 * about a store whose whole premise is typed relations with provenance: the
 * questions people actually arrive with are which pages are load-bearing, what
 * clusters around what, and what nothing points at. A graph answers all three
 * at a glance and a tree answers none of them.
 *
 * So the graph leads and the tree stays. It stays because PRODUCT.md is
 * explicit that the graph must never be the only route to a piece of
 * information, and because "show me everything alphabetically" is a real
 * question a force layout is bad at. The switcher is the whole compromise, and
 * the choice sticks.
 *
 * All three views take the full width. This is an index, not prose: the measure
 * rule protects reading, and a column of titles centred in a wide window just
 * wastes the room the graph needs and the list can use.
 */
import { computed, onMounted, onServerPrefetch, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink, useRoute } from 'vue-router'
import { useVirtualizer } from '@tanstack/vue-virtual'
import { useQueryClient } from '@tanstack/vue-query'
import { Archive, ArrowDownUp, FileText, List, ListTree, Loader2, Network, NotepadTextDashed, Plus, SlidersHorizontal, Upload, X } from 'lucide-vue-next'
import { DOCUMENT_SORTS, type DocumentAuthorFilter, type DocumentSort, type SortOrder } from '@knowledge/contracts'
import { definedProperties } from '@knowledge/utils/defined-properties'
import { formatDate } from '@/shared/utils/format'
import { labelFor } from '@/shared/i18n/labels'
import { useAuthStore } from '@/stores/auth'
import { usePermission } from '@/stores/permissions'
import { EMPTY_FILTERS, useDocumentsStore } from '@/stores/documents'
import { useProjectsStore } from '@/stores/projects'
import { getDocsView, getProjectId, getWorkspaceId, setDocsView, statusDot, statusVariant } from '@/shared/api/api'
import { fetchApi } from '@/shared/api/queries'
import { Button } from '@knowledge/ui/button'
import { Badge } from '@knowledge/ui/badge'
import { Skeleton } from '@knowledge/ui/skeleton'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@knowledge/ui/dropdown-menu'
import DocumentTreeNode from '@/modules/documents/components/DocumentTreeNode.vue'
import TreeDragLayer from '@/modules/documents/components/TreeDragLayer.vue'
import { provideTreeDnd } from '@/modules/documents/model/tree-dnd'
import { toast } from 'vue-sonner'
import { DocumentFacets } from '@/entities/search'
import { useMounted } from '@vueuse/core'
import { LazyGraphCanvas as GraphCanvas, toGraphNodes, useGraphTime } from '@/entities/graph'
import { VERIFICATION_MARK_CLASS, needsAttention, verificationDotClass } from '@/entities/document'

const { t } = useI18n()

const auth = useAuthStore()
const canContribute = usePermission('workspace:contribute')
const store = useDocumentsStore()
// Feature 32: the index tree drags too. Same controller, same store, so a
// move made here and one made in the rail cannot mean different things.
provideTreeDnd((message: string) => toast.error(message))
const projects = useProjectsStore()
/**
 * Whose graph to read is known (#651): the active project, or a roster that
 * loaded with none. On the first visit after sign-in there is no `kn_proj`
 * yet, and reading before the roster picks one read the whole workspace's
 * graph, tags and timeline, then the project's.
 */
const scopeReady = computed(() => projects.activeId !== null || projects.loaded)
const route = useRoute()
const queryClient = useQueryClient()

type View = 'graph' | 'tree' | 'list'
const VIEW_KEY = 'kn_docs_view'
const VIEWS = [
  { id: 'graph' as const, icon: Network, label: 'documents.viewGraph' },
  { id: 'tree' as const, icon: ListTree, label: 'documents.viewTree' },
  { id: 'list' as const, icon: List, label: 'documents.viewList' },
]

const isView = (v: unknown): v is View => VIEWS.some((x) => x.id === v)
/**
 * The remembered view comes from the `kn_docs_view` cookie, which the server
 * reads too, so SSR and the first client render agree and a tree reader never
 * sees a graph frame swap out (#1282, CLS 0.21 before). No preference, or an
 * `?asOf=` link (which is about the graph, #81), opens the graph.
 */
const remembered = getDocsView()
const view = ref<View>(typeof route.query.asOf === 'string' || !isView(remembered) ? 'graph' : remembered)
/**
 * The canvas is a lazy chunk (#1279) the server cannot draw, so the graph's
 * first frame is a plain skeleton and the chunk loads only after mount.
 */
const mounted = useMounted()

/**
 * The facets rail. Offered on the list only: they filter *which documents*,
 * which a flat list can express and a hierarchy cannot — filtering a tree by
 * category leaves branches hanging off parents that were filtered out. The
 * graph has its own instrument panel, for its own kind of filtering.
 */
const filtersOpen = ref(false)
const showFilters = computed(() => view.value === 'list')

/**
 * Archived pages (docs/features/39) are hidden by default and shown on
 * request, on the two views that list rows. The graph never shows them: a
 * put-away page keeps its edges, and drawing it would make the graph the one
 * place archive did not apply.
 */
const showArchivedSwitch = computed(() => view.value !== 'graph')

function setFacet(key: 'categories' | 'projectIds' | 'tags', value: string[]) {
  void store.setFilters({ ...store.filters, [key]: value } as typeof store.filters)
}
function clearFacets() {
  void store.setFilters({ ...EMPTY_FILTERS })
}

/**
 * Sort (#1256). Picking a column also picks the order people mean by it —
 * newest first for a date, A→Z for a title — and the second group flips it.
 * The direction's words follow the column, so "ascending" never has to be decoded.
 */
const naturalOrder = (sort: DocumentSort): SortOrder => (sort === 'title' ? 'asc' : 'desc')
function pickSort(value: unknown) {
  const sort = value as DocumentSort
  if (sort !== store.sort) void store.setSort(sort, naturalOrder(sort))
}
function pickOrder(value: unknown) {
  const order = value as SortOrder
  if (order !== store.order) void store.setSort(store.sort, order)
}
/** The column's natural order listed first: "Newest first" above "Oldest first", "A → Z" above "Z → A". */
const orderChoices = computed<SortOrder[]>(() => (naturalOrder(store.sort) === 'asc' ? ['asc', 'desc'] : ['desc', 'asc']))
const orderLabel = (order: SortOrder) =>
  t(`documents.sort.${store.sort === 'title' ? 'alpha' : 'date'}.${order}`)

/** "Created by" (#1256): a filter like the facets, so it counts and clears with them. */
const AUTHOR_CHOICES: (DocumentAuthorFilter | null)[] = [null, 'me', 'others']
function setAuthor(author: DocumentAuthorFilter | null) {
  if (author !== store.filters.author) void store.setFilters({ ...store.filters, author })
}

const scopeLabel = computed(() =>
  projects.activeName
    ? t('documents.scopeProject', { name: projects.activeName })
    : t('documents.scopeWorkspace'),
)

// The tree is usually here already: entry-server loads it for the rail (#279).
onServerPrefetch(() =>
  Promise.all([store.treeLoaded ? undefined : store.fetchTree(), store.fetchList({ reset: true })]),
)
onMounted(() => {
  // A choice stored before the cookie mirror existed: adopt it once, and write
  // the cookie so the next load renders it on the server.
  if (remembered === null && !graphTime.param.value) {
    try {
      const stored = localStorage.getItem(VIEW_KEY)
      if (isView(stored)) setView(stored)
    } catch {
      /* private mode */
    }
  }
  if (view.value === 'graph' && scopeReady.value) void graphTime.loadTimeline()
  if (!store.treeLoaded) void store.fetchTree()
  if (!store.loaded) void store.fetchList({ reset: true })
  if (!projects.loaded) void projects.fetchList().catch(() => undefined)
})

function setView(next: View) {
  view.value = next
  setDocsView(next)
}

// The graph is fetched the first time it is actually shown: it is the heaviest
// of the three payloads, and a reader who lives in the tree should never pay
// for it.
watch(
  [view, () => projects.activeId, () => scopeReady.value],
  // Not during SSR: the render does not wait for it (the canvas is client-only),
  // so the answer would only race the serialized state.
  () => {
    if (!import.meta.env.SSR && view.value === 'graph' && scopeReady.value && !store.graphLoaded) void store.fetchGraph()
  },
  { immediate: true },
)

/**
 * #81: the graph at a point in time. "Now" is the store's graph, kept live by
 * the event bus; a past point is its own read, never cached in the store.
 */
const graphTime = useGraphTime({
  now: () => (store.graph ? { nodes: toGraphNodes(store.graph.nodes), edges: store.graph.edges, pageLinks: store.graph.pageLinks, truncated: store.graph.truncated } : null),
  fetchAt: async (asOf) => {
    const projectId = getProjectId()
    const res = await fetchApi(queryClient, '/v1/documents/graph', {
      query: { workspaceId: getWorkspaceId(), ...definedProperties({ projectId: projectId || undefined }), asOf },
    })
    return { pair: { nodes: toGraphNodes(res.nodes), edges: res.edges, truncated: res.truncated }, resolvedAsOf: res.resolvedAsOf }
  },
  scopeQuery: () => {
    const projectId = getProjectId()
    return { workspaceId: getWorkspaceId(), ...definedProperties({ projectId: projectId || undefined }) }
  },
  initial: typeof route.query.asOf === 'string' ? route.query.asOf : null,
})
watch(
  [view, () => projects.activeId, () => scopeReady.value],
  ([v], [, prevProject]) => {
    if (prevProject !== undefined && prevProject !== projects.activeId) graphTime.refresh()
    if (v === 'graph' && scopeReady.value) void graphTime.loadTimeline()
  },
)

const graphNodes = computed(() => graphTime.display.value?.nodes ?? [])
const graphEdges = computed(() => graphTime.display.value?.edges ?? [])
const pageLinks = computed(() => graphTime.display.value?.pageLinks ?? [])

const isEmpty = computed(() => store.treeLoaded && store.tree.length === 0)

/* ------------------------------------------------------ virtualized list */

const ROW_HEIGHT = 36
const scrollEl = ref<HTMLElement | null>(null)

/**
 * Rows are uniform and the count is unbounded, which is exactly the case
 * virtualization is for: a workspace of ten thousand pages renders the forty
 * that are on screen. A trailing sentinel row carries the loading state, so
 * "there is more" is a row in the list rather than an overlay floating over it.
 */
const rowCount = computed(() => store.items.length + (store.hasMore ? 1 : 0))

const virtualizer = useVirtualizer(
  computed(() => {
    // Read through the ref here, not inside getScrollElement — the scroller is
    // only found on mount, and unless the options recompute when it lands the
    // virtualizer stays attached to nothing and renders an empty window.
    const scroller = scrollEl.value
    return {
      count: rowCount.value,
      getScrollElement: () => scroller,
      estimateSize: () => ROW_HEIGHT,
      overscan: 12,
      getItemKey: (index: number) => store.items[index]?.documentId ?? `sentinel-${index}`,
    }
  }),
)

const virtualRows = computed(() => virtualizer.value.getVirtualItems())
const totalSize = computed(() => virtualizer.value.getTotalSize())

/**
 * Fetch when the window reaches the last screenful, not when the sentinel is
 * actually visible: waiting for it means the reader watches a spinner they
 * scrolled to, instead of the rows simply continuing.
 */
watch(virtualRows, (rows) => {
  const last = rows[rows.length - 1]
  if (!last) return
  if (last.index >= store.items.length - 12) void store.loadMore()
})
</script>

<template>
  <!-- meta.fill: the graph is a canvas that must resolve a definite height, so
       this route owns the viewport and scrolls the tree/list inside itself
       rather than growing the page. -->
  <div class="flex h-full min-h-0 flex-col">
    <header class="flex flex-wrap items-center gap-x-4 gap-y-3 border-b px-4 py-3 lg:px-6">
      <div class="min-w-0">
        <h1 class="font-display text-xl font-bold leading-tight tracking-tight">{{ t('documents.title') }}</h1>
        <p v-if="store.loaded" class="truncate text-xs text-muted-foreground">
          {{ t('documents.pageCount', { count: store.items.length, scope: scopeLabel }, store.items.length) }}
        </p>
      </div>

      <!-- Segmented, not pill-shaped: a control in this system is 8px-squared,
           and roundness is reserved for counts and identities. -->
      <div class="ml-auto flex overflow-hidden rounded-md border bg-card p-0.5" role="tablist" :aria-label="t('documents.view')">
        <button
          v-for="v in VIEWS"
          :key="v.id"
          role="tab"
          :aria-selected="view === v.id"
          class="flex h-7 items-center gap-1.5 rounded px-2.5 text-xs font-medium transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring"
          :class="view === v.id ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-muted hover:text-foreground'"
          @click="setView(v.id)"
        >
          <component :is="v.icon" class="size-3.5" />
          <span class="sr-only sm:not-sr-only">{{ t(v.label) }}</span>
        </button>
      </div>

      <Button
        v-if="showArchivedSwitch"
        variant="outline"
        size="sm"
        :aria-pressed="store.showArchived"
        :class="store.showArchived ? 'border-primary/40 bg-primary/10 text-primary' : ''"
        :title="store.showArchived ? t('verification.archived.hideArchived') : t('verification.archived.showArchived')"
        @click="store.setShowArchived(!store.showArchived)"
      >
        <Archive class="size-4" />
        <span class="sr-only sm:not-sr-only">{{ t('verification.archived.showArchived') }}</span>
      </Button>

      <DropdownMenu v-if="showFilters">
        <DropdownMenuTrigger as-child>
          <Button variant="outline" size="sm" :aria-label="t('documents.sort.label', { sort: t(`documents.sort.by.${store.sort}`) })">
            <ArrowDownUp class="size-4" />
            <span class="hidden sm:inline">{{ t(`documents.sort.by.${store.sort}`) }}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" class="w-52">
          <DropdownMenuLabel class="text-xs text-muted-foreground">{{ t('documents.sort.title') }}</DropdownMenuLabel>
          <DropdownMenuRadioGroup :model-value="store.sort" @update:model-value="pickSort">
            <DropdownMenuRadioItem v-for="s in DOCUMENT_SORTS" :key="s" :value="s">
              {{ t(`documents.sort.by.${s}`) }}
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuRadioGroup :model-value="store.order" @update:model-value="pickOrder">
            <DropdownMenuRadioItem v-for="o in orderChoices" :key="o" :value="o">
              {{ orderLabel(o) }}
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>

      <Button
        v-if="showFilters"
        variant="outline"
        size="sm"
        :aria-pressed="filtersOpen"
        :class="filtersOpen ? 'border-primary/40 bg-primary/10 text-primary' : ''"
        @click="filtersOpen = !filtersOpen"
      >
        <SlidersHorizontal class="size-4" />
        <span class="sr-only sm:not-sr-only">{{ t('graph.filters') }}</span>
        <span
          v-if="store.activeFilterCount"
          class="grid size-4 place-items-center rounded-full bg-primary text-micro font-semibold text-primary-foreground"
        >{{ store.activeFilterCount }}</span>
      </Button>

      <div v-if="canContribute" class="flex gap-2">
        <Button variant="outline" size="sm" as-child>
          <RouterLink to="/upload"><Upload class="size-4" /> <span class="sr-only sm:not-sr-only">{{ t('documents.upload') }}</span></RouterLink>
        </Button>
        <Button size="sm" as-child>
          <RouterLink to="/create"><Plus class="size-4" /> <span class="sr-only sm:not-sr-only">{{ t('documents.newPage') }}</span></RouterLink>
        </Button>
      </div>
    </header>

    <!-- The rail sits beside the view, so the content reflows into the room it
         leaves rather than being covered by it — the same arrangement, and the
         same two-element mechanism, as the shell's navigation rail. -->
    <div class="relative flex min-h-0 flex-1 overflow-hidden" :data-filters-open="filtersOpen && showFilters">
      <div class="relative min-w-0 flex-1">
        <!-- Nothing published yet: the same empty state whatever the view, since
             an empty graph and an empty tree are the same problem. -->
        <div v-if="isEmpty" class="grid size-full place-items-center px-6 text-center">
          <div>
            <FileText class="mx-auto size-8 text-muted-foreground/50" />
            <p class="mt-3 font-medium">{{ t('documents.noPagesYet') }}</p>
            <p class="mt-1 text-sm text-muted-foreground">
              {{ canContribute ? t('documents.createFirst', { scope: scopeLabel }) : t('documents.nothingPublished', { scope: scopeLabel }) }}
            </p>
            <Button v-if="canContribute" class="mt-4" as-child>
              <RouterLink to="/create"><Plus class="size-4" /> {{ t('documents.newPage') }}</RouterLink>
            </Button>
            <Button v-else-if="auth.me?.canCreateWorkspace" class="mt-4" variant="outline" as-child>
              <RouterLink to="/setup/workspace?create=1"><Plus class="size-4" /> {{ t('nav.createWorkspace') }}</RouterLink>
            </Button>
          </div>
        </div>

        <!-- Graph ---------------------------------------------------------->
        <template v-else-if="view === 'graph'">
          <Skeleton v-if="!mounted" class="size-full rounded-none" />
          <GraphCanvas
            v-else
            :loading="!(store.graphLoaded && store.graph)"
            :nodes="graphNodes"
            :edges="graphEdges"
            :page-links="pageLinks"
            :truncated="graphTime.display.value?.truncated ?? false"
            :time="graphTime"
            storage-key="kn_graph_opts_workspace"
          />
        </template>

        <!-- Tree ----------------------------------------------------------->
        <div v-else-if="view === 'tree'" data-tree-scroll class="h-full overflow-y-auto px-2 py-3 lg:px-4">
          <div v-if="!store.treeLoaded" class="space-y-2 px-2">
            <Skeleton v-for="i in 8" :key="i" class="h-8 w-full" />
          </div>
          <template v-else>
            <DocumentTreeNode
              v-for="node in store.tree"
              :key="node.documentId"
              :node="node"
              :depth="0"
            />
          </template>
          <TreeDragLayer />
        </div>

        <!-- List ----------------------------------------------------------->
        <div v-else ref="scrollEl" class="h-full overflow-y-auto px-2 py-3 lg:px-4">
          <div v-if="!store.loaded" class="space-y-2 px-2">
            <Skeleton v-for="i in 10" :key="i" class="h-8 w-full" />
          </div>
          <p v-else-if="store.items.length === 0" class="px-3 py-6 text-sm text-muted-foreground">
            {{ store.activeFilterCount ? t('documents.noPagesForFilters') : t('documents.noPagesInCategory') }}
          </p>
          <!-- One spacer sized to the whole list, with only the visible window
               rendered inside it. Rows are uniform, so nothing needs measuring
               and the scrollbar is honest from the first frame. -->
          <div v-else class="relative w-full" :style="{ height: `${totalSize}px` }">
            <div
              v-for="row in virtualRows"
              :key="String(row.key)"
              class="absolute inset-x-0 top-0"
              :style="{ height: `${row.size}px`, transform: `translateY(${row.start}px)` }"
            >
              <RouterLink
                v-if="store.items[row.index]"
                :to="`/documents/${store.items[row.index]!.documentId}`"
                class="flex h-full items-center gap-2 rounded-md px-2 transition-colors hover:bg-muted/60"
              >
                <span
                  class="size-1.5 shrink-0 rounded-full"
                  :class="statusDot(store.items[row.index]!.headRevisionStatus)"
                  role="img"
                  :aria-label="labelFor(t, 'revisionStatus', store.items[row.index]!.headRevisionStatus ?? 'draft')"
                  :title="labelFor(t, 'revisionStatus', store.items[row.index]!.headRevisionStatus ?? 'draft')"
                />
                <span
                  class="truncate text-sm font-medium"
                  :class="store.items[row.index]!.archivedAt ? 'text-muted-foreground line-through decoration-muted-foreground/40' : ''"
                >{{ store.items[row.index]!.title }}</span>
                <span
                  v-if="store.items[row.index]!.archivedAt"
                  class="grid shrink-0 place-items-center text-muted-foreground/70"
                  role="img"
                  :aria-label="t('verification.archived.badge')"
                  :title="t('verification.archived.badge')"
                >
                  <Archive class="size-3.5" aria-hidden="true" />
                </span>
                <span
                  v-else-if="needsAttention(store.items[row.index]!.verification)"
                  :class="[VERIFICATION_MARK_CLASS, verificationDotClass(store.items[row.index]!.verification)]"
                  role="img"
                  :aria-label="t(`verification.state.${store.items[row.index]!.verification}`)"
                  :title="t(`verification.state.${store.items[row.index]!.verification}`)"
                />
                <!-- A private draft (#474): the one row state worth its words here. -->
                <Badge
                  v-if="store.items[row.index]!.draftOwnerId"
                  variant="outline"
                  class="shrink-0 gap-1 text-xs text-muted-foreground"
                  :title="t('access.draft.hint')"
                >
                  <NotepadTextDashed class="size-3" aria-hidden="true" />
                  {{ t('access.draft.label') }}
                </Badge>
                <Badge variant="outline" class="hidden shrink-0 text-xs sm:inline-flex">
                  {{ labelFor(t, 'category', store.items[row.index]!.category) }}
                </Badge>
                <Badge
                  :variant="statusVariant(store.items[row.index]!.headRevisionStatus)"
                  class="hidden shrink-0 text-xs sm:inline-flex"
                >
                  {{ labelFor(t, 'revisionStatus', store.items[row.index]!.headRevisionStatus ?? 'draft') }}
                </Badge>
                <!-- The date the list is ordered by, so the order is legible down the column. -->
                <span class="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground">
                  {{ formatDate(store.sort === 'lastActivityAt' ? (store.items[row.index]!.lastActivityAt ?? store.items[row.index]!.createdAt) : store.items[row.index]!.createdAt) }}
                </span>
              </RouterLink>
              <!-- The sentinel: "more is coming" as a row in the list rather
                   than a spinner floating over it. -->
              <div v-else class="flex h-full items-center gap-2 px-2 text-xs text-muted-foreground">
                <Loader2 class="size-3.5 animate-spin" />
                {{ t('common.loading') }}
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Filters rail --------------------------------------------------->
      <template v-if="showFilters">
        <div class="kn-filters-gap shrink-0" aria-hidden="true" />
        <aside
          class="kn-filters absolute inset-y-0 right-0 z-20 flex flex-col border-l bg-card"
          :aria-hidden="!filtersOpen"
          :inert="!filtersOpen || undefined"
        >
          <div class="flex items-center gap-2 border-b px-3 py-2.5">
            <span class="text-sm font-medium">{{ t('graph.filters') }}</span>
            <button
              v-if="store.activeFilterCount"
              class="ml-auto text-xs text-primary hover:underline"
              @click="clearFacets"
            >
              {{ t('common.clear') }}
            </button>
            <button
              class="grid size-6 shrink-0 place-items-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              :class="store.activeFilterCount ? '' : 'ml-auto'"
              :aria-label="t('common.close')"
              @click="filtersOpen = false"
            >
              <X class="size-3.5" />
            </button>
          </div>
          <div class="min-h-0 flex-1 space-y-5 overflow-y-auto p-3">
            <div role="radiogroup" aria-labelledby="docs-author-label" class="space-y-1.5">
              <span id="docs-author-label" class="block text-caption font-semibold uppercase tracking-wider text-muted-foreground">
                {{ t('documents.author.label') }}
              </span>
              <!-- The view switcher's segmented control: three exclusive choices, all visible. -->
              <div class="flex rounded-md border bg-card p-0.5">
                <button
                  v-for="c in AUTHOR_CHOICES"
                  :key="String(c)"
                  role="radio"
                  :aria-checked="store.filters.author === c"
                  class="flex h-7 flex-1 items-center justify-center rounded px-2 text-xs font-medium transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring"
                  :class="store.filters.author === c ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-muted hover:text-foreground'"
                  @click="setAuthor(c)"
                >
                  {{ t(`documents.author.${c ?? 'all'}`) }}
                </button>
              </div>
            </div>
            <DocumentFacets
              :projects="store.filters.projectIds"
              :categories="store.filters.categories"
              :tags="store.filters.tags"
              @update:projects="setFacet('projectIds', $event)"
              @update:categories="setFacet('categories', $event)"
              @update:tags="setFacet('tags', $event)"
            />
          </div>
        </aside>
      </template>
    </div>
  </div>
</template>
