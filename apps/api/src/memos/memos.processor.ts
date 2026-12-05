import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Logger } from '@nestjs/common';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { Prisma, type Memo } from '@prisma/client';
import { GEN_API_COST_CURRENCY, type AgentRunInput, type MemoSegment, type SpeakerMatch } from '@knowledge/contracts';
import { AgentProducer } from '../agents/agent.producer.js';
import { Job } from 'bullmq';
import type { Env } from '../config/env.js';
import { AiUsageService } from '../ai/ai-usage.service.js';
import { safeFetch } from '../common/safe-fetch.js';
import { PlaudService } from '../plaud/plaud.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';
import { asLocale } from '../i18n/locale.js';
import { t, withLocale } from '../i18n/t.js';
import { MEMO_RUN_PREFIX } from '../ai/run-privacy.js';
import { SpeechService } from '../speech/speech.service.js';
import { SpeakerMatchService } from '../voice/speaker-match.js';
import { MEMO_QUEUE } from './memos.constants.js';
import { mergeTrackTranscripts, readTracks, trackLabel } from './transcript.js';
import { memberNames, speakerLabels } from './speakers.js';
import { speakerMatches } from './participants.js';

/**
 * A memo's transcription (#551, docs/features/68): download → ffprobe the
 * length (the ceiling is enforced here, on the file, not on the browser's
 * word) → `SpeechService` cuts, transcribes and stitches → written once. What
 * stays here is the memo's own policy: the minute and byte ceilings, the
 * progress touch, the usage row, the failure message. The unmasked text lives
 * only in this job's memory; the temp dir goes whatever happens.
 */
@Processor(MEMO_QUEUE)
export class MemosProcessor extends WorkerHost {
  private readonly logger = new Logger(MemosProcessor.name);
  private readonly maxMinutes: number;
  private readonly maxBytes: number;
  private readonly triage: boolean;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly speech: SpeechService,
    private readonly usage: AiUsageService,
    private readonly agents: AgentProducer,
    config: ConfigService<Env, true>,
    private readonly plaud: PlaudService,
    private readonly matcher: SpeakerMatchService,
  ) {
    super();
    this.maxMinutes = config.get('MEMO_MAX_MINUTES', { infer: true });
    this.maxBytes = config.get('MEMO_MAX_BYTES', { infer: true });
    this.triage = config.get('MEMO_TRIAGE_ENABLED', { infer: true });
  }

  async process(job: Job<{ memoId: string }>): Promise<void> {
    const row = await this.prisma.memo.findUnique({ where: { id: job.data.memoId } });
    if (!row) return;
    // A retried analysis (#551): the transcript is kept, only the reading runs again.
    if (Array.isArray(row.transcript)) {
      // Sorted first (#879): the API's triage sweeper asks about it and queues it again, or leaves it for its owner.
      if (this.triage && row.triage === null) return;
      const resumed = await this.prisma.memo.updateMany({
        where: { id: row.id, status: 'transcribed' },
        data: { status: 'analysing' },
      });
      if (resumed.count === 0) return;
      await withLocale(asLocale(row.locale), () =>
        this.analyse(row).catch((error: unknown) => this.fail(row.id, 'analysing', (error as Error).message)),
      );
      return;
    }
    // Claimed in one statement: a redelivered job, or a memo already past this
    // step, transcribes nothing.
    const claimed = await this.prisma.memo.updateMany({
      where: { id: row.id, status: { in: ['uploaded', 'failed'] }, transcript: { equals: Prisma.AnyNull } },
      data: { status: 'transcribing', stage: null, error: null },
    });
    if (claimed.count === 0) return;
    await withLocale(asLocale(row.locale), () => this.transcribe(row));
  }

  /**
   * One file or one manifest (#1415): a `tracks` memo is transcribed track by
   * track, each track labelled by its participant or its key and merged into
   * one chronological transcript; a mixed file keeps the path it had. The
   * manifest is read here, so a stored one this code cannot act on fails the
   * memo instead of transcribing the wrong thing.
   */
  private async transcribe(row: Memo): Promise<void> {
    const { id: memoId, workspaceId, createdBy: userId, audioKey } = row;
    const dir = await mkdtemp(join(tmpdir(), 'memo-'));
    const started = Date.now();
    // Every second of audio this attempt probed, across tracks: it is what the
    // usage row bills, and a file refused before its probe cost nothing.
    let seconds = 0;
    // What the server has charged so far: the service bills each piece into
    // this box, so a later failure records the pieces already answered (#793).
    const bill: { costMicros: number | null } = { costMicros: 0 };
    // Progress, so the sweeper tells a long recording from a dead worker (#776).
    const onProgress = () => this.prisma.memo.update({ where: { id: memoId }, data: { updatedAt: new Date() } }).then(() => undefined);
    let failure: string | undefined;
    try {
      const tracks = readTracks(row.tracks, { workspaceId, memoId });
      if (tracks.kind === 'invalid') throw new Error(t('error.memo.tracksInvalid'));
      if (tracks.kind === 'tracks') {
        const people = participantNames(row.participants);
        const parts: Array<{ speaker: string; segments: MemoSegment[] }> = [];
        let language: string | null = null;
        for (const [i, track] of tracks.tracks.entries()) {
          const path = join(dir, `source-${i}`);
          await this.storage.downloadToFile(track.audioKey, path);
          const length = await this.speech.probeSeconds(path);
          // Probed audio is billed even when the ceiling rejects it, as the
          // single-file branch has always done (#793).
          seconds += length;
          // Each track is the whole call for its speaker, so the ceiling is per track, never their sum.
          if (length > this.maxMinutes * 60) {
            throw new Error(t('error.memo.tooLong', { minutes: Math.ceil(length / 60), limit: this.maxMinutes }));
          }
          const result = await this.speech.transcribe({
            path,
            seconds: length,
            // One track is one voice by construction: fixed cuts, no diarization (#1415 decision 8).
            speakers: false,
            bill,
            onProgress,
          });
          // The first track that says decides the memo's language; a silent one says nothing.
          if (language === null) language = result.language;
          parts.push({ speaker: trackLabel(people, track), segments: result.segments });
        }
        const transcript = mergeTrackTranscripts(parts);
        // The manifest already said who each track belongs to (#1416): the
        // workspace's members turn those exact labels into `track` rows, written
        // with the transcript so a resume never rewrites one without the other.
        const labels = speakerLabels(transcript);
        const matches = labels.length
          ? speakerMatches({
              labels,
              participants: people,
              members: await memberNames(this.prisma, workspaceId),
              tracks: tracks.tracks,
              decidedAt: new Date().toISOString(),
            })
          : [];
        // The call's length is the last voice's, not the sum of the tracks.
        const durationSeconds = transcript.length ? Math.round(Math.max(...transcript.map((segment) => segment.end))) : 0;
        await this.prisma.memo.update({
          where: { id: memoId },
          data: {
            status: 'transcribed',
            transcript: transcript as unknown as Prisma.InputJsonValue,
            speakerMatches: matches as unknown as Prisma.InputJsonValue,
            language,
            durationSeconds,
          },
        });
      } else {
        const source = join(dir, 'source');
        // A Plaud recording the person asked us to transcribe (#864) has no copy here: it is read from Plaud, as them.
        if (row.source === 'plaud' && row.externalId) await this.downloadFromPlaud(userId, row.externalId, source);
        else await this.storage.downloadToFile(audioKey, source);
        seconds = await this.speech.probeSeconds(source);
        if (seconds > this.maxMinutes * 60) {
          throw new Error(t('error.memo.tooLong', { minutes: Math.ceil(seconds / 60), limit: this.maxMinutes }));
        }
        const result = await this.speech.transcribe({
          path: source,
          seconds,
          speakers: this.speech.speakers,
          voice: (n) => t('error.memo.speaker', { n }),
          bill,
          onProgress,
        });
        // The exact rungs first (#1416): a named or roster-resolved label wins,
        // and only what they did not resolve reaches the voice matcher (#1563),
        // whose rows land in the same write as the transcript — a resume never
        // reads one without the other.
        const labels = speakerLabels(result.segments);
        const decidedAt = new Date().toISOString();
        const exact = labels.length
          ? speakerMatches({
              labels,
              participants: participantNames(row.participants),
              members: await memberNames(this.prisma, workspaceId),
              decidedAt,
            })
          : [];
        const voice = await this.voiceMatches(
          workspaceId,
          source,
          result.segments,
          exact.map((match) => match.label),
          userId,
          memoId,
        );
        await this.prisma.memo.update({
          where: { id: memoId },
          data: {
            status: 'transcribed',
            transcript: result.segments as unknown as Prisma.InputJsonValue,
            // One machine answer per label: the exact rows plus voice for what
            // they did not resolve, replaced whole on every run.
            speakerMatches: [...exact, ...voice] as unknown as Prisma.InputJsonValue,
            language: result.language,
            durationSeconds: Math.round(seconds),
          },
        });
      }
    } catch (error) {
      failure = (error as Error).message || t('error.memo.transcriptionFailed');
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      // One row per attempt that reached the speech server's input: a file
      // refused before it was probed cost nothing.
      if (seconds > 0) {
        void this.usage.recordTranscription({
          workspaceId,
          userId,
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
    if (failure) return this.fail(memoId, 'transcribing', failure);
    // Left `transcribed` for the API's triage sweeper (#879), which sorts it and queues the analysis.
    if (this.triage) return;
    await this.analyse(row).catch((error: unknown) => this.fail(memoId, 'analysing', (error as Error).message));
  }

  /**
   * The voice rung of a mixed recording (#1404, 3.2): best-effort by design, so
   * a sampler or graph failure leaves the exact rows and a good transcript in
   * place instead of failing a memo whose transcription already succeeded. A
   * retry re-runs it, and the whole machine array is replaced in one write.
   */
  private async voiceMatches(
    workspaceId: string,
    file: string,
    segments: readonly MemoSegment[],
    resolvedLabels: readonly string[],
    ownerId: string,
    memoId: string,
  ): Promise<SpeakerMatch[]> {
    try {
      return await this.matcher.matches({
        workspaceId,
        file,
        segments,
        resolvedLabels,
        ownerId,
        resource: { kind: 'memo', id: memoId },
      });
    } catch (error) {
      this.logger.warn(`Memo voice matching failed, exact matches only: ${(error as Error).message}`);
      return [];
    }
  }

  /**
   * Streams a Plaud recording's audio to a temp file, as its owner. The link
   * is asked for now and used once, never stored. The size ceiling is enforced
   * on the bytes as they arrive: Plaud's word on the length is not trusted.
   */
  private async downloadFromPlaud(userId: string, fileId: string, path: string): Promise<void> {
    const audio = await this.plaud.audioUrl(userId, fileId);
    if (!audio) throw new Error(t('error.memo.plaudNotLinked'));
    if (!audio.url) throw new Error(t('error.memo.plaudNoAudio'));
    const res = await safeFetch(audio.url, { signal: AbortSignal.timeout(10 * 60_000) });
    if (!res.ok || !res.body) throw new Error(t('error.memo.plaudNoAudio'));
    let bytes = 0;
    const max = this.maxBytes;
    const cap = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        bytes += chunk.length;
        done(bytes > max ? new Error(t('error.memo.plaudAudioTooLarge')) : null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body as never), cap, createWriteStream(path));
  }

  /**
   * Hand the transcript to the `secretary` (#551): a run in the uploader's
   * name, created here because the worker already creates runs (the
   * schedule sweeper) and a run brings retries, budget and attribution with
   * it. Its findings are published API-side by `MemoPublishSweeper`.
   */
  async analyse(row: Pick<Memo, 'id' | 'workspaceId' | 'createdBy' | 'locale'>): Promise<void> {
    const override = await this.prisma.aiAgent.findUnique({
      where: { workspaceId_key: { workspaceId: row.workspaceId, key: 'secretary' } },
      select: { id: true },
    });
    const input: AgentRunInput = { memo: { memoId: row.id } };
    // The run and the memo's link to it commit together (#657): a crash between
    // them left a `transcribed` memo that a relay would read twice. The job
    // follows the commit; `AgentScheduleSweeper` relays a lost one.
    await this.prisma.withTransaction(async () => {
      const run = await this.prisma.agentRun.create({
        data: {
          workspaceId: row.workspaceId,
          agentKey: 'secretary',
          agentId: override?.id ?? null,
          trigger: 'manual',
          subjectKey: `${MEMO_RUN_PREFIX}${row.id}`,
          createdBy: row.createdBy,
          locale: row.locale,
          input: input as unknown as Prisma.InputJsonValue,
        },
      });
      await this.prisma.memo.update({
        where: { id: row.id },
        data: { status: 'analysing', stage: null, error: null, agentRunId: run.id, publishedAt: null },
      });
      this.prisma.onCommit(() => this.agents.enqueue(run.id));
    });
  }

  private async fail(memoId: string, stage: 'transcribing' | 'analysing', message: string): Promise<void> {
    this.logger.warn(`Memo ${memoId} failed at ${stage}: ${message}`);
    await this.prisma.memo.update({
      where: { id: memoId },
      data: { status: 'failed', stage, error: message.slice(0, 1000) },
    });
  }
}

/**
 * The memo's stored roster as labels (#1415), by the read's own refuse-not-guess
 * rule (`memos.service.ts`'s `parseParticipants`): an entry that is not an object
 * with a non-empty `name` and a `source` of the two known values names nobody —
 * an absent `source` reads as `manual`, exactly as that read defaults it. A track
 * then falls back to its own key, never to a name half a row supplied. `userId`
 * is kept when it is a non-empty string (#1416): the exact rung may only match a
 * participant the roster already resolved, and a malformed id names nobody.
 */
function participantNames(value: unknown): Array<{ name: string; userId: string | null }> {
  if (!Array.isArray(value)) return [];
  const people: Array<{ name: string; userId: string | null }> = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
    const { name, source, userId } = entry as Record<string, unknown>;
    if (typeof name !== 'string' || !name.trim()) return [];
    if (source !== undefined && source !== 'manual' && source !== 'metadata') return [];
    people.push({ name, userId: typeof userId === 'string' && userId ? userId : null });
  }
  return people;
}
