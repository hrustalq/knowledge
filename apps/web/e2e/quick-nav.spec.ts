import { expect, test, type APIRequestContext, type APIResponse, type Page } from '@playwright/test'

/**
 * The ⌘P quick navigator (#1602), as a keyboard user meets it at 1440 and 390:
 * the chord opens the palette and does not print, Esc hands focus back to the
 * opener, an empty field leads with recents and destinations, Latin and
 * Cyrillic queries find pages in another project, arrows/Enter work, and a
 * page created while the palette is open arrives without a reload.
 *
 * Seeded through the REST routes the app itself reads — no workspace borrowed
 * from whoever ran the stack last, and no page invented in the browser.
 */
const API = process.env.E2E_API_URL ?? 'http://localhost:3000'
const RUN = Date.now().toString(36)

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
})
