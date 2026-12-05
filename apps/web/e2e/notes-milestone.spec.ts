import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { NoteDetail, NoteSegment } from '@knowledge/contracts'
import {
  API,
  FINDING_CURRENT,
  FINDING_WITHHELD,
  QUOTE,
  RUN,
  auditedOverlay,
  createNote,
  expectOk,
  openTab,
  overflow,
  promoteReference,
  railLayout,
  readPagePath,
  reownNote,
  seedProject,
  seedWorkspace,
  serveDetail,
  switchNotes,
} from './fixtures/notes'

/*
 * 8.5 · the browser proof and the release gate (#1508, docs/features/88).
 *
 * What this file proves that #1512 (8.4) does not: the person's surface, as a
 * browser meets it. 8.4 proves the API-level acceptance cases against live
 * infra — the external MCP key, the two-workspace audit, the 30-minute
 * recording, idempotent ingest, the ceiling, and a stranger's bare 404. None of
 * those draws a page. Here: the library with no workspace selected (A), the
 * note page's four panels and its references (B), the two widths and both
 * locales (C), owner isolation as the browser shows it (D), and the withheld
 * finding beside a current one (E).
 *
 * Everything a route can write is written through the route: the workspace and
 * its purpose step, the projects, the page and its publication, the note and
 * its transcript. Only the AI-derived blocks are overlaid (`auditedOverlay`:
 * a stored summary, audit findings, an `errorAnalysis` — no write route exists
 * and a live pass needs a model provider), and #1439/#1448 own the API's own
 * derivation of them.
 *
 * Two stack facts shape the seeding, and both are named in the PR:
 *
 * - **The person is always the dev principal.** `AUTH_MODE=none` answers
 *   `DEV_PRINCIPAL` before any token is read (`token-auth.service.ts:49`), so
 *   no route can make the browser somebody else. Case D creates a note as that
 *   principal and re-owns it in the database — the 8.4 precedent, and the only
 *   lever `notes.owner_id` (a plain uuid column, no FK) needs.
 * - **A page mention cannot be promoted here.** Resolution enumerates the
 *   owner's `workspace_members` rows and `POST /v1/workspaces` writes none for
 *   the dev principal ("membership would violate the FK" — `workspace_members`
 *   references `users`, and the dev principal has no `users` row). Case B
 *   therefore asserts the `file` shape the create really wrote, then applies
 *   exactly the resolver's own promotion (`promoteReference`) so the shipped
 *   read path is proven against a real page: its link, its `target`, the page it
 *   opens, and the `withheld` row once that page is gone.
 *
 * Like every notes spec, this file owns the person's switch while it runs and
 * restores the state it observed.
 */

const PAGE_TITLE = `Notes milestone ${RUN} page`
const NOTE_TITLE = `Notes milestone ${RUN} note`
const RECAP = 'The gate read this note against one workspace and found it consistent.'
/** A URL with no word the masker treats as a credential trigger (`token`, `key`, `secret`…), so it survives verbatim. */
const URL_LABEL = 'https://example.test/notes/1508-browser-gate'
/** A file-shaped token no page carries: the note names a path, not a page. (A real path, and one whose text
 *  does not match the raw-i18n-key scan `/notes\.[A-Za-z]/` — a token the page legitimately prints must not
 *  look like a leaked key.) */
const FILE_LABEL = 'apps/api/src/notes/note-references.ts'
const FOREIGN_TITLE = `Notes milestone ${RUN} somebody else`
const FOREIGN_OWNER = randomUUID()
const FOREIGN: NoteSegment[] = [
  { i: 0, start: 0, end: 2, text: 'A line only the other person wrote.' },
  { i: 1, start: 2, end: 4, text: 'A second line nobody else may read.' },
]

/** The note's transcript: it names the page's exact path, a URL and a file — one mention of each kind. */
function transcriptFor(pagePath: string): NoteSegment[] {
  return [
    { i: 0, start: 0, end: 3, text: `The gate page lives at ${pagePath} in this workspace.` },
    { i: 1, start: 3, end: 6, text: `Its run notes are in ${URL_LABEL} for later.` },
    { i: 2, start: 6, end: 9, text: `The spec that proves it is ${FILE_LABEL} today.` },
  ]
}

interface Seed {
  workspaceId: string
  workspaceName: string
  pagerProjectId: string
  pagerProjectName: string
  note: NoteDetail
  pageId: string
  pagePath: string
}

let seed: Seed
let ownedWorkspace: { workspaceId: string; name: string } | null = null
const createdNotes: string[] = []
let switchWasEnabled: boolean | null = null

/** The blocks no route writes: the recap, the audit and its findings, the error analysis. */
const overlay = (note: NoteDetail): NoteDetail => ({ ...auditedOverlay(note, seed.workspaceId), summary: RECAP })

/** The `web` prefix the API derives a page's link from — the gate's own `WEB_BASE_URL`. */
const web = () => process.env.E2E_WEB_URL ?? 'http://localhost:5173'

/** The page's text and every attribute that reaches a reader — a raw key can hide in an aria-label or a menu item. */
const readable = (page: Page) =>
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

/** The one row of the References panel that carries this label. */
function referenceRow(page: Page, label: string) {
  return page.getByRole('region', { name: 'References' }).locator('li').filter({ hasText: label })
}

/* --------------------------------------------------------------- the setup */

test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }])
})

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' })
})

test.beforeAll(async ({ request }) => {
  const me = await expectOk(await request.get(`${API}/v1/me`), 'GET /v1/me')
  // Observed, never assumed: an answer without the field leaves the state
  // unknown, and the teardown then writes nothing — the switch is the person's,
  // and a `false` invented here would be written over a stored `true`.
  const notesEnabled = ((await me.json()) as { notesEnabled?: boolean }).notesEnabled
  switchWasEnabled = typeof notesEnabled === 'boolean' ? notesEnabled : null
  await switchNotes(request, true)

  const workspace = await seedWorkspace(request, `Notes milestone ${RUN}`, (created) => {
    ownedWorkspace = created
  })
  // Two projects: the page lives in one and is destroyed with it (case B), the
  // note is filed to the other — and a workspace's only project cannot be
  // deleted, which is the other reason the second one exists.
  const pager = await seedProject(request, workspace.workspaceId, `Notes milestone ${RUN} pager`)
  const keeper = await seedProject(request, workspace.workspaceId, `Notes milestone ${RUN} keeper`)

  // The page, nested once: `documents.path` is `/<parentId>/<id>/`, and a
  // top-level page's `/<id>/` is a single path part — the extractor wants two,
  // so a root's path can never be a mention at all.
  const pageContent = { mode: 'inline', format: 'markdown', text: `# ${PAGE_TITLE}\n\nThe gate lives here.\n` }
  const root = (
    ((await (
      await expectOk(
        await request.post(`${API}/v1/documents`, {
          data: { workspaceId: workspace.workspaceId, projectId: pager.projectId, title: `${PAGE_TITLE} index`, content: pageContent },
        }),
        'POST /v1/documents (root)',
      )
    ).json()) as { documentId: string }).documentId
  )
  const child = (
    ((await (
      await expectOk(
        await request.post(`${API}/v1/documents`, {
          data: {
            workspaceId: workspace.workspaceId,
            projectId: pager.projectId,
            parentId: root,
            title: PAGE_TITLE,
            content: pageContent,
          },
        }),
        'POST /v1/documents (page)',
      )
    ).json()) as { documentId: string }).documentId
  )
  // Published, so the link is the whole workspace's page rather than a private
  // draft whose only reader is its author.
  for (const documentId of [root, child]) {
    await expectOk(
      await request.post(`${API}/v1/documents/${documentId}/publish`, { data: {} }),
      'POST /v1/documents/:id/publish',
    )
  }
  const pagePath = await readPagePath(request, child)

  const note = await createNote(
    request,
    { title: NOTE_TITLE, projectId: keeper.projectId, transcript: transcriptFor(pagePath) },
    createdNotes,
  )

  seed = {
    workspaceId: workspace.workspaceId,
    workspaceName: workspace.name,
    pagerProjectId: pager.projectId,
    pagerProjectName: pager.name,
    note,
    pageId: child,
    pagePath,
  }
})

test.afterAll(async ({ request }) => {
  for (const noteId of createdNotes) await request.delete(`${API}/v1/notes/${noteId}`)
  if (ownedWorkspace) {
    await request.delete(`${API}/v1/workspaces/${ownedWorkspace.workspaceId}?confirm=${encodeURIComponent(ownedWorkspace.name)}`)
  }
  if (switchWasEnabled === false) await switchNotes(request, false)
})

/* ------------------------------------------------------------------ case A */

test('A · with no workspace selected the library lists the notes, never asks for one', async ({ page, context }) => {
  // The context is fresh: the harness added `kn_lang` and nothing else.
  expect((await context.cookies()).filter((cookie) => cookie.name === 'kn_ws'), 'the context started with a workspace').toHaveLength(0)

  const navigations: string[] = []
  const listReads: URL[] = []
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) navigations.push(frame.url())
  })
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.pathname === '/api/v1/notes' || url.pathname === '/v1/notes') listReads.push(url)
  })

  await page.goto('/notes')

  const row = page.locator(`a[href="/notes/${seed.note.noteId}"]`)
  await expect(row).toContainText(NOTE_TITLE)

  // No picker, no interview: the notes path never sends anybody to onboarding.
  expect(navigations.filter((url) => url.includes('/setup/purpose')), 'the library sent the reader to /setup/purpose').toEqual([])

  // The library's own read carries no workspace filter — the proof that the
  // page scopes by owner, not by a selection. (The shell may still adopt a
  // fallback workspace on boot; that is a rendering default, not a selection,
  // which is why the request's query is what this asserts.)
  expect(listReads.length, 'the library never asked the API for its notes').toBeGreaterThan(0)
  for (const url of listReads) {
    expect(url.searchParams.has('workspaceId'), `the list read filtered by workspace: ${url}`).toBe(false)
  }

  // And the path continues: a row opens the note, and its transcript renders.
  await row.click()
  await expect(page.getByRole('region', { name: 'Transcript' }).getByRole('heading', { level: 2 })).toHaveText('Transcript')
  await expect(page.getByText(transcriptFor(seed.pagePath)[0]!.text)).toBeVisible()
})

/* ------------------------------------------------------------------ case B */

test('B · the note page shows its four panels, and every reference a route can write', async ({ page, request, context, baseURL }) => {
  // What the create wrote, before any lever: the page mention is a `file`.
  const before = await expectOk(await request.get(`${API}/v1/notes/${seed.note.noteId}`), 'GET /v1/notes/:id')
  const stored = ((await before.json()) as { note: NoteDetail }).note.references ?? []
  const mentioned = stored.find((reference) => reference.label === seed.pagePath)
  expect(mentioned, 'the note stored no reference for the page it names').toBeDefined()
  expect(mentioned!.kind, 'the page mention resolved on a stack whose owner holds no membership').toBe('file')
  expect(mentioned!.documentId).toBeNull()

  // The promotion the resolver performs for a member owner, applied by hand —
  // see the header. The row is the create's; only its kind and page are written.
  promoteReference(seed.note.noteId, seed.pagePath, seed.pageId)

  // The shipped read path, asserted on the API's own answer: label kept, link derived.
  const detail = await expectOk(await request.get(`${API}/v1/notes/${seed.note.noteId}`), 'GET /v1/notes/:id')
  const references = ((await detail.json()) as { note: NoteDetail }).note.references ?? []
  const pageReference = references.find((reference) => reference.label === seed.pagePath)!
  expect(pageReference.kind).toBe('page')
  expect(pageReference.url).toBe(`${web()}/documents/${seed.pageId}`)
  expect(references.find((reference) => reference.label === URL_LABEL)).toMatchObject({
    kind: 'url',
    url: URL_LABEL,
  })
  expect(references.find((reference) => reference.label === FILE_LABEL)).toMatchObject({
    kind: 'file',
    url: null,
  })

  await serveDetail(page, request, seed.note, overlay)
  await page.goto(`/notes/${seed.note.noteId}`)

  // The transcript is the reading surface, and it carries every line.
  const transcript = page.getByRole('region', { name: 'Transcript' })
  await expect(transcript.getByRole('heading', { level: 2 })).toHaveText('Transcript')
  for (const segment of transcriptFor(seed.pagePath)) await expect(transcript.getByText(segment.text)).toBeVisible()

  // Summary: the stored recap, as prose.
  await openTab(page, /^Summary/)
  await expect(page.getByText(RECAP)).toBeVisible()

  // Audit: the group is the run's real workspace, named from the roster.
  await openTab(page, /^Audit/)
  const audit = page.getByRole('region', { name: 'Audit' })
  await expect(audit.getByRole('heading', { level: 3, name: seed.workspaceName })).toBeVisible()
  await expect(audit.getByText('Last read', { exact: false })).toBeVisible()

  // Error analysis: the three fields, then a citation that jumps to its finding.
  await openTab(page, /^Error analysis/)
  const analysis = page.getByRole('region', { name: 'Error analysis' })
  await expect(analysis.getByRole('heading', { name: 'What went wrong' })).toBeVisible()
  await expect(analysis.getByRole('heading', { name: 'Why', exact: true })).toBeVisible()
  await expect(analysis.getByRole('heading', { name: 'What to do' })).toBeVisible()
  await analysis.getByRole('button', { name: 'Show finding 1 in the audit' }).click()
  await expect(page.getByRole('tab', { name: /^Audit/ })).toHaveAttribute('aria-selected', 'true')
  await expect
    .poll(() =>
      page.evaluate((findingId) => {
        const row = document.querySelector(`[data-finding="${findingId}"]`)
        return row !== null && row.contains(document.activeElement)
      }, FINDING_CURRENT),
    )
    .toBe(true)

  // References: the page link, the URL link, and the file that is a label only.
  await openTab(page, /^References/)
  const pageRow = referenceRow(page, seed.pagePath)
  await expect(pageRow).toContainText('Page')
  const pageLink = pageRow.locator('a[href]')
  await expect(pageLink).toHaveCount(1)
  await expect(pageLink).toHaveAttribute('href', `${web()}/documents/${seed.pageId}`)
  await expect(pageLink).toHaveAttribute('target', '_blank')

  const urlRow = referenceRow(page, URL_LABEL)
  await expect(urlRow).toContainText('Link')
  await expect(urlRow.locator('a[href]')).toHaveAttribute('href', URL_LABEL)

  const fileRow = referenceRow(page, FILE_LABEL)
  await expect(fileRow).toContainText('File')
  await expect(fileRow.locator('a[href]'), 'a file the note names has no page and must not link').toHaveCount(0)

  // The page link opens: inside this run's workspace, so `/documents/<id>` can
  // read the page it names. (`/notes` never reads the selection; this is the
  // one case that sets it, for the page it opens.)
  await context.addCookies([{ name: 'kn_ws', value: seed.workspaceId, url: baseURL! }])
  await context.addInitScript((workspaceId) => {
    try {
      window.localStorage.setItem('kn_ws', String(workspaceId))
    } catch {
      /* storage unavailable — the cookie alone then decides the render */
    }
  }, seed.workspaceId)
  const [opened] = await Promise.all([page.waitForEvent('popup'), pageLink.click()])
  await expect(opened).toHaveURL(new RegExp(`/documents/${seed.pageId}$`))
  await expect(opened.getByRole('heading', { level: 1, name: PAGE_TITLE })).toBeVisible()

  // The page is gone: `DELETE /v1/projects/:id?mode=cascade` is the product's
  // only path that deletes a page. The reference keeps the note's own words and
  // loses the link — `withheld`, from the real API, with no overlay. The
  // overlay above would answer the reload with the body it captured while the
  // page still existed, so it is released first: this last read is the API's.
  await expectOk(
    await request.delete(
      `${API}/v1/projects/${seed.pagerProjectId}?mode=cascade&confirm=${encodeURIComponent(seed.pagerProjectName)}`,
    ),
    'DELETE /v1/projects/:id?mode=cascade',
  )
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  await page.reload()
  await openTab(page, /^References/)
  const goneRow = referenceRow(page, seed.pagePath)
  await expect(goneRow).toContainText('Page')
  await expect(goneRow.locator('a[href]'), 'a withheld page kept a link').toHaveCount(0)
})

/* ------------------------------------------------------------------ case C */

test('C · the library and the note page fit at 1440 and 390, and the rail changes band', async ({ page }) => {
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ] as const) {
    await page.setViewportSize({ width, height })

    await page.goto('/notes')
    await expect(page.locator(`a[href="/notes/${seed.note.noteId}"]`)).toBeVisible()
    const list = await overflow(page)
    expect(list.document, `the library overflows at ${width}px (${list.document} > ${list.viewport})`).toBeLessThanOrEqual(list.viewport)

    await page.goto(`/notes/${seed.note.noteId}`)
    await expect(page.getByRole('heading', { name: 'Transcript', level: 2 })).toBeVisible()
    const detail = await overflow(page)
    expect(detail.document, `the note page overflows at ${width}px (${detail.document} > ${detail.viewport})`).toBeLessThanOrEqual(
      detail.viewport,
    )

    const layout = await railLayout(page)
    expect(layout, 'the note page has no rail grid').not.toBeNull()
    if (!layout) return
    if (width === 1440) {
      expect(layout.rail.left, 'the rail is under the transcript at 1440px').toBeGreaterThanOrEqual(layout.column.right - 1)
      continue
    }
    // One column at 390, and the rail comes first — the detail's `order-first`.
    expect(Math.abs(layout.rail.left - layout.column.left), 'the rail is not in the transcript column at 390px').toBeLessThanOrEqual(1)
    expect(layout.rail.top, 'the rail is not above the transcript at 390px').toBeLessThan(layout.column.top)

    // The verbs are reachable on a phone, and they are exactly the ready note's.
    await page.getByRole('button', { name: `Actions for ${NOTE_TITLE}` }).click()
    await expect(page.getByRole('menuitem')).toHaveText([/^File…$/, /^Delete$/])
    await page.keyboard.press('Escape')
  }
})

test('C · both locales render at both widths, and the heading differs', async ({ page, context, baseURL }) => {
  const heading = page.getByRole('heading', { level: 1 })
  const seen: string[] = []

  for (const [locale, expected] of [
    // `/notes` is the merged page (#1596): this gate's workspace has the
    // recordings section on, so the head names both.
    ['en', 'Notes & recordings'],
    ['ru', 'Заметки и записи'],
  ] as const) {
    await context.addCookies([{ name: 'kn_lang', value: locale, url: baseURL! }])

    for (const [width, height] of [
      [1440, 900],
      [390, 844],
    ] as const) {
      await page.setViewportSize({ width, height })

      await page.goto('/notes')
      await expect(heading).toHaveText(expected)
      seen.push(await heading.innerText())
      const list = await overflow(page)
      expect(list.document, `the library overflows in ${locale} at ${width}px`).toBeLessThanOrEqual(list.viewport)
      expect(await readable(page), `a raw key reached the library in ${locale}`).not.toMatch(/notes\.[A-Za-z]/)

      await page.goto(`/notes/${seed.note.noteId}`)
      await expect(page.getByRole('region', { name: locale === 'ru' ? 'Расшифровка' : 'Transcript' })).toBeVisible()
      const detail = await overflow(page)
      expect(detail.document, `the note page overflows in ${locale} at ${width}px`).toBeLessThanOrEqual(detail.viewport)
      expect(await readable(page), `a raw key reached the note page in ${locale}`).not.toMatch(/notes\.[A-Za-z]/)

      // The menu is closed until something opens it, and its items carry copy too.
      await page.getByRole('button', { name: new RegExp(locale === 'ru' ? '^Действия для' : '^Actions for') }).click()
      await expect(page.getByRole('menuitem', { name: new RegExp(locale === 'ru' ? '^Подшить' : '^File') })).toBeVisible()
      expect(await readable(page), `a raw key reached the actions menu in ${locale}`).not.toMatch(/notes\.[A-Za-z]/)
      await page.keyboard.press('Escape')
    }
  }

  // Two headings for four renders: the language decides the copy, not the width.
  expect(new Set(seen).size, `the heading did not change with the locale: ${seen.join(' / ')}`).toBe(2)
  expect(seen).toContain('Notes & recordings')
  expect(seen).toContain('Заметки и записи')
})

/* ------------------------------------------------------------------ case D */

test('D · another person’s note is a bare 404, and the browser shows the error state', async ({ page, request }) => {
  const foreign = await createNote(request, { title: FOREIGN_TITLE, transcript: FOREIGN }, createdNotes)
  const me = await expectOk(await request.get(`${API}/v1/me`), 'GET /v1/me')
  const ownerId = ((await me.json()) as { userId: string }).userId

  // The note is somebody else's from here on; the id was tracked before the
  // first write, so a throw in between still tears it down (below).
  reownNote(foreign.noteId, FOREIGN_OWNER)
  try {
    const stranger = await request.get(`${API}/v1/notes/${foreign.noteId}`)
    const missing = await request.get(`${API}/v1/notes/${randomUUID()}`)
    expect(stranger.status(), 'a foreign note did not answer 404').toBe(404)
    expect(missing.status()).toBe(404)
    // "The same body" is the stable part of the envelope: `path`, `timestamp`
    // and `requestId` name this request, so two identical refusals could never
    // be byte-equal. What a stranger can learn from is `statusCode`, `code` and
    // `message` — and those are the ones compared.
    const comparable = (text: string) => {
      const body = JSON.parse(text) as Record<string, unknown>
      return { statusCode: body.statusCode, code: body.code, message: body.message }
    }
    const foreignAnswer = comparable(await stranger.text())
    expect(foreignAnswer, 'the foreign 404 differs from a missing id’s').toEqual(comparable(await missing.text()))
    expect(foreignAnswer).toEqual({ statusCode: 404, code: 'NOT_FOUND', message: 'Not Found' })

    const list = await expectOk(await request.get(`${API}/v1/notes?limit=50`), 'GET /v1/notes')
    const ids = ((await list.json()) as { notes: Array<{ noteId: string }> }).notes.map((note) => note.noteId)
    expect(ids, 'the library listed a note its reader does not own').not.toContain(foreign.noteId)

    // The browser: the detail read fails, so the page draws its error state —
    // there is no separate "not found" page — and nothing of the note leaks.
    await page.goto(`/notes/${foreign.noteId}`)
    await expect(page.getByRole('alert')).toBeVisible()
    const body = await page.locator('body').innerText()
    expect(body, 'the foreign title reached the page').not.toContain(FOREIGN_TITLE)
    for (const segment of FOREIGN) expect(body, 'the foreign transcript reached the page').not.toContain(segment.text)
  } finally {
    // Re-owned back and deleted through the route, so the delete's own
    // transaction purges the children and the vectors; the SQL deletion is the
    // last resort for a run whose re-own back could not be written.
    try {
      reownNote(foreign.noteId, ownerId)
      await request.delete(`${API}/v1/notes/${foreign.noteId}`)
    } catch {
      reownNote(foreign.noteId, null)
    }
  }
})

/* ------------------------------------------------------------------ case E */

test('E · a withheld finding renders its kind and state only, beside a current one that links', async ({ page, request }) => {
  await serveDetail(page, request, seed.note, overlay)
  await page.goto(`/notes/${seed.note.noteId}`)
  await openTab(page, /^Audit/)

  // The API strips a `withheld` finding's title, quote and link; the page must
  // not fill them back in. The contrast is the sibling beside it.
  const withheld = page.locator(`[data-finding="${FINDING_WITHHELD}"]`)
  await expect(withheld).toContainText('Contradicts')
  await expect(withheld).toContainText('Withheld')
  await expect(withheld).toContainText('You can no longer open this page, so its text is withheld.')
  await expect(withheld.locator('a[href]')).toHaveCount(0)
  await expect(withheld).not.toContainText(QUOTE)
  await expect(withheld).not.toContainText('Notes phase gate page')

  const current = page.locator(`[data-finding="${FINDING_CURRENT}"]`)
  await expect(current).toContainText('Relevant')
  await expect(current).toContainText(QUOTE)
  const link = current.locator('a[href]')
  await expect(link).toHaveCount(1)
  await expect(link).toHaveText('Notes phase gate page')
  await expect(link).toHaveAttribute('target', '_blank')
})
