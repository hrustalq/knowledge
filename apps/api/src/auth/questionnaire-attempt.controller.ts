import { Controller, Delete, Get, HttpCode, Param, ParseBoolPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CachePolicy } from '../common/http-cache.js';
import { Returns } from '../common/returns.decorator.js';
import { OptionalUuidPipe, ParseUuidPipe } from '../common/validation.js';
import { Access, CurrentPrincipal, SessionOnly } from './access.decorator.js';
import { AnswersBody, AnswersInput } from './personalization.dto.js';
import type { Principal } from './principal.js';
import { declineSetupOffer, deleteAttempt, editAttempt, startAttempt, startPersonalAttempt } from './questionnaire-attempt.dto.js';
import { QuestionnaireAttemptService } from './questionnaire-attempt.service.js';

const Project = ApiQuery({ name: 'projectId', required: false, type: String, format: 'uuid' });

@ApiTags('auth')
@SessionOnly()
@CachePolicy('no-store')
@Controller('v1/me/personalization')
export class QuestionnaireAttemptController {
  constructor(private readonly attempts: QuestionnaireAttemptService) {}

  @Get('attempts')
  @Returns('PersonalQuestionnaireAttemptsResponse')
  @ApiOperation({ summary: 'List my attempts, newest first, and my personal setup offer preference' })
  list(
    @CurrentPrincipal() principal: Principal,
  ) {
    return this.attempts.listPersonal(principal);
  }

  @Put('setup-offer')
  @Returns('PersonalSetupOfferResponse')
  @AnswersBody(declineSetupOffer)
  @ApiOperation({ summary: 'Stop offering personal setup without changing my questionnaire' })
  declineSetup(
    @CurrentPrincipal() principal: Principal,
    @AnswersInput() body: unknown,
  ) {
    return this.attempts.declineSetup(principal, body);
  }

  @Post('attempts')
  @HttpCode(200)
  @Returns('QuestionnaireAttemptResponse')
  @AnswersBody(startPersonalAttempt)
  @ApiQuery({ name: 'resumeResults', required: false, type: Boolean })
  @ApiOperation({ summary: 'Resume my open attempt or optionally recover its latest completed results before starting again' })
  start(
    @CurrentPrincipal() principal: Principal,
    @AnswersInput() body: unknown,
    @Query('resumeResults', new ParseBoolPipe({ optional: true })) resumeResults?: boolean,
  ) {
    return this.attempts.start(principal, body, undefined, resumeResults);
  }

  @Get('attempts/:attemptId')
  @Returns('QuestionnaireAttemptResponse')
  @ApiOperation({ summary: 'Read my pinned questionnaire and private edits' })
  resume(
    @CurrentPrincipal() principal: Principal,
    @Param('attemptId', ParseUuidPipe) attemptId: string,
  ) {
    return this.attempts.resume(principal, attemptId);
  }

  @Patch('attempts/:attemptId')
  @Returns('QuestionnaireAttemptResponse')
  @AnswersBody(editAttempt)
  @ApiOperation({ summary: 'Save, review or skip my attempt at the supplied revision' })
  edit(
    @CurrentPrincipal() principal: Principal,
    @Param('attemptId', ParseUuidPipe) attemptId: string,
    @AnswersInput() body: unknown,
  ) {
    return this.attempts.edit(principal, attemptId, body);
  }

  @Delete('attempts/:attemptId')
  @HttpCode(204)
  @AnswersBody(deleteAttempt)
  @ApiOperation({ summary: 'Erase my attempt at the supplied revision' })
  erase(
    @CurrentPrincipal() principal: Principal,
    @Param('attemptId', ParseUuidPipe) attemptId: string,
    @AnswersInput() body: unknown,
  ) {
    return this.attempts.erase(principal, attemptId, body);
  }

  @Get('workspaces/:id/attempts')
  @Access('viewer', 'workspace', { fresh: true })
  @Project
  @Returns('QuestionnaireAttemptsResponse')
  @ApiOperation({ summary: 'List my attempts, newest first in this workspace or project' })
  workspaceList(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUuidPipe) workspaceId: string,
    @Query('projectId', OptionalUuidPipe) projectId?: string,
  ) {
    return this.attempts.list(principal, { workspaceId, projectId });
  }

  @Post('workspaces/:id/attempts')
  @Access('viewer', 'workspace', { fresh: true })
  @Project
  @HttpCode(200)
  @Returns('QuestionnaireAttemptResponse')
  @AnswersBody(startAttempt)
  @ApiOperation({ summary: 'Start or resume my open attempt in this workspace or project' })
  workspaceStart(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUuidPipe) workspaceId: string,
    @AnswersInput() body: unknown,
    @Query('projectId', OptionalUuidPipe) projectId?: string,
  ) {
    return this.attempts.start(principal, body, { workspaceId, projectId });
  }

  @Get('workspaces/:id/attempts/:attemptId')
  @Access('viewer', 'workspace', { fresh: true })
  @Project
  @Returns('QuestionnaireAttemptResponse')
  @ApiOperation({ summary: 'Read my pinned questionnaire and private edits in this workspace or project' })
  workspaceResume(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUuidPipe) workspaceId: string,
    @Param('attemptId', ParseUuidPipe) attemptId: string,
    @Query('projectId', OptionalUuidPipe) projectId?: string,
  ) {
    return this.attempts.resume(principal, attemptId, { workspaceId, projectId });
  }

  @Patch('workspaces/:id/attempts/:attemptId')
  @Access('viewer', 'workspace', { fresh: true })
  @Project
  @Returns('QuestionnaireAttemptResponse')
  @AnswersBody(editAttempt)
  @ApiOperation({ summary: 'Save, review or skip my attempt at the supplied revision in this workspace or project' })
  workspaceEdit(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUuidPipe) workspaceId: string,
    @Param('attemptId', ParseUuidPipe) attemptId: string,
    @AnswersInput() body: unknown,
    @Query('projectId', OptionalUuidPipe) projectId?: string,
  ) {
    return this.attempts.edit(principal, attemptId, body, { workspaceId, projectId });
  }

  @Delete('workspaces/:id/attempts/:attemptId')
  @Access('viewer', 'workspace', { fresh: true })
  @Project
  @HttpCode(204)
  @AnswersBody(deleteAttempt)
  @ApiOperation({ summary: 'Erase my attempt at the supplied revision in this workspace or project' })
  workspaceErase(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUuidPipe) workspaceId: string,
    @Param('attemptId', ParseUuidPipe) attemptId: string,
    @AnswersInput() body: unknown,
    @Query('projectId', OptionalUuidPipe) projectId?: string,
  ) {
    return this.attempts.erase(principal, attemptId, body, { workspaceId, projectId });
  }
}
