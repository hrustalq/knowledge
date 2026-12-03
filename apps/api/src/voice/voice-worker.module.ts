import { Module } from '@nestjs/common';
import { AuthCoreModule } from '../auth/auth-core.module.js';
import { GraphModule } from '../graph/graph.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { VoiceEmbeddingModule } from './voice-embedding.module.js';
import { VoiceQueueModule } from './voice-queue.module.js';
import { VoiceProcessor } from './voice.processor.js';

/**
 * The voice consumer (#1557), imported ONLY by `worker.module.ts`.
 *
 * In `AppModule` — through `VoiceModule`, which carries the controller — it
 * would make the API process run enrollments, and load the native runtime
 * there. `VoiceQueueModule` is the queue's producer side and stays shared; this
 * module is the consumer side alone.
 */
@Module({
  imports: [PrismaModule, StorageModule, GraphModule, AuthCoreModule, VoiceQueueModule, VoiceEmbeddingModule],
  providers: [VoiceProcessor],
})
export class VoiceWorkerModule {}
