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
import { lockFirstAnswerWrite } from './questionnaire-erasure.js';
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

function failureStatus(cause: unknown): Outcome['status'] {
  if (cause instanceof ForbiddenException || cause instanceof NotFoundException) return 'blocked';
  if (cause instanceof ConflictException) {
    const response = cause.getResponse();
    if (typeof response === 'object' && 'reason' in response && response.reason === 'blueprint-busy'
      && 'retryable' in response && response.retryable === true) return 'failed';
    return 'changed';
  }
  if (cause instanceof BadRequestException) return 'changed';
  return 'failed';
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

  private plan(row: QuestionnaireAttempt, workspaceId: string | null | undefined) {
    const plan = row.application as unknown as Application | null;
    // Omitting the route context recovers the owner's receipt even after
    // revocation. Never retarget a step: execution uses the locked plan.
    const created = plan?.actions.find(item => item.action === 'workspace')?.resultId;
    if (!plan || (workspaceId !== undefined && plan.workspaceId !== workspaceId && created !== workspaceId)) {
      throw new NotFoundException(t('error.attemptNotFound'));
    }
    return plan;
  }

  async read(principal: Principal, id: string, workspaceId: string | null | undefined): Promise<ConfirmedActionsResponse> {
    const row = await this.attempt(principal, id);
    const plan = this.plan(row, workspaceId);
    const actions = await Promise.all(plan.actions.map(async outcome => {
      const { action, status } = outcome;
      const result = await this.effects.result(principal, plan, outcome, row.id);
      return { action, status, ...(result && { result }) };
    }));
    return { attemptId: row.id, revision: row.revision, state: stateOf(plan), actions, display: plan.display };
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
    if (theme && response.display?.theme === theme) response.applyTheme = theme;
    return response;
  }

  // Erasure and AI admission lock the profile before the attempt. Read
  // the confirmed destination without a lock (recovery can use a different
  // workspace), then recheck the session, plan and revision under the lock.
  private async lockPersonalWrite(principal: Principal, id: string, input: Step) {
    const row = await this.attempt(principal, id);
    if (row.revision !== input.revision) return;
    const { personal, workspaceId } = this.plan(row, input.workspaceId);
    if (!personal?.interests?.length) return;
    const { userId } = principal;
    const revision = workspaceId ? personal.overrideRevision : personal.profileRevision;
    if (!revision) return lockFirstAnswerWrite(this.prisma, userId, workspaceId);
    if (workspaceId) {
      await this.prisma.$executeRaw`SELECT user_id FROM workspace_personalizations
        WHERE user_id = ${userId}::uuid AND workspace_id = ${workspaceId}::uuid FOR UPDATE`;
    } else {
      await this.prisma.$executeRaw`SELECT user_id FROM personal_profiles WHERE user_id = ${userId}::uuid FOR UPDATE`;
    }
  }

  private change(principal: Principal, id: string, input: Step, failure?: EffectFailure) {
    return this.prisma.withTransaction(async () => {
      if (!failure && input.operation === 'run') {
        // AI admission locks the user before the attempt. Take the foreign
        // key lock here, before a founding membership or first profile write
        // could request it in the opposite order.
        await this.prisma.$executeRaw`SELECT id FROM users WHERE id = ${principal.userId}::uuid FOR KEY SHARE`;
        if (input.action === 'personal') await this.lockPersonalWrite(principal, id, input);
      }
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
        outcome.status = failureStatus(failure.cause);
      } else if (input.operation === 'skip') {
        outcome.status = 'skipped';
      } else {
        try {
          outcome.resultId = await this.effects.execute(principal, plan, outcome.action, row.id);
          outcome.status = 'succeeded';
        } catch (error) {
          throw new EffectFailure(error);
        }
      }
      if (finished(outcome)) {
        outcome.revision = input.revision;
        if (outcome.action === 'workspace') plan.workspace = undefined;
        if (outcome.action === 'project') plan.project = undefined;
        if (outcome.action === 'personal') {
          if (outcome.status === 'succeeded' && plan.personal) {
            const { density, guidance } = plan.personal;
            theme = plan.personal.theme;
            if (theme || density || guidance) plan.display = { theme, density, guidance };
          }
          plan.personal = undefined;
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
