import { Controller, Get, Param, Put } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { PersonalProfileResponse, WorkspacePersonalizationResponse } from '@knowledge/contracts';
import { CachePolicy } from '../common/http-cache.js';
import { Returns } from '../common/returns.decorator.js';
import { ParseUuidPipe } from '../common/validation.js';
import { Access, CurrentPrincipal, SessionOnly } from './access.decorator.js';
import { AnswersBody, AnswersInput, personalProfile, workspaceOverrides } from './personalization.dto.js';
import { PersonalizationService } from './personalization.service.js';
import type { Principal } from './principal.js';

/** The owner always comes from the session, including for platform admins. */
@ApiTags('auth')
@SessionOnly()
@CachePolicy('no-store')
@Controller('v1/me/personalization')
export class PersonalizationController {
  constructor(private readonly personalization: PersonalizationService) {}

  @Get()
  @Returns('PersonalProfileResponse')
  @ApiOperation({ summary: 'Read my private profile, even before joining a workspace' })
  profile(@CurrentPrincipal() principal: Principal): Promise<PersonalProfileResponse> {
    return this.personalization.profile(principal);
  }

  @Put()
  @Returns('PersonalProfileResponse')
  @AnswersBody(personalProfile)
  @ApiOperation({ summary: 'Replace my private profile without changing workspace overrides or granting access' })
  setProfile(@CurrentPrincipal() principal: Principal, @AnswersInput() body: unknown): Promise<PersonalProfileResponse> {
    return this.personalization.setProfile(principal, body);
  }

  @Get('workspaces/:id')
  @Access('viewer', 'workspace', { fresh: true })
  @Returns('WorkspacePersonalizationResponse')
  @ApiOperation({ summary: 'Read only my private overrides for this workspace' })
  workspace(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUuidPipe) workspaceId: string,
  ): Promise<WorkspacePersonalizationResponse> {
    return this.personalization.workspace(principal, workspaceId);
  }

  @Put('workspaces/:id')
  @Access('viewer', 'workspace', { fresh: true })
  @Returns('WorkspacePersonalizationResponse')
  @AnswersBody(workspaceOverrides)
  @ApiOperation({ summary: 'Replace only my private overrides for this workspace' })
  setWorkspace(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUuidPipe) workspaceId: string,
    @AnswersInput() body: unknown,
  ): Promise<WorkspacePersonalizationResponse> {
    return this.personalization.setWorkspace(principal, workspaceId, body);
  }
}
