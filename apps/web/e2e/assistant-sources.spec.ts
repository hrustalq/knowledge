import { expect, test, type Page } from '@playwright/test'

// The per-answer source footer keeps to one row (#1460): three chips inline, a
// `+N` control for the rest, and the hidden sources behind a popover that opens
// on hover, on a press and from the keyboard.
//
// The right-hand Источники rail (#1536) is the other surface: its rows never
// widen it (a long title or host truncates), and a row's provenance card opens
// beside the rail rather than over the list it belongs to.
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

/**
 * The rail's own fixture: a long Russian page title and a web source whose host
 * and path are long enough to overflow a 18rem rail. Both are rendered as rows
 * in the Источники pane; the answer's markers follow the set it is served with.
 */
const RAIL_SOURCES = [
  {
    documentId: '11111111-1111-4111-8111-111111110011',
    title: 'Регламент согласования изменений в архитектуре платформы и порядок их выкатки на продакшен-контур',
    headingPath: ['Архитектура', 'Регламент согласования'],
    cite: 'S1',
    revisionNumber: 12,
    changedAt: '2026-11-20T09:00:00.000Z',
    verification: 'verified',
  },
  {
    kind: 'web',
    url: 'https://docs.engineering.example.com/handbook/security/sessions/expiry-and-refresh',
    site: 'docs.engineering.example.com',
    title: 'How long a session cookie lives, and what refreshes it while the tab is in the background',
    cite: 'S2',
    snippet: 'A session cookie outlives the tab that created it.',
    fetchedAt: '2026-11-28T10:00:00.000Z',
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
async function openThread(page: Page, sources: unknown[] = SOURCES, content?: string): Promise<void> {
  // The answer's text cites the sources it is served with, so a fixture with a
  // different set (the rail's long-title case) still settles every marker.
  const served =
    sources === SOURCES
      ? messages
      : [
          messages[0],
          {
            ...messages[1],
            content: content ?? sources.map((_, i) => `A point from source ${i + 1}. [S${i + 1}]`).join(' '),
            sources,
          },
        ]
  await page.route('**/v1/assistant/threads**', (route) => {
    if (route.request().method() !== 'GET') return route.continue()
    const url = new URL(route.request().url())
    if (/\/threads\/[^/]+$/.test(url.pathname)) return route.fulfill({ json: { thread, messages: served } })
    return route.fulfill({ json: { threads: [thread], nextCursor: null } })
  })
  // `?thread=` is how a chat opens by id; the server render cannot see the mock,
  // finds no such thread, and the client then reads it through the mock.
  await page.goto(`/assistant?thread=${THREAD_ID}`)
}

const moreControl = (page: Page) => page.getByRole('button', { name: /more source/ })
const panel = (page: Page) => page.locator('[data-slot=popover-content]')

/**
 * The rail row, the rail and the open provenance card, in one evaluate so the
 * three boxes are read at the same moment. The card animates in (`zoom-in-95`);
 * a rect taken mid-animation is 95% of its width, so settle it first.
 */
async function railCardBoxes(page: Page) {
  const card = page.locator('[data-slot=hover-card-content]')
  await card.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished.catch(() => {}))))
  return page.evaluate(() => {
    const rail = document.querySelector('[data-rail=sources]')!.getBoundingClientRect()
    const row = document.querySelector('[data-rail=sources] .kn-source-row')!.getBoundingClientRect()
    const card = document.querySelector('[data-slot=hover-card-content]')!.getBoundingClientRect()
    return {
      railLeft: rail.left,
      rowLeft: row.left,
      rowRight: row.right,
      card: { left: card.left, right: card.right, top: card.top, bottom: card.bottom, width: card.width },
      viewport: { width: innerWidth, height: innerHeight },
    }
  })
}

test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }])
})

test('long document links wrap inside the answer even on a desktop viewport', async ({ page }) => {
  const title = 'ADR-0024 — ' + 'Регламент согласования изменений в архитектуре платформы '.repeat(4).trim()
  await openThread(page, RAIL_SOURCES, `[${title}](/documents/11111111-1111-4111-8111-111111110011)\n\n${'X'.repeat(180)}`)
  const transcript = page.locator('.chat-transcript')
  const link = transcript.getByRole('link', { name: title })
  await expect(link).toBeVisible()
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 })
    await expect(transcript).toHaveCSS('overflow-x', 'hidden')
    expect(await link.evaluate(el => el.clientHeight > parseFloat(getComputedStyle(el).lineHeight) * 1.5)).toBe(true)
    expect(await transcript.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  }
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
  // The panel's rows belong to the footer, so their card keeps the default
  // above/below placement (#1460) — the rail's sideways card (#1536) must not
  // leak into it.
  await expect(page.locator('[data-slot=hover-card-content]')).toHaveAttribute('data-side', /^(top|bottom)$/)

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

// The Источники rail (#1536). It is `hidden xl:flex`, so both widths below are
// ones at which it is actually on screen; a rail that fails to render would
// otherwise pass every measurement by having nothing to measure.
test.describe('the Источники rail', () => {
  for (const width of [1280, 1440]) {
    test(`a long title and host stay inside the rail, and the card opens beside it at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      if (width === 1440) await page.context().addCookies([{ name: 'kn_lang', value: 'ru', url: test.info().project.use.baseURL! }])
      await openThread(page, RAIL_SOURCES)

      const rail = page.locator('[data-rail=sources]')
      const scroller = rail.getByRole('tabpanel')
      const rows = rail.locator('.kn-source-row')
      await expect(rows).toHaveCount(2)
      const hint = rail.getByText(width === 1440 ? /модель уже не видит отрывки/ : /model no longer sees the excerpts/)
      await expect(hint).toBeVisible()
      expect(await hint.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)

      // No horizontal scrollbar and nothing to pan: neither the scroller nor a
      // row has content wider than its own box, and the page does not grow.
      const scrollerWidth = await scroller.evaluate((el) => ({
        overflow: el.scrollWidth - el.clientWidth,
        overflowX: getComputedStyle(el).overflowX,
      }))
      expect(scrollerWidth.overflowX).toBe('hidden')
      expect(scrollerWidth.overflow).toBeLessThanOrEqual(1)
      const rowWidths = await rows.evaluateAll((els) => els.map((el) => el.scrollWidth - el.clientWidth))
      expect(Math.max(...rowWidths)).toBeLessThanOrEqual(1)
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1)

      // The title truncates on the first line. A web row keeps its host — and
      // the path after it — on a second line, indented under the title, and
      // truncates that too instead of widening the row.
      const shapes = await rows.evaluateAll((els) =>
        els.map((el) => {
          const box = el.getBoundingClientRect()
          const title = el.querySelector('.kn-source-title')!
          const host = el.querySelector<HTMLElement>('.kn-site-host')
          const t = title.getBoundingClientRect()
          const h = host?.getBoundingClientRect()
          return {
            titleClipped: title.scrollWidth > title.clientWidth,
            titleInside: t.right <= box.right + 0.5,
            host: host && h
              ? {
                  secondLine: h.top >= t.bottom - 1,
                  inside: h.right <= box.right + 0.5,
                  clipped: host.scrollWidth > host.clientWidth,
                  indent: getComputedStyle(host).paddingLeft,
                }
              : null,
          }
        }),
      )
      expect(shapes.map((s) => s.titleClipped)).toEqual([true, true])
      expect(shapes.every((s) => s.titleInside)).toBe(true)
      expect(shapes.map((s) => !!s.host)).toEqual([false, true])
      expect(shapes[1].host).toMatchObject({ secondLine: true, inside: true, clipped: true, indent: '26px' })

      // The card opens beside the rail: left of it, its right edge at or before
      // the rail's own left edge, and inside the viewport. It never lands above
      // or below the row, where it would cover the rows underneath.
      await rows.first().hover()
      const card = page.locator('[data-slot=hover-card-content]')
      await expect(card).toHaveCount(1)
      await expect(card).toBeVisible()
      await expect(card).toHaveAttribute('data-side', 'left')
      const boxes = await railCardBoxes(page)
      expect(boxes.card.right).toBeLessThanOrEqual(boxes.railLeft)
      expect(boxes.rowLeft - boxes.card.right).toBeCloseTo(9, 0)
      expect(boxes.card.left).toBeGreaterThanOrEqual(0)
      expect(boxes.card.top).toBeGreaterThanOrEqual(0)
      expect(boxes.card.bottom).toBeLessThanOrEqual(boxes.viewport.height)
      expect(boxes.card.width).toBeCloseTo(320, 0)
      // Everything the rail shows is still there, uncovered.
      await expect(rows.nth(1)).toBeVisible()
      await expect(rail.getByText('docs.engineering.example.com', { exact: false })).toBeVisible()

      // The keyboard opens the same card on the same side: the pointer leaves,
      // the card closes, and focus alone brings it back to the left.
      await page.mouse.move(2, 2)
      await expect(card).toBeHidden()
      await rows.first().focus()
      await expect(card).toHaveAttribute('data-side', 'left')
      const focused = await railCardBoxes(page)
      expect(focused.card.right).toBeLessThanOrEqual(focused.railLeft)
      expect(focused.rowLeft - focused.card.right).toBeCloseTo(9, 0)
    })
  }

  // No layout the product can reach puts this rail's left side out of room: it
  // only renders from `xl`, where at least 976px sits to its left. Pin it just
  // right of the shell's 256px sidebar (further left and the sidebar intercepts
  // the pointer) so only 265px remain for a 320px card plus its 9px offset —
  // the collision flip the component delegates to floating-ui is then actually
  // exercised: the card must choose the right side, never turn above/below, and
  // must not clip.
  test('opens to the right when the left has no room, and stays inside the viewport', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 })
    await openThread(page, RAIL_SOURCES)
    const rows = page.locator('[data-rail=sources] .kn-source-row')
    await expect(rows).toHaveCount(2)
    await page.addStyleTag({ content: '[data-rail=sources] { position: fixed; left: 256px; top: 0; height: 100%; }' })

    await rows.first().hover()
    const card = page.locator('[data-slot=hover-card-content]')
    await expect(card).toHaveCount(1)
    await expect(card).toBeVisible()
    await expect(card).toHaveAttribute('data-side', 'right')
    const boxes = await railCardBoxes(page)
    expect(boxes.card.left - boxes.rowRight).toBeCloseTo(9, 0)
    expect(boxes.card.right).toBeLessThanOrEqual(boxes.viewport.width)
    expect(boxes.card.top).toBeGreaterThanOrEqual(0)
    expect(boxes.card.bottom).toBeLessThanOrEqual(boxes.viewport.height)
  })
})

const discovery = {
  kind: 'web', site: 'docs.example', url: 'https://docs.example/manual',
  title: 'Настройка PostgreSQL', retrieval: 'search', cite: 'S1', cited: true,
}

test('reopening a search result or a legacy timestamp never claims a read', async ({ page }) => {
  await openThread(page, [discovery, SOURCES[1]])
  const rail = page.locator('[data-rail=sources]')
  await expect(rail.getByRole('heading', { name: 'Found in search' })).toBeVisible()
  await page.reload()
  const chips = page.locator('.kn-msg footer .kn-source-chip')
  await expect(chips).toHaveCount(2)
  await expect(rail).not.toContainText('Read ')
  await chips.first().hover()
  // The previous card stays mounted during its exit animation.
  const card = page.locator('[data-slot=hover-card-content][data-state=open]')
  await expect(card).toContainText('Found in search · Cited')
  await chips.last().hover()
  await expect(card).toContainText('A session cookie outlives')
  await expect(card).not.toContainText('Read ')
})

test.describe('web provenance on touch screens', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } })

  test('a retrieved page can be uncited', async ({ page }) => {
    await openThread(page, [{ ...discovery, retrieval: 'read', cited: false, fetchedAt: '2026-11-28T10:00:00.000Z' }], 'No sources cited.')
    const chip = page.locator('.kn-msg footer .kn-source-chip')
    await expect(chip.locator('.kn-cite-no')).toHaveCount(0)
    await chip.tap()
    await expect(panel(page)).toContainText('Read ')
    await expect(panel(page)).not.toContainText(/Cited|Found in search/)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1)
  })
})

test('an empty artifacts tab explains which actions will appear', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await openThread(page, [], 'Read !755 for more information.')
  await expect(page.getByRole('heading', { name: thread.title })).toBeVisible()
  const rail = page.locator('[data-rail=sources]')
  await rail.getByRole('tab', { name: 'Artifacts', exact: true }).click()
  await expect(rail).toContainText('Merge requests the assistant opens')
  await expect(rail.getByRole('link')).toHaveCount(0)
})

for (const mobile of [false, true]) {
  test.describe(mobile ? 'mobile artifacts' : 'desktop artifacts', () => {
    test.use(mobile ? { hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } } : { viewport: { width: 1440, height: 900 } })
    test('shows verified writes across pages, preserves the source list and ignores plain mentions', async ({ page }) => {
      await page.context().addCookies([{ name: 'kn_lang', value: mobile ? 'ru' : 'en', url: test.info().project.use.baseURL! }])
      const toolCalls = [
        { tool: 'propose_update', ok: true, label: '!755', arguments: '' },
        { tool: 'read_merge_request', ok: true, label: '!800', arguments: '' },
        { tool: 'capture_decision', ok: false, label: '!801', arguments: '' },
        { tool: 'capture_decision', ok: true, label: '!756', arguments: '' },
      ]
      const reply = { ...messages[1], toolCalls, content: 'See !999 for comparison. [S1]', sources: SOURCES.slice(0, 1) }
      await page.route('**/v1/assistant/threads**', route => route.fulfill({ json:
        new URL(route.request().url()).pathname.endsWith(THREAD_ID)
          ? { thread, messages: [messages[0], reply], earlierMergeRequests: [700, 755] }
          : { threads: [thread], nextCursor: null },
      }))
      const requests: number[] = []
      await page.route('**/v1/merge-requests?*', route => {
        const number = Number(new URL(route.request().url()).searchParams.get('search')?.slice(1))
        requests.push(number)
        const title = number === 755 ? 'Session expiry and token refresh' : 'Регламент согласования изменений в архитектуре платформы и порядок обновления'
        const mr = { number, title, status: number === 755 ? 'merged' : 'open', isDraft: false }
        return route.fulfill({ json: { mergeRequests: number === 700 ? [] : [mr] } })
      })
      await page.goto('/assistant?thread=' + THREAD_ID)
      await expect(page.getByRole('heading', { name: thread.title })).toBeVisible()
      if (mobile) await page.getByRole('button', { name: 'Источники и артефакты' }).tap()
      const rail = page.locator('[data-rail=sources]:visible')
      await expect(rail).toContainText(SOURCES[0].title)
      expect(requests).toEqual([])
      const tab = rail.getByRole('tab', { name: mobile ? /Артефакты 3/ : /Artifacts 3/ })
      if (mobile) await tab.tap()
      else await rail.getByRole('tab', { name: 'Sources' }).press('ArrowRight')
      await expect(tab).toHaveAttribute('aria-selected', 'true')
      const links = rail.getByRole('link')
      await expect(links).toHaveCount(2)
      await expect(links.first()).toHaveAttribute('href', /\/merge-requests\/756$/)
      await expect(links.last()).toHaveAttribute('href', /\/merge-requests\/755$/)
      await expect(links.last()).toContainText('Session expiry')
      await expect(links.last()).toContainText(mobile ? 'Влит' : 'Merged')
      await expect(rail).toContainText('!700')
      await expect(rail).not.toContainText('!999')
      expect(requests.sort()).toEqual([700, 755, 756])
      expect(await rail.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
      await rail.getByRole('tab', { name: mobile ? 'Источники' : 'Sources' }).click()
      await expect(rail).toContainText(SOURCES[0].title)
      if (mobile) {
        await page.keyboard.press('Escape')
        await expect(rail).toBeHidden()
      }
    })
  })
}

test('copy and report are icon actions, and a failed report keeps its explanation for retry', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const reports: unknown[] = []
  await page.route('**/v1/assistant/messages/message-2/report', route => {
    reports.push(route.request().postDataJSON())
    if (reports.length === 1) return route.fulfill({ status: 400, json: { message: 'Try again' } })
    return route.fulfill({ status: 201, json: { feedback: { kind: 'report', messageId: 'message-2', threadId: THREAD_ID } } })
  })
  await openThread(page)
  const thumb = page.getByRole('button', { name: 'Helpful', exact: true })
  const copy = page.getByRole('button', { name: 'Copy Markdown' })
  const report = page.getByRole('button', { name: 'Report reply' })
  await expect(thumb).toBeVisible()
  for (const button of [copy, report]) {
    await expect(button).toHaveText('')
    await expect(button).toHaveCSS('width', await thumb.evaluate(el => getComputedStyle(el).width))
    await expect(button).toHaveCSS('height', await thumb.evaluate(el => getComputedStyle(el).height))
  }
  await copy.press('Enter')
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(messages[1]!.content)
  await report.click()
  const detail = page.getByRole('textbox', { name: 'What went wrong?' })
  const send = page.getByRole('button', { name: 'Send report' })
  await detail.fill('   ')
  await expect(send).toBeDisabled()
  await detail.fill('  The timeout is wrong.  ')
  await send.click()
  await expect(panel(page).getByRole('alert')).toBeVisible()
  await expect(detail).toHaveValue('  The timeout is wrong.  ')
  await send.click()
  await expect(detail).toBeHidden()
  await expect(page.getByText('Report sent', { exact: true })).toBeVisible()
  await expect(thumb).toHaveAttribute('aria-pressed', 'false')
  expect(reports).toEqual(Array(2).fill({ comment: 'The timeout is wrong.', surface: 'assistant' }))
})

test('admins can filter reply reports after filtering votes and inspect both IDs', async ({ page }) => {
  const report = {
    id: 'report-1', kind: 'report', messageId: messages[1]!.id, threadId: THREAD_ID, surface: 'assistant',
    comment: 'Wrong session duration', answerExcerpt: messages[1]!.content, query: messages[0]!.content,
    citedDocuments: [], createdAt: new Date().toISOString(),
  }
  await page.route('**/v1/ai/feedback?*', route => {
    const params = new URL(route.request().url()).searchParams
    const show = params.get('kind') === 'report' && !params.has('rating')
    return route.fulfill({ json: { workspaceId: WORKSPACE, entries: show ? [report] : [], nextCursor: null } })
  })
  await page.goto('/settings/ai/feedback')
  await page.getByRole('button', { name: 'Helpful', exact: true }).click()
  await page.getByRole('button', { name: 'Reply report', exact: true }).click()
  const row = page.getByRole('row').filter({ hasText: report.comment })
  await expect(row).toBeVisible()
  await expect(row).toContainText(THREAD_ID)
  await expect(row).toContainText(report.messageId)
  await row.getByText('Reply excerpt').click()
  await expect(row.getByText(report.answerExcerpt)).toBeVisible()
})
