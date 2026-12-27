import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { OnboardingAi } from '@prisma/client';
import type { AdminOnboardingAiResponse } from '@knowledge/contracts';
import { z } from 'zod';
import { onboardingSpend } from '../ai/onboarding-provider.js';
import { assertSafeBaseUrl } from '../ai/provider-endpoint.js';
import { encryptSecret, parseKey, secretStatus } from '../ai/secret-box.js';
import { slots } from '../ai/secret-slots.js';
import { lockAdminLogins } from '../auth/admin-login.js';
import { AuditService } from '../auth/audit.service.js';
import { answers } from '../auth/personalization.dto.js';
import { isPlatformAdmin, type Principal } from '../auth/principal.js';
import { TokenAuthService } from '../auth/token-auth.service.js';
import { findSecret } from '../common/secret-scan.js';
import { PrismaService } from '../prisma/prisma.service.js';

const version = z.strictObject({ revision: z.int().positive() });
export const configureAi = version.extend({
  baseUrl: z.string().max(256).regex(/^https:\/\/[a-z0-9.-]+(:\d+)?(\/[\w.-]+)*\/?$/i),
  model: z.string().max(128).regex(/^[\w./:-]+$/),
  apiKey: z.string().max(4096).regex(/^[!-~]+$/).optional(),
  monthlyCents: z.int().positive().max(10_000_000),
  requestCents: z.int().positive().max(100_000),
  perMinute: z.int().positive().max(1_000),
});
export const switchAi = version.extend({ action: z.enum(['enable', 'disable', 'remove-key']) });

@Injectable()
export class AdminOnboardingAiService {
  private readonly key: Buffer | null;

  constructor(
    private readonly db: PrismaService,
    private readonly audit: AuditService,
    private readonly tokens: TokenAuthService,
    config: ConfigService,
  ) {
    this.key = parseKey(config.get('SETTINGS_ENCRYPTION_KEY'));
  }

  async read(): Promise<AdminOnboardingAiResponse> {
    const row = await this.db.onboardingAi.findUniqueOrThrow({ where: { id: 1 } });
    const { revision, enabled, model, baseUrl, monthlyCents, requestCents, perMinute } = row;
    return {
      revision, enabled, model, baseUrl, monthlyCents, requestCents, perMinute,
      keyStatus: secretStatus(row.apiKeyCipher, this.key, slots.onboardingAi),
      reservedCents: (await onboardingSpend(this.db)).cents,
    };
  }

  async configure(actor: Principal, input: unknown, ip: string) {
    const { revision, apiKey, ...settings } = answers(configureAi, input);
    if (!this.key || settings.monthlyCents < settings.requestCents || findSecret([settings.baseUrl, settings.model])) {
      throw new BadRequestException();
    }
    await assertSafeBaseUrl(settings.baseUrl, false);
    settings.baseUrl = new URL(settings.baseUrl).href.replace(/\/$/, '');
    const cipher = apiKey && encryptSecret(apiKey, this.key, slots.onboardingAi);
    return this.edit(actor, ip, revision, 'configure', current => {
      // Never move a credential to another gateway.
      if (!cipher && (current.baseUrl !== settings.baseUrl || current.keyStatus !== 'ok')) throw new BadRequestException();
      return { ...settings, apiKeyCipher: cipher, enabled: false };
    });
  }

  switch(actor: Principal, input: unknown, ip: string) {
    const { revision, action } = answers(switchAi, input);
    return this.edit(actor, ip, revision, action, current => {
      if (action === 'enable' && current.keyStatus !== 'ok') throw new BadRequestException();
      return { enabled: action === 'enable', apiKeyCipher: action === 'remove-key' ? null : undefined };
    });
  }

  private edit(
    actor: Principal, ip: string, revision: number, action: string,
    changes: (current: AdminOnboardingAiResponse) => Partial<Omit<OnboardingAi, 'id' | 'revision'>>,
  ) {
    return this.db.withTransaction(async () => {
      await lockAdminLogins(this.db);
      if (!isPlatformAdmin(actor) || actor.mode === 'api-key' || !(await this.tokens.isCurrent(actor))) throw new ForbiddenException();
      const current = await this.read();
      if (revision !== current.revision) throw new ConflictException();
      const data = changes(current);
      await this.db.onboardingAi.update({ where: { id: 1 }, data: { ...data, revision: { increment: 1 } } });
      const next = await this.read();
      await this.audit.recordRequired({
        workspaceId: null, actor: actor.userId, ip, ok: true, action: 'acl.onboarding_ai_updated',
        params: { action, keyChanged: data.apiKeyCipher !== undefined, from: current, to: next },
      });
      return next;
    });
  }
}
