import { Module } from '@nestjs/common';
import { SpeakerSamplingService } from './speaker-sampling.js';
import { VoiceEmbeddingService } from './voice.embedding.js';

/**
 * The voice embedding graph (#1557), the one provider both processes need: the
 * route asks `available()` before it stores a sample, the worker calls `embed()`
 * to compute the vector. The speaker sampler (#1561) lives here too, because
 * phase 3.2's matching service is worker-side and imports this module: its only
 * dependencies are this embedding and the config, and putting it in `VoiceModule`
 * would mount it in the API process, where nothing calls it.
 *
 * Imported by `VoiceModule` (API, controller-bearing) and by
 * `VoiceWorkerModule` (worker only). Neither import loads `onnxruntime-node`:
 * every provider's constructor only holds a directory or a service, and
 * `embed()` is where the native runtime is imported.
 */
@Module({
  providers: [VoiceEmbeddingService, SpeakerSamplingService],
  exports: [VoiceEmbeddingService, SpeakerSamplingService],
})
export class VoiceEmbeddingModule {}
