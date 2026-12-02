import { expect, test, type Locator, type Page } from '@playwright/test'
import { API, createChat, createEditorProject, hydrated, openEditorRoster } from './fixtures/editor-ai-panel'

/*
 * The editor AI panel's header names the open chat on its second line (#1537).
 * The panel is 24rem wide and a chat title outruns that line — Russian
 * especially — so the name truncates and the rest of it is unreachable. This
 * gate proves the full name is offered on hover and on keyboard focus, only
 * while the line actually overflows, and that the line re-measures when the
 * chat changes or the panel resizes. The roster's own rows are a different
 * surface (#1535).
 */

/** Wider than the 24rem panel's line at every width it renders at. */
const LONG_TITLE = 'The ingestion worker and the revision DAG when one page is reindexed twice in the same day'
/** Russian runs longer per word: the reason the line truncates in the first place. */
const RU_TITLE = 'Разбор инцидента с очередью, повторными попытками и откатом ревизий'
/** Fits in 24rem and must stay silent — no tooltip, no tab stop. */
const SHORT_TITLE = 'A short chat'

let projectId: string
const threadIds: string[] = []

test.beforeAll(async ({ request }) => {
  projectId = await createEditorProject(request)
  // Oldest first; the roster is newest-first, and all three fit its first window.
  for (const title of [SHORT_TITLE, LONG_TITLE, RU_TITLE]) threadIds.push(await createChat(request, title))
})

test.afterAll(async ({ request }) => {
  for (const id of threadIds) await request.delete(`${API}/v1/assistant/threads/${id}`)
})

/** The header line that names the open chat. */
const subtitleOf = (page: Page) => page.locator('.kn-ai-panel-head p')

/** The panel's three header controls, in DOM order: chats, new chat, close. */
const headerButtons = (page: Page) => page.locator('.kn-ai-panel-head button')

/** Opens one seeded chat from the roster and returns the header line now showing its name. */
async function openChat(page: Page, width: number, title: string): Promise<Locator> {
  const rail = await openEditorRoster(page, width, title)
  await rail.locator('li').filter({ hasText: title }).first().locator('button').first().click()
  const subtitle = subtitleOf(page)
  await expect(subtitle).toHaveText(title)
  return subtitle
}

/** Overflow and the tab stop, read from the rendered line itself. */
function lineState(subtitle: Locator) {
  return subtitle.evaluate((el) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
    tabIndex: el.getAttribute('tabindex'),
    overflow: getComputedStyle(el).overflow,
    textOverflow: getComputedStyle(el).textOverflow,
    whiteSpace: getComputedStyle(el).whiteSpace,
  }))
}

/** The portalled tooltip's box, once its entry animation has settled. */
async function tooltipBox(page: Page, text: string) {
  const tip = page.getByRole('tooltip').filter({ hasText: text })
  await expect(tip).toHaveCount(1)
  await expect(tip).toBeVisible()
  await tip.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished.catch(() => undefined))))
  const box = await tip.boundingBox()
  expect(box).not.toBeNull()
  return { tip, box: box! }
}

/** A tooltip must sit inside the viewport and clear the header's own controls. */
async function expectClearOfChrome(page: Page, box: { x: number; y: number; width: number; height: number }) {
  const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))
  expect(box.x).toBeGreaterThanOrEqual(-0.5)
  expect(box.y).toBeGreaterThanOrEqual(-0.5)
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 0.5)
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 0.5)

  const buttons = await headerButtons(page).evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect()
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
    }),
  )
  expect(buttons).toHaveLength(3)
  for (const b of buttons) {
    const overlaps = box.x < b.right && box.x + box.width > b.left && box.y < b.bottom && box.y + box.height > b.top
    expect(overlaps, `the tooltip covers a header control at ${b.left},${b.top}`).toBe(false)
  }
}

test('a long English title is readable in full on hover, keyboard focus and Escape', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto(`/create?project=${projectId}`)
  await hydrated(page)
  const subtitle = await openChat(page, 1280, LONG_TITLE)

  const line = await lineState(subtitle)
  expect(line.scrollWidth).toBeGreaterThan(line.clientWidth)
  expect(line.overflow).toBe('hidden')
  expect(line.textOverflow).toBe('ellipsis')
  expect(line.whiteSpace).toBe('nowrap')
  expect(line.tabIndex).toBe('0')

  const before = (await subtitle.boundingBox())!
  await subtitle.hover()
  const { tip, box } = await tooltipBox(page, LONG_TITLE)
  await expect(tip).toHaveText(LONG_TITLE)
  await expectClearOfChrome(page, box)
  // The tooltip lives in a portal: the header cannot have moved for it.
  const after = (await subtitle.boundingBox())!
  expect(after.x).toBeCloseTo(before.x, 1)
  expect(after.y).toBeCloseTo(before.y, 1)
  expect(after.width).toBeCloseTo(before.width, 1)
  expect(after.height).toBeCloseTo(before.height, 1)

  // Leaving the line dismisses it.
  await page.mouse.move(4, 4)
  await expect(tip).toBeHidden()

  // Keyboard parity: Shift+Tab from Chats lands on the line, and focus opens
  // the same tooltip — Escape closes it without moving focus; a blur closes it
  // too, and coming back opens it again.
  const history = headerButtons(page).first()
  await history.focus()
  await page.keyboard.press('Shift+Tab')
  await expect(subtitle).toBeFocused()
  await expect(tip).toBeVisible()

  await page.keyboard.press('Escape')
  await expect(tip).toBeHidden()
  await expect(subtitle).toBeFocused()

  // Blur dismissal: the tooltip is open when the line has focus, and Tab away
  // closes it. Re-focus first, because Escape above already closed it.
  await page.keyboard.press('Tab')
  await expect(history).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(subtitle).toBeFocused()
  await expect(tip).toBeVisible()
  await page.keyboard.press('Tab')
  await expect(history).toBeFocused()
  await expect(tip).toBeHidden()
})

test('a Russian title truncates and the tooltip carries the whole name', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto(`/create?project=${projectId}`)
  await hydrated(page)
  const subtitle = await openChat(page, 1280, RU_TITLE)

  const line = await lineState(subtitle)
  expect(line.scrollWidth).toBeGreaterThan(line.clientWidth)
  await subtitle.hover()
  const { tip, box } = await tooltipBox(page, RU_TITLE)
  await expect(tip).toHaveText(RU_TITLE)
  await expectClearOfChrome(page, box)
})

test('a fitting title offers no tooltip and adds no tab stop', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto(`/create?project=${projectId}`)
  await hydrated(page)
  const subtitle = await openChat(page, 1280, SHORT_TITLE)

  const line = await lineState(subtitle)
  expect(line.scrollWidth).toBe(line.clientWidth)
  expect(line.tabIndex).toBeNull()
  await expect(subtitle).toHaveAttribute('data-state', 'closed')

  // Longer than the provider's 400 ms delay: nothing opens for text that fits.
  await subtitle.hover()
  await page.waitForTimeout(700)
  await expect(page.getByRole('tooltip')).toHaveCount(0)

  // And it is not in the keyboard order either.
  const history = headerButtons(page).first()
  await history.focus()
  await page.keyboard.press('Shift+Tab')
  await expect(subtitle).not.toBeFocused()
})

test('switching chats re-evaluates truncation', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto(`/create?project=${projectId}`)
  await hydrated(page)

  // The long chat first: the line is a tab stop.
  const long = await openChat(page, 1280, LONG_TITLE)
  expect((await lineState(long)).tabIndex).toBe('0')

  // Then a fitting one: the same element loses the tab stop without a reload.
  const short = await openChat(page, 1280, SHORT_TITLE)
  await expect(short).not.toHaveAttribute('tabindex', '0')
  const line = await lineState(short)
  expect(line.scrollWidth).toBe(line.clientWidth)

  // And back: truncation returns with the long title.
  const again = await openChat(page, 1280, LONG_TITLE)
  expect((await lineState(again)).tabIndex).toBe('0')
})

test('resizing the panel re-measures the line in both directions', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto(`/create?project=${projectId}`)
  await hydrated(page)
  const subtitle = await openChat(page, 1280, SHORT_TITLE)
  expect((await lineState(subtitle)).tabIndex).toBeNull()

  // The panel's width is its own knob (24rem inline, 92vw in the drawer), so
  // narrowing it is the same reflow a viewport change causes — and nothing but
  // the line's own box changes here.
  await page.locator('.kn-page-editor').evaluate((el) => el.style.setProperty('--kn-ai-w', '12rem'))
  await expect(subtitle).toHaveAttribute('tabindex', '0')
  const narrow = await lineState(subtitle)
  expect(narrow.scrollWidth).toBeGreaterThan(narrow.clientWidth)

  await subtitle.hover()
  const { tip } = await tooltipBox(page, SHORT_TITLE)
  await expect(tip).toHaveText(SHORT_TITLE)

  // Widening it back removes the tab stop and closes the tooltip it opened —
  // the trigger is disabled now, so nothing on it could dismiss the tooltip.
  await page.locator('.kn-page-editor').evaluate((el) => el.style.removeProperty('--kn-ai-w'))
  await expect(subtitle).not.toHaveAttribute('tabindex', '0')
  await expect(tip).toBeHidden()
  const wide = await lineState(subtitle)
  expect(wide.scrollWidth).toBe(wide.clientWidth)
})

test('the phone drawer keeps the tooltip inside the viewport', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 })
  await page.goto(`/create?project=${projectId}`)
  await hydrated(page)
  const subtitle = await openChat(page, 360, LONG_TITLE)

  const line = await lineState(subtitle)
  expect(line.scrollWidth).toBeGreaterThan(line.clientWidth)
  await subtitle.hover()
  const { tip, box } = await tooltipBox(page, LONG_TITLE)
  await expect(tip).toHaveText(LONG_TITLE)
  await expectClearOfChrome(page, box)
})
