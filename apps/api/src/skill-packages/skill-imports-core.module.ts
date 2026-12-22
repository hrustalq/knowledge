import { Module } from '@nestjs/common';
import { AgentCoreModule } from '../agents/agent-core.module.js';
import { AiCoreModule } from '../ai/ai-core.module.js';
import { AssistantClientModule } from '../assistant/assistant-client.module.js';
import { AuthCoreModule } from '../auth/auth-core.module.js';
import { PermissionsCoreModule } from '../permissions/permissions-core.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { SkillBuiltInCatalog } from './skill-built-in-catalog.service.js';
import { SkillImportsService } from './skill-imports.service.js';
import { SkillPackageReviewerService } from './skill-package-reviewer.service.js';
import { SkillPolicyService } from './skill-policy.service.js';
import { SkillPreviewService } from './skill-preview.service.js';
import { SkillStorageService } from './skill-storage.service.js';

@Module({
  imports: [PrismaModule, StorageModule, PermissionsCoreModule, AuthCoreModule, AgentCoreModule, AiCoreModule, AssistantClientModule],
  providers: [SkillBuiltInCatalog, SkillPolicyService, SkillStorageService, SkillImportsService, SkillPreviewService, SkillPackageReviewerService],
  exports: [SkillBuiltInCatalog, SkillPolicyService, SkillStorageService, SkillImportsService, SkillPreviewService, SkillPackageReviewerService],
})
export class SkillImportsCoreModule {}
