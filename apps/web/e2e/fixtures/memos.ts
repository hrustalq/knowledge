import { randomUUID } from 'node:crypto'
import type { APIRequestContext } from '@playwright/test'
import type { MemoParticipant, MemoSegment, SpeakerMatch } from '@knowledge/contracts'
import { execute, requireIds } from './db'
import { API, expectOk } from './notes'

/*
 * The memo browser fixtures (#1573, docs/features/89): a transcribed memo with
 * its stored machine answers, and its teardown. No route creates a memo in
 * `done` with a transcript — the upload reserves a row and the worker
 * transcribes it — so the memo row is a database lever, the same one
 * `reownNote` already uses. Everything after the row is real: the detail read,
 * `PUT /v1/memos/:id/speakers` and the page.
 */

/** The `AUTH_MODE=none` principal, whose userId IS these zeros (`AUTHOR_ID_STUB`). */
const DEV_PRINCIPAL = '00000000-0000-0000-0000-000000000000'

/** SQL string literal, single quotes doubled. */
const sqlText = (value: string): string => value.replace(/'/g, "''")

/**
 * Insert one `done` memo whose transcript, speaker matches and participants are
 * the given ones, and return its id. `source: 'plaud'` with an empty
 * `audio_key` and `audio_purged_at` set is the shipped shape of a memo whose
 * transcript is all that remains — the page then draws no player, which is a
 * fact of the row, not a fixture the gate invents.
 */
export function seedMemo(input: {
  workspaceId: string
  projectId: string
  title: string
  transcript: MemoSegment[]
  matches: SpeakerMatch[]
  participants: MemoParticipant[]
}): string {
  requireIds([
    ['workspaceId', input.workspaceId],
    ['projectId', input.projectId],
  ])
  const id = randomUUID()
  const title = sqlText(input.title)
  const json = (value: unknown) => `'${sqlText(JSON.stringify(value))}'::jsonb`
  execute(
    `INSERT INTO memos (
       id, workspace_id, project_id, created_by, title, filename, content_type, size_bytes,
       audio_key, audio_purged_at, status, transcript, tags, speakers, speaker_matches,
       participants, locale, source
     ) VALUES (
       '${id}', '${input.workspaceId}', '${input.projectId}', '${DEV_PRINCIPAL}', '${title}', '${title}.m4a', 'audio/mp4', 0,
       '', now(), 'done', ${json(input.transcript)}, '[]'::jsonb, '{}'::jsonb, ${json(input.matches)},
       ${json(input.participants)}, 'en', 'plaud'
     );`,
  )
  return id
}

/** `DELETE /v1/memos/:id` — the route purges nothing that exists here (no audio key). */
export async function deleteMemo(request: APIRequestContext, memoId: string): Promise<void> {
  await expectOk(await request.delete(`${API}/v1/memos/${memoId}`), 'DELETE /v1/memos/:id')
}
