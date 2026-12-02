import { expect, test, type APIRequestContext, type APIResponse, type Page } from '@playwright/test'
import type { NoteDetail, NoteFindingGroup, NoteSegment } from '@knowledge/contracts'

/*
 * The notes phase gate (#1455, docs/features/88): the personal library and the
 * note page as a person meets them — three widths, the keyboard path through the
 * list and the audit, both languages, and the states the shipped REST routes
 * cannot write.
 *
 * Base notes go through the REST routes the page reads (`POST /v1/notes` with a
 * transcript indexes synchronously and answers `ready`, `PATCH /v1/notes/:id`
 * narrows the audit, `PATCH /v1/me/notes` is the person's switch), so this gate
 * exercises the shipped contract rather than a fixture invented in the browser.
 * The run creates the workspace it files to and answers that workspace's purpose
 * step: a fresh workspace's admin is redirected to /setup/purpose on every route
 * until it is, and that onboarding is not what this gate is about.
 * Only the blocks no route can write are forced, by intercepting the detail read
 * and overlaying a contract-shaped block on the real body (`page.route` /
 * `unroute`, the `editor-load-failure.spec.ts` precedent): a stored
 * `errorAnalysis`, a `withheld` finding, a live `audit` block and a purged
 * recording have no write route, and a real pass needs an AI provider this gate
 * must not depend on. The API's own derivation of `audit.status`, the
 * withholding rule and the analysis resolution stay covered by #1439/#1448;
 * this spec proves what the page draws from them.
 *
 * The spec observes the page. It re-derives no rule — no `isNoteInFlight`, no
 * `segmentAt`, no status map — and it seeds, cleans up and unroutes inside this
 * file, by the e2e convention (`a11y-gaps.spec.ts` is self-contained too).
 *
 * One caveat that convention implies: this file owns the person's notes switch
 * while it runs, and the switch is one per person — two copies of this spec
 * against one API (`--repeat-each` across several workers, two parallel
 * projects) would switch the library out from under each other. A Playwright
 * file runs in one worker, so every gate and CI run is a single copy.
 */

const API = process.env.E2E_API_URL ?? 'http://localhost:3000'
const RUN = Date.now().toString(36)

/* ------------------------------------------------------------- the fixtures */

const WENT_WRONG = 'The nightly gate failed after the notes phase landed.'
const CAUSE = 'The pages name a check that still reads the old tab strip.'
const FIX = 'Re-run the gate against the rebuilt web bundle.'
const QUOTE = 'The page agrees with the note, line and verse.'

const FINDING_CURRENT = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
const FINDING_WITHHELD = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb'
const DOCUMENT_ID = 'cccccccc-3333-4333-8333-cccccccccccc'
const REVISION_ID = 'dddddddd-4444-4444-8444-dddddddddddd'
const AUDITED_AT = new Date(Date.now() - 60_000).toISOString()

/** The transcript the gate seeds — a paste may carry timings (`start`/`end` in seconds), so the player has somewhere to seek. */
const TIMED: NoteSegment[] = [
  { i: 0, start: 0, end: 3, text: 'The gate opens on the library.' },
  { i: 1, start: 3, end: 6, text: 'A finding answers this line.' },
  { i: 2, start: 6, end: 9, text: 'The last line seeks the player.' },
]

/** A pasted transcript: no timings, as the create dialog builds one. */
const PASTE: NoteSegment[] = [
  { i: 0, start: 0, end: 0, text: 'A pasted line about the gate.' },
  { i: 1, start: 0, end: 0, text: 'And a second line the search can find.' },
]

/**
 * The audit-only blocks, overlayable on a real detail body: a ready audit, one
 * findable page finding, one `withheld` finding (the API strips title, quote and
 * link, and the page must not fill them back in) and a stored error analysis
 * citing both. Nothing a route can write is overlaid — the note, its transcript
 * and its status are the seeded row's own — and `workspaceId` is the workspace
 * this run created, which the caller's roster returns: a finding is always one
 * workspace's, and a name the reader cannot resolve is the one thing this
 * fixture must not invent.
 */
function auditedOverlay(note: NoteDetail, workspaceId: string): NoteDetail {
  const findings: NoteFindingGroup = {
    workspaceId,
    findings: [
      {
        findingId: FINDING_CURRENT,
        workspaceId,
        projectId: null,
        documentId: DOCUMENT_ID,
        revisionId: REVISION_ID,
        kind: 'relevant',
        segmentIndex: 1,
        state: 'current',
        title: 'Notes phase gate page',
        url: `https://example.test/documents/${DOCUMENT_ID}`,
        quote: QUOTE,
      },
      {
        findingId: FINDING_WITHHELD,
        workspaceId,
        projectId: null,
        documentId: null,
        revisionId: null,
        kind: 'contradiction',
        segmentIndex: 0,
        state: 'withheld',
        title: null,
        url: null,
        quote: null,
      },
    ],
  }
  return {
    ...note,
    findings: [findings],
    audit: { status: 'ready', auditedAt: AUDITED_AT, skipped: [] },
    errorAnalysis: {
      wentWrong: WENT_WRONG,
      cause: CAUSE,
      fix: FIX,
      findingIds: [FINDING_CURRENT, FINDING_WITHHELD],
    },
    audioAvailable: true,
  }
}

/** Ten seconds of 8-bit mono silence, so the seek has a real, seekable media element. */
function silentWav(seconds: number): Buffer {
  const rate = 8_000
  const data = Buffer.alloc(rate * seconds)
  data.fill(0x80)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20) // PCM
  header.writeUInt16LE(1, 22) // mono
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate, 28) // byte rate
  header.writeUInt16LE(1, 32) // block align
  header.writeUInt16LE(8, 34) // bits per sample
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

/* ---------------------------------------------------------------- the state */

interface Seed {
  workspaceId: string
  projectId: string
  projectName: string
  plain: NoteDetail
  filed: NoteDetail
  noAudit: NoteDetail
}

let seed: Seed
/** The workspace this run created — always its own, so its project tears down with it. */
let ownedWorkspace: { workspaceId: string; name: string } | null = null
/** Every note this run created, recorded at creation: a failed seed still leaves nothing behind. */
const createdNotes: string[] = []
/** The switch as this run found it — null while unknown; the teardown restores only an observed state. */
let switchWasEnabled: boolean | null = null

/* ---------------------------------------------------------------- the API */

async function expectOk(res: APIResponse, what: string): Promise<APIResponse> {
  if (!res.ok()) throw new Error(`${what} answered ${res.status()}: ${await res.text()}`)
  return res
}

async function switchNotes(request: APIRequestContext, enabled: boolean): Promise<void> {
  await expectOk(await request.patch(`${API}/v1/me/notes`, { data: { enabled } }), 'PATCH /v1/me/notes')
}

/** Create a note through the route the page reads, and record it for the teardown before anything can fail. */
async function createNote(request: APIRequestContext, data: Record<string, unknown>): Promise<NoteDetail> {
  const res = await expectOk(await request.post(`${API}/v1/notes`, { data }), 'POST /v1/notes')
  const note = ((await res.json()) as { note: NoteDetail }).note
  createdNotes.push(note.noteId)
  return note
}

async function detailFrom(request: APIRequestContext, noteId: string): Promise<NoteDetail> {
  const res = await expectOk(await request.get(`${API}/v1/notes/${noteId}`), 'GET /v1/notes/:id')
  return ((await res.json()) as { note: NoteDetail }).note
}

/** Serve a contract-shaped overlay for one note's detail read; the real body is taken once. */
async function serveDetail(page: Page, request: APIRequestContext, note: NoteDetail, overlay: (note: NoteDetail) => NoteDetail): Promise<void> {
  const body = overlay(await detailFrom(request, note.noteId))
  await page.route(new RegExp(`/v1/notes/${note.noteId}$`), (route) =>
    route.request().method() === 'GET' ? route.fulfill({ json: { note: body } }) : route.continue(),
  )
}

/**
 * Serve a 10-second silent recording on the audio route, so the player is real.
 * Ranges are answered because a media element only lets the page seek inside
 * what the server says it can serve — a plain 200 leaves `seekable` empty until
 * the whole body has been buffered, and the page's chip then seeks to nothing.
 */
async function serveAudio(page: Page, noteId: string): Promise<void> {
  const body = silentWav(10)
  await page.route(new RegExp(`/v1/notes/${noteId}/audio$`), (route) => {
    const range = /bytes=(\d+)-(\d*)/.exec(route.request().headers().range ?? '')
    if (!range) {
      return route.fulfill({
        status: 200,
        contentType: 'audio/wav',
        headers: { 'accept-ranges': 'bytes', 'content-length': String(body.length) },
        body,
      })
    }
    const start = Number(range[1])
    const end = range[2] ? Number(range[2]) : body.length - 1
    return route.fulfill({
      status: 206,
      contentType: 'audio/wav',
      headers: {
        'accept-ranges': 'bytes',
        'content-range': `bytes ${start}-${end}/${body.length}`,
        'content-length': String(end - start + 1),
      },
      body: body.subarray(start, end + 1),
    })
  })
}

/* -------------------------------------------------------------- the helpers */

/** The document's and the viewport's widths, the brief's own overflow measurement. */
async function overflow(page: Page): Promise<{ document: number; viewport: number }> {
  return page.evaluate(() => ({ document: document.documentElement.scrollWidth, viewport: window.innerWidth }))
}

/**
 * The transcript column and the rail as the grid lays them out: `PageLayout`'s
 * rail grid is `xl:grid-cols-[minmax(0,1fr)_28rem]`, so from `xl` the rail sits
 * beside the transcript and below it the two share one column.
 */
async function railLayout(page: Page): Promise<{ rail: DOMRect; column: DOMRect } | null> {
  return page.evaluate(() => {
    const rail = document.querySelector('main aside')
    const column = rail?.parentElement?.firstElementChild
    if (!rail || !column) return null
    return { rail: rail.getBoundingClientRect().toJSON(), column: column.getBoundingClientRect().toJSON() }
  })
}

type FocusTarget = { kind: 'link'; href: string } | { kind: 'tab' }

/** Press Tab until the target holds focus, and answer how many presses it took (0 = never). */
async function tabUntil(page: Page, target: FocusTarget, cap = 60): Promise<number> {
  for (let presses = 1; presses <= cap; presses += 1) {
    await page.keyboard.press('Tab')
    const hit = await page.evaluate((t) => {
      const focused = document.activeElement
      if (!focused) return false
      if (t.kind === 'link') return focused instanceof HTMLAnchorElement && focused.getAttribute('href') === t.href
      return focused.getAttribute('role') === 'tab'
    }, target)
    if (hit) return presses
  }
  return 0
}

/** Open a rail tab, retrying the click only while the strip still reports it unselected (a click can land before hydration). */
async function openTab(page: Page, name: RegExp): Promise<void> {
  const tab = page.getByRole('tab', { name })
  await expect(tab).toBeVisible()
  await expect(async () => {
    if ((await tab.getAttribute('aria-selected')) !== 'true') await tab.click()
    await expect(tab).toHaveAttribute('aria-selected', 'true', { timeout: 1_000 })
  }).toPass()
}

/* --------------------------------------------------------------- the setup */

test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }])
})

// A page is closed with its test, so the interception is released while it is
// still alive; `afterAll` below is the data's teardown.
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' })
})

test.beforeAll(async ({ request }) => {
  const me = await expectOk(await request.get(`${API}/v1/me`), 'GET /v1/me')
  switchWasEnabled = ((await me.json()) as { notesEnabled?: boolean }).notesEnabled === true
  await switchNotes(request, true)

  // The workspace this gate owns. It creates one rather than borrowing the
  // roster's first because it must be able to tear down the project it files a
  // note to — a borrowed workspace's project is not the run's to delete — and
  // because a fresh workspace's admin is sent to /setup/purpose on every route
  // until the interview is answered, which is a step this gate is not about.
  const name = `Notes gate ${RUN}`
  const created = await expectOk(await request.post(`${API}/v1/workspaces`, { data: { name } }), 'POST /v1/workspaces')
  const workspaceId = ((await created.json()) as { workspaceId: string }).workspaceId
  ownedWorkspace = { workspaceId, name }
  await expectOk(
    await request.put(`${API}/v1/workspaces/${workspaceId}/purpose`, { data: { uses: [], disabled: [] } }),
    'PUT /v1/workspaces/:id/purpose',
  )

  const projectName = `Notes gate ${RUN} project`
  const projectRes = await expectOk(
    await request.post(`${API}/v1/projects`, { data: { workspaceId, name: projectName } }),
    'POST /v1/projects',
  )
  const projectId = ((await projectRes.json()) as { project: { projectId: string } }).project.projectId

  const plain = await createNote(request, { title: `Notes gate ${RUN} plain`, transcript: TIMED })
  const filed = await createNote(request, { title: `Notes gate ${RUN} filed`, projectId, transcript: PASTE })
  const noAudit = await createNote(request, { title: `Notes gate ${RUN} un-audited`, transcript: PASTE })
  await expectOk(
    await request.patch(`${API}/v1/notes/${noAudit.noteId}`, { data: { auditScope: { mode: 'none' } } }),
    'PATCH /v1/notes/:id (auditScope)',
  )

  seed = { workspaceId, projectId, projectName, plain, filed, noAudit }
})

test.afterAll(async ({ request }) => {
  // What to remove is tracked as it is created, never derived from `seed`: a
  // throw during the seeding still leaves nothing behind. The notes go first
  // (a project holding one answers 409 `not-empty`), then the workspace this
  // run created — whose teardown is the project's teardown too, because a
  // workspace's only project cannot be deleted on its own (`error.project
  // .lastInWorkspace`).
  for (const noteId of createdNotes) await request.delete(`${API}/v1/notes/${noteId}`)
  if (ownedWorkspace) {
    await request.delete(`${API}/v1/workspaces/${ownedWorkspace.workspaceId}?confirm=${encodeURIComponent(ownedWorkspace.name)}`)
  }
  // The switch is the person's: restore only the state this run observed, and
  // leave it alone when the read that would have told us never answered.
  if (switchWasEnabled === false) await switchNotes(request, false)
})

/* ---------------------------------------------------------------- the gates */

test('the library lists this run’s notes, and a filed note names its project', async ({ page }) => {
  await page.goto('/notes')

  const plain = page.locator(`a[href="/notes/${seed.plain.noteId}"]`)
  await expect(plain).toContainText(seed.plain.title)
  await expect(plain).toContainText('Pasted')
  await expect(plain).toContainText('Ready')

  const filed = page.locator(`a[href="/notes/${seed.filed.noteId}"]`)
  await expect(filed).toContainText(seed.filed.title)
  await expect(filed).toContainText(seed.projectName)
})

for (const [width, height] of [
  [1440, 900],
  [1280, 800],
  [390, 844],
] as const) {
  test(`no horizontal overflow at ${width}px, and the rail answers the xl step`, async ({ page }) => {
    await page.setViewportSize({ width, height })

    await page.goto('/notes')
    await expect(page.locator(`a[href="/notes/${seed.plain.noteId}"]`)).toBeVisible()
    const list = await overflow(page)
    expect(list.document, `the library overflows at ${width}px (${list.document} > ${list.viewport})`).toBeLessThanOrEqual(
      list.viewport,
    )

    await page.goto(`/notes/${seed.plain.noteId}`)
    await expect(page.getByRole('heading', { name: 'Transcript', level: 2 })).toBeVisible()
    const detail = await overflow(page)
    expect(detail.document, `the note page overflows at ${width}px (${detail.document} > ${detail.viewport})`).toBeLessThanOrEqual(
      detail.viewport,
    )

    const layout = await railLayout(page)
    expect(layout, 'the note page has no rail grid').not.toBeNull()
    if (!layout) return
    if (width >= 1280) {
      // `xl` (1280 px) is the step, not `lg`: the rail is a second column here.
      expect(layout.rail.left, `the rail is under the transcript at ${width}px`).toBeGreaterThanOrEqual(layout.column.right - 1)
    } else {
      // One column below `xl`, and the rail comes first — the detail's `order-first`.
      expect(Math.abs(layout.rail.left - layout.column.left)).toBeLessThanOrEqual(1)
      expect(layout.rail.top, `the rail is not above the transcript at ${width}px`).toBeLessThan(layout.column.top)
    }
  })
}

test('the keyboard reaches a row and Enter opens the note', async ({ page }) => {
  await page.goto('/notes')
  const href = `/notes/${seed.plain.noteId}`
  await expect(page.locator(`a[href="${href}"]`)).toBeVisible()

  const presses = await tabUntil(page, { kind: 'link', href })
  expect(presses, 'Tab never reached the seeded row').toBeGreaterThan(0)
  expect(await page.evaluate(() => document.activeElement?.matches(':focus-visible') ?? false)).toBe(true)

  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(new RegExp(`${href}$`))
})

test('Tab reaches the tab strip, and ArrowRight selects and focuses the next tab', async ({ page }) => {
  await page.goto(`/notes/${seed.plain.noteId}`)

  const summary = page.getByRole('tab', { name: /^Summary/ })
  await expect(summary).toBeVisible()

  const presses = await tabUntil(page, { kind: 'tab' })
  expect(presses, 'Tab never reached the tab strip').toBeGreaterThan(0)
  await expect(summary).toBeFocused()
  await expect(summary).toHaveAttribute('aria-selected', 'true')

  // `PageTabs`' automatic activation: the arrow moves the selection and the focus.
  await page.keyboard.press('ArrowRight')
  const audit = page.getByRole('tab', { name: /^Audit/ })
  await expect(audit).toBeFocused()
  await expect(audit).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('region', { name: 'Audit' })).toBeVisible()
})

test('a time chip seeks the player, from the transcript and from a finding', async ({ page, request }) => {
  await serveDetail(page, request, seed.plain, (note) => auditedOverlay(note, seed.workspaceId))
  await serveAudio(page, seed.plain.noteId)

  await page.goto(`/notes/${seed.plain.noteId}`)
  const audio = page.locator('audio')
  await expect(audio).toBeVisible()
  await expect.poll(() => audio.evaluate((el) => (el as HTMLAudioElement).readyState)).toBeGreaterThan(0)

  await audio.evaluate((el) => {
    const player = el as HTMLAudioElement
    player.pause()
    player.currentTime = 0
  })
  // The seeded transcript's third line starts at 0:06, so the chip says so.
  await page.getByRole('button', { name: /^Play from 0:06/ }).click()
  await expect.poll(() => audio.evaluate((el) => (el as HTMLAudioElement).currentTime)).toBeGreaterThanOrEqual(5.5)

  await audio.evaluate((el) => {
    const player = el as HTMLAudioElement
    player.pause()
    player.currentTime = 0
  })
  await openTab(page, /^Audit/)
  // The finding answers segment 1, which starts at 0:03.
  const chip = page.locator(`[data-finding="${FINDING_CURRENT}"]`).getByRole('button', { name: /^Play from 0:03/ })
  await chip.click()
  await expect.poll(() => audio.evaluate((el) => (el as HTMLAudioElement).currentTime)).toBeGreaterThanOrEqual(2.5)
})

test('a withheld finding renders its kind and state, and no link', async ({ page, request }) => {
  await serveDetail(page, request, seed.plain, (note) => auditedOverlay(note, seed.workspaceId))

  await page.goto(`/notes/${seed.plain.noteId}`)
  await openTab(page, /^Audit/)

  const withheld = page.locator(`[data-finding="${FINDING_WITHHELD}"]`)
  await expect(withheld).toContainText('Contradicts')
  await expect(withheld).toContainText('Withheld')
  await expect(withheld).toContainText('You can no longer open this page, so its text is withheld.')
  await expect(withheld.locator('a[href]')).toHaveCount(0)

  const current = page.locator(`[data-finding="${FINDING_CURRENT}"]`)
  await expect(current).toContainText('Relevant')
  await expect(current).toContainText(QUOTE)
  const link = current.locator('a[href]')
  await expect(link).toHaveCount(1)
  await expect(link).toHaveAttribute('target', '_blank')
})

test('a note whose audit is switched off says why, not “nothing found”', async ({ page }) => {
  await page.goto(`/notes/${seed.noAudit.noteId}`)
  await openTab(page, /^Audit/)

  await expect(page.getByText('Auditing is switched off for this note, so no pass reads it.')).toBeVisible()
  await expect(page.getByText('No audit pass has read this note yet.')).toHaveCount(0)
  await expect(page.getByText('The pass read this note and found nothing to say.')).toHaveCount(0)
})

test('a stored analysis renders its three fields, and a citation jumps to its finding', async ({ page, request }) => {
  await serveDetail(page, request, seed.plain, (note) => auditedOverlay(note, seed.workspaceId))

  await page.goto(`/notes/${seed.plain.noteId}`)
  await openTab(page, /^Error analysis/)

  // Every assertion is scoped to the panel: the three field headings and their
  // prose, not three strings somewhere on the page.
  const panel = page.getByRole('region', { name: 'Error analysis' })
  await expect(panel.getByRole('heading', { name: 'What went wrong' })).toBeVisible()
  await expect(panel.getByText(WENT_WRONG)).toBeVisible()
  await expect(panel.getByRole('heading', { name: 'Why', exact: true })).toBeVisible()
  await expect(panel.getByText(CAUSE)).toBeVisible()
  await expect(panel.getByRole('heading', { name: 'What to do' })).toBeVisible()
  await expect(panel.getByText(FIX)).toBeVisible()

  await panel.getByRole('button', { name: 'Show finding 1 in the audit' }).click()
  await expect(page.getByRole('tab', { name: /^Audit/ })).toHaveAttribute('aria-selected', 'true')
  await expect
    .poll(() =>
      page.evaluate((findingId) => {
        const row = document.querySelector(`[data-finding="${findingId}"]`)
        return row !== null && row.contains(document.activeElement)
      }, FINDING_CURRENT),
    )
    .toBe(true)
})

test('a ready note offers Re-audit, File and Delete, and never Retry', async ({ page }) => {
  await page.goto(`/notes/${seed.plain.noteId}`)

  // The page's own anchor: the head's h1 is rendered from the detail read, and
  // every control below exists only once that read has resolved. That first
  // render gets the navigation budget, not an assertion's — `waitFor` is given
  // 30 s (its own default is none), and every assertion after it keeps the 5 s
  // default. Measured on CI: this same anchor timed out at 5 s once and passed
  // in 2.4 s on the retry, so the 5 s window is the flake, not the read.
  const heading = page.getByRole('heading', { name: seed.plain.title })
  await heading.waitFor({ state: 'visible', timeout: 30_000 })
  await expect(heading).toBeVisible()

  const reaudit = page.getByRole('button', { name: 'Re-audit' })
  await expect(reaudit).toBeVisible()
  await expect(reaudit).toBeEnabled()
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0)

  await page.getByRole('button', { name: `Actions for ${seed.plain.title}` }).click()
  // Exactly the two verbs, so a Retry hiding as a menu item is caught too.
  await expect(page.getByRole('menuitem')).toHaveText([/^File/, /^Delete/])

  // The dialog opens and closes; its bodies are 5.3's unit specs.
  await page.getByRole('menuitem', { name: /^File/ }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
})

test('a note that failed at transcription offers Retry, and no Re-audit', async ({ page, request }) => {
  await serveDetail(page, request, seed.plain, (note) => ({
    ...note,
    status: 'failed',
    stage: 'transcribing',
    audioAvailable: false,
  }))

  await page.goto(`/notes/${seed.plain.noteId}`)
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Re-audit' })).toHaveCount(0)
  await expect(page.getByText('Stage: transcribing')).toBeVisible()
})

test('a purged recording says so, and draws no player', async ({ page, request }) => {
  await serveDetail(page, request, seed.filed, (note) => ({
    ...note,
    status: 'ready',
    source: 'audio',
    audioAvailable: false,
  }))

  await page.goto(`/notes/${seed.filed.noteId}`)
  await expect(page.getByText("This note's recording is not stored; the transcript is kept.")).toBeVisible()
  await expect(page.locator('audio')).toHaveCount(0)
  await expect(page.getByRole('tab', { name: /^Summary/ })).toBeVisible()
})

test('a note with participants names them in the meta line, and a note with none prints no such line', async ({ page, request }) => {
  // #1474: the source names the room, the detail's meta line reads it back.
  const withPeople = await createNote(request, {
    title: `Notes gate ${RUN} participants`,
    transcript: PASTE,
    participants: [{ name: 'Ada' }, { name: 'Boris' }],
  })

  await page.goto(`/notes/${withPeople.noteId}`)
  await expect(page.getByText('Participants: Ada, Boris')).toBeVisible()

  // A note the source named nobody in says nothing at all — no bare label.
  await page.goto(`/notes/${seed.plain.noteId}`)
  await expect(page.getByText(/^Participants:/)).toHaveCount(0)

  // And the key itself never reaches a reader, in the text or in an attribute.
  expect(await page.content()).not.toContain('notes.detail.participants')
})

test('delete confirms by title, returns to the library, and the row is gone', async ({ page, request }) => {
  const title = `Notes gate ${RUN} doomed`
  const doomed = await createNote(request, { title, transcript: PASTE })

  // Listed first, so the absence after the delete is a change, not a page that never rendered.
  await page.goto('/notes')
  await expect(page.locator(`a[href="/notes/${doomed.noteId}"]`)).toBeVisible()

  await page.goto(`/notes/${doomed.noteId}`)
  await page.getByRole('button', { name: `Actions for ${title}` }).click()
  await page.getByRole('menuitem', { name: /^Delete/ }).click()

  const confirm = page.getByRole('alertdialog')
  await expect(confirm).toBeVisible()
  await expect(confirm).toContainText(title)
  await confirm.getByRole('button', { name: 'Delete' }).click()

  await expect(page).toHaveURL(/\/notes\/?$/)
  await expect(page.locator(`a[href="/notes/${doomed.noteId}"]`)).toHaveCount(0)
})

test('both languages render, their headings differ, and neither leaks a raw key', async ({ page, context, baseURL }) => {
  const heading = page.getByRole('heading', { level: 1 })
  const seen: string[] = []

  /** The page's text and every attribute that reaches a reader — a raw key can hide in an aria-label or a menu item. */
  const readable = () =>
    page.evaluate(() => {
      const parts = [document.body.innerText]
      for (const el of document.body.querySelectorAll('*')) {
        for (const name of ['aria-label', 'placeholder', 'title', 'alt']) {
          const value = el.getAttribute(name)
          if (value) parts.push(value)
        }
      }
      return parts.join('\n')
    })

  for (const [locale, expected, transcript] of [
    ['en', 'Notes', 'Transcript'],
    ['ru', 'Заметки', 'Расшифровка'],
  ] as const) {
    await context.addCookies([{ name: 'kn_lang', value: locale, url: baseURL! }])

    await page.goto('/notes')
    await expect(heading).toHaveText(expected)
    seen.push(await heading.innerText())
    expect(await readable()).not.toMatch(/notes\.[A-Za-z]/)

    // The detail carries the catalogue too — the action labels, the tab strip and
    // the menu behind the actions trigger, opened so its items are checked too.
    await page.goto(`/notes/${seed.plain.noteId}`)
    await expect(page.getByRole('region', { name: transcript }).getByRole('heading', { level: 2 })).toHaveText(transcript)
    await expect(page.getByRole('button', { name: new RegExp(locale === 'ru' ? '^Повторить аудит' : '^Re-audit') })).toBeVisible()
    expect(await readable()).not.toMatch(/notes\.[A-Za-z]/)

    await page.getByRole('button', { name: new RegExp(locale === 'ru' ? '^Действия для' : '^Actions for') }).click()
    await expect(page.getByRole('menuitem', { name: new RegExp(locale === 'ru' ? '^Подшить' : '^File') })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: new RegExp(locale === 'ru' ? '^Удалить' : '^Delete') })).toBeVisible()
    expect(await readable()).not.toMatch(/notes\.[A-Za-z]/)
    await page.keyboard.press('Escape')
  }

  expect(seen).toHaveLength(2)
  expect(seen[0]).not.toBe(seen[1])
})
