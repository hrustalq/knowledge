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
// The provider is not registered in any module yet (#1908/#1916 owns the
// skill-package module), so no timer runs until a module owns it; `runOnce` is
// directly callable by tests with an explicit clock.
// ---------------------------------------------------------------------------
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';
import { Ticker } from '../common/ticker.js';
import { skillStagingPrefix } from './skill-storage.js';

/** How often an owning module's ticker runs the pass once it is registered. */
export const SKILL_STAGING_SWEEP_INTERVAL_MS = 60_000;

const SCANNED_STATUSES = ['pending-upload', 'staged'] as const;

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
   * `staged` and whose `expiresAt` is strictly before `now`, and return how
   * many rows this pass actually cancelled.
   *
   * The `findMany` is only a snapshot: an upload can move on (for example
   * `pending-upload` → `staged` with a renewed future expiry) before its turn.
   * Each row is therefore claimed first with a guarded `updateMany` whose
   * `where` pins the observed `status` and `expiresAt` while it is still due;
   * only a claim that reports `count === 1` owns the cancel. A row that moved
   * on matches nothing and is skipped, its objects never purged.
   *
   * For a claimed job that names both `workspaceId` and `installationId`, its
   * staging prefix is purged with a trailing `/` segment boundary after the
   * claim succeeds. A failed purge releases the claim back to the observed
   * status, expiry and error code so the next pass retries it. Staging keys
   * are structurally disjoint from every `versions/` prefix and are never
   * referenced by a version row. Jobs are never deleted, and no version or
   * installation row is read, updated or removed.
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
        expiresAt: true,
        errorCode: true,
        workspaceId: true,
        installationId: true,
      },
    });

    let cancelled = 0;
    for (const job of due) {
      if (job.expiresAt === null) continue;
      const claim = await this.prisma.skillImportJob.updateMany({
        where: { id: job.id, status: job.status, expiresAt: { equals: job.expiresAt, lt: now } },
        data: { status: 'cancelled', errorCode: 'staging-expired' },
      });
      if (claim.count === 0) continue;

      if (job.workspaceId !== null && job.installationId !== null) {
        try {
          await this.storage.purgePrefix(`${skillStagingPrefix(job.workspaceId, job.installationId, job.id)}/`);
        } catch (error) {
          try {
            await this.prisma.skillImportJob.updateMany({
              where: { id: job.id, status: 'cancelled', errorCode: 'staging-expired' },
              data: { status: job.status, errorCode: job.errorCode },
            });
          } catch {
            // The claim stays cancelled; a failed release can only leak
            // unreferenced staging objects, never a live version's bytes.
          }
          throw error;
        }
      }
      cancelled += claim.count;
    }
    return cancelled;
  }
}
