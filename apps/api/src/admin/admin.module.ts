import { Module } from '@nestjs/common';
import { GraphModule } from '../graph/graph.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { AdminOnboardingAiController } from './admin-onboarding-ai.controller.js';
import { AdminOnboardingAiService } from './admin-onboarding-ai.service.js';
import { AdminAccessController } from './admin-access.controller.js';
import { AdminAccessService } from './admin-access.service.js';
import { AdminConfigController } from './admin-config.controller.js';
import { AdminErrorsController } from './admin-errors.controller.js';
import { AdminErrorsService } from './admin-errors.service.js';
import { AdminHealthController } from './admin-health.controller.js';
import { AdminHealthService } from './admin-health.service.js';
import { AdminNotesController } from './admin-notes.controller.js';
import { AdminNotesService } from './admin-notes.service.js';
import { AdminQuestionnaireController } from './admin-questionnaire.controller.js';
import { AdminQuestionnaireService } from './admin-questionnaire.service.js';
import { AuditRetentionSweeper } from './audit-retention.sweeper.js';

/** The platform admin console's routes (#1235): API-only, every one @PlatformAdmin(). */
@Module({
  imports: [RedisModule, StorageModule, GraphModule],
  controllers: [AdminOnboardingAiController, AdminAccessController, AdminConfigController, AdminHealthController, AdminErrorsController, AdminNotesController, AdminQuestionnaireController],
  // AuditRetentionSweeper (#1251): here because this module is API-only and loaded once, never by MCP.
  providers: [AdminOnboardingAiService, AdminAccessService, AdminHealthService, AdminErrorsService, AdminNotesService, AdminQuestionnaireService, AuditRetentionSweeper],
})
export class AdminModule {}
