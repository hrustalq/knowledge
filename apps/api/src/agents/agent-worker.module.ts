import { AuthTokensModule } from '../auth/auth-tokens.module.js';
import { SkillScriptsCoreModule } from '../skill-packages/skill-scripts-core.module.js';
import { SkillImportsCoreModule } from '../skill-packages/skill-imports-core.module.js';
import { ProjectsCoreModule } from '../projects/projects-core.module.js';
import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { GraphModule } from '../graph/graph.module.js';
import { EventsModule } from '../events/events.module.js';
import { EventsSubscriberModule } from '../events/events-subscriber.module.js';
import { AiCoreModule } from '../ai/ai-core.module.js';
import { ApiSpecsCoreModule } from '../api-specs/api-specs-core.module.js';
import { AuthCoreModule } from '../auth/auth-core.module.js';
import { PermissionsCoreModule } from '../permissions/permissions-core.module.js';
import { AssistantClientModule } from '../assistant/assistant-client.module.js';
import { DecisionClientModule } from '../assistant/decision-client.module.js';
import { AssistantReadToolsModule } from '../assistant/assistant-read-tools.module.js';
import { WebResearchModule } from '../assistant/web-research.module.js';
import { CodeResearchModule } from '../connectors/code-research/code-research.module.js';
import { ConnectorWorkItemsModule } from '../connectors/connector-work-items.module.js';
import { ComponentsCoreModule } from '../components/components-core.module.js';
import { ConflictsCoreModule } from '../conflicts/conflicts-core.module.js';
import { DocumentsCoreModule } from '../documents/documents-core.module.js';
import { GlossaryCoreModule } from '../glossary/glossary-core.module.js';
import { TemplatesCoreModule } from '../templates/templates-core.module.js';
import { SearchCoreModule } from '../search/search-core.module.js';
import { EmbeddingModule } from '../embedding/embedding.module.js';
import { AgentCoreModule } from './agent-core.module.js';
import { AgentQueueModule } from './agent-queue.module.js';
import { AgentExecutor } from './agent.executor.js';
import { AgentProcessor } from './agent.processor.js';
import { AgentScheduleSweeper } from './agent-schedule.sweeper.js';
import { AgentTriggerCoreModule } from './agent-trigger-core.module.js';
import { AgentTriggerListener } from './agent-trigger.listener.js';
import { MemoryCoreModule } from '../memory/memory-core.module.js';

/**
 * Worker-only half of the agents layer (docs/features/20) — imported by
 * `WorkerModule` alone, or the API process would start consuming agent jobs.
 *
 * `AuthCoreModule` is what this feature needed the auth split for: a background
 * run authorises through the very `AccessService.requireRole` an HTTP request
 * uses, rather than a weakened copy or an ambient identity.
 *
 * `AssistantClientModule` is imported rather than `AssistantModule`, which
 * pulls `DocumentsModule` — the same move `WorkflowWorkerModule` makes, and for
 * the same reason. `DocumentsCoreModule` and `GlossaryCoreModule` are the
 * worker-safe halves the reviewer and glossarist executors read pages through.
 * `AssistantReadToolsModule` is what gives a background agent a tool loop at
 * all. Until it existed the cartographer answered from one pre-baked prompt,
 * because the only tool implementation lived in `AssistantToolsService`, which
 * injects StorageService, MergeRequestsService and the rest of the API-only
 * half and therefore cannot load here.
 *
 * Note what is still deliberately absent: `AssistantToolsService` and anything
 * that can write. The read module reaches only search, documents, prisma and
 * access — a background agent proposes; publishing stays on the API side
 * (feature 17).
 */
@Module({
  imports: [
    PrismaModule,
    GraphModule,
    EventsModule,
    AiCoreModule,
    AuthCoreModule,
    AuthTokensModule,
    SkillImportsCoreModule,
    SkillScriptsCoreModule,
    AgentCoreModule,
    AgentQueueModule,
    AssistantClientModule,
    // The arbiter's pre-filter (#530).
    DecisionClientModule,
    AssistantReadToolsModule,
    // No runnable agent reaches the web yet — the research loop that will is
    // still open (docs/features/29). This is imported anyway, and it is not
    // dead wiring: Nest constructs an imported module's providers at boot, so
    // the worker builds WebResearchService on every start. The day somebody
    // gives that service an API-only dependency, the worker fails loudly at
    // boot rather than silently at the first tool call in a background run —
    // which is exactly how it came to be unreachable from here in the first
    // place.
    WebResearchModule,
    ProjectsCoreModule,
    // The repository tools (docs/features/31), imported for the same canary
    // reason — and, unlike the web pair, about to be used: the archaeologist
    // reads a codebase from here.
    CodeResearchModule,
    // The sentinel (docs/features/35) searches once per run for the pages a
    // change reads like — the hand-written ones no connector link reaches.
    SearchCoreModule,
    // The owner's page visibility and the audience clamp (#76).
    PermissionsCoreModule,
    // The sentinel's component ties (#236): which pages declare a changed
    // file, and which document the code that uses it.
    ComponentsCoreModule,
    // The arbiter records the conflicts it finds (#81).
    ConflictsCoreModule,
    // The scribe reads the ticket it answers through its tracker (#433).
    ConnectorWorkItemsModule,
    // The tester reads the spec and writes the suite it fills (#468).
    ApiSpecsCoreModule,
    // The surveyor (docs/features/38, phase 4) embeds the questions answers
    // failed on, to cluster them — the same provider the ingestion worker
    // indexes with, so a question and the chunk that would answer it share a
    // space.
    EmbeddingModule,
    DocumentsCoreModule,
    GlossaryCoreModule,
    // The `component` template a "Document this component" run fills (#236).
    TemplatesCoreModule,
    // Event triggers (#70): the bus listener is here, the service it fires
    // through is in the core module so the API can fire it too.
    EventsSubscriberModule,
    AgentTriggerCoreModule,
    MemoryCoreModule,
  ],
  providers: [
    AgentExecutor,
    AgentProcessor,
    AgentScheduleSweeper,
    AgentTriggerListener,
  ],
})
export class AgentWorkerModule {}
