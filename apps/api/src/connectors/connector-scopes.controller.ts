import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type {
  ConnectorScopePipelineApplyResponse,
  ConnectorScopePreviewResponse,
  ConnectorScopeResponse,
  ConnectorScopeRunResponse,
  ListConnectorScopeRunsResponse,
  ListConnectorScopesResponse,
} from '@knowledge/contracts';
import { Access, CurrentPrincipal } from '../auth/access.decorator.js';
import type { Principal } from '../auth/principal.js';
import { Returns } from '../common/returns.decorator.js';
import { ParseUuidPipe as ParseUUIDPipe } from '../common/validation.js';
import { ConnectorPageQueryDto, PutConnectorPipelineDto } from './connectors.dto.js';
import { ConnectorScopesService } from './connector-scopes.service.js';
import { ConnectorScopeRunsService } from './connector-scopes.runs.js';
import {
  CreateConnectorScopeDto,
  PreviewConnectorScopeDto,
  UpdateConnectorScopeDto,
} from './connector-scopes.dto.js';

/**
 * Repository scopes (#1663, docs/features/91). Admin throughout: a scope is
 * configuration that will create connectors out of whatever a namespace holds,
 * so creating one is not an ordinary content edit.
 *
 * The connection-scoped routes live beside `ConnectionsController`'s own and
 * resolve their workspace from the `:id` connection; the `/v1/scopes/:id` half
 * resolves it from the scope row (`connector-scope` in `WORKSPACE_SOURCES`), so
 * an id from another workspace is a 403 before the handler runs.
 */
@ApiTags('connections')
@Controller('v1')
export class ConnectorScopesController {
  constructor(
    private readonly scopes: ConnectorScopesService,
    private readonly runs: ConnectorScopeRunsService,
  ) {}

  @Post('connections/:id/scopes/preview')
  @Returns('ConnectorScopePreviewResponse')
  @Access('admin', 'connection')
  @ApiOperation({ summary: 'What this namespace would link: counts and resources after the filters, and no write' })
  preview(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PreviewConnectorScopeDto,
    @CurrentPrincipal() principal?: Principal,
  ): Promise<ConnectorScopePreviewResponse> {
    return this.scopes.preview(id, dto, principal?.userId ?? '');
  }

  @Get('connections/:id/scopes')
  @Returns('ListConnectorScopesResponse')
  @Access('admin', 'connection')
  @ApiOperation({ summary: "This connection's repository scopes, newest first, with each one's child counts" })
  list(@Param('id', ParseUUIDPipe) id: string): Promise<ListConnectorScopesResponse> {
    return this.scopes.list(id);
  }

  @Post('connections/:id/scopes')
  @Returns('ConnectorScopeResponse')
  @Access('admin', 'connection')
  @ApiOperation({ summary: 'Create a scope; refused (400) when the namespace cannot be listed or is over the cap' })
  async create(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateConnectorScopeDto,
    @CurrentPrincipal() principal?: Principal,
  ): Promise<ConnectorScopeResponse> {
    return { scope: await this.scopes.create(id, dto, principal?.userId ?? null) };
  }

  /*
   * Both routes are declared **before** `@Get('scopes/:id')`: Nest matches in
   * declaration order, so `:id` would otherwise claim the literal `runs`.
   * `reconcile` queues; the run it answers is the poll target, and a second
   * press while one is queued or running returns that same run.
   */
  @Post('scopes/:id/reconcile')
  @Returns('ConnectorScopeRunResponse')
  @Access('admin', 'connector-scope')
  @ApiOperation({ summary: 'Queue a reconcile of this scope; a second call while one is in flight returns it' })
  async reconcile(@Param('id', ParseUUIDPipe) id: string): Promise<ConnectorScopeRunResponse> {
    return { run: await this.runs.start(id) };
  }

  @Get('scopes/:id/runs')
  @Returns('ListConnectorScopeRunsResponse')
  @Access('admin', 'connector-scope')
  @ApiOperation({ summary: 'Reconcile runs of this scope, newest first, with counts and errors' })
  listRuns(@Param('id', ParseUUIDPipe) id: string, @Query() query: ConnectorPageQueryDto): Promise<ListConnectorScopeRunsResponse> {
    return this.runs.list(id, query);
  }

  /**
   * The scope's pipeline template (#1736): what a new child copies. The same
   * validated document the connector pipeline route takes, or `null`.
   */
  @Put('scopes/:id/pipeline')
  @Returns('ConnectorScopeResponse')
  @Access('admin', 'connector-scope')
  @ApiOperation({ summary: "Set the scope's pipeline template; null clears it; never touches an existing child" })
  async setPipeline(@Param('id', ParseUUIDPipe) id: string, @Body() dto: PutConnectorPipelineDto): Promise<ConnectorScopeResponse> {
    return { scope: await this.scopes.setPipeline(id, dto.pipeline) };
  }

  /**
   * Apply the template to the children that still inherit it. A child whose
   * pipeline was edited directly keeps its own and is reported as skipped.
   */
  @Post('scopes/:id/pipeline/apply')
  @Returns('ConnectorScopePipelineApplyResponse')
  @Access('admin', 'connector-scope')
  @ApiOperation({ summary: 'Copy the pipeline template to children without an override, reporting { updated, skipped }' })
  applyPipeline(@Param('id', ParseUUIDPipe) id: string): Promise<ConnectorScopePipelineApplyResponse> {
    return this.scopes.applyPipeline(id);
  }

  @Get('scopes/:id')
  @Returns('ConnectorScopeResponse')
  @Access('admin', 'connector-scope')
  @ApiOperation({ summary: 'One repository scope' })
  async get(@Param('id', ParseUUIDPipe) id: string): Promise<ConnectorScopeResponse> {
    return { scope: await this.scopes.get(id) };
  }

  @Patch('scopes/:id')
  @Returns('ConnectorScopeResponse')
  @Access('admin', 'connector-scope')
  @ApiOperation({ summary: 'Change the filters or switches of a scope; its namespace and project never move' })
  async update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateConnectorScopeDto): Promise<ConnectorScopeResponse> {
    return { scope: await this.scopes.update(id, dto) };
  }

  /**
   * Deletes the scope row and nothing else: its children keep every page and
   * link, lose `scope_id`, and a child this scope had paused stays disabled
   * until a person enables it.
   */
  @Delete('scopes/:id')
  @HttpCode(204)
  @Access('admin', 'connector-scope')
  @ApiOperation({ summary: 'Delete a scope; its connectors stay as ordinary connectors' })
  async remove(@Param('id', ParseUUIDPipe) id: string): Promise<void> {
    await this.scopes.remove(id);
  }
}
