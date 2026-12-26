import { Controller, Delete, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { PersonalProfileResponse, WorkspacePersonalizationResponse } from '@knowledge/contracts';
import { CachePolicy } from '../common/http-cache.js';
import { Returns } from '../common/returns.decorator.js';
import { ParseUuidPipe } from '../common/validation.js';
import { Access, CurrentPrincipal, SessionOnly } from './access.decorator.js';
import { AnswerConsentService } from './answer-consent.service.js';
import {
  answerConsent, answerReuse, AnswersBody, AnswersInput, eraseAnswer, personalProfile, workspaceOverrides,
} from './personalization.dto.js';
import { PersonalizationService } from './personalization.service.js';
import type { Principal } from './principal.js';

/** The owner always comes from the session, including for platform admins. */
@ApiTags('auth')
@SessionOnly()
@CachePolicy('no-store')
@Controller('v1/me/personalization')
export class PersonalizationController {
  constructor(
    private readonly personalization: PersonalizationService,
    private readonly consent: AnswerConsentService,
  ) {}

  @Get()
  @Returns('PersonalProfileResponse')
  @ApiOperation({ summary: 'Read my private profile, even before joining a workspace' })
  profile(@CurrentPrincipal() principal: Principal): Promise<PersonalProfileResponse> {
    return this.personalization.profile(principal);
  }

  @Put()
  @Returns('PersonalProfileResponse')
  @AnswersBody(personalProfile)
  @ApiOperation({ summary: 'Replace my profile and clear its consent decisions, leaving workspace overrides intact' })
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
  @ApiOperation({ summary: 'Replace my overrides and clear their consent decisions in this workspace' })
  setWorkspace(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUuidPipe) workspaceId: string,
    @AnswersInput() body: unknown,
  ): Promise<WorkspacePersonalizationResponse> {
    return this.personalization.setWorkspace(principal, workspaceId, body);
  }

  @Get('answers')
  @Returns('PersonalizationAnswersResponse')
  @ApiOperation({ summary: 'Inspect my answers and sharing decisions in my profile' })
  answers(
    @CurrentPrincipal() principal: Principal,
  ) {
    return this.consent.inspect(principal);
  }

  @Put('answers/consent')
  @Returns('PersonalizationAnswersResponse')
  @AnswersBody(answerConsent)
  @ApiOperation({ summary: 'Allow or withdraw reuse and provider disclosure for one answer in my profile' })
  setConsent(
    @CurrentPrincipal() principal: Principal,
    @AnswersInput() body: unknown,
  ) {
    return this.consent.decide(principal, body);
  }

  @Delete('answers')
  @Returns('PersonalizationAnswersResponse')
  @AnswersBody(eraseAnswer)
  @ApiOperation({ summary: 'Erase one answer and its sharing decision in my profile' })
  eraseAnswer(
    @CurrentPrincipal() principal: Principal,
    @AnswersInput() body: unknown,
  ) {
    return this.consent.erase(principal, body);
  }

  @Post('answers/reuse')
  @HttpCode(200)
  @Returns('ReusableAnswersResponse')
  @AnswersBody(answerReuse)
  @ApiOperation({ summary: 'Preview only my answers permitted for this destination in my profile' })
  reuseAnswers(
    @CurrentPrincipal() principal: Principal,
    @AnswersInput() body: unknown,
  ) {
    return this.consent.reuse(principal, body);
  }

  @Get('workspaces/:id/answers')
  @Access('viewer', 'workspace', { fresh: true })
  @Returns('PersonalizationAnswersResponse')
  @ApiOperation({ summary: 'Inspect my answers and sharing decisions in this workspace' })
  workspaceAnswers(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUuidPipe) workspaceId: string,
  ) {
    return this.consent.inspect(principal, workspaceId);
  }

  @Put('workspaces/:id/answers/consent')
  @Access('viewer', 'workspace', { fresh: true })
  @Returns('PersonalizationAnswersResponse')
  @AnswersBody(answerConsent)
  @ApiOperation({ summary: 'Allow or withdraw reuse and provider disclosure for one answer in this workspace' })
  workspaceSetConsent(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUuidPipe) workspaceId: string,
    @AnswersInput() body: unknown,
  ) {
    return this.consent.decide(principal, body, workspaceId);
  }

  @Delete('workspaces/:id/answers')
  @Access('viewer', 'workspace', { fresh: true })
  @Returns('PersonalizationAnswersResponse')
  @AnswersBody(eraseAnswer)
  @ApiOperation({ summary: 'Erase one answer and its sharing decision in this workspace' })
  workspaceEraseAnswer(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUuidPipe) workspaceId: string,
    @AnswersInput() body: unknown,
  ) {
    return this.consent.erase(principal, body, workspaceId);
  }

  @Post('workspaces/:id/answers/reuse')
  @Access('viewer', 'workspace', { fresh: true })
  @HttpCode(200)
  @Returns('ReusableAnswersResponse')
  @AnswersBody(answerReuse)
  @ApiOperation({ summary: 'Preview only my answers permitted for this destination in this workspace' })
  workspaceReuseAnswers(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUuidPipe) workspaceId: string,
    @AnswersInput() body: unknown,
  ) {
    return this.consent.reuse(principal, body, workspaceId);
  }
}
