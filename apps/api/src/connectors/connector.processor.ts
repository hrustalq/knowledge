import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import type { Job } from 'bullmq';
import type { Env } from '../config/env.js';
import { EventsPublisher } from '../events/events.publisher.js';
import { asLocale } from '../i18n/locale.js';
import { t, withLocale } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CONNECTOR_QUEUE } from './connector.constants.js';
import { ConnectorAclService } from './connector-acl.service.js';
import {
  ConnectorProducer,
  type CodeJobData,
  type ConnectorAclJobData,
  type ConnectorJobData,
  type ConnectorTask,
} from './connector.producer.js';
import { CodeRepositoriesService } from './code-repositories.service.js';
import { ConnectorSyncService } from './connector-sync.service.js';
import { addToRun, ConnectorsService, NO_COUNTS } from './connectors.service.js';

/**
 * Runs one sync (docs/features/19, sliced by 26).
 *
 * Follows ImportProcessor exactly, including the two decisions that matter: the
 * row is claimed idempotently so a re-delivery cannot double-run, and a failure
 * is **written to the row rather than rethrown** — letting BullMQ retry would
 * re-run the same external calls against the same unchanged upstream.
 *
 * Feature 26 made the body a loop over budgeted slices instead of one call. The
 * run row is re-read between slices, which is the entire pause mechanism: the
 * API writes `paused`, and the next slice simply never starts. It is also what
 * lets a space larger than the sync timeout finish, by checkpointing and
 * re-enqueueing rather than being aborted.
 */
@Processor(CONNECTOR_QUEUE)
export class ConnectorProcessor extends WorkerHost {
  private readonly logger = new Logger(ConnectorProcessor.name);
  private readonly timeoutMs: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly connectors: ConnectorsService,
    private readonly sync: ConnectorSyncService,
    private readonly producer: ConnectorProducer,
    private readonly events: EventsPublisher,
    private readonly acl: ConnectorAclService,
    private readonly repositories: CodeRepositoriesService,
  ) {
    super();
    this.timeoutMs = this.config.get('CONNECTOR_SYNC_TIMEOUT_MS', { infer: true });
  }

  async process(job: Job<ConnectorJobData | ConnectorAclJobData | CodeJobData>): Promise<void> {
    if (job.name === 'code-index') {
      const { repositoryId, pendingId, scheduled } = job.data as CodeJobData;
      return this.repositories.index(repositoryId, pendingId, scheduled);
    }
    if (job.name === 'acl') return this.refreshAcl((job.data as ConnectorAclJobData).connectorId);
    const data = job.data as ConnectorJobData;
    const run = await this.prisma.connectorRun.findUnique({ where: { id: data.runId } });
    if (!run) {
      this.logger.warn(`Connector run ${data.runId} not found — skipping`);
      return;
    }
    const task = data.task;
    // Everything below runs in the language the connector was configured in.
    return withLocale(asLocale(run.locale), () =>
      task ? this.executeTask(run.id, task) : this.execute(run.id),
    );
  }

  /**
   * A scoped pass somebody asked for: fill these items, or write what is
   * approved (docs/features/26).
   *
   * Deliberately skips the `status: 'queued'` claim the run's own slices take.
   * A task does not advance the run and must be able to act on a *paused* one —
   * claiming it would un-pause the very walk the person stopped. Concurrency is
   * still safe: the per-item claim inside the batch helpers is the mutex.
   */
  private async executeTask(runId: string, task: ConnectorTask): Promise<void> {
    const run = await this.prisma.connectorRun.findUniqueOrThrow({ where: { id: runId } });
    if (run.status === 'cancelled' || run.completedAt !== null) {
      this.logger.log(`Connector run ${runId} is finished — dropping ${task.kind} task`);
      return;
    }

    const connector = await this.prisma.connector.findUnique({ where: { id: run.connectorId } });
    if (!connector) return;

    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), this.timeoutMs);
    const yieldAt = Date.now() + this.timeoutMs * 0.9;

    try {
      const next = await this.sync.runTask(connector, run, task, yieldAt, abort.signal);
      if (next) {
        await this.producer.enqueueTask(runId, next, String(Date.now()));
        this.logger.log(`Connector run ${runId} ${task.kind} task checkpointed and re-enqueued`);
      }
    } catch (err) {
      // Written to the run's warnings rather than failing it: a task is work
      // beside the run, and losing a fill must not mark a paused walk failed.
      const message = abort.signal.aborted
        ? t('error.connector.taskTimedOut', { task: task.kind, seconds: Math.round(this.timeoutMs / 1000) })
        : (err as Error).message;
      this.logger.error(`Connector run ${runId} ${task.kind} task failed: ${message}`);
      await this.warn(runId, message);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The ACL-only pass (#76). It has no run row to write a failure to, so a
   * failure is logged; `acl_synced_at` was stamped before the work, so the
   * connector is not retried until its next interval.
   */
  private async refreshAcl(connectorId: string): Promise<void> {
    const connector = await this.prisma.connector.findUnique({ where: { id: connectorId } });
    // A scope-paused child has no repository upstream, so there is no access
    // left to mirror. Its schedule resumes with the reconciler's resume.
    if (!connector || !connector.enabled || connector.scopePaused || connector.aclMode === 'off') return;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), this.timeoutMs);
    try {
      const totals = await withLocale(asLocale(connector.locale), () => this.acl.refresh(connector, abort.signal));
      this.logger.log({ msg: 'Connector ACL refreshed', connectorId, ...totals });
    } catch (err) {
      this.logger.warn({ msg: 'Connector ACL refresh failed', code: 'CONNECTOR_ACL_REFRESH_FAILED', connectorId, err });
    } finally {
      clearTimeout(timer);
    }
  }

  /** Append one warning to the run, leaving its status alone. */
  private async warn(runId: string, message: string): Promise<void> {
    await addToRun(this.prisma, runId, NO_COUNTS, [{ externalId: null, title: null, message: message.slice(0, 500) }]).catch(
      () => undefined,
    );
  }

  private async execute(runId: string): Promise<void> {
    // Guarded claim: only a queued run is ours to start, so a re-delivery of an
    // already-running job is a no-op rather than a second concurrent sync. A
    // resumed run is queued again by the API, so this covers continuations too.
    const claimed = await this.prisma.connectorRun.updateMany({
      where: { id: runId, status: 'queued' },
      data: { status: 'running', startedAt: new Date(), stage: null, progress: null, error: Prisma.DbNull },
    });
    if (claimed.count === 0) return;
    await this.releaseOrphanedItems(runId);

    const first = await this.prisma.connectorRun.findUniqueOrThrow({ where: { id: runId } });
    const connector = await this.prisma.connector.findUnique({ where: { id: first.connectorId } });
    if (!connector) {
      await this.fail(runId, 'the connector was deleted');
      return;
    }
    // Paused while this run waited in the queue: the repository left the
    // scope upstream, so executing would write pages for something gone. The
    // run is failed, not retried — a resume is the reconciler's decision.
    if (connector.scopePaused) {
      await this.fail(runId, t('error.connector.scopePaused'));
      return;
    }

    // Only the first slice announces the run; a continuation is the same run.
    if (first.phase === null) {
      await this.events.publish({
        workspaceId: first.workspaceId,
        type: 'connector.run.started',
        subjectId: connector.id,
        projectId: connector.projectId,
        title: connector.name,
      });
    }

    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), this.timeoutMs);
    // Leave room to checkpoint and re-enqueue before the abort fires, so a big
    // space continues in a fresh job instead of dying at the timeout.
    const yieldAt = Date.now() + this.timeoutMs * 0.9;

    try {
      for (;;) {
        // Re-read every slice: this is where a PAUSE or a CANCEL is noticed.
        // The API sets the status; the worker simply stops asking for more.
        const run = await this.prisma.connectorRun.findUnique({ where: { id: runId } });
        if (!run || run.status !== 'running') {
          this.logger.log(`Connector run ${runId} stopped: status is ${run?.status ?? 'gone'}`);
          return;
        }

        const step = await this.sync.run(connector, run, abort.signal);
        if (step.done) return;

        if (Date.now() > yieldAt) {
          // Fresh jobId, because the completed job blocks reuse of the original
          // — StaleSweeper.enqueueRetry's reasoning, applied to a continuation.
          const attempt = run.discovered + run.applied;
          // Guarded (#810): a PAUSE or CANCEL that landed mid-slice stands, and gets no continuation.
          const requeued = await this.prisma.connectorRun.updateMany({
            where: { id: runId, status: 'running' },
            data: { status: 'queued' },
          });
          if (requeued.count === 0) return;
          await this.producer.enqueueRetry(runId, String(attempt));
          this.logger.log(`Connector run ${runId} checkpointed and re-enqueued`);
          return;
        }
      }
    } catch (err) {
      const message = abort.signal.aborted
        ? `the sync exceeded ${Math.round(this.timeoutMs / 1000)}s and was stopped`
        : (err as Error).message;
      this.logger.error(`Connector run ${runId} failed: ${message}`);
      if (await this.fail(runId, message)) {
        await this.events.publish({
          workspaceId: first.workspaceId,
          type: 'connector.run.failed',
          subjectId: connector.id,
          projectId: connector.projectId,
          title: connector.name,
        });
      }
      // Deliberately swallowed: the row already carries the failure, and a
      // BullMQ retry would repeat an identical run against the same upstream.
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Items a dead slice claimed and never settled (#809), back to the state
   * their batch picks up: the phases select only `discovered` and `approved`,
   * so a stranded `fetching` / `applying` item was skipped and the run ended
   * `succeeded` without it. Re-applying is safe because `apply` commits the
   * page and the item's `applied` together. An item touched within one job's
   * lifetime may belong to a live task, so it is left alone.
   */
  private async releaseOrphanedItems(runId: string): Promise<void> {
    const updatedAt = { lt: new Date(Date.now() - this.timeoutMs) };
    await this.prisma.connectorRunItem.updateMany({
      where: { runId, status: 'fetching', updatedAt },
      data: { status: 'discovered' },
    });
    await this.prisma.connectorRunItem.updateMany({
      where: { runId, status: 'applying', updatedAt },
      data: { status: 'approved' },
    });
  }

  /** Guarded (#810): a run someone paused or cancelled stays so. True when this call failed it. */
  private async fail(runId: string, message: string): Promise<boolean> {
    const { count } = await this.prisma.connectorRun
      .updateMany({
        where: { id: runId, status: 'running' },
        data: {
          status: 'failed',
          stage: null,
          progress: null,
          error: { message: message.slice(0, 1000) },
          completedAt: new Date(),
        },
      })
      .catch(() => ({ count: 0 }));
    return count === 1;
  }
}
