import { Module } from '@nestjs/common';
import { AiCoreModule } from '../ai/ai-core.module.js';
import { AuthCoreModule } from '../auth/auth-core.module.js';
import { GraphModule } from '../graph/graph.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { SpeakerMatchService } from './speaker-match.js';
import { VoiceEmbeddingModule } from './voice-embedding.module.js';

/**
 * The voice matcher (#1404, 3.2), worker-only: `MemosWorkerModule` and
 * `NotesWorkerModule` import it and nothing else does.
 *
 * **Never `AppModule`.** The API has no matching run — a match is decided after
 * a transcription, in the process that transcribes — and importing this there
 * would drag `SpeakerSamplingService` (ffmpeg) and the graph client into the
 * HTTP process for no caller, which is the split `VoiceEmbeddingModule`'s own
 * note warns about. Called from the API side later, this becomes a core module
 * on the API's side of the boundary, not an import of a worker module.
 *
 * **`AiCoreModule`, not `AiModule`** (#1565): a matching run is billed like an
 * extraction, and `AiCoreModule` is the worker-safe half that exports
 * `AiUsageService`; `AiModule` carries controllers and guards and must never
 * load here.
 *
 * **`AuthCoreModule`, not `AuthModule`** (#1577): the matcher writes the
 * `voice.matched` audit row, and `AuthCoreModule` exports `AuditService`
 * without the two `APP_GUARD`s and controllers `AuthModule` registers — the
 * same split `voice-worker.module.ts` already uses for `VoiceProcessor`.
 *
 * No provider here loads `onnxruntime-node` at import: the sampler and the
 * embedding service only hold their collaborators in their constructors, and
 * `embed()` is where the native runtime is imported.
 */
@Module({
  imports: [PrismaModule, GraphModule, VoiceEmbeddingModule, AiCoreModule, AuthCoreModule],
  providers: [SpeakerMatchService],
  exports: [SpeakerMatchService],
})
export class SpeakerMatchingModule {}
