import { randomUUID } from 'node:crypto';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AccessService } from '../src/auth/access.service.js';
import { AclGuard } from '../src/auth/acl.guard.js';
import { AuditService } from '../src/auth/audit.service.js';
import { AuthFlowController } from '../src/auth/auth-flow.controller.js';
import { AuthFlowService } from '../src/auth/auth-flow.service.js';
import { AuthPolicyService } from '../src/auth/auth-policy.service.js';
import { hashToken } from '../src/auth/auth-tokens.js';
import { AuthController } from '../src/auth/auth.controller.js';
import { AuthGuard } from '../src/auth/auth.guard.js';
import { EditingPolicyService } from '../src/auth/editing-policy.service.js';
import { FeaturesService } from '../src/auth/features.service.js';
import { PlatformAccessPolicyService } from '../src/auth/platform-access-policy.service.js';
import { SessionsService } from '../src/auth/sessions.service.js';
import { LdapService } from '../src/auth/sso/ldap.service.js';
import { OidcService } from '../src/auth/sso/oidc.service.js';
import { SamlService } from '../src/auth/sso/saml.service.js';
import { SsoController, SsoProvidersController } from '../src/auth/sso/sso.controller.js';
import { SsoFlowService } from '../src/auth/sso/sso-flow.service.js';
import { RoleSyncService } from '../src/auth/sso/role-sync.service.js';
import { SsoLoginService } from '../src/auth/sso/sso-login.service.js';
import { TokenAuthService } from '../src/auth/token-auth.service.js';
import { UrlTicketsService } from '../src/auth/url-tickets.service.js';
import { ApiExceptionFilter } from '../src/common/api-exception.filter.js';
import { MailProducer } from '../src/mail/mail.producer.js';
import { NoteSettingsService } from '../src/notes/note-settings.service.js';
import { AccessCacheService } from '../src/permissions/access-cache.service.js';
import { AccessPolicyRegistry } from '../src/permissions/access-policy.js';
import { AclEventsService } from '../src/permissions/acl-events.service.js';
import { PermissionService } from '../src/permissions/permission.service.js';
import { createPrismaService, PrismaService } from '../src/prisma/prisma.service.js';
import { PublicRateLimiter } from '../src/public/public-rate-limit.js';
import { InvitationsController } from '../src/workspaces/invitations.controller.js';
import { InvitationsService } from '../src/workspaces/invitations.service.js';
import { platformPolicy } from './auth-policy-fakes.js';

// Real HTTP guards, sessions, ACLs and concurrent PostgreSQL transactions.
// Only the queue, events, rate limiter and installation settings are local.
const db = createPrismaService();
const workspaceId = randomUUID();
const other = randomUUID();
const workspaceIds = [workspaceId, other];
const suffix = '@' + workspaceId + '.test';
const adminPath = '/v1/workspaces/' + workspaceId + '/invitations';
const links = new Map<string, string>();
const changed = vi.fn();
const record = vi.fn();
const config = new ConfigService({
  AUTH_MODE: 'api-key', AUTH_INVITE_TTL_HOURS: 1, AUTH_VERIFY_TTL_HOURS: 1, AUTH_SESSION_TTL_HOURS: 12,
  AUTH_SSO_ENABLED: true, AUTH_PASSWORD_LOGIN_ENABLED: true, WEB_BASE_URL: 'http://localhost',
});

async function start() {
  const mod = await Test.createTestingModule({
    controllers: [InvitationsController, AuthFlowController, AuthController, SsoProvidersController, SsoController],
    providers: [
      InvitationsService, AuthFlowService, TokenAuthService, SessionsService, AuthPolicyService,
      AccessService, PermissionService, AccessCacheService, RoleSyncService, SsoLoginService, SsoFlowService,
      { provide: ConfigService, useValue: config },
      { provide: PrismaService, useValue: db },
      { provide: MailProducer, useValue: { enqueue: async ({ token }: { token: string }) => links.set(hashToken(token), token) } },
      { provide: AuditService, useValue: { record } },
      { provide: NoteSettingsService, useValue: { availableFor: async () => false } },
      { provide: AclEventsService, useValue: { permissionsChanged: changed } },
      { provide: PlatformAccessPolicyService, useValue: platformPolicy({
        registration: 'invitation-only', requireVerifiedEmail: true, defaultMembership: { workspaceId: other, role: 'admin' },
      }) },
      { provide: PublicRateLimiter, useValue: { hit: async () => true } },
      ...[AccessPolicyRegistry, UrlTicketsService, EditingPolicyService, FeaturesService, LdapService, OidcService, SamlService].map(provide => ({ provide, useValue: {} })),
      { provide: APP_GUARD, useClass: AuthGuard },
      { provide: APP_GUARD, useClass: AclGuard },
    ],
  }).compile();
  const app = mod.createNestApplication({ logger: false });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.init();
  return { app, http: request(app.getHttpServer()), sessions: mod.get(SessionsService) };
}

let server: Awaited<ReturnType<typeof start>>;
let admin: string;
let ownerId: string;
const accounts = () => ({ email: { endsWith: suffix } });
async function person() {
  const user = await db.user.create({ data: { displayName: 'Person', email: randomUUID() + suffix, emailVerifiedAt: new Date() } });
  return { ...user, auth: 'Bearer ' + (await server.sessions.create(user.id)).token };
}
async function invite(email: string, role = 'viewer', destination = {}) {
  const res = await server.http.post(adminPath).set('Authorization', admin).send({ email, role, ...destination }).expect(201);
  const row = await db.workspaceInvitation.findFirstOrThrow({ where: { workspaceId, email, revokedAt: null, acceptedAt: null, expiresAt: { gt: new Date() } } });
  const token = links.get(row.tokenHash)!;
  expect(token).toMatch(/^ki_/);
  expect(res.text).not.toContain(token);
  return { token, id: res.body.invitations.find((i: { email: string }) => i.email === email).id as string };
}
const post = (auth: string, token: string, action = 'accept') =>
  server.http.post('/v1/invitations/' + action).set('Authorization', auth).send({ token });
const entryFor = (token: string) => server.http.post('/v1/invitations/entry').send({ token });
const grants = (userId: string) => db.workspaceMember.findMany({ where: { userId } });

async function withOpenRegistration(test: () => Promise<void>) {
  const platform = server.app.get(PlatformAccessPolicyService);
  const snapshot = await platform.read();
  const policy = { ...snapshot.policy, registration: 'open' as const };
  const read = vi.spyOn(platform, 'read').mockResolvedValue({ ...snapshot, policy });
  const write = vi.spyOn(platform, 'readForWrite').mockResolvedValue(policy);
  try {
    await test();
  } finally {
    read.mockRestore();
    write.mockRestore();
  }
}

beforeAll(async () => {
  server = await start();
  await db.workspace.createMany({ data: workspaceIds.map(id => ({ id, name: 'Invitations ' + id })) });
  const owner = await person();
  admin = owner.auth;
  ownerId = owner.id;
  await db.workspaceMember.create({ data: { workspaceId, userId: owner.id, role: 'admin' } });
});
afterAll(async () => {
  const where = { workspaceId: { in: workspaceIds } };
  await db.workspaceInvitation.deleteMany({ where });
  await db.workspaceMember.deleteMany({ where });
  await db.scimUser.deleteMany({ where });
  await db.document.deleteMany({ where });
  await db.project.deleteMany({ where });
  await db.workspaceSettings.deleteMany({ where });
  await db.ssoDomain.deleteMany({ where });
  await db.identityProvider.deleteMany({ where });
  await db.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
  await db.apiKey.deleteMany({ where: { user: accounts() } });
  await db.emailVerificationToken.deleteMany({ where: { user: accounts() } });
  await db.session.deleteMany({ where: { user: accounts() } });
  await db.user.deleteMany({ where: accounts() });
  await server.app.close();
  await db.$disconnect();
});

describe('workspace invitations (#2023)', () => {
  it('refuses unauthorized issue, wrong account, token, URL and body tampering before a single Viewer grant', async () => {
    const user = await person();
    await server.http.post(adminPath).set('Authorization', user.auth).send({ email: user.email, role: 'admin' }).expect(403);
    const { token } = await invite(user.email);
    await server.http.post('/v1/invitations/review').send({ token }).expect(401);
    await post(admin, token).expect(403);
    const key = 'kn_' + randomUUID();
    await db.apiKey.create({ data: { userId: user.id, name: 'Write', prefix: key.slice(0, 11), keyHash: hashToken(key) } });
    await post('Bearer ' + key, token).expect(403);
    await post('Bearer ' + key, token, 'reauth').expect(403);
    await post(user.auth, 'ki_' + '0'.repeat(64)).expect(410);
    await post(user.auth, token, 'accept?role=admin').expect(400);
    await server.http.post('/v1/invitations/accept').set('Authorization', user.auth).send({ token, role: 'admin' }).expect(400);
    expect((await post(user.auth, token, 'review').expect(200)).body).toMatchObject({ accepted: false, role: 'viewer' });
    expect(await grants(user.id)).toEqual([]);
    const results = await Promise.all([post(user.auth, token), post(user.auth, token)]);
    for (const res of results) expect(res.body).toMatchObject({ accepted: true, role: 'viewer' });
    expect(await grants(user.id)).toMatchObject([{ workspaceId, role: 'viewer', source: 'manual', trustedOperator: false }]);
    await entryFor(token).expect(410);
    expect(changed).toHaveBeenCalledExactlyOnceWith(workspaceId, [user.id]);
    expect(record).toHaveBeenCalledTimes(1);
    await db.workspaceMember.updateMany({ where: { userId: user.id }, data: { role: 'editor' } });
    await post(user.auth, token).expect(410);
    expect(await grants(user.id)).toMatchObject([{ role: 'editor' }]);
    await db.workspaceMember.deleteMany({ where: { userId: user.id } });
    await post(user.auth, token).expect(410);
    expect(await grants(user.id)).toEqual([]);
  });

  it('registers only the mailed identity under closed registration and grants Admin only after consent', async () => {
    const email = randomUUID() + suffix;
    const { token } = await invite(email, 'admin');
    const signup = (address: string) => server.http.post('/v1/invitations/signup').send({ email: address, password: 'test password', displayName: 'Admin', token });
    await signup('wrong' + suffix).expect(403);
    const res = await signup(email).expect(201);
    expect(res.body.me).toMatchObject({ emailVerified: true, isAdmin: false, memberships: [] });
    await signup(email).expect(403);
    const headers = { Cookie: res.headers['set-cookie'][0].split(';')[0], 'X-Requested-With': 'test' };
    await server.http.post('/v1/invitations/accept').set(headers).send({ token }).expect(200);
    expect(await grants(res.body.me.userId)).toMatchObject([{ workspaceId, role: 'admin', trustedOperator: false }]);
  });

  it('grants only the invited Viewer role while a separate direct signup receives workspace Admin (#2024)', () =>
    withOpenRegistration(async () => {
      const password = 'test password';
      const login = (email: string) => server.http.post('/v1/auth/login').send({ email, password }).expect(200);
      const email = randomUUID() + suffix;
      const { token } = await invite(email, 'viewer');
      const invited = await server.http.post('/v1/invitations/signup').send({ email, password, displayName: 'Invited', token }).expect(201);
      expect(invited.body.me).toMatchObject({ emailVerified: true, isAdmin: false, memberships: [] });
      expect((await login(email)).body.me.memberships).toEqual([]);
      const headers = { Cookie: invited.headers['set-cookie'][0].split(';')[0], 'X-Requested-With': 'test' };
      await server.http.post('/v1/invitations/accept').set(headers).send({ token }).expect(200);
      const viewer = [{ workspaceId, role: 'viewer', trustedOperator: false }];
      expect((await login(email)).body.me).toMatchObject({ isAdmin: false, memberships: viewer });
      expect(await grants(invited.body.me.userId)).toMatchObject(viewer);

      const direct = randomUUID() + suffix;
      const signup = await server.http.post('/v1/auth/signup').send({ email: direct, password, displayName: 'Direct' }).expect(201);
      expect(signup.body.me).toMatchObject({ emailVerified: false, memberships: [] });
      const userId = signup.body.me.userId;
      expect(await grants(userId)).toEqual([]);
      const proof = await db.emailVerificationToken.findFirstOrThrow({ where: { userId } });
      await server.http.post('/v1/auth/verify-email').send({ token: links.get(proof.tokenHash) }).expect(200);
      const signedIn = await login(direct);
      const localAdmin = [{ workspaceId: other, role: 'admin', trustedOperator: false }];
      expect(signedIn.body.me).toMatchObject({ emailVerified: true, isAdmin: false, memberships: localAdmin });
      expect(await grants(userId)).toMatchObject(localAdmin);
      const cookie = signedIn.headers['set-cookie'][0].split(';')[0];
      await server.http.get('/v1/workspaces/' + other + '/invitations').set('Cookie', cookie).expect(200);
      await server.http.get('/v1/admin/audit-logs').set('Cookie', cookie).expect(403);
    }));

  it('isolates tenants, revokes replaced links and rechecks expired links, lost authority and managed grants', async () => {
    const user = await person();
    const previous = await invite(user.email, 'admin');
    const next = await invite(user.email);
    await post(user.auth, previous.token).expect(410);
    await entryFor(previous.token).expect(410);
    await post(user.auth, previous.token, 'reauth').expect(410);
    await server.http.delete(adminPath + '/' + next.id).set('Authorization', admin).expect(200);
    await post(user.auth, next.token).expect(410);
    await post(user.auth, next.token, 'reauth').expect(410);
    const expired = await invite(user.email);
    await db.workspaceInvitation.update({ where: { id: expired.id }, data: { expiresAt: new Date(0) } });
    await post(user.auth, expired.token).expect(410);
    await entryFor(expired.token).expect(410);
    const { token } = await invite(user.email, 'admin');
    await db.user.update({ where: { id: ownerId }, data: { disabledAt: new Date() } });
    try {
      await post(user.auth, token).expect(410);
      await entryFor(token).expect(410);
    } finally {
      await db.user.update({ where: { id: ownerId }, data: { disabledAt: null } });
    }
    expect(await grants(user.id)).toEqual([]);
    await db.workspaceMember.create({ data: { workspaceId, userId: user.id, source: 'scim', role: 'viewer' } });
    await post(user.auth, token).expect(410);
    expect(await grants(user.id)).toMatchObject([{ source: 'scim', role: 'viewer' }]);
  });

  it('rechecks page and project visibility on acceptance, including after a successful replay', async () => {
    const user = await person();
    const foreign = await db.project.create({ data: { workspaceId: other, name: 'Other tenant' } });
    await server.http.post(adminPath).set('Authorization', admin).send({ email: user.email, role: 'admin', projectId: foreign.id }).expect(400);
    const project = await db.project.create({ data: { workspaceId, name: 'Manual' } });
    const page = await db.document.create({ data: { workspaceId, projectId: project.id, title: 'Private title' } });
    const { token } = await invite(user.email, 'viewer', { documentId: page.id });
    expect((await post(user.auth, token, 'review')).body.destination).toMatchObject({ title: page.title, documentSlug: page.urlSlug });
    await db.document.update({ where: { id: page.id }, data: { restricted: true, restrictedBy: [page.id] } });
    const accepted = await post(user.auth, token).expect(200);
    expect(accepted.body).toMatchObject({ destination: null, destinationUnavailable: true, accepted: true });
    expect(accepted.text).not.toContain(page.title);
    const reviewer = await person();
    const projectLink = await invite(reviewer.email, 'editor', { projectId: project.id });
    expect((await post(reviewer.auth, projectLink.token)).body.destination).toMatchObject({ projectSlug: project.slug, documentSlug: null });
    await db.project.update({ where: { id: project.id }, data: { restricted: true } });
    expect((await post(reviewer.auth, projectLink.token)).body.destination).toBeNull();
  });

  it('refuses disabled, unverified, reassigned and deprovisioned recipients without spending the link', async () => {
    const user = await person();
    const { token, id } = await invite(user.email);
    const where = { id: user.id };
    await db.user.update({ where, data: { emailVerifiedAt: null } });
    await post(user.auth, token).expect(403);
    await db.user.update({ where, data: { emailVerifiedAt: new Date(), disabledAt: new Date() } });
    await post(user.auth, token).expect(401);
    await db.user.update({ where, data: { disabledAt: null, email: randomUUID() + suffix } });
    await post(user.auth, token).expect(403);
    await db.user.update({ where, data: { email: user.email } });
    await db.scimUser.create({ data: { workspaceId, userId: user.id, active: false } });
    await post(user.auth, token).expect(410);
    expect(await grants(user.id)).toEqual([]);
    expect((await db.workspaceInvitation.findUniqueOrThrow({ where: { id } })).acceptedAt).toBeNull();
  });

  it('serializes a revoke against an acceptance', async () => {
    const user = await person();
    const { token, id } = await invite(user.email);
    const [accept, revoke] = await Promise.all([post(user.auth, token), server.http.delete(adminPath + '/' + id).set('Authorization', admin)]);
    expect([accept.status, revoke.status].sort()).toEqual([200, 410]);
    expect(await grants(user.id)).toHaveLength(accept.status === 200 ? 1 : 0);
  });

  it('changes pending default enrollment only for a signed-in invitee presenting the link', () =>
    withOpenRegistration(async () => {
      for (const present of [false, true]) {
        const user = await person();
        await db.user.update({ where: { id: user.id }, data: { emailVerifiedAt: null } });
        const proof = randomUUID();
        await db.emailVerificationToken.create({ data: {
          userId: user.id, email: user.email, pendingWorkspaceId: other, pendingRole: 'admin',
          tokenHash: hashToken(proof), expiresAt: new Date(Date.now() + 60_000),
        } });
        const { token } = await invite(user.email);
        await post(admin, token, 'prepare-verification').expect(403);
        if (present) {
          await post(user.auth, token, 'prepare-verification').expect(204);
          await post(user.auth, token, 'prepare-verification').expect(204);
          await post(user.auth, token, 'review').expect(403);
          await post(user.auth, token).expect(403);
          expect(await grants(user.id)).toEqual([]);
        }
        await server.app.get(AuthFlowService).verifyEmail(proof);
        if (!present) {
          expect(await grants(user.id)).toMatchObject([{ workspaceId: other, role: 'admin' }]);
          continue;
        }
        expect(await grants(user.id)).toEqual([]);
        await post(user.auth, token).expect(200);
        expect(await grants(user.id)).toMatchObject([{ workspaceId, role: 'viewer' }]);
      }
    }));

  it('replaces pending invitations under one lock regardless of workspace UUID case', async () => {
    const email = randomUUID() + suffix;
    const send = (id: string) => server.http.post('/v1/workspaces/' + id + '/invitations')
      .set('Authorization', admin).send({ email, role: 'viewer' }).expect(201);
    await Promise.all([send(workspaceId), send(workspaceId.toUpperCase())]);
    expect(await db.workspaceInvitation.count({ where: { email } })).toBe(2);
    expect(await db.workspaceInvitation.count({ where: { email, revokedAt: null } })).toBe(1);
  });

  it('defers a new JIT fallback until the invitee can confirm the fixed Admin grant', async () => {
    const email = randomUUID() + suffix;
    const { token } = await invite(email, 'admin');
    const provider = await db.identityProvider.create({ data: {
      workspaceId, name: 'Directory', kind: 'oidc', enabled: true, platformWide: true,
      jitEnabled: true, defaultRole: 'viewer', allowedDomains: [suffix.slice(1)],
    } });
    const login = () => db.withTransaction(() => server.app.get(SsoLoginService).resolve(provider, {
      subject: email, email, emailVerified: true, displayName: null, groups: [], notes: [], idpSessionId: null, hostedDomain: null,
    }));
    const result = await login();
    if (!result.ok) throw new Error(result.reason);
    const userId = result.user.id;
    expect(await grants(userId)).toEqual([]);
    const auth = 'Bearer ' + (await server.sessions.create(userId, { authMethod: 'oidc', providerId: provider.id })).token;
    await post(auth, token, 'review').expect(200);
    expect(await grants(userId)).toEqual([]);
    await post(auth, token).expect(200);
    await login();
    expect(await grants(userId)).toMatchObject([{ workspaceId, role: 'admin', source: 'manual' }]);
  });

  it('refreshes password options after a lost acceptance reply and a session age challenge', async () => {
    const user = await person();
    const { token } = await invite(user.email);
    await post(user.auth, token).expect(200);
    await db.session.updateMany({ where: { userId: user.id }, data: { createdAt: new Date(Date.now() - 7_200_000) } });
    await db.workspaceSettings.create({ data: { workspaceId, sessionMaxAgeHours: 1 } });
    try {
      const challenge = await post(user.auth, token, 'review').expect(403);
      expect(challenge.body.details.reason).toBe('reauthRequired');
      await entryFor(token).expect(410);
      const options = await post(user.auth, token, 'reauth').expect(200);
      expect(options.body).toMatchObject({ signupAllowed: false, ssoRequired: false });
      expect(options.body).not.toHaveProperty('role');
      expect(options.body).not.toHaveProperty('destination');
      const fresh = 'Bearer ' + (await server.sessions.create(user.id)).token;
      expect((await post(fresh, token, 'review').expect(200)).body.accepted).toBe(true);
      expect(await grants(user.id)).toMatchObject([{ workspaceId, role: 'viewer' }]);
    } finally {
      await db.workspaceSettings.delete({ where: { workspaceId } });
    }
  });

  it('rejects stale password and foreign-provider sessions after enforcement changes', async () => {
    const user = await person();
    const { token } = await invite(user.email, 'admin');
    await post(user.auth, token, 'review').expect(200);
    const email = randomUUID() + suffix;
    const signupInvite = await invite(email);
    const provider = await db.identityProvider.create({ data: { workspaceId, name: 'Company', kind: 'oidc', enabled: true } });
    await db.workspaceSettings.create({ data: { workspaceId, ssoEnforced: true } });
    await post(user.auth, token).expect(403);
    const entry = await entryFor(signupInvite.token).expect(200);
    // Other suites can add or remove platform-wide providers between
    // requests. Verify the public fields and this workspace's own provider.
    const expectedOptions = {
      workspaceId, ssoRequired: true, signupAllowed: false, ssoEnabled: true,
      providers: expect.arrayContaining([{ id: provider.id, name: 'Company', kind: 'oidc', preset: 'generic' }]),
    };
    expect(entry.body).toEqual(expectedOptions);
    await server.http.post('/v1/invitations/signup').send({
      token: signupInvite.token, email, password: 'test password', displayName: 'Person',
    }).expect(410);
    expect(await db.user.findUnique({ where: { email } })).toBeNull();
    const signIn = async (providerId: string) => 'Bearer ' + (await server.sessions.create(user.id, { authMethod: 'oidc', providerId })).token;
    await post(await signIn(randomUUID()), token).expect(403);
    expect(await grants(user.id)).toEqual([]);
    const fresh = await signIn(provider.id);
    await post(fresh, token).expect(200);
    expect(await grants(user.id)).toMatchObject([{ workspaceId, role: 'admin' }]);
    await entryFor(token).expect(410);
    await post(user.auth, token, 'entry').expect(410);
    await server.http.post('/v1/invitations/reauth').send({ token }).expect(401);
    const wrong = await post(admin, token, 'reauth').expect(403);
    expect(wrong.text).not.toContain(provider.id);
    expect(wrong.text).not.toContain(workspaceId);
    expect((await post(user.auth, token, 'review').expect(403)).body.details.reason).toBe('ssoRequired');
    const retry = await post(user.auth, token, 'reauth').expect(200);
    expect(retry.body).toEqual(expectedOptions);
    expect((await post(fresh, token, 'review').expect(200)).body.accepted).toBe(true);

    const revoked = await server.sessions.create(user.id);
    await server.sessions.revoke(revoked.session.id);
    await post('Bearer ' + revoked.token, token, 'reauth').expect(401);
    const where = { workspaceId, userId: user.id };
    await db.scimUser.create({ data: { ...where, active: false } });
    const inactive = await post(user.auth, token, 'reauth').expect(410);
    expect(inactive.text).not.toContain(provider.id);
    await db.scimUser.deleteMany({ where });
    const blocked = async () => {
      for (const action of ['review', 'reauth', 'accept']) {
        const replay = await post(user.auth, token, action).expect(410);
        expect(replay.text).not.toContain(provider.id);
        expect(replay.body.details.reason).toBe('membershipChanged');
      }
    };
    await db.workspaceMember.updateMany({ where, data: { role: 'editor' } });
    await blocked();
    await db.workspaceMember.deleteMany({ where });
    await blocked();
    await db.workspaceMember.create({ data: { ...where, role: 'admin' } });
    await blocked();
  });
});

describe('private workspace login buttons (#2022)', () => {
  const path = '/v1/auth/sso/providers';
  const probe = async (id: string, headers: Record<string, string> = {}) =>
    (await server.http.get(path).query({ workspaceId: id }).set(headers).expect(200)).body;
  const button = (name: string, options = {}) => db.identityProvider.create({
    data: { workspaceId: other, name, kind: 'oidc', enabled: true, ...options },
    select: { id: true, name: true, kind: true, preset: true },
  });

  it('returns the public response for private and missing IDs unless the session has an explicit live membership', async () => {
    const own = await button('Private');
    const wide = await button('Platform', { workspaceId, platformWide: true });
    await button('Hidden', { showOnLogin: false });
    await button('Disabled', { enabled: false });
    await button('LDAP off', { kind: 'ldap' });
    const missing = randomUUID();
    const baseline = await probe(missing);
    expect(baseline.providers).toContainEqual(wide);
    expect(baseline.providers).not.toContainEqual(own);
    const outsider = await person();
    const member = await person();
    const header = { Authorization: member.auth };
    const cookie = { Cookie: 'kn_token=' + member.auth.slice(7) };
    const publicOnly = async (headers: Record<string, string>) => {
      expect(await probe(other, headers)).toEqual(baseline);
      expect(await probe(missing, headers)).toEqual(baseline);
    };
    await publicOnly({});
    await publicOnly({ Authorization: 'Bearer ks_forged' });
    await publicOnly({ Cookie: 'kn_token=%zz' });
    await publicOnly({ Authorization: outsider.auth });
    await db.user.update({ where: { id: outsider.id }, data: { isAdmin: true } });
    await publicOnly({ Authorization: outsider.auth });

    await db.workspaceMember.create({ data: { workspaceId: other, userId: member.id } });
    const scoped = await probe(other, cookie);
    expect(scoped.providers).toContainEqual(own);
    expect(scoped.providers.filter((p: { id: string }) => p.id !== own.id)).toEqual(baseline.providers);
    expect(await probe(other.toUpperCase(), header)).toEqual(scoped);
    expect(await probe(missing, header)).toEqual(baseline);
    expect((await server.http.get(path).query({ workspaceId: other, token: member.auth.slice(7) }).expect(200)).body).toEqual(baseline);
    const key = 'kn_' + randomUUID();
    await db.apiKey.create({ data: { userId: member.id, name: 'Member key', prefix: key.slice(0, 11), keyHash: hashToken(key) } });
    await publicOnly({ ...cookie, Authorization: 'Bearer ' + key });
    const expired = await server.sessions.create(member.id, { ttlHours: -1 });
    await publicOnly({ Authorization: 'Bearer ' + expired.token });
    const revoked = await server.sessions.create(member.id);
    await server.sessions.revoke(revoked.session.id);
    await publicOnly({ Cookie: 'kn_token=' + revoked.token });
    await db.user.update({ where: { id: member.id }, data: { disabledAt: new Date() } });
    await publicOnly(header);
    await db.user.update({ where: { id: member.id }, data: { disabledAt: null, emailVerifiedAt: null } });
    await publicOnly(header);
    await db.user.update({ where: { id: member.id }, data: { emailVerifiedAt: new Date() } });
    await db.workspace.update({ where: { id: other }, data: { deletedAt: new Date() } });
    try {
      await publicOnly(cookie);
    } finally {
      await db.workspace.update({ where: { id: other }, data: { deletedAt: null } });
    }
    await db.workspaceMember.deleteMany({ where: { workspaceId: other, userId: member.id } });
    await publicOnly(cookie);
  });

  it('uses the verified domain pin unless the invited workspace enforces its own providers', async () => {
    const domain = randomUUID() + '.test';
    const email = 'invite@' + domain;
    const pinned = await button('Domain');
    const unrelated = await button('Other domain');
    const local = await button('Invited tenant', { workspaceId });
    const wide = await button('Everywhere', { platformWide: true });
    await db.workspaceSettings.upsert({
      where: { workspaceId }, create: { workspaceId, ssoEnforced: false }, update: { ssoEnforced: false },
    });
    const { token } = await invite(email);
    const optional = await entryFor(token).expect(200);
    expect(optional.body).toMatchObject({ workspaceId, ssoRequired: false, ssoEnabled: true });
    expect(optional.body.providers).toEqual(expect.arrayContaining([local, wide]));
    expect(optional.body.providers).not.toContainEqual(pinned);
    await db.ssoDomain.create({ data: {
      workspaceId: other, domain, verificationToken: randomUUID(), verifiedAt: new Date(), enforced: true, providerId: pinned.id,
    } });
    const entry = await entryFor(token).expect(200);
    expect(entry.body).toMatchObject({ workspaceId: other, ssoRequired: true, ssoEnabled: true, signupAllowed: false });
    expect(entry.body.providers).toEqual(expect.arrayContaining([pinned, wide]));
    expect(entry.body.providers).not.toContainEqual(unrelated);
    expect(entry.body.providers).not.toContainEqual(local);
    await db.identityProvider.update({ where: { id: pinned.id }, data: { showOnLogin: false } });
    expect((await entryFor(token).expect(200)).body.providers).not.toContainEqual(pinned);
    const domainLogin = await server.http.post('/v1/auth/sso/discover').send({ email }).expect(200);
    expect(domainLogin.body.providers).toEqual([pinned]);
    await db.identityProvider.update({ where: { id: pinned.id }, data: { showOnLogin: true } });
    await db.workspaceSettings.update({ where: { workspaceId }, data: { ssoEnforced: true } });
    const enforced = await entryFor(token).expect(200);
    expect(enforced.body).toMatchObject({ workspaceId, ssoRequired: true });
    expect(enforced.body.providers).toEqual(expect.arrayContaining([local, wide]));
    expect(enforced.body.providers).not.toContainEqual(pinned);
    await server.http.post('/v1/invitations/entry').send({ token, workspaceId: other }).expect(400);
    config.set('AUTH_SSO_ENABLED', false);
    try {
      expect((await entryFor(token).expect(200)).body).toMatchObject({ ssoEnabled: false, providers: [] });
    } finally {
      config.set('AUTH_SSO_ENABLED', true);
    }
  });
});
