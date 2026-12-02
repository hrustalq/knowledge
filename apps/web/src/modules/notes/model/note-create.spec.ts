import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildCreateBody,
  buildFilingPatch,
  createFiling,
  occurredAtIso,
  sameFiling,
  segmentsFromPaste,
  type NoteDraft,
} from './note-create'

/**
 * The notes surface's write bodies (#1454): the paste → segments rule, the one
 * source a create carries, and the four filing bodies the API reads. These are
 * the parts a wrong answer silently corrupts — a note with invented timestamps,
 * a create carrying two sources, a patch that unfiles what it meant to move —
 * and the dialog itself is proven in the browser at 5.4.
 */

/** A file the builder accepts: the name and type are all it reads beyond the size. */
function audioFile(name = 'walk.mp3', type = 'audio/mpeg', bytes = 3): File {
  return new File([new Uint8Array(bytes)], name, { type })
}

function draft(overrides: Partial<NoteDraft> = {}): NoteDraft {
  return {
    title: 'A walk',
    occurredAt: '',
    filing: { workspaceId: null, projectId: null },
    source: { kind: 'transcript', text: 'first line' },
    ...overrides,
  }
}

describe('segmentsFromPaste', () => {
  it('makes one untimed segment per line, in order', () => {
    const segments = segmentsFromPaste('a\n\n  b  \nc')
    expect(segments).toEqual([
      { i: 0, start: 0, end: 0, text: 'a' },
      { i: 1, start: 0, end: 0, text: 'b' },
      { i: 2, start: 0, end: 0, text: 'c' },
    ])
    // A pasted transcript has no recording: a non-zero time would be a seek the
    // player cannot keep.
    expect(segments.every((segment) => segment.start === 0 && segment.end === 0)).toBe(true)
  })

  it('drops blank lines instead of keeping empty segments', () => {
    const segments = segmentsFromPaste('\n\n   \n\t\n')
    expect(segments).toEqual([])
  })

  it('trims each line and keeps its inner text', () => {
    expect(segmentsFromPaste('  spaced out  ')).toEqual([{ i: 0, start: 0, end: 0, text: 'spaced out' }])
  })

  it('numbers the segments it keeps, not the lines it read', () => {
    expect(segmentsFromPaste('one\n\n\ntwo').map((segment) => segment.i)).toEqual([0, 1])
  })
})

describe('occurredAtIso', () => {
  it('reads an empty field as no date at all', () => {
    expect(occurredAtIso('')).toBeNull()
  })

  it('sends the instant a local wall time names', () => {
    expect(occurredAtIso('2026-03-04T05:06')).toBe(new Date('2026-03-04T05:06').toISOString())
  })

  it('refuses a value the browser could not parse', () => {
    expect(occurredAtIso('not a date')).toBeNull()
  })
})

describe('buildCreateBody', () => {
  it('sends a pasted transcript and nothing else', () => {
    const body = buildCreateBody(draft({ source: { kind: 'transcript', text: 'a\n\n b' } }))
    expect(body).not.toBeNull()
    expect(body?.transcript?.map((segment) => segment.text)).toEqual(['a', 'b'])
    // Exactly one source: the other two doors are absent, not null.
    expect('audio' in (body ?? {})).toBe(false)
    expect('audioUrl' in (body ?? {})).toBe(false)
    // No `language`: a pasted note's language is not asked by the epic.
    expect('language' in (body ?? {})).toBe(false)
  })

  it('sends an audio claim with the file’s own name, type and size', () => {
    const body = buildCreateBody(
      draft({ source: { kind: 'audio', file: audioFile('Walk.MP3', 'audio/mpeg', 42), durationSeconds: 91.5 } }),
    )
    expect(body?.audio).toEqual({
      filename: 'Walk.MP3',
      contentType: 'audio/mpeg',
      sizeBytes: 42,
      durationSeconds: 91.5,
    })
    expect('transcript' in (body ?? {})).toBe(false)
  })

  it('falls back to the octet-stream type when the browser knows none', () => {
    const body = buildCreateBody(draft({ source: { kind: 'audio', file: audioFile('note.m4a', ''), durationSeconds: null } }))
    expect(body?.audio?.contentType).toBe('application/octet-stream')
    // The browser could not read the length: the claim omits it rather than saying 0.
    expect(body?.audio && 'durationSeconds' in body.audio).toBe(false)
  })

  it('refuses neither source: no title, an empty paste, no useful recording', () => {
    expect(buildCreateBody(draft({ title: '   ' }))).toBeNull()
    expect(buildCreateBody(draft({ source: { kind: 'transcript', text: '\n \n' } }))).toBeNull()
    // A zero-byte file is not a recording: nothing would be uploaded to
    // transcribe, and the reserve would refuse it after a round trip.
    expect(buildCreateBody(draft({ source: { kind: 'audio', file: audioFile('empty.mp3', 'audio/mpeg', 0), durationSeconds: null } }))).toBeNull()
  })

  it('refuses an audio source with no file behind it', () => {
    // Unreachable through the dialog — its tab builds the source only when a
    // file is held — but the guard is what keeps a caller that refactors the
    // union from sending an empty `audio` claim.
    const file = null as unknown as File
    expect(buildCreateBody(draft({ source: { kind: 'audio', file, durationSeconds: null } }))).toBeNull()
  })

  it('trims the title and carries the date only when one was given', () => {
    expect(buildCreateBody(draft({ title: '  Titled  ' }))?.title).toBe('Titled')
    expect('occurredAt' in (buildCreateBody(draft()) ?? {})).toBe(false)
    expect(buildCreateBody(draft({ occurredAt: '2026-03-04T05:06' }))?.occurredAt).toBe(
      new Date('2026-03-04T05:06').toISOString(),
    )
  })
})

describe('createFiling', () => {
  it('names a project alone, a workspace alone, and neither when unfiled', () => {
    expect(createFiling({ workspaceId: 'w1', projectId: 'p1' })).toEqual({ projectId: 'p1' })
    expect(createFiling({ workspaceId: 'w1', projectId: null })).toEqual({ workspaceId: 'w1' })
    expect(createFiling({ workspaceId: null, projectId: null })).toEqual({})
  })
})

describe('buildFilingPatch', () => {
  const filedToProject = { workspaceId: 'w1', projectId: 'p1' }
  const filedToWorkspace = { workspaceId: 'w1', projectId: null }

  it('files to a project by naming it alone', () => {
    expect(buildFilingPatch({ workspaceId: null, projectId: null }, { workspaceId: 'w2', projectId: 'p2' })).toEqual({
      projectId: 'p2',
    })
  })

  it('moves to a workspace without a project and clears the old one', () => {
    expect(buildFilingPatch(filedToProject, { workspaceId: 'w2', projectId: null })).toEqual({
      workspaceId: 'w2',
      projectId: null,
    })
  })

  it('clears the project but keeps the workspace', () => {
    expect(buildFilingPatch(filedToProject, { workspaceId: 'w1', projectId: null })).toEqual({ projectId: null })
  })

  it('unfiles entirely by clearing the workspace, which drops the project too', () => {
    expect(buildFilingPatch(filedToProject, { workspaceId: null, projectId: null })).toEqual({ workspaceId: null })
    expect(buildFilingPatch(filedToWorkspace, { workspaceId: null, projectId: null })).toEqual({ workspaceId: null })
  })

  it('says nothing when the filing did not change', () => {
    expect(buildFilingPatch(filedToProject, { ...filedToProject })).toBeNull()
    expect(buildFilingPatch(filedToWorkspace, { ...filedToWorkspace })).toBeNull()
    expect(buildFilingPatch({ workspaceId: null, projectId: null }, { workspaceId: null, projectId: null })).toBeNull()
  })

  it('compares filings field by field', () => {
    expect(sameFiling(filedToProject, { workspaceId: 'w1', projectId: 'p1' })).toBe(true)
    expect(sameFiling(filedToProject, filedToWorkspace)).toBe(false)
    expect(sameFiling(filedToWorkspace, { workspaceId: null, projectId: null })).toBe(false)
  })
})

/**
 * The move, not a copy (#1454, decision 3). `no-module-to-module` forbids notes
 * importing `modules/memos`, so the reader had to leave; two copies would drift.
 * A typecheck cannot see a re-added copy, and the dependency gate only sees
 * imports — so the "once" half is pinned here, over the two source files.
 */
describe('the shared duration reader', () => {
  const read = (path: string) => readFileSync(join(import.meta.dirname, path), 'utf8')

  it('lives in shared and no longer in the memo model', () => {
    expect(read('../../../shared/utils/audio-duration.ts')).toContain('export function readDurationSeconds')
    expect(read('../../memos/model/memo-ui.ts')).not.toContain('readDurationSeconds')
  })

  it('is what the memo uploader imports', () => {
    expect(read('../../memos/components/MemoUpload.vue')).toContain("from '@/shared/utils/audio-duration'")
  })
})
