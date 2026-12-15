import { Module } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { ResolvedConnectorPlugin } from './adapters/connector.types.js';

/**
 * The workspace's plugin approval check (#1719, decision 10 corrected): does
 * this exact `id@version` resolve to an approved plugin in the workspace?
 * `ConnectorsCoreModule` provides the token as a factory over
 * `ConnectorPluginsService.resolveApproved`; the row it resolves is what the
 * pipeline host executes (#1720) and what the builder pass (#1721) runs, and
 * discovery reports `result !== null`.
 *
 * Token-indirected on purpose: the plugins service already injects
 * `ConnectorsService`, so a direct class injection would close an ESM cycle
 * that crashes at module evaluation — decorator metadata, before NestJS DI
 * could mediate it. The factory likewise injects only the `ModuleRef` and
 * resolves the service per call: a factory injecting it directly would close
 * the same cycle one layer up, in Nest's DI.
 *
 * The const and its shape live here (moved out of `connectors.service.ts` in
 * #1721) so `ComponentsCoreModule` can reach the token without importing
 * `ConnectorsCoreModule` — which it cannot, because that module imports this
 * one. `PluginResolverModule` below is the seam that makes that possible.
 */
export const CONNECTOR_PLUGIN_RESOLVER = 'connector-plugin-resolver';

/** The newest-approved-version lookup (#1735): the same factory, asked without a version. */
export const CONNECTOR_PLUGIN_LATEST_RESOLVER = 'connector-plugin-latest-resolver';

/** The token's shape: the workspace's approved row for the exact `id@version`, or null. */
export type ConnectorPluginResolver = (
  workspaceId: string,
  pluginId: string,
  version: string,
) => Promise<ResolvedConnectorPlugin | null>;

/**
 * The same token, asked for the newest approved version of one plugin id
 * (#1735): what a `.knowledge/pipeline.yml` entry naming `acme.foo` with no
 * version resolves to.
 */
export type ConnectorPluginLatestResolver = (
  workspaceId: string,
  pluginId: string,
) => Promise<ResolvedConnectorPlugin | null>;

/**
 * The string token `ConnectorsCoreModule` registers the plugins service under
 * (#1721, decision D1). `PluginResolverModule`'s factory looks this token up
 * instead of importing `ConnectorPluginsService` — a static import would close
 * the `tiny → connector-plugins.service → connectors.service → tiny(const)`
 * ESM cycle that crashes at module evaluation (the #1723 TDZ pattern). The
 * indirection is what keeps the tiny module a leaf.
 */
export const CONNECTOR_PLUGINS_SERVICE = 'connector-plugins-service';

/**
 * The slice of `ConnectorPluginsService` the factory calls, stated structurally
 * so the tiny module never imports the service class (the cycle above). The
 * real service satisfies it; `ConnectorsCoreModule` binds it with `useExisting`.
 */
interface PluginsApproval {
  resolveApproved(workspaceId: string, pluginId: string, version: string): Promise<ResolvedConnectorPlugin | null>;
  resolveLatestApproved(workspaceId: string, pluginId: string): Promise<ResolvedConnectorPlugin | null>;
}

/**
 * The tiny resolver module (#1721, decision D1): the one provider that lets
 * `ComponentsCoreModule` reach the plugin approval check without importing
 * `ConnectorsCoreModule`.
 *
 * It provides `CONNECTOR_PLUGIN_RESOLVER` as a factory over the
 * `CONNECTOR_PLUGINS_SERVICE` string token, resolved through the `ModuleRef`
 * with `{ strict: false }` — the token is registered by `ConnectorsCoreModule`,
 * a different module, and a strict (host-module-scoped) lookup would not see
 * it. The probe that settled the call form: a default-strict `moduleRef.get`
 * answers `null` for a token registered elsewhere; `{ strict: false }` searches
 * the whole container and resolves the `useExisting` alias.
 *
 * Only the lookup is wrapped: a missing provider (the rebuild-all script, which
 * boots no `ConnectorsCoreModule`) reads as `null` — not-approved, the honest
 * answer — while `resolveApproved`'s own errors propagate, exactly like
 * #1728's factory. The module is a leaf: it imports no service, so it closes
 * no cycle.
 */
@Module({
  providers: [
    {
      provide: CONNECTOR_PLUGIN_RESOLVER,
      inject: [ModuleRef],
      useFactory: (moduleRef: ModuleRef): ConnectorPluginResolver => async (
        workspaceId: string,
        pluginId: string,
        version: string,
      ): Promise<ResolvedConnectorPlugin | null> => {
        const service = approvalService(moduleRef);
        if (!service) return null;
        return service.resolveApproved(workspaceId, pluginId, version);
      },
    },
    {
      // The newest approved version of one id (#1735), behind the same token's
      // service lookup: a `.knowledge/pipeline.yml` entry names a bare plugin id.
      provide: CONNECTOR_PLUGIN_LATEST_RESOLVER,
      inject: [ModuleRef],
      useFactory: (moduleRef: ModuleRef): ConnectorPluginLatestResolver => async (
        workspaceId: string,
        pluginId: string,
      ): Promise<ResolvedConnectorPlugin | null> => {
        const service = approvalService(moduleRef);
        if (!service) return null;
        return service.resolveLatestApproved(workspaceId, pluginId);
      },
    },
  ],
  exports: [CONNECTOR_PLUGIN_RESOLVER, CONNECTOR_PLUGIN_LATEST_RESOLVER],
})
export class PluginResolverModule {}

/**
 * The approval service, or null when this process boots no `ConnectorsCoreModule`
 * (a hand-built harness, the rebuild-all script): absence reads as not-approved.
 */
function approvalService(moduleRef: ModuleRef): PluginsApproval | null {
  try {
    return moduleRef.get<PluginsApproval>(CONNECTOR_PLUGINS_SERVICE, { strict: false });
  } catch {
    return null;
  }
}
