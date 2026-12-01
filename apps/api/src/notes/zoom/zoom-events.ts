import type { NoteSegment } from '@knowledge/contracts';

/**
 * Zoom's event payloads and the VTT → `NoteSegment[]` parser (#1491,
 * docs/features/88 § Ingestion).
 *
 * The types are a projection, not Zoom's whole schema: every field is optional
 * and typed only as far as this route reads it, so a payload that carries less
 * than the documentation promises is refused where it cannot be used instead
 * of being cast into a shape it does not have. The route reads `event`,
 * `payload.plainToken`, `payload.download_token` (the recording download's
 * bearer, usually present and valid about an hour) and `payload.object` with
 * the fields below.
 *
 * The parser keeps only what a note stores: cue boundaries in seconds, the
 * `<v Name>` voice when the file carries one, and the spoken text. It drops
 * the `WEBVTT` header, cue settings after the timestamps, other VTT/timing
 * tags, and any cue whose text is empty — so a file that parses to nothing is
 * the caller's "accepted, waiting for 7.3" case, never an invented segment. It
 * never guesses a language: Zoom's VTT states none, and the note's `language`
 * stays absent.
 */

/** The two delivery headers Zoom signs with. Lower-case: Express normalises header names. */
export const ZOOM_WEBHOOK_HEADERS = {
  signature: 'x-zm-signature',
  timestamp: 'x-zm-request-timestamp',
} as const;

/** The handshake's event name — the one delivery answered 200 with a body. */
export const ZOOM_URL_VALIDATION = 'endpoint.url_validation';

/** The one recording event this route acts on; every other event is accepted and ignored. */
export const ZOOM_RECORDING_COMPLETED = 'recording.completed';

/** A payload as far as 7.2 reads it; Zoom may send more, and most fields are optional in practice. */
export interface ZoomWebhookEvent {
  event?: string;
  payload?: {
    /** The handshake's token to echo, encrypted under the app's Secret Token. */
    plainToken?: string;
    /** The bearer Zoom issues with a recording event; about an hour of life, and never stored. */
    download_token?: string;
    object?: ZoomRecordingObject;
  };
}

/**
 * The recording half of a `recording.completed` payload. `uuid` is the meeting
 * *instance* — the ingestion key — and is deliberately distinct from the
 * numeric `id`, which a recurring meeting shares across instances.
 */
export interface ZoomRecordingObject {
  uuid?: string;
  topic?: string;
  /** ISO 8601 with Zoom's zone, e.g. `2026-12-01T10:00:00Z`. */
  start_time?: string;
  host_id?: string;
  host_email?: string;
  /** The account's own participant record, when the recording belongs to it. Never an attendee roster. */
  participant?: {
    user_name?: string;
    email?: string;
  };
  recording_files?: ZoomRecordingFile[];
}

/** One file of the recording; only a `TRANSCRIPT` entry is fetched here, and only its URL is read. */
export interface ZoomRecordingFile {
  file_type?: string;
  download_url?: string;
}

/** `HH:MM:SS.mmm` or `MM:SS.mmm` on either side of the arrow; any cue settings that follow are ignored. */
const CUE = /^((?:\d{1,3}:)?\d{2}:\d{2})\.(\d{3})\s+-->\s+((?:\d{1,3}:)?\d{2}:\d{2})\.(\d{3})/;

/** A WebVTT clock in seconds. Accepts both the `MM:SS` and `HH:MM:SS` forms. */
function secondsOf(clock: string): number {
  const parts = clock.split(':').map(Number);
  const seconds = parts.pop() ?? 0;
  const minutes = parts.pop() ?? 0;
  const hours = parts.pop() ?? 0;
  return hours * 3600 + minutes * 60 + seconds;
}

/** Three decimals, because a cue is millisecond-precise and a float sum is not. */
const precise = (seconds: number): number => Math.round(seconds * 1000) / 1000;

/**
 * A WebVTT transcript as the note's segments: `{ i, start, end, text }`, in the
 * cue's own order, with `<v Name>` lifted into `speaker`.
 *
 * `i` is assigned from zero over the *kept* cues, so dropping an empty stretch
 * leaves a contiguous transcript rather than a hole a reader must skip. Text
 * is capped at the contract's 10 000 characters and a speaker at its 80 — the
 * same limits `NoteSegmentDto` enforces, applied here because this path
 * bypasses the HTTP body and a Zoom cue is never expected to reach them.
 */
export function parseZoomTranscript(vtt: string): NoteSegment[] {
  const lines = vtt.replace(/^\uFEFF/, '').split(/\r?\n/);
  const segments: NoteSegment[] = [];
  let at = 0;
  while (at < lines.length) {
    const timing = CUE.exec((lines[at] ?? '').trim());
    if (!timing) {
      at += 1;
      continue;
    }
    const start = secondsOf(timing[1]!) + Number(timing[2]) / 1000;
    const end = secondsOf(timing[3]!) + Number(timing[4]) / 1000;
    at += 1;
    const cue: string[] = [];
    while (at < lines.length && (lines[at] ?? '').trim() !== '') {
      cue.push((lines[at] ?? '').trim());
      at += 1;
    }
    const raw = cue.join(' ');
    if (!raw) continue;
    const voice = /<v(?:\.[^\s>]*)?\s+([^>]+)>/.exec(raw);
    const speaker = voice?.[1]?.trim().slice(0, 80) ?? '';
    // Every remaining tag is inline markup (`<c.foo>`, `</c>`, `<i>`), never speech.
    const text = raw.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, 10_000);
    if (!text) continue;
    segments.push({ i: segments.length, start: precise(start), end: precise(end), text, ...(speaker ? { speaker } : {}) });
  }
  return segments;
}
