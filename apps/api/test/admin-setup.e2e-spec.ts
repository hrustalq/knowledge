import { spawnSync } from 'node:child_process';
import { ConfigService } from '@nestjs/config';
import { afterAll, expect, it, vi } from 'vitest';
import { createPrismaService } from '../src/prisma/prisma.service.js';
import { OnboardingRequestsService } from '../src/auth/onboarding-requests.service.js';
import { AuthFlowService } from '../src/auth/auth-flow.service.js';
import { AuthPolicyService } from '../src/auth/auth-policy.service.js';
import { SsoDomainsService } from '../src/auth/sso/sso-domains.service.js';
import { ScimService } from '../src/scim/scim.service.js';
import { noAuthPolicy } from './auth-policy-fakes.js';
import { issueAdminLink } from '../src/auth/admin-setup.js';
import { AdminSetupService } from '../src/auth/admin-setup.service.js';
import { hashToken } from '../src/auth/auth-tokens.js';
import { SessionsService } from '../src/auth/sessions.service.js';
import { TokenAuthService } from '../src/auth/token-auth.service.js';
import { verifyPassword } from '../src/auth/password.js';
import { PlatformAccessPolicyService } from '../src/auth/platform-access-policy.service.js';
import { FRESH_PLATFORM_ACCESS_POLICY } from '../src/auth/platform-access-policy.js';
import { WorkspacesService } from '../src/workspaces/workspaces.service.js';
import { UsersService } from '../src/users/users.service.js';
import { DEV_PRINCIPAL } from '../src/auth/principal.js';

// Real commits and independent connections are essential to exercise both races.
// Opt in only on a disposable, freshly migrated, empty PostgreSQL installation.
const db = createPrismaService();
afterAll(() => db.$disconnect());

it.skipIf(process.env.ADMIN_SETUP_EMPTY_DB !== 'yes')('boots a private installation, recovers once and protects the final login (#2016)', async () => {
  expect(await db.user.count()).toBe(0);
  expect(await db.platformAccessPolicy.findUniqueOrThrow({ where: { id: 1 } })).toMatchObject({ freshInstall: true, revision: 0 });
  const config = new ConfigService({
    NODE_ENV: 'production', AUTH_MODE: 'api-key', WEB_BASE_URL: 'https://kb.example',
    API_PUBLIC_URL: 'https://kb.example', AUTH_SIGNUP_ENABLED: false, AUTH_REQUIRE_VERIFIED_EMAIL: false, AUTH_SESSION_TTL_HOURS: 1,
  });
  const policies = new PlatformAccessPolicyService(db, config as never, {} as never);
  await policies.initialize();
  const sessions = new SessionsService(db, config as never);
  const tokens = new TokenAuthService(config, db, sessions, {} as never, policies);
  const setup = new AdminSetupService(db, config, sessions);
  const email = 'operator@example.org';
  const password = 'correct horse battery';
  const meta = { ip: '127.0.0.1', userAgent: null };
  const issue = async (address = email) => {
    const url = new URL(await db.$transaction(tx => issueAdminLink(tx, config, address)));
    expect(url.pathname + url.search).toBe('/admin/setup');
    return new URLSearchParams(url.hash.slice(1)).get('token')!;
  };

  const legacy = await db.user.create({ data: {
    email: 'pending@example.org', displayName: 'Pending', isAdmin: true,
  } });
  const pending = await db.onboardingRequest.create({ data: {
    ownerId: legacy.id, kind: 'registration', expiresAt: new Date(Date.now() + 60_000),
  } });
  await expect(issue(legacy.email)).rejects.toThrow('Use an enabled administrator address');
  const replaced = await issue();
  expect(await setup.inspect(replaced)).toMatchObject({ state: 'ready', mode: 'setup' });
  await db.onboardingRequest.delete({ where: { id: pending.id } });
  await db.user.delete({ where: { id: legacy.id } });
  const first = await issue(email.toUpperCase());
  expect(await setup.inspect(replaced)).toEqual({ state: 'invalid' });
  const preview = await setup.inspect(first);
  expect(preview).toMatchObject({ state: 'ready', mode: 'setup', email });
  expect(await setup.inspect(first)).toEqual(preview);
  expect(await db.user.count()).toBe(0);
  await expect(setup.redeem(first, 'other@example.org', password, meta)).rejects.toMatchObject({ status: 410 });
  expect(await setup.inspect(first)).toEqual(preview);
  vi.spyOn(sessions, 'create').mockRejectedValueOnce(new Error('session failure'));
  await expect(setup.redeem(first, email, password, meta)).rejects.toThrow('session failure');
  expect(await db.user.count()).toBe(0);
  expect(await setup.inspect(first)).toEqual(preview);
  expect(await db.auditLog.count({ where: { action: 'auth.admin_link_redeemed' } })).toBe(0);
  const initial = await setup.redeem(first, email, password, meta);
  const admin = await tokens.resolveSessionCookie(initial.token);
  expect(admin).toMatchObject({ mode: 'session', isAdmin: true, emailVerified: true, email });
  expect((await policies.read()).policy).toEqual(FRESH_PLATFORM_ACCESS_POLICY);
  expect(await db.workspaceMember.count()).toBe(0);
  expect(await db.apiKey.count()).toBe(0);
  expect(await db.accessGrant.count()).toBe(0);
  expect(await db.workspace.count()).toBe(0);
  await expect(issue('second@example.org')).rejects.toThrow();
  const expired = await issue();
  await db.adminSetupLink.update({ where: { tokenHash: hashToken(expired) }, data: { expiresAt: new Date(0) } });
  expect(await setup.inspect(expired)).toEqual({ state: 'expired' });
  await expect(setup.redeem(expired, email, password, meta)).rejects.toMatchObject({ response: { reason: 'expired' } });

  // Old bootstrap commands kept mixed casing. Never guess between accounts.
  await db.user.update({ where: { id: admin.userId }, data: { email: 'Operator@Example.org' } });
  const duplicate = await db.user.create({ data: { email, displayName: 'Duplicate' } });
  await expect(issue()).rejects.toThrow('enabled administrator');
  await db.user.delete({ where: { id: duplicate.id } });
  const recovery = await issue();
  expect(await setup.inspect(recovery)).toMatchObject({ mode: 'recovery' });
  await db.passwordResetToken.create({ data: { userId: admin.userId, tokenHash: hashToken('old'), expiresAt: new Date(Date.now() + 60000) } });
  const newPassword = 'another long passphrase';
  const redeem = () => setup.redeem(recovery, email, newPassword, meta);
  const attempts = await Promise.allSettled([redeem(), redeem()]);
  expect(attempts.filter(a => a.status === 'fulfilled')).toHaveLength(1);
  expect(attempts.find(a => a.status === 'rejected')).toMatchObject({ reason: { response: { reason: 'used' } } });
  expect(await setup.inspect(recovery)).toEqual({ state: 'used' });
  await expect(redeem()).rejects.toMatchObject({ response: { reason: 'used' } });
  expect(await sessions.resolve(initial.token)).toBeNull();
  expect(await db.passwordResetToken.count({ where: { usedAt: null } })).toBe(0);
  const recovered = await db.user.findUniqueOrThrow({ where: { email } });
  expect(await verifyPassword(newPassword, recovered.passwordHash!)).toBe(true);
  const audits = await db.auditLog.findMany({ where: { action: 'auth.admin_link_redeemed' } });
  expect(audits.map(a => a.target)).toEqual([admin.userId, admin.userId]);
  expect(JSON.stringify(await db.auditLog.findMany())).not.toContain(recovery);
  expect(JSON.stringify(await db.adminSetupLink.findMany())).not.toContain(recovery);

  // Pause after the current password has been checked and before the write.
  // A successful recovery in that window must win and keep its new session.
  const stale = createPrismaService();
  try {
    const flow = new AuthFlowService(stale, config as never, sessions, { enqueue: vi.fn() } as never,
      { record: vi.fn() } as never, noAuthPolicy, policies, new OnboardingRequestsService(stale, noAuthPolicy));
    const replacement = await issue();
    const finalPassword = 'operator replacement password';
    let freshToken = '';
    const transact = stale.withTransaction.bind(stale);
    vi.spyOn(stale, 'withTransaction').mockImplementationOnce(async fn => {
      freshToken = (await setup.redeem(replacement, email, finalPassword, meta)).token;
      return transact(fn);
    });
    await expect(flow.changePassword(admin, newPassword, 'stale password change')).rejects.toMatchObject({ status: 401 });
    expect(await sessions.resolve(freshToken)).toMatchObject({ userId: admin.userId });
    // The same proof can already be in flight at password sign-in.
    await expect(flow.issueSession(recovered, meta, { authMethod: 'password', workspaceId: null, via: 'login' }))
      .rejects.toMatchObject({ status: 401 });
    expect(await db.session.count({ where: { userId: admin.userId, revokedAt: null } })).toBe(1);
    const final = await db.user.findUniqueOrThrow({ where: { email } });
    expect(await verifyPassword(finalPassword, final.passwordHash!)).toBe(true);

    // The console's own password override also authenticates before hashing.
    const actor = await tokens.resolveSessionCookie(freshToken);
    const mail = { enqueue: vi.fn() };
    const consoleUsers = new UsersService(stale, sessions, mail as never, config as never, { record: vi.fn() } as never, {} as never);
    const operatorLink = await issue();
    const operatorPassword = 'newest operator password';
    vi.spyOn(stale, 'withTransaction').mockImplementationOnce(async fn => {
      freshToken = (await setup.redeem(operatorLink, email, operatorPassword, meta)).token;
      return transact(fn);
    });
    const override = () => consoleUsers.update(actor, actor.userId.toUpperCase(), { password: 'stale console override' });
    await expect(override()).rejects.toMatchObject({ status: 401 });
    await expect(override()).rejects.toMatchObject({ status: 401 });
    expect(mail.enqueue).not.toHaveBeenCalled();
    expect(await sessions.resolve(freshToken)).toMatchObject({ userId: actor.userId });
    const latest = await db.user.findUniqueOrThrow({ where: { email } });
    expect(await verifyPassword(operatorPassword, latest.passwordHash!)).toBe(true);
    const freshActor = await tokens.resolveSessionCookie(freshToken);
    await consoleUsers.update(freshActor, actor.userId, { password: 'authorized console override' });
    expect(await sessions.resolve(freshToken)).toBeNull();
    expect(mail.enqueue).toHaveBeenCalledOnce();
  } finally {
    await stale.$disconnect();
  }

  const workspace = await db.workspace.create({ data: { name: 'SCIM' } });
  const workspaceId = workspace.id;
  await db.ssoDomain.create({ data: { workspaceId, domain: 'example.org', verificationToken: 'fixture', verifiedAt: new Date() } });
  await db.scimUser.create({ data: { workspaceId, userId: admin.userId, userName: email } });
  const scim = new ScimService(db, {} as never, sessions, { record: vi.fn() } as never, config as never);
  await expect(scim.replaceUser({ workspaceId, tokenId: 'test' }, admin.userId, { userName: 'a..b@example.org' }))
    .rejects.toMatchObject({ response: { reason: 'lastAdminLogin' } });
  expect(await db.user.findUniqueOrThrow({ where: { id: admin.userId } })).toMatchObject({ email });
  expect(await db.scimUser.findFirstOrThrow({ where: { workspaceId } })).toMatchObject({ userName: email });

  // On an SSO-only deployment a hidden LDAP directory can depend entirely
  // on the domain proof. Its deletion must roll back before the audit fires.
  const ldapOnly = new ConfigService({
    AUTH_MODE: 'api-key', AUTH_SSO_ENABLED: true, AUTH_LDAP_ENABLED: true, AUTH_PASSWORD_LOGIN_ENABLED: false,
  });
  const audit = { record: vi.fn() };
  const policy = new AuthPolicyService(db, ldapOnly as never, audit as never);
  const domains = new SsoDomainsService(db, audit as never, policy, vi.fn());
  const directory = await db.identityProvider.create({ data: {
    workspaceId, kind: 'ldap', name: 'Directory', enabled: true, showOnLogin: false,
    allowedDomains: ['example.org'], config: { url: 'ldaps://directory.example.org' },
  } });
  await db.userIdentity.create({ data: { userId: admin.userId, providerId: directory.id, subject: 'operator' } });
  await expect(domains.remove(workspaceId, 'example.org', admin)).rejects.toMatchObject({ response: { reason: 'lastAdminLogin' } });
  expect(await db.ssoDomain.count({ where: { workspaceId } })).toBe(1);
  expect(audit.record).not.toHaveBeenCalled();

  // A different workspace can own the only domain routing to a platform directory.
  const home = await db.workspace.create({ data: { name: 'Directory owner' } });
  await db.identityProvider.update({ where: { id: directory.id }, data: {
    workspaceId: home.id, platformWide: true, allowedDomains: [],
  } });
  await db.ssoDomain.update({ where: { domain: 'example.org' }, data: { enforced: true, providerId: directory.id } });
  const sweeper = { sweep: vi.fn() };
  const workspaces = new WorkspacesService(db, audit as never, { preview: async () => ({}) } as never,
    sweeper as never, new PlatformAccessPolicyService(db, ldapOnly as never, {} as never), {} as never, {} as never);
  await expect(workspaces.remove(admin, workspaceId, workspace.name)).rejects.toMatchObject({ response: { reason: 'lastAdminLogin' } });
  expect((await db.workspace.findUniqueOrThrow({ where: { id: workspaceId } })).deletedAt).toBeNull();
  expect(await db.ssoDomain.count({ where: { workspaceId } })).toBe(1);
  expect(sweeper.sweep).not.toHaveBeenCalled();
  await db.identityProvider.update({ where: { id: directory.id }, data: { showOnLogin: true } });
  await domains.remove(workspaceId, 'example.org', admin);
  expect(await db.ssoDomain.count({ where: { workspaceId } })).toBe(0);

  const users = new UsersService(db, sessions, {} as never, config as never, { record: vi.fn() } as never, {} as never);
  const disable = (id: string) => users.update(DEV_PRINCIPAL, id, { disabled: true });
  // A pending account cannot become the fallback administrator, even if
  // an old installation already marked it as one.
  const applicant = await db.user.create({ data: {
    email: 'applicant@example.org', displayName: 'Applicant', emailVerifiedAt: new Date(), passwordHash: recovered.passwordHash,
  } });
  await db.onboardingRequest.create({ data: {
    ownerId: applicant.id, kind: 'registration', expiresAt: new Date(Date.now() + 60_000),
  } });
  for (const address of [applicant.email, applicant.email.toUpperCase()]) {
    const result = spawnSync('bun', ['run', 'src/scripts/bootstrap-auth.main.ts', '--email', address], {
      encoding: 'utf8', env: process.env, timeout: 10_000,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Registration approval required before bootstrap.');
    expect(result.stdout).toBe('');
  }
  expect(await db.user.findUniqueOrThrow({ where: { id: applicant.id } })).toMatchObject({ isAdmin: false, displayName: 'Applicant' });
  expect(await db.apiKey.count({ where: { userId: applicant.id } })).toBe(0);
  expect(await db.workspaceMember.count({ where: { userId: applicant.id } })).toBe(0);
  await expect(users.update(DEV_PRINCIPAL, applicant.id, { isAdmin: true })).rejects.toMatchObject({ status: 409 });
  await db.user.update({ where: { id: applicant.id }, data: { isAdmin: true } });
  await expect(issue(applicant.email)).rejects.toThrow('Use an enabled administrator address');
  expect((await users.list()).lastAdminId).toBe(admin.userId);
  await expect(disable(admin.userId)).rejects.toMatchObject({ response: { reason: 'lastAdminLogin' } });
  await disable(applicant.id);
  const second = await db.user.create({ data: {
    email: 'second@example.org', displayName: 'Second', isAdmin: true, passwordHash: recovered.passwordHash,
  } });
  // The stored verification setting governs both the runtime and guard,
  // even when the previous environment setting would admit this account.
  expect(await tokens.blocksUnverified({ ...admin, userId: second.id, emailVerified: false })).toBe(true);
  expect((await users.list()).lastAdminId).toBe(admin.userId);
  await expect(disable(admin.userId)).rejects.toMatchObject({ response: { reason: 'lastAdminLogin' } });
  await expect(users.update(DEV_PRINCIPAL, admin.userId, { isAdmin: false })).rejects.toMatchObject({ status: 409 });
  await db.user.update({ where: { id: second.id }, data: { emailVerifiedAt: new Date() } });
  expect((await users.list()).lastAdminId).toBeNull();
  const changes = await Promise.allSettled([disable(admin.userId), disable(second.id)]);
  expect(changes.filter(a => a.status === 'fulfilled')).toHaveLength(1);
  expect(changes.find(a => a.status === 'rejected')).toMatchObject({ reason: { response: { reason: 'lastAdminLogin' } } });
  expect(await db.user.count({ where: { disabledAt: null } })).toBe(1);
});
