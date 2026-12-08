import { Module } from '@nestjs/common';
import { EventsModule } from '../events/events.module.js';
import { ConnectorScopeProcessor } from './connector-scope.processor.js';
import { ConnectorProcessor } from './connector.processor.js';
import { ConnectorQueueModule } from './connector-queue.module.js';
import { ConnectorScopeSweeper } from './connector-scopes.sweeper.js';
import { ConnectorScheduleSweeper } from './connector-schedule.sweeper.js';
import { ConnectorsCoreModule } from './connectors-core.module.js';

/**
 * Worker only: the sync processor and its schedule sweeper, plus the scope
 * reconciler's processor and sweeper (#1663, session 2.2). The two processors
 * sit on two queues — `connector` and `connector-scope` — so neither consumes
 * the other's jobs.
 */
@Module({
  imports: [ConnectorsCoreModule, ConnectorQueueModule, EventsModule],
  providers: [ConnectorProcessor, ConnectorScheduleSweeper, ConnectorScopeProcessor, ConnectorScopeSweeper],
})
export class ConnectorWorkerModule {}
