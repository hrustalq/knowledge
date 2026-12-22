import { Logger, Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorageModule } from '../storage/storage.module.js';
import { StorageService } from '../storage/storage.service.js';
import { SkillImportsCoreModule } from './skill-imports-core.module.js';
import { SkillImportsController, SkillReviewsController } from './skill-imports.controller.js';
import { SkillStagingSweeper } from './skill-staging.sweeper.js';

@Module({
  imports: [PrismaModule, StorageModule, SkillImportsCoreModule],
  exports: [SkillImportsCoreModule],
  controllers: [SkillImportsController, SkillReviewsController],
  providers: [
    {
      provide: SkillStagingSweeper,
      useFactory: (prisma: PrismaService, storage: StorageService) =>
        new SkillStagingSweeper(prisma, storage, new Logger(SkillStagingSweeper.name)),
      inject: [PrismaService, StorageService],
    },
  ],
})
export class SkillImportsModule {}
