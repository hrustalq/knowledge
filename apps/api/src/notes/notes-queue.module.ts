import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { IngestionModule } from '../ingestion/ingestion.module.js';
import { NOTES_QUEUE } from './notes.constants.js';
import { NotesProducer } from './notes.producer.js';

/**
 * Producer side (#1425), both processes — `MemosQueueModule`'s shape.
 * `IngestionModule` is imported for its `BullModule.forRootAsync` alone: the
 * Redis connection is registered once per process, not once per queue.
 */
@Module({
  imports: [IngestionModule, BullModule.registerQueue({ name: NOTES_QUEUE })],
  providers: [NotesProducer],
  exports: [NotesProducer],
})
export class NotesQueueModule {}
