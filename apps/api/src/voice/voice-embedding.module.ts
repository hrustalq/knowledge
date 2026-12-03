import { Module } from '@nestjs/common';
import { VoiceEmbeddingService } from './voice.embedding.js';

/**
 * The voice embedding graph (#1557), the one provider both processes need: the
 * route asks `available()` before it stores a sample, the worker calls `embed()`
 * to compute the vector.
 *
 * Imported by `VoiceModule` (API, controller-bearing) and by
 * `VoiceWorkerModule` (worker only). Neither import loads `onnxruntime-node`:
 * the provider's constructor resolves a directory and `available()` is two
 * `existsSync` calls.
 */
@Module({
  providers: [VoiceEmbeddingService],
  exports: [VoiceEmbeddingService],
})
export class VoiceEmbeddingModule {}
