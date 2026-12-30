import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import {
  CONNECTOR_KINDS,
  type ConnectionBranchesResponse,
  type ConnectionLinksResponse,
  type ConnectionNamespacesResponse,
  type ConnectionResourcesResponse,
  type ConnectionResponse,
  type ConnectionsWaitResponse,
  type ConnectorKind,
  type ListConnectionsResponse,
} from '@knowledge/contracts';
import { ActivityService } from '../activity/activity.service.js';
import { Access, CurrentPrincipal } from '../auth/access.decorator.js';
import type { Principal } from '../auth/principal.js';
import { CachePolicy } from '../common/http-cache.js';
import { Returns } from '../common/returns.decorator.js';
import { ParseUuidPipe as ParseUUIDPipe } from '../common/validation.js';
import { MAX_PAGES } from './adapters/connection-providers.js';
import type { CodeLinksResponse } from '@knowledge/contracts';
import { PermissionService } from '../permissions/permission.service.js';
import { GithubBrowseService } from './github/github-browse.service.js';
import { CodeRepositoriesService } from './code-repositories.service.js';
import { LinkCodeDto } from './connections.dto.js';
import { ConnectionsService } from './connections.service.js';
import { CreateConnectionLinksDto, CreateTokenConnectionDto, UpdateConnectionDto } from './connections.dto.js';

/**
 * A workspace's connections (#564): one account's access to an upstream
 * system, and the link screen's reads. Admin throughout — a connection is a
 * credential, and linking creates connectors.
 */
@ApiTags('connections')
@Controller('v1/connections')
export class ConnectionsController {
  constructor(
    private readonly connections: ConnectionsService,
    private readonly activity: ActivityService,
    private readonly repositories: CodeRepositoriesService,
    private readonly permissions: PermissionService,
    private readonly browse: GithubBrowseService,
  ) {}

  @Get()
  @Returns('ListConnectionsResponse')
  @Access('admin', 'query')
  @ApiOperation({ summary: "List the workspace's connections and the connectors using each" })
  @ApiQuery({ name: 'workspaceId', required: true })
  list(@Query('workspaceId', ParseUUIDPipe) workspaceId: string): Promise<ListConnectionsResponse> {
    return this.connections.list(workspaceId);
  }

  /**
   * The long poll the connect flow holds open while another tab is at the
   * provider (#564). Declared before `:id`. Never stored by anything: the
   * answer is only meaningful at the moment it is given.
   */
  @Get('wait')
  @Returns('ConnectionsWaitResponse')
  @Access('admin', 'query')
  @CachePolicy('no-store')
  @ApiOperation({ summary: 'Answer when connections change, or after about 25 s' })
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiQuery({ name: 'since', required: false, description: 'The last fingerprint seen; omit to read the current one at once' })
  wait(
    @Query('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Query('since') since: string | undefined,
    @Req() req: Request,
    @CurrentPrincipal() principal?: Principal,
  ): Promise<ConnectionsWaitResponse> {
    const gone = new AbortController();
    req.on('close', () => gone.abort());
    return this.connections.wait(workspaceId, principal?.userId ?? null, since?.slice(0, 64), gone.signal);
  }

  @Post()
  @Returns('ConnectionResponse')
  @Access('admin', 'body')
  @ApiOperation({ summary: "Connect a pasted token, or one of the caller's credentials; the same account again moves onto it" })
  async create(@Body() dto: CreateTokenConnectionDto, @CurrentPrincipal() principal?: Principal): Promise<ConnectionResponse> {
    return { connection: await this.connections.saveToken(dto, principal?.userId ?? null) };
  }

  @Patch(':id')
  @Returns('ConnectionResponse')
  @Access('admin', 'connection')
  @ApiOperation({ summary: "Rotate a token connection (same account only), or move it onto the caller's own credential" })
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateConnectionDto,
    @CurrentPrincipal() principal?: Principal,
  ): Promise<ConnectionResponse> {
    return { connection: await this.connections.rotate(id, dto, principal?.userId ?? null) };
  }

  @Delete(':id')
  @HttpCode(204)
  @Access('admin', 'connection')
  @ApiOperation({ summary: 'Delete a connection no connector uses (409 names the ones that do)' })
  async remove(@Param('id', ParseUUIDPipe) id: string): Promise<void> {
    await this.connections.remove(id);
  }

  @Get(':id/namespaces')
  @Returns('ConnectionNamespacesResponse')
  @Access('admin', 'connection')
  @ApiOperation({ summary: 'One level of what this connection can browse: GitLab groups/subgroups, GitHub orgs and users' })
  @ApiQuery({ name: 'kind', enum: CONNECTOR_KINDS, required: true })
  @ApiQuery({ name: 'parent', required: false, description: 'A namespace id from this route; omit for the roots' })
  @ApiQuery({ name: 'q', required: false })
  namespaces(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('kind') kind: ConnectorKind,
    @Query('parent') parent: string | undefined,
    @Query('q') q: string | undefined,
    @CurrentPrincipal() principal?: Principal,
  ): Promise<ConnectionNamespacesResponse> {
    return this.connections.namespaces(
      id,
      kind,
      (parent ?? '').slice(0, 300),
      (q ?? '').slice(0, 200),
      principal?.userId ?? '',
    );
  }

  @Get(':id/resources')
  @Returns('ConnectionResourcesResponse')
  @Access('admin', 'connection')
  @ApiOperation({ summary: 'What this connection can reach for a connector kind, newest activity first' })
  @ApiQuery({ name: 'kind', enum: CONNECTOR_KINDS, required: true })
  @ApiQuery({ name: 'namespace', required: false, description: 'A namespace id from /namespaces; omit for the flat listing' })
  @ApiQuery({ name: 'recursive', required: false, description: 'GitLab: read the subgroups too. A no-op on GitHub' })
  @ApiQuery({ name: 'page', required: false, description: `1-based, clamped to 1..${MAX_PAGES}; only read with a namespace` })
  @ApiQuery({ name: 'q', required: false })
  resources(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('kind') kind: ConnectorKind,
    @Query('q') q: string | undefined,
    @Query('namespace') namespace: string | undefined,
    @Query('recursive') recursive: string | undefined,
    @Query('page') page: string | undefined,
    @CurrentPrincipal() principal?: Principal,
  ): Promise<ConnectionResourcesResponse> {
    return this.connections.resources(id, kind, (q ?? '').slice(0, 200), principal?.userId ?? '', {
      namespace: (namespace ?? '').slice(0, 300) || undefined,
      recursive: recursive === 'true' || recursive === '1',
      page: Math.min(Math.max(Math.trunc(Number(page)) || 1, 1), MAX_PAGES),
    });
  }

  @Get(':id/branches')
  @Returns('ConnectionBranchesResponse')
  @Access('admin', 'connection')
  @ApiOperation({ summary: "A repository's branches, default first" })
  @ApiQuery({ name: 'repo', required: true, description: 'The resource id: owner/name, or a GitLab project path' })
  branches(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('repo') repo: string,
    @CurrentPrincipal() principal?: Principal,
  ): Promise<ConnectionBranchesResponse> {
    return this.connections.branches(id, String(repo ?? '').slice(0, 300), principal?.userId ?? '');
  }

  @Get(':id/code-links')
  @Returns('CodeLinksResponse')
  @Access('admin', 'connection')
  @ApiOperation({ summary: 'List shared repository indexes and the scopes that use them' })
  async codeLinks(@Param('id', ParseUUIDPipe) id: string, @CurrentPrincipal() principal: Principal): Promise<CodeLinksResponse> {
    const { workspaceId } = await this.connections.require(id);
    return this.repositories.list(id, await this.permissions.scopeFor(principal, workspaceId));
  }

  @Post(':id/code-links')
  @Returns('CodeLinksResponse')
  @Access('admin', 'connection')
  @ApiOperation({ summary: 'Link a code index to a workspace, project or document without publishing pages' })
  async linkCode(@Param('id', ParseUUIDPipe) id: string, @Body() input: LinkCodeDto, @CurrentPrincipal() principal: Principal): Promise<CodeLinksResponse> {
    const { workspaceId } = await this.connections.require(id);
    await this.repositories.link(id, workspaceId, input, installation => this.browse.reaches(principal.userId, installation));
    return this.codeLinks(id, principal);
  }

  @Post(':id/code-indexes/:repositoryId/refresh')
  @Access('admin', 'connection')
  @HttpCode(204)
  @ApiOperation({ summary: 'Refresh a shared index at its selected branch with pinned submodules' })
  async refreshCode(@Param('id', ParseUUIDPipe) id: string, @Param('repositoryId', ParseUUIDPipe) repositoryId: string): Promise<void> {
    await this.repositories.refresh(id, repositoryId);
  }

  @Delete(':id/code-links/:bindingId')
  @Access('admin', 'connection')
  @HttpCode(204)
  @ApiOperation({ summary: 'Remove one code link, retaining indexes still used elsewhere' })
  async unlinkCode(@Param('id', ParseUUIDPipe) id: string, @Param('bindingId', ParseUUIDPipe) bindingId: string): Promise<void> {
    await this.repositories.unlink(id, bindingId);
  }

  @Post(':id/links')
  @Returns('ConnectionLinksResponse')
  @Access('admin', 'connection')
  @ApiOperation({ summary: 'Link resources to projects: one connector per pair, duplicates reported, never deletes' })
  async link(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateConnectionLinksDto,
    @CurrentPrincipal() principal?: Principal,
  ): Promise<ConnectionLinksResponse> {
    const results = await this.connections.link(id, dto, principal?.userId ?? null);
    const connection = await this.connections.require(id);
    for (const r of results) {
      if (r.status !== 'created' || !r.connectorId) continue;
      void this.activity.record({
        workspaceId: connection.workspaceId,
        actor: principal?.userId,
        action: 'connector.created',
        subjectId: r.connectorId,
        metadata: { title: r.label, kind: r.kind },
      });
    }
    return { results };
  }
}
