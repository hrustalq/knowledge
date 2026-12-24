import { expect, test, type Page } from '@playwright/test'
import { hydrated, WORKSPACE as workspaceId } from './fixtures/editor-ai-panel'
import { skillGrants, switchToOrbit } from './fixtures/skill-library'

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

async function setup(page: Page, locale = 'en', actor: 'admin' | 'member' = 'admin') {
  await page.context().addCookies([{ name: 'kn_lang', value: locale, url: test.info().project.use.baseURL! }])
  await skillGrants(page, actor)
  const scripts: string[] = []
  page.on('request', request => {
    if (/\/v1\/.*(tracker|scripts?\/|execute|dispatch|\/run\b)/.test(request.url()) ||
        request.postData()?.includes('skillScript') ||
        (request.method() !== 'GET' && request.url().includes('/v1/skills/'))) scripts.push(request.url())
  })
  return scripts
}

async function openSkills(page: Page) {
  await page.getByRole('button', { name: /Apply skills to|Применить навыки/ }).press('Enter')
}

async function closeSkills(page: Page) {
  await page.keyboard.press('Escape')
  await expect(page.getByRole('combobox', { name: /Purpose|Назначение/ })).toBeHidden()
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

  test('private package follows the agent and waits for a supported recipient ' + locale, async ({ page }) => {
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
    const purpose = page.getByRole('combobox', { name: /Purpose|Назначение/ })
    await expect(purpose).toBeHidden()
    await input.fill('Write a brief')
    await input.press('Enter')
    await expect(input).toHaveValue('Write a brief')
    await page.getByRole('button', { name: /Choose a purpose|Выберите задачу/ }).click()
    await expect(purpose).toHaveValue('choose')
    await purpose.selectOption('handoff')
    await purpose.press('Tab')
    const recipient = page.getByRole('combobox', { name: /Recipient|Получатель/ })
    await expect(recipient).toBeFocused()
    await expect(recipient.locator('option[value="handoff-backend"]')).toBeDisabled()
    await closeSkills(page)
    await input.press('Enter')
    await expect(input).toHaveValue('Write a brief')
    expect(state.turns).toEqual([])
    await openSkills(page)
    await recipient.selectOption('handoff-ui')
    const check = page.getByRole('checkbox', { name: new RegExp(shared.activeVersionId.slice(0, 8)) })
    await check.press('Space')
    await expect(check).toBeChecked()
    await closeSkills(page)
    await input.press('Enter')
    await expect.poll(() => state.turns.length).toBe(1)
    expect(state.turns[0]).toMatchObject({
      agentKey: 'editor', skillIds: [personal.installationId, shared.installationId], taskRole: 'handoff-ui',
    })
    expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(personal.installationId)
    expect(scripts).toEqual([])
  })
}

const objective = 'Add a project status filter'
const markdown = (n: number) => `## Filter ${n}\n\n- Keep **status** in the URL.\n`

async function openChat(page: Page, installations?: typeof shared[]) {
  const thread = { workspaceId, id: threadId, title: 'Picking', documentId: null, level: null, updatedAt: new Date().toISOString() }
  const state = { turns: [] as object[], shared: false, disabled: false, delay: Promise.resolve(), replyDelay: Promise.resolve() }
  await page.addInitScript(() => localStorage.setItem('kn_proj', 'p0'))
  await page.route('**/v1/assistant/threads**', async route => {
    if (route.request().method() === 'POST') {
      if (new URL(route.request().url()).pathname.endsWith('/threads')) return route.fulfill({ json: { thread } })
      const body = route.request().postDataJSON()
      const n = state.turns.push(body)
      await state.replyDelay
      const base = { threadId, sources: [], toolCalls: [], uiBlocks: [], citations: [], prompt: null,
        confidence: null, createdAt: new Date().toISOString() }
      const frames = [
        { type: 'user-message', message: { ...base, id: crypto.randomUUID(), role: 'user', content: body.content } },
        { type: 'reasoning-summary', text: 'private reasoning' },
        { type: 'done', message: { ...base, id: crypto.randomUUID(), role: 'assistant', content: markdown(n),
          sources: [{ documentId: crypto.randomUUID(), title: 'private source', excerpt: 'hidden context' }],
          toolCalls: [{ tool: 'read_skill_file', arguments: 'private package contents', ok: true }],
          scriptOutcome: { status: 'exit', exitCode: 0, stdout: { text: 'private receipt', truncated: false },
            stderr: { text: '', truncated: false } } } },
      ]
      return route.fulfill({ contentType: 'text/event-stream', body: frames.map(f => `data: ${JSON.stringify(f)}\n\n`).join('') })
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
    if (installations) return route.fulfill({ json: { shared: false, skills: [], installations } })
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
  await openSkills(page)
  await page.getByRole('combobox', { name: 'Purpose' }).selectOption('documentation')
  await closeSkills(page)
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
    await openSkills(page)
    await page.getByRole('combobox', { name: 'Purpose' }).selectOption('documentation')
    await closeSkills(page)
  }
  await pick()
  const changed = page.waitForRequest(req => req.url().includes('skill-choices') && req.url().includes('skillProjectId=p1'))
  await switchToOrbit(page)
  await changed
  await openSkills(page)
  await expect(page.getByRole('combobox', { name: 'Purpose' })).toHaveValue('')
  await closeSkills(page)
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

for (const [locale, width] of [['en', 1280], ['ru', 375]] as const) {
  test('keep the purpose across turns and copy only the chosen Markdown ' + locale, async ({ page, context }) => {
    await page.setViewportSize({ width, height: 800 })
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    const scripts = await setup(page, locale, 'member')
    const multi = { ...shared, taskRoles: ['handoff-backend', 'handoff-frontend'] }
    const state = await openChat(page, [multi])
    const input = page.locator('#chat-input')
    const purpose = page.getByRole('combobox', { name: /Purpose|Назначение/ })
    const recipient = page.getByRole('combobox', { name: /Recipient|Получатель/ })
    const copy = page.getByRole('button', { name: /^(Copy|Копировать) Markdown$/ })
    const copyFor = (n: number) => page.getByRole('article').filter({ hasText: 'Filter ' + n }).locator(copy)
    const send = page.getByRole('button', { name: /^(Send message|Отправить сообщение)$/ })
    const expected: object[] = []
    let previous = ''
    for (const role of ['handoff-backend', 'handoff-frontend', 'handoff-ui', 'documentation', '']) {
      await openSkills(page)
      await expect(purpose).toHaveValue(previous.startsWith('handoff') ? 'handoff' : previous)
      if (previous.startsWith('handoff')) await expect(recipient).toHaveValue(previous)
      else await expect(recipient).toHaveCount(0)
      if (role === 'handoff-backend') {
        await purpose.selectOption('handoff')
        await closeSkills(page)
        await input.fill(objective)
        await expect(send).toBeDisabled()
        await input.press('Enter')
        await expect(input).toHaveValue(objective)
        await openSkills(page)
      }
      if (role.startsWith('handoff')) {
        await recipient.selectOption(role)
        await expect(recipient).toHaveValue(role)
        await expect(recipient).toBeInViewport()
        expect(await purpose.evaluate(el => el.getBoundingClientRect().right <= innerWidth)).toBe(true)
      } else await purpose.selectOption(role)
      previous = role
      await closeSkills(page)
      if (multi.taskRoles.includes(role)) {
        for (let i = 0; i < 2; i++) {
          await input.fill('/skill Release')
          await page.getByRole('option', { name: /Release notes/ }).click()
        }
      }
      await input.fill(objective)
      let release: (() => void) | undefined
      if (role === 'handoff-frontend') state.replyDelay = new Promise(resolve => { release = resolve })
      await send.click()
      if (release) {
        await expect(page.getByRole('button', { name: /Stop generating|Остановить генерацию/ })).toBeVisible()
        await copyFor(1).click()
        await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(markdown(1))
        release()
      }
      expected.push({ content: objective, mode: 'ask', skillProjectId: 'p0',
        ...(role && { taskRole: role }), ...(multi.taskRoles.includes(role) && { skillIds: [multi.installationId] }) })
      await expect(copyFor(expected.length)).toBeVisible()
      expect(state.turns).toEqual(expected)
    }
    // The transcript virtualizes older messages. Locate the action by its reply.
    await page.locator('.chat-transcript').evaluate(el => el.scrollTo(0, 0))
    await copyFor(2).focus()
    await expect(copyFor(2)).toBeFocused()
    await copyFor(2).press('Enter')
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(markdown(2))
    await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw new Error('denied') } })
    await copyFor(3).click()
    await expect(page.getByText(/Allow clipboard access|Разрешите доступ к буферу/)).toBeVisible()
    expect(state.turns).toEqual(expected)
    expect(scripts).toEqual([])
  })
}

test('both picker paths filter single-role packages and drop incompatible picks', async ({ page }) => {
  const scripts = await setup(page)
  const backend = { ...shared, name: 'Server', taskRoles: ['handoff-backend'] }
  const state = await openChat(page, [backend])
  const input = page.locator('#chat-input')
  const picker = page.getByRole('button', { name: /Apply skills to/ })
  const recipient = page.getByRole('combobox', { name: 'Recipient' })
  await picker.click()
  await page.getByRole('checkbox', { name: /Server/ }).press('Space')
  await expect(recipient).toHaveValue('handoff-backend')
  await recipient.selectOption('handoff-ui')
  await expect(picker).toHaveText('')
  await expect(page.getByText('No skills to show')).toBeVisible()
  await page.keyboard.press('Escape')
  await input.fill('/skill Server')
  await expect(page.getByRole('option', { name: /Server/ })).toHaveCount(0)
  await openSkills(page)
  await page.getByRole('combobox', { name: 'Purpose' }).selectOption('')
  await closeSkills(page)
  await input.fill('/skill Server')
  await page.getByRole('option', { name: /Server/ }).click()
  await openSkills(page)
  await expect(recipient).toHaveValue('handoff-backend')
  await closeSkills(page)
  backend.activatedAt = new Date().toISOString()
  await input.fill(objective)
  await input.press('Enter')
  await expect(page.getByText(/Skills changed/)).toBeVisible()
  await expect(input).toHaveValue(objective)
  expect(state.turns).toEqual([])
  expect(scripts).toEqual([])
})

test('empty roster allows a brief but pending, stopped and failed turns cannot be copied', async ({ page }) => {
  const scripts = await setup(page)
  const state = await openChat(page, [])
  const input = page.locator('#chat-input')
  const copy = page.getByRole('button', { name: 'Copy Markdown' })
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  await page.route('**/messages/stream', async route => {
    state.turns.push(route.request().postDataJSON())
    await pending
    await route.fulfill({ contentType: 'text/event-stream', body: 'data: {"type":"error","error":{"statusCode":500,"message":"Brief failed"}}\n\n' })
  })
  for (const stop of [true, false]) {
    await openSkills(page)
    if (stop) {
      await page.getByRole('combobox', { name: 'Purpose' }).selectOption('handoff')
      await page.getByRole('combobox', { name: 'Recipient' }).selectOption('handoff-ui')
    }
    await expect(page.getByRole('combobox', { name: 'Recipient' })).toHaveValue('handoff-ui')
    await closeSkills(page)
    await input.fill(objective)
    await input.press('Enter')
    await expect.poll(() => state.turns.length).toBe(stop ? 1 : 2)
    if (stop) {
      await expect(copy).toHaveCount(0)
      await page.getByRole('button', { name: 'Stop generating' }).click()
      release()
    }
    await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible()
    if (!stop) await expect(page.getByText('Brief failed')).toBeVisible()
    await expect(copy).toHaveCount(0)
  }
  const brief = { content: objective, mode: 'ask', skillProjectId: 'p0', taskRole: 'handoff-ui' }
  expect(state.turns).toEqual([brief, brief])
  expect(scripts).toEqual([])
})

test('changing purpose preserves compatible packages and drops the rest', async ({ page }) => {
  const scripts = await setup(page)
  const docs = { ...shared, name: 'Style', installationId: crypto.randomUUID(), taskRoles: ['documentation'] }
  const state = await openChat(page, [docs, shared])
  const input = page.locator('#chat-input')
  for (const name of ['Style', 'Release notes']) {
    await input.fill('/skill ' + name)
    await page.getByRole('option', { name: new RegExp(name) }).click()
  }
  const purpose = page.getByRole('combobox', { name: 'Purpose' })
  await openSkills(page)
  await expect(purpose).toHaveValue('documentation')
  await purpose.selectOption('handoff')
  await page.getByRole('combobox', { name: 'Recipient' }).selectOption('handoff-ui')
  await closeSkills(page)
  await input.fill(objective)
  await input.press('Enter')
  await expect.poll(() => state.turns).toEqual([{ content: objective, mode: 'ask', skillProjectId: 'p0',
    taskRole: 'handoff-ui', skillIds: [shared.installationId] }])
  expect(scripts).toEqual([])
})

test('a new chat keeps its purpose after getting an id, but sends a picked package only once', async ({ page }) => {
  await setup(page)
  const state = await openChat(page, [shared])
  await page.getByRole('button', { name: 'New chat', exact: true }).first().click()
  await expect(page).not.toHaveURL(new RegExp(threadId))
  const input = page.locator('#chat-input')
  await openSkills(page)
  await page.getByRole('combobox', { name: 'Purpose' }).selectOption('documentation')
  await page.getByRole('checkbox', { name: /Release notes/ }).check()
  await closeSkills(page)
  for (const n of [1, 2]) {
    await input.fill('Write ' + n)
    await input.press('Enter')
    await expect(page.getByRole('article').filter({ hasText: 'Filter ' + n })).toBeVisible()
  }
  await expect(page).toHaveURL(new RegExp(threadId))
  expect(state.turns[0]).toMatchObject({ taskRole: 'documentation', skillIds: [shared.installationId] })
  expect(state.turns[1]).toMatchObject({ taskRole: 'documentation' })
  expect(state.turns[1]).not.toHaveProperty('skillIds')
})
