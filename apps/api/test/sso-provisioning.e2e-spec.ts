import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../src/auth/audit.service.js';
import { hashToken } from '../src/auth/auth-tokens.js';
import { RoleSyncService } from '../src/auth/sso/role-sync.service.js';
import { SsoFlowService } from '../src/auth/sso/sso-flow.service.js';
import { SsoLoginService } from '../src/auth/sso/sso-login.service.js';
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

async function fixture() {
  const { id: workspaceId } = await db.workspace.create({ data: { name: 'SSO provisioning' } });
  const email = `${randomUUID()}@example.test`;
  const state = randomUUID();
  const { id } = await db.identityProvider.create({
    data: {
      workspaceId, kind: 'oidc', name: 'Test', enabled: true, platformWide: true,
      allowedDomains: ['example.test'], jitEnabled: true, defaultRole: 'editor',
      authRequests: { create: { stateHash: hashToken(state), returnTo: '/', expiresAt: new Date(Date.now() + 60_000) } },
    },
  });
  const audit = new AuditService(db);
  const publish = vi.fn(async () => undefined);
  const acl = new AclEventsService({ publish } as never, {} as never, { dropUsers: vi.fn() } as never);
  const platform = platformPolicy();
  const login = new SsoLoginService(db, audit, new RoleSyncService(db, audit, acl), platform);
  const complete = vi.fn(async () => ({
    ok: true,
    identity: { subject: 'person', email, emailVerified: true, displayName: null, groups: [], notes: [], idpSessionId: null, hostedDomain: null },
  }));
  const sso = new SsoFlowService(
    db, fakeConfig() as never, { redirectUri: () => 'https://example.test/callback', complete } as never,
    login, {} as never, audit, noAuthPolicy, {} as never, {} as never,
  );
  const callback = () => sso.callback(id, new URLSearchParams({ state }), { ip: '127.0.0.1', userAgent: null });
  const cleanup = async () => {
    await db.identityProvider.delete({ where: { id } });
    await db.workspaceMember.deleteMany({ where: { workspaceId } });
    await db.auditLog.deleteMany({ where: { workspaceId } });
    await db.user.deleteMany({ where: { email } });
    await db.workspace.delete({ where: { id: workspaceId } });
  };
  return { id, workspaceId, email, login, platform, complete, callback, publish, cleanup };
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
