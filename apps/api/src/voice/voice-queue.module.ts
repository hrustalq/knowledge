import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { IngestionModule } from '../ingestion/ingestion.module.js';
import { VOICE_QUEUE } from './voice.constants.js';
import { VoiceProducer } from './voice.producer.js';

/** Producer side (#1403), both processes — `memos-queue.module.ts`'s shape, IngestionModule for the Redis root. */
@Module({
  imports: [IngestionModule, BullModule.registerQueue({ name: VOICE_QUEUE })],
  providers: [VoiceProducer],
  exports: [VoiceProducer],
})
export class VoiceQueueModule {}
