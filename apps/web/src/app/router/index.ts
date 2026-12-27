import { createRouteScope, scopedRoutes } from './scope'
import { memberPath, scopedPath, viewPath } from '@/shared/route-scope'
import { nextTick } from 'vue'
import {
  createMemoryHistory,
  createRouter as createVueRouter,
  createWebHistory,
  START_LOCATION,
  type RouteLocationNormalized,
  type Router,
} from 'vue-router'
import type { Pinia } from 'pinia'
import { useAuthStore } from '@/stores/auth'
import { useFeaturesStore } from '@/stores/features'
import { isWorkspaceAction, usePermissionsStore } from '@/stores/permissions'
import { isWorkspaceFeature } from '@knowledge/contracts'
import { personalReturn, reauthKindOf, registrationReturn } from '@/modules/auth'
import * as access from '@/modules/access/routes'
import * as apiReference from '@/modules/api-reference/routes'
import * as assistant from '@/modules/assistant/routes'
import { routes as authRoutes, PERSONAL_SETUP_PATH } from '@/modules/auth/routes'
import * as captures from '@/modules/captures/routes'
import * as connectors from '@/modules/connectors/routes'
import * as documents from '@/modules/documents/routes'
import * as editor from '@/modules/editor/routes'
import * as help from '@/modules/help/routes'
import * as home from '@/modules/home/routes'
import * as insights from '@/modules/insights/routes'
import * as memos from '@/modules/memos/routes'
import * as memory from '@/modules/memory/routes'
import * as mergeRequests from '@/modules/merge-requests/routes'
import * as notes from '@/modules/notes/routes'
import * as notifications from '@/modules/notifications/routes'
import * as projects from '@/modules/projects/routes'
import * as publishing from '@/modules/publishing/routes'
import * as templates from '@/modules/templates/routes'
import * as workflows from '@/modules/workflows/routes'

const settingsPage = () => import('@/app/shell/SettingsPage.vue')
const projectSections = [...publishing.projectSiteRoutes, projects.projectPoliciesRoute, projects.projectDetailRoute]

export function createRouter() {
  return createVueRouter({
    history: import.meta.env.SSR ? createMemoryHistory() : createWebHistory(),
    routes: scopedRoutes([
      ...home.routes,
      ...authRoutes,
      ...connectors.routes,
      ...documents.routes,
      ...editor.routes,
      ...apiReference.routes,
      ...notifications.routes,
      ...access.routes,
      ...mergeRequests.routes,
      ...workflows.routes,
      ...insights.routes,
      ...captures.routes,
      ...memos.routes,
      // The merged notes/recordings page (#1596): one page over two modules'
      // libraries. Only app/ composes modules (docs/architecture/11), so the
      // record lives here while notes' routes.ts keeps `/notes/:id`.
      { path: '/notes', meta: { personal: true }, component: () => import('@/app/shell/NotesMemosPage.vue') },
      // The person's own library (#1452): a top-level route with no workspace,
      // beside the workspace-scoped lists rather than inside one.
      ...notes.routes,
      ...assistant.routes,
      // Settings: shell with its own right-hand nav; the sections are nested pages.
      {
        path: '/settings',
        component: settingsPage,
        children: [
          { ...projects.settingsRoute, path: '', children: [{ ...projects.projectDetailRoute, path: '' }] },
          ...access.settingsRoutes,
          ...notifications.settingsRoutes,
          {
            ...projects.settingsRoute,
            // Third rail: the roster lives in the shell, the selection here. A
            // project's site settings are publishing's page; nesting it is the
            // router's job, since modules never import each other.
            children: projectSections,
          },
          ...documents.settingsRoutes,
          ...templates.settingsRoutes,
          projects.blueprintsSettingsRoute,
          ...publishing.settingsRoutes,
          ...apiReference.settingsRoutes,
          ...workflows.settingsRoutes,
          // Connect AI is access's page among the assistant's sections: the
          // same nesting as projects ← publishing above.
          { ...assistant.aiSettingsRoute, children: [...assistant.aiSectionRoutes, access.connectAiRoute] },
          ...connectors.settingsRoutes,
          ...memory.settingsRoutes,
          ...notes.settingsRoutes,
          ...help.settingsRoutes,
        ],
      },
      ...projects.routes,
      ...help.routes,
    ]).concat({
      path: '/:workspaceSlug/:projectSlug/settings',
      component: settingsPage,
      children: [{
        ...projects.settingsRoute, path: '',
        children: projectSections.map(section => ({ ...section, path: section.path.split('/').slice(1).join('/') })),
      }],
    }),
  })
}

/**
 * Auth guard (runs on SSR and client): resolves /v1/me once, then
 * - unauthenticated on a protected route → /login (401 flow)
 * - authenticated on /login|/signup → a validated return or /, unless asked to
 *   sign them in again (`?reauth=`, a workspace's sign-in policy, #75) — the
 *   bounce back would 403 straight into /login again, forever
 * - a route whose `meta.permission` the caller lacks → /403: an admin-only
 *   settings page refuses here rather than opening read-only
 * - unconfirmed address under AUTH_REQUIRE_VERIFIED_EMAIL → /verify-email
 *   (docs/features/41); every other route would only answer 403 anyway
 * - a personal landing → optional setup, after identity and verification
 * - workspace-only pages without a membership → /setup/workspace or /404
 * - a route whose `meta.feature` the workspace switched off (#604) → / (the home)
 * - the admin of a workspace whose purpose was never asked (#934) → /setup/purpose, once
 */
export function installAuthGuard(router: Router, pinia: Pinia) {
  const scope = createRouteScope(router, pinia)
  router.beforeEach(async (to, from) => {
    const auth = useAuthStore(pinia)
    await auth.ensureLoaded()
    const identity = identityRedirect(router, to, auth)
    if (identity !== null) return identity
    const offer = personalEntry(router, to, from, auth)
    if (offer !== null) return offer
    // Setup has no workspace to read features or permissions from.
    const early = beforeWorkspace(to, auth)
    if (early !== null) return early
    const resolved = await scope.guard(to)
    if (resolved !== true || !to.meta.scope) return resolved
    const features = useFeaturesStore(pinia)
    const permissions = usePermissionsStore(pinia)
    await Promise.all([features.ensureLoaded(), permissions.ensureLoaded(auth.me?.userId)])
    const redirect = refusal(to, auth, features, permissions)
    if (redirect && to.meta.scope && redirect.path !== '/403') {
      const { workspaceSlug } = to.meta.scope
      redirect.path = scopedPath(workspaceSlug, null, redirect.path)
    }
    return redirect ?? true
  })
  return scope.context
}

function identityRedirect(router: Router, to: RouteLocationNormalized, auth: ReturnType<typeof useAuthStore>) {
  if (auth.authenticated && ((to.path === '/login' && !reauthKindOf(to.query.reauth)) || to.path === '/signup')) {
    return registrationReturn(router, to.query.redirect) ?? '/'
  }
  // Applicant login carries no workspace access. Public invitation and
  // SSO returns still need to reach the server for an eligibility check.
  if (to.meta.public) return true
  if (auth.registration || auth.verificationPending) {
    const path = auth.registration ? '/auth/registration' : '/verify-email'
    const setup = to.matched.at(-1)?.path === PERSONAL_SETUP_PATH
    const bookmark = setup ? to.query.redirect : to.fullPath
    return { path, query: { redirect: registrationReturn(router, bookmark) } }
  }
  if (!auth.authenticated) {
    return { path: '/login', query: to.fullPath === '/' ? {} : { redirect: to.fullPath } }
  }
  return null
}

/** Offer once on entry, never on internal links or when leaving setup.
 * A direct /setup/personal URL has the same allowlist. */
function personalEntry(router: Router, to: RouteLocationNormalized, from: RouteLocationNormalized, auth: ReturnType<typeof useAuthStore>) {
  const setup = to.matched.at(-1)?.path === PERSONAL_SETUP_PATH
  const landing = from === START_LOCATION || (from.meta.public && from.meta.authCard)
  if (!setup && !(landing && to.meta.personal)) return null
  const bookmark = setup ? to.query.redirect : to.fullPath
  const redirect = auth.me?.mode === 'session' && personalReturn(router, bookmark, !!auth.me.notesEnabled)
  if (redirect && auth.needsWorkspace && router.resolve(redirect).params.workspaceSlug) return { path: '/404' }
  if (setup) return redirect ? true : { path: '/' }
  if (redirect) return { path: PERSONAL_SETUP_PATH, query: { redirect } }
  return null
}

/** The signup, sign-in and verification landings. Personal notes, OAuth and
 * other independent destinations must stay reachable without a workspace. */
function beforeWorkspace(to: Pick<RouteLocationNormalized, 'matched' | 'query' | 'meta' | 'params'>, auth: ReturnType<typeof useAuthStore>) {
  if (auth.verificationPending) {
    return { path: '/verify-email' }
  }
  const path = to.matched.at(-1)?.path
  if (path === projects.WORKSPACE_SETUP_PATH) {
    // A reader of an empty default workspace can also opt into setup.
    if (auth.needsWorkspace || (to.query.create === '1' && auth.me?.canCreateWorkspace)) return true
    return { path: '/' }
  }
  if (to.meta.independent) return true
  // Platform admins may have no workspace at all on a fresh installation.
  if (to.meta.personal && !to.params.workspaceSlug && auth.me?.mode === 'session' && !auth.me.memberships.length) return true
  if (auth.needsWorkspace) {
    if (to.params.workspaceSlug) return { path: '/404' }
    return { path: projects.WORKSPACE_SETUP_PATH }
  }
  return null
}

/**
 * Where a signed-in caller who may not open `to` is sent instead, or null.
 * The guard and the route prefetcher (./navigation.ts) both ask, so a chunk is
 * never fetched for a route the guard would turn away.
 */
export function refusal(
  to: Pick<RouteLocationNormalized, 'meta' | 'matched' | 'path' | 'fullPath' | 'query' | 'params'>,
  auth: ReturnType<typeof useAuthStore>,
  features: ReturnType<typeof useFeaturesStore>,
  permissions: ReturnType<typeof usePermissionsStore>,
): { path: string; query?: Record<string, string> } | null {
  const early = beforeWorkspace(to, auth)
  if (early !== null) return early === true ? null : early
  const needs = to.matched.map((r) => r.meta.permission).filter(isWorkspaceAction)
  if (needs.some((action) => !permissions.allows(action))) return { path: '/403' }
  // A section the workspace switched off (#604) is not there: home, not a 404,
  // since the link that led here was the app's own until the switch.
  const feature = to.matched.map((r) => r.meta.feature).find(isWorkspaceFeature)
  if (feature && !features.isOn(feature)) return { path: '/' }
  // A workspace nobody has said the purpose of (#934): its admin is asked once,
  // and `next` carries them on to where they were heading. Confirm and Skip both
  // set the flag in the store before navigating, so this cannot loop.
  // The first landing after acceptance goes straight to the approved
  // destination. This skips only a voluntary interview, never a guard.
  if (to.meta.personal || to.query.invited === '1') return null
  if (!features.purposeAsked && permissions.allows('workspace:admin') && memberPath(to.path) !== access.PURPOSE_SETUP_PATH) {
    return { path: access.PURPOSE_SETUP_PATH, query: to.fullPath === '/' ? {} : { next: to.fullPath } }
  }
  return null
}

/**
 * A route change is a place change, so it gets a horizontal push — of the pane
 * that actually changed, and only that pane.
 *
 * Compare the components in the matched views. Workspace and project
 * settings have distinct route records but render the same shell and roster.
 * By beforeResolve even the lazy components have their final identities.
 *
 * `beforeResolve`, not `beforeEach`, and that is the whole reason this is
 * usable: every route here is a lazy `import()`, and `beforeResolve` runs after
 * the chunk has resolved. Started any earlier, the transition would snapshot the
 * old page and then hold that frozen image for the length of a network fetch — a
 * first visit to a route would look like the app had hung.
 *
 * Where `startViewTransition` is missing the navigation simply happens, which is
 * what it did before. Nothing here is load-bearing for correctness.
 */
export function installViewTransitions(router: Router) {
  if (import.meta.env.SSR) return

  const supported = typeof document !== 'undefined' && typeof document.startViewTransition === 'function'
  let active: ViewTransition | undefined

  // On Back/Forward, history has already moved when guards run. Compare
  // positions because the same URL can be both neighbours of an entry.
  const position = () => Number(router.options.history.state.position)
  let lastPosition = position()
  router.afterEach((_to, _from, failure) => {
    if (!failure) lastPosition = position()
  })

  router.beforeResolve((to, from) => {
    // Hydration adopts the page already on screen. Filter, anchor and chat
    // selection changes also leave it in place, including its scroll position.
    if (from === START_LOCATION || to.path === from.path) return true
    const target = viewPath(to)
    const source = viewPath(from)
    if (target === source && to.params.projectSlug === from.params.projectSlug) return true

    // The signed-out shell animates its own card swaps in App.vue.
    if (!supported || (to.meta.authCard && from.meta.authCard)) {
      void nextTick(() => resetScroll(to))
      return true
    }

    const pane = changedPane(to, from)
    const root = document.documentElement
    root.dataset.navPane = pane?.dataset.knPane ?? '1'
    // A full-screen task opens over the shell, regardless of its URL depth.
    if (Boolean(to.meta.focus) !== Boolean(from.meta.focus)) {
      root.dataset.navDir = to.meta.focus ? 'push' : 'pop'
    } else {
      root.dataset.navDir = directionBetween(target, source, position() < lastPosition)
    }

    // A nested snapshot includes the entire column. When <main> resets,
    // keep the departing image aligned to the portion the reader saw.
    // If the snapshot is <main> itself, it already contains just that portion.
    const scroll = to.hash ? 0 : pane?.parentElement?.closest('main')?.scrollTop ?? 0
    root.style.setProperty('--kn-old-pane-y', `${-scroll}px`)

    return new Promise<true>((resolve) => {
      const transition = document.startViewTransition(async () => {
        // Release the guard once the browser has captured the departing pane.
        // CSS gives its replacement the same name even if Vue swaps shells.
        resolve(true)
        await nextTick()
        if (active === transition) resetScroll(to)
      })
      active = transition
      // A second navigation before the first has finished skips this one, and a
      // skipped transition rejects. That is ordinary, not an error.
      transition.ready.catch(() => {})
      transition.finished
        .catch(() => {})
        .finally(() => {
          if (active !== transition) return
          active = undefined
          root.removeAttribute('data-nav-dir')
          root.style.removeProperty('--kn-old-pane-y')
          root.removeAttribute('data-nav-pane')
        })
    })
  })
}

/** First differing view, or the innermost pane for a selection within
 * the same views (including templates, which render their own detail). */
function changedPane(to: RouteLocationNormalized, from: RouteLocationNormalized) {
  let level = 1
  while (
    level <= to.matched.length &&
    level <= from.matched.length &&
    to.matched[level - 1]!.components?.default === from.matched[level - 1]!.components?.default
  ) {
    level++
  }
  const panes = [...document.querySelectorAll<HTMLElement>('[data-kn-pane]')]
  return panes.find(el => el.dataset.knPane === String(level)) ?? panes.at(-1)
}

/**
 * The reading order of the auth cards, and so which way one slides to reach the
 * next. Exported because the shell animates this swap, not the router.
 *
 * Deliberately not `directionBetween`: all four routes are one segment deep, so
 * depth cannot separate them, and history would answer differently depending on
 * how you arrived — the same two cards sliding left on a click and right on
 * Back. Tabs do not behave that way, and this is a row of tabs. A fixed order
 * makes sign-in ⇄ create-account one movement and its exact reverse, whichever
 * way you got there.
 *
 * A path that is not on the list — /403 shares this shell — sorts after every
 * path that is, so arriving reads as going forward and leaving as coming back.
 */
const AUTH_ORDER = ['/login', '/signup', '/forgot-password', '/reset-password', '/verify-email']

export function authSlideDirection(toPath: string, fromPath: string): 'fwd' | 'back' {
  const rank = (path: string) => {
    const i = AUTH_ORDER.indexOf(path)
    return i === -1 ? AUTH_ORDER.length : i
  }
  return rank(toPath) < rank(fromPath) ? 'back' : 'fwd'
}

/**
 * Which way the pane travels.
 *
 * The sidebar already answers this question for its own navigation stack, and
 * the answer there is the app's one authored movement: a pane going deeper rides
 * in from the right while the one it covers recedes a much shorter distance. The
 * inequality is the whole effect — equal travel reads as a carousel, unequal
 * travel reads as depth — and a route change is the same gesture at a larger
 * scale, so it gets the same treatment rather than a second idiom.
 *
 * Depth counts segments in the visible hierarchy (see viewPath): `/documents`
 * to `/documents/:id` is a push, and the way back is a pop.
 *
 * Two routes at the same depth are neither deeper nor shallower — one settings
 * section to the next, or one top-level area to another. They still travel,
 * because a page that only cross-fades reads as a redraw rather than as a move,
 * and Back is the one thing that reliably says which way sideways went: browser
 * history breaks the tie, and everything else reads as going forward.
 */
function directionBetween(to: string, from: string, back: boolean): 'push' | 'pop' {
  const depth = (path: string) => path.split('/').filter(Boolean).length
  const d = depth(to) - depth(from)
  if (d !== 0) return d > 0 ? 'push' : 'pop'
  return back ? 'pop' : 'push'
}

/**
 * `<main>` is the scroller, not the window, so `scrollBehavior` cannot reach it
 * — and because `<main>` lives in the shell it survives the route change with
 * its old `scrollTop` intact. Without this you arrive on a new page already
 * scrolled to wherever you had left the previous one, which the travel makes
 * impossible to miss.
 *
 * A hash is left alone: it is an instruction about where to land, and whatever
 * honours it should not be fighting a reset.
 */
function resetScroll(to: RouteLocationNormalized) {
  if (to.hash) return
  const main = document.querySelector('main')
  if (main) main.scrollTop = 0
}
