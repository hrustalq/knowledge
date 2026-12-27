import { Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { CachePolicy } from '../common/http-cache.js';
import { Returns } from '../common/returns.decorator.js';
import { ParseUuidPipe } from '../common/validation.js';
import { CurrentPrincipal, SessionOnly } from './access.decorator.js';
import { OnboardingAiService, reviewAi, sendAi } from './onboarding-ai.service.js';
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
}
