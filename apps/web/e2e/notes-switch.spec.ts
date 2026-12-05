import { expect, test, type Page } from '@playwright/test'
import type { MePermissionsResponse, NoteSlackLinkResponse, NoteZoomLinkResponse } from '@knowledge/contracts'
import { expectOk, seedWorkspace, switchNotes } from './fixtures/notes'

/*
 * The person's notes switch on /settings/features (#1594, docs/features/88 § The
 * second opt-in is the person's): the block as an admin and as a member meet it,
 * at 1440 and 390, the write's effect on `/me` and the rail, the two in-app
 * links that now point here, and the page the switch left.
 *
 * **The member view is forced in the browser, not by a second API mode.**
 * `AUTH_MODE=none` is an admin principal, so no route can lower the grants: the
 * server renders with the real ones and the client hydrates that store. This
 * spec therefore empties the hydrated grant slot before the app boots and
 * answers `/v1/me/permissions` with `{}` — every action false, a valid
 * `MePermissionsResponse` — which is what the router guard's re-read asks for.
 * The admin cases run on the real grants, unchanged.
 *
 * **The ceiling is a boot flag, so it is its own run.** `.env.example` ships
 * `NOTES_ENABLED=false` and the `coedit-e2e` job lifts it, so the ceiling case
 * cannot run beside the others: it is skipped unless the gate's API was started
 * with `NOTES_ENABLED=false` and `E2E_NOTES_CEILING=1` (the brief's ceiling run,
 * against the same database, whose stored row is already `true`).
 *
 * No note is seeded: the library's rail row is drawn from `/me`, and the note
 * pages draw their switch-off state without reading a note.
 */

const API = process.env.E2E_API_URL ?? 'http://localhost:3000'
const RUN = Date.now().toString(36)

/** The API this run talks to was booted with `NOTES_ENABLED=false`. */
const CEILING = process.env.E2E_NOTES_CEILING === '1'

const HINT = 'This server has no Zoom or Slack app configured, so there is nothing to connect here.'
const UNAVAILABLE: NoteZoomLinkResponse | NoteSlackLinkResponse = {
  available: false,
  connected: false,
  accountLabel: null,
  expiresAt: null,
}
/**
 * The all-false grants answer. `{}` is what the wire accepts — the store reads
 * every action as `grants?.[action] ?? false` — while `MePermissionsResponse`
 * is a full record, so the empty body is cast rather than padded with keys the
 * API would never need to send.
 */
const MEMBER_GRANTS = {} as MePermissionsResponse

/** A note id the switch-off state never reads: with notes off the page draws its way out from `/me` alone. */
const UNREAD_NOTE = '00000000-0000-4000-8000-000000000000'

/** The workspace this gate owns, with its purpose answered (a fresh workspace's admin is sent to /setup/purpose until it is). */
let ownedWorkspace: { workspaceId: string; name: string } | null = null
/** The switch as this run found it — null while unknown; the teardown restores only an observed state. */
let switchWasEnabled: boolean | null = null
/** Every main-frame navigation the page made: a reload is one, so "flipped without a reload" has a measurement. */
let navigations: string[] = []

/** The block's own checkbox: the page has other checkboxes for an admin (the purpose uses, the section list). */
const notesSwitch = (page: Page) => page.locator('section[aria-labelledby="notes-switch"]').getByRole('checkbox')

/**
 * Draw the page as a member (#1594). The two levers are one mechanism: the
 * hydrated grant slot is emptied before the app boots (the `__PINIA__` /
 * `__QUERIES__` write is the only moment the state can be touched), and the
 * route the guard then reads answers `{}`.
 */
async function asMember(page: Page): Promise<void> {
  await page.addInitScript(() => {
    let pinia: Record<string, unknown> | undefined
    Object.defineProperty(window, '__PINIA__', {
      configurable: true,
      get: () => pinia,
      set: (state: Record<string, unknown>) => {
        state.permissions = { grants: null, loadedFor: null }
        pinia = state
      },
    })
    let queries: { queries?: Array<{ queryKey?: unknown[] }> } | undefined
    Object.defineProperty(window, '__QUERIES__', {
      configurable: true,
      get: () => queries,
      set: (state: { queries?: Array<{ queryKey?: unknown[] }> }) => {
        state.queries = (state.queries ?? []).filter((q) => !JSON.stringify(q.queryKey ?? []).includes('/v1/me/permissions'))
        queries = state
      },
    })
  })
  await page.route('**/v1/me/permissions*', (route) => route.fulfill({ json: MEMBER_GRANTS }))
}

/** The ⌘P palette, opened by its chord (a click before hydration does nothing, so retry while the dialog is shut). */
async function openPalette(page: Page) {
  const dialog = page.getByRole('dialog', { name: 'Go to…' })
  await expect(async () => {
    await page.keyboard.press('Control+p')
    await expect(dialog).toBeVisible({ timeout: 1_000 })
  }).toPass({ timeout: 15_000 })
  return dialog
}

/** The document's and the viewport's widths — the brief's own overflow measurement. */
async function overflow(page: Page): Promise<{ document: number; viewport: number }> {
  return page.evaluate(() => ({ document: document.documentElement.scrollWidth, viewport: window.innerWidth }))
}

test.beforeEach(async ({ context, page, baseURL }) => {
  await context.addCookies([
    { name: 'kn_ws', value: ownedWorkspace?.workspaceId ?? '', url: baseURL! },
    { name: 'kn_lang', value: 'en', url: baseURL! },
  ])
  // The server render reads the cookie; the client's `getWorkspaceId()` reads
  // localStorage. Both are set before the app's first script runs, so the shell
  // and the settings page resolve the same tenant.
  await context.addInitScript((id) => {
    try {
      localStorage.setItem('kn_ws', id)
    } catch {
      /* storage unavailable */
    }
  }, ownedWorkspace?.workspaceId ?? '')
  navigations = []
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) navigations.push(frame.url())
  })
})

// A page is closed with its test, so the interception is released while it is
// still alive; `afterAll` below is the data's teardown.
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' })
})

test.beforeAll(async ({ request }) => {
  const me = await expectOk(await request.get(`${API}/v1/me`), 'GET /v1/me')
  // Observed, never assumed: an answer without the field leaves the state
  // unknown, and the teardown then writes nothing.
  const notesEnabled = ((await me.json()) as { notesEnabled?: boolean }).notesEnabled
  switchWasEnabled = typeof notesEnabled === 'boolean' ? notesEnabled : null
  ownedWorkspace = await seedWorkspace(request, `Notes switch gate ${RUN}`)
})

test.afterAll(async ({ request }) => {
  // The workspace this run created is its own to remove.
  if (ownedWorkspace) {
    await request.delete(`${API}/v1/workspaces/${ownedWorkspace.workspaceId}?confirm=${encodeURIComponent(ownedWorkspace.name)}`)
  }
  // The switch is the person's: put back exactly the state this run found,
  // whichever way a failed case left it, and write nothing when the read that
  // would have told us never answered. The ceiling run is the exception — there
  // `/me` reports the effective false and cannot tell the stored row from the
  // ceiling, and the database is the gate's own throwaway.
  if (!CEILING && switchWasEnabled !== null) await switchNotes(request, switchWasEnabled)
})

/* ------------------------------------------------ the page, as each role */

test.describe('the page', () => {
  test.skip(CEILING, 'this database is on the server ceiling; only the ceiling case runs')

  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ] as const) {
    test(`admin at ${width}: the notes block and the workspace form sit on one page`, async ({ page }) => {
      await page.setViewportSize({ width, height })
      await page.goto('/settings/features')

      await expect(page.getByRole('heading', { name: 'Features', level: 1 })).toBeVisible()
      await expect(notesSwitch(page)).toBeVisible()
      await expect(page.getByText('Your notes are in the sidebar, under Notes.')).toBeVisible()
      // The workspace half is the admin's, exactly as before the route opened:
      // the purpose form is there (one form, the page's own) and both of its
      // sections render inside it.
      await expect(page.locator('form')).toHaveCount(1)
      await expect(page.getByRole('heading', { name: 'Purpose', level: 2 })).toBeVisible()
      await expect(page.getByRole('heading', { name: 'Sections', level: 2 })).toBeVisible()
      await expect(page.getByText('Only a workspace admin can change which sections are shown.')).toHaveCount(0)

      const box = await overflow(page)
      expect(box.document, `the page overflows at ${width}px (${box.document} > ${box.viewport})`).toBeLessThanOrEqual(box.viewport)
    })

    test(`member at ${width}: the notes block and the admin-only note, no workspace toggles`, async ({ page }) => {
      await page.setViewportSize({ width, height })
      await asMember(page)
      await page.goto('/settings/features')

      await expect(notesSwitch(page)).toBeVisible()
      await expect(page.getByText('Your notes are in the sidebar, under Notes.')).toBeVisible()
      await expect(page.getByText('Only a workspace admin can change which sections are shown.')).toBeVisible()
      // No workspace control survives the branch: no purpose, no sections and no
      // save, and the notes checkbox is the page's only toggle, not one of a set.
      await expect(page.getByRole('heading', { name: 'Purpose', level: 2 })).toHaveCount(0)
      await expect(page.getByRole('heading', { name: 'Sections', level: 2 })).toHaveCount(0)
      await expect(page.locator('form')).toHaveCount(0)
      await expect(page.getByRole('checkbox')).toHaveCount(1)

      const box = await overflow(page)
      expect(box.document, `the page overflows at ${width}px (${box.document} > ${box.viewport})`).toBeLessThanOrEqual(box.viewport)
    })
  }

  test('the member reaches Features from the settings rail and the ⌘P palette', async ({ page }) => {
    await asMember(page)
    await page.goto('/settings/features')

    // The rail row is the settings-page nav, and the palette lists the same
    // rows as destinations — one list, so a member who may open the page finds
    // it in both surfaces.
    await expect(page.locator('a[href="/settings/features"]').first()).toBeVisible()
    await openPalette(page)
    await expect(page.getByRole('option', { name: /Features/ })).toBeVisible()
    await expect(page.getByRole('dialog', { name: 'Go to…' })).toBeVisible()
  })
})

/* -------------------------------------------------------------- the write */

test.describe('the write', () => {
  test.skip(CEILING, 'this database is on the server ceiling; only the ceiling case runs')

  test('the switch writes PATCH /v1/me/notes, and /me and the rail follow without a reload', async ({ page, request }) => {
    await switchNotes(request, false)
    await page.goto('/settings/features')
    const toggle = notesSwitch(page)
    await expect(toggle).not.toBeChecked()
    await expect(page.locator('a[href="/notes"]')).toHaveCount(0)
    const loads = navigations.length

    const on = page.waitForResponse((res) => res.request().method() === 'PATCH' && res.url().includes('/v1/me/notes'))
    await toggle.click()
    expect((await on).status()).toBe(200)

    // `/me.notesEnabled` is the rail's own source (`AppSidebar`), so the row
    // appearing — with no navigation — is the read-back the criterion asks for.
    await expect(toggle).toBeChecked()
    await expect(page.locator('a[href="/notes"]')).toHaveCount(1)
    await expect(page.getByText('Notes are on.')).toBeVisible()
    await expect(page.getByText('Your notes are in the sidebar, under Notes.')).toBeVisible()
    expect(navigations.length, 'a reload would navigate the page again').toBe(loads)

    await expect(toggle).toBeEnabled()
    const off = page.waitForResponse((res) => res.request().method() === 'PATCH' && res.url().includes('/v1/me/notes'))
    await toggle.click()
    expect((await off).status()).toBe(200)
    await expect(toggle).not.toBeChecked()
    await expect(page.locator('a[href="/notes"]')).toHaveCount(0)
    await expect(page.getByText('Notes are off.')).toBeVisible()
    expect(navigations.length, 'a reload would navigate the page again').toBe(loads)
  })

  test('the two notes links leave for /settings/features', async ({ page, request }) => {
    await switchNotes(request, false)

    // The library's switch-off state carries the link that turns notes on.
    await page.goto('/notes')
    const library = page.getByRole('link', { name: 'Open the notes setting' })
    await expect(library).toHaveAttribute('href', '/settings/features')
    await library.click()
    await expect(page).toHaveURL(/\/settings\/features$/)

    // And a note's own page carries the same way out — no id is read while the
    // switch is off, so a note that does not exist is enough to draw it. The
    // URL assertion is what keeps the library's identical link from standing in
    // for this page's: a redirect back to `/notes` would find the same text.
    await page.goto(`/notes/${UNREAD_NOTE}`)
    await expect(page).toHaveURL(new RegExp(`/notes/${UNREAD_NOTE}$`))
    const detail = page.getByRole('link', { name: 'Open the notes setting' })
    await expect(detail).toHaveAttribute('href', '/settings/features')
    await detail.click()
    await expect(page).toHaveURL(/\/settings\/features$/)

    await switchNotes(request, true)
  })

  test('the switch left /settings/notes, and the page still draws its provider state', async ({ page, request }) => {
    await switchNotes(request, true)
    // Either provider answer is the API's: this case is about the page's own
    // section surviving the switch's departure, not about the cards' flows
    // (`notes-providers.spec.ts` owns those).
    for (const id of ['zoom', 'slack'] as const) {
      await page.route(`**/v1/${id}`, (route) =>
        route.request().method() === 'GET' ? route.fulfill({ json: UNAVAILABLE }) : route.continue(),
      )
    }

    await page.goto('/settings/notes')
    await expect(page.getByRole('heading', { name: 'Notes', level: 1 })).toBeVisible()
    await expect(page.getByRole('checkbox')).toHaveCount(0)
    await expect(page.getByText('Your notes are in the sidebar, under Notes.')).toHaveCount(0)
    await expect(page.getByText(HINT)).toBeVisible()
  })
})

/* -------------------------------------------------------- the server ceiling */

test.describe('the server ceiling', () => {
  test.skip(!CEILING, 'needs an API booted with NOTES_ENABLED=false (E2E_NOTES_CEILING=1)')

  test('a stored true that /me reports false shows the server-off state, never a success toast', async ({ page }) => {
    await page.goto('/settings/features')
    const toggle = notesSwitch(page)
    // The click stores `true` (whatever the row held), while the ceiling keeps
    // `/me` reporting the effective false — the state the person sees.
    await expect(toggle).not.toBeChecked()

    const sent = page.waitForResponse((res) => res.request().method() === 'PATCH' && res.url().includes('/v1/me/notes'))
    await toggle.click()
    const answer = await sent
    expect(answer.status()).toBe(200)
    expect(((await answer.json()) as { enabled: boolean }).enabled).toBe(true)

    await expect(page.getByText('This server does not offer notes')).toBeVisible()
    // Not a success: the toast container stays empty, and nothing joins /notes.
    await expect(page.locator('[data-sonner-toast]')).toHaveCount(0)
    await expect(page.getByText('Notes are on.')).toHaveCount(0)
    await expect(page.locator('a[href="/notes"]')).toHaveCount(0)

    await page.goto('/notes')
    await expect(page.getByText('Notes are off for you')).toBeVisible()
    await expect(page.locator('a[href="/settings/features"]').first()).toBeVisible()
  })
})
