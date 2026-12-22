import { shallowRef } from 'vue'
import { DEFAULT_LOCALE, DOCUMENT_SORTS, SORT_ORDERS, isLocale, type DocumentSort, type Locale, type SortOrder } from '@knowledge/contracts'
import { formatRelative } from '../utils/format'

/** Fallback workspace when the caller has no memberships (AUTH_MODE=none demo flow). */
export const DEMO_WORKSPACE_ID = '11111111-1111-4111-8111-111111111111'

const base = import.meta.env.SSR
  ? (process.env.API_URL_INTERNAL ?? 'http://localhost:3000')
  : (import.meta.env.VITE_API_URL ?? '/api')

const WS_KEY = 'kn_ws'
const PROJECT_KEY = 'kn_proj'
const PANE_KEY = 'kn_pane'
const RAIL_KEY = 'kn_rail'
const RAIL_OPEN_KEY = 'kn_railopen'
/** The merge-request page's filter rail — its own state, not the app rail's. */
const FILTER_RAIL_KEY = 'kn_filterrail'
/** Whether glossary terms are linked in page content (docs/features/14). */
const GLOSSARY_KEY = 'kn_glossary'
/** Whether the editor's assistant panel is open (docs/features/34). */
const AI_PANEL_KEY = 'kn_aipanel'
/** Whether page text fills the column or stops at the reading measure (#422). */
const MEASURE_KEY = 'kn_measure'
/**
 * Whether the document page's info rail is shown (#698). Not `kn_rail`, which
 * is the navigation rail's width.
 */
const PAGE_RAIL_KEY = 'kn_pagerail'
/** How the document list is sorted (#1256), as `<sort>:<order>`. */
const DOC_SORT_KEY = 'kn_docsort'
/** Which view the Pages index opens in (#1282): graph, tree or list. */
const DOCS_VIEW_KEY = 'kn_docs_view'
/** Which branches of the sidebar page tree are open. */
const TREE_OPEN_KEY = 'kn_tree'
/**
 * How many open branches are remembered. This one rides on every request, and
 * a page tree with forty branches open is not a tree anyone is reading — the
 * oldest are dropped rather than letting the cookie grow without a bound.
 */
const TREE_OPEN_MAX = 40
const LANG_KEY = 'kn_lang'

/** Which level of the sidebar's navigation stack is showing (see stores/sidebar-nav). */
export type SidebarPane = 'projects' | 'pages'

// Client-side preferences live in localStorage (+ mirrored into cookies so SSR
// renders the same frame). The session is not among them: it is an HttpOnly
// cookie the API sets and no script here can read (#650). On the server the
// per-request values come from the AsyncLocalStorage context installed by
// entry-server — module state is never shared across concurrent SSR requests.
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
  traceId: string | null
}
function ssrContext(): SsrRequestContext | undefined {
  return (
    globalThis as { __KN_SSR_CTX__?: { getStore(): SsrRequestContext | undefined } }
  ).__KN_SSR_CTX__?.getStore()
}

/**
 * The id to send as `x-request-id` on an outgoing API call.
 *
 * During SSR this is the page request's own trace id, so the browser's request,
 * the SSR render and every API call that render makes all share one id — which
 * is the whole reason the logger lives in a shared package rather than inside
 * apps/api. In the browser there is no enclosing request to inherit from, so
 * each call gets a fresh id; the API echoes it back on the response and carries
 * it in every error envelope.
 */
export function requestTraceId(): string {
  const inherited = import.meta.env.SSR ? ssrContext()?.traceId : null
  if (inherited) return inherited
  try {
    return crypto.randomUUID()
  } catch {
    // randomUUID needs a secure context; an id that is merely unique enough
    // beats no correlation at all.
    return `kn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  }
}

const clientWorkspaceId = shallowRef<string | null>(null)
let clientProjectId: string | null = null
let clientPane: string | null = null
let clientRail: string | null = null
let clientRailOpen: string | null = null
let clientFilterRail: string | null = null
let clientGlossary: string | null = null
let clientAiPanel: string | null = null
let clientMeasure: string | null = null
let clientPageRail: string | null = null
let clientDocSort: string | null = null
let clientDocsView: string | null = null
let clientTreeOpen: string | null = null
let clientLocale: Locale | null = null
if (!import.meta.env.SSR) {
  try {
    // Hydrate in the language the server rendered (`<html lang>`, resolved
    // kn_lang → Accept-Language → en): any other one mismatches every string
    // on the page (#278). Storage alone misses the Accept-Language fallback.
    const rendered = document.documentElement.lang
    if (isLocale(rendered)) clientLocale = rendered
    clientWorkspaceId.value = localStorage.getItem(WS_KEY)
    clientProjectId = localStorage.getItem(PROJECT_KEY)
    clientPane = localStorage.getItem(PANE_KEY)
    clientRail = localStorage.getItem(RAIL_KEY)
    clientRailOpen = localStorage.getItem(RAIL_OPEN_KEY)
    clientFilterRail = localStorage.getItem(FILTER_RAIL_KEY)
    clientGlossary = localStorage.getItem(GLOSSARY_KEY)
    clientAiPanel = localStorage.getItem(AI_PANEL_KEY)
    clientMeasure = localStorage.getItem(MEASURE_KEY)
    clientPageRail = localStorage.getItem(PAGE_RAIL_KEY)
    clientDocSort = localStorage.getItem(DOC_SORT_KEY)
    // The cookie, not storage: it is exactly what the server rendered with, so a
    // reader whose storage predates the mirror still hydrates without a mismatch.
    clientDocsView = document.cookie.match(new RegExp(`(?:^|; )${DOCS_VIEW_KEY}=([^;]*)`))?.[1] ?? null
    clientTreeOpen = localStorage.getItem(TREE_OPEN_KEY)
    const storedLocale = localStorage.getItem(LANG_KEY)
    if (isLocale(storedLocale)) {
      clientLocale ??= storedLocale
      // Renew the mirror, so the server keeps rendering the
      // stored choice instead of falling back to Accept-Language.
      document.cookie = `${LANG_KEY}=${storedLocale}; path=/; max-age=${60 * 60 * 24 * 365}; samesite=lax`
    }
  } catch {
    /* storage unavailable (private mode) — stay anonymous */
  }
}

/**
 * The session token, during SSR only: server.js reads it from the request's
 * HttpOnly `kn_token` cookie and the render's API calls send it as a bearer.
 * In the browser it is null by design (#650): the cookie authenticates every
 * same-origin call, and no script can read it.
 */
export function getToken(): string | null {
  return import.meta.env.SSR ? (ssrContext()?.token ?? null) : null
}

/** Active workspace for all API calls; falls back to the demo workspace. */
export function getWorkspaceId(): string {
  return (import.meta.env.SSR ? ssrContext()?.workspaceId : clientWorkspaceId.value) ?? DEMO_WORKSPACE_ID
}

export function setActiveWorkspace(workspaceId: string | null): void {
  if (import.meta.env.SSR) return
  clientWorkspaceId.value = workspaceId
  // Projects belong to a workspace, so the remembered one no longer applies —
  // and with no project to be inside, the rail belongs back at its top level.
  setActiveProject(null)
  setSidebarPane('projects')
  try {
    if (workspaceId) {
      localStorage.setItem(WS_KEY, workspaceId)
      document.cookie = `${WS_KEY}=${workspaceId}; path=/; max-age=${60 * 60 * 24 * 365}; samesite=lax`
    } else {
      localStorage.removeItem(WS_KEY)
      document.cookie = `${WS_KEY}=; path=/; max-age=0`
    }
  } catch {
    /* ignore */
  }
}

/**
 * Active project (Workspace > Project > Document). Unlike getWorkspaceId there
 * is no fallback constant — project ids are created by the backfill migration,
 * so until the projects store resolves one this returns null and the API is
 * called without a projectId, which means "the whole workspace".
 */
export function getProjectId(): string | null {
  return (import.meta.env.SSR ? ssrContext()?.projectId : clientProjectId) ?? null
}

export function setActiveProject(projectId: string | null): void {
  if (import.meta.env.SSR) return
  clientProjectId = projectId
  try {
    if (projectId) {
      localStorage.setItem(PROJECT_KEY, projectId)
      document.cookie = `${PROJECT_KEY}=${projectId}; path=/; max-age=${60 * 60 * 24 * 365}; samesite=lax`
    } else {
      localStorage.removeItem(PROJECT_KEY)
      document.cookie = `${PROJECT_KEY}=; path=/; max-age=0`
    }
  } catch {
    /* ignore */
  }
}

/**
 * Sidebar navigation stack level. Persisted exactly like the active project —
 * localStorage for the client plus a cookie so the SSR pass renders the same
 * pane the client is about to hydrate, instead of flashing the other one.
 */
export function getSidebarPane(): SidebarPane {
  const raw = import.meta.env.SSR ? ssrContext()?.pane : clientPane
  return raw === 'pages' ? 'pages' : 'projects'
}

export function setSidebarPane(pane: SidebarPane): void {
  if (import.meta.env.SSR) return
  clientPane = pane
  try {
    localStorage.setItem(PANE_KEY, pane)
    document.cookie = `${PANE_KEY}=${pane}; path=/; max-age=${60 * 60 * 24 * 365}; samesite=lax`
  } catch {
    /* ignore */
  }
}

/**
 * Rail geometry — how wide the navigation rail is, and whether it is open.
 *
 * Persisted the same way as the pane level, and for a sharper reason: these two
 * are the only stored facts the *first painted frame* depends on. Read them
 * client-side only and a rail someone widened to 22rem renders at 16rem and then
 * jumps, while a rail they collapsed renders open and then animates shut on
 * every single page load — the transition turning a one-frame flash into a
 * visible, repeated mistake. The cookie is what lets the server draw it right.
 *
 * Width is stored raw and clamped on read by the store that owns the bounds; a
 * cookie is user-editable, and a rail is not the place to trust one.
 */
export function getRailWidth(): number | null {
  const raw = import.meta.env.SSR ? ssrContext()?.rail : clientRail
  const px = Number(raw)
  return raw !== null && raw !== undefined && raw !== '' && Number.isFinite(px) ? px : null
}

export function setRailWidth(px: number): void {
  if (import.meta.env.SSR) return
  const value = String(Math.round(px))
  clientRail = value
  try {
    localStorage.setItem(RAIL_KEY, value)
    document.cookie = `${RAIL_KEY}=${value}; path=/; max-age=${60 * 60 * 24 * 365}; samesite=lax`
  } catch {
    /* ignore */
  }
}

export function getRailOpen(): boolean {
  const raw = import.meta.env.SSR ? ssrContext()?.railOpen : clientRailOpen
  // Unset means open: the rail is the default reading of this app, and a first
  // visit should not inherit "collapsed" from a missing cookie.
  return raw !== '0'
}

/**
 * The merge-request filter rail. Read on the server for the same reason as the
 * app rail: a rail the reader left open must not pop in after the first frame.
 *
 * Unset means closed, the opposite of the app rail: that one is how you get
 * anywhere, while this is a tool you reach for. The list is the page.
 */
/**
 * Glossary linking, as this reader wants it.
 *
 * **Unset means on** — the `kn_rail` polarity, not `kn_filterrail`'s: linking
 * is what the feature does, so someone who has never chosen should see it. It
 * earns a cookie rather than localStorage because it decides the first painted
 * frame; read after hydration, every definition link on the page would pop in.
 */
export function getGlossaryLinks(): boolean {
  const raw = import.meta.env.SSR ? ssrContext()?.glossary : clientGlossary
  return raw !== '0'
}

export function setGlossaryLinks(on: boolean): void {
  if (import.meta.env.SSR) return
  const value = on ? '1' : '0'
  clientGlossary = value
  try {
    localStorage.setItem(GLOSSARY_KEY, value)
    document.cookie = `${GLOSSARY_KEY}=${value}; path=/; max-age=${60 * 60 * 24 * 365}; samesite=lax`
  } catch {
    /* ignore */
  }
}

/**
 * The editor's assistant panel (docs/features/34). Server-read for the reason
 * the rail is: while it is open the navigation rail is not, and a page that
 * painted the rail and then swapped it for the panel would do so on every load.
 *
 * Unset means closed — `kn_filterrail`'s polarity. It is a tool you reach for;
 * the page is what you came to write.
 */
export function getAiPanelOpen(): boolean {
  const raw = import.meta.env.SSR ? ssrContext()?.aiPanel : clientAiPanel
  return raw === '1'
}

export function setAiPanelOpen(open: boolean): void {
  if (import.meta.env.SSR) return
  const value = open ? '1' : '0'
  clientAiPanel = value
  try {
    localStorage.setItem(AI_PANEL_KEY, value)
    document.cookie = `${AI_PANEL_KEY}=${value}; path=/; max-age=${60 * 60 * 24 * 365}; samesite=lax`
  } catch {
    /* ignore */
  }
}

/**
 * Whether page text fills the content column (#422). Server-read because it
 * sets the width of every paragraph on the first painted frame.
 *
 * **Unset means full width.** The 65ch measure is the reader's opt-in, not the
 * default: on a wide screen it left half the column empty beside the headings.
 */
export function getFullWidth(): boolean {
  const raw = import.meta.env.SSR ? ssrContext()?.measure : clientMeasure
  return raw !== 'narrow'
}

export function setFullWidth(full: boolean): void {
  if (import.meta.env.SSR) return
  const value = full ? 'full' : 'narrow'
  clientMeasure = value
  try {
    localStorage.setItem(MEASURE_KEY, value)
    document.cookie = `${MEASURE_KEY}=${value}; path=/; max-age=${60 * 60 * 24 * 365}; samesite=lax`
  } catch {
    /* ignore */
  }
}

/**
 * Whether the document page's info rail is shown (#698), or `null` when the
 * reader has never chosen — the page then seeds it from their role. Server-read
 * because it decides the content column's width on the first painted frame.
 */
export function getPageRail(): boolean | null {
  const raw = import.meta.env.SSR ? ssrContext()?.pageRail : clientPageRail
  return raw === '1' ? true : raw === '0' ? false : null
}

/**
 * The document list's sort (#1256). Server-read because the server prefetches
 * the list's first batch: fetched in another order, the client would swap every
 * row after hydration. Unset, or a value an older build wrote, is newest first.
 */
export function getDocumentSort(): { sort: DocumentSort; order: SortOrder } {
  const raw = (import.meta.env.SSR ? ssrContext()?.docSort : clientDocSort) ?? ''
  const [sort, order] = raw.split(':')
  return (DOCUMENT_SORTS as readonly string[]).includes(sort!) && (SORT_ORDERS as readonly string[]).includes(order!)
    ? { sort: sort as DocumentSort, order: order as SortOrder }
    : { sort: 'createdAt', order: 'desc' }
}

export function setDocumentSort(sort: DocumentSort, order: SortOrder): void {
  if (import.meta.env.SSR) return
  const value = `${sort}:${order}`
  clientDocSort = value
  try {
    localStorage.setItem(DOC_SORT_KEY, value)
    document.cookie = `${DOC_SORT_KEY}=${value}; path=/; max-age=${60 * 60 * 24 * 365}; samesite=lax`
  } catch {
    /* ignore */
  }
}

/**
 * The Pages index's view (#1282), or `null` when the reader never chose (the
 * page then opens on the graph). Server-read so a remembered tree or list is
 * the first frame, not a swap after hydration.
 */
export function getDocsView(): string | null {
  return (import.meta.env.SSR ? ssrContext()?.docsView : clientDocsView) ?? null
}

export function setDocsView(view: string): void {
  if (import.meta.env.SSR) return
  clientDocsView = view
  try {
    localStorage.setItem(DOCS_VIEW_KEY, view)
    document.cookie = `${DOCS_VIEW_KEY}=${view}; path=/; max-age=${60 * 60 * 24 * 365}; samesite=lax`
  } catch {
    /* ignore */
  }
}

export function setPageRail(open: boolean): void {
  if (import.meta.env.SSR) return
  const value = open ? '1' : '0'
  clientPageRail = value
  try {
    localStorage.setItem(PAGE_RAIL_KEY, value)
    document.cookie = `${PAGE_RAIL_KEY}=${value}; path=/; max-age=${60 * 60 * 24 * 365}; samesite=lax`
  } catch {
    /* ignore */
  }
}

/**
 * Which branches of the page tree are open, oldest first — or null when nobody
 * has ever opened or closed one, which is what lets a first visit fall back to
 * "the top level, expanded" instead of to a tree with every branch shut.
 *
 * A cookie for the rail's reason: the tree is drawn server-side wherever the
 * page has the tree already, so reading this after hydration would open the
 * remembered branches a frame late, one row jumping down the rail per branch.
 *
 * Ids are joined with `.` — a comma is not legal unencoded in a cookie value,
 * and a UUID already spends `-`.
 */
export function getOpenTreeNodes(): string[] | null {
  const raw = import.meta.env.SSR ? ssrContext()?.treeOpen : clientTreeOpen
  if (raw === null || raw === undefined) return null
  return raw.split('.').filter(Boolean)
}

/** Persists what it kept, so the caller's copy and the cookie cannot diverge. */
export function persistOpenTreeNodes(ids: string[]): string[] {
  const kept = ids.slice(-TREE_OPEN_MAX)
  if (import.meta.env.SSR) return kept
  const value = kept.join('.')
  clientTreeOpen = value
  try {
    localStorage.setItem(TREE_OPEN_KEY, value)
    document.cookie = `${TREE_OPEN_KEY}=${value}; path=/; max-age=${60 * 60 * 24 * 365}; samesite=lax`
  } catch {
    /* ignore */
  }
  return kept
}

export function getFilterRailOpen(): boolean {
  const raw = import.meta.env.SSR ? ssrContext()?.filterRail : clientFilterRail
  return raw === '1'
}

export function setFilterRailOpen(open: boolean): void {
  if (import.meta.env.SSR) return
  const value = open ? '1' : '0'
  clientFilterRail = value
  try {
    localStorage.setItem(FILTER_RAIL_KEY, value)
    document.cookie = `${FILTER_RAIL_KEY}=${value}; path=/; max-age=${60 * 60 * 24 * 365}; samesite=lax`
  } catch {
    /* ignore */
  }
}

export function setRailOpen(open: boolean): void {
  if (import.meta.env.SSR) return
  const value = open ? '1' : '0'
  clientRailOpen = value
  try {
    localStorage.setItem(RAIL_OPEN_KEY, value)
    document.cookie = `${RAIL_OPEN_KEY}=${value}; path=/; max-age=${60 * 60 * 24 * 365}; samesite=lax`
  } catch {
    /* ignore */
  }
}

/** Hand bytes to the browser as a download: an object URL clicked through a detached link. */
export function saveFile(blob: Blob, filename: string): void {
  const href = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = href
  a.download = filename
  a.click()
  URL.revokeObjectURL(href)
}

/**
 * Turn a stored API path into a URL the browser can put in `src`/`data`.
 *
 * Attachment links are stored in the markdown as bare `/v1/...` paths — no
 * host, no token — so the same document renders correctly through the dev
 * proxy, in production, and in anything else that reads the markdown. The
 * environment prefix and the credential are added here, at render time.
 *
 * `<img>` and `<object>` cannot send an Authorization header, and no credential
 * goes in the URL (#102): the API reads the HttpOnly `kn_token` session cookie
 * instead (#650). The browser sends it because the API is same-origin under
 * `/api` (the Vite proxy, Caddy in production); a cross-origin `VITE_API_URL`
 * would leave every call, attachment and avatar a 401.
 */
/**
 * The absolute URL of an API route, for a full-page navigation rather than a
 * fetch — an SSO sign-in starts by sending the whole browser to the API, which
 * redirects it on to the identity provider (#75).
 */
export function apiUrl(path: string): string {
  return `${base}${path}`
}

export function resolveAssetUrl(path: string): string {
  return path.startsWith('/v1/') ? `${base}${path}` : path
}

/** The API as the reader's browser sees it: an `<img src>` is fetched there, never by the SSR process. */
const browserBase = import.meta.env.VITE_API_URL ?? '/api'

/**
 * An `<img src>` from page content that the member app's CSP lets load
 * (#1133): an attachment path gets the API prefix, any other http(s) image
 * goes through the API's image proxy, and `data:`/`blob:` stay as they are.
 */
export function imageSrc(src: string): string {
  if (/^(https?:)?\/\//i.test(src)) {
    return `${browserBase}/v1/image-proxy?url=${encodeURIComponent(src.startsWith('//') ? `https:${src}` : src)}`
  }
  return src.startsWith('/v1/') ? `${browserBase}${src}` : src
}

/**
 * Kept as the shared entry point its 11 call sites already import; the actual
 * formatting moved to lib/format so it follows the UI language rather than the
 * host's (docs/features/18).
 */
export function relativeTime(iso: string): string {
  return formatRelative(iso)
}

export function statusVariant(status: string | null): 'default' | 'secondary' | 'destructive' | 'outline' {
  switch (status) {
    case 'indexed': case 'open': return 'default'
    case 'failed': return 'destructive'
    case 'indexing': case 'finalized': case 'merged': return 'secondary'
    default: return 'outline'
  }
}

/** Tailwind classes for the small indexing-lifecycle dot shown next to page names. */
export function statusDot(status: string | null): string {
  switch (status) {
    case 'indexed': return 'bg-emerald-500'
    case 'failed': return 'bg-red-500'
    case 'indexing': case 'finalized': return 'bg-amber-500 animate-pulse'
    default: return 'bg-muted-foreground/40'
  }
}

/**
 * Active UI language (docs/features/18). Persisted exactly like the sidebar
 * pane — localStorage for the client plus a cookie, so the SSR pass renders in
 * the same language the client is about to hydrate rather than flashing English
 * and swapping. The durable copy lives in users.locale; this mirrors it.
 */
export function getLocale(): Locale {
  return (import.meta.env.SSR ? ssrContext()?.locale : clientLocale) ?? DEFAULT_LOCALE
}

/**
 * #1040: whether this browser holds a language someone chose. Without one the
 * language follows the device: the server renders by Accept-Language, and the
 * Automatic choice in profile settings resolves `navigator.languages` the same
 * way (primary subtag, first supported wins).
 */
export function hasLocaleChoice(): boolean {
  if (import.meta.env.SSR) return false
  try {
    return isLocale(localStorage.getItem(LANG_KEY))
  } catch {
    return false
  }
}

/** The device's language among the supported ones — what Accept-Language resolves to on the server. */
export function deviceLocale(): Locale {
  if (import.meta.env.SSR) return getLocale()
  const tags = navigator.languages?.length ? navigator.languages : [navigator.language]
  for (const tag of tags) {
    const primary = (tag ?? '').toLowerCase().split('-')[0]
    if (isLocale(primary)) return primary
  }
  return DEFAULT_LOCALE
}

/** #1040: forget the stored choice, so the language follows the device again. */
export function clearLocale(): Locale {
  const resolved = deviceLocale()
  if (import.meta.env.SSR) return resolved
  clientLocale = resolved
  try {
    localStorage.removeItem(LANG_KEY)
    document.cookie = `${LANG_KEY}=; path=/; max-age=0; samesite=lax`
  } catch {
    /* ignore */
  }
  return resolved
}

export function setLocale(locale: Locale): void {
  if (import.meta.env.SSR) return
  clientLocale = locale
  try {
    localStorage.setItem(LANG_KEY, locale)
    document.cookie = `${LANG_KEY}=${locale}; path=/; max-age=${60 * 60 * 24 * 365}; samesite=lax`
  } catch {
    /* ignore */
  }
}
