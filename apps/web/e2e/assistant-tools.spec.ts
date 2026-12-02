import { expect, test, type Page } from '@playwright/test'

// The per-answer tool footer keeps to one row (#1534): two calls stay inline, a
// `+N` control holds the rest, and a failed call the control hides turns the
// control destructive so the failure is visible without opening it.
//
// The conversation is served from here — the thread read is route-mocked — so
// the cases need no model, no provider and no seeded chat.
const THREAD_ID = '6a1f8e63-7c2b-4b9e-8d3f-1c7a2d4e5f60'
const WORKSPACE = '11111111-1111-4111-8111-111111111111'

/** Execution order: two calls the footer draws, three it hides, the last one failed. */
const LONG_QUERY =
  'session cookie lifetime and rotation policy across the platform, including the browser tab, ' +
  'the refresh window, the revocation path and every dependent service that reads the cookie'
const TOOL_CALLS = [
  { tool: 'search_knowledge', arguments: JSON.stringify({ query: LONG_QUERY, limit: 5 }), ok: true },
  { tool: 'read_document', arguments: '{"documentId":"11111111-1111-4111-8111-111111110001"}', ok: true },
  { tool: 'list_document_tree', arguments: '{"projectId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"}', ok: true },
  { tool: 'web_search', arguments: '{"query":"session cookie lifetime"}', ok: true },
  { tool: 'mark_outdated', arguments: '{"documentId":"11111111-1111-4111-8111-111111110001","reason":"session lifetime changed"}', ok: false },
]

/** Two calls: the threshold itself, where the footer is unchanged and shows no control. */
const TWO_CALLS = TOOL_CALLS.slice(0, 2)

const thread = {
  id: THREAD_ID,
  workspaceId: WORKSPACE,
  documentId: null,
  title: 'Session handling',
  modelId: null,
  level: null,
  createdBy: '00000000-0000-4000-8000-000000000001',
  createdAt: '2026-11-28T10:00:00.000Z',
  updatedAt: '2026-11-28T10:05:00.000Z',
}

/** Serve the conversation and open it: the roster read so the rail is honest, the detail read for the messages. */
async function openThread(page: Page, toolCalls = TOOL_CALLS): Promise<void> {
  const messages = [
    {
      id: 'message-1',
      threadId: THREAD_ID,
      role: 'user',
      content: 'How long does a session last?',
      toolCalls: [],
      sources: [],
      uiBlocks: [],
      prompt: null,
      citations: [],
      confidence: null,
      createdAt: '2026-11-28T10:00:00.000Z',
    },
    {
      id: 'message-2',
      threadId: THREAD_ID,
      role: 'assistant',
      content: 'A session lasts thirty minutes from sign-in.',
      toolCalls,
      sources: [],
      uiBlocks: [],
      prompt: null,
      citations: [],
      confidence: null,
      createdAt: '2026-11-28T10:00:05.000Z',
    },
  ]

  await page.route('**/v1/assistant/threads**', (route) => {
    if (route.request().method() !== 'GET') return route.continue()
    const url = new URL(route.request().url())
    if (/\/threads\/[^/]+$/.test(url.pathname)) return route.fulfill({ json: { thread, messages } })
    return route.fulfill({ json: { threads: [thread], nextCursor: null } })
  })
  // `?thread=` is how a chat opens by id; the server render cannot see the mock,
  // finds no such thread, and the client then reads it through the mock.
  await page.goto(`/assistant?thread=${THREAD_ID}`)
}

const moreControl = (page: Page) => page.locator('.kn-tool-more')
const panel = (page: Page) => page.locator('[data-slot=popover-content]')

test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }])
})

test('two chips and a +3 control, with the hidden failure carried by the control', async ({ page }) => {
  await openThread(page)

  await expect(page.locator('.kn-msg footer .kn-tool-chip')).toHaveCount(2)
  await expect(page.locator('.kn-msg footer .kn-tool-chip')).toHaveText([
    'Searched the workspace',
    'Read a page',
  ])
  await expect(moreControl(page)).toHaveText('+3')
  await expect(moreControl(page)).toHaveAccessibleName('3 more tool calls. Includes a failed call')

  // The failure is visible without opening the panel: the count is destructive
  // and carries the cross (#1534's "never hidden" rule).
  await expect(moreControl(page)).toHaveClass(/kn-tool-more-failed/)
  await expect(moreControl(page).locator('svg')).toBeVisible()

  // One row: the two chips and the control share a horizontal band.
  const bands = await page
    .locator('.kn-msg footer .kn-tool-chip, .kn-msg footer .kn-tool-more')
    .evaluateAll((els) => els.map((el) => { const r = el.getBoundingClientRect(); return r.top + r.height / 2 }))
  expect(Math.max(...bands) - Math.min(...bands)).toBeLessThanOrEqual(2)
})

test('two calls show no control at all', async ({ page }) => {
  await openThread(page, TWO_CALLS)

  await expect(page.locator('.kn-msg footer .kn-tool-chip')).toHaveCount(2)
  await expect(moreControl(page)).toHaveCount(0)
})

test('the pointer opens the panel with every call in order, and leaving it closes the panel', async ({ page }) => {
  await openThread(page)

  await moreControl(page).hover()
  await expect(panel(page)).toBeVisible()

  // Every call, in execution order — including the two already inline.
  const rows = panel(page).locator('li')
  await expect(rows).toHaveCount(5)
  await expect(panel(page).locator('li')).toContainText([
    'Searched the workspace',
    'Read a page',
    'Browsed the page tree',
    'Searched the web',
    "Couldn't mark pages outdated",
  ])

  // Every call's raw arguments, in order — not only the ends of the list, and
  // one of them long enough that a row which failed to wrap would widen the
  // panel the scrollWidth assertion below catches.
  await expect(panel(page).locator('li span.font-mono')).toHaveText(TOOL_CALLS.map((c) => c.arguments))

  // The failed row says so in the destructive tone, not only in its word.
  await expect(rows.nth(4)).toHaveClass(/text-destructive/)
  await expect(rows.nth(0)).not.toHaveClass(/text-destructive/)

  // The panel stays inside the viewport, and its own content never widens it:
  // long arguments wrap instead of pushing the popover off-screen.
  const box = (await panel(page).boundingBox())!
  const viewport = page.viewportSize()!
  expect(box.x).toBeGreaterThanOrEqual(0)
  expect(box.y).toBeGreaterThanOrEqual(0)
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1)
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 1)
  expect(await panel(page).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)

  // The pointer leaves the panel and the control: the panel goes with it.
  await page.mouse.move(4, 4)
  await expect(panel(page)).toBeHidden()
})

test('the keyboard opens the panel, and Escape returns to the control', async ({ page }) => {
  await openThread(page)

  await moreControl(page).focus()
  await page.keyboard.press('Enter')
  await expect(panel(page)).toBeVisible()
  await expect(panel(page).locator('li')).toHaveCount(5)

  await page.keyboard.press('Escape')
  await expect(panel(page)).toBeHidden()
  await expect(moreControl(page)).toBeFocused()
})

test('a press toggles the panel', async ({ page }) => {
  await openThread(page)

  await moreControl(page).click()
  await expect(panel(page)).toBeVisible()
  await moreControl(page).click()
  await expect(panel(page)).toBeHidden()
})

// A phone has no hover: there the control is a button, and one tap opens the
// same panel — `(hover: hover)` is what the component asks, so this context
// exercises the touch branch the desktop cases never reach (#1066's split).
test.describe('on a touch screen', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } })

  test('a tap opens the panel, and a second tap closes it', async ({ page }) => {
    await openThread(page)
    await moreControl(page).tap()
    await expect(panel(page)).toBeVisible()
    await expect(panel(page).locator('li')).toHaveCount(5)

    await moreControl(page).tap()
    await expect(panel(page)).toBeHidden()
  })
})
