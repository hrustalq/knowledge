import { ConflictException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { preserveAdminLogin } from './admin-login.js';
import type { Env } from '../config/env.js';
import { allApisEnforceAccessPolicy } from '../observability/ops-beacon.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SharedRedis } from '../redis/shared-redis.js';
import {
  FRESH_PLATFORM_ACCESS_POLICY,
  platformAccessPolicySchema,
  type PlatformAccessPolicy,
} from './platform-access-policy.js';

const singleton = { id: 1 };

@Injectable()
export class PlatformAccessPolicyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly redis: SharedRedis,
  ) {}

  /** HTTP API startup only. A missing row is never permission to import again. */
  async initialize(): Promise<void> {
    const row = await this.prisma.platformAccessPolicy.findUniqueOrThrow({ where: singleton });
    if (row.revision === 0) {
      const production = this.config.getOrThrow('NODE_ENV', { infer: true }) === 'production';
      if (production && row.freshInstall == null) {
        throw new Error('Empty installation with prior migration history. Resolve platform_access_policy.fresh_install before startup (docs/architecture/06-auth-acl.md#access-policy-migration-and-rollback-2015).');
      }
      const policy = row.freshInstall && production ? FRESH_PLATFORM_ACCESS_POLICY : await this.legacyPolicy();
      // Competing startups can only move the migration marker from zero to one.
      await this.prisma.platformAccessPolicy.updateMany({
        where: { ...singleton, revision: 0, freshInstall: row.freshInstall },
        data: { revision: 1, policy },
      });
    }
    // Validate the winner, including on every restart. Never repair from env.
    await this.read();
  }

  private async legacyPolicy(): Promise<PlatformAccessPolicy> {
    // validateEnv has already resolved unset and explicit false, including #1143.
    const signup = this.config.getOrThrow('AUTH_SIGNUP_ENABLED', { infer: true }) === true;
    const workspaceId = this.config.getOrThrow('AUTH_DEFAULT_WORKSPACE_ID', { infer: true });
    const workspace = workspaceId && await this.prisma.workspace.findFirst({
      where: { id: workspaceId, deletedAt: null },
      select: { id: true },
    });
    return platformAccessPolicySchema.parse({
      registration: signup ? 'open' : 'invitation-only',
      workspaceCreation: signup ? 'self-service' : 'admin-only',
      requireVerifiedEmail: this.config.getOrThrow('AUTH_REQUIRE_VERIFIED_EMAIL', { infer: true }),
      defaultMembership: workspace ? {
        workspaceId: workspace.id,
        role: this.config.getOrThrow('AUTH_DEFAULT_ROLE', { infer: true }),
      } : null,
    });
  }

  async read() {
    const { revision, policy } = await this.prisma.platformAccessPolicy.findUniqueOrThrow({ where: singleton });
    return { revision, policy: platformAccessPolicySchema.parse(policy) };
  }

  /** Hold the policy stable until the caller's signup, grant or creation transaction commits. */
  async readForWrite(): Promise<PlatformAccessPolicy> {
    const [row] = await this.prisma.$queryRaw<{ policy: unknown }[]>`
      SELECT policy FROM platform_access_policy WHERE id = 1 FOR SHARE
    `;
    return platformAccessPolicySchema.parse(row?.policy);
  }

  /** Policy edits and workspace deletion can remove the final console login. */
  protectAdminLogin<T>(change: (tx: PrismaService) => Promise<T>): Promise<T> {
    return this.prisma.withTransaction(() => preserveAdminLogin(this.prisma, this.config, () => change(this.prisma)));
  }

  /** Internal persistence boundary. The console will authorize and audit in its transaction. */
  async replace(revision: number, next: PlatformAccessPolicy) {
    const policy = platformAccessPolicySchema.parse(next);
    if (!Number.isSafeInteger(revision) || revision < 1) throw new ConflictException();
    // Reject a snapshot this version cannot interpret, even with a matching revision.
    if ((await this.read()).revision !== revision) throw new ConflictException();
    if (!(await allApisEnforceAccessPolicy(this.redis))) throw new ServiceUnavailableException();
    const write = () => this.prisma.platformAccessPolicy.updateMany({
      where: { ...singleton, revision },
      data: { policy, revision: { increment: 1 } },
    });
    const { count } = await this.protectAdminLogin(write);
    if (!count) throw new ConflictException();
    return { revision: revision + 1, policy };
  }
}
