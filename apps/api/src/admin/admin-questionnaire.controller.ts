import { Body, Controller, Get, Put } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentPrincipal, PlatformAdmin, SessionOnly } from '../auth/access.decorator.js';
import { AnswersBody } from '../auth/personalization.dto.js';
import type { Principal } from '../auth/principal.js';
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
  @ApiOperation({ summary: 'Read the platform questionnaire draft or the initial built-in copy' })
  read() {
    return this.drafts.read();
  }

  @Put()
  @Returns('AdminQuestionnaireDraftResponse')
  @AnswersBody(editQuestionnaire)
  @ApiOperation({ summary: 'Save the working copy without publishing. Use null for the first revision. Stale edits return 409.' })
  save(@CurrentPrincipal() actor: Principal, @Body() body: unknown) {
    return this.drafts.save(actor.userId, body);
  }
}
