// Notes (#1390, docs/features/88): a personal knowledge resource owned by a
// person. `owner_id` is the ACL; a workspace id here is a filing hint that
// grants nothing. Shapes only — `class-validator` on the API (#1408) is where an
// input is checked, and every date on the wire is an ISO string, as in `memos`.

/**
 * One format list, not two: a note's audio is captured by the same speech
 * pipeline memos use, with one set of ceilings, so a format memos take is a
 * format notes take. Re-exported rather than copied — two arrays would drift
 * the day a format is added to one of them.
 */
export { MEMO_FORMATS as NOTE_FORMATS, memoExtensionFor as noteExtensionFor } from '@knowledge/contracts/memos';

/** Where a note came from. A client (REST, MCP, web) is not a source; an upload is `audio`. */
export const NOTE_SOURCES = ['manual', 'audio', 'plaud', 'zoom', 'slack', 'webhook'] as const;
export type NoteSource = (typeof NOTE_SOURCES)[number];

/**
 * The lifecycle, mirroring a memo's: a transcript-first create inserts
 * `indexing`, an audio note starts at `draft` → `transcribing`. `ready` is the
 * only state a reader searches; `failed` keeps `stage`.
 */
export const NOTE_STATUSES = ['draft', 'transcribing', 'indexing', 'ready', 'failed'] as const;
export type NoteStatus = (typeof NOTE_STATUSES)[number];

/** The audit narrow's modes (#1390 § Cross-workspace audit): every membership, only the listed projects, or never. */
export const NOTE_AUDIT_MODES = ['all', 'projects', 'none'] as const;
export type NoteAuditMode = (typeof NOTE_AUDIT_MODES)[number];
/** Null reads as `all`. Fixed by the ADR; #1409 writes it. */
export interface NoteAuditScope {
  mode: NoteAuditMode;
  projectIds?: string[];
}

/** One stretch of speech; times in seconds from the start of the recording. Masked before it is stored. */
export interface NoteSegment {
  i: number;
  start: number;
  end: number;
  text: string;
  speaker?: string;
}

/** A list row: never the transcript (the list's `omit`). */
export interface NoteInfo {
  noteId: string;
  title: string;
  source: NoteSource;
  externalId: string | null;
  status: NoteStatus;
  stage: string | null;
  error: string | null;
  occurredAt: string | null;
  language: string | null;
  /** The auditor's recap; null until phase 3. */
  summary: string | null;
  workspaceId: string | null;
  projectId: string | null;
  auditScope: NoteAuditScope | null;
  createdAt: string;
  updatedAt: string;
}

export interface NoteDetail extends NoteInfo {
  transcript: NoteSegment[] | null;
}

export interface NoteListResponse {
  notes: NoteInfo[];
  nextCursor: string | null;
}

export interface NoteDetailResponse {
  note: NoteDetail;
}

/**
 * `PATCH /v1/me/notes` and nothing else: the stored switch that was just
 * written, not the effective availability `MeResponse.notesEnabled` reports.
 */
export interface NoteSettingsResponse {
  enabled: boolean;
}

/** What an upload claims about the recording; the bucket's own HEAD overrides the size and length at finalize. */
export interface NoteAudioInput {
  filename: string;
  contentType: string;
  sizeBytes: number;
  durationSeconds?: number;
}

/** The presigned PUT a reservation answers with; the client writes the bytes and then finalizes. */
export interface NoteUpload {
  url: string;
  method: 'PUT';
  headers: Record<string, string>;
  expiresAt: string;
}

/**
 * A create is one of three: a transcript (`manual`, `ready`), an audio
 * reservation (`audio`, `draft`), or an `https` recording link the worker
 * fetches once (`audio`, `draft`) — exactly one of the three, never several.
 */
export interface CreateNoteInput {
  title: string;
  occurredAt?: string;
  language?: string;
  workspaceId?: string;
  projectId?: string;
  transcript?: NoteSegment[];
  audio?: NoteAudioInput;
  /** An `https` link to the recording; fetched once by the worker through the guarded fetcher, never stored on the note. */
  audioUrl?: string;
}

/** A transcript or link create answers no `upload`; a reservation answers the draft note and its presigned PUT. */
export interface CreateNoteResponse {
  note: NoteDetail;
  upload?: NoteUpload;
}

/** The re-reservation and finalize answers; a finalize has no upload. */
export interface NoteAudioResponse {
  note: NoteDetail;
  upload: NoteUpload;
}
