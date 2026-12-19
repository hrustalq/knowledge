import { expect, test, type Page } from '@playwright/test'

// The per-answer tool footer keeps to one row (#1534): two calls stay inline, a
// `+N` control holds the rest, and a failed call the control hides turns the
// control destructive so the failure is visible without opening it.
//
// Each row names what the call touched instead of printing the model's raw
// arguments (#1598): a page's title, the query, a fetched URL's host and path,
// a repository path. Arguments are still reachable behind the Arguments
// disclosure, and a call the API could not name — an unknown tool, or a thread
// persisted before labels existed — reads as its verb alone.
//
// The conversation is served from here — the thread read is route-mocked — so
// the cases need no model, no provider and no seeded chat.
const THREAD_ID = '6a1f8e63-7c2b-4b9e-8d3f-1c7a2d4e5f60'
const WORKSPACE = '11111111-1111-4111-8111-111111111111'

const QUERY = 'session cookie lifetime and rotation policy across the platform, the browser tab and the revocation path'
const PAGE_TITLE = 'Session cookie lifetime'
const FETCHED = 'docs.example.com/auth/session'
const CODE_PATH = 'apps/api/src/auth/session.ts'

interface MockCall {
  tool: string
  arguments: string
  ok: boolean
  /** The target the API names (#1598); absent for an unknown tool, a failed page read, an old thread. */
  label?: string
}

/**
 * Execution order: two calls the footer draws, four it hides, the fifth one a
 * tool this build does not know and the last one failed. The failed call is
 * labelled: a failure keeps its target, the destructive tone and the cross.
 */
const TOOL_CALLS: MockCall[] = [
  { tool: 'search_knowledge', arguments: JSON.stringify({ query: QUERY, limit: 5 }), ok: true, label: QUERY },
  { tool: 'read_document', arguments: '{"documentId":"11111111-1111-4111-8111-111111110001"}', ok: true, label: PAGE_TITLE },
  { tool: 'web_fetch', arguments: '{"url":"https://docs.example.com/auth/session?utm_source=chat#rotation"}', ok: true, label: FETCHED },
  { tool: 'code_read', arguments: JSON.stringify({ connectorId: 'connector-1', path: CODE_PATH }), ok: true, label: CODE_PATH },
  { tool: 'mystery_tool', arguments: '{"target":"a target this build knows nothing about"}', ok: true },
  { tool: 'mark_outdated', arguments: '{"documentId":"11111111-1111-4111-8111-111111110001","reason":"session lifetime changed"}', ok: false, label: PAGE_TITLE },
]

/** Two calls: the threshold itself, where the footer is unchanged and shows no control. */
const TWO_CALLS = TOOL_CALLS.slice(0, 2)

/** A thread persisted before labels existed: no call carries one. */
const OLD_THREAD_CALLS: MockCall[] = [
  { tool: 'search_knowledge', arguments: '{"query":"session lifetime"}', ok: true },
  { tool: 'read_document', arguments: '{"documentId":"11111111-1111-4111-8111-111111110001"}', ok: true },
]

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
async function openThread(page: Page, toolCalls: MockCall[] = TOOL_CALLS): Promise<void> {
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
const rows = (page: Page) => panel(page).locator('li')

test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }])
})

test('two chips and a +4 control, with the hidden failure carried by the control', async ({ page }) => {
  await openThread(page)

  await expect(page.locator('.kn-msg footer .kn-tool-chip')).toHaveCount(2)
  await expect(page.locator('.kn-msg footer .kn-tool-chip')).toHaveText([
    'Searched the workspace',
    'Read a page',
  ])
  await expect(moreControl(page)).toHaveText('+4')
  await expect(moreControl(page)).toHaveAccessibleName('4 more tool calls. Includes a failed call')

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

test('a control over only successful calls keeps its neutral tone', async ({ page }) => {
  await openThread(page, TOOL_CALLS.slice(0, 4))

  await expect(moreControl(page)).toHaveText('+2')
  await expect(moreControl(page)).toHaveAccessibleName('2 more tool calls')
  // The destructive tone and the cross belong to a hidden failure, not to the
  // control itself: this fixture has none, and both must stay off.
  await expect(moreControl(page)).not.toHaveClass(/kn-tool-more-failed/)
  await expect(moreControl(page).locator('svg')).toHaveCount(0)
})

test('an inline chip names its target in the tooltip, not the raw arguments', async ({ page }) => {
  await openThread(page)

  const chips = page.locator('.kn-msg footer .kn-tool-chip')
  // The visible text stays the verb, so the footer keeps one row and one height.
  await expect(chips.nth(0)).toContainText('Searched the workspace')
  await expect(chips.nth(0)).toHaveAttribute('title', `Searched the workspace · «${QUERY}»`)
  await expect(chips.nth(1)).toHaveAttribute('title', `Read a page · «${PAGE_TITLE}»`)
  // No JSON anywhere on the default reading — attributes included.
  await expect(page.locator('.kn-msg footer [title^="{"]')).toHaveCount(0)
})

test('the pointer opens the panel with every call in order, and leaving it closes the panel', async ({ page }) => {
  await openThread(page)

  await moreControl(page).hover()
  await expect(panel(page)).toBeVisible()

  // Every call, in execution order — including the two already inline.
  await expect(rows(page)).toHaveCount(6)
  await expect(rows(page)).toContainText([
    'Searched the workspace',
    'Read a page',
    'Read a web page',
    'Read a source file',
    'mystery tool',
    "Couldn't mark pages outdated",
  ])

  // The second line names the target (#1598), row by row: the query, the page
  // title, the fetched host and path, the repository path, and — on the failed
  // call — its page. The unknown tool has no target to name and draws none.
  await expect(rows(page).nth(0).locator('.kn-tool-label')).toHaveText(QUERY)
  await expect(rows(page).nth(1).locator('.kn-tool-label')).toHaveText(PAGE_TITLE)
  await expect(rows(page).nth(2).locator('.kn-tool-label')).toHaveText(FETCHED)
  await expect(rows(page).nth(3).locator('.kn-tool-label')).toHaveText(CODE_PATH)
  await expect(rows(page).nth(4).locator('.kn-tool-label')).toHaveCount(0)
  await expect(rows(page).nth(5).locator('.kn-tool-label')).toHaveText(PAGE_TITLE)
  // Visible, not merely in the DOM: the second line a reader sees is the name.
  await expect(rows(page).nth(1).locator('.kn-tool-label')).toBeVisible()
  await expect(rows(page).nth(4)).toContainText('mystery tool')

  // Raw JSON is never the default second line; it waits behind the Arguments
  // disclosure, complete for every call.
  const raw = rows(page).locator('details p')
  await expect(raw).toHaveText(TOOL_CALLS.map((c) => c.arguments))
  await expect(raw.nth(1)).toBeHidden()
  await rows(page).nth(1).locator('summary').click()
  await expect(raw.nth(1)).toBeVisible()
  await expect(raw.nth(1)).toHaveText(TOOL_CALLS[1]!.arguments)

  // The failed row says so in the destructive tone, not only in its word.
  await expect(rows(page).nth(5)).toHaveClass(/text-destructive/)
  await expect(rows(page).nth(0)).not.toHaveClass(/text-destructive/)

  // The panel stays inside the viewport, and its own content never widens it:
  // long labels wrap instead of pushing the popover off-screen.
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

test('a thread persisted before labels shows the verb alone, never the JSON', async ({ page }) => {
  await openThread(page, OLD_THREAD_CALLS)

  const chips = page.locator('.kn-msg footer .kn-tool-chip')
  await expect(chips).toHaveText(['Searched the workspace', 'Read a page'])
  // The tooltip falls back to the verb, not to the arguments that are all the
  // old row actually stored.
  await expect(chips.nth(0)).toHaveAttribute('title', 'Searched the workspace')
  await expect(chips.nth(1)).toHaveAttribute('title', 'Read a page')
  await expect(page.locator('.kn-msg footer [title^="{"]')).toHaveCount(0)
  await expect(moreControl(page)).toHaveCount(0)
})

test('the summary is translated alongside the verb', async ({ context, page, baseURL }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'ru', url: baseURL! }])
  await openThread(page)

  const chips = page.locator('.kn-msg footer .kn-tool-chip')
  await expect(chips).toHaveText(['Поиск выполнен', 'Страница прочитана'])
  await expect(chips.nth(1)).toHaveAttribute('title', `Страница прочитана · «${PAGE_TITLE}»`)

  await moreControl(page).hover()
  await expect(rows(page).nth(3)).toContainText('Прочитал исходный файл')
  await expect(rows(page).nth(3).locator('.kn-tool-label')).toHaveText(CODE_PATH)
  await expect(rows(page).nth(3).locator('summary')).toHaveText('Аргументы')
})

test('the keyboard opens the panel, and Escape returns to the control', async ({ page }) => {
  await openThread(page)

  await moreControl(page).focus()
  await page.keyboard.press('Enter')
  await expect(panel(page)).toBeVisible()
  await expect(rows(page)).toHaveCount(6)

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
// The panel keeps its bounds and its named rows at 390 (#1534, #1598).
test.describe('on a touch screen', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } })

  test('a tap opens the panel, and a second tap closes it', async ({ page }) => {
    await openThread(page)
    await moreControl(page).tap()
    await expect(panel(page)).toBeVisible()
    await expect(rows(page)).toHaveCount(6)
    await expect(rows(page).nth(1).locator('.kn-tool-label')).toHaveText(PAGE_TITLE)

    const box = (await panel(page).boundingBox())!
    const viewport = page.viewportSize()!
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.y).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1)
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 1)

    await moreControl(page).tap()
    await expect(panel(page)).toBeHidden()
  })
})

test('a failed web fetch never says the page was read', async ({ page }) => {
  await openThread(page, [{ tool: 'web_fetch', arguments: '{}', ok: false }])
  await expect(page.locator('.kn-msg footer .kn-tool-chip')).toHaveText('Couldn’t read the page')
})
