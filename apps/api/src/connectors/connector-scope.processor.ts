import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import { CONNECTOR_SCOPE_QUEUE } from './connector.constants.js';
import { ConnectorScopeReconciler } from './connector-scopes.reconciler.js';
import type { ConnectorScopeJobData } from './connector.producer.js';

/**
 * Consumes `scope.reconcile` (#1663, session 2.2). A queue of its own, so this
 * processor never competes with `ConnectorProcessor` for `sync` jobs.
 *
 * Thin on purpose: the run row is the work (claim, list, apply, settle), and a
 * job whose run is gone is a no-op inside the reconciler's guarded claim.
 */
@Processor(CONNECTOR_SCOPE_QUEUE)
export class ConnectorScopeProcessor extends WorkerHost {
  constructor(private readonly reconciler: ConnectorScopeReconciler) {
    super();
  }

  async process(job: Job<ConnectorScopeJobData>): Promise<void> {
    await this.reconciler.run(job.data.runId);
  }
}
