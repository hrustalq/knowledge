import { Controller, Get, Patch, Put, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { CurrentPrincipal, PlatformAdmin, SessionOnly } from '../auth/access.decorator.js';
import { AnswersBody, AnswersInput } from '../auth/personalization.dto.js';
import type { Principal } from '../auth/principal.js';
import { clientIp } from '../common/client-ip.js';
import { CachePolicy } from '../common/http-cache.js';
import { Returns } from '../common/returns.decorator.js';
import { AdminOnboardingAiService, configureAi, switchAi } from './admin-onboarding-ai.service.js';

@ApiTags('admin')
@PlatformAdmin()
@SessionOnly()
@CachePolicy('no-store')
@Controller('v1/admin/onboarding/ai')
export class AdminOnboardingAiController {
  constructor(private readonly settings: AdminOnboardingAiService) {}

  @Get()
  @Returns('AdminOnboardingAiResponse')
  @ApiOperation({ summary: 'Read platform onboarding AI settings and reserved US cents this UTC month' })
  read() {
    return this.settings.read();
  }

  @Put()
  @Returns('AdminOnboardingAiResponse')
  @AnswersBody(configureAi)
  @ApiOperation({ summary: 'Save a dedicated OpenAI-compatible provider and turn assistance off pending explicit enablement' })
  configure(@CurrentPrincipal() actor: Principal, @AnswersInput() body: unknown, @Req() req: Request) {
    return this.settings.configure(actor, body, clientIp(req));
  }

  @Patch()
  @Returns('AdminOnboardingAiResponse')
  @AnswersBody(switchAi)
  @ApiOperation({ summary: 'Enable the reviewed settings, disable assistance or remove its key' })
  switch(@CurrentPrincipal() actor: Principal, @AnswersInput() body: unknown, @Req() req: Request) {
    return this.settings.switch(actor, body, clientIp(req));
  }
}
