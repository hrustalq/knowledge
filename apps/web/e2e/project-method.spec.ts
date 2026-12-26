import { expect, test, type Page } from '@playwright/test'
import { hydrated } from './fixtures/editor-ai-panel'

const workspaceId = '962e7f2c-0dfc-49cc-998e-e4d7ed696132'
const custom = 'b1d94408-8d1f-42c6-9283-8da73d826b4f'
const project = { workspaceId, projectId: '668396b5-2fa4-4ab9-a4e3-4ef97bd92af5', name: 'Manuals', slug: 'manuals' }
const previous = { workspaceId, projectId: 'old', name: 'Archive', slug: 'archive' }
const setup = '/acme/projects/new/methodology'

async function mockWorkspace(page: Page) {
  const state = {
    roster: 'ready', loseResponse: false, changedOnSubmit: false, permitted: true, version: 1, removed: false,
    writes: [] as { path: string; body: unknown }[],
  }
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
      if (state.changedOnSubmit && path === 'projects/scaffold') {
        state.changedOnSubmit = false
        state.version++
        return route.fulfill({ status: 409, json: {
          path: '/v1/projects/scaffold', requestId: 'test', timestamp: '', statusCode: 409,
          code: 'CONFLICT', message: 'Changed', details: { reason: 'blueprint-changed' },
        } })
      }
      if (state.loseResponse) return route.abort('connectionreset')
      return route.fulfill({ json: { project } })
    }
    if (path === 'projects' && state.writes.length && state.roster === 'failed') return route.fulfill({ status: 503 })
    const blueprints = [
      ['discovery', 'Discovery', 'Decision summary', 'Сводные решения'],
      ['construction', 'Construction', 'Architecture', 'Архитектура'],
      [custom, 'Acme', state.version === 1 ? 'Pilot' : 'Revised pilot', 'Пилот'],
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
      projects: { projects: state.writes.length && state.roster === 'ready' ? [previous, project] : [previous] },
      'imports/old-job': { import: { importId: 'old-job', projectId: previous.projectId, status: 'running', category: 'other', sourceFilename: 'archive.pdf' } },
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
      expect(state.writes).toEqual([{ path: 'projects/scaffold', body: {
        workspaceId, name: 'Manuals', locale, blueprintKey: custom,
        reviewedBlueprint: {
          name: { en: 'Acme' },
          tree: [{ title: { en: 'Pilot', ru: 'Пилот' }, children: [{ title: { en: 'A'.repeat(90) } }] }],
        },
      } }])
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

test('a blueprint edit during submission requires a new preview and explicit confirmation', async ({ page }) => {
  const state = await mockWorkspace(page)
  await page.goto(setup)
  await page.getByRole('combobox').selectOption(custom)
  await page.getByLabel('Project name').fill('Manuals')
  const create = page.getByRole('main').getByRole('button', { name: /Create project/ })
  state.changedOnSubmit = true
  await create.press('Enter')
  const alert = page.getByRole('main').getByRole('alert')
  await expect(alert).toContainText('Review the current options')
  await expect(alert).toBeFocused()
  await expect(create).toHaveCount(0)
  await alert.getByRole('button', { name: 'Retry' }).press('Enter')
  await expect(page.getByText('Revised pilot', { exact: true })).toBeVisible()
  await expect(page.getByLabel('Project name')).toHaveValue('Manuals')
  expect(state.writes).toHaveLength(1)
  await create.press('Enter')
  await expect(page).toHaveURL('/acme/manuals')
  expect(state.writes).toHaveLength(2)
  expect(state.writes[1]?.body).toMatchObject({
    blueprintKey: custom, reviewedBlueprint: { tree: [{ title: { en: 'Revised pilot' } }] },
  })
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

async function confirmProject(page: Page, key: string, state: Awaited<ReturnType<typeof mockWorkspace>>) {
  const main = page.getByRole('main')
  await main.getByRole('combobox').selectOption(key)
  await main.getByLabel(/Project name|Название проекта/).fill('Manuals')
  expect(state.writes).toEqual([])
  await main.getByRole('button', { name: /Create project|Создать проект/ }).press('Enter')
}

const plainCreation = [{ path: 'projects', body: { workspaceId, name: 'Manuals', description: null } }]

test('Blank creates only the empty project and opens its overview', async ({ page }) => {
  const state = await mockWorkspace(page)
  await page.goto(setup)
  await confirmProject(page, 'blank', state)
  await expect(page).toHaveURL('/acme/manuals')
  expect(state.writes).toEqual(plainCreation)
})

test('Freeform opens a clean editor and autosaves without replacing another project’s draft', async ({ page }) => {
  const state = await mockWorkspace(page)
  await page.goto(setup)
  const key = `kn:unstaged:v1:${workspaceId}:new`
  const draft = JSON.stringify({
    v: 1, projectId: previous.projectId, title: 'Archive draft', body: 'Private notes',
    parentId: '', category: 'other', tags: '', relations: [], documentId: null, baseRevisionId: null, savedAt: Date.now(),
  })
  await page.evaluate(({ key, draft }) => localStorage.setItem(key, draft), { key, draft })
  await confirmProject(page, 'freeform', state)
  await expect(page).toHaveURL('/acme/manuals/create')
  const title = page.getByRole('textbox', { name: 'Page title' })
  await expect(title).toHaveValue('')
  await expect(page.locator('.ProseMirror').first()).toBeEmpty()
  await expect(page.getByText(/You were writing another new page/)).toHaveCount(0)
  await title.fill('Manuals draft')
  await expect.poll(() => page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? 'null'), `${key}@${project.projectId}`))
    .toMatchObject({ title: 'Manuals draft', projectId: project.projectId, body: '' })
  expect(await page.evaluate(key => localStorage.getItem(key), key)).toBe(draft)
  await page.goto('/acme/manuals/documents')
  await hydrated(page)
  await page.locator('a[href="/acme/manuals/create"]:visible').first().click()
  await expect(title).toHaveValue('Manuals draft')
  await page.goto('/acme/archive/documents')
  await hydrated(page)
  await page.locator('a[href="/acme/archive/create"]:visible').first().click()
  await expect(title).toHaveValue('Archive draft')
  await expect(page.locator('.ProseMirror').first()).toContainText('Private notes')
  expect(state.writes).toEqual(plainCreation)
})

test('Import opens file selection for the new project and leaves normal resume intact', async ({ page }) => {
  const state = await mockWorkspace(page)
  await page.goto(setup)
  await page.evaluate(() => sessionStorage.setItem('kn_import_active', 'old-job'))
  let resumes = 0
  page.on('request', req => { if (req.url().endsWith('/imports/old-job')) resumes++ })
  await confirmProject(page, 'import', state)
  await expect(page).toHaveURL(`/acme/manuals/import?project=${project.projectId}`)
  const chooser = page.getByRole('region', { name: 'Choose a file and destination' })
  await expect(chooser.getByRole('combobox', { name: 'Project' })).toHaveValue('Manuals')
  await page.reload()
  await expect(chooser.getByRole('combobox', { name: 'Project' })).toHaveValue('Manuals')
  expect(resumes).toBe(0)
  await page.goto('/acme/archive/import')
  const parsing = page.getByRole('region', { name: 'Parsing' })
  await expect(parsing).toContainText('archive.pdf')
  const back = page.getByRole('button', { name: /Back to projects/ })
  if (await back.isVisible()) await back.click()
  await page.getByRole('button', { name: /Manuals/ }).click()
  await expect(page).toHaveURL('/acme/manuals/import')
  await expect(chooser.getByRole('combobox', { name: 'Project' })).toHaveValue('Manuals')
  await expect(parsing).toHaveCount(0)
  await page.goBack()
  await expect(parsing).toContainText('archive.pdf')
  expect(state.writes).toEqual(plainCreation)
})

for (const locale of ['en', 'ru']) {
  test(`retry after creation only reopens the project in ${locale}`, async ({ page, baseURL }) => {
    await page.context().addCookies([{ name: 'kn_lang', value: locale, url: baseURL! }])
    await page.setViewportSize({ width: 360, height: 760 })
    const state = await mockWorkspace(page)
    await page.goto(setup)
    state.roster = 'failed'
    await confirmProject(page, 'discovery', state)
    const main = page.getByRole('main')
    const alert = main.getByRole('alert')
    await expect(alert).toContainText(locale === 'en' ? 'was created' : 'создан')
    await expect(alert).toBeFocused()
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(main.getByRole('combobox')).toHaveCount(0)
    await expect(main.getByRole('button', { name: /Create project|Создать проект/ })).toHaveCount(0)
    expect(await main.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    state.roster = 'stale'
    await page.keyboard.press('Tab')
    await expect(main.getByRole('button', { name: /Retry|Повторить/ })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(alert).toBeFocused()
    await expect(page).toHaveURL(setup)
    state.roster = 'ready'
    await page.keyboard.press('Tab')
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL('/acme/manuals')
    expect(state.writes.map(write => write.path)).toEqual(['projects/scaffold'])
  })

  test(`a lost create response offers to check projects without resubmitting in ${locale}`, async ({ page, baseURL }) => {
    await page.context().addCookies([{ name: 'kn_lang', value: locale, url: baseURL! }])
    await page.setViewportSize({ width: 360, height: 760 })
    const state = await mockWorkspace(page)
    await page.goto(setup)
    state.loseResponse = true
    await confirmProject(page, 'freeform', state)
    const main = page.getByRole('main')
    await expect(main.getByRole('alert')).toContainText(locale === 'en' ? 'couldn’t confirm' : 'Не удалось подтвердить')
    await expect(main.getByRole('alert')).toBeFocused()
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(main.getByRole('button', { name: /Retry|Повторить|Create project|Создать проект/ })).toHaveCount(0)
    expect(await main.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await page.keyboard.press('Tab')
    await expect(main.getByRole('link', { name: /Check projects|Проверить список проектов/ })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL('/acme/settings/projects')
    await expect(main.getByRole('link', { name: 'Manuals' }).first()).toBeVisible()
    expect(state.writes).toEqual(plainCreation)
  })
}

test('Retry recovers after the router and preview could not load permissions', async ({ page }) => {
  const state = await mockWorkspace(page)
  let offline = true
  await page.route('**/v1/me/permissions**', route => offline ? route.fulfill({ status: 503, json: {} }) : route.fallback())
  await page.goto(setup)
  const main = page.getByRole('main')
  await expect(main.getByRole('alert')).toBeVisible({ timeout: 15000 })
  await expect(main.getByRole('combobox')).toHaveCount(0)
  offline = false
  await main.getByRole('button', { name: 'Retry' }).press('Enter')
  await main.getByRole('combobox').selectOption(custom)
  await expect(main.getByText('Pilot', { exact: true })).toBeVisible()
  expect(state.writes).toEqual([])
})
