import { hostname } from 'node:os';
import { ConfigService } from '@nestjs/config';
import { afterAll, expect, it, vi } from 'vitest';
import { AdminAccessService } from '../src/admin/admin-access.service.js';
import { AuditService } from '../src/auth/audit.service.js';
import { PlatformAccessPolicyService } from '../src/auth/platform-access-policy.service.js';
import { SessionsService } from '../src/auth/sessions.service.js';
import { TokenAuthService } from '../src/auth/token-auth.service.js';
import { createPrismaService } from '../src/prisma/prisma.service.js';

const db = createPrismaService();
afterAll(() => db.$disconnect());

// Two independent transactions must commit or roll back for real. Opt in on a
// disposable, freshly migrated, empty installation only.
it.skipIf(process.env.ADMIN_ACCESS_EMPTY_DB !== 'yes')('commits one competing edit and its audit together (#2018)', async () => {
  expect(await db.user.count()).toBe(0);
  expect(await db.platformAccessPolicy.findUniqueOrThrow({ where: { id: 1 } })).toMatchObject({ freshInstall: true, revision: 0 });
  const config = new ConfigService({
    NODE_ENV: 'production', AUTH_MODE: 'api-key', AUTH_SESSION_TTL_HOURS: 1, AUTH_PASSWORD_LOGIN_ENABLED: true,
  });
  const hgetall = async () => ({
    [`api:${hostname()}:${process.pid}`]: JSON.stringify({
      host: hostname(), pid: process.pid, kind: 'api', version: 'test', accessPolicy: 'enforced-v1',
      startedAt: new Date().toISOString(), at: Date.now(),
    }),
  });
  const platform = new PlatformAccessPolicyService(db, config as never, { client: { hgetall } } as never);
  await platform.initialize();
  const audit = new AuditService(db);
  const sessions = new SessionsService(db, config as never);
  const tokens = new TokenAuthService(config, db, sessions, {} as never, platform);
  const access = new AdminAccessService(db, config, platform, audit, tokens);
  const user = await db.user.create({ data: {
    email: 'admin@example.org', displayName: 'Admin', isAdmin: true, emailVerifiedAt: new Date(), passwordHash: 'set',
  } });
  const login = async () => tokens.resolveSessionCookie((await sessions.create(user.id)).token);
  const first = await login();
  const second = await login();
  const ip = '127.0.0.1';
  const setup = { revision: 1, requireVerifiedEmail: false, workspaceCreation: 'admin-only' };
  const results = await Promise.allSettled([
    access.save(first, { ...setup, registration: 'open' }, ip),
    access.save(second, { ...setup, registration: 'invitation-only' }, ip),
  ]);
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  expect(results.find(result => result.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
  const winner = await access.read();
  expect(winner).toMatchObject({ revision: 2, firstRun: false, policy: { requireVerifiedEmail: false } });
  const patch = { revision: 2, requireVerifiedEmail: true };
  vi.spyOn(audit, 'recordRequired').mockRejectedValueOnce(new Error('audit unavailable'));
  await expect(access.save(first, patch, ip)).rejects.toThrow('audit unavailable');
  await db.user.update({ where: { id: user.id }, data: { emailVerifiedAt: null } });
  await expect(access.save(second, patch, ip)).rejects.toMatchObject({ response: { reason: 'lastAdminLogin' } });
  expect(await access.read()).toEqual(winner);
  expect(await db.auditLog.findMany({ where: { action: 'acl.platform_policy_updated' } })).toMatchObject([{
    actor: user.id, workspaceId: null, ok: true, params: { firstRun: true, revision: 2, to: winner.policy },
  }]);

  // With a second verified admin, the unverified session can make this
  // change but immediately loses its own right to edit.
  await db.user.create({ data: {
    email: 'verified@example.org', displayName: 'Second', isAdmin: true, emailVerifiedAt: new Date(), passwordHash: 'set',
  } });
  const unverified = await login();
  expect((await access.save(unverified, patch, ip)).revision).toBe(3);
  expect(await tokens.blocksUnverified(unverified)).toBe(true);
  await expect(access.save(unverified, { revision: 3, registration: 'open' }, ip)).rejects.toMatchObject({ status: 403 });
});
