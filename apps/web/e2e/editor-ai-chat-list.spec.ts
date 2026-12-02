import { expect, test, type Locator, type Page } from '@playwright/test'

// The editor's AI panel shows the chat roster in place of the chat (#1535).
// The rail is the one the /assistant page owns — 16rem wide with its own
// divider there — and embedded it has to take the host's width instead: fixed,
// it left a strip beside the list inside the 24rem panel, and the roster's
// scroller (the virtualizer names only overflow-y, so x computes to auto) could
// pan sideways the moment a row outgrew it. This gate measures both placements
// at the widths the panel appears at: a drawer below 1280, inline from there.
const API = process.env.E2E_API_URL ?? 'http://localhost:3000'
const WORKSPACE = '11111111-1111-4111-8111-111111111111'
/**
 * Wider than the rail can ever be: truncation, not overflow, is what must happen.
 * Seeded last, so it is the newest row — the virtualizer's first window renders
 * the top of the roster, and a row below it is not in the DOM at all.
 */
const LONG_TITLE = 'The ingestion worker and the revision DAG when one page is reindexed twice in the same day'
/** No spaces and no hyphens — a single long word truncates just as well. */
const UNBROKEN_TITLE = 'Supercalifragilisticexpialidocious'.repeat(3)
/** Oldest of the seeded rows: below the virtualizer's first window, so it only exists once the list scrolls. */
const SHORT_TITLE = 'A short chat'
/** Enough rows that the roster is taller than the panel — what makes the scroll real. */
const FILLERS = 28

let projectId: string
const threadIds: string[] = []

test.beforeAll(async ({ request }) => {
  const project = await request.post(`${API}/v1/projects`, {
    data: { workspaceId: WORKSPACE, name: `AI panel ${Date.now()}` },
  })
  expect(project.ok()).toBe(true)
  ;({ project: { projectId } } = await project.json())
  // Oldest first: the panel's roster is newest-first, so the two long rows land
  // in the virtualizer's first window and SHORT_TITLE stays below it.
  const titles = [
    SHORT_TITLE,
    ...Array.from({ length: FILLERS }, (_, i) => `Roster row ${i + 1} for the scrolling case`),
    UNBROKEN_TITLE,
    LONG_TITLE,
  ]
  for (const title of titles) {
    const created = await request.post(`${API}/v1/assistant/threads`, { data: { workspaceId: WORKSPACE, title } })
    expect(created.ok()).toBe(true)
    threadIds.push((await created.json()).thread.id)
  }
})

// The roster is per person, so a run that leaves its rows behind fills the
// next one's list; the project stays, as every editor spec's seeding does.
test.afterAll(async ({ request }) => {
  for (const id of threadIds) await request.delete(`${API}/v1/assistant/threads/${id}`)
})

/** The app is mounted: Vue stamps its app on the container it mounted into, so this is hydration, not SSR. */
async function hydrated(page: Page) {
  await page.waitForFunction(() =>
    Boolean((document.querySelector('#app') as unknown as { __vue_app__?: unknown } | null)?.__vue_app__),
  )
}

/** Opens the AI panel on the roster and returns the rail. */
async function openRoster(page: Page, width: number): Promise<Locator> {
  if (width >= 768) {
    await page.locator('.kn-ai-toggle').click()
  } else {
    // The toolbar folds the AI button into More on a phone-width bar (#681).
    await page.getByRole('button', { name: 'More actions' }).click()
    await page.getByRole('menuitem', { name: 'Assistant' }).click()
  }
  const panel = page.locator('.kn-ai-panel')
  await expect(panel).toBeVisible()
  await panel.getByRole('button', { name: 'Chats', exact: true }).click()
  const rail = panel.locator('.kn-ai-threads')
  await expect(rail.locator('li').filter({ hasText: LONG_TITLE })).toHaveCount(1)
  return rail
}

/** One read over the rail, its scroller, the long row's label and its action. */
function measureRoster(rail: Locator, title: string) {
  return rail.evaluate((el, titleText) => {
    const rect = (node: Element | null) => {
      if (!node) return null
      const r = (node as HTMLElement).getBoundingClientRect()
      return { left: r.left, right: r.right, width: r.width }
    }
    const panel = el.closest('.kn-ai-panel') as HTMLElement | null
    const editor = el.closest('.kn-page-editor') as HTMLElement | null
    const scroller = el.querySelector('.quiet-scroll') as HTMLElement
    const row = Array.from(el.querySelectorAll('li')).find((li) => (li.textContent ?? '').includes(titleText))
    const label = row?.querySelector('span.truncate') as HTMLElement | null | undefined
    const labelStyle = label ? getComputedStyle(label) : null
    return {
      viewport: window.innerWidth,
      pageScroll: document.documentElement.scrollWidth,
      panel: panel ? { ...rect(panel)!, clientWidth: panel.clientWidth } : null,
      /** The panel's declared width, which the slot and the drawer both read. */
      widthVar: editor ? getComputedStyle(editor).getPropertyValue('--kn-ai-w').trim() : null,
      rail: { ...rect(el)!, borderRight: parseFloat(getComputedStyle(el).borderRightWidth) },
      scroller: {
        ...rect(scroller)!,
        clientWidth: scroller.clientWidth,
        scrollWidth: scroller.scrollWidth,
        overflowX: getComputedStyle(scroller).overflowX,
      },
      label: label
        ? {
            ...rect(label)!,
            scrollWidth: label.scrollWidth,
            clientWidth: label.clientWidth,
            overflow: labelStyle!.overflow,
            whiteSpace: labelStyle!.whiteSpace,
            textOverflow: labelStyle!.textOverflow,
          }
        : null,
      action: rect(row?.querySelector('button[aria-label^="Actions for"]') ?? null),
    }
  }, title)
}

for (const width of [360, 768, 1280, 1440]) {
  test(`the roster fills the panel and stays inside it at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    await page.goto(`/create?project=${projectId}`)
    await hydrated(page)
    const rail = await openRoster(page, width)
    const m = await measureRoster(rail, LONG_TITLE)

    // Nothing on the page pans horizontally: the panel is part of the column.
    expect(m.pageScroll).toBeLessThanOrEqual(m.viewport)
    // The rail is the host's width, not a 16rem column with a divider in it.
    expect(m.panel).not.toBeNull()
    expect(m.rail.borderRight).toBe(0)
    expect(m.rail.width).toBeGreaterThanOrEqual(m.panel!.clientWidth - 1)
    expect(Math.abs(m.rail.right - m.panel!.right)).toBeLessThanOrEqual(1)
    // The roster itself cannot be panned and has nothing to pan to.
    expect(m.scroller.overflowX).toBe('hidden')
    expect(m.scroller.scrollWidth).toBeLessThanOrEqual(m.scroller.clientWidth + 1)
    // The panel keeps its 24rem contract: inline there, and below it the drawer's
    // own min(24rem, 92vw) — the slot was not widened to make the rail fit.
    expect(m.widthVar).toBe('24rem')
    const expected = Math.min(384, m.viewport * 0.92)
    expect(m.panel!.width).toBeGreaterThanOrEqual(expected - 1)
    expect(m.panel!.width).toBeLessThanOrEqual(expected + 1)
    // A long title truncates inside the rail rather than widening the row.
    expect(m.label).not.toBeNull()
    expect(m.label!.scrollWidth).toBeGreaterThan(m.label!.clientWidth)
    expect(m.label!.textOverflow).toBe('ellipsis')
    expect(m.label!.whiteSpace).toBe('nowrap')
    expect(m.label!.overflow).toBe('hidden')
    expect(m.label!.right).toBeLessThanOrEqual(m.rail.right + 0.5)
    // The row's hover action stays inside the rail too.
    expect(m.action).not.toBeNull()
    expect(m.action!.right).toBeLessThanOrEqual(m.rail.right + 0.5)
    // The panel's own chrome is where it was; the slot keeps its 24rem.
    expect((await page.locator('.kn-ai-panel-head').boundingBox())?.height).toBe(48)
  })
}

test('the long row still opens, renames and deletes from inside the panel', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto(`/create?project=${projectId}`)
  await hydrated(page)
  const rail = await openRoster(page, 1280)
  const row = rail.locator('li').filter({ hasText: LONG_TITLE }).first()

  await row.hover()
  const trigger = row.getByRole('button', { name: /^Actions for/ })
  await expect(trigger).toBeVisible()
  await trigger.click()
  await expect(page.getByRole('menuitem', { name: 'Rename' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Delete' })).toBeVisible()
  const menu = await page.locator('[role="menu"]').first().boundingBox()
  expect(menu).not.toBeNull()
  expect(menu!.x).toBeGreaterThanOrEqual(0)
  expect(menu!.x + menu!.width).toBeLessThanOrEqual(1280)
  await page.keyboard.press('Escape')

  // Picking a chat returns the panel to the conversation, composer included.
  await row.locator('button').first().click()
  await expect(page.locator('.kn-ai-panel .kn-ai-threads')).toHaveCount(0)
  await expect(page.locator('.kn-ai-panel textarea').first()).toBeVisible()
})

test('the roster still scrolls vertically through the virtualized rows', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto(`/create?project=${projectId}`)
  await hydrated(page)
  const rail = await openRoster(page, 1280)
  const scroller = rail.locator('.quiet-scroll')

  const before = await scroller.evaluate((el) => ({ top: el.scrollTop, client: el.clientHeight, total: el.scrollHeight }))
  expect(before.total).toBeGreaterThan(before.client)
  expect(before.top).toBe(0)
  // The last page of rows is only in the DOM once the virtualizer has scrolled to it.
  await expect(rail.getByText(SHORT_TITLE)).toHaveCount(0)

  await scroller.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await expect.poll(async () => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  await expect(rail.getByText(SHORT_TITLE)).toHaveCount(1)
})

test('the /assistant rail keeps its own 16rem column', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/assistant')
  await hydrated(page)
  const rail = page.locator('div.w-64.shrink-0.border-r').first()
  await expect(rail.locator('li').filter({ hasText: LONG_TITLE })).toHaveCount(1)
  const m = await measureRoster(rail, LONG_TITLE)
  expect(m.rail.width).toBe(256)
  expect(m.rail.borderRight).toBe(1)
  expect(m.scroller.scrollWidth).toBeLessThanOrEqual(m.scroller.clientWidth + 1)
  expect(m.label!.scrollWidth).toBeGreaterThan(m.label!.clientWidth)
  expect(m.action!.right).toBeLessThanOrEqual(m.rail.right + 0.5)
})

test('the mobile sheet shows the roster inside the sheet', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/assistant')
  await hydrated(page)
  await page.getByRole('button', { name: 'Browse chats' }).click()
  const sheet = page.locator('[role="dialog"]').first()
  await expect(sheet).toBeVisible()
  // The sheet slides in; measure it settled, not mid-transition.
  await expect.poll(async () => Math.round((await sheet.boundingBox())?.x ?? -1)).toBe(0)
  const rail = sheet.locator('div.w-full.min-w-0:has(ul)').first()
  await expect(rail.locator('li').filter({ hasText: LONG_TITLE })).toHaveCount(1)
  const m = await measureRoster(rail, LONG_TITLE)
  const sheetBox = await sheet.boundingBox()
  expect(m.rail.borderRight).toBe(0)
  expect(m.rail.width).toBeGreaterThanOrEqual(sheetBox!.width - 2)
  expect(m.scroller.overflowX).toBe('hidden')
  expect(m.scroller.scrollWidth).toBeLessThanOrEqual(m.scroller.clientWidth + 1)
  expect(m.label!.scrollWidth).toBeGreaterThan(m.label!.clientWidth)
  expect(m.action!.right).toBeLessThanOrEqual(m.rail.right + 0.5)
})
