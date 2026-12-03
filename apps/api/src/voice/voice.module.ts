import { Module } from '@nestjs/common';
import { AuthCoreModule } from '../auth/auth-core.module.js';
import { GraphModule } from '../graph/graph.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { VoiceController } from './voice.controller.js';
import { VoiceQualityService } from './voice-quality.js';
import { VoiceQueueModule } from './voice-queue.module.js';
import { VoiceProfileService } from './voice.service.js';

/**
 * Voice enrollment (#1403, docs/features/89 § Consent), API side. Controller-bearing,
 * so never imported by the worker or the MCP process.
 *
 * `VoiceProfileService` is exported for `WorkspacesService.removeMember`: leaving a
 * workspace takes that workspace's profile with it, and the delete order (vector,
 * sample versions, row) must have one owner. `VoiceQualityService` stays private —
 * the ffprobe/ffmpeg gate is only ever the enrollment route's.
 *
 * The queue is here without its processor (#1557) on purpose: the module registers
 * the producer and the health inventory names it, so a job can be enqueued and
 * never silently consumed, and the env ceiling keeps the whole feature dark.
 */
@Module({
  imports: [PrismaModule, AuthCoreModule, GraphModule, StorageModule, VoiceQueueModule],
  controllers: [VoiceController],
  providers: [VoiceProfileService, VoiceQualityService],
  exports: [VoiceProfileService],
})
export class VoiceModule {}
