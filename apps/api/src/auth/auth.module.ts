import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { PrismaModule } from '../prisma/prisma.module.js';
import { AuthCoreModule } from './auth-core.module.js';
import { MailQueueModule } from '../mail/mail-queue.module.js';
import { PermissionsCoreModule } from '../permissions/permissions-core.module.js';
import { AclGuard } from './acl.guard.js';
import { AdminSetupController } from './admin-setup.controller.js';
import { AdminSetupService } from './admin-setup.service.js';
import { ApiKeysService } from './api-keys.service.js';
import { AuthController } from './auth.controller.js';
import { AuthFlowController } from './auth-flow.controller.js';
import { AuthFlowService } from './auth-flow.service.js';
import { AuthGuard } from './auth.guard.js';
import { AuthRateLimitGuard } from './auth-rate-limit.guard.js';
import { AgentCoreModule } from '../agents/agent-core.module.js';
import { AiCoreModule } from '../ai/ai-core.module.js';
import { PublishingCoreModule } from '../publishing/publishing-core.module.js';
import { CapabilitiesController } from './capabilities.controller.js';
import { CapabilitiesService } from './capabilities.service.js';
import { CapabilityResources } from './capability-resources.js';
import { AnswerConsentService } from './answer-consent.service.js';
import { PersonalizationController } from './personalization.controller.js';
import { PersonalizationService } from './personalization.service.js';
import { PlatformRequestsController } from './platform-requests.controller.js';
import { PlatformRequestsService } from './platform-requests.service.js';
import { OnboardingAiController } from './onboarding-ai.controller.js';
import { OnboardingAiService } from './onboarding-ai.service.js';
import { OnboardingRequestsService } from './onboarding-requests.service.js';
import { QuestionnaireAttemptController } from './questionnaire-attempt.controller.js';
import { QuestionnaireAttemptService } from './questionnaire-attempt.service.js';
import { QuestionnairePublications } from './questionnaire-publication.js';
import { WorkspaceOnboardingController } from './workspace-onboarding.controller.js';
import { WorkspaceOnboardingService } from './workspace-onboarding.service.js';
import { MeController } from './me.controller.js';
import { AuthTokensModule } from './auth-tokens.module.js';
import { PublicRateLimiter } from '../public/public-rate-limit.js';
import { LoginBackoff } from './login-backoff.js';
import { RedisModule } from '../redis/redis.module.js';
import { NotesCoreModule } from '../notes/notes-core.module.js';

/**
 * Phase 5 governance (plan.md §11). Global: AuthGuard resolves the caller on
 * every request (registration order matters — it must run before AclGuard),
 * AclGuard enforces workspace membership for routes annotated with @Access.
 * AccessService/AuditService are exported for MCP and the graph-query surface.
 */
@Global()
@Module({
  // PermissionsCoreModule: AclGuard asks it about the page behind a `:id` (#76).
  // The personal setup preview reads the same effective settings as the tools (#2028).
  imports: [
    PrismaModule, AuthCoreModule, AuthTokensModule, PermissionsCoreModule, MailQueueModule, RedisModule,
    NotesCoreModule, AgentCoreModule, AiCoreModule, PublishingCoreModule,
  ],
  controllers: [AdminSetupController, PlatformRequestsController, AuthController, AuthFlowController, MeController, PersonalizationController, CapabilitiesController, QuestionnaireAttemptController, WorkspaceOnboardingController, OnboardingAiController],
  providers: [
    AdminSetupService,
    CapabilitiesService,
    CapabilityResources,
    PersonalizationService,
    PlatformRequestsService,
    OnboardingRequestsService,
    OnboardingAiService,
    QuestionnaireAttemptService,
    QuestionnairePublications,
    WorkspaceOnboardingService,
    AnswerConsentService,
    ApiKeysService,
    AuthFlowService,
    // Failed logins slow down per address (#1092 leftover); counted in the same Redis.
    LoginBackoff,
    // The anonymous auth routes' budgets (#75): the same Redis fixed window the
    // public routes count with, registered here as api-specs registers it.
    PublicRateLimiter,
    AuthRateLimitGuard,
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: AclGuard },
  ],
  // AuthCoreModule is re-exported so existing importers keep getting AccessService,
  // and AuthTokensModule so they keep getting SessionsService and TokenAuthService.
  // AuthFlowService + the limiter: SSO sign-in (#75) opens its sessions and
  // counts its routes the way a password login does.
  // PermissionsCoreModule: role sync (SsoModule) tells a person their standing
  // moved (`AclEventsService.permissionsChanged`, #1297).
  // ApiKeysService: the OAuth consent screen (#1352) writes its grants through it.
  exports: [QuestionnaireAttemptService, CapabilitiesService, AuthCoreModule, AuthTokensModule, PermissionsCoreModule, AuthFlowService, PublicRateLimiter, AuthRateLimitGuard, ApiKeysService, OnboardingRequestsService],
})
export class AuthModule {}
