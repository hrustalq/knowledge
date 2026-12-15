import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { IngestionModule } from '../ingestion/ingestion.module.js';
import { CONNECTOR_QUEUE, CONNECTOR_SCOPE_QUEUE } from './connector.constants.js';
import { ConnectorProducer } from './connector.producer.js';

/**
 * Producer side, imported by both the API and the worker. IngestionModule is
 * imported for its BullModule.forRootAsync alone: that registers the Redis
 * connection globally (the ImportQueueModule precedent).
 *
 * Two queues, registered in two calls on purpose: `admin-health.spec.ts` scans
 * `src/` for `registerQueue({ name: <ident> })` and fails unless every
 * registered name joins `MONITORED_QUEUES`. A single call carrying two objects
 * is invisible to that scan, which is how a queue ships unmonitored.
 */
@Module({
  imports: [
    IngestionModule,
    BullModule.registerQueue({ name: CONNECTOR_QUEUE }),
    BullModule.registerQueue({ name: CONNECTOR_SCOPE_QUEUE }),
  ],
  providers: [ConnectorProducer],
  exports: [ConnectorProducer],
})
export class ConnectorQueueModule {}
