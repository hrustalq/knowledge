import { Module } from '@nestjs/common';
import { AuthCoreModule } from '../auth/auth-core.module.js';
import { GraphModule } from '../graph/graph.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { VoiceController } from './voice.controller.js';
import { VoiceEmbeddingModule } from './voice-embedding.module.js';
import { VoiceQualityService } from './voice-quality.js';
import { VoiceQueueModule } from './voice-queue.module.js';
import { VoiceSettingsController } from './voice-settings.controller.js';
import { VoiceSettingsService } from './voice-settings.service.js';
import { VoiceProfileService } from './voice.service.js';

/**
 * Voice enrollment (#1403, docs/features/89 § Consent), API side. Controller-bearing,
 * so never imported by the worker or the MCP process.
 *
 * `VoiceProfileService` is exported for `WorkspacesService.removeMember`: leaving a
 * workspace takes that workspace's profile with it, and the delete order (vector,
 * sample versions, row) must have one owner. `VoiceQualityService` and
 * `VoiceSettingsService` stay private — the ffprobe/ffmpeg gate and the workspace
 * switch are only ever their own controllers'.
 *
 * `VoiceEmbeddingModule` is here for the route's 503 — `available()`, which is
 * two `existsSync` calls and never loads the native runtime. The consumer is
 * `VoiceWorkerModule`, which `worker.module.ts` alone imports.
 */
@Module({
  imports: [PrismaModule, AuthCoreModule, GraphModule, StorageModule, VoiceQueueModule, VoiceEmbeddingModule],
  controllers: [VoiceController, VoiceSettingsController],
  providers: [VoiceProfileService, VoiceQualityService, VoiceSettingsService],
  exports: [VoiceProfileService],
})
export class VoiceModule {}
