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
 * Maximum due late-write rechecks one pass claims and purges. A bounded,
 * ordered batch keeps recurring maintenance from occupying a sweep tick or
 * issuing unbounded serial storage calls; the next pass continues the rest.
 */
export const SKILL_STAGING_RECHECK_BATCH_SIZE = 100;

/**
 * Recoverable lease for one claimed recheck, one sweep tick. A claim advances
 * `stagingRecheckAfter` to this deadline before calling storage, so another
 * instance skips the row; a crash leaves it due again after the lease and a
 * failed purge releases it back to its original due time immediately.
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
   * routine rechecks out of the upsert log count. Tests and callers that only
   * need the cancellation count use this; {@link runPass} returns both counts.
   */
  async runOnce(now?: Date): Promise<number> {
    return (await this.runPass(now)).expired;
  }

  /**
   * Expire every `skill_import_jobs` row that is still `pending-upload` or
   * `staged` and whose `expiresAt` is strictly before the sweep clock (the
   * explicit `now`, or the pass start in production), finish any cleanup left
   * pending by an interrupted pass, re-purge a bounded, ordered batch of
   * workspace staging prefixes whose recurring late-write recheck is due, and
   * return the newly expired/finished count separately from routine rechecks.
   *
   * Late-write rechecks are claimed in one atomic `updateManyAndReturn` with a
   * recoverable lease (one sweep tick) before any storage call: concurrent
   * API instances see the leased marker and cannot purge the same prefix, and
   * a crashed claim becomes due again once its lease expires. The batch is
   * ordered by `(stagingRecheckAfter, id)`, limited to
   * {@link SKILL_STAGING_RECHECK_BATCH_SIZE}, and backed by
   * `skill_import_jobs_status_error_code_staging_recheck_after_id_idx`; later
   * passes pick up the rest. A failed purge releases the lease back to the
   * original due time, keeps that row eligible, continues the other rows, and
   * is reported (alone, or with other failures in an `AggregateError`) only
   * after the whole pass has run.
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
  private async runPass(now?: Date): Promise<StagingSweepPass> {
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

    let expired = 0;
    let rechecked = 0;
    const failures: unknown[] = [];
    const failedDue = new Set<string>();
    for (const job of due) {
      const purgeNeeded = job.workspaceId !== null;
      const claim = await this.prisma.skillImportJob.updateMany({
        where: { id: job.id, status: job.status, expiresAt: { not: null, lt: passAt } },
        data: purgeNeeded
          ? { status: 'cancelled', errorCode: SKILL_STAGING_CLEANUP_PENDING }
          : { status: 'cancelled', errorCode: SKILL_STAGING_EXPIRED },
      });
      if (claim.count === 0) continue;
      expired += claim.count;
      if (purgeNeeded) {
        try {
          await this.finishClaimed(job, completedAt);
        } catch (error) {
          // The claim stays pending and eligible next pass; keep processing
          // unrelated rows and report the failure at the end of the pass.
          failedDue.add(job.id);
          failures.push(error);
        }
      }
    }

    // Retry claims whose purge was interrupted (crash, lost update
    // acknowledgement or a failed purge): they still carry the pending marker.
    const pending = await this.prisma.skillImportJob.findMany({
      where: { status: 'cancelled', errorCode: SKILL_STAGING_CLEANUP_PENDING },
      select: { id: true, workspaceId: true },
    });
    for (const job of pending) {
      // A job whose first purge failed earlier in this pass waits for the next
      // pass instead of being retried immediately after its failure.
      if (failedDue.has(job.id)) continue;
      try {
        expired += await this.finishClaimed(job, completedAt);
      } catch (error) {
        failures.push(error);
      }
    }

    // Recurring delayed rechecks for workspace prefixes: an upload started
    // before its URL expired can finish after one or more purges. Fetch an
    // ordered, bounded batch, claim its rows with a recoverable lease before
    // touching storage (so concurrent instances cannot purge the same prefix),
    // then purge and advance each marker without clearing it.
    const candidates = await this.prisma.skillImportJob.findMany({
      where: {
        status: 'cancelled',
        errorCode: SKILL_STAGING_EXPIRED,
        workspaceId: { not: null },
        stagingRecheckAfter: { not: null, lte: passAt },
      },
      select: { id: true, stagingRecheckAfter: true },
      orderBy: [{ stagingRecheckAfter: 'asc' }, { id: 'asc' }],
      take: SKILL_STAGING_RECHECK_BATCH_SIZE,
    });
    if (candidates.length > 0) {
      const order = new Map(candidates.map((candidate, index) => [candidate.id, index]));
      const originalDue = new Map(candidates.map((candidate) => [candidate.id, candidate.stagingRecheckAfter]));
      const leaseUntil = new Date(completedAt().getTime() + SKILL_STAGING_RECHECK_LEASE_MS);
      const claimed = await this.prisma.skillImportJob.updateManyAndReturn({
        where: {
          id: { in: candidates.map((candidate) => candidate.id) },
          status: 'cancelled',
          errorCode: SKILL_STAGING_EXPIRED,
          workspaceId: { not: null },
          stagingRecheckAfter: { not: null, lte: passAt },
        },
        data: { stagingRecheckAfter: leaseUntil },
        select: { id: true, workspaceId: true, stagingRecheckCount: true },
      });
      claimed.sort((left, right) => (order.get(left.id) ?? 0) - (order.get(right.id) ?? 0));
      for (const job of claimed) {
        if (job.workspaceId === null) continue;
        try {
          await this.storage.purgePrefix(`${skillStagingPrefix(job.workspaceId, job.id)}/`);
        } catch (error) {
          failures.push(error);
          // Release the lease back to its original due time so the next pass
          // retries this row instead of waiting out the lease; other rows in
          // this batch were still processed.
          try {
            await this.prisma.skillImportJob.updateMany({
              where: {
                id: job.id,
                status: 'cancelled',
                errorCode: SKILL_STAGING_EXPIRED,
                stagingRecheckCount: job.stagingRecheckCount,
                stagingRecheckAfter: leaseUntil,
              },
              data: { stagingRecheckAfter: originalDue.get(job.id) ?? passAt },
            });
          } catch (releaseError) {
            failures.push(releaseError);
          }
          continue;
        }
        const completedRechecks = job.stagingRecheckCount + 1;
        const done = await this.prisma.skillImportJob.updateMany({
          where: {
            id: job.id,
            status: 'cancelled',
            errorCode: SKILL_STAGING_EXPIRED,
            stagingRecheckCount: job.stagingRecheckCount,
            stagingRecheckAfter: leaseUntil,
          },
          data: {
            stagingRecheckAfter: new Date(completedAt().getTime() + nextStagingRecheckDelay(completedRechecks)),
            stagingRecheckCount: completedRechecks,
          },
        });
        rechecked += done.count;
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, `skill staging sweep failed for ${failures.length} rows`);
    return { expired, rechecked };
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
