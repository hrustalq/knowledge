import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Ticker } from '../common/ticker.js';
import { PrismaService } from '../prisma/prisma.service.js';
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
        // Guarded on what this pass read: a lease a new request moved is its own.
        await this.prisma.note.updateMany({
          where: { id: note.id, auditClaimedAt: claimedAt },
          data: { auditClaimedAt: null },
        });
      }
    });
  }
}
