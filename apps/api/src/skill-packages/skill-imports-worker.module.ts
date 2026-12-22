import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { AuthCoreModule } from '../auth/auth-core.module.js';
import { IngestionModule } from '../ingestion/ingestion.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { SkillImportsCoreModule } from './skill-imports-core.module.js';
import { SKILL_PREVIEW_QUEUE, SkillPreviewProducer } from './skill-preview.producer.js';
import { SkillPreviewProcessor } from './skill-preview.processor.js';

@Module({
  imports: [
    PrismaModule,
    StorageModule,
    AuthCoreModule,
    SkillImportsCoreModule,
    IngestionModule,
    BullModule.registerQueue({ name: SKILL_PREVIEW_QUEUE }),
  ],
  providers: [SkillPreviewProducer, SkillPreviewProcessor],
})
export class SkillImportsWorkerModule {}
