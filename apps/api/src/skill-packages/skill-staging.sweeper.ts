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
 * How long after the first purge a late-write recheck waits: one sweep tick.
 * A PUT that started before the presigned URL expired can complete after the
 * first purge; the next pass re-purges the staging prefix before the recheck
 * marker is cleared (#1908).
 */
export const SKILL_STAGING_RECHECK_DELAY_MS = SKILL_STAGING_SWEEP_INTERVAL_MS;

const SCANNED_STATUSES = ['pending-upload', 'staged'] as const;

/** Durable marker for a claimed job whose staging purge has not completed yet. */
export const SKILL_STAGING_CLEANUP_PENDING = 'staging-purge-pending';

/** Terminal marker once the staging prefix is purged (or was never present). */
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
   * `staged` and whose `expiresAt` is strictly before `now`, finish any
   * cleanup left pending by an interrupted pass, re-purge staging prefixes due
   * for their late-write recheck, and return how many rows this pass cancelled
   * or finished cleaning up.
   *
   * The `findMany` is only a snapshot: an upload can move on (for example
   * `pending-upload` → `staged` with a renewed future expiry) before its turn.
   * Each row is therefore claimed first with one guarded `updateMany` whose
   * `where` pins the observed `status` and the current due condition
   * (`expiresAt` still before `now`, evaluated by the database — never an
   * equality against a JS `Date` read back from PostgreSQL, whose
   * microseconds were truncated). Only a claim reporting `count === 1` owns
   * the cancel; a row that moved on matches nothing and is skipped, its
   * objects never purged.
   *
   * A claim sets `cancelled` with the distinct cleanup-pending marker before
   * touching storage; a job with no workspace id (a built-in target) has no
   * staging prefix and goes straight to the terminal `staging-expired` marker.
   * After the idempotent purge (trailing `/` segment boundary) succeeds, the
   * pending marker becomes `staging-expired` and a workspace job's
   * `stagingRecheckAfter` is set one tick ahead: a PUT that started before its
   * (now-capped) URL expired can still finish after this first purge, so a
   * delayed pass re-purges that prefix once more before clearing the marker
   * (#1908). A crash, lost acknowledgement or failed purge leaves the pending
   * marker, so a later pass retries the purge instead of the objects being
   * stranded outside the scan. The staging prefix comes from the job's own
   * workspace id and upload id only (not the nullable `installationId`), so an
   * installation deleted between claim and retry cannot lose the cleanup
   * location. Staging keys are structurally disjoint from every `versions/`
   * prefix and are never referenced by a version row. Jobs are never deleted,
   * and no version or installation row is read, updated or removed.
   */
  async runOnce(now: Date = new Date()): Promise<number> {
    const due = await this.prisma.skillImportJob.findMany({
      where: {
        status: { in: [...SCANNED_STATUSES] },
        expiresAt: { not: null, lt: now },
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
        where: { id: job.id, status: job.status, expiresAt: { not: null, lt: now } },
        data: purgeNeeded
          ? { status: 'cancelled', errorCode: SKILL_STAGING_CLEANUP_PENDING }
          : { status: 'cancelled', errorCode: SKILL_STAGING_EXPIRED },
      });
      if (claim.count === 0) continue;
      if (purgeNeeded) await this.finishClaimed(job, now);
      cancelled += claim.count;
    }

    // Retry claims whose purge was interrupted (crash, lost update
    // acknowledgement or a failed purge): they still carry the pending marker.
    const pending = await this.prisma.skillImportJob.findMany({
      where: { status: 'cancelled', errorCode: SKILL_STAGING_CLEANUP_PENDING },
      select: { id: true, workspaceId: true },
    });
    for (const job of pending) {
      cancelled += await this.finishClaimed(job, now);
    }

    // Delayed recheck for workspace prefixes: an upload started before its URL
    // expired can finish after the first purge. Purge once more after the
    // delay, then clear the durable marker (a failed purge keeps it due).
    const recheck = await this.prisma.skillImportJob.findMany({
      where: {
        status: 'cancelled',
        errorCode: SKILL_STAGING_EXPIRED,
        stagingRecheckAfter: { not: null, lte: now },
      },
      select: { id: true, workspaceId: true },
    });
    for (const job of recheck) {
      if (job.workspaceId !== null) {
        await this.storage.purgePrefix(`${skillStagingPrefix(job.workspaceId, job.id)}/`);
      }
      const done = await this.prisma.skillImportJob.updateMany({
        where: {
          id: job.id,
          status: 'cancelled',
          errorCode: SKILL_STAGING_EXPIRED,
          stagingRecheckAfter: { not: null, lte: now },
        },
        data: { stagingRecheckAfter: null },
      });
      cancelled += done.count;
    }
    return cancelled;
  }

  /**
   * Purge the staging prefix of a claimed job (idempotent; only the trailing
   * `/`-bounded `staging/` prefix is ever passed), replace its pending marker
   * with `staging-expired`, and — for a workspace job — arm its delayed
   * `stagingRecheckAfter` for the late-write pass (#1908). A purge or update
   * failure leaves the pending marker in place and rethrows, so a later pass
   * retries; returns 1 only when this call completed the marker transition.
   */
  private async finishClaimed(job: { id: string; workspaceId: string | null }, now: Date): Promise<number> {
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
              stagingRecheckAfter: new Date(now.getTime() + SKILL_STAGING_RECHECK_DELAY_MS),
            },
    });
    return done.count;
  }
}
