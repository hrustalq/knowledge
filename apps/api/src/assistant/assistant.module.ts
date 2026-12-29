import { ProjectsCoreModule } from '../projects/projects-core.module.js';
import { PermissionsCoreModule } from '../permissions/permissions-core.module.js';
import { SkillScriptsCoreModule } from '../skill-packages/skill-scripts-core.module.js';
import { SkillImportsCoreModule } from '../skill-packages/skill-imports-core.module.js';
import { forwardRef, Module } from '@nestjs/common';
import { AgentCoreModule } from '../agents/agent-core.module.js';
import { AiCoreModule } from '../ai/ai-core.module.js';
import { SearchModule } from '../search/search.module.js';
import { DocumentsModule } from '../documents/documents.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { EventsModule } from '../events/events.module.js';
import { AssistantClientModule } from './assistant-client.module.js';
import { DecisionClientModule } from './decision-client.module.js';
import { AssistantReadToolsModule } from './assistant-read-tools.module.js';
import { AssistantToolsService } from './assistant.tools.js';
import { WebResearchModule } from './web-research.module.js';
import { CodeResearchModule } from '../connectors/code-research/code-research.module.js';
import { ConnectorWorkItemsModule } from '../connectors/connector-work-items.module.js';
import { AssistantService } from './assistant.service.js';
import { StyleLintModule } from './style-lint.module.js';
import { AssistantThreadsService } from './assistant-threads.service.js';
import { AssistantController } from './assistant.controller.js';
import { AiModule } from '../ai/ai.module.js';
import { FeedbackCoreModule } from '../feedback/feedback-core.module.js';
import { TemplatesCoreModule } from '../templates/templates-core.module.js';
import { FlowsCoreModule } from '../flows/flows-core.module.js';
import { MemoryCoreModule } from '../memory/memory-core.module.js';

// AiModule is a forwardRef because the dependency genuinely runs both ways:
// a turn needs the workspace's AI config, and the settings page's "Test
// connection" needs AssistantClient. AssistantClientModule is re-exported for
// that.
@Module({
  imports: [
    AgentCoreModule,
    ProjectsCoreModule,
    // Imported directly rather than reached through the AiModule forwardRef:
    // the web tools need AiConfigService and SourcePolicyService, both
    // controller-free, and a forwardRef'd dependency would need @Inject at
    // every injection site for no gain (docs/features/25).
    AiCoreModule,
    SkillImportsCoreModule,
    SkillScriptsCoreModule,
    AssistantClientModule,
    // The citation support check after every answer (#530).
    DecisionClientModule,
    // The read half of the tool surface, which AssistantToolsService delegates
    // to and the agent worker loads on its own (see the module's own note).
    AssistantReadToolsModule,
    SearchModule,
    DocumentsModule,
    StorageModule,
    EventsModule,
    // The web tools moved into a controller-free module of their own so the
    // agent worker can construct them too (docs/features/29). Reached exactly
    // as before from here — AssistantToolsService still injects the service.
    WebResearchModule,
    // The repository tools (docs/features/31), same shape: controller-free,
    // shared with the agent worker, delegated to by AssistantToolsService.
    CodeResearchModule,
    // The work item tools (docs/features/32), same shape again. Two of the four
    // write to somebody else's repository, which is why the module is imported
    // here and NOT by AgentWorkerModule: a background agent runs unattended, and
    // "the worker generates, the API publishes" is exactly the rule that keeps
    // an unattended run from opening an issue on a stranger's repository.
    ConnectorWorkItemsModule,
    // Provenance for cited pages (docs/features/38): resolved once per answer.
    FeedbackCoreModule,
    // The template a draft started from (issue #69), for the fill clause.
    TemplatesCoreModule,
    // Grounding and breadcrumbs follow page permissions (#76).
    PermissionsCoreModule,
    // POST /v1/assistant/lint (#74); shared with the MCP tool set.
    StyleLintModule,
    // capture_decision / mark_outdated and the questions before them (#425).
    FlowsCoreModule,
    MemoryCoreModule,
    forwardRef(() => AiModule),
  ],
  controllers: [AssistantController],
  providers: [AssistantToolsService, AssistantService, AssistantThreadsService],
  // Re-exported rather than re-provided, so the API and the worker share one
  // client with one SDK cache. The turn itself is exported for chat bots
  // (issue #71), which answer through it from the API process.
  exports: [AssistantClientModule, AssistantService, AssistantThreadsService],
})
export class AssistantModule {}
