import { randomUUID } from 'node:crypto';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ConfirmedActionsResponse } from '@knowledge/contracts';
import { AccessService } from '../src/auth/access.service.js';
import { AclGuard } from '../src/auth/acl.guard.js';
import { AnswerConsentService } from '../src/auth/answer-consent.service.js';
import { AuthPolicyService } from '../src/auth/auth-policy.service.js';
import { mintToken } from '../src/auth/auth-tokens.js';
import { AuthGuard } from '../src/auth/auth.guard.js';
import { FeaturesService } from '../src/auth/features.service.js';
import { PersonalizationController } from '../src/auth/personalization.controller.js';
import { PersonalizationService } from '../src/auth/personalization.service.js';
import { PlatformAccessPolicyService } from '../src/auth/platform-access-policy.service.js';
import { QuestionnaireAttemptController } from '../src/auth/questionnaire-attempt.controller.js';
import { QuestionnaireAttemptService } from '../src/auth/questionnaire-attempt.service.js';
import { QuestionnairePublications } from '../src/auth/questionnaire-publication.js';
import { SessionsService } from '../src/auth/sessions.service.js';
import { TokenAuthService } from '../src/auth/token-auth.service.js';
import { ApiExceptionFilter } from '../src/common/api-exception.filter.js';
import { HttpCacheInterceptor } from '../src/common/http-cache.js';
import { AccessCacheService } from '../src/permissions/access-cache.service.js';
import { PermissionService } from '../src/permissions/permission.service.js';
import { createPrismaService, PrismaService } from '../src/prisma/prisma.service.js';
import { platformPolicy } from './auth-policy-fakes.js';

import { ActivityService } from '../src/activity/activity.service.js';
import { AuditService } from '../src/auth/audit.service.js';
import { CapabilitiesService } from '../src/auth/capabilities.service.js';
import { ConfirmedActionsController } from '../src/auth/confirmed-actions.controller.js';
import { ConfirmedActionsService } from '../src/auth/confirmed-actions.service.js';
import { SetupEffects } from '../src/auth/setup-effects.service.js';
import { BlueprintsService } from '../src/blueprints/blueprints.service.js';
import { ProjectScaffoldService } from '../src/projects/project-scaffold.service.js';
import { ProjectsService } from '../src/projects/projects.service.js';
import { WorkspacesService } from '../src/workspaces/workspaces.service.js';

describe('confirmed questionnaire actions over HTTP (#2038)', () => {
  const db = createPrismaService();
  const userId = randomUUID();
  const other = randomUUID();
  const workspaceId = randomUUID();
  const name = 'Team ' + randomUUID();
  const users = { userId: { in: [userId, other] } };
  const profile = '/v1/me/personalization';
  const attempts = profile + '/attempts';
  let app: INestApplication;
  let owner: string, second: string, stranger: string;
  const http = () => request(app.getHttpServer());
  const post = (url: string, body: object, token = owner) => http().post(url).auth(token, { type: 'bearer' }).send(body);
  const get = (url: string, token = owner) => http().get(url).auth(token, { type: 'bearer' });
  const personal = { profileRevision: null, overrideRevision: null, interests: [{ capabilityId: 'connected-clients', interest: 'essential' }] };
  const member = { workspaceId_userId: { workspaceId, userId } };
  async function review() {
    const { body } = await post(attempts, {}).expect(200);
    const path = attempts + '/' + body.id;
    const { body: saved } = await http().patch(path).auth(owner, { type: 'bearer' }).send({
      revision: body.revision, action: 'review', changes: { intentions: ['ai-agents'], theme: 'dark', density: 'compact', guidance: 'steps' },
    }).expect(200);
    return { url: path + '/actions', revision: saved.revision };
  }
  const step = (url: string, progress: ConfirmedActionsResponse, action: string, target: string | null, operation = 'run') =>
    post(url + '/step', { revision: progress.revision, workspaceId: target, action, operation }).expect(200);

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      controllers: [QuestionnaireAttemptController, PersonalizationController, ConfirmedActionsController],
      providers: [
        { provide: PrismaService, useValue: db },
        { provide: ConfigService, useValue: new ConfigService({
          AUTH_MODE: 'api-key', AUTH_SESSION_TTL_HOURS: 24, ACCESS_CACHE_TTL_MS: 60_000,
        }) },
        { provide: PlatformAccessPolicyService, useValue: platformPolicy() },
        { provide: ActivityService, useValue: { record: vi.fn() } },
        { provide: AuditService, useValue: { record: vi.fn() } },
        { provide: CapabilitiesService, useValue: { resolve: async () => ({
          capabilities: [
            { capabilityId: 'connected-clients', status: 'enabled', actions: ['setup'] },
            { capabilityId: 'project-blueprints', status: 'enabled', actions: ['setup'] },
            { capabilityId: 'page-writing', status: 'missing-prerequisite', actions: ['create-project'] },
          ],
        }) } },
        QuestionnaireAttemptService, QuestionnairePublications, AnswerConsentService, PersonalizationService,
        ConfirmedActionsService, SetupEffects, WorkspacesService, ProjectsService, ProjectScaffoldService, BlueprintsService,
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
    for (const id of [userId, other]) {
      await db.user.create({ data: { id, email: id + '@example.test', displayName: id, emailVerifiedAt: new Date() } });
    }
    const sessions = app.get(SessionsService);
    owner = (await sessions.create(userId)).token;
    second = (await sessions.create(userId)).token;
    stranger = (await sessions.create(other)).token;
    await db.workspace.create({ data: { id: workspaceId, name: workspaceId } });
    await db.workspaceMember.create({ data: { workspaceId, userId, role: 'editor' } });
  });

  afterAll(async () => {
    await db.questionnaireAttempt.deleteMany({ where: users });
    await db.personalProfile.deleteMany({ where: users });
    await db.workspacePersonalization.deleteMany({ where: users });
    await db.session.deleteMany({ where: users });
    await db.apiKey.deleteMany({ where: users });
    await db.workspaceMember.deleteMany({ where: users });
    await db.project.deleteMany({ where: { workspaceId } });
    await db.projectBlueprint.deleteMany({ where: { workspaceId } });
    await db.workspace.deleteMany({ where: { OR: [{ id: workspaceId }, { name }] } });
    await db.user.deleteMany({ where: { id: users.userId } });
    await app.close();
  });

  it('recovers a lost workspace response across sessions, checks revocation and never repeats committed work', async () => {
    const { url, revision } = await review();
    const input = { revision, workspaceId: null, workspace: { name }, personal: { ...personal, theme: 'dark' } };
    await post(url, input, stranger).expect(404);
    await post(url, { ...input, revision: randomUUID() }).expect(409);
    await post(url, { ...input, project: { name, start: 'blank' } }).expect(400);
    await post(url, { ...input, personal: { ...personal, role: 'admin' } }).expect(400);
    await post(url, { ...input, connections: ['connected-clients'], credentials: 'x' }).expect(400);
    const { body: plan } = await post(url, input).expect(200);
    expect(await db.workspace.count({ where: { name } })).toBe(0);
    await post(url, { ...input, workspace: { name: 'Another' } }).expect(409);
    await post(url + '/step', { revision: plan.revision, action: 'workspace', operation: 'run', workspaceId }).expect(404);
    // Discard both replies. A retry and the first writer can overlap.
    await Promise.all([step(url, plan, 'workspace', null), step(url, plan, 'workspace', null)]);
    const { body: recovered } = await post(url, input, second).expect(200);
    const created = await db.workspace.findMany({ where: { name } });
    expect(created).toHaveLength(1);
    const id = created[0]!.id;
    expect(recovered.actions[0]).toMatchObject({ status: 'succeeded', result: { id } });
    await get(url, stranger).expect(404);
    await get(url + '?workspaceId=' + workspaceId).expect(404);
    await db.workspaceMember.delete({ where: { workspaceId_userId: { workspaceId: id, userId } } });
    const { body: blocked } = await step(url, recovered, 'personal', null);
    expect(blocked.state).toBe('needs-attention');
    expect(blocked.actions).toEqual([{ action: 'workspace', status: 'succeeded' }, { action: 'personal', status: 'blocked' }]);
    expect((await post(attempts, {})).body).toMatchObject({ id: plan.attemptId, hasActions: true });
    await db.workspaceMember.create({ data: { workspaceId: id, userId, role: 'viewer' } });
    await get(url + '?workspaceId=' + id).expect(200);
    const { body: done } = await step(url, blocked, 'personal', id);
    expect(done).toMatchObject({ state: 'completed', applyTheme: 'dark' });
    expect(done.actions[0].result.id).toBe(id);
    await db.personalProfile.update({ where: { userId }, data: { answers: { goals: ['research'] } } });
    const { body: replay } = await step(url, blocked, 'personal', null);
    expect(replay.actions).toEqual(done.actions);
    expect(replay.applyTheme).toBeUndefined();
    await db.workspaceMember.delete({ where: { workspaceId_userId: { workspaceId: id, userId } } });
    const { body: privateReceipt } = await get(url, second).expect(200);
    expect(privateReceipt.actions[0]).not.toHaveProperty('result');
    expect(privateReceipt.actions[1].result).toEqual({ id: done.actions[1].result.id });
    expect(privateReceipt.display).toEqual({ theme: 'dark' });
    expect(privateReceipt.applyTheme).toBeUndefined();
    expect((await get(profile)).body.profile).toEqual({ goals: ['research'] });
    await post(url + '/step', { revision: randomUUID(), action: 'personal', operation: 'run', workspaceId: null }).expect(409);
    expect(await db.workspace.count({ where: { name } })).toBe(1);
  });

  it('rechecks contribution, retains personal results, retries Blank once and hides a restricted project', async () => {
    const { url, revision } = await review();
    const profileRevision = (await get(profile + '/answers')).body.revision;
    const input = { revision, workspaceId, personal: { ...personal, profileRevision }, project: { name, start: 'blank' } };
    const { body: plan } = await post(url, input).expect(200);
    const { body: first } = await step(url, plan, 'personal', workspaceId);
    expect(first.actions[0].status).toBe('succeeded');
    await db.workspaceMember.update({ where: member, data: { role: 'viewer' } });
    const { body: blocked } = await step(url, first, 'project', workspaceId);
    expect(blocked.actions[0]).toEqual(first.actions[0]);
    expect(blocked.actions[1].status).toBe('blocked');
    expect(await db.project.count({ where: { workspaceId } })).toBe(0);
    await db.workspaceMember.update({ where: member, data: { role: 'editor' } });
    const results = await Promise.all([step(url, blocked, 'project', workspaceId), step(url, blocked, 'project', workspaceId)]);
    expect(results[0].body).toEqual(results[1].body);
    const created = await db.project.findMany({ where: { workspaceId }, include: { documents: true } });
    expect(created).toHaveLength(1);
    expect(created[0].documents).toHaveLength(0);
    expect(results[0].body.actions[1].result.id).toBe(created[0].id);
    await db.project.update({ where: { id: created[0].id }, data: { restricted: true, name: 'Manual edit' } });
    expect((await get(url + '?workspaceId=' + workspaceId)).body.actions[1].result).toBeUndefined();
    expect((await step(url, blocked, 'project', workspaceId)).body.actions[1].result).toBeUndefined();
  });

  it('protects newer preferences, requires separate connection authorization and checks session revocation', async () => {
    const { url, revision } = await review();
    const profileRevision = (await get(profile + '/answers')).body.revision;
    const input = { revision, workspaceId: null, personal: { ...personal, profileRevision }, connections: ['connected-clients'] };
    const { token, tokenHash } = mintToken('kn_');
    await db.apiKey.create({ data: { userId, keyHash: tokenHash, prefix: token.slice(0, 11), name: 'Setup test', scope: 'write' } });
    await post(url, input, token).expect(403);
    const { body: plan } = await post(url, input).expect(200);
    await db.personalProfile.upsert({ where: { userId }, create: { userId, answers: {} }, update: { answers: {} } });
    const { body: changed } = await step(url, plan, 'personal', null);
    expect(changed.actions[0].status).toBe('changed');
    const { body: skipped } = await step(url, changed, 'personal', null, 'skip');
    expect((await get(profile)).body.profile).toEqual({});
    const { body: done } = await step(url, skipped, 'connected-clients', null);
    expect(done.actions[1].result.id).toBe('connected-clients');
    expect(await db.apiKey.count({ where: { userId } })).toBe(1);
    const session = await app.get(SessionsService).resolve(second);
    await app.get(SessionsService).revoke(session!.id);
    await get(url, second).expect(401);
  });

  it('rejects changed starter content and skips without creating a project', async () => {
    const { url, revision } = await review();
    const reviewedBlueprint = { name: { en: 'Different', ru: 'Другое' }, tree: [] };
    const project = { name, start: 'blueprint', contents: { key: 'discovery', locale: 'en', reviewedBlueprint } };
    await post(url, { revision, workspaceId, project: { name, start: 'blueprint' } }).expect(400);
    const { body: plan } = await post(url, { revision, workspaceId, project }).expect(200);
    const { body: changed } = await step(url, plan, 'project', workspaceId);
    expect(changed.actions[0].status).toBe('changed');
    const { body: skipped } = await step(url, changed, 'project', workspaceId, 'skip');
    expect(skipped.state).toBe('skipped');
    expect(await db.project.count({ where: { workspaceId, name } })).toBe(0);
  });

  it('rolls back the scaffold and result together, then uses the reviewed custom blueprint once', async () => {
    const { url, revision } = await review();
    const reviewedBlueprint = { name: { en: 'Team' }, tree: [] };
    const { key } = await app.get(BlueprintsService).create(workspaceId, { blueprint: reviewedBlueprint }, userId);
    const project = { name, start: 'blueprint', contents: { key, locale: 'en', reviewedBlueprint } };
    const { body: plan } = await post(url, { revision, workspaceId, project }).expect(200);
    const scaffold = app.get(ProjectScaffoldService);
    const original = scaffold.scaffold.bind(scaffold);
    const spy = vi.spyOn(scaffold, 'scaffold').mockImplementationOnce(async (...args) => {
      await original(...args);
      throw new Error('failed after creating the project');
    });
    const { body: failed } = await step(url, plan, 'project', workspaceId);
    expect(failed.actions[0]).toEqual({ action: 'project', status: 'failed' });
    expect(await db.project.count({ where: { workspaceId, name } })).toBe(0);
    const { body: done } = await step(url, failed, 'project', workspaceId);
    expect(done.state).toBe('completed');
    expect((await step(url, failed, 'project', workspaceId)).body).toEqual(done);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(await db.project.count({ where: { workspaceId, name } })).toBe(1);
    spy.mockRestore();
  });

  it('reopens a completed display-only result without repeating a device change or creating a draft', async () => {
    const { url, revision } = await review();
    const profileRevision = (await get(profile + '/answers')).body.revision;
    const display = { theme: 'dark', density: 'compact', guidance: 'steps' };
    const { body: plan } = await post(url, {
      revision, workspaceId: null, personal: { profileRevision, overrideRevision: null, ...display },
    }).expect(200);
    await step(url, plan, 'personal', null);
    const count = await db.questionnaireAttempt.count({ where: { userId } });
    for (const token of [(await app.get(SessionsService).create(userId)).token, owner]) {
      const { body } = await post(attempts + '?resumeResults=true', {}, token).expect(200);
      expect(body).toMatchObject({
        id: plan.attemptId, hasActions: true, state: 'completed', setupDisplay: { density: 'compact', guidance: 'steps' },
      });
      const { body: receipt } = await get(url, token).expect(200);
      expect(receipt).toMatchObject({ display, actions: [{ action: 'personal', result: { id: plan.attemptId } }] });
      expect(receipt.applyTheme).toBeUndefined();
    }
    expect(await db.questionnaireAttempt.count({ where: { userId } })).toBe(count);
  });

  it.each(['profile', 'workspace'])('keeps account display choices when deleting one %s interest', async scope => {
    const { id, token, url, revision } = await isolatedReview();
    const target = scope === 'workspace' ? workspaceId : null;
    const route = target ? profile + '/workspaces/' + target : profile;
    const display = { theme: 'dark', density: 'compact', guidance: 'steps' };
    const { body: plan } = await post(url, {
      revision, workspaceId: target, personal: { ...personal, ...display },
    }, token).expect(200);
    const { body: done } = await post(url + '/step', {
      revision: plan.revision, action: 'personal', operation: 'run',
    }, token).expect(200);
    expect(done.display).toEqual(display);
    const { body: current } = await get(route + '/answers', token).expect(200);
    await http().delete(route + '/answers').auth(token, { type: 'bearer' }).send({
      revision: current.revision, key: 'interests.connected-clients',
    }).expect(200);
    expect((await get(route + '/answers', token)).body.answers).toEqual([]);
    if (target) await db.workspaceMember.delete({ where: { workspaceId_userId: { workspaceId, userId: id } } });
    const { body: receipt } = await get(url, token).expect(200);
    expect(receipt.display).toEqual(display);
    if (target) expect(receipt.actions[0]).not.toHaveProperty('result');
    const { body: resumed } = await post(attempts + '?resumeResults=true', {}, token).expect(200);
    expect(resumed.setupDisplay).toEqual({ density: 'compact', guidance: 'steps' });
    const { headers } = await get(profile, token);
    await http().put(profile).auth(token, { type: 'bearer' }).set('If-Match', headers.etag).send({}).expect(200);
    expect((await get(url, token)).body).not.toHaveProperty('display');
    expect((await post(attempts, {}, token)).body).not.toHaveProperty('setupDisplay');
  });

  it('allows owner recovery and skip after membership loss without retargeting a project', async () => {
    const { url, revision } = await review();
    const otherDevice = (await app.get(SessionsService).create(userId)).token;
    const project = { name, start: 'blank' };
    const { body: plan } = await post(url, { revision, workspaceId, project }).expect(200);
    const count = await db.project.count({ where: { workspaceId } });
    await db.workspaceMember.delete({ where: member });
    try {
      await get(url, stranger).expect(404);
      await get(url + '?workspaceId=' + randomUUID()).expect(404);
      expect((await get(url, otherDevice).expect(200)).body).toEqual(plan);
      const { body: blocked } = await post(url + '/step', {
        revision: plan.revision, action: 'project', operation: 'run',
      }, otherDevice).expect(200);
      expect(blocked.actions).toEqual([{ action: 'project', status: 'blocked' }]);
      const { body } = await post(url + '/step', {
        revision: blocked.revision, action: 'project', operation: 'skip',
      }, otherDevice).expect(200);
      expect(body.state).toBe('skipped');
      expect(await db.project.count({ where: { workspaceId } })).toBe(count);
    } finally {
      await db.workspaceMember.create({ data: { workspaceId, userId, role: 'editor' } });
    }
  });

  it('keeps unrelated consent and discards pending private changes on reset', async () => {
    const profileData = { goals: ['research'] };
    const row = await db.personalProfile.upsert({
      where: { userId }, create: { userId, answers: profileData }, update: { answers: profileData },
    });
    await db.answerConsent.create({ data: {
      userId, revision: row.revision, answerKey: 'goals', audience: 'personal', providerAllowed: false,
    } });
    const first = await review();
    const { body: plan } = await post(first.url, {
      revision: first.revision, workspaceId: null, personal: { ...personal, profileRevision: row.revision },
    }).expect(200);
    const { body: done } = await step(first.url, plan, 'personal', null);
    expect(done.state).toBe('completed');
    const { body: answers } = await get(profile + '/answers');
    expect(answers.answers).toContainEqual(expect.objectContaining({ key: 'goals', decided: true }));
    expect(answers.answers).toContainEqual(expect.objectContaining({ key: 'interests.connected-clients', decided: false }));
    const next = await review();
    const { body: pending } = await post(next.url, {
      revision: next.revision, workspaceId: null, personal: { ...personal, profileRevision: answers.revision },
    }).expect(200);
    await http().put(profile).auth(owner, { type: 'bearer' }).set('If-Match', '"' + answers.revision + '"').send({}).expect(200);
    const reset = await db.questionnaireAttempt.findUniqueOrThrow({ where: { id: pending.attemptId } });
    expect(reset.application).not.toHaveProperty('personal');
    const { body: changed } = await step(next.url, reset, 'personal', null);
    expect(changed.actions[0].status).toBe('changed');
    expect((await get(profile)).body.profile).toEqual({});
  });

  async function isolatedReview() {
    const id = randomUUID();
    users.userId.in.push(id);
    await db.user.create({ data: { id, email: id + '@example.test', displayName: id, emailVerifiedAt: new Date() } });
    await db.workspaceMember.create({ data: { workspaceId, userId: id, role: 'editor' } });
    const { token } = await app.get(SessionsService).create(id);
    const { body } = await post(attempts, {}, token).expect(200);
    const path = attempts + '/' + body.id;
    const { body: saved } = await http().patch(path).auth(token, { type: 'bearer' }).send({
      revision: body.revision, action: 'review', changes: { intentions: ['ai-agents'], theme: 'dark', density: 'compact', guidance: 'steps' },
    }).expect(200);
    return { id, token, url: path + '/actions', revision: saved.revision };
  }

  it.each([
    { scope: 'profile', first: false }, { scope: 'workspace', first: false },
    { scope: 'profile', first: true }, { scope: 'workspace', first: true },
  ])('queues personal apply behind a concurrent $scope reset (first write: $first)', async ({ scope, first }) => {
    const { id, token, url, revision } = await isolatedReview();
    const target = scope === 'workspace' ? workspaceId : null;
    // The route and saved plan may spell the same UUID differently.
    const route = target ? profile + '/workspaces/' + target.toUpperCase() : profile;
    if (!first) {
      await http().put(route).auth(token, { type: 'bearer' }).send({
        interests: [{ capabilityId: 'connected-clients', interest: 'later' }],
      }).expect(200);
    }
    const { headers } = await get(route, token).expect(200);
    const { body: current } = await get(route + '/answers', token).expect(200);
    const selection = { ...personal, [target ? 'overrideRevision' : 'profileRevision']: current.revision };
    const { body: plan } = await post(url, { revision, workspaceId: target, personal: selection }, token).expect(200);

    // Queue reset first, then apply. Neither may hold the attempt while
    // waiting for the destination. Observe real waiters instead of sleeping.
    let reset: Promise<request.Response>, apply: Promise<request.Response>;
    await db.$transaction(async tx => {
      if (first) {
        const { lockFirstAnswerWrite } = await import('../src/auth/questionnaire-erasure.js');
        await lockFirstAnswerWrite(tx, id, target);
      } else if (target) {
        await tx.$executeRaw`SELECT user_id FROM workspace_personalizations
          WHERE user_id = ${id}::uuid AND workspace_id = ${target}::uuid FOR UPDATE`;
      } else {
        await tx.$executeRaw`SELECT user_id FROM personal_profiles WHERE user_id = ${id}::uuid FOR UPDATE`;
      }
      const queued = (count: number, ahead = 0) => vi.waitFor(async () => {
        const waiters = await tx.$queryRaw<{ pid: number }[]>`
          SELECT DISTINCT pid FROM pg_locks WHERE NOT granted
            AND pg_blocking_pids(pid) && ARRAY[pg_backend_pid(), ${ahead}::int]
        `;
        expect(waiters).toHaveLength(count);
        return waiters[0]!.pid;
      }, { timeout: 2000 });
      reset = http().put(route).auth(token, { type: 'bearer' }).set('If-Match', headers.etag).send({}).then(r => r);
      const ahead = await queued(1);
      apply = post(url + '/step', { revision: plan.revision, action: 'personal', operation: 'run' }, token).then(r => r);
      await queued(2, ahead);
      await tx.$executeRaw`SELECT id FROM questionnaire_attempts WHERE id = ${plan.attemptId}::uuid FOR UPDATE NOWAIT`;
    });
    expect((await reset!).status).toBe(200);
    expect(await apply!).toMatchObject({ status: 409, body: { details: { reason: 'stale' } } });
    expect((await get(route + '/answers', token)).body.answers).toEqual([]);
    const row = await db.questionnaireAttempt.findUniqueOrThrow({ where: { id: plan.attemptId } });
    expect(row.application).not.toHaveProperty('personal');
  });

  it.each(['workspace', 'personal'])('takes the user lock before the attempt for a %s write', async action => {
    const { id, token, url, revision } = await isolatedReview();
    const choice = action === 'workspace' ? { workspace: { name } } : { personal };
    const { body: plan } = await post(url, { revision, workspaceId: null, ...choice }, token).expect(200);
    let run: Promise<request.Response>;
    await db.$transaction(async tx => {
      // Hold the same user lock as AI admission, then read its attempt.
      await tx.$executeRaw`SELECT id FROM users WHERE id = ${id}::uuid FOR UPDATE`;
      run = post(url + '/step', { revision: plan.revision, action, operation: 'run' }, token).then(r => r);
      await vi.waitFor(async () => {
        const waiters = await tx.$queryRaw<{ pid: number }[]>`
          SELECT DISTINCT pid FROM pg_locks WHERE NOT granted
            AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
        `;
        expect(waiters).toHaveLength(1);
      }, { timeout: 2000 });
      await tx.$executeRaw`SELECT id FROM questionnaire_attempts WHERE id = ${plan.attemptId}::uuid FOR SHARE NOWAIT`;
    });
    expect(await run!).toMatchObject({ status: 200, body: { state: 'completed', actions: [{ action, status: 'succeeded' }] } });
  });

  it('retries a busy blueprint after the competing transaction releases its lock', async () => {
    const { id, token, url, revision } = await isolatedReview();
    const reviewedBlueprint = { name: { en: 'Busy' }, tree: [] };
    const { key } = await app.get(BlueprintsService).create(workspaceId, { blueprint: reviewedBlueprint }, id);
    const project = { name: 'Busy ' + id, start: 'blueprint', contents: { key, locale: 'en', reviewedBlueprint } };
    const { body: plan } = await post(url, { revision, workspaceId, project }, token).expect(200);
    const run = (revision: string) => post(url + '/step', { revision, workspaceId, action: 'project', operation: 'run' }, token).expect(200);
    const where = { workspaceId, name: project.name };
    const failed = await db.$transaction(async tx => {
      await tx.$executeRaw`SELECT id FROM project_blueprints WHERE id = ${key}::uuid FOR UPDATE`;
      const { body } = await run(plan.revision);
      expect(body.state).toBe('needs-attention');
      expect(body.actions).toEqual([{ action: 'project', status: 'failed' }]);
      expect(await tx.project.count({ where })).toBe(0);
      return body;
    });
    const { body: done } = await run(failed.revision);
    expect(done.state).toBe('completed');
    expect(done.actions[0]).toMatchObject({ action: 'project', status: 'succeeded' });
    expect((await run(failed.revision)).body).toEqual(done);
    expect(await db.project.count({ where })).toBe(1);
  });
});
