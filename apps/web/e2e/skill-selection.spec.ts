import { expect, test, type Page } from '@playwright/test'
import { hydrated, WORKSPACE as workspaceId } from './fixtures/editor-ai-panel'
import { skillGrants } from './fixtures/skill-library'

const threadId = crypto.randomUUID()
const legacy = crypto.randomUUID()
const shared = {
  installationId: crypto.randomUUID(), name: 'Release notes', target: { kind: 'workspace', workspaceId },
  activeVersionId: crypto.randomUUID(), activatedAt: '2026-12-23T12:00:00.000Z', activeDigest: 'a'.repeat(64),
  enabled: true, taskRoles: ['documentation', 'handoff-ui'],
}
const personal = { ...shared, installationId: crypto.randomUUID(), activeVersionId: crypto.randomUUID(),
  target: { kind: 'personal', workspaceId, ownerId: 'demo' } }
const agents = ['Writer', 'Editor'].map(name => ({
  key: name.toLowerCase(), name, enabled: true, instructions: 'Help', description: '', skillIds: [legacy],
  tools: [], missing: [], overridden: [], model: 'example', purpose: 'chat', scheduleKind: 'interval',
}))

async function setup(page: Page, locale = 'en') {
  await page.context().addCookies([{ name: 'kn_lang', value: locale, url: test.info().project.use.baseURL! }])
  await skillGrants(page, 'admin')
  const scripts: string[] = []
  page.on('request', request => {
    if (request.url().includes('/scripts/') || request.postData()?.includes('skillScript')) scripts.push(request.url())
  })
  return scripts
}

for (const [locale, width] of [['en', 1280], ['ru', 375]] as const) {
  test('pin one multi-role installation to two agents ' + locale, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 })
    const scripts = await setup(page, locale)
    const writes: object[] = []
    await page.route('**/v1/ai/agents?*', route => route.fulfill({ json: { agents } }))
    await page.route('**/v1/skills/agent-pins?*', route => route.fulfill({ json: { installations: [shared] } }))
    await page.route('**/v1/ai/agents/*', route => {
      if (route.request().method() !== 'PATCH') return route.fallback()
      writes.push(route.request().postDataJSON())
      return route.fulfill({ json: { agent: agents[0] } })
    })
    await page.goto('/settings/ai/agents')
    await hydrated(page)
    for (const agent of agents) {
      await page.getByRole('button', { name: new RegExp(agent.name) }).first().click()
      const dialog = page.getByRole('dialog')
      const row = dialog.getByRole('checkbox', { name: /Release notes/ })
      await row.press('Space')
      await expect(row).toBeChecked()
      await expect(dialog).toContainText(shared.activeVersionId.slice(0, 8))
      await expect(dialog).not.toContainText(personal.activeVersionId.slice(0, 8))
      expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
      await dialog.getByRole('button', { name: /^(Save|Сохранить)$/ }).click()
      await expect(dialog).toBeHidden()
    }
    expect(writes).toEqual(agents.map(() => ({ workspaceId, skillIds: [legacy, shared.installationId] })))
    expect(scripts).toEqual([])
  })

  test('private package follows the agent, rejects a mismatch and rechecks before sending ' + locale, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 })
    const scripts = await setup(page, locale)
    const state = await openChat(page)
    const input = page.locator('#chat-input')
    await input.fill('/skill Release')
    const row = page.getByRole('option').filter({ hasText: personal.activeVersionId.slice(0, 8) })
    await expect(row).toContainText(/UI|интерфейс/i)
    await row.click()
    for (const agent of agents) {
      await input.fill('#' + agent.name)
      await page.getByRole('option', { name: agent.name }).click()
    }
    const purpose = page.locator('select').filter({ has: page.locator('option[value="handoff-ui"]') })
    await purpose.selectOption('handoff-backend')
    await input.fill('Write a brief')
    await input.press('Enter')
    await expect(input).toHaveValue('Write a brief')
    expect(state.turns).toEqual([])
    await purpose.selectOption('handoff-ui')
    const trigger = page.getByRole('button', { name: /Apply skills to|Применить навыки/ })
    await trigger.press('Enter')
    const check = page.getByRole('checkbox', { name: new RegExp(shared.activeVersionId.slice(0, 8)) })
    await check.press('Space')
    await expect(check).toBeChecked()
    await page.keyboard.press('Escape')
    await input.press('Enter')
    await expect.poll(() => state.turns.length).toBe(1)
    expect(state.turns[0]).toMatchObject({
      agentKey: 'editor', skillIds: [personal.installationId, shared.installationId], taskRole: 'handoff-ui',
    })
    expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(personal.installationId)
    expect(scripts).toEqual([])
  })
}

async function openChat(page: Page) {
  const thread = { workspaceId, id: threadId, title: 'Picking', documentId: null, level: null, updatedAt: new Date().toISOString() }
  const state = { turns: [] as object[], shared: false, disabled: false, delay: Promise.resolve() }
  await page.route('**/v1/assistant/threads**', route => {
    if (route.request().method() === 'POST') {
      state.turns.push(route.request().postDataJSON())
      return route.fulfill({ contentType: 'text/event-stream', body: '' })
    }
    const detail = new URL(route.request().url()).pathname.endsWith('/' + threadId)
    return route.fulfill({ json: detail ? { thread, messages: [] } : { threads: [thread], nextCursor: null } })
  })
  const userId = crypto.randomUUID()
  await page.route('**/v1/workspaces/' + workspaceId + '/members*', route => route.fulfill({ json: {
    members: [{ userId, displayName: 'Alex Taylor', email: 'alex@example.org', role: 'editor' }],
  } }))
  await page.route('**/v1/assistant/threads/' + threadId + '/shares/' + userId, route => {
    state.shared = true
    state.delay = Promise.resolve()
    return route.fulfill({ json: { thread: { ...thread, shares: [{ userId, mode: 'cowork' }] } } })
  })
  await page.route('**/v1/ai/agents/choices?*', route => route.fulfill({ json: { agents } }))
  await page.route('**/v1/assistant/skill-choices?*', async route => {
    const query = new URL(route.request().url()).searchParams
    const second = query.get('offset') === '100'
    const result = { shared: state.shared, skills: [], installations: second ? [personal] : [shared],
      nextOffset: state.shared || state.disabled || second ? undefined : 100 }
    await state.delay
    await route.fulfill({ json: result })
  })
  await page.goto('/assistant?thread=' + threadId)
  await hydrated(page)
  return state
}

test('disabling a pick keeps the draft without substituting a duplicate', async ({ page }) => {
  const scripts = await setup(page)
  const state = await openChat(page)
  const input = page.locator('#chat-input')
  await input.fill('/skill Release')
  await page.getByRole('option').filter({ hasText: personal.activeVersionId.slice(0, 8) }).click()
  await page.getByRole('combobox', { name: 'Purpose' }).selectOption('documentation')
  state.disabled = true
  await input.fill('Keep this draft')
  await input.press('Enter')
  await expect(page.getByText(/Skills changed/)).toBeVisible()
  await expect(input).toHaveValue('Keep this draft')
  expect(state.turns).toEqual([])
  expect(scripts).toEqual([])
})

test('changing project and sharing as owner discard private picks and a delayed roster', async ({ page }) => {
  const scripts = await setup(page)
  const state = await openChat(page)
  const input = page.locator('#chat-input')
  const pick = async () => {
    await input.fill('/skill Release')
    await page.getByRole('option').filter({ hasText: personal.activeVersionId.slice(0, 8) }).click()
    await page.getByRole('combobox', { name: 'Purpose' }).selectOption('documentation')
  }
  await pick()
  const changed = page.waitForRequest(req => req.url().includes('skill-choices') && req.url().includes('skillProjectId=p1'))
  await page.getByRole('button', { name: 'Orbit', exact: true }).click()
  await changed
  await expect(page.getByRole('combobox', { name: 'Purpose' })).toHaveCount(0)
  await pick()
  let release!: () => void
  state.delay = new Promise(resolve => { release = resolve })
  const reading = page.waitForRequest('**/v1/assistant/skill-choices?*')
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await reading
  await page.getByRole('button', { name: 'Chat actions', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Share chat' }).click()
  await page.getByRole('button', { name: 'Access for Alex Taylor' }).click()
  await page.getByRole('menuitem', { name: 'Cowork' }).click()
  await expect(page.getByRole('button', { name: 'Access for Alex Taylor' })).toHaveText('Cowork')
  release()
  await page.keyboard.press('Escape')
  await input.fill('/skill Release')
  await expect(page.getByRole('option').filter({ hasText: shared.activeVersionId.slice(0, 8) })).toBeVisible()
  await expect(page.locator('body')).not.toContainText(personal.activeVersionId.slice(0, 8))
  await input.fill('Team message')
  await input.press('Enter')
  await expect.poll(() => state.turns.length).toBe(1)
  expect(state.turns[0]).not.toHaveProperty('skillIds')
  expect(state.turns[0]).not.toHaveProperty('taskRole')
  expect(JSON.stringify(state.turns)).not.toContain(personal.installationId)
  expect(scripts).toEqual([])
})

test('creating an agent uses installation IDs and an unrelated edit leaves existing pins alone', async ({ page }) => {
  const scripts = await setup(page)
  const existing = { ...agents[0], skillIds: [legacy, shared.installationId],
    packagePins: [{ installationId: shared.installationId, taskRoles: shared.taskRoles }] }
  const writes: object[] = []
  await page.route('**/v1/ai/agents**', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { agents: [existing] } })
    writes.push(route.request().postDataJSON())
    return route.fulfill({ json: { agent: existing } })
  })
  await page.route('**/v1/skills/agent-pins?*', route => route.fulfill({ json: { installations: [shared] } }))
  await page.goto('/settings/ai/agents')
  await hydrated(page)
  const dialog = page.getByRole('dialog')
  const checkbox = dialog.getByRole('checkbox', { name: /Release notes/ })
  await page.getByRole('button', { name: /^Writer/ }).first().click()
  await expect(checkbox).toBeChecked()
  const changed = { ...shared, activatedAt: '2026-12-23T12:01:00.000Z' }
  await page.route('**/v1/skills/agent-pins?*', route => route.fulfill({ json: { installations: [changed] } }))
  const refreshed = page.waitForResponse('**/v1/skills/agent-pins?*')
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await refreshed
  await expect(checkbox).toBeChecked()
  await dialog.getByLabel('Name', { exact: true }).fill('New name')
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(dialog).toBeHidden()
  expect(writes).toEqual([{ workspaceId, name: 'New name' }])
  await page.getByRole('button', { name: 'New agent', exact: true }).click()
  await dialog.getByLabel('Key', { exact: true }).fill('new-agent')
  await dialog.getByLabel('Name', { exact: true }).fill('New agent')
  await expect(checkbox).not.toBeChecked()
  await checkbox.click()
  await dialog.getByRole('button', { name: 'Create', exact: true }).click()
  await expect(dialog).toBeHidden()
  expect(writes[1]).toMatchObject({ skillIds: [shared.installationId] })
  expect(writes[1]).not.toHaveProperty('packagePins')
  expect(scripts).toEqual([])
})
