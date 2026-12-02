import { expect, test, type Page } from '@playwright/test'

// The per-answer source footer keeps to one row (#1460): three chips inline, a
// `+N` control for the rest, and the hidden sources behind a popover that opens
// on hover, on a press and from the keyboard.
//
// The conversation is served from here — the thread read is route-mocked — so
// the case needs no model, no provider and no seeded chat: the answer, its
// citation markers and five sources of all three kinds are enough.
const THREAD_ID = '5f0f7f52-6b1a-4a8d-9c1e-0b6a1c2d3e4f'
const WORKSPACE = '11111111-1111-4111-8111-111111111111'

/** One of each kind, in the answer's own citation order: page, web, chat, page, web. */
const SOURCES = [
  {
    documentId: '11111111-1111-4111-8111-111111110001',
    title: 'Session expiry and refresh',
    headingPath: ['Auth', 'Session expiry'],
    cite: 'S1',
    revisionNumber: 7,
    changedAt: '2026-11-20T09:00:00.000Z',
    verification: 'verified',
  },
  {
    kind: 'web',
    url: 'https://example.com/security/sessions',
    site: 'example.com',
    title: 'How long a session cookie lives',
    cite: 'S2',
    snippet: 'A session cookie outlives the tab that created it.',
    fetchedAt: '2026-11-28T10:00:00.000Z',
  },
  {
    kind: 'chat',
    chunkId: 'chunk-1',
    bindingId: 'binding-1',
    title: 'Platform team, release week',
    url: null,
    firstAt: '2026-11-27T09:00:00.000Z',
    lastAt: '2026-11-27T10:30:00.000Z',
    snippet: 'we rotate the keys on the first monday',
    cite: 'S3',
  },
  {
    documentId: '11111111-1111-4111-8111-111111110004',
    title: 'Backup retention policy for the write-ahead log and its off-site copies',
    headingPath: ['Operations', 'Backups'],
    cite: 'S4',
    revisionNumber: 3,
    changedAt: '2026-11-10T12:00:00.000Z',
    verification: 'outdated',
  },
  {
    kind: 'web',
    url: 'https://status.example.com/incidents/2026-11-28',
    site: 'status.example.com',
    title: 'Write-ahead log replication lag — incident report and the follow-up actions',
    cite: 'S5',
    fetchedAt: '2026-11-28T18:00:00.000Z',
  },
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

const messages = [
  {
    id: 'message-1',
    threadId: THREAD_ID,
    role: 'user',
    content: 'How long does a session last, and what happens to the logs?',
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
    content:
      'A session lasts thirty minutes from sign-in. [S1] A cookie outlives the tab that created it. [S2] ' +
      'The platform team turns the keys every Monday. [S3] The write-ahead log keeps seven days. [S4] ' +
      'Replication lagged for six minutes during the incident. [S5]',
    toolCalls: [],
    sources: SOURCES,
    uiBlocks: [],
    prompt: null,
    citations: [],
    confidence: null,
    createdAt: '2026-11-28T10:00:05.000Z',
  },
]

/** Serve the conversation and open it: the roster read so the rail is honest, the detail read for the messages. */
async function openThread(page: Page): Promise<void> {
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

const moreControl = (page: Page) => page.getByRole('button', { name: /more source/ })
const panel = (page: Page) => page.locator('[data-slot=popover-content]')

test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }])
})

test('three chips in one row, and a +2 control for the rest', async ({ page }) => {
  await openThread(page)

  await expect(page.locator('.kn-msg footer .kn-source-chip')).toHaveCount(3)
  await expect(moreControl(page)).toHaveText('+2')
  await expect(moreControl(page)).toHaveAccessibleName('2 more sources')
  // Five citations, three of them drawn: the numbers are one series across both halves.
  await expect(page.locator('.kn-msg footer .kn-cite-no')).toHaveText(['1', '2', '3'])

  // One row: every chip and the control share a horizontal band (a control a
  // pixel shorter still has the same centre)…
  const bands = await page
    .locator('.kn-msg footer .kn-source-chip, .kn-msg footer .kn-source-more')
    .evaluateAll((els) => els.map((el) => { const r = el.getBoundingClientRect(); return r.top + r.height / 2 }))
  expect(Math.max(...bands) - Math.min(...bands)).toBeLessThanOrEqual(2)
  // …and the long titles truncate instead of overflowing it.
  const row = page.locator('.kn-msg footer .flex-nowrap')
  expect(await row.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
})

test('the pointer opens the panel, and leaving it closes the panel', async ({ page }) => {
  await openThread(page)

  await moreControl(page).hover()
  await expect(panel(page)).toBeVisible()
  // Resting on the control still counts as being in it: a small move must not
  // close what the pointer just opened.
  const box = (await moreControl(page).boundingBox())!
  await page.mouse.move(box.x + 2, box.y + box.height / 2)
  await page.waitForTimeout(300)
  await expect(panel(page)).toBeVisible()

  // Every hidden source is there, with its number: the footer's three plus
  // these two are the five the answer cited.
  await expect(panel(page).locator('.kn-source-row')).toHaveCount(2)
  await expect(panel(page).locator('.kn-cite-no')).toHaveText(['4', '5'])

  // The hidden page keeps its link, at the cited section.
  await expect(panel(page).locator('.kn-source-row[href^="/documents/11111111-1111-4111-8111-111111110004"]')).toHaveCount(1)

  // Hovering a hidden row highlights its marker in the answer, and the row's
  // provenance card still opens over the panel.
  const hiddenPage = panel(page).locator('.kn-source-row').first()
  await hiddenPage.hover()
  await expect(page.locator('.kn-cite[data-cite="S4"]')).toHaveClass(/kn-cite-active/)
  await expect(page.locator('[data-slot=hover-card-content]')).toContainText('Backup retention policy')

  // A long title truncates on its own line rather than widening or wrapping the panel.
  const title = hiddenPage.locator('.truncate').first()
  expect(await title.evaluate((el) => getComputedStyle(el).whiteSpace)).toBe('nowrap')
  expect(await panel(page).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  // The row keeps the rail's shape: number and title on one line, host below.
  const lines = await hiddenPage.evaluate((el) => {
    const top = (sel: string) => el.querySelector(sel)!.getBoundingClientRect().top
    return { number: top('.kn-cite-no'), title: top('.kn-source-title') }
  })
  expect(Math.abs(lines.number - lines.title)).toBeLessThanOrEqual(3)

  // The pointer leaves the panel and the cards: the panel goes with it.
  await page.mouse.move(4, 4)
  await expect(panel(page)).toBeHidden()
})

test('a press opens the panel when it is closed, and a second press closes it', async ({ page }) => {
  await openThread(page)

  // Rest the pointer on the control and close the hover-opened panel from the
  // keyboard: the pointer is still on the control, so the press that follows
  // cannot be a hover, and what it does is the click's own toggle.
  await moreControl(page).hover()
  await expect(panel(page)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(panel(page)).toBeHidden()

  await moreControl(page).click()
  await expect(panel(page)).toBeVisible()
  await moreControl(page).click()
  await expect(panel(page)).toBeHidden()
})

test('a press toggles a panel the pointer opened', async ({ page }) => {
  await openThread(page)

  await moreControl(page).hover()
  await expect(panel(page)).toBeVisible()
  // The press is a toggle on every surface: it closes what the pointer opened,
  // and the next press opens it again.
  await moreControl(page).click()
  await expect(panel(page)).toBeHidden()

  await moreControl(page).click()
  await expect(panel(page)).toBeVisible()

  await page.keyboard.press('Escape')
  await expect(panel(page)).toBeHidden()
})

test('the keyboard opens the panel, tabs through its rows, and Escape returns to the control', async ({ page }) => {
  await openThread(page)

  await moreControl(page).focus()
  await page.keyboard.press('Enter')
  await expect(panel(page)).toBeVisible()
  // Focus is let into the panel, not left behind on the control.
  await expect
    .poll(() => page.evaluate(() => !!document.activeElement?.closest('[data-slot=popover-content]')))
    .toBe(true)

  await page.keyboard.press('Tab')
  const focused = page.locator(':focus')
  await expect(focused).toHaveClass(/kn-source-row/)

  // A focused row opens its own provenance card over the panel. Escape
  // dismisses the innermost layer first, so the panel gets the next one.
  //
  // One card, not two: a Tab that moves focus opens the next row's card while
  // the previous one is still inside its 120 ms close, so the page-wide locator
  // answers 2 for that beat and strict mode would fail before the close lands.
  // The count retries past the delay, and "exactly one card is open" is the
  // stronger claim: a card that never closes fails it.
  const card = page.locator('[data-slot=hover-card-content]')
  await expect(card).toHaveCount(1)
  await expect(card).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(card).toBeHidden()
  // The panel survived that press — otherwise the next Escape proves nothing.
  await expect(panel(page)).toBeVisible()

  await page.keyboard.press('Escape')
  await expect(panel(page)).toBeHidden()
  await expect(moreControl(page)).toBeFocused()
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
    await expect(panel(page).locator('.kn-source-row')).toHaveCount(2)

    await moreControl(page).tap()
    await expect(panel(page)).toBeHidden()
  })
})
