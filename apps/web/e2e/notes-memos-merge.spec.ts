import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import type { MemoListResponse, MemoSegment, NoteSegment, PlaudLinkResponse } from '@knowledge/contracts'
import { API, RUN, createNote, expectOk, overflow, seedProject, seedWorkspace, silentWav, switchNotes } from './fixtures/notes'
import { deleteMemo, seedMemo } from './fixtures/memos'
import { execute } from './fixtures/db'

/*
 * #1606 — the phase gate over the merged notes/recordings page (#1596, the
 * page that hosts docs/features/88's library and docs/features/68's recordings
 * behind one head and one tab strip).
 *
 * `notes-memos-page.spec.ts` is the merge's smoke proof: two tabs, the URL
 * rule, one rail row and both detail pages, with both halves available. This
 * file is the matrix that smoke deliberately leaves out, and it is the gate
 * the issue asks for:
 *
 * - the four availability combinations, each seeded through the two real
 *   switches — the person's `notesEnabled` and the workspace's `memos` entry in
 *   `disabled_features` — at 390 and 1440: both on → two tabs; only notes →
 *   the library without a one-tab strip; only memos → the recordings without a
 *   one-tab strip; neither → the notes switch-off explanation;
 * - each tab's own body, unchanged: notes' search, state/unfiled filters and
 *   the create dialog, the recordings' upload, Plaud panel, type/tag filters
 *   and player;
 * - the hidden tab's list is not fetched, counted as a `page.on('request')`
 *   tally of the two list reads per tab;
 * - one rail row in every reachable state (`/memos` is not a rail row);
 * - the phone header keeps the page's pattern: `document.documentElement
 *   .scrollWidth <= innerWidth` at 390 after the combined header and strip.
 *
 * **One worker, one database.** `PATCH /v1/me/notes` is one row for the whole
 * person, and this file flips it per case, so two copies of the spec against
 * one database would switch the library out from under each other. A
 * Playwright file runs in one worker and the `coedit-e2e` job runs the suite at
 * `--workers=1`; the switch is restored to the value observed in `beforeAll`,
 * never to an assumed one — the same rule `notes.spec.ts` and
 * `notes-memos-page.spec.ts` follow.
 *
 * **The memo is a database lever, and only the memo's missing columns are.**
 * No route creates a transcribed memo (an upload reserves a row and the worker
 * transcribes it), so the row is `fixtures/memos.ts`'s, exactly as
 * `notes-memos-page.spec.ts` seeds it. One `UPDATE` then gives it the type, the
 * tag and the audio key the list's type filter, tag filter and player draw
 * from — columns no route writes on this stack. Every read, filter and control
 * behind them is the shipped one.
 *
 * **Two reads are overlaid in one case and nowhere else.** `.env.example` ships
 * `TRANSCRIPTION_PROVIDER=none` and no Plaud OAuth app, so the shipped stack
 * draws neither the upload nor the Plaud panel (the panel is absent where Plaud
 * is not offered, and the upload is replaced by the server's own switch-off
 * notice). The case that proves the tab still offers them answers those two
 * configuration reads — `GET /v1/memos` and `GET /v1/plaud/link` — with the
 * shape a configured server reports, over the real rows; `page.route` is the
 * `editor-load-failure.spec.ts` precedent, and the rows, the filters and the
 * player stay the API's own.
 */

/* ---------------------------------------------------------------- the seed */

/** The search token: alphanumeric, so the `simple` tsquery finds the note on this stack and in CI. */
const NOTE_TOKEN = `gate${RUN}`
const NOTE_TITLE = `Notes gate ${RUN} note`
const MEMO_TITLE = `Notes gate ${RUN} recording`
const MEMO_TAG = `gate-${RUN}`

const NOTE_TRANSCRIPT: NoteSegment[] = [
  { i: 0, start: 0, end: 3, text: `The ${NOTE_TOKEN} note opens on the merged page.` },
  { i: 1, start: 3, end: 6, text: 'The recordings tab sits beside it.' },
]

/** A transcript the memo carries; the list never renders it, the detail read does. */
const MEMO_TRANSCRIPT: MemoSegment[] = [{ i: 0, start: 0, end: 3, text: 'The recording tab is the second half.' }]

const WIDTHS = [
  [1440, 900],
  [390, 844],
] as const

interface Availability {
  notes: boolean
  memos: boolean
}

let ownedWorkspace: { workspaceId: string; name: string } | null = null
let projectId = ''
let noteId = ''
let memoId = ''
/** Every note this run created, tracked at creation: a failed seed still leaves nothing behind. */
const createdNotes: string[] = []
/** The person's switch as this run found it — null while unknown; the teardown restores only an observed state. */
let switchWasEnabled: boolean | null = null

/* -------------------------------------------------------------- the switches */

/**
 * Seed one availability combination through the two real switches and leave
 * every other value as found: the person's `notesEnabled` by `PATCH
 * /v1/me/notes`, and the workspace's `memos` entry inside its complete
 * `disabled` list (`PUT /v1/workspaces/:id/features` replaces the whole list,
 * so the other entries are preserved).
 */
async function availability(request: APIRequestContext, want: Availability): Promise<void> {
  await switchNotes(request, want.notes)
  const id = ownedWorkspace!.workspaceId
  const current = (await (
    await expectOk(await request.get(`${API}/v1/workspaces/${id}/features`), 'GET /v1/workspaces/:id/features')
  ).json()) as { disabled: string[] }
  const disabled = current.disabled.filter((feature) => feature !== 'memos')
  await expectOk(
    await request.put(`${API}/v1/workspaces/${id}/features`, {
      data: { disabled: want.memos ? disabled : [...disabled, 'memos'] },
    }),
    'PUT /v1/workspaces/:id/features',
  )
}

/**
 * The columns the recordings list's controls read that no route writes on this
 * stack: a type (`daily`, so the type filter has something to narrow to), one
 * tag (so the tag filter is drawn at all) and a live audio key (so the player is
 * drawn: the list offers it for a row whose audio is not purged).
 */
function dressMemo(memoId: string): void {
  const tags = JSON.stringify([MEMO_TAG]).replace(/'/g, "''")
  execute(
    `UPDATE memos SET type = 'daily', tags = '${tags}'::jsonb, audio_key = 'memos/${memoId}/source.m4a', ` +
      `audio_purged_at = NULL, duration_seconds = 12 WHERE id = '${memoId}';`,
  )
}

/* ------------------------------------------------------------- the helpers */

/**
 * The API path the browser asked for. The app reaches the API through its own
 * origin under `/api` — Vite's proxy in development, the `coedit-e2e` job's
 * Caddy in CI — so a route the page reads arrives as `/api/v1/notes` and is the
 * API's `/v1/notes`.
 */
const apiPath = (url: URL): string => url.pathname.replace(/^\/api(?=\/v1\/)/, '')

/**
 * Count the two list reads for the life of one page. The path is the list route
 * exactly, so a detail read (`/v1/notes/:id`), the owner's search
 * (`/v1/notes/search`) and the audio route never count.
 */
function tallyListReads(page: Page): { notes: () => number; memos: () => number } {
  const counts = { notes: 0, memos: 0 }
  page.on('request', (req) => {
    if (req.method() !== 'GET') return
    const path = apiPath(new URL(req.url()))
    if (path === '/v1/notes') counts.notes += 1
    else if (path === '/v1/memos') counts.memos += 1
  })
  return { notes: () => counts.notes, memos: () => counts.memos }
}

/**
 * The rail's rows. The rail is a drawer under `lg` (`AppShell` keeps the
 * desktop aside hidden), and a role query matches nothing in a hidden subtree —
 * so this is `href`, the row's own identity, and the label is asserted beside
 * it. `/memos` must never be one of them: it is a redirect, not a destination.
 */
const railNotes = (page: Page) => page.locator('aside a[href="/notes"]')
const railMemos = (page: Page) => page.locator('aside a[href="/memos"]')

/** Pick one option in a `@knowledge/ui/select` by the trigger's accessible name. */
async function pick(page: Page, trigger: string, option: string | RegExp): Promise<void> {
  await page.getByRole('combobox', { name: trigger }).click()
  await page.getByRole('option', { name: option }).click()
}

/** The page's width measurement, with the width in the failure message. */
async function expectNoSidewaysScroll(page: Page, width: number): Promise<void> {
  const box = await overflow(page)
  expect(box.document, `the merged page overflows at ${width}px (${box.document} > ${box.viewport})`).toBeLessThanOrEqual(
    box.viewport,
  )
}

/* ---------------------------------------------------------------- the setup */

/** The active workspace and project, as the server render (cookie) and the client (`localStorage`) both resolve them. */
test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([
    { name: 'kn_lang', value: 'en', url: baseURL! },
    { name: 'kn_ws', value: ownedWorkspace?.workspaceId ?? '', url: baseURL! },
    { name: 'kn_proj', value: projectId, url: baseURL! },
  ])
  await context.addInitScript(
    ([workspaceId, project]) => {
      try {
        localStorage.setItem('kn_ws', workspaceId)
        localStorage.setItem('kn_proj', project)
      } catch {
        /* storage unavailable */
      }
    },
    [ownedWorkspace?.workspaceId ?? '', projectId] as const,
  )
})

test.beforeAll(async ({ request }) => {
  const me = await expectOk(await request.get(`${API}/v1/me`), 'GET /v1/me')
  // Observed, never assumed: an answer without the field leaves the state
  // unknown, and the teardown then writes nothing over a stored `true`.
  const notesEnabled = ((await me.json()) as { notesEnabled?: boolean }).notesEnabled
  switchWasEnabled = typeof notesEnabled === 'boolean' ? notesEnabled : null
  await switchNotes(request, true)

  // A workspace of this run's own, its purpose answered (a fresh workspace's
  // admin is otherwise sent to `/setup/purpose` on every route): the recordings
  // are project-scoped, and the matrix flips this workspace's `memos` switch
  // without touching anyone else's.
  const workspace = await seedWorkspace(request, `Notes gate ${RUN}`, (created) => {
    ownedWorkspace = created
  })
  const project = await seedProject(request, workspace.workspaceId, `Notes gate ${RUN} project`)
  projectId = project.projectId

  const note = await createNote(request, { title: NOTE_TITLE, projectId, transcript: NOTE_TRANSCRIPT }, createdNotes)
  noteId = note.noteId

  memoId = seedMemo({
    workspaceId: workspace.workspaceId,
    projectId,
    title: MEMO_TITLE,
    transcript: MEMO_TRANSCRIPT,
    matches: [],
    participants: [],
  })
  dressMemo(memoId)
})

test.afterAll(async ({ request }) => {
  // The workspace's recordings switch first: `DELETE /v1/memos/:id` is the
  // section's own route and answers 404 while `memos` is off in the workspace,
  // so a run that stopped on the `neither` case would otherwise leave its memo
  // row behind. The workspace is this run's and is deleted below, so the
  // section is set rather than restored — only the person's switch is put back
  // to the value observed in `beforeAll`.
  if (ownedWorkspace) await availability(request, { notes: true, memos: true })

  // Tracked as it is created, never derived from a fixture a throw can leave
  // unset: the note first, then the memo, then the workspace (whose teardown is
  // the project's too), then the person's switch as observed.
  for (const id of createdNotes) await request.delete(`${API}/v1/notes/${id}`)
  if (memoId) await deleteMemo(request, memoId)
  if (ownedWorkspace) {
    await request.delete(`${API}/v1/workspaces/${ownedWorkspace.workspaceId}?confirm=${encodeURIComponent(ownedWorkspace.name)}`)
  }
  if (switchWasEnabled !== null) await switchNotes(request, switchWasEnabled)
})

/* ------------------------------------------------------------------ the gate */

for (const [width, height] of WIDTHS) {
  test.describe(`the merged page at ${width}`, () => {
    /* ---------------------------------------------------------- the tab host */

    test('both available: two tabs, the URL rule, and Back does not walk the tabs', async ({ page, request }) => {
      await availability(request, { notes: true, memos: true })
      await page.setViewportSize({ width, height })
      // An in-app page first, so Back has somewhere to go that is not `/notes`.
      await page.goto('/settings/features')

      // One rail row, drawn under Home; `/memos` is not a row of its own. The
      // rail is a drawer at 390, so the row is a DOM fact there rather than a
      // visible one — the row's count is the criterion, not its visibility.
      await expect(railNotes(page)).toHaveCount(1)
      await expect(railNotes(page)).toContainText('Notes')
      await expect(railMemos(page)).toHaveCount(0)

      if (width === 1440) {
        // The row is a working destination: a click opens the merged page.
        await railNotes(page).click()
        await expect(page).toHaveURL(/\/notes$/)
      } else {
        await page.goto('/notes')
      }

      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Notes & recordings')
      await expect(page, 'the default tab wrote ?tab=').not.toHaveURL(/[?&]tab=/)

      const notesTab = page.getByRole('tab', { name: 'Notes' })
      const memosTab = page.getByRole('tab', { name: 'Memos' })
      await expect(page.getByRole('tablist', { name: 'Notes and recordings' })).toHaveCount(1)
      await expect(page.getByRole('tab')).toHaveCount(2)
      await expect(notesTab).toHaveAttribute('aria-selected', 'true')
      await expect(memosTab).toHaveAttribute('aria-selected', 'false')

      // The notes tab is the current library: its own search box and this run's note.
      await expect(page.getByRole('searchbox', { name: 'Search your notes' })).toBeVisible()
      await expect(page.locator(`a[href="/notes/${noteId}"]`)).toContainText(NOTE_TITLE)

      await memosTab.click()
      await expect(page).toHaveURL(/\?tab=memos$/)
      await expect(memosTab).toHaveAttribute('aria-selected', 'true')
      // The recordings tab is the current list: this run's memo, and the notes
      // library is unmounted rather than hidden.
      await expect(page.locator(`a[href="/memos/${memoId}"]`)).toContainText(MEMO_TITLE)
      await expect(page.getByRole('searchbox', { name: 'Search your notes' })).toHaveCount(0)

      // The default tab clears the parameter, and each switch replaces: Back
      // leaves the page rather than walking the tabs tried on the way here.
      await notesTab.click()
      await expect(page, 'the default tab did not clear ?tab=').not.toHaveURL(/[?&]tab=/)
      await memosTab.click()
      await expect(page).toHaveURL(/\?tab=memos$/)
      await page.goBack()
      await expect(page).toHaveURL(/\/settings\/features$/)
    })

    /* ------------------------------------------------------- the notes body */

    test('both available: the notes body keeps its search, its filters and its create entry', async ({ page, request }) => {
      await availability(request, { notes: true, memos: true })
      await page.setViewportSize({ width, height })
      await page.goto('/notes')

      const row = page.locator(`a[href="/notes/${noteId}"]`)
      await expect(row).toContainText(NOTE_TITLE)
      const search = page.getByRole('searchbox', { name: 'Search your notes' })
      await expect(search).toBeVisible()

      // Search is the owner's own index (`/v1/notes/search`), not page search:
      // a typed token reaches the row the browse list already showed, and the
      // answer is the one the typed token asked for — an ignored field would
      // otherwise leave the browse list on screen and pass.
      const searched = page.waitForResponse((res) => {
        const url = new URL(res.url())
        return apiPath(url) === '/v1/notes/search' && url.searchParams.get('q') === NOTE_TOKEN
      })
      await search.fill(NOTE_TOKEN)
      expect((await searched).ok(), 'GET /v1/notes/search refused the query').toBe(true)
      await expect(row).toContainText(NOTE_TITLE)
      await search.fill('')
      await expect(row).toContainText(NOTE_TITLE)

      // The state filter narrows server-side: this run's note is `ready`, so
      // `failed` must empty the list, and `every state` must bring it back.
      const failed = page.waitForRequest((req) => {
        const url = new URL(req.url())
        return apiPath(url) === '/v1/notes' && url.searchParams.get('status') === 'failed'
      })
      await pick(page, 'Filter by state', 'Failed')
      await failed
      await expect(row).toHaveCount(0)
      await expect(page.getByText('Nothing matches')).toBeVisible()
      await pick(page, 'Filter by state', 'Every state')
      await expect(row).toContainText(NOTE_TITLE)

      // Unfiled is a chip over the same library: the note is filed to this
      // run's project, so the chip must drop it — and clearing restores it.
      const unfiled = page.waitForRequest((req) => {
        const url = new URL(req.url())
        return apiPath(url) === '/v1/notes' && url.searchParams.get('unfiled') === 'true'
      })
      await page.getByRole('button', { name: 'Unfiled' }).click()
      await unfiled
      await expect(row).toHaveCount(0)
      await page.getByRole('button', { name: 'Clear filters' }).click()
      await expect(row).toContainText(NOTE_TITLE)

      // The head's entry is the library's own dialog, and it still opens here.
      await page.getByRole('button', { name: 'New note' }).click()
      const dialog = page.getByRole('dialog')
      await expect(dialog.getByRole('heading', { name: 'New note' })).toBeVisible()
      await expect(dialog.getByPlaceholder('Paste a transcript — one line per turn')).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(dialog).toHaveCount(0)
    })

    /* ------------------------------------------------------ the memos body */

    test('both available: the recordings body keeps its upload, Plaud panel, filters and player', async ({ page, request }) => {
      await availability(request, { notes: true, memos: true })

      // The two configuration reads this stack does not carry (see the header):
      // the server's transcription switch and the Plaud app. The rows stay real.
      await page.route(
        (url) => apiPath(url) === '/v1/memos',
        async (route) => {
          const answer = await route.fetch()
          const body = (await answer.json()) as MemoListResponse
          await route.fulfill({ response: answer, json: { ...body, transcription: { enabled: true, missing: null } } })
        },
      )
      await page.route(
        (url) => apiPath(url) === '/v1/plaud/link',
        (route) =>
          route.fulfill({
            json: { configured: true, linked: false, needsReconnect: false, accountLabel: null } satisfies PlaudLinkResponse,
          }),
      )
      // The audio the row's player asks for the moment it is pressed; the route
      // itself answers a presigned redirect to storage this gate does not own.
      await page.route(
        (url) => apiPath(url) === `/v1/memos/${memoId}/audio`,
        (route) => {
          const body = silentWav(4)
          return route.fulfill({
            status: 200,
            contentType: 'audio/wav',
            headers: { 'accept-ranges': 'bytes', 'content-length': String(body.length) },
            body,
          })
        },
      )

      await page.setViewportSize({ width, height })
      await page.goto('/notes?tab=memos')

      const row = page.locator(`a[href="/memos/${memoId}"]`)
      await expect(row).toContainText(MEMO_TITLE)

      // The uploader and the second source, each drawn only for a server that
      // offers it — which is the read overlaid above.
      await expect(page.getByRole('button', { name: 'Upload recording' })).toBeVisible()
      await expect(page.locator('section[aria-label="Plaud"]')).toBeVisible()
      await expect(page.getByRole('button', { name: 'Link Plaud account' })).toBeVisible()

      // The type filter is a server-side narrowing of the same list: the row
      // carries `daily`, so choosing it must keep the row and ask with `type`.
      // The answer, not only the request, is what the assertion after it reads:
      // `keepPreviousData` keeps the previous rows on screen while the filtered
      // read is in flight, so a filter that answered nothing would look right
      // until the response landed.
      const typed = page.waitForResponse((res) => {
        const url = new URL(res.url())
        return apiPath(url) === '/v1/memos' && url.searchParams.get('type') === 'daily'
      })
      await pick(page, 'Filter by type', 'Daily')
      expect((await typed).ok(), 'GET /v1/memos refused the type filter').toBe(true)
      await expect(row).toContainText(MEMO_TITLE)

      // The tag filter appears for a list that carries tags, and narrows the
      // same way. The option's label is the tag with its `#`.
      const tagged = page.waitForResponse((res) => {
        const url = new URL(res.url())
        return apiPath(url) === '/v1/memos' && url.searchParams.get('tag') === MEMO_TAG
      })
      await pick(page, 'Filter by tag', `#${MEMO_TAG}`)
      expect((await tagged).ok(), 'GET /v1/memos refused the tag filter').toBe(true)
      await expect(row).toContainText(MEMO_TITLE)

      // The player is a remote control for the list's one element: pressing
      // play is the proof the row's recording is the one it asks for.
      const audio = page.waitForRequest((req) => apiPath(new URL(req.url())) === `/v1/memos/${memoId}/audio`)
      await page.getByRole('button', { name: `Play ${MEMO_TITLE}` }).click()
      await audio
      await expect(page.getByRole('button', { name: `Pause ${MEMO_TITLE}` })).toBeVisible()
    })

    /* ------------------------------------------------------ the no-fetch rule */

    test('both available: the hidden tab\u2019s list is not fetched', async ({ page, request }) => {
      await availability(request, { notes: true, memos: true })
      const reads = tallyListReads(page)
      await page.setViewportSize({ width, height })

      await page.goto('/notes')
      await expect(page.locator(`a[href="/notes/${noteId}"]`)).toContainText(NOTE_TITLE)
      // Two facts, one count: the visible tab read its own list exactly once
      // (so the zero below is not vacuous), and the hidden one read nothing. An
      // exact one is what the measurement shows, and a second read of the
      // visible list would be a refetch no case here asks for.
      const notesOnScreen = reads.notes()
      expect(notesOnScreen, 'the notes tab did not read its own list exactly once').toBe(1)
      expect(reads.memos(), 'the hidden recordings list was fetched on the notes tab').toBe(0)

      await page.getByRole('tab', { name: 'Memos' }).click()
      await expect(page.locator(`a[href="/memos/${memoId}"]`)).toContainText(MEMO_TITLE)
      // The other way round: the recordings read once, and the now-hidden notes
      // list was not read again (`v-if` unmounts the body; nothing polls it).
      expect(reads.notes(), 'switching tabs re-read the hidden notes list').toBe(notesOnScreen)
      expect(reads.memos(), 'the recordings tab did not read its own list exactly once').toBe(1)
    })

    /* ------------------------------------------------------- availability */

    test('only notes: the library, without a one-tab strip', async ({ page, request }) => {
      await availability(request, { notes: true, memos: false })
      await page.setViewportSize({ width, height })
      await page.goto('/notes')

      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Notes')
      // One tab is chrome that offers nothing: the strip is not drawn at all.
      await expect(page.getByRole('tab')).toHaveCount(0)
      await expect(page.getByRole('searchbox', { name: 'Search your notes' })).toBeVisible()
      await expect(page.locator(`a[href="/notes/${noteId}"]`)).toContainText(NOTE_TITLE)
      await expect(page.getByText('Notes are off for you')).toHaveCount(0)

      // The merged page is still one destination.
      await expect(railNotes(page)).toHaveCount(1)
      await expect(railMemos(page)).toHaveCount(0)
      await expectNoSidewaysScroll(page, width)
    })

    test('only memos: the recordings, without a one-tab strip', async ({ page, request }) => {
      await availability(request, { notes: false, memos: true })
      await page.setViewportSize({ width, height })
      await page.goto('/notes')

      // The single section names itself, and the recordings are the body.
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Memos')
      await expect(page.getByRole('tab')).toHaveCount(0)
      await expect(page.locator(`a[href="/memos/${memoId}"]`)).toContainText(MEMO_TITLE)
      await expect(page.getByRole('searchbox', { name: 'Search your notes' })).toHaveCount(0)

      // One row, and it is the merged page's — the workspace runs recordings.
      await expect(railNotes(page)).toHaveCount(1)
      await expect(railMemos(page)).toHaveCount(0)
      await expectNoSidewaysScroll(page, width)
    })

    test('neither: the notes switch-off explanation', async ({ page, request }) => {
      await availability(request, { notes: false, memos: false })
      await page.setViewportSize({ width, height })
      await page.goto('/notes')

      // The existing notes-off state, unchanged: a title, the reason and a way
      // to the settings page that owns the switch.
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Notes')
      await expect(page.getByText('Notes are off for you')).toBeVisible()
      await expect(page.locator('a[href="/settings/features"]').first()).toBeVisible()
      await expect(page.getByRole('tab')).toHaveCount(0)
      await expect(page.locator(`a[href="/notes/${noteId}"]`)).toHaveCount(0)

      // No switch offers the page, so the rail has no row for it — and the
      // recordings never grow one of their own.
      await expect(railNotes(page)).toHaveCount(0)
      await expect(railMemos(page)).toHaveCount(0)
      await expectNoSidewaysScroll(page, width)
    })

    /* ------------------------------------------------------ the matrix, both on */

    test('both available: the two-tab page keeps one rail row and fits the phone', async ({ page, request }) => {
      await availability(request, { notes: true, memos: true })
      await page.setViewportSize({ width, height })
      await page.goto('/notes')

      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Notes & recordings')
      await expect(page.getByRole('tab')).toHaveCount(2)
      await expect(railNotes(page)).toHaveCount(1)
      await expect(railMemos(page)).toHaveCount(0)
      await expectNoSidewaysScroll(page, width)
    })
  })
}

/* -------------------------------------------------------- the two redirects */

test('/memos lands on the recordings tab, with the rest of its query', async ({ page, request }) => {
  await availability(request, { notes: true, memos: true })
  await page.goto('/memos')
  await expect(page).toHaveURL(/\/notes\?tab=memos$/)
  await expect(page.getByRole('tab', { name: 'Memos' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator(`a[href="/memos/${memoId}"]`)).toContainText(MEMO_TITLE)

  // A query the redirect carries: `/memos` was a linkable destination, and a
  // parameter must not be dropped on the way to the tab.
  await page.goto('/memos?from=mail')
  await expect(page).toHaveURL(/\/notes\?/)
  const query = new URL(page.url()).searchParams
  expect(query.get('from')).toBe('mail')
  expect(query.get('tab')).toBe('memos')
})

test('both detail pages still open under the merged page', async ({ page, request }) => {
  await availability(request, { notes: true, memos: true })
  await page.goto(`/notes/${noteId}`)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(NOTE_TITLE)

  await page.goto(`/memos/${memoId}`)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(MEMO_TITLE)
})