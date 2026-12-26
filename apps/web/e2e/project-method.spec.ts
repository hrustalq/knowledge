import { expect, test, type Page } from '@playwright/test'
import { hydrated } from './fixtures/editor-ai-panel'

const workspaceId = '962e7f2c-0dfc-49cc-998e-e4d7ed696132'
const custom = 'b1d94408-8d1f-42c6-9283-8da73d826b4f'
const project = { workspaceId, projectId: 'manuals', name: 'Manuals', slug: 'manuals' }
const setup = '/acme/projects/new/methodology'

async function mockWorkspace(page: Page) {
  const state = { permitted: true, version: 1, removed: false, writes: [] as { path: string; body: unknown }[] }
  await page.addInitScript(() => {
    document.addEventListener('readystatechange', () => {
      document.querySelector('#app')?.replaceChildren()
      delete (window as Window & { __PINIA__?: unknown }).__PINIA__
    }, { once: true })
  })
  await page.routeWebSocket('**/v1/events/ws*', () => {})
  await page.route('**/v1/**', route => {
    const req = route.request()
    const path = new URL(req.url()).pathname.split('/v1/')[1]!
    if (path === 'auth/url-ticket') return route.fulfill({ json: { ticket: 'kt_fixture' } })
    if (req.method() !== 'GET') {
      state.writes.push({ path, body: req.postDataJSON() })
      return route.fulfill({ json: { project } })
    }
    const blueprints = [
      ['discovery', 'Discovery', 'Decision summary', 'Сводные решения'],
      ['construction', 'Construction', 'Architecture', 'Архитектура'],
      [custom, 'Acme', 'Pilot', 'Пилот'],
    ].map(([key, en, title, ru]) => ({
      key, enabled: true, builtIn: key !== custom, version: state.version, id: key === custom ? key : null,
      blueprint: { name: { en }, tree: [{ title: { en: title, ru }, children: [{ title: { en: 'A'.repeat(90) } }] }] },
    }))
    const capabilities = [
      { capabilityId: 'project-blueprints', status: 'enabled', actions: ['setup'] },
      ...['page-writing', 'file-import'].map(capabilityId => ({
        capabilityId, status: 'missing-prerequisite', reason: 'project', actions: ['create-project'],
      })),
    ]
    const replies: Record<string, unknown> = {
      me: { mode: 'session', userId: 'alex', displayName: 'Alex', emailVerified: true, memberships: [{ workspaceId, role: 'editor' }] },
      'me/permissions': { 'workspace:contribute': true, 'workspace:view': true },
      workspaces: { workspaces: [{ workspaceId, name: 'Acme', slug: 'acme' }] },
      [`workspaces/${workspaceId}/features`]: { workspaceId, disabled: [], unavailable: [], purposeAsked: true },
      [`workspaces/${workspaceId}/editing-policy`]: { publishMode: { effective: 'review' }, historyAudience: { effective: 'everyone' } },
      projects: { projects: state.writes.length ? [project] : [] },
      blueprints: { blueprints: blueprints.filter(b => !state.removed || b.key !== custom) },
      'me/personalization': { profile: {} },
      [`me/personalization/workspaces/${workspaceId}/capabilities`]: {
        workspaceId, capabilities: state.permitted ? capabilities : capabilities.map(c => ({ ...c, status: 'denied', actions: ['learn'] })),
      },
      [`me/personalization/workspaces/${workspaceId}/recommendations`]: { workspaceId, suggestions: [], blocked: [], deferred: [], rejected: [] },
      'documents/tree': { roots: [] },
      'ai/agents/runs/active': { total: 0, runs: [] },
      templates: { templates: [] },
    }
    return route.fulfill({ json: replies[path] ?? { items: [], documents: [], entries: [], unread: 0 } })
  })
  return state
}

for (const locale of ['en', 'ru']) {
  for (const width of [360, 1280]) {
    test(`compare and confirm a team blueprint by keyboard in ${locale} at ${width}`, async ({ page, baseURL }) => {
      await page.context().addCookies([{ name: 'kn_lang', value: locale, url: baseURL! }])
      await page.setViewportSize({ width, height: 760 })
      const state = await mockWorkspace(page)
      await page.goto('/acme/projects/new')
      await hydrated(page)
      const main = page.getByRole('main')
      const help = main.getByRole('link', { name: /Help me choose|Помогите выбрать/ })
      await help.press('Enter')
      await expect(page).toHaveURL(setup)
      const first = main.getByRole('radio').first()
      await first.press('Space')
      await expect(main.getByRole('status')).toContainText('Discovery')
      await expect(main.getByText(locale === 'en' ? 'Decision summary' : 'Сводные решения')).toBeVisible()
      await page.keyboard.press('ArrowDown')
      await expect(main.getByRole('status')).toContainText('Construction')
      await expect(main.getByText(locale === 'en' ? 'Architecture' : 'Архитектура', { exact: true })).toBeVisible()
      await page.keyboard.press('Tab')
      const methods = main.getByRole('combobox')
      await expect(methods).toBeFocused()
      expect(await methods.evaluate(el => el.matches(':focus-visible') && getComputedStyle(el).outlineStyle !== 'none')).toBe(true)
      await page.keyboard.press('ArrowDown')
      await expect(methods).toHaveValue(custom)
      const title = main.getByText(locale === 'en' ? 'Pilot' : 'Пилот')
      await expect(title).toBeVisible()
      if (width === 360) expect((await title.boundingBox())!.y).toBeGreaterThan((await methods.boundingBox())!.y)
      expect(await main.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
      expect(state.writes).toEqual([])
      await page.keyboard.press('Tab')
      await page.keyboard.type('Manuals')
      await page.keyboard.press('Tab')
      state.permitted = false
      await page.keyboard.press('Enter')
      await expect(main.getByRole('alert')).toContainText(locale === 'en' ? 'permission' : 'нет прав')
      await expect(methods).toHaveCount(0)
      expect(state.writes).toEqual([])
      state.permitted = true
      await main.getByRole('button', { name: /Retry|Повторить/ }).press('Enter')
      await expect(methods).toHaveValue(custom)
      await main.getByRole('button', { name: /Create project|Создать проект/ }).press('Enter')
      await expect(page).toHaveURL('/acme/manuals')
      expect(state.writes).toEqual([{ path: 'projects/scaffold', body: { workspaceId, name: 'Manuals', locale, blueprintKey: custom } }])
    })
  }
}

test('a changed blueprint needs review and removing it invalidates the preview', async ({ page }) => {
  const state = await mockWorkspace(page)
  await page.goto(setup)
  await page.getByRole('combobox').selectOption(custom)
  await page.getByLabel('Project name').fill('Manuals')
  const create = page.getByRole('main').getByRole('button', { name: /Create project/ })
  state.version++
  await create.click()
  await expect(page.getByRole('alert')).toContainText('Review the current options')
  state.removed = true
  await create.click()
  await expect(page.getByRole('alert')).toContainText('Review the current options')
  await expect(page.getByText('Pilot', { exact: true })).toHaveCount(0)
  await expect(create).toHaveCount(0)
  expect(state.writes).toEqual([])
})

test('leaving the preview or skipping Blank creates nothing', async ({ page }) => {
  const state = await mockWorkspace(page)
  await page.goto(setup)
  await page.getByRole('combobox').selectOption('discovery')
  await page.getByRole('main').getByRole('link', { name: 'New project' }).click()
  await expect(page).toHaveURL('/acme/projects/new')
  await page.goBack()
  await page.getByRole('combobox').selectOption('blank')
  await expect(page.getByText(/Confirm to create an empty project with no starter pages/)).toBeVisible()
  await page.getByRole('link', { name: 'Skip project setup' }).press('Enter')
  await expect(page).toHaveURL('/acme/documents')
  expect(state.writes).toEqual([])
})

test('leaving during the final availability check cancels creation', async ({ page }) => {
  const state = await mockWorkspace(page)
  await page.goto(setup)
  await page.getByRole('combobox').selectOption('construction')
  await page.getByLabel('Project name').fill('Manuals')
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  await page.route('**/capabilities', async route => {
    await hold
    await route.fallback()
  })
  const checking = page.waitForRequest('**/capabilities')
  await page.getByRole('main').getByRole('button', { name: /Create project/ }).click()
  await checking
  await page.getByRole('link', { name: 'Skip project setup' }).click()
  await expect(page).toHaveURL('/acme/documents')
  const finished = page.waitForResponse('**/capabilities')
  release()
  await finished
  expect(state.writes).toEqual([])
})

for (const [key, path] of [['blank', ''], ['import', '/import'], ['freeform', '/create']] as const) {
  test(`${key} waits for confirmation and opens the right destination`, async ({ page }) => {
    const state = await mockWorkspace(page)
    await page.goto(setup)
    await page.getByRole('combobox').selectOption(key)
    await page.getByLabel('Project name').fill('Manuals')
    expect(state.writes).toEqual([])
    await page.getByRole('main').getByRole('button', { name: 'Create project' }).click()
    await expect(page).toHaveURL('/acme/manuals' + path)
    expect(state.writes).toEqual([{ path: 'projects', body: { workspaceId, name: 'Manuals', description: null } }])
  })
}
