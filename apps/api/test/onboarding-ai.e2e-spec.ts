import { randomBytes, randomUUID } from 'node:crypto';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminOnboardingAiController } from '../src/admin/admin-onboarding-ai.controller.js';
import { AdminOnboardingAiService } from '../src/admin/admin-onboarding-ai.service.js';
import { AclGuard } from '../src/auth/acl.guard.js';
import { AnswerConsentService } from '../src/auth/answer-consent.service.js';
import { AuditService } from '../src/auth/audit.service.js';
import { mintToken } from '../src/auth/auth-tokens.js';
import { AuthGuard } from '../src/auth/auth.guard.js';
import { OnboardingAiController } from '../src/auth/onboarding-ai.controller.js';
import { OnboardingAiService } from '../src/auth/onboarding-ai.service.js';
import { PlatformAccessPolicyService } from '../src/auth/platform-access-policy.service.js';
import { QuestionnairePublications } from '../src/auth/questionnaire-publication.js';
import { SessionsService } from '../src/auth/sessions.service.js';
import { TokenAuthService } from '../src/auth/token-auth.service.js';
import { HttpCacheInterceptor } from '../src/common/http-cache.js';
import { safeFetch } from '../src/common/safe-fetch.js';
import { createPrismaService, PrismaService } from '../src/prisma/prisma.service.js';
import { platformPolicy } from './auth-policy-fakes.js';

vi.mock('../src/common/safe-fetch.js', () => ({ safeFetch: vi.fn() }));
const fetch = vi.mocked(safeFetch);

// The settings and ledger are installation-wide. Opt in only on a disposable database.
describe.skipIf(process.env.ONBOARDING_AI_EMPTY_DB !== 'yes')('pre-workspace AI (#2057)', () => {
  const db = createPrismaService();
  const admin = randomUUID();
  const people = [randomUUID(), randomUUID()];
  const workspaceId = randomUUID();
  const actors = [admin, ...people];
  const attempts = people.map(() => randomUUID());
  const sessions = new Map<string, string>();
  const as = (user: string) => ({ Authorization: 'Bearer ' + sessions.get(user) });
  const settings = '/v1/admin/onboarding/ai';
  const url = (i = 0) => '/v1/me/onboarding-ai/' + attempts[i];
  const apiKey = randomBytes(32).toString('hex');
  const config = { revision: 1, baseUrl: 'https://93.184.216.34/v1', apiKey, model: 'test-model', monthlyCents: 10, requestCents: 5, perMinute: 2 };
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  const put = (data = {}) => http().put(settings).set(as(admin)).send({ ...config, ...data });
  const change = (revision: number, action = 'enable') => http().patch(settings).set(as(admin)).send({ revision, action });
  const input = { revision: 3, text: 'Write a manual', keys: [] as string[] };
  const post = (part: string, body: object, i = 0) => http().post(url(i) + '/' + part).set(as(people[i]!)).send(body);
  async function enable(limits = {}) {
    await put(limits).expect(200);
    await change(2).expect(200);
  }
  async function reviewed(i = 0, selection = input) {
    const { body } = await post('review', selection, i).expect(200);
    return { ...selection, nonce: body.nonce, sendOnce: true };
  }
  const reset = async () => {
    await db.onboardingAi.update({ where: { id: 1 }, data: {
      revision: 1, budgetMonth: null, reservedCents: 0, enabled: false, apiKeyCipher: null, baseUrl: '', model: '', monthlyCents: 0, requestCents: 0, perMinute: 0,
    } });
    await db.onboardingAiReservation.deleteMany();
    await db.onboardingAiReview.deleteMany({ where: { attemptId: { in: attempts } } });
    await db.workspaceMember.deleteMany({ where: { workspaceId } });
    await db.answerConsent.deleteMany({ where: { userId: { in: people } } });
    await db.personalProfile.deleteMany({ where: { userId: { in: people } } });
  };

  beforeAll(async () => {
    expect(await db.user.count()).toBe(0);
    expect(await db.onboardingAi.findUnique({ where: { id: 1 } })).toMatchObject({ revision: 1, enabled: false, apiKeyCipher: null });
    expect(await db.onboardingAiReservation.count()).toBe(0);
    const mod = await Test.createTestingModule({
      controllers: [AdminOnboardingAiController, OnboardingAiController],
      providers: [
        { provide: PrismaService, useValue: db },
        { provide: ConfigService, useValue: new ConfigService({
          AUTH_MODE: 'api-key', AUTH_SESSION_TTL_HOURS: 24, SETTINGS_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
        }) },
        { provide: PlatformAccessPolicyService, useValue: platformPolicy({ requireVerifiedEmail: true }) },
        AdminOnboardingAiService, OnboardingAiService, AnswerConsentService, AuditService, SessionsService, TokenAuthService,
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: AclGuard },
        { provide: APP_INTERCEPTOR, useClass: HttpCacheInterceptor },
      ],
    }).useMocker(() => ({})).compile();
    app = mod.createNestApplication({ rawBody: true });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    for (const id of actors) {
      await db.user.create({ data: { id, displayName: id, email: id + '@example.test', isAdmin: id === admin, emailVerifiedAt: new Date() } });
      sessions.set(id, (await app.get(SessionsService).create(id)).token);
    }
    await db.workspace.create({ data: { id: workspaceId, name: workspaceId } });
    await db.aiSettings.create({ data: { workspaceId, provider: 'deepseek', model: 'workspace-only' } });
    await db.questionnaireAttempt.createMany({ data: people.map((userId, i) => ({
      userId, id: attempts[i], publication: new QuestionnairePublications().current('person'), draft: { responsibilities: 'Private draft' },
    })) });
  });

  beforeEach(async () => {
    await reset();
    fetch.mockReset().mockImplementation(async () => Response.json({ choices: [
      { message: { content: '{"goal":"personal-knowledge"}' }, finish_reason: 'stop' },
    ] }));
  });

  afterAll(async () => {
    if (!app) return;
    await reset();
    const where = { userId: { in: actors } };
    await db.questionnaireAttempt.deleteMany({ where });
    await db.aiSettings.deleteMany({ where: { workspaceId } });
    await db.workspace.delete({ where: { id: workspaceId } });
    await db.auditLog.deleteMany({ where: { actor: { in: actors } } });
    await db.session.deleteMany({ where });
    await db.apiKey.deleteMany({ where });
    await db.user.deleteMany({ where: { id: { in: actors } } });
    await app.close();
  });

  it('requires an admin session, dedicated key and explicit enable, and audits without credentials', async () => {
    const { token, tokenHash } = mintToken('kn_');
    await db.apiKey.create({ data: { userId: admin, name: 'test', scope: 'write', keyHash: tokenHash, prefix: token.slice(0, 11) } });
    for (const path of [settings, url()]) await http().get(path).set('Authorization', 'Bearer ' + token).expect(403);
    await http().put(settings).set(as(people[0]!)).send(config).expect(403);
    await change(1).expect(400);
    for (const baseUrl of ['https://127.0.0.1', 'http://93.184.216.34', 'https://user:password@example.org', 'https://example.org/?key=test']) {
      await put({ baseUrl }).expect(400);
    }
    await put({ enabled: true }).expect(400);
    const saved = await put().expect(200);
    expect(saved.body).toMatchObject({ enabled: false, revision: 2, keyStatus: 'ok' });
    expect(saved.text).not.toContain(apiKey);
    expect((await db.onboardingAi.findFirstOrThrow()).apiKeyCipher).toMatch(/^gcm2\$/);
    await http().get(url()).set(as(people[0]!)).expect('Cache-Control', 'no-store').expect(200, { provider: null, answers: [] });
    await post('review', input).expect(409);
    await change(1).expect(409);
    await change(2).expect(200);
    await put({ revision: 3, baseUrl: 'https://93.184.216.35', apiKey: undefined }).expect(400);
    const removed = await change(3, 'remove-key').expect(200);
    expect(removed.body).toMatchObject({ enabled: false, keyStatus: 'none' });
    const logs = await db.auditLog.findMany({ where: { actor: admin, action: 'acl.onboarding_ai_updated' } });
    expect(logs).toHaveLength(3);
    expect(JSON.stringify(logs)).not.toContain(apiKey);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rolls the settings back when the required audit fails', async () => {
    const failing = vi.spyOn(app.get(AuditService), 'recordRequired').mockRejectedValueOnce(new Error('unavailable'));
    try {
      const actor = await app.get(TokenAuthService).resolveSessionCookie(sessions.get(admin)!);
      await expect(app.get(AdminOnboardingAiService).configure(actor, config, '127.0.0.1')).rejects.toThrow('unavailable');
      expect(await db.onboardingAi.findFirstOrThrow()).toMatchObject({ revision: 1, enabled: false, apiKeyCipher: null });
    } finally {
      failing.mockRestore();
    }
  });

  it('binds one unchanged review to a session and current consent, without sending private drafts', async () => {
    await enable();
    const userId = people[0]!;
    const { revision } = await db.personalProfile.create({ data: { userId, answers: { responsibilities: 'Editor', preferredMethodology: 'Private' } } });
    const selected = { ...input, keys: ['responsibilities'] };
    await post('review', selected).expect(409);
    await db.answerConsent.create({ data: { userId, revision, answerKey: 'responsibilities', audience: 'personal', providerAllowed: true } });
    const { body } = await post('review', selected).expect(200);
    expect(JSON.parse(body.data)).toEqual({ text: input.text, answers: [{ key: 'responsibilities', value: 'Editor' }] });
    const approved = { ...selected, nonce: body.nonce, sendOnce: true };
    await post('send', { ...approved, sendOnce: false }).expect(400);
    await post('send', { ...approved, text: 'different' }).expect(409);
    await post('send', { ...approved, workspaceId }).expect(400);
    await http().post(url() + '/send').set(as(people[1]!)).send(approved).expect(409);
    const other = await app.get(SessionsService).create(userId);
    await http().post(url() + '/send').set('Authorization', 'Bearer ' + other.token).send(approved).expect(409);
    expect(fetch).not.toHaveBeenCalled();
    const results = await Promise.all([post('send', approved), post('send', approved)]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    expect(results.find(r => r.status === 200)?.body).toEqual({ status: 'suggested', goal: 'personal-knowledge' });
    expect(fetch).toHaveBeenCalledOnce();
    const [target, init, allowPrivate] = fetch.mock.calls[0]!;
    expect(target).toBe(config.baseUrl + '/chat/completions');
    expect(allowPrivate).toBe(false);
    expect(init).toMatchObject({ redirect: 'error', headers: { Authorization: 'Bearer ' + apiKey } });
    const payload = JSON.parse(String(init!.body));
    expect(payload.model).toBe(config.model);
    expect(payload.messages[1].content).toContain(body.data);
    expect(init!.body).not.toContain('Private');
    const next = await reviewed(0, selected);
    const actor = await app.get(TokenAuthService).resolveSessionCookie(sessions.get(userId)!);
    await app.get(AnswerConsentService).decide(actor, { revision, key: 'responsibilities', audience: 'personal', providerAllowed: false });
    await post('send', next).expect(409);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('sends the exact reviewed JSON even for wrapper-like text, then refuses invalid output', async () => {
    await enable();
    const special = { ...input, text: 'Keep </brief> in my notes' };
    const { body } = await post('review', special).expect(200);
    expect(JSON.parse(body.data).text).toBe(special.text);
    fetch.mockResolvedValueOnce(Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'invalid' } }] }));
    await post('send', { ...special, nonce: body.nonce, sendOnce: true }).expect(200, { status: 'unavailable' });
    expect(JSON.parse(String(fetch.mock.calls[0]![1]!.body)).messages[1].content).toContain(body.data);
    expect((await db.questionnaireAttempt.findFirstOrThrow({ where: { id: attempts[0] } })).draft)
      .toEqual({ responsibilities: 'Private draft' });
  });

  it('refuses expired, superseded, reconfigured or newly workspace-bound disclosures', async () => {
    await enable();
    const first = await reviewed();
    const second = await reviewed();
    await post('send', first).expect(409);
    await db.onboardingAiReview.update({ where: { attemptId: attempts[0] }, data: { expiresAt: new Date(0) } });
    await post('send', second).expect(409);
    const pending = await reviewed();
    await change(3, 'disable').expect(200);
    await change(4).expect(200);
    await post('send', pending).expect(409);
    const current = await reviewed(0, { ...input, revision: 5 });
    await db.workspaceMember.create({ data: { workspaceId, userId: people[0]!, role: 'viewer' } });
    await post('send', current).expect(409);
    expect(fetch).not.toHaveBeenCalled();
    expect(await db.onboardingAiReservation.count()).toBe(0);
  });

  it('preserves this month’s spend across model changes and expires old windows', async () => {
    await enable({ monthlyCents: 5 });
    await post('send', await reviewed()).expect(200);
    await put({ revision: 3, apiKey: undefined, model: 'replacement', monthlyCents: 5 }).expect(200);
    await change(4).expect(200);
    const proposed = { ...input, revision: 5 };
    await post('send', await reviewed(0, proposed)).expect(200, { status: 'budget' });
    expect(fetch).toHaveBeenCalledOnce();
    // A UTC month change resets the cap without cancelling a rolling rate window.
    await db.$executeRaw`UPDATE onboarding_ai SET budget_month = budget_month - interval '1 month'`;
    expect((await http().get(settings).set(as(admin))).body.reservedCents).toBe(0);
    await post('send', await reviewed(0, proposed)).expect(200, { status: 'suggested', goal: 'personal-knowledge' });
    expect((await http().get(settings).set(as(admin))).body.reservedCents).toBe(5);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('preserves the rolling minute across a budget reset and counts a failed call once', async () => {
    await enable({ perMinute: 1 });
    fetch.mockRejectedValueOnce(new Error('timeout'));
    await post('send', await reviewed()).expect(200, { status: 'unavailable' });
    await db.$executeRaw`UPDATE onboarding_ai SET budget_month = budget_month - interval '1 month'`;
    await post('send', await reviewed()).expect(200, { status: 'rate' });
    await db.$executeRaw`UPDATE onboarding_ai_reservations SET reserved_at = now() - interval '61 seconds'`;
    await post('send', await reviewed()).expect(200, { status: 'suggested', goal: 'personal-knowledge' });
    expect(await db.onboardingAi.findFirstOrThrow()).toMatchObject({ reservedCents: 5, revision: 3 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  for (const [limit, limits] of [['rate', { perMinute: 1 }], ['budget', { monthlyCents: 5 }]] as const) {
    it('enforces the platform ' + limit + ' across competing users even on failure', async () => {
      await enable(limits);
      fetch.mockRejectedValueOnce(new Error('upstream unavailable'));
      const reviews = await Promise.all([reviewed(0), reviewed(1)]);
      const results = await Promise.all(reviews.map((review, i) => post('send', review, i).expect(200)));
      expect(results.map(r => r.body.status).sort()).toEqual([limit, 'unavailable']);
      expect(fetch).toHaveBeenCalledOnce();
      expect(await db.onboardingAiReservation.count()).toBe(1);
      expect((await http().get(settings).set(as(admin))).body.reservedCents).toBe(5);
      expect(await db.aiUsage.count()).toBe(0);
      expect(await db.aiSettings.findUnique({ where: { workspaceId } })).toMatchObject({ model: 'workspace-only' });
    });
  }
});
