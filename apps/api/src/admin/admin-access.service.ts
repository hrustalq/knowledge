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

const editSchema = platformAccessPolicySchema.partial().extend({ revision: z.int().positive() });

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
      if (current.firstRun) {
        // A previous console confirms these three fields and leaves the default intact.
        if (!changes.registration || !changes.workspaceCreation || changes.requireVerifiedEmail === undefined) {
          throw new BadRequestException();
        }
      } else if (count !== 1) throw new BadRequestException();

      // Deletion takes the same policy lock. Only validate an explicit choice:
      // an unavailable imported target must not block other settings.
      let workspaceName = current.workspaceName;
      if (changes.defaultMembership === null) workspaceName = null;
      else if (changes.defaultMembership) {
        const target = await this.prisma.workspace.findUnique({
          where: { id: changes.defaultMembership.workspaceId, deletedAt: null }, select: { id: true, name: true },
        });
        if (!target) throw new BadRequestException({ message: t('error.workspace.notFound', { id: changes.defaultMembership.workspaceId }), reason: 'workspaceUnavailable' });
        changes.defaultMembership.workspaceId = target.id;
        workspaceName = target.name;
      }
      // The first confirmation advances the revision even if every default stands.
      const next = await this.platform.replace(revision, { ...current.policy, ...changes });
      await this.audit.recordRequired({
        workspaceId: null, actor: actor.userId, ip, ok: true, action: 'acl.platform_policy_updated',
        params: { firstRun: current.firstRun, revision: next.revision, from: current.policy, to: next.policy },
      });
      return { ...current, ...next, workspaceName, firstRun: false };
    });
  }
}
