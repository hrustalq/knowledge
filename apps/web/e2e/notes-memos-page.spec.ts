import { expect, test } from '@playwright/test'
import type { MemoSegment } from '@knowledge/contracts'
import { API, RUN, createNote, expectOk, overflow, seedProject, seedWorkspace, switchNotes } from './fixtures/notes'
import { deleteMemo, seedMemo } from './fixtures/memos'

/*
 * The merged notes/recordings page (#1596, docs/features/88 and 68): the smoke
 * proof of the tab host, not the phase gate. It pins the merge's mechanics —
 * two tabs at 1440 and 390, the `?tab=` / Back rule, the `/memos` redirect, one
 * rail row and both detail pages — with the current bodies behind each tab.
 *
 * **#1606 owns the rest**: the four availability combinations (`notesEnabled` ×
 * the workspace's `memos` switch, each seeded and restored), the hidden tab's
 * request tally and the phone header's no-horizontal-scroll measurement. This
 * file runs with both available and does not transcribe that matrix.
 *
 * Both bodies go through the shipped routes: the note through `POST /v1/notes`,
 * the memo through the database lever `fixtures/memos.ts` names (no route
 * creates a transcribed memo — an upload reserves a row and the worker
 * transcribes it). The memo lever is why the run needs `E2E_DATABASE_URL`
 * exported beside the two URLs; nothing else here writes the database.
 *
 * `NOTES_ENABLED=true` is the gate's own setting: `.env.example` ships the
 * server ceiling off, and with it off every notes route 404s and `/notes` can
 * only draw its switch-off state. The switch is one per person, so this file
 * runs in one worker; it restores the state it observed.
 */

const MEMO_TITLE = `Notes page ${RUN} recording`
const NOTE_TITLE = `Notes page ${RUN} note`

const TRANSCRIPT: MemoSegment[] = [
  { i: 0, start: 0, end: 3, text: 'The merged page opens on its notes tab.', speaker: 'Speaker 1' },
]

let ownedWorkspace: { workspaceId: string; name: string } | null = null
let projectId = ''
let noteId = ''
let memoId = ''
const createdNotes: string[] = []
let switchWasEnabled: boolean | null = null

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
  // tab is project-scoped, and the memo has to land in the project the page
  // resolves as active.
  const workspace = await seedWorkspace(request, `Notes page ${RUN}`, (created) => {
    ownedWorkspace = created
  })
  const project = await seedProject(request, workspace.workspaceId, `Notes page ${RUN} project`)
  projectId = project.projectId

  const note = await createNote(request, { title: NOTE_TITLE, projectId, transcript: TRANSCRIPT }, createdNotes)
  noteId = note.noteId

  memoId = seedMemo({
    workspaceId: workspace.workspaceId,
    projectId,
    title: MEMO_TITLE,
    transcript: TRANSCRIPT,
    matches: [],
    participants: [],
  })
})

test.afterAll(async ({ request }) => {
  // Tracked as it is created, never derived from a fixture object a throw can
  // leave unset: the note first, then the memo, then the workspace (whose
  // teardown is the project's too), then the person's switch as observed.
  for (const id of createdNotes) await request.delete(`${API}/v1/notes/${id}`)
  if (memoId) await deleteMemo(request, memoId)
  if (ownedWorkspace) {
    await request.delete(`${API}/v1/workspaces/${ownedWorkspace.workspaceId}?confirm=${encodeURIComponent(ownedWorkspace.name)}`)
  }
  if (switchWasEnabled === false) await switchNotes(request, false)
})

/* ---------------------------------------------------------------- the tab host */

test('1440 · two tabs, the notes library first, recordings on ?tab=memos, and Back does not walk the tabs', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  // An in-app page first, so Back has somewhere to go that is not `/notes`.
  await page.goto('/settings/features')

  // One rail row, drawn under Home; `/memos` is not a row of its own.
  const rail = page.locator('aside nav')
  await expect(rail.getByRole('link', { name: 'Notes', exact: true })).toHaveCount(1)
  await expect(rail.getByRole('link', { name: 'Memos', exact: true })).toHaveCount(0)
  await rail.getByRole('link', { name: 'Notes', exact: true }).click()

  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Notes & recordings')
  // The default tab writes no parameter.
  expect(new URL(page.url()).searchParams.has('tab'), 'the default tab wrote ?tab=').toBe(false)

  const notesTab = page.getByRole('tab', { name: 'Notes' })
  const memosTab = page.getByRole('tab', { name: 'Memos' })
  await expect(page.getByRole('tab')).toHaveCount(2)
  await expect(notesTab).toHaveAttribute('aria-selected', 'true')
  await expect(memosTab).toHaveAttribute('aria-selected', 'false')

  // The notes tab is the current library: its own search box and this run's note.
  await expect(page.getByPlaceholder('Search your own words…')).toBeVisible()
  await expect(page.locator(`a[href="/notes/${noteId}"]`)).toContainText(NOTE_TITLE)

  await memosTab.click()
  await expect(page).toHaveURL(/\?tab=memos$/)
  await expect(memosTab).toHaveAttribute('aria-selected', 'true')
  // The memos tab is the current recordings list: this run's memo, and the
  // notes library is unmounted rather than hidden.
  await expect(page.locator(`a[href="/memos/${memoId}"]`)).toContainText(MEMO_TITLE)
  await expect(page.getByPlaceholder('Search your own words…')).toHaveCount(0)

  // The default tab clears the parameter, and each switch replaces: Back leaves
  // the page rather than walking the tabs tried on the way here.
  await notesTab.click()
  expect(new URL(page.url()).searchParams.has('tab'), 'the default tab did not clear ?tab=').toBe(false)
  await memosTab.click()
  await expect(page).toHaveURL(/\?tab=memos$/)
  await page.goBack()
  await expect(page).toHaveURL(/\/settings\/features$/)
})

test('390 · both tabs switch, and neither body scrolls the page sideways', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/notes')

  await expect(page.getByRole('tab')).toHaveCount(2)
  await expect(page.locator(`a[href="/notes/${noteId}"]`)).toContainText(NOTE_TITLE)
  const notes = await overflow(page)
  expect(notes.document, `the notes tab overflows at 390px (${notes.document} > ${notes.viewport})`).toBeLessThanOrEqual(
    notes.viewport,
  )

  await page.getByRole('tab', { name: 'Memos' }).click()
  await expect(page).toHaveURL(/\?tab=memos$/)
  await expect(page.locator(`a[href="/memos/${memoId}"]`)).toContainText(MEMO_TITLE)
  const memos = await overflow(page)
  expect(memos.document, `the memos tab overflows at 390px (${memos.document} > ${memos.viewport})`).toBeLessThanOrEqual(
    memos.viewport,
  )

  // And back: the strip switches both ways at this width too, and the default
  // tab still clears the parameter.
  await page.getByRole('tab', { name: 'Notes' }).click()
  await expect(page.getByRole('tab', { name: 'Notes' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator(`a[href="/notes/${noteId}"]`)).toContainText(NOTE_TITLE)
  expect(new URL(page.url()).searchParams.has('tab'), 'the default tab did not clear ?tab=').toBe(false)
})

test('/memos lands on the recordings tab, with the rest of its query', async ({ page }) => {
  await page.goto('/memos')
  await expect(page).toHaveURL(/\/notes\?tab=memos$/)
  await expect(page.getByRole('tab', { name: 'Memos' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator(`a[href="/memos/${memoId}"]`)).toContainText(MEMO_TITLE)

  // A query the redirect carries: `/memos` was a linkable destination, and a
  // future parameter must not be dropped on the way to the tab.
  await page.goto('/memos?from=mail')
  await expect(page).toHaveURL(/\/notes\?/)
  const query = new URL(page.url()).searchParams
  expect(query.get('from')).toBe('mail')
  expect(query.get('tab')).toBe('memos')
})

test('both detail pages still open', async ({ page }) => {
  await page.goto(`/notes/${noteId}`)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(NOTE_TITLE)

  await page.goto(`/memos/${memoId}`)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(MEMO_TITLE)
})
