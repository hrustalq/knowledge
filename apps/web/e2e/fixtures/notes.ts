import { expect, type APIRequestContext, type APIResponse, type Page } from '@playwright/test'
import type { MePermissionsResponse, NoteDetail, NoteFindingGroup, NoteSegment, SpeakerMatch } from '@knowledge/contracts'
import { execute, requireIds } from './db'

/*
 * The notes browser fixtures (#1508, docs/features/88): what both Playwright
 * gates seed, serve and measure. One module rather than imports from
 * `notes.spec.ts`, because importing a spec registers its tests in the importer
 * — the file that owns the 5.4 gate would re-run it inside 8.5's.
 *
 * `notes.spec.ts` (5.4) keeps every assertion it had and now calls these;
 * `notes-milestone.spec.ts` (8.5) seeds a real page, re-owns one note and
 * reaches the page-reference shape this stack cannot write through a route
 * (`reownNote`, `promoteReference`, below).
 *
 * Nothing here mocks a route a gate calls real: the only `page.route` uses are
 * `serveDetail`'s overlay of the blocks no write route exists for (`summary`,
 * `errorAnalysis`, audit findings, a `withheld` finding) and `serveAudio`'s
 * silent recording.
 */

/** The API the gates read and seed through; the `coedit-e2e` job leaves it at `E2E_API_URL`. */
export const API = process.env.E2E_API_URL ?? 'http://localhost:3000'

/** This run's marker, one per worker process, so two runs never share a workspace or a note name. */
export const RUN = Date.now().toString(36)

/* ------------------------------------------------------------- the fixtures */

export const WENT_WRONG = 'The nightly gate failed after the notes phase landed.'
export const CAUSE = 'The pages name a check that still reads the old tab strip.'
export const FIX = 'Re-run the gate against the rebuilt web bundle.'
export const QUOTE = 'The page agrees with the note, line and verse.'

export const FINDING_CURRENT = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
export const FINDING_WITHHELD = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb'
export const DOCUMENT_ID = 'cccccccc-3333-4333-8333-cccccccccccc'
export const REVISION_ID = 'dddddddd-4444-4444-8444-dddddddddddd'
export const AUDITED_AT = new Date(Date.now() - 60_000).toISOString()

/** The transcript the gate seeds — a paste may carry timings (`start`/`end` in seconds), so the player has somewhere to seek. */
export const TIMED: NoteSegment[] = [
  { i: 0, start: 0, end: 3, text: 'The gate opens on the library.' },
  { i: 1, start: 3, end: 6, text: 'A finding answers this line.' },
  { i: 2, start: 6, end: 9, text: 'The last line seeks the player.' },
]

/** A pasted transcript: no timings, as the create dialog builds one. */
export const PASTE: NoteSegment[] = [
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
export function auditedOverlay(note: NoteDetail, workspaceId: string): NoteDetail {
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
export function silentWav(seconds: number): Buffer {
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

/* ---------------------------------------------------------------- the API */

/** The fail-with-the-body assertion: a red case names the call and its answer rather than a timeout. */
export async function expectOk(res: APIResponse, what: string): Promise<APIResponse> {
  if (!res.ok()) throw new Error(`${what} answered ${res.status()}: ${await res.text()}`)
  return res
}

/**
 * The all-false grants answer for a browser forced into the member view.
 * `{}` is what the wire accepts — the store reads every action as
 * `grants?.[action] ?? false` — while `MePermissionsResponse` is a full record,
 * so the empty body is cast rather than padded with keys the API never sends.
 */
export const MEMBER_GRANTS = {} as MePermissionsResponse

/**
 * Draw the app as a member. `AUTH_MODE=none` is an admin principal, so no route
 * can lower the grants: the server rendered with the real ones and the client
 * hydrates that store. Two levers, one mechanism — empty the hydrated
 * permissions slot before the app boots (the `__PINIA__` write, plus dropping
 * the `/v1/me/permissions` entry from the dehydrated query cache so the guard
 * asks again) and answer that read with `MEMBER_GRANTS`. The member view is
 * then real down to the router guard, not a component prop.
 */
export async function asMember(page: Page): Promise<void> {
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

export async function switchNotes(request: APIRequestContext, enabled: boolean): Promise<void> {
  await expectOk(await request.patch(`${API}/v1/me/notes`, { data: { enabled } }), 'PATCH /v1/me/notes')
}

/**
 * Create a note through the route the page reads, and record it in the caller's
 * teardown list *before* anything else can fail — the tracker is the caller's
 * own, so a throw during one file's seeding never leaves another file's ids in
 * this run's list.
 */
export async function createNote(
  request: APIRequestContext,
  data: Record<string, unknown>,
  created: string[],
): Promise<NoteDetail> {
  const res = await expectOk(await request.post(`${API}/v1/notes`, { data }), 'POST /v1/notes')
  const note = ((await res.json()) as { note: NoteDetail }).note
  created.push(note.noteId)
  return note
}

export async function detailFrom(request: APIRequestContext, noteId: string): Promise<NoteDetail> {
  const res = await expectOk(await request.get(`${API}/v1/notes/${noteId}`), 'GET /v1/notes/:id')
  return ((await res.json()) as { note: NoteDetail }).note
}

/** Serve a contract-shaped overlay for one note's detail read; the real body is taken once. */
export async function serveDetail(
  page: Page,
  request: APIRequestContext,
  note: NoteDetail,
  overlay: (note: NoteDetail) => NoteDetail,
): Promise<void> {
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
export async function serveAudio(page: Page, noteId: string): Promise<void> {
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
export async function overflow(page: Page): Promise<{ document: number; viewport: number }> {
  return page.evaluate(() => ({ document: document.documentElement.scrollWidth, viewport: window.innerWidth }))
}

/**
 * The transcript column and the rail as the grid lays them out: `PageLayout`'s
 * rail grid is `xl:grid-cols-[minmax(0,1fr)_28rem]`, so from `xl` the rail sits
 * beside the transcript and below it the two share one column.
 */
export async function railLayout(page: Page): Promise<{ rail: DOMRect; column: DOMRect } | null> {
  return page.evaluate(() => {
    const rail = document.querySelector('main aside')
    const column = rail?.parentElement?.firstElementChild
    if (!rail || !column) return null
    return { rail: rail.getBoundingClientRect().toJSON(), column: column.getBoundingClientRect().toJSON() }
  })
}

export type FocusTarget = { kind: 'link'; href: string } | { kind: 'tab' }

/** Press Tab until the target holds focus, and answer how many presses it took (0 = never). */
export async function tabUntil(page: Page, target: FocusTarget, cap = 60): Promise<number> {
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
export async function openTab(page: Page, name: RegExp): Promise<void> {
  const tab = page.getByRole('tab', { name })
  await expect(tab).toBeVisible()
  await expect(async () => {
    if ((await tab.getAttribute('aria-selected')) !== 'true') await tab.click()
    await expect(tab).toHaveAttribute('aria-selected', 'true', { timeout: 1_000 })
  }).toPass()
}

/* ---------------------------------------------------------------- seeding */

/**
 * A workspace this run owns, created through the route a person uses and with
 * its purpose answered — a fresh workspace's admin is sent to `/setup/purpose`
 * on every route until it is, and no gate is about that onboarding.
 *
 * `onCreated` is called the moment the id exists and *before* the purpose call,
 * because a throw in between still leaves a workspace to delete and the only
 * moment a spec can learn the id is here.
 */
export async function seedWorkspace(
  request: APIRequestContext,
  name: string,
  onCreated?: (workspace: { workspaceId: string; name: string }) => void,
): Promise<{ workspaceId: string; name: string }> {
  const created = await expectOk(await request.post(`${API}/v1/workspaces`, { data: { name } }), 'POST /v1/workspaces')
  const workspaceId = ((await created.json()) as { workspaceId: string }).workspaceId
  onCreated?.({ workspaceId, name })
  await expectOk(
    await request.put(`${API}/v1/workspaces/${workspaceId}/purpose`, { data: { uses: [], disabled: [] } }),
    'PUT /v1/workspaces/:id/purpose',
  )
  return { workspaceId, name }
}

/** A project in that workspace; its name is what the library row's badge must read, so it is returned with the id. */
export async function seedProject(
  request: APIRequestContext,
  workspaceId: string,
  name: string,
): Promise<{ projectId: string; name: string }> {
  const res = await expectOk(
    await request.post(`${API}/v1/projects`, { data: { workspaceId, name } }),
    'POST /v1/projects',
  )
  const projectId = ((await res.json()) as { project: { projectId: string } }).project.projectId
  return { projectId, name }
}

/**
 * The path a created page carries, as `DocumentsService.create` spells it:
 * `/<parentId>/<id>/` for a nested page, `/<id>/` for a root.
 *
 * **No route returns `documents.path`** — `DocumentSummary` carries `parentId`
 * and the id, and the reference resolver matches the column itself — so this
 * reads the page's detail (which also proves the page is openable) and composes
 * the two facts the route did answer. A note that names a path must name
 * exactly this string or the mention stays a `file`.
 */
export async function readPagePath(request: APIRequestContext, documentId: string): Promise<string> {
  const res = await expectOk(await request.get(`${API}/v1/documents/${documentId}`), 'GET /v1/documents/:id')
  const { document } = (await res.json()) as { document: { documentId: string; parentId: string | null } }
  const parent = document.parentId === null ? '' : `${document.parentId}/`
  return `/${parent}${document.documentId}/`
}

/* --------------------------------------------------------- the database lever */

/**
 * Give one note to somebody else, or delete its row when `ownerId` is null.
 *
 * The database is the only lever: the e2e stack runs `AUTH_MODE=none`, where
 * `TokenAuthService.resolve` answers the dev principal before it reads any
 * token, so no route can make the browser a second person — and `notes.owner_id`
 * is a plain uuid column with no FK and no trigger. Cleanup re-owns the note
 * back and deletes it through `DELETE /v1/notes/:id`, so the delete's own
 * transaction purges its children and vectors; `null` is the last-resort
 * deletion for a run whose re-own back failed.
 */
export function reownNote(noteId: string, ownerId: string | null): void {
  requireIds([['noteId', noteId], ...(ownerId === null ? [] : [['ownerId', ownerId] as const])])
  if (ownerId !== null) {
    execute(`UPDATE notes SET owner_id = '${ownerId}' WHERE id = '${noteId}';`)
    return
  }
  // The route's own transaction, by hand: the children first, then the row.
  execute(
    [
      `DELETE FROM note_findings WHERE note_id = '${noteId}';`,
      `DELETE FROM note_references WHERE note_id = '${noteId}';`,
      `DELETE FROM note_jobs WHERE note_id = '${noteId}';`,
      `DELETE FROM notes WHERE id = '${noteId}';`,
    ].join('\n'),
  )
}

/**
 * Write the row `resolveMentionedReferences` writes for a member owner: a
 * mention whose label is exactly one readable page's `documents.path` is
 * promoted to `kind: 'page'` with that page's id, its label unchanged.
 *
 * The promotion itself is `apps/api/test/note-references.spec.ts`'s coverage.
 * What this stack cannot do is *run* it: resolution enumerates the owner's
 * `workspace_members` rows (`note-references.ts`), `POST /v1/workspaces` writes
 * none for the dev principal (`workspaces.service.ts` — "membership would
 * violate the FK", and `workspace_members.user_id` does reference `users`), so
 * every mention of a page stays a `file` here. The browser case therefore reads
 * the real row the create wrote, asserts that `file` shape, and then applies
 * exactly the resolver's own promotion so the shipped read path — the link, its
 * `target`, the page it opens, and the `withheld` state once the page is gone —
 * is proven against a real page.
 */
export function promoteReference(noteId: string, label: string, documentId: string): void {
  requireIds([['noteId', noteId], ['documentId', documentId]])
  const safeLabel = label.replace(/'/g, "''")
  execute(
    `UPDATE note_references SET kind = 'page', document_id = '${documentId}' ` +
      `WHERE note_id = '${noteId}' AND label = '${safeLabel}' AND kind = 'file';`,
  )
}

/**
 * Write a note's stored machine answers (#1573). No route writes
 * `notes.speaker_matches` — phase 3's worker does — so the gate seeds the two
 * `voice` rows the detail read resolves. The read itself (the member filter,
 * the two auto lines) is the shipped API's, never this fixture's answer.
 */
export function seedNoteSpeakerMatches(noteId: string, matches: SpeakerMatch[]): void {
  requireIds([['noteId', noteId]])
  const json = JSON.stringify(matches).replace(/'/g, "''")
  execute(`UPDATE notes SET speaker_matches = '${json}'::jsonb WHERE id = '${noteId}';`)
}
