import { randomUUID } from 'node:crypto';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AccessService } from '../src/auth/access.service.js';
import { AclGuard } from '../src/auth/acl.guard.js';
import { AuthPolicyService } from '../src/auth/auth-policy.service.js';
import { mintToken } from '../src/auth/auth-tokens.js';
import { AuthController } from '../src/auth/auth.controller.js';
import { AuthGuard } from '../src/auth/auth.guard.js';
import { PersonalizationController } from '../src/auth/personalization.controller.js';
import { PersonalizationService } from '../src/auth/personalization.service.js';
import { PlatformAccessPolicyService } from '../src/auth/platform-access-policy.service.js';
import { SessionsService } from '../src/auth/sessions.service.js';
import { TokenAuthService } from '../src/auth/token-auth.service.js';
import { HttpCacheInterceptor } from '../src/common/http-cache.js';
import { NoteSettingsService } from '../src/notes/note-settings.service.js';
import { AccessCacheService } from '../src/permissions/access-cache.service.js';
import { PermissionService } from '../src/permissions/permission.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { ProfilesController } from '../src/profiles/profiles.controller.js';
import { ProfilesService } from '../src/profiles/profiles.service.js';
import { UsersController } from '../src/users/users.controller.js';
import { UsersService } from '../src/users/users.service.js';
import { WorkspacesController } from '../src/workspaces/workspaces.controller.js';
import { WorkspacesService } from '../src/workspaces/workspaces.service.js';
import { platformPolicy } from './auth-policy-fakes.js';

// Only PostgreSQL. Exercise the real identity, policy, directory and private routes
// without booting queues, graph or object storage.
describe('private personalization over HTTP (#2029)', () => {
  const [alice, bob, admin, waiting] = Array.from({ length: 4 }, () => randomUUID());
  const [one, two] = [randomUUID(), randomUUID()];
  const people = [alice, bob, admin, waiting];
  const db = new PrismaService();
  const tokens = new Map<string, string>();
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  const as = (id: string) => ({ Authorization: 'Bearer ' + tokens.get(id) });
  const profile = '/v1/me/personalization';
  const local = (id: string) => profile + '/workspaces/' + id;
  const interests = (interest: string) => ({ interests: [{ capabilityId: 'git-remote', interest }] });

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      controllers: [PersonalizationController, ProfilesController, UsersController, WorkspacesController, AuthController],
      providers: [
        { provide: PrismaService, useValue: db },
        { provide: ConfigService, useValue: new ConfigService({
          AUTH_MODE: 'api-key', AUTH_SESSION_TTL_HOURS: 24, ACCESS_CACHE_TTL_MS: 60_000,
        }) },
        { provide: PlatformAccessPolicyService, useValue: platformPolicy({ requireVerifiedEmail: true }) },
        PersonalizationService, TokenAuthService, SessionsService, AuthPolicyService, AccessService, PermissionService, AccessCacheService,
        ProfilesService, UsersService, WorkspacesService, NoteSettingsService,
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: AclGuard },
        { provide: APP_INTERCEPTOR, useClass: HttpCacheInterceptor },
      ],
    }).useMocker(() => ({})).compile();
    app = mod.createNestApplication({ rawBody: true });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    for (const id of people) {
      await db.user.create({ data: { id, displayName: id, email: id + '@example.test', isAdmin: id === admin, emailVerifiedAt: new Date() } });
      tokens.set(id, (await app.get(SessionsService).create(id)).token);
    }
    for (const id of [one, two]) {
      await db.workspace.create({ data: { id, name: id } });
      await db.workspaceMember.createMany({ data: [
        { workspaceId: id, userId: alice, role: 'viewer' },
        { workspaceId: id, userId: bob, role: id === one ? 'viewer' : 'admin' },
      ] });
    }
  });

  afterAll(async () => {
    const where = { userId: { in: people } };
    await db.workspacePersonalization.deleteMany({ where });
    await db.personalProfile.deleteMany({ where });
    await db.workspaceMember.deleteMany({ where });
    await db.session.deleteMany({ where });
    await db.apiKey.deleteMany({ where });
    await db.project.deleteMany({ where: { workspaceId: two } });
    await db.workspaceSettings.deleteMany({ where: { workspaceId: { in: [one, two] } } });
    await db.workspace.deleteMany({ where: { id: { in: [one, two] } } });
    await db.user.deleteMany({ where: { id: { in: people } } });
    await app?.close();
  });

  it('allows a verified person with no memberships to edit only the personal scope', async () => {
    await http().get(profile).set(as(waiting)).expect(200, { scope: 'person', profile: {} });
    await http().put(profile).set(as(waiting)).send({ goals: ['research'] }).expect(200);
    await http().get(profile).set(as(waiting)).expect(200, { scope: 'person', profile: { goals: ['research'] } });
    await http().get(local(one)).set(as(waiting)).expect(403);
    await http().put(local(one)).set(as(waiting)).send(interests('later')).expect(403);
    await db.user.update({ where: { id: waiting }, data: { emailVerifiedAt: null } });
    await http().get(profile).set(as(waiting)).expect(403);
    await http().put(profile).set(as(waiting)).send({}).expect(403);
  });

  it('requires a JSON body to replace answers and accepts an explicit empty object to reset', async () => {
    for (const url of [profile, local(one)]) {
      const saved = await http().put(url).set(as(alice)).send(interests('later')).expect(200);
      await http().put(url).set(as(alice)).type('json').send('').expect(400);
      await http().put(url).set(as(alice)).type('json').send('\uFEFF').expect(400);
      await http().put(url).set(as(alice)).type('form').send(' ').expect(400);
      await http().get(url).set(as(alice)).expect(200, saved.body);
      await http().put(url).set(as(alice)).send({}).expect(200);
      const reset = await http().get(url).set(as(alice)).expect(200);
      expect(reset.body[url === profile ? 'profile' : 'overrides']).toEqual({});
    }
  });

  it('isolates people, workspaces and shared responses across edits', async () => {
    const shared = await db.workspaceSettings.create({ data: { workspaceId: two, disabledFeatures: ['git'] } });
    const project = await db.project.create({ data: { workspaceId: two, name: 'Team docs' } });
    const initial = {
      responsibilities: 'secret-platform-admin', preferredMethodology: 'discovery',
      goals: ['research', 'other'], ...interests('essential'),
    };
    const edited = { ...initial, experience: [{ domain: 'git', level: 'expert' }] };
    await http().put(profile).set(as(alice)).send(initial).expect(200);
    for (const id of [one, two]) {
      await http().put(local(id)).set(as(alice)).send(interests('not-relevant')).expect(200);
      await http().put(local(id)).set(as(bob)).send(interests('later')).expect(200);
    }
    await http().put(local(one)).set(as(alice)).send(interests('interested')).expect(200);
    await http().put(profile).set(as(alice)).send(edited).expect(200);
    await http().put(profile).set(as(bob)).send({ responsibilities: 'B' }).expect(200);
    await http().get(profile).set(as(alice)).expect('Cache-Control', 'no-store').expect(200, { scope: 'person', profile: edited });
    await http().get(profile).query({ userId: alice }).set(as(bob)).expect(200, { scope: 'person', profile: { responsibilities: 'B' } });
    await http().get(profile).query({ userId: alice }).set(as(admin)).expect(200, { scope: 'person', profile: {} });
    for (const workspaceId of [one, two]) {
      const scope = 'person-in-workspace';
      const path = local(workspaceId);
      await http().get(path).set(as(alice)).expect('Cache-Control', 'no-store')
        .expect(200, { scope, workspaceId, overrides: interests(workspaceId === one ? 'interested' : 'not-relevant') });
      await http().get(path).query({ userId: alice }).set(as(bob)).expect(200, { scope, workspaceId, overrides: interests('later') });
      await http().get(path).query({ userId: alice }).set(as(admin)).expect(200, { scope, workspaceId, overrides: {} });
      for (const reader of [bob, admin]) {
        for (const url of ['/v1/profiles/' + alice + '?workspaceId=' + workspaceId, '/v1/workspaces/' + workspaceId + '/members']) {
          const response = await http().get(url).set(as(reader)).expect(200);
          expect(response.text).toContain(alice);
          expect(response.text).not.toMatch(/secret-platform-admin|experience|git-remote/);
        }
      }
    }
    const users = await http().get('/v1/users').set(as(admin)).expect(200);
    expect(users.text).toContain(alice);
    expect(users.text).not.toMatch(/secret-platform-admin|experience|git-remote/);
    const me = await http().get('/v1/me').set(as(alice)).expect(200);
    expect(me.text).not.toMatch(/secret-platform-admin|experience|git-remote/);
    expect(me.body.isAdmin).toBe(false);
    expect(me.body.memberships).toHaveLength(2);
    for (const m of me.body.memberships) expect(m).toMatchObject({ role: 'viewer', trustedOperator: false, capabilities: [] });
    await http().get('/v1/users').set(as(alice)).expect(403);
    expect(await db.workspaceSettings.findUnique({ where: { workspaceId: two } })).toEqual(shared);
    expect(await db.project.findUnique({ where: { id: project.id } })).toEqual(project);
  });

  it('rejects injected identities and scope changes, including nested fields, and every key scope', async () => {
    for (const url of [profile, local(one)]) {
      await http().get(url).expect(401);
      await http().put(url).set(as(admin)).send({ userId: alice, ...interests('later') }).expect(400);
      await http().put(url).set(as(bob)).send({ workspaceId: two, role: 'admin' }).expect(400);
      await http().put(url).set(as(bob)).send({ interests: [{ ...interests('later').interests[0], grant: true }] }).expect(400);
      for (const scope of ['read', 'capture', 'write']) {
        const { token, tokenHash } = mintToken('kn_');
        await db.apiKey.create({ data: { userId: admin, name: scope, scope, keyHash: tokenHash, prefix: token.slice(0, 11) } });
        await http().get(url).set('Authorization', 'Bearer ' + token).expect(403);
        await http().put(url).set('Authorization', 'Bearer ' + token).send({}).expect(403);
      }
    }
  });

  it('observes a stricter session age limit even when the old policy was cached', async () => {
    await http().get('/v1/workspaces/' + one + '/members').set(as(bob)).expect(200);
    await db.workspaceSettings.create({ data: { workspaceId: one, sessionMaxAgeHours: 1 } });
    await db.session.updateMany({ where: { userId: bob }, data: { createdAt: new Date(Date.now() - 7_200_000) } });
    await http().get(local(one)).set(as(bob)).expect(403);
    await http().put(local(one)).set(as(bob)).send({}).expect(403);
    await http().get(local(two)).set(as(bob)).expect(200);
  });

  it('rechecks revoked access even with a warm member cache and refuses deleted workspaces', async () => {
    await http().get('/v1/workspaces/' + one + '/members').set(as(alice)).expect(200);
    await db.workspaceMember.delete({ where: { workspaceId_userId: { workspaceId: one, userId: alice } } });
    await http().get(local(one)).set(as(alice)).expect(403);
    await http().put(local(one)).set(as(alice)).send({}).expect(403);
    await http().get(local(two)).set(as(alice)).expect(200);
    await db.workspace.update({ where: { id: two }, data: { deletedAt: new Date() } });
    await http().get(local(two)).set(as(admin)).expect(404);
    await http().put(local(two)).set(as(alice)).send({}).expect(404);
    await http().get(profile).set(as(alice)).expect(200);
  });
});
