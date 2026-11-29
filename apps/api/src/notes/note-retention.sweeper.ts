import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Ticker } from '../common/ticker.js';
import type { Env } from '../config/env.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';

const SWEEP_INTERVAL_MS = 10 * 60_000;
const BATCH = 50;
/** A reserved note whose bytes never arrived is abandoned after this. */
const PENDING_TTL_MS = 24 * 60 * 60_000;

/**
 * Notes' retention (#1427, docs/features/88 § Deletion 5), the
 * `MemoRetentionSweeper` shape: a due check inside a fixed tick, never a cron.
 *
 * Two passes. A **settled** note (`ready`/`failed`) whose audio is older than
 * `NOTE_AUDIO_RETENTION_DAYS` loses every version of it — the bucket is
 * versioned, so a plain delete would leave the recording readable — and gets
 * `audio_purged_at`; its transcript, language and length stay, because a note
 * without audio is still a note. `0` keeps audio (the pass does not even query).
 * A **draft** older than a day is a reservation nobody finalized: the row and
 * its jobs go first (deleted under a `draft` guard, so a finalize that commits
 * meanwhile wins), and only then is its object purged — when there is one; the
 * 2.2 placeholder `''` is no key. Drafts are audio-only — a transcript create
 * is `ready` — so this never deletes a written note.
 *
 * The clock is `created_at`, the memo's choice, and a note still `transcribing`
 * keeps its audio: it is live work. There is deliberately no stale-
 * `transcribing` pass — the note processor touches no row per chunk, so any
 * "no progress" timeout would fail a live long transcription; a worker killed
 * mid-transcription is left for #1428's verification rather than guessed at.
 *
 * Worker-only, beside the processor that reads the same objects.
 */
@Injectable()
export class NoteRetentionSweeper implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NoteRetentionSweeper.name);
  private readonly ticker = new Ticker(this.logger);
  private readonly retentionDays: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    config: ConfigService<Env, true>,
  ) {
    this.retentionDays = config.get('NOTE_AUDIO_RETENTION_DAYS', { infer: true });
  }

  onModuleInit(): void {
    this.ticker.every(SWEEP_INTERVAL_MS, () => this.sweep());
  }

  onModuleDestroy(): void {
    this.ticker.stop();
  }

  async sweep(now = new Date()): Promise<void> {
    return this.ticker.exclusive(async () => {
      if (this.retentionDays > 0) {
        const expired = await this.prisma.note.findMany({
          where: {
            status: { in: ['ready', 'failed'] },
            audioPurgedAt: null,
            audioKey: { not: null },
            createdAt: { lt: new Date(now.getTime() - this.retentionDays * 86_400_000) },
          },
          select: { id: true, audioKey: true },
          take: BATCH,
        });
        for (const note of expired) {
          // A settled row can still hold the 2.2 placeholder `''` (a create
          // interrupted between its two writes); purging it would page the
          // whole bucket and delete nothing.
          if (note.audioKey) await this.storage.purgeObjectVersions(note.audioKey);
          // Not a guarded `updateMany`: the stamp is idempotent and the purge
          // has already run, so a second pass over the row must not undo it.
          await this.prisma.note.update({ where: { id: note.id }, data: { audioPurgedAt: now } });
        }
      }
      const abandoned = await this.prisma.note.findMany({
        where: { status: 'draft', createdAt: { lt: new Date(now.getTime() - PENDING_TTL_MS) } },
        select: { id: true, audioKey: true },
        take: BATCH,
      });
      for (const note of abandoned) {
        // The row goes first, deleted in one transaction with its jobs and
        // guarded on `draft`: a finalize that committed after the read above
        // makes this match nothing, so its fresh job and its freshly uploaded
        // bytes are left alone. Purging from the read instead would lose a
        // recording that landed inside the window and strand the note
        // `transcribing` with no job.
        const removed = await this.prisma.$transaction(async (tx) => {
          const deleted = await tx.note.deleteMany({ where: { id: note.id, status: 'draft' } });
          if (deleted.count === 0) return false;
          await tx.noteJob.deleteMany({ where: { noteId: note.id } });
          return true;
        });
        // The 2.2 placeholder `''` counts as no key: nothing was ever written
        // under it. A failed purge is logged by its note rather than failing
        // the tick: the row is already gone, so the versions it leaves behind
        // are unreachable — the same accepted outcome as a delete whose purge
        // failed — and the rest of the batch must still go.
        if (removed && note.audioKey) {
          // The key is named because the row that held it is gone: this log is
          // the only pointer left to the object an operator would have to purge
          // by hand.
          const key = note.audioKey;
          await this.storage.purgeObjectVersions(key).catch((error: unknown) =>
            this.logger.warn(`note ${note.id}: audio purge failed for ${key}: ${(error as Error)?.message ?? String(error)}`),
          );
        }
      }
    });
  }
}
