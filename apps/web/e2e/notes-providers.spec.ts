import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import type { NoteProviderCheckResponse, NoteSlackLinkResponse, NoteZoomLinkResponse } from '@knowledge/contracts'
import { asMember, expectOk, seedWorkspace, switchNotes } from './fixtures/notes'

/*
 * The person's recording grants on the Connections tab (#1494, #1595,
 * docs/features/88 § Ingestion): the Zoom and Slack rows as a person meets them
 * on `/settings/connectors?tab=connections` — both languages, the phone width,
 * the keyboard path, connect / disconnect / test, the member view, and a
 * deployment with no app configured.
 *
 * **The gate stubs the providers, not the API's internals.** `.env.example`
 * ships empty Zoom and Slack credentials *and* an empty
 * `SETTINGS_ENCRYPTION_KEY`, so the API in the `coedit-e2e` job answers
 * `available: false` for both providers and the group renders nothing — while
 * making it true would mean handing that job an encryption key, changing what
 * every spec that asserts an unconfigured deployment sees. So this spec answers
 * the rows' own reads (`GET /v1/{zoom,slack}`, `…/authorize`, `POST …/check`)
 * with contract-shaped bodies, keeps the popup off the vendor's origin with a
 * context route, and fakes the return by switching the status answer and
 * dispatching `focus` — which is exactly what the shipped `openOauthTab` listens
 * for, so the component adds no listener of its own. **Everything the API really
 * does is `apps/api/test/notes-providers.spec.ts`'s coverage, not this file's**,
 * and the one *provider* call left to the real API is `DELETE /v1/zoom`: it
 * answers 204 on an account with no grant, which is the shipped route proving
 * itself. (The switch, the workspace and its purpose step are the gate's own
 * fixture work, through the routes every other notes spec uses.)
 *
 * The person's notes switch is the spec's own: it is turned on through
 * `PATCH /v1/me/notes` and restored to the state this run observed. A Playwright
 * file runs in one worker, so the gate and CI are single copies — two would turn
 * the switch off under each other, since it is one row per person.
 */

const API = process.env.E2E_API_URL ?? 'http://localhost:3000'
const RUN = Date.now().toString(36)

/** The tab the rows live on, and the path a connect round trip must come back to. */
const CONNECTIONS_TAB = '/settings/connectors?tab=connections'
/** The region's accessible name — the group heading (#1595). */
const GROUP = 'Personal connections'

const ZOOM_AUTHORIZE = 'https://zoom.us/oauth/authorize?response_type=code&client_id=kb-gate&state=gate-zoom'
const SLACK_AUTHORIZE = 'https://slack.com/oauth/v2/authorize?client_id=kb-gate&state=gate-slack'

type Status = NoteZoomLinkResponse | NoteSlackLinkResponse

const DISCONNECTED: Status = { available: true, connected: false, accountLabel: null, expiresAt: null }
const CONNECTED: Status = { available: true, connected: true, accountLabel: 'Zoom Owner', expiresAt: null }
const SLACK_CONNECTED: Status = { available: true, connected: true, accountLabel: 'Slack Owner', expiresAt: null }
const CHECK_OK: NoteProviderCheckResponse = { ok: true, accountLabel: 'Zoom Owner (checked)', message: null }
const CHECK_REFUSED: NoteProviderCheckResponse = {
  ok: false,
  accountLabel: null,
  message: 'The Zoom account could not be read. Reconnect it in Settings.',
}
const NOT_CONFIGURED = 'This server has no Zoom or Slack app configured, so there is nothing to connect here.'

/** The status answers this case runs against; each test sets its own before it loads the page. */
let status: Record<'zoom' | 'slack', Status> = { zoom: DISCONNECTED, slack: DISCONNECTED }
/** The check answers the two Test buttons receive. */
let check: Record<'zoom' | 'slack', NoteProviderCheckResponse> = { zoom: CHECK_OK, slack: CHECK_OK }
/** Every URL a popup tried to reach — the authorize URL is proven here, not by a live DNS wait. */
const opened: string[] = []
/** The `returnTo` each authorize read asked the API to sign (#1595): the Connections tab. */
const returnTo: string[] = []
/** Every DELETE the page sent, so "asks first" can be proven by an empty list. */
const deletes: string[] = []
/**
 * How many times each status route was read. It is how "the row only re-reads on
 * the tab's return" and "the row flipped without a reload" are measured: the
 * answer itself cannot tell those apart from a click that refetched.
 */
const reads: Record<'zoom' | 'slack', number> = { zoom: 0, slack: 0 }
/**
 * Every main-frame navigation the page made. A reload is a navigation, and it is
 * the only way "the row flipped in place" can be told from a reload that re-read
 * a stub which still answers `connected`: the read counter alone races a
 * fire-and-forget refetch, a navigation lands or it does not.
 */
const navigations: string[] = []

let switchWasEnabled: boolean | null = null
let ownedWorkspace: { workspaceId: string; name: string } | null = null

/* -------------------------------------------------------------- the stubs */

/**
 * The rows' own reads, answered per case. The status route is shared with the
 * disconnect's DELETE, so only its GET is stubbed and a DELETE continues to the
 * real API.
 */
async function stubProviders(page: Page, context: BrowserContext): Promise<void> {
  for (const id of ['zoom', 'slack'] as const) {
    await page.route(`**/v1/${id}`, (route) => {
      if (route.request().method() !== 'GET') return route.continue()
      reads[id] += 1
      return route.fulfill({ json: status[id] })
    })
    await page.route(`**/v1/${id}/authorize**`, (route) => {
      returnTo.push(new URL(route.request().url()).searchParams.get('returnTo') ?? '')
      return route.fulfill({ json: { url: id === 'zoom' ? ZOOM_AUTHORIZE : SLACK_AUTHORIZE } })
    })
    await page.route(`**/v1/${id}/check`, (route) => route.fulfill({ json: check[id] }))
  }
  // The popup has nowhere real to go: the vendor is refused at the context, and
  // the attempted URL is recorded instead of dialled.
  await context.route(/https:\/\/(zoom\.us|slack\.com)\//, (route) => {
    opened.push(route.request().url())
    return route.abort()
  })
}

/* --------------------------------------------------------------- helpers */

const row = (page: Page, provider: 'zoom' | 'slack') => page.locator(`[data-provider="${provider}"]`)
const pill = (page: Page, provider: 'zoom' | 'slack') => row(page, provider).locator('[data-provider-pill]')
const group = (page: Page, name = GROUP) => page.getByRole('region', { name })

/** The document's and the viewport's widths — the brief's own overflow measurement. */
async function overflow(page: Page): Promise<{ document: number; viewport: number }> {
  return page.evaluate(() => ({ document: document.documentElement.scrollWidth, viewport: window.innerWidth }))
}

/** Press Tab until the focused control's own text starts with `label`, and answer how many presses it took (0 = never). */
async function tabUntil(page: Page, label: string, cap = 120): Promise<number> {
  for (let presses = 1; presses <= cap; presses += 1) {
    await page.keyboard.press('Tab')
    const hit = await page.evaluate((text) => document.activeElement?.textContent?.trim().startsWith(text) ?? false, label)
    if (hit) return presses
  }
  return 0
}

/** What the row's two columns look like: the name's box and the buttons' box. */
async function rowLayout(page: Page, provider: 'zoom' | 'slack'): Promise<{ name: DOMRect; actions: DOMRect }> {
  return row(page, provider).evaluate((el) => {
    const name = el.querySelector('[data-provider-name]') as HTMLElement
    const actions = el.querySelector('[data-provider-actions]') as HTMLElement
    return { name: name.getBoundingClientRect().toJSON(), actions: actions.getBoundingClientRect().toJSON() }
  })
}

/* --------------------------------------------------------------- the setup */

test.beforeEach(async ({ context, page, baseURL }) => {
  await context.addCookies([
    { name: 'kn_lang', value: 'en', url: baseURL! },
    { name: 'kn_ws', value: ownedWorkspace?.workspaceId ?? '', url: baseURL! },
  ])
  // The server render reads the cookie; the client's `getWorkspaceId()` reads
  // localStorage. Both are set before the app's first script runs, so the shell
  // and the connectors page resolve the same tenant.
  await context.addInitScript((id) => {
    try {
      localStorage.setItem('kn_ws', id)
    } catch {
      /* storage unavailable */
    }
  }, ownedWorkspace?.workspaceId ?? '')
  status = { zoom: DISCONNECTED, slack: DISCONNECTED }
  check = { zoom: CHECK_OK, slack: CHECK_OK }
  opened.length = 0
  returnTo.length = 0
  deletes.length = 0
  reads.zoom = 0
  reads.slack = 0
  navigations.length = 0
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) navigations.push(frame.url())
  })
  page.on('request', (request) => {
    if (request.method() === 'DELETE') deletes.push(request.url())
  })
  await stubProviders(page, context)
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
  await switchNotes(request, true)

  // The workspace this gate owns, with its purpose step answered: a fresh
  // workspace's admin is redirected to /setup/purpose on every route until it
  // is, and that onboarding is not what this gate is about.
  ownedWorkspace = await seedWorkspace(request, `Providers gate ${RUN}`)
})

test.afterAll(async ({ request }) => {
  // The workspace this run created is its own to remove, and its teardown is the
  // project's too — a failed delete is the run's to report, not to swallow. The
  // switch goes back to the state this run observed, never unconditionally off.
  if (ownedWorkspace) {
    await expectOk(
      await request.delete(`${API}/v1/workspaces/${ownedWorkspace.workspaceId}?confirm=${encodeURIComponent(ownedWorkspace.name)}`),
      'DELETE /v1/workspaces/:id',
    )
  }
  if (switchWasEnabled === false) await switchNotes(request, false)
})

/* ---------------------------------------------------------------- the gates */

test('both rows render in English, and neither says a raw key', async ({ page }) => {
  await page.goto(CONNECTIONS_TAB)

  await expect(group(page)).toBeVisible()
  await expect(row(page, 'zoom')).toContainText('Zoom')
  await expect(row(page, 'slack')).toContainText('Slack')
  await expect(pill(page, 'zoom')).toHaveText(/Not connected/)
  await expect(pill(page, 'slack')).toHaveText(/Not connected/)
  await expect(row(page, 'zoom').getByRole('button', { name: 'Connect Zoom' })).toBeEnabled()
  await expect(row(page, 'slack').getByRole('button', { name: 'Connect Slack' })).toBeEnabled()
  // The positive half of the member case below: this caller is an admin, and
  // the workspace list's own Add button is there beside the personal group.
  await expect(page.getByRole('button', { name: 'Add connection' })).toBeVisible()

  // A key that failed to resolve renders as `notes.providers.…` in front of the
  // person; scanning the text plus the attributes that carry copy catches it.
  const readable = await page.evaluate(() => {
    const attrs = [...document.querySelectorAll('[aria-label], [title], [placeholder]')]
      .map((el) => `${el.getAttribute('aria-label') ?? ''} ${el.getAttribute('title') ?? ''} ${el.getAttribute('placeholder') ?? ''}`)
      .join(' ')
    return `${document.body.innerText} ${attrs}`
  })
  expect(readable).not.toMatch(/notes\.providers\./)
})

test('both rows render in Russian', async ({ context, page, baseURL }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'ru', url: baseURL! }])
  await page.goto(CONNECTIONS_TAB)
  await page.reload()

  await expect(group(page, 'Личные подключения')).toBeVisible()
  await expect(row(page, 'zoom')).toContainText('Zoom')
  await expect(row(page, 'slack')).toContainText('Slack')
  // Both pills, not just the first: a catalog that lost the Slack line would
  // otherwise fall back to the English one unnoticed.
  await expect(pill(page, 'zoom')).toHaveText(/Не подключено/)
  await expect(pill(page, 'slack')).toHaveText(/Не подключено/)
  await expect(row(page, 'zoom').getByRole('button', { name: 'Подключить Zoom' })).toBeEnabled()
  await expect(row(page, 'slack').getByRole('button', { name: 'Подключить Slack' })).toBeEnabled()

  // The same scan as the English case, attributes included: a key that failed
  // to resolve hides in aria-label and title as readily as in the text.
  const readable = await page.evaluate(() => {
    const attrs = [...document.querySelectorAll('[aria-label], [title], [placeholder]')]
      .map((el) => `${el.getAttribute('aria-label') ?? ''} ${el.getAttribute('title') ?? ''} ${el.getAttribute('placeholder') ?? ''}`)
      .join(' ')
    return `${document.body.innerText} ${attrs}`
  })
  expect(readable).not.toMatch(/notes\.providers\./)
})

test('the rows stack at 390 px with no horizontal scroll, and sit side by side on a desktop', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(CONNECTIONS_TAB)
  await expect(row(page, 'zoom')).toBeVisible()

  const phone = await overflow(page)
  expect(phone.document, `the connections page overflows at 390px (${phone.document} > ${phone.viewport})`).toBeLessThanOrEqual(
    phone.viewport,
  )
  for (const provider of ['zoom', 'slack'] as const) {
    const layout = await rowLayout(page, provider)
    // Stacked: the buttons start below the name's own line.
    expect(layout.actions.top, `${provider} does not stack at 390px`).toBeGreaterThanOrEqual(layout.name.bottom - 1)
  }

  await page.setViewportSize({ width: 1440, height: 900 })
  await page.reload()
  await expect(row(page, 'zoom')).toBeVisible()
  const desktop = await overflow(page)
  expect(
    desktop.document,
    `the connections page overflows at 1440px (${desktop.document} > ${desktop.viewport})`,
  ).toBeLessThanOrEqual(desktop.viewport)
  for (const provider of ['zoom', 'slack'] as const) {
    const wide = await rowLayout(page, provider)
    // One line from `sm`: the actions sit beside the name, not under it.
    expect(wide.actions.top, `the ${provider} row does not lay out beside itself at 1440px`).toBeLessThan(wide.name.bottom)
    expect(wide.actions.left).toBeGreaterThanOrEqual(wide.name.right - 1)
  }
})

test('the keyboard walks connect → test → disconnect, Enter asks and Space tests', async ({ page }) => {
  status = { zoom: CONNECTED, slack: DISCONNECTED }
  await page.goto(CONNECTIONS_TAB)
  await expect(pill(page, 'zoom')).toHaveText(/Connected/)

  // The first control of the row is its connect/reconnect button; the next two
  // Tabs must land on Test and Disconnect, in that order.
  const reached = await tabUntil(page, 'Reconnect Zoom')
  expect(reached, 'Tab never reached the Zoom row').toBeGreaterThan(0)
  expect(await page.evaluate(() => document.activeElement?.textContent?.trim())).toBe('Reconnect Zoom')

  await page.keyboard.press('Tab')
  expect(await page.evaluate(() => document.activeElement?.textContent?.trim())).toBe('Test the connection')
  await page.keyboard.press('Tab')
  expect(await page.evaluate(() => document.activeElement?.textContent?.trim())).toBe('Disconnect')

  // Enter opens the confirmation, and Escape is a "no": nothing is sent.
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('alertdialog', { name: 'Disconnect Zoom?' })
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  expect(deletes, 'Escape must send no DELETE').toHaveLength(0)

  // Space on Test runs the check and the row takes the name **the check**
  // answered — the status read's own label must be gone, or the press would
  // prove nothing.
  await expect(row(page, 'zoom')).toContainText('Zoom Owner')
  await expect(row(page, 'zoom')).not.toContainText('Zoom Owner (checked)')
  const back = await tabUntil(page, 'Test the connection')
  expect(back, 'Tab never returned to Test').toBeGreaterThan(0)
  await page.keyboard.press(' ')
  await expect(row(page, 'zoom')).toContainText('Zoom Owner (checked)')
  await expect(pill(page, 'zoom')).toHaveText(/Connected/)
})

test('connect opens the authorize tab, and the return reads connected without a reload', async ({ page }) => {
  await page.goto(CONNECTIONS_TAB)
  await expect(row(page, 'zoom').getByRole('button', { name: 'Connect Zoom' })).toBeVisible()

  const [popup] = await Promise.all([
    page.waitForEvent('popup'),
    page.getByRole('button', { name: 'Connect Zoom' }).click(),
  ])
  // The tab really was sent to the URL the authorize route answered, and the
  // read asked the API to sign the Connections tab as the way back (#1595).
  await expect.poll(() => opened.length).toBeGreaterThan(0)
  expect(opened[0]).toBe(ZOOM_AUTHORIZE)
  expect(returnTo, 'the authorize read must name the Connections tab').toEqual([CONNECTIONS_TAB])

  // The click alone connects nothing and reads nothing: the grant lands on the
  // provider's side, and it is the tab's return that re-reads. The read counter
  // is what separates that from a click that refetched and got the same answer.
  await expect(pill(page, 'zoom')).toHaveText(/Not connected/)
  expect(reads.zoom, 'the click must not re-read the status').toBe(1)
  const loads = navigations.length
  status = { ...status, zoom: CONNECTED }
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(pill(page, 'zoom')).toHaveText(/Connected/)
  await expect(row(page, 'zoom')).toContainText('Zoom Owner')
  await expect(row(page, 'zoom').getByRole('button', { name: 'Reconnect Zoom' })).toBeVisible()
  // Two reads can also be a reload that re-read the stub: only a navigation
  // count that did not move proves the return re-read the row in place.
  expect(reads.zoom, 'the return reads the status exactly once').toBe(2)
  expect(navigations.length, 'a reload would navigate the page again').toBe(loads)

  await popup.close()
})

test('disconnect asks first, then answers 204 and flips the row — and deletes no note', async ({ page }) => {
  status = { zoom: CONNECTED, slack: DISCONNECTED }
  await page.goto(CONNECTIONS_TAB)
  await expect(pill(page, 'zoom')).toHaveText(/Connected/)

  await row(page, 'zoom').getByRole('button', { name: 'Disconnect' }).click()
  const dialog = page.getByRole('alertdialog', { name: 'Disconnect Zoom?' })
  await expect(dialog).toBeVisible()
  // The copy says what the action does to notes, and nothing was sent yet.
  await expect(dialog).toContainText('this deletes no note')
  expect(deletes, 'the confirmation must come before the delete').toHaveLength(0)
  const loads = navigations.length

  const sent = page.waitForResponse((res) => res.request().method() === 'DELETE' && res.url().includes('/v1/zoom'))
  await dialog.getByRole('button', { name: 'Disconnect' }).click()
  expect((await sent).status()).toBe(204)

  await expect(pill(page, 'zoom')).toHaveText(/Not connected/)
  await expect(row(page, 'zoom').getByRole('button', { name: 'Connect Zoom' })).toBeVisible()
  // No reload happened: the row flipped in place. The stub still answers
  // `connected`, so a reload would show Connected again — and it would also be
  // one more main-frame navigation.
  expect(deletes).toHaveLength(1)
  expect(navigations.length, 'a reload would navigate the page again').toBe(loads)
})

test('test names the account on success, and shows the API’s sentence on a refused grant', async ({ page }) => {
  status = { zoom: CONNECTED, slack: DISCONNECTED }
  await page.goto(CONNECTIONS_TAB)
  await expect(pill(page, 'zoom')).toHaveText(/Connected/)

  await row(page, 'zoom').getByRole('button', { name: 'Test the connection' }).click()
  // The label the *check* answered, not the one the status read already had.
  await expect(row(page, 'zoom')).toContainText('Zoom Owner (checked)')
  await expect(pill(page, 'zoom')).toHaveText(/Connected/)

  // A grant the provider refuses is not a disconnect: the pill stays and the
  // sentence says what to do about it.
  check = { ...check, zoom: CHECK_REFUSED }
  await row(page, 'zoom').getByRole('button', { name: 'Test the connection' }).click()
  await expect(row(page, 'zoom').getByRole('alert')).toHaveText(CHECK_REFUSED.message!)
  await expect(pill(page, 'zoom')).toHaveText(/Connected/)
})

test('the OAuth landing’s way back leads to the Connections tab', async ({ page }) => {
  // The API signs the row's `returnTo` and redirects to `/oauth/:provider` with
  // it; the landing reads it back. An `error` outcome rather than a success:
  // a successful landing tries to close its own tab.
  await page.goto(`/oauth/zoom?outcome=error&returnTo=${encodeURIComponent(CONNECTIONS_TAB)}`)
  await expect(page.locator(`a[href="${CONNECTIONS_TAB}"]`)).toBeVisible()
})

test('a member sees the personal rows, and none of the workspace list’s admin controls', async ({ page }) => {
  status = { zoom: CONNECTED, slack: DISCONNECTED }
  await asMember(page)
  await page.goto(CONNECTIONS_TAB)

  // The grant is the caller's own: no admin grant is needed to see or connect it.
  await expect(group(page)).toBeVisible()
  await expect(row(page, 'zoom')).toBeVisible()
  await expect(row(page, 'slack')).toBeVisible()
  await expect(pill(page, 'zoom')).toHaveText(/Connected/)
  await expect(row(page, 'zoom').getByRole('button', { name: 'Reconnect Zoom' })).toBeVisible()

  // The workspace half is read-only for this caller: the page says so and the
  // admin's Add is gone (the English case above pins it on the real grants).
  await expect(page.getByText('Read-only', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Add connection' })).toHaveCount(0)
})

test('a deployment with no provider app shows the one-line hint instead of an empty group', async ({ page }) => {
  status = {
    zoom: { available: false, connected: false, accountLabel: null, expiresAt: null },
    slack: { available: false, connected: false, accountLabel: null, expiresAt: null },
  }
  await page.goto(CONNECTIONS_TAB)

  await expect(page.locator('[data-provider]')).toHaveCount(0)
  await expect(page.getByRole('heading', { name: GROUP })).toHaveCount(0)
  await expect(page.getByText(NOT_CONFIGURED)).toBeVisible()
})

test('one provider offered, the other not: only the configured row renders', async ({ page }) => {
  status = {
    zoom: { available: false, connected: false, accountLabel: null, expiresAt: null },
    slack: { ...SLACK_CONNECTED, available: true },
  }
  await page.goto(CONNECTIONS_TAB)

  await expect(row(page, 'zoom')).toHaveCount(0)
  await expect(row(page, 'slack')).toBeVisible()
  await expect(pill(page, 'slack')).toHaveText(/Connected/)
  await expect(row(page, 'slack')).toContainText('Slack Owner')
  await expect(page.getByText(NOT_CONFIGURED)).toHaveCount(0)
})

test('with the person’s switch off the group is gone, and the page never claims the providers are unconfigured', async ({ page }) => {
  // Both providers configured, so a "not configured" hint would be a lie about
  // the deployment. The rows are rendered first, so their status reads sit in
  // the query cache — a disabled query keeps its last success, which is what the
  // hint would draw on. The switch is then driven on /settings/features and the
  // Connections tab is reached client-side: a reload would drop the cache and
  // the case would prove nothing about the flag.
  status = { zoom: CONNECTED, slack: SLACK_CONNECTED }
  await page.goto(CONNECTIONS_TAB)
  await expect(row(page, 'zoom')).toBeVisible()
  await expect(row(page, 'slack')).toBeVisible()

  await page.locator('a[href="/settings/features"]').first().click()
  await expect(page.getByRole('heading', { name: 'Features', level: 1 })).toBeVisible()
  const toggle = page.locator('section[aria-labelledby="notes-switch"]').getByRole('checkbox')
  await expect(toggle).toBeVisible()

  const sent = page.waitForResponse((res) => res.request().method() === 'PATCH' && res.url().includes('/v1/me/notes'))
  await toggle.click()
  await sent
  // The cache premise needs the trip back to be client-side: a reload would
  // drop the query cache, and "no hint" would then prove nothing. A window
  // property survives a route change and not a reload.
  await page.evaluate(() => Reflect.set(window, '__knNotesWarm', 'kept'))
  try {
    await page.locator('a[href="/settings/connectors"]').first().click()
    await page.getByRole('tab', { name: 'Connections' }).click()
    await expect(page.getByRole('tab', { name: 'Connections' })).toHaveAttribute('aria-selected', 'true')
    expect(
      await page.evaluate(() => Reflect.get(window, '__knNotesWarm')),
      'the return to Connections must be client-side, or the cached-answer premise is void',
    ).toBe('kept')
    await expect(page.locator('[data-provider]')).toHaveCount(0)
    await expect(page.getByText(NOT_CONFIGURED)).toHaveCount(0)
  } finally {
    // The switch is the person's and every later case needs it on: back to its
    // own page, and turned on through the same control.
    await page.locator('a[href="/settings/features"]').first().click()
    await expect(toggle).toBeEnabled()
    const on = page.waitForResponse((res) => res.request().method() === 'PATCH' && res.url().includes('/v1/me/notes'))
    await toggle.click()
    await on
  }
  await page.locator('a[href="/settings/connectors"]').first().click()
  await page.getByRole('tab', { name: 'Connections' }).click()
  await expect(row(page, 'zoom')).toBeVisible()
})
