import { expect, test, type APIRequestContext, type APIResponse, type Page } from '@playwright/test'

/**
 * The ⌘P quick navigator (#1602), as a keyboard user meets it at 1440 and 390:
 * the chord opens the palette and does not print, Esc hands focus back to the
 * opener, an empty field leads with recents and destinations, Latin and
 * Cyrillic queries find pages in another project, arrows/Enter work, and a
 * page created while the palette is open arrives without a reload.
 *
 * #1609 adds the geometric proof that the palette is anchored: the field's
 * bounding box is identical across empty → one row → many rows → no results →
 * cleared (measured after each height transition settles), the dialog stays
 * inside the viewport, and a reader who asked for reduced motion still gets the
 * height change without the tween.
 *
 * Seeded through the REST routes the app itself reads — no workspace borrowed
 * from whoever ran the stack last, and no page invented in the browser.
 */
const API = process.env.E2E_API_URL ?? 'http://localhost:3000'
const RUN = Date.now().toString(36)
/** How many "many results" pages the fixed-field walk fills the list with (well past `max-h-80`). */
const MANY = 20

let workspaceId = ''
let platformProject = ''
let operationsProject = ''
let installing = ''
let deployment = ''

async function ok(res: APIResponse, what: string): Promise<APIResponse> {
  if (!res.ok()) throw new Error(`${what} answered ${res.status()}: ${await res.text()}`)
  return res
}

async function seedProject(request: APIRequestContext, name: string): Promise<string> {
  const res = await ok(await request.post(`${API}/v1/projects`, { data: { workspaceId, name } }), 'POST /v1/projects')
  return ((await res.json()) as { project: { projectId: string } }).project.projectId
}

async function seedPage(request: APIRequestContext, projectId: string, title: string, parentId?: string): Promise<string> {
  const res = await ok(
    await request.post(`${API}/v1/documents`, {
      data: { workspaceId, projectId, title, visibility: 'workspace', ...(parentId ? { parentId } : {}) },
    }),
    'POST /v1/documents',
  )
  return ((await res.json()) as { documentId: string }).documentId
}

test.beforeAll(async ({ request }) => {
  const created = await ok(await request.post(`${API}/v1/workspaces`, { data: { name: `Quick nav ${RUN}` } }), 'POST /v1/workspaces')
  workspaceId = ((await created.json()) as { workspaceId: string }).workspaceId
  // A fresh workspace's admin is sent to /setup/purpose on every route until
  // it answers; this gate is not about onboarding.
  await ok(
    await request.put(`${API}/v1/workspaces/${workspaceId}/purpose`, { data: { uses: [], disabled: [] } }),
    'PUT /v1/workspaces/:id/purpose',
  )
  platformProject = await seedProject(request, `Platform ${RUN}`)
  operationsProject = await seedProject(request, `Operations ${RUN}`)
  installing = await seedPage(request, platformProject, 'Installing the stack')
  deployment = await seedPage(request, platformProject, 'Deployment guide', installing)
  await seedPage(request, operationsProject, 'Установка окружения')
  // The "many rows" state of the fixed-field walk: one shared word floods the
  // list past its 320 px cap, so the height transition has somewhere to go.
  for (let i = 0; i < MANY; i += 1) await seedPage(request, operationsProject, `Many results ${RUN} ${i}`)
})

test.afterAll(async ({ request }) => {
  if (workspaceId) {
    await request.delete(`${API}/v1/workspaces/${workspaceId}?confirm=${encodeURIComponent(`Quick nav ${RUN}`)}`)
  }
})

test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([
    { name: 'kn_ws', value: workspaceId, url: baseURL! },
    { name: 'kn_lang', value: 'en', url: baseURL! },
  ])
  // The server render reads the cookie; the client's `getWorkspaceId()` reads
  // localStorage. Both are set before the app's first script runs, so the
  // shell, the project roster and the palette all resolve the same tenant.
  await context.addInitScript((id) => {
    try {
      localStorage.setItem('kn_ws', id)
    } catch {
      /* storage unavailable */
    }
  }, workspaceId)
})

/** The palette's dialog, opened by the real chord. Retried while the SSR app is still hydrating. */
async function openQuickNav(page: Page) {
  const dialog = page.getByRole('dialog', { name: 'Go to…' })
  await expect(async () => {
    await page.keyboard.press('Control+p')
    await expect(dialog).toBeVisible({ timeout: 1000 })
  }).toPass({ timeout: 15_000 })
  return dialog
}

function dialogOf(page: Page) {
  return page.getByRole('dialog', { name: 'Go to…' })
}

/** A viewport-space box, as `getBoundingClientRect` reports it. */
interface Box {
  x: number
  y: number
  width: number
  height: number
}

/**
 * The field's box once the results block has stopped resizing. The height
 * transition runs for 0.22 s, so it gets that time first — a stable pair
 * sampled before the tween starts is not a settled state — and then three
 * consecutive equal dialog heights (0.01 px apart) must agree.
 */
async function settledField(page: Page): Promise<Box> {
  await page.waitForTimeout(320)
  let previous = Number.NaN
  let equal = 0
  await expect
    .poll(
      async () => {
        const height = (await dialogOf(page).boundingBox())?.height ?? 0
        equal = Math.abs(height - previous) < 0.01 ? equal + 1 : 0
        previous = height
        return equal >= 2
      },
      { timeout: 5_000, intervals: [60, 60, 80, 100] },
    )
    .toBe(true)
  const field = await page.getByRole('combobox').boundingBox()
  expect(field).not.toBeNull()
  return field!
}

/** The top edge is anchored at both widths: a resized list may move the bottom, never the frame. */
async function expectInsideViewport(page: Page) {
  const { width, height } = page.viewportSize()!
  const box = (await dialogOf(page).boundingBox())!
  expect(box.x).toBeGreaterThanOrEqual(0)
  expect(box.y).toBeGreaterThanOrEqual(0)
  expect(box.x + box.width).toBeLessThanOrEqual(width + 0.5)
  expect(box.y + box.height).toBeLessThanOrEqual(height + 0.5)
}

async function dialogHeight(page: Page): Promise<number> {
  return (await dialogOf(page).boundingBox())!.height
}

/*
 * The palette's height on every animation frame. Sampling starts before a
 * query changes and stops after the block settles, so a value strictly between
 * the two heights proves the tween ran; the reduced-motion case must have none.
 */
async function startHeightSampler(page: Page) {
  await page.evaluate(() => {
    const dialog = document.querySelector('[data-slot="dialog-content"]')
    if (!dialog) throw new Error('the palette is not open')
    const samples: number[] = []
    let running = true
    ;(window as unknown as { __quickNavFrames: { samples: number[]; stop: () => void } }).__quickNavFrames = {
      samples,
      stop: () => (running = false),
    }
    const tick = () => {
      samples.push(dialog.getBoundingClientRect().height)
      if (running) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
}

async function stopHeightSampler(page: Page): Promise<number[]> {
  return page.evaluate(() => {
    const store = (window as unknown as { __quickNavFrames: { samples: number[]; stop: () => void } }).__quickNavFrames
    store.stop()
    return store.samples
  })
}

/**
 * Walk the states #1609 names — empty, one row, many rows, no results, cleared
 * — and prove the field's box is identical at every settle while the results
 * block's height is what actually changes (and animates, on the way from one
 * row to many).
 */
async function holdFieldStill(page: Page) {
  const input = page.getByRole('combobox')

  await expect(page.getByText('Destinations', { exact: true })).toBeVisible()
  const empty = await settledField(page)
  await expectInsideViewport(page)

  await input.fill('deployment')
  await expect(page.getByRole('option', { name: /Deployment guide/ })).toBeVisible()
  await expect(page.getByRole('option')).toHaveCount(1)
  const one = await settledField(page)
  await expectInsideViewport(page)
  const oneHeight = await dialogHeight(page)

  await startHeightSampler(page)
  await input.fill('many')
  await expect(page.getByRole('option')).toHaveCount(MANY)
  const many = await settledField(page)
  await expectInsideViewport(page)
  const manyHeight = await dialogHeight(page)
  const frames = await stopHeightSampler(page)

  // The list kept its own scroll: the capped content is taller than its box.
  const list = page.getByRole('listbox')
  expect(await list.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)

  await input.fill('zzzzzzzz')
  await expect(page.getByText('No pages or destinations match.', { exact: true })).toBeVisible()
  await expect(page.getByRole('option')).toHaveCount(0)
  const none = await settledField(page)
  await expectInsideViewport(page)
  const noneHeight = await dialogHeight(page)

  await input.fill('')
  await expect(page.getByText('Destinations', { exact: true })).toBeVisible()
  const cleared = await settledField(page)
  await expectInsideViewport(page)

  expect(one).toEqual(empty)
  expect(many).toEqual(empty)
  expect(none).toEqual(empty)
  expect(cleared).toEqual(empty)
  // And the height really was the results block's, not a fixed box.
  expect(manyHeight).toBeGreaterThan(oneHeight + 40)
  expect(manyHeight).toBeGreaterThan(noneHeight + 40)
  // With animation on, the block passes through intermediate heights.
  expect(frames.some((height) => height > oneHeight + 2 && height < manyHeight - 2)).toBe(true)
}

test.describe('desktop 1440', () => {
  test.use({ viewport: { width: 1440, height: 900 } })

  test('⌘P opens the palette, suppresses print, and Esc returns focus to the opener', async ({ page }) => {
    await page.goto(`/documents/${deployment}`)
    await expect(page.getByRole('heading', { name: 'Deployment guide' }).first()).toBeVisible()

    // Wait for hydration before leaving: the visit only counts as a recent once
    // the page's own watcher ran on the client. Opening the palette is the
    // cheapest proof that the app is interactive.
    await openQuickNav(page)
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog', { name: 'Go to…' })).toBeHidden()

    // A route other than the page just opened, so the empty state's recents
    // have to come from the device rather than from the page under the dialog.
    await page.goto('/merge-requests')

    await page.evaluate(() => {
      ;(window as unknown as { __quickNavPrint: boolean | null }).__quickNavPrint = null
      window.addEventListener('keydown', (event) => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'p') {
          // Read the flag after every handler ran: the app's listener may be
          // registered after this one, and only then does preventDefault stick.
          setTimeout(() => {
            ;(window as unknown as { __quickNavPrint: boolean | null }).__quickNavPrint = event.defaultPrevented
          }, 0)
        }
      })
    })

    // Focus the topbar trigger, then open with the chord: the opener is the
    // button, which is what Esc must return focus to (not the page body). The
    // palette was already opened once above, so the listener is attached and
    // focusing the trigger will survive.
    const trigger = page.locator('#global-quick-nav-trigger')
    const dialog = await openQuickNav(page)
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await trigger.focus()
    await page.keyboard.press('Control+p')
    await expect(dialog).toBeVisible()

    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __quickNavPrint: boolean | null }).__quickNavPrint))
      .toBe(true)

    // Empty field: recents lead, destinations follow, and no page group yet.
    await expect(page.getByText('Recent', { exact: true })).toBeVisible()
    await expect(page.getByRole('option', { name: /Deployment guide/ })).toBeVisible()
    await expect(page.getByText('Destinations', { exact: true })).toBeVisible()
    await expect(page.getByText('Pages', { exact: true })).toHaveCount(0)

    // No double fire: the search sheet stayed shut.
    await expect(page.getByRole('dialog', { name: 'Search' })).toHaveCount(0)

    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(trigger).toBeFocused()

    // "/" still opens content search, and not the palette.
    await page.keyboard.press('/')
    await expect(page.getByRole('dialog', { name: 'Search' })).toBeVisible()
    await expect(page.getByRole('dialog', { name: 'Go to…' })).toHaveCount(0)
  })

  test('a Cyrillic query and a Latin query both reach pages in another project, arrows and Enter open one', async ({ page }) => {
    await page.goto('/merge-requests')
    await openQuickNav(page)
    const input = page.getByRole('combobox')
    await expect(input).toBeFocused()

    await input.fill('устн')
    const cyrillicRow = page.getByRole('option', { name: /Установка окружения/ })
    await expect(cyrillicRow).toBeVisible()
    // The project and trail meta is drawn, not only the title.
    await expect(cyrillicRow).toContainText(`Operations ${RUN}`)

    // `istn` is out: #1604's threshold 0.4 rejects it, and 0.5 — the value it
    // needs — would also admit the out-of-order `ba` → "ab". `stakc` is a real
    // transposition the same title carries.
    await input.fill('stakc')
    const latinRow = page.getByRole('option', { name: /Installing the stack/ })
    await expect(latinRow).toBeVisible()
    await expect(latinRow).toContainText(`Platform ${RUN}`)

    // Arrow keys move the listbox highlight; the page group sits above the
    // destinations, so ↑ returns to the page row Enter should open.
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('ArrowUp')
    const activeId = await input.getAttribute('aria-activedescendant')
    expect(activeId).toBeTruthy()
    const activeRow = page.locator(`[id="${activeId}"]`)
    await expect(activeRow).toHaveAttribute('aria-selected', 'true')
    await expect(activeRow).toContainText('Installing the stack')
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(new RegExp(`/documents/${installing}$`))
    await expect(page.getByRole('dialog', { name: 'Go to…' })).toHaveCount(0)
  })

  test('a page created while the palette is open is found without a reload', async ({ page, request }) => {
    await page.goto('/merge-requests')
    await openQuickNav(page)
    const input = page.getByRole('combobox')
    await expect(input).toBeFocused()

    const title = `Fresh page ${RUN}`
    await seedPage(request, operationsProject, title)

    // The index is invalidated by the document event and refetched while the
    // palette holds it; no navigation happens between create and find.
    await input.fill('fresh')
    await expect(page.getByRole('option', { name: new RegExp(title) })).toBeVisible({ timeout: 10_000 })
  })

  test('the field holds still while the results resize, and the dialog stays inside the viewport', async ({ page }) => {
    await page.goto('/merge-requests')
    await openQuickNav(page)
    await expect(page.getByRole('combobox')).toBeFocused()
    await holdFieldStill(page)
  })
})

test.describe('phone 390', () => {
  test.use({ viewport: { width: 390, height: 800 } })

  test('the palette fits the phone and the keyboard path works', async ({ page }) => {
    await page.goto('/merge-requests')
    const dialog = page.getByRole('dialog', { name: 'Go to…' })
    // The trigger's click handler exists once the SSR app has hydrated; a
    // click that lands before it does nothing, so retry until the dialog shows.
    await expect(async () => {
      await page.locator('#global-quick-nav-trigger').click()
      await expect(dialog).toBeVisible({ timeout: 1000 })
    }).toPass({ timeout: 15_000 })
    const box = await dialog.boundingBox()
    expect(box!.width).toBeLessThanOrEqual(390)
    expect(box!.width).toBeGreaterThanOrEqual(300)

    const input = page.getByRole('combobox')
    await expect(input).toBeFocused()
    await input.fill('deploy')

    const row = page.getByRole('option', { name: /Deployment guide/ })
    await expect(row).toBeVisible()
    await expect(row).toContainText('Installing the stack')
    await page.keyboard.press('Home')
    await expect(input).toHaveAttribute('aria-activedescendant', /.+/)
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(new RegExp(`/documents/${deployment}$`))
  })

  test('the field holds still while the results resize, and the dialog stays inside the viewport', async ({ page }) => {
    await page.goto('/merge-requests')
    await openQuickNav(page)
    await expect(page.getByRole('combobox')).toBeFocused()
    await holdFieldStill(page)
  })
})

test.describe('reduced motion', () => {
  test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })

  test('the results still change height and the field still does not move', async ({ page }) => {
    await page.goto('/merge-requests')
    await openQuickNav(page)
    const input = page.getByRole('combobox')
    await expect(page.getByText('Destinations', { exact: true })).toBeVisible()
    const empty = await settledField(page)

    await input.fill('deployment')
    await expect(page.getByRole('option')).toHaveCount(1)
    const one = await settledField(page)
    const oneHeight = await dialogHeight(page)

    await startHeightSampler(page)
    await input.fill('many')
    await expect(page.getByRole('option')).toHaveCount(MANY)
    const many = await settledField(page)
    const manyHeight = await dialogHeight(page)
    const frames = await stopHeightSampler(page)

    // The tween is off, not the height change: the results block still grows
    // (and the dialog with it), without a height between the two states.
    expect(manyHeight).toBeGreaterThan(oneHeight + 40)
    expect(many).toEqual(empty)
    expect(one).toEqual(empty)
    expect(frames.length).toBeGreaterThan(1)
    expect(frames.every((height) => height <= oneHeight + 0.5 || height >= manyHeight - 0.5)).toBe(true)
    await expectInsideViewport(page)
  })
})
