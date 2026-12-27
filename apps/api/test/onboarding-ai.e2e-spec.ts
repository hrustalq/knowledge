import { randomBytes, randomUUID } from 'node:crypto';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminOnboardingAiController } from '../src/admin/admin-onboarding-ai.controller.js';
import { AdminOnboardingAiService } from '../src/admin/admin-onboarding-ai.service.js';
import { AgentRegistryService } from '../src/agents/agent-registry.service.js';
import { AiConfigService } from '../src/ai/ai-config.service.js';
import { AiUsageService } from '../src/ai/ai-usage.service.js';
import { AiModelsService } from '../src/ai/ai-models.service.js';
import { SourcePolicyService } from '../src/ai/source-policy.service.js';
import { AccessService } from '../src/auth/access.service.js';
import { AuthPolicyService } from '../src/auth/auth-policy.service.js';
import { CapabilitiesService } from '../src/auth/capabilities.service.js';
import { CapabilityResources } from '../src/auth/capability-resources.js';
import { EditingPolicyService } from '../src/auth/editing-policy.service.js';
import { FeaturesService } from '../src/auth/features.service.js';
import { PersonalizationService } from '../src/auth/personalization.service.js';
import { QuestionnaireAttemptService } from '../src/auth/questionnaire-attempt.service.js';
import { NoteSettingsService } from '../src/notes/note-settings.service.js';
import { AccessCacheService } from '../src/permissions/access-cache.service.js';
import { AccessPoliciesService } from '../src/permissions/access-policies.service.js';
import { AccessPolicyRegistry } from '../src/permissions/access-policy.js';
import { PermissionService } from '../src/permissions/permission.service.js';
import { PermissionsResolver } from '../src/permissions/permissions.resolver.js';
import { PublishingSettingsService } from '../src/publishing/publishing-settings.service.js';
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
describe.skipIf(process.env.ONBOARDING_AI_EMPTY_DB !== 'yes')('optional onboarding AI (#2057, #2058)', () => {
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
  const input = { revision: 3, attemptRevision: '', text: 'Write a manual', keys: [] as string[] };
  const post = (part: string, body: object, i = 0) => http().post(url(i) + '/' + part).set(as(people[i]!)).send(body);
  async function enable(limits = {}) {
    await put(limits).expect(200);
    await change(2).expect(200);
  }
  async function draftRevision(i = 0) {
    return (await db.questionnaireAttempt.findUniqueOrThrow({ where: { id: attempts[i] } })).revision;
  }
  async function reviewed(i = 0, selection = input) {
    selection = { ...selection, attemptRevision: await draftRevision(i) };
    const { body } = await post('review', selection, i).expect(200);
    return { ...selection, nonce: body.nonce, sendOnce: true };
  }
  const reset = async () => {
    await db.onboardingAi.update({ where: { id: 1 }, data: {
      revision: 1, budgetMonth: null, reservedCents: 0, enabled: false, apiKeyCipher: null, baseUrl: '', model: '', monthlyCents: 0, requestCents: 0, perMinute: 0,
    } });
    await db.onboardingAiReservation.deleteMany();
    await db.questionnaireAttempt.deleteMany({ where: { id: { in: attempts } } });
    await db.aiUsage.deleteMany({ where: { workspaceId } });
    await db.workspaceSettings.deleteMany({ where: { workspaceId } });
    await db.aiSettings.update({ where: { workspaceId }, data: {
      provider: 'deepseek', model: 'workspace-only', enforceBudget: false, chatModelId: null,
      pricePromptPerMTok: 2, priceCachedPerMTok: 1, priceCompletionPerMTok: 3,
    } });
    await db.workspaceMember.deleteMany({ where: { workspaceId } });
    await db.answerConsent.deleteMany({ where: { userId: { in: people } } });
    await db.personalProfile.deleteMany({ where: { userId: { in: people } } });
    await db.workspacePersonalization.deleteMany({ where: { workspaceId } });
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
          ACCESS_CACHE_TTL_MS: 60_000, ASSISTANT_PROVIDER: 'none', ASSISTANT_BASE_URL: '', ASSISTANT_TIMEOUT_MS: 2000,
          WEB_ACCESS_MODE: 'off', TRANSCRIPTION_PROVIDER: 'none', AUTH_MODE: 'api-key', AUTH_SESSION_TTL_HOURS: 24, SETTINGS_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
        }) },
        { provide: PlatformAccessPolicyService, useValue: platformPolicy({ requireVerifiedEmail: true }) },
        AgentRegistryService, AiConfigService, AiUsageService, AiModelsService, SourcePolicyService,
        AccessService, AuthPolicyService, EditingPolicyService, CapabilitiesService, CapabilityResources, FeaturesService, PersonalizationService,
        QuestionnaireAttemptService, QuestionnairePublications, NoteSettingsService, AccessCacheService, AccessPoliciesService,
        AccessPolicyRegistry, PermissionService, PermissionsResolver, PublishingSettingsService,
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
  });

  beforeEach(async () => {
    await reset();
    await db.questionnaireAttempt.createMany({ data: people.map((userId, i) => ({
      userId, id: attempts[i], publication: new QuestionnairePublications().current('person'), draft: { responsibilities: 'Private draft' },
    })) });
    input.attemptRevision = await draftRevision();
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

  it('requires the last acknowledged draft before review and rejects a later edit before disclosure', async () => {
    await enable();
    const where = { id: attempts[0] };
    const stale = await reviewed();
    const draft = { intentions: ['research'] };
    const updated = await db.questionnaireAttempt.update({ where, data: { draft, state: 'ready-for-review' } });
    await post('review', { ...input, attemptRevision: undefined }).expect(400);
    await post('review', input).expect(409);
    await post('send', stale).expect(409);
    await post('send', { ...stale, attemptRevision: updated.revision }).expect(409);
    expect(fetch).not.toHaveBeenCalled();
    expect(await db.onboardingAiReservation.count()).toBe(0);
    expect(await db.questionnaireAttempt.findUniqueOrThrow({ where })).toMatchObject({
      draft, state: 'ready-for-review', revision: updated.revision,
    });
  });

  it('suppresses the reply when the session ends during inference', async () => {
    await enable();
    const userId = people[0]!;
    const send = await reviewed();
    fetch.mockImplementationOnce(async () => {
      await db.session.updateMany({ where: { userId }, data: { revokedAt: new Date() } });
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"goal":"research"}' } }] });
    });
    try {
      await post('send', send).expect(200, { status: 'unavailable' });
      expect(fetch).toHaveBeenCalledOnce();
      expect(await draftRevision()).toBe(input.attemptRevision);
    } finally {
      sessions.set(userId, (await app.get(SessionsService).create(userId)).token);
    }
  });

  it('confirms only the reviewed goal once, preserving previous choices and never applying setup', async () => {
    await enable();
    const where = { id: attempts[0] };
    await db.questionnaireAttempt.update({ where, data: { draft: { intentions: ['research'] } } });
    const send = await reviewed();
    const accept = { nonce: send.nonce, goal: 'personal-knowledge', accept: true };
    await post('confirm', accept).expect(409);
    await post('send', send).expect(200, { status: 'suggested', goal: accept.goal });
    expect((await db.questionnaireAttempt.findUniqueOrThrow({ where })).draft).toEqual({ intentions: ['research'] });
    await post('confirm', { ...accept, accept: false }).expect(400);
    await post('confirm', { ...accept, goal: 'meetings' }).expect(409);
    const confirmed = await post('confirm', accept).expect(200);
    expect(confirmed.body).toMatchObject({ draft: { intentions: ['research', accept.goal] }, state: 'in-progress' });
    await post('confirm', accept).expect(409);
    expect(await db.personalProfile.count()).toBe(0);
    expect(fetch).toHaveBeenCalledOnce();
  });

  const scoped = () => url() + '/workspaces/' + workspaceId;
  const workspacePost = (part: string, data: object) => http().post(scoped() + '/' + part).set(as(people[0]!)).send(data);
  const workspaceOffer = () => http().get(scoped()).set(as(people[0]!));
  async function join(role = 'viewer') {
    await db.workspaceMember.create({ data: { workspaceId, userId: people[0]!, role } });
  }
  async function workspaceReview(kind = 'goal') {
    const { body: { provider } } = await workspaceOffer().expect(200);
    expect(provider.model).toBe('workspace-only');
    const data = { ...input, kind, attemptRevision: await draftRevision(), revision: provider.revision };
    const { body: review } = await workspacePost('review', data).expect(200);
    expect(review.data).toBe(JSON.stringify({ text: input.text, answers: [] }));
    return { ...data, nonce: review.nonce, sendOnce: true };
  }
  const toolResponse = (capabilityId = 'usage-analytics') => Response.json({
    choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ capabilityId }) } }],
    usage: { prompt_tokens: 22, prompt_tokens_details: { cached_tokens: 10 }, completion_tokens: 8, total_tokens: 30 },
  });

  it('routes only to the selected workspace, meters its tokens and checks its own budget', async () => {
    await enable();
    await join();
    await http().get(url()).set(as(people[0]!)).expect(200, { provider: null, answers: [] });
    const sent = await workspaceReview('tool');
    fetch.mockResolvedValueOnce(toolResponse('search'));
    await workspacePost('send', sent).expect(200, { status: 'suggested', capabilityId: 'search' });
    const [target, request] = fetch.mock.calls[0]!;
    expect(target).not.toContain(config.baseUrl);
    expect(request!.body).toContain('workspace-only');
    expect(request!.body).not.toContain('Private draft');
    expect(JSON.stringify(request)).not.toContain(apiKey);
    // 12 regular prompt tokens at 2, 10 cached at 1, and 8 completion tokens at 3.
    expect(await db.aiUsage.findMany()).toMatchObject([{ workspaceId, userId: people[0], totalTokens: 30, estimated: false, costMicros: 58 }]);
    const confirmed = await workspacePost('confirm', { nonce: sent.nonce, accept: true, capabilityId: 'search' }).expect(200);
    expect(confirmed.body.draft).toEqual({ responsibilities: 'Private draft', 'search-interest': 'interested' });
    await db.aiSettings.update({ where: { workspaceId }, data: { enforceBudget: true, workspaceMonthlyTokenBudget: 30 } });
    const blocked = await workspaceReview();
    await workspacePost('send', blocked).expect(200, { status: 'budget' });
    await workspacePost('send', blocked).expect(409);
    expect(fetch).toHaveBeenCalledOnce();
    expect(await db.onboardingAiReservation.count()).toBe(0);
    expect((await db.onboardingAi.findFirstOrThrow()).reservedCents).toBe(0);
  });

  it('rechecks permissions after receiving output and at acceptance, including a newly disabled tool', async () => {
    await join('admin');
    const send = await workspaceReview('tool');
    fetch.mockResolvedValueOnce(toolResponse());
    await workspacePost('send', send).expect(200, { status: 'suggested', capabilityId: 'usage-analytics' });
    await db.workspaceSettings.create({ data: { workspaceId, disabledFeatures: ['analytics'] } });
    await workspacePost('confirm', { nonce: send.nonce, accept: true, capabilityId: 'usage-analytics' }).expect(409);
    await db.workspaceSettings.delete({ where: { workspaceId } });
    const pending = await workspaceReview('tool');
    fetch.mockImplementationOnce(async () => {
      await db.workspaceMember.updateMany({ where: { workspaceId }, data: { role: 'viewer' } });
      return toolResponse();
    });
    await workspacePost('send', pending).expect(200, { status: 'unavailable' });
    expect((await db.questionnaireAttempt.findUniqueOrThrow({ where: { id: attempts[0] } })).draft)
      .toEqual({ responsibilities: 'Private draft' });
  });

  it('withdrawal invalidates workspace reviews and previously displayed proposals', async () => {
    await join();
    const userId = people[0]!;
    const { revision } = await db.personalProfile.create({ data: { userId, answers: { responsibilities: 'Editor' } } });
    await db.answerConsent.create({ data: { userId, revision, answerKey: 'responsibilities', audience: 'personal', providerAllowed: true } });
    const { body: { provider } } = await workspaceOffer().expect(200);
    const selected = { ...input, revision: provider.revision, keys: ['responsibilities'] };
    const { body } = await workspacePost('review', selected).expect(200);
    const actor = await app.get(TokenAuthService).resolveSessionCookie(sessions.get(userId)!);
    const changeConsent = (revision: string, providerAllowed: boolean) => app.get(AnswerConsentService)
      .decide(actor, { revision, key: 'responsibilities', audience: 'personal', providerAllowed });
    const withdrawn = await changeConsent(revision, false);
    await workspacePost('send', { ...selected, nonce: body.nonce, sendOnce: true }).expect(409);
    expect(fetch).not.toHaveBeenCalled();
    const granted = await changeConsent(withdrawn.revision!, true);
    const { body: { nonce } } = await workspacePost('review', selected).expect(200);
    await workspacePost('send', { ...selected, nonce, sendOnce: true }).expect(200, { status: 'suggested', goal: 'personal-knowledge' });
    await changeConsent(granted.revision!, false);
    await workspacePost('confirm', { nonce, goal: 'personal-knowledge', accept: true }).expect(409);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('rejects a valid catalogue ID excluded from the pinned form or already answered', async () => {
    await join();
    const publication = new QuestionnairePublications().current('person');
    const where = { id: attempts[0] };
    await db.questionnaireAttempt.delete({ where });
    await db.questionnaireAttempt.create({ data: {
      id: attempts[0], userId: people[0]!, draft: { 'ai-chat-interest': 'later' },
      publication: {
        ...publication, quick: publication.quick.filter(id => id !== 'search-interest'),
        form: { ...publication.form, questions: publication.form.questions.filter(q => q.id !== 'search-interest') },
      },
    } });
    for (const id of ['search', 'ai-chat']) {
      fetch.mockResolvedValueOnce(toolResponse(id));
      await workspacePost('send', await workspaceReview('tool')).expect(200, { status: 'unavailable' });
    }
    expect((await db.questionnaireAttempt.findUniqueOrThrow({ where })).draft).toEqual({ 'ai-chat-interest': 'later' });
  });

  it('keeps local answers in their own scope and respects a previously hidden preference', async () => {
    await join();
    const userId = people[0]!;
    const personal = await db.personalProfile.create({ data: { userId, answers: { responsibilities: 'Editor' } } });
    const local = await db.workspacePersonalization.create({ data: {
      userId, workspaceId, overrides: { interests: [{ capabilityId: 'search', interest: 'later' }] },
    } });
    await db.answerConsent.createMany({ data: [
      { userId, revision: personal.revision, answerKey: 'responsibilities', audience: 'personal', providerAllowed: true },
      { userId, revision: local.revision, answerKey: 'interests.search', audience: 'personal', workspaceId, providerAllowed: true },
    ] });
    await db.questionnaireAttempt.delete({ where: { id: attempts[0] } });
    await db.questionnaireAttempt.create({ data: {
      id: attempts[0], userId, workspaceId, publication: new QuestionnairePublications().current('person-in-workspace'),
    } });
    const { body } = await workspaceOffer().expect(200);
    expect(body.answers).toEqual([{ key: 'interests.search', value: 'later' }]);
    await workspacePost('review', { ...input, attemptRevision: await draftRevision(), revision: body.provider.revision, keys: ['responsibilities'] }).expect(409);
    fetch.mockResolvedValueOnce(toolResponse('search'));
    await workspacePost('send', await workspaceReview('tool')).expect(200, { status: 'unavailable' });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]![1]!.body).not.toContain('Editor');
  });

  it('discards a late completion after a newer review without cancelling the new selection', async () => {
    await enable();
    const first = await reviewed();
    let replacement: Awaited<ReturnType<typeof reviewed>> | undefined;
    fetch.mockImplementationOnce(async () => {
      replacement = await reviewed();
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"goal":"research"}' } }] });
    });
    await post('send', first).expect(200, { status: 'unavailable' });
    await post('confirm', { nonce: first.nonce, accept: true, goal: 'research' }).expect(409);
    await post('send', replacement!).expect(200, { status: 'suggested', goal: 'personal-knowledge' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('never falls back after model replacement, unavailable route, policy change or lost access', async () => {
    await enable();
    await join();
    const sent = await workspaceReview();
    await db.aiSettings.update({ where: { workspaceId }, data: { model: 'changed' } });
    await workspacePost('send', sent).expect(409);
    await db.aiSettings.update({ where: { workspaceId }, data: { chatModelId: randomUUID() } });
    await workspaceOffer().expect(200, { provider: null, answers: [] });
    await db.aiSettings.update({ where: { workspaceId }, data: { chatModelId: null } });
    await db.workspaceSettings.create({ data: { workspaceId, disabledFeatures: ['assistant'] } });
    await workspacePost('send', sent).expect(404);
    await db.workspaceMember.deleteMany({ where: { workspaceId } });
    await workspacePost('send', sent).expect(403);
    await post('send', { ...sent, revision: 3 }).expect(409);
    expect(fetch).not.toHaveBeenCalled();
  });
});
