import { AssistantReadToolsModule } from '../assistant/assistant-read-tools.module.js';
import { AuthTokensModule } from '../auth/auth-tokens.module.js';
import { Module } from '@nestjs/common';
import { RedisModule } from '../redis/redis.module.js';
import { SkillScriptsCoreModule } from '../skill-packages/skill-scripts-core.module.js';
import { SkillImportsCoreModule } from '../skill-packages/skill-imports-core.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { AuthCoreModule } from '../auth/auth-core.module.js';
import { PermissionsCoreModule } from '../permissions/permissions-core.module.js';
import { GraphModule } from '../graph/graph.module.js';
import { GraphQueryService } from '../graph/graph-query.service.js';
import { IngestionAdminCoreModule } from '../ingestion/ingestion-admin-core.module.js';
import { DocumentsCoreModule } from '../documents/documents-core.module.js';
import { MergeRequestsCoreModule } from '../documents/merge-requests-core.module.js';
import { MergeRequestThreadsCoreModule } from '../documents/merge-request-threads-core.module.js';
import { SearchCoreModule } from '../search/search-core.module.js';
import { ContextCoreModule } from '../context/context-core.module.js';
import { EntitiesCoreModule } from '../entities/entities-core.module.js';
import { ProjectsCoreModule } from '../projects/projects-core.module.js';
import { ProjectScaffoldCoreModule } from '../projects/project-scaffold-core.module.js';
import { ConnectorsCoreModule } from '../connectors/connectors-core.module.js';
import { ConnectorQueueModule } from '../connectors/connector-queue.module.js';
import { ConnectorWorkItemsModule } from '../connectors/connector-work-items.module.js';
import { WorkItemHandoffModule } from '../connectors/handoff/work-item-handoff.module.js';
import { WorkflowCoreModule } from '../workflows/workflow-core.module.js';
import { AgentCoreModule } from '../agents/agent-core.module.js';
import { AiReadableCoreModule } from '../ai-readable/ai-readable-core.module.js';
import { FeedbackCoreModule } from '../feedback/feedback-core.module.js';
import { KnowledgeIssuesModule } from '../feedback/knowledge-issues.module.js';
import { VerificationCoreModule } from '../verification/verification-core.module.js';
import { TemplatesCoreModule } from '../templates/templates-core.module.js';
import { PublishingCoreModule } from '../publishing/publishing-core.module.js';
import { ExportCoreModule } from '../export/export-core.module.js';
import { MemosCoreModule } from '../memos/memos-core.module.js';
// The note tools (#1410, #1447, #1448): list, get, create, search and re-audit. Controller-free, owner-only.
import { NotesCoreModule } from '../notes/notes-core.module.js';
// knowledge_retain_memory / knowledge_recall_memory / knowledge_reflect_memory /
// knowledge_list_memories / knowledge_forget_memory (#1764). Controller-free halves: the
// resolver and services every memory surface shares, and the bank reads/deletes beside them.
import { MemoryCoreModule } from '../memory/memory-core.module.js';
import { MemoryWebCoreModule } from '../memory/memory-web-core.module.js';
import { AiCoreModule } from '../ai/ai-core.module.js';
import { CapturesCoreModule } from '../captures/captures-core.module.js';
import { ComponentsCoreModule } from '../components/components-core.module.js';
import { ApiSpecsCoreModule } from '../api-specs/api-specs-core.module.js';
import { ApiTestSuitesModule } from '../api-specs/api-test-suites.module.js';
import { ApiRunnerCoreModule } from '../api-specs/api-runner-core.module.js';
import { ComponentDraftsModule } from '../components/component-drafts.module.js';
import { StyleLintModule } from '../assistant/style-lint.module.js';
import { QualityCoreModule } from '../quality/quality-core.module.js';
import { TemporalCoreModule } from '../temporal/temporal-core.module.js';
import { ConflictsCoreModule } from '../conflicts/conflicts-core.module.js';
import { CommunitiesCoreModule } from '../communities/communities-core.module.js';
import { AnalyticsCoreModule } from '../analytics/analytics-core.module.js';
import { ChatSearchCoreModule } from '../chat/chat-search-core.module.js';
import { FlowsCoreModule } from '../flows/flows-core.module.js';
import { EmbedsCoreModule } from '../embeds/embeds-core.module.js';
import { McpService } from './mcp.service.js';

/**
 * The tool set, controller-free (docs/features/33), shared by both transports:
 * `McpModule` serves it on stdio, `McpHttpModule` at POST /v1/mcp inside the
 * API. Task-level tools over the same services the REST API uses — never raw
 * SQL/Cypher access (plan.md §9).
 */
@Module({
  imports: [
    PrismaModule,
    RedisModule,
    SkillImportsCoreModule,
    SkillScriptsCoreModule,
    AuthCoreModule,
    AuthTokensModule,
    AssistantReadToolsModule,
    // Every tool call, and the page reads among them, is recorded (#79).
    AnalyticsCoreModule,
    // Page-level checks behind guard.doc/mr/project and scoped tree/graph tools (#76).
    PermissionsCoreModule,
    GraphModule,
    IngestionAdminCoreModule,
    StorageModule,
    // Core halves only, never a controller-bearing module: the stdio process
    // loads this module too (#822, rule mcp-core-loads-no-controller).
    DocumentsCoreModule,
    MergeRequestsCoreModule,
    MergeRequestThreadsCoreModule,
    SearchCoreModule,
    ContextCoreModule,
    EntitiesCoreModule,
    ProjectsCoreModule,
    ProjectScaffoldCoreModule,
    ConnectorsCoreModule,
    ConnectorQueueModule,
    // Work items (docs/features/32), read-only over this surface: opening an
    // issue is attributed to a person, which is the same reason workflow
    // approval is not exposed here either.
    ConnectorWorkItemsModule,
    WorkItemHandoffModule,
    // Read/start tools only. WorkflowMaterializeModule is deliberately absent —
    // materialisation writes pages and belongs to the API process.
    WorkflowCoreModule,
    // The registry only — AiAgentsService is API-only (it validates tool lists
    // against the plugin roster) and the agent tools here are read-only anyway.
    AgentCoreModule,
    // Resource templates over the same service as the /markdown and llms.txt
    // routes (issue #68). Controller-free.
    AiReadableCoreModule,
    // Provenance on knowledge_search hits (docs/features/38). Controller-free.
    FeedbackCoreModule,
    // knowledge_report_issue (docs/features/38, phase 3). Controller-free, but
    // API-side: filing a report may open a merge request.
    KnowledgeIssuesModule,
    // knowledge_flag_document (docs/features/39). Controller-free and auth-free.
    VerificationCoreModule,
    // knowledge_list_templates / knowledge_get_template (issue #69). Controller-free.
    TemplatesCoreModule,
    // knowledge_share_page (docs/features/43). Controller-free and auth-free.
    PublishingCoreModule,
    // knowledge_export / knowledge_get_export (docs/features/45). Controller-free;
    // queues the job, which the worker builds.
    ExportCoreModule,
    // knowledge_list_memos / knowledge_get_memo (#551). Controller-free, read-only, uploader-only.
    MemosCoreModule,
    // knowledge_list_notes / knowledge_get_note / knowledge_create_note / knowledge_search_notes / knowledge_reaudit_note
    // (#1410, #1447, #1448). Controller-free, owner-only.
    NotesCoreModule,
    // The memory toolset (#1764). Controller-free; API-side, as `promote` reaches captures.
    MemoryCoreModule,
    MemoryWebCoreModule,
    // knowledge_list_agent_learnings / knowledge_propose_agent_learning (#70). Controller-free.
    AiCoreModule,
    // The agent-memory tools (issue #73). Controller-free; API-side, as it opens merge requests.
    CapturesCoreModule,
    // knowledge_code_usages (#236). Controller-free and read-only.
    ComponentsCoreModule,
    // knowledge_document_component (#236). Controller-free; queues the draft,
    // which the worker writes and ComponentsModule's sweeper opens as an MR.
    ComponentDraftsModule,
    // knowledge_list_api_operations / knowledge_get_api_operation (#78). Controller-free and read-only.
    ApiSpecsCoreModule,
    // knowledge_get_embed / knowledge_find_embeds (#470).
    EmbedsCoreModule,
    // The QA suite tools (#483): read, export, bind, rank, Generate. Controller-free; API-side, as Generate queues a run.
    ApiTestSuitesModule,
    // knowledge_get_test_run (#483, phase 5): the server runner's records. Controller-free.
    ApiRunnerCoreModule,
    // knowledge_lint_draft / knowledge_get_page_quality (#74). Controller-free and read-only.
    StyleLintModule,
    QualityCoreModule,
    // asOf resolution and release tags (#81). Controller-free.
    TemporalCoreModule,
    // knowledge_list_conflicts / knowledge_resolve_conflict (#81). Controller-free.
    ConflictsCoreModule,
    // knowledge_global_overview (#81). Controller-free.
    CommunitiesCoreModule,
    // knowledge_search_chat (#339). Controller-free.
    ChatSearchCoreModule,
    // The question flows behind knowledge_capture_decision / knowledge_flag_document (#425). Controller-free.
    FlowsCoreModule,
  ],
  // Stateless; also provided by GraphQueryModule, which carries the REST controller (#812).
  providers: [McpService, GraphQueryService],
  exports: [McpService],
})
export class McpCoreModule {}
