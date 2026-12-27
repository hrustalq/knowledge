import { randomUUID } from 'node:crypto';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_QUESTIONNAIRE_V1, evaluateQuestionnaire, QUESTIONNAIRE_STATES } from '@knowledge/contracts';
import { initialRecommendationRules } from '@knowledge/contracts/onboarding/recommendations';
import { AdminQuestionnaireController } from '../src/admin/admin-questionnaire.controller.js';
import { AdminQuestionnaireService } from '../src/admin/admin-questionnaire.service.js';
import { AccessService } from '../src/auth/access.service.js';
import { AclGuard } from '../src/auth/acl.guard.js';
import { AnswerConsentService } from '../src/auth/answer-consent.service.js';
import { AuditService } from '../src/auth/audit.service.js';
import { AuthPolicyService } from '../src/auth/auth-policy.service.js';
import { mintToken } from '../src/auth/auth-tokens.js';
import { AuthGuard } from '../src/auth/auth.guard.js';
import { FeaturesService } from '../src/auth/features.service.js';
import { PersonalizationController } from '../src/auth/personalization.controller.js';
import { PersonalizationService } from '../src/auth/personalization.service.js';
import { PlatformAccessPolicyService } from '../src/auth/platform-access-policy.service.js';
import { QuestionnaireAttemptController } from '../src/auth/questionnaire-attempt.controller.js';
import { QuestionnaireAttemptService } from '../src/auth/questionnaire-attempt.service.js';
import { QuestionnairePublications, readPublication } from '../src/auth/questionnaire-publication.js';
import { SessionsService } from '../src/auth/sessions.service.js';
import { TokenAuthService } from '../src/auth/token-auth.service.js';
import { ApiExceptionFilter } from '../src/common/api-exception.filter.js';
import { HttpCacheInterceptor } from '../src/common/http-cache.js';
import { AccessCacheService } from '../src/permissions/access-cache.service.js';
import { PermissionService } from '../src/permissions/permission.service.js';
import { createPrismaService, PrismaService } from '../src/prisma/prisma.service.js';
import { platformPolicy } from './auth-policy-fakes.js';

describe('private questionnaire attempts over HTTP (#2032)', () => {
  const [alice, bob, admin, waiting] = Array.from({ length: 4 }, () => randomUUID());
  const [one, two, project] = [randomUUID(), randomUUID(), randomUUID()];
  const people = [alice, bob, admin, waiting];
  const where = { userId: { in: people } };
  const db = createPrismaService();
  const tokens = new Map<string, string>();
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  const as = (id: string) => ({ Authorization: 'Bearer ' + tokens.get(id) });
  const profile = '/v1/me/personalization';
  const personal = profile + '/attempts';
  const offer = profile + '/setup-offer';
  const local = (id: string) => profile + '/workspaces/' + id + '/attempts';
  const start = (path = personal, user = alice) => http().post(path).set(as(user)).send({}).expect(200);
  const patch = (path: string, revision: string, edit: object = {}, user = alice) =>
    http().patch(path).set(as(user)).send({ revision, action: 'save', ...edit });
  const legacy = readPublication({
    form: BUILTIN_QUESTIONNAIRE_V1, quick: ['intentions', 'git-interest'], rules: [], presets: [],
  }, 'person');
  const changes = { intentions: ['software-development'], 'git-interest': 'essential', 'git-level': 'expert', responsibilities: 'Writer' };

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      controllers: [AdminQuestionnaireController, QuestionnaireAttemptController, PersonalizationController],
      providers: [
        { provide: PrismaService, useValue: db },
        { provide: ConfigService, useValue: new ConfigService({
          AUTH_MODE: 'api-key', AUTH_SESSION_TTL_HOURS: 24, ACCESS_CACHE_TTL_MS: 60_000,
        }) },
        { provide: PlatformAccessPolicyService, useValue: platformPolicy({ requireVerifiedEmail: true }) },
        AuditService, AdminQuestionnaireService, QuestionnaireAttemptService, QuestionnairePublications, AnswerConsentService, PersonalizationService,
        TokenAuthService, SessionsService, AuthPolicyService, AccessService, PermissionService, AccessCacheService, FeaturesService,
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: AclGuard },
        { provide: APP_INTERCEPTOR, useClass: HttpCacheInterceptor },
      ],
    }).useMocker(() => ({})).compile();
    app = mod.createNestApplication({ rawBody: true });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    app.useGlobalFilters(new ApiExceptionFilter());
    await app.init();
    for (const id of people) {
      await db.user.create({ data: { id, displayName: id, email: id + '@example.test', isAdmin: id === admin, emailVerifiedAt: new Date() } });
      tokens.set(id, (await app.get(SessionsService).create(id)).token);
    }
    tokens.set('second', (await app.get(SessionsService).create(alice)).token);
    for (const id of [one, two]) {
      await db.workspace.create({ data: { id, name: id } });
      await db.workspaceMember.createMany({ data: [
        { workspaceId: id, userId: alice, role: 'viewer' }, { workspaceId: id, userId: bob, role: 'admin' },
      ] });
    }
    await db.project.create({ data: { id: project, workspaceId: one, name: 'Existing' } });
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    await db.questionnaireAttempt.deleteMany({ where });
    await db.personalSetupDecline.deleteMany({ where });
  });

  afterAll(async () => {
    await db.auditLog.deleteMany({ where: { actor: admin, action: 'acl.onboarding_draft_saved' } });
    await db.adminQuestionnaireDraft.deleteMany({ where: { updatedBy: admin } });
    await db.questionnaireAttempt.deleteMany({ where });
    await db.personalSetupDecline.deleteMany({ where });
    await db.workspacePersonalization.deleteMany({ where });
    await db.personalProfile.deleteMany({ where });
    await db.workspaceMember.deleteMany({ where });
    await db.session.deleteMany({ where });
    await db.apiKey.deleteMany({ where });
    await db.project.deleteMany({ where: { id: project } });
    await db.workspaceSettings.deleteMany({ where: { workspaceId: { in: [one, two] } } });
    await db.workspace.deleteMany({ where: { id: { in: [one, two] } } });
    await db.user.deleteMany({ where: { id: { in: people } } });
    await app?.close();
  });

  it('declines once across sessions without creating attempts, exposing the choice or requiring membership (#2039)', async () => {
    const decline = (id: string) => http().put(offer).set(as(id)).send({ expectedUserId: alice })
      .expect('Cache-Control', 'no-store').expect(200, { setupOfferDeclined: true });
    await Promise.all([decline(alice), decline('second')]);
    await http().get(personal).set(as('second')).expect('Cache-Control', 'no-store')
      .expect(200, { attempts: [], setupOfferDeclined: true });
    for (const id of [bob, admin, waiting]) {
      await http().get(personal).set(as(id)).expect(200, { attempts: [], setupOfferDeclined: false });
    }
    await http().get(local(one)).set(as(alice)).expect(200, { attempts: [] });
    await http().get(local(one) + '?projectId=' + project).set(as(alice)).expect(200, { attempts: [] });
    await http().put(offer).set(as(waiting)).send({ expectedUserId: waiting }).expect(200, { setupOfferDeclined: true });
    expect(await db.questionnaireAttempt.count({ where })).toBe(0);
    expect(await db.personalProfile.count({ where })).toBe(0);
  });

  it('checks the account before opening a private draft or creating a new one (#2039)', async () => {
    const body = { expectedUserId: alice };
    await http().post(personal).set(as(bob)).send(body).expect(412);
    expect(await db.questionnaireAttempt.count({ where })).toBe(0);
    const { body: draft } = await start(personal, bob);
    await http().post(personal + '?resumeResults=true').set(as(bob)).send(body).expect(412);
    await http().post(personal).set(as(bob)).send({ expectedUserId: bob }).expect(200, draft);
    await http().post(personal).set(as(bob)).send({ expectedUserId: 'invalid' }).expect(400);
    await http().post(local(one)).set(as(alice)).send(body).expect(400);
  });

  it('keeps Explore separate and preserves another device’s draft and revision through decline and resume (#2039)', async () => {
    const { body: first } = await start();
    await patch(personal + '/' + first.id, first.revision, { action: 'skip', depth: 'explore' }).expect(200);
    const { body: next } = await start(personal, 'second');
    const path = personal + '/' + next.id;
    const saved = await patch(path, next.revision, {
      changes: { intentions: ['research'] }, depth: 'quick', cursor: 'intentions',
    }, 'second').expect(200);
    const before = (await http().get(personal).set(as(alice)).expect(200)).body;
    expect(before).toMatchObject({
      setupOfferDeclined: false, attempts: [{ id: next.id, state: 'in-progress' }, { id: first.id, state: 'skipped' }],
    });
    await http().put(offer).set(as(alice)).send({ expectedUserId: alice }).expect(200);
    await http().get(personal).set(as('second')).expect(200, { ...before, setupOfferDeclined: true });
    expect((await start(personal, 'second')).body).toEqual(saved.body);
    await http().delete(path).set(as('second')).send({ revision: saved.body.revision }).expect(204);
    await http().get(path).set(as(alice)).expect(404);
    await http().get(personal).set(as(alice)).expect(200, { attempts: [before.attempts[1]], setupOfferDeclined: true });
  });

  it('rejects stale accounts, extra fields and API keys before saving a setup preference (#2039)', async () => {
    const body = { expectedUserId: alice };
    await http().put(offer).send(body).expect(401);
    await http().put(offer).set(as(bob)).send(body).expect(412);
    await http().put(offer).set(as(admin)).send(body).expect(412);
    for (const invalid of [{}, { expectedUserId: 'bad' }, { ...body, userId: bob }, { ...body, workspaceId: one }]) {
      await http().put(offer).set(as(alice)).send(invalid).expect(400);
    }
    const { token, tokenHash } = mintToken('kn_');
    await db.apiKey.create({ data: { userId: alice, name: 'offer', scope: 'write', keyHash: tokenHash, prefix: token.slice(0, 11) } });
    await http().get(personal).set('Authorization', 'Bearer ' + token).expect(403);
    await http().put(offer).set('Authorization', 'Bearer ' + token).send(body).expect(403);
    expect(await db.personalSetupDecline.count({ where })).toBe(0);
  });

  it('keeps the platform working copy private and isolated from new and resumed attempts (#2052)', async () => {
    const editor = '/v1/admin/onboarding/questionnaire';
    const read = () => http().get(editor).set(as(admin)).expect('Cache-Control', 'no-store').expect(200);
    const put = (body: object) => http().put(editor).set(as(admin)).send(body);
    const before = (await start()).body;
    const localBefore = (await start(local(one))).body;
    const initial = (await read()).body;
    expect(initial.revision).toBeNull();
    expect(initial.rules).toEqual(initialRecommendationRules());
    expect(initial.questions).toHaveLength(before.form.questions.length);
    expect(await db.adminQuestionnaireDraft.count()).toBe(0);
    for (const user of [alice, bob, waiting]) {
      await http().get(editor).set(as(user)).expect(403);
      await http().put(editor).set(as(user)).send(initial).expect(403);
    }
    const { token, tokenHash } = mintToken('kn_');
    await db.apiKey.create({ data: { userId: admin, name: 'admin', scope: 'write', keyHash: tokenHash, prefix: token.slice(0, 11) } });
    await http().put(editor).set('Authorization', 'Bearer ' + token).send(initial).expect(403);

    const [first] = initial.questions;
    const question = { ...first, prompt: { en: 'Edited', ru: '' }, audience: 'workspace' };
    const edit = { ...initial, questions: [question, ...initial.questions.slice(1)] };
    await put({ ...edit, workspaceId: one }).expect(400);
    await put({ ...edit, questions: [{ ...question, script: 'run()' }] }).expect(400);
    await put({ ...edit, questions: [{ ...question, key: 'role' }] }).expect(400);
    await put({ ...edit, questions: [{ ...question, audience: 'public' }] }).expect(400);
    await put({ ...edit, questions: [{ ...question, whenAny: [{ questionId: first.id, op: 'includes', value: 'research' }] }] }).expect(400);

    await put({ ...edit, rules: null }).expect(400);
    await put({ ...edit, rules: { ...edit.rules, permissions: ['admin'] } }).expect(400);
    await put({ ...edit, rules: { ...edit.rules, priorities: [] } }).expect(400);

    // A questions-only client creates a legacy row. Both GET and PUT
    // resolve the built-ins without materializing them on disk.
    const legacyEdit = { revision: null, questions: edit.questions };
    const create = await Promise.all([put(legacyEdit), put(legacyEdit)]);
    expect(create.map(r => r.status).sort()).toEqual([200, 409]);
    const saved = create.find(r => r.status === 200)!.body;
    expect(saved).toMatchObject({ questions: edit.questions, rules: initial.rules });
    expect((await db.adminQuestionnaireDraft.findUniqueOrThrow({ where: { id: 1 } })).rules).toBeNull();
    expect((await read()).body).toEqual(saved);
    const rules = initialRecommendationRules();
    rules.groups[0]!.capabilities = ['search'];
    rules.presets[0]!.groups = [rules.groups[0]!.family];
    rules.presets[0]!.methodology = 'construction';
    rules.priorities.find(p => p.capabilityId === 'search')!.priority = 'high';
    const configured = (await put({ ...saved, rules }).expect(200)).body;
    expect(configured.rules).toEqual(rules);
    expect((await read()).body).toEqual(configured);
    await put({ revision: saved.revision, questions: [] }).expect(409);
    const race = await Promise.all(['personal', 'platform'].map(audience =>
      put({ revision: configured.revision, questions: [{ ...question, audience }] })));
    expect(race.map(r => r.status).sort()).toEqual([200, 409]);
    const winner = race.find(r => r.status === 200)!.body;
    expect(winner.revision).not.toBe(configured.revision);
    expect(winner.rules).toEqual(rules);
    await put({ ...configured, rules: initial.rules }).expect(409);
    vi.spyOn(app.get(TokenAuthService), 'isCurrent').mockResolvedValueOnce(false);
    await put({ ...winner, questions: [] }).expect(403);
    vi.spyOn(app.get(AuditService), 'recordRequired').mockRejectedValueOnce(new Error('audit unavailable'));
    await put({ ...winner, questions: [], rules: initial.rules }).expect(500);
    const logs = await db.auditLog.findMany({
      where: { actor: admin, action: 'acl.onboarding_draft_saved' }, orderBy: { createdAt: 'asc' },
    });
    expect(logs.map(log => log.params)).toEqual([
      { from: null, to: saved.revision, questionCount: saved.questions.length, rulesIncluded: false },
      { from: saved.revision, to: configured.revision, questionCount: saved.questions.length, rulesIncluded: true },
      { from: configured.revision, to: winner.revision, questionCount: 1, rulesIncluded: false },
    ]);
    expect((await read()).body).toEqual(winner);
    expect((await start()).body).toEqual(before);
    expect((await start(local(one))).body).toEqual(localBefore);
    expect((await start(personal, waiting)).body.form).toEqual(before.form);
    expect((await start(local(two))).body.form).toEqual(localBefore.form);
    const attempts = await db.questionnaireAttempt.findMany({ where });
    for (const row of attempts) expect(row.publication).toMatchObject({ rules: [], presets: [] });
  });

  it('converges concurrent starts, rejects a stale autosave and allows comparison before a deliberate retry', async () => {
    const [first, second] = await Promise.all([start(), start(personal, 'second')]);
    expect(first.body).toEqual(second.body);
    const path = personal + '/' + first.body.id;
    const results = await Promise.all([alice, 'second'].map(user =>
      patch(path, first.body.revision, { changes: { responsibilities: user }, cursor: 'responsibilities' }, user)));
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    const saved = results.find(r => r.status === 200)!.body;
    const stale = results.find(r => r.status === 409)!;
    expect(stale.body.details).toEqual({ reason: 'stale' });
    expect(saved).toMatchObject({ state: 'in-progress', cursor: 'responsibilities' });
    await http().get(path).set(as('second')).expect('Cache-Control', 'no-store').expect(200, saved);
    await http().delete(path).set(as(alice)).send({ revision: first.body.revision }).expect(409);
    const resolved = await patch(path, saved.revision, { changes: { responsibilities: 'Resolved' } }).expect(200);
    await patch(path, saved.revision, { changes }).expect(409);
    expect((await start()).body).toEqual(resolved.body);
    expect(resolved.body.draft).toEqual({ responsibilities: 'Resolved' });
    await http().delete(path).set(as('second')).send({ revision: resolved.body.revision }).expect(204);
    await patch(path, resolved.body.revision, { changes }).expect(404);
    await http().get(personal).set(as(alice)).expect(200, { attempts: [], setupOfferDeclined: false });
  });

  it('resumes the immutable old release across depth switches and uses the current one only for a new attempt', async () => {
    const publications = app.get(QuestionnairePublications);
    vi.spyOn(publications, 'current').mockReturnValueOnce(legacy);
    const { body: original } = await start(personal, waiting);
    expect(original.form.version).toBe(1);
    await expect(db.questionnaireAttempt.update({
      where: { id: original.id }, data: { publication: { version: 99 } },
    })).rejects.toThrow(/immutable/);
    const path = personal + '/' + original.id;
    const saved = await patch(path, original.revision, { changes, cursor: 'git-level' }, waiting).expect(200);
    expect(saved.body.form).toEqual(original.form);
    const quick = await patch(path, saved.body.revision, { depth: 'quick' }, waiting).expect(200);
    expect(quick.body).toMatchObject({ cursor: null, draft: changes, active: ['intentions', 'git-interest'] });
    const hidden = await patch(path, quick.body.revision, {
      depth: 'guided', changes: { intentions: ['other'] },
    }, waiting).expect(200);
    expect(hidden.body.active).toEqual(['intentions', 'responsibilities']);
    expect(hidden.body.draft['git-level']).toBe('expert');
    const resumed = await start(personal, waiting);
    expect(resumed.body).toEqual(hidden.body);
    const restored = await patch(path, hidden.body.revision, { changes: { intentions: changes.intentions } }, waiting).expect(200);
    expect(restored.body.draft).toEqual(changes);
    expect(restored.body.active).toContain('git-level');
    const skipped = await patch(path, restored.body.revision, { action: 'skip', depth: 'explore' }, waiting).expect(200);
    expect(skipped.body).toMatchObject({ state: 'skipped', draft: changes, active: [] });
    const { body: next } = await start(personal, waiting);
    expect(next).toMatchObject({ form: { version: 2 }, draft: {}, state: 'not-started' });
    expect(next.id).not.toBe(original.id);
    await patch(path, skipped.body.revision, { changes }, waiting).expect(409);
    const nextPath = personal + '/' + next.id;
    const guided = await patch(nextPath, next.revision, {
      action: 'review', changes: { ...changes, theme: 'dark', ecosystem: ['files'], collaborators: 'team', collaboration: 'review' },
    }, waiting).expect(200);
    expect(guided.body.active).toEqual(expect.arrayContaining(['theme', 'ecosystem', 'git-level', 'collaboration']));
    expect((await start(personal, waiting)).body).toEqual(guided.body);
    const short = await patch(nextPath, guided.body.revision, { depth: 'quick' }, waiting).expect(200);
    expect(short.body.active).toEqual(next.quick);
    expect(short.body.draft).toEqual(guided.body.draft);
    expect(evaluateQuestionnaire(short.body.form, short.body.draft, short.body)).toMatchObject({
      answers: [{ key: 'goals', value: changes.intentions }, { key: 'interests.git-remote', value: 'essential' }],
    });
    await http().post(profile + '/answers/reuse').set(as(waiting)).send({ destination: 'provider' })
      .expect(200, { scope: 'person', destination: 'provider', answers: [] });
    await http().get(path).set(as(waiting)).expect(200, skipped.body);
    expect(await db.personalProfile.count({ where: { userId: waiting } })).toBe(0);
    expect(await db.workspaceMember.count({ where: { userId: waiting } })).toBe(0);
  });

  it('lets a person with no membership Explore without creating anything beyond the private attempt', async () => {
    const { body } = await start(personal, waiting);
    expect(body.form.version).toBe(2);
    const result = await patch(personal + '/' + body.id, body.revision, {
      action: 'skip', depth: 'explore', cursor: null, changes: {},
    }, waiting).expect(200);
    expect(result.body).toMatchObject({ state: 'skipped', depth: 'explore', active: [], draft: {} });
    expect(await db.personalProfile.count({ where: { userId: waiting } })).toBe(0);
    expect(await db.workspaceMember.count({ where: { userId: waiting } })).toBe(0);
    expect(await db.workspacePersonalization.count({ where: { userId: waiting } })).toBe(0);
  });

  it('refuses incomplete reviews on a pinned release with required questions', async () => {
    const [goals, interest] = legacy.form.questions;
    const form = { ...legacy.form, version: 3, questions: [goals, { ...interest, required: true }] };
    vi.spyOn(app.get(QuestionnairePublications), 'current').mockReturnValueOnce(readPublication({ ...legacy, form }, 'person'));
    const { body } = await start();
    const path = personal + '/' + body.id;
    await patch(path, body.revision, { action: 'review', changes: { intentions: changes.intentions } }).expect(400);
    await patch(path, body.revision, { action: 'review', changes: { intentions: ['other'] } }).expect(200);
  });

  it('persists all eight states and reserves decision and execution transitions for trusted callers', async () => {
    const service = app.get(QuestionnaireAttemptService);
    const actor = await app.get(TokenAuthService).resolve(tokens.get(alice));
    let { body: row } = await start();
    const path = personal + '/' + row.id;
    const seen = new Set([row.state]);
    for (const [action, state] of [
      ['save', 'in-progress'], ['request-approval', 'awaiting-approval'], ['approved', 'in-progress'],
      ['review', 'ready-for-review'], ['apply', 'applying'], ['failed', 'needs-attention'],
      ['review', 'ready-for-review'], ['apply', 'applying'], ['succeeded', 'completed'],
    ] as const) {
      const previous = row.revision;
      if (action === 'save' || action === 'review') {
        row = (await patch(path, previous, { action }).expect(200)).body;
      } else {
        await patch(path, previous, { action }).expect(400);
        row = await service.advance(actor, row.id, previous, action);
      }
      expect(row.state).toBe(state);
      expect(row.revision).not.toBe(previous);
      await http().get(path).set(as('second')).expect(200, JSON.parse(JSON.stringify(row)));
      if (row.state === 'applying' || row.state === 'awaiting-approval') await patch(path, row.revision).expect(409);
      seen.add(row.state);
    }
    await patch(path, row.revision).expect(409);
    const next = (await start()).body;
    const skipped = await patch(personal + '/' + next.id, next.revision, { action: 'skip', depth: 'explore' }).expect(200);
    seen.add(skipped.body.state);
    expect(seen).toEqual(new Set(QUESTIONNAIRE_STATES));
  });

  it('rejects identity, content, role, sharing, state and answer injection even on inactive branches', async () => {
    await http().get(personal).expect(401);
    await http().post(local(one)).set(as(waiting)).send({}).expect(403);
    const { token, tokenHash } = mintToken('kn_');
    await db.apiKey.create({ data: { userId: alice, name: 'key', scope: 'write', keyHash: tokenHash, prefix: token.slice(0, 11) } });
    await http().post(personal).set('Authorization', 'Bearer ' + token).send({}).expect(403);
    const { body } = await start();
    const path = personal + '/' + body.id;
    for (const field of ['userId', 'workspaceId', 'projectId', 'version', 'form', 'publication', 'state', 'role', 'providerAllowed', 'audience', 'presets', 'rules']) {
      await http().post(personal).set(as(alice)).send({ [field]: 'admin' }).expect(400);
      await patch(path, body.revision, { [field]: 'admin' }).expect(400);
    }
    for (const invalid of [
      { changes: { theme: 'admin' } }, { changes: { ecosystem: ['secret'] } }, { changes: { collaboration: 'owner' } },
      { cursor: 'git-level' }, { depth: 'invalid' }, { changes: { unknown: null } }, { changes: { 'git-interest': 'invalid' } },
      { changes: { intentions: ['research', 'research'] } }, { changes: { responsibilities: '\0' } },
      { changes: { responsibilities: { value: 'owner' } } }, { changes: JSON.parse('{"__proto__":"x"}') },
    ]) expect((await patch(path, body.revision, invalid)).status, JSON.stringify(invalid)).toBe(400);
    await http().get(path).set(as(alice)).expect(200, body);
    await db.user.update({ where: { id: waiting }, data: { emailVerifiedAt: null } });
    await http().post(personal).set(as(waiting)).send({}).expect(403);
  });

  it('isolates people, workspaces and projects and rechecks current visibility, features and membership', async () => {
    const publications = app.get(QuestionnairePublications);
    const localV1 = { version: 1, scope: 'person-in-workspace', questions: [{ ...legacy.form.questions[1], when: undefined }] };
    vi.spyOn(publications, 'current').mockReturnValueOnce(readPublication({
      ...legacy, form: localV1, quick: ['git-interest'],
    }, 'person-in-workspace'));
    const { body } = await start(local(one));
    const path = local(one) + '/' + body.id;
    const query = '?projectId=' + project;
    const scoped = (await start(local(one) + query)).body;
    const detail = local(one) + '/' + scoped.id;
    const projectPath = detail + query;
    expect(scoped.id).not.toBe(body.id);
    await http().get(detail).set(as(alice)).expect(404);
    await http().get(path + query).set(as(alice)).expect(404);
    const foreign = await http().get(local(two) + query).set(as(alice)).expect(404);
    const unknown = await http().get(local(two) + '?projectId=' + randomUUID()).set(as(alice)).expect(404);
    expect(foreign.body.message).toBe(unknown.body.message);
    for (const url of [personal, local(two)]) await http().get(url + '/' + body.id).set(as(alice)).expect(404);
    for (const user of [bob, admin]) {
      await http().get(local(one)).set(as(user)).expect(200, { attempts: [] });
      await http().get(path).set(as(user)).expect(404);
      await patch(path, body.revision, {}, user).expect(404);
      await http().delete(path).set(as(user)).send({ revision: body.revision }).expect(404);
    }
    await patch(path, body.revision, { changes }).expect(400);
    const edit = { changes: { 'git-interest': 'essential' } };
    const saved = await patch(path, body.revision, edit).expect(200);
    expect(saved.body.active).toEqual(['git-interest']);
    await db.workspaceSettings.create({ data: { workspaceId: one, disabledFeatures: ['git'] } });
    const autosave = await patch(path, saved.body.revision, {
      cursor: 'git-interest', changes: { 'git-interest': 'later' },
    }).expect(200);
    expect(autosave.body.cursor).toBeNull();
    const hidden = (await http().get(path).set(as('second')).expect(200)).body;
    expect(hidden).toMatchObject({ draft: { 'git-interest': 'later' }, active: [], unavailable: ['git-interest'] });
    expect(evaluateQuestionnaire(hidden.form, hidden.draft, hidden)).toMatchObject({ answers: [] });
    await db.project.update({ where: { id: project }, data: { restricted: true } });
    await http().get(projectPath).set(as(alice)).expect(403);
    await http().get(local(one) + query).set(as(alice)).expect(403);
    await patch(projectPath, scoped.revision, edit).expect(403);
    await db.project.delete({ where: { id: project } });
    expect(await db.questionnaireAttempt.count({ where: { id: scoped.id } })).toBe(0);
    await db.workspaceMember.delete({ where: { workspaceId_userId: { workspaceId: one, userId: alice } } });
    await http().get(path).set(as('second')).expect(403);
    await patch(path, saved.body.revision, edit).expect(403);
    await http().delete(path).set(as(alice)).send({ revision: saved.body.revision }).expect(403);
    await http().post(local(one)).set(as(alice)).send({}).expect(403);
    await db.workspaceMember.create({ data: { workspaceId: one, userId: alice, role: 'viewer' } });
    await http().get(path).set(as(alice)).expect(200, hidden);
    expect((await start(local(one), 'second')).body.form.version).toBe(1);
    const upgraded = (await start(local(one), bob)).body;
    expect(upgraded.form.version).toBe(2);
    expect(upgraded.active).toContain('file-import-interest');
    expect(upgraded.active).not.toContain('git-interest');
    expect(upgraded.unavailable).toContain('git-interest');
    await patch(local(one) + '/' + upgraded.id, upgraded.revision, { changes: { theme: 'dark' } }, bob).expect(400);
  });

  it('keeps a review intact when an erased answer is absent from its pinned form', async () => {
    vi.spyOn(app.get(QuestionnairePublications), 'current').mockReturnValueOnce(legacy);
    const { body } = await start(personal, bob);
    const path = personal + '/' + body.id;
    const review = await patch(path, body.revision, { action: 'review', changes }, bob).expect(200);
    await http().put(profile).set(as(bob)).send({ preferredMethodology: 'Discovery', responsibilities: 'Writer' }).expect(200);
    const privacy = profile + '/answers';
    const { body: answers } = await http().get(privacy).set(as(bob)).expect(200);
    await http().delete(privacy).set(as(bob)).send({ key: 'preferredMethodology', revision: answers.revision }).expect(200);
    await http().get(path).set(as(bob)).expect(200, review.body);
  });

  it('erases hidden edits across versions and devices without restoring stale values, leaking drafts or changing shared data', async () => {
    const shared = await db.workspace.findUnique({ where: { id: two } });
    const { body } = await start();
    const path = personal + '/' + body.id;
    const draft = { ...changes, intentions: ['other'] };
    const closed = await patch(path, body.revision, { changes: draft, action: 'skip' }).expect(200);
    const publications = app.get(QuestionnairePublications);
    const release = publications.current('person');
    const questions = release.form.questions.map(q => q.id === 'git-level' ? { ...q, id: 'git-rating' } : q);
    const form = { ...release.form, version: 3, questions };
    const current = vi.spyOn(publications, 'current').mockReturnValue(readPublication({ ...release, form }, 'person'));
    const next = (await start()).body;
    current.mockRestore();
    const nextPath = personal + '/' + next.id;
    const nextDraft = { intentions: ['other'], 'git-rating': 'expert', responsibilities: 'Writer' };
    const saved = await patch(nextPath, next.revision, { changes: nextDraft }).expect(200);
    const localDraft = (await start(local(two))).body;
    const localPath = local(two) + '/' + localDraft.id;
    const localEdit = await patch(localPath, localDraft.revision, { changes: { 'git-interest': 'later' } }).expect(200);
    const privacy = profile + '/answers';
    await http().post(privacy + '/reuse').set(as(alice)).send({ destination: 'provider' })
      .expect(200, { scope: 'person', destination: 'provider', answers: [] });
    const savedProfile = await http().put(profile).set(as(alice)).send({
      experience: [{ domain: 'git', level: 'new' }], responsibilities: 'Writer',
    }).expect(200);
    const inspected = (await http().get(privacy).set(as('second')).expect(200)).body;
    expect(inspected.answers.every((a: { decided: boolean }) => !a.decided)).toBe(true);
    await http().put(offer).set(as(alice)).send({ expectedUserId: alice }).expect(200);
    await http().get(privacy).set(as('second')).expect(200, inspected);
    const writes = await Promise.all([
      patch(nextPath, saved.body.revision, { changes: { 'git-rating': 'advanced' } }),
      http().delete(privacy).set(as('second')).send({ key: 'experience.git', revision: inspected.revision }).expect(200),
    ]);
    expect([200, 409]).toContain(writes[0].status);
    for (const [url, revision] of [[path, closed.body.revision], [nextPath, saved.body.revision]]) {
      const current = (await http().get(url).set(as('second')).expect(200)).body;
      expect(current.revision).not.toBe(revision);
      expect(current.draft).not.toHaveProperty('git-level');
      expect(current.draft).not.toHaveProperty('git-rating');
      expect(current.draft.responsibilities).toBe('Writer');
      await patch(url, revision, { changes }).expect(409);
    }
    await http().put(profile).set(as(alice)).set('If-Match', savedProfile.headers.etag).send({}).expect(412);
    const tag = (await http().get(profile).set(as(alice))).headers.etag;
    const replacement = await http().put(profile).set(as(alice)).set('If-Match', tag).send({ goals: ['research'] }).expect(200);
    expect((await http().get(nextPath).set(as(alice))).body.draft).toEqual({ intentions: ['other'] });
    await http().put(profile).set(as(alice)).set('If-Match', replacement.headers.etag).send({}).expect(200);
    expect((await http().get(nextPath).set(as(alice))).body.draft).toEqual({});
    expect((await http().get(personal).set(as('second')).expect(200)).body.setupOfferDeclined).toBe(true);
    await http().get(localPath).set(as(alice)).expect(200, localEdit.body);
    await http().put(profile + '/workspaces/' + two).set(as(alice)).send({}).expect(200);
    expect((await http().get(localPath).set(as(alice))).body.draft).toEqual({});
    await patch(localPath, localEdit.body.revision, { changes: { 'git-interest': 'essential' } }).expect(409);
    expect(await db.workspace.findUnique({ where: { id: two } })).toEqual(shared);
  });
});
