import { memberPrefix } from './fixtures/member-path'
import { expect, test } from '@playwright/test'
import { API, WORKSPACE, createChat, hydrated } from './fixtures/editor-ai-panel'

let prefix: string
test.beforeEach(async ({ request }) => {
  prefix = await memberPrefix(request, WORKSPACE)
})

for (const width of [1280, 390]) {
  test(`opt in to past chats and switch off for the next message at ${width}px`, async ({ page, request, browser, baseURL }) => {
    await page.setViewportSize({ width, height: 800 })
    await page.context().addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }])
    const endpoint = API + '/v1/assistant/recall'
    const saved = await request.get(endpoint, { params: { workspaceId: WORKSPACE } })
    expect(saved.ok()).toBe(true)
    const { enabled } = await saved.json()
    const id = await createChat(request, 'Automatic lookup ' + crypto.randomUUID())
    const source = { threadId: crypto.randomUUID(), messageId: crypto.randomUUID(), date: '2026-10-02T12:00:00Z' }
    const toggle = page.getByRole('button', { name: /^Past chats, automatic lookup/ })
    const checkbox = page.getByRole('checkbox', { name: /^Search past chats automatically/ })
    const input = page.locator('textarea:visible').last()
    const stream = '**/messages/stream'
    await page.route(stream, route => {
      const message = {
        id: crypto.randomUUID(), threadId: id, role: 'assistant', content: route.request().postDataJSON().content + ' answered',
        sources: [], toolCalls: [], uiBlocks: [], citations: [], prompt: null, confidence: null, createdAt: new Date().toISOString(),
        recalledMessage: route.request().postDataJSON().proactiveRecall ? source : undefined,
      }
      return route.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify({ type: 'done', message })}\n\n` })
    })
    async function submit(content: string, enabled: boolean) {
      await input.fill(content)
      const sent = page.waitForRequest(stream)
      await input.press('Enter')
      expect((await sent).postDataJSON().proactiveRecall).toBe(enabled ? true : undefined)
      await expect(page.getByText(content + ' answered', { exact: true })).toBeVisible()
    }
    try {
      await page.goto(prefix + '/assistant/' + id)
      await hydrated(page)
      if (enabled) {
        await request.put(endpoint, { data: { workspaceId: WORKSPACE, enabled: false } })
        await page.reload()
        await hydrated(page)
      }
      await submit('Initial', false)
      await toggle.click()
      await expect(checkbox).not.toBeChecked()
      await checkbox.click()
      await expect(checkbox).toBeChecked()
      await page.keyboard.press('Escape')
      await expect(toggle).toHaveAccessibleName(/lookup on/)
      const other = await browser.newPage({ baseURL })
      try {
        await other.context().addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }])
        await other.goto(prefix + '/assistant/' + id)
        await expect(other.getByRole('button', { name: /^Past chats, automatic lookup on/ })).toBeVisible()
      } finally {
        await other.close()
      }
      await page.reload()
      await hydrated(page)
      await expect(toggle).toHaveAccessibleName(/lookup on/)
      await submit('Review INC-71', true)
      const link = page.getByRole('link', { name: /^Earlier chat/ })
      await expect(link).toHaveAttribute('href', prefix + '/assistant/' + source.threadId + '?message=' + source.messageId)
      await expect(link).toContainText('2026')
      await toggle.click()
      await checkbox.click()
      await expect(checkbox).not.toBeChecked()
      await page.keyboard.press('Escape')
      expect(await (await request.get(endpoint, { params: { workspaceId: WORKSPACE } })).json()).toEqual({ enabled: false })
      await submit('Continue', false)
      await page.route('**/threads/' + source.threadId + '/citations/' + source.messageId, route => route.fulfill({
        json: { threadId: source.threadId, title: 'Prior investigation', archived: true,
          messages: [{ ...source, role: 'assistant', content: 'INC-71 original finding' }] },
      }))
      await link.click()
      await expect(page.locator('article[aria-current]')).toBeFocused()
      await expect(page.locator('article[aria-current]')).toContainText('INC-71 original finding')
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
    } finally {
      await request.put(endpoint, { data: { workspaceId: WORKSPACE, enabled } })
      await request.delete(API + '/v1/assistant/threads/' + id)
    }
  })

  test(`focus an archived citation, reload and leave the bounded window at ${width}px`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 800 })
    await page.context().addCookies([{ name: 'kn_lang', value: 'en', url: test.info().project.use.baseURL! }])
    const title = 'Citation ' + crypto.randomUUID()
    const id = await createChat(request, title)
    const url = '/v1/assistant/threads/' + id
    const messages = Array.from({ length: 60 }, (_, i) => ({
      messageId: crypto.randomUUID(), date: new Date().toISOString(), role: 'user',
      content: 'Turn ' + i + ' ' + 'longtext'.repeat(130),
    }))
    const message = messages[5]!.messageId
    try {
      expect((await request.patch(API + url, { data: { archived: true } })).ok()).toBe(true)
      await page.route('**' + url + '/citations/' + message, route => route.fulfill({
        json: { threadId: id, title, archived: true, messages: messages.slice(2, 9) },
      }))
      await page.goto(prefix + '/assistant/' + id + '?message=' + message)
      for (const reload of [false, true]) {
        if (reload) await page.reload()
        const target = page.locator('article[aria-current]')
        await expect(target).toBeFocused()
        await expect(target).toBeInViewport()
        await expect(target).toContainText('Turn 5 ')
        await expect(page.locator('article')).toHaveCount(7)
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
      }
      await page.getByRole('button', { name: 'Jump to latest' }).click()
      await expect(page).toHaveURL(prefix + '/assistant/' + id)
      await expect(page.getByRole('heading', { name: title })).toBeVisible()
      await expect(page.locator('article[aria-current]')).toHaveCount(0)
      expect((await (await request.get(API + url)).json()).thread.archivedAt).toBeTruthy()
    } finally {
      await request.delete(API + url)
    }
  })

  test(`exclude an active chat and include it again from the archive at ${width}px`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 800 })
    await page.context().addCookies([{ name: 'kn_lang', value: 'en', url: test.info().project.use.baseURL! }])
    const title = 'Privacy ' + crypto.randomUUID()
    const id = await createChat(request, title)
    const url = '/v1/assistant/threads/' + id
    const menu = page.getByRole('button', { name: 'Chat actions', exact: true })
    async function choose(name: string) {
      const saved = page.waitForResponse(r => r.url().endsWith(url) && r.request().method() === 'PATCH')
      const item = page.getByRole('menuitem', { name: new RegExp('^' + name) })
      await expect(item).toBeInViewport({ ratio: 1 })
      await item.click()
      expect((await saved).ok()).toBe(true)
    }
    try {
      await page.goto(prefix + '/assistant/' + id)
      await hydrated(page)
      await menu.click()
      await choose('Exclude from agent search')
      await page.reload()
      await hydrated(page)
      await menu.click()
      await expect(page.getByRole('menuitem', { name: /^Include in agent search/ })).toBeVisible()
      await choose('Archive')
      if (width < 1024) await page.getByRole('button', { name: 'Browse chats' }).click()
      await page.getByRole('button', { name: 'Archived chats', exact: true }).click()
      const actions = page.getByRole('button', { name: 'Actions for ' + title, exact: true })
      await actions.focus()
      await actions.press('Enter')
      await choose('Include in agent search')
      await actions.press('Enter')
      await choose('Restore')
      const { thread } = await (await request.get(API + url)).json()
      expect(thread).toMatchObject({ archivedAt: null, excludedFromAgentSearch: false })
    } finally {
      await request.delete(API + url)
    }
  })

  test(`switch first, then page backwards without losing the reading position at ${width}px`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 800 })
    await page.context().addCookies([{ name: 'kn_lang', value: 'en', url: test.info().project.use.baseURL! }])
    const title = 'History ' + crypto.randomUUID()
    const first = await createChat(request, 'Opening ' + title)
    const id = await createChat(request, title)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const queries: URLSearchParams[] = []
    try {
      await page.route('**/v1/assistant/threads/' + id + '?*', async route => {
        const query = new URL(route.request().url()).searchParams
        queries.push(query)
        await gate
        const end = Number(query.get('cursor') ?? 100)
        const limit = Number(query.get('limit'))
        const messages = Array.from({ length: limit }, (_, index) => {
          const key = String(end - limit + index)
          return {
            id: key, threadId: id, role: 'user', content: 'Turn ' + key + '\n' + 'Long question. '.repeat(28),
            sources: [], toolCalls: [], uiBlocks: [], citations: [], prompt: null, confidence: null,
          }
        })
        await route.fulfill({ json: { thread: { id, title }, messages, nextCursor: messages[0]!.id, context: null } })
      })
      await page.goto(prefix + '/assistant/' + first)
      await hydrated(page)
      if (width < 1024) await page.getByRole('button', { name: 'Browse chats' }).click()
      await page.getByRole('button', { name: new RegExp('^' + title) }).click()
      await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible()
      const transcript = page.locator('.quiet-scroll[aria-busy]')
      await expect(transcript).toHaveAttribute('aria-busy', 'true')
      release()
      await expect(page.getByText(/^Turn 99/)).toBeInViewport()
      const limit = Number(queries[0]!.get('limit'))
      expect(limit).toBeGreaterThan(0)
      expect(limit).toBeLessThanOrEqual(Math.floor(2 * await transcript.evaluate(el => el.clientHeight) / 132))
      expect(queries).toHaveLength(1)
      const anchor = page.getByText(new RegExp('^Turn ' + (100 - limit)))
      await transcript.evaluate(el => { el.scrollTop = 0 })
      await expect.poll(() => queries.length).toBe(2)
      expect(queries[1]!.get('cursor')).toBe(String(100 - limit))
      await expect(transcript).toHaveAttribute('aria-busy', 'false')
      await expect(anchor).toBeInViewport()
      // The first row was at the top padding when the marker intersected.
      const offset = await anchor.evaluate(el => {
        const scroller = el.closest('.quiet-scroll')!
        return el.closest('article')!.getBoundingClientRect().top - scroller.getBoundingClientRect().top
      })
      expect(offset).toBeGreaterThanOrEqual(20)
      expect(offset).toBeLessThan(30)
      await expect.poll(() => transcript.evaluate(el => el.scrollTop)).toBeGreaterThan(100)
      await page.getByRole('button', { name: 'Jump to latest' }).click()
      await expect(page.getByText(/^Turn 99/)).toBeInViewport()
    } finally {
      release()
      for (const chat of [first, id]) await request.delete(API + '/v1/assistant/threads/' + chat)
    }
  })
}

test('archive, reopen, fork and restore a conversation', async ({ page, request }) => {
  const title = 'Archive ' + crypto.randomUUID()
  const id = await createChat(request, title)
  const chats = [id]
  const menu = page.getByRole('button', { name: 'Chat actions', exact: true })
  const row = page.getByRole('button', { name: new RegExp('^' + title) })
  try {
    await page.context().addCookies([{ name: 'kn_lang', value: 'en', url: test.info().project.use.baseURL! }])
    await page.goto(prefix + '/assistant/' + id)
    await hydrated(page)
    await menu.click()
    await page.getByRole('menuitem', { name: 'Archive', exact: true }).click()
    await expect(row).toHaveCount(0)
    await page.getByRole('button', { name: 'Archived chats', exact: true }).click()
    await expect(row).toBeVisible()
    await row.click()
    await menu.click()
    const result = page.waitForResponse(response => response.url().endsWith('/' + id + '/fork'))
    await page.getByRole('menuitem', { name: 'Fork chat' }).click()
    const fork = (await (await result).json()).thread
    chats.push(fork.id)
    await expect(page.getByRole('heading', { name: 'Fork of ' + title })).toBeVisible()
    await expect(row).toHaveCount(0)
    await page.getByRole('button', { name: 'Archived chats', exact: true }).click()
    await row.click()
    await menu.click()
    await page.getByRole('menuitem', { name: 'Restore', exact: true }).click()
    await expect(row).toHaveCount(0)
    await page.getByRole('button', { name: 'Active chats', exact: true }).click()
    await expect(row).toBeVisible()
  } finally {
    for (const chat of chats) await request.delete(API + '/v1/assistant/threads/' + chat)
  }
})

test('a missing citation stays unavailable and a pending citation cannot replace the selected chat', async ({ page, request }) => {
  await page.context().addCookies([{ name: 'kn_lang', value: 'en', url: test.info().project.use.baseURL! }])
  const title = 'Selected ' + crypto.randomUUID()
  const id = await createChat(request, title)
  const message = crypto.randomUUID()
  const link = prefix + '/assistant/' + id + '?message=' + message
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  try {
    await page.goto(link)
    await expect(page.getByText('This message is unavailable.')).toBeVisible()
    await expect(page.locator('article')).toHaveCount(0)
    await page.route('**/citations/' + message, async route => {
      await pending
      await route.fulfill({ json: { threadId: id, messages: [{ messageId: message, content: 'Late excerpt' }] } })
    })
    const reading = page.waitForRequest('**/citations/' + message)
    await page.reload()
    await reading
    await page.getByRole('button', { name: new RegExp('^' + title) }).click()
    await expect(page).toHaveURL(prefix + '/assistant/' + id)
    release()
    await expect(page.getByRole('heading', { name: title })).toBeVisible()
    await expect(page.getByText('Late excerpt')).toHaveCount(0)
  } finally {
    release()
    await request.delete(API + '/v1/assistant/threads/' + id)
  }
})
