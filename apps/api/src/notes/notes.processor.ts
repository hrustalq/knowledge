import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { Prisma, type Note } from '@prisma/client';
import { GEN_API_COST_CURRENCY } from '@knowledge/contracts';
import { Job } from 'bullmq';
import { AiUsageService } from '../ai/ai-usage.service.js';
import type { Env } from '../config/env.js';
import { asLocale } from '../i18n/locale.js';
import { t, withLocale } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SpeechService } from '../speech/speech.service.js';
import { StorageService } from '../storage/storage.service.js';
import { NOTES_QUEUE } from './notes.constants.js';

/**
 * A note's transcription (#1426, docs/features/88, phase 2.3): the memo shape,
 * minus everything a note does not have. One guarded claim of the `NoteJob`
 * and one of the note, so a redelivery or a settled note transcribes nothing
 * twice; download → probe (the minute ceiling is enforced here, on the file) →
 * `SpeechService` → the transcript, its language and length written with
 * `ready` in one transaction with the job's outcome. What stays here is the
 * note's own policy: the ceiling, the usage row, the failure message, and the
 * spend that belongs to a person rather than to a workspace.
 */
@Processor(NOTES_QUEUE)
export class NotesProcessor extends WorkerHost {
  private readonly logger = new Logger(NotesProcessor.name);
  private readonly maxMinutes: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly speech: SpeechService,
    private readonly usage: AiUsageService,
    config: ConfigService<Env, true>,
  ) {
    super();
    this.maxMinutes = config.get('MEMO_MAX_MINUTES', { infer: true });
  }

  /**
   * The job's id is the `NoteJob` row and its payload the note. A delivery
   * whose claim moves nothing is over: the row is no longer `queued`, so a
   * redelivery or a job settled by another worker returns before any byte
   * moves. The rest runs in the note's frozen language, so a stored `error` is
   * in the language the person reads.
   */
  async process(job: Job<{ noteId: string }>): Promise<void> {
    const jobId = job.id;
    const noteId = job.data?.noteId;
    if (!jobId || !noteId) return;
    const claimed = await this.prisma.noteJob.updateMany({
      where: { id: jobId, status: 'queued' },
      data: { status: 'running', attempts: { increment: 1 }, startedAt: new Date() },
    });
    if (claimed.count === 0) return;
    const note = await this.prisma.note.findUnique({ where: { id: noteId } });
    if (!note) {
      // The note is gone, so there is no row to fail: only the job can report it.
      await this.prisma.noteJob.update({
        where: { id: jobId },
        data: { status: 'failed', error: { message: t('error.note.transcriptionFailed') }, completedAt: new Date() },
      });
      return;
    }
    await withLocale(asLocale(note.locale), () => this.settle(note, jobId));
  }

  /**
   * Claims the note and transcribes it. A note that is no longer `transcribing`
   * has nothing left to do — the job closes `done` rather than `failed`,
   * because the work was not needed, not lost.
   */
  private async settle(note: Note, jobId: string): Promise<void> {
    const claimed = await this.prisma.note.updateMany({
      where: { id: note.id, status: 'transcribing' },
      data: { stage: null, error: null },
    });
    if (claimed.count === 0) {
      await this.prisma.noteJob.update({ where: { id: jobId }, data: { status: 'done', completedAt: new Date() } });
      return;
    }
    await this.transcribe(note, jobId);
  }

  /**
   * The one attempt: budget, download, probe, ceiling, transcribe, settle. A
   * failure writes no transcript and leaves the note `failed` at
   * `transcribing`, with the server's own message.
   */
  private async transcribe(note: Note, jobId: string): Promise<void> {
    const { id: noteId, ownerId, workspaceId, audioKey } = note;
    const started = Date.now();
    let dir: string | undefined;
    let seconds = 0;
    // What the server has charged so far: the service bills each piece into
    // this box, so a later failure records the pieces already answered (#793).
    const bill: { costMicros: number | null } = { costMicros: 0 };
    let failure: string | undefined;
    try {
      // Before the download: a refused budget costs nothing, so it writes no
      // usage row and hands out no bytes. An unfiled note has no workspace to
      // charge and is ungated (no personal quota before phase 8).
      if (workspaceId) await this.usage.assertWithinBudget(workspaceId, ownerId);
      if (!audioKey) throw new Error(t('error.note.audioMissing'));
      // Inside the try, so a full disk settles the note `failed` instead of
      // escaping with the job stuck `running` and the note `transcribing`.
      dir = await mkdtemp(join(tmpdir(), 'note-'));
      const source = join(dir, 'source');
      await this.storage.downloadToFile(audioKey, source);
      seconds = await this.speech.probeSeconds(source);
      if (seconds > this.maxMinutes * 60) {
        throw new Error(t('error.note.tooLong', { minutes: Math.ceil(seconds / 60), limit: this.maxMinutes }));
      }
      const result = await this.speech.transcribe({
        path: source,
        seconds,
        speakers: this.speech.speakers,
        voice: (n) => t('error.note.speaker', { n }),
        bill,
      });
      await this.prisma.$transaction(async (tx) => {
        const settled = await tx.note.updateMany({
          where: { id: noteId, status: 'transcribing' },
          data: {
            status: 'ready',
            transcript: result.segments as unknown as Prisma.InputJsonValue,
            language: result.language,
            durationSeconds: Math.round(seconds),
            stage: null,
            error: null,
          },
        });
        // The note left `transcribing` while the call ran: the transcript must
        // not land on a row someone else has already settled.
        if (settled.count === 0) throw new Error(t('error.note.transcriptionFailed'));
        await tx.noteJob.update({
          where: { id: jobId },
          data: {
            status: 'done',
            completedAt: new Date(),
            // The outcome summary, never the transcript: a person's words live
            // on the note, once.
            payload: { language: result.language, durationSeconds: Math.round(seconds) },
            // A job re-queued after a failure must not read `done` beside the
            // old message; `DbNull` is SQL NULL, which is what "no error" is.
            error: Prisma.DbNull,
          },
        });
      });
    } catch (error) {
      failure = (error as Error).message || t('error.note.transcriptionFailed');
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      // One row per attempt that reached the speech server's input: a file
      // refused before it was probed cost nothing.
      if (seconds > 0) {
        void this.usage.recordTranscription({
          // A note's spend is the owner's; only a filed note names a workspace,
          // and only then does it appear in that workspace's report (#1426).
          workspaceId: workspaceId ?? null,
          userId: ownerId,
          provider: this.speech.provider,
          model: this.speech.model,
          // Only gen-stt reports a cost, in rubles: 2.39 s came back as 0.0179 at 0.45 ₽ a minute (#793).
          cost: bill.costMicros === null ? null : { micros: bill.costMicros, currency: GEN_API_COST_CURRENCY },
          audioSeconds: Math.round(seconds),
          durationMs: Date.now() - started,
          ok: !failure,
          ...(failure ? { error: failure } : {}),
        });
      }
    }
    if (failure) await this.fail(noteId, jobId, failure);
  }

  /**
   * Writes the failure once, in one transaction with the job's: a note
   * `failed` at `transcribing` is resumable by 2.4's retry, and a job that says
   * so is what the sweeper and the operator read. No transcript on this path.
   */
  private async fail(noteId: string, jobId: string, message: string): Promise<void> {
    this.logger.warn(`Note ${noteId} failed at transcribing: ${message}`);
    const error = message.slice(0, 1000);
    await this.prisma.$transaction(async (tx) => {
      await tx.note.updateMany({
        where: { id: noteId, status: 'transcribing' },
        data: { status: 'failed', stage: 'transcribing', error },
      });
      await tx.noteJob.update({
        where: { id: jobId },
        data: { status: 'failed', error: { message: error }, completedAt: new Date() },
      });
    });
  }
}
