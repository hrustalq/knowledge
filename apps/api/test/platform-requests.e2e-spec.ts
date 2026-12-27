import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiKeysService } from '../src/auth/api-keys.service.js';
import { MeController } from '../src/auth/me.controller.js';
import { PermissionsResolver } from '../src/permissions/permissions.resolver.js';
import { AccessService } from '../src/auth/access.service.js';
import { AclGuard } from '../src/auth/acl.guard.js';
import { AuditService } from '../src/auth/audit.service.js';
import { AuthController } from '../src/auth/auth.controller.js';
import { AuthFlowController } from '../src/auth/auth-flow.controller.js';
import { AuthFlowService } from '../src/auth/auth-flow.service.js';
import { AuthGuard } from '../src/auth/auth.guard.js';
import { AuthPolicyService } from '../src/auth/auth-policy.service.js';
import { mintToken } from '../src/auth/auth-tokens.js';
import { EditingPolicyService } from '../src/auth/editing-policy.service.js';
import { FeaturesService } from '../src/auth/features.service.js';
import { OnboardingRequestsService } from '../src/auth/onboarding-requests.service.js';
import { PlatformAccessPolicyService } from '../src/auth/platform-access-policy.service.js';
import { PlatformRequestsController } from '../src/auth/platform-requests.controller.js';
import { PlatformRequestsService } from '../src/auth/platform-requests.service.js';
import { SsoLoginService } from '../src/auth/sso/sso-login.service.js';
import { SessionsService } from '../src/auth/sessions.service.js';
import { TokenAuthService } from '../src/auth/token-auth.service.js';
import { UrlTicketsService } from '../src/auth/url-tickets.service.js';
import { ApiExceptionFilter } from '../src/common/api-exception.filter.js';
import { MailProducer } from '../src/mail/mail.producer.js';
import { NoteSettingsService } from '../src/notes/note-settings.service.js';
import { AccessPolicyRegistry } from '../src/permissions/access-policy.js';
import { AclEventsService } from '../src/permissions/acl-events.service.js';
import { PermissionService } from '../src/permissions/permission.service.js';
import { createPrismaService, PrismaService } from '../src/prisma/prisma.service.js';
import { PublicRateLimiter } from '../src/public/public-rate-limit.js';
import { RequestNotificationSweeper } from '../src/auth/request-notification.sweeper.js';
import { deliverRequestUpdate } from '../src/mail/request-update.js';
import { WorkspaceDiscoveryController } from '../src/workspaces/workspace-discovery.controller.js';
import { WorkspaceDiscoveryService } from '../src/workspaces/workspace-discovery.service.js';
import { WorkspacesController } from '../src/workspaces/workspaces.controller.js';
import { WorkspacesService } from '../src/workspaces/workspaces.service.js';
import { noAuthPolicy, platformPolicy } from './auth-policy-fakes.js';

// Real sessions, cookies, global guards and concurrent PG transactions. The
// mutable policy is private to this module, never the installation singleton.
const db = createPrismaService();
const platform = platformPolicy();
const policy = await platform.readForWrite();
const config = new ConfigService({
  AUTH_MODE: 'api-key', AUTH_SESSION_TTL_HOURS: 1, AUTH_VERIFY_TTL_HOURS: 1, AUTH_RESET_TTL_MIN: 30,
  AUTH_PASSWORD_LOGIN_ENABLED: true, WEB_BASE_URL: 'http://localhost',
});
const users: string[] = [];
const defaults: string[] = [];
const permissionsChanged = vi.fn();
const links = new Map<string, string>();
const tickets = { redeem: vi.fn() };
let app: INestApplication;
let http: ReturnType<typeof request>;
let admin: string;
let other: string;
let registered: string;
const base = '/v1/platform-requests';
const bearer = (token: string) => ({ Authorization: 'Bearer ' + token });
const result = (id: string, token = admin, decision = 'approved', reason = ' Reviewed ') =>
  http.post(base + '/' + id + '/decision').set(bearer(token)).send({ decision, reason });
const signup = () => ({ email: randomUUID() + '@example.test', displayName: 'Applicant', password: 'correct horse' });

async function account(isAdmin: boolean) {
  const { id } = await db.user.create({ data: { email: signup().email, displayName: 'Account', emailVerifiedAt: new Date(), isAdmin } });
  users.push(id);
  return (await app.get(SessionsService).create(id)).token;
}

async function apply() {
  const credentials = signup();
  const res = await http.post('/v1/auth/registration-requests').send({ ...credentials, justification: '  Join  ' }).expect(201);
  const userId = res.body.me.userId;
  users.push(userId);
  expect(res.body.me).toMatchObject({ memberships: [], notesEnabled: false, canCreateWorkspace: false, isAdmin: false });
  const cookie = res.headers['set-cookie'][0].split(';')[0];
  return { credentials, userId, id: res.body.registrationRequestId, token: cookie.split('=')[1],
    headers: { Cookie: cookie, 'X-Requested-With': 'test' }, link: links.get(userId)! };
}

async function backdate(id: string) {
  await db.onboardingRequest.update({ where: { id }, data: { createdAt: new Date(0), expiresAt: new Date(1000) } });
}

beforeAll(async () => {
  const audit = new AuditService(db);
  const mod = await Test.createTestingModule({
    controllers: [AuthFlowController, AuthController, MeController, PlatformRequestsController, WorkspacesController, WorkspaceDiscoveryController],
    providers: [
      AuthFlowService, SessionsService, TokenAuthService, OnboardingRequestsService, PlatformRequestsService, WorkspaceDiscoveryService,
      { provide: PrismaService, useValue: db }, { provide: ConfigService, useValue: config },
      { provide: AuditService, useValue: audit }, { provide: AuthPolicyService, useValue: noAuthPolicy },
      { provide: PlatformAccessPolicyService, useValue: platform }, { provide: UrlTicketsService, useValue: tickets },
      { provide: WorkspacesService, useValue: new WorkspacesService(db, audit, {} as never, {} as never, platform, {} as never, {} as never) },
      { provide: MailProducer, useValue: { enqueue: async (mail: { userId: string; token: string }) => links.set(mail.userId, mail.token) } },
      { provide: AccessService, useValue: { memberships: async () => [] } },
      { provide: NoteSettingsService, useValue: { availableFor: async () => true } },
      { provide: PublicRateLimiter, useValue: { hit: async () => true } },
      { provide: AclEventsService, useValue: { permissionsChanged } },
      ...[ApiKeysService, PermissionsResolver, FeaturesService, EditingPolicyService, PermissionService, AccessPolicyRegistry].map(provide => ({ provide, useValue: {} })),
      { provide: APP_GUARD, useClass: AuthGuard }, { provide: APP_GUARD, useClass: AclGuard },
    ],
  }).compile();
  app = mod.createNestApplication({ logger: false });
  app.useGlobalFilters(new ApiExceptionFilter());
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.init();
  http = request(app.getHttpServer());
  admin = await account(true);
  other = await account(true);
  registered = await account(false);
});

beforeEach(() => {
  policy.registration = 'approval-required';
  policy.workspaceCreation = 'approval-required';
  policy.requireVerifiedEmail = true;
  policy.defaultMembership = null;
});

afterAll(async () => {
  const owned = { in: users };
  const created = await db.onboardingRequest.findMany({ where: { ownerId: owned, kind: 'workspace-creation' } });
  await db.auditLog.deleteMany({ where: { actor: owned } });
  await db.workspaceMember.deleteMany({ where: { userId: owned } });
  await db.workspace.deleteMany({ where: { id: { in: [...defaults, ...created.map(row => row.id)] } } });
  await db.onboardingRequest.deleteMany({ where: { ownerId: owned } });
  await db.apiKey.deleteMany({ where: { userId: owned } });
  await db.passwordResetToken.deleteMany({ where: { userId: owned } });
  await db.session.deleteMany({ where: { userId: owned } });
  await db.user.deleteMany({ where: { id: owned } });
  await app?.close();
  await db.$disconnect();
});

describe('platform applications (#2021)', () => {
  it.each(['viewer', 'editor', 'admin', null] as const)('applies only the current default (%s) once at approval', async role => {
    const original = await db.workspace.create({ data: { name: 'Initial default' } });
    const current = await db.workspace.create({ data: { name: 'New default' } });
    defaults.push(original.id, current.id);
    policy.defaultMembership = { workspaceId: original.id, role: 'admin' };
    const { id, userId, link, credentials, headers } = await apply();
    const grants = () => db.workspaceMember.findMany({ where: { userId }, select: { workspaceId: true, role: true, trustedOperator: true } });
    await result(id).expect(403);
    await http.post('/v1/auth/verify-email').send({ token: link }).expect(200);
    expect(await grants()).toEqual([]);

    policy.defaultMembership = role && { workspaceId: current.id, role };
    const expected = role ? [{ workspaceId: current.id, role, trustedOperator: false }] : [];
    permissionsChanged.mockClear();
    const currentMemberships = role ? [{ workspaceId: current.id, name: current.name, role }] : [];
    const status = async () => (await http.get(base + '/registration').set(headers).expect(200)).body;
    expect(await status()).not.toHaveProperty('currentMemberships');
    expect((await result(id).expect(200)).body.currentMemberships).toEqual(currentMemberships);
    expect(await grants()).toEqual(expected);
    await result(id).expect(409);
    expect(await db.requestNotification.count({ where: { requestId: id, status: 'approved', userId } })).toBe(1);
    policy.defaultMembership = { workspaceId: original.id, role: 'admin' };
    expect((await status()).currentMemberships).toEqual(currentMemberships);
    const reread = await http.get(base + '/' + id.toUpperCase()).set(headers).expect(200);
    expect(reread.body).toMatchObject({ id, currentMemberships });
    const queue = await http.get(base).set(bearer(admin)).expect(200);
    expect(queue.body.items).toContainEqual(expect.objectContaining({ id, currentMemberships }));
    await http.get('/v1/me').set(headers).expect(200);
    await http.post('/v1/auth/login').send(credentials).expect(200);
    expect(await grants()).toEqual(expected);
    expect((await db.user.findUniqueOrThrow({ where: { id: userId } })).isAdmin).toBe(false);
    await db.workspaceMember.deleteMany({ where: { userId } });
    expect((await status()).currentMemberships).toEqual([]);
    await http.post('/v1/auth/login').send(credentials).expect(200);
    expect(await grants()).toEqual([]);
    expect(permissionsChanged.mock.calls).toEqual(role ? [[current.id, [userId]]] : []);
  });

  it('does not add an automatic grant alongside a managed role at approval', async () => {
    policy.requireVerifiedEmail = false;
    const { id, userId } = await apply();
    const managed = await db.workspace.create({ data: { name: 'Managed' } });
    const target = await db.workspace.create({ data: { name: 'Automatic' } });
    defaults.push(managed.id, target.id);
    await db.workspaceMember.create({ data: { userId, workspaceId: managed.id, role: 'viewer', source: 'scim' } });
    policy.defaultMembership = { workspaceId: target.id, role: 'admin' };
    await result(id).expect(200);
    expect(await db.workspaceMember.findMany({ where: { userId } })).toMatchObject([
      { workspaceId: managed.id, role: 'viewer', source: 'scim' },
    ]);
  });

  it('filters both candidate searches by the latest registration before applying the limit', async () => {
    const { userId, credentials, id } = await apply();
    const workspaceId = randomUUID();
    const picker = app.get(WorkspacesService);
    const platformAdmin = await app.get(TokenAuthService).resolve(admin);
    const localAdmin = await app.get(TokenAuthService).resolve(registered);
    const search = async () => {
      const exact = await picker.listCandidates(localAdmin, workspaceId, credentials.email.toUpperCase(), 1);
      const partial = await picker.listCandidates(platformAdmin, workspaceId, credentials.email.split('@')[0], 1);
      return [exact, partial].map(r => r.candidates.map(c => c.userId));
    };
    expect(await search()).toEqual([[], []]);
    await result(id, admin, 'rejected').expect(200);
    expect(await search()).toEqual([[], []]);
    const other = await db.user.create({ data: {
      email: 'second-' + credentials.email, displayName: 'Zoe',
    } });
    users.push(other.id);
    expect(await search()).toEqual([[], [other.id]]);
    await db.onboardingRequest.create({ data: {
      ownerId: userId, kind: 'registration', status: 'approved', expiresAt: new Date(Date.now() + 60_000),
    } });
    expect(await search()).toEqual([[userId], [userId]]);
  });

  it('settles expiry when an existing session crosses the deadline and opens an invitation', async () => {
    const { token, id, userId } = await apply();
    const auth = app.get(TokenAuthService);
    const forInvitation = () => auth.resolve(token, { applicant: 'closed' });
    await expect(forInvitation()).rejects.toMatchObject({ status: 403 });
    await backdate(id);
    const attempts = await Promise.all([forInvitation(), forInvitation()]);
    expect(attempts.map(actor => actor.userId)).toEqual([userId, userId]);
    expect(await db.onboardingRequestEvent.count({ where: { requestId: id, status: 'expired' } })).toBe(1);
    await expect(auth.resolve(token)).rejects.toMatchObject({ status: 403 });
    expect(await db.workspaceMember.count({ where: { userId } })).toBe(0);
  });

  it('serializes SSO expiry with approval without locking the applicant in reverse order', async () => {
    const { id, credentials: { email } } = await apply();
    await backdate(id);
    const provider = await db.identityProvider.create({ data: {
      workspaceId: randomUUID(), name: 'Directory', kind: 'oidc', enabled: true, platformWide: true, allowedDomains: ['example.test'],
    } });
    try {
      const login = new SsoLoginService(db, app.get(AuditService), {} as never, platform, app.get(OnboardingRequestsService));
      const locked = Promise.withResolvers<void>();
      const approval = locked.promise.then(() => result(id));
      const signIn = db.withTransaction(async () => {
        await db.$queryRaw`SELECT id FROM onboarding_requests WHERE id = ${id}::uuid FOR UPDATE`;
        locked.resolve();
        await vi.waitFor(async () => {
          const blocked = await db.$queryRaw`
            SELECT DISTINCT pid FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
          `;
          expect(blocked).toHaveLength(1);
        }, { timeout: 3000 });
        return login.resolve(provider, {
          email, subject: email, emailVerified: true, displayName: null, groups: [], notes: [], idpSessionId: null, hostedDomain: null,
        });
      }, { timeout: 8000 });
      const [attempt, response] = await Promise.all([signIn, approval]);
      expect(attempt.ok).toBe(false);
      expect(response.status).toBe(409);
      expect(await db.onboardingRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'expired' });
      expect(await db.onboardingRequestEvent.count({ where: { requestId: id, status: 'expired' } })).toBe(1);
    } finally {
      await db.identityProvider.delete({ where: { id: provider.id } });
    }
  }, 12_000);

  it('commits only one account, request and session under concurrent registration', async () => {
    const credentials = signup();
    const submit = () => http.post('/v1/auth/registration-requests').send(credentials);
    const responses = await Promise.all([submit(), submit()]);
    const { id } = await db.user.findUniqueOrThrow({ where: { email: credentials.email } });
    users.push(id);
    expect(responses.map(response => response.status).sort()).toEqual([201, 409]);
    expect(await db.onboardingRequest.count({ where: { ownerId: id } })).toBe(1);
    expect(await db.session.count({ where: { userId: id } })).toBe(1);
  });

  it('prevents platform routes from deciding, withdrawing or inspecting local applications', async () => {
    const owner = await app.get(TokenAuthService).resolve(registered);
    const { id } = await db.onboardingRequest.create({
      data: { kind: 'membership', workspaceId: randomUUID(), requestedRole: 'editor', ownerId: owner.userId, expiresAt: new Date(Date.now() + 60_000) },
    });
    await http.get(base + '/' + id).set(bearer(registered)).expect(404);
    await http.get(base + '/' + id + '/review').set(bearer(admin)).expect(404);
    await http.post(base + '/' + id + '/withdraw').set(bearer(registered)).expect(404);
    await result(id).expect(404);
    await result(id, admin, 'rejected').expect(404);
    expect((await db.onboardingRequest.findUniqueOrThrow({ where: { id } })).status).toBe('pending');
  });

  it('keeps approval separate from open signup, verification and personal access on every credential', async () => {
    await http.post('/v1/auth/signup').send(signup()).expect(403);
    policy.registration = 'open';
    await http.post('/v1/auth/registration-requests').send(signup()).expect(403);
    policy.registration = 'approval-required';
    policy.workspaceCreation = 'self-service';
    const { headers, token, userId, id, link, credentials } = await apply();
    const path = base + '/' + id;
    expect((await http.get(path).set(headers).expect(200)).body).toMatchObject({ status: 'pending', justification: 'Join' });
    await http.get(path).set(bearer(registered)).expect(404);
    await http.post(path + '/withdraw').set(bearer(registered)).expect(404);
    await http.post('/v1/auth/resend-verification').set(headers).expect(429);
    await result(id).expect(403);
    await http.post('/v1/auth/verify-email').send({ token: link }).expect(200);
    await http.post('/v1/auth/resend-verification').set(headers).expect(200);
    await http.get('/v1/me').set(headers).expect(403);
    await http.patch('/v1/me').set(headers).send({ locale: 'ru' }).expect(403);
    await http.get('/v1/me/api-keys').set(headers).expect(403);
    await http.post('/v1/auth/session-cookie').set(bearer(token)).expect(403);
    await http.post('/v1/auth/url-ticket').set(headers).expect(403);
    await http.post('/v1/workspaces').set(headers).send({ name: 'Bypass' }).expect(403);
    await http.post(base + '/workspace-creation').set(headers).send({ name: 'Bypass' }).expect(403);
    await http.post('/v1/auth/forgot-password').send({ email: credentials.email }).expect(200);
    expect(await db.passwordResetToken.count({ where: { userId } })).toBe(0);
    const key = mintToken('kn_');
    await db.apiKey.create({ data: { userId, keyHash: key.tokenHash, prefix: 'kn_', name: 'Pre-existing' } });
    const tokens = app.get(TokenAuthService);
    const principal = await tokens.resolve(token, { applicant: true });
    tickets.redeem.mockResolvedValueOnce(principal);
    await expect(tokens.resolveTicket('kt_test')).rejects.toMatchObject({ status: 403 });
    await expect(tokens.resolve(token)).rejects.toMatchObject({ status: 403 });
    await expect(tokens.resolve(key.token, { mcp: true, install: true })).rejects.toMatchObject({ status: 403 });
    expect(await tokens.isCurrent(principal)).toBe(false);
    await result(id, registered).expect(403);
    await result(id, admin, 'approved', '   ').expect(400);
    await result(id, admin, 'rejected', '').expect(400);
    await http.get(path + '/review').set(bearer(admin)).expect(200);
    config.set('AUTH_PASSWORD_LOGIN_ENABLED', false);
    await result(id).expect(403);
    config.set('AUTH_PASSWORD_LOGIN_ENABLED', true);
    policy.registration = 'invitation-only';
    await result(id).expect(403);
    policy.registration = 'approval-required';
    expect((await result(id).expect(200)).body).toMatchObject({ status: 'approved', reason: 'Reviewed' });
    expect((await http.get('/v1/me').set(headers).expect(200)).body).toMatchObject({ notesEnabled: true, canCreateWorkspace: true });
    await result(id).expect(409);
  });

  it.each(['withdrawn', 'rejected', 'expired'])('keeps a %s registration restricted after policy changes and re-login', async status => {
    policy.requireVerifiedEmail = false;
    const { id, headers, credentials, link, userId } = await apply();
    const path = base + '/' + id;
    if (status === 'withdrawn') await http.post(path + '/withdraw').set(headers).expect(200);
    if (status === 'rejected') await result(id, admin, 'rejected').expect(200);
    if (status === 'expired') await backdate(id);
    expect((await http.get(path).set(headers).expect(200)).body.status).toBe(status);
    await result(id).expect(409);
    await http.post('/v1/auth/logout').set(headers).expect(200);
    await http.get(path).set(headers).expect(401);
    policy.registration = 'open';
    await http.post('/v1/auth/verify-email').send({ token: link }).expect(200);
    const login = await http.post('/v1/auth/login').send(credentials).expect(200);
    expect(login.body.registrationRequestId).toBe(id);
    const cookie = login.headers['set-cookie'][0].split(';')[0];
    await http.get('/v1/workspaces').set('Cookie', cookie).expect(403);
    expect(await db.workspaceMember.count({ where: { userId } })).toBe(0);
  });

  it.each(['withdrawn', 'rejected', 'expired'])('reclaims a %s address once with live mailbox proof, retaining both histories', async status => {
    const { id, credentials, userId, headers, link } = await apply();
    const path = base + '/' + id;
    if (status === 'withdrawn') await http.post(path + '/withdraw').set(headers).expect(200);
    if (status === 'rejected') await result(id, admin, 'rejected').expect(200);
    // No sign-in or status read by the original claimant to free the address.
    if (status === 'expired') await backdate(id);
    const fresh = { ...credentials, displayName: 'Owner', password: 'new password', justification: 'Again' };
    const submit = (resetToken?: string, email = fresh.email) =>
      http.post('/v1/auth/registration-requests').send({ ...fresh, email, resetToken });
    await submit().expect(409);
    await submit(link).expect(400);
    const key = mintToken('kn_');
    await db.apiKey.create({ data: { userId, keyHash: key.tokenHash, prefix: 'kn_', name: 'Old key' } });
    const forgot = () => http.post('/v1/auth/forgot-password').send({ email: fresh.email }).expect(200, { ok: true });
    await forgot();
    const older = links.get(userId)!;
    await forgot();
    const proof = links.get(userId)!;
    expect(proof).toMatch(/^kr_/);
    await submit(proof, signup().email).expect(400);
    policy.registration = 'open';
    await submit(proof).expect(403);
    policy.registration = 'approval-required';
    const responses = await Promise.all([submit(proof), submit(proof)]);
    expect(responses.map(r => r.status).sort()).toEqual([201, 400]);
    const accepted = responses.find(r => r.status === 201)!;
    const next = accepted.body.registrationRequestId;
    expect(next).not.toBe(id);
    // Mailbox proof must not release a delayed refusal for the previous application.
    const obsolete = await db.requestNotification.findFirstOrThrow({ where: { requestId: id, status, userId } });
    const send = vi.fn();
    await deliverRequestUpdate(db, { send } as never, obsolete.id, 'https://example.test/');
    expect(send).not.toHaveBeenCalled();
    expect(accepted.body.me).toMatchObject({ userId, emailVerified: true, displayName: 'Owner', memberships: [] });
    const owner = { Cookie: accepted.headers['set-cookie'][0].split(';')[0] };
    await http.get(path).set(headers).expect(401);
    await http.post('/v1/auth/login').send(credentials).expect(401);
    await http.post('/v1/auth/reset-password').send({ token: older, password: 'old link' }).expect(400);
    await http.get('/v1/me').set(owner).expect(403);
    expect((await http.get(path).set(owner).expect(200)).body).toMatchObject({ status, notificationId: null });
    expect((await http.get(base + '/' + next).set(owner).expect(200)).body).toMatchObject({ status: 'pending', justification: 'Again' });
    expect((await http.post('/v1/auth/login').send(fresh).expect(200)).body.registrationRequestId).toBe(next);
    await result(id).expect(409);
    await result(next).expect(200);
    await http.get('/v1/me').set(owner).expect(200);
    const history = (await http.get('/v1/me/requests').set(owner).expect(200)).body.items;
    expect(history).toEqual(expect.arrayContaining([
      expect.objectContaining({ id, status, notificationId: null }),
      expect.objectContaining({ id: next, status: 'approved', notificationId: expect.any(String) }),
    ]));
    await http.get('/v1/me').set(headers).expect(401);
    await http.get('/v1/me').set(bearer(key.token)).expect(401);
    expect(await db.onboardingRequest.count({ where: { ownerId: userId } })).toBe(2);
    expect(await db.onboardingRequestEvent.count({ where: { requestId: id } })).toBe(2);
    expect(await db.workspaceMember.count({ where: { userId } })).toBe(0);
  });

  it('a password reset alone never reopens or admits a closed account', async () => {
    const { id, credentials, userId, headers } = await apply();
    await result(id, admin, 'rejected').expect(200);
    await http.post('/v1/auth/forgot-password').send(credentials).expect(200);
    const token = links.get(userId)!;
    policy.registration = 'open';
    const password = 'owner password';
    await http.post('/v1/auth/reset-password').send({ token, password }).expect(200);
    await http.post('/v1/auth/reset-password').send({ token, password }).expect(400);
    await http.get(base + '/' + id).set(headers).expect(401);
    const login = await http.post('/v1/auth/login').send({ email: credentials.email, password }).expect(200);
    expect(login.body.registrationRequestId).toBe(id);
    expect(login.body.me).toMatchObject({ emailVerified: true, memberships: [] });
    await http.get('/v1/me').set('Cookie', login.headers['set-cookie'][0].split(';')[0]).expect(403);
    expect(await db.onboardingRequest.count({ where: { ownerId: userId } })).toBe(1);
  });

  it('rejects a late retry even after the first creation request has been approved', async () => {
    const name = randomUUID();
    const submit = (expectedCount: number) => http.post(base + '/workspace-creation')
      .set(bearer(registered)).send({ name: ' ' + name + ' ', expectedCount });
    await submit(-1).expect(400);
    const replies = await Promise.all([submit(0), submit(0)]);
    expect(replies.map(reply => reply.status).sort()).toEqual([201, 409]);
    const { id, ownerId } = replies.find(reply => reply.status === 201)!.body;
    await result(id).expect(200);
    await submit(0).expect(409);
    expect(await db.onboardingRequest.count({ where: { ownerId, workspaceName: name } })).toBe(1);
    // A fresh, intentional application can use the updated history.
    await submit(1).expect(201);
  });

  it('lets a registered nonmember keep personal tools and serializes independent approvals into one creation', async () => {
    const name = randomUUID();
    const submit = () => http.post(base + '/workspace-creation').set(bearer(registered)).send({ name, justification: 'Write' });
    const { body: { id, ownerId } } = await submit().expect(201);
    await submit().expect(409);
    await http.post('/v1/workspaces').set(bearer(registered)).send({ name }).expect(403);
    expect((await http.get('/v1/me').set(bearer(registered)).expect(200)).body.notesEnabled).toBe(true);
    await http.patch('/v1/me').set(bearer(registered)).send({ locale: 'ru' }).expect(200);
    expect((await db.user.findUniqueOrThrow({ where: { id: ownerId } })).locale).toBe('ru');
    policy.workspaceCreation = 'admin-only';
    await result(id).expect(403);
    policy.workspaceCreation = 'approval-required';
    await db.user.update({ where: { id: ownerId }, data: { disabledAt: new Date() } });
    await result(id).expect(403);
    await db.user.update({ where: { id: ownerId }, data: { disabledAt: null } });
    const responses = await Promise.all([result(id), result(id, other)]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
    await result(id).expect(409);
    const status = await http.get(base + '/' + id).set(bearer(registered)).expect(200);
    expect(status.body).toMatchObject({ status: 'approved', createdWorkspaceId: id, reason: 'Reviewed' });
    expect(await db.workspace.findMany({ where: { name }, select: { id: true } })).toEqual([{ id }]);
    expect(await db.workspaceMember.findMany({ where: { workspaceId: id } })).toMatchObject([{ userId: ownerId, role: 'admin', trustedOperator: true }]);
    expect(await db.auditLog.count({ where: { workspaceId: id, action: 'workspace.created' } })).toBe(1);
  });

  it.each(['withdrawn', 'rejected', 'expired'])('creates nothing for a %s workspace request', async status => {
    const name = randomUUID();
    const { body: { id } } = await http.post(base + '/workspace-creation').set(bearer(registered)).send({ name }).expect(201);
    if (status === 'withdrawn') await http.post(base + '/' + id + '/withdraw').set(bearer(registered)).expect(200);
    if (status === 'rejected') await result(id, admin, 'rejected').expect(200);
    if (status === 'expired') {
      await backdate(id);
      expect((await result(id).expect(200)).body.status).toBe('expired');
    }
    await result(id).expect(409);
    expect(await db.workspace.count({ where: { name } })).toBe(0);
  });
});

describe('personal and reviewer request inboxes (#2025)', () => {
  // Dispatch scans the whole installation. Run only on a dedicated test database.
  it.skipIf(process.env.REQUEST_MAIL_EMPTY_DB !== 'yes')('persists expiry during a stalled enqueue and leases only current registration mail', async () => {
    const { id, userId, headers, credentials } = await apply();
    await http.post(base + '/' + id + '/withdraw').set(headers).expect(200);
    await http.post('/v1/auth/forgot-password').send(credentials).expect(200);
    const res = await http.post('/v1/auth/registration-requests')
      .send({ ...credentials, resetToken: links.get(userId) }).expect(201);
    const next = res.body.registrationRequestId;
    const old = await db.requestNotification.findFirstOrThrow({ where: { requestId: id, status: 'withdrawn', userId } });
    const current = await db.requestNotification.findFirstOrThrow({ where: { requestId: next, status: 'pending', userId } });
    const queued = Promise.withResolvers<void>();
    const blocked = Promise.withResolvers<void>();
    const enqueue = vi.fn(async () => { queued.resolve(); await blocked.promise; });
    const sweeper = new RequestNotificationSweeper(db, new ConfigService({ MAIL_NOTIFICATIONS_ENABLED: true }), { enqueue } as never);
    const running = sweeper.sweep();
    try {
      await queued.promise;
      await backdate(next);
      await sweeper.sweep();
      expect((await db.onboardingRequest.findUniqueOrThrow({ where: { id: next } })).status).toBe('expired');
      expect(await db.requestNotification.count({ where: { requestId: next, status: 'expired', userId } })).toBe(1);
      expect(enqueue).toHaveBeenCalledWith({ template: 'request-update', notificationId: current.id });
      expect(enqueue).not.toHaveBeenCalledWith({ template: 'request-update', notificationId: old.id });
    } finally {
      blocked.resolve();
      await running;
    }
  });

  it('resumes restricted registration without exposing the queue, then reconciles a stale review', async () => {
    const { headers, id, credentials } = await apply();
    const read = () => http.get(base + '/registration').set(headers).expect(200);
    const queue = async () => (await http.get(base).set(bearer(admin)).expect(200)).body.items.find((item: { id: string }) => item.id === id);
    await http.get(base).set(headers).expect(403);
    await http.get(base).set(bearer(registered)).expect(403);
    await http.get('/v1/me/requests').set(headers).expect(403);
    const pending = (await read()).body;
    const notice = await db.requestNotification.findFirstOrThrow({
      where: { requestId: id, userId: pending.ownerId, status: 'pending', readAt: null },
    });
    expect(pending).toMatchObject({ id, status: 'pending', emailVerified: false, notificationId: notice.id });
    const reviewer = await http.get(base + '/' + id + '/review').set(bearer(admin)).expect(200);
    expect(reviewer.body).not.toHaveProperty('notificationId');
    await db.requestNotification.update({ where: { id: notice.id }, data: { readAt: new Date() } });
    expect((await read()).body.notificationId).toBeNull();
    expect(await queue()).toMatchObject({ id, status: 'pending', justification: 'Join', applicant: credentials.email, canApprove: false });
    await http.post(base + '/' + id + '/withdraw').set(headers).expect(200);
    await result(id).expect(409);
    const closed = (await read()).body;
    expect(closed).toMatchObject({ status: 'withdrawn', reason: null, closedAt: expect.any(String), notificationId: expect.any(String) });
    expect(await queue()).toMatchObject({ status: 'withdrawn', closedAt: closed.closedAt, canApprove: false });
    const updates = await db.requestNotification.findMany({
      where: { requestId: id, status: 'withdrawn', userId: closed.ownerId }, select: { id: true },
    });
    expect(updates).toEqual([{ id: closed.notificationId }]);
  });

  it('delivers only the current event once across worker retries and honors actor and recipient boundaries', async () => {
    const submit = await http.post(base + '/workspace-creation').set(bearer(registered))
      .send({ name: 'Private team', justification: 'Private project' }).expect(201);
    const { id: requestId, ownerId } = submit.body;
    const owner = bearer(registered);
    const read = async () => (await http.get('/v1/me/requests').set(owner).expect(200)).body.items
      .find((item: { id: string }) => item.id === requestId);
    const pending = await read();
    expect(pending).toMatchObject({ applicant: null, status: 'pending', notificationId: expect.any(String) });
    await result(requestId, admin, 'rejected', 'Private explanation').expect(200);
    const rejected = await read();
    expect(rejected).toMatchObject({ status: 'rejected', reason: 'Private explanation', reviewerId: null });
    const reviewer = await app.get(TokenAuthService).resolve(admin);
    expect(await db.requestNotification.count({ where: { requestId, status: 'rejected', userId: reviewer.userId } })).toBe(0);
    const { notificationId } = rejected;
    const send = vi.fn().mockRejectedValueOnce(new Error('relay down')).mockResolvedValue(undefined);
    const deliver = (id: string) => deliverRequestUpdate(db, { send } as never, id, 'https://example.test/');
    await deliver(pending.notificationId);
    expect(send).not.toHaveBeenCalled();
    await expect(deliver(notificationId)).rejects.toThrow('relay down');
    await Promise.all([deliver(notificationId), deliver(notificationId)]);
    await deliver(notificationId);
    expect(send).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(send.mock.calls.map(call => call[1]))).not.toMatch(/Private|[a-f0-9]{8}-/);
    expect(await db.requestNotification.count({ where: { requestId, userId: ownerId, emailedAt: { not: null } } })).toBe(1);
    const dismiss = '/v1/me/request-notifications/' + notificationId + '/read';
    await http.post(dismiss).set(bearer(other)).expect(200);
    expect((await read()).notificationId).toBe(notificationId);
    await http.post(dismiss).set(owner).expect(200);
    expect((await read()).notificationId).toBeNull();
  });
});
