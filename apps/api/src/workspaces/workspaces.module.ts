import { ConfirmedActionsController } from '../auth/confirmed-actions.controller.js';
import { ConfirmedActionsService } from '../auth/confirmed-actions.service.js';
import { SetupEffects } from '../auth/setup-effects.service.js';
import { RequestNotificationSweeper } from '../auth/request-notification.sweeper.js';
import { MailQueueModule } from '../mail/mail-queue.module.js';
import { InvitationsController } from './invitations.controller.js';
import { InvitationsService } from './invitations.service.js';
import { Module } from '@nestjs/common';
import { PermissionsCoreModule } from '../permissions/permissions-core.module.js';
import { AuthCoreModule } from '../auth/auth-core.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { WorkspaceDiscoveryController } from './workspace-discovery.controller.js';
import { WorkspaceDiscoveryService } from './workspace-discovery.service.js';
import { WorkspacesController } from './workspaces.controller.js';
import { WorkspacesService } from './workspaces.service.js';
import { WorkspaceTeardownService } from './workspace-teardown.service.js';
import { WorkspaceTeardownSweeper } from './workspace-teardown.sweeper.js';
import { ProjectsModule } from '../projects/projects.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { GraphModule } from '../graph/graph.module.js';
import { FulltextModule } from '../fulltext/fulltext.module.js';
import { ReadCacheCoreModule } from '../cache/read-cache.module.js';
import { VoiceModule } from '../voice/voice.module.js';

/**
 * Access-control management (workspaces + members) and workspace deletion
 * (#479). API-only module — keep it out of worker and MCP contexts (same
 * rationale as GraphQueryModule); the teardown sweeper must run where storage,
 * the graph and BM25 may be deleted from.
 */
@Module({
  imports: [MailQueueModule, PrismaModule, AuthCoreModule, PermissionsCoreModule, ProjectsModule, StorageModule, GraphModule, FulltextModule, ReadCacheCoreModule, VoiceModule],
  controllers: [ConfirmedActionsController, WorkspacesController, InvitationsController, WorkspaceDiscoveryController],
  providers: [ConfirmedActionsService, SetupEffects, RequestNotificationSweeper, InvitationsService, WorkspacesService, WorkspaceDiscoveryService, WorkspaceTeardownService, WorkspaceTeardownSweeper],
})
export class WorkspacesModule {}
