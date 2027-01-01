import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';
import { CONNECTOR_QUEUE, CONNECTOR_SCOPE_QUEUE } from './connector.constants.js';

/**
 * A scoped pass that does **not** advance the run (docs/features/26).
 *
 * `fill` stages the named items; `apply` writes whatever is already approved.
 * Neither touches `status`, `phase` or `cursor`, which is what lets a paused
 * walk be worked with while staying paused with its frontier intact. The intent
 * rides on the job payload rather than on the row for the reason the ingestion
 * cascade carries `payload.reason='dependent-reindex'` there: the row is the
 * checkpoint, and a scoped pass must not be able to move it.
 */
export type ConnectorTask = { kind: 'fill'; itemIds: string[] } | { kind: 'apply' };

export interface CodeJobData { scheduled?: boolean; repositoryId: string; pendingId: string }

export interface ConnectorJobData {
  runId: string;
  task?: ConnectorTask;
}

/** An ACL-only refresh of one connector (#76): no run row, no content. Job name `acl`. */
export interface ConnectorAclJobData {
  connectorId: string;
}

/** One `connector_scope_runs` row to reconcile (#1663, session 2.2). Job name `scope.reconcile`. */
export interface ConnectorScopeJobData {
  runId: string;
}

@Injectable()
export class ConnectorProducer {
  constructor(
    @InjectQueue(CONNECTOR_QUEUE) private readonly queue: Queue<ConnectorJobData | ConnectorAclJobData | CodeJobData>,
    @InjectQueue(CONNECTOR_SCOPE_QUEUE) private readonly scopeQueue: Queue<ConnectorScopeJobData>,
  ) {}

  async enqueueCode(repositoryId: string, pendingId: string, scheduled = false) {
    await this.queue.add('code-index', { repositoryId, pendingId, scheduled }, {
      jobId: pendingId, attempts: 1, removeOnComplete: true, removeOnFail: 100,
    });
  }

  /**
   * jobId = connector_runs.id, so a double-enqueue collapses into one job.
   * attempts: 1 — a sync failure is recorded on the row and a blind retry would
   * re-run the same external calls (ImportProducer's reasoning).
   */
  async enqueue(runId: string, opts: { delayMs?: number } = {}): Promise<void> {
    await this.queue.add(
      'sync',
      { runId },
      {
        jobId: runId,
        attempts: 1,
        removeOnComplete: true,
        removeOnFail: false,
        // A one-shot delay, not a repeatable: the push debounce (docs/features/46)
        // holds the run queued so later pushes fold into it before it starts.
        ...(opts.delayMs ? { delay: opts.delayMs } : {}),
      },
    );
  }

  /** BullMQ keeps failed jobs, so a sweeper retry needs a fresh id. */
  async enqueueRetry(runId: string, salt: string): Promise<void> {
    await this.queue.add(
      'sync',
      { runId },
      { jobId: `${runId}#${salt}`, attempts: 1, removeOnComplete: true, removeOnFail: false },
    );
  }

  /**
   * A scoped pass over one run. Its jobId is namespaced by kind so it can never
   * collide with the run's own continuation — a fill asked for while the walk is
   * checkpointing must not be swallowed as a duplicate of it.
   */
  async enqueueTask(runId: string, task: ConnectorTask, salt: string): Promise<void> {
    await this.queue.add(
      'sync',
      { runId, task },
      { jobId: `${runId}#${task.kind}#${salt}`, attempts: 1, removeOnComplete: true, removeOnFail: false },
    );
  }

  /**
   * An ACL-only refresh (#76). One per connector at a time: the jobId is the
   * connector's, so the sweeper's due check and an admin's "sync access now"
   * collapse into one job while it waits, and a finished job is removed so the
   * next one can be queued.
   */
  async enqueueAcl(connectorId: string): Promise<void> {
    await this.queue.add(
      'acl',
      { connectorId },
      { jobId: `acl-${connectorId}`, attempts: 1, removeOnComplete: true, removeOnFail: true },
    );
  }

  /**
   * One reconcile run (#1663, session 2.2). jobId = `connector_scope_runs.id`,
   * so a double click, two API processes and the sweeper's healing re-enqueue
   * collapse into one job while a copy is still waiting. A failed job is kept
   * (`removeOnFail: false`): the run row already says why, and a retry would
   * list the same upstream against a credential that is still broken.
   */
  async enqueueScope(runId: string): Promise<void> {
    await this.scopeQueue.add(
      'scope.reconcile',
      { runId },
      { jobId: runId, attempts: 1, removeOnComplete: true, removeOnFail: false },
    );
  }
}
