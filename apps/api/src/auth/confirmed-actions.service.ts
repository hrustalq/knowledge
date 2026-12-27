import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import type { QuestionnaireAttempt } from '@prisma/client';
import { parseQuestionnaireAnswer, type ConfirmedActionsResponse } from '@knowledge/contracts';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { actionStep, confirmActions, type Step } from './confirmed-actions.dto.js';
import { application, type Application, type Outcome } from './confirmed-plan.js';
import { SetupEffects } from './setup-effects.service.js';
import { answers } from './personalization.dto.js';
import type { Principal } from './principal.js';
import { TokenAuthService } from './token-auth.service.js';
import { QuestionnaireAttemptService } from './questionnaire-attempt.service.js';

function stale(): never {
  throw new ConflictException({ statusCode: 409, message: t('error.attemptConflict'), reason: 'stale' });
}

function finished(row: Outcome) {
  return row.status === 'succeeded' || row.status === 'skipped';
}

function stateOf({ actions }: Application): ConfirmedActionsResponse['state'] {
  if (actions.every(row => row.status === 'skipped')) return 'skipped';
  if (actions.every(finished)) return 'completed';
  if (actions.some(row => !finished(row) && row.status !== 'pending')) return 'needs-attention';
  return 'applying';
}

// Only the effect can fail recoverably. An owner/revision mismatch must
// never be converted into a failure on somebody else's newer attempt.
class EffectFailure {
  constructor(readonly cause: unknown) {}
}

@Injectable()
export class ConfirmedActionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly attempts: QuestionnaireAttemptService,
    private readonly effects: SetupEffects,
    private readonly tokens: TokenAuthService,
  ) {}

  private async attempt(principal: Principal, id: string, lock = false) {
    if (principal.mode !== 'session' || !principal.sessionId) throw new ForbiddenException(t('error.auth.sessionRequired'));
    const { userId } = principal;
    if (lock) {
      await this.prisma.$queryRaw`SELECT id FROM questionnaire_attempts
        WHERE id = ${id}::uuid AND user_id = ${userId}::uuid AND workspace_id IS NULL AND project_id IS NULL FOR UPDATE`;
    }
    // Waiting for a scaffold lock can outlive the session checked by the
    // guard. Recheck before a write and before projecting any results.
    if (!await this.tokens.isCurrent(principal)) throw new UnauthorizedException(t('error.auth.invalidSession'));
    const row = await this.prisma.questionnaireAttempt.findFirst({ where: { id, userId, workspaceId: null, projectId: null } });
    if (!row) throw new NotFoundException(t('error.attemptNotFound'));
    return row;
  }

  async confirm(principal: Principal, id: string, body: unknown) {
    const input = answers(confirmActions, body);
    const plan = application(input);
    await this.prisma.withTransaction(async () => {
      const row = await this.attempt(principal, id, true);
      if (row.application) {
        if ((row.application as unknown as Application).fingerprint !== plan.fingerprint) stale();
        return;
      }
      if (row.revision !== input.revision || row.state !== 'ready-for-review') stale();
      const review = await this.attempts.resume(principal, id);
      if (review.missing.length || review.depth === 'explore') stale();
      for (const key of ['theme', 'density', 'guidance'] as const) {
        if (!plan.personal?.[key]) continue;
        const question = review.form.questions.find(q => q.key === key && review.active.includes(q.id));
        if (!question || !review.draft[question.id] || !parseQuestionnaireAnswer(question, plan.personal[key])) {
          throw new BadRequestException(t('error.validationFailed'));
        }
      }
      if (plan.workspaceId) await this.effects.requireWorkspace(principal, plan.workspaceId);
      await this.save(row, plan);
    });
    return this.read(principal, id, plan.workspaceId);
  }

  private plan(row: QuestionnaireAttempt, workspaceId: string | null) {
    const plan = row.application as unknown as Application | null;
    // After workspace creation the router can only offer the new member
    // route. The committed ID is the sole alternate recovery context.
    const created = plan?.actions.find(item => item.action === 'workspace')?.resultId;
    if (!plan || (plan.workspaceId !== workspaceId && created !== workspaceId)) {
      throw new NotFoundException(t('error.attemptNotFound'));
    }
    return plan;
  }

  async read(principal: Principal, id: string, workspaceId: string | null): Promise<ConfirmedActionsResponse> {
    const row = await this.attempt(principal, id);
    const plan = this.plan(row, workspaceId);
    const actions = await Promise.all(plan.actions.map(async outcome => {
      const { action, status } = outcome;
      const result = await this.effects.result(principal, plan, outcome);
      return { action, status, ...(result && { result }) };
    }));
    return { attemptId: row.id, revision: row.revision, state: stateOf(plan), actions };
  }

  async step(principal: Principal, id: string, body: unknown) {
    const input = answers(actionStep, body);
    let theme: ConfirmedActionsResponse['applyTheme'];
    try {
      theme = await this.change(principal, id, input);
    } catch (error) {
      if (!(error instanceof EffectFailure)) throw error;
      // The entire effect transaction rolled back, including any partially
      // written scaffold. Record only a safe reason at the SAME revision.
      await this.change(principal, id, input, error);
    }
    const response = await this.read(principal, id, input.workspaceId);
    if (theme && response.actions.some(item => item.action === 'personal' && item.result)) response.applyTheme = theme;
    return response;
  }

  private change(principal: Principal, id: string, input: Step, failure?: EffectFailure) {
    return this.prisma.withTransaction(async () => {
      const row = await this.attempt(principal, id, true);
      const plan = this.plan(row, input.workspaceId);
      const outcome = plan.actions.find(item => item.action === input.action);
      if (!outcome) stale();
      if (finished(outcome)) {
        if (row.revision !== input.revision && outcome.revision !== input.revision) stale();
        return;
      }
      if (row.revision !== input.revision || !['applying', 'needs-attention'].includes(row.state)) stale();
      let theme: ConfirmedActionsResponse['applyTheme'];
      if (failure) {
        const { cause } = failure;
        if (cause instanceof ForbiddenException || cause instanceof NotFoundException) outcome.status = 'blocked';
        else if (cause instanceof ConflictException || cause instanceof BadRequestException) outcome.status = 'changed';
        else outcome.status = 'failed';
      } else if (input.operation === 'skip') {
        outcome.status = 'skipped';
      } else {
        try {
          outcome.resultId = await this.effects.execute(principal, plan, outcome.action);
          outcome.status = 'succeeded';
          if (outcome.action === 'personal') theme = plan.personal?.theme;
        } catch (error) {
          throw new EffectFailure(error);
        }
      }
      if (finished(outcome)) {
        outcome.revision = input.revision;
        if (outcome.action === 'workspace') plan.workspace = undefined;
        if (outcome.action === 'project') plan.project = undefined;
        if (outcome.action === 'personal') {
          if (outcome.status === 'skipped') plan.personal = undefined;
          else if (plan.personal) delete plan.personal.interests;
        }
      }
      await this.save(row, plan);
      return theme;
    }, { timeout: 60_000, maxWait: 10_000 });
  }

  private save(row: QuestionnaireAttempt, plan: Application) {
    return this.prisma.questionnaireAttempt.update({
      where: { id: row.id, revision: row.revision },
      data: { application: JSON.parse(JSON.stringify(plan)), state: stateOf(plan) },
    });
  }
}
