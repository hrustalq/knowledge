import type { Component } from 'vue'
import { CircleCheck, CircleDashed, Loader2, Sparkles, TriangleAlert } from 'lucide-vue-next'
import type { NoteInfo, NoteSource, NoteStatus } from '@knowledge/contracts'

/**
 * The notes library (#1452, docs/features/88): how a note's lifecycle reads on
 * the wire, in one place. Icon plus hue, never hue alone — the `memo-ui.ts`
 * shape. In-flight work takes the primary ink and the end states take the panel
 * ramp (DESIGN.md: emerald/amber/red belong to indexing and review states, not
 * to decoration).
 */
export const NOTE_STATUS_ICON: Record<NoteStatus, Component> = {
  draft: CircleDashed,
  transcribing: Loader2,
  // The note's own index step (#1395): its chunks are being written.
  indexing: Sparkles,
  ready: CircleCheck,
  failed: TriangleAlert,
}

export const NOTE_STATUS_CLASS: Record<NoteStatus, string> = {
  draft: 'text-muted-foreground',
  transcribing: 'text-primary',
  indexing: 'text-primary',
  ready: 'text-panel-tip-ink',
  failed: 'text-destructive',
}

/** The row's status word; `stage` is appended separately on a failed note. */
export const NOTE_STATUS_LABEL: Record<NoteStatus, string> = {
  draft: 'notes.status.draft',
  transcribing: 'notes.status.transcribing',
  indexing: 'notes.status.indexing',
  ready: 'notes.status.ready',
  failed: 'notes.status.failed',
}

/** Where a note came from, as the person reads it. A client is not a source; an upload is `audio`. */
export const NOTE_SOURCE_LABEL: Record<NoteSource, string> = {
  manual: 'notes.source.manual',
  audio: 'notes.source.audio',
  plaud: 'notes.source.plaud',
  zoom: 'notes.source.zoom',
  slack: 'notes.source.slack',
  webhook: 'notes.source.webhook',
}

/** The two machine steps still moving. */
const IN_FLIGHT: ReadonlySet<NoteStatus> = new Set(['transcribing', 'indexing'])

/**
 * Whether the library should keep polling for this row. A `draft` is **not** in
 * flight: it waits for its owner's upload, never for a machine, so polling would
 * never change it. `ready` and `failed` are settled — the memo list's rule (#551),
 * whose `review` state waits for its owner in the same way.
 */
export function isNoteInFlight(status: NoteStatus): boolean {
  return IN_FLIGHT.has(status)
}

/**
 * Whether a note is filed nowhere — the API's own `unfiled` predicate
 * (`workspaceId: null`), not a guess from an absent project: a note may be filed
 * to a workspace without a project, and that one is filed.
 */
export function isNoteUnfiled(note: Pick<NoteInfo, 'workspaceId'>): boolean {
  return note.workspaceId === null
}

/** The list's state chip: one status, or every one. */
export type NoteStatusFilter = NoteStatus | 'all'

/** The list's filing chip. `unfiled` is a filter, never the default view. */
export type NoteFiledFilter = 'all' | 'unfiled'
