import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AdminAccessPolicyResponse } from '@knowledge/contracts';
import { z } from 'zod';
import { lockAdminLogins } from '../auth/admin-login.js';
import { AuditService } from '../auth/audit.service.js';
import { platformAccessPolicySchema } from '../auth/platform-access-policy.js';
import { PlatformAccessPolicyService } from '../auth/platform-access-policy.service.js';
import { isPlatformAdmin, type Principal } from '../auth/principal.js';
import { TokenAuthService } from '../auth/token-auth.service.js';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';

// Only the three shipped controls may be sent, including during setup.
// Never accept a client copy of a legacy enrollment, even an unchanged one.
export const editableRegistration = platformAccessPolicySchema.shape.registration.exclude(['approval-required']);
export const editableCreation = platformAccessPolicySchema.shape.workspaceCreation.exclude(['approval-required']);
const editSchema = z.strictObject({
  revision: z.int().positive(),
  registration: editableRegistration.optional(),
  workspaceCreation: editableCreation.optional(),
  requireVerifiedEmail: z.boolean().optional(),
});

@Injectable()
export class AdminAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly platform: PlatformAccessPolicyService,
    private readonly audit: AuditService,
    private readonly tokens: TokenAuthService,
  ) {}

  async read(): Promise<AdminAccessPolicyResponse> {
    const row = await this.prisma.platformAccessPolicy.findUniqueOrThrow({ where: { id: 1 } });
    const policy = platformAccessPolicySchema.parse(row.policy);
    const grant = policy.defaultMembership;
    const workspace = grant && await this.prisma.workspace.findUnique({
      where: { id: grant.workspaceId, deletedAt: null }, select: { name: true },
    });
    return {
      revision: row.revision, policy,
      firstRun: row.freshInstall === true && row.revision === 1,
      passwordLogin: this.config.get<boolean>('AUTH_PASSWORD_LOGIN_ENABLED') !== false,
      workspaceName: workspace?.name ?? null,
    };
  }

  async save(actor: Principal, input: unknown, ip: string): Promise<AdminAccessPolicyResponse> {
    const parsed = editSchema.safeParse(input);
    if (!parsed.success) throw new BadRequestException();
    const { revision, ...changes } = parsed.data;
    return this.prisma.withTransaction(async () => {
      // Serialize with demotion and disablement, then recheck the guard's decision.
      await lockAdminLogins(this.prisma);
      if (!isPlatformAdmin(actor) || actor.mode === 'api-key' || !(await this.tokens.isCurrent(actor))) {
        throw new ForbiddenException(t('error.auth.platformAdminRequired'));
      }
      const current = await this.read();
      if (revision !== current.revision) throw new ConflictException();
      const count = Object.keys(changes).length;
      if (count !== (current.firstRun ? 3 : 1)) throw new BadRequestException();
      // The first confirmation advances the revision even if every default stands.
      const next = await this.platform.replace(revision, { ...current.policy, ...changes });
      await this.audit.recordRequired({
        workspaceId: null, actor: actor.userId, ip, ok: true, action: 'acl.platform_policy_updated',
        params: { firstRun: current.firstRun, revision: next.revision, from: current.policy, to: next.policy },
      });
      return { ...current, ...next, firstRun: false };
    });
  }
}
