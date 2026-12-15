import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import type {
  ConnectorAclResponse,
  ConnectorGithubAccessResponse,
  ConnectorItemEventResponse,
  ConnectorPipelineEffectiveResponse,
  ConnectorPluginCandidatesResponse,
  ConnectorResponse,
  ConnectorRunEventResponse,
  ConnectorRunItemInfo,
  ConnectorRunItemResponse,
  ConnectorRunResponse,
  ConnectorTestResponse,
  ConnectorWorkItemResponse,
  ListConnectorLinksResponse,
  ListConnectorWorkItemsResponse,
  ListTrackerRoutesResponse,
  ListConnectorRunItemsResponse,
  ListConnectorRunsResponse,
  ListConnectorsResponse,
  ListReleasesResponse,
  RegenerateWikiResponse,
  RepoGuidanceImportResponse,
  RepoWikiInfo,
} from '@knowledge/contracts';
import { ActivityService } from '../activity/activity.service.js';
import { Access, CurrentPrincipal } from '../auth/access.decorator.js';
import type { Principal } from '../auth/principal.js';
import { ParseUuidPipe as ParseUUIDPipe } from '../common/validation.js';
import { ConnectorAclService } from './connector-acl.service.js';
import { ConnectorLinksService } from './connector-links.service.js';
import { ConnectorWorkItemsService } from './connector-work-items.service.js';
import { ConnectorItemAiService } from './connector-item-ai.service.js';
import { ConnectorItemsService } from './connector-items.service.js';
import { ConnectorPluginsService } from './connector-plugins.service.js';
import { ConnectorProducer } from './connector.producer.js';
import { ConnectorsService, toRunInfo, type InstallationReach } from './connectors.service.js';
import { GithubAccessService } from './github/github-access.service.js';
import { GithubBrowseService } from './github/github-browse.service.js';
import { WorkItemHandoffService } from './handoff/work-item-handoff.service.js';
import { PermissionService } from '../permissions/permission.service.js';
import { RepoGuidanceService } from './guidance/repo-guidance.service.js';
import { RepoWikiService } from './repo-wiki.service.js';
import {
  ConnectorItemAiDto,
  ConnectorItemEventDto,
  ConnectorPageQueryDto,
  ConnectorRunEventDto,
  CreateConnectorDto,
  MapExternalIdentityDto,
  UpdateConnectorAclDto,
  StartConnectorSyncDto,
  UpdateConnectorDto,
  CreateConnectorWorkItemDto,
  ConnectorWorkItemsQueryDto,
  LinkConnectorWorkItemDto,
  PutConnectorPipelineDto,
  PutStatusMapDto,
  RegenerateWikiDto,
  UpdateConnectorRunItemDto,
} from './connectors.dto.js';
import { Returns } from '../common/returns.decorator.js';

/**
 * Connector administration (docs/features/19).
 *
 * Reads are `viewer`, triggering a sync is `editor`, and anything touching
 * configuration or credentials is `admin` — a connector holds a token that
 * reaches an external system, so editing one is not an ordinary content edit.
 */
@ApiTags('connectors')
@Controller('v1/connectors')
export class ConnectorsController {
  constructor(
    private readonly connectors: ConnectorsService,
    private readonly links: ConnectorLinksService,
    private readonly workItems: ConnectorWorkItemsService,
    private readonly items: ConnectorItemsService,
    private readonly ai: ConnectorItemAiService,
    private readonly producer: ConnectorProducer,
    private readonly activity: ActivityService,
    private readonly githubAccess: GithubAccessService,
    private readonly repoWiki: RepoWikiService,
    private readonly acl: ConnectorAclService,
    private readonly guidance: RepoGuidanceService,
    private readonly handoffs: WorkItemHandoffService,
    private readonly permissions: PermissionService,
    private readonly githubBrowse: GithubBrowseService,
    private readonly plugins: ConnectorPluginsService,
  ) {}

  /** Binding an `app` connection needs the caller's own GitHub account to reach it (GHSA-52pw-fwcw-7mmf). */
  private reach(principal?: Principal): InstallationReach | undefined {
    return principal ? (installationId) => this.githubBrowse.reaches(principal.userId, installationId) : undefined;
  }

  @Get()
  @Returns('ListConnectorsResponse')
  @Access('viewer', 'query')
  @ApiOperation({ summary: 'List the connectors configured in a workspace' })
  @ApiQuery({ name: 'workspaceId', required: true })
  async list(
    @Query('workspaceId', ParseUUIDPipe) workspaceId: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<ListConnectorsResponse> {
    return { workspaceId, connectors: await this.connectors.list(await this.permissions.scopeFor(principal, workspaceId)) };
  }

  @Post()
  @Returns('ConnectorResponse')
  @Access('admin', 'body')
  @ApiOperation({ summary: 'Register a connection to an external system' })
  async create(
    @Body() dto: CreateConnectorDto,
    @CurrentPrincipal() principal?: Principal,
  ): Promise<ConnectorResponse> {
    const connector = await this.connectors.create(dto, principal?.userId, this.reach(principal));
    void this.activity.record({
      workspaceId: dto.workspaceId,
      actor: principal?.userId,
      action: 'connector.created',
      subjectId: connector.id,
      metadata: { title: connector.name, kind: connector.kind },
    });
    return { connector };
  }

  /**
   * Declared **before** `@Get(':id')`, or `:id` claims the literal "runs".
   * It lives on its own segment rather than `:id/runs/:runId` because a run id
   * already reaches a connector, so the ACL resolves the workspace from the run.
   */
  @Get('runs/:runId')
  @Returns('ConnectorRunResponse')
  @Access('viewer', 'connector-run')
  @ApiOperation({ summary: 'One sync run — the poll target' })
  async run(@Param('runId', ParseUUIDPipe) runId: string, @CurrentPrincipal() principal: Principal): Promise<ConnectorRunResponse> {
    const [run] = await this.connectors.visibleRuns(await this.scopeOfRun(runId, principal), [await this.items.runInfo(runId)]);
    return { run };
  }

  // --- staged items (docs/features/26) ---
  //
  // All under `runs/:runId`, and all declared before `@Get(':id')` for the same
  // reason that route is: Nest matches in declaration order, so `:id` would
  // otherwise swallow the literal "runs".

  @Get('runs/:runId/items')
  @Returns('ListConnectorRunItemsResponse')
  @Access('viewer', 'connector-run')
  @ApiOperation({ summary: 'The tree of items this run found — flat rows joined by parentItemId' })
  async listItems(
    @Param('runId', ParseUUIDPipe) runId: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<ListConnectorRunItemsResponse> {
    const { items, truncated } = await this.items.listItems(runId, await this.scopeOfRun(runId, principal));
    return { runId, items, truncated };
  }

  private async scopeOfRun(runId: string, principal: Principal) {
    return this.permissions.scopeFor(principal, (await this.items.requireRun(runId)).workspaceId);
  }

  @Get('runs/:runId/items/:itemId')
  @Returns('ConnectorRunItemResponse')
  @Access('viewer', 'connector-run')
  @ApiOperation({ summary: 'One item with the document it would write, before it writes it' })
  async getItem(
    @Param('runId', ParseUUIDPipe) runId: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<ConnectorRunItemResponse> {
    return this.items.getItem(runId, itemId, await this.scopeOfRun(runId, principal));
  }

  @Patch('runs/:runId/items/:itemId')
  @Access('editor', 'connector-run')
  @ApiOperation({ summary: 'Correct a staged item before approving it' })
  async updateItem(
    @Param('runId', ParseUUIDPipe) runId: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() dto: UpdateConnectorRunItemDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<{ item: ConnectorRunItemInfo }> {
    return { item: await this.items.updateItem(runId, itemId, dto, await this.scopeOfRun(runId, principal)) };
  }

  @Post('runs/:runId/items/:itemId/ai')
  @Access('editor', 'connector-run')
  @ApiOperation({ summary: 'Ask the drafter to clean up the conversion, or merge it with the current page' })
  async itemAi(
    @Param('runId', ParseUUIDPipe) runId: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() dto: ConnectorItemAiDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<{ item: ConnectorRunItemInfo }> {
    await this.items.requireReadable(runId, itemId, await this.scopeOfRun(runId, principal));
    return { item: await this.ai.run(runId, itemId, dto.op, principal) };
  }

  @Post('runs/:runId/items/:itemId/events')
  @Returns('ConnectorItemEventResponse')
  @Access('editor', 'connector-run')
  @ApiOperation({ summary: 'Approve, skip, reject, retry or revert an item — optionally its whole subtree' })
  async itemEvent(
    @Param('runId', ParseUUIDPipe) runId: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() dto: ConnectorItemEventDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<ConnectorItemEventResponse> {
    const scope = await this.scopeOfRun(runId, principal);
    const { items, run } = await this.items.sendItemEvent(runId, itemId, dto.type, dto.subtree ?? false, scope);
    const [visible] = await this.connectors.visibleRuns(scope, [run]);
    return { items, run: visible };
  }

  @Post('runs/:runId/events')
  @Returns('ConnectorRunEventResponse')
  @Access('editor', 'connector-run')
  @ApiOperation({ summary: 'Pause, resume, step, cancel, or approve everything staged' })
  async runEvent(
    @Param('runId', ParseUUIDPipe) runId: string,
    @Body() dto: ConnectorRunEventDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<ConnectorRunEventResponse> {
    const scope = await this.scopeOfRun(runId, principal);
    const [run] = await this.connectors.visibleRuns(scope, [await this.items.sendRunEvent(runId, dto.type, scope)]);
    return { run };
  }

  /**
   * A dedicated route rather than fields on create/update (#1694): a pipeline is
   * structured and phase 7 edits it with its own form, so existing create/update
   * clients keep their shape. A bad pipeline is a 400 from the DTO validator
   * before any write; the service refuses a kind that cannot read one.
   * Declared before `@Get(':id')`, like every other literal segment here.
   */
  @Put(':id/pipeline')
  @Returns('ConnectorResponse')
  @Access('admin', 'connector')
  @ApiOperation({ summary: "Replace the connector's pipeline; null restores the legacy derivation from config" })
  async setPipeline(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PutConnectorPipelineDto,
    @CurrentPrincipal() principal?: Principal,
  ): Promise<ConnectorResponse> {
    const connector = await this.connectors.setPipeline(id, dto);
    void this.activity.record({
      workspaceId: connector.workspaceId,
      actor: principal?.userId,
      action: 'connector.updated',
      subjectId: connector.id,
      metadata: { title: connector.name, fields: ['pipeline'] },
    });
    return { connector };
  }

  /**
   * What the next run will execute after `.knowledge/pipeline.yml` narrowed
   * the connector's pipeline, and what the file removed or refused (#1736).
   */
  @Get(':id/pipeline/effective')
  @Returns('ConnectorPipelineEffectiveResponse')
  @Access('admin', 'connector')
  @ApiOperation({ summary: 'The pipeline the next run executes, narrowed by the repository file, with what it removed or refused' })
  effectivePipeline(@Param('id', ParseUUIDPipe) id: string): Promise<ConnectorPipelineEffectiveResponse> {
    return this.connectors.effectivePipeline(id);
  }

  /**
   * The repository's `.knowledge/plugins/` packages, read and never executed
   * (#1736) — what the plugin candidate card reviews before **Publish**
   * (`POST /v1/connector-plugins`). 404 while `CONNECTOR_PLUGIN_SCRIPTS` is off,
   * exactly like the registry routes.
   */
  @Post(':id/pipeline/plugin-candidates')
  @Returns('ConnectorPluginCandidatesResponse')
  @Access('admin', 'connector')
  @ApiOperation({ summary: 'Scan the repository for pipeline plugin packages: manifest, checksum and approval state, without running a byte' })
  pluginCandidates(@Param('id', ParseUUIDPipe) id: string): Promise<ConnectorPluginCandidatesResponse> {
    return this.plugins.candidates(id);
  }

  @Get(':id')
  @Returns('ConnectorResponse')
  @Access('viewer', 'connector')
  @ApiOperation({ summary: 'Read one connector' })
  async get(@Param('id', ParseUUIDPipe) id: string, @CurrentPrincipal() principal: Principal): Promise<ConnectorResponse> {
    const connector = await this.connectors.get(id);
    const scope = await this.permissions.scopeFor(principal, connector.workspaceId);
    const [lastRun] = await this.connectors.visibleRuns(scope, [connector.lastRun]);
    return { connector: { ...connector, lastRun } };
  }

  /**
   * What GitHub has granted this connector's installation, against what the
   * App asks for and what its features need, plus the way back through OAuth
   * (docs/features/36). `admin`, like browsing the picker: it is the shape of a
   * credential's reach.
   */
  @Get(':id/github')
  @Returns('ConnectorGithubAccessResponse')
  @Access('admin', 'connector')
  @ApiOperation({ summary: "The connector's GitHub App grants and the viewer's GitHub identity" })
  async github(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<ConnectorGithubAccessResponse> {
    return this.githubAccess.forConnector(await this.connectors.require(id), principal.userId);
  }

  @Patch(':id')
  @Returns('ConnectorResponse')
  @Access('admin', 'connector')
  @ApiOperation({ summary: 'Update a connector; null clears a credential, absent keeps it' })
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateConnectorDto,
    @CurrentPrincipal() principal?: Principal,
  ): Promise<ConnectorResponse> {
    const connector = await this.connectors.update(id, dto, this.reach(principal));
    void this.activity.record({
      workspaceId: connector.workspaceId,
      actor: principal?.userId,
      action: 'connector.updated',
      subjectId: connector.id,
      // Never the credential itself — only which fields moved.
      metadata: {
        title: connector.name,
        fields: Object.keys(dto).filter((k) => k !== 'credential' && k !== 'webhookSecret'),
      },
    });
    return { connector };
  }

  @Delete(':id')
  @Access('admin', 'connector')
  @ApiOperation({ summary: 'Delete a connector; the pages it created are kept' })
  async remove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPrincipal() principal?: Principal,
  ): Promise<{ ok: true }> {
    const connector = await this.connectors.get(id);
    await this.connectors.remove(id);
    void this.activity.record({
      workspaceId: connector.workspaceId,
      actor: principal?.userId,
      action: 'connector.deleted',
      // The row is gone by now, so `record` cannot look its project up.
      projectId: connector.projectId,
      subjectId: id,
      metadata: { title: connector.name },
    });
    return { ok: true };
  }

  // --- access mirroring (#76, phase 6) ---
  //
  // `admin` throughout, like the GitHub access card: who may read the pages a
  // connector writes is the connector's most consequential setting, and the
  // identity list names people from outside the workspace.

  @Get(':id/acl')
  @Returns('ConnectorAclResponse')
  @Access('admin', 'connector')
  @ApiOperation({ summary: "How the connector mirrors upstream access, and the upstream people it has seen" })
  aclSettings(@Param('id', ParseUUIDPipe) id: string): Promise<ConnectorAclResponse> {
    return this.acl.describe(id);
  }

  @Put(':id/acl')
  @Returns('ConnectorAclResponse')
  @Access('admin', 'connector')
  @ApiOperation({ summary: 'Change access mirroring; switching it off turns what it mirrored into manual access' })
  async updateAcl(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateConnectorAclDto,
    @CurrentPrincipal() principal?: Principal,
  ): Promise<ConnectorAclResponse> {
    const refresh = await this.acl.updateSettings(id, dto);
    if (refresh) await this.producer.enqueueAcl(id);
    const result = await this.acl.describe(id);
    const row = await this.connectors.require(id);
    void this.activity.record({
      workspaceId: row.workspaceId,
      actor: principal?.userId,
      action: 'connector.updated',
      subjectId: id,
      metadata: { title: row.name, fields: ['aclMode'], aclMode: dto.mode },
    });
    return result;
  }

  @Put(':id/acl/identities/:identityId')
  @Returns('ConnectorAclResponse')
  @Access('admin', 'connector')
  @ApiOperation({ summary: 'Map an upstream identity to a workspace member by hand, or clear the mapping' })
  async mapIdentity(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('identityId', ParseUUIDPipe) identityId: string,
    @Body() dto: MapExternalIdentityDto,
  ): Promise<ConnectorAclResponse> {
    await this.acl.mapIdentity(id, identityId, dto.userId);
    // The pages and groups naming them are rewritten by the refresh.
    await this.producer.enqueueAcl(id);
    return this.acl.describe(id);
  }

  @Post(':id/acl/sync')
  @Returns('ConnectorAclResponse')
  @Access('admin', 'connector')
  @ApiOperation({ summary: 'Refresh mirrored access now — permission calls only, no content' })
  async syncAcl(@Param('id', ParseUUIDPipe) id: string): Promise<ConnectorAclResponse> {
    const row = await this.connectors.require(id);
    if (row.aclMode !== 'off') await this.producer.enqueueAcl(id);
    return this.acl.describe(id);
  }

  @Post(':id/test')
  @Returns('ConnectorTestResponse')
  @Access('admin', 'connector')
  @ApiOperation({ summary: 'Prove the credential and configuration reach the external system' })
  test(@Param('id', ParseUUIDPipe) id: string): Promise<ConnectorTestResponse> {
    return this.connectors.testConnection(id);
  }

  @Post(':id/sync')
  @Returns('ConnectorRunResponse')
  @Access('editor', 'connector')
  @ApiOperation({ summary: 'Start a sync run' })
  async sync(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: StartConnectorSyncDto,
    @CurrentPrincipal() principal?: Principal,
  ): Promise<ConnectorRunResponse> {
    const row = await this.connectors.require(id);
    const run = await this.connectors.createRun(row, dto.direction === 'push' ? 'push' : 'pull', 'manual', {
      externalIds: dto.externalIds,
      actorId: principal?.userId,
    });
    await this.producer.enqueue(run.id);
    return { run: toRunInfo(run) };
  }

  @Get(':id/runs')
  @Returns('ListConnectorRunsResponse')
  @Access('viewer', 'connector')
  @ApiOperation({ summary: 'Recent sync runs, newest first' })
  async runs(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ConnectorPageQueryDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<ListConnectorRunsResponse> {
    const page = await this.connectors.listRuns(id, query);
    const scope = await this.permissions.scopeFor(principal, (await this.connectors.require(id)).workspaceId);
    return { connectorId: id, ...page, runs: await this.connectors.visibleRuns(scope, page.runs) };
  }

  @Get(':id/links')
  @Returns('ListConnectorLinksResponse')
  @Access('viewer', 'connector')
  @ApiOperation({ summary: 'The external item <-> page identity map' })
  async connectorLinks(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ConnectorPageQueryDto,
  ): Promise<ListConnectorLinksResponse> {
    return { connectorId: id, ...(await this.links.listForConnector(id, query)) };
  }

  @Delete(':id/links/:linkId')
  @Access('editor', 'connector')
  @ApiOperation({ summary: 'Stop syncing one page; the page itself is kept' })
  async unlink(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('linkId', ParseUUIDPipe) linkId: string,
    @CurrentPrincipal() principal?: Principal,
  ): Promise<{ ok: true }> {
    const connector = await this.connectors.get(id);
    await this.links.remove(id, linkId);
    void this.activity.record({
      workspaceId: connector.workspaceId,
      actor: principal?.userId,
      action: 'connector.link.removed',
      subjectId: id,
      metadata: { title: connector.name },
    });
    return { ok: true };
  }

  // --- repo wiki (docs/features/46) ---

  @Get(':id/wiki')
  @Returns('RepoWikiInfo')
  @Access('viewer', 'connector')
  @ApiOperation({ summary: "The repo wiki's sections, steering and asked-vs-applied effort" })
  wiki(@Param('id', ParseUUIDPipe) id: string): Promise<RepoWikiInfo> {
    return this.repoWiki.info(id);
  }

  @Post(':id/wiki/regenerate')
  @Returns('RegenerateWikiResponse')
  @Access('editor', 'connector')
  @ApiOperation({ summary: 'Queue a run that re-derives the repo wiki, or some of its sections' })
  async regenerateWiki(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RegenerateWikiDto,
    @CurrentPrincipal() principal?: Principal,
  ): Promise<RegenerateWikiResponse> {
    const run = await this.repoWiki.regenerate(id, { ...dto, actorId: principal?.userId });
    await this.producer.enqueue(run.id);
    return { runId: run.id };
  }

  @Get(':id/releases')
  @Returns('ListReleasesResponse')
  @Access('viewer', 'connector')
  @ApiOperation({ summary: 'Release notes pages: Unreleased and one per tag, with breaking counts' })
  releases(@Param('id', ParseUUIDPipe) id: string): Promise<ListReleasesResponse> {
    return this.repoWiki.releases(id);
  }

  // --- repo guidance (#70) ---

  @Post(':id/guidance/import')
  @Returns('RepoGuidanceImportResponse')
  @Access('admin', 'connector')
  @ApiOperation({
    summary: "Read the repository's AGENTS.md / CLAUDE.md / .cursorrules… into disabled skills now",
  })
  importGuidance(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPrincipal() principal?: Principal,
  ): Promise<RepoGuidanceImportResponse> {
    return this.guidance.importFrom(id, principal?.userId);
  }

  // --- work items (docs/features/32) ---

  @Get(':id/work-items')
  @Returns('ListConnectorWorkItemsResponse')
  @Access('viewer', 'connector')
  @ApiOperation({ summary: 'Issues and pull requests on the connected repository' })
  async workItemList(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ConnectorWorkItemsQueryDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<ListConnectorWorkItemsResponse> {
    const connector = await this.connectors.require(id);
    return this.workItems.page(await this.permissions.scopeFor(principal, connector.workspaceId), connector, query);
  }

  /**
   * `editor`, not `admin`, and deliberately a lower bar than editing the
   * connector: opening an issue is ordinary work on the content this workspace
   * already syncs, while changing the connector's credential is not.
   */
  @Post(':id/work-items')
  @Returns('ConnectorWorkItemResponse')
  @Access('editor', 'connector')
  @ApiOperation({ summary: 'Open an issue on the connected repository' })
  async workItemCreate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateConnectorWorkItemDto,
    @CurrentPrincipal() principal?: Principal,
  ): Promise<ConnectorWorkItemResponse> {
    const connector = await this.connectors.require(id);
    const workItem = await this.workItems.create(connector, dto);
    void this.activity.record({
      workspaceId: connector.workspaceId,
      actor: principal?.userId,
      action: 'connector.work-item.created',
      subjectId: id,
      ...(workItem.documentId ? { documentId: workItem.documentId } : {}),
      metadata: { title: workItem.title, number: workItem.number, url: workItem.url },
    });
    return { workItem };
  }

  @Post(':id/work-items/:workItemId/link')
  @Returns('ConnectorWorkItemResponse')
  @Access('editor', 'connector')
  @ApiOperation({
    summary: 'Attach a work item to a page, so its events can reach a workflow, or to an anchor, so status syncs (#424)',
  })
  async workItemLink(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('workItemId', ParseUUIDPipe) workItemId: string,
    @Body() dto: LinkConnectorWorkItemDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<ConnectorWorkItemResponse> {
    const connector = await this.connectors.require(id);
    return { workItem: await this.handoffs.link(principal, connector, workItemId, dto) };
  }

  @Delete(':id/work-items/:workItemId/link')
  @Returns('ConnectorWorkItemResponse')
  @Access('editor', 'connector')
  @ApiOperation({ summary: 'Detach a work item from its page and anchor; sync stops, the ticket stays open' })
  async workItemUnlink(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('workItemId', ParseUUIDPipe) workItemId: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<ConnectorWorkItemResponse> {
    const connector = await this.connectors.require(id);
    return { workItem: await this.handoffs.unlink(principal, connector, workItemId) };
  }

  @Get(':id/tracker-routes')
  @Returns('ListTrackerRoutesResponse')
  @Access('viewer', 'connector')
  @ApiOperation({ summary: 'The knowledge projects that hand off to this tracker connector (#424)' })
  async trackerRoutes(@Param('id', ParseUUIDPipe) id: string): Promise<ListTrackerRoutesResponse> {
    return { routes: await this.handoffs.routesFor(id) };
  }

  @Put(':id/status-map')
  @Returns('ConnectorResponse')
  @Access('admin', 'connector')
  @ApiOperation({ summary: "Override how the tracker's statuses map onto open / in progress / done / won't do (#424)" })
  async statusMap(@Param('id', ParseUUIDPipe) id: string, @Body() dto: PutStatusMapDto): Promise<ConnectorResponse> {
    const row = await this.connectors.require(id);
    await this.handoffs.putStatusMap(row, dto);
    return { connector: await this.connectors.get(id) };
  }

  @Post(':id/work-items/:workItemId/retry')
  @Returns('ConnectorWorkItemResponse')
  @Access('editor', 'connector')
  @ApiOperation({ summary: 'Retry a failed status transition, or re-check an orphaned ticket (#424)' })
  async workItemRetry(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('workItemId', ParseUUIDPipe) workItemId: string,
  ): Promise<ConnectorWorkItemResponse> {
    const connector = await this.connectors.require(id);
    return { workItem: await this.handoffs.retry(connector, workItemId) };
  }
}
