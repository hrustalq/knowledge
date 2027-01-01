import { Module } from '@nestjs/common';
import { GraphModule } from '../graph/graph.module.js';
import { PermissionsCoreModule } from '../permissions/permissions-core.module.js';
import { PluginResolverModule } from '../connectors/plugin-resolver.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { ComponentUsagesService } from './component-usages.service.js';
import { WorkGraphService } from './work-graph.service.js';
import { ComponentsService } from './components.service.js';

/**
 * Component declarations and their derived `code` edges (#236), with no
 * controller, so the worker can import it: ingestion records declarations and
 * the codebase pull rebuilds the edges, both worker-side. The usages read
 * lives here too, so the MCP tool and the drift check (phase 4) can inject it.
 *
 * `StorageModule` is here for the mention builders (#1708): the host reads a
 * candidate page's head text only when the resolved selection asks for it.
 *
 * `PluginResolverModule` is here for the plugin builders (#1721): it is the
 * one provider that lets `ComponentsService` reach the workspace's plugin
 * approval check without importing `ConnectorsCoreModule` — which it cannot,
 * because that module imports this one. The token is `@Optional()` on the
 * service, so a context that never imports it (the rebuild-all script) simply
 * reads plugin selections as not-approved.
 */
@Module({
  imports: [PrismaModule, GraphModule, PermissionsCoreModule, StorageModule, PluginResolverModule],
  providers: [ComponentsService, ComponentUsagesService, WorkGraphService],
  exports: [ComponentsService, ComponentUsagesService, WorkGraphService],
})
export class ComponentsCoreModule {}
