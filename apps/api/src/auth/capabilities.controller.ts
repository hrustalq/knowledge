import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CachePolicy } from '../common/http-cache.js';
import { Returns } from '../common/returns.decorator.js';
import { OptionalUuidPipe, ParseUuidPipe } from '../common/validation.js';
import { Access, CurrentPrincipal, SessionOnly } from './access.decorator.js';
import { CapabilitiesService } from './capabilities.service.js';
import type { Principal } from './principal.js';

@ApiTags('auth')
@SessionOnly()
@CachePolicy('no-store')
@Controller('v1/me/personalization')
export class CapabilitiesController {
  constructor(private readonly capabilities: CapabilitiesService) {}

  @Get('capabilities')
  @Returns('CapabilityAvailabilityResponse')
  @ApiOperation({ summary: 'Check my capability setup options before selecting a workspace' })
  personal(@CurrentPrincipal() principal: Principal) {
    return this.capabilities.resolve(principal);
  }

  @Get('workspaces/:id/capabilities')
  @Access('viewer', 'workspace', { fresh: true })
  @Returns('CapabilityAvailabilityResponse')
  @ApiOperation({ summary: 'Check my capability setup options in a workspace and optional project' })
  @ApiQuery({ name: 'projectId', required: false, type: String, format: 'uuid' })
  workspace(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUuidPipe) workspaceId: string,
    @Query('projectId', OptionalUuidPipe) projectId?: string,
  ) {
    return this.capabilities.resolve(principal, workspaceId, projectId);
  }

  @Get('recommendations')
  @Returns('OnboardingRecommendationsResponse')
  @ApiOperation({ summary: 'Rank my available setup actions before selecting a workspace' })
  recommendations(@CurrentPrincipal() principal: Principal) {
    return this.capabilities.recommendations(principal);
  }

  @Get('workspaces/:id/recommendations')
  @Access('viewer', 'workspace', { fresh: true })
  @Returns('OnboardingRecommendationsResponse')
  @ApiOperation({ summary: 'Rank my available setup actions in a workspace and optional project' })
  @ApiQuery({ name: 'projectId', required: false, type: String, format: 'uuid' })
  workspaceRecommendations(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUuidPipe) workspaceId: string,
    @Query('projectId', OptionalUuidPipe) projectId?: string,
  ) {
    return this.capabilities.recommendations(principal, workspaceId, projectId);
  }
}
