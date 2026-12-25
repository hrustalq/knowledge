import type { Locator, Page } from '@playwright/test'
import { WORKSPACE as workspaceId } from './editor-ai-panel'

export const projects = ['Atlas', 'Orbit'].map((name, i) => ({ projectId: 'p' + i, slug: name.toLowerCase(), name, workspaceId }))

export async function skillGrants(page: Page, actor: 'member' | 'manager' | 'admin') {
  // Supply the same roster and caller grants to hydration and subsequent reads.
  const grants = { 'workspace:admin': actor === 'admin', 'skill:manage-personal': true, 'skill:manage-workspace': actor === 'admin' }
  const workspaces = [{ workspaceId, name: 'Demo', slug: '~demo' }]
  await page.addInitScript(({ projects, grants, workspaces }) => {
    let state: unknown
    Object.defineProperty(window, '__PINIA__', { configurable: true, get: () => state, set: value => {
      value.workspaces.items = workspaces
      Object.assign(value.projects, { items: projects, activeId: null })
      value.permissions.grants = grants
      if (!grants['workspace:admin']) Object.assign(value.auth.me, {
        userId: 'demo', mode: 'session', isAdmin: false, memberships: [{ workspaceId: projects[0].workspaceId, role: 'viewer' }],
      })
      state = value
    } })
    let cache: unknown
    Object.defineProperty(window, '__QUERIES__', { configurable: true, get: () => cache, set: value => {
      for (const q of value.queries) {
        if (q.queryKey[0] === '/v1/workspaces') q.state.data = { workspaces }
        if (q.queryKey[0] === '/v1/projects') q.state.data = { projects }
        if (q.queryKey[0] === '/v1/me/permissions') q.state.data = grants
      }
      cache = value
    } })
  }, { projects, grants, workspaces })
  await page.route('**/v1/workspaces', route => route.fulfill({ json: { workspaces } }))
  await page.route('**/v1/me/permissions?*', route => route.fulfill({ json: grants }))
  await page.route('**/v1/projects?*', route => route.fulfill({ json: { projects } }))
  await page.route('**/v1/projects/p1', route => route.fulfill({ json: { permissions: {} } }))
  await page.route('**/v1/projects/p0', route => route.fulfill({ json: { permissions: { 'project:manage-skills': actor === 'manager' } } }))
}

// Exercise the same portalled listbox as a keyboard or pointer user.
export async function chooseSkillOption(page: Page, field: string | Locator, option: string | RegExp) {
  const trigger = typeof field === 'string' ? page.getByRole('combobox', { name: field, exact: true }) : field
  await trigger.click()
  await page.getByRole('listbox').getByRole('option', { name: option, exact: typeof option === 'string' }).click()
}
