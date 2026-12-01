/**
 * Zoom's event payloads (#1491, docs/features/88 § Ingestion).
 *
 * The types are a projection, not Zoom's whole schema: every field is optional
 * and typed only as far as this route reads it, so a payload that carries less
 * than the documentation promises is refused where it cannot be used instead
 * of being cast into a shape it does not have. The route reads `event`,
 * `payload.plainToken`, `payload.download_token` (the recording download's
 * bearer, usually present and valid about an hour) and `payload.object` with
 * the fields below.
 *
 * The VTT → segments reader this door applies lives in `../notes-vtt.ts`
 * (#1493): it is domain-free WebVTT, and Slack's `.vtt` needs exactly it.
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
