import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { type Prisma, PrismaClient } from '@prisma/client';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../src/auth/audit.service.js';
import { AuthPolicyService } from '../src/auth/auth-policy.service.js';
import { PlatformAccessPolicyService } from '../src/auth/platform-access-policy.service.js';
import { AuthFlowService } from '../src/auth/auth-flow.service.js';
import { hashToken } from '../src/auth/auth-tokens.js';
import { DEV_PRINCIPAL } from '../src/auth/principal.js';
import { WorkspacesService } from '../src/workspaces/workspaces.service.js';
import { SessionsService } from '../src/auth/sessions.service.js';
import { IdentityProvidersService } from '../src/auth/sso/identity-providers.service.js';
import type { ExternalIdentity } from '../src/auth/sso/oidc-claims.js';
import type { LogoutClaims } from '../src/auth/sso/oidc.service.js';
import { RoleSyncService } from '../src/auth/sso/role-sync.service.js';
import { SsoFlowService } from '../src/auth/sso/sso-flow.service.js';
import { SsoLoginService } from '../src/auth/sso/sso-login.service.js';
import { lockSubject } from '../src/common/subject-lock.js';
import { AclEventsService } from '../src/permissions/acl-events.service.js';
import { createPrismaService } from '../src/prisma/prisma.service.js';
import { noAuthPolicy, platformPolicy } from './auth-policy-fakes.js';
import { fakeConfig, WEB } from './sso-fakes.js';

// A plain client stays outside the request's ambient transaction, even inside a spy.
const db = createPrismaService();
const peer = new PrismaClient();
afterAll(async () => {
  await Promise.all([db.$disconnect(), peer.$disconnect()]);
});

async function waitForBlocked(tx: Prisma.TransactionClient, count: number) {
  await vi.waitFor(async () => {
    const waiting = await tx.$queryRaw`
      SELECT DISTINCT pid FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
    `;
    expect(waiting).toHaveLength(count);
  }, { timeout: 3000 });
}

async function fixture(kind: 'oidc' | 'ldap' = 'oidc', groups: string[] = []) {
  const { id: workspaceId } = await db.workspace.create({ data: { name: 'SSO provisioning' } });
  const email = `${randomUUID()}@example.test`;
  const state = randomUUID();
  const { id } = await db.identityProvider.create({
    data: {
      workspaceId, kind, name: 'Test', enabled: true, platformWide: true,
      allowedDomains: ['example.test'], jitEnabled: true, defaultRole: 'editor',
      authRequests: { create: { stateHash: hashToken(state), returnTo: '/', expiresAt: new Date(Date.now() + 60_000) } },
    },
  });
  const audit = new AuditService(db);
  const publish = vi.fn(async () => undefined);
  const acl = new AclEventsService({ publish } as never, {} as never, { dropUsers: vi.fn() } as never);
  const platform = platformPolicy();
  const login = new SsoLoginService(db, audit, new RoleSyncService(db, audit, acl), platform);
  const identity: ExternalIdentity = {
    subject: 'person', email, emailVerified: true, displayName: null, groups, notes: [], idpSessionId: null, hostedDomain: null,
  };
  const complete = vi.fn(async () => ({ ok: true, identity }));
  const config = fakeConfig({ AUTH_LDAP_ENABLED: true }) as never;
  const sessions = new SessionsService(db, config);
  const flow = new AuthFlowService(db, config, sessions, {} as never, audit, noAuthPolicy, platform);
  const logoutClaims = vi.fn(async (): Promise<LogoutClaims> => ({ sub: 'person', sid: null, jti: randomUUID() }));
  const oidc = {
    redirectUri: () => 'https://example.test/callback', complete, forget: vi.fn(),
    logoutClaims,
  } as never;
  const ldap = { authenticate: async () => ({ ok: true, entry: { entryUUID: 'person', mail: email } }) } as never;
  const sso = new SsoFlowService(db, config, oidc, login, flow, audit, noAuthPolicy, {} as never, ldap);
  const providers = new IdentityProvidersService(db, config, oidc, audit, new AuthPolicyService(db, config, audit), {} as never, ldap);
  const meta = { ip: '127.0.0.1', userAgent: null };
  const callback = (value = state) => sso.callback(id, new URLSearchParams({ state: value }), meta);
  const start = async () => {
    const value = randomUUID();
    await db.ssoAuthRequest.create({ data: {
      providerId: id, stateHash: hashToken(value), returnTo: '/', expiresAt: new Date(Date.now() + 60_000),
    } });
    return value;
  };
  const code = async () => new URLSearchParams(new URL(await callback()).hash.slice(1)).get('code')!;
  const exchange = (value: string) => sso.exchange(value, meta, undefined);
  const logout = () => sso.backchannelLogout(id, 'token', meta);
  const signIn = async () => {
    if (kind === 'ldap') return sso.ldapLogin(id, 'person', 'password', meta);
    return exchange(await code());
  };
  const cleanup = async () => {
    await db.session.deleteMany({ where: { providerId: id } });
    await db.identityProvider.deleteMany({ where: { id } });
    await db.workspaceMember.deleteMany({ where: { workspaceId } });
    await db.auditLog.deleteMany({ where: { workspaceId } });
    await db.user.deleteMany({ where: { email } });
    await db.workspace.delete({ where: { id: workspaceId } });
  };
  return { id, workspaceId, email, login, platform, identity, complete, start, callback, logoutClaims, publish, flow, providers, signIn, code, exchange, logout, sessions, cleanup };
}

describe('SSO provisioning (#2017)', () => {
  it('allows concurrent sign-ins but blocks provider edits from recheck through the role grant', async () => {
    const { id, workspaceId, email, login, callback, publish, cleanup } = await fixture();
    // The lock an UPDATE of enabled or jit_enabled needs. A foreign key's
    // KEY SHARE alone would let it through. NOWAIT avoids any timing assumptions.
    const edit = () => peer.$queryRaw`SELECT id FROM identity_providers WHERE id = ${id}::uuid FOR NO KEY UPDATE NOWAIT`;
    const blocked = { code: 'P2010', meta: { code: '55P03' } };
    const resolve = login.resolve.bind(login);
    const probe = vi.spyOn(login, 'resolve').mockImplementationOnce(async (...args) => {
      expect(await peer.$queryRaw`SELECT id FROM identity_providers WHERE id = ${id}::uuid FOR SHARE NOWAIT`).toEqual([{ id }]);
      await expect(edit()).rejects.toMatchObject(blocked);
      const result = await resolve(...args);
      expect(await db.workspaceMember.count({ where: { workspaceId } })).toBe(1);
      await expect(edit()).rejects.toMatchObject(blocked);
      expect(await peer.user.findUnique({ where: { email } })).toBeNull();
      expect(await peer.workspaceMember.count({ where: { workspaceId } })).toBe(0);
      expect(await peer.auditLog.count({ where: { workspaceId } })).toBe(0);
      expect(publish).not.toHaveBeenCalled();
      return result;
    });
    try {
      expect(await callback()).toContain(`${WEB}/auth/sso/complete#code=`);
      expect(probe).toHaveBeenCalledOnce();
      expect(await edit()).toEqual([{ id }]);
      const { id: userId } = await peer.user.findUniqueOrThrow({ where: { email } });
      expect(await peer.userIdentity.findMany({ where: { providerId: id } })).toMatchObject([{ userId, lastLoginAt: expect.any(Date) }]);
      expect(await peer.workspaceMember.findMany({ where: { workspaceId } })).toMatchObject([{ userId, source: 'jit', role: 'editor' }]);
      expect(await peer.auditLog.findMany({ where: { workspaceId }, orderBy: { action: 'asc' } })).toMatchObject([
        { action: 'role_sync.applied', target: userId }, { action: 'sso.jit_user_created', target: userId },
      ]);
      expect(publish).toHaveBeenCalledExactlyOnceWith({ type: 'permissions.changed', workspaceId, userId });
    } finally {
      await cleanup();
    }
  });

  it('queues reciprocal provider mappings on the same first membership lock', async () => {
    const a = await fixture('oidc', ['staff']);
    const b = await fixture('oidc', ['staff']);
    const workspaceIds = [a.workspaceId, b.workspaceId].sort();
    const attempts: Promise<string>[] = [];
    try {
      for (const [home, other] of [[a, b], [b, a]]) {
        const { id: userId } = await db.user.create({ data: { email: home.email, displayName: 'Member', emailVerifiedAt: new Date() } });
        await db.workspaceMember.createMany({ data: workspaceIds.map(workspaceId => ({ workspaceId, userId, role: 'viewer', source: 'group' })) });
        await db.idpGroupMapping.create({ data: { providerId: home.id, workspaceId: other.workspaceId, externalGroup: 'staff', role: 'editor' } });
      }
      await peer.$transaction(async tx => {
        await lockSubject(tx, `workspace_members:${workspaceIds[0]}`);
        attempts.push(a.callback(), b.callback());
        await waitForBlocked(tx, 2);
        // Neither sign-in may already hold the second lock while waiting for the first.
        const second = `workspace_members:${workspaceIds[1]}`;
        expect(await tx.$queryRaw`SELECT pg_try_advisory_xact_lock(hashtextextended(${second}, 0)) AS free`).toEqual([{ free: true }]);
      });
      for (const url of await Promise.all(attempts)) expect(url).toContain('/auth/sso/complete#code=');
      expect(await db.workspaceMember.count({ where: { workspaceId: { in: workspaceIds }, role: 'editor' } })).toBe(4);
    } finally {
      await Promise.allSettled(attempts);
      await db.workspaceMember.deleteMany({ where: { workspaceId: { in: workspaceIds } } });
      await Promise.all([a.cleanup(), b.cleanup()]);
    }
  });

  it('workspace deletion waits for the provider before locking keys needed by a claim', async () => {
    const { id, workspaceId, email, cleanup } = await fixture();
    const platform = new PlatformAccessPolicyService(db, fakeConfig() as never, {} as never);
    const workspaces = new WorkspacesService(db, { record: vi.fn() } as never, { preview: async () => ({}) } as never,
      { sweep: vi.fn() } as never, platform, {} as never, {} as never);
    let deletion: Promise<unknown> | undefined;
    try {
      const user = await db.user.create({ data: { email, displayName: 'Unverified' } });
      const key = await db.apiKey.create({ data: { userId: user.id, workspaceId, name: 'Pinned', prefix: 'fixture' } });
      await peer.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM identity_providers WHERE id = ${id}::uuid FOR SHARE`;
        deletion = workspaces.remove(DEV_PRINCIPAL, workspaceId, 'SSO provisioning');
        await waitForBlocked(tx, 1);
        expect(await tx.$queryRaw`SELECT id FROM api_keys WHERE id = ${key.id}::uuid FOR NO KEY UPDATE NOWAIT`).toEqual([{ id: key.id }]);
      });
      await deletion;
      expect(await db.apiKey.findUniqueOrThrow({ where: { id: key.id } })).toMatchObject({ revokedAt: expect.any(Date) });
      expect(await db.identityProvider.findUniqueOrThrow({ where: { id } })).toMatchObject({ enabled: false });
    } finally {
      if (deletion) await Promise.allSettled([deletion]);
      await db.apiKey.deleteMany({ where: { workspaceId } });
      await cleanup();
    }
  });

  it.each(['ldap', 'oidc'] as const)('deletion waits for a pending %s session and revokes it after commit', async kind => {
    const { id, workspaceId, flow, providers, signIn, sessions, cleanup } = await fixture(kind);
    // Start deletion in its own request context, outside the issuer's ambient transaction.
    const remove = AsyncLocalStorage.bind(() => providers.remove(workspaceId, id, { userId: 'admin' } as never));
    let deletion: Promise<void> | undefined;
    const issue = flow.issueSession.bind(flow);
    vi.spyOn(flow, 'issueSession').mockImplementationOnce(async (...args) => {
      // Recovery takes this lock before revoking sessions. Sign-in must
      // already hold the account before cleanup can lock expired sessions.
      expect(await peer.$queryRaw`SELECT id FROM users WHERE id = ${args[0].id}::uuid FOR UPDATE SKIP LOCKED`).toEqual([]);
      const issued = await issue(...args);
      expect(await peer.session.count({ where: { providerId: id } })).toBe(0);
      expect(await peer.$queryRaw`SELECT id FROM identity_providers WHERE id = ${id}::uuid FOR SHARE NOWAIT`).toEqual([{ id }]);
      await expect(peer.$queryRaw`SELECT id FROM identity_providers WHERE id = ${id}::uuid FOR NO KEY UPDATE NOWAIT`)
        .rejects.toMatchObject({ code: 'P2010', meta: { code: '55P03' } });
      deletion = remove();
      await waitForBlocked(db, 1);
      return issued;
    });
    try {
      const { token } = await signIn();
      await deletion;
      expect(await sessions.resolve(token)).toBeNull();
      expect(await peer.session.findMany({ where: { providerId: id } })).toMatchObject([{ authMethod: kind, revokedAt: expect.any(Date) }]);
      expect(await peer.auditLog.findFirst({ where: { workspaceId, action: 'sso.provider_deleted' } })).toMatchObject({
        params: { providerId: id, sessionsRevoked: 1 },
      });
    } finally {
      if (deletion) await Promise.allSettled([deletion]);
      await cleanup();
    }
  });

  it('logout wins before a callback acquires its provider lock and before any provisioning', async () => {
    const { id, email, workspaceId, login, callback, publish, logout, cleanup } = await fixture();
    const resolve = vi.spyOn(login, 'resolve');
    const start = AsyncLocalStorage.bind(callback);
    let attempt: Promise<string> | undefined;
    try {
      await db.withTransaction(async () => {
        await db.$queryRaw`SELECT id FROM identity_providers WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
        attempt = start();
        await waitForBlocked(db, 1);
        expect(await peer.ssoAuthRequest.findFirst({ where: { providerId: id } }))
          .toMatchObject({ consumedAt: expect.any(Date), userId: null, idpSubjectHash: null });
        expect(await logout()).toBe(true);
      });
      expect(await attempt).toContain('/login?error=invalid-state');
      expect(resolve).not.toHaveBeenCalled();
      expect(await db.user.findUnique({ where: { email } })).toBeNull();
      expect(await db.workspaceMember.count({ where: { workspaceId } })).toBe(0);
      expect(await db.ssoAuthRequest.count({ where: { providerId: id, exchangeCodeHash: { not: null } } })).toBe(0);
      expect(publish).not.toHaveBeenCalled();
    } finally {
      if (attempt) await Promise.allSettled([attempt]);
      await cleanup();
    }
  });

  it.each([
    ['subject', 'person', null, true],
    ['session', null, 'session', true],
    ['both', 'person', 'session', true],
    ['other subject', 'someone-else', 'session', false],
    ['other session', 'person', 'elsewhere', false],
  ] as const)('applies a logout without jti during userinfo to the matching scope (%s)', async (_case, sub, sid, blocked) => {
    const { identity, login, complete, callback, logoutClaims, logout, cleanup } = await fixture();
    const resolve = vi.spyOn(login, 'resolve');
    logoutClaims.mockResolvedValueOnce({ sub, sid, jti: null });
    complete.mockImplementationOnce(async () => {
      expect(await logout()).toBe(true);
      return { ok: true, identity: { ...identity, idpSessionId: 'session' } };
    });
    try {
      expect(await callback()).toContain(blocked ? '/login?error=invalid-state' : '/auth/sso/complete#code=');
      expect(resolve).toHaveBeenCalledTimes(blocked ? 0 : 1);
    } finally {
      await cleanup();
    }
  });

  it('allows fresh sign-ins, ignores spent grants and refreshes the same logout scope', async () => {
    const { id, logout, start, callback, exchange, cleanup } = await fixture();
    try {
      expect(await logout()).toBe(true);
      const pending = await start();
      const fresh = await callback(await start());
      const value = new URLSearchParams(new URL(fresh).hash.slice(1)).get('code');
      expect(value).toBeTruthy();
      await exchange(value!);
      expect(await callback(pending)).toContain('/auth/sso/complete#code=');
      const again = await start();
      expect(await logout()).toBe(true);
      expect(await callback(again)).toContain('/login?error=invalid-state');
      expect(await db.ssoAuthRequest.count({ where: { providerId: id, stateHash: { startsWith: 'logout.' } } })).toBe(1);
    } finally {
      await cleanup();
    }
  });

  it('refuses an expired callback after marker cleanup even if the spent state remains', async () => {
    const { id, login, identity, complete, callback, logout, cleanup } = await fixture();
    const resolve = vi.spyOn(login, 'resolve');
    complete.mockImplementationOnce(async () => {
      expect(await logout()).toBe(true);
      await db.ssoAuthRequest.updateMany({ where: { providerId: id }, data: { expiresAt: new Date(0) } });
      await db.ssoAuthRequest.deleteMany({ where: { providerId: id, stateHash: { startsWith: 'logout.' } } });
      return { ok: true, identity };
    });
    try {
      expect(await callback()).toContain('/login?error=invalid-state');
      expect(resolve).not.toHaveBeenCalled();
    } finally {
      await cleanup();
    }
  });

  it('accepts a verified logout across a rename and a JIT change, but refuses a changed audience', async () => {
    const { id, signIn, logoutClaims, logout, sessions, cleanup } = await fixture();
    try {
      const { token } = await signIn();
      const claims = { sub: 'person', sid: null, jti: randomUUID() };
      logoutClaims.mockImplementationOnce(async () => {
        await peer.identityProvider.update({ where: { id }, data: { config: { clientId: 'other' } } });
        return claims;
      });
      expect(await logout()).toBe(false);
      expect(await sessions.resolve(token)).not.toBeNull();
      await peer.identityProvider.update({ where: { id }, data: { config: {} } });
      logoutClaims.mockImplementationOnce(async () => {
        await peer.identityProvider.update({ where: { id }, data: { name: 'Renamed', jitEnabled: false } });
        return claims;
      });
      expect(await logout()).toBe(true);
      expect(await sessions.resolve(token)).toBeNull();
    } finally {
      await cleanup();
    }
  });

  it.each(['bound', 'legacy'])('logout invalidates an outstanding %s code before exchange', async variant => {
    const { id, code, exchange, logout, cleanup } = await fixture();
    try {
      const value = await code();
      const where = { exchangeCodeHash: hashToken(value) };
      if (variant === 'legacy') {
        await db.ssoAuthRequest.update({ where, data: { idpSubjectHash: null } });
      } else {
        await db.userIdentity.deleteMany({ where: { providerId: id } });
      }
      expect(await logout()).toBe(true);
      expect(await db.ssoAuthRequest.findUnique({ where })).toBeNull();
      await expect(exchange(value)).rejects.toMatchObject({ status: 400 });
      expect(await db.session.count({ where: { providerId: id } })).toBe(0);
    } finally {
      await cleanup();
    }
  });

  it('logout wins after single-use spend but before the exchange locks its provider', async () => {
    const { id, code, exchange, logout, cleanup } = await fixture();
    let attempt: Promise<unknown> | undefined;
    try {
      const value = await code();
      await db.userIdentity.deleteMany({ where: { providerId: id } });
      const start = AsyncLocalStorage.bind(() => exchange(value));
      await db.withTransaction(async () => {
        await db.$queryRaw`SELECT id FROM identity_providers WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
        attempt = expect(start()).rejects.toMatchObject({ status: 400 });
        await waitForBlocked(db, 1);
        expect(await peer.ssoAuthRequest.findFirst({ where: { providerId: id } }))
          .toMatchObject({ exchangeCodeHash: null, userId: expect.any(String) });
        expect(await logout()).toBe(true);
      });
      await attempt;
      expect(await db.session.count({ where: { providerId: id } })).toBe(0);
    } finally {
      if (attempt) await Promise.allSettled([attempt]);
      await cleanup();
    }
  });

  it('logout waits for an in-flight exchange and revokes its committed session without a link', async () => {
    const { id, code, exchange, logout, flow, sessions, cleanup } = await fixture();
    const start = AsyncLocalStorage.bind(logout);
    let pending: Promise<boolean> | undefined;
    const issue = flow.issueSession.bind(flow);
    vi.spyOn(flow, 'issueSession').mockImplementationOnce(async (...args) => {
      const result = await issue(...args);
      expect(await peer.session.count({ where: { providerId: id } })).toBe(0);
      pending = start();
      await waitForBlocked(db, 1);
      return result;
    });
    try {
      const value = await code();
      await db.userIdentity.deleteMany({ where: { providerId: id } });
      const { token } = await exchange(value);
      expect(await pending).toBe(true);
      expect(await sessions.resolve(token)).toBeNull();
    } finally {
      if (pending) await Promise.allSettled([pending]);
      await cleanup();
    }
  });

  it('rolls back a failed session without retrying provisioning or restoring the spent code', async () => {
    const { id, workspaceId, flow, signIn, complete, cleanup } = await fixture();
    const issue = flow.issueSession.bind(flow);
    const failure = new Error('abort after issuing the session');
    vi.spyOn(flow, 'issueSession').mockImplementationOnce(async (...args) => {
      await issue(...args);
      expect(await db.session.count({ where: { providerId: id } })).toBe(1);
      throw failure;
    });
    try {
      await expect(signIn()).rejects.toBe(failure);
      expect(complete).toHaveBeenCalledOnce();
      expect(await peer.ssoAuthRequest.findFirst({ where: { providerId: id } })).toMatchObject({ exchangeCodeHash: null, userId: expect.any(String) });
      expect(await peer.session.count({ where: { providerId: id } })).toBe(0);
      expect(await peer.auditLog.count({ where: { workspaceId, action: 'auth.login' } })).toBe(0);
    } finally {
      await cleanup();
    }
  });

  it('rolls back an account claim, link and role together without auditing or publishing them', async () => {
    const { id, workspaceId, email, login, callback, publish, cleanup } = await fixture();
    const resolve = login.resolve.bind(login);
    const failure = new Error('abort after role sync');
    vi.spyOn(login, 'resolve').mockImplementationOnce(async (...args) => {
      expect(await resolve(...args)).toMatchObject({ ok: true, user: { emailVerifiedAt: expect.any(Date), passwordHash: null } });
      expect(await db.workspaceMember.count({ where: { workspaceId } })).toBe(1);
      throw failure;
    });
    try {
      await db.user.create({ data: { email, displayName: 'Unverified', passwordHash: 'old' } });
      await expect(callback()).rejects.toBe(failure);
      expect(await peer.user.findUniqueOrThrow({ where: { email } })).toMatchObject({ emailVerifiedAt: null, passwordHash: 'old' });
      expect(await peer.userIdentity.count({ where: { providerId: id } })).toBe(0);
      expect(await peer.workspaceMember.count({ where: { workspaceId } })).toBe(0);
      expect(await peer.auditLog.count({ where: { workspaceId } })).toBe(0);
      expect(publish).not.toHaveBeenCalled();
    } finally {
      await cleanup();
    }
  });

  it('retries a first sign-in collision in a fresh transaction without replaying the external exchange', async () => {
    const { id, email, platform, complete, callback, publish, cleanup } = await fixture();
    const read = platform.read.bind(platform);
    // The competing account commits after the address lookup but before the JIT insert.
    vi.spyOn(platform, 'read').mockImplementationOnce(async () => {
      await peer.user.create({ data: { email, displayName: 'Winner', emailVerifiedAt: new Date() } });
      return read();
    });
    try {
      expect(await callback()).toContain(`${WEB}/auth/sso/complete#code=`);
      expect(complete).toHaveBeenCalledOnce();
      const winner = await peer.user.findUniqueOrThrow({ where: { email } });
      expect(winner.displayName).toBe('Winner');
      expect(await peer.userIdentity.findMany({ where: { providerId: id } })).toMatchObject([{ userId: winner.id }]);
      expect(publish).toHaveBeenCalledOnce();
    } finally {
      await cleanup();
    }
  });
});
