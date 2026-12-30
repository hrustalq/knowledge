import { memberPath, useRouteScope } from '@/shared/route-scope'
import { useFeaturesStore } from '@/stores/features'
import { computed, type ComputedRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute } from 'vue-router'
import { useQuery } from '@tanstack/vue-query'
import type { MemoDetailResponse, MergeRequestInfo, NoteDetailResponse } from '@knowledge/contracts'
import { apiQueryOptions } from '@/shared/api/queries'
import { useDocumentsStore } from '@/stores/documents'
import { useProjectsStore } from '@/stores/projects'
import { useWorkflowsStore } from '@/entities/workflow'
import { documentDetailQuery } from '@/entities/document'
import { aiSectionLabel } from '@/modules/assistant'

/**
 * The breadcrumb trail, as a value rather than as markup.
 *
 * It was computed inside AppBreadcrumbs, which was fine while the strip was the
 * only thing that needed it. It is not: the strip renders conditionally
 * (`v-if="crumbs.length > 0"`), so its height is part of how tall the shell's
 * chrome is, and the shell has to know that number to publish `--kn-chrome-h`
 * for the sub-rails below it. Five places used to hardcode the answer as
 * `5.75rem` — topbar plus strip — and every one of them was wrong on a route
 * with no trail.
 *
 * Deliberately free of side effects. AppBreadcrumbs still does its own
 * `onMounted` fetching; this only reads what the stores already hold, so the
 * shell can call it without a second component triggering a second load.
 */
export interface Crumb {
  label: string
  to?: string
  /** A page the reader may not open (#76): named generically, never linked. */
  restricted?: boolean
  /** An act on the crumb before it (Edit): the tab title keeps both (#644). */
  action?: boolean
}

// Route -> message key, translated at render: a crumb must follow the language
// the way every other label does (docs/features/18).
/*
 * Top-level destinations that are one step deep and name themselves.
 *
 * A route missing from here gets no trail at all, and two were: the assistant
 * and the notification inbox both rendered with the strip absent, so the page
 * began under the topbar while every neighbouring route began under a trail —
 * the chrome changed height as you moved between them. Being one level deep is
 * not a reason to have no crumb; it is the reason the crumb is one item.
 */
const STATIC: Record<string, string> = {
  '/': 'nav.home',
  '/search': 'nav.search',
  '/merge-requests': 'nav.mergeRequests',
  '/workflows': 'nav.workflows',
  '/knowledge-health': 'nav.knowledgeHealth',
  '/qa': 'nav.qa',
  '/analytics': 'nav.analytics',
  '/captures': 'nav.captures',
  '/memos': 'nav.memos',
  '/notes': 'nav.notes',
  '/conflicts': 'nav.conflicts',
  '/assistant': 'nav.assistant',
  '/notifications': 'nav.notifications',
}

const SETTINGS: Record<string, string> = {
  '/settings/general': 'nav.general',
  '/settings/profile': 'nav.profile',
  '/settings/projects': 'nav.projects',
  '/settings/users': 'nav.users',
  '/settings/access': 'nav.access',
  '/settings/activity': 'nav.activity',
  '/settings/ai': 'nav.ai',
  '/settings/glossary': 'nav.glossary',
  '/settings/workflows': 'nav.workflows',
  '/settings/connectors': 'nav.connectors',
  '/settings/docs': 'nav.docs',
}

export function useCrumbs(): ComputedRef<Crumb[]> {
  const { t } = useI18n()
  const routeScope = useRouteScope()
  const route = useRoute()
  const store = useDocumentsStore()
  const projects = useProjectsStore()
  const workflows = useWorkflowsStore()
  const features = useFeaturesStore()

  /**
   * A merge request's crumb is its title (#651). The query is the detail page's
   * own, by the same key, so it shares that request rather than adding one; off
   * the route it is disabled.
   */
  const mrId = computed(() => (memberPath(route.path).startsWith('/merge-requests/') ? String(route.params.id) : null))
  const mrQuery = useQuery(
    computed(() => ({
      ...apiQueryOptions('/v1/merge-requests/{id}', { path: { id: mrId.value ?? '' } }),
      enabled: mrId.value !== null,
    })),
  )

  /** A memo's crumb is its title (#874), from the memo page's own query like a merge request's. */
  const memoId = computed(() => (memberPath(route.path).startsWith('/memos/') ? String(route.params.id) : null))
  const memoQuery = useQuery(
    computed(() => ({
      ...apiQueryOptions('/v1/memos/{id}', { path: { id: memoId.value ?? '' } }),
      enabled: memoId.value !== null,
    })),
  )

  /** A note's crumb is its title (#1453), from the note page's own query — the memo detail's shape. */
  const noteId = computed(() => (memberPath(route.path).startsWith('/notes/') ? String(route.params.id) : null))
  const noteQuery = useQuery(
    computed(() => ({
      ...apiQueryOptions('/v1/notes/{id}', { path: { id: noteId.value ?? '' } }),
      enabled: noteId.value !== null,
    })),
  )

  /**
   * A page the tree does not hold — another project's, or one opened before the
   * tree has it — is named from its own detail (#644), the page view's query by
   * the same key, prefetched for the server render. A page the reader may not
   * open has no detail (403/404), so it is still never named.
   */
  const docId = computed(() => (routeScope.documentId))
  const docQuery = useQuery(
    computed(() => ({ ...documentDetailQuery(docId.value ?? ''), enabled: docId.value !== null })),
  )

  /** Pages live inside a project, so page trails lead with theirs — the active one unless named. */
  function pageRoot(projectId = projects.activeId): Crumb[] {
    const name = projectId === projects.activeId ? projects.activeName : projects.items.find((p) => p.projectId === projectId)?.name
    // The project's own page (feature 24), not the settings roster (#645).
    return name && projectId
      ? [{ label: name, to: `/projects/${projectId}` }, { label: t('nav.pages'), to: '/documents' }]
      : [{ label: t('nav.pages'), to: '/documents' }]
  }

  function documentCrumbs(path: string): Crumb[] {
    const id = routeScope.documentId as string
    const trail = store.pathTo(id)
    const doc = trail.length === 0 ? docQuery.data.value?.document : undefined
    const list: Crumb[] = pageRoot(doc?.projectId ?? projects.activeId)
    // What sits above the first page the tree can draw, when some of it is
    // hidden from this reader (a guest's ungranted parent).
    for (const a of store.hiddenAbove[id] ?? []) {
      list.push(a.hidden ? { label: t('access.restrictedPage'), restricted: true } : { label: a.title, to: `/documents/${a.documentId}` })
    }
    for (const node of trail) list.push({ label: node.title, to: `/documents/${node.documentId}` })
    if (doc) list.push({ label: doc.title, to: `/documents/${id}` })
    if (path.endsWith('/edit')) list.push({ label: t('nav.edit'), action: true })
    // A source-backed page's recipe (#674): the page above it is the way back.
    else if (path.endsWith('/source/recipe')) list.push({ label: t('sources.recipe.heading'), action: true })
    return list
  }

  function settingsCrumbs(path: string): Crumb[] {
    // Docs stop at the section rather than naming the article. Resolving the
    // title would mean importing the docs registry — whose eager glob holds
    // every article body — into the layout, so the whole manual would ship in
    // the main chunk to label one crumb the <h1> below already carries.
    if (path.startsWith('/settings/docs/')) {
      return [
        { label: t('nav.settings'), to: '/settings' },
        { label: t('nav.docs'), to: '/settings/docs' },
      ]
    }
    if (routeScope.projectId) {
      const id = routeScope.projectId
      const name = projects.items.find((p) => p.projectId === id)?.name ?? id.slice(0, 8)
      return [
        { label: t('nav.settings'), to: '/settings' },
        { label: t('nav.projects'), to: '/settings/projects' },
        { label: name },
      ]
    }
    // An AI section (issue #182) is the third pane of the settings shell, so
    // it names itself under the AI crumb, the way a project does under
    // Projects. The registry is plain data, so importing it costs the main
    // chunk a list of labels and nothing of the panels behind them.
    if (path.startsWith('/settings/ai/')) {
      const label = aiSectionLabel(path.slice('/settings/ai/'.length))
      const list: Crumb[] = [
        { label: t('nav.settings'), to: '/settings' },
        { label: t('nav.ai'), to: '/settings/ai' },
      ]
      if (label) list.push({ label: t(label) })
      return list
    }
    // The wizard is bare and has no `:id`, so it stays trail-less. The builder
    // is the third pane of the settings shell and takes the same trail as a project.
    if (path === '/settings/workflows/new') return []
    if (path.startsWith('/settings/workflows/')) {
      const id = route.params.id as string
      const name = workflows.byId(id)?.name ?? id.slice(0, 8)
      const list: Crumb[] = [
        { label: t('nav.settings'), to: '/settings' },
        { label: t('nav.workflows'), to: '/settings/workflows' },
        { label: name, to: `/settings/workflows/${id}` },
      ]
      // Editing is its own route, so it is its own crumb — and the workflow's
      // name above it becomes the way back to reading it, exactly as a page's
      // does under /documents/:id/edit.
      if (path.endsWith('/edit')) list.push({ label: t('nav.edit'), action: true })
      return list
    }
    // One connector (docs/features/32). The name is not in any store — a
    // connector roster is workspace-wide and loaded by the page itself — so
    // the id's prefix stands in until the page's own <h1> names it, which is
    // the same trade the project crumb makes when its roster has not loaded.
    if (path.startsWith('/settings/connectors/')) {
      const list: Crumb[] = [
        { label: t('nav.settings'), to: '/settings' },
        { label: t('nav.connectors'), to: '/settings/connectors' },
      ]
      // A sync run is a third level under the connector, but it arrives by
      // its own id and knows nothing of which connector it belongs to, so it
      // stops at a neutral crumb rather than guessing a parent.
      const id = route.params.id as string | undefined
      if (id) list.push({ label: id.slice(0, 8) })
      else list.push({ label: t('connectors.tabRuns') })
      // A crawled tree's recipe (#674). Not linked back: a page-owned tree's connector has no
      // page of its own, so the page head's root-page action is the way back.
      if (id && path.endsWith('/recipe')) list.push({ label: t('sources.recipe.tree.heading'), action: true })
      return list
    }
    const key = SETTINGS[path]
    return key
      ? [{ label: t('nav.settings'), to: '/settings' }, { label: t(key) }]
      : [{ label: t('nav.settings') }]
  }

  function itemCrumbs(path: string): Crumb[] | undefined {
    if (path === '/projects/board') return [{ label: t('board.title') }]
    if (path === '/board') return [...pageRoot().slice(0, 1), { label: t('board.title') }]
    if (path.startsWith('/assistant/')) return [{ label: t('nav.assistant') }]
    if (path.startsWith('/merge-requests/')) {
      const mr = (mrQuery.data.value as { mergeRequest: MergeRequestInfo } | undefined)?.mergeRequest
      return [
        { label: t(features.proposalsOnly ? 'nav.proposals' : 'nav.mergeRequests'), to: '/merge-requests' },
        { label: mr?.title ?? (route.params.id as string).slice(0, 8) },
      ]
    }
    if (path.startsWith('/memos/')) {
      const memo = (memoQuery.data.value as MemoDetailResponse | undefined)?.memo
      return [{ label: t('nav.memos'), to: '/memos' }, { label: memo?.title ?? (route.params.id as string).slice(0, 8) }]
    }
    if (path.startsWith('/notes/')) {
      // A note has no workspace, so its trail is the library and the note: the
      // project it is filed to is a badge on the page, not a parent.
      const note = (noteQuery.data.value as NoteDetailResponse | undefined)?.note
      return [{ label: t('nav.notes'), to: '/notes' }, { label: note?.title ?? (route.params.id as string).slice(0, 8) }]
    }
  }

  return computed<Crumb[]>(() => {
    const path = memberPath(route.path)
    if (path === '/documents') return pageRoot()
    if (path.startsWith('/documents/')) return documentCrumbs(path)
    // A project's own page (docs/features/24). Leads with the roster, then the
    // project — the same two-step trail /settings/projects/:id makes, pointed at
    // the read side rather than the form.
    // The wizard (#716) draws no trail, but its crumb is the tab title.
    if (path === '/projects/new') return [{ label: t('nav.projects'), to: '/settings/projects' }, { label: t('scaffold.title') }]
    if (path === '/' && routeScope.projectId) {
      const id = routeScope.projectId
      const name = projects.items.find((p) => p.projectId === id)?.name ?? id.slice(0, 8)
      return [{ label: t('nav.projects'), to: '/settings/projects' }, { label: name }]
    }
    const item = itemCrumbs(path)
    if (item) return item
    if (path.startsWith('/settings')) return settingsCrumbs(path)
    // Both /u and /u/:userId. Neutral on purpose: the page's own header names
    // the person, and a crumb reading "Your profile" over a colleague's page
    // would be a lie the header then contradicts.
    if (path === '/u' || path.startsWith('/u/')) return [{ label: t('nav.profile') }]
    // A run (#1247) sits under the runs list it is opened from.
    if (path.startsWith('/agents/runs/')) {
      return [
        { label: t('nav.settings'), to: '/settings' },
        { label: t('nav.ai'), to: '/settings/ai' },
        { label: t('ai.tabRuns'), to: '/settings/ai/runs' },
        { label: t('nav.run') },
      ]
    }
    if (path.startsWith('/workflows/')) {
      return [{ label: t('nav.workflows'), to: '/workflows' }, { label: t('nav.run') }]
    }
    if (path === '/create') return [...pageRoot(), { label: t('nav.newPage') }]
    if (path === '/upload' || path === '/import') return [...pageRoot(), { label: t('nav.import') }]
    const key = path === '/merge-requests' && features.proposalsOnly ? 'nav.proposals' : STATIC[path]
    return key ? [{ label: t(key) }] : []
  })
}
