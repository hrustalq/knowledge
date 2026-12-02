import { randomBytes, randomUUID } from 'node:crypto';
import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, type NoteIngestKey } from '@prisma/client';
import {
  type ListNoteIngestKeysResponse,
  type NoteIngestKeyMintResponse,
  type NoteIngestKeySummary,
  type NoteIngestSource,
} from '@knowledge/contracts';
import { PrismaService } from '../prisma/prisma.service.js';
import type { Env } from '../config/env.js';
import type { Principal } from '../auth/principal.js';
import { t } from '../i18n/t.js';
import { decryptSecret, encryptSecret, parseKey, secretSlot } from '../ai/secret-box.js';
import { verifyHmacSha256 } from '../common/hmac.js';
import type { CreateNoteIngestKeyDto } from './dto/note-ingest.dto.js';

/**
 * The headers a signed delivery carries (#1473, docs/features/88 § Route
 * sketch). Named here so the controller and the specs read one spelling: the
 * key id, the epoch-second stamp and `sha256=<hex>`, the repo's webhook shape.
 * Express lower-cases header names, which is why these are lower case.
 */
export const INGEST_HEADERS = {
  keyId: 'x-knowledge-key-id',
  timestamp: 'x-knowledge-timestamp',
  signature: 'x-knowledge-signature',
} as const;

/** How far a delivery's timestamp may sit from now, either side (#1473). Past it is the one 401. */
export const INGEST_TOLERANCE_SECONDS = 300;

/** The secret: 32 random bytes as base64url — URL- and header-safe, 43 characters. */
const SECRET_BYTES = 32;

/** How much of the secret the row keeps as a recognition hint, and the mint answer shows. */
const PREFIX_CHARS = 8;

/** An id Prisma's `Uuid` column can answer for; anything else is refused before the read. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** A verified delivery: whose notes it may write (#1473). */
export interface ResolvedIngestKey {
  keyId: string;
  ownerId: string;
  source: NoteIngestSource;
}

/**
 * The signed-ingestion credential (#1473, docs/features/88 § Auth).
 *
 * A key is per owner **and** per source, and its secret is sealed with
 * SETTINGS_ENCRYPTION_KEY in the slot naming its own row (`note_ingest_keys`,
 * `secret_cipher`, null, id) — so an envelope copied to another row does not
 * decrypt, and neither does one written under a rotated key. The plaintext is
 * returned exactly once, at mint or rotate; the row, the list and the logs
 * carry the prefix and the envelope only.
 *
 * Mint, rotate and revoke act on the caller and take no owner id, the
 * `ApiKeysService` shape. Verification is the only method a signed caller
 * reaches, and it answers null for every failure — the controller turns that
 * into one 401, never a distinct message.
 */
@Injectable()
export class NoteIngestKeysService {
  private readonly logger = new Logger(NoteIngestKeysService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /**
   * Mint a key for one source. The row id is minted first because the
   * envelope's slot names it: a secret sealed for an id another row owns would
   * be an envelope that never decrypts. A label already used for this source is
   * a 409 — the unique key, and a rotate is how a secret is replaced.
   */
  async mint(principal: Principal, dto: CreateNoteIngestKeyDto): Promise<NoteIngestKeyMintResponse> {
    const id = randomUUID();
    const secret = mintSecret();
    const prefix = secret.slice(0, PREFIX_CHARS);
    try {
      await this.prisma.noteIngestKey.create({
        data: {
          id,
          ownerId: principal.userId,
          source: dto.source,
          label: dto.label,
          prefix,
          secretCipher: this.seal(id, secret),
        },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException(t('error.note.ingestKeyExists', { source: dto.source, label: dto.label }));
      }
      throw error;
    }
    return { keyId: id, secret, prefix, source: dto.source, label: dto.label };
  }

  /**
   * Replace the secret on the same row, answering it once. The previous secret
   * stops verifying the moment this write commits — the row keeps one envelope,
   * not a history. A revoked key is refused: rotating it would write a secret
   * into a row that will never verify, which reads as success and is not. The
   * write is guarded on `revoked_at IS NULL` too, so a revoke racing this
   * request cannot be undone by it.
   */
  async rotate(principal: Principal, id: string): Promise<NoteIngestKeyMintResponse> {
    const row = await this.requireOwn(principal, id);
    if (row.revokedAt) throw new ConflictException(t('error.note.ingestKeyRevoked'));
    const secret = mintSecret();
    const prefix = secret.slice(0, PREFIX_CHARS);
    const rotated = await this.prisma.noteIngestKey.updateMany({
      where: { id: row.id, revokedAt: null },
      data: { secretCipher: this.seal(row.id, secret), prefix },
    });
    if (rotated.count === 0) throw new ConflictException(t('error.note.ingestKeyRevoked'));
    return { keyId: row.id, secret, prefix, source: row.source as NoteIngestSource, label: row.label };
  }

  /**
   * Stamp `revokedAt` on the caller's own key. Another person's id and a second
   * revoke both write nothing and answer 204 — the route confirms no id it does
   * not own, the `DELETE /v1/me/api-keys/:id` shape.
   */
  async revoke(principal: Principal, id: string): Promise<void> {
    await this.prisma.noteIngestKey.updateMany({
      where: { id, ownerId: principal.userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  /** The caller's keys, newest first, revoked ones included and marked. Never a secret. */
  async list(principal: Principal): Promise<ListNoteIngestKeysResponse> {
    const rows = await this.prisma.noteIngestKey.findMany({
      where: { ownerId: principal.userId },
      orderBy: { createdAt: 'desc' },
    });
    return { keys: rows.map(toSummary) };
  }

  /**
   * Authenticate one delivery, or null for every way it can fail.
   *
   * The order is deliberate: the id must be a UUID before it reaches a `Uuid`
   * column, the row must exist and not be revoked, the envelope must decrypt in
   * this row's own slot, the signature must be the HMAC-SHA256 of
   * `<timestamp>.<raw body>` under that secret, and only then does the stamp
   * have to be fresh. Every refusal is the same null because the route answers
   * one 401: an unknown id, a revoked key, a damaged envelope, a bad signature
   * and a stale stamp must be indistinguishable, or the route tells a stranger
   * which ids and secrets exist.
   */
  async verifyDelivery(keyId: string, timestamp: string, signature: string, body: string): Promise<ResolvedIngestKey | null> {
    if (!UUID_RE.test(keyId) || !/^\d{1,12}$/.test(timestamp)) return null;
    const row = await this.prisma.noteIngestKey.findFirst({ where: { id: keyId, revokedAt: null } });
    if (!row) return null;
    const secret = decryptSecret(row.secretCipher, this.key(), secretSlot('note_ingest_keys', 'secret_cipher', null, row.id));
    if (!secret) return null;
    // The stamp is inside the signed string, so a captured body cannot be
    // replayed under a fresh timestamp: rewriting the header breaks the HMAC.
    if (!verifyHmacSha256(`${timestamp}.${body}`, secret, signature)) return null;
    if (Math.abs(Date.now() / 1000 - Number(timestamp)) > INGEST_TOLERANCE_SECONDS) return null;
    return { keyId: row.id, ownerId: row.ownerId, source: row.source as NoteIngestSource };
  }

  /**
   * Best-effort `lastUsedAt`, after a delivery verified and outside the note's
   * create transaction. The method never rejects — a failed stamp is logged and
   * swallowed — so its fire-and-forget call site cannot leak an unhandled
   * rejection: the note is the point, the timestamp is a convenience.
   */
  async markUsed(keyId: string): Promise<void> {
    try {
      await this.prisma.noteIngestKey.updateMany({ where: { id: keyId }, data: { lastUsedAt: new Date() } });
    } catch (error) {
      this.logger.warn(`ingest key ${keyId}: lastUsedAt not stamped: ${(error as Error)?.message ?? String(error)}`);
    }
  }

  /** The caller's own key, or the bare 404 another person's id and an unknown id both get. */
  private async requireOwn(principal: Principal, id: string): Promise<NoteIngestKey> {
    const row = await this.prisma.noteIngestKey.findFirst({ where: { id, ownerId: principal.userId } });
    if (!row) throw new NotFoundException();
    return row;
  }

  /** The envelope for this key id: one slot per row, so a moved envelope fails its tag check. */
  private seal(id: string, secret: string): string {
    return encryptSecret(secret, this.key(), secretSlot('note_ingest_keys', 'secret_cipher', null, id));
  }

  /** `SETTINGS_ENCRYPTION_KEY`, parsed. Unset is null and every operation that needs it refuses; malformed throws — no fallback. */
  private key(): Buffer | null {
    return parseKey(this.config.get('SETTINGS_ENCRYPTION_KEY', { infer: true }));
  }
}

/** 32 random bytes as base64url; the only moment the plaintext exists outside the caller's hands. */
function mintSecret(): string {
  return randomBytes(SECRET_BYTES).toString('base64url');
}

/** A row as the list's wire type: prefix, never the secret or its envelope. */
function toSummary(row: NoteIngestKey): NoteIngestKeySummary {
  return {
    keyId: row.id,
    source: row.source as NoteIngestSource,
    label: row.label,
    prefix: row.prefix,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
  };
}
