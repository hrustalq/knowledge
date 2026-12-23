import { expect, test, type Page } from '@playwright/test'
import type { SkillInstallationSummary, SkillTaskRole } from '@knowledge/contracts'
import { hydrated, WORKSPACE as workspaceId } from './fixtures/editor-ai-panel'

const projects = ['Atlas', 'Orbit'].map((name, i) => ({ projectId: 'p' + i, name, workspaceId }))
const roles: SkillTaskRole[] = ['documentation', 'handoff-backend', 'handoff-frontend', 'handoff-ui']
const stamp = '2026-12-23T10:00:00.000Z'
const files = ['SKILL.md', 'assets/logo.png', 'scripts/example', 'agents/openai.yaml'].map((path, i) => ({
  path, kind: ['skill-md', 'asset', 'script', 'agent-config'][i], executable: i === 2, size: 90,
}))
const entries: SkillInstallationSummary[] = [
  { kind: 'built-in' } as const,
  { kind: 'workspace', workspaceId } as const,
  ...projects.map(({ projectId }) => ({ kind: 'project' as const, projectId, workspaceId })),
  { kind: 'personal', ownerId: 'me', workspaceId } as const,
].map((target, i) => ({
  installationId: 'id' + i, name: i === 4 ? 'private-notes' : 'release-notes', target,
  activeVersionId: 'version-' + i, activatedAt: i ? stamp : null, enabled: true,
  activeDigest: String(i).repeat(64), taskRoles: i === 2 ? roles : [roles[0]!],
}))

async function library(page: Page, actor: 'member' | 'manager' | 'admin' = 'member') {
  // Supply the same roster and caller grants to hydration and subsequent reads.
  const grants = { 'workspace:admin': actor === 'admin' }
  await page.addInitScript(({ projects, grants }) => {
    let state: unknown
    Object.defineProperty(window, '__PINIA__', { configurable: true, get: () => state, set: value => {
      Object.assign(value.projects, { items: projects, activeId: projects[0].projectId })
      value.permissions.grants = grants
      if (!grants['workspace:admin']) Object.assign(value.auth.me, {
        mode: 'session', isAdmin: false, memberships: [{ workspaceId: projects[0].workspaceId, role: 'viewer' }],
      })
      state = value
    } })
    let cache: unknown
    Object.defineProperty(window, '__QUERIES__', { configurable: true, get: () => cache, set: value => {
      for (const q of value.queries) {
        if (q.queryKey[0] === '/v1/projects') q.state.data = { projects }
        if (q.queryKey[0] === '/v1/me/permissions') q.state.data = grants
      }
      cache = value
    } })
  }, { projects, grants })
  await page.route('**/v1/me/permissions?*', route => route.fulfill({ json: grants }))
  await page.route('**/v1/projects?*', route => route.fulfill({ json: { projects } }))
  await page.route('**/v1/projects/p0', route => route.fulfill({ json: { permissions: { 'project:manage-skills': actor === 'manager' } } }))
  const requests: URL[] = []
  const state = { status: 200, requests }
  await page.route('**/v1/skills/**', route => {
    const url = new URL(route.request().url())
    requests.push(url)
    expect(route.request().method()).toBe('GET')
    expect(url.searchParams.get('view')).not.toBe('management')
    expect(url.searchParams.get('workspaceId')).toBe(workspaceId)
    if (state.status !== 200) return route.fulfill({ status: state.status, json: {} })
    const project = url.searchParams.get('projectId')
    const role = url.searchParams.get('taskRole')
    const visible = entries.filter(e =>
      (e.target.kind !== 'personal' || actor === 'member') &&
      (!project || e.target.kind !== 'project' || e.target.projectId === project) &&
      (!role || e.taskRoles.some(r => r === role)))
    const [id, , index] = url.pathname.split('/installations/')[1]?.split('/') ?? []
    if (!id) {
      const offset = Number(url.searchParams.get('offset'))
      return route.fulfill({ json: { installations: visible.slice(offset, offset + 2),
        nextOffset: visible.length > offset + 2 ? offset + 2 : undefined } })
    }
    const entry = visible.find(e => e.installationId === id)
    if (!entry) return route.fulfill({ status: 404, json: {} })
    if (index === undefined) {
      expect(url.searchParams.get('expand')).toBe('files')
      return route.fulfill({ json: {
        ...entry, files, license: 'MIT', compatibility: 'Git', declaresTools: true,
        provenance: id === 'id0' ? { source: 'bundled' } : { source: 'github', locator: 'org/repo', revision: 'abc' },
      } })
    }
    expect(url.searchParams.get('activeVersionId')).toBe(entry.activeVersionId)
    expect(url.searchParams.get('activatedAt')).toBe(entry.activatedAt)
    return route.fulfill({ json: { file: files[+index], truncated: index === '0',
      text: index === '1' ? null : '&lt;img src=&quot;https://example.invalid/pixel&quot;&gt; ![x](https://example.invalid/image)' } })
  })
  return state
}

test.beforeEach(async ({ baseURL, context }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }])
})

test('member opens same-name packages by keyboard and previews only requested files as text', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 1050 })
  const { requests } = await library(page)
  const external: string[] = []
  await page.route('https://example.invalid/**', r => { external.push(r.request().url()); return r.abort() })
  await page.goto('/skills')
  await hydrated(page)
  await expect(page.getByRole('link', { name: 'Skill library', exact: true }).first()).toBeVisible()
  await expect(page.getByRole('link', { name: /Manage manual/ })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /release-notes/ })).toHaveCount(4)
  await expect(page.getByRole('button', { name: /release-notes.*Atlas/ }))
    .toContainText('Documentation · Backend handoff · Frontend handoff · UI handoff')
  await expect(page.getByRole('button', { name: /private-notes.*Personal/ })).toBeVisible()
  const button = page.getByRole('button', { name: /release-notes.*Workspace/ })
  await button.focus()
  await button.press('Enter')
  await expect(page.getByText('org/repo')).toBeVisible()
  await expect(page.getByText('MIT')).toBeVisible()
  await expect(page.getByText(/Contains scripts/)).toBeVisible()
  expect(requests.some(u => u.pathname.includes('/files/'))).toBe(false)
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: 'SKILL.md' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.locator('pre')).toContainText('<img src=')
  await expect(page.getByText(/Only the beginning/)).toBeVisible()
  await page.getByRole('button', { name: 'assets/logo.png' }).click()
  await expect(page.getByText(/no text preview/)).toBeVisible()
  expect(external).toEqual([])
  await page.getByRole('button', { name: /release-notes.*Built-in/ }).click()
  await expect(page.getByText('Included with Knowledge')).toBeVisible()
  await page.getByRole('button', { name: 'SKILL.md' }).click()
  await expect(page.locator('pre')).toBeVisible()
  await page.getByRole('combobox', { name: 'Scope' }).selectOption('personal')
  await expect(page.locator('pre')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /release-notes/ })).toHaveCount(0)
})

test('project manager combines project and purpose and sees all labels once in Russian', async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'ru', url: baseURL! }])
  await page.setViewportSize({ width: 390, height: 844 })
  const { requests } = await library(page, 'manager')
  await page.goto('/skills')
  await hydrated(page)
  await expect(page.getByRole('button', { name: /release-notes/ })).toHaveCount(4)
  await expect(page.getByText('private-notes')).toHaveCount(0)
  const project = page.getByRole('combobox', { name: 'Проект' })
  await project.selectOption('p0')
  await page.getByRole('combobox', { name: 'Назначение' }).selectOption('handoff-ui')
  const row = page.getByRole('button', { name: /release-notes/ })
  await expect(row).toHaveCount(1)
  await expect(row).toContainText('Документация · Передача в бэкенд · Передача во фронтенд · Передача в UI')
  await expect(row).toContainText('Atlas')
  await row.click()
  await expect(page.getByText('org/repo')).toBeVisible()
  expect(requests.at(-1)?.searchParams.get('projectId')).toBe('p0')
  expect(requests.at(-1)?.searchParams.get('taskRole')).toBe('handoff-ui')
  await page.getByRole('button', { name: 'SKILL.md' }).click()
  await expect(page.locator('pre')).toContainText('<img src=')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
  await project.selectOption('p1')
  await expect(page.getByText('Нет доступных навыков')).toBeVisible()
  await expect(page.getByText('org/repo')).toHaveCount(0)
  await page.getByRole('combobox', { name: 'Назначение' }).selectOption('')
  await expect(page.getByRole('button', { name: /release-notes.*Orbit/ })).toBeVisible()
  await expect(page.getByRole('button', { name: /release-notes.*Atlas/ })).toHaveCount(0)
})

test('admin can reach existing management and loses all content when the session expires', async ({ page }) => {
  const state = await library(page, 'admin')
  state.status = 500
  await page.goto('/skills')
  await hydrated(page)
  await expect(page.getByText('Could not load skill data')).toBeVisible()
  state.status = 200
  await page.getByRole('button', { name: 'Retry' }).click()
  await expect(page.getByRole('link', { name: /Manage manual/ })).toHaveAttribute('href', '/settings/ai/skills')
  await page.getByRole('button', { name: /release-notes.*Atlas/ }).click()
  await page.getByRole('button', { name: 'SKILL.md' }).click()
  await expect(page.locator('pre')).toBeVisible()
  state.status = 401
  await page.getByRole('button', { name: 'assets/logo.png' }).click()
  await expect(page.getByText(/Access or the active version/)).toBeVisible()
  await expect(page.getByText('release-notes')).toHaveCount(0)
  await expect(page.getByText('org/repo')).toHaveCount(0)
  await expect(page.locator('pre')).toHaveCount(0)
})
