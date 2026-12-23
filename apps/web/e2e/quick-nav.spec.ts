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
 * #1620 adds the scope strip and the commands: four tabs with `All` selected on
 * every open, each scope's row kinds, `create` running New page, the template
 * gallery and the ⌘K sheet taking focus over from the palette, a Russian
 * keyword in the Russian catalogue, and the strip's own keyboard path.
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
  // The strip and the group headings share these words (#1620), so the
  // section is asserted by its accessible group name, never by its text.
  const destinationsGroup = page.getByRole('group', { name: 'Destinations' })

  await expect(destinationsGroup).toBeVisible()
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
  await expect(page.getByText('Nothing matches.', { exact: true })).toBeVisible()
  await expect(page.getByRole('option')).toHaveCount(0)
  const none = await settledField(page)
  await expectInsideViewport(page)
  const noneHeight = await dialogHeight(page)

  await input.fill('')
  await expect(destinationsGroup).toBeVisible()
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

    // Empty field: recents lead, commands follow, destinations last, and no
    // page group yet — the strip's tabs carry the same words, so the sections
    // are asserted by their group names.
    await expect(page.getByRole('group', { name: 'Recent' })).toBeVisible()
    await expect(page.getByRole('option', { name: /Deployment guide/ })).toBeVisible()
    await expect(page.getByRole('group', { name: 'Destinations' })).toBeVisible()
    await expect(page.getByRole('group', { name: 'Actions' })).toBeVisible()
    await expect(page.getByRole('group', { name: 'Pages' })).toHaveCount(0)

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

    // Arrow keys move the listbox highlight. `All` leads with the commands
    // (#1620), and a typo can reach one, so walk the highlight down to the page
    // row — the row Enter must open.
    const pageRow = page.getByRole('option', { name: /Installing the stack/ })
    const pageRowId = (await pageRow.getAttribute('id'))!
    expect(pageRowId).toBeTruthy()
    for (let step = 0; step < 3; step += 1) {
      if ((await input.getAttribute('aria-activedescendant')) === pageRowId) break
      await page.keyboard.press('ArrowDown')
    }
    await expect(pageRow).toHaveAttribute('aria-selected', 'true')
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

test.describe('scope strip and commands', () => {
  test.use({ viewport: { width: 1440, height: 900 } })

  test('four tabs, All on every open, and a switch keeps the query while narrowing the list', async ({ page }) => {
    // A visit first: the Pages scope with an empty field is the recents list.
    await page.goto(`/documents/${deployment}`)
    await expect(page.getByRole('heading', { name: 'Deployment guide' }).first()).toBeVisible()
    await openQuickNav(page)

    await expect(page.getByRole('tablist')).toBeVisible()
    await expect(page.getByRole('tab')).toHaveCount(4)
    for (const name of ['All', 'Pages', 'Actions', 'Destinations']) {
      await expect(page.getByRole('tab', { name, exact: true })).toBeVisible()
    }
    await expect(page.getByRole('tab', { name: 'All', exact: true })).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('tabpanel')).toBeVisible()

    await page.getByRole('tab', { name: 'Pages', exact: true }).click()
    await expect(page.getByRole('option', { name: /Deployment guide/ })).toBeVisible()
    await expect(page.getByRole('group', { name: 'Actions' })).toHaveCount(0)
    await expect(page.getByRole('group', { name: 'Destinations' })).toHaveCount(0)

    await page.getByRole('tab', { name: 'All', exact: true }).click()
    const input = page.getByRole('combobox')
    await input.fill('deployment')
    await expect(page.getByRole('option', { name: /Deployment guide/ })).toBeVisible()
    const before = await input.boundingBox()

    await page.getByRole('tab', { name: 'Destinations', exact: true }).click()
    await expect(page.getByRole('tab', { name: 'Destinations', exact: true })).toHaveAttribute('aria-selected', 'true')
    // The query survives the switch; only the list is narrowed.
    await expect(input).toHaveValue('deployment')
    await expect(page.getByRole('option', { name: /Deployment guide/ })).toHaveCount(0)
    // #1609's anchored field holds across a tab switch too.
    expect(await input.boundingBox()).toEqual(before)

    // And this scope really lists destinations: with the field cleared, the
    // rail's own row is there and neither a command nor a page is.
    await input.fill('')
    await expect(page.getByRole('option', { name: 'Settings', exact: true })).toBeVisible()
    await expect(page.getByRole('group', { name: 'Actions' })).toHaveCount(0)
    await expect(page.getByRole('group', { name: 'Pages' })).toHaveCount(0)
  })

  test('the Actions scope lists the whole catalogue and names its empty state', async ({ page }) => {
    await page.goto('/merge-requests')
    await openQuickNav(page)
    await page.getByRole('tab', { name: 'Actions', exact: true }).click()

    await expect(page.getByRole('option')).toHaveCount(6)
    await expect(page.getByRole('group', { name: 'Actions' })).toBeVisible()
    await expect(page.getByRole('group', { name: 'Destinations' })).toHaveCount(0)
    await expect(page.getByRole('option', { name: 'New page from template', exact: true })).toBeVisible()
    await expect(page.getByRole('option', { name: 'Search content', exact: true })).toBeVisible()

    await page.getByRole('combobox').fill('zzzzzzzz')
    await expect(page.getByText('No actions match.', { exact: true })).toBeVisible()
    await expect(page.getByRole('option')).toHaveCount(0)
  })

  test('create finds New page and Enter lands on /create', async ({ page }) => {
    await page.goto('/merge-requests')
    await openQuickNav(page)
    const input = page.getByRole('combobox')
    await input.fill('create')

    await expect(page.getByRole('group', { name: 'Actions' })).toBeVisible()
    await expect(page.getByRole('option', { name: 'New page', exact: true })).toBeVisible()
    // `create` leads with the command, not the project
    const activeId = await input.getAttribute('aria-activedescendant')
    expect(activeId).toBeTruthy()
    await expect(page.locator(`[id="${activeId}"]`)).toHaveText('New page')

    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/\/create$/)
    await expect(page.getByRole('dialog', { name: 'Go to…' })).toHaveCount(0)
  })

  test('every command that navigates lands on its own route', async ({ page }) => {
    const landing: [string, RegExp][] = [
      ['New page', /\/create$/],
      ['Import', /\/upload$/],
      ['New project', /\/projects\/new$/],
      ['Merge requests', /\/merge-requests$/],
    ]
    for (const [label, url] of landing) {
      await page.goto('/')
      await openQuickNav(page)
      await page.getByRole('tab', { name: 'Actions', exact: true }).click()
      await page.getByRole('option', { name: label, exact: true }).click()
      await expect(page).toHaveURL(url)
      await expect(page.getByRole('dialog', { name: 'Go to…' })).toHaveCount(0)
    }
  })

  test('New page from template opens the gallery with the palette gone', async ({ page }) => {
    await page.goto('/')
    await openQuickNav(page)
    await page.getByRole('tab', { name: 'Actions', exact: true }).click()
    await page.getByRole('option', { name: 'New page from template', exact: true }).click()

    await expect(page.getByRole('dialog', { name: 'New page from template' })).toBeVisible()
    await expect(page.getByRole('dialog', { name: 'Go to…' })).toHaveCount(0)
    // The issue's sentence, observed: focus lands in the new surface and not back
    // on the palette's opener. (The gallery's own focus trap would also rescue a
    // stolen focus, so this pins the outcome, not the suppression's mechanism.)
    await expect(page.locator('#global-quick-nav-trigger')).not.toBeFocused()
    const gallery = page.getByRole('dialog', { name: 'New page from template' })
    expect(await gallery.evaluate((el) => el.contains(document.activeElement))).toBe(true)
    // Never two dialogs at once: the palette handed over, it did not stack.
    await expect(page.getByRole('dialog')).toHaveCount(1)
  })

  test('Search content opens the search sheet with its input focused', async ({ page }) => {
    await page.goto('/')
    await openQuickNav(page)
    await page.getByRole('tab', { name: 'Actions', exact: true }).click()
    await page.getByRole('option', { name: 'Search content', exact: true }).click()

    await expect(page.getByRole('dialog', { name: 'Search' })).toBeVisible()
    await expect(page.getByRole('combobox', { name: 'Search query' })).toBeFocused()
    await expect(page.getByRole('dialog', { name: 'Go to…' })).toHaveCount(0)
    await expect(page.getByRole('dialog')).toHaveCount(1)
  })

  test('a Russian keyword finds the command in the Russian catalogue', async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: 'kn_lang', value: 'ru', url: baseURL! }])
    await page.goto('/merge-requests')
    const dialog = page.getByRole('dialog', { name: 'Перейти…' })
    await expect(async () => {
      await page.keyboard.press('Control+p')
      await expect(dialog).toBeVisible({ timeout: 1000 })
    }).toPass({ timeout: 15_000 })

    await expect(page.getByRole('tab', { name: 'Все', exact: true })).toHaveAttribute('aria-selected', 'true')
    const input = page.getByRole('combobox')
    await input.fill('создать')
    await expect(page.getByRole('option', { name: 'Новая страница', exact: true })).toBeVisible()
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/\/create$/)
  })

  test('Tab reaches the strip, arrows change scope, and ↑ hands the field back', async ({ page }) => {
    await page.goto('/merge-requests')
    await openQuickNav(page)
    await expect(page.getByRole('combobox')).toBeFocused()

    await page.keyboard.press('Tab')
    await expect(page.getByRole('tab', { name: 'All', exact: true })).toBeFocused()

    await page.keyboard.press('ArrowRight')
    await expect(page.getByRole('tab', { name: 'Pages', exact: true })).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('tab', { name: 'Pages', exact: true })).toBeFocused()

    await page.keyboard.press('End')
    await expect(page.getByRole('tab', { name: 'Destinations', exact: true })).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('group', { name: 'Destinations' })).toBeVisible()

    await page.keyboard.press('ArrowUp')
    await expect(page.getByRole('combobox')).toBeFocused()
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

  test('the scope strip fits the phone without clipping and switches scope', async ({ page }) => {
    await page.goto('/merge-requests')
    const dialog = page.getByRole('dialog', { name: 'Go to…' })
    await expect(async () => {
      await page.locator('#global-quick-nav-trigger').click()
      await expect(dialog).toBeVisible({ timeout: 1000 })
    }).toPass({ timeout: 15_000 })

    const strip = page.getByRole('tablist')
    await expect(strip.getByRole('tab')).toHaveCount(4)
    const box = (await strip.boundingBox())!
    expect(box.width).toBeLessThanOrEqual(390)
    // At the default text size nothing is clipped: the tabs fit the strip, so
    // it scrolls only when a reader enlarges the text.
    expect(await strip.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)

    await page.getByRole('tab', { name: 'Actions', exact: true }).click()
    await expect(page.getByRole('tab', { name: 'Actions', exact: true })).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('group', { name: 'Actions' })).toBeVisible()
    await expect(page.getByRole('option', { name: 'Search content', exact: true })).toBeVisible()

    // Enlarged text may make the strip scroll — it must never clip a label:
    // the content stays reachable through the strip's own horizontal scroll.
    await page.addStyleTag({ content: 'html { font-size: 32px }' })
    expect(await strip.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)
    expect(await strip.evaluate((el) => getComputedStyle(el).overflowX)).toBe('auto')
  })
})

test.describe('reduced motion', () => {
  test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })

  test('the results still change height and the field still does not move', async ({ page }) => {
    await page.goto('/merge-requests')
    await openQuickNav(page)
    const input = page.getByRole('combobox')
    await expect(page.getByRole('group', { name: 'Destinations' })).toBeVisible()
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

async function chooseAgent(page: Page, query: string, name: string) {
  const palette = await openQuickNav(page)
  const input = palette.getByRole('combobox')
  await input.fill(query)
  await expect(palette.getByRole('option', { name: `Run ${name}`, exact: true })).toBeVisible()
  await input.press('Enter')
  const dialog = page.getByRole('dialog', { name: `Run ${name}` })
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText(`Quick nav ${RUN}`)
  return dialog
}

test('agent aliases allow keyboard selection and cancellation, restoring focus without a launch', async ({ page }) => {
  const launches: string[] = []
  await page.route('**/ai/agents/*/run', (route) => {
    launches.push(route.request().url())
    return route.abort()
  })
  await page.goto('/merge-requests')
  const palette = await openQuickNav(page)
  await palette.getByRole('combobox').fill(`Operations ${RUN}`)
  await palette.getByRole('option', { name: `Operations ${RUN}`, exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${operationsProject}$`))
  const trigger = page.locator('#global-quick-nav-trigger')
  await trigger.focus()
  await openQuickNav(page)
  const input = palette.getByRole('combobox')
  await input.fill('проверить качество')
  await expect(palette.getByRole('option', { name: 'Run Quality auditor' })).toHaveAttribute('aria-selected', 'true')
  await input.press('ArrowDown')
  await expect(palette.getByRole('option', { name: 'Run Reviewer' })).toHaveAttribute('aria-selected', 'true')
  await input.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Run Reviewer' })
  await expect(dialog.getByText('Selected pages')).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Run', exact: true })).toBeDisabled()
  await dialog.getByLabel('Entire workspace').check()
  await expect(dialog.getByRole('button', { name: 'Run', exact: true })).toBeEnabled()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(trigger).toBeFocused()
  expect(launches).toEqual([])
})

for (const width of [1440, 390]) {
  test(`agent confirmation at ${width} keeps the page and note, then opens exactly one run`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 })
    const requests: unknown[] = []
    const id = '11111111-2222-4333-8444-555555555555'
    await page.route('**/ai/agents/*/run', async (route) => {
      expect(route.request().url()).toContain('/arbiter/run')
      requests.push(route.request().postDataJSON())
      const refusal = [
        [429, 'RATE_LIMITED', 'Quota reached'],
        [409, 'CONFLICT', 'Already running'],
        [403, 'FORBIDDEN', 'Editor access required'],
      ] as const
      const response = refusal[requests.length - 1]
      if (response) {
        const [status, code, message] = response
        return route.fulfill({
          status,
          json: {
            statusCode: status,
            code,
            message,
            path: route.request().url(),
            requestId: 'confirmation',
            timestamp: new Date().toISOString(),
          },
        })
      }
      return route.fulfill({ status: 201, json: { id } })
    })
    await page.route('**/ai/agents/arbiter/targets?*', async route => {
      const response = await route.fetch()
      await route.fulfill({ json: { ...await response.json(), effort: 'high', effortLevels: ['low', 'high', 'max'] } })
    })
    await page.goto(`/documents/${deployment}`)
    const dialog = await chooseAgent(page, 'find conflicts', 'Arbiter')
    const effort = dialog.getByRole('combobox', { name: 'Effort for this run' })
    await expect(effort).toContainText('Agent default (High)')
    await effort.click()
    await page.getByRole('option', { name: 'Low', exact: true }).click()
    const remove = dialog.getByRole('button', { name: /Deployment guide/ })
    await expect(remove).toBeVisible()
    const note = dialog.getByRole('textbox', { name: /Note/ })
    await note.fill('Check release instructions')
    const run = dialog.getByRole('button', { name: 'Run', exact: true })
    await expect(run).toBeEnabled()
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    expect(requests).toHaveLength(0)
    for (const [index, message] of ['Quota reached', 'Already running', 'Editor access required'].entries()) {
      await run.click()
      await expect(dialog.getByRole('alert')).toContainText(message)
      await expect(remove).toBeVisible()
      await expect(note).toHaveValue('Check release instructions')
      expect(requests).toHaveLength(index + 1)
    }
    await run.evaluate((button: HTMLButtonElement) => {
      button.click()
      button.click()
    })
    await expect(page).toHaveURL(new RegExp(`/agents/runs/${id}$`))
    expect(requests).toEqual(Array(4).fill({ workspaceId, documentIds: [deployment], effort: 'low', note: 'Check release instructions' }))
  })
}

test('agent repository selection requires an eligible target and never guesses between two', async ({ page }) => {
  await page.goto('/')
  const dialog = await chooseAgent(page, 'document repository', 'Archaeologist')
  await expect(dialog.getByText(/Connect a codebase/)).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Run', exact: true })).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await page.route('**/ai/agents/archaeologist/targets?*', (route) => route.fulfill({
    json: { pages: [], repositories: [{ id: 'a', name: 'Docs' }, { id: 'b', name: 'Code' }] },
  }))
  await chooseAgent(page, 'archaeologist', 'Archaeologist')
  const picker = dialog.getByRole('combobox', { name: 'Repository' })
  await expect(picker).toBeVisible()
  const run = dialog.getByRole('button', { name: 'Run', exact: true })
  await expect(run).toBeDisabled()
  await picker.click()
  await page.getByRole('option', { name: 'Code', exact: true }).click()
  await expect(run).toBeEnabled()
})

test('agent launch cannot widen a missing current page to the workspace', async ({ page }) => {
  await page.route('**/ai/agents/arbiter/targets?*', (route) => route.fulfill({ json: { pages: [], repositories: [] } }))
  await page.goto(`/documents/${deployment}`)
  const dialog = await chooseAgent(page, 'найти конфликты', 'Arbiter')
  await expect(dialog.getByText(/This page is unavailable/)).toBeVisible()
  await expect(dialog.getByLabel('Selected pages')).toBeChecked()
  const run = dialog.getByRole('button', { name: 'Run', exact: true })
  await expect(run).toBeDisabled()
  await dialog.getByLabel('Entire workspace').check()
  await expect(run).toBeEnabled()
  await dialog.getByLabel('Selected pages').check()
  await expect(run).toBeDisabled()
})
