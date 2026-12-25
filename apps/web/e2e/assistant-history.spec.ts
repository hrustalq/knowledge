import { expect, test } from '@playwright/test'
import { API, createChat, hydrated } from './fixtures/editor-ai-panel'

for (const width of [1280, 390]) {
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
      await page.goto('/assistant?thread=' + id)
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
      await page.goto('/assistant?thread=' + first)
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
    await page.goto('/assistant?thread=' + id)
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
