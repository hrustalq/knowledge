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
   * For a job that names both `workspaceId` and `installationId`, its staging
   * prefix is purged before the guarded update. That is safe even if the job
   * moved on concurrently: staging keys are structurally disjoint from every
   * `versions/` prefix and are never referenced by a version row. The guarded
   * `updateMany` (same status set) decides whether the row becomes `cancelled`
   * with `error_code = 'staging-expired'`; only the rows it reports as updated
   * are counted. Jobs are never deleted, and no version or installation row is
   * read, updated or removed.
   */
  async runOnce(now: Date = new Date()): Promise<number> {
    const due = await this.prisma.skillImportJob.findMany({
      where: {
        status: { in: [...SCANNED_STATUSES] },
        expiresAt: { not: null, lt: now },
      },
      select: { id: true, workspaceId: true, installationId: true },
    });

    let cancelled = 0;
    for (const job of due) {
      if (job.workspaceId !== null && job.installationId !== null) {
        await this.storage.purgePrefix(skillStagingPrefix(job.workspaceId, job.installationId, job.id));
      }
      const result = await this.prisma.skillImportJob.updateMany({
        where: { id: job.id, status: { in: [...SCANNED_STATUSES] } },
        data: { status: 'cancelled', errorCode: 'staging-expired' },
      });
      cancelled += result.count;
    }
    return cancelled;
  }
}
