import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import type { ConnectorScopeRunError } from '@knowledge/contracts';
import { Ticker } from '../common/ticker.js';
import type { Env } from '../config/env.js';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SCOPE_QUEUED_STALE_MS, SCOPE_RUN_LEASE_MS } from './connector-scopes.constants.js';
import { ConnectorScopeRunsService } from './connector-scopes.runs.js';
import { ConnectorProducer } from './connector.producer.js';

const SWEEP_INTERVAL_MS = 60_000;
/** Rows one tick handles. A backlog drains over several ticks, not in one unbounded pass. */
const BATCH = 20;

/**
 * The scope sweeper (#1663, session 2.2), the worker's side of reconciliation.
 *
 * Three passes, in this order. A `queued` run older than `SCOPE_QUEUED_STALE_MS`
 * is re-enqueued under its own id (a live job absorbs it, a lost one is healed).
 * A `running` run whose `started_at` is older than the lease is failed and its
 * scope's lease released — the alternative is a scope nobody can ever reconcile
 * again. Then an enabled scope whose interval has elapsed is started.
 *
 * It never enqueues a child sync. The scope's job is discovery; syncing a new
 * child is the card's **Sync now** and the child's own schedule.
 */
@Injectable()
export class ConnectorScopeSweeper implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ConnectorScopeSweeper.name);
  private readonly ticker = new Ticker(this.logger);
  private schedulesEnabled = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly runs: ConnectorScopeRunsService,
    private readonly producer: ConnectorProducer,
    private readonly config: ConfigService<Env, true>,
  ) {}

  onModuleInit(): void {
    // The same switch the connector schedules honour: an operator who turned
    // scheduled work off does not expect a second kind of it to keep running.
    this.schedulesEnabled = this.config.get('CONNECTOR_SCHEDULE_ENABLED', { infer: true });
    if (!this.schedulesEnabled) {
      this.logger.log('Scope schedules disabled (CONNECTOR_SCHEDULE_ENABLED=false); run recovery stays on');
    }
    this.ticker.every(SWEEP_INTERVAL_MS, () => this.sweep());
  }

  onModuleDestroy(): void {
    this.ticker.stop();
  }

  async sweep(): Promise<void> {
    return this.ticker.exclusive(async () => {
      await this.relayQueued();
      await this.failStale();
      if (!this.schedulesEnabled) return;
      await this.reconcileDue();
    });
  }

  /** A queued run whose job went missing: re-add it under its own id. */
  private async relayQueued(): Promise<void> {
    const cutoff = new Date(Date.now() - SCOPE_QUEUED_STALE_MS);
    const stale = await this.prisma.connectorScopeRun.findMany({
      where: { status: 'queued', createdAt: { lt: cutoff } },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: BATCH,
    });
    for (const run of stale) {
      this.logger.log(`Re-enqueueing stale queued scope run ${run.id}`);
      await this.producer
        .enqueueScope(run.id)
        .catch((err: unknown) => this.logger.warn({ msg: 'Stale scope run could not be re-enqueued', runId: run.id, err }));
    }
  }

  /**
   * A running run past its lease. The guarded write is what decides: a worker
   * that settles the row between the read and the update keeps its verdict, and
   * only a run this pass actually failed releases the scope's lease.
   */
  private async failStale(): Promise<void> {
    const cutoff = new Date(Date.now() - SCOPE_RUN_LEASE_MS);
    const stale = await this.prisma.connectorScopeRun.findMany({
      where: { status: 'running', startedAt: { lt: cutoff } },
      select: { id: true, scopeId: true },
      orderBy: { startedAt: 'asc' },
      take: BATCH,
    });
    for (const run of stale) {
      const errors: ConnectorScopeRunError[] = [{ externalId: null, message: t('error.connectorScope.staleRun') }];
      const { count } = await this.prisma.connectorScopeRun.updateMany({
        where: { id: run.id, status: 'running' },
        data: {
          status: 'failed',
          errors: errors as unknown as Prisma.InputJsonValue,
          finishedAt: new Date(),
        },
      });
      if (count === 0) continue;
      this.logger.warn(`Scope run ${run.id} outlived its lease — failed`);
      await this.prisma.connectorScope
        .update({ where: { id: run.scopeId }, data: { lockedAt: null, lastReconciledAt: new Date() } })
        .catch((err: unknown) => this.logger.warn({ msg: 'Scope lease could not be released', scopeId: run.scopeId, err }));
    }
  }

  /**
   * Due scopes. `sync_interval_minutes = null` is manual-only and never
   * selected; the per-row arithmetic is in memory because each scope has its
   * own interval. `start` applies the one-in-flight rule itself, so a scope
   * with a run already up is a cheap no-op.
   */
  private async reconcileDue(): Promise<void> {
    const scopes = await this.prisma.connectorScope.findMany({
      where: { enabled: true, syncIntervalMinutes: { not: null } },
      select: { id: true, syncIntervalMinutes: true, lastReconciledAt: true },
      take: BATCH,
    });
    const now = Date.now();
    for (const scope of scopes) {
      const interval = (scope.syncIntervalMinutes ?? 0) * 60_000;
      if (interval <= 0) continue;
      const last = scope.lastReconciledAt?.getTime() ?? 0;
      if (last + interval > now) continue;
      try {
        await this.runs.start(scope.id);
      } catch (err) {
        // Non-fatal by design, and logged: a disabled scope and a real failure
        // are indistinguishable from here otherwise.
        this.logger.warn({
          msg: 'Scheduled scope reconcile could not start',
          code: 'SCOPE_RECONCILE_FAILED',
          scopeId: scope.id,
          err,
        });
      }
    }
  }
}
