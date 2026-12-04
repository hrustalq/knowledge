import { Module } from '@nestjs/common';
import { AgentQueueModule } from '../agents/agent-queue.module.js';
import { AiCoreModule } from '../ai/ai-core.module.js';
import { PlaudCoreModule } from '../plaud/plaud-core.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { SpeechModule } from '../speech/speech.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { SpeakerMatchingModule } from '../voice/speaker-matching.module.js';
import { MemosQueueModule } from './memos-queue.module.js';
import { MemoRetentionSweeper } from './memo-retention.sweeper.js';
import { MemosProcessor } from './memos.processor.js';

/**
 * Consumer side (#551) — imported ONLY by worker.module.ts. In AppModule it
 * would make the API process start transcribing. The speech steps come from
 * `SpeechModule` (#1424); the sweepers and the processor stay here.
 * `SpeakerMatchingModule` (#1404, 3.2) is here because the mixed-file path is
 * the only memo path that matches: a tracks memo's labels are exact and its
 * audio is N files, so the sampler's one-recording model does not apply.
 */
@Module({
  imports: [PrismaModule, StorageModule, AiCoreModule, AgentQueueModule, MemosQueueModule, PlaudCoreModule, SpeechModule, SpeakerMatchingModule],
  providers: [MemosProcessor, MemoRetentionSweeper],
})
export class MemosWorkerModule {}
