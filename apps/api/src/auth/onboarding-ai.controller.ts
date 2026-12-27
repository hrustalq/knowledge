import { Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { CachePolicy } from '../common/http-cache.js';
import { Returns } from '../common/returns.decorator.js';
import { ParseUuidPipe } from '../common/validation.js';
import { Access, CurrentPrincipal, Feature, SessionOnly } from './access.decorator.js';
import { OnboardingAiService, confirmAi, reviewAi, sendAi } from './onboarding-ai.service.js';
import { AnswersBody, AnswersInput } from './personalization.dto.js';
import type { Principal } from './principal.js';

@ApiTags('auth')
@SessionOnly()
@CachePolicy('no-store')
@Controller('v1/me/onboarding-ai/:attemptId')
export class OnboardingAiController {
  constructor(private readonly ai: OnboardingAiService) {}

  @Get()
  @Returns('OnboardingAiOfferResponse')
  @ApiOperation({ summary: 'Show the optional provider and my eligible personal answers before joining a workspace' })
  offer(@CurrentPrincipal() actor: Principal, @Param('attemptId', ParseUuidPipe) attemptId: string) {
    return this.ai.offer(actor, attemptId);
  }

  @Post('review')
  @HttpCode(200)
  @Returns('OnboardingAiReviewResponse')
  @AnswersBody(reviewAi)
  @ApiOperation({ summary: 'Review exact data for five minutes without contacting a provider. Supersedes my previous review.' })
  review(
    @CurrentPrincipal() actor: Principal, @Param('attemptId', ParseUuidPipe) attemptId: string, @AnswersInput() body: unknown,
  ) {
    return this.ai.review(actor, attemptId, body);
  }

  @Post('send')
  @HttpCode(200)
  @Returns('OnboardingAiResultResponse')
  @AnswersBody(sendAi)
  @ApiOperation({ summary: 'Send one unchanged review and suggest a goal without applying any edits' })
  send(
    @CurrentPrincipal() actor: Principal, @Param('attemptId', ParseUuidPipe) attemptId: string, @AnswersInput() body: unknown,
  ) {
    return this.ai.send(actor, attemptId, body);
  }

  @Post('confirm')
  @HttpCode(200)
  @Returns('QuestionnaireAttemptResponse')
  @AnswersBody(confirmAi)
  @ApiOperation({ summary: 'Accept one current suggestion into my private draft' })
  confirm(
    @CurrentPrincipal() actor: Principal, @Param('attemptId', ParseUuidPipe) attemptId: string, @AnswersInput() body: unknown,
  ) {
    return this.ai.confirm(actor, attemptId, body);
  }

  @Get('workspaces/:id')
  @Access('viewer', 'workspace', { fresh: true })
  @Feature('assistant')
  @Returns('OnboardingAiOfferResponse')
  @ApiOperation({ summary: 'Show this workspace’s provider and my eligible answers' })
  workspaceOffer(
    @CurrentPrincipal() actor: Principal, @Param('attemptId', ParseUuidPipe) attemptId: string,
    @Param('id', ParseUuidPipe) workspaceId: string,
  ) {
    return this.ai.offer(actor, attemptId, workspaceId);
  }

  @Post('workspaces/:id/review')
  @Access('viewer', 'workspace', { fresh: true })
  @Feature('assistant')
  @HttpCode(200)
  @Returns('OnboardingAiReviewResponse')
  @AnswersBody(reviewAi)
  @ApiOperation({ summary: 'Review the exact data for this workspace’s provider' })
  workspaceReview(
    @CurrentPrincipal() actor: Principal, @Param('attemptId', ParseUuidPipe) attemptId: string,
    @Param('id', ParseUuidPipe) workspaceId: string, @AnswersInput() body: unknown,
  ) {
    return this.ai.review(actor, attemptId, body, workspaceId);
  }

  @Post('workspaces/:id/send')
  @Access('viewer', 'workspace', { fresh: true })
  @Feature('assistant')
  @HttpCode(200)
  @Returns('OnboardingAiResultResponse')
  @AnswersBody(sendAi)
  @ApiOperation({ summary: 'Send once to this workspace’s provider for a goal or tool proposal' })
  workspaceSend(
    @CurrentPrincipal() actor: Principal, @Param('attemptId', ParseUuidPipe) attemptId: string,
    @Param('id', ParseUuidPipe) workspaceId: string, @AnswersInput() body: unknown,
  ) {
    return this.ai.send(actor, attemptId, body, workspaceId);
  }

  @Post('workspaces/:id/confirm')
  @Access('viewer', 'workspace', { fresh: true })
  @Feature('assistant')
  @HttpCode(200)
  @Returns('QuestionnaireAttemptResponse')
  @AnswersBody(confirmAi)
  @ApiOperation({ summary: 'Recheck this workspace’s policy and accept one proposal into my draft' })
  workspaceConfirm(
    @CurrentPrincipal() actor: Principal, @Param('attemptId', ParseUuidPipe) attemptId: string,
    @Param('id', ParseUuidPipe) workspaceId: string, @AnswersInput() body: unknown,
  ) {
    return this.ai.confirm(actor, attemptId, body, workspaceId);
  }
}
