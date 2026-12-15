import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ForbiddenException, Logger, PayloadTooLargeException, UnsupportedMediaTypeException } from '@nestjs/common';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { Prisma, type Note } from '@prisma/client';
import { GEN_API_COST_CURRENCY, NOTE_FORMATS, noteExtensionFor, type NoteSegment, type SpeakerMatch } from '@knowledge/contracts';
import { Job } from 'bullmq';
import { errorText } from '@knowledge/utils/error-text';
import { AgentProducer } from '../agents/agent.producer.js';
import { AiUsageService } from '../ai/ai-usage.service.js';
import { AccessService } from '../auth/access.service.js';
import type { Principal } from '../auth/principal.js';
import { formatBytes } from '../common/format-bytes.js';
import { safeFetch } from '../common/safe-fetch.js';
import type { Env } from '../config/env.js';
import { asLocale } from '../i18n/locale.js';
import { t, withLocale } from '../i18n/t.js';
import { PermissionService } from '../permissions/permission.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SpeechService } from '../speech/speech.service.js';
import { StorageService } from '../storage/storage.service.js';
import { SpeakerMatchService } from '../voice/speaker-match.js';
import { planNoteAudit } from './note-audit.scope.js';
import {
  NOTE_AUDITOR_AGENT_KEY,
  readNoteQuotaLimits,
  remainingAuditRuns,
  truncateAuditTargets,
  type NoteQuotaDeps,
} from './note-quota.js';
import {
  extractMentionedReferences,
  resolveMentionedReferences,
  unresolvedMentionedReferences,
  type MentionedReferenceRow,
} from './note-references.js';
import { replaceMentionedReferences } from './note-references.writer.js';
import { NoteIndexWriter } from './note-index.writer.js';
import { NOTE_AUDIT_JOB, NOTE_RUN_PREFIX, NOTES_QUEUE, noteContentTypeOf } from './notes.constants.js';
import { NotesProducer } from './notes.producer.js';
import { claimAudit, transcriptOf } from './notes.service.js';

/** One fetch per attempt, and a slow CDN is still a fetch: the memo path's timeout. */
const FETCH_TIMEOUT_MS = 10 * 60_000;

/** The step an attempt is in — stored on a failure, because it is what `retry` decides on. */
type Stage = 'fetching' | 'transcribing';

/**
 * A note's work (#1426, docs/features/88, phases 2.3 and 3.3): the memo shape,
 * minus everything a note does not have. One guarded claim of the `NoteJob`
 * and one of the note, so a redelivery or a settled note transcribes nothing
 * twice; download — or, for a recording link, one guarded fetch (#1427) —
 * → probe (the minute ceiling is enforced here, on the file) → `SpeechService`
 * → the transcript, its language, its length and its voice matches written with
 * `indexing` in one transaction with the job's outcome, then the note's own
 * index and the flip to `ready` (#1395). What stays here is the note's own
 * policy:
 * the ceiling, the usage row, the failure message, the step a failure stopped
 * at, and the spend that belongs to a person rather than to a workspace.
 *
 * A job's **name** is its type ({@link NoteJobType}), and this processor runs
 * both: `transcribe` settles a recording, and `audit` fans 3.2's plan out into
 * one `agent_runs` row per workspace (#1438). The audit branch reads no note
 * text itself — the runner does, in its own workspace — so nothing here ever
 * carries one workspace's words toward another's pass.
 */
@Processor(NOTES_QUEUE)
export class NotesProcessor extends WorkerHost {
  private readonly logger = new Logger(NotesProcessor.name);
  private readonly maxBytes: number;
  private readonly maxMinutes: number;
  /** The owner's audit bucket (#1504): a pass over it is truncated, never refused. */
  private readonly quota: NoteQuotaDeps;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly speech: SpeechService,
    private readonly usage: AiUsageService,
    private readonly config: ConfigService<Env, true>,
    private readonly permissions: PermissionService,
    private readonly access: AccessService,
    private readonly agents: AgentProducer,
    private readonly notes: NotesProducer,
    private readonly indexer: NoteIndexWriter,
    private readonly matcher: SpeakerMatchService,
  ) {
    super();
    // The memo block's ceilings, reused: one speech pipeline, one ceiling pair.
    this.maxBytes = config.get('MEMO_MAX_BYTES', { infer: true });
    this.maxMinutes = config.get('MEMO_MAX_MINUTES', { infer: true });
    this.quota = { prisma, limits: readNoteQuotaLimits(config) };
  }

  /**
   * The job's id is the `NoteJob` row and its payload the note. A delivery
   * whose claim moves nothing is over: the row is no longer `queued`, so a
   * redelivery or a job settled by another worker returns before any byte
   * moves. The rest runs in the note's frozen language, so a stored `error` is
   * in the language the person reads.
   *
   * A `draft` note whose job carries a link is the fetch path (#1427); anything
   * else is the 2.3 transcription. The link is read from the job row, not from
   * the BullMQ payload: a job relayed by the outbox after a lost enqueue must
   * still know what to fetch.
   *
   * `audit` (#1438) is the third shape: the note is only read for its title and
   * transcript, and the passes run as the owner under 3.2's plan. A note that
   * vanished under an audit job fails the job with its own message — the
   * transcription's would describe work nobody asked for.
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
    const audit = job.name === NOTE_AUDIT_JOB;
    const note = await this.prisma.note.findUnique({ where: { id: noteId } });
    if (!note) {
      // The note is gone, so there is no row to fail: only the job can report it.
      await this.prisma.noteJob.update({
        where: { id: jobId },
        data: {
          status: 'failed',
          error: { message: t(audit ? 'error.note.auditNoteMissing' : 'error.note.transcriptionFailed') },
          completedAt: new Date(),
        },
      });
      return;
    }
    if (audit) {
      await withLocale(asLocale(note.locale), () =>
        // One failure sink for the fan-out, as the transcription path has: a
        // plan read that throws must close the job, not leave it `running`
        // until the lease window expires.
        this.audit(note, jobId).catch((error: unknown) => this.auditFailed(jobId, note.id, error)),
      );
      return;
    }
    const row = await this.prisma.noteJob.findUnique({ where: { id: jobId }, select: { payload: true } });
    const audioUrl = note.status === 'draft' ? payloadUrl(row?.payload) : null;
    await withLocale(asLocale(note.locale), () =>
      audioUrl ? this.ingest(note, jobId, audioUrl) : this.settle(note, jobId),
    );
  }

  /**
   * One audit pass's fan-out (#1438, docs/features/88 § Cross-workspace audit):
   * 3.2's plan decides which workspaces are read and under what scope, and each
   * becomes its own `agent_runs` row so no prompt ever carries text from two
   * workspaces.
   *
   * A plan with nothing to audit — no usable transcript, or an `audit_scope` of
   * `none` — clears the lease it holds and closes `done`. An empty note is not
   * a failure, and a lease nobody clears would refuse a re-audit for half an
   * hour. The clear is guarded on the value this pass saw: a re-audit that
   * took the lease meanwhile owns it, and freeing it here would hand a second
   * pass to a note already being audited.
   *
   * The job closes `done` with counts and the run ids, never the note's words:
   * a person's speech lives on the note, once. The lease stays held — the runs
   * settle asynchronously and this processor has no completion hook — so
   * `NoteAuditSweeper` clears it once the last pass settles.
   *
   * **The owner's audit budget truncates the plan, never the note** (#1504): a
   * create must not fail because the day's runs are spent, so the pass reads
   * what fits and names the workspaces it did not in `audit_skipped`. Only a
   * re-audit, which a person asked for, answers 429 instead
   * (`NotesService.reaudit`).
   */
  private async audit(note: Note, jobId: string): Promise<void> {
    const principal = await this.access.principalFor(note.ownerId, asLocale(note.locale));
    const plan = await planNoteAudit(
      { prisma: this.prisma, permissions: this.permissions, config: this.config },
      principal,
      {
        workspaceId: note.workspaceId,
        auditScope: note.auditScope,
        title: note.title,
        transcript: transcriptOf(note.transcript),
        errorAnalysis: null,
      },
    );
    // #1504: the owner's rolling day of runs truncates the fan-out, never the
    // create. The budget takes the plan's order (the filed workspace first) and
    // the workspaces it did not cover join the plan's own skips, so a partial
    // pass says which part it skipped. A plan that enumerated nothing reads no
    // budget at all: there is nothing to spend it on.
    const pass =
      plan.query && plan.targets.length > 0
        ? truncateAuditTargets(plan.targets, plan.skipped, await remainingAuditRuns(this.quota, note.ownerId))
        : { targets: plan.targets, skipped: plan.skipped };
    if (!plan.query || pass.targets.length === 0) {
      await this.closeWithoutFanOut(jobId, note, pass.skipped);
      return;
    }
    // The override row is per workspace *and* key, as the secretary's is, so a
    // pass is configured by the workspace it reads and never by another's.
    const overrides = await Promise.all(
      pass.targets.map((target) =>
        this.prisma.aiAgent.findUnique({
          where: { workspaceId_key: { workspaceId: target.workspaceId, key: NOTE_AUDITOR_AGENT_KEY } },
          select: { id: true },
        }),
      ),
    );
    const created = await this.prisma.$transaction(async (tx) => {
      const ids: string[] = [];
      for (const [at, target] of pass.targets.entries()) {
        const run = await tx.agentRun.create({
          data: {
            workspaceId: target.workspaceId,
            agentKey: NOTE_AUDITOR_AGENT_KEY,
            agentId: overrides[at]?.id ?? null,
            trigger: 'manual',
            subjectKey: `${NOTE_RUN_PREFIX}${note.id}`,
            createdBy: note.ownerId,
            locale: note.locale,
            input: {
              noteAudit: { noteId: note.id, projectIds: target.projectIds },
            } as unknown as Prisma.InputJsonValue,
          },
        });
        ids.push(run.id);
      }
      await tx.noteJob.update({
        where: { id: jobId },
        data: {
          status: 'done',
          completedAt: new Date(),
          payload: { runs: ids.length, skipped: pass.skipped.length, skippedWorkspaces: pass.skipped, runIds: ids },
        },
      });
      return ids;
    });
    // After the commit, as every producer here does; a completed run whose job
    // was lost is relayed by `AgentScheduleSweeper`.
    for (const runId of created) await this.agents.enqueue(runId);
  }

  /**
   * Closes an audit job that fans nothing out — no plan at all (an empty note,
   * a `none` scope) or a budget that covered no workspace (#1504) — and clears
   * the lease it holds, guarded on the value this pass saw: a re-audit that
   * moved it meanwhile owns it.
   *
   * A pass the budget left with nothing to read still **records what it
   * skipped** on the note: `notes.audit_skipped` is the column a partial pass
   * reports itself through (#1439), and a pass that read no workspace at all is
   * the most partial one there is. When nothing was skipped the note is
   * untouched and the payload keeps the older `{ planned: 0 }` — “there was
   * nothing to audit” is not “everything was skipped”.
   */
  private async closeWithoutFanOut(jobId: string, note: Note, skipped: string[]): Promise<void> {
    const now = new Date();
    const partial = skipped.length > 0;
    await this.prisma.$transaction(async (tx) => {
      await tx.note.updateMany({
        where: { id: note.id, auditClaimedAt: note.auditClaimedAt },
        data: {
          auditClaimedAt: null,
          ...(partial ? { auditSkipped: skipped as unknown as Prisma.InputJsonValue } : {}),
        },
      });
      await tx.noteJob.update({
        where: { id: jobId },
        data: {
          status: 'done',
          completedAt: now,
          payload: partial ? { planned: 0, skipped: skipped.length, skippedWorkspaces: skipped } : { planned: 0 },
        },
      });
    });
  }

  /**
   * Closes an audit job whose fan-out threw. The note is `ready` and stays so —
   * the audit is not the note's work — and the job carries the server's own
   * message for whoever reads it.
   *
   * A fan-out that created no run is freed by `NoteAuditSweeper` on its next
   * tick, because a `failed` job is not a live one. One that threw after some
   * runs were created keeps its lease until those passes settle: a lost
   * enqueue is `AgentScheduleSweeper`'s, so the pending runs still start, and
   * the sweeper clears the lease once the last one is over. Either way the
   * route's 30-minute retake is the ceiling, so a note is never frozen.
   */
  private async auditFailed(jobId: string, noteId: string, error: unknown): Promise<void> {
    const message = (errorText(error)).slice(0, 1_000);
    this.logger.warn(`Note ${noteId} audit failed: ${message}`);
    await this.prisma.noteJob.update({
      where: { id: jobId },
      data: { status: 'failed', error: { message }, completedAt: new Date() },
    });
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
   * The 2.3 path: the reserved recording is in the bucket, so its bytes are a
   * download. The budget is asked before it — by `attempt` — because a refused
   * budget must hand out no bytes.
   */
  private async transcribe(note: Note, jobId: string): Promise<void> {
    await this.attempt(note, jobId, 'transcribing', async (dir) => {
      if (!note.audioKey) throw new Error(t('error.note.audioMissing'));
      const source = join(dir, 'source');
      await this.storage.downloadToFile(note.audioKey, source);
      return source;
    });
  }

  /**
   * The link source (#1427): a `draft` note whose job carries an `https` URL.
   * The recording is fetched once through `safeFetch` — its bounded redirect
   * loop dials every hop through the guarded connector, so a name that resolves
   * private at runtime is refused even though create checked it — capped on the
   * streamed bytes and written to the attempt's temp file.
   *
   * The note is claimed **before** the object goes to the bucket, guarded on
   * `{ status: 'draft', audioKey: null }`: a reservation that landed while the
   * fetch ran wins, so the fetched object is never written over a key the
   * person has already reserved. A lost claim closes the job `done`, writes
   * nothing and bills nothing.
   *
   * The format comes from the link's own extension, else the response's
   * `Content-Type` (`noteExtensionFor`, the one function memos use); the stored
   * type is the format's own, never the header's string. A link whose name and
   * header say nothing notes take is the 2.2 `unsupportedFormat` refusal.
   */
  private async ingest(note: Note, jobId: string, url: string): Promise<void> {
    await this.attempt(note, jobId, 'fetching', async (dir, progress) => {
      const res = await safeFetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!res.ok || !res.body) throw new Error(t('error.note.audioUrlFailed'));
      const path = new URL(url).pathname;
      const ext = noteExtensionFor(path, res.headers.get('content-type') ?? '');
      if (!ext) {
        throw new UnsupportedMediaTypeException(
          t('error.note.unsupportedFormat', {
            filename: path.split('/').pop() || url,
            accepted: NOTE_FORMATS.map((format) => format.extension).join(', '),
          }),
        );
      }
      const source = join(dir, 'source');
      const bytes = await this.streamCapped(res.body, source);
      const audioKey = this.storage.noteObjectKey(note.ownerId, note.id, `source${ext}`);
      const contentType = noteContentTypeOf(ext);
      const claimed = await this.prisma.note.updateMany({
        where: { id: note.id, status: 'draft', audioKey: null },
        data: { status: 'transcribing', audioKey, contentType, sizeBytes: bytes, stage: null, error: null },
      });
      if (claimed.count === 0) {
        // A reservation won the note while the fetch ran: its bytes are the
        // person's, so nothing is written under a key it now names — and the
        // link is cleared, because no attempt of ours will use it again.
        await this.prisma.noteJob.update({
          where: { id: jobId },
          data: { status: 'done', completedAt: new Date(), payload: Prisma.DbNull },
        });
        return null;
      }
      await this.storage.putObjectFile(audioKey, source, contentType);
      // The object is in the bucket now, so a later failure is a transcription
      // failure and retryable. An upload that failed stays `fetching`: the
      // object never landed, and a retry would need the link this job no
      // longer means to keep.
      progress.stage = 'transcribing';
      return source;
    });
  }

  /**
   * One attempt at turning a recording into a transcript: the budget before any
   * byte, one temp dir per attempt, the bytes from `obtain`, and the shared
   * tail — probe, the minute ceiling, the speech call, and the settle (the
   * note's transcript and the job's outcome) in one transaction, then the
   * index and its guarded flip (#1395).
   *
   * `obtain` returns the local file to transcribe, or `null` when the work
   * stopped being needed — then nothing is billed and nothing is failed,
   * because the caller already closed the job. It reports the step it reached
   * through `progress.stage`: a link note stays `fetching` until its object has
   * landed in the bucket, and a failure from there on is `transcribing`.
   *
   * A failure writes no transcript. The note ends `failed` at
   * `progress.stage` with the server's own message, and the job carries the
   * message and no payload.
   *
   * The transcript's mentions are extracted and resolved **before** the settle
   * and written in its transaction (#1446): a note that becomes `ready` with
   * references that were never written would be a transcript whose mentions
   * nobody can find. An owner who can no longer be resolved keeps the note —
   * see {@link transcriptReferences} — while any other resolution failure fails
   * the attempt, because a half-read workspace must not pass for “no pages”.
   */
  private async attempt(
    note: Note,
    jobId: string,
    initialStage: Stage,
    obtain: (dir: string, progress: { stage: Stage }) => Promise<string | null>,
  ): Promise<void> {
    const { id: noteId, ownerId, workspaceId } = note;
    const started = Date.now();
    const progress = { stage: initialStage };
    // What the server has charged so far: the service bills each piece into
    // this box, so a later failure records the pieces already answered (#793).
    const bill: { costMicros: number | null } = { costMicros: 0 };
    let dir: string | undefined;
    let seconds = 0;
    let failure: string | undefined;
    /**
     * Whether the settle transaction committed — the index runs only then. The
     * `source === null` path (another attempt won the note) returns without one.
     */
    let committed = false;
    /** The audit job this attempt's settle created, if the claim won. */
    let auditJobId: string | null = null;
    try {
      // Before the download or the fetch: a refused budget costs nothing, so it
      // writes no usage row and hands out no bytes. An unfiled note has no
      // workspace to charge and is ungated (no personal quota before phase 8).
      if (workspaceId) await this.usage.assertWithinBudget(workspaceId, ownerId);
      // Inside the try, so a full disk settles the note `failed` instead of
      // escaping with the job stuck `running` and the note `transcribing`.
      dir = await mkdtemp(join(tmpdir(), 'note-'));
      const source = await obtain(dir, progress);
      if (source === null) return;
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
      // The voice rung (#1404, 3.2): the diarized labels compared against the
      // workspace's consenting profiles, written with the transcript in the
      // settle's own update. Best-effort — see `voiceMatches` — so a matcher
      // failure never costs a transcription that already succeeded.
      const matches = await this.voiceMatches(note, source, result.segments);
      const references = await this.transcriptReferences(note, result.segments);
      await this.prisma.$transaction(async (tx) => {
        const settled = await tx.note.updateMany({
          where: { id: noteId, status: 'transcribing' },
          data: {
            // #1395: `ready` follows the note's own index, in `indexSettled`
            // below — the transcript is searchable lexically before its chunks
            // exist, so a failed embed does not keep the note out of reach.
            status: 'indexing',
            transcript: result.segments as unknown as Prisma.InputJsonValue,
            // One machine answer per label, replaced whole on every run; 3.3
            // is the read that classifies `auto` vs `suggested`.
            speakerMatches: matches as unknown as Prisma.InputJsonValue,
            language: result.language,
            durationSeconds: Math.round(seconds),
            stage: null,
            error: null,
          },
        });
        // The note left `transcribing` while the call ran: the transcript must
        // not land on a row someone else has already settled.
        if (settled.count === 0) throw new Error(t('error.note.transcriptionFailed'));
        // The transcript and the mentions it names settle together: a settle
        // that rolled back leaves neither.
        await replaceMentionedReferences(tx, noteId, references);
        // The note is ready, so its audit starts here (#1438): the lease and
        // the job commit with the status move, and a lost claim means a
        // re-audit won the race — the note still becomes ready, with no second
        // job. Enqueued after the commit, below.
        auditJobId = (await claimAudit(tx, noteId, new Date())).jobId;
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
      committed = true;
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
    if (failure) await this.fail(noteId, jobId, failure, progress.stage);
    // The note's own index and its guarded flip, after the commit (#1395).
    if (committed) await this.indexSettled(noteId);
    // The audit job a settle created follows the commit, and a lost enqueue is
    // the outbox relay's — it must never fail a note that is already `ready`.
    if (!failure && auditJobId) await this.enqueueAudit(auditJobId, noteId);
  }

  /**
   * The note's voice rows (#1404, 3.2), or none. An unfiled note has no
   * workspace and therefore no profiles, so it writes none — and calls no
   * matcher. Any matcher failure is logged rather than failing a transcription
   * that already succeeded: the note keeps its transcript and its numbered
   * voices, the doc's fallback. The read that classifies `auto` vs `suggested`
   * out of `confidence`/`margin` is 3.3's.
   */
  private async voiceMatches(note: Note, file: string, segments: readonly NoteSegment[]): Promise<SpeakerMatch[]> {
    if (!note.workspaceId) return [];
    try {
      return await this.matcher.matches({
        workspaceId: note.workspaceId,
        file,
        segments,
        ownerId: note.ownerId,
        resource: { kind: 'note', id: note.id },
      });
    } catch (error) {
      this.logger.warn(`Note ${note.id}: voice matching failed: ${(error as Error).message}`);
      return [];
    }
  }

  /**
   * The vector half of a settle (#1395): write the note's chunks, then flip
   * `indexing → ready` with a guarded write.
   *
   * The flip is separate from the settle transaction because the chunks are a
   * second store: a note whose embed failed is still searchable by its own
   * words, so the failure is logged and the flip goes ahead. `count === 0`
   * means the note was deleted — or settled elsewhere — between the commit and
   * now: the chunks just written describe a note nobody can read, so they are
   * removed rather than left as orphans.
   *
   * The create path uses a plain `note.update` instead (decision: no competing
   * settle can exist for a row that request just inserted); here a retry or a
   * redelivery could, which is what the guard is for.
   */
  private async indexSettled(noteId: string): Promise<void> {
    await this.indexer.indexNote(noteId).catch((error: unknown) =>
      this.logger.warn(`note ${noteId}: index failed: ${(error as Error)?.message ?? String(error)}`),
    );
    const flipped = await this.prisma.note.updateMany({ where: { id: noteId, status: 'indexing' }, data: { status: 'ready' } });
    if (flipped.count === 0) {
      await this.indexer.deleteNote(noteId).catch((error: unknown) =>
        this.logger.warn(`note ${noteId}: chunk delete failed: ${(error as Error)?.message ?? String(error)}`),
      );
    }
  }

  /**
   * The mentions a fresh transcript names, resolved against the pages its owner
   * may open (#1446, docs/features/88 § Model).
   *
   * A **disabled** (or deleted) owner is not a failed transcription:
   * `principalFor` refuses that account with `ForbiddenException`, and
   * resolution is a convenience, not a right — so those mentions are written
   * unresolved (`file`/`url`, no ids) and the note still settles. **Only** that
   * class is caught: a membership or page read that fails any other way is an
   * outage, and the attempt fails rather than recording a half-read set as if
   * the owner could open nothing.
   *
   * A transcript with no mention costs no read: no membership enumeration, no
   * page query, no principal.
   */
  private async transcriptReferences(note: Note, segments: readonly NoteSegment[]): Promise<MentionedReferenceRow[]> {
    const mentions = extractMentionedReferences(segments);
    if (mentions.length === 0) return [];
    let principal: Principal | null;
    try {
      principal = await this.access.principalFor(note.ownerId, asLocale(note.locale));
    } catch (error) {
      if (!(error instanceof ForbiddenException)) throw error;
      principal = null;
    }
    return principal === null
      ? unresolvedMentionedReferences(mentions)
      : resolveMentionedReferences(this.prisma, this.permissions, principal, mentions);
  }

  /** The audit job row is already `queued`, so the relay re-sends what this loses. */
  private async enqueueAudit(jobId: string, noteId: string): Promise<void> {
    await this.notes.enqueue(jobId, noteId, NOTE_AUDIT_JOB).catch((error: unknown) =>
      this.logger.warn(`note ${noteId}: audit enqueue failed: ${(error as Error)?.message ?? String(error)}`),
    );
  }

  /**
   * Writes a fetched body to `path`, refusing the byte over `MEMO_MAX_BYTES`
   * while it streams — the plaud cap, so a large link is never held in the
   * heap. The refusal quotes the measured size, which is why the message is
   * built where the count is.
   */
  private async streamCapped(body: ReadableStream<Uint8Array>, path: string): Promise<number> {
    const max = this.maxBytes;
    let bytes = 0;
    const cap = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        bytes += chunk.length;
        done(
          bytes > max
            ? new PayloadTooLargeException(
                t('error.note.tooLarge', { size: formatBytes(bytes), limit: formatBytes(max) }),
              )
            : null,
          chunk,
        );
      },
    });
    await pipeline(Readable.fromWeb(body as never), cap, createWriteStream(path));
    return bytes;
  }

  /**
   * Writes the failure once, in one transaction with the note's and the job's
   * writes. The stage says what happened — `transcribing` is resumable by
   * `retry` (#1427), while `fetching` is not — the link was never stored, so
   * there is nothing to re-run against. The job's payload is cleared with
   * `DbNull`, because a link must not outlive the attempt that used it. No
   * transcript on this path.
   */
  private async fail(noteId: string, jobId: string, message: string, stage: Stage): Promise<void> {
    this.logger.warn(`Note ${noteId} failed at ${stage}: ${message}`);
    const error = message.slice(0, 1000);
    await this.prisma.$transaction(async (tx) => {
      await tx.note.updateMany({
        where: { id: noteId, status: { in: ['draft', 'transcribing'] } },
        data: { status: 'failed', stage, error },
      });
      await tx.noteJob.update({
        where: { id: jobId },
        data: { status: 'failed', error: { message: error }, completedAt: new Date(), payload: Prisma.DbNull },
      });
    });
  }
}

/** The link a job's payload carries, or null: anything else is not something this processor may dial. */
function payloadUrl(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { audioUrl } = value as { audioUrl?: unknown };
  return typeof audioUrl === 'string' && audioUrl !== '' ? audioUrl : null;
}
