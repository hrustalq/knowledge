// ---------------------------------------------------------------------------
// Abandoned skill staging sweeper (#1906, milestone 17 "Install and reuse
// Agent Skills across Knowledge agents", Phase 1 "Package format and access").
//
// A due check inside a fixed tick, never a cron (#820): the sweeper expires
// `skill_import_jobs` rows whose upload staged bytes and then outlived their
// `expiresAt`, purging only the staging prefix each job owns. A version
// prefix is never listed or purged here, so active versions and activation
// history (rollback) are untouched by construction. A job whose workspace
// id is null has no staging prefix and is still expired.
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
 * Maximum due late-write rechecks one pass claims and purges. A bounded,
 * ordered batch keeps recurring maintenance from occupying a sweep tick or
 * issuing unbounded serial storage calls; the next pass continues the rest.
 */
export const SKILL_STAGING_RECHECK_BATCH_SIZE = 100;

/**
 * Lease one prefix immediately before its purge. A crash makes that prefix
 * eligible again after one tick. Failed rechecks keep this later deadline
 * so they cannot monopolize the oldest slots in every batch.
 */
export const SKILL_STAGING_RECHECK_LEASE_MS = SKILL_STAGING_SWEEP_INTERVAL_MS;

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

/** Per-pass outcomes: newly expired/finished jobs and routine late-write rechecks stay separate. */
interface StagingSweepPass {
  expired: number;
  rechecked: number;
}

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
      const { expired, rechecked } = await this.runPass();
      if (expired > 0) this.logger.log(`expired ${expired} abandoned skill staging upload${expired === 1 ? '' : 's'}`);
      if (rechecked > 0) {
        this.logger.log(
          `rechecked ${rechecked} expired skill staging prefix${rechecked === 1 ? '' : 'es'} for late uploads`,
        );
      }
    });
  }

  /**
   * Run one pass and return only freshly expired/finished jobs, keeping
   * routine rechecks out of the expiry log count. Tests and callers that only
   * need the cancellation count use this; {@link runPass} returns both counts.
   */
  async runOnce(now?: Date): Promise<number> {
    return (await this.runPass(now)).expired;
  }

  /**
   * Cancel only rows still overdue in their observed state. A workspace job
   * owns its staging prefix even if its installation has since been removed.
   * Record the obligation before storage so interrupted purges are retried.
   * Only the winner of the pending → expired transition counts that cleanup.
   */
  private async runPass(now?: Date): Promise<StagingSweepPass> {
    const passAt = now ?? new Date();
    const clock = (): Date => now ?? new Date();
    const due = await this.prisma.skillImportJob.findMany({
      where: { status: { in: [...SCANNED_STATUSES] }, expiresAt: { not: null, lt: passAt } },
      select: { id: true, status: true, workspaceId: true },
    });

    let expired = 0;
    let rechecked = 0;
    const failures: unknown[] = [];
    for (const job of due) {
      const errorCode = job.workspaceId === null ? SKILL_STAGING_EXPIRED : SKILL_STAGING_CLEANUP_PENDING;
      const claim = await this.prisma.skillImportJob.updateMany({
        where: { id: job.id, status: job.status, expiresAt: { not: null, lt: passAt } },
        data: { status: 'cancelled', errorCode },
      });
      if (job.workspaceId === null) expired += claim.count;
    }

    // New and interrupted claims use the same lease. A second API instance
    // must not mistake a first purge still in progress for a crashed one.
    const select = { id: true, workspaceId: true, stagingRecheckAfter: true, stagingRecheckCount: true };
    const pending = await this.prisma.skillImportJob.findMany({
      where: { status: 'cancelled', errorCode: SKILL_STAGING_CLEANUP_PENDING },
      select,
    });
    for (const job of pending) {
      if (job.stagingRecheckAfter && job.stagingRecheckAfter > passAt) continue;
      try {
        expired += await this.purgeJob(job, SKILL_STAGING_CLEANUP_PENDING, passAt, clock);
      } catch (error) {
        failures.push(error);
      }
    }

    // A PUT started before URL expiry can finish after any purge. Revisit
    // old prefixes in due order, backing off to daily after early retries.
    const candidates = await this.prisma.skillImportJob.findMany({
      where: {
        status: 'cancelled',
        errorCode: SKILL_STAGING_EXPIRED,
        workspaceId: { not: null },
        stagingRecheckAfter: { not: null, lte: passAt },
      },
      select,
      orderBy: [{ stagingRecheckAfter: 'asc' }, { id: 'asc' }],
      take: SKILL_STAGING_RECHECK_BATCH_SIZE,
    });
    for (const job of candidates) {
      try {
        rechecked += await this.purgeJob(job, SKILL_STAGING_EXPIRED, passAt, clock);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, `skill staging sweep failed for ${failures.length} rows`);
    return { expired, rechecked };
  }

  /** Claim just before I/O so earlier rows cannot use up this row's lease. */
  private async purgeJob(
    job: { id: string; workspaceId: string | null; stagingRecheckAfter: Date | null; stagingRecheckCount: number },
    errorCode: typeof SKILL_STAGING_CLEANUP_PENDING | typeof SKILL_STAGING_EXPIRED,
    passAt: Date,
    clock: () => Date,
  ): Promise<number> {
    const jobs = this.prisma.skillImportJob;
    const guard = { id: job.id, status: 'cancelled', errorCode, stagingRecheckCount: job.stagingRecheckCount };
    if (job.workspaceId === null) {
      const done = await jobs.updateMany({ where: guard, data: { errorCode: SKILL_STAGING_EXPIRED } });
      return done.count;
    }
    const deadline = () => new Date(clock().getTime() + SKILL_STAGING_RECHECK_LEASE_MS);
    const owned = { ...guard, stagingRecheckAfter: deadline() };
    const due = job.stagingRecheckAfter === null ? null : { lte: passAt };
    const claim = await jobs.updateMany({
      where: { ...guard, stagingRecheckAfter: due },
      data: { stagingRecheckAfter: owned.stagingRecheckAfter },
    });
    if (!claim.count) return 0;

    // A single paginated purge can span multiple ticks. Renew only our own
    // lease and wait for any outstanding renewal before the final update.
    const heartbeat = new Ticker(this.logger);
    let renewal: Promise<void> | undefined;
    heartbeat.every(SKILL_STAGING_RECHECK_LEASE_MS / 3, () => {
      renewal ??= heartbeat.exclusive(async () => {
        const next = deadline();
        const renewed = await jobs.updateMany({ where: owned, data: { stagingRecheckAfter: next } });
        if (renewed.count) owned.stagingRecheckAfter = next;
        else heartbeat.stop();
      }).finally(() => { renewal = undefined; });
    });
    const first = errorCode === SKILL_STAGING_CLEANUP_PENDING;
    try {
      try {
        await this.storage.purgePrefix(`${skillStagingPrefix(job.workspaceId, job.id)}/`);
      } finally {
        heartbeat.stop();
        await renewal;
      }
    } catch (error) {
      // Pending cleanup has no batch limit and can retry immediately. A
      // failed recurring purge keeps its lease deadline behind older work.
      if (first) await jobs.updateMany({ where: owned, data: { stagingRecheckAfter: null } });
      throw error;
    }

    const count = first ? 0 : job.stagingRecheckCount + 1;
    const done = await jobs.updateMany({
      where: owned,
      data: {
        errorCode: SKILL_STAGING_EXPIRED,
        stagingRecheckAfter: new Date(clock().getTime() + nextStagingRecheckDelay(count)),
        stagingRecheckCount: count,
      },
    });
    return done.count;
  }
}
