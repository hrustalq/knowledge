import { hostname } from 'node:os';
import { ConfigService } from '@nestjs/config';
import { afterAll, expect, it, vi } from 'vitest';
import { AdminAccessService } from '../src/admin/admin-access.service.js';
import { AuditService } from '../src/auth/audit.service.js';
import { AuthFlowService } from '../src/auth/auth-flow.service.js';
import { OnboardingRequestsService } from '../src/auth/onboarding-requests.service.js';
import { PlatformRequestsService } from '../src/auth/platform-requests.service.js';
import { noAuthPolicy } from './auth-policy-fakes.js';
import { PlatformAccessPolicyService } from '../src/auth/platform-access-policy.service.js';
import { SessionsService } from '../src/auth/sessions.service.js';
import { TokenAuthService } from '../src/auth/token-auth.service.js';
import { createPrismaService } from '../src/prisma/prisma.service.js';

const db = createPrismaService();
afterAll(() => db.$disconnect());

async function fixture() {
  const config = new ConfigService({
    NODE_ENV: 'production', AUTH_MODE: 'api-key', AUTH_SESSION_TTL_HOURS: 1, AUTH_VERIFY_TTL_HOURS: 1, AUTH_PASSWORD_LOGIN_ENABLED: true,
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
  return { config, platform, audit, sessions, tokens, access };
}

// Exercise the same stored singleton from the console through admission.
// Roll back the entire scenario so the competing transactions below start fresh.
it.skipIf(process.env.ADMIN_ACCESS_EMPTY_DB !== 'yes')('applies the console policy to the existing applicant session (#2026)', async () => {
  const rollback = new Error('end access scenario');
  await expect(db.withTransaction(async () => {
    expect(await db.user.count()).toBe(0);
    const { config, platform, audit, sessions, tokens, access } = await fixture();
    const requests = new OnboardingRequestsService(db, noAuthPolicy);
    const review = new PlatformRequestsService(db, requests, platform, noAuthPolicy, config, audit, { permissionsChanged: vi.fn() } as never);
    const flow = new AuthFlowService(db, config as never, sessions, { enqueue: vi.fn() } as never, audit, noAuthPolicy, platform, requests);
    const user = await db.user.create({ data: {
      email: 'admin@example.org', displayName: 'Admin', isAdmin: true, emailVerifiedAt: new Date(), passwordHash: 'set',
    } });
    const admin = await tokens.resolveSessionCookie((await sessions.create(user.id)).token);
    const original = await db.workspace.create({ data: { name: 'Original' } });
    const target = await db.workspace.create({ data: { name: 'Current' } });
    const ip = '127.0.0.1';
    expect(await flow.signupOptions(true)).toMatchObject({ signupEnabled: false, registrationRequestEnabled: false });
    await access.save(admin, {
      revision: 1, registration: 'approval-required', workspaceCreation: 'approval-required',
      requireVerifiedEmail: false, defaultMembership: { workspaceId: original.id, role: 'viewer' },
    }, ip);
    expect(await flow.signupOptions(true)).toMatchObject({ signupEnabled: false, registrationRequestEnabled: true });
    const application = await flow.signup('applicant@example.org', 'Applicant', 'correct horse', undefined, {});
    await expect(tokens.resolveSessionCookie(application.token)).rejects.toMatchObject({ status: 403 });
    const defaultMembership = { workspaceId: target.id, role: 'admin' };
    const saved = await access.save(admin, { revision: 2, defaultMembership }, ip);
    expect(saved.workspaceName).toBe(target.name);
    const id = application.registrationRequestId!;
    const decision = await review.decide(admin, id, 'approved', 'Reviewed');
    expect(decision.currentMemberships).toEqual([{ ...defaultMembership, name: target.name }]);
    const admitted = await tokens.resolveSessionCookie(application.token);
    expect(admitted.isAdmin).toBe(false);
    const creation = await review.submit(admitted, 'Handbook', undefined, 0);
    await access.save(admin, { revision: 3, workspaceCreation: 'admin-only' }, ip);
    expect((await review.list(admin)).items).toContainEqual(expect.objectContaining({ id: creation.id, canApprove: false }));
    expect(await db.workspace.count({ where: { id: creation.id } })).toBe(0);
    await access.save(admin, { revision: 4, workspaceCreation: 'approval-required' }, ip);
    expect((await review.decide(admin, creation.id, 'approved', 'Reviewed')).createdWorkspaceId).toBe(creation.id);
    throw rollback;
  })).rejects.toBe(rollback);
});

// Two independent transactions must commit or roll back for real. Opt in on a
// disposable, freshly migrated, empty installation only.
it.skipIf(process.env.ADMIN_ACCESS_EMPTY_DB !== 'yes')('commits one competing edit and its audit together (#2018)', async () => {
  expect(await db.user.count()).toBe(0);
  expect(await db.platformAccessPolicy.findUniqueOrThrow({ where: { id: 1 } })).toMatchObject({ freshInstall: true, revision: 0 });
  const { audit, sessions, tokens, access } = await fixture();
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
