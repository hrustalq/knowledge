import { defineStore } from 'pinia'
import { toRaw } from 'vue'
import type {
  DocumentAuthorFilter,
  DocumentCategory,
  DocumentSort,
  DocumentSummary,
  DocumentLocationResponse,
  SortOrder,
  DocumentTreeNode,
  WorkspaceGraphResponse,
} from '@knowledge/contracts'
import { api, fetchApi } from '@/shared/api/queries'
import { getDocumentSort, getProjectId, getWorkspaceId, setDocumentSort } from '@/shared/api/api'

/**
 * The scope every read here carries: the workspace, the active project when
 * there is one (without it the API spans the workspace), and archived pages
 * only when the reader asked to see them.
 */
function scopeQuery(showArchived = false) {
  const projectId = getProjectId()
  return {
    workspaceId: getWorkspaceId(),
    ...(projectId ? { projectId } : {}),
    ...(showArchived ? { includeArchived: '1' } : {}),
  }
}

export interface DocumentFilters {
  categories: DocumentCategory[]
  projectIds: string[]
  /** Tag entity keys, e.g. 'tag:security'. */
  tags: string[]
  /** Created by me / by others (#1256); null is everyone. */
  author: DocumentAuthorFilter | null
}

export const EMPTY_FILTERS: DocumentFilters = { categories: [], projectIds: [], tags: [], author: null }

/**
 * One ancestor above where the caller's tree begins (#76). `hidden` is a page
 * the caller may not open — a guest's ungranted parent — known only by its id.
 */
export interface AncestorCrumb {
  documentId: string
  title: string
  hidden: boolean
}

/**
 * Rows per request. The list scrolls forever, so this is a fetch size, not a
 * page size — big enough that scrolling rarely outruns it, small enough that
 * the first screen arrives immediately.
 */
export const LIST_PAGE = 50

/**
 * How long `invalidate` waits for the rest of the burst.
 *
 * A dependent re-index emits one event per page it touched and they land within
 * a few hundred milliseconds of each other, so this is long enough to catch a
 * cascade and short enough that a single change still lands while the reader is
 * looking at it.
 */
const INVALIDATE_WINDOW = 250

/**
 * In-flight requests, per store instance and keyed by what they are fetching.
 *
 * Several components want the same thing on the same tick — the sidebar pane
 * and the breadcrumbs both want the trail for the page you just opened, and the
 * sidebar, the breadcrumbs and the page all want the tree — so the request is
 * shared rather than repeated, and callers that arrive late await the answer
 * that is already on its way.
 *
 * WeakMaps keyed by the store, not plain module-level maps: this module is
 * shared by every concurrent SSR render, and a bare map would hand one render a
 * promise that resolves into another request's store. They are not state,
 * because an in-flight request is a fact about this process — the server
 * serializes its store into the page, so a marker for a fetch the SSR render
 * started would otherwise reach the browser describing a request that is
 * already over and will never land.
 *
 * Keyed by `toRaw(this)`, not `this`: in development Pinia's devtools plugin
 * calls every action of an options store through a fresh Proxy of it, so a
 * bare `this` never matched and each caller sent its own request (#279).
 */
const revealing = new WeakMap<object, Map<string, Promise<DocumentTreeNode[]>>>()
const childFetches = new WeakMap<object, Map<string, Promise<void>>>()
const treeFetches = new WeakMap<object, Promise<void>>()
/** The pending coalesced refresh — see `invalidate`. */
const invalidations = new WeakMap<
  object,
  { timer: ReturnType<typeof setTimeout>; resolve: () => void }
>()

function inFlight<T>(registry: WeakMap<object, Map<string, T>>, store: object): Map<string, T> {
  let map = registry.get(store)
  if (!map) {
    map = new Map<string, T>()
    registry.set(store, map)
  }
  return map
}

function walk(nodes: DocumentTreeNode[], id: string): DocumentTreeNode | null {
  for (const node of nodes) {
    if (node.documentId === id) return node
    const hit = walk(node.children, id)
    if (hit) return hit
  }
  return null
}

/**
 * Fold a freshly fetched level onto the copy we already hold, reusing the node
 * objects that are still there.
 *
 * This is what keeps a re-index from re-rendering the whole tree. The rows are
 * keyed by `documentId`, so replacing `tree` wholesale hands every row a new
 * `node` object — and a new prop object is a re-render whether or not a single
 * field differs. Reusing the object means Vue compares the same reference,
 * finds nothing changed, and does not touch the row; the two or three pages
 * whose status actually moved are the only ones that redraw.
 *
 * Reusing it also preserves the branch under it. A `depth=1` fetch carries no
 * grandchildren, so assigning the response outright emptied every open branch —
 * which each open row then noticed and re-fetched, one request per branch, on
 * top of the ones the refresh was already making. Children are kept unless the
 * response actually brings some.
 *
 * Returns `prev` itself when nothing moved, so the assignment in the caller is
 * a no-op rather than a new array reference the tree has to diff.
 */
function mergeNodes(prev: DocumentTreeNode[], next: DocumentTreeNode[]): DocumentTreeNode[] {
  if (prev.length === 0) return next
  const byId = new Map(prev.map((node) => [node.documentId, node]))
  let identical = prev.length === next.length

  const merged = next.map((incoming, index) => {
    const existing = byId.get(incoming.documentId)
    if (!existing) {
      identical = false
      return incoming
    }
    if (prev[index] !== existing) identical = false
    // Assigning an unchanged value is already a no-op in Vue's reactivity, so
    // these only wake the rows whose facts actually moved.
    existing.slug = incoming.slug
    existing.title = incoming.title
    existing.category = incoming.category
    existing.parentId = incoming.parentId
    existing.projectId = incoming.projectId
    existing.headRevisionId = incoming.headRevisionId
    existing.headRevisionStatus = incoming.headRevisionStatus
    existing.childCount = incoming.childCount
    // The lock (#76): a restriction saved on a page, an ancestor or the project.
    existing.restricted = incoming.restricted
    // Draft · private (#474): cleared by publish.
    existing.draftOwnerId = incoming.draftOwnerId
    if (incoming.children.length) {
      const children = mergeNodes(existing.children, incoming.children)
      if (children !== existing.children) existing.children = children
    }
    return existing
  })

  return identical ? prev : merged
}

/**
 * Whether our copy of the tree actually holds this node's children. `expanded`
 * alone cannot answer that: anything that replaces `tree` (a refetch, a scope
 * change) drops the children while rows that are open stay open, and a row
 * whose children were dropped has to be allowed to ask for them again.
 */
function childrenLoaded(nodes: DocumentTreeNode[], id: string): boolean {
  const node = walk(nodes, id)
  if (!node) return false
  return node.children.length > 0 || node.childCount === 0
}

/** The run a node belongs to: its parent's children, or the roots. */
function runOf(nodes: DocumentTreeNode[], parentId: string | null): DocumentTreeNode[] | null {
  if (parentId === null) return nodes
  return walk(nodes, parentId)?.children ?? null
}

/**
 * Lift a node out of the tree, reporting where it was so a failed move can put
 * it back exactly there rather than at the end of the run it came from.
 */
function detach(
  nodes: DocumentTreeNode[],
  id: string,
): { node: DocumentTreeNode; parentId: string | null; index: number } | null {
  type Found = { node: DocumentTreeNode; parentId: string | null; index: number }
  const search = (run: DocumentTreeNode[], parentId: string | null): Found | null => {
    const index = run.findIndex((n) => n.documentId === id)
    if (index !== -1) return { node: run.splice(index, 1)[0]!, parentId, index }
    for (const child of run) {
      const hit = search(child.children, child.documentId)
      if (hit) return hit
    }
    return null
  }
  const found = search(nodes, null)
  if (found && found.parentId !== null) {
    const parent = walk(nodes, found.parentId)
    // A parent that just lost its last child has to lose its chevron with it,
    // or the row stays expandable onto nothing.
    if (parent) parent.childCount = Math.max(0, parent.childCount - 1)
  }
  return found
}

/**
 * Put a node into a run above `beforeId` (or last). Returns false when the
 * destination is a collapsed branch we have not loaded: inserting there would
 * draw the moved page as that branch's only child.
 */
function attach(
  nodes: DocumentTreeNode[],
  node: DocumentTreeNode,
  parentId: string | null,
  beforeId: string | null,
): boolean {
  const parent = parentId === null ? null : walk(nodes, parentId)
  if (parentId !== null && !parent) return false
  if (parent) parent.childCount += 1
  if (parent && parent.children.length === 0 && parent.childCount > 1) return false
  const run = runOf(nodes, parentId)
  if (!run) return false
  const at = beforeId === null ? run.length : run.findIndex((n) => n.documentId === beforeId)
  node.parentId = parentId
  run.splice(at === -1 ? run.length : at, 0, node)
  return true
}

export const useDocumentsStore = defineStore('documents', {
  state: () => ({
    /** Everything loaded so far — the list appends as it is scrolled. */
    items: [] as DocumentSummary[],
    location: null as DocumentLocationResponse | null,
    loaded: false,
    listBusy: false,
    filters: { ...EMPTY_FILTERS } as DocumentFilters,
    /** The list's order (#1256), from `kn_docsort` so the server prefetches the same batch. */
    ...getDocumentSort(),
    /** Pointer to the next batch; null once the end has been reached. */
    nextCursor: null as string | null,

    /**
     * The page tree, loaded a level at a time. `children` is only populated for
     * nodes someone has expanded; `childCount` is what tells a collapsed row it
     * has a chevron.
     */
    tree: [] as DocumentTreeNode[],
    treeLoaded: false,
    /**
     * The tree was in the store before the server began rendering
     * (entry-server's shell prefetch, #279), so everything that reads it drew
     * its rows on the server too. Without it the rail cannot tell that case
     * from a page's `onServerPrefetch` filling the tree in *after* the rail had
     * drawn its skeleton (#278), and must hold the skeleton until mount.
     */
    treePrefetched: false,
    /**
     * Archived pages are hidden by the API unless asked for (docs/features/39).
     * One switch for the tree and the list together — the rail shares the
     * tree, so it follows — and `rescope` is how the switch takes effect: the
     * rows on screen were fetched under the other answer.
     */
    showArchived: false,
    /** Node ids whose children are in flight, so a row can show it is working. */
    expanding: [] as string[],
    /** Node ids whose children have been fetched — empty branches included. */
    expanded: [] as string[],
    /**
     * Per page, the ancestors above the first one the tree can draw, down to
     * the last one the caller may not open (#76). Empty when nothing above is
     * hidden. Only a guest's trail ever has any: a member who can read a page
     * can read everything above it. The tree surfaces the first visible page
     * below a hidden one as a root, so without this the breadcrumbs would
     * quietly start halfway down.
     */
    hiddenAbove: {} as Record<string, AncestorCrumb[]>,

    /**
     * Feature 32. Ids whose move is in flight: the row and everything under it
     * dims and stops being draggable, while the rest of the tree stays live.
     * A list rather than one id because nothing stops a second drag starting
     * elsewhere in the tree before the first answers.
     */
    moving: [] as string[],
    /**
     * A drag is in progress somewhere. Remote invalidation waits for it — a
     * refetch mid-drag replaces `tree` wholesale and the row being dragged
     * stops existing under the cursor.
     */
    dragging: false,
    /** Set while `dragging` was true and something asked to invalidate. */
    invalidateQueued: false,

    /**
     * The whole scope as one relation graph, for the pages landing. Kept beside
     * the tree rather than fetched by the page so switching Graph -> Tree ->
     * Graph does not re-request it, and so `rescope`/`invalidate` cannot forget
     * one of the three views.
     */
    graph: null as WorkspaceGraphResponse | null,
    graphLoaded: false,
  }),

  getters: {
    activeFilterCount: (s) =>
      s.filters.categories.length + s.filters.projectIds.length + s.filters.tags.length + (s.filters.author ? 1 : 0),
    hasMore: (s) => !s.loaded || s.nextCursor !== null,
  },

  actions: {
    bySlug(slug: string): string | undefined {
      function find(nodes: DocumentTreeNode[]): string | undefined {
        for (const node of nodes) {
          if (node.slug === slug) return node.documentId
          const hit = find(node.children)
          if (hit) return hit
        }
      }
      return find(this.tree)
    },

    /* ------------------------------------------------------------ the list */

    /**
     * One batch of the list.
     *
     * `reset` starts over — a filter change invalidates every cursor already
     * handed out — while the default appends, which is what the virtualized
     * list asks for as the reader nears the end. Concurrent calls are ignored
     * rather than queued: a scroll can fire the request several times before
     * the first returns, and appending the same batch twice is worse than
     * fetching it a moment later.
     */
    async fetchList(opts: { reset?: boolean } = {}) {
      if (this.listBusy) return
      if (!opts.reset && this.loaded && this.nextCursor === null) return
      this.listBusy = true
      const { projectId, ...scope } = scopeQuery(this.showArchived)
      try {
        const query = {
          ...scope,
          limit: String(LIST_PAGE),
          // An explicit project facet outranks the ambient scope: the reader
          // asked for those projects, not for the one the switcher happens to
          // be parked on.
          ...(this.filters.projectIds.length ? { projectIds: this.filters.projectIds.join(',') } : projectId ? { projectId } : {}),
          ...(this.filters.categories.length ? { categories: this.filters.categories.join(',') } : {}),
          ...(this.filters.tags.length ? { tags: this.filters.tags.join(',') } : {}),
          ...(this.filters.author ? { author: this.filters.author } : {}),
          sort: this.sort,
          order: this.order,
          ...(!opts.reset && this.nextCursor ? { cursor: this.nextCursor } : {}),
        }

        // Fresh: this store has its own live path (the events store calls
        // `invalidate`), so a cached answer here would only be an older one.
        const res = await fetchApi(this.queryClient, '/v1/documents', { query }, { fresh: true })
        if (projectId !== getProjectId()) return
        this.items = opts.reset ? res.items : [...this.items, ...res.items]
        this.nextCursor = res.nextCursor
        this.loaded = true
      } finally {
        if (projectId === getProjectId()) this.listBusy = false
      }
    },

    /** The next batch, if there is one and nothing is already in flight. */
    async loadMore() {
      if (!this.loaded || this.nextCursor === null || this.listBusy) return
      await this.fetchList()
    },

    /** The cursor is a position in one order, so a new order starts over like a filter does. */
    async setSort(sort: DocumentSort, order: SortOrder) {
      setDocumentSort(sort, order)
      this.sort = sort
      this.order = order
      await this.setFilters(this.filters)
    },

    async setFilters(filters: DocumentFilters) {
      this.filters = filters
      this.nextCursor = null
      // A filter change must not append onto the previous filter's rows, and
      // `fetchList` refuses to run while one is in flight — so clear the guard.
      this.listBusy = false
      await this.fetchList({ reset: true })
    },

    /* ------------------------------------------------------------- the tree */

    /**
     * Load the top level only. The whole tree used to arrive on every route,
     * because the sidebar mounts everywhere — a few hundred rows to draw the
     * six that are visible.
     */
    async fetchTree(): Promise<void> {
      // The sidebar, the breadcrumbs and the page all ask for the tree, and on
      // a cold load they ask in the same tick — each seeing `treeLoaded` still
      // false. Without sharing the request the later answers land last and
      // reset `tree`/`expanded` *after* the open rows have already fetched
      // their children, stranding them open and empty.
      const pending = treeFetches.get(toRaw(this))
      if (pending) return pending

      const job = fetchApi(
        this.queryClient,
        '/v1/documents/tree',
        { query: { ...scopeQuery(this.showArchived), depth: '1' } },
        { fresh: true },
      ).then((res) => {
        if (treeFetches.get(toRaw(this)) !== job) return
        // Folded onto what we hold rather than replacing it, so a refresh does
        // not empty every open branch and re-render every row — see mergeNodes.
        // `expanded` survives with the children it describes; the one caller
        // that genuinely changes scope (`rescope`) clears both itself.
        const merged = mergeNodes(this.tree, res.roots)
        if (merged !== this.tree) this.tree = merged
        this.treeLoaded = true
      }).finally(() => {
        if (treeFetches.get(toRaw(this)) === job) treeFetches.delete(toRaw(this))
      })

      treeFetches.set(toRaw(this), job)
      return job
    },

    /**
     * Children of one node, fetched once and then kept. Re-expanding a branch
     * you have already opened is free, which is what makes collapsing it a
     * cheap thing to do rather than something you learn to avoid.
     */
    async fetchChildren(parentId: string, opts: { background?: boolean } = {}): Promise<void> {
      const pending = inFlight(childFetches, toRaw(this))
      const running = pending.get(parentId)
      if (running) return running
      // Fetched *and* still here is what makes re-expanding free. Fetched but
      // gone — the tree was replaced under an open row — is a reason to ask
      // again, not a reason to sit on empty placeholders.
      //
      // A background refresh asks anyway: nobody pressed anything, and the
      // reason it is running is that a page may have appeared under this row.
      if (!opts.background && this.expanded.includes(parentId) && childrenLoaded(this.tree, parentId)) {
        return
      }

      const job = (async () => {
        // The spinner answers "your click registered". Nobody clicked on a
        // background refresh, so putting every open chevron into a spin would
        // report work the reader did not ask for.
        if (!opts.background) this.expanding = [...new Set([...this.expanding, parentId])]
        try {
          const res = await fetchApi(
            this.queryClient,
            '/v1/documents/tree',
            { query: { ...scopeQuery(this.showArchived), depth: '1', parentId } },
            { fresh: true },
          )
          const node = walk(this.tree, parentId)
          if (node) {
            const children = mergeNodes(node.children, res.roots)
            if (children !== node.children) node.children = children
            // The server just counted them; trust that over a stale count.
            node.childCount = res.roots.length
          }
          if (!this.expanded.includes(parentId)) this.expanded = [...this.expanded, parentId]
        } finally {
          if (!opts.background) this.expanding = this.expanding.filter((id) => id !== parentId)
        }
      })().finally(() => {
        pending.delete(parentId)
      })

      pending.set(parentId, job)
      return job
    },

    /**
     * Materialize the trail down to a document so the tree can show where it
     * lives — the lazy equivalent of "it was already loaded". Ancestors come
     * from the API rather than from a client-side walk, because with a lazy
     * tree the page may not be in our copy at all.
     */
    async revealPath(documentId: string): Promise<DocumentTreeNode[]> {
      // Client-only. The rail and the breadcrumbs ask from immediate watchers,
      // and a render does not wait for them: on the server the answer would
      // land in the serialized state after the rows were drawn without it.
      if (import.meta.env.SSR) return []
      const pending = inFlight(revealing, toRaw(this))
      const running = pending.get(documentId)
      if (running) return running

      const job = (async () => {
        if (!this.treeLoaded) await this.fetchTree()
        if (walk(this.tree, documentId)) {
          // A trail whose top row still has a parent starts below something the
          // tree does not hold — for a guest, a page they may not open. Ask once
          // what is up there, so the breadcrumbs can say so.
          const top = this.pathTo(documentId)[0]
          if (top?.parentId && !(documentId in this.hiddenAbove)) {
            const res = await fetchApi(this.queryClient, '/v1/documents/{id}/ancestors', { path: { id: documentId } })
            this.recordHiddenAbove(documentId, res.ancestors)
          }
          return this.pathTo(documentId)
        }

        const res = await fetchApi(this.queryClient, '/v1/documents/{id}/ancestors', { path: { id: documentId } })
        this.recordHiddenAbove(documentId, res.ancestors)
        // Top-down: each level has to exist before the next can be found in it.
        // A hidden ancestor is never expanded: it is not in the tree, and what
        // is under it that the caller may open already surfaces as a root.
        for (const ancestor of res.ancestors) {
          if (ancestor.hidden) continue
          await this.fetchChildren(ancestor.documentId)
        }
        return this.pathTo(documentId)
      })().finally(() => pending.delete(documentId))

      pending.set(documentId, job)
      return job
    },

    /** Keep the part of an ancestor chain that ends at its last hidden page. */
    recordHiddenAbove(documentId: string, ancestors: DocumentSummary[]) {
      let last = -1
      ancestors.forEach((a, i) => {
        if (a.hidden) last = i
      })
      this.hiddenAbove = {
        ...this.hiddenAbove,
        [documentId]: ancestors
          .slice(0, last + 1)
          .map((a) => ({ documentId: a.documentId, title: a.title, hidden: !!a.hidden })),
      }
    },

    /** Breadcrumb chain (root → … → document) from the loaded tree, or []. */
    /** The ids of one run, in the order the tree draws it. */
    siblingIdsOf(parentId: string | null): string[] {
      return (runOf(this.tree, parentId) ?? []).map((n) => n.documentId)
    },

    /** Is `candidateId` inside `rootId`'s subtree, as far as we have loaded it? */
    isDescendantOf(candidateId: string, rootId: string): boolean {
      const root = walk(this.tree, rootId)
      if (!root) return false
      const scan = (nodes: DocumentTreeNode[]): boolean =>
        nodes.some((n) => n.documentId === candidateId || scan(n.children))
      return scan(root.children)
    },

    /** A drag started; hold remote invalidation until it ends. */
    beginDrag() {
      this.dragging = true
    },

    /** A drag ended, whether it dropped or was cancelled. */
    endDrag() {
      this.dragging = false
      if (this.invalidateQueued) {
        this.invalidateQueued = false
        void this.invalidate()
      }
    },

    /**
     * Feature 32: move a page in the tree, optimistically.
     *
     * The row lands where it was dropped before the request goes out, and only
     * the moved subtree locks — a tree that froze whole would block navigating
     * away from a move you no longer care about. On failure the node goes back
     * to the exact index it left, which is why `detach` reports one.
     */
    async moveDocument(documentId: string, parentId: string | null, beforeId: string | null): Promise<void> {
      // Dropping a page back where it already sits is not a move. Worth
      // catching here: it is the single most common way a drag ends.
      const run = this.siblingIdsOf(parentId).filter((id) => id !== documentId)
      const currentIndex = this.siblingIdsOf(walk(this.tree, documentId)?.parentId ?? null).indexOf(documentId)
      const sameParent = (walk(this.tree, documentId)?.parentId ?? null) === parentId
      const targetIndex = beforeId === null ? run.length : run.indexOf(beforeId)
      if (sameParent && targetIndex === currentIndex) return

      // Dropping into a branch we have not opened yet: load it first, so the
      // page lands among real siblings instead of appearing to be the only one.
      if (parentId !== null && !childrenLoaded(this.tree, parentId)) {
        await this.fetchChildren(parentId)
      }

      const origin = detach(this.tree, documentId)
      if (!origin) return
      if (!attach(this.tree, origin.node, parentId, beforeId)) {
        // Destination turned out not to be drawable — put it straight back and
        // let a refetch settle it rather than leaving the page nowhere.
        attach(this.tree, origin.node, origin.parentId, this.siblingIdsOf(origin.parentId)[origin.index] ?? null)
        await this.invalidate()
        return
      }

      this.moving = [...this.moving, documentId]
      try {
        await api.post('/v1/documents/{id}/move', { path: { id: documentId }, body: { parentId, beforeId } })
        // The palette's title index carries the parent trail (#1602): a move
        // changes it, whether or not the page itself is still called the same.
        this.invalidateNav()
      } catch (err) {
        // Back to the exact slot it came from. `siblingIdsOf` is re-read here
        // rather than captured, because the run may have shifted while we waited.
        detach(this.tree, documentId)
        const back = this.siblingIdsOf(origin.parentId)
        attach(this.tree, origin.node, origin.parentId, back[origin.index] ?? null)
        throw err
      } finally {
        this.moving = this.moving.filter((id) => id !== documentId)
      }
    },

    pathTo(documentId: string): DocumentTreeNode[] {
      const find = (nodes: DocumentTreeNode[], trail: DocumentTreeNode[]): DocumentTreeNode[] | null => {
        for (const node of nodes) {
          const next = [...trail, node]
          if (node.documentId === documentId) return next
          const hit = find(node.children, next)
          if (hit) return hit
        }
        return null
      }
      return find(this.tree, []) ?? []
    },

    /* --------------------------------------------------------------- graph */

    async fetchGraph() {
      const { workspaceId, projectId } = scopeQuery()
      const res = await fetchApi(
        this.queryClient,
        '/v1/documents/graph',
        { query: { workspaceId, ...(projectId ? { projectId } : {}) } },
        { fresh: true },
      )
      // A slower request from the previous project can finish after rescope.
      if (workspaceId !== getWorkspaceId() || (projectId ?? null) !== getProjectId()) return
      this.graph = res
      this.graphLoaded = true
    },

    /* ---------------------------------------------------------- lifecycle */

    /**
     * The active project changed: drop the scoped data and refetch whatever was
     * actually in use. Clearing first is deliberate — the sidebar's pages pane
     * shows its skeletons while the new tree loads instead of holding the old
     * project's pages under the new project's name for a beat.
     */
    /** Show or hide archived pages everywhere the store feeds; refetches what is in use. */
    async setShowArchived(show: boolean): Promise<void> {
      if (show === this.showArchived) return
      this.showArchived = show
      await this.rescope()
    },

    /**
     * Drop the ⌘P quick navigator's title index (#1602). It is a flat read of
     * the same rows the tree lists, so any mutation that creates, renames,
     * moves, archives or merges a page makes it stale; the index itself is one
     * query per workspace and refetches the next time the palette is open or
     * opened.
     */
    invalidateNav() {
      void this.queryClient.invalidateQueries({ queryKey: ['/v1/documents/nav'] })
    },

    async rescope() {
      // The ⌘P title index is workspace-wide and keyed by `workspaceId`, so a
      // project switch has nothing to invalidate here; a workspace switch is a
      // full reload (`stores/workspaces.ts`), which rebuilds the cache anyway.
      // Invalidating on every rescope refetched the whole index for the same
      // workspace (#1602 review).
      const wantList = this.loaded || this.listBusy
      const wantTree = this.treeLoaded || treeFetches.has(toRaw(this))
      treeFetches.delete(toRaw(this))
      const wantGraph = this.graphLoaded
      this.items = []
      this.loaded = false
      this.nextCursor = null
      this.listBusy = false
      this.tree = []
      this.treeLoaded = false
      this.expanded = []
      this.expanding = []
      this.hiddenAbove = {}
      this.graph = null
      this.graphLoaded = false
      const jobs: Promise<void>[] = []
      if (wantList) jobs.push(this.fetchList({ reset: true }))
      if (wantTree) jobs.push(this.fetchTree())
      if (wantGraph) jobs.push(this.fetchGraph())
      await Promise.all(jobs)
    },

    /**
     * Feature 04: called by the events store when the workspace changed
     * remotely.
     *
     * Coalesced, because the events do not arrive one at a time. A dependent
     * re-index cascades — one `revision.indexed` per page the change touched —
     * and each one used to run a full refresh of the list, the tree and the
     * graph. Ten pages re-indexing meant ten rounds of that, overlapping, which
     * is the stall this window closes. The refresh reads whatever the server
     * holds at the moment it runs, so within a burst only the last one is worth
     * running; the calls it supersedes resolve immediately, since the refresh
     * they asked for is the one about to happen.
     */
    invalidate(): Promise<void> {
      // A refresh mid-drag reorders the run under the cursor and invalidates
      // every rect the hit test is holding. Remember that someone asked, and
      // answer it the moment the drag ends. (Feature 32 wrote this against a
      // refetch that replaced `tree` wholesale; folding the level in place has
      // made that less violent, but a row that moves out from under the pointer
      // is still a row you dropped somewhere you did not choose.)
      if (this.dragging) {
        this.invalidateQueued = true
        return Promise.resolve()
      }
      const pending = invalidations.get(toRaw(this))
      if (pending) {
        clearTimeout(pending.timer)
        pending.resolve()
      }
      return new Promise<void>((resolve) => {
        invalidations.set(toRaw(this), {
          resolve,
          timer: setTimeout(() => {
            invalidations.delete(toRaw(this))
            // A drag that began inside the window: the guard above ran before
            // it started, so it is checked again here and handed to `endDrag`.
            if (this.dragging) {
              this.invalidateQueued = true
              resolve()
              return
            }
            void this.refresh().then(resolve, resolve)
          }, INVALIDATE_WINDOW),
        })
      })
    },

    /**
     * Re-read everything currently in use. Expanded branches are refetched too
     * — a page created under an open branch has to appear there, not only in
     * the list — and in parallel: they are independent requests, and awaiting
     * them one at a time made the tree settle in as many frames as there were
     * open branches.
     */
    async refresh() {
      // Remote document events invalidate the title index too (#1602); this is
      // the store's own refresh path, so it asks the same question.
      this.invalidateNav()
      const jobs: Promise<void>[] = []
      // Reset rather than append: a remote change can insert a row anywhere,
      // and the cursor we are holding points into the old ordering.
      if (this.loaded) {
        this.listBusy = false
        this.nextCursor = null
        jobs.push(this.fetchList({ reset: true }))
      }
      if (this.graphLoaded) jobs.push(this.fetchGraph())
      if (this.treeLoaded) {
        const reopen = [...this.expanded]
        jobs.push(
          this.fetchTree().then(async () => {
            await Promise.all(
              reopen
                .filter((id) => walk(this.tree, id))
                .map((id) => this.fetchChildren(id, { background: true })),
            )
          }),
        )
      }
      await Promise.all(jobs)
    },
  },
})
