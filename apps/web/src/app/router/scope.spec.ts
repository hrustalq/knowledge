import { describe, expect, it, vi } from 'vitest'
import { createPinia } from 'pinia'
import { createRouter, installAuthGuard } from './index'
import { useAuthStore } from '@/stores/auth'
import { useWorkspacesStore } from '@/stores/workspaces'
import { useProjectsStore } from '@/stores/projects'
import { useFeaturesStore } from '@/stores/features'
import { readFileSync } from 'node:fs'
import { memberPath, viewPath, projectReserved, scopedPath, workspaceReserved } from '@/shared/route-scope'

const get = vi.hoisted(() => vi.fn())
vi.mock('@/shared/api/queries', async (original) => ({
  ...(await original<typeof import('@/shared/api/queries')>()), api: { get },
}))

const id = '33333333-3333-4333-8333-333333333333'
function fixture() {
  const pinia = createPinia()
  const router = createRouter()
  // Only test routing here. Components run under Playwright.
  for (const record of router.getRoutes()) if (record.components) record.components.default = {}
  useAuthStore(pinia).$patch({ loaded: true, me: { mode: 'dev' } })
  useFeaturesStore(pinia).loaded = true
  useWorkspacesStore(pinia).$patch({ loaded: true, items: [
    { workspaceId: 'first', slug: 'first' }, { workspaceId: 'ws', slug: 'team' },
  ] })
  const projects = useProjectsStore(pinia)
  projects.$patch({ loaded: true, items: [
    { projectId: 'a', slug: 'alpha' }, { projectId: 'b', slug: 'beta' },
  ] })
  const scope = installAuthGuard(router, pinia)
  return { router, scope, projects }
}

describe('member paths', () => {
  it('resolves the full path before navigation and keeps UUIDs in API calls only', async () => {
    const { router, scope, projects } = fixture()
    get.mockResolvedValueOnce({ workspaceId: 'ws', projectId: 'b', documentId: id, slug: 'install' })
    const path = '/team/beta/documents/install'
    await router.push(path + '?revision=r#intro')
    expect(get).toHaveBeenCalledWith('/v1/documents/resolve', { query: { workspaceId: 'ws', projectId: 'b', slug: 'install' } })
    expect(scope).toMatchObject({ workspaceId: 'ws', projectId: 'b', documentId: id, documentSlug: 'install' })
    expect(projects.activeId).toBe('b')
    expect(router.resolve('/documents/' + id + '/edit').href).toBe(path + '/edit')
    expect(router.resolve('/login').href).toBe('/login')
    await router.push('/settings/projects/a/site')
    expect(router.currentRoute.value.path).toBe('/team/alpha/settings/site')
    expect(scope.projectId).toBe('a')
    expect(scope.documentId).toBeNull()
    await router.push('/projects/a')
    expect(router.currentRoute.value.path).toBe('/team/alpha')
    expect(projects.activeId).toBe('a')
    await router.push('/documents')
    expect(router.currentRoute.value.path).toBe('/team/alpha/documents')
  })

  it('keeps the workspace board distinct from a project named board and its task links', async () => {
    const { router, scope, projects } = fixture()
    projects.$patch({ items: [{ projectId: 'a', slug: 'board' }] })
    await router.push('/team/board/board?task=12')
    expect(scope.projectId).toBe('a')
    expect(router.resolve('/projects/board').href).toBe('/team/projects/board')
    await router.push('/projects/board')
    expect(scope.projectId).toBeNull()
    expect(router.currentRoute.value.path).toBe('/team/projects/board')
    await router.push('/team/board')
    expect(scope.projectId).toBe('a')
  })

  it('scopes a module link before running a draft leave guard', async () => {
    const { router } = fixture()
    await router.push('/team/settings/ai/config')
    const leave = vi.fn(() => true)
    router.currentRoute.value.matched.at(-1)!.leaveGuards.add(leave)
    await router.push({ path: '/documents', query: { view: 'list' }, hash: '#here' })
    expect(leave).toHaveBeenCalledTimes(1)
    expect(router.currentRoute.value.fullPath).toBe('/team/documents?view=list#here')
  })

  it('resolves UUID bookmarks across scopes and preserves editor suffix, query and fragment', async () => {
    const { router } = fixture()
    get.mockResolvedValueOnce({ workspaceId: 'ws', projectId: 'b', documentId: id, slug: 'start' })
    await router.push('/documents/' + id + '/edit?branch=mine#intro')
    expect(router.currentRoute.value.fullPath).toBe('/team/beta/documents/start/edit?branch=mine#intro')
  })

  it('finds the owner of a legacy project bookmark before choosing a workspace', async () => {
    const { router, projects } = fixture()
    projects.$patch({ items: [] })
    get.mockImplementationOnce(async () => {
      projects.$patch({ items: [{ projectId: id, slug: 'beta' }] })
      return { workspaceId: 'ws' }
    })
    await router.push('/projects/' + id)
    expect(router.currentRoute.value.path).toBe('/team/beta')
  })

  it('keeps workspace routes independent of a prior project and upgrades chat bookmarks', async () => {
    const { router, scope, projects } = fixture()
    await router.push('/team/beta')
    expect(router.resolve('/assistant').href).toBe('/team/assistant')
    expect(router.resolve('/settings').href).toBe('/team/settings')
    await router.push('/assistant?thread=' + id + '&message=m#here')
    expect(router.currentRoute.value.fullPath).toBe('/team/assistant/' + id + '?message=m#here')
    expect(scope.projectId).toBeNull()
    expect(projects.activeId).toBeNull()
    await router.push('/team/settings')
    expect(scope.projectSlug).toBeNull()
    await router.push('/team')
    expect(router.currentRoute.value.path).toBe('/team')
    expect(scope.projectId).toBeNull()
    await router.push('/team/assistant')
    expect(router.currentRoute.value.params.threadId).toBe('')
    expect(router.resolve('/team/beta/assistant').matched[0]?.path).toBe('/:pathMatch(.*)*')
  })

  it('reserves every static route and alias in the slug migration', () => {
    const sql = readFileSync(new URL('../../../../api/prisma/migrations/20271225140000_member_url_slugs/migration.sql', import.meta.url), 'utf8')
    const lists = Array.from(sql.matchAll(/base IN \(([^)]+)\)/g), match => match[1]!.match(/[a-z0-9-]+/g)!)
    expect(new Set(lists[0])).toEqual(projectReserved)
    expect(new Set(lists.flat())).toEqual(workspaceReserved)
    for (const { path } of createRouter().getRoutes()) {
      const [, root, section] = path.split('/')
      if (root && !root.startsWith(':')) expect(workspaceReserved.has(root), path).toBe(true)
      if (root === ':workspaceSlug' && section && !section.startsWith(':')) expect(projectReserved.has(section), path).toBe(true)
    }
  })

  it('opens project settings and never falls back from an invalid slug', async () => {
    const { router } = fixture()
    await router.push('/team/beta/settings')
    expect(router.currentRoute.value.path).toBe('/team/beta/settings')
    await router.push('/team/skills')
    expect(router.currentRoute.value.path).toBe('/team/settings/ai/skills')
    for (const bad of ['/absent/beta/documents', '/team/absent/documents']) {
      await router.push(bad)
      expect(router.currentRoute.value.path).toBe('/404')
    }
  })

  it('encodes Unicode once and retains queries when changing workspaces at home', () => {
    const path = scopedPath('тест', 'api', '/?tab=top#intro')
    expect(path).toBe('/' + encodeURIComponent('тест') + '/api?tab=top#intro')
    expect(memberPath(path)).toBe('/?tab=top#intro')
  })
})

describe('member view paths', () => {
  const router = createRouter()
  it.each([
    ['/team/settings', '/settings/projects'],
    ['/team/settings/projects', '/settings/projects'],
    ['/team/beta/settings', '/settings/projects/beta'],
    ['/team/beta/settings/policies', '/settings/projects/beta/policies'],
    ['/team/beta/settings/site', '/settings/projects/beta/site'],
    ['/team/beta/documents/install/edit', '/documents/install/edit'],
    ['/team/beta/documents', '/documents'],
    ['/team/assistant', '/assistant'],
    ['/team/assistant/abc?message=123', '/assistant'],
    ['/team/settings/ai/agents', '/settings/ai/agents'],
  ])('maps %s to %s for the navigation hierarchy', (url, path) => {
    expect(viewPath(router.resolve(url))).toBe(path)
  })
})
