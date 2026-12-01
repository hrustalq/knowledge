import { BadRequestException, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Principal } from '../../auth/principal.js';
import type { Env } from '../../config/env.js';
import { t } from '../../i18n/t.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import type { CreateNoteDto } from '../dto/notes.dto.js';
import { NoteSettingsService } from '../note-settings.service.js';
import { NoteExternalIdTakenException, NotesService } from '../notes.service.js';
import { parseVtt } from '../notes-vtt.js';
import { download, fileInfo } from './slack.client.js';
import { SlackOauthService } from './slack-oauth.service.js';
import { splitTranscript, transcriptKindOf } from './slack-transcript.js';

/**
 * The Slack event door (#1493, docs/features/88 § Ingestion).
 *
 * One route, `POST /v1/slack/events`, serves both of Slack's callers: the
 * Events API's JSON (`file_shared`) and the `/note` slash command's
 * `application/x-www-form-urlencoded` body. The body is discriminated on
 * `command` first, then `type`; the signature is checked over `req.rawBody`
 * either way, because `@nestjs/platform-express` installs the same raw-body
 * hook on the json and the urlencoded parser.
 *
 * **The trust order.** `X-Slack-Signature: v0=<hex>` over
 * `v0:<X-Slack-Request-Timestamp>:<raw body>`, HMAC-SHA256 under
 * `SLACK_SIGNING_SECRET`, constant-time, with a stamp more than 300 s from now
 * refused. Every failure of the credential — an empty secret, a missing header,
 * an unparseable or stale stamp, a wrong signature — is one 401 with one
 * message, so a stranger learns nothing about which half failed. An empty secret
 * refuses every delivery, the `url_verification` challenge included, and is the
 * off switch. Only after a delivery verifies is the body read.
 *
 * **What a delivery means.** `url_verification` echoes `{ challenge }` and
 * stores nothing. `file_shared` finds the person by `team_id` + `user_id`
 * against their sealed Slack `credentials` row and turns one shared transcript
 * into **one** note: `externalId` is the file's id, so Slack's retry and a
 * re-share answer the first note, and `source: 'slack'`. A `.vtt` goes through
 * `parseVtt`; a `.txt`/`.md` splits into segments without timings. `/note`
 * answers within Slack's three seconds and creates the note after the
 * acknowledgement, which is why its create is not awaited: a transcript that
 * lands is the answer, and one that fails is one logged line — Slack's retry is
 * answered 200 without re-running either. A command has no source record, so
 * `externalId` is null (Postgres treats NULLs as distinct, so two identical
 * commands are two notes) and only `X-Slack-Retry-Num` keeps a retry from
 * writing a second.
 *
 * **Accepted and left alone (200 with nothing).** A sender nobody here
 * connected, a grant holder whose account is disabled or whose notes switch is
 * off, a file Slack will not describe or serve, a body over `FETCH_MAX_BYTES`,
 * a transcript that parses to nothing, and a file that is not a transcript at
 * all (`mp4`, `pdf`, an image) — Slack retries a failure, and none of these can
 * become a note by retrying. A command's text over 3 000 characters is the one
 * refusal answered in words: Slack caps a slash command there, so the reply says
 * so and nothing is written, rather than truncating a transcript.
 *
 * **Nothing from Slack is stored or logged.** No token, no
 * `url_private_download`, no `permalink`, no file id beyond the note's own
 * `externalId`, and no ciphertext: the download bearer lives in memory for one
 * fetch.
 */
@Injectable()
export class SlackEventsService {
  private readonly logger = new Logger(SlackEventsService.name);
  private readonly secret: string;

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly prisma: PrismaService,
    private readonly notes: NotesService,
    private readonly settings: NoteSettingsService,
    private readonly oauth: SlackOauthService,
  ) {
    this.secret = config.get('SLACK_SIGNING_SECRET', { infer: true }).trim();
  }

  /**
   * One delivery: verify, dispatch, answer. A refusal of the credential is the
   * one exception; everything else is a status and an optional body, because
   * Slack needs an empty 200 for an acknowledged command and `{ challenge }`
   * for the handshake.
   */
  async receive(headers: Record<string, string | undefined>, raw: Buffer, body: unknown): Promise<SlackEventReceipt> {
    this.verify(headers, raw);
    const envelope = this.parse(body);
    if (envelope.type === SLACK_URL_VERIFICATION) return { status: 200, body: { challenge: this.challengeOf(envelope) } };
    // Slack retries a delivery it did not see answered in time; the first copy
    // owns the work, so the retry is acknowledged and nothing runs again.
    if (headers[SLACK_EVENT_HEADERS.retry] !== undefined) return this.ignored('a retry of a delivery already answered');
    // A slash command carries `command`; every Events API body carries `type`.
    if (typeof envelope.command === 'string') return this.command(envelope);
    if (envelope.type === SLACK_EVENT_CALLBACK) return this.event(envelope);
    return this.ignored('a delivery this door does not act on');
  }

  // --- the credential ---

  /**
   * The one refusal this route has. An empty secret, a missing signature or
   * stamp, an unparseable or stale stamp and a wrong signature all answer the
   * same 401: a delivery that fails here learns which secret to keep guessing
   * only by trying it.
   */
  private verify(headers: Record<string, string | undefined>, raw: Buffer): void {
    const signature = headers[SLACK_EVENT_HEADERS.signature]?.trim() ?? '';
    const stamp = headers[SLACK_EVENT_HEADERS.timestamp]?.trim() ?? '';
    if (!this.secret || !signature || !stamp) throw this.unauthorized();
    const at = Number(stamp);
    if (!Number.isFinite(at) || Math.abs(Date.now() / 1000 - at) > STAMP_TOLERANCE_SECONDS) throw this.unauthorized();
    if (!sameSignature(this.sign(stamp, raw), signature)) throw this.unauthorized();
  }

  /**
   * `v0=<hex>` over `v0:<stamp>:<body>`, hashed from the raw bytes — the bytes
   * signed and the bytes sent are the same, which is why re-serialising a
   * parsed body can never pass, and why the urlencoded command is signed too.
   */
  private sign(stamp: string, raw: Buffer): string {
    return `v0=${createHmac('sha256', this.secret).update(`v0:${stamp}:`).update(raw).digest('hex')}`;
  }

  private unauthorized(): UnauthorizedException {
    return new UnauthorizedException(t('error.note.ingestUnauthorized'));
  }

  /** A verified delivery Slack promises is JSON or a form; anything else is a broken caller, not a broken event. */
  private parse(body: unknown): SlackEnvelope {
    if (!body || typeof body !== 'object') throw new BadRequestException();
    const envelope = body as SlackEnvelope;
    if (typeof envelope.command !== 'string' && typeof envelope.type !== 'string') throw new BadRequestException();
    return envelope;
  }

  private challengeOf(envelope: SlackEnvelope): string {
    const challenge = envelope.challenge;
    if (typeof challenge !== 'string' || !challenge) throw new BadRequestException();
    return challenge;
  }

  // --- the file surface ---

  /**
   * One `file_shared` delivery. Every path that cannot become a note returns the
   * accepted-and-empty answer with a reason in the log — never a status Slack
   * would retry and never an error a person could act on.
   */
  private async event(envelope: SlackEnvelope): Promise<SlackEventReceipt> {
    const event = envelope.event;
    if (!event || event.type !== SLACK_FILE_SHARED) return this.ignored('an event this door does not act on');
    const fileId = (event.file_id ?? event.file?.id ?? '').trim();
    const team = (envelope.team_id ?? event.team_id ?? '').trim();
    const user = event.user_id?.trim() ?? '';
    if (!fileId || !team || !user) return this.ignored('the share names no file, team or person');

    const who = await this.identityOf(team, user);
    if ('reason' in who) return this.ignored(who.reason);
    const { ownerId, principal } = who;
    // A replay is answered before any HTTP: a delivery repeated after a success
    // must not fetch the file — or its metadata — a second time.
    const existing = await this.notes.findByExternalId(principal, 'slack', fileId);
    if (existing) return { status: 200, body: { noteId: existing, created: false } };

    const answer = await this.file(fileId, ownerId);
    const info = answer?.file;
    const name = info?.name?.trim() ?? '';
    if (!info || !name) return this.ignored('the file could not be read from Slack');
    const kind = transcriptKindOf(info.filetype, name);
    if (!kind) return this.ignored('the shared file is not a transcript (vtt, txt or md)');
    const url = info.url_private_download?.trim() ?? '';
    if (!url) return this.ignored('Slack gave the file no download URL');

    const bytes = await this.bytes(url, ownerId);
    if (!bytes) return this.ignored('the file could not be downloaded');
    const parsed = kind === 'vtt' ? parseVtt(Buffer.from(bytes).toString('utf8')) : splitTranscript(Buffer.from(bytes).toString('utf8'));
    if (!parsed.length) return this.ignored('the transcript holds no text');
    const transcript = parsed.slice(0, SEGMENTS_MAX);
    if (parsed.length > transcript.length) this.logger.warn(`slack transcript over ${SEGMENTS_MAX} segments: keeping the first ${SEGMENTS_MAX}`);

    const occurredAt = occurredAtOf(info.timestamp);
    const dto: CreateNoteDto = {
      title: titleOf(name),
      source: 'slack',
      externalId: fileId,
      ...(occurredAt ? { occurredAt } : {}),
      transcript,
    };
    const { noteId, created } = await this.createOrReplay(principal, dto, fileId);
    // A transcript note starts `ready` and nothing else would ever read it; a
    // replay claims nothing, and the claim's `.catch` is the outbox's problem,
    // not this delivery's answer.
    if (created) await this.notes.claimIngestAudit(noteId);
    return { status: 200, body: { noteId, created } };
  }

  /** `files.info` with the grant's token; null for a refusal, a missing file or an unreachable Slack. */
  private async file(fileId: string, ownerId: string) {
    const token = await this.oauth.tokenFor(ownerId);
    return token ? fileInfo(token, fileId) : null;
  }

  /**
   * The private download URL's bytes. A refused token is handed back to
   * `tokenFor(ownerId, refused)` once — the grant's single refresh — and a
   * second 401 is the accepted-nothing answer. The cap is `FETCH_MAX_BYTES`: a
   * transcript is text, and the bearer lives in this call only.
   */
  private async bytes(url: string, ownerId: string): Promise<Uint8Array | null> {
    const maxBytes = this.config.get('FETCH_MAX_BYTES', { infer: true });
    const stored = await this.oauth.tokenFor(ownerId);
    if (!stored) return null;
    let answer = await download(url, stored, maxBytes);
    if (answer.status === 401) {
      const refreshed = await this.oauth.tokenFor(ownerId, stored);
      if (refreshed) answer = await download(url, refreshed, maxBytes);
    }
    if (answer.overCap) {
      this.logger.warn('slack transcript is larger than FETCH_MAX_BYTES: not read');
      return null;
    }
    return answer.bytes;
  }

  // --- the command surface ---

  /**
   * One `/note` command. Slack allows three seconds for the answer, so the
   * order is verify (already done) → parse → check the text → answer, and the
   * create runs afterwards in an unawaited call whose rejection is logged: the
   * note either lands or leaves one line, and Slack's retry is answered without
   * re-running either. A text over the cap is refused in the reply and writes
   * nothing — the repo has no note-level transcript-length key, so the shared
   * validation message carries the limit.
   */
  private command(envelope: SlackEnvelope): SlackEventReceipt {
    const text = (envelope.text ?? '').replace(/\r\n?/g, '\n');
    if (text.trim().length > COMMAND_TEXT_MAX) {
      return {
        status: 200,
        body: { response_type: 'ephemeral', text: t('validation.maxLength', { property: 'transcript', n: COMMAND_TEXT_MAX }) },
      };
    }
    const transcript = splitTranscript(text);
    const team = (envelope.team_id ?? '').trim();
    const user = envelope.user_id?.trim() ?? '';
    if (!transcript.length) return this.ignored('a /note command carries no text');
    if (!team || !user) return this.ignored('the command names no team or person');

    const dto: CreateNoteDto = {
      title: firstLineOf(text) || SLACK_FALLBACK_TITLE,
      source: 'slack',
      transcript: transcript.slice(0, SEGMENTS_MAX),
    };
    // Not awaited: the acknowledgement is Slack's three-second budget, and the
    // `.catch` is what keeps a failed create from floating.
    this.write(team, user, dto).catch((error: unknown) =>
      this.logger.error(`slack /note: the note was not created (${error instanceof Error ? error.name : 'unknown'})`),
    );
    return { status: 200, body: null };
  }

  /** The command's create, after the answer: the sharer's principal, then the one shared ingestion path. */
  private async write(team: string, user: string, dto: CreateNoteDto): Promise<void> {
    const who = await this.identityOf(team, user);
    if ('reason' in who) return this.leftAlone(who.reason);
    const { note } = await this.notes.create(who.principal, dto);
    await this.notes.claimIngestAudit(note.noteId);
  }

  // --- the person and the write ---

  /**
   * The sharer as a principal, or the reason no note can come from them. The
   * account is Slack's `team:user` pair against one sealed `credentials` row;
   * a disabled account, a row with no owner and a switched-off owner all stop
   * here, and each is the accepted-nothing answer because none of them can
   * succeed by Slack retrying.
   */
  private async identityOf(team: string, user: string): Promise<{ ownerId: string; principal: Principal } | { reason: string }> {
    const grant = await this.prisma.credential.findFirst({
      where: { provider: 'slack', method: 'oauth', accountId: `${team}:${user}` },
      orderBy: { createdAt: 'asc' },
      select: { userId: true },
    });
    const ownerId = grant?.userId ?? '';
    if (!ownerId) return { reason: 'the sender is not a connected Slack account' };
    let principal: Principal;
    try {
      principal = await this.notes.ownerPrincipal(ownerId);
    } catch {
      // The grant holder's account was disabled or deleted: `principalFor`
      // refuses them, and no retry can change that.
      return { reason: 'the grant holder is not an available account' };
    }
    if (!(await this.settings.availableFor(principal))) return { reason: 'the grant holder has notes switched off' };
    return { ownerId, principal };
  }

  /**
   * The first delivery's create and the replay's answer, exactly as
   * `ZoomWebhookService.createOrReplay` does it: the create's own conflict
   * class is caught (never a pre-read that races the insert), and the read that
   * follows is owner-scoped, so a row that vanished between the conflict and
   * the read rethrows the conflict instead of inventing an id.
   */
  private async createOrReplay(principal: Principal, dto: CreateNoteDto, externalId: string): Promise<{ noteId: string; created: boolean }> {
    try {
      const { note } = await this.notes.create(principal, dto);
      return { noteId: note.noteId, created: true };
    } catch (error) {
      if (!(error instanceof NoteExternalIdTakenException)) throw error;
      const existing = await this.notes.findByExternalId(principal, 'slack', externalId);
      if (!existing) throw error;
      return { noteId: existing, created: false };
    }
  }

  /** 200 with nothing, and one log line that names the reason — never a payload value, never a credential. */
  private ignored(reason: string): SlackEventReceipt {
    this.leftAlone(reason);
    return { status: 200, body: null };
  }

  /** The same one line, for work that runs after the answer has already been written. */
  private leftAlone(reason: string): void {
    this.logger.warn(`slack delivery accepted and left alone: ${reason}`);
  }
}

/** A delivery as this door reads it: the Events API's JSON and a slash command's form, in one shape. */
export interface SlackEnvelope {
  /** `url_verification` or `event_callback` for an Events API delivery. */
  type?: string;
  challenge?: string;
  team_id?: string;
  /** A slash command's name, `/note` for the one this door acts on. */
  command?: string;
  /** A slash command's text: the transcript. */
  text?: string;
  user_id?: string;
  event?: {
    type?: string;
    team_id?: string;
    user_id?: string;
    file_id?: string;
    file?: { id?: string };
  };
}

/** What the route answers: the handshake's challenge, a note's id, or a command's reply. `null` is an empty 200. */
export interface SlackEventAnswer {
  challenge?: string;
  noteId?: string;
  created?: boolean;
  response_type?: 'ephemeral';
  text?: string;
}

/** The status the route must answer and the body it carries — `null` is Slack's empty acknowledgement. */
export interface SlackEventReceipt {
  status: number;
  body: SlackEventAnswer | null;
}

/** The headers Slack signs and retries with. Lower-case: Express normalises header names. */
export const SLACK_EVENT_HEADERS = {
  signature: 'x-slack-signature',
  timestamp: 'x-slack-request-timestamp',
  retry: 'x-slack-retry-num',
} as const;

/** The handshake's body: answered with its own `challenge` and nothing stored. */
const SLACK_URL_VERIFICATION = 'url_verification';
/** The envelope the Events API wraps every subscription event in. */
const SLACK_EVENT_CALLBACK = 'event_callback';
/** The one event this door acts on; every other event is accepted and ignored. */
const SLACK_FILE_SHARED = 'file_shared';

/** Slack's stamp is signed into the string, so a replay is bounded by five minutes on each side. */
const STAMP_TOLERANCE_SECONDS = 300;
/** Slack's own cap on a slash command's text; longer is refused in the reply, never truncated. */
const COMMAND_TEXT_MAX = 3_000;
/** `CreateNoteDto`'s limits, applied here because this path writes no HTTP body through the DTO. */
const TITLE_MAX = 300;
const SEGMENTS_MAX = 2_000;
/** A file whose name Slack omitted still needs a title; a person can rename it. */
const SLACK_FALLBACK_TITLE = 'Slack transcript';

/** The file's name without its extension, cut to the contract's 300 characters. */
function titleOf(name: string): string {
  const base = name.trim();
  const dot = base.lastIndexOf('.');
  const withoutExtension = dot > 0 ? base.slice(0, dot) : base;
  return withoutExtension.trim().slice(0, TITLE_MAX) || SLACK_FALLBACK_TITLE;
}

/** The first non-empty line of a command's text, cut to the contract's 300 characters. */
function firstLineOf(text: string): string {
  const line = text.split('\n').find((candidate) => candidate.trim() !== '') ?? '';
  return line.trim().slice(0, TITLE_MAX);
}

/** Slack's `timestamp` is epoch seconds; ISO 8601 is what the create takes. */
function occurredAtOf(timestamp: number | undefined): string | null {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) return null;
  return new Date(timestamp * 1000).toISOString();
}

/**
 * Constant-time, and length first: `timingSafeEqual` throws on buffers of
 * different length, and a length mismatch is not a secret worth timing.
 */
function sameSignature(expected: string, given: string): boolean {
  const left = Buffer.from(expected);
  const right = Buffer.from(given);
  return left.length === right.length && timingSafeEqual(left, right);
}
