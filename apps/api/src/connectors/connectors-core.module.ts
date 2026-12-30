import { Module } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { ApiSpecsCoreModule } from '../api-specs/api-specs-core.module.js';
import { DocumentsCoreModule } from '../documents/documents-core.module.js';
import { EventsModule } from '../events/events.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { ProjectsCoreModule } from '../projects/projects-core.module.js';
import { PermissionsCoreModule } from '../permissions/permissions-core.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { ComponentsCoreModule } from '../components/components-core.module.js';
import { ConnectorAdaptersModule } from './adapters/adapters.module.js';
import { CodeRepositoriesService } from './code-repositories.service.js';
import { CodeImportsService } from './code-imports.service.js';
import { ConnectorAclService } from './connector-acl.service.js';
import { ConnectorDiscoveryService } from './connector-discovery.service.js';
import { ConnectorLinksService } from './connector-links.service.js';
import { ConnectorPluginsService } from './connector-plugins.service.js';
import { ConnectorStagingService } from './connector-staging.service.js';
import { ConnectorSyncService } from './connector-sync.service.js';
import { ConnectorsService } from './connectors.service.js';
import {
  CONNECTOR_PLUGIN_RESOLVER,
  CONNECTOR_PLUGINS_SERVICE,
  PluginResolverModule,
} from './plugin-resolver.module.js';
import { GithubCoreModule } from './github/github-core.module.js';
import { RepoWikiService } from './repo-wiki.service.js';
import { FigmaFilesService } from '../embeds/figma-files.service.js';
import { FigmaOauthService } from '../embeds/figma-oauth.service.js';
import { NotificationsCoreModule } from '../notifications/notifications-core.module.js';
import { VerificationCoreModule } from '../verification/verification-core.module.js';
import { ConnectorQueueModule } from './connector-queue.module.js';
import { ConnectorScopeReconciler } from './connector-scopes.reconciler.js';
import { ConnectorScopeRunsService } from './connector-scopes.runs.js';
import { WebSourcesService } from './web-sources.service.js';
import { SourceRecipesService } from './source-recipes.service.js';
import { SourceSettingsService } from './source-settings.service.js';
import { AgentCoreModule } from '../agents/agent-core.module.js';
import { AiCoreModule } from '../ai/ai-core.module.js';
import { AssistantClientModule } from '../assistant/assistant-client.module.js';

/**
 * Connector configuration, credentials, links and the sync engine, with no
 * controllers and no auth dependencies — so the worker can import it
 * (docs/features/19). The AiCoreModule / WorkflowCoreModule shape.
 *
 * Note DocumentsCoreModule rather than DocumentsModule: the sync engine writes
 * pages in bulk from the worker, which is exactly why that split exists.
 */
@Module({
  imports: [
    PrismaModule,
    StorageModule,
    EventsModule,
    ProjectsCoreModule,
    DocumentsCoreModule,
    ApiSpecsCoreModule,
    ConnectorAdaptersModule,
    // ConnectorsService resolves a picker-configured connector's credential to
    // a freshly minted installation token, so the worker needs this too.
    GithubCoreModule,
    // Access mirroring (#76): restricting a page it writes, and announcing it.
    PermissionsCoreModule,
    // Component declarations re-resolve and their code edges rebuild after
    // each codebase pull (#236).
    ComponentsCoreModule,
    // Source-backed pages (#674): archive a gone source, flag its dependents,
    // alert the owner, and queue retries and resumes.
    VerificationCoreModule,
    NotificationsCoreModule,
    ConnectorQueueModule,
    // Extraction recipes (#674, phase 2): the `interpreter` drafts one when a version is held.
    AgentCoreModule,
    AiCoreModule,
    AssistantClientModule,
    // The tiny plugin-resolver module (#1721, decision D1): this module keeps
    // its own inline CONNECTOR_PLUGIN_RESOLVER factory below (the local provider
    // shadows the imported one for ConnectorsService), but importing the module
    // registers CONNECTOR_PLUGINS_SERVICE's lookup target so the same token
    // resolves for ComponentsService too.
    PluginResolverModule,
  ],
  providers: [
    CodeRepositoriesService,
    ConnectorsService,
    ConnectorAclService,
    ConnectorLinksService,
    ConnectorDiscoveryService,
    ConnectorStagingService,
    ConnectorSyncService,
    RepoWikiService,
    CodeImportsService,
    // The Figma connector's files and calls (#470): the embed picker and renderer, and pinning on pull.
    FigmaFilesService,
    // Its OAuth grants (#557): every Figma call resolves its token here, in both processes.
    FigmaOauthService,
    WebSourcesService,
    SourceRecipesService,
    SourceSettingsService,
    // #1663, session 2.2: starting and reading scope runs, and the pass itself.
    // Core, not API-side: the sweeper starts due runs from the worker.
    ConnectorScopeRunsService,
    ConnectorScopeReconciler,
    // #1713: the plugin registry's API half — the table's first reader. Core,
    // not API-side: the worker injects it in 6.3 to resolve an approved ref.
    ConnectorPluginsService,
    // The plugin resolver (#1719, decision 10 corrected): ConnectorsService
    // injects this token instead of the plugins service itself — the reverse
    // class import would close an ESM cycle that crashes at module evaluation,
    // and a factory injecting the plugins service here would close the same
    // cycle one layer up, in Nest's DI ("custom providers cannot be circular").
    // So the factory injects only the ModuleRef and resolves the service per
    // call — a run, long after boot, when the container can hand it out.
    // Approval stays the plugins service's method, ungated; the gate is the
    // call site's.
    {
      provide: CONNECTOR_PLUGIN_RESOLVER,
      inject: [ModuleRef],
      useFactory: (moduleRef: ModuleRef) => async (
        workspaceId: string,
        pluginId: string,
        version: string,
      ) =>
        moduleRef
          .get<ConnectorPluginsService>(ConnectorPluginsService)
          .resolveApproved(workspaceId, pluginId, version),
    },
    // The string token the tiny module's factory resolves (#1721, decision D1).
    // ComponentsService reaches the approval check through that factory (a
    // `{ strict: false }` ModuleRef lookup, whole-container); binding the token
    // to the service here is what makes the lookup land. ConnectorsService
    // keeps the inline factory above — a local provider shadows the imported
    // one for consumers in this module.
    {
      provide: CONNECTOR_PLUGINS_SERVICE,
      useExisting: ConnectorPluginsService,
    },
  ],
  exports: [
    CodeRepositoriesService,
    ConnectorsService,
    ConnectorAclService,
    ConnectorLinksService,
    ConnectorDiscoveryService,
    ConnectorStagingService,
    ConnectorSyncService,
    // The repo wiki's read side and regenerate (docs/features/46): shared by
    // the REST routes and the MCP tools, so exported like the rest.
    RepoWikiService,
    // The code-usage index (#236): written by the pull, read by the usage
    // routes and MCP tools of later phases.
    CodeImportsService,
    FigmaFilesService,
    FigmaOauthService,
    WebSourcesService,
    SourceSettingsService,
    // The reconcile run service and the sweeper that starts due scopes.
    ConnectorScopeRunsService,
    ConnectorScopeReconciler,
    // The plugin registry's API half (#1713): the worker injects it in 6.3.
    ConnectorPluginsService,
  ],
})
export class ConnectorsCoreModule {}
