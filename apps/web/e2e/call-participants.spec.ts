import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { MemoDetailResponse, MemoParticipant, MemoSegment, SpeakerMatch } from '@knowledge/contracts'
import { API, RUN, createNote, expectOk, overflow, seedNoteSpeakerMatches, seedProject, seedWorkspace, switchNotes } from './fixtures/notes'
import { deleteMemo, seedMemo } from './fixtures/memos'
import { removePerson, removeVoiceProfile, seedPerson, seedVoiceProfile } from './fixtures/db'

/*
 * 4.3 · the browser proof of the call-participants panels (#1573,
 * docs/features/89 § Participants, § Matches, § Consent).
 *
 * The memo panel (A, and the memo half of C/D/E) and the note panel (B, and
 * its half of C) against the shipped stack — no mocked read of either page.
 * Everything a route can write is written through the route. Two levers are
 * the database, and both are named in the PR:
 *
 * - **The memo row.** No route creates a transcribed memo — an upload reserves
 *   a row and the worker transcribes it — so `seedMemo` inserts one `done` row
 *   with its transcript, `speaker_matches` and participants. The read, the
 *   Confirm / Not them write (`PUT /v1/memos/:id/speakers`) and the page are
 *   the shipped ones.
 * - **The note's machine answers.** No route writes `notes.speaker_matches`;
 *   phase 3's worker does. The note itself is created through `POST /v1/notes`
 *   and its roster through `PUT /v1/notes/:id/participants`; the two `voice`
 *   rows are seeded beside them, and the detail read then resolves them for
 *   real.
 *
 * The two `SPEAKER_AUTO_*` lines are this gate's own setting: `.env.example`
 * ships `1.0`/`1.0` (auto off), and the `coedit-e2e` job appends `0.85`/`0.1`
 * to its `.env` so a 0.91/0.30 row renders `auto` and a 0.72/0.04 row renders
 * `suggested`. Run it locally with the same two variables exported.
 *
 * `AUTH_MODE=none` is one principal, so the two members are `seedPerson` rows:
 * a voice match resolves only against a workspace member, and the participant
 * mapping only against a verified address. Both are removed in `afterAll`.
 *
 * Two more levers are database rows this gate owns deliberately:
 *
 * - **Enrollment.** No route can enroll a member the browser is not, so
 *   `seedVoiceProfile` writes the `voice_profiles` consent row the enrollment
 *   route would write; the vector lives in a `VoiceProfile` vertex this read
 *   never touches. The enrollment write, the three gates and a deleted profile's
 *   candidate are the API's own cases: `voice.spec.ts`
 *   `it('declare one person-scoped group: viewer on the query, session-only, POST and GET typed, DELETE 204')`,
 *   `it('writes one row, one object and one job, then audits the consent')` and
 *   `it('deletes: the same order, then the row itself')`; `speaker-match.spec.ts`
 *   `it('does nothing when the platform ceiling is off')`,
 *   `it("does nothing when the workspace's own switch is not 'allow'")`,
 *   `it('does nothing, and samples nothing, when no profile is active')`,
 *   `it('drops a profile whose owner has left the workspace, and then samples nothing')`,
 *   `it("never serves a revoked profile's leftover vector")` and
 *   `it("serves nothing from another workspace's profile, even when the graph answers its vector")`.
 *   Another workspace's profile is also `voice.spec.ts`
 *   `it('takes that workspace’s profile only, and leaves the same person’s profile elsewhere')`.
 * - **Leaving.** Case G removes Ivan's `workspace_members` and `users` rows
 *   (`removePerson`), which no route can do to a second person on this stack;
 *   the memo read's own membership re-check is what turns his roster row
 *   external and drops his match.
 *
 * F and G are the two cases the browser can prove; the matcher and the
 * enrollment gates need a model artifact and a second principal, so they stay
 * the API specs' (cited above).
 */

const PERSON_ANNA = { id: randomUUID(), email: `anna-${RUN}@example.test`, name: 'Anna Petrova' }
const PERSON_IVAN = { id: randomUUID(), email: `ivan-${RUN}@example.test`, name: 'Ivan Orlov' }
const VOICE = 'speechbrain/spkrec-ecapa-voxceleb'
const DECIDED_AT = '2026-12-04T09:00:00.000Z'

const TRANSCRIPT: MemoSegment[] = [
  { i: 0, start: 0, end: 3, text: 'Anna opens the call and states the agenda.', speaker: 'Anna Petrova' },
  { i: 1, start: 3, end: 6, text: 'Ivan answers the first question.', speaker: 'Ivan' },
  { i: 2, start: 6, end: 9, text: 'A third voice closes the meeting.', speaker: 'Speaker 3' },
]

const voice = (label: string, userId: string, confidence: number, margin: number | null): SpeakerMatch => ({
  label,
  userId,
  confidence,
  margin,
  model: VOICE,
  evidence: 'voice',
  decidedAt: DECIDED_AT,
})

/** Above 0.85/0.1 → `auto`; below → `suggested`; a numbered voice with no row → `unknown`. */
const MATCHES: SpeakerMatch[] = [
  voice('Anna Petrova', PERSON_ANNA.id, 0.91, 0.3),
  voice('Ivan', PERSON_IVAN.id, 0.72, 0.04),
]

const MEMO_PARTICIPANTS: MemoParticipant[] = [
  { name: 'Anna Petrova', email: PERSON_ANNA.email, userId: PERSON_ANNA.id, external: false, source: 'manual', trackKey: null },
  { name: 'A guest', email: 'guest@example.test', userId: null, external: true, source: 'manual', trackKey: null },
]

interface Seed {
  workspaceId: string
  workspaceName: string
  projectId: string
  noteId: string
}

let seed: Seed
let ownedWorkspace: { workspaceId: string; name: string } | null = null
/** The workspace the member rows live in, recorded the moment it exists — not read off `seed`, which a throw can leave unset. */
let memberWorkspaceId: string | null = null
let memoId: string
const createdNotes: string[] = []
let switchWasEnabled: boolean | null = null

/** The memo's own title, per run — the page's h1 is the anchor a cold read waits on. */
const memoTitle = () => `Call participants ${RUN} memo`
const noteTitle = () => `Call participants ${RUN} note`

/** The rail's speaker region: `aria-labelledby` its own heading, never the page's h2s. */
const panel = (page: Page) => page.getByRole('region', { name: 'Call participants' })

/** One chip row, found through its Select's accessible name — the row itself carries no test hook. */
const speakerRow = (page: Page, label: string) =>
  panel(page).locator('li').filter({ has: page.getByRole('combobox', { name: `Who ${label} is` }) })

/**
 * The chip's Select and name box, in one measurement: the Select is found by its
 * accessible name, and the name is the `span.min-w-0` inside the same flex row.
 */
async function nameAndSelect(page: Page, label: string) {
  return page.evaluate((aria) => {
    const trigger = document.querySelector<HTMLElement>(`[aria-label="${aria}"]`)
    const row = trigger?.parentElement
    const name = row?.querySelector<HTMLElement>('span.min-w-0')
    if (!trigger || !name) return null
    const triggerBox = trigger.getBoundingClientRect()
    const nameBox = name.getBoundingClientRect()
    return { trigger: triggerBox.toJSON(), name: nameBox.toJSON() }
  }, `Who ${label} is`)
}

/* --------------------------------------------------------------- the setup */

test.beforeEach(async ({ context, baseURL, request }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }])
  // A fresh memo per case: its `memos.speakers` starts `{}`, so a previous
  // case's Confirm / Not them cannot decide this one.
  memoId = seedMemo({
    workspaceId: seed.workspaceId,
    projectId: seed.projectId,
    title: memoTitle(),
    transcript: TRANSCRIPT,
    matches: MATCHES,
    participants: MEMO_PARTICIPANTS,
  })
  // The memo lever is also the case's, and an id is all a throw between here and
  // the teardown needs.
  await expectOk(await request.get(`${API}/v1/memos/${memoId}`), 'GET /v1/memos/:id')
})

test.afterEach(async ({ request }) => {
  await deleteMemo(request, memoId)
})

test.beforeAll(async ({ request }) => {
  const me = await expectOk(await request.get(`${API}/v1/me`), 'GET /v1/me')
  // Observed, never assumed: a failed or fieldless read leaves the teardown silent.
  const notesEnabled = ((await me.json()) as { notesEnabled?: boolean }).notesEnabled
  switchWasEnabled = typeof notesEnabled === 'boolean' ? notesEnabled : null
  await switchNotes(request, true)

  const workspace = await seedWorkspace(request, `Call participants ${RUN}`, (created) => {
    ownedWorkspace = created
  })
  // Recorded before any member row exists, so a throw below still tears them down.
  memberWorkspaceId = workspace.workspaceId
  const project = await seedProject(request, workspace.workspaceId, `Call participants ${RUN} project`)

  // Two real members: `workspace_members` references `users`, so both rows are
  // needed, and the verified address is what the participant PUT maps.
  seedPerson(workspace.workspaceId, PERSON_ANNA)
  seedPerson(workspace.workspaceId, PERSON_IVAN)
  // The consent rows behind both chips: a voice match reads PG before any vector.
  seedVoiceProfile(workspace.workspaceId, PERSON_ANNA.id)
  seedVoiceProfile(workspace.workspaceId, PERSON_IVAN.id)

  const note = await createNote(
    request,
    {
      title: noteTitle(),
      workspaceId: workspace.workspaceId,
      projectId: project.projectId,
      transcript: TRANSCRIPT,
    },
    createdNotes,
  )
  await expectOk(
    await request.put(`${API}/v1/notes/${note.noteId}/participants`, {
      data: {
        participants: [
          { name: 'Anna Petrova', email: PERSON_ANNA.email },
          { name: 'A guest', email: 'guest@example.test' },
        ],
      },
    }),
    'PUT /v1/notes/:id/participants',
  )
  // No route writes the machine answers (phase 3's worker does).
  seedNoteSpeakerMatches(note.noteId, MATCHES)

  seed = { workspaceId: workspace.workspaceId, workspaceName: workspace.name, projectId: project.projectId, noteId: note.noteId }
})

test.afterAll(async ({ request }) => {
  for (const noteId of createdNotes) await request.delete(`${API}/v1/notes/${noteId}`)
  if (ownedWorkspace) {
    await request.delete(`${API}/v1/workspaces/${ownedWorkspace.workspaceId}?confirm=${encodeURIComponent(ownedWorkspace.name)}`)
  }
  if (switchWasEnabled === false) await switchNotes(request, false)
  // The member rows go last: a workspace teardown also removes them, and a
  // second delete of an absent row is a no-op.
  if (memberWorkspaceId) {
    removeVoiceProfile(memberWorkspaceId, PERSON_ANNA.id)
    removeVoiceProfile(memberWorkspaceId, PERSON_IVAN.id)
    for (const person of [PERSON_ANNA, PERSON_IVAN]) {
      try {
        removePerson(memberWorkspaceId, person.id)
      } catch {
        /* the workspace's own teardown took the rows */
      }
    }
  }
})

/* ------------------------------------------------------------------ case A */

test('A · the memo panel shows the chips; Confirm and Not them write, and both survive a reload', async ({ page }) => {
  await page.goto(`/memos/${memoId}`)
  await expect(page.getByRole('heading', { level: 1, name: memoTitle() })).toBeVisible()
  const region = panel(page)
  await expect(region).toBeVisible()

  const anna = speakerRow(page, 'Anna Petrova')
  await expect(anna).toContainText('Anna Petrova')
  await expect(anna).toContainText('auto')
  await expect(anna).toContainText('0.91')
  await expect(anna).toContainText('Confidence 0.91')

  const ivan = speakerRow(page, 'Ivan')
  await expect(ivan).toContainText('Ivan Orlov?')
  await expect(ivan).toContainText('suggested')
  await expect(ivan).toContainText('0.72')

  const third = speakerRow(page, 'Speaker 3')
  await expect(third).toContainText('Speaker 3')
  await expect(third).toContainText('unknown')

  // Both questions offer both answers, each with a name the reader hears.
  await expect(anna.getByRole('button', { name: 'Confirm Anna Petrova' })).toBeVisible()
  await expect(anna.getByRole('button', { name: 'Not Anna Petrova' })).toBeVisible()
  await expect(ivan.getByRole('button', { name: 'Confirm Ivan Orlov' })).toBeVisible()
  await expect(ivan.getByRole('button', { name: 'Not Ivan Orlov' })).toBeVisible()

  // Not them on the suggestion: the row becomes the stored statement.
  await ivan.getByRole('button', { name: 'Not Ivan Orlov' }).click()
  await expect(ivan).toContainText('not them')
  await expect(ivan).toContainText('You said this is not them; the voice match is off for this label.')
  await expect(ivan.getByRole('button')).toHaveCount(0)

  // Confirm the auto match: `auto` becomes `confirmed`, and its score goes — an exact rung has none.
  await anna.getByRole('button', { name: 'Confirm Anna Petrova' }).click()
  await expect(anna).toContainText('confirmed')
  await expect(anna).not.toContainText('0.91')
  await expect(anna.getByRole('button')).toHaveCount(0)

  // Both are stored on the memo (`memos.speakers`), so a reload keeps them.
  await page.reload()
  await expect(page.getByRole('heading', { level: 1, name: memoTitle() })).toBeVisible()
  const afterAnna = speakerRow(page, 'Anna Petrova')
  const afterIvan = speakerRow(page, 'Ivan')
  await expect(afterAnna).toContainText('confirmed')
  await expect(afterAnna.getByRole('button')).toHaveCount(0)
  await expect(afterIvan).toContainText('not them')
  await expect(afterIvan.getByRole('button')).toHaveCount(0)
})

/* ------------------------------------------------------------------ case B */

test('B · the note panel is read-only: the same chips, the roster, and no control inside the region', async ({ page, request }) => {
  await page.goto(`/notes/${seed.noteId}`)
  await expect(page.getByRole('heading', { level: 1, name: noteTitle() })).toBeVisible()

  const region = panel(page)
  await expect(region).toBeVisible()

  // The chips come from the real detail read: the API resolved the two seeded rows.
  await expect(region).toContainText('Anna Petrova')
  await expect(region).toContainText('auto')
  await expect(region).toContainText('0.91')
  await expect(region).toContainText('Ivan Orlov?')
  await expect(region).toContainText('suggested')
  await expect(region).toContainText('0.72')
  await expect(region).toContainText('Speaker 3')
  await expect(region).toContainText('unknown')

  // The roster: the mapped member and the unknown address as a guest, both `manual`.
  // Scoped to the badge element: the guest's *name* is "A guest", so a plain
  // `toContainText('guest')` would pass on the name and never read the badge.
  const badges = region.locator('[data-slot="badge"]')
  await expect(badges.filter({ hasText: 'added manually' })).toHaveCount(2)
  await expect(badges.filter({ hasText: 'member' })).toHaveCount(1)
  await expect(badges.filter({ hasText: 'guest' })).toHaveCount(1)

  // Read-only: a note has no choices column and no write route, so the panel offers none.
  await expect(region.getByRole('combobox')).toHaveCount(0)
  await expect(region.getByRole('button')).toHaveCount(0)
  await expect(region.locator('a[href*="/settings/profile"]')).toHaveCount(0)

  // The visible score is `aria-hidden`; its screen-reader sentence is what a reader hears.
  await expect(region.locator('span[aria-hidden="true"]').filter({ hasText: '0.91' })).toHaveCount(1)
  await expect(region.locator('span.sr-only').filter({ hasText: 'Confidence 0.91' })).toHaveCount(1)
  await expect(region).toContainText('A match is a reading of the voice; it gives that person no access to this note.')

  // A note with neither a roster nor a machine answer renders no section at all.
  const bare = await createNote(
    request,
    {
      title: `Call participants ${RUN} bare`,
      workspaceId: seed.workspaceId,
      projectId: seed.projectId,
      transcript: [{ i: 0, start: 0, end: 1, text: 'A note nobody was named in.' }],
    },
    createdNotes,
  )
  await page.goto(`/notes/${bare.noteId}`)
  await expect(page.getByRole('heading', { level: 1, name: bare.title })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Call participants' })).toHaveCount(0)
})

/* ------------------------------------------------------------------ case C */

test('C · at 390 the memo Select wraps below the name and neither page overflows; at 1440 it sits on the row', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`/memos/${memoId}`)
  await expect(panel(page)).toBeVisible()

  const wide = await nameAndSelect(page, 'Anna Petrova')
  expect(wide, 'the memo speaker row has no name or Select').not.toBeNull()
  // One row means one vertical band: the centre of each agrees within a few pixels.
  expect(
    Math.abs(wide!.trigger.top + wide!.trigger.height / 2 - (wide!.name.top + wide!.name.height / 2)),
    'the Select is not on the name row at 1440px',
  ).toBeLessThanOrEqual(12)
  const wideOverflow = await overflow(page)
  expect(wideOverflow.document, `the memo page overflows at 1440px (${wideOverflow.document} > ${wideOverflow.viewport})`).toBeLessThanOrEqual(
    wideOverflow.viewport,
  )

  await page.setViewportSize({ width: 390, height: 844 })
  await page.reload()
  await expect(page.getByRole('heading', { level: 1, name: memoTitle() })).toBeVisible()

  const narrow = await nameAndSelect(page, 'Anna Petrova')
  expect(narrow, 'the memo speaker row has no name or Select').not.toBeNull()
  // Wrapped, not shrunk: the Select starts below the name's own line, and the name kept a box.
  expect(narrow!.trigger.top, 'the Select did not take its own line at 390px').toBeGreaterThanOrEqual(narrow!.name.bottom - 1)
  expect(narrow!.name.width, 'the name was squeezed to zero width').toBeGreaterThan(40)
  const narrowOverflow = await overflow(page)
  expect(narrowOverflow.document, `the memo page overflows at 390px (${narrowOverflow.document} > ${narrowOverflow.viewport})`).toBeLessThanOrEqual(
    narrowOverflow.viewport,
  )

  await page.goto(`/notes/${seed.noteId}`)
  await expect(page.getByRole('heading', { level: 1, name: noteTitle() })).toBeVisible()
  await expect(panel(page)).toBeVisible()
  const noteOverflow = await overflow(page)
  expect(noteOverflow.document, `the note page overflows at 390px (${noteOverflow.document} > ${noteOverflow.viewport})`).toBeLessThanOrEqual(
    noteOverflow.viewport,
  )
})

/* ------------------------------------------------------------------ case D */

test('D · the panel reads in ru: the title, the auto badge and the reject label', async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'ru', url: baseURL! }])
  await page.goto(`/memos/${memoId}`)

  // The heading names the region in its own language, so the role query is the assertion.
  const region = page.getByRole('region', { name: 'Участники записи' })
  await expect(region).toBeVisible()
  await expect(region).toContainText('авто')
  await expect(region.getByRole('button', { name: /^Это не Ivan/ })).toBeVisible()
  await expect(region).toContainText('Уверенность 0.91')

  // The note panel reads the same words: one vocabulary, two panels.
  await page.goto(`/notes/${seed.noteId}`)
  const noteRegion = page.getByRole('region', { name: 'Участники записи' })
  await expect(noteRegion).toBeVisible()
  await expect(noteRegion).toContainText('авто')
  await expect(noteRegion).toContainText('Уверенность 0.91')
  await expect(noteRegion.getByRole('button')).toHaveCount(0)
})

/* ------------------------------------------------------------------ case E */

test('E · Tab from the Select reaches Confirm, and Enter confirms', async ({ page }) => {
  await page.goto(`/memos/${memoId}`)
  await expect(panel(page)).toBeVisible()

  const select = panel(page).getByRole('combobox', { name: 'Who Anna Petrova is' })
  await select.focus()
  await expect(select).toBeFocused()

  // The next focusable in the row is the Confirm button: the suggested line and
  // the answers sit between the Select and the end of the row, and nothing else
  // in between is focusable.
  await page.keyboard.press('Tab')
  const confirm = panel(page).getByRole('button', { name: 'Confirm Anna Petrova' })
  await expect(confirm).toBeFocused()

  await page.keyboard.press('Enter')
  await expect(speakerRow(page, 'Anna Petrova')).toContainText('confirmed')
})

/* ------------------------------------------------------------------ case F */

test('F · a guest stays external, and a machine row never names a non-member', async ({ page, request }) => {
  const title = `Call participants ${RUN} guest memo`
  // A stored 0.99 row naming somebody who is no workspace member: the service
  // filters it before the page or the payload can see it.
  const nonMember = randomUUID()
  const id = seedMemo({
    workspaceId: seed.workspaceId,
    projectId: seed.projectId,
    title,
    transcript: [
      { i: 0, start: 0, end: 3, text: 'Anna opens the call.', speaker: 'Anna Petrova' },
      { i: 1, start: 3, end: 6, text: 'Ivan answers the first question.', speaker: 'Ivan' },
      { i: 2, start: 6, end: 9, text: 'A guest closes the meeting.', speaker: 'A guest' },
    ],
    matches: [voice('Anna Petrova', PERSON_ANNA.id, 0.91, 0.3), voice('A guest', nonMember, 0.99, 0.4)],
    participants: [
      { name: 'Anna Petrova', email: PERSON_ANNA.email, userId: PERSON_ANNA.id, external: false, source: 'manual', trackKey: null },
      { name: 'A guest', email: 'guest@example.test', userId: null, external: true, source: 'manual', trackKey: null },
    ],
  })
  try {
    await page.goto(`/memos/${id}`)
    await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible()
    const region = panel(page)
    await expect(region).toBeVisible()

    // The roster: only a member gets a face, and the guest's row says guest.
    const rosterRows = region.locator('ul').first().locator('li')
    const guestRow = rosterRows.filter({ hasText: 'A guest' })
    const annaRow = rosterRows.filter({ hasText: 'Anna Petrova' })
    await expect(annaRow.locator('span.rounded-full')).toHaveCount(1)
    await expect(guestRow.locator('span.rounded-full')).toHaveCount(0)
    await expect(guestRow.locator('[data-slot="badge"]').filter({ hasText: 'guest' })).toHaveCount(1)

    // The chip: the roster already names this person, so no auto and no score —
    // and its 0.99 row named a non-member, so nothing could surface it anyway.
    const guestChip = speakerRow(page, 'A guest')
    await expect(guestChip).toContainText('unknown')
    await expect(guestChip).not.toContainText('auto')
    await expect(guestChip).not.toContainText('0.99')
    await expect(guestChip).not.toContainText('Confidence')

    const detail = (await (await expectOk(await request.get(`${API}/v1/memos/${id}`), 'GET /v1/memos/:id')).json()) as MemoDetailResponse
    expect(detail.participants.find((person) => person.name === 'A guest')).toMatchObject({ external: true, userId: null })
    // The member's row survives; the non-member's 0.99 is not in the answer at all.
    expect(detail.matches.map((match) => match.userId)).toEqual([PERSON_ANNA.id])
    expect(JSON.stringify(detail)).not.toMatch(/embedding|vector|sample/i)
  } finally {
    await deleteMemo(request, id)
  }
})

/* ------------------------------------------------------------------ case G */

// Last in the file: it removes a membership the rest of the file's cases rely on.
test('G · a member who left loses the name; the memo still reads', async ({ page, request }) => {
  // Ivan on the roster through its own route first, so his leaving is the one
  // thing that changes: the read re-checks every stored `userId`.
  await expectOk(
    await request.put(`${API}/v1/memos/${memoId}/participants`, {
      data: {
        participants: [
          { name: 'Anna Petrova', email: PERSON_ANNA.email },
          { name: 'Ivan Orlov', email: PERSON_IVAN.email },
        ],
      },
    }),
    'PUT /v1/memos/:id/participants',
  )

  await page.goto(`/memos/${memoId}`)
  await expect(page.getByRole('heading', { level: 1, name: memoTitle() })).toBeVisible()
  const before = speakerRow(page, 'Ivan')
  await expect(before).toContainText('Ivan Orlov?')
  await expect(before).toContainText('suggested')
  const rosterRow = panel(page).locator('ul').first().locator('li').filter({ hasText: 'Ivan Orlov' })
  await expect(rosterRow.locator('[data-slot="badge"]').filter({ hasText: 'member' })).toHaveCount(1)

  try {
    // Both levers are database rows no route can write for a second person.
    removeVoiceProfile(memberWorkspaceId!, PERSON_IVAN.id)
    removePerson(memberWorkspaceId!, PERSON_IVAN.id)
    await page.reload()
    await expect(page.getByRole('heading', { level: 1, name: memoTitle() })).toBeVisible()

    // No profile, no membership: the stored match is dropped and the label's own
    // name resolves to nobody, so the chip falls back to the bare label.
    const after = speakerRow(page, 'Ivan')
    await expect(after).toContainText('Ivan')
    await expect(after).not.toContainText('Ivan Orlov')
    await expect(after).not.toContainText('suggested')
    await expect(after).not.toContainText('?')
    await expect(after).toContainText('unknown')

    // The roster row stays — the name the source gave — and is a guest now.
    const afterRoster = panel(page).locator('ul').first().locator('li').filter({ hasText: 'Ivan Orlov' })
    await expect(afterRoster.locator('[data-slot="badge"]').filter({ hasText: 'guest' })).toHaveCount(1)
    await expect(afterRoster.locator('[data-slot="badge"]').filter({ hasText: 'member' })).toHaveCount(0)

    const detail = (await (await expectOk(await request.get(`${API}/v1/memos/${memoId}`), 'GET /v1/memos/:id')).json()) as MemoDetailResponse
    expect(detail.matches.map((match) => match.userId)).not.toContain(PERSON_IVAN.id)
  } finally {
    // Hand `afterAll` the state it expects even if the case threw.
    seedPerson(memberWorkspaceId!, PERSON_IVAN)
    seedVoiceProfile(memberWorkspaceId!, PERSON_IVAN.id)
  }
})
