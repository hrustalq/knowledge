import { expect, test, type Page } from '@playwright/test'
import type { SkillInstallationSummary, SkillTaskRole } from '@knowledge/contracts'
import { hydrated, WORKSPACE as workspaceId } from './fixtures/editor-ai-panel'

import { chooseSkillOption, projects, skillGrants } from './fixtures/skill-library'

const roles: SkillTaskRole[] = ['documentation', 'handoff-backend', 'handoff-frontend', 'handoff-ui']
const stamp = '2026-12-23T10:00:00.000Z'
const files = ['SKILL.md', 'assets/logo.png', 'scripts/example', 'agents/openai.yaml', 'assets/icons/menu.svg'].map((path, i) => ({
  path, kind: ['skill-md', 'asset', 'script', 'agent-config', 'asset'][i], executable: i === 2, size: 90,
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
  await skillGrants(page, actor)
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
      text: index === '1' ? null : '# Release notes\n\n&lt;img src=&quot;https://example.invalid/pixel&quot;&gt; ![x](https://example.invalid/image)' } })
  })
  return state
}

test.beforeEach(async ({ baseURL, context }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }])
})

test('member opens same-name packages by keyboard and previews only requested files as text', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 1050 })
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  const { requests } = await library(page)
  const external: string[] = []
  await page.route('https://example.invalid/**', r => { external.push(r.request().url()); return r.abort() })
  await page.goto('/skills')
  await hydrated(page)
  await expect(page).toHaveURL(/\/settings\/ai\/skills\?tab=library$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Skills' })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Skill library' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('link', { name: 'Skill library', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Workspace script settings' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /release-notes/ })).toHaveCount(4)
  await expect(page.getByRole('button', { name: /release-notes.*Atlas/ }))
    .toContainText('Documentation · Backend handoff · Frontend handoff · UI handoff')
  await expect(page.getByRole('button', { name: /private-notes.*Personal/ })).toBeVisible()
  const button = page.getByRole('button', { name: /release-notes.*Workspace/ })
  await button.focus()
  await button.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'release-notes' })
  await expect(dialog).toBeVisible()
  await expect.poll(() => dialog.evaluate(el => [el.clientWidth, el.clientHeight])).toEqual([1360, 1050])
  await expect(page.getByText('org/repo')).toBeVisible()
  await expect(page.getByText('MIT')).toBeVisible()
  await expect(page.getByText(/Contains scripts/)).toBeVisible()
  expect(requests.some(u => u.pathname.includes('/files/'))).toBe(false)
  await dialog.getByRole('button', { name: 'Close' }).focus()
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: 'SKILL.md' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.locator('pre')).toContainText('<img src=')
  await expect(page.getByText(/Only the beginning/)).toBeVisible()
  await dialog.getByRole('button', { name: 'Copy', exact: true }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(
    '# Release notes\n\n<img src="https://example.invalid/pixel"> ![x](https://example.invalid/image)')
  const assets = dialog.getByRole('button', { name: 'assets', exact: true })
  await assets.press('ArrowLeft')
  await expect(assets).toHaveAttribute('aria-expanded', 'false')
  await expect(dialog.getByRole('button', { name: 'assets/icons/menu.svg' })).toBeHidden()
  await assets.press('ArrowRight')
  await assets.press('ArrowRight')
  await expect(dialog.getByRole('button', { name: 'icons', exact: true })).toBeFocused()
  await dialog.getByRole('button', { name: 'assets/icons/menu.svg' }).click()
  await expect(dialog.locator('pre')).toHaveAttribute('aria-label', 'assets/icons/menu.svg')
  await dialog.getByRole('button', { name: 'Wrap lines' }).click()
  await expect(dialog.getByRole('button', { name: 'Wrap lines' })).toHaveAttribute('aria-pressed', 'false')
  await dialog.getByRole('button', { name: 'Overview' }).click()
  await expect(dialog.getByText('MIT')).toBeVisible()
  await page.getByRole('button', { name: 'assets/logo.png' }).click()
  await expect(page.getByText(/no text preview/)).toBeVisible()
  expect(external).toEqual([])
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(button).toBeFocused()
  await page.getByRole('button', { name: /release-notes.*Built-in/ }).click()
  await expect(page.getByText('Included with Knowledge')).toBeVisible()
  await page.getByRole('button', { name: 'SKILL.md' }).click()
  await expect(page.locator('pre')).toBeVisible()
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click()
  await chooseSkillOption(page, 'Scope', 'Personal')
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
  await chooseSkillOption(page, project, 'Atlas')
  await chooseSkillOption(page, 'Назначение', 'Передача в UI')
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
  await page.getByRole('button', { name: 'Файлы пакета' }).click()
  await expect(page.getByRole('button', { name: 'SKILL.md' })).toBeFocused()
  await page.keyboard.press('Escape')
  await chooseSkillOption(page, project, 'Orbit')
  await expect(page.getByText('Нет доступных навыков')).toBeVisible()
  await expect(page.getByText('org/repo')).toHaveCount(0)
  await chooseSkillOption(page, 'Назначение', 'Все')
  await expect(page.getByRole('button', { name: /release-notes.*Orbit/ })).toBeVisible()
  await expect(page.getByRole('button', { name: /release-notes.*Atlas/ })).toHaveCount(0)
})

test('admin can reach existing management and loses all content when the session expires', async ({ page }) => {
  const state = await library(page, 'admin')
  await page.route('**/v1/ai/skills?*', route => route.fulfill({ json: { skills: [] } }))
  state.status = 500
  await page.goto('/skills')
  await hydrated(page)
  await expect(page.getByText('Could not load skill data')).toBeVisible()
  state.status = 200
  await page.getByRole('button', { name: 'Retry' }).click()
  await expect(page.getByRole('button', { name: 'Workspace script settings' })).toBeVisible()
  await page.getByRole('tab', { name: 'Instructions' }).click()
  await expect(page).toHaveURL(/\/settings\/ai\/skills$/)
  await page.getByRole('button', { name: 'New skill', exact: true }).click()
  await expect(page.getByPlaceholder('release notes, draft changelog')).toBeVisible()
  await expect(page.getByText(/In conversation, the assistant checks your intent/)).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByRole('tab', { name: 'Skill library' }).click()
  await page.getByRole('button', { name: /release-notes.*Atlas/ }).click()
  await page.getByRole('button', { name: 'SKILL.md' }).click()
  await expect(page.locator('pre')).toBeVisible()
  const fileMenu = page.getByRole('button', { name: 'Package files' })
  if (await fileMenu.isVisible()) await fileMenu.click()
  state.status = 401
  await page.getByRole('button', { name: 'assets/logo.png' }).click()
  await expect(page.getByText(/Access or the active version/)).toBeVisible()
  await expect(page.getByText('release-notes')).toHaveCount(0)
  await expect(page.getByText('org/repo')).toHaveCount(0)
  await expect(page.locator('pre')).toHaveCount(0)
})
