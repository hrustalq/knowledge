import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  PayloadTooLargeException,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiExcludeEndpoint, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import type { NoteIngestResponse } from '@knowledge/contracts';
import { Public } from '../auth/access.decorator.js';
import type { Principal } from '../auth/principal.js';
import { Returns } from '../common/returns.decorator.js';
import { formatBytes } from '../common/format-bytes.js';
import type { Env } from '../config/env.js';
import { t } from '../i18n/t.js';
import { NotesService, NoteExternalIdTakenException } from './notes.service.js';
import { INGEST_HEADERS, NoteIngestKeysService } from './note-ingest-keys.service.js';
import { RateLimitedException, PublicRateLimiter } from '../public/public-rate-limit.js';
import type { NoteIngestDto } from './dto/note-ingest.dto.js';

/** The rate window the two counters share; `Retry-After` promises the same minute. */
const RATE_WINDOW_MS = 60_000;
const RETRY_AFTER_SECONDS = 60;

/**
 * The signed public ingestion route (#1473, docs/features/88 § Route sketch):
 * an external system pushes a note without a bearer, so the key and the
 * signature over the raw body are the authentication — the shape every webhook
 * in this repo has, and the one notes route outside the bearer model.
 *
 * `@Public()` on purpose: the global `AuthGuard` would refuse a caller with no
 * session before the handler could verify the HMAC, and the handler is the
 * door. The order of the checks is the point:
 *
 *   1. the raw body is within `NOTE_INGEST_MAX_BYTES` — before any read, so an
 *      unauthenticated caller cannot make the API hash or read rows for
 *      megabytes (a global parser cap may answer the same 413 even earlier);
 *   2. the key id, stamp and signature verify (`NoteIngestKeysService`) —
 *      unknown id, revoked key, damaged envelope, bad signature and a stale
 *      stamp are one 401 with one message, never a distinct one;
 *   3. the two fixed-window counters, on verified calls only: the key's and
 *      the owner + source's, fail-closed, 429 with `Retry-After`;
 *   4. the body's source must equal the key's — a `zoom` key cannot write
 *      `slack` notes, and that is a 400 naming both;
 *   5. the create is the REST one: the key owner's principal, the notes
 *      availability rule (a switched-off owner is the bare 404), then
 *      `NotesService.create`. Nothing is copied.
 *   6. a transcript delivery that wrote a new note claims its one audit
 *      (#1474) — an `audioUrl` delivery is claimed by its transcription settle,
 *      `{ mode: 'none' }` claims nothing, and a replay claims nothing.
 *
 * `Location: /v1/notes/:id` and `{ noteId }` are the answer to the first
 * delivery and to every replay: the unique `(owner, source, externalId)`
 * answers the second delivery with the note the first wrote, no second row and
 * no queued work. A delivery a person's own switch turns off is the same bare
 * 404 the notes routes answer, because for that owner the route does not exist.
 */
@ApiTags('notes')
@Controller('v1/notes')
export class NoteIngestController {
  private readonly maxBytes: number;
  private readonly perMinute: number;

  constructor(
    private readonly notes: NotesService,
    private readonly keys: NoteIngestKeysService,
    private readonly limiter: PublicRateLimiter,
    config: ConfigService<Env, true>,
  ) {
    this.maxBytes = config.get('NOTE_INGEST_MAX_BYTES', { infer: true });
    this.perMinute = config.get('NOTE_INGEST_RATE_PER_MIN', { infer: true });
  }

  @Post('ingest')
  @Public()
  @HttpCode(202)
  @Returns('NoteIngestResponse')
  @ApiExcludeEndpoint() // a machine caller's route, like the connector webhooks
  @ApiOperation({ summary: 'Signed external ingestion: verify, create once, answer the same note id on a replay' })
  async ingest(
    @Body() dto: NoteIngestDto,
    @Headers() headers: Record<string, string>,
    @Req() req: RawBodyRequest<Request>,
    @Res({ passthrough: true }) res: Response,
  ): Promise<NoteIngestResponse> {
    // 1 · the size, before a row is read.
    const raw = req.rawBody ?? Buffer.alloc(0);
    if (raw.length > this.maxBytes) {
      throw new PayloadTooLargeException(
        t('error.note.ingestTooLarge', { size: formatBytes(raw.length), limit: formatBytes(this.maxBytes) }),
      );
    }

    // 2 · the caller. Every failure is the same answer.
    const key = await this.keys.verifyDelivery(
      headers[INGEST_HEADERS.keyId] ?? '',
      headers[INGEST_HEADERS.timestamp] ?? '',
      headers[INGEST_HEADERS.signature] ?? '',
      raw.toString('utf8'),
    );
    if (!key) throw new UnauthorizedException(t('error.note.ingestUnauthorized'));

    // 3 · the limits, counted for a verified caller only. Both counters are
    // asked even when the first passes, so one abusive integration cannot pass
    // on the key counter while filling the owner's source budget unmeasured.
    const [withinKey, withinOwner] = await Promise.all([
      this.limiter.hit(`ingest:key:${key.keyId}`, this.perMinute, RATE_WINDOW_MS, false),
      this.limiter.hit(`ingest:owner:${key.ownerId}:${key.source}`, this.perMinute, RATE_WINDOW_MS, false),
    ]);
    if (!withinKey || !withinOwner) {
      res.setHeader('Retry-After', String(RETRY_AFTER_SECONDS));
      throw new RateLimitedException(t('error.note.ingestRateLimited'), RETRY_AFTER_SECONDS);
    }

    // The delivery is authentic, so it counts as a use even if the body is
    // refused below; the stamp is best-effort and never in the create's write.
    void this.keys.markUsed(key.keyId);

    // 4 · the key's source is the only one it may write.
    if (dto.source !== key.source) {
      throw new BadRequestException(t('error.note.ingestSource', { source: key.source, given: dto.source }));
    }

    // 5 · the same create the REST route runs, as the key's owner.
    const principal = await this.notes.ownerPrincipal(key.ownerId);
    await this.notes.assertEnabled(principal);
    const { noteId, created } = await this.createOrReplay(principal, dto, key.source);

    // 6 · the one audit (#1474): a transcript create lands `ready`, and nothing
    // else would ever read it. An `audioUrl` create is claimed by its
    // transcription settle, and `{ mode: 'none' }` says the owner wants this
    // note never audited — both are the note's own state, not this route's.
    if (created && !dto.audioUrl && dto.auditScope?.mode !== 'none') await this.notes.claimIngestAudit(noteId);

    res.setHeader('Location', `/v1/notes/${noteId}`);
    return { noteId };
  }

  /**
   * The one note a delivery writes, and the replay answer for the second
   * delivery of the same `(source, externalId)`. `created` is the half the
   * caller needs: only a first delivery owns the audit, and a replay that
   * claimed one would queue a second pass over a note already audited (or being
   * audited). The conflict is the create's own class, so any other 409 the
   * service may grow later is not mistaken for a replay; the read is
   * owner-scoped and a row that vanished between the conflict and the read
   * rethrows the original conflict rather than inventing an id.
   */
  private async createOrReplay(
    principal: Principal,
    dto: NoteIngestDto,
    source: string,
  ): Promise<{ noteId: string; created: boolean }> {
    try {
      const { note } = await this.notes.create(principal, dto);
      return { noteId: note.noteId, created: true };
    } catch (error) {
      if (!(error instanceof NoteExternalIdTakenException)) throw error;
      const existing = await this.notes.findByExternalId(principal, source, dto.externalId);
      if (!existing) throw error;
      return { noteId: existing, created: false };
    }
  }
}
