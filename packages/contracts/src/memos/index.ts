// Memos (#551, docs/features/68): a recording uploaded for transcription,
// private to its uploader, whose analysis proposes merge requests.

/** What an upload may be. The extension decides; the content type is the fallback. */
export const MEMO_FORMATS: ReadonlyArray<{ extension: string; contentTypes: readonly string[] }> = [
  { extension: '.mp3', contentTypes: ['audio/mpeg', 'audio/mp3'] },
  { extension: '.m4a', contentTypes: ['audio/mp4', 'audio/x-m4a', 'audio/m4a', 'audio/aac'] },
  { extension: '.wav', contentTypes: ['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/vnd.wave'] },
  { extension: '.ogg', contentTypes: ['audio/ogg', 'application/ogg', 'audio/opus'] },
  { extension: '.webm', contentTypes: ['audio/webm'] },
];

/** The extension a recording is stored under, or null when it is not one memos take. */
export function memoExtensionFor(filename: string, contentType: string): string | null {
  const dot = filename.lastIndexOf('.');
  const ext = dot >= 0 ? filename.slice(dot).toLowerCase() : '';
  const type = contentType.split(';')[0]!.trim().toLowerCase();
  return (
    MEMO_FORMATS.find((f) => f.extension === ext)?.extension ??
    MEMO_FORMATS.find((f) => type !== '' && f.contentTypes.includes(type))?.extension ??
    null
  );
}

/**
 * `pending` is the reserved row before the bucket confirms the bytes; `failed`
 * keeps the `stage` it failed in, which is what Retry resumes from.
 */
export type MemoStatus = 'pending' | 'uploaded' | 'transcribing' | 'transcribed' | 'review' | 'analysing' | 'done' | 'failed';

/** One stretch of speech; times in seconds from the start of the recording. */
export interface MemoSegment {
  i: number;
  start: number;
  end: number;
  text: string;
  /** Who is speaking: a name from a Plaud transcript, or a numbered voice when this server's speech-to-text tells voices apart (#878). */
  speaker?: string;
}

/** The kinds of recording the product knows without being told (#879). A workspace can rename, hide or add to them. */
export const BUILT_IN_MEMO_TYPE_KEYS = ['daily', 'retro', 'sprint-planning', 'task-planning'] as const;
export type BuiltInMemoTypeKey = (typeof BUILT_IN_MEMO_TYPE_KEYS)[number];
/** A workspace's own type key. */
export const MEMO_TYPE_KEY_RE = /^[a-z][a-z0-9-]{0,39}$/;

export interface MemoType {
  key: string;
  name: string;
  /** How the agent treats a recording of this kind. Trusted text, written by a workspace admin. */
  guidance: string;
  builtIn: boolean;
  /** A built-in whose name or guidance this workspace changed. */
  overridden: boolean;
  /** Not offered when classifying; memos already of this type keep it. */
  hidden: boolean;
  /** Where a memo detected as this type goes; null = the project it arrived in. */
  projectId: string | null;
  /** A memo detected as this type is analysed without waiting for its owner's confirm. */
  auto: boolean;
}

/**
 * What a model suggested for a memo before it is analysed (#879). A
 * suggestion only: `type` and `projectId` are ones the uploader may use, and
 * nothing here is applied without them unless the type is set to `auto`.
 */
export interface MemoTriage {
  type: string | null;
  projectId: string | null;
  tags: string[];
  /** A kind of recording no listed type covers, proposed for the workspace; it does nothing until an admin adds it. */
  newType: { name: string; guidance: string } | null;
  /** Who a speaker might be, from what is said: `{ label: userId }`. A guess, shown as one (#880). */
  speakers?: Record<string, string>;
}

// GET /v1/memos/types
export interface MemoTypesResponse {
  types: MemoType[];
}

/** Where a memo came from: an uploaded recording, or a Plaud recording's own transcript (#864). */
export const MEMO_SOURCES = ['upload', 'plaud'] as const;
export type MemoSource = (typeof MEMO_SOURCES)[number];

/**
 * A moment in a recording as people read it: `12:03`, or `1:02:03` past the
 * hour. One spelling for the merge request links the API writes and the
 * timestamps the memo page shows.
 */
export function memoClock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const hh = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(hh ? 2 : 1, '0');
  const ss = String(s % 60).padStart(2, '0');
  return hh ? `${hh}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Whether this deployment can transcribe, and the variable to set when it cannot. */
export interface MemoTranscriptionState {
  enabled: boolean;
  missing: 'TRANSCRIPTION_PROVIDER' | 'TRANSCRIPTION_BASE_URL' | 'TRANSCRIPTION_API_KEY' | null;
}

export interface MemoInfo {
  memoId: string;
  workspaceId: string;
  projectId: string;
  title: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  durationSeconds: number | null;
  language: string | null;
  status: MemoStatus;
  stage: string | null;
  error: string | null;
  /** False once the audio was purged (retention), and always for a Plaud memo — the transcript stays. */
  audioAvailable: boolean;
  source: MemoSource;
  /** A memo type's key (#879), or null while unclassified. */
  type: string | null;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface MemoListResponse {
  memos: MemoInfo[];
  transcription: MemoTranscriptionState;
  limits: { maxBytes: number; maxMinutes: number };
}

/**
 * One track of a recording that arrived per speaker (#1415, docs/features/89 §
 * Separate tracks). `key` is the label used when no participant matches; the
 * object key is the server's, under the memo's own prefix.
 */
export interface MemoTrack {
  key: string;
  participantExternalId: string;
  audioKey: string;
}

/** One presigned PUT for a track, in `CreateMemoResponse.tracks` (#1415). */
export interface MemoTrackUpload {
  key: string;
  url: string;
  method: 'PUT';
  headers: Record<string, string>;
  expiresAt: string;
}

export interface CreateMemoResponse {
  memo: MemoInfo;
  upload: { url: string; method: 'PUT'; headers: Record<string, string>; expiresAt: string };
  /** One presigned PUT per track, in manifest order. Absent for the single-file path. */
  tracks?: MemoTrackUpload[];
}

export interface MemoResponse {
  memo: MemoInfo;
}

/** Why the code refused a proposal the analysis made — shown on the memo page. */
export type MemoDropReason = 'unknown-segment' | 'unknown-page' | 'too-short' | 'duplicate' | 'over-limit';

export interface MemoDropped {
  title: string;
  reason: MemoDropReason;
}

/** A kept proposal, and the merge request it became once published. */
export interface MemoProposal {
  action: 'create' | 'update';
  title: string;
  detail: string;
  documentId: string | null;
  documentTitle: string | null;
  segments: number[];
  mergeRequestId: string | null;
}

/**
 * Who one of a memo's speakers is (#880). `source` says how the name was
 * decided. `confirmed` is the uploader's choice on this memo; `remembered` is
 * their choice from an earlier memo in the same project; `metadata` is a track
 * manifest or a named roster; `auto` is a voice row above both
 * `SPEAKER_AUTO_*` lines. `null` means no rung resolved this label, and
 * `suggestedUserId` is the question — a guess from the label, a machine
 * candidate below a line, or what was said on the recording.
 */
export interface MemoSpeaker {
  label: string;
  userId: string | null;
  source: 'confirmed' | 'remembered' | 'metadata' | 'auto' | null;
  suggestedUserId: string | null;
}

/** The steps a memo moves through; a Plaud memo arrives with the first two behind it. */
export const MEMO_STEPS = ['upload', 'transcribe', 'analyse', 'publish'] as const;
export type MemoStep = (typeof MEMO_STEPS)[number];

/** What is happening to a memo right now (#876): the step, whether anything has picked it up, and since when. */
export interface MemoProgress {
  step: MemoStep;
  state: 'waiting' | 'running';
  since: string;
}

/**
 * Derived on read from the memo's status and its secretary run, never stored.
 * Null once the memo is done or failed: the status says the rest. A run that
 * has ended on a memo still `analysing` is waiting for the publisher, which
 * opens its merge requests.
 */
export function memoProgressFor(
  memo: { status: MemoStatus; updatedAt: string },
  run: { status: string; createdAt: string; startedAt: string | null; finishedAt: string | null } | null,
): MemoProgress | null {
  switch (memo.status) {
    case 'pending':
      return { step: 'upload', state: 'running', since: memo.updatedAt };
    case 'uploaded':
      return { step: 'transcribe', state: 'waiting', since: memo.updatedAt };
    case 'transcribing':
      return { step: 'transcribe', state: 'running', since: memo.updatedAt };
    case 'transcribed':
      return { step: 'analyse', state: 'waiting', since: memo.updatedAt };
    // Waiting for its owner, not for a machine: the page asks them instead of showing a step.
    case 'review':
      return null;
    case 'analysing':
      if (!run || run.status === 'pending') return { step: 'analyse', state: 'waiting', since: run?.createdAt ?? memo.updatedAt };
      if (run.status === 'running') return { step: 'analyse', state: 'running', since: run.startedAt ?? run.createdAt };
      return { step: 'publish', state: 'waiting', since: run.finishedAt ?? memo.updatedAt };
    default:
      return null;
  }
}

// PUT /v1/memos/:id/speakers
export interface MemoSpeakersResponse {
  speakers: MemoSpeaker[];
}

// PUT /v1/memos/:id/participants
export interface MemoParticipantsResponse {
  participants: MemoParticipant[];
}

/**
 * A person the recording says was in the room (#1413, docs/features/89 §
 * Participants). Detail only: a participant never grants access to the memo,
 * and `name` is a label the source made, not an identity.
 */
export interface MemoParticipant {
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
  external: boolean;
  /** How the person arrived; a provider name is not a value here. */
  source: 'manual' | 'metadata';
  /** Only when this person's audio arrived as its own track. */
  trackKey?: string | null;
}

/**
 * One machine answer about a label (#1416, docs/features/89 § Matches). The
 * exact rungs are `track` and `metadata`, whose `confidence`/`margin`/`model`
 * are null; `voice` rows are phase 3's. A re-run replaces the array it owns
 * and never writes `memos.speakers`, the uploader's own statement.
 */
export interface SpeakerMatch {
  label: string;
  userId: string;
  confidence: number | null;
  margin: number | null;
  model: string | null;
  evidence: 'track' | 'metadata' | 'voice';
  decidedAt: string;
}

export interface MemoDetailResponse {
  memo: MemoInfo;
  /** Null once the memo is done or failed. */
  progress: MemoProgress | null;
  /** One entry per speaker label in the transcript, in the order they first speak. */
  speakers: MemoSpeaker[];
  /** Who the recording says was in the room (#1413). `[]` when nobody was named; the list route omits it. */
  participants: MemoParticipant[];
  /**
   * The machine answers behind `speakers` (#1404 / 3.3), read from
   * `memos.speaker_matches` and filtered to the workspace's current members on
   * read. The evidence a chip shows: `auto` carries its `confidence`, a
   * below-threshold `voice` row is the number behind `suggestedUserId`, and an
   * exact `track`/`metadata` row has no score. A match naming someone who has
   * left is dropped here, exactly as `resolveSpeakers` drops it.
   */
  matches: SpeakerMatch[];
  /** The suggestion a memo in `review` is waiting on; null when triage did not run or suggested nothing. */
  triage: MemoTriage | null;
  transcript: MemoSegment[];
  summary: string | null;
  proposals: MemoProposal[];
  dropped: MemoDropped[];
}

// ---------------------------------------------------------------------------
// Plaud import (#864): a person's own Plaud sign-in, the source of memos built
// from Plaud's transcripts.
// ---------------------------------------------------------------------------

// GET /v1/plaud/link
export interface PlaudLinkResponse {
  /** False with `PLAUD_OAUTH_CLIENT_ID` unset or no encryption key: linking is not offered. */
  configured: boolean;
  linked: boolean;
  /** The Plaud account's name as Plaud reports it; shown to its owner only. */
  accountLabel: string | null;
  /** The sign-in lapsed (Plaud keeps it seven days without use): link again. */
  needsReconnect: boolean;
}

/**
 * Which recordings auto-import picks. Sparse: an absent key takes
 * `PLAUD_RULE_DEFAULTS`, and `since` defaults to the day the settings were
 * first saved, so linking never imports a backlog.
 */
export interface PlaudRules {
  /** Only recordings started on or after this day (`YYYY-MM-DD`). */
  since?: string;
  /** Only recordings at least this long. */
  minSeconds?: number;
  /** Only recordings whose Plaud name contains this, ignoring case. */
  nameIncludes?: string;
  /** Never recordings whose Plaud name contains this, ignoring case. */
  nameExcludes?: string;
  /** Only recordings from the device with this serial number. */
  serial?: string;
  /** `ask`: each picked recording waits for the person. `auto`: it is imported as soon as Plaud has transcribed it. */
  confirm?: PlaudConfirmMode;
}
export const PLAUD_CONFIRM_MODES = ['ask', 'auto'] as const;
export type PlaudConfirmMode = (typeof PLAUD_CONFIRM_MODES)[number];
export const PLAUD_RULE_DEFAULTS = { minSeconds: 120, confirm: 'ask' } as const satisfies PlaudRules;

/**
 * `waiting`: picked, but Plaud has not transcribed it (the person does that in
 * the Plaud app). `pending`: transcribed, waiting for the person. `confirmed`:
 * the person said yes ahead of the transcript. `skipped` is final: it is never
 * offered again. `failed` can be confirmed again.
 */
export const PLAUD_IMPORT_STATUSES = ['waiting', 'pending', 'confirmed', 'skipped', 'imported', 'failed'] as const;
export type PlaudImportStatus = (typeof PLAUD_IMPORT_STATUSES)[number];

// GET / PUT /v1/plaud/settings
export interface PlaudSettingsResponse {
  /** Where picked recordings go; null = auto-import is off in this workspace. */
  projectId: string | null;
  /** As saved: sparse. */
  rules: PlaudRules;
  /** What applies once the defaults are filled in. */
  effective: Required<Pick<PlaudRules, 'since' | 'minSeconds' | 'confirm'>>;
  /** The most auto mode imports for one person in a day on this server. */
  maxPerDay: number;
  /**
   * "Transcribe here": our own speech-to-text on a recording Plaud has not transcribed. Off when this server cannot
   * transcribe or the allowance is 0. `remainingSeconds` is what is left of the caller's 30-day allowance.
   */
  /** `speakers`: whether a transcript made here tells voices apart (#878). */
  transcribe: { enabled: boolean; limitSeconds: number; remainingSeconds: number; speakers: boolean };
}

export interface PlaudImportEntry {
  id: string;
  /** Plaud's name for the recording. */
  name: string;
  startAt: string | null;
  durationSeconds: number;
  status: PlaudImportStatus;
  /** The project chosen for this recording; null = the settings' project when it is imported. */
  projectId: string | null;
  /** The memo it became. */
  memoId: string | null;
  error: string | null;
  createdAt: string;
}

// GET /v1/plaud/imports, POST /v1/plaud/imports/confirm | skip
export interface PlaudImportsResponse {
  imports: PlaudImportEntry[];
}

// GET /v1/plaud/authorize
export interface PlaudAuthorizeResponse {
  url: string;
}
