import { AsyncLocalStorage } from 'node:async_hooks'
import { renderToString } from 'vue/server-renderer'
import type { Pinia } from 'pinia'
import type { Router } from 'vue-router'
import { DEFAULT_LOCALE, type Locale } from '@knowledge/contracts'
import { dehydrate } from '@tanstack/vue-query'
import { createApp } from './main'
import type { QueryClient } from '@tanstack/vue-query'
import { isStoreQuery, prefetchForRender } from './shared/api/queries'
import { documentContentQuery, documentDetailQuery, type ContentAt } from './entities/document'
import { useNotificationsStore } from './modules/notifications'
import { homeQuery } from './modules/home'
import { ensureLocaleMessages } from './shared/i18n'
import { useAuthStore } from './stores/auth'
import { useDocumentsStore } from './stores/documents'
import { usePermissionsStore } from './stores/permissions'
import { useProjectsStore } from './stores/projects'
import { documentPermissionsQuery } from './stores/permissions'
import { useWorkspacesStore } from './stores/workspaces'

interface SsrRequestContext {
  token: string | null
  workspaceId: string | null
  projectId: string | null
  pane: string | null
  rail: string | null
  railOpen: string | null
  filterRail: string | null
  glossary: string | null
  aiPanel: string | null
  measure: string | null
  pageRail: string | null
  docSort: string | null
  docsView: string | null
  treeOpen: string | null
  locale: Locale | null
  /** `sec-ch-ua-platform`, when the browser sent it: the Connect wizard's OS default before hydration (#1782). */
  platform: string | null
  /** The request's User-Agent, the OS hint when the browser sent no client hint. */
  userAgent: string | null
  /** The server's trace id for this page request, so API calls made during the render join it. */
  traceId: string | null
}

// Per-request auth context for lib/api (async-context scoped, so concurrent
// SSR renders can never observe each other's tokens). lib/api reads it via
// globalThis to stay free of node imports in the client bundle.
const ssrCtx = new AsyncLocalStorage<SsrRequestContext>()
;(globalThis as Record<string, unknown>).__KN_SSR_CTX__ = ssrCtx

/**
 * The rail is on every member route, and it reads the project roster and the
 * tree's first level. Loaded here, before anything draws, both are in the HTML
 * and in the state the client hydrates from, instead of arriving after
 * `main.js` has loaded, hydrated and asked (#279). Before the render rather than
 * in an `onServerPrefetch`: the rail renders ahead of the page, so state the
 * page fills in would reach the client but not the rail's HTML (#278).
 *
 * A failure leaves the store unloaded and the client fetches as it always did;
 * it never fails the render.
 */
async function prefetchShell(router: Router, pinia: Pinia, queryClient: QueryClient, request: SsrRequestContext) {
  const auth = useAuthStore(pinia)
  // The same test app/App.vue makes between the signed-out card and the shell.
  const { meta } = router.currentRoute.value
  if (meta.public || meta.authCard || !auth.authenticated || auth.verificationPending) return

  const projects = useProjectsStore(pinia)
  const documents = useDocumentsStore(pinia)
  const workspaces = useWorkspacesStore(pinia)
  const scoped = request.projectId
  // The remembered project almost always still exists, so its tree is asked
  // for alongside the roster rather than after it. The workspace switcher and
  // the unread badge sit above the tree in the rail: drawn after hydration,
  // they pushed the whole nav down (#643).
  const early = Promise.all([
    scoped ? documents.fetchTree().catch(() => undefined) : null,
    workspaces.fetchList().catch(() => undefined),
    useNotificationsStore(pinia).refreshCount(),
    prefetchPage(router, queryClient),
  ])
  await projects.fetchList().catch(() => undefined)
  await early
  if (!projects.loaded || projects.items.length === 0) {
    // The cookie's workspace may be gone — deleted (#479), or never ours (a 404,
    // or under AUTH_MODE=none an empty roster). Render the first one the caller
    // can see instead; entry-client adopts it the same way.
    const fallback = workspaces.items[0]?.workspaceId
    if (fallback && !workspaces.items.some((w) => w.workspaceId === request.workspaceId)) {
      // The project check below then drops the old workspace's tree.
      request.workspaceId = workspaces.fallbackId = fallback
      // The fallback's roster is this render's first load, not a refresh of
      // the gone workspace's empty one: the rail lands by it (#671).
      projects.loaded = false
      await Promise.all([
        projects.fetchList().catch(() => undefined),
        // The guard read the gone workspace's grants; the render draws this one's controls.
        usePermissionsStore(pinia).ensureLoaded(auth.me?.userId),
      ])
    }
  }
  if (projects.loaded && projects.activeId !== scoped) {
    // The roster resolved another project (the cookie's is gone, or there was
    // none): render that one's tree, as the client would after its own fetch.
    // entry-client adopts the resolved id, so its API calls agree.
    request.projectId = projects.activeId
    documents.tree = []
    documents.treeLoaded = false
  }
  if (!documents.treeLoaded) await documents.fetchTree().catch(() => undefined)
  documents.treePrefetched = documents.treeLoaded
}

/**
 * A page view's detail, content and permissions (#643, #1298): the page draws its title, meta line
 * and body from these two on the server instead of skeletons, and the client
 * hydrates from the same answers without asking again. Workspace-independent
 * keys, so the fallback above cannot strand them.
 */
async function prefetchPage(router: Router, queryClient: QueryClient) {
  const route = router.currentRoute.value
  // The home (#1243): one read, so it renders with JS off.
  if (route.path === '/') return prefetchForRender(queryClient, homeQuery())
  // The assistant draws its opening conversation's markdown on the server (#1331).
  if (route.path === '/assistant') return installSsrDocument()
  if (route.matched.at(-1)?.path !== '/documents/:id') return
  const id = route.params.id as string
  // The page's own `contentAt`: an explicit revision wins over `?asOf=`.
  const q = route.query
  const at: ContentAt =
    typeof q.revision === 'string' ? { revision: q.revision } : typeof q.asOf === 'string' ? { asOf: q.asOf } : null
  const branch = typeof q.branch === 'string' ? q.branch : null
  await Promise.all([
    prefetchForRender(queryClient, documentDetailQuery(id)),
    prefetchForRender(queryClient, documentContentQuery(id, at)),
    // What the caller may do with it (#1298), so the server draws the same controls the client will.
    prefetchForRender(queryClient, documentPermissionsQuery(id)),
    ...(branch ? [prefetchForRender(queryClient, documentPermissionsQuery(id, branch))] : []),
    installSsrDocument(),
  ])
}

/**
 * The inert document the read view parses its static body in (shared/utils/
 * hydration). One per process, loaded on the first page render: nothing is
 * ever attached to it, and jsdom runs no scripts and loads no resources.
 */
let ssrDocument: Promise<void> | null = null
function installSsrDocument() {
  return (ssrDocument ??= import('jsdom').then(({ JSDOM }) => {
    ;(globalThis as Record<string, unknown>).__KN_SSR_DOCUMENT__ = new JSDOM('').window.document
  }).catch(() => undefined)) // no document: the read view stays client-drawn, as before
}

export async function render(url: string, ctx: Partial<SsrRequestContext> = {}) {
  const request: SsrRequestContext = {
    token: ctx.token ?? null,
    workspaceId: ctx.workspaceId ?? null,
    projectId: ctx.projectId ?? null,
    pane: ctx.pane ?? null,
    rail: ctx.rail ?? null,
    railOpen: ctx.railOpen ?? null,
    filterRail: ctx.filterRail ?? null,
    glossary: ctx.glossary ?? null,
    aiPanel: ctx.aiPanel ?? null,
    measure: ctx.measure ?? null,
    pageRail: ctx.pageRail ?? null,
    docSort: ctx.docSort ?? null,
    docsView: ctx.docsView ?? null,
    treeOpen: ctx.treeOpen ?? null,
    locale: ctx.locale ?? null,
    platform: ctx.platform ?? null,
    userAgent: ctx.userAgent ?? null,
    traceId: ctx.traceId ?? null,
  }
  return ssrCtx.run(request, async () => {
    const { app, router, pinia, i18n, queryClient } = createApp()

    // The request's catalog only (cached after the first render that asks).
    const messagesReady = ensureLocaleMessages(i18n, request.locale ?? DEFAULT_LOCALE)
    await router.push(url)
    await router.isReady()
    await messagesReady
    await prefetchShell(router, pinia, queryClient, request)

    const ssrContext: {
      teleports?: Record<string, string>
      title?: () => string
      modules?: Set<string>
      platform?: string | null
      userAgent?: string | null
    } = { platform: request.platform, userAgent: request.userAgent }
    let html = await renderToString(app, ssrContext)
    // The page action bar (#441) is a teleport into the shell's own markup, so
    // its buffer goes back into that element here; the client hydrates it there.
    for (const id of ['kn-page-actions', 'kn-page-toolbar']) {
      const buffer = ssrContext.teleports?.[`#${id}`]
      if (buffer) html = html.replace(new RegExp(`(<div id="${id}"[^>]*>)(</div>)`), (_, open, close) => open + buffer + close)
    }

    // Transfer Pinia state for hydration; escape < to prevent script breakout.
    const state = JSON.stringify(pinia.state.value).replace(/</g, '\\u003c')
    // Only what a store read (#472): the client binds those stores to the same
    // keys without asking again. A component's query is left out on purpose —
    // vue-query starts it during the render without waiting, so its answer may
    // land after the component drew a skeleton, and a client that hydrated it
    // would draw the data instead: a mismatch (#278).
    const queries = JSON.stringify(
      dehydrate(queryClient, { shouldDehydrateQuery: (q) => q.state.status === 'success' && isStoreQuery(queryClient, q.queryHash) }),
    ).replace(/</g, '\\u003c')
    const head = `<script>window.__PINIA__ = ${state};window.__QUERIES__ = ${queries}</script>`

    // Set by the shell (#644); escaped here, since server.js splices it in raw.
    const title = ssrContext.title?.().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

    // Every SFC the render drew (registered by @vitejs/plugin-vue) and the
    // catalogue it loaded: server.js preloads their chunks (#1332). The path is
    // the SSR manifest's key for the import in shared/i18n's LOADERS.
    const modules = [...(ssrContext.modules ?? []), `src/shared/i18n/catalog.${request.locale ?? DEFAULT_LOCALE}.ts`]

    return { html, head, title, modules }
  })
}
