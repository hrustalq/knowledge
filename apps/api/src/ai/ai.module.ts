import { ProjectsCoreModule } from '../projects/projects-core.module.js';
import { MaintenancePublishSweeper } from './maintenance-publish.sweeper.js';
import { ConflictsCoreModule } from '../conflicts/conflicts-core.module.js';
import { SkillImportsCoreModule } from '../skill-packages/skill-imports-core.module.js';
import { forwardRef, Module } from '@nestjs/common';
import { EventsModule } from '../events/events.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { ActivityModule } from '../activity/activity.module.js';
import { DocumentsModule } from '../documents/documents.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { VerificationCoreModule } from '../verification/verification-core.module.js';
import { AssistantModule } from '../assistant/assistant.module.js';
import { DecisionClientModule } from '../assistant/decision-client.module.js';
import { AiCoreModule } from './ai-core.module.js';
import { AgentCoreModule } from '../agents/agent-core.module.js';
import { GlossaryCoreModule } from '../glossary/glossary-core.module.js';
import { PermissionsCoreModule } from '../permissions/permissions-core.module.js';
import { AiPluginsService } from './ai-plugins.service.js';
import { AiSettingsService } from './ai-settings.service.js';
import { AiAgentsService, AgentRunsService } from './ai-agents.service.js';
import { AgentFindingsService } from './agent-findings.service.js';
import { AgentTriggersService } from './agent-triggers.service.js';
import { AgentRecipesService } from './agent-recipes.service.js';
import { AgentQueueModule } from '../agents/agent-queue.module.js';
import { AgentTriggerCoreModule } from '../agents/agent-trigger-core.module.js';
import { AgentWebhookController } from './agent-webhook.controller.js';
import { AgentTiebreakService } from './agent-tiebreak.service.js';
import { McpClientService } from './mcp-client.service.js';
import { SecretResealService } from './secret-reseal.service.js';
import { AiController } from './ai.controller.js';
import { AiUsageController } from './ai-usage.controller.js';
import { AgentOutcomesController } from './agent-outcomes.controller.js';

/**
 * AI settings (docs/features/12). API-only module — keep it out of worker and
 * MCP contexts (same rationale as GraphQueryModule): the controllers depend on
 * the global auth guards.
 *
 * The circular import with AssistantModule is real and deliberate: the
 * assistant needs config/usage/skills/plugins to run a turn, and the settings
 * page needs AssistantClient to run its "Test connection" completion against
 * the config it just saved. forwardRef on both sides keeps that one shared
 * client rather than duplicating the SDK wiring.
 */
@Module({
  imports: [
    ProjectsCoreModule,
    PrismaModule,
    AiCoreModule,
    SkillImportsCoreModule,
    AgentCoreModule,
    // Propose links a finding's conflict to its merge request (#81).
    ConflictsCoreModule,
    AgentQueueModule,
    // A signed delivery fires its trigger inline (#70); controller-free.
    AgentTriggerCoreModule,
    ActivityModule,
    // A cancelled run is announced on the bus (#1247).
    EventsModule,
    // Turning a finding into a merge request writes a branch, a revision and an
    // MR — the API half of feature 17's "the worker generates, the API
    // publishes". DocumentsModule does not import this one, so no new cycle.
    DocumentsModule,
    StorageModule,
    // Mark outdated from a finding (docs/features/39). Controller-free.
    VerificationCoreModule,
    // AgentFindingsService.addTerm writes through the one glossary writer (#74).
    GlossaryCoreModule,
    // A learning's evidence is titled only for a viewer who may open its pages (#305).
    PermissionsCoreModule,
    forwardRef(() => AssistantModule),
    // Test connection on a Jev profile, and the decision route's model (#530).
    DecisionClientModule,
  ],
  controllers: [AiController, AiUsageController, AgentWebhookController, AgentOutcomesController],
  providers: [MaintenancePublishSweeper, AiAgentsService, AgentRunsService, AgentTriggersService, AgentRecipesService, AgentFindingsService, AgentTiebreakService, AiPluginsService, AiSettingsService, McpClientService, SecretResealService],
  // AgentFindingsService for the drift check's publisher (docs/features/35),
  // which proposes through the very path the Propose button takes.
  // AgentRunsService for the workspace home's running agents (#1243).
  // The agent and trigger writers are exported for the configurator's apply (#1250), which goes through them.
  exports: [AiCoreModule, AgentCoreModule, AiPluginsService, AgentTiebreakService, AgentFindingsService, AgentRunsService, AiAgentsService, AgentTriggersService],
})
export class AiModule {}
