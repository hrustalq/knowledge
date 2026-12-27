import { Controller, Get, Put, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { CurrentPrincipal, PlatformAdmin, SessionOnly } from '../auth/access.decorator.js';
import { AnswersBody, AnswersInput } from '../auth/personalization.dto.js';
import type { Principal } from '../auth/principal.js';
import { clientIp } from '../common/client-ip.js';
import { CachePolicy } from '../common/http-cache.js';
import { Returns } from '../common/returns.decorator.js';
import { AdminQuestionnaireService, editQuestionnaire } from './admin-questionnaire.service.js';

@ApiTags('admin')
@PlatformAdmin()
@SessionOnly()
@CachePolicy('no-store')
@Controller('v1/admin/onboarding/questionnaire')
export class AdminQuestionnaireController {
  constructor(private readonly drafts: AdminQuestionnaireService) {}

  @Get()
  @Returns('AdminQuestionnaireDraftResponse')
  @ApiOperation({ summary: 'Read draft questions and recommendation rules with built-in defaults' })
  read() {
    return this.drafts.read();
  }

  @Put()
  @Returns('AdminQuestionnaireDraftResponse')
  @AnswersBody(editQuestionnaire)
  @ApiOperation({ summary: 'Save without publishing. Omit rules to preserve them. Use null for the first revision. Stale edits return 409.' })
  save(@CurrentPrincipal() actor: Principal, @AnswersInput() body: unknown, @Req() req: Request) {
    return this.drafts.save(actor, body, clientIp(req));
  }
}
