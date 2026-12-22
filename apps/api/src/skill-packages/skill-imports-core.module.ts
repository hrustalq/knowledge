import { Module } from '@nestjs/common';
import { AgentCoreModule } from '../agents/agent-core.module.js';
import { AiCoreModule } from '../ai/ai-core.module.js';
import { AssistantClientModule } from '../assistant/assistant-client.module.js';
import { AuthTokensModule } from '../auth/auth-tokens.module.js';
import { AuthCoreModule } from '../auth/auth-core.module.js';
import { PermissionsCoreModule } from '../permissions/permissions-core.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { SkillBuiltInCatalog } from './skill-built-in-catalog.service.js';
import { SkillImportsService } from './skill-imports.service.js';
import { SkillPackageFilesService } from './skill-package-files.service.js';
import { SkillPackageResolver } from './skill-package-resolver.service.js';
import { SkillPackageReviewerService } from './skill-package-reviewer.service.js';
import { SkillPolicyService } from './skill-policy.service.js';
import { SkillPreviewService } from './skill-preview.service.js';
import { SkillStorageService } from './skill-storage.service.js';

@Module({
  imports: [PrismaModule, StorageModule, PermissionsCoreModule, AuthCoreModule, AuthTokensModule, AgentCoreModule, AiCoreModule, AssistantClientModule],
  providers: [SkillPackageFilesService, SkillPackageResolver, SkillBuiltInCatalog, SkillPolicyService, SkillStorageService, SkillImportsService, SkillPreviewService, SkillPackageReviewerService],
  exports: [SkillPackageFilesService, SkillPackageResolver, SkillBuiltInCatalog, SkillPolicyService, SkillStorageService, SkillImportsService, SkillPreviewService, SkillPackageReviewerService],
})
export class SkillImportsCoreModule {}
