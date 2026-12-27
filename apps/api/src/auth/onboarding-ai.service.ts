import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CAPABILITY_IDS, isProfileText, parseQuestionnaireAnswer, PROFILE_GOALS,
  type OnboardingAiOfferResponse, type OnboardingAiResultResponse, type OnboardingAiReviewResponse,
  type CapabilityAvailability, type QuestionnaireAttemptResponse,
} from '@knowledge/contracts';
import { z } from 'zod';
import { AiConfigService } from '../ai/ai-config.service.js';
import { AiUsageService } from '../ai/ai-usage.service.js';
import { onboardingSpend, suggestAnswer } from '../ai/onboarding-provider.js';
import { decryptSecret, parseKey } from '../ai/secret-box.js';
import { slots } from '../ai/secret-slots.js';
import { findSecret } from '../common/secret-scan.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { newAccessContext, runInAccessContext } from './access-context.js';
import { AccessService } from './access.service.js';
import { AnswerConsentService } from './answer-consent.service.js';
import { hashToken } from './auth-tokens.js';
import { CapabilitiesService } from './capabilities.service.js';
import { answers } from './personalization.dto.js';
import type { Principal } from './principal.js';
import { QuestionnaireAttemptService } from './questionnaire-attempt.service.js';
import { TokenAuthService } from './token-auth.service.js';

export const reviewAi = z.strictObject({
  revision: z.int().positive(),
  attemptRevision: z.uuid(),
  text: z.string().max(500),
  keys: z.array(z.string().min(1).max(128)).max(12),
  kind: z.enum(['goal', 'tool']).optional(),
});
export const sendAi = reviewAi.extend({ nonce: z.uuid(), sendOnce: z.literal(true) });
export const confirmAi = z.strictObject({
  nonce: z.uuid(), accept: z.literal(true),
  goal: z.enum(PROFILE_GOALS).optional(), capabilityId: z.enum(CAPABILITY_IDS).optional(),
});

type Proposal = Pick<OnboardingAiResultResponse, 'goal' | 'capabilityId'>;
type ProposalContext = { attempt: QuestionnaireAttemptResponse; capabilities: CapabilityAvailability[] };
const unavailable = { status: 'unavailable' } as const;

function proposalDigest(nonce: string, binding: string, { goal, capabilityId }: Proposal) {
  return hashToken(JSON.stringify([nonce, binding, goal, capabilityId]));
}

// The provider never supplies a question ID, an edit operation or an interest
// level. Preserve the primary goal and every previous explicit tool answer.
function proposedEdit({ attempt, capabilities }: ProposalContext, { goal, capabilityId }: Proposal) {
  if (!!goal === !!capabilityId) return null;
  const key = goal ? 'goals' : 'interests.' + capabilityId;
  const question = attempt.form.questions.find(q => q.key === key && attempt.active.includes(q.id));
  if (!question) return null;
  const previous = attempt.draft[question.id];
  if (capabilityId) {
    const tool = capabilities.find(c => c.capabilityId === capabilityId);
    if (previous !== undefined || !tool || tool.status !== 'enabled' || tool.hidden) return null;
  }
  const existing = Array.isArray(previous) ? previous : [];
  const raw = goal ? [...existing, goal] : 'interested';
  const value = parseQuestionnaireAnswer(question, raw);
  if (value === null) return null;
  return { [question.id]: value };
}

@Injectable()
export class OnboardingAiService {
  private readonly key: Buffer | null;

  constructor(
    private readonly db: PrismaService,
    private readonly consent: AnswerConsentService,
    private readonly tokens: TokenAuthService,
    private readonly attempts: QuestionnaireAttemptService,
    private readonly access: AccessService,
    private readonly capabilities: CapabilitiesService,
    private readonly ai: AiConfigService,
    private readonly usage: AiUsageService,
    config: ConfigService,
  ) {
    this.key = parseKey(config.get('SETTINGS_ENCRYPTION_KEY'));
  }

  private async connection(actor: Principal, workspaceId?: string) {
    if (workspaceId) {
      await this.access.requireRole(actor, workspaceId, 'viewer');
      const config = await this.ai.resolveFor(workspaceId, 'chat');
      const { baseUrl, model, modelId, providerId } = config;
      if (!config.enabled || !baseUrl || !model || config.apiKeyUnreadable) return null;
      // A disabled routed model must not silently redirect a disclosure to the base model.
      const routed = await this.ai.routedModelId(workspaceId, 'chat');
      if (routed && routed !== modelId) return null;
      const url = URL.parse(baseUrl);
      if (!url || url.username || url.password || url.search || url.hash) return null;
      const identity = JSON.stringify([workspaceId, config.provider, providerId, baseUrl, modelId, model]);
      const revision = Number.parseInt(hashToken(identity).slice(0, 12), 16) + 1;
      return { provider: { baseUrl, model, revision }, config, identity };
    }
    const settings = await this.db.onboardingAi.findUniqueOrThrow({ where: { id: 1 } });
    if (!settings.enabled) return null;
    const { baseUrl, model, revision } = settings;
    const apiKey = decryptSecret(settings.apiKeyCipher, this.key, slots.onboardingAi);
    if (!apiKey || await this.db.workspaceMember.findFirst({
      where: { userId: actor.userId, workspace: { deletedAt: null } },
    })) return null;
    return { provider: { baseUrl, model, revision }, settings, apiKey, identity: revision };
  }

  private context(actor: Principal, attemptId: string, workspaceId?: string) {
    return runInAccessContext({ ...newAccessContext(), fresh: true }, async () => {
      if (actor.mode === 'api-key') throw new ForbiddenException();
      const row = await this.db.questionnaireAttempt.findFirst({
        where: {
          id: attemptId, userId: actor.userId, depth: { not: 'explore' },
          state: { in: ['not-started', 'in-progress', 'ready-for-review', 'needs-attention'] },
        },
        select: { workspaceId: true, projectId: true, application: true },
      });
      if (!row || row.application || (row.workspaceId && row.workspaceId !== workspaceId)) return null;
      const connection = await this.connection(actor, workspaceId);
      if (!connection) return null;
      const scope = row.workspaceId ? { workspaceId: row.workspaceId, projectId: row.projectId ?? undefined } : undefined;
      const attempt = await this.attempts.resume(actor, attemptId, scope);
      const catalogue = workspaceId ? await this.capabilities.resolve(actor, workspaceId, scope?.projectId) : null;
      const capabilities = catalogue?.capabilities ?? [];
      if (workspaceId && !capabilities.some(c => c.capabilityId === 'ai-chat' && c.status === 'enabled')) return null;
      const profile = await this.consent.providerSelection(this.db, actor, scope?.workspaceId);
      const binding = JSON.stringify([actor.userId, actor.sessionId, attemptId, attempt.revision, profile.revision, connection.identity]);
      return { ...connection, attempt, profile, scope, capabilities, binding };
    });
  }

  async offer(actor: Principal, attemptId: string, workspaceId?: string): Promise<OnboardingAiOfferResponse> {
    const context = await this.db.withTransaction(() => this.context(actor, attemptId, workspaceId), { isolationLevel: 'RepeatableRead' });
    if (!context) return { provider: null, answers: [] };
    return { provider: context.provider, answers: context.profile.answers };
  }

  private async selection(
    actor: Principal, attemptId: string, input: z.infer<typeof reviewAi>, nonce: string, workspaceId?: string,
  ) {
    const context = await this.context(actor, attemptId, workspaceId);
    if (!context || context.provider.revision !== input.revision || context.attempt.revision !== input.attemptRevision) {
      throw new ConflictException();
    }
    const { profile, binding } = context;
    const kind = input.kind ?? 'goal';
    if (kind === 'tool' && !workspaceId) throw new BadRequestException();
    const selected = profile.answers.filter(answer => input.keys.includes(answer.key));
    if (selected.length !== input.keys.length) throw new ConflictException();
    if (!selected.length && !input.text.trim()) throw new BadRequestException();
    // Preserve the exact preview even for text that would close a wrapper tag.
    const data = JSON.stringify({ text: input.text, answers: selected })
      .replace(/[<﹤＜]/gu, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
    if ((input.text && !isProfileText(input.text)) || findSecret([data])) throw new BadRequestException();
    const digest = hashToken(JSON.stringify([nonce, binding, kind, data]));
    return { ...context, data, digest, kind };
  }

  async review(actor: Principal, attemptId: string, body: unknown, workspaceId?: string): Promise<OnboardingAiReviewResponse> {
    const input = answers(reviewAi, body);
    return this.db.withTransaction(async () => {
      const nonce = randomUUID();
      const { data, digest, provider } = await this.selection(actor, attemptId, input, nonce, workspaceId);
      const value = { digest, expiresAt: new Date(Date.now() + 5 * 60_000) };
      await this.db.onboardingAiReview.upsert({ where: { attemptId }, create: { attemptId, ...value }, update: value });
      return { nonce, data, baseUrl: provider.baseUrl, model: provider.model };
    });
  }

  private async lock(actor: Principal, attemptId: string, workspaceId?: string) {
    // Serialize platform admissions and membership inserts. Lock profiles
    // before drafts, in the same order as erasure.
    if (!workspaceId) await this.db.$executeRaw`SELECT id FROM onboarding_ai WHERE id = 1 FOR UPDATE`;
    await this.db.$executeRaw`SELECT id FROM users WHERE id = ${actor.userId}::uuid FOR UPDATE`;
    await this.db.$executeRaw`SELECT user_id FROM personal_profiles WHERE user_id = ${actor.userId}::uuid FOR SHARE`;
    if (workspaceId) {
      await this.db.$executeRaw`SELECT user_id FROM workspace_personalizations
        WHERE user_id = ${actor.userId}::uuid AND workspace_id = ${workspaceId}::uuid FOR SHARE`;
    }
    await this.db.$executeRaw`SELECT id FROM questionnaire_attempts
      WHERE id = ${attemptId}::uuid AND user_id = ${actor.userId}::uuid FOR UPDATE`;
    if (!(await this.tokens.isCurrent(actor))) throw new ForbiddenException();
  }

  async send(actor: Principal, attemptId: string, body: unknown, workspaceId?: string): Promise<OnboardingAiResultResponse> {
    const input = answers(sendAi, body);
    const pending = hashToken('pending:' + input.nonce);
    const reservation = await this.db.withTransaction(async () => {
      await this.lock(actor, attemptId, workspaceId);
      const selection = await this.selection(actor, attemptId, input, input.nonce, workspaceId);
      const used = await this.db.onboardingAiReview.updateMany({
        where: { attemptId, digest: selection.digest, expiresAt: { gt: new Date() } }, data: { digest: pending },
      });
      if (!used.count) throw new ConflictException();
      const { settings, config } = selection;
      if (config) {
        try {
          await this.usage.assertWithinBudget(config.workspaceId, actor.userId);
        } catch (error) {
          if (error instanceof HttpException && error.getStatus() === 429) return { status: 'budget' } as const;
          throw error;
        }
        return selection;
      }
      const usage = await onboardingSpend(this.db);
      if (usage.cents + settings.requestCents > settings.monthlyCents) return { status: 'budget' } as const;
      if (usage.calls >= settings.perMinute) return { status: 'rate' } as const;
      await this.db.onboardingAi.update({
        where: { id: 1 }, data: { budgetMonth: usage.month, reservedCents: usage.cents + settings.requestCents },
      });
      await this.db.onboardingAiReservation.create({ data: { reservedAt: usage.at, cents: settings.requestCents } });
      return selection;
    });
    if ('status' in reservation) return reservation;
    // No retries or refunds, even for an ambiguous timeout. No lock held over HTTP.
    const { config, provider, apiKey, data, kind, binding } = reservation;
    const start = Date.now();
    const { result, tokens } = await suggestAnswer(config ?? { ...provider, apiKey }, data, kind);
    if (config && tokens) {
      await this.usage.record({
        config, userId: actor.userId, operation: 'suggest', tokens, durationMs: Date.now() - start,
        ok: result.status === 'suggested', projectId: reservation.scope?.projectId,
      });
    }
    if (result.status !== 'suggested' || !(await this.tokens.isCurrent(actor))) return unavailable;
    // Never let a slow response supersede a newer review, or surface a
    // suggestion after consent, the model, a permission or the draft changed.
    const current = await this.context(actor, attemptId, workspaceId);
    if (!current || current.binding !== binding || !proposedEdit(current, result)) return unavailable;
    const digest = proposalDigest(input.nonce, binding, result);
    const saved = await this.db.onboardingAiReview.updateMany({
      where: { attemptId, digest: pending, expiresAt: { gt: new Date() } }, data: { digest },
    });
    return saved.count ? result : unavailable;
  }

  async confirm(actor: Principal, attemptId: string, body: unknown, workspaceId?: string): Promise<QuestionnaireAttemptResponse> {
    const input = answers(confirmAi, body);
    return this.db.withTransaction(async () => {
      await this.lock(actor, attemptId, workspaceId);
      const current = await this.context(actor, attemptId, workspaceId);
      if (!current) throw new ConflictException();
      const changes = proposedEdit(current, input);
      if (!changes) throw new ConflictException();
      const digest = proposalDigest(input.nonce, current.binding, input);
      const used = await this.db.onboardingAiReview.deleteMany({
        where: { attemptId, digest, expiresAt: { gt: new Date() } },
      });
      if (!used.count) throw new ConflictException();
      return this.attempts.edit(actor, attemptId, { revision: current.attempt.revision, action: 'save', changes }, current.scope);
    });
  }
}
