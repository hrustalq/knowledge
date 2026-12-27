import { Body, Controller, Get, Param, Put } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { CachePolicy } from '../common/http-cache.js';
import { Returns } from '../common/returns.decorator.js';
import { ParseUuidPipe } from '../common/validation.js';
import { Access, CurrentPrincipal, SessionOnly } from './access.decorator.js';
import { AnswersBody } from './personalization.dto.js';
import type { Principal } from './principal.js';
import { editWorkspaceOnboarding, WorkspaceOnboardingService } from './workspace-onboarding.service.js';

@ApiTags('workspaces')
@SessionOnly()
@CachePolicy('no-store')
@Controller('v1/workspaces/:id/onboarding')
export class WorkspaceOnboardingController {
  constructor(private readonly drafts: WorkspaceOnboardingService) {}

  @Get()
  @Access('admin', 'workspace', { fresh: true, localAdmin: true })
  @Returns('WorkspaceOnboardingResponse')
  @ApiOperation({ summary: 'Preview the published questionnaire and this workspace’s draft additions' })
  read(@CurrentPrincipal() actor: Principal, @Param('id', ParseUuidPipe) id: string) {
    return this.drafts.read(actor, id);
  }

  @Put()
  @Access('admin', 'workspace', { fresh: true, localAdmin: true })
  @Returns('WorkspaceOnboardingResponse')
  @AnswersBody(editWorkspaceOnboarding)
  @ApiOperation({ summary: 'Replace local additions without publishing. Use null on first save. Stale revisions return 409.' })
  save(@CurrentPrincipal() actor: Principal, @Param('id', ParseUuidPipe) id: string, @Body() body: unknown) {
    return this.drafts.save(actor, id, body);
  }
}
