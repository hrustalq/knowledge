import { Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CachePolicy } from '../common/http-cache.js';
import { Returns } from '../common/returns.decorator.js';
import { OptionalUuidPipe, ParseUuidPipe } from '../common/validation.js';
import { CurrentPrincipal, SessionOnly } from './access.decorator.js';
import { actionStep, confirmActions } from './confirmed-actions.dto.js';
import { ConfirmedActionsService } from './confirmed-actions.service.js';
import { AnswersBody, AnswersInput } from './personalization.dto.js';
import type { Principal } from './principal.js';

@ApiTags('auth')
@SessionOnly()
@CachePolicy('no-store')
@Controller('v1/me/personalization/attempts/:attemptId/actions')
export class ConfirmedActionsController {
  constructor(private readonly actions: ConfirmedActionsService) {}

  @Get()
  @Returns('ConfirmedActionsResponse')
  @ApiQuery({ name: 'workspaceId', required: false, type: String, format: 'uuid' })
  @ApiOperation({ summary: 'Recover my confirmed actions and currently accessible results' })
  read(
    @CurrentPrincipal() principal: Principal,
    @Param('attemptId', ParseUuidPipe) id: string,
    @Query('workspaceId', OptionalUuidPipe) workspaceId?: string,
  ) {
    return this.actions.read(principal, id, workspaceId ?? null);
  }

  @Post()
  @HttpCode(200)
  @AnswersBody(confirmActions)
  @Returns('ConfirmedActionsResponse')
  @ApiOperation({ summary: 'Lock the confirmed choices for my reviewed attempt, or replay the same submission' })
  confirm(
    @CurrentPrincipal() principal: Principal,
    @Param('attemptId', ParseUuidPipe) id: string,
    @AnswersInput() body: unknown,
  ) {
    return this.actions.confirm(principal, id, body);
  }

  @Post('step')
  @HttpCode(200)
  @AnswersBody(actionStep)
  @Returns('ConfirmedActionsResponse')
  @ApiOperation({ summary: 'Run, retry or skip one confirmed action at the current revision' })
  step(
    @CurrentPrincipal() principal: Principal,
    @Param('attemptId', ParseUuidPipe) id: string,
    @AnswersInput() body: unknown,
  ) {
    return this.actions.step(principal, id, body);
  }
}
