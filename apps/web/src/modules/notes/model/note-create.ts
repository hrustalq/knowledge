import type { CreateNoteInput, NoteAudioInput, NoteSegment } from '@knowledge/contracts'

/**
 * The note surface's write bodies (#1454, docs/features/88 § Route sketch,
 * § Refs are references): the paste → segments rule and the two filing
 * mappings, kept as plain functions because a component cannot be unit-tested
 * here (the web's vitest has no DOM) and a body decided in a template is a body
 * nothing pins.
 *
 * The API owns every rule these bodies defer to; what is fixed here is the
 * shape it accepts, so a create cannot carry both sources and a filing write
 * cannot be the incoherent `(workspace, project)` pair.
 */

/** A note's filing as the wire reads it: both null is unfiled, a project carries its own workspace. */
export interface NoteFiling {
  workspaceId: string | null
  projectId: string | null
}

/** What the create dialog's two tabs choose between. Exactly one reaches the body. */
export type NoteDraftSource =
  | { kind: 'transcript'; text: string }
  | { kind: 'audio'; file: File; durationSeconds: number | null }

export interface NoteDraft {
  title: string
  /** The form's `datetime-local` value, or '' when the person left it empty. */
  occurredAt: string
  filing: NoteFiling
  source: NoteDraftSource
}

/** A filing write's body: only the fields the change actually names. */
export interface NoteFilingPatch {
  workspaceId?: string | null
  projectId?: string | null
}

/**
 * A pasted transcript as the wire's segments: one per non-empty trimmed line,
 * in order, and **no time** — `start` and `end` are both 0 because a pasted
 * text has no recording to seek in, and inventing seconds would make the note
 * page promise a seek the player cannot keep.
 *
 * Blank lines are dropped rather than kept as empty segments (a segment with no
 * text is a citation with nothing in it), so a text of only blank lines is the
 * empty list and the dialog refuses to submit it.
 */
export function segmentsFromPaste(text: string): NoteSegment[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line, i) => ({ i, start: 0, end: 0, text: line }))
}

/** The form's local wall time as the ISO instant the API stores; an empty field is no `occurredAt` at all. */
export function occurredAtIso(value: string): string | null {
  if (!value) return null
  const at = new Date(value)
  return Number.isNaN(at.getTime()) ? null : at.toISOString()
}

/**
 * The filing a create sends: a project files the note where the project lives,
 * so it is named **alone** — the API resolves its workspace, and sending both
 * would let two ids disagree. A workspace without a project names only the
 * workspace, and no choice sends neither (`unfiled` is the absence of both).
 */
export function createFiling(filing: NoteFiling): Pick<CreateNoteInput, 'workspaceId' | 'projectId'> {
  if (filing.projectId) return { projectId: filing.projectId }
  if (filing.workspaceId) return { workspaceId: filing.workspaceId }
  return {}
}

/**
 * The whole create body, or `null` when the draft cannot be sent — no title, an
 * empty paste, or no recording. The source is a discriminated union, so
 * "exactly one" is the type's job: there is no field another source could ride
 * in. No `language`: a pasted note's language is not asked by the epic, and an
 * audio note's is the transcriber's to decide. No `audioUrl`: that door is the
 * API's and the MCP's, not this screen's.
 */
export function buildCreateBody(draft: NoteDraft): CreateNoteInput | null {
  const title = draft.title.trim()
  if (!title) return null
  const occurredAt = occurredAtIso(draft.occurredAt)
  const base = {
    title,
    ...(occurredAt ? { occurredAt } : {}),
    ...createFiling(draft.filing),
  }

  if (draft.source.kind === 'transcript') {
    const transcript = segmentsFromPaste(draft.source.text)
    return transcript.length ? { ...base, transcript } : null
  }

  const { file, durationSeconds } = draft.source
  if (!file || file.size === 0) return null
  const audio: NoteAudioInput = {
    filename: file.name,
    contentType: file.type || 'application/octet-stream',
    sizeBytes: file.size,
    ...(durationSeconds !== null && durationSeconds > 0 ? { durationSeconds } : {}),
  }
  return { ...base, audio }
}

/**
 * What a filing write sends, from the note's stored filing and the picker's new
 * one — the four bodies the API reads, and nothing else:
 *
 * - a project: `{ projectId }` — the API files the note to that project's
 *   workspace, so naming the workspace too could contradict it;
 * - a workspace with no project: `{ workspaceId, projectId: null }` — the note
 *   moves there and its old project does not follow;
 * - clearing the project but keeping the workspace: `{ projectId: null }` —
 *   `workspaceId: null` would unfile the note entirely;
 * - unfiled: `{ workspaceId: null }` — the API drops the project with it.
 *
 * `null` when nothing changed, so a dialog opened and closed says nothing.
 */
export function buildFilingPatch(current: NoteFiling, next: NoteFiling): NoteFilingPatch | null {
  if (sameFiling(current, next)) return null
  if (next.projectId) return { projectId: next.projectId }
  if (!next.workspaceId) return { workspaceId: null }
  if (next.workspaceId === current.workspaceId) return { projectId: null }
  return { workspaceId: next.workspaceId, projectId: null }
}

/** Whether two filings name the same place — what the file dialog's save button reads. */
export function sameFiling(a: NoteFiling, b: NoteFiling): boolean {
  return a.workspaceId === b.workspaceId && a.projectId === b.projectId
}
