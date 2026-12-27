import { Body, Controller, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import { ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import {
  DEFAULT_MEMBERSHIP_ROLES, WORKSPACE_DISCOVERY_MODES,
  type RequestedWorkspaceRole, type WorkspaceDiscoveryMode, type WorkspaceDiscoveryResponse,
  type WorkspaceDiscoverySettings, type WorkspaceRequestResponse,
} from '@knowledge/contracts/identity';
import { Access, CurrentPrincipal, SessionOnly } from '../auth/access.decorator.js';
import type { Principal } from '../auth/principal.js';
import { CachePolicy } from '../common/http-cache.js';
import { Returns } from '../common/returns.decorator.js';
import { ParseUuidPipe, vmsg } from '../common/validation.js';
import { WorkspaceDiscoveryService } from './workspace-discovery.service.js';

class DiscoverySettingsDto {
  @ApiProperty({ enum: WORKSPACE_DISCOVERY_MODES })
  @IsIn(WORKSPACE_DISCOVERY_MODES)
  mode!: WorkspaceDiscoveryMode;
}

class WorkspaceApplicationDto {
  @ApiProperty({ enum: DEFAULT_MEMBERSHIP_ROLES })
  @IsIn(DEFAULT_MEMBERSHIP_ROLES)
  requestedRole!: RequestedWorkspaceRole;

  @ApiPropertyOptional({ description: 'Latest request seen when intentionally applying again.' })
  @IsOptional()
  @IsUUID()
  previousRequestId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000, { message: vmsg('maxLength') })
  justification?: string;
}

class WorkspaceDecisionDto {
  @ApiProperty({ enum: ['approve', 'reject'] })
  @IsIn(['approve', 'reject'])
  decision!: 'approve' | 'reject';

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000, { message: vmsg('maxLength') })
  reason?: string;
}

@ApiTags('workspaces')
@SessionOnly()
@CachePolicy('no-store')
@Controller('v1')
export class WorkspaceDiscoveryController {
  constructor(private readonly discovery: WorkspaceDiscoveryService) {}

  // Before membership, never resolve a supplied workspace through the ACL
  // guard. It would reveal existence and possibly the workspace SSO policy.
  @Get('me/requests')
  @Returns('RequestInboxResponse')
  @ApiOperation({ summary: 'My application history, including requests for workspaces no longer discoverable' })
  mine(@CurrentPrincipal() actor: Principal) {
    return this.discovery.mine(actor);
  }

  @Post('me/request-notifications/:id/read')
  @HttpCode(200)
  @Returns('RequestNotificationResponse')
  @ApiOperation({ summary: 'Dismiss one of my request notifications' })
  read(@CurrentPrincipal() actor: Principal, @Param('id', ParseUuidPipe) id: string) {
    return this.discovery.read(actor, id);
  }

  @Post('me/workspace-discovery/requests/:id/withdraw')
  @HttpCode(200)
  @Returns('WorkspaceRequestResponse')
  @ApiOperation({ summary: 'Withdraw my pending membership or elevation request, even after discovery closes' })
  withdraw(@CurrentPrincipal() actor: Principal, @Param('id', ParseUuidPipe) id: string) {
    return this.discovery.withdraw(actor, id);
  }

  @Get('workspaces/:id/requests')
  @Access('admin', 'workspace', { fresh: true, localAdmin: true })
  @Returns('RequestInboxResponse')
  @ApiOperation({ summary: 'Membership and elevation review queue with decision history (local admin)' })
  queue(@CurrentPrincipal() actor: Principal, @Param('id', ParseUuidPipe) id: string) {
    return this.discovery.queue(actor, id);
  }

  @Get('me/workspace-discovery')
  @Returns('WorkspaceDiscoveryResponse')
  @ApiOperation({ summary: 'Workspaces open to my verified account and my latest requests' })
  list(@CurrentPrincipal() actor: Principal): Promise<WorkspaceDiscoveryResponse> {
    return this.discovery.list(actor);
  }

  @Post('me/workspace-discovery/:id/requests')
  @HttpCode(200)
  @Returns('WorkspaceRequestResponse')
  @ApiOperation({ summary: 'Request membership or a higher workspace role' })
  submit(
    @CurrentPrincipal() actor: Principal,
    @Param('id', ParseUuidPipe) id: string,
    @Body() body: WorkspaceApplicationDto,
  ): Promise<WorkspaceRequestResponse> {
    return this.discovery.submit(actor, id, body.requestedRole, body.justification, body.previousRequestId);
  }

  @Get('workspaces/:id/discovery')
  @Access('admin', 'workspace', { fresh: true, localAdmin: true })
  @Returns('WorkspaceDiscoverySettings')
  @ApiOperation({ summary: 'Read workspace discovery settings (local admin)' })
  settings(@Param('id', ParseUuidPipe) id: string): Promise<WorkspaceDiscoverySettings> {
    return this.discovery.settings(id);
  }

  @Put('workspaces/:id/discovery')
  @Access('admin', 'workspace', { fresh: true, localAdmin: true })
  @Returns('WorkspaceDiscoverySettings')
  @ApiOperation({ summary: 'Choose who can discover the workspace (local admin)' })
  configure(
    @CurrentPrincipal() actor: Principal,
    @Param('id', ParseUuidPipe) id: string,
    @Body() body: DiscoverySettingsDto,
  ): Promise<WorkspaceDiscoverySettings> {
    return this.discovery.configure(actor, id, body.mode);
  }

  @Post('workspaces/:id/requests/:requestId/decision')
  @HttpCode(200)
  @Access('admin', 'workspace', { fresh: true, localAdmin: true })
  @Returns('WorkspaceRequestResponse')
  @ApiOperation({ summary: 'Approve the requested workspace role or reject the request (local admin)' })
  decide(
    @CurrentPrincipal() actor: Principal,
    @Param('id', ParseUuidPipe) id: string,
    @Param('requestId', ParseUuidPipe) requestId: string,
    @Body() body: WorkspaceDecisionDto,
  ): Promise<WorkspaceRequestResponse> {
    return this.discovery.decide(actor, id, requestId, body.decision, body.reason);
  }
}
