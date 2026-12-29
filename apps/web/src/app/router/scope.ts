import { computed, reactive } from 'vue'
import type { Pinia } from 'pinia'
import type { RouteLocationRaw, RouteLocationNormalized, RouteRecordRaw, Router } from 'vue-router'
import type { DocumentLocationResponse, DocumentTreeNode } from '@knowledge/contracts'
import { DEMO_WORKSPACE_ID, setActiveProject, setActiveWorkspace } from '@/shared/api/api'
import { api, isApiRequestError } from '@/shared/api/queries'
import { isModulePath, memberPath, scopedPath, supportsProject, type PathScope } from '@/shared/route-scope'
import { useDocumentsStore } from '@/stores/documents'
import { useProjectsStore } from '@/stores/projects'
import { useWorkspacesStore } from '@/stores/workspaces'
import { useAuthStore } from '@/stores/auth'

const independent = /^\/(?:login|signup|forgot-password|reset-password|verify-email|403|404|auth|oauth|site-sign-in|setup\/workspace|admin)(?:[/?#]|$)/
const documentLink = /^\/documents\/([^/?#]+)/
// The workspace board shares the projects prefix without claiming the project slug "board".
const projectLink = /^(?!\/projects\/board(?:[?#]|$))\/(settings\/)?projects\/([^/?#]+)/
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i

/** Keep the original module paths as entry points for bookmarks and ID-only links. */
export function scopedRoutes(routes: RouteRecordRaw[]): RouteRecordRaw[] {
  const result = [...routes]
  for (const route of routes) {
    if (route.meta?.public || independent.test(route.path)) continue
    if (route.path === '/projects/:id') {
      result.push({ ...route, path: '/:workspaceSlug/:projectSlug' })
      continue
    }
    const projectOnly = route.path.startsWith('/documents/:id')
    const prefixes = projectOnly ? [] : ['/:workspaceSlug']
    if (supportsProject(route.path)) prefixes.push('/:workspaceSlug/:projectSlug')
    const path = route.path.replace('/documents/:id', '/documents/:documentSlug')
    for (const prefix of prefixes) {
      const record = { ...route, path: prefix + (path === '/' ? '' : path) }
      if (typeof route.alias === 'string') record.alias = prefix + route.alias
      result.push(record)
    }
  }
  return result
}

export function createRouteScope(router: Router, pinia: Pinia) {
  const current = computed(() => router.currentRoute.value.meta.scope)
  const projects = () => useProjectsStore(pinia)
  const documents = () => useDocumentsStore(pinia)
  const pages = computed(() => {
    const index = new Map<string, DocumentLocationResponse>()
    const add = (nodes: DocumentTreeNode[]) => {
      for (const node of nodes) {
        index.set(node.documentId, node)
        add(node.children)
      }
    }
    const store = documents()
    add(store.tree)
    for (const row of store.items) index.set(row.documentId, row)
    if (store.location) index.set(store.location.documentId, store.location)
    return index
  })
  const projectById = computed(() => new Map(projects().items.map((p) => [p.projectId, p])))
  const page = (id: string) => pages.value.get(id)

  function projectPath(projectId: string, path: string) {
    const project = projectById.value.get(projectId)
    const workspace = current.value?.workspaceSlug
    return workspace && project ? scopedPath(workspace, project.slug, path) : path
  }

  // RouterLink, including a middle click or Copy Link, uses history.createHref.
  // An ID from outside the loaded tree is resolved on navigation, never by
  // issuing a separate request per row during rendering.
  function href(path: string) {
    const scope = current.value
    if (!scope || !isModulePath(path) || independent.test(path)) return path
    const doc = documentLink.exec(path)
    if (doc) {
      const row = page(doc[1]!)
      if (!row?.slug || !projectById.value.has(row.projectId)) return path
      return projectPath(row.projectId, path.replace(documentLink, '/documents/' + encodeURIComponent(row.slug)))
    }
    const link = projectLink.exec(path)
    if (link && (link[1] || link[2] !== 'new')) {
      const project = projectById.value.get(link[2]!)
      if (!project) return path
      return projectPath(project.projectId, path.replace(projectLink, link[1] ? '/settings' : '/'))
    }
    return scopedPath(scope.workspaceSlug, supportsProject(path) ? scope.projectSlug : null, path)
  }

  // RouterLink renders history.createHref but sends the original "to" to push.
  // Scope it before Vue runs leave guards. A redirect in beforeEach would
  // otherwise ask twice whether to discard a draft.
  function scopedTarget(to: RouteLocationRaw): RouteLocationRaw {
    const path = typeof to === 'string' ? to : to.path
    if (!path?.startsWith('/')) return to
    // An editor may have just moved this page. Resolve its owner afresh.
    if (documentLink.test(path) && router.currentRoute.value.path.endsWith('/edit')) return to
    const target = href(path)
    if (path === target) return to
    return typeof to === 'string' ? target : { ...to, path: target }
  }
  const { push, replace } = router
  router.push = (to) => push(scopedTarget(to))
  router.replace = (to) => replace(scopedTarget(to))
  router.options.history.createHref = href

  const context = reactive({
    get workspaceId() { return current.value?.workspaceId ?? DEMO_WORKSPACE_ID },
    get workspaceSlug() { return current.value?.workspaceSlug ?? '' },
    get projectId() { return current.value?.projectId ?? null },
    get projectSlug() { return current.value?.projectSlug ?? null },
    get documentId() { return current.value?.documentId ?? null },
    get documentSlug() { return current.value?.documentSlug ?? null },
    href, projectPath,
  })

  async function workspaceFor(slug: string | undefined, owner: string | undefined) {
    const workspaces = useWorkspacesStore(pinia)
    if (!workspaces.loaded) await workspaces.fetchList()
    if (owner) {
      const row = workspaces.items.find((w) => w.workspaceId === owner)
      if (row || owner !== DEMO_WORKSPACE_ID) return row
    } else {
      const row = slug ? workspaces.items.find((w) => w.slug === slug) : workspaces.items[0]
      if (row || (slug && slug !== '~demo')) return row
    }
    // In dev the fixture can exist without a workspace row.
    if (useAuthStore(pinia).isDev) return { workspaceId: DEMO_WORKSPACE_ID, slug: '~demo' }
  }

  async function legacyDocument(to: RouteLocationNormalized) {
    if (to.params.workspaceSlug || !documentLink.test(to.path)) return
    const id = String(to.params.id)
    if (!uuid.test(id)) return null
    // Publishing can move the page to another project, changing its URL.
    const cached = router.currentRoute.value.path.endsWith('/edit') ? undefined : page(id)
    return cached ?? await api.get('/v1/documents/{id}/location', { path: { id } })
  }

  // A project bookmark may name a workspace other than the first one.
  async function legacyProjectWorkspace(to: RouteLocationNormalized) {
    const id = projectLink.exec(to.path)?.[2]
    if (!id || !uuid.test(id) || projectById.value.has(id)) return
    const project = await api.get('/v1/projects/{id}', { path: { id } })
    return project.workspaceId
  }

  async function resolveDocument(scope: PathScope, slug: string) {
    const { workspaceId, projectId } = scope
    if (!projectId) return
    const known = documents().location
    if (known?.slug === slug && known.projectId === projectId && known.workspaceId === workspaceId) return known
    return api.get('/v1/documents/resolve', { query: { workspaceId, projectId, slug } })
  }

  function projectFor(slug?: string, owner?: string) {
    if (owner) return projectById.value.get(owner)
    if (slug) return projects().items.find((p) => p.slug === slug)
    return null
  }

  function projectRedirect(to: RouteLocationNormalized, scope: PathScope, path: string, target: RegExpExecArray) {
    const selected = to.params.workspaceSlug ? projectFor(String(to.params.id)) : projectById.value.get(target[2]!)
    if (!selected) return '/404'
    const local = path.replace(projectLink, target[1] ? '/settings' : '/')
    return { path: scopedPath(scope.workspaceSlug, selected.slug, local), query: to.query, hash: to.hash }
  }

  async function destination(to: RouteLocationNormalized, scope: PathScope, doc?: DocumentLocationResponse) {
    const path = memberPath(to.path)
    let local = path
    const target = projectLink.exec(path)
    if (target && (target[1] || target[2] !== 'new')) return projectRedirect(to, scope, path, target)
    if (path === '/assistant' && typeof to.query.thread === 'string') {
      const { thread, ...query } = to.query
      const chat = thread ? '/assistant/' + encodeURIComponent(thread) : '/assistant'
      return { path: scopedPath(scope.workspaceSlug, null, chat), query, hash: to.hash }
    }
    if (documentLink.test(path)) {
      doc ??= await resolveDocument(scope, String(to.params.documentSlug))
      if (!doc) return '/404'
      scope.documentId = doc.documentId
      scope.documentSlug = doc.slug
      documents().location = doc
      local = path.replace(documentLink, '/documents/' + encodeURIComponent(doc.slug))
    }
    const canonical = scopedPath(scope.workspaceSlug, scope.projectSlug, local)
    if (canonical !== to.path) return { path: canonical, query: to.query, hash: to.hash }
    to.meta.scope = scope
    if (!current.value) {
      projects().activeId = scope.projectId
      setActiveProject(scope.projectId)
    }
    return true
  }

  function requestedScope(to: RouteLocationNormalized) {
    // A module redirect (e.g. /skills → /settings/ai/skills) can be the
    // first navigation of a fresh SSR request.
    const params = to.params.workspaceSlug ? to.params : to.redirectedFrom?.params
    const ws = params?.workspaceSlug as string | undefined
    const ps = to.params.projectSlug as string | undefined
    return { ws: ws ?? current.value?.workspaceSlug, ps }
  }

  async function resolve(to: RouteLocationNormalized) {
    const { ws, ps } = requestedScope(to)
    const doc = await legacyDocument(to)
    if (doc === null) return '/404'
    const owner = doc?.workspaceId ?? await legacyProjectWorkspace(to)
    const workspace = await workspaceFor(ws, owner)
    if (!workspace) return '/404'
    const workspaces = useWorkspacesStore(pinia)
    const workspaceId = workspace.workspaceId
    if (workspaces.activeId && workspaceId !== workspaces.activeId && !import.meta.env.SSR) {
      // Crossing tenants also replaces the live connection and query cache.
      window.location.assign(to.fullPath)
      return false
    }
    workspaces.activeId = workspaceId
    setActiveWorkspace(workspaceId)
    if (!projects().loaded) await projects().fetchList()
    const project = projectFor(ps, doc?.projectId)
    if (project === undefined) return '/404'
    return destination(to, {
      workspaceId, workspaceSlug: workspace.slug,
      projectId: project?.projectId ?? null, projectSlug: project?.slug ?? null,
      documentId: null, documentSlug: null,
    }, doc)
  }

  router.afterEach((to, _from, failure) => {
    const id = to.meta.scope?.projectId
    if (!failure && id !== undefined && projects().activeId !== id) void projects().switchProject(id)
  })
  return {
    context,
    async guard(to: RouteLocationNormalized) {
      if (independent.test(to.path) && !to.params.workspaceSlug) return true
      if (useAuthStore(pinia).needsWorkspace) return to.params.workspaceSlug ? '/404' : true
      try {
        return await resolve(to)
      } catch (error) {
        if (isApiRequestError(error) && error.status === 403) return '/403'
        if (isApiRequestError(error) && error.status === 404) return '/404'
        throw error
      }
    },
  }
}
