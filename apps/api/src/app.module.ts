import { Module, type OnModuleInit } from '@nestjs/common';
import { BootstrapModule } from './config/bootstrap.module.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { OpsBeaconModule } from './observability/ops-beacon.js';
import { PlatformAccessPolicyService } from './auth/platform-access-policy.service.js';
import { AuthModule } from './auth/auth.module.js';
import { SsoModule } from './auth/sso/sso.module.js';
import { ScimModule } from './scim/scim.module.js';
import { UsersModule } from './users/users.module.js';
import { AdminModule } from './admin/admin.module.js';
import { WorkspacesModule } from './workspaces/workspaces.module.js';
import { WorkspacePurposeModule } from './workspace-purpose/workspace-purpose.module.js';
import { PermissionsModule } from './permissions/permissions.module.js';
import { CapturesModule } from './captures/captures.module.js';
import { ProfilesModule } from './profiles/profiles.module.js';
import { ProjectsModule } from './projects/projects.module.js';
import { GraphQueryModule } from './graph/graph-query.module.js';
import { IngestionAdminModule } from './ingestion/ingestion-admin.module.js';
import { DocumentsModule } from './documents/documents.module.js';
import { AttachmentsModule } from './attachments/attachments.module.js';
import { EmbedsModule } from './embeds/embeds.module.js';
import { AvatarsModule } from './avatars/avatars.module.js';
import { ImageProxyModule } from './image-proxy/image-proxy.module.js';
import { SearchModule } from './search/search.module.js';
import { ContextModule } from './context/context.module.js';
import { EntitiesModule } from './entities/entities.module.js';
import { ActivityModule } from './activity/activity.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { EventsApiModule } from './events/events-api.module.js';
import { CollabModule } from './collab/collab.module.js';
import { AssistantModule } from './assistant/assistant.module.js';
import { ConnectorsModule } from './connectors/connectors.module.js';
import { DriftModule } from './connectors/drift/drift.module.js';
import { ScribePublishModule } from './connectors/handoff/scribe-publish.module.js';
import { LintModule } from './documents/lint/lint.module.js';
import { AiModule } from './ai/ai.module.js';
import { ConfiguratorModule } from './configurator/configurator.module.js';
import { HomeModule } from './home/home.module.js';
import { GlossaryModule } from './glossary/glossary.module.js';
import { ImportModule } from './import/import.module.js';
import { MemosModule } from './memos/memos.module.js';
import { NotesModule } from './notes/notes.module.js';
import { VoiceModule } from './voice/voice.module.js';
import { PlaudModule } from './plaud/plaud.module.js';
import { WorkflowsModule } from './workflows/workflows.module.js';
import { WorkflowMaterializeModule } from './workflows/workflow-materialize.module.js';
import { TemplatesModule } from './templates/templates.module.js';
import { ComponentsModule } from './components/components.module.js';
import { ApiSpecsModule } from './api-specs/api-specs.module.js';
import { AnalyticsModule } from './analytics/analytics.module.js';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { McpHttpModule } from './mcp/mcp-http.module.js';
import { OAuthModule } from './oauth/oauth.module.js';
import { AiReadableModule } from './ai-readable/ai-readable.module.js';
import { FeedbackModule } from './feedback/feedback.module.js';
import { VerificationModule } from './verification/verification.module.js';
import { QualityModule } from './quality/quality.module.js';
import { TemporalModule } from './temporal/temporal.module.js';
import { ConflictsModule } from './conflicts/conflicts.module.js';
import { CommunitiesModule } from './communities/communities.module.js';
import { PublishingModule } from './publishing/publishing.module.js';
import { PublicModule } from './public/public.module.js';
import { ExportModule } from './export/export.module.js';
import { ChatModule } from './chat/chat.module.js';
import { MemoryModule } from './memory/memory.module.js';
import { SkillImportsModule } from './skill-packages/skill-imports.module.js';

@Module({
  imports: [
    BootstrapModule,
    OpsBeaconModule.forProcess('api'),
    PrismaModule,
    AuthModule,
    // Enterprise SSO (#75): API-only, every route 404s unless AUTH_SSO_ENABLED.
    SsoModule,
    // SCIM provisioning (#75): API-only, every route 404s unless AUTH_SCIM_ENABLED.
    ScimModule,
    UsersModule,
    AdminModule,
    WorkspacesModule,
    WorkspacePurposeModule,
    PermissionsModule,
    ProfilesModule,
    ProjectsModule,
    DocumentsModule,
    AttachmentsModule,
    EmbedsModule,
    AvatarsModule,
    ImageProxyModule,
    SearchModule,
    ContextModule,
    EntitiesModule,
    GraphQueryModule,
    IngestionAdminModule,
    ActivityModule,
    NotificationsModule,
    EventsApiModule,
    CollabModule,
    AssistantModule,
    AiModule,
    // The configurator (#1250): proposals, and applying them through the agent and connector writers.
    ConfiguratorModule,
    HomeModule,
    ConnectorsModule,
    // Publishes finished drift checks (docs/features/35); API-only, sweeper.
    DriftModule,
    ScribePublishModule,
    // The merge request style lint (#74): trigger, publisher, routes. API-only.
    LintModule,
    GlossaryModule,
    ImportModule,
    MemosModule,
    NotesModule,
    // Voice enrollment (#1403, 2.2). API-only: the controller; the vector and the
    // sample are written here, the embedding is the worker's (#1557).
    VoiceModule,
    PlaudModule,
    WorkflowsModule,
    // API-only: materialisation writes pages, so it runs here and not in the
    // MCP process, which imports WorkflowCoreModule for its read/start tools.
    WorkflowMaterializeModule,
    // Page templates (issue #69). API-only: the controller; DocumentsCoreModule
    // loads TemplatesCoreModule on its own to create a page from one.
    TemplatesModule,
    ComponentsModule,
    ApiSpecsModule,
    // Plain-markdown reads for agents (issue #68). API-only: carries a controller.
    AiReadableModule,
    // Votes on answers (docs/features/38, issue #67 phase 2). API-only: the
    // controller; the worker loads FeedbackCoreModule on its own.
    FeedbackModule,
    // Page verification, archive and the knowledge-health dashboard
    // (docs/features/39 + 40, issue #66). API-only: the controllers.
    VerificationModule,
    // Docs quality reads (#74, phase 5). API-only: the controller; the scores
    // are the worker auditor's, and MCP loads QualityCoreModule.
    QualityModule,
    // Release tags and the graph timeline (#81, phase 2). API-only: the
    // controller; MCP loads TemporalCoreModule.
    TemporalModule,
    // Contradictions between pages (#81, phase 5). API-only: the controller;
    // the worker's arbiter and MCP load ConflictsCoreModule.
    ConflictsModule,
    // Community summaries for global questions (#81, phase 7). API-only: the
    // controller; the assistant and MCP load CommunitiesCoreModule.
    CommunitiesModule,
    // Share links (docs/features/43, issue #77). API-only: the management
    // routes, and the anonymous /v1/public reader with its rate limiter.
    PublishingModule,
    PublicModule,
    // Exports (docs/features/45, issue #77 phase 2c). API-only: the routes and
    // the expiry sweeper; the building is ExportWorkerModule's.
    ExportModule,
    // Chat bots (issue #71). API-only: the webhook, settings, and the answer
    // turn, which runs here on a detached continuation with a reaper.
    ChatModule,
    // Agent-session captures (issue #73): the REST routes, the inbox and the
    // stranded-capture sweeper. API-only; MCP loads CapturesCoreModule alone.
    CapturesModule,
    // MCP over Streamable HTTP at /v1/mcp (docs/features/33) — the stdio
    // server's tools, bound per request to the caller's principal.
    McpHttpModule,
    // OAuth for MCP clients (#1352): the consent routes; main.ts mounts the protocol endpoints.
    OAuthModule,
    // Usage analytics (#79): the page-view beacon. API-only; recording is
    // AnalyticsCoreModule's, which search, MCP and the worker load.
    AnalyticsModule,
    // Memory banks (#986): the native memory API and its web routes under /v1/memory.
    // API-only; every route 404s unless MEMORY_ENABLED.
    MemoryModule,
    // Manual skill imports (#1908): reserve/finalize routes for pasted text,
    // files, folders and ZIP archives. API-only.
    SkillImportsModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule implements OnModuleInit {
  constructor(private readonly accessPolicy: PlatformAccessPolicyService) {}

  // AuthModule also boots in stdio MCP. Only the HTTP API owns the first import.
  onModuleInit(): Promise<void> {
    return this.accessPolicy.initialize();
  }
}
