import { Logger, Module } from '@nestjs/common';
import { AuthCoreModule } from '../auth/auth-core.module.js';
import { AuthTokensModule } from '../auth/auth-tokens.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorageModule } from '../storage/storage.module.js';
import { StorageService } from '../storage/storage.service.js';
import { SkillImportsCoreModule } from './skill-imports-core.module.js';
import { SkillImportsController, SkillReviewsController } from './skill-imports.controller.js';
import { SkillLibraryController } from './skill-library.controller.js';
import { SkillLibraryService } from './skill-library.service.js';
import { SkillScriptsCoreModule } from './skill-scripts-core.module.js';
import { SkillScriptController } from './skill-script.controller.js';
import { SkillStagingSweeper } from './skill-staging.sweeper.js';

@Module({
  imports: [AuthCoreModule, AuthTokensModule, PrismaModule, StorageModule, SkillImportsCoreModule, SkillScriptsCoreModule],
  exports: [SkillImportsCoreModule, SkillScriptsCoreModule],
  controllers: [SkillImportsController, SkillReviewsController, SkillLibraryController, SkillScriptController],
  providers: [
    SkillLibraryService,
    {
      provide: SkillStagingSweeper,
      useFactory: (prisma: PrismaService, storage: StorageService) =>
        new SkillStagingSweeper(prisma, storage, new Logger(SkillStagingSweeper.name)),
      inject: [PrismaService, StorageService],
    },
  ],
})
export class SkillImportsModule {}
