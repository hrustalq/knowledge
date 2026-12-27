import { hostname } from 'node:os';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminAccessController } from '../src/admin/admin-access.controller.js';
import { AdminAccessService } from '../src/admin/admin-access.service.js';
import { AccessService } from '../src/auth/access.service.js';
import { AclGuard } from '../src/auth/acl.guard.js';
import { AuditService } from '../src/auth/audit.service.js';
import { AuthGuard } from '../src/auth/auth.guard.js';
import { FeaturesService } from '../src/auth/features.service.js';
import { FRESH_PLATFORM_ACCESS_POLICY, type PlatformAccessPolicy } from '../src/auth/platform-access-policy.js';
import { PlatformAccessPolicyService } from '../src/auth/platform-access-policy.service.js';
import { DEV_PRINCIPAL, type Principal } from '../src/auth/principal.js';
import { SessionsService } from '../src/auth/sessions.service.js';
import { TokenAuthService } from '../src/auth/token-auth.service.js';
import { UrlTicketsService } from '../src/auth/url-tickets.service.js';
import { ApiExceptionFilter } from '../src/common/api-exception.filter.js';
import { AccessPolicyRegistry } from '../src/permissions/access-policy.js';
import { PermissionService } from '../src/permissions/permission.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { SharedRedis } from '../src/redis/shared-redis.js';

const path = '/v1/admin/access-policy';
const grant = { workspaceId: '11111111-1111-1111-1111-111111111111', role: 'admin' } as const;
const confirmation = { revision: 1, registration: 'invitation-only', workspaceCreation: 'admin-only', requireVerifiedEmail: true };
const close: (() => Promise<void>)[] = [];
afterEach(async () => { await close.pop()?.(); });

// Real guards, policy replacement, login protection and required audit. The
// transaction fake rolls back the singleton on either login or audit failure.
async function fixture(freshInstall = true) {
  const policy: PlatformAccessPolicy = freshInstall ? FRESH_PLATFORM_ACCESS_POLICY : {
    registration: 'open', workspaceCreation: 'admin-only', requireVerifiedEmail: false, defaultMembership: grant,
  };
  const row = { freshInstall, revision: 1, policy };
  const actor: Principal = { ...DEV_PRINCIPAL, userId: 'admin', mode: 'session', emailVerified: true, sessionId: 'session' };
  const user = {
    id: 'admin', email: 'admin@example.org', passwordHash: 'set', isAdmin: true,
    identities: [], emailVerifiedAt: new Date() as Date | null, disabledAt: null,
  };
  const audit = vi.fn(async () => ({}));
  const session = { revokedAt: null as Date | null, expiresAt: new Date(Date.now() + 60000) };
  const prisma = {
    onboardingRequest: { findFirst: vi.fn(async (): Promise<{ status: string } | null> => null) },
    user: { findUnique: async () => user, findMany: async () => [user] },
    session: { findUnique: async () => session },
    workspace: { findUnique: vi.fn(async (): Promise<{ id: string; name: string } | null> => ({ id: grant.workspaceId, name: 'Support' })) },
    auditLog: { create: audit },
    platformAccessPolicy: {
      findUniqueOrThrow: async () => ({ ...row }),
      updateMany: async ({ where, data }: { where: { revision: number }; data: { policy: PlatformAccessPolicy } }) => {
        if (where.revision !== row.revision) return { count: 0 };
        row.policy = data.policy;
        row.revision++;
        return { count: 1 };
      },
    },
    $executeRaw: vi.fn(),
    async withTransaction(fn: () => Promise<unknown>) {
      const before = { ...row };
      try {
        return await fn();
      } catch (error) {
        Object.assign(row, before);
        throw error;
      }
    },
  };
  const config = new ConfigService({ AUTH_MODE: 'api-key', AUTH_PASSWORD_LOGIN_ENABLED: true, AUTH_SSO_ENABLED: false });
  const beat = { host: hostname(), pid: process.pid, kind: 'api', version: 'test', accessPolicy: 'enforced-v1' };
  const hgetall = async () => ({
    [`api:${beat.host}:${beat.pid}`]: JSON.stringify({ ...beat, startedAt: new Date().toISOString(), at: Date.now() }),
  });
  const mod = await Test.createTestingModule({
    controllers: [AdminAccessController],
    providers: [
      AdminAccessService, PlatformAccessPolicyService, AuditService, TokenAuthService,
      { provide: ConfigService, useValue: config },
      { provide: SharedRedis, useValue: { client: { hgetall } } },
      { provide: PrismaService, useValue: prisma },
      ...[AccessPolicyRegistry, AccessService, FeaturesService, PermissionService, SessionsService, UrlTicketsService]
        .map(provide => ({ provide, useValue: {} })),
      { provide: APP_GUARD, useClass: AuthGuard },
      { provide: APP_GUARD, useClass: AclGuard },
    ],
  }).compile();
  const app = mod.createNestApplication({ logger: false });
  vi.spyOn(app.get(TokenAuthService), 'resolve').mockResolvedValue(actor);
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.init();
  close.push(() => app.close());
  const http = request(app.getHttpServer());
  const save = (body: object) => http.patch(path).send(body);
  return { row, actor, user, audit, session, http, save, prisma, config, service: app.get(AdminAccessService) };
}

describe('Registration & Access (#2018)', () => {
  it('confirms even unchanged fresh defaults once, rejects stale writes and audits only the winner', async () => {
    const { http, save, audit } = await fixture();
    const one = await http.get(path).expect(200);
    const two = await http.get(path).expect(200);
    expect(one.body).toMatchObject({ firstRun: true, revision: 1, policy: FRESH_PLATFORM_ACCESS_POLICY });
    await save({ revision: 1, registration: 'open' }).expect(400);
    await save(confirmation).expect(200);
    await save({ ...confirmation, revision: two.body.revision, registration: 'open' }).expect(409);
    expect((await http.get(path)).body).toMatchObject({ firstRun: false, revision: 2, policy: one.body.policy });
    expect(audit).toHaveBeenCalledExactlyOnceWith({ data: expect.objectContaining({
      workspaceId: null, actor: 'admin', action: 'acl.platform_policy_updated', ok: true,
      params: { firstRun: true, revision: 2, from: one.body.policy, to: one.body.policy },
    }) });
  });

  it('preserves upgraded grants, explicit false and other sections, including an unavailable target', async () => {
    const { http, save, prisma, audit, config } = await fixture(false);
    config.set('AUTH_PASSWORD_LOGIN_ENABLED', false);
    const original = (await http.get(path).expect(200)).body;
    expect(original).toMatchObject({ firstRun: false, passwordLogin: false, workspaceName: 'Support', policy: { defaultMembership: grant } });
    const next = { ...original.policy, workspaceCreation: 'self-service' };
    const response = await save({ revision: 1, workspaceCreation: 'self-service' }).expect(200);
    expect(response.body.policy).toEqual(next);
    expect(audit).toHaveBeenCalledWith({ data: expect.objectContaining({
      params: { firstRun: false, revision: 2, from: original.policy, to: next },
    }) });
    prisma.workspace.findUnique.mockResolvedValueOnce(null);
    expect((await http.get(path)).body).toMatchObject({ workspaceName: null, policy: next });
  });

  it('confirms both approval modes, switches roles and clears enrollment independently', async () => {
    const { save, audit, row } = await fixture();
    const policy = {
      registration: 'approval-required', workspaceCreation: 'approval-required', requireVerifiedEmail: false,
      defaultMembership: grant,
    };
    await save({ revision: 1, ...policy, requireVerifiedEmail: undefined }).expect(400);
    const result = await save({ revision: 1, ...policy }).expect(200);
    expect(result.body).toMatchObject({ firstRun: false, policy, workspaceName: 'Support' });
    for (const role of ['viewer', 'editor', 'admin']) {
      const defaultMembership = { ...grant, role };
      await save({ revision: row.revision, defaultMembership }).expect(200);
      expect(row.policy).toEqual({ ...policy, defaultMembership });
    }
    const off = await save({ revision: row.revision, defaultMembership: null }).expect(200);
    expect(off.body).toMatchObject({ workspaceName: null, policy: { ...policy, defaultMembership: null } });
    await save({ revision: row.revision, registration: 'invitation-only' }).expect(200);
    await save({ revision: row.revision, workspaceCreation: 'admin-only' }).expect(200);
    expect(audit).toHaveBeenCalledTimes(7);
  });

  it('refuses a deleted target without blocking a different section or clearing an imported grant', async () => {
    const { save, audit, row, prisma } = await fixture(false);
    prisma.workspace.findUnique.mockResolvedValue(null);
    const failed = await save({ revision: 1, defaultMembership: grant }).expect(400);
    expect(failed.body.details).toEqual({ reason: 'workspaceUnavailable' });
    expect(prisma.workspace.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: grant.workspaceId, deletedAt: null },
    }));
    expect(audit).not.toHaveBeenCalled();
    await save({ revision: 1, registration: 'approval-required' }).expect(200);
    expect(row.policy.defaultMembership).toEqual(grant);
    await save({ revision: 2, defaultMembership: null }).expect(200);
    expect(row.policy.defaultMembership).toBeNull();
  });

  it('rejects unsupported modes, malformed grants and multi-section overwrites', async () => {
    const { save, audit, row } = await fixture(false);
    for (const patch of [
      {}, { registration: 'unknown' }, { workspaceCreation: 'open' }, { extra: true },
      { defaultMembership: null, registration: 'open' }, { defaultMembership: { ...grant, role: 'guest' } },
      { defaultMembership: { ...grant, workspaceId: 'missing' } }, { defaultMembership: { ...grant, trustedOperator: true } },
      { requireVerifiedEmail: null }, { requireVerifiedEmail: 'false' }, { workspaceCreation: 'self-service', registration: 'open' },
    ]) await save({ revision: 1, ...patch }).expect(400);
    expect(row.revision).toBe(1);
    expect(audit).not.toHaveBeenCalled();
  });

  it('requires a platform admin session and checks it again after taking the policy lock', async () => {
    const { http, save, actor, user, session, audit, prisma } = await fixture();
    actor.isAdmin = false;
    await http.get(path).expect(403);
    await save(confirmation).expect(403);
    actor.isAdmin = true;
    actor.mode = 'api-key';
    await http.get(path).expect(403);
    await save(confirmation).expect(403);
    actor.mode = 'session';
    user.isAdmin = false;
    await save(confirmation).expect(403);
    user.isAdmin = true;
    prisma.onboardingRequest.findFirst.mockResolvedValueOnce({ status: 'pending' });
    await save(confirmation).expect(403);
    session.revokedAt = new Date();
    await save(confirmation).expect(403);
    expect(audit).not.toHaveBeenCalled();
  });

  it('rolls back the last login conflict and a failed audit, and permits retry', async () => {
    const { save, actor, user, row, audit, service } = await fixture(false);
    actor.emailVerified = false;
    user.emailVerifiedAt = null;
    const body = { revision: 1, requireVerifiedEmail: true };
    const conflict = await save(body).expect(409);
    expect(conflict.body.details).toEqual({ reason: 'lastAdminLogin' });
    expect(row.revision).toBe(1);
    expect(audit).not.toHaveBeenCalled();
    user.emailVerifiedAt = new Date();
    audit.mockRejectedValueOnce(new Error('audit unavailable'));
    await expect(service.save(actor, body, '127.0.0.1')).rejects.toThrow('audit unavailable');
    expect(row.revision).toBe(1);
    await save(body).expect(200);
    expect(row.policy.requireVerifiedEmail).toBe(true);
  });
});
