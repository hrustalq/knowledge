import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { NoteErrorAnalysis } from '@knowledge/contracts';
import { Ticker } from '../common/ticker.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { readAuditDetails, replaceWorkspaceFindings, stampAudit } from './note-audit.persist.js';
import { AUDIT_SETTLE_GRACE_MS, NOTE_AUDIT_JOB, NOTE_RUN_PREFIX } from './notes.constants.js';

const SWEEP_INTERVAL_MS = 30_000;
const BATCH = 50;

/**
 * The audit lease's one clearer (#1438, docs/features/88 § Cross-workspace
 * audit). A re-audit request and a transcription settle both claim
 * `notes.audit_claimed_at` and queue a fan-out; the agent runs they create
 * settle asynchronously and the agent processor has **no completion hook**, so
 * nothing inside a pass knows it was the last one. The memo publish sweeper is
 * the repo's precedent for doing work after a run settles: a tick asks the
 * tables instead.
 *
 * A note's lease is cleared when **both** counters are zero — no `pending` or
 * `running` `note:` run and no `queued` or `running` audit job — and the lease
 * is older than {@link AUDIT_SETTLE_GRACE_MS}. The grace is what makes the
 * route's commit safe: the lease is written before the worker can fan out, so
 * a pass that looked a second later would otherwise see nothing queued and
 * free a lease a job is about to use. The job counter covers the window
 * between the commit and the first agent job, and it also covers a crashed
 * fan-out — though a job row left `running` by a dead worker is *not* cleared
 * here: the route retakes a lease older than `AUDIT_LEASE_MS` anyway, which is
 * what keeps one crash from freezing a note's audits forever.
 *
 * The clear is a guarded `updateMany` on the value this pass read: a re-audit
 * that moved the lease meanwhile owns it, and an unguarded write would free a
 * live pass. Worker-only, beside the processor that fans out.
 *
 * 3.4 (#1439) extends this pass to persist each settled workspace's findings
 * and to stamp `audited_at` — the same “the runs are over” signal, read once.
 * The cycle is identified by the **audit job's `payload.runIds`**, never by a
 * timestamp: the job row is the only record that ties one fan-out's runs
 * together (`agent_runs` are history), and a timestamp filter would re-persist
 * an old cycle forever once `audited_at` moved.
 *
 * A crash between a replace and the stamp is safe: the lease is still held, so
 * the next tick repeats the replace (delete + insert is idempotent) and stamps
 * once. A failed or cancelled run touches nothing — its workspace keeps the
 * previous set, because erasing a good one on a transient failure is the loss a
 * person cannot see.
 *
 * #1448: the note-level error analysis is one pass's, not a merge of every
 * pass's. Findings stay per workspace; the analysis follows the summary — the
 * pass in the note's filed workspace, else the first in plan order — so a filed
 * note's recap and its analysis never come from two different workspaces. That
 * pass having no reading leaves the column untouched (it replaces no findings
 * either); answering none clears it, because the column means “the last
 * successful pass's analysis”, not “one ever”.
 */
@Injectable()
export class NoteAuditSweeper implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NoteAuditSweeper.name);
  private readonly ticker = new Ticker(this.logger);

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit(): void {
    this.ticker.every(SWEEP_INTERVAL_MS, () => this.sweep());
  }

  onModuleDestroy(): void {
    this.ticker.stop();
  }

  async sweep(now = new Date()): Promise<void> {
    return this.ticker.exclusive(async () => {
      const leased = await this.prisma.note.findMany({
        // The grace is in the query: a lease the route has just committed is
        // never read, so a job that is about to exist cannot be orphaned.
        where: { auditClaimedAt: { not: null, lt: new Date(now.getTime() - AUDIT_SETTLE_GRACE_MS) } },
        select: { id: true, auditClaimedAt: true },
        // Newest eligible first: a lease that can never be cleared — a dead
        // `running` job the counters treat as live — is the oldest of its
        // batch, so it cannot sit at the front of every tick.
        orderBy: { auditClaimedAt: 'desc' },
        take: BATCH,
      });
      for (const note of leased) {
        const claimedAt = note.auditClaimedAt;
        if (!claimedAt) continue;
        const [runs, jobs] = await Promise.all([
          this.prisma.agentRun.count({
            where: { subjectKey: `${NOTE_RUN_PREFIX}${note.id}`, status: { in: ['pending', 'running'] } },
          }),
          this.prisma.noteJob.count({
            where: { noteId: note.id, type: NOTE_AUDIT_JOB, status: { in: ['queued', 'running'] } },
          }),
        ]);
        if (runs > 0 || jobs > 0) continue;
        await this.settle(note.id, claimedAt, now);
      }
    });
  }

  /**
   * One settled cycle: persist what the job's runs read, then stamp or clear.
   *
   * The lease is re-read first, and a value that is no longer the one this pass
   * batched abandons the note entirely — a newer request owns it, and
   * persisting the old cycle over it would overwrite fresh findings. Only after
   * that guard is the latest audit job read; its payload is the cycle's only
   * marker. `planned: 0`, a payload with no `runIds` (an older row, or a cycle
   * that read nothing) and a note with no job at all persist nothing and only
   * free the lease, guarded on the value this pass saw.
   */
  private async settle(noteId: string, claimedAt: Date, now: Date): Promise<void> {
    const fresh = await this.prisma.note.findUnique({
      where: { id: noteId },
      select: { auditClaimedAt: true, workspaceId: true },
    });
    if (!fresh?.auditClaimedAt || fresh.auditClaimedAt.getTime() !== claimedAt.getTime()) return;

    const job = await this.prisma.noteJob.findFirst({
      where: { noteId, type: NOTE_AUDIT_JOB },
      orderBy: { createdAt: 'desc' },
      select: { payload: true },
    });
    const payload = job?.payload ?? null;
    const runIds = runIdsOf(payload);
    if (plannedOf(payload) === 0 || !runIds) {
      await this.clearLease(noteId, claimedAt);
      return;
    }

    const rows = await this.prisma.agentRun.findMany({ where: { id: { in: runIds } } });
    const byId = new Map(rows.map((row) => [row.id, row]));
    let succeeded = 0;
    let summary: string | null = null;
    // The note-level analysis (#1448): what each succeeded pass's replace wrote,
    // keyed by run — a run with no reading has no entry, which is what leaves
    // the column untouched. `filed` is the plan-ordered succeeded list, because
    // the analysis belongs to the pass in the note's filed workspace.
    const written = new Map<string, NoteErrorAnalysis | null>();
    const filed: Array<{ id: string; workspaceId: string }> = [];
    // `runIds` order is the plan's order — the filed workspace first — so the
    // recap is the first succeeded pass's, not whichever row Postgres returned.
    for (const runId of runIds) {
      const run = byId.get(runId);
      if (!run || run.status !== 'succeeded') continue;
      succeeded += 1;
      filed.push({ id: run.id, workspaceId: run.workspaceId });
      if (summary === null && run.summary) summary = run.summary;
      // A succeeded pass that read nothing (no transcript, no model) carries no
      // `details.noteAudit`: it stamps the cycle but replaces nothing.
      if (readAuditDetails(run.details) === null) continue;
      const result = await replaceWorkspaceFindings(this.prisma, noteId, run);
      written.set(run.id, result.errorAnalysis);
    }

    if (succeeded === 0) {
      await this.clearLease(noteId, claimedAt);
      return;
    }
    // One pass owns the note-level analysis, the same one that supplies the
    // recap: the note's filed workspace, else the first pass in plan order. A
    // pass with no reading leaves the column as it was; one that answered none
    // clears it, and a failed or cancelled pass is not a candidate at all.
    const owner = filed.find((run) => run.workspaceId === fresh.workspaceId) ?? filed[0];
    const errorAnalysis = owner && written.has(owner.id) ? written.get(owner.id)! : undefined;
    await stampAudit(this.prisma, noteId, {
      claimedAt,
      auditedAt: now,
      summary,
      skipped: skippedWorkspacesOf(payload),
      errorAnalysis,
    });
  }

  /** The clear, always guarded on the value this pass read: a moved lease is its new owner's. */
  private async clearLease(noteId: string, claimedAt: Date): Promise<void> {
    await this.prisma.note.updateMany({
      where: { id: noteId, auditClaimedAt: claimedAt },
      data: { auditClaimedAt: null },
    });
  }
}

/** The plan's `planned: 0` marker for a cycle that fanned nothing out. */
function plannedOf(payload: unknown): number | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const planned = (payload as { planned?: unknown }).planned;
  return typeof planned === 'number' ? planned : null;
}

/** The run ids a fan-out wrote, or null when the row carries none (an older payload, a `planned: 0` one). */
function runIdsOf(payload: unknown): string[] | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const runIds = (payload as { runIds?: unknown }).runIds;
  if (!Array.isArray(runIds) || runIds.length === 0) return null;
  return runIds.every((id): id is string => typeof id === 'string') ? runIds : null;
}

/** The workspaces a capped pass did not read; an older row that only carries a count reads as none. */
function skippedWorkspacesOf(payload: unknown): string[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return [];
  const skipped = (payload as { skippedWorkspaces?: unknown }).skippedWorkspaces;
  return Array.isArray(skipped) ? skipped.filter((id): id is string => typeof id === 'string') : [];
}
