import { expect, test, type Page } from '@playwright/test'

const id = 'dc5f79ad-0b41-4b56-a470-48f5743571c9'
const doc = '8c3c0c85-9e4d-4d1f-8f4b-3e9d4f5a6b7c'
const projectId = '22222222-2222-4222-8222-222222222222'
const skills = [
  { id: 'release', name: 'Release notes', description: 'List changes', enabled: true, projectId: null },
  { id: 'local', name: 'Style checker', description: 'Check the style guide', enabled: true, projectId },
  { id: 'disabled', name: 'Disabled skill', enabled: false },
  { id: 'other', name: 'Foreign skill', enabled: true, projectId: id },
]

async function open(page: Page, language = 'en', agents = [{ key: 'proofreader', name: 'Proofreader' }], defaultReasoning = false) {
  await page.context().addCookies([{ name: 'kn_lang', value: language, url: test.info().project.use.baseURL! }])
  const thread = { id, title: 'Commands', modelId: null, documentId: doc, level: null, updatedAt: new Date().toISOString() }
  await page.route('**/v1/assistant/threads**', (route) => {
    if (route.request().method() === 'POST') return route.fulfill({ contentType: 'text/event-stream', body: '' })
    const detail = new URL(route.request().url()).pathname.endsWith('/' + id)
    return route.fulfill({ json: detail ? { thread, messages: [] } : { threads: [thread], nextCursor: null } })
  })
  await page.route('**/v1/ai/skills?*', route => route.fulfill({ json: { skills } }))
  await page.route('**/v1/assistant/skill-choices?*', (route) => route.fulfill({ json: {
    shared: false, installations: [],
    skills: skills.filter(s => s.enabled && (!s.projectId || s.projectId === projectId))
      .map(s => ({ ...s, scope: s.projectId ? 'project' : 'workspace' })),
  } }))
  await page.route('**/v1/ai/agents/choices?*', (route) => route.fulfill({ json: { agents } }))
  await page.route('**/v1/ai/models/choices?*', (route) => route.fulfill({ json: { models: [{ id, code: 'Test model', effortLevels: ['high', 'max'] }], defaultModel: 'Default model', defaultEffortLevels: defaultReasoning ? ['low', 'medium', 'high', 'xhigh'] : [], defaultReasoning } }))
  await page.route('**/v1/documents/' + doc + '*', (route) => route.fulfill({ json: { document: { documentId: doc, projectId } } }))
  await page.route('**/v1/documents/nav?*', (route) => route.fulfill({ json: { pages: [{ documentId: doc, title: 'Run book', projectId }] } }))
  await page.goto('/assistant?thread=' + id)
  const input = page.locator('#chat-input')
  await input.fill('/')
  await expect(page.getByRole('option', { name: /Style checker/ })).toBeVisible()
  return input
}

test('combined search, tabs, active row, recency and help keep the draft under keyboard control', async ({ page }) => {
  const input = await open(page)
  const list = page.locator('#chat-slash-menu')
  const active = list.getByRole('option', { selected: true })
  await expect(list).toContainText('/help')
  const row = list.getByRole('option', { name: /Release notes/ })
  const offsets = await row.evaluate((el) => {
    const center = (node: Element) => {
      const box = node.getBoundingClientRect()
      return box.y + box.height / 2
    }
    return [...el.children].map((child) => Math.abs(center(child) - center(el)))
  })
  expect(Math.max(...offsets)).toBeLessThan(1)
  await expect(list).not.toContainText('Foreign skill')
  await expect(list).not.toContainText('Disabled skill')
  await input.press('PageDown')
  await expect(active).toBeInViewport()
  await input.press('PageUp')
  await input.press('Shift+Tab')
  await expect(page.getByRole('tab', { name: 'All' })).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(page.getByRole('tab', { name: 'Skills' })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(input).toBeFocused()
  await expect(page.getByRole('tab', { name: 'Skills', selected: true })).toBeVisible()
  await expect(list.getByRole('option')).toHaveCount(2)
  await input.press('ArrowUp')
  await expect(active).toContainText('Style checker')
  await expect(input).toHaveAttribute('aria-activedescendant', 'chat-slash-1')
  await input.press('Home')
  await expect(active).toContainText('Release notes')
  await input.press('End')
  await input.press('Tab')
  await expect(input).toHaveValue('/Style checker ')
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('skill:local')
  await input.fill('/ask')
  await input.press('Enter')
  await page.reload()
  await input.fill('/')
  await expect(active).toContainText('/ask')
  await input.press('Escape')
  await expect(list).toBeHidden()
  await expect(input).toHaveValue('/')
  await input.fill('/help')
  await input.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Composer shortcuts' })
  await expect(dialog).toContainText('/skill')
  await page.keyboard.press('Escape')
  await expect(input).toBeFocused()
  await input.fill('Keep this question')
  await page.getByRole('button', { name: 'Composer shortcuts' }).click()
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(input).toBeFocused()
  await expect(input).toHaveValue('Keep this question')
})

test('reasoning effort stays selected until cleared while summaries stay local to this view', async ({ page }) => {
  const input = await open(page, 'en', undefined, true)
  await input.press('Escape')
  const picker = page.getByRole('combobox', { name: 'Reasoning effort' })
  await expect(picker.locator('img')).toHaveAttribute('src', '/effort/default.webp')
  await picker.press('Enter')
  await expect(page.getByRole('option').locator('img')).toHaveCount(5)
  await page.getByRole('option', { name: 'High', exact: true }).click()
  await expect(picker.locator('img')).toHaveAttribute('src', '/effort/high.webp')
  await expect(picker).toHaveAccessibleDescription('High')
  await page.route('**/messages/stream', route => {
    const reply = {
      id: crypto.randomUUID(), threadId: id, role: 'assistant', content: 'Open until five',
      sources: [], toolCalls: [], uiBlocks: [], citations: [], prompt: null, confidence: null, createdAt: new Date().toISOString(),
    }
    const frames = [
      { type: 'reasoning-summary', text: 'Checking support hours' },
      { type: 'done', message: reply },
    ]
    return route.fulfill({ contentType: 'text/event-stream', body: frames.map(f => `data: ${JSON.stringify(f)}\n\n`).join('') })
  })
  await input.fill('When do you close?')
  const request = page.waitForRequest('**/messages/stream')
  await input.press('Enter')
  expect((await request).postDataJSON().effort).toBe('high')
  await expect(page.getByText('Open until five')).toBeVisible()
  await expect(picker).toHaveAccessibleDescription('High')
  const summary = page.getByText('Reasoning summary', { exact: true })
  await expect(page.getByText('Checking support hours')).toBeHidden()
  await summary.press('Enter')
  await expect(page.getByText('Checking support hours')).toBeVisible()
  await picker.click()
  await page.getByRole('option', { name: 'Model default' }).click()
  await expect(picker).toHaveAccessibleDescription('Model default')
  await input.fill('And tomorrow?')
  const next = page.waitForRequest('**/messages/stream')
  await input.press('Enter')
  expect((await next).postDataJSON()).not.toHaveProperty('effort')
  await page.reload()
  await expect(input).toBeVisible()
  await expect(summary).toHaveCount(0)
})

test('reasoning cost appears after hovering a level and stays out of the composer', async ({ page }) => {
  const input = await open(page, 'en', undefined, true)
  await input.press('Escape')
  const picker = page.getByRole('combobox', { name: 'Reasoning effort' })
  await picker.click()
  const high = page.getByRole('option', { name: 'High', exact: true })
  await high.hover()
  const hint = page.locator('[data-slot="tooltip-content"]').filter({ hasText: 'High effort for this chat' })
  expect(await hint.isVisible()).toBe(false)
  await expect(hint).toBeVisible()
  await high.click()
  await expect(picker).toHaveAccessibleDescription('High')
  await expect(page.getByText(/Higher levels can take longer/)).toHaveCount(0)
})

test('effort survives a turn refresh, an agent handoff and a reply without reasoning', async ({ page }) => {
  const input = await open(page, 'en', [{ key: 'author', name: 'Writer' }], true)
  await input.press('Escape')
  const picker = page.getByRole('combobox', { name: 'Reasoning effort' })
  await picker.click()
  await page.getByRole('option', { name: 'Medium' }).click()
  await expect(picker).toHaveAccessibleDescription('Medium')
  // An interrupted stream re-reads the saved turn, including any updated model pin.
  const thread = { id, modelId: id, documentId: doc, title: 'Commands', updatedAt: new Date().toISOString() }
  const reply = {
    id: crypto.randomUUID(), threadId: id, role: 'assistant', content: 'Ready for review',
    sources: [], toolCalls: [], uiBlocks: [], citations: [], confidence: null, createdAt: new Date().toISOString(),
    prompt: { kind: 'mode-switch', intent: 'Update the page', agent: 'author' },
  }
  await page.route('**/v1/assistant/threads/' + id + '?*', route => route.fulfill({ json: { thread, messages: [reply] } }))
  await input.fill('Check this')
  await input.press('Enter')
  await expect(page.getByText('Ready for review')).toBeVisible()
  await expect(picker).toHaveAccessibleDescription('Medium')
  // The new model supports high and max. A fallback for one reply must not overwrite the preference.
  const frames = [
    { type: 'reasoning-unavailable' },
    { type: 'done', message: { ...reply, id: crypto.randomUUID(), content: 'Review finished', prompt: null } },
  ]
  await page.route('**/messages/stream', route => route.fulfill({
    contentType: 'text/event-stream', body: frames.map(f => `data: ${JSON.stringify(f)}\n\n`).join(''),
  }))
  const next = page.waitForRequest('**/messages/stream')
  await page.getByRole('button', { name: 'Switch to Writer and continue' }).click()
  expect((await next).postDataJSON()).toMatchObject({ effort: 'medium', agentKey: 'author' })
  await expect(page.getByText('Review finished')).toBeVisible()
  await expect(page.getByText(/This reply uses the usual settings/)).toBeVisible()
  await expect(picker).toHaveAccessibleDescription('Medium')
  await picker.click()
  await page.getByRole('option', { name: 'Model default' }).click()
  await expect(page.getByText(/This reply uses the usual settings/)).toHaveCount(0)
})

test('changing models clears the old effort and offers only the new levels', async ({ page }) => {
  const input = await open(page, 'en', undefined, true)
  await input.press('Escape')
  const effort = page.getByRole('combobox', { name: 'Reasoning effort' })
  await effort.click()
  await page.getByRole('option', { name: 'High', exact: true }).click()
  await expect(effort).toHaveAccessibleDescription('High')
  const thread = { id, modelId: id, documentId: doc, title: 'Commands', updatedAt: new Date().toISOString() }
  await page.route('**/v1/assistant/threads/' + id + '**', route => route.fulfill({ json: { thread, messages: [] } }))
  await page.getByRole('button', { name: 'Model for this conversation' }).click()
  await page.locator('[data-choice="' + id + '"]').click()
  await expect(effort).toHaveAccessibleDescription('Model default')
  await effort.click()
  await expect(page.getByRole('option')).toHaveText(['Model default', 'High', 'Maximum'])
  await page.getByRole('option', { name: 'Maximum' }).click()
  await expect(effort.locator('img')).toHaveAttribute('src', '/effort/max.webp')
})

test('shortcuts insert visible mentions and send deduplicated IDs with the original prose', async ({ page }) => {
  const input = await open(page)
  await input.fill('#Proofreader')
  await input.press('Enter')
  await expect(input).toHaveValue('')
  await input.fill('#')
  await expect(page.locator('#chat-slash-menu').getByRole('option', { selected: true })).toContainText('Proofreader')
  await input.fill('@unmatched-zzz')
  await expect(page.getByRole('status').filter({ hasText: 'Nothing matches' })).toBeVisible()
  await input.press('Enter')
  await expect(input).toHaveValue('@unmatched-zzz')
  await input.press('Escape')

  await input.fill('Review  before release')
  await input.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(7, 7))
  await input.pressSequentially('@Run')
  await page.getByRole('option', { name: /Run book/ }).click()
  await expect(input).toHaveValue('Review @Run book before release')
  await input.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(element.value.length, element.value.length))
  await input.pressSequentially(' with /style')
  await expect(page.locator('#chat-slash-menu').getByRole('option', { selected: true })).toContainText('Style checker')
  await input.press('Enter')
  await input.pressSequentially('and $Run')
  await input.press('Tab')
  const content = 'Review @Run book before release with /Style checker and @Run book'
  await expect(input).toHaveValue(content + ' ')
  const user = {
    id: crypto.randomUUID(), role: 'user', threadId: id, content, skillIds: ['local'], documentRefs: [doc],
    sources: [], toolCalls: [], uiBlocks: [], citations: [], createdAt: new Date().toISOString(),
  }
  const thread = { id, title: 'Commands', documentId: doc, modelId: null, updatedAt: user.createdAt }
  await page.route('**/v1/assistant/threads/' + id + '**', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { thread, messages: [user] } })
    return route.fulfill({ contentType: 'text/event-stream', body: 'data: ' + JSON.stringify({ type: 'user-message', message: user }) + '\n\n' })
  })
  const request = page.waitForRequest('**/messages/stream')
  await input.press('Enter')
  expect((await request).postDataJSON()).toMatchObject({ content, skillIds: ['local'], documentRefs: [doc], agentKey: 'proofreader' })
  const bubble = page.locator('article.kn-msg').filter({ hasText: 'before release' })
  await expect(bubble.locator('a[href="/documents/' + doc + '"]')).toHaveCount(2)
  await expect(bubble.getByText('/Style checker', { exact: true })).toBeVisible()
  await page.reload()
  await expect(bubble.locator('a[href="/documents/' + doc + '"]')).toHaveCount(2)
  await expect(bubble.getByText('/Style checker', { exact: true })).toBeVisible()
  await input.press('ArrowUp')
  await expect(input).toHaveValue(content)
  const recalled = page.waitForRequest('**/messages/stream')
  await input.press('Enter')
  expect((await recalled).postDataJSON()).toMatchObject({ content, skillIds: ['local'], documentRefs: [doc] })
})

test('editing a message keeps toolbar selections and drops a removed inline skill', async ({ page }) => {
  await open(page)
  const user = {
    id: crypto.randomUUID(), role: 'user', threadId: id, content: 'Review with /Style checker',
    skillIds: ['local'], documentRefs: [doc], sources: [], toolCalls: [], uiBlocks: [], citations: [],
    createdAt: new Date().toISOString(),
  }
  const thread = { id, title: 'Commands', documentId: doc, modelId: null, updatedAt: user.createdAt }
  await page.route('**/v1/assistant/threads/' + id + '**', route => {
    const method = route.request().method()
    if (method === 'POST') return route.fulfill({ contentType: 'text/event-stream', body: '' })
    return route.fulfill({ json: { thread, messages: method === 'DELETE' ? [] : [user] } })
  })
  await page.reload()
  const bubble = page.locator('article.kn-msg').filter({ hasText: 'Review with' })
  await expect(bubble.getByRole('link', { name: '@Run book' })).toBeVisible()
  await expect(bubble.getByText('/Style checker', { exact: true })).toBeVisible()
  await bubble.hover()
  await bubble.getByRole('button', { name: 'Edit message' }).click()
  const edit = page.getByRole('textbox', { name: 'Edit message' })
  await edit.fill('Summarize instead')
  const request = page.waitForRequest('**/messages/stream')
  await edit.press('Control+Enter')
  const body = (await request).postDataJSON()
  expect(body).toMatchObject({ content: 'Summarize instead', documentRefs: [doc] })
  expect(body).not.toHaveProperty('skillIds')
})

test('deleting inline mentions unbinds the page and skill', async ({ page }) => {
  const input = await open(page)
  await input.fill('/skill Style')
  await input.press('Enter')
  await expect(input).toHaveValue('/Style checker ')
  await input.pressSequentially('@Run')
  await page.getByRole('option', { name: /Run book/ }).click()
  await expect(input).toHaveValue('/Style checker @Run book ')
  await input.fill('Review this instead')
  const request = page.waitForRequest('**/messages/stream')
  await input.press('Enter')
  const body = (await request).postDataJSON()
  expect(body).not.toHaveProperty('documentRefs')
  expect(body).not.toHaveProperty('skillIds')
})

for (const width of [1280, 360]) {
  test(`page pickers resolve exact titles and show only readable paths at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 760 })
    const other = crypto.randomUUID()
    const hidden = crypto.randomUUID()
    const projects = [{ projectId, name: 'Alpha' }, { projectId: other, name: 'Beta' }]
    // The roster is hydrated from SSR. A stale recent entry must never
    // supply a missing ancestor or become a selectable page.
    await page.addInitScript(({ projects, hidden }) => {
      localStorage.setItem('kn_assistant_recent_docs', JSON.stringify([{ documentId: hidden, title: 'Private ancestor' }]))
      let state: unknown
      Object.defineProperty(window, '__PINIA__', {
        configurable: true,
        get: () => state,
        set: value => {
          Object.assign(value.projects, { items: projects, activeId: projects[0].projectId })
          state = value
        },
      })
      let queries: unknown
      Object.defineProperty(window, '__QUERIES__', {
        configurable: true,
        get: () => queries,
        set: value => {
          for (const q of value.queries) {
            if (q.queryKey[0] === '/v1/projects') q.state.data = { projects }
          }
          queries = value
        },
      })
    }, { projects, hidden })
    await page.route('**/v1/projects?*', route => route.fulfill({ json: { projects } }))
    const input = await open(page)
    const entry = (title: string, parentId: string | null = null) => ({ documentId: crypto.randomUUID(), title, projectId, parentId })
    const billing = entry('Billing', hidden)
    const sales = entry('Sales')
    const pages = [
      billing, sales, entry('Overview', billing.documentId), entry('Overview', sales.documentId),
      { ...entry('Overview'), projectId: other }, entry('🔭'), entry('---'), entry('2026 Roadmap'),
    ]
    await page.route('**/v1/documents/nav?*', route => route.fulfill({ json: { pages } }))
    const list = page.locator('#chat-slash-menu')
    await input.fill('$42')
    await expect(list).toBeHidden()
    await input.fill('$2026 Roadmap')
    await expect(list.getByRole('option', { selected: true })).toContainText('2026 Roadmap')
    const labels = ['Alpha · Billing', 'Alpha · Sales', 'Beta']
    for (const prefix of ['/page ', '@', '$']) {
      await input.fill(prefix + 'Overview')
      const options = list.getByRole('option')
      await expect(options).toHaveCount(3)
      for (const label of labels) await expect(options.filter({ hasText: label })).toHaveCount(1)
      await expect(list).not.toContainText('Private ancestor')
      await expect(list).not.toContainText(hidden)
      expect(await list.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
      await input.fill(prefix + 'Private ancestor')
      await expect(options).toHaveCount(0)
    }
    await input.fill('')
    await page.getByRole('button', { name: 'Apply documents' }).click()
    const picker = page.getByRole('dialog', { name: 'Apply documents' })
    const filter = picker.getByPlaceholder('Search pages by title…')
    await filter.fill('Overview')
    const rows = picker.getByRole('button', { name: /Overview/ })
    await expect(rows).toHaveCount(3)
    for (const label of labels) await expect(rows.filter({ hasText: label })).toBeVisible()
    await expect(picker).not.toContainText('Private ancestor')
    await expect(picker).not.toContainText(hidden)
    await filter.fill('Private ancestor')
    await expect(page.getByRole('button', { name: /Private ancestor/ })).toHaveCount(0)
    for (const title of ['🔭', '---']) {
      await filter.fill(title)
      const row = picker.getByRole('button', { name: title })
      await row.click()
      await expect(row).toHaveAttribute('aria-pressed', 'true')
    }
  })
}

test('Russian menu and help fit a narrow pane', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 })
  const input = await open(page, 'ru')
  const list = page.locator('#chat-slash-menu')
  expect(await list.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  await page.getByRole('tab', { name: 'Навыки' }).click()
  await expect(input).toBeFocused()
  await expect(list.getByRole('option')).toHaveCount(2)
  await page.getByRole('button', { name: 'Команды и сочетания клавиш' }).click()
  const dialog = page.getByRole('dialog', { name: 'Команды и сочетания клавиш' })
  await expect(dialog).toBeInViewport()
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
})

test('compact agent search keeps the draft, scrolls the roster and sends the selected key', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 })
  const agents = Array.from({ length: 40 }, (_, i) => ({ key: 'editor-' + i, name: 'Editor ' + i }))
  const input = await open(page, 'en', agents)
  await input.fill('Keep this draft')
  const trigger = page.getByRole('button', { name: 'Agent: Default' })
  await expect(trigger).toHaveText('', { useInnerText: true })
  await expect(page.getByRole('radio', { name: 'Ask' })).toHaveText('', { useInnerText: true })
  await trigger.press('ArrowDown')
  const search = page.getByRole('combobox', { name: 'Search agents' })
  await expect(search).toBeFocused()
  const list = page.getByRole('listbox', { name: 'Agent: Default' })
  await expect(list.getByRole('option')).toHaveCount(42)
  expect((await list.boundingBox())!.height).toBeLessThanOrEqual(288)
  await search.press('End')
  await expect(list.getByRole('option', { name: 'Editor 39' })).toBeInViewport()
  await expect(search).toBeInViewport()
  await search.fill('missing agent')
  await expect(list).toContainText('No matching agents')
  await search.press('Enter')
  await expect(input).toHaveValue('Keep this draft')
  await search.fill('EDITOR 39')
  await expect(list.getByRole('option')).toHaveCount(1)
  await search.press('Enter')
  await expect(page.getByRole('button', { name: 'Agent: Editor 39' })).toBeFocused()
  const mic = page.getByRole('button', { name: 'Dictate a message' })
  const send = page.getByRole('button', { name: 'Send message' })
  const micBox = (await mic.boundingBox())!
  const sendBox = (await send.boundingBox())!
  expect(micBox.y).toBe(sendBox.y)
  expect(sendBox.x - micBox.x - micBox.width).toBeCloseTo(4)
  const request = page.waitForRequest('**/messages/stream')
  await send.click()
  expect((await request).postDataJSON()).toMatchObject({ content: 'Keep this draft', agentKey: 'editor-39' })
})

test('a new chat keeps its agent and effort through creation, follow-ups and thread switches', async ({ page }) => {
  const input = await open(page, 'en', undefined, true)
  const created = { id: crypto.randomUUID(), title: 'Pinned chat', documentId: null, updatedAt: new Date().toISOString() }
  await page.route('**/v1/assistant/threads', route => route.fulfill({ json: { thread: created } }))
  await page.route('**/v1/assistant/threads/' + created.id + '**', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { thread: created, messages: [] } })
    const reply = {
      id: crypto.randomUUID(), threadId: created.id, role: 'assistant', content: 'Finished review',
      sources: [], toolCalls: [], uiBlocks: [], citations: [], prompt: null, confidence: null, createdAt: new Date().toISOString(),
    }
    return route.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify({ type: 'done', message: reply })}\n\n` })
  })
  await page.getByRole('button', { name: 'New chat', exact: true }).last().click()
  await page.getByRole('radio', { name: 'Agent' }).click()
  await input.fill('#Proofreader')
  await expect(page.getByRole('option', { name: /Proofreader/ })).toBeVisible()
  await input.press('Enter')
  const effort = page.getByRole('combobox', { name: 'Reasoning effort' })
  await effort.click()
  await page.getByRole('option', { name: 'High', exact: true }).click()
  const agent = page.getByRole('button', { name: 'Agent: Proofreader' })
  const trigger = await agent.elementHandle()
  await page.getByRole('button', { name: 'Apply documents' }).click()
  await page.getByPlaceholder('Search pages by title…').fill('Run book')
  await page.getByRole('button', { name: 'Run book' }).click()
  await page.keyboard.press('Escape')
  const send = async (text: string) => {
    await input.fill(text)
    const request = page.waitForRequest('**/messages/stream')
    await input.press('Enter')
    return (await request).postDataJSON()
  }
  expect(await send('First question')).toMatchObject({ mode: 'agent', agentKey: 'proofreader', effort: 'high', documentRefs: [doc] })
  await expect(page.getByText('Finished review')).toBeVisible()
  expect(await trigger?.evaluate(el => el.isConnected)).toBe(true)
  await expect(agent).toBeVisible()
  await expect(effort).toHaveAccessibleDescription('High')
  const browse = page.getByRole('button', { name: 'Browse chats' })
  await input.fill('My follow-up')
  if (await browse.isVisible()) await browse.click()
  await page.getByRole('button', { name: /^Commands/ }).first().click()
  await expect(page.getByRole('button', { name: 'Agent: Default' })).toBeVisible()
  await expect(effort).toHaveAccessibleDescription('Model default')
  await page.getByRole('radio', { name: 'Ask' }).click()
  if (await browse.isVisible()) await browse.click()
  await page.getByRole('button', { name: /^Pinned chat/ }).click()
  await expect(input).toHaveValue('My follow-up')
  expect(await send('Second question')).toMatchObject({ mode: 'agent', agentKey: 'proofreader', effort: 'high' })
  await expect(page).toHaveURL(new RegExp('/assistant/' + created.id + '$'))
  await page.reload()
  await expect(page.getByRole('button', { name: 'Agent: Proofreader' })).toBeVisible()
  await expect(page.getByRole('radio', { name: 'Agent' })).toHaveAttribute('aria-checked', 'true')
})

test('the picker and # menu follow the chat mode and discard an incompatible pin', async ({ page }) => {
  const researcher = { key: 'researcher', name: 'Исследователь' }
  const author = { key: 'author', name: 'Автор' }
  const input = await open(page, 'ru', [researcher])
  await page.route('**/v1/ai/agents/choices?*', route => {
    const scope = new URL(route.request().url()).searchParams.get('scope')
    return route.fulfill({ json: { agents: scope === 'agent' ? [researcher, author] : [researcher] } })
  })
  await input.press('Escape')
  const ask = page.getByRole('radio', { name: 'Вопрос' })
  await ask.click()
  const trigger = page.getByRole('button', { name: /Агент: Исследователь · по умолчанию/ })
  await expect(trigger.locator('img')).toHaveAttribute('src', '/agents/researcher.webp')
  await page.getByRole('radio', { name: 'Агент' }).click()
  await page.getByRole('button', { name: /Агент: Автор · по умолчанию/ }).click()
  await page.locator('[data-choice="author"]').click()
  await expect(page.getByRole('button', { name: 'Агент: Автор', exact: true })).toBeVisible()
  await ask.click()
  await expect(trigger).toBeVisible()
  await input.fill('#')
  const list = page.locator('#chat-slash-menu')
  await expect(list).toContainText('Исследователь')
  await expect(list).not.toContainText('Автор')
  await expect(list.locator('img[src="/agents/researcher.webp"]').last()).toBeVisible()
})
