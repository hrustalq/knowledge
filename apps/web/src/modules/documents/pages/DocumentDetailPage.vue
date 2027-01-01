<script setup lang="ts">
/**
 * A page, the way an issue tracker shows an issue: one main column you read
 * top to bottom — what this is, what it says, what people said about it — and a
 * rail beside it holding everything *about* the page rather than *in* it.
 *
 * The split is deliberate. Revisions, merge requests, the graph and the
 * activity log used to be tabs alongside the content, which made reading the
 * page one option among five; here the content is never hidden, and the rail is
 * where you go to ask a question about it.
 *
 * The content itself is the editor in read mode (feature 15), so what you read
 * is what you would edit, and any passage in it can be commented on.
 */
import { useRouteScope } from '@/shared/route-scope'
import { useI18n } from 'vue-i18n'
import { formatDate, formatDateTime } from '@/shared/utils/format'
import { errorMessage, isRestrictedRefusal } from '@/shared/api/errors'
import { labelFor } from '@/shared/i18n/labels'
import { hasWorkingCopy } from '@/entities/rich-editor'
import { type ContentAt, documentContentQuery, documentDetailQuery, readFrontmatter, RelationChip } from '@/entities/document'
import { headingOutline, parsePageRef, splitTitleHeading, type LineSpan } from '@knowledge/editor-schema/markdown'
import { relocateLines } from '@/core/anchor-match'
import { usePageView } from '@/entities/insight'
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref, useTemplateRef, watch } from 'vue'
import { excerpt } from '@/core/markdown/plain'
import { RouterLink, useRoute, useRouter } from 'vue-router'
import { useDocumentVisibility, useMediaQuery } from '@vueuse/core'
import { isCancelledError, useQuery, useQueryClient } from '@tanstack/vue-query'
import {
  Activity as ActivityIcon,
  BadgeCheck,
  Braces,
  Check,
  ChevronDown,
  Download,
  Flag,
  Gauge,
  GitMerge,
  Globe,
  History,
  Layers,
  Columns3,
  LayoutTemplate,
  Lock,
  LockOpen,
  MoreHorizontal,
  NotepadTextDashed,
  Plug,
  Info,
  Link2,
  Network,
  PanelRight,
  Pencil,
  Scale,
  Send,
  Share2,
  Workflow as WorkflowIcon,
  ListTree,
  Eye,
  MessageSquare,
} from 'lucide-vue-next'
import { toast } from 'vue-sonner'
import type {
  CodeUsagesResponse,
  DocumentBacklinksResponse,
  ComponentDeclarationView,
  DocumentConnectorResponse,
  DocumentContentResponse,
  ResolvedAsOf,
  DocumentDetailResponse,
  ListActivityResponse,
  ListBranchesResponse,
  ListKnowledgeIssuesResponse,
  ListConflictsResponse,
  DocumentQualityResponse,
  PageInsightsResponse,
  ListDocumentRelationsResponse,
  ListDocumentThreadsResponse,
  ReviewThread,
  ListMergeRequestsResponse,
  ListRevisionsResponse,
  ReviewThreadAnchor,
  DocumentWorkflowRunsResponse,
  WorkspaceFeature,
} from '@knowledge/contracts'
import { definedProperties } from '@knowledge/utils/defined-properties'
import { when } from '@knowledge/utils/when'
import { getWorkspaceId, relativeTime, statusVariant } from '@/shared/api/api'
import { whenIdle } from '@/shared/utils/hydration'
import { singleFlight } from '@/shared/utils/single-flight'
import { recordRecentPage } from '@/shared/utils/recent-pages'
import { EXPORT_FORMATS, isOpenIssueStatus, type ExportFormat } from '@knowledge/contracts'
import { api, apiQueryOptions, fetchApi, useApiMutation } from '@/shared/api/queries'
import { CollabDraftBadge } from '@/entities/rich-editor'
import { ComponentDeclarationNotice } from '@/entities/code'
import { UsedByRail } from '@/entities/code'
import { useAuthStore } from '@/stores/auth'
import { loadAssistantStore } from '@/entities/assistant'
import { usePermission } from '@/stores/permissions'
import { useFeaturesStore } from '@/stores/features'
import { useDocumentsStore } from '@/stores/documents'
import { useEventsStore } from '@/stores/events'
import { useLayoutStore } from '@/stores/layout'
import { useTemplatesStore } from '@/entities/template'
import { Badge } from '@knowledge/ui/badge'
import { Button } from '@knowledge/ui/button'
import { Skeleton } from '@knowledge/ui/skeleton'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@knowledge/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@knowledge/ui/dropdown-menu'
import { SaveAsTemplateDialog, type SaveAsTemplatePage } from '@/entities/template'
import { ExportDialog } from '@/entities/document'
import { PageLayout, PageRail, PageState } from '@knowledge/ui/layout'
import { mergeRequestPreview } from '../model/merge-request-preview'
import TocRail from '@/modules/documents/components/TocRail.vue'
import { DocumentCanvas } from '@/entities/merge-request'
import { ThreadCard } from '@/entities/merge-request'
import { ApiOperationIndex } from '@/entities/api-operation'
import { useApiReference } from '@/entities/api-operation'
import { ApiReferenceView, TestFixtureView } from '@/entities/api-operation'
import { MergeRequestList } from '@/entities/merge-request'
import GraphLightbox from '@/modules/documents/components/GraphLightbox.vue'
import { ActivityFeed } from '@/entities/document'
import { LazyGraphView as GraphView, LazyWorkTree as WorkTree } from '@/entities/graph'
import { WorkflowRail } from '@/entities/workflow'
import { ConnectorRail } from '@/entities/connector'
import ConflictsRail from '@/modules/documents/components/ConflictsRail.vue'
import BacklinksRail from '@/modules/documents/components/BacklinksRail.vue'
import SourceRail from '@/modules/documents/components/SourceRail.vue'
import KnowledgeIssuesRail from '@/modules/documents/components/KnowledgeIssuesRail.vue'
import { QualityRail } from '@/entities/insight'
import { PageInsightsRail } from '@/entities/insight'
import AskAssistant from '@/modules/documents/components/AskAssistant.vue'
import { WatchButton } from '@/entities/notification'
import PageAiActions from '@/modules/documents/components/PageAiActions.vue'
import SharePopover from '@/modules/documents/components/SharePopover.vue'
import { PageAccessDialog } from '@/entities/access'
import { RequestAccessCard } from '@/entities/access'
import { warnMentionedWithoutAccess } from '@/entities/access'
import { useMembers } from '@/entities/person'
import { VerificationBar } from '@/entities/document'

// Behind a widget, a dialog or a spec page only: a reader of an ordinary page
// never needs the force layout, the revision table or the API reference, so
// none of them rides in this page's chunk. SSR still renders them (it awaits
// async components), and hydration waits for the chunk before it adopts the DOM.
const RevisionsView = defineAsyncComponent(() => import('@/modules/documents/components/RevisionsView.vue'))

const { t } = useI18n()

const routeScope = useRouteScope()
const route = useRoute()
const router = useRouter()
const queryClient = useQueryClient()
const auth = useAuthStore()
const canPlan = usePermission('project:edit', () => routeScope.projectId)
const canContribute = usePermission('workspace:contribute')
const layout = useLayoutStore()
const store = useDocumentsStore()
/*
 * What the caller may do with this page (#1298): the server's answer for the
 * page's own level, not the workspace role. An editor on a page restricted to
 * view sees no Edit, and a guest granted edit does. entry-server prefetches it.
 */
const pageId = () => routeScope.documentId as string
const mayEdit = usePermission('document:edit', pageId)

/*
 * The info rail shown or hidden (#698): the reader's choice once made
 * (`kn_pagerail`), else whether they may edit the page — a reader came to
 * read, and most of the rail is editor actions. The answer is prefetched for
 * the render, so SSR and hydration agree. A `?tab=` link shows a hidden rail for
 * that visit only and leaves the stored choice alone.
 */
const tabShowsRail = ref(typeof route.query.tab === 'string')
watch(
  () => route.query.tab,
  (tab) => (tabShowsRail.value = typeof tab === 'string'),
)
// PageLayout stacks the rail below the document until xl.
const sideBySide = useMediaQuery('(min-width: 80rem)', { ssrWidth: 0 })
const railShown = computed(() => tabShowsRail.value || (layout.pageRail ?? mayEdit.value))
const operationsDrawer = computed(() => openApi.value && !(railShown.value && sideBySide.value))
function setRailShown(shown: boolean) {
  tabShowsRail.value = false
  layout.setPageRail(shown)
}
const events = useEventsStore()

const RAIL_WIDGETS = [
  // A spec's operations (#78): its table of contents, so it heads the rail on a
  // spec and does not exist on a page.
  { id: 'operations', label: t('apiRef.nav'), icon: ListTree, expandable: false },
  // What the page reads as and who answers for it (docs/features/39): a fact
  // about the page, so it heads the rail, and a widget like the rest so it
  // folds away and is remembered the same way.
  { id: 'verification', label: t('verification.title'), icon: BadgeCheck, expandable: false },
  // Where a source-backed page reads from, and pause / resume / sync (#674): only on one.
  { id: 'source', label: t('rail.source'), icon: Globe, expandable: false },
  { id: 'overview', label: t('rail.overview'), icon: Info, expandable: false },
  // Comments with no place on the text (#439): on the page as a whole, or on a
  // passage edited away. Only while there are any.
  { id: 'comments', label: t('rail.comments'), icon: MessageSquare, expandable: false },
  { id: 'frontmatter', label: t('rail.frontmatter'), icon: Braces, expandable: false },
  { id: 'revisions', label: t('rail.history'), icon: History, expandable: true },
  { id: 'merge-requests', label: t('rail.changes'), icon: GitMerge, expandable: true },
  // Reports against the page (docs/features/38, phase 3): what readers and
  // agents said is wrong, and where each report is on its way to a fix.
  { id: 'issues', label: t('rail.issues'), icon: Flag, expandable: false },
  // The auditor's newest score (#74): only once the page has one.
  { id: 'quality', label: t('rail.quality'), icon: Gauge, expandable: false },
  // Passages another page contradicts (#81): only while one is open.
  { id: 'conflicts', label: t('rail.conflicts'), icon: Scale, expandable: false },
  { id: 'graph', label: t('rail.graph'), icon: Share2, expandable: true },
  // Pages whose text links here (#673): only while there are any.
  { id: 'backlinks', label: t('rail.linkedFrom'), icon: Link2, expandable: false },
  // How often the page is read and by whom — people, the assistant, agents (#79).
  { id: 'insights', label: t('rail.insights'), icon: Eye, expandable: false },
  // Where the code a component page declares is used (#236): only on a page
  // that declares one.
  { id: 'used-by', label: t('rail.usedBy'), icon: Network, expandable: false },
  { id: 'workflows', label: t('rail.workflows'), icon: WorkflowIcon, expandable: false },
  { id: 'connectors', label: t('rail.connectors'), icon: Plug, expandable: false },
  { id: 'activity', label: t('rail.activity'), icon: ActivityIcon, expandable: false },
] as const
type RailWidget = (typeof RAIL_WIDGETS)[number]['id']

const documentId = computed(() => routeScope.documentId as string)

/**
 * Edits to this page kept in this browser and not yet published — the way
 * back to them from where people actually arrive. Read after mount: the SSR
 * pass has no storage, and deciding during render would not hydrate.
 */
const hasUnstaged = ref(false)
onMounted(() => {
  watch(
    documentId,
    (id) => {
      hasUnstaged.value = hasWorkingCopy(getWorkspaceId(), id)
    },
    { immediate: true },
  )
})

/**
 * Which widgets are open, and the `?tab=` opening instruction that seeds them,
 * now belong to PageRail — along with remembering the set across pages, which
 * is new: the rail used to reset to Overview on every document, so a reader who
 * always checks History opened it again on every one.
 *
 * Frontmatter is filtered out entirely rather than shown empty: a widget whose
 * answer is "this page has none" is a row that costs a glance to dismiss.
 */
// A section the workspace switched off (#604) takes its rail row with it.
const features = useFeaturesStore()
const WIDGET_FEATURE: Partial<Record<RailWidget, WorkspaceFeature>> = { conflicts: 'conflicts', insights: 'analytics', workflows: 'workflows', source: 'sources' }

const canReadHistory = usePermission('document:history', pageId)

function widgetVisible(id: RailWidget): boolean {
  const feature = WIDGET_FEATURE[id]
  if (feature && !features.isOn(feature)) return false
  switch (id) {
    case 'revisions': return canReadHistory.value
    case 'frontmatter': return !!content.value?.frontmatter
    case 'used-by': return !!declaration.value
    case 'source': return sourceBacked.value
    case 'connectors': return !sourceBacked.value
    case 'quality': return !!quality.value?.score
    case 'conflicts': return openConflicts.value > 0
    case 'backlinks': return backlinkCount.value > 0
    case 'comments': return unplacedThreads.value.length > 0
    case 'operations': return isSpec.value && !operationsDrawer.value
    default: return true
  }
}

const visibleWidgets = computed(() => RAIL_WIDGETS.filter((w) => widgetVisible(w.id)))

/** The widget currently blown up into the dialog, if any. */
const expanded = ref<RailWidget | null>(null)
const expandedWidget = computed(() => RAIL_WIDGETS.find((w) => w.id === expanded.value) ?? null)

/**
 * What the cache already holds — what entry-server read before the render
 * (#643), a hover prefetch, or the last visit (#628) — so the page draws at
 * once. Read during setup: the server rendered with the same answer it hands
 * the client, so the hydrating render agrees with it.
 */
const cachedDetail = () =>
  queryClient.getQueryData<DocumentDetailResponse>(documentDetailQuery(documentId.value).queryKey) ?? null
const detail = ref<DocumentDetailResponse | null>(cachedDetail())
const relations = ref<ListDocumentRelationsResponse['relations'] | null>(null)
const error = ref<string | null>(null)
/**
 * A page that opened is a recent page (#1602), for the palette's empty state.
 * Watched rather than recorded in `load()`: an SSR-prefetched detail is
 * already here on the hydrating render, and that visit counts too. A page that
 * refused the caller never reaches `detail`, so it is never recorded.
 */
watch(
  () => detail.value?.document.documentId,
  (id) => {
    if (id) recordRecentPage(id)
  },
  { immediate: true },
)
/**
 * The API refused this page because it is restricted and the caller was not
 * granted (#76). Not an error — nothing broke — so it gets its own calm state
 * rather than the generic one. A guest is answered 404 instead, and lands in
 * the generic state like any missing page.
 */
const restrictedRefusal = ref(false)
/** "Access…" (#76): who may open this page. Every reader can look; managers edit. */
const accessOpen = ref(false)
// `?access=1` opens the dialog — an opening instruction (a comment on the
// merge request named someone who cannot open this page), not two-way state.
watch(
  () => route.query.access,
  (v) => {
    if (v === '1') accessOpen.value = true
  },
  { immediate: true },
)

/**
 * The template this page was created from (issue #69), named once the roster
 * knows it. The roster includes archived templates, so a page still names a
 * template nobody can start from any more.
 */
const templates = useTemplatesStore()
const templateRef = computed(() => detail.value?.document.templateRef ?? null)
watch(templateRef, (ref) => {
  if (ref) void templates.ensureLoaded()
})
const templateChip = computed(() => {
  const ref = templateRef.value
  if (!ref) return null
  const version = detail.value?.document.templateVersion ?? 1
  const name = templates.byRef(ref)?.name
  return name ? t('documents.fromTemplate', { name, version }) : t('documents.fromTemplateUnnamed', { version })
})
/** "Export…" (docs/features/45): a reader's act, so the menu is offered to every role. */
const exportOpen = ref(false)
/** The format the Export ▸ submenu picked (#441); the dialog opens on it. */
const exportFormat = ref<ExportFormat>('zip')
function openExport(format: ExportFormat) {
  exportFormat.value = format
  exportOpen.value = true
}
/** "Save as template": the page as it is shown — an older revision, when one is being read. */
const saveAsOpen = ref(false)
const saveAsPage = computed<SaveAsTemplatePage | null>(() => {
  if (!detail.value || !content.value) return null
  const fm = readFrontmatter(content.value.frontmatter)
  return {
    title: detail.value.document.title,
    body: content.value.markdown,
    category: detail.value.document.category,
    tags: fm.tags.split(',').map((tag) => tag.trim()).filter(Boolean),
    relations: fm.relations.map((r) => ({ type: r.type, target: r.key })),
    other: fm.other,
    projectId: detail.value.document.projectId,
  }
})
/**
 * "On this page". The canvas reads it back off the rendered reader after mount,
 * which is the authoritative list (it sees nested headings and assigns the ids).
 * Until it reports, the outline comes from the markdown, so the server and the
 * hydrating render already give it its place and the rail cards below it do not
 * move when it lands (#1284).
 */
const renderedHeadings = ref<{ id: string; text: string; level: number }[] | null>(null)
const headings = computed(
  () =>
    renderedHeadings.value ??
    (content.value && detail.value
      ? headingOutline(splitTitleHeading(content.value.markdown, detail.value.document.title).body)
      : []),
)
const outdatedThreads = ref<string[]>([])
/**
 * A well-connected page can carry fifty inferred relations, and showing them
 * all turns the strip above the content into a wall the reader has to scroll
 * past to reach the page. The first dozen answer "what is this connected to";
 * the rest are available on request.
 */
const RELATION_PREVIEW = 12
const showAllRelations = ref(false)
const visibleRelations = computed(() =>
  showAllRelations.value ? (relations.value ?? []) : (relations.value ?? []).slice(0, RELATION_PREVIEW),
)

/**
 * The rail's previews, and the comments the canvas decorates, start once the
 * page has painted (#643): on the server and in the hydrating render they are
 * off, so they cannot land mid-render (#278), and on the client they no longer
 * leave as one burst with the page's own reads.
 */
const railReady = ref(false)
onMounted(() => whenIdle(() => (railReady.value = true), 1000))

/* ---------------------------------------------------------- verification */

// The status bar (components/verification/VerificationBar, docs/features/39)
// owns the stamp, the flag, the owner and the archive state; this page only
// hands it the detail and takes the detail back. Archived pages are
// read-only: the Edit action goes, and the editor route sends you back here.
const archived = computed(() => !!detail.value?.document.archivedAt)
/** Its body belongs to an external source (#674): only that source writes it, so nothing here offers to. */
const sourceBacked = computed(() => !!detail.value?.document.sourceBacked)

/* ------------------------------------------------------------ page data */

const SETTLED = new Set(['indexed', 'failed', 'draft'])

/**
 * Whether the page already holds what it would read: a cached copy — the SSR
 * prefetch, a hover prefetch or the last visit (#643, #628) — that is neither
 * stale nor behind a revision still moving. A mount that answers yes reads
 * nothing; a cold one reads once.
 */
function isFreshAndSettled(): boolean {
  const status = detail.value?.revision.status
  if (!status || !SETTLED.has(status)) return false
  const cached = queryClient.getQueryCache().find({ queryKey: documentDetailQuery(documentId.value).queryKey, exact: true })
  return !!cached && !cached.isStaleByTime(documentDetailQuery(documentId.value).staleTime)
}

/**
 * Re-read the detail. The page follows the live event stream, never a timer:
 * a `document.*` / `revision.*` frame for this page, a stream that has just
 * reconnected (the frames sent while it was down were never delivered), and a
 * tab coming back from hidden are the moments something may have moved without
 * the page hearing it. A revision in flight is covered by its own
 * `revision.*` frame; there is nothing to poll for.
 *
 * Every trigger goes through one single-flight call, so two that land together
 * — an event as the tab wakes — make one read. And because no second call is
 * ever started while one is out, TanStack's `fetchQuery` has nothing to
 * cancel: the read this page was waiting for is the read it gets, instead of
 * the `CancelledError` the two-second poll reported as a page failure.
 *
 * One wrapper per document: a read for the page being left must not answer for
 * the page just opened.
 */
let refresh = singleFlight(load)

async function load() {
  // A read belongs to the page it started on: one that lands after the route
  // moved on must not write another document's detail or error here.
  const id = documentId.value
  try {
    // Always fresh: this is the live re-read, not an answer the cache may keep.
    const next = await fetchApi(
      queryClient,
      '/v1/documents/{id}',
      { path: { id } },
      { fresh: true },
    )
    if (id !== documentId.value) return
    /*
     * Only when something actually moved. `detail` feeds the title, both badges,
     * the meta line and all eight rail previews; assigning an equal-but-new
     * object re-rendered that whole set on every re-read. The response is a
     * handful of scalars, so comparing it whole is cheaper than the render it
     * avoids.
     */
    if (JSON.stringify(detail.value) !== JSON.stringify(next)) detail.value = next
    error.value = null
    restrictedRefusal.value = false
  } catch (e) {
    // A read cancelled out from under us is not a failure: nothing broke, so
    // nothing is reported — and a read for a page we have left is not ours.
    if (isCancelledError(e) || id !== documentId.value) return
    if (isRestrictedRefusal(e)) restrictedRefusal.value = true
    else error.value = (e as Error).message
  }
}

/** A saved restriction changes the lock here and on every row of the tree. */
function onAccessSaved() {
  void refresh()
  void store.invalidate()
}

/**
 * Publish is the draft's owner's (#474), or a workspace admin's: the API asks
 * for manage on the page, which a manager the owner shared it with also holds.
 */
const mayPublish = usePermission('document:publish', pageId)
const canPublish = computed(() => !!detail.value?.document.draftOwnerId && !archived.value && mayPublish.value)
const publishing = ref(false)
async function publishDraft() {
  publishing.value = true
  try {
    await api.post('/v1/documents/{id}/publish', { path: { id: documentId.value } })
    toast.success(t('access.draft.published'))
    onAccessSaved()
  } catch (e) {
    toast.error(errorMessage(e, t))
  } finally {
    publishing.value = false
  }
}

/**
 * #708: `?revision=X#L40-L52` is a passage pinned to revision X, read on the
 * current page: the head is shown and the lines re-found in it. Only once
 * mounted — the server never sees the hash, and the first client render must
 * be the one it drew. `exact=1` (the "as linked" link) reads X itself.
 */
const mounted = ref(false)
onMounted(() => (mounted.value = true))
const pageRef = computed(() => (mounted.value ? parsePageRef(route.hash) : null))
const pinnedRevision = computed(() =>
  pageRef.value && !route.query.exact ? ((route.query.revision as string | undefined) ?? null) : null,
)
const revisionParam = computed(() => (pinnedRevision.value ? undefined : (route.query.revision as string | undefined)))

/**
 * #81: `?asOf=` (a date, `tag:` or `rev:`) asks for the page as it read then.
 * The API picks the default-branch revision current at that point; from there
 * it is the ordinary read-only revision view. An explicit `?revision=` wins.
 */
const asOfParam = computed(() => (revisionParam.value ? null : ((route.query.asOf as string | undefined) ?? null)))

/**
 * #474: `?branch=` reads a working branch — someone's unpublished edit, shared
 * with this reader (the share notification links here). Its head is shown as
 * any other revision is: read-only, no comments, the stamp left to the head.
 */
const viewingBranch = computed(() =>
  revisionParam.value || route.query.asOf ? null : ((route.query.branch as string | undefined) ?? null),
)
/** Write the branch being read (#474): a private one narrows the page's own level. */
const mayEditBranch = usePermission('branch:edit', pageId, viewingBranch)
/**
 * Through the cache (#628), so a hover in the tree can have it ready before the
 * click, and a revisit draws at once. The live rules invalidate it on every
 * `revision.*` event for this page; a re-read that answers the same bytes keeps
 * the same object, so the editor below is not rebuilt for nothing.
 */
const contentAt = computed<ContentAt>(() => {
  if (revisionParam.value) return { revision: revisionParam.value }
  if (asOfParam.value) return { asOf: asOfParam.value }
  return null
})
const contentQuery = useQuery(computed(() => documentContentQuery(documentId.value, contentAt.value)))
const content = computed(() => (contentQuery.data.value as DocumentContentResponse | undefined) ?? null)
const contentError = computed(() => contentQuery.error.value?.message ?? null)

/** The pinned revision's body, read only when the head has moved past it. */
const pinnedQuery = useQuery(
  computed(() => ({
    ...documentContentQuery(documentId.value, { revision: pinnedRevision.value ?? '' }),
    enabled: !!pinnedRevision.value && !!content.value && content.value.revisionId !== pinnedRevision.value,
  })),
)
/** Where the linked lines are on the page shown; `'gone'` when the head no longer has them. */
const passage = computed<LineSpan | 'gone' | null>(() => {
  const span = pageRef.value
  const shown = content.value
  if (!span || !shown) return null
  if (!pinnedRevision.value || pinnedRevision.value === shown.revisionId) return span
  const pinned = pinnedQuery.data.value as DocumentContentResponse | undefined
  if (!pinned) return null
  return relocateLines(pinned.markdown, shown.markdown, span) ?? 'gone'
})
const asOfRevision = computed(() => (asOfParam.value ? (content.value?.revisionId ?? null) : null))
const asOfResolved = computed<ResolvedAsOf | null>(() => (asOfParam.value ? (content.value?.resolvedAsOf ?? null) : null))
const branchRevision = computed(() => (viewingBranch.value ? (content.value?.revisionId ?? null) : null))

const branchesQuery = useQuery(
  computed(() => ({
    ...apiQueryOptions('/v1/documents/{id}/branches', { path: { id: documentId.value } }),
    enabled: !!viewingBranch.value,
  })),
)
/** Who started the branch being read, once the branch list says. */
const branchOwner = computed(
  () =>
    (branchesQuery.data.value as ListBranchesResponse | undefined)?.branches.find((b) => b.name === viewingBranch.value)
      ?.ownerId ?? null,
)

// The bus is best-effort (docs/architecture/08): a head the two-second poll
// sees move is re-read even if its event never arrived — an editor save in
// this tab, then Back inside the cache's 30 s.
watch(
  () => detail.value?.revision.revisionId,
  (head) => {
    if (head && !contentAt.value && content.value && content.value.revisionId !== head) void contentQuery.refetch()
  },
)

async function loadRelations(fresh = false) {
  try {
    const res = await fetchApi(
      queryClient,
      '/v1/documents/{id}/relations',
      { path: { id: documentId.value } },
      { fresh },
    )
    relations.value = res.relations
  } catch {
    relations.value = []
  }
}

/* -------------------------------------------------------------- comments */

const threadsQuery = useQuery(
  computed(() => ({
    ...apiQueryOptions('/v1/documents/{id}/threads', { path: { id: documentId.value } }),
    enabled: railReady.value,
    // Repair a missed live event only while a placeholder is on screen.
    refetchInterval: (q: { state: { data: unknown } }) =>
      (q.state.data as ListDocumentThreadsResponse | undefined)?.threads.some(t => t.comments.some(c => c.pending)) ? 5000 : false,
  })),
)
const threads = computed(
  () => (threadsQuery.data.value as ListDocumentThreadsResponse | undefined)?.threads ?? [],
)
// A plain comment has nothing to resolve, so it is not an open request — the
// same rule the API's threadStats applies.
const unresolvedCount = computed(() => threads.value.filter((t) => t.resolvable && !t.resolved).length)
/**
 * Threads the canvas cannot draw: no text anchor, or one whose passage is
 * gone. Stored and answerable like any other, so they are listed in the rail
 * rather than nowhere (#439).
 */
const unplacedThreads = computed(() =>
  threads.value.filter((t) => t.anchor?.type !== 'text' || outdatedThreads.value.includes(t.threadId)),
)
const unplacedOpen = computed(() => unplacedThreads.value.filter((t) => !t.resolved).length)

const threadsKey = computed(() => ['/v1/documents/{id}/threads', { id: documentId.value }, null])
// Every comment also lands in the activity log, and the rail reads it — so both
// keys refresh together or the feed shows half the event.
const threadInvalidates = () => [threadsKey.value, ['/v1/activity']]

const createThread = useApiMutation('post', '/v1/documents/{id}/threads', {
  invalidates: threadInvalidates,
})
const replyThread = useApiMutation('post', '/v1/documents/{id}/threads/{threadId}/comments', {
  invalidates: threadInvalidates,
})
const resolveThread = useApiMutation('patch', '/v1/documents/{id}/threads/{threadId}', {
  invalidates: threadInvalidates,
})
const editComment = useApiMutation('patch', '/v1/documents/{id}/threads/{threadId}/comments/{commentId}', {
  invalidates: threadInvalidates,
})
const deleteComment = useApiMutation('delete', '/v1/documents/{id}/threads/{threadId}/comments/{commentId}', {
  invalidates: threadInvalidates,
})
const threadsBusy = computed(
  () =>
    createThread.isPending.value ||
    replyThread.isPending.value ||
    resolveThread.isPending.value ||
    editComment.isPending.value ||
    deleteComment.isPending.value,
)

const focusThread = ref<string | null>(null)
watch([documentId, () => route.query.thread], ([, id]) => {
  focusThread.value = typeof id === 'string' ? id : null
}, { immediate: true })

/** `resolvable`: a plain comment, or a thread that stays open until resolved. */
function onCreateThread(body: string, anchor?: ReviewThreadAnchor, resolvable = false) {
  createThread.mutate(
    {
      path: { id: documentId.value },
      body: { body, resolvable, ...definedProperties({ anchor: when(anchor, anchor) }) },
    },
    {
      onSuccess(data) {
        warnMentions(data)
        const { thread } = data as { thread: ReviewThread }
        if (thread.anchor?.type === 'text' && thread.comments.some(c => c.agentKey)) focusThread.value = thread.threadId
      },
      onError: (e) => toast.error(errorMessage(e, t)),
    },
  )
}
function onReply(threadId: string, body: string, replyToId: string | null = null) {
  replyThread.mutate(
    {
      path: { id: documentId.value, threadId },
      body: { body, ...definedProperties({ replyToId: replyToId || undefined }) },
    },
    { onSuccess: warnMentions, onError: (e) => toast.error(errorMessage(e, t)) },
  )
}

/** Named people who cannot open this page were not told (#76): say so, and offer Access…. */
const { nameOf } = useMembers()
function warnMentions(data: unknown) {
  warnMentionedWithoutAccess(data, { t, nameOf, openAccess: () => (accessOpen.value = true) })
}
function onResolve(threadId: string, resolved: boolean) {
  resolveThread.mutate(
    { path: { id: documentId.value, threadId }, body: { resolved } },
    { onError: (e) => toast.error(errorMessage(e, t)) },
  )
}
function onEditComment(threadId: string, commentId: string, body: string) {
  editComment.mutate(
    { path: { id: documentId.value, threadId, commentId }, body: { body } },
    { onError: (e) => toast.error(errorMessage(e, t)) },
  )
}
function onDeleteComment(threadId: string, commentId: string) {
  deleteComment.mutate(
    { path: { id: documentId.value, threadId, commentId } },
    {
      onSuccess: () => toast.success(t('documents.commentDeleted')),
      onError: (e) => toast.error(errorMessage(e, t)),
    },
  )
}

/**
 * The first open comment that still has a passage to jump to. An outdated
 * anchor has nothing on screen to scroll to, so it is not offered.
 */
const canvasEl = ref<InstanceType<typeof DocumentCanvas> | null>(null)
const jumpTarget = computed(() =>
  threads.value.find(
    (t) =>
      t.resolvable &&
      !t.resolved &&
      t.anchor?.type === 'text' &&
      !outdatedThreads.value.includes(t.threadId),
  ) ?? null,
)
function jumpToComment() {
  if (jumpTarget.value) canvasEl.value?.flashThread(jumpTarget.value.threadId)
}

/** Comment attachments belong to the page being commented on. */
const resolveDocumentId = async () => documentId.value

async function openFixChat(agent: string, passage: string, feedback: string) {
  const id = documentId.value
  const draft = t('mention.fixDraft', { passage: passage.slice(0, 8000), proposal: feedback.slice(0, 16000) })
  const title = t('mention.fixTitle', { passage: excerpt(passage, 80) })
  try {
    const { useAssistantStore } = await loadAssistantStore()
    const thread = await useAssistantStore().createDiscussionChat(id, agent, title, draft)
    await router.push('/assistant/' + encodeURIComponent(thread))
  } catch (error) {
    toast.error(errorMessage(error, t))
  }
}

/* ------------------------------------------------------- rail previews */
/*
 * A collapsed widget has to answer "is there anything in here for me?" — so
 * each one carries the single number or timestamp that decides it. These are
 * small reads, and two of the three are the very query the panel runs when
 * opened, which vue-query dedupes against.
 */

const revisionsPreview = useQuery(
  computed(() => ({ ...apiQueryOptions('/v1/documents/{id}/revisions', { path: { id: documentId.value } }), enabled: railReady.value && canReadHistory.value })),
)
const mergeRequestsPreview = useQuery(
  computed(() => ({
    ...apiQueryOptions('/v1/documents/{id}/merge-requests', { path: { id: documentId.value } }),
    enabled: railReady.value,
  })),
)
const workflowsPreview = useQuery(
  computed(() => ({
    ...apiQueryOptions('/v1/documents/{id}/workflow-runs', { path: { id: documentId.value } }),
    enabled: railReady.value && features.isOn('workflows'),
  })),
)
const activityPreview = useQuery(
  computed(() => ({
    ...apiQueryOptions('/v1/activity', {
      query: { workspaceId: getWorkspaceId(), documentId: documentId.value, limit: '1' },
    }),
    enabled: railReady.value,
  })),
)

const connectorsPreview = useQuery(
  computed(() => ({ ...apiQueryOptions('/v1/documents/{id}/connectors', { path: { id: documentId.value } }), enabled: railReady.value })),
)
// #81: the rail row's count, and the same cache entry ConflictsRail reads.
const conflictsPreview = useQuery(
  computed(() => ({
    ...apiQueryOptions('/v1/conflicts', { query: { workspaceId: getWorkspaceId(), documentId: documentId.value } }),
    enabled: railReady.value && features.isOn('conflicts'),
  })),
)
const openConflicts = computed(
  () => ((conflictsPreview.data.value as ListConflictsResponse | undefined)?.conflicts ?? []).filter((c) => c.status === 'open').length,
)

const issuesPreview = useQuery(
  computed(() => ({
    ...apiQueryOptions('/v1/knowledge-issues', {
      query: { workspaceId: getWorkspaceId(), documentId: documentId.value },
    }),
    enabled: railReady.value,
  })),
)

// The widget is drawn only once a score exists, so the preview query is also
// the widget's data — one request whether the row is open or not.
const qualityQuery = useQuery(
  computed(() => ({ ...apiQueryOptions('/v1/documents/{id}/quality', { path: { id: documentId.value } }), enabled: railReady.value })),
)
const quality = computed(() => qualityQuery.data.value as DocumentQualityResponse | undefined)

// Usage analytics (#79): the collapsed row previews the view count, so the
// page owns the query and the widget only draws. Read once per visit (#643):
// after the open beacon, so the count includes this view (#336) — or, with
// no beacon (Do Not Track, a failed send), after a few seconds.
const insightsArmed = ref(false)
let insightsFallback: ReturnType<typeof setTimeout> | undefined
function armInsightsLater() {
  insightsArmed.value = false
  clearTimeout(insightsFallback)
  insightsFallback = setTimeout(() => (insightsArmed.value = true), 3000)
}
const insightsQuery = useQuery(
  computed(() => ({
    ...apiQueryOptions('/v1/documents/{id}/insights', { path: { id: documentId.value } }),
    enabled: insightsArmed.value && features.isOn('analytics'),
  })),
)
const insights = computed(() => insightsQuery.data.value as PageInsightsResponse | undefined)

// The same query the declaration notice runs, which vue-query dedupes; the
// usages are read only once a declaration resolved to a connector.
const declarationPreview = useQuery(
  computed(() => ({ ...apiQueryOptions('/v1/documents/{id}/component', { path: { id: documentId.value } }), enabled: railReady.value })),
)
const declaration = computed(() => declarationPreview.data.value as ComponentDeclarationView | null | undefined)
const usagesPreview = useQuery(
  computed(() => ({
    ...apiQueryOptions('/v1/documents/{id}/component/usages', { path: { id: documentId.value } }),
    enabled: !!declaration.value && !declaration.value.warning,
  })),
)

const backlinksPreview = useQuery(
  computed(() => ({ ...apiQueryOptions('/v1/documents/{id}/backlinks', { path: { id: documentId.value } }), enabled: railReady.value })),
)
const backlinkCount = computed(
  () => (backlinksPreview.data.value as DocumentBacklinksResponse | undefined)?.backlinks.length ?? 0,
)

function documentPreviews() {
  const frontmatterKeys = content.value?.frontmatter
    ? Object.keys(content.value.frontmatter as Record<string, unknown>).length
    : 0

  const connectorLinks = (connectorsPreview.data.value as DocumentConnectorResponse | undefined)?.links
  let verification: string | null = null
  if (detail.value) {
    verification = archived.value
      ? t('verification.archived.badge')
      : t(`verification.state.${detail.value.document.verification ?? 'unverified'}`)
  }
  return {
    // The collapsed row carries the state itself — the one word that decides
    // whether to open it.
    verification,
    overview: detail.value ? `#${detail.value.revision.revisionNumber}` : null,
    operations: isSpec.value ? String(apiRef.operations.value.length) : null,
    // The collapsed row carries the one fact that decides whether to open it:
    // which system this page answers to, or nothing at all.
    connectors: connectorLinks?.length
      ? (connectorLinks[0].connectorName ?? null)
      : null,
    // Where it reads from; the widget says whether it is following (#674).
    source: (() => {
      const url = connectorLinks?.find((l) => l.kind === 'web')?.link.externalUrl
      return url ? new URL(url).host : null
    })(),
    frontmatter: frontmatterKeys ? t('count.fields', { n: frontmatterKeys }, frontmatterKeys) : null,
  }
}

function reviewPreviews() {
  const workflowRuns = (workflowsPreview.data.value as DocumentWorkflowRunsResponse | undefined)?.runs
  const workflowsAwaiting =
    workflowRuns?.reduce((sum, r) => sum + r.nodeStats.awaitingReview, 0) ?? 0

  const issues = (issuesPreview.data.value as ListKnowledgeIssuesResponse | undefined)?.issues
  const openIssues = issues?.filter((i) => isOpenIssueStatus(i.status)).length ?? 0
  const currentQuality = quality.value
  let qualityText: string | null = null
  if (currentQuality?.score) {
    qualityText = currentQuality.stale
      ? t('quality.rail.previewStale', { n: currentQuality.score.overall })
      : t('quality.rail.preview', { n: currentQuality.score.overall })
  }
  let issuesText: string | null = null
  if (issues) issuesText = openIssues ? t('count.openIssues', { n: openIssues }, openIssues) : t('knowledgeIssue.none')
  let workflowsText: string | null = null
  if (workflowRuns) {
    if (workflowsAwaiting) workflowsText = `${workflowsAwaiting} to review`
    else if (workflowRuns.length) workflowsText = t('count.runs', { n: workflowRuns.length }, workflowRuns.length)
    else workflowsText = 'none'
  }
  return { quality: qualityText, issues: issuesText, workflows: workflowsText }
}

const previewFor = computed<Record<RailWidget, string | null>>(() => {
  const revisions = (revisionsPreview.data.value as ListRevisionsResponse | undefined)?.revisions
  const mrs = (mergeRequestsPreview.data.value as ListMergeRequestsResponse | undefined)?.mergeRequests
  const latest = (activityPreview.data.value as ListActivityResponse | undefined)?.entries?.[0]
  let graph: string | null = null
  if (relations.value) {
    graph = relations.value.length ? t('count.relations', { n: relations.value.length }, relations.value.length) : 'no relations'
  }
  return {
    ...documentPreviews(),
    revisions: revisions ? t('count.revisions', { n: revisions.length }, revisions.length) : null,
    'merge-requests': mergeRequestPreview(mrs, t),
    conflicts: openConflicts.value ? String(openConflicts.value) : null,
    backlinks: backlinkCount.value ? t('count.backlinks', { n: backlinkCount.value }, backlinkCount.value) : null,
    comments: unplacedOpen.value
      ? t('count.openComments', { n: unplacedOpen.value }, unplacedOpen.value)
      : t('count.threads', { n: unplacedThreads.value.length }, unplacedThreads.value.length),
    insights: insights.value ? t('analytics.viewsCount', { n: insights.value.views }, insights.value.views) : null,
    ...reviewPreviews(),
    graph,
    activity: latest ? relativeTime(latest.createdAt) : null,
    'used-by': (() => {
      const u = usagesPreview.data.value as CodeUsagesResponse | undefined
      if (declaration.value?.warning) return t('component.usedBy.unresolvedShort')
      if (!u) return null
      const n = u.usages.length + u.truncated
      return t('count.usages', { n }, n)
    })(),
  }
})

/* ------------------------------------------------------------- lifecycle */

const viewingRevision = computed(
  () => revisionParam.value ?? asOfRevision.value ?? branchRevision.value,
)
// An API spec (#78) renders as a reference rather than a page, and is edited as text.
const isSpec = computed(() => detail.value?.document.kind === 'openapi' || detail.value?.document.kind === 'asyncapi')
// A QA test fixture (#483) renders its steps, and has its own step editor.
const isFixture = computed(() => detail.value?.document.kind === 'test-fixture')
// Pin both OpenAPI reads to the same head, including when a live update
// advances it. A historical view must resolve before we show any operations.
const openApi = computed(() => detail.value?.document.kind === 'openapi')
const specRevision = computed(() => {
  if (!openApi.value || asOfParam.value || viewingBranch.value) return viewingRevision.value
  return viewingRevision.value ?? detail.value?.revision.revisionId ?? null
})
// Wait for the lazy reference to mount so loading agrees with SSR and a
// cached selection has a scroll target.
const referenceView = useTemplateRef('referenceView')
const specReady = computed(() => openApi.value ? !!referenceView.value && !!specRevision.value : isSpec.value)
const apiRef = useApiReference(documentId, specRevision, specReady)
const readerQuery = computed(() => openApi.value
  ? { ...route.query, revision: undefined, exact: undefined, asOf: undefined, branch: undefined }
  : undefined)
const headLink = computed(() => ({ path: `/documents/${documentId.value}`, query: readerQuery.value }))
// A reader's act (feature 15): a guest granted the page comments, as the API lets them.
const mayComment = usePermission('document:comment', pageId)
const canComment = computed(() => mayComment.value && !viewingRevision.value)
// Usage analytics (#79): opening this page is one view, once it is known to be
// readable — a refused or missing page records nothing. The insights read
// waits for it; if the fallback already read, it is read again (#336).
usePageView(
  () =>
    detail.value ? { documentId: documentId.value, revisionId: viewingRevision.value ?? detail.value.revision.revisionId } : null,
  (id) => {
    if (id !== documentId.value) return
    clearTimeout(insightsFallback)
    if (!insightsArmed.value) insightsArmed.value = true
    else if (features.isOn('analytics')) void insightsQuery.refetch()
  },
)

onMounted(() => {
  if (!isFreshAndSettled()) void refresh()
  armInsightsLater()
  void loadRelations()
  if (!store.treeLoaded) void store.fetchTree()
})
onUnmounted(() => {
  clearTimeout(insightsFallback)
})

// Route reuse: navigating to a different document keeps this component alive.
watch(documentId, () => {
  detail.value = cachedDetail()
  relations.value = null
  error.value = null
  restrictedRefusal.value = false
  renderedHeadings.value = null
  outdatedThreads.value = []
  // The page has moved on, so the read that was out belongs to the old one.
  refresh = singleFlight(load)
  if (!isFreshAndSettled()) void refresh()
  armInsightsLater()
  void loadRelations()
})

// Feature 04: live refresh when this document is re-indexed elsewhere.
watch(
  () => events.lastEvent,
  (e) => {
    if (!e || e.documentId !== documentId.value) return
    // Verification, ownership and archive events (docs/features/39) change
    // what the bar says and nothing else: the detail is re-read, the
    // content is not. Comments have their own query and are not re-read here.
    if (e.type.startsWith('document.')) {
      if (!e.type.startsWith('document.comment.')) void refresh()
      return
    }
    if (!e.type.startsWith('revision.')) return
    // Relations are re-extracted by any indexing pass, so they are always worth
    // re-reading. Content is the live rules' (see contentQuery): a cascade that
    // leaves the head where it was answers the same bytes, and the editor —
    // its selection, scroll position and comment decorations — stays put.
    void loadRelations(true)
    void refresh()
  },
)

// The stream dropped and came back: the frames sent while it was down were
// never delivered, so this page catches up now.
watch(() => events.reconnects, () => void refresh())

// The tab was hidden: nothing is delivered to a sleeping tab, so returning to
// it is the other moment something may have moved without the page hearing it.
const visibility = useDocumentVisibility()
watch(visibility, (now, before) => {
  if (now === 'visible' && before === 'hidden') void refresh()
})
</script>

<template>
  <!-- The page's actions (#441), at the end of the trail's row: where you are
       on the left, what you can do to it on the right, one strip that stays
       put while the page scrolls. Only acts on the page itself — History and
       Graph live in the rail and Export in ⋯, so neither is said twice.
       Quiet first (who hears about it, who may open it, who else may), then
       the two verbs with their words, then ⋯. -->
  <Teleport to="#kn-page-actions">
    <template v-if="detail">
      <WatchButton subject-type="document" :subject-id="detail.document.documentId" compact />
      <!-- Handing the page to people outside the workspace is an editor's act
           (docs/features/43); the server checks the page level and the workspace switch. -->
      <SharePopover
        v-if="mayEdit && !archived"
        :document-id="detail.document.documentId"
        :restricted="!!detail.document.restricted"
        compact
      />
      <!-- Who may open the page (#76). Offered to every reader: a manager
           edits it, anyone else is told where they stand. The icon is the
           page's state, so a restricted page reads as one from its row. -->
      <!-- A private draft (#474) says so in words, and the same control shares
           it: the Access dialog lists who it is shared with. -->
      <Button
        v-if="detail.document.draftOwnerId"
        variant="ghost"
        size="sm"
        data-draft="true"
        :title="t('access.draft.hint')"
        @click="accessOpen = true"
      >
        <NotepadTextDashed class="size-3.5" aria-hidden="true" />
        <span class="kn-bar-label">{{ t('access.draft.label') }}</span>
        <span class="sr-only">{{ t('access.draft.share') }}</span>
      </Button>
      <Button
        v-else
        variant="ghost"
        size="icon-sm"
        :data-restricted="detail.document.restricted ? 'true' : undefined"
        :title="detail.document.restricted ? t('access.lockedLabel') : t('access.action')"
        :aria-label="detail.document.restricted ? t('access.lockedLabel') : t('access.action')"
        @click="accessOpen = true"
      >
        <Lock v-if="detail.document.restricted" class="size-4" aria-hidden="true" />
        <LockOpen v-else class="size-4" aria-hidden="true" />
      </Button>
      <span class="kn-bar-rule" aria-hidden="true" />
      <!-- Every reader can hand the page to an AI tool (issue #68). -->
      <PageAiActions
        :document-id="detail.document.documentId"
        :title="detail.document.title"
        :revision-id="viewingRevision"
      />
      <Button
        v-if="canPublish"
        size="sm"
        :disabled="publishing"
        :title="t('access.draft.publishHint')"
        @click="publishDraft"
      >
        <Send class="size-3.5" aria-hidden="true" />
        <span class="kn-bar-label">{{ t('access.draft.publish') }}</span>
      </Button>
      <!-- A source-backed page (#674) has no Edit: the rail's Source widget is where it is acted on. -->
      <span
        v-if="sourceBacked"
        class="inline-flex h-8 items-center gap-1.5 px-2 text-xs text-muted-foreground"
        :title="t('sources.followsHint')"
      >
        <Globe class="size-3.5" aria-hidden="true" />
        <span class="kn-bar-label">{{ t('sources.follows') }}</span>
      </span>
      <Button v-else-if="mayEdit && !archived" variant="outline" size="sm" as-child>
        <RouterLink
          :to="`/documents/${detail.document.documentId}/${isSpec ? 'spec' : isFixture ? 'fixture' : 'edit'}`"
          :title="hasUnstaged ? t('editor.unstaged.label') : t('common.edit')"
        >
          <Pencil class="size-3.5" />
          <span class="kn-bar-label">{{ t('common.edit') }}</span>
          <span v-if="hasUnstaged" class="kn-dirty-dot" aria-hidden="true" />
          <span v-if="hasUnstaged" class="sr-only">{{ t('editor.unstaged.label') }}</span>
        </RouterLink>
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger as-child>
          <Button
            variant="ghost"
            size="icon-sm"
            class="kn-row-only"
            :aria-label="t('documents.moreActions')"
            :title="t('documents.moreActions')"
          >
            <MoreHorizontal class="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" class="w-52">
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <Download class="size-4" /> {{ t('export.action') }}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent class="w-44">
              <DropdownMenuItem v-for="f in EXPORT_FORMATS" :key="f" @select="openExport(f)">
                {{ t(`export.format.${f}`) }}
              </DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuItem as-child>
            <RouterLink :to="{ path: routeScope.projectPath(detail.document.projectId, '/board'), query: { document: documentId } }">
              <Columns3 class="size-4" /> {{ t('board.linked') }}
            </RouterLink>
          </DropdownMenuItem>
          <DropdownMenuItem v-if="canPlan && !viewingRevision && !archived" as-child>
            <RouterLink :to="{ path: routeScope.projectPath(detail.document.projectId, '/board'), query: { from: documentId } }">
              <Columns3 class="size-4" /> {{ t('board.from') }}
            </RouterLink>
          </DropdownMenuItem>
          <DropdownMenuItem v-if="canContribute && saveAsPage" @select="saveAsOpen = true">
            <LayoutTemplate class="size-4" /> {{ t('templates.saveAs.action') }}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <!-- Reader preferences, not page actions (#422): full width applies
               to every page and is remembered in a cookie. -->
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <Eye class="size-4" /> {{ t('documents.menu.view') }}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent class="w-52">
              <DropdownMenuCheckboxItem :model-value="layout.fullWidth" @update:model-value="layout.setFullWidth">
                {{ t('documents.fullWidth') }}
              </DropdownMenuCheckboxItem>
              <DropdownMenuCheckboxItem :model-value="railShown" @update:model-value="setRailShown">
                {{ t('documents.pageRail') }}
              </DropdownMenuCheckboxItem>
              <!-- Only on pages that actually have vocabulary in them: a switch
                   for something the page does not do is noise. -->
              <DropdownMenuCheckboxItem
                v-if="canvasEl?.hasGlossary"
                :model-value="!!canvasEl?.glossaryOn"
                @update:model-value="canvasEl?.toggleGlossaryLinks()"
              >
                {{ t('glossary.toggleLinks') }}
              </DropdownMenuCheckboxItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>
      <!-- ⋯ spelled out for the phone's aside (assets/style.css), which has
           the room to show every action at once: the same items, as rows. -->
      <span class="kn-bar-rule kn-aside-only" aria-hidden="true" />
      <Button as-child variant="ghost" size="sm" class="kn-aside-only">
        <RouterLink :to="{ path: routeScope.projectPath(detail.document.projectId, '/board'), query: { document: documentId } }">
          <Columns3 class="size-4" /><span class="kn-bar-label">{{ t('board.linked') }}</span>
        </RouterLink>
      </Button>
      <Button v-if="canPlan && !viewingRevision && !archived" as-child variant="ghost" size="sm" class="kn-aside-only">
        <RouterLink :to="{ path: routeScope.projectPath(detail.document.projectId, '/board'), query: { from: documentId } }">
          <Columns3 class="size-4" /><span class="kn-bar-label">{{ t('board.from') }}</span>
        </RouterLink>
      </Button>
      <!-- Export stays one row with its formats behind it, as in ⋯. -->
      <DropdownMenu>
        <DropdownMenuTrigger as-child>
          <Button variant="ghost" size="sm" class="kn-aside-only">
            <Download class="size-4" aria-hidden="true" />
            <span class="kn-bar-label">{{ t('export.heading') }}</span>
            <ChevronDown class="kn-aside-chevron size-4" aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" class="w-56">
          <DropdownMenuItem v-for="f in EXPORT_FORMATS" :key="f" @select="openExport(f)">
            {{ t(`export.format.${f}`) }}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <template v-if="canContribute && saveAsPage">
        <span class="kn-bar-rule kn-aside-only" aria-hidden="true" />
        <Button variant="ghost" size="sm" class="kn-aside-only" @click="saveAsOpen = true">
          <LayoutTemplate class="size-4" aria-hidden="true" />
          <span class="kn-bar-label">{{ t('templates.saveAs.action') }}</span>
        </Button>
      </template>
      <span class="kn-bar-rule kn-aside-only" aria-hidden="true" />
      <div class="kn-aside-only" role="group" :aria-label="t('documents.menu.view')">
        <p class="kn-aside-caption" aria-hidden="true">{{ t('documents.menu.view') }}</p>
        <Button variant="ghost" size="sm" :aria-pressed="layout.fullWidth" @click="layout.setFullWidth(!layout.fullWidth)">
          <Check class="size-4" :class="layout.fullWidth ? '' : 'invisible'" aria-hidden="true" />
          <span class="kn-bar-label">{{ t('documents.fullWidth') }}</span>
        </Button>
        <Button variant="ghost" size="sm" :aria-pressed="railShown" @click="setRailShown(!railShown)">
          <Check class="size-4" :class="railShown ? '' : 'invisible'" aria-hidden="true" />
          <span class="kn-bar-label">{{ t('documents.pageRail') }}</span>
        </Button>
        <Button
          v-if="canvasEl?.hasGlossary"
          variant="ghost"
          size="sm"
          :aria-pressed="!!canvasEl?.glossaryOn"
          @click="canvasEl?.toggleGlossaryLinks()"
        >
          <Check class="size-4" :class="canvasEl?.glossaryOn ? '' : 'invisible'" aria-hidden="true" />
          <span class="kn-bar-label">{{ t('glossary.toggleLinks') }}</span>
        </Button>
      </div>
    </template>
  </Teleport>

  <RequestAccessCard v-if="restrictedRefusal" resource-type="document" :resource-id="documentId" />
  <PageState v-else-if="error" state="error" :description="error" />

  <!-- Shaped like the page it stands in for — a title, a column, a rail —
       rather than a stack of generic bars, so the layout does not visibly
       re-flow the moment the real thing lands on top of it. -->
  <div v-else-if="!detail" class="space-y-4">
    <Skeleton class="h-8 w-1/2" />
    <div :class="railShown ? 'grid gap-6 xl:grid-cols-[minmax(0,1fr)_28rem]' : ''">
      <Skeleton class="h-96 w-full" />
      <Skeleton v-if="railShown" class="hidden h-72 w-full xl:block" />
    </div>
  </div>

  <template v-else>
    <PageLayout variant="detail" :title="detail.document.title">
      <!-- The rail's switch (#698) on the title's row, at its far end: above
           the rail's corner when the rail is there, so it reads as that
           panel's control. A column only exists from `xl` (#1047); below it ⋯ → View
           and the phone aside carry the same switch. -->
      <template #actions>
        <Button
          variant="ghost"
          size="icon-lg"
          class="hidden xl:inline-flex"
          :class="railShown ? 'bg-accent text-accent-foreground' : 'text-muted-foreground'"
          :aria-pressed="railShown"
          :aria-label="t('documents.pageRail')"
          :title="t('documents.pageRail')"
          @click="setRailShown(!railShown)"
        >
          <PanelRight class="size-5" aria-hidden="true" />
        </Button>
      </template>
      <template #status>
        <Badge variant="outline">{{ labelFor(t, 'category', detail.document.category) }}</Badge>
        <Badge :variant="statusVariant(detail.revision.status)">{{ labelFor(t, 'revisionStatus', detail.revision.status) }}</Badge>
        <Badge v-if="templateChip" variant="outline" class="text-muted-foreground gap-1 font-normal">
          <LayoutTemplate class="size-3" aria-hidden="true" />
          {{ templateChip }}
        </Badge>
        <!-- The page's methodology level (#1266): derived from its template, never stored. -->
        <Badge v-if="detail.document.level" variant="outline" class="text-muted-foreground gap-1 font-normal" :title="t('documents.level', { name: detail.document.level.name })">
          <Layers class="size-3" aria-hidden="true" />
          <span class="sr-only">{{ t('documents.levelLabel') }}: </span>{{ detail.document.level.name }}
        </Badge>
      </template>


      <template #meta>
        <p class="text-xs text-muted-foreground">
          {{ t('documents.revisionNumber', { n: detail.revision.revisionNumber }) }}
          <span class="font-mono">({{ detail.revision.revisionId.slice(0, 8) }})</span>
          <template v-if="detail.revision.finalizedAt">
            · {{ t('documents.finalizedAt', { when: formatDateTime(detail.revision.finalizedAt) }) }}
          </template>
        </p>
        <CollabDraftBadge :document-id="documentId" :branch="detail.document.defaultBranch" context="page" />
      </template>

      <!-- Rail: everything about the page rather than in it ------------- -->
      <template v-if="railShown" #rail>
        <PageRail
          :widgets="visibleWidgets"
          surface="document"
          :default-open="['operations', 'verification', 'source', 'overview', 'comments']"
          :previews="previewFor"
          @expand="expanded = $event"
        >
          <!-- Above the stack and outside it: the contents belong to the page
               being read, not to the facts about it. -->
          <template #before>
            <TocRail v-if="!isSpec && !isFixture && headings.length > 1" class="hidden xl:block" :headings="headings" />
          </template>

          <!-- Hidden while reading an old revision: the stamp is about the head. -->
          <template #widget-operations><ApiOperationIndex :state="apiRef" /></template>
          <template #widget-verification>
            <VerificationBar
              v-if="!viewingRevision"
              :detail="detail"
              @update:detail="detail = $event"
              @reload="refresh()"
            />
            <p v-else class="text-xs text-muted-foreground">{{ t('verification.headOnly') }}</p>
          </template>

          <template #widget-source>
            <SourceRail :document-id="documentId" :can-edit="mayEdit && !archived" @synced="refresh()" />
          </template>

          <!-- What this page *is*: the facts a reader checks before trusting it. -->
          <template #widget-overview>
            <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">
              <dt class="text-muted-foreground">{{ t('documents.revision') }}</dt>
              <dd class="text-right">
                #{{ detail.revision.revisionNumber }}
                <span class="font-mono text-xs">{{ detail.revision.revisionId.slice(0, 8) }}</span>
              </dd>
              <dt class="text-muted-foreground">{{ t('documents.status') }}</dt>
              <dd class="text-right">
                <Badge :variant="statusVariant(detail.revision.status)">{{ labelFor(t, 'revisionStatus', detail.revision.status) }}</Badge>
              </dd>
              <dt class="text-muted-foreground">{{ t('documents.category') }}</dt>
              <dd class="truncate text-right">{{ labelFor(t, 'category', detail.document.category) }}</dd>
              <dt class="text-muted-foreground">{{ t('documents.type') }}</dt>
              <dd class="truncate text-right">{{ detail.revision.contentType }}</dd>
              <dt class="text-muted-foreground">{{ t('documents.finalized') }}</dt>
              <dd class="text-right">
                {{ detail.revision.finalizedAt ? formatDateTime(detail.revision.finalizedAt) : '—' }}
              </dd>
              <dt class="text-muted-foreground">{{ t('documents.hash') }}</dt>
              <dd class="truncate text-right font-mono text-xs" :title="detail.revision.contentHash ?? ''">
                {{ detail.revision.contentHash?.slice(0, 12) ?? '—' }}
              </dd>
            </dl>

            <div v-if="relations && relations.length" class="mt-3 border-t pt-3">
              <p class="mb-1.5 text-xs text-muted-foreground">
                {{ t('documents.relationsCount') }} <span class="text-foreground">{{ relations.length }}</span>
              </p>
              <div class="kn-relations flex flex-wrap items-center gap-1.5">
                <RelationChip v-for="r in visibleRelations" :key="`${r.type}:${r.to.key}`" :relation="r" />
                <button
                  v-if="relations.length > RELATION_PREVIEW"
                  class="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
                  @click="showAllRelations = !showAllRelations"
                >
                  {{ showAllRelations ? t('common.showFewer') : t('common.andNMore', { n: relations.length - RELATION_PREVIEW }) }}
                </button>
              </div>
            </div>
          </template>

          <template #widget-comments>
            <p class="mb-2 text-xs text-muted-foreground">{{ t('documents.unplacedCommentsHint') }}</p>
            <div class="space-y-2">
              <ThreadCard
                v-for="thread in unplacedThreads"
                :key="thread.threadId"
                :thread="thread"
                :outdated="outdatedThreads.includes(thread.threadId)"
                :readonly="!canComment"
                :busy="threadsBusy"
                :resolve-document-id="resolveDocumentId"
                :open-fix-chat="features.isOn('assistant') ? openFixChat : undefined"
                teach-kind="document-thread"
                @reply="(b: string, p: string | null) => onReply(thread.threadId, b, p)"
                @resolve="(r: boolean) => onResolve(thread.threadId, r)"
                @edit="(c: string, b: string) => onEditComment(thread.threadId, c, b)"
                @delete="(c: string) => onDeleteComment(thread.threadId, c)"
              />
            </div>
          </template>

          <template #widget-frontmatter>
            <pre class="overflow-x-auto rounded bg-muted/40 p-2 text-xs">{{ JSON.stringify(content?.frontmatter, null, 2) }}</pre>
          </template>

          <template #widget-revisions><RevisionsView :document-id="documentId" :reader-query="readerQuery" :source-backed="sourceBacked && mayEdit && !archived" @restored="refresh()" /></template>
          <template #widget-merge-requests><MergeRequestList :document-id="documentId" /></template>
          <template #widget-conflicts>
            <ConflictsRail :document-id="documentId" />
          </template>
          <template #widget-issues>
            <KnowledgeIssuesRail
              :document-id="documentId"
              :title="detail.document.title"
              :revision-id="content?.revisionId ?? detail.revision.revisionId"
            />
          </template>
          <template #widget-quality>
            <QualityRail v-if="quality?.score" :quality="quality" />
          </template>
          <template #widget-graph>
            <GraphView :document-id="documentId" />
            <WorkTree v-if="detail && !archived" class="mt-4" :project-id="detail.document.projectId" :document-id="documentId" />
          </template>
          <template #widget-backlinks><BacklinksRail :document-id="documentId" /></template>
          <template #widget-insights>
            <PageInsightsRail v-if="insights" :insights="insights" />
          </template>
          <template #widget-used-by>
            <UsedByRail
              :document-id="documentId"
              :project-id="detail?.document.projectId"
              :parent-id="detail?.document.parentId"
            />
          </template>
          <template #widget-workflows><WorkflowRail :document-id="documentId" /></template>
          <template #widget-connectors>
            <ConnectorRail
              :document-id="documentId"
              :drift-check="detail?.document.kind === 'openapi' && mayEdit && !archived && !viewingRevision"
            />
          </template>
          <!-- Bounded to sit inside the widget's own cap rather than past it.
               Left at the 60vh default, the feed's scrollport was taller than
               the card holding it, so the rail scrolled the card while the card
               scrolled the feed — two scrollbars for one list, and the paging
               sentinel on whichever one you were not using. One scrollport, and
               the virtualizer keeps it to the rows on screen however long the
               history gets. -->
          <template #widget-activity>
            <ActivityFeed :document-id="documentId" height="18rem" />
          </template>

          <!-- Under the stack rather than in it: this is the way back to a
               passage somebody is waiting on, not a fact about the page. -->
          <template #after>
            <p v-if="jumpTarget" class="px-1 text-xs text-muted-foreground">
              <button class="underline underline-offset-2 hover:text-foreground" @click="jumpToComment">
                {{ t('count.openComments', { n: unresolvedCount }, unresolvedCount) }}
              </button>
            </p>
          </template>
        </PageRail>
      </template>

      <!-- Main column: what this is, what it says, what was said about it -->
      <section class="space-y-2">
        <!-- #708: a passage link whose lines the head no longer has. Said, never
             guessed at: the way to the passage is the revision it was taken from. -->
        <p v-if="passage === 'gone' && pinnedRevision" class="flex items-start gap-1.5 text-xs text-muted-foreground" role="status">
          <History class="mt-px size-3.5 shrink-0" aria-hidden="true" />
          <span>
            {{ t('documents.passage.changed') }}
            <RouterLink
              class="underline underline-offset-2 hover:text-foreground"
              :to="{ query: { revision: pinnedRevision, exact: '1' }, hash: route.hash }"
            >{{ t('documents.passage.openPinned') }}</RouterLink>
          </span>
        </p>
        <!-- #81: as of a point — the date, the tag when it was one, and the
             revision that was the page then. A note, not an alert: the page is
             fine, the reader asked for its past. -->
        <p v-if="asOfResolved && viewingRevision" class="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
          <History class="size-3.5 shrink-0" aria-hidden="true" />
          <span>
            {{ asOfResolved.kind === 'tag'
              ? t('documents.asOfBannerTag', { date: formatDate(asOfResolved.at), tag: asOfResolved.ref.slice(4) })
              : t('documents.asOfBanner', { date: formatDate(asOfResolved.at) }) }}
          </span>
          <span class="font-mono">({{ viewingRevision.slice(0, 8) }})</span>
          <RouterLink :to="headLink" class="underline">{{ t('documents.backToHead') }}</RouterLink>
        </p>
        <!-- #474: an unpublished edit, named as one, with the way into it for
             whoever may write there and the way back to what readers see. -->
        <p v-else-if="viewingBranch && viewingRevision" class="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
          <NotepadTextDashed class="size-3.5 shrink-0" aria-hidden="true" />
          <span>
            {{
              branchOwner === auth.me?.userId
                ? t('documents.branchView.mine')
                : branchOwner
                  ? t('documents.branchView.theirs', { name: nameOf(branchOwner) })
                  : t('documents.branchView.named', { name: viewingBranch })
            }}
          </span>
          <RouterLink
            v-if="mayEditBranch && !archived && !sourceBacked"
            :to="branchOwner === auth.me?.userId ? `/documents/${documentId}/edit` : `/documents/${documentId}/edit?branch=${encodeURIComponent(viewingBranch)}`"
            class="underline"
          >
            {{ t('documents.branchView.edit') }}
          </RouterLink>
          <RouterLink :to="headLink" class="underline">{{ t('documents.branchView.published') }}</RouterLink>
        </p>
        <p v-else-if="viewingRevision" class="text-xs text-muted-foreground">
          {{ t('documents.viewingRevision', { id: viewingRevision.slice(0, 8) }) }}
          <RouterLink :to="headLink" class="underline">{{ t('documents.backToHead') }}</RouterLink>
        </p>
        <!-- About the head, like the verification stamp. -->
        <ComponentDeclarationNotice v-if="!viewingRevision" :document-id="documentId" />
        <!-- Below xl (#1047) the rail sits under the whole body, after the text its
             contents list navigates: offer the list first, folded (#1053). -->
        <details
          v-if="content && !isSpec && !isFixture && !contentError && headings.length > 1"
          class="rounded-md border px-3 py-2 text-sm xl:hidden"
        >
          <summary class="cursor-pointer font-medium">{{ t('tree.onThisPage') }}</summary>
          <TocRail bare class="mt-2" :headings="headings" />
        </details>
        <ApiReferenceView v-if="isSpec" ref="referenceView" :state="apiRef" :drawer="operationsDrawer" :workspace-id="detail.document.workspaceId" />
        <TestFixtureView v-else-if="isFixture" :document-id="documentId" :revision-id="viewingRevision" />
        <PageState v-else-if="contentError" state="error" :description="contentError" />
        <PageState v-else-if="!content" state="loading" :rows="1" row-class="h-96" />
        <DocumentCanvas
          v-else
          ref="canvasEl"
          :markdown="content.markdown"
          :document-id="documentId"
          :project-id="detail.document.projectId"
          :frontmatter="content.frontmatter"
          :title="detail.document.title"
          :revision-id="content.revisionId"
          :threads="threads"
          :focus-thread="focusThread"
          :open-fix-chat="features.isOn('assistant') ? openFixChat : undefined"
          :can-comment="canComment"
          :busy="threadsBusy"
          :resolve-document-id="resolveDocumentId"
          :passage="passage === 'gone' ? null : passage"
          @create-thread="onCreateThread"
          @reply="onReply"
          @resolve="onResolve"
          @edit="onEditComment"
          @delete="onDeleteComment"
          @outdated="outdatedThreads = $event"
          @headings="renderedHeadings = $event"
        />
      </section>
    </PageLayout>

    <!-- A widget, given room. A revision table or a change list needs width the
         rail does not have, and sending the reader to another page to get it
         loses their place. -->
    <Dialog
      :open="expanded !== null && expanded !== 'graph'"
      @update:open="(v: boolean) => !v && (expanded = null)"
    >
      <!-- On a phone the widget is a full-screen sheet; the body takes the
           rest of it and scrolls (#1054). From sm up nothing changes. -->
      <DialogContent class="max-w-5xl max-sm:inset-0 max-sm:top-0 max-sm:left-0 max-sm:h-dvh max-sm:w-screen max-sm:max-h-dvh max-sm:translate-none max-sm:grid-rows-[auto_minmax(0,1fr)] max-sm:rounded-none max-sm:p-4">
        <DialogHeader>
          <DialogTitle>{{ expandedWidget?.label }} — {{ detail.document.title }}</DialogTitle>
        </DialogHeader>
        <div class="max-h-[70vh] max-sm:max-h-none max-sm:min-h-0 overflow-auto pr-1">
          <RevisionsView v-if="expanded === 'revisions'" :document-id="documentId" :reader-query="readerQuery" :source-backed="sourceBacked && mayEdit && !archived" @restored="refresh()" />
          <MergeRequestList v-else-if="expanded === 'merge-requests'" :document-id="documentId" />
          <!-- Sized under the dialog's own 70vh so the feed keeps the scroll,
               for the same reason it does in the rail. -->
          <ActivityFeed v-else-if="expanded === 'activity'" :document-id="documentId" height="56vh" />
        </div>
      </DialogContent>
    </Dialog>

    <!-- The graph gets its own frame rather than the scrolling dialog above.
         A force layout inside a 64rem box with the page still showing around it
         is the rail's problem at a larger size; this is the gallery gesture —
         everything else goes away and the graph fills the screen. -->
    <GraphLightbox
      :open="expanded === 'graph'"
      :title="`${t('rail.graph')} — ${detail.document.title}`"
      @update:open="(v: boolean) => !v && (expanded = null)"
    >
      <GraphView :document-id="documentId" variant="full" />
    </GraphLightbox>

    <!-- Ask-AI chat about this page -->
    <AskAssistant :document-id="documentId" :title="detail.document.title" />

    <SaveAsTemplateDialog v-model:open="saveAsOpen" :page="saveAsPage" />
    <ExportDialog
      v-model:open="exportOpen"
      :initial-format="exportFormat"
      :target="{ kind: 'document', documentId: detail.document.documentId, title: detail.document.title }"
    />
    <PageAccessDialog
      v-model:open="accessOpen"
      resource-type="document"
      :resource-id="detail.document.documentId"
      :title="detail.document.title"
      @saved="onAccessSaved"
    />
  </template>
</template>
