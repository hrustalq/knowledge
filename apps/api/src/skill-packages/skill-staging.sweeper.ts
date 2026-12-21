// ---------------------------------------------------------------------------
// Abandoned skill staging sweeper (#1906, milestone 17 "Install and reuse
// Agent Skills across Knowledge agents", Phase 1 "Package format and access").
//
// A due check inside a fixed tick, never a cron (#820): the sweeper expires
// `skill_import_jobs` rows whose upload staged bytes and then outlived their
// `expiresAt`, purging only the staging prefix each job owns. A version
// prefix is never listed or purged here, so active versions and activation
// history (rollback) are untouched by construction. A job whose installation
// or workspace id is null has no staging prefix and is still expired.
//
// `SkillImportsModule` registers the provider, so the upload routes and their
// cleanup start together; `runOnce` stays directly callable by tests with an
// explicit clock. The durable markers are exported because a failed text
// reservation records the same cleanup obligation (#1908).
// ---------------------------------------------------------------------------
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';
import { Ticker } from '../common/ticker.js';
import { skillStagingPrefix } from './skill-storage.js';

/** How often an owning module's ticker runs the pass once it is registered. */
export const SKILL_STAGING_SWEEP_INTERVAL_MS = 60_000;

/**
 * Delay before the first late-write recheck after a claim's first purge: one
 * sweep tick. Later follow-up rechecks stay on this cadence for the first
 * passes and then back off, repeating daily forever, so cleanup eligibility
 * is never cleared (#1908, review pass 4).
 */
export const SKILL_STAGING_RECHECK_DELAY_MS = SKILL_STAGING_SWEEP_INTERVAL_MS;

/**
 * Follow-up recheck delays indexed by the incremented `stagingRecheckCount`
 * (1-based): three more one-minute follow-ups after the first delayed pass,
 * then 5 m, 15 m, 1 h, 6 h and a daily cadence forever. Advancing the marker
 * instead of clearing it keeps any PUT that outlasts earlier passes eligible
 * for cleanup; only staging prefixes are ever purged (#1908, review pass 4).
 */
const SKILL_STAGING_RECHECK_FOLLOWUP_DELAYS_MS = [
  SKILL_STAGING_RECHECK_DELAY_MS,
  SKILL_STAGING_RECHECK_DELAY_MS,
  SKILL_STAGING_RECHECK_DELAY_MS,
  5 * 60_000,
  15 * 60_000,
  60 * 60_000,
  6 * 60 * 60_000,
  24 * 60 * 60_000,
] as const;

/**
 * Delay before the next late-write recheck after `completedRechecks`
 * completed delayed passes: one-minute follow-ups first, then the backoff
 * sequence above, and daily once the sequence is exhausted.
 */
function nextStagingRecheckDelay(completedRechecks: number): number {
  const index = completedRechecks - 1;
  if (index < 0) return SKILL_STAGING_RECHECK_DELAY_MS;
  return (
    SKILL_STAGING_RECHECK_FOLLOWUP_DELAYS_MS[index] ??
    SKILL_STAGING_RECHECK_FOLLOWUP_DELAYS_MS[SKILL_STAGING_RECHECK_FOLLOWUP_DELAYS_MS.length - 1]!
  );
}

const SCANNED_STATUSES = ['pending-upload', 'staged'] as const;

/** Durable marker for a claimed job whose staging purge has not completed yet. */
export const SKILL_STAGING_CLEANUP_PENDING = 'staging-purge-pending';

/** Marker once the staging prefix is purged; workspace jobs keep a recurring recheck. */
export const SKILL_STAGING_EXPIRED = 'staging-expired';

@Injectable()
export class SkillStagingSweeper implements OnModuleInit, OnModuleDestroy {
  private readonly ticker: Ticker;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly logger: Logger,
  ) {
    this.ticker = new Ticker(logger);
  }

  onModuleInit(): void {
    this.ticker.every(SKILL_STAGING_SWEEP_INTERVAL_MS, () => this.sweep());
  }

  onModuleDestroy(): void {
    this.ticker.stop();
  }

  /** One ticked pass, serialised by the ticker's in-flight flag. */
  async sweep(): Promise<void> {
    return this.ticker.exclusive(async () => {
      const expired = await this.runOnce();
      if (expired > 0) this.logger.log(`expired ${expired} abandoned skill staging upload${expired === 1 ? '' : 's'}`);
    });
  }

  /**
   * Expire every `skill_import_jobs` row that is still `pending-upload` or
   * `staged` and whose `expiresAt` is strictly before the sweep clock (the
   * explicit `now`, or the pass start in production), finish any cleanup left
   * pending by an interrupted pass, re-purge every workspace staging prefix
   * whose durable late-write recheck is due, and return how many rows this
   * pass cancelled or finished cleaning up.
   *
   * The `findMany` is only a snapshot: an upload can move on (for example
   * `pending-upload` → `staged` with a renewed future expiry) before its turn.
   * Each row is therefore claimed first with one guarded `updateMany` whose
   * `where` pins the observed `status` and the current due condition
   * (`expiresAt` still before the clock, evaluated by the database — never an
   * equality against a JS `Date` read back from PostgreSQL, whose
   * microseconds were truncated). Only a claim reporting `count === 1` owns
   * the cancel; a row that moved on matches nothing and is skipped, its
   * objects never purged.
   *
   * A claim sets `cancelled` with the distinct cleanup-pending marker before
   * touching storage; a job with no workspace id (a built-in target) has no
   * staging prefix and goes straight to the `staging-expired` marker. After
   * the idempotent purge (trailing `/` segment boundary) succeeds, the pending
   * marker becomes `staging-expired` and a workspace job gets its first
   * `stagingRecheckAfter` one minute after the purge actually completed (when
   * no clock is injected, each purge samples completion time rather than the
   * start of the sweep, so a long pass cannot shorten the delay — #1908
   * review pass 4). A PUT that started before its (now-capped) URL expired can
   * still finish after the first purge, so every due `staging-expired`
   * workspace job is purged again and its marker is advanced — never cleared —
   * with `stagingRecheckCount` driving the follow-up schedule: one-minute
   * follow-ups first, then 5 m, 15 m, 1 h, 6 h and a daily cadence forever.
   * Cleanup eligibility therefore never ends, no matter how long an in-flight
   * PUT takes; this is the application-level lifecycle backstop for staging
   * prefixes. A crash, lost acknowledgement or failed purge leaves the pending
   * marker, so a later pass retries the purge instead of the objects being
   * stranded outside the scan. The staging prefix comes from the job's own
   * workspace id and upload id only (not the nullable `installationId`), so an
   * installation deleted between claim and retry cannot lose the cleanup
   * location. Staging keys are structurally disjoint from every `versions/`
   * prefix and are never referenced by a version row. Jobs are never deleted,
   * and no version or installation row is read, updated or removed.
   */
  async runOnce(now?: Date): Promise<number> {
    const passAt = now ?? new Date();
    // The explicit clock is for deterministic callers/tests; production
    // samples the real completion time after each purge so the delay is
    // measured from the purge, not from the start of the sweep.
    const completedAt = (): Date => now ?? new Date();
    const due = await this.prisma.skillImportJob.findMany({
      where: {
        status: { in: [...SCANNED_STATUSES] },
        expiresAt: { not: null, lt: passAt },
      },
      select: {
        id: true,
        status: true,
        workspaceId: true,
      },
    });

    let cancelled = 0;
    for (const job of due) {
      const purgeNeeded = job.workspaceId !== null;
      const claim = await this.prisma.skillImportJob.updateMany({
        where: { id: job.id, status: job.status, expiresAt: { not: null, lt: passAt } },
        data: purgeNeeded
          ? { status: 'cancelled', errorCode: SKILL_STAGING_CLEANUP_PENDING }
          : { status: 'cancelled', errorCode: SKILL_STAGING_EXPIRED },
      });
      if (claim.count === 0) continue;
      if (purgeNeeded) await this.finishClaimed(job, completedAt);
      cancelled += claim.count;
    }

    // Retry claims whose purge was interrupted (crash, lost update
    // acknowledgement or a failed purge): they still carry the pending marker.
    const pending = await this.prisma.skillImportJob.findMany({
      where: { status: 'cancelled', errorCode: SKILL_STAGING_CLEANUP_PENDING },
      select: { id: true, workspaceId: true },
    });
    for (const job of pending) {
      cancelled += await this.finishClaimed(job, completedAt);
    }

    // Recurring delayed rechecks for workspace prefixes: an upload started
    // before its URL expired can finish after one or more purges. Purge again
    // and advance the marker (never clear it) on the backoff schedule, so late
    // writes however delayed are eventually removed while version prefixes
    // stay untouched.
    const recheck = await this.prisma.skillImportJob.findMany({
      where: {
        status: 'cancelled',
        errorCode: SKILL_STAGING_EXPIRED,
        stagingRecheckAfter: { not: null, lte: passAt },
      },
      select: { id: true, workspaceId: true, stagingRecheckCount: true },
    });
    for (const job of recheck) {
      if (job.workspaceId !== null) {
        await this.storage.purgePrefix(`${skillStagingPrefix(job.workspaceId, job.id)}/`);
      }
      const completedRechecks = job.stagingRecheckCount + 1;
      const done = await this.prisma.skillImportJob.updateMany({
        where: {
          id: job.id,
          status: 'cancelled',
          errorCode: SKILL_STAGING_EXPIRED,
          stagingRecheckCount: job.stagingRecheckCount,
          stagingRecheckAfter: { not: null, lte: passAt },
        },
        data: {
          stagingRecheckAfter: new Date(completedAt().getTime() + nextStagingRecheckDelay(completedRechecks)),
          stagingRecheckCount: completedRechecks,
        },
      });
      cancelled += done.count;
    }
    return cancelled;
  }

  /**
   * Purge the staging prefix of a claimed job (idempotent; only the trailing
   * `/`-bounded `staging/` prefix is ever passed), replace its pending marker
   * with `staging-expired`, and — for a workspace job — arm its first
   * recurring `stagingRecheckAfter` one minute after the purge completed
   * (#1908). A purge or update failure leaves the pending marker in place and
   * rethrows, so a later pass retries; returns 1 only when this call completed
   * the marker transition.
   */
  private async finishClaimed(job: { id: string; workspaceId: string | null }, completedAt: () => Date): Promise<number> {
    if (job.workspaceId !== null) {
      await this.storage.purgePrefix(`${skillStagingPrefix(job.workspaceId, job.id)}/`);
    }
    const done = await this.prisma.skillImportJob.updateMany({
      where: { id: job.id, status: 'cancelled', errorCode: SKILL_STAGING_CLEANUP_PENDING },
      data:
        job.workspaceId === null
          ? { errorCode: SKILL_STAGING_EXPIRED }
          : {
              errorCode: SKILL_STAGING_EXPIRED,
              stagingRecheckAfter: new Date(completedAt().getTime() + SKILL_STAGING_RECHECK_DELAY_MS),
              stagingRecheckCount: 0,
            },
    });
    return done.count;
  }
}
