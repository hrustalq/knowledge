import { randomUUID } from 'node:crypto';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CAPABILITY_IDS } from '@knowledge/contracts';
import { AccessService } from '../src/auth/access.service.js';
import { AclGuard } from '../src/auth/acl.guard.js';
import { AnswerConsentService } from '../src/auth/answer-consent.service.js';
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

  async function replace(path: string, session: { Authorization: string }, body: object) {
    const current = await http().get(path).set(session).expect(200);
    return http().put(path).set(session).set('If-Match', current.headers.etag).send(body).expect(200);
  }

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      controllers: [PersonalizationController, ProfilesController, UsersController, WorkspacesController, AuthController],
      providers: [
        { provide: PrismaService, useValue: db },
        { provide: ConfigService, useValue: new ConfigService({
          AUTH_MODE: 'api-key', AUTH_SESSION_TTL_HOURS: 24, ACCESS_CACHE_TTL_MS: 60_000,
        }) },
        { provide: PlatformAccessPolicyService, useValue: platformPolicy({ requireVerifiedEmail: true }) },
        AnswerConsentService, PersonalizationService, TokenAuthService, SessionsService, AuthPolicyService, AccessService, PermissionService, AccessCacheService,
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
    const leftoverDecisions = await db.answerConsent.count({ where });
    await db.workspaceMember.deleteMany({ where });
    await db.session.deleteMany({ where });
    await db.apiKey.deleteMany({ where });
    await db.project.deleteMany({ where: { workspaceId: two } });
    await db.workspaceSettings.deleteMany({ where: { workspaceId: { in: [one, two] } } });
    await db.workspace.deleteMany({ where: { id: { in: [one, two] } } });
    await db.user.deleteMany({ where: { id: { in: people } } });
    await app?.close();
    expect(leftoverDecisions).toBe(0);
  });

  it('allows a verified person with no memberships to edit only the personal scope', async () => {
    await http().get(profile).set(as(waiting)).expect(200, { scope: 'person', profile: {} });
    await http().put(profile).set(as(waiting)).send({ goals: ['research'] }).expect(200);
    await http().get(profile).set(as(waiting)).expect(200, { scope: 'person', profile: { goals: ['research'] } });
    const path = profile + '/answers';
    const { body } = await http().get(path).set(as(waiting)).expect(200);
    const consent = { revision: body.revision, key: 'goals', providerAllowed: true };
    await http().put(path + '/consent').set(as(waiting)).send({ ...consent, audience: 'workspace', targetWorkspaceId: one }).expect(403);
    await http().put(path + '/consent').set(as(waiting)).send({ ...consent, audience: 'personal' }).expect(200);
    await http().post(path + '/reuse').set(as(waiting)).send({ destination: 'provider' })
      .expect(200, { scope: 'person', destination: 'provider', answers: [{ key: 'goals', value: ['research'] }] });
    await http().post(path + '/reuse').set(as(waiting)).send({ destination: 'platform' })
      .expect(200, { scope: 'person', destination: 'platform', answers: [] });
    await http().get(local(one)).set(as(waiting)).expect(403);
    await http().put(local(one)).set(as(waiting)).send(interests('later')).expect(403);
    await db.user.update({ where: { id: waiting }, data: { emailVerifiedAt: null } });
    await http().get(path).set(as(waiting)).expect(403);
    await http().post(path + '/reuse').set(as(waiting)).send({ destination: 'provider' }).expect(403);
    await http().get(profile).set(as(waiting)).expect(403);
    await http().put(profile).set(as(waiting)).send({}).expect(403);
  });

  it('allows only one initial writer and one replacement per revision in each scope', async () => {
    const second = { Authorization: 'Bearer ' + (await app.get(SessionsService).create(alice)).token };
    for (const path of [profile, local(one)]) {
      const empty = await http().get(path).set(as(alice)).expect(200);
      expect(empty.headers.etag).toMatch(/^"[^"]+"$/);
      const created = await Promise.all([
        http().put(path).set(as(alice)).send(interests('essential')),
        http().put(path).set(second).send(interests('later')),
      ]);
      expect(created.map(r => r.status).sort()).toEqual([200, 428]);
      const winner = created.find(r => r.status === 200)!;
      const current = await http().get(path).set(second).expect(200, winner.body);
      expect(current.headers.etag).toBe(winner.headers.etag);
      expect(current.headers.etag).not.toBe(empty.headers.etag);
      await http().put(path).set(second).set('If-Match', empty.headers.etag).send({}).expect(412);
      const edited = await Promise.all([
        http().put(path).set(as(alice)).set('If-Match', winner.headers.etag).send(interests('interested')),
        http().put(path).set(second).set('If-Match', winner.headers.etag).send({}),
      ]);
      expect(edited.map(r => r.status).sort()).toEqual([200, 412]);
      const saved = edited.find(r => r.status === 200)!;
      expect(saved.headers.etag).not.toBe(winner.headers.etag);
      await http().get(path).set(as(alice)).expect('ETag', saved.headers.etag).expect(200, saved.body);
    }
  });

  it('keeps large GET and PUT revision tags usable through a compressing proxy', async () => {
    const choices = { interests: CAPABILITY_IDS.map(capabilityId => ({ capabilityId, interest: 'later' })) };
    for (const path of [profile, local(one)]) {
      const saved = await replace(path, as(alice), choices);
      expect(saved.text.length).toBeGreaterThan(512);
      expect(saved.headers['cache-control']).toBe('no-store, no-transform');
      const current = await http().get(path).set(as(alice)).set('Accept-Encoding', 'gzip')
        .expect('Cache-Control', 'no-store, no-transform').expect('ETag', saved.headers.etag).expect(200, saved.body);
      await http().put(path).set(as(alice)).set('If-Match', current.headers.etag).send({}).expect(200);
    }
  });

  it('requires a JSON body to replace answers and accepts an explicit empty object to reset', async () => {
    for (const url of [profile, local(one)]) {
      const saved = await replace(url, as(alice), interests('later'));
      await http().put(url).set(as(alice)).set('If-Match', saved.headers.etag).type('json').send('').expect(400);
      await http().put(url).set(as(alice)).set('If-Match', saved.headers.etag).type('json').send('\uFEFF').expect(400);
      await http().put(url).set(as(alice)).set('If-Match', saved.headers.etag).type('form').send(' ').expect(400);
      await http().get(url).set(as(alice)).expect(200, saved.body);
      await http().put(url).set(as(alice)).set('If-Match', saved.headers.etag).send({}).expect(200);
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
    await replace(profile, as(alice), initial);
    for (const id of [one, two]) {
      await replace(local(id), as(alice), interests('not-relevant'));
      await replace(local(id), as(bob), interests('later'));
    }
    await replace(local(one), as(alice), interests('interested'));
    await replace(profile, as(alice), edited);
    await replace(profile, as(bob), { responsibilities: 'B' });
    await http().get(profile).set(as(alice)).expect('Cache-Control', 'no-store, no-transform').expect(200, { scope: 'person', profile: edited });
    await http().get(profile).query({ userId: alice }).set(as(bob)).expect(200, { scope: 'person', profile: { responsibilities: 'B' } });
    await http().get(profile).query({ userId: alice }).set(as(admin)).expect(200, { scope: 'person', profile: {} });
    for (const workspaceId of [one, two]) {
      const scope = 'person-in-workspace';
      const path = local(workspaceId);
      await http().get(path).set(as(alice)).expect('Cache-Control', 'no-store, no-transform')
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

  describe('answer consent (#2030)', () => {
    const first = () => as(alice);
    let second: { Authorization: string };
    const key = 'interests.git-remote';
    const decline = { audience: 'personal', providerAllowed: false };
    const platform = { audience: 'platform', providerAllowed: false };
    const share = { audience: 'workspace', targetWorkspaceId: one, providerAllowed: false };
    const target = (targetWorkspaceId: string) => ({ destination: 'workspace', targetWorkspaceId });
    const inspect = (path: string) => http().get(path + '/answers').set(second).expect('Cache-Control', 'no-store').expect(200);
    const decide = (path: string, revision: string, decision: object, answer = key) =>
      http().put(path + '/answers/consent').set(first()).send({ revision, key: answer, ...decision });
    const reuse = (path: string, body: object) =>
      http().post(path + '/answers/reuse').set(second).send(body).expect('Cache-Control', 'no-store').expect(200);
    const erase = (path: string, revision: string) => http().delete(path + '/answers').set(second).send({ revision, key });

    beforeAll(async () => {
      second = { Authorization: 'Bearer ' + (await app.get(SessionsService).create(alice)).token };
    });

    it('checks the exact answer and destination on each read across two sessions', async () => {
      const project = await db.project.create({ data: { workspaceId: two, name: 'Shared' } });
      const membership = await db.workspaceMember.findMany({ where: { userId: alice }, orderBy: { workspaceId: 'asc' } });
      const secret = 'private-responsibilities';
      await replace(profile, first(), { responsibilities: secret, ...interests('later') });
      const initial = await inspect(profile);
      expect(initial.body.answers).toEqual([
        { key: 'responsibilities', value: secret, ...decline, decided: false },
        { key, value: 'later', ...decline, decided: false },
      ]);
      const declined = await decide(profile, initial.body.revision, decline).expect(200);
      expect((await inspect(profile)).body.answers[1]).toEqual({ key, value: 'later', ...decline, decided: true });
      expect((await reuse(profile, target(one))).body.answers).toEqual([]);
      const accepted = await decide(profile, declined.body.revision, share).expect(200);
      expect((await inspect(profile)).body).toEqual(accepted.body);
      expect((await reuse(profile, target(one))).body).toEqual({
        scope: 'person', ...target(one), answers: [{ key, value: 'later' }],
      });
      expect((await reuse(profile, target(two))).body.answers).toEqual([]);
      expect((await reuse(profile, { destination: 'provider' })).body.answers).toEqual([]);
      expect((await reuse(profile, { destination: 'platform' })).body.answers).toEqual([]);
      const withProvider = await decide(profile, accepted.body.revision, { ...platform, providerAllowed: true }).expect(200);
      for (const destination of ['platform', 'provider']) {
        expect((await reuse(profile, { destination })).body.answers).toEqual([{ key, value: 'later' }]);
      }
      expect((await reuse(profile, target(one))).body.answers).toEqual([]);
      for (const reader of [bob, admin]) {
        const other = await http().get(profile + '/answers').query({ userId: alice }).set(as(reader)).expect(200);
        expect(other.text).not.toContain(secret);
        await http().put(profile + '/answers/consent').set(as(reader))
          .send({ key, revision: withProvider.body.revision, ...share }).expect(409);
        await http().delete(profile + '/answers').set(as(reader)).send({ key, revision: withProvider.body.revision }).expect(409);
        const projection = await http().post(profile + '/answers/reuse').set(as(reader)).send({ destination: 'platform' }).expect(200);
        expect(projection.body.answers).toEqual([]);
        for (const path of ['/v1/profiles/' + alice + '?workspaceId=' + one, '/v1/workspaces/' + one + '/members']) {
          const publicView = await http().get(path).set(as(reader)).expect(200);
          expect(publicView.text).not.toMatch(/private-responsibilities|git-remote|providerAllowed/);
        }
      }
      const revoked = await decide(profile, withProvider.body.revision, decline).expect(200);
      expect((await inspect(profile)).body).toEqual(revoked.body);
      await decide(profile, withProvider.body.revision, share).expect(409);
      await erase(profile, accepted.body.revision).expect(409);
      for (const destination of ['platform', 'provider']) {
        expect((await reuse(profile, { destination })).body.answers).toEqual([]);
      }
      await erase(profile, revoked.body.revision).expect(200);
      await http().get(profile).set(first()).expect(200, { scope: 'person', profile: { responsibilities: secret } });
      expect(await db.answerConsent.count({ where: { userId: alice, answerKey: key } })).toBe(0);
      expect(await db.project.findUnique({ where: { id: project.id } })).toEqual(project);
      expect(await db.workspaceMember.findMany({ where: { userId: alice }, orderBy: { workspaceId: 'asc' } })).toEqual(membership);
    });

    it('keeps decisions on unedited answers only and refuses mixed workspaces', async () => {
      const path = local(one);
      const choices = { interests: [...interests('essential').interests, { capabilityId: 'api-testing', interest: 'later' }] };
      await replace(path, first(), choices);
      await replace(local(two), first(), choices);
      const { revision } = (await inspect(path)).body;
      await decide(path, revision, { ...share, targetWorkspaceId: two }).expect(400);
      await decide(local(two), revision, platform).expect(409);
      await http().post(path + '/answers/reuse').set(first()).send(target(two)).expect(400);
      const a = await decide(path, revision, { ...share, providerAllowed: true }).expect(200);
      const b = await decide(path, a.body.revision, share, 'interests.api-testing').expect(200);
      expect((await reuse(local(two), target(two))).body.answers).toEqual([]);
      expect((await reuse(path, target(one))).body.answers).toHaveLength(2);
      expect((await reuse(path, { destination: 'provider' })).body.answers).toEqual([{ key, value: 'essential' }]);
      await erase(path, b.body.revision).expect(200);
      expect((await reuse(path, { destination: 'provider' })).body.answers).toEqual([]);
      expect((await reuse(path, target(one))).body.answers).toEqual([{ key: 'interests.api-testing', value: 'later' }]);
      expect((await http().get(path).set(first()).expect(200)).body.overrides.interests).toEqual(choices.interests.slice(1));
      expect((await http().get(local(two)).set(first()).expect(200)).body.overrides).toEqual(choices);
    });

    it('blocks stale full saves after consent changes and erasure on another device in both scopes', async () => {
      for (const path of [profile, local(one)]) {
        const original = interests('essential');
        const saved = await replace(path, first(), original);
        const granted = await decide(path, (await inspect(path)).body.revision, platform).expect(200);
        await http().put(path).set(second).set('If-Match', saved.headers.etag).send({}).expect(412);
        expect((await inspect(path)).body).toEqual(granted.body);

        const draft = await http().get(path).set(first()).expect(200, saved.body);
        const tag = draft.headers.etag;
        expect(tag).toMatch(/^"[^"]+"$/);
        expect(tag).not.toBe(saved.headers.etag);
        for (const invalid of ['*', 'W/' + tag, tag.slice(1, -1), tag + ', ' + saved.headers.etag]) {
          await http().put(path).set(first()).set('If-Match', invalid).send({}).expect(412);
        }
        const erased = await erase(path, granted.body.revision).expect(200);
        expect(erased.body.answers).toEqual([]);
        await http().put(path).set(first()).send(original).expect(428);
        await http().put(path).set(first()).set('If-Match', tag).send(original).expect(412);
        expect((await inspect(path)).body).toEqual(erased.body);
        const current = await http().get(path).set(first()).expect(200);
        expect(current.headers.etag).not.toBe(tag);
        expect(current.body[path === profile ? 'profile' : 'overrides']).toEqual({});
        await http().put(path).set(first()).set('If-Match', current.headers.etag).send(original).expect(200, saved.body);
        expect((await inspect(path)).body.answers).toEqual([{ key, value: 'essential', ...decline, decided: false }]);
      }
    });

    it('invalidates even identical replacements, resets, old API writes and re-entry', async () => {
      for (const path of [profile, local(one)]) {
        const original = interests('essential');
        await replace(path, first(), original);
        await replace(path, as(bob), original);
        const bobProfile = await http().get(path + '/answers').set(as(bob)).expect(200);
        const bobBefore = await http().put(path + '/answers/consent').set(as(bob))
          .send({ ...share, revision: bobProfile.body.revision, key }).expect(200);
        for (const replacement of [original, interests('later'), {}]) {
          const initial = await inspect(path);
          const granted = await decide(path, initial.body.revision, { ...platform, providerAllowed: true }).expect(200);
          await replace(path, second, replacement);
          expect((await reuse(path, { destination: 'provider' })).body.answers).toEqual([]);
          await replace(path, second, original);
          await decide(path, granted.body.revision, share).expect(409);
          expect((await reuse(path, { destination: 'platform' })).body.answers).toEqual([]);
          expect((await inspect(path)).body.answers[0]).toMatchObject({ ...decline, decided: false });
        }
        const granted = await decide(path, (await inspect(path)).body.revision, platform).expect(200);
        const beforeLegacyWrite = await http().get(path).set(first()).expect(200);
        // The exact pre-#2030 columns, bypassing the new service.
        if (path === profile) {
          await db.$executeRaw`UPDATE personal_profiles SET answers = answers WHERE user_id = ${alice}::uuid`;
        } else {
          await db.$executeRaw`UPDATE workspace_personalizations SET overrides = overrides
            WHERE user_id = ${alice}::uuid AND workspace_id = ${one}::uuid`;
        }
        expect(await db.answerConsent.count({ where: { revision: granted.body.revision } })).toBe(0);
        await http().put(path).set(first()).set('If-Match', beforeLegacyWrite.headers.etag).send({}).expect(412);
        await decide(path, granted.body.revision, platform).expect(409);
        const optedIn = await decide(path, (await inspect(path)).body.revision, share).expect(200);
        await erase(path, optedIn.body.revision).expect(200);
        await replace(path, second, original);
        await decide(path, optedIn.body.revision, share).expect(409);
        expect((await reuse(path, target(one))).body.answers).toEqual([]);
        await http().get(path + '/answers').set(as(bob)).expect(200, bobBefore.body);
      }
    });

    it('rejects forged keys, owners, scopes, defaults and missing or ambiguous opt-ins', async () => {
      await replace(profile, first(), interests('essential'));
      const initial = await inspect(profile);
      const { revision } = initial.body;
      for (const decision of [
        {}, { audience: 'platform' }, { ...share, providerAllowed: 'false' }, { ...share, userId: bob },
        { ...platform, targetWorkspaceId: one }, { ...share, targetWorkspaceId: null }, { ...share, key: '__proto__' },
        { ...share, key: 'goals' }, { ...share, revision: null }, { ...share, workspaceId: two },
      ]) await decide(profile, revision, decision).expect(400);
      for (const invalid of [
        {}, { destination: 'workspace' }, { destination: 'personal' }, { ...target(one), userId: bob },
        { destination: 'provider', targetWorkspaceId: two }, { destination: 'provider', providerAllowed: true },
      ]) await http().post(profile + '/answers/reuse').set(second).send(invalid).expect(400);
      await http().delete(profile + '/answers').set(first()).send({ key, revision, userId: bob }).expect(400);
      expect((await inspect(profile)).body).toEqual(initial.body);
    });

    it('allows only one consent decision for the inspected revision', async () => {
      await replace(profile, first(), interests('later'));
      const { revision } = (await inspect(profile)).body;
      const results = await Promise.all([decide(profile, revision, share), decide(profile, revision, decline)]);
      expect(results.map(r => r.status).sort()).toEqual([200, 409]);
      expect((await inspect(profile)).body).toEqual(results.find(r => r.status === 200)?.body);
    });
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
        await http().get(url + '/answers').set('Authorization', 'Bearer ' + token).expect(403);
        await http().put(url + '/answers/consent').set('Authorization', 'Bearer ' + token).send({}).expect(403);
        await http().post(url + '/answers/reuse').set('Authorization', 'Bearer ' + token).send({ destination: 'provider' }).expect(403);
        await http().delete(url + '/answers').set('Authorization', 'Bearer ' + token).send({}).expect(403);
        await http().get(url).set('Authorization', 'Bearer ' + token).expect(403);
        await http().put(url).set('Authorization', 'Bearer ' + token).send({}).expect(403);
      }
    }
  });

  it('observes a stricter session age limit even when the old policy was cached', async () => {
    await http().get('/v1/workspaces/' + one + '/members').set(as(bob)).expect(200);
    await db.workspaceSettings.create({ data: { workspaceId: one, sessionMaxAgeHours: 1 } });
    await db.session.updateMany({ where: { userId: bob }, data: { createdAt: new Date(Date.now() - 7_200_000) } });
    await http().get(local(one) + '/answers').set(as(bob)).expect(403);
    await http().post(profile + '/answers/reuse').set(as(bob)).send({ destination: 'workspace', targetWorkspaceId: one }).expect(403);
    await http().get(local(one)).set(as(bob)).expect(403);
    await http().put(local(one)).set(as(bob)).send({}).expect(403);
    await http().get(local(two)).set(as(bob)).expect(200);
  });

  it('rechecks revoked access even with a warm member cache and refuses deleted workspaces', async () => {
    await http().get('/v1/workspaces/' + one + '/members').set(as(alice)).expect(200);
    await replace(profile, as(alice), interests('later'));
    const path = profile + '/answers';
    const target = { destination: 'workspace', targetWorkspaceId: one };
    const { body } = await http().get(path).set(as(alice)).expect(200);
    const decision = { key: 'interests.git-remote', revision: body.revision, providerAllowed: false, audience: 'workspace', targetWorkspaceId: one };
    const accepted = await http().put(path + '/consent').set(as(alice)).send(decision).expect(200);
    await http().post(path + '/reuse').set(as(alice)).send(target).expect(200);
    await db.workspaceMember.delete({ where: { workspaceId_userId: { workspaceId: one, userId: alice } } });
    await http().post(path + '/reuse').set(as(alice)).send(target).expect(403);
    await http().put(path + '/consent').set(as(alice)).send({ ...decision, revision: accepted.body.revision }).expect(403);
    await http().put(path + '/consent').set(as(alice)).send({
      key: decision.key, revision: accepted.body.revision, audience: 'personal', providerAllowed: false,
    }).expect(200);
    await http().get(local(one) + '/answers').set(as(alice)).expect(403);
    await http().post(local(one) + '/answers/reuse').set(as(alice)).send({ destination: 'provider' }).expect(403);
    await http().get(local(one)).set(as(alice)).expect(403);
    await http().put(local(one)).set(as(alice)).send({}).expect(403);
    await http().get(local(two)).set(as(alice)).expect(200);
    await db.workspace.update({ where: { id: two }, data: { deletedAt: new Date() } });
    await http().post(path + '/reuse').set(as(admin)).send({ ...target, targetWorkspaceId: two }).expect(404);
    await http().get(local(two) + '/answers').set(as(admin)).expect(404);
    await http().get(local(two)).set(as(admin)).expect(404);
    await http().put(local(two)).set(as(alice)).send({}).expect(404);
    await http().get(profile).set(as(alice)).expect(200);
  });
});
