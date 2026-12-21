// ---------------------------------------------------------------------------
// Manual skill import module (#1908, milestone 17 "Install and reuse Agent
// Skills across Knowledge agents", Phase 2 "Source adapters").
//
// API-only: the controller depends on the global auth guards. Wires the two
// skill services the import path needs — SkillPolicyService (scope decisions,
// with PermissionService from PermissionsCoreModule and AccessService from
// AuthCoreModule) and SkillStorageService (immutable version storage) — beside
// PrismaModule and StorageModule. No sweeper, queue or env var is registered
// here: the #1906 staging sweeper stays unwired until the skill API owns it.
// ---------------------------------------------------------------------------
import { Module } from '@nestjs/common';
import { AuthCoreModule } from '../auth/auth-core.module.js';
import { PermissionsCoreModule } from '../permissions/permissions-core.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { SkillImportsController } from './skill-imports.controller.js';
import { SkillImportsService } from './skill-imports.service.js';
import { SkillPolicyService } from './skill-policy.service.js';
import { SkillStorageService } from './skill-storage.service.js';

@Module({
  imports: [PrismaModule, StorageModule, PermissionsCoreModule, AuthCoreModule],
  controllers: [SkillImportsController],
  providers: [SkillPolicyService, SkillStorageService, SkillImportsService],
  exports: [SkillImportsService],
})
export class SkillImportsModule {}
