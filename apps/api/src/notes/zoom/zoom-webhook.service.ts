import { BadRequestException, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { NoteParticipant, NoteSegment, NoteUpload } from '@knowledge/contracts';
import type { Principal } from '../../auth/principal.js';
import { readCapped } from '../../common/read-capped.js';
import { safeFetch } from '../../common/safe-fetch.js';
import type { Env } from '../../config/env.js';
import { t } from '../../i18n/t.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import type { CreateNoteDto } from '../dto/notes.dto.js';
import { NoteSettingsService } from '../note-settings.service.js';
import { NoteExternalIdTakenException, NotesService } from '../notes.service.js';
import { parseVtt } from '../notes-vtt.js';
import { DOWNLOAD_TIMEOUT_MS, download } from './zoom.client.js';
import { ZoomOauthService } from './zoom-oauth.service.js';
import {
  ZOOM_RECORDING_COMPLETED,
  ZOOM_URL_VALIDATION,
  ZOOM_WEBHOOK_HEADERS,
  type ZoomRecordingFile,
  type ZoomRecordingObject,
  type ZoomWebhookEvent,
} from './zoom-events.js';

/**
 * The Zoom event door (#1491, docs/features/88 § Ingestion).
 *
 * Zoom's app-level subscription reaches `POST /v1/zoom/webhook` — outside
 * `/v1/notes`, so the doc's "the one notes route outside the bearer model"
 * stays literally true. The app's Secret Token (`ZOOM_EVENT_SECRET`) signs
 * every delivery; there is no session and no ingest key, because an internal
 * adapter cannot re-sign with a secret `note_ingest_keys` shows once and never
 * returns. The adapter therefore takes the path `NoteIngestController` step 5
 * takes: `ownerPrincipal(ownerId)` → `NotesService.create`, so there is still
 * exactly one ingestion path.
 *
 * **The trust order.** The signature is checked over the raw bytes first —
 * `v0=<hex>` over `v0:<x-zm-request-timestamp>:<body>`, HMAC-SHA256 under the
 * secret, constant-time, with a stamp more than 300 s from now refused. Every
 * failure of the credential is one 401 with one message, so a stranger learns
 * nothing about which half failed; an empty secret refuses every delivery,
 * including the handshake, and is the off switch. Only after a delivery
 * verifies is the body parsed and dispatched.
 *
 * **What a delivery means.** `endpoint.url_validation` answers the handshake
 * (`{ plainToken, encryptedToken }`) and stores nothing. `recording.completed`
 * finds the person by `payload.object.host_id` → a `credentials` row
 * (`provider: 'zoom'`, `method: 'oauth'`, matching `accountId`), and turns the
 * recording into **one** note: `externalId` is the meeting instance's `uuid`
 * (a recurring meeting's second instance is a second note), the title is the
 * topic cut to the contract's 300 characters, `occurredAt` is `start_time`,
 * and the participant list carries the host only — Zoom names no attendee
 * roster in this event, and the full list is the paid report endpoint.
 * A `TRANSCRIPT` file is parsed into the note's segments; a recording with no
 * transcript is fetched as its `M4A` and reserved through the same `audio`
 * create a person's upload uses — bounded by `MEMO_MAX_BYTES`, PUT to the
 * presigned URL, finalized — so `NotesProcessor` transcribes it exactly as it
 * does an upload.
 *
 * **Accepted and left alone (202 with nothing).** A host nobody here
 * connected, a grant holder whose account is disabled or whose notes switch is
 * off, a recording with neither a transcript nor an `M4A`, a file over the cap,
 * a download Zoom refuses, and a transcript that will not download or parses to
 * no cues. None of these can become a note by Zoom retrying, so a 4XX would
 * only make Zoom retry a delivery that can never succeed; and a half-created
 * draft is worse than an accepted delivery nobody acted on.
 *
 * **Idempotency and the audit.** The shipped `(ownerId, source, externalId)`
 * unique key is the whole mechanism: the owner-scoped read runs before any
 * download, so a second delivery answers the first note's id with
 * `created: false`, fetches no file, writes no row and claims no audit. A first
 * transcript delivery claims exactly one audit (`claimIngestAudit`), because
 * nothing else would ever read a note nobody claimed; an audio note claims
 * none here — its transcription settle is what calls `claimAudit`, and a second
 * claim could hand the auditor a note with no transcript. Nothing secret is
 * stored or logged: the download bearer lives in memory for one fetch, and no
 * token, download URL, file password or signature reaches the note, a job
 * payload, a response or a log line.
 */
@Injectable()
export class ZoomWebhookService {
  private readonly logger = new Logger(ZoomWebhookService.name);
  private readonly secret: string;

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly prisma: PrismaService,
    private readonly notes: NotesService,
    private readonly settings: NoteSettingsService,
    private readonly oauth: ZoomOauthService,
  ) {
    this.secret = config.get('ZOOM_EVENT_SECRET', { infer: true }).trim();
  }

  /**
   * One delivery: verify, dispatch, answer. Statuses are explicit because the
   * handshake is the one 200 this route gives and every event is a 202 — a
   * refusal is an exception (the repo's one 401 message), never a body.
   */
  async receive(headers: Record<string, string | undefined>, raw: Buffer): Promise<ZoomWebhookReceipt> {
    this.verify(headers, raw);
    const event = this.parse(raw);
    if (event.event === ZOOM_URL_VALIDATION) {
      const plainToken = this.plainTokenOf(event);
      return { status: 200, body: { plainToken, encryptedToken: this.hmac(plainToken) } };
    }
    if (event.event !== ZOOM_RECORDING_COMPLETED) return { status: 202, body: {} };
    return { status: 202, body: await this.recording(event) };
  }

  // --- the credential ---

  /**
   * The one refusal this route has. An empty secret, a missing signature or
   * stamp, an unparseable or stale stamp and a wrong signature all answer the
   * same 401: a delivery that fails here learns which secret to keep guessing
   * only by trying it.
   */
  private verify(headers: Record<string, string | undefined>, raw: Buffer): void {
    const signature = headers[ZOOM_WEBHOOK_HEADERS.signature]?.trim() ?? '';
    const stamp = headers[ZOOM_WEBHOOK_HEADERS.timestamp]?.trim() ?? '';
    if (!this.secret || !signature || !stamp) throw this.unauthorized();
    const at = Number(stamp);
    if (!Number.isFinite(at) || Math.abs(Date.now() / 1000 - at) > STAMP_TOLERANCE_SECONDS) throw this.unauthorized();
    if (!sameSignature(this.sign(stamp, raw), signature)) throw this.unauthorized();
  }

  /**
   * `v0=<hex>` over `v0:<stamp>:<body>`, hashed from the raw bytes — the bytes
   * signed and the bytes sent are the same, which is why re-serialising a
   * parsed body can never pass.
   */
  private sign(stamp: string, raw: Buffer): string {
    return `v0=${createHmac('sha256', this.secret).update(`v0:${stamp}:`).update(raw).digest('hex')}`;
  }

  /** The same secret, over the token alone, for the one handshake answer. */
  private hmac(value: string): string {
    return createHmac('sha256', this.secret).update(value).digest('hex');
  }

  private unauthorized(): UnauthorizedException {
    return new UnauthorizedException(t('error.note.ingestUnauthorized'));
  }

  /** A verified delivery Zoom promises is JSON; anything else is a broken caller, not a broken event. */
  private parse(raw: Buffer): ZoomWebhookEvent {
    let body: unknown;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new BadRequestException();
    }
    if (!body || typeof body !== 'object' || typeof (body as ZoomWebhookEvent).event !== 'string') throw new BadRequestException();
    return body as ZoomWebhookEvent;
  }

  private plainTokenOf(event: ZoomWebhookEvent): string {
    const token = event.payload?.plainToken;
    if (typeof token !== 'string' || !token) throw new BadRequestException();
    return token;
  }

  // --- the recording ---

  /**
   * One `recording.completed` delivery. Every path that cannot become a note
   * returns the accepted-and-empty answer with a reason in the log — never a
   * status Zoom would retry and never an error a person could act on.
   */
  private async recording(event: ZoomWebhookEvent): Promise<ZoomWebhookAnswer> {
    const object = event.payload?.object;
    if (!object) return this.accepted('the delivery carries no recording');
    const externalId = typeof object.uuid === 'string' ? object.uuid.trim() : '';
    const hostId = typeof object.host_id === 'string' ? object.host_id.trim() : '';
    if (!externalId || !hostId) return this.accepted('the recording names no instance uuid or host');

    const ownerId = await this.ownerOf(hostId);
    if (!ownerId) return this.accepted('the host is not a connected Zoom account');

    let principal: Principal;
    try {
      principal = await this.notes.ownerPrincipal(ownerId);
    } catch {
      // The grant holder's account was disabled or deleted: `principalFor`
      // refuses them, and no retry can change that.
      return this.accepted('the grant holder is not an available account');
    }
    if (!(await this.settings.availableFor(principal))) return this.accepted('the grant holder has notes switched off');

    const transcriptFile = this.fileOf(object, 'TRANSCRIPT');
    if (!transcriptFile) return this.audio(event, object, externalId, principal, ownerId);

    const vtt = await this.transcript(transcriptFile.download_url!, event.payload?.download_token, ownerId);
    if (vtt === null) return this.accepted('the transcript could not be downloaded');
    const parsed = parseVtt(vtt);
    if (!parsed.length) return this.accepted('the transcript holds no cues');
    const transcript = parsed.slice(0, SEGMENTS_MAX);
    if (parsed.length > transcript.length) this.logger.warn(`zoom transcript over ${SEGMENTS_MAX} cues: keeping the first ${SEGMENTS_MAX}`);

    const { noteId, created } = await this.createOrReplay(principal, this.noteFor(object, externalId, transcript), externalId);
    // A note nobody claimed is never audited (phase 3's auditor is the point of
    // a note); a replay claims nothing, and a failed enqueue leaves the queued
    // row for the outbox relay rather than being swallowed.
    if (created) await this.notes.claimIngestAudit(noteId);
    return { noteId, created };
  }

  /**
   * A recording with no transcript still becomes a note (#1492): the `M4A` is
   * fetched and run through the **same** `audio` create a person's upload uses —
   * the row is reserved, the bytes are PUT to the presigned URL, and
   * `finalizeAudio` re-reads the size, moves the note to `transcribing` and
   * queues its one `transcribe` job, so `NotesProcessor` transcribes it exactly
   * as it does an upload. Nothing here claims an audit: the transcription
   * settle does.
   *
   * **A replay fetches nothing.** The owner-scoped `(source, externalId)` read
   * runs before the download and answers an existing note's id whether the
   * transcript path or this one wrote it, so a delivery repeated after a failure
   * does not download the file twice. The create's own conflict is still caught
   * inside `createOrReplay` — the pre-read can race — and there the id is the
   * answer and the bytes are discarded.
   *
   * **A refusal writes no row.** Over the cap, an empty body, a 401 that
   * survives the refresh and an unreachable Zoom are the accepted-and-empty
   * answer with one warning: `create` has no source-less refusal to give, and a
   * `failed` row invented outside it would be a note nobody asked for.
   */
  private async audio(
    event: ZoomWebhookEvent,
    object: ZoomRecordingObject,
    externalId: string,
    principal: Principal,
    ownerId: string,
  ): Promise<ZoomWebhookAnswer> {
    const existing = await this.notes.findByExternalId(principal, 'zoom', externalId);
    if (existing) return { noteId: existing, created: false };

    const file = this.fileOf(object, 'M4A');
    if (!file) return this.accepted('the recording carries neither a transcript nor an M4A');

    const maxBytes = this.config.get('MEMO_MAX_BYTES', { infer: true });
    const issued = event.payload?.download_token?.trim() ?? '';
    const stored = issued ? null : await this.oauth.tokenFor(ownerId);
    const bearer = issued || stored;
    if (!bearer) return this.accepted('the Zoom grant holds no usable access token');

    let answer = await download(file.download_url!, bearer, maxBytes);
    // One refresh, the shape the transcript path takes: a refused stored token
    // is handed back as `rejected` (7.1's single-flight refresh), and a second
    // 401 is the accepted-nothing answer. An issued `download_token` has no
    // stored token to hand back, so it is never refreshed.
    if (answer.status === 401 && stored) {
      const refreshed = await this.oauth.tokenFor(ownerId, stored);
      if (refreshed) answer = await download(file.download_url!, refreshed, maxBytes);
    }
    if (answer.overCap) return this.accepted(`the recording is larger than MEMO_MAX_BYTES (${maxBytes} bytes)`);
    if (!answer.bytes) {
      return this.accepted(answer.status === 401 ? 'Zoom refused the recording download token' : 'the recording could not be downloaded');
    }

    // The size handed to the create is the one the buffer just measured, never a
    // claim: `uploadFor` signs it into the presigned PUT, so a buffer of another
    // length would be refused by the store.
    const reserved = await this.createOrReplay(principal, this.audioFor(object, externalId, answer.bytes.byteLength), externalId);
    // A replay answers an earlier note's id and the bytes are discarded: the
    // create reserves an upload only when it won the unique key.
    if (!reserved.created || !reserved.upload) return { noteId: reserved.noteId, created: reserved.created };

    try {
      // Plain `fetch`, never `safeFetch`: the presigned URL is this
      // deployment's own storage capability, and in dev it points at a private
      // MinIO — `safeFetch` refuses private addresses by design, which would
      // turn every local delivery into a silent 202. The headers are the
      // reservation's, verbatim: the type and the length are already signed.
      // The cast is only the buffer parameter: `readCapped` allocates a plain
      // `Uint8Array`, and Node's `BodyInit` spells that as `Uint8Array<ArrayBuffer>`.
      const put = await fetch(reserved.upload.url, {
        method: reserved.upload.method,
        headers: reserved.upload.headers,
        body: answer.bytes as Uint8Array<ArrayBuffer>,
      });
      if (!put.ok) throw new Error('the upload was refused');
      await put.body?.cancel().catch(() => undefined);
      await this.notes.finalizeAudio(principal, reserved.noteId);
      return { noteId: reserved.noteId, created: true };
    } catch {
      // The row is already written and its key is set: a person can finish the
      // upload through the shipped `POST /v1/notes/:id/audio` and
      // `/:id/audio/finalize`, and a 5XX here would only buy a Zoom retry that
      // the replay branch answers without re-uploading.
      this.logger.warn('zoom recording: the audio was reserved but not finalized — the note stays a draft and the audio routes can finish it');
      return { noteId: reserved.noteId, created: true };
    }
  }

  /** The first recording file of one `file_type` Zoom gave a download URL for, or null. */
  private fileOf(object: ZoomRecordingObject, fileType: string): ZoomRecordingFile | null {
    return (
      (object.recording_files ?? []).find(
        (candidate) => candidate?.file_type === fileType && typeof candidate.download_url === 'string' && candidate.download_url,
      ) ?? null
    );
  }

  /** The person whose Zoom account completed the recording: one sealed `credentials` row, matched on Zoom's user id. */
  private async ownerOf(hostId: string): Promise<string | null> {
    const grant = await this.prisma.credential.findFirst({
      where: { provider: 'zoom', method: 'oauth', accountId: hostId },
      orderBy: { createdAt: 'asc' },
      select: { userId: true },
    });
    return grant?.userId ?? null;
  }

  /**
   * The fields both kinds of recording write — the topic (trimmed, cut to the
   * contract's 300) as the title, the instance UUID as the ingestion key, the
   * start time, and the host as the one participant. One builder, so a
   * transcript note and an audio note cannot disagree about who the recording
   * was or when it happened.
   */
  private noteFields(
    object: ZoomRecordingObject,
    externalId: string,
  ): Pick<CreateNoteDto, 'title' | 'source' | 'externalId' | 'occurredAt' | 'participants'> {
    const title = (object.topic ?? '').trim().slice(0, TITLE_MAX) || ZOOM_FALLBACK_TITLE;
    // Zoom's event names the host and, when the account recorded itself, its own
    // participant record; a full attendee roster is the paid report endpoint.
    const name = (object.participant?.user_name ?? object.host_email ?? '').trim().slice(0, PARTICIPANT_NAME_MAX);
    const participants: NoteParticipant[] = name ? [{ name }] : [];
    return {
      title,
      source: 'zoom',
      externalId,
      ...(object.start_time ? { occurredAt: object.start_time } : {}),
      ...(participants.length ? { participants } : {}),
    };
  }

  /** The transcript path's body: the shared fields and the parsed cues, nothing that reserves a recording. */
  private noteFor(object: ZoomRecordingObject, externalId: string, transcript: NoteSegment[]): CreateNoteDto {
    return { ...this.noteFields(object, externalId), transcript };
  }

  /**
   * The audio path's body: the shared fields and the reservation. No
   * `durationSeconds` — nobody here knows the length, and the processor's own
   * probe is what enforces `MEMO_MAX_MINUTES` — and `noteExtensionFor` picks
   * `.m4a` from the name, so the stored type is the format's own.
   */
  private audioFor(object: ZoomRecordingObject, externalId: string, sizeBytes: number): CreateNoteDto {
    return {
      ...this.noteFields(object, externalId),
      audio: { filename: 'recording.m4a', contentType: 'audio/mp4', sizeBytes },
    };
  }

  /**
   * The VTT behind a `TRANSCRIPT` file: `payload.download_token` when Zoom
   * sent one (it is issued for this job and valid about an hour), else the
   * grant's own access token. A refused stored token is handed back to
   * `tokenFor` as `rejected`, which is 7.1's single-flight refresh — one
   * retry, never a refresh loop. Null means "no usable transcript"; the URL
   * and the bearer never leave this method.
   */
  private async transcript(url: string, downloadToken: string | undefined, ownerId: string): Promise<string | null> {
    const issued = downloadToken?.trim() ?? '';
    const stored = issued ? null : await this.oauth.tokenFor(ownerId);
    const bearer = issued || stored;
    if (!bearer) return null;
    let answer = await this.read(url, bearer);
    if (answer.status === 401 && stored) {
      const refreshed = await this.oauth.tokenFor(ownerId, stored);
      if (refreshed) answer = await this.read(url, refreshed);
    }
    return answer.status === 200 ? answer.text : null;
  }

  /**
   * One bounded fetch. `safeFetch` is the repo's only route to a URL from
   * outside (the download URL comes from the delivery, not from us), and
   * `readCapped` stops a body at `FETCH_MAX_BYTES` — a transcript is text, and
   * a host that streams forever must not become memory. The status is kept so
   * the caller can tell a refused token (401) from an outage.
   */
  private async read(url: string, bearer: string): Promise<{ status: number; text: string | null }> {
    try {
      const res = await safeFetch(url, {
        headers: { authorization: `Bearer ${bearer}`, accept: 'text/vtt, text/plain;q=0.9, */*;q=0.1' },
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return { status: res.status, text: null };
      }
      const { bytes, whole } = await readCapped(res, this.config.get('FETCH_MAX_BYTES', { infer: true }));
      if (!whole) {
        this.logger.warn('zoom transcript is larger than FETCH_MAX_BYTES: not read');
        return { status: res.status, text: null };
      }
      return { status: res.status, text: Buffer.from(bytes).toString('utf8') };
    } catch {
      // An unreachable or refused download is a 202-nothing case, not a crash:
      // Zoom cannot fix it by retrying, and the grant's next recording retries
      // the API anyway.
      return { status: 0, text: null };
    }
  }

  // --- the write ---

  /**
   * The first delivery's create and the replay's answer, exactly as
   * `NoteIngestController.createOrReplay` does it: the create's own conflict
   * class is caught (never a pre-read that races the insert), and the read
   * that follows is owner-scoped, so a row that vanished between the conflict
   * and the read rethrows the conflict instead of inventing an id. The create's
   * own answer is handed back, upload included — the audio path needs it, the
   * transcript path ignores it — and a replay carries none, because the row it
   * answers already has, or will never have, its own.
   */
  private async createOrReplay(
    principal: Principal,
    dto: CreateNoteDto,
    externalId: string,
  ): Promise<{ noteId: string; created: boolean; upload?: NoteUpload }> {
    try {
      const { note, upload } = await this.notes.create(principal, dto);
      return { noteId: note.noteId, created: true, ...(upload ? { upload } : {}) };
    } catch (error) {
      if (!(error instanceof NoteExternalIdTakenException)) throw error;
      const existing = await this.notes.findByExternalId(principal, 'zoom', externalId);
      if (!existing) throw error;
      return { noteId: existing, created: false };
    }
  }

  /** 202 with nothing, and one log line that names the reason — never a payload value, never a credential. */
  private accepted(reason: string): ZoomWebhookAnswer {
    this.logger.warn(`zoom delivery accepted and left alone: ${reason}`);
    return {};
  }
}

/**
 * One verb of Zoom's answer. The handshake carries the token pair; a recording
 * carries the note it wrote (or replayed). An accepted delivery with nothing
 * to do is `{}`, which is why every field is optional.
 */
export interface ZoomWebhookAnswer {
  plainToken?: string;
  encryptedToken?: string;
  noteId?: string;
  created?: boolean;
}

/** The status the route must answer and the body it carries — the handshake is the only 200. */
export interface ZoomWebhookReceipt {
  status: number;
  body: ZoomWebhookAnswer;
}

/** Zoom's stamp is signed into the string, so a replay is bounded by five minutes on each side. */
const STAMP_TOLERANCE_SECONDS = 300;
/** `CreateNoteDto`'s limits, applied here because this path writes no HTTP body through the DTO. */
const TITLE_MAX = 300;
const SEGMENTS_MAX = 2_000;
const PARTICIPANT_NAME_MAX = 200;
/** A recording whose topic Zoom omitted still needs a title; a person can rename it. */
const ZOOM_FALLBACK_TITLE = 'Zoom recording';

/**
 * Constant-time, and length first: `timingSafeEqual` throws on buffers of
 * different length, and a length mismatch is not a secret worth timing.
 */
function sameSignature(expected: string, given: string): boolean {
  const left = Buffer.from(expected);
  const right = Buffer.from(given);
  return left.length === right.length && timingSafeEqual(left, right);
}
