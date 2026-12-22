import { Module } from '@nestjs/common';
import { AuthCoreModule } from '../auth/auth-core.module.js';
import { PermissionsCoreModule } from '../permissions/permissions-core.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { SkillImportsService } from './skill-imports.service.js';
import { SkillPolicyService } from './skill-policy.service.js';
import { SkillPreviewService } from './skill-preview.service.js';
import { SkillStorageService } from './skill-storage.service.js';

@Module({
  imports: [PrismaModule, StorageModule, PermissionsCoreModule, AuthCoreModule],
  providers: [SkillPolicyService, SkillStorageService, SkillImportsService, SkillPreviewService],
  exports: [SkillImportsService, SkillPreviewService],
})
export class SkillImportsCoreModule {}
