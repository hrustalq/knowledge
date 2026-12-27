import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { OnboardingAiOfferResponse, OnboardingAiResultResponse, OnboardingAiReviewResponse } from '@knowledge/contracts';
import { isProfileText } from '@knowledge/contracts';
import { z } from 'zod';
import { onboardingSpend, suggestGoal } from '../ai/onboarding-provider.js';
import { decryptSecret, parseKey } from '../ai/secret-box.js';
import { slots } from '../ai/secret-slots.js';
import { findSecret } from '../common/secret-scan.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AnswerConsentService } from './answer-consent.service.js';
import { answers } from './personalization.dto.js';
import type { Principal } from './principal.js';
import { hashToken } from './auth-tokens.js';
import { TokenAuthService } from './token-auth.service.js';

export const reviewAi = z.strictObject({
  revision: z.int().positive(),
  text: z.string().max(500),
  keys: z.array(z.string().min(1).max(128)).max(12),
});
export const sendAi = reviewAi.extend({ nonce: z.uuid(), sendOnce: z.literal(true) });

@Injectable()
export class OnboardingAiService {
  private readonly key: Buffer | null;

  constructor(
    private readonly db: PrismaService,
    private readonly consent: AnswerConsentService,
    private readonly tokens: TokenAuthService,
    config: ConfigService,
  ) {
    this.key = parseKey(config.get('SETTINGS_ENCRYPTION_KEY'));
  }

  private async context(actor: Principal, attemptId: string) {
    if (actor.mode === 'api-key') throw new ForbiddenException();
    const settings = await this.db.onboardingAi.findUniqueOrThrow({ where: { id: 1 } });
    if (!settings.enabled) return null;
    const { baseUrl, model, revision } = settings;
    const apiKey = decryptSecret(settings.apiKeyCipher, this.key, slots.onboardingAi);
    if (!apiKey) return null;

    const userId = actor.userId;
    const attempt = await this.db.questionnaireAttempt.findFirst({
      where: {
        id: attemptId, userId, workspaceId: null, projectId: null, depth: { not: 'explore' },
        state: { in: ['not-started', 'in-progress', 'ready-for-review', 'needs-attention'] },
      },
      select: { revision: true },
    });
    if (!attempt || await this.db.workspaceMember.findFirst({ where: { userId, workspace: { deletedAt: null } } })) return null;
    const profile = await this.consent.providerSelection(this.db, actor);
    return { provider: { baseUrl, model, revision }, settings, apiKey, attempt, profile };
  }

  async offer(actor: Principal, attemptId: string): Promise<OnboardingAiOfferResponse> {
    const context = await this.db.withTransaction(() => this.context(actor, attemptId), { isolationLevel: 'RepeatableRead' });
    if (!context) return { provider: null, answers: [] };
    return { provider: context.provider, answers: context.profile.answers };
  }

  private async selection(actor: Principal, attemptId: string, input: z.infer<typeof reviewAi>, nonce: string) {
    const context = await this.context(actor, attemptId);
    if (!context || context.provider.revision !== input.revision) throw new ConflictException();
    const { provider, profile, attempt } = context;
    const selected = profile.answers.filter(answer => input.keys.includes(answer.key));
    if (selected.length !== input.keys.length) throw new ConflictException();
    if (!selected.length && !input.text.trim()) throw new BadRequestException();
    // Preserve the exact preview inside wrapUntrusted, including text that
    // would otherwise close (and therefore be escaped by) a wrapper tag.
    const data = JSON.stringify({ text: input.text, answers: selected })
      .replace(/[<﹤＜]/gu, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
    if ((input.text && !isProfileText(input.text)) || findSecret([data])) throw new BadRequestException();
    // A database dump contains neither the nonce nor a guessable hash of a private answer.
    const digest = hashToken(JSON.stringify([
      nonce, actor.userId, actor.sessionId, attemptId, attempt.revision, profile.revision, provider, data,
    ]));
    return { ...context, data, digest };
  }

  async review(actor: Principal, attemptId: string, body: unknown): Promise<OnboardingAiReviewResponse> {
    const input = answers(reviewAi, body);
    return this.db.withTransaction(async () => {
      const nonce = randomUUID();
      const { data, digest, provider } = await this.selection(actor, attemptId, input, nonce);
      const value = { digest, expiresAt: new Date(Date.now() + 5 * 60_000) };
      await this.db.onboardingAiReview.upsert({ where: { attemptId }, create: { attemptId, ...value }, update: value });
      return { nonce, data, baseUrl: provider.baseUrl, model: provider.model };
    });
  }

  async send(actor: Principal, attemptId: string, body: unknown): Promise<OnboardingAiResultResponse> {
    const input = answers(sendAi, body);
    const reservation = await this.db.withTransaction(async () => {
      // Serialize admissions across API replicas. Lock the profile before its
      // draft, in the order used by erasure. Read all decisions AFTER waiting.
      await this.db.$executeRaw`SELECT id FROM onboarding_ai WHERE id = 1 FOR UPDATE`;
      // Membership inserts take a foreign-key lock on the user. Serialize
      // that transition with the pre-workspace admission decision too.
      await this.db.$executeRaw`SELECT id FROM users WHERE id = ${actor.userId}::uuid FOR UPDATE`;
      await this.db.$executeRaw`SELECT user_id FROM personal_profiles WHERE user_id = ${actor.userId}::uuid FOR SHARE`;
      await this.db.$executeRaw`SELECT id FROM questionnaire_attempts
        WHERE id = ${attemptId}::uuid AND user_id = ${actor.userId}::uuid FOR SHARE`;
      if (!(await this.tokens.isCurrent(actor))) throw new ForbiddenException();
      const { data, digest, settings, apiKey, provider } = await this.selection(actor, attemptId, input, input.nonce);
      const used = await this.db.onboardingAiReview.deleteMany({
        where: { attemptId, digest, expiresAt: { gt: new Date() } },
      });
      if (!used.count) throw new ConflictException();
      const usage = await onboardingSpend(this.db);
      if (usage.cents + settings.requestCents > settings.monthlyCents) return { status: 'budget' } as const;
      if (usage.calls >= settings.perMinute) return { status: 'rate' } as const;
      // Keep the UTC total under the same lock as admission. Accounting
      // leaves the settings revision and other people's reviews intact.
      await this.db.onboardingAi.update({
        where: { id: 1 }, data: { budgetMonth: usage.month, reservedCents: usage.cents + settings.requestCents },
      });
      await this.db.onboardingAiReservation.create({ data: { reservedAt: usage.at, cents: settings.requestCents } });
      return { provider, apiKey, data };
    });
    // No retries or refunds, even for an ambiguous timeout. No lock held over HTTP.
    if (reservation.status) return { status: reservation.status };
    return suggestGoal(reservation.provider, reservation.apiKey, reservation.data);
  }
}
