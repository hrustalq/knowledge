// Notes (#1390, docs/features/88): a personal knowledge resource owned by a
// person. `owner_id` is the ACL; a workspace id here is a filing hint that
// grants nothing. Shapes only — `class-validator` on the API (#1408) is where an
// input is checked, and every date on the wire is an ISO string, as in `memos`.

/**
 * A note's speaker rows are the memo's types (#1573): one `resolveSpeakers`
 * ladder serves both, and a note-specific copy would drift from its return.
 * Self-reference is this package's cross-domain convention.
 */
import type { MemoSpeaker, SpeakerMatch } from '@knowledge/contracts/memos';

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
 * The sources a signed ingestion key may write (#1473, docs/features/88 §
 * Auth). `manual` and `audio` are omitted on purpose: a key exists for a
 * system that pushes notes, and neither of those is a system.
 */
export const NOTE_INGEST_SOURCES = ['plaud', 'zoom', 'slack', 'webhook'] as const;
export type NoteIngestSource = (typeof NOTE_INGEST_SOURCES)[number];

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

/**
 * What a finding says about the note (docs/features/88 § The row): a note line
 * the workspace agrees with, one it contradicts, a page the note names that has
 * moved, a gap the workspace does not fill, or a resource worth opening. These
 * are the ADR's verbs — `stale-reference` describes the page, not the note.
 */
export const NOTE_FINDING_KINDS = ['relevant', 'contradiction', 'stale-reference', 'gap', 'resource'] as const;
export type NoteFindingKind = (typeof NOTE_FINDING_KINDS)[number];

/**
 * What a stored finding reads as when it is re-authorized on the next read:
 * `current`, `outdated` (the page moved on), `archived` (the page opens but is
 * archived), or `withheld` (the page is gone, or the owner can no longer open
 * it — a `withheld` finding carries no title, quote or URL). #1394's 3.4 puts
 * the state on the wire; this phase names the closed set only.
 */
export const NOTE_FINDING_STATES = ['current', 'outdated', 'archived', 'withheld'] as const;
export type NoteFindingState = (typeof NOTE_FINDING_STATES)[number];

/**
 * What `GET /v1/notes/:id` says about the note's audit (docs/features/88 §
 * Cross-workspace audit). Derived on every read, never stored — the ADR has no
 * status column: a held lease means `running`, a latest `note:` run that
 * failed or was cancelled (or a fan-out that never produced one) means
 * `failed`, a stamped `audited_at` means `ready`, and nothing means `none`.
 */
export const NOTE_AUDIT_STATUSES = ['none', 'running', 'ready', 'failed'] as const;
export type NoteAuditStatus = (typeof NOTE_AUDIT_STATUSES)[number];

/**
 * The audit block of a note detail. `auditedAt` is the last pass that read
 * something — a cycle that found nothing to read leaves it null and says
 * `none`, which is honest: no pass read anything.
 */
export interface NoteAuditInfo {
  status: NoteAuditStatus;
  auditedAt: string | null;
  /** Workspaces the last pass enumerated but did not read (cap overflow, lost projects). */
  skipped: string[];
}

/**
 * The auditor's error analysis (docs/features/88 § Cross-workspace audit): what
 * one pass made of a note that reports something going wrong. `wentWrong` is
 * the failure as the note states it, `cause` why the pages the pass read say it
 * happened (“the pages do not state a cause” when they do not), and `fix` what
 * to do about it. `findingIds` are `note_findings` ids of the pass that wrote
 * the analysis, so every claim in it points at something that pass persisted.
 *
 * The stored column is the last successful pass's, so a later pass that answers
 * no analysis clears it; a note audited before this field existed carries none,
 * and a reader treats a stored analysis whose findings no longer open as absent
 * rather than as a claim.
 */
export interface NoteErrorAnalysis {
  wentWrong: string;
  cause: string;
  fix: string;
  findingIds: string[];
}

/**
 * One stored finding as the note's owner reads it now (docs/features/88 §
 * Cross-workspace audit). `state` is re-derived on every read, never trusted
 * as stored: `withheld` strips the page's ids, title, quote and link, because
 * a person removed from a workspace must not keep reading its pages through
 * their own note. A `gap` has no page at all and reads `current`.
 *
 * No `createdAt` and no page title of its own: a view is a claim about a note
 * line and, when the page opens, a link to it.
 */
export interface NoteFindingView {
  findingId: string;
  workspaceId: string;
  /** The project the page was in when the pass ran; null when it has none, or moved. A project id is not a link. */
  projectId: string | null;
  documentId: string | null;
  revisionId: string | null;
  kind: NoteFindingKind;
  segmentIndex: number;
  state: NoteFindingState;
  title: string | null;
  url: string | null;
  quote: string | null;
}

/** One workspace's findings, grouped because a finding is always one workspace's and a prompt never carries two. */
export interface NoteFindingGroup {
  workspaceId: string;
  findings: NoteFindingView[];
}

/** `mentioned` is extracted from the transcript; `audit` is found by note-auditor. */
export const NOTE_REFERENCE_ORIGINS = ['mentioned', 'audit'] as const;
export type NoteReferenceOrigin = (typeof NOTE_REFERENCE_ORIGINS)[number];

/**
 * Why a pass threw a finding away (docs/features/88 § Cross-workspace audit).
 * Kept beside the finding rather than logged and forgotten: a person debugging
 * “the auditor missed this” needs to know whether the model never answered, the
 * code refused it, or the cap cut it.
 *
 * - `unknown-kind` — not an object, or a `kind` outside {@link NOTE_FINDING_KINDS}.
 * - `unknown-segment` — no integer `segmentIndex`, or one the pass's query did not carry.
 * - `unknown-page` — a page id the pass's own tool calls never returned.
 * - `unread-page` — a page the pass did return but could not read, so it cannot be quoted.
 * - `quote-missing` — a `contradiction` with no quote; a contradiction is a *claim* about a page.
 * - `quote-not-verbatim` — a quote that is not the page's text modulo whitespace.
 * - `over-limit` — past `NOTE_AUDIT_MAX_FINDINGS`.
 */
export const NOTE_AUDIT_DROP_REASONS = [
  'unknown-kind',
  'unknown-segment',
  'unknown-page',
  'unread-page',
  'quote-missing',
  'quote-not-verbatim',
  'over-limit',
] as const;
export type NoteAuditDropReason = (typeof NOTE_AUDIT_DROP_REASONS)[number];

/**
 * One thing one audit pass found, before 3.4 (#1439) writes it as a
 * {@link NoteFinding}: the pass supplies `workspaceId` and `projectId` from the
 * target it ran in, so this row carries only what the model and the drop rules
 * produced. `revisionId` is always the head the pass read — never the model's
 * word — and `quote` is page text verbatim modulo whitespace, or null.
 */
export interface NoteAuditFinding {
  kind: NoteFindingKind;
  segmentIndex: number;
  documentId: string | null;
  revisionId: string | null;
  quote: string | null;
}

/** What a reference points at. A `page` is the one kind that carries a document id. */
export const NOTE_REFERENCE_KINDS = ['page', 'url', 'file', 'artifact'] as const;
export type NoteReferenceKind = (typeof NOTE_REFERENCE_KINDS)[number];

/**
 * A page, URL, file or artifact a note names. `label` is the note's own words
 * for it — never the page's title, which the owner may no longer be able to
 * read. It has no workspace of its own: it lives and dies with the note, and a
 * page it points at may go missing while the mention stays readable.
 */
export interface NoteReference {
  referenceId: string;
  noteId: string;
  origin: NoteReferenceOrigin;
  kind: NoteReferenceKind;
  label: string;
  /** The transcript segment the mention sits in; null for an audit find. */
  segmentIndex: number | null;
  documentId: string | null;
  revisionId: string | null;
  url: string | null;
  createdAt: string;
}

/**
 * One thing the auditor found. A finding always belongs to exactly one
 * workspace — with none, nobody could re-check it — and `workspaceId` is that
 * workspace, not a filing hint. `quote` is the workspace's content verbatim,
 * never the note's; nothing here carries a page title. `segmentIndex` is
 * required because a finding answers one note line.
 */
export interface NoteFinding {
  findingId: string;
  noteId: string;
  workspaceId: string;
  projectId: string | null;
  documentId: string | null;
  revisionId: string | null;
  kind: NoteFindingKind;
  quote: string | null;
  segmentIndex: number;
  createdAt: string;
}

/** One stretch of speech; times in seconds from the start of the recording. Masked before it is stored. */
export interface NoteSegment {
  i: number;
  start: number;
  end: number;
  text: string;
  speaker?: string;
}

/**
 * A person who was in the room (#1474, docs/features/89 § Participants). The
 * memo shape widened onto the note (#1551): the transcript's per-segment
 * `speaker` is the attribution, and this is the list a person or the source
 * sent. Only `name` is ever an *input*; the other fields are optional on the
 * interface because it is also the create/ingest body's type, and the DTOs
 * there stay name-only.
 */
export interface NoteParticipant {
  /** A label the source gave; nothing is resolved from it. */
  name: string;
  /** As the source gave it, never validated as deliverable. */
  email?: string | null;
  /**
   * A workspace member resolved from a **verified** email at write time, never
   * from a display name. The detail read re-checks membership and drops the
   * link when the person has left.
   */
  userId?: string | null;
  /** Derived on read as `userId === null`; never stored. */
  external?: boolean;
  /** How the person arrived; a provider name is not a value here. */
  source?: 'manual' | 'metadata';
  /** Only when this person's audio arrived as its own track. */
  trackKey?: string | null;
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
  /**
   * The project's name, resolved by the list and search reads for a project the
   * caller can open now (#1452). Null when the note is unfiled, and null when
   * the name is withheld: a restricted project the caller is not an admin of,
   * or a project in a workspace they have left. A create, a patch, a re-audit
   * and a detail omit the field, and an absent value reads as `null` — a name
   * is a convenience of the two library reads, never part of the row.
   */
  projectName?: string | null;
  /**
   * True when the note has a recording a player can fetch now — `audioKey`
   * set, not purged, and not a `draft`. The API always sends it; an absent
   * value reads as false, because `packages/api-client` is regenerated at
   * release (#1453).
   */
  audioAvailable?: boolean;
  /**
   * Who was in the room (#1474), or null when nobody is named. Every
   * detail-shaped answer (`GET /v1/notes/:id`, `knowledge_get_note`, a create,
   * a patch, a re-audit and the participants PUT) fills all five fields —
   * `email`, `userId`, `external`, `source` and `trackKey` — with the live
   * membership check; the list and a search hit omit it, and an absent value
   * reads as null.
   */
  participants?: NoteParticipant[] | null;
  auditScope: NoteAuditScope | null;
  createdAt: string;
  updatedAt: string;
}

export interface NoteDetail extends NoteInfo {
  transcript: NoteSegment[] | null;
  /**
   * One row per speaker label the transcript carries (#1573), resolved from
   * `notes.speaker_matches` and re-checked against the note's workspace members
   * on every detail-shaped answer. `confirmed` and `remembered` cannot occur: a
   * note has no choices column, so corrections stay memo-only.
   */
  speakers?: MemoSpeaker[];
  /**
   * The stored machine answers behind `speakers`, filtered to current members —
   * the confidence a chip prints. `MemoDetailResponse.matches` is the memo's
   * half of the same contract.
   */
  matches?: SpeakerMatch[];
  /**
   * The note's references as stored. Filled only by `GET /v1/notes/:id`; a
   * create, a patch and a re-audit answer the note alone, so this is absent
   * there rather than an empty list that would read as “none”.
   */
  references?: NoteReference[];
  /** The audit's findings, grouped by workspace. Filled only by `GET /v1/notes/:id`. */
  findings?: NoteFindingGroup[];
  /** The audit block, derived on read. Filled only by `GET /v1/notes/:id`. */
  audit?: NoteAuditInfo;
  /**
   * The auditor's error analysis, or null when the last successful pass
   * answered none. The API always sends it on a detail read (`GET
   * /v1/notes/:id`, `knowledge_get_note`); a create, a patch and a re-audit
   * answer the note alone, so it is absent there and an absent value reads as
   * `null`.
   */
  errorAnalysis?: NoteErrorAnalysis | null;
}

export interface NoteListResponse {
  notes: NoteInfo[];
  nextCursor: string | null;
}

/**
 * One note the owner's own index found (#1395, docs/features/88 § The index):
 * the list row, the line that matched it and a piece of that line.
 *
 * `segmentIndex` is a position the stored transcript has — the best-overlapping
 * segment for a lexical match, the vertex's own segment for a vector one — never
 * a number derived from the match alone. `snippet` is that segment's text with
 * its whitespace collapsed and cut at a word boundary, so a client can show why
 * the note matched without fetching the transcript.
 */
export interface NoteSearchHit extends NoteInfo {
  segmentIndex: number;
  snippet: string;
}

/** `GET /v1/notes/search` and `knowledge_search_notes` (#1395). Empty is an answer. */
export interface NoteSearchResponse {
  hits: NoteSearchHit[];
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
  /**
   * Where the note came from. Absent derives it as the source always has — a
   * transcript is `manual`, a reservation or a recording link is `audio`. An
   * ingestion caller sets it to the system that pushed the note (#1473).
   */
  source?: NoteSource;
  /**
   * The source system's record id. With `source` it is the note's ingestion
   * key: `(owner, source, externalId)` is unique, so a replayed create answers
   * 409 instead of writing a second row (#1473).
   */
  externalId?: string;
  transcript?: NoteSegment[];
  audio?: NoteAudioInput;
  /** An `https` link to the recording; fetched once by the worker through the guarded fetcher, never stored on the note. */
  audioUrl?: string;
  /**
   * Who was in the room, as the caller knows it (#1474). Trimmed at the door,
   * 1–200 characters and at most 40 entries; omitted or empty stores none, and
   * the detail then reads null.
   */
  participants?: NoteParticipant[];
  /**
   * The audit narrow (#1474), stored exactly as `PATCH /v1/notes/:id` stores it:
   * `{ mode: 'none' }` is kept, so a later re-audit refuses this note. Absent or
   * null reads as `all`.
   */
  auditScope?: NoteAuditScope | null;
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

/**
 * What a signed delivery sends to `POST /v1/notes/ingest` (#1473,
 * docs/features/88 § Route sketch): the note, the source's own record id, and
 * exactly one of a transcript or an `https` recording link. No `workspaceId`,
 * no `language`, no audio reservation — a webhook has no browser and no file.
 *
 * `source` must equal the key's own source; the key is what says who may write
 * which system's notes.
 */
export interface NoteIngestInput {
  /** The note's own title; trimmed, ≤ 300 characters. */
  title: string;
  source: NoteIngestSource;
  /** The source system's record id; with the key's owner and source it is the note's idempotency key. */
  externalId: string;
  /** When the thing happened (ISO 8601), not when the delivery was made. */
  occurredAt?: string;
  /** The transcript in order; 1–2000 segments. Exactly one of this and `audioUrl`. */
  transcript?: NoteSegment[];
  /** An `https` link to the recording; the worker fetches it once, the link is never stored. Exactly one of this and `transcript`. */
  audioUrl?: string;
  /**
   * Who was in the room, as the source system named them (#1474): trimmed,
   * 1–200 characters each, at most 40. Omitted or empty stores none.
   */
  participants?: NoteParticipant[];
  /**
   * The project the note is filed to (#1474). A project the key's owner cannot
   * read now — or one that does not exist — is `error.project.notFound`, the
   * same 400 the REST file action answers. The payload carries no workspace.
   */
  projectId?: string;
  /**
   * The audit narrow (#1474): `all` (or absent/null) is every membership,
   * `projects` only those listed, `none` never audits. `{ mode: 'none' }` is
   * stored, so a later re-audit refuses the note with 409.
   */
  auditScope?: NoteAuditScope | null;
}

/**
 * The ingestion answer: the note the delivery wrote, or the one the first
 * delivery of the same `(source, externalId)` already wrote. `Location:
 * /v1/notes/:id` carries the same id, so a replay is indistinguishable from
 * the first call.
 */
export interface NoteIngestResponse {
  noteId: string;
}

/**
 * One ingestion credential as its owner lists it (#1473). The secret is
 * deliberately absent: it is shown once at mint and never returned again, and
 * the prefix is enough to tell two keys of the same source apart.
 */
export interface NoteIngestKeySummary {
  keyId: string;
  source: NoteIngestSource;
  label: string;
  /** The first 8 characters of the secret. */
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

/** `GET /v1/me/notes/ingest-keys`: every key the caller ever minted, newest first, revoked ones included. */
export interface ListNoteIngestKeysResponse {
  keys: NoteIngestKeySummary[];
}

/**
 * The only answer that carries an ingestion secret, and only once (#1473):
 * mint and rotate. A rotate keeps the `keyId` and every other field, so a
 * client that stores the id does not have to relearn it — the previous secret
 * stops verifying the moment the new one is written.
 */
export interface NoteIngestKeyMintResponse {
  keyId: string;
  /** The plaintext secret, 32 random bytes as base64url. Shown once; never stored in the clear. */
  secret: string;
  prefix: string;
  source: NoteIngestSource;
  label: string;
}

/**
 * The state of a person's Zoom grant (#1490): whether the deployment can
 * connect one, whether this person has, and what the account is called. Never
 * a token, a ciphertext or the client secret — the grant is the API's to use
 * and the person's to see the name of.
 */
export interface NoteZoomLinkResponse {
  /** False when `ZOOM_OAUTH_CLIENT_ID`/`_SECRET` are unset: the feature is off, not broken. */
  available: boolean;
  connected: boolean;
  /** Zoom's own name for the account — the email, else the first and last name. */
  accountLabel: string | null;
  /** ISO-8601, when the access token lapses; a refresh keeps the grant alive past it. */
  expiresAt: string | null;
}

/**
 * Where to send the browser to connect Zoom (#1490). `url` is null when the
 * deployment has no Zoom app configured — the card renders that as "not
 * offered" rather than as an error.
 */
export interface NoteZoomAuthorizeResponse {
  url: string | null;
}

/**
 * The state of a person's Slack grant (#1493): whether the deployment can
 * connect one, whether this person has, and what the account is called. Never
 * a token, a ciphertext or the signing secret — the grant is the API's to use
 * and the person's to see the name of.
 *
 * The shape is `NoteZoomLinkResponse`'s so a settings card reads both grants
 * the same way. `expiresAt` is **always null here**: a Slack user token lives
 * until it is revoked unless the app turns token rotation on, and this repo's
 * app does not — the field stays for the shared shape, not for a value.
 */
export interface NoteSlackLinkResponse {
  /** False when `SLACK_CLIENT_ID`/`_SECRET` are unset: the feature is off, not broken. */
  available: boolean;
  connected: boolean;
  /** Slack's own name for the person — `profile.real_name`, else its email, else the handle. */
  accountLabel: string | null;
  /** Always null: this grant stores no expiry (see above). */
  expiresAt: string | null;
}

/**
 * Where to send the browser to connect Slack (#1493). `url` is null when the
 * deployment has no Slack app configured — the card renders that as "not
 * offered" rather than as an error.
 */
export interface NoteSlackAuthorizeResponse {
  url: string | null;
}

/**
 * What a grant's *test* answers (#1494): whether the provider still accepts
 * the stored token, and what it calls the account. Never a token, a ciphertext
 * or the account id — the card renders the label, or the one sentence that
 * says why the account could not be read.
 *
 * `ok: false` is a **result**, not an error: a refused or lapsed grant, a
 * provider that cannot be reached and a person with no grant at all answer HTTP
 * 200 with this shape. A 5XX would tell them the app is broken when only their
 * connection is, and a browser retries a 5XX-shaped failure against machinery
 * that cannot fix it.
 */
export interface NoteProviderCheckResponse {
  /** True when the provider answered the identity call through the stored grant. */
  ok: boolean;
  /** The provider's own name for the account, when it answered; null otherwise. */
  accountLabel: string | null;
  /** The API's own sentence, in the caller's language, for `ok: false`; null on success. */
  message: string | null;
}
