import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { ConnectorPluginResponse, ListConnectorPluginsResponse } from '@knowledge/contracts';
import { Access, CurrentPrincipal } from '../auth/access.decorator.js';
import type { Principal } from '../auth/principal.js';
import { Returns } from '../common/returns.decorator.js';
import { ParseUuidPipe as ParseUUIDPipe } from '../common/validation.js';
import { ApproveConnectorPluginDto, UpdateConnectorPluginDto } from './connector-plugins.dto.js';
import { ConnectorPluginsService } from './connector-plugins.service.js';

/**
 * The pipeline plugin registry (#1713, docs/features/91 § Plugins). Admin
 * throughout: approving a plugin publishes repository bytes into the platform,
 * so every route is `admin` and the whole surface sits behind
 * `CONNECTOR_PLUGIN_SCRIPTS` — off by default, and off the three handlers
 * 404 exactly as an unmounted route would.
 *
 * The handlers stay thin on purpose: the gate is the first statement of each
 * service method, so an authenticated admin's request 404s before any work,
 * and the `:id` route resolves its workspace from the row
 * (`connector-plugin` in `WORKSPACE_SOURCES`), so an id from another workspace
 * is a 403 before the handler runs.
 */
@ApiTags('connections')
@Controller('v1/connector-plugins')
export class ConnectorPluginsController {
  constructor(private readonly plugins: ConnectorPluginsService) {}

  @Get()
  @Returns('ListConnectorPluginsResponse')
  @Access('admin', 'query')
  @ApiOperation({ summary: "The workspace's approved and disabled plugins, newest first, without the entry bytes" })
  @ApiQuery({ name: 'workspaceId', required: true })
  list(@Query('workspaceId', ParseUUIDPipe) workspaceId: string): Promise<ListConnectorPluginsResponse> {
    return this.plugins.list(workspaceId);
  }

  @Post()
  @Returns('ConnectorPluginResponse')
  @Access('admin', 'body')
  @ApiOperation({ summary: 'Approve one exact id@version: the manifest and the entry are read from the repository and verified against the request' })
  async approve(
    @Body() dto: ApproveConnectorPluginDto,
    @CurrentPrincipal() principal?: Principal,
  ): Promise<ConnectorPluginResponse> {
    return { plugin: await this.plugins.approve(dto, principal?.userId ?? null) };
  }

  @Patch(':id')
  @Returns('ConnectorPluginResponse')
  @Access('admin', 'connector-plugin')
  @ApiOperation({ summary: "Move a plugin's status from approved to disabled; a disabled version is never re-enabled" })
  async disable(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateConnectorPluginDto): Promise<ConnectorPluginResponse> {
    return { plugin: await this.plugins.disable(id, dto.status) };
  }
}