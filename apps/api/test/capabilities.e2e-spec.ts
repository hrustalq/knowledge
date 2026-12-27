import { randomUUID } from 'node:crypto';
import { type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CAPABILITY_IDS, type CapabilityAvailabilityResponse, type CapabilityId, type QuestionnaireAttemptResponse } from '@knowledge/contracts';
import { WorkspacesController } from '../src/workspaces/workspaces.controller.js';
import { WorkspaceDiscoveryController } from '../src/workspaces/workspace-discovery.controller.js';
import { ActivityService } from '../src/activity/activity.service.js';
import { AgentRegistryService } from '../src/agents/agent-registry.service.js';
import { AiConfigService } from '../src/ai/ai-config.service.js';
import { AiReadableService } from '../src/ai-readable/ai-readable.service.js';
import { AnalyticsRecorder } from '../src/analytics/analytics.recorder.js';
import { AccessService } from '../src/auth/access.service.js';
import { AclGuard } from '../src/auth/acl.guard.js';
import { AuditService } from '../src/auth/audit.service.js';
import { AuthPolicyService } from '../src/auth/auth-policy.service.js';
import { mintToken } from '../src/auth/auth-tokens.js';
import { AuthGuard } from '../src/auth/auth.guard.js';
import { CapabilitiesController } from '../src/auth/capabilities.controller.js';
import { CapabilitiesService } from '../src/auth/capabilities.service.js';
import { CapabilityResources } from '../src/auth/capability-resources.js';
import { EditingPolicyService } from '../src/auth/editing-policy.service.js';
import { FeaturesService } from '../src/auth/features.service.js';
import { PersonalizationController } from '../src/auth/personalization.controller.js';
import { PersonalizationService } from '../src/auth/personalization.service.js';
import { PlatformAccessPolicyService } from '../src/auth/platform-access-policy.service.js';
import { OnboardingRequestsService } from '../src/auth/onboarding-requests.service.js';
import { QuestionnaireAttemptService } from '../src/auth/questionnaire-attempt.service.js';
import { QuestionnaireAttemptController } from '../src/auth/questionnaire-attempt.controller.js';
import { QuestionnairePublications } from '../src/auth/questionnaire-publication.js';
import { WorkspaceOnboardingController } from '../src/auth/workspace-onboarding.controller.js';
import { WorkspaceOnboardingService } from '../src/auth/workspace-onboarding.service.js';
import { SessionsService } from '../src/auth/sessions.service.js';
import { TokenAuthService } from '../src/auth/token-auth.service.js';
import { HttpCacheInterceptor } from '../src/common/http-cache.js';
import { McpService } from '../src/mcp/mcp.service.js';
import { NoteSettingsService } from '../src/notes/note-settings.service.js';
import { AccessCacheService } from '../src/permissions/access-cache.service.js';
import { AccessPoliciesService } from '../src/permissions/access-policies.service.js';
import { AccessPolicyRegistry } from '../src/permissions/access-policy.js';
import { PermissionService } from '../src/permissions/permission.service.js';
import { PermissionsResolver } from '../src/permissions/permissions.resolver.js';
import { createPrismaService, PrismaService } from '../src/prisma/prisma.service.js';
import { PublishingSettingsService } from '../src/publishing/publishing-settings.service.js';
import { WorkflowProducer } from '../src/workflows/workflow.producer.js';
import { WorkflowsController } from '../src/workflows/workflows.controller.js';
import { WorkflowsService } from '../src/workflows/workflows.service.js';
import { platformPolicy } from './auth-policy-fakes.js';

// Only PostgreSQL. The same workspace, person, workflow and feature switch drive the
// private answers, direct REST requests and an already connected MCP client.
describe('capability availability (#2028)', () => {
  const db = createPrismaService();
  const [alice, bob, waiting, admin] = Array.from({ length: 4 }, () => randomUUID());
  const people = [alice, bob, waiting, admin];
  const [one, two, project, other, page] = Array.from({ length: 5 }, () => randomUUID());
  const workflowSpace = randomUUID();
  const ssoSpace = randomUUID();
  const draftSpaces = [randomUUID(), randomUUID()];
  const lockSpace = randomUUID();
  const policySpace = randomUUID();
  const spaces = [policySpace, lockSpace, ...draftSpaces, one, two, workflowSpace, ssoSpace];
  const sessions = new Map<string, string>();
  const { token, tokenHash } = mintToken('kn_');
  const base = '/v1/me/personalization';
  const local = (workspace: string) => base + '/workspaces/' + workspace;
  const policy = platformPolicy({ requireVerifiedEmail: true, workspaceCreation: 'admin-only' });
  let app: INestApplication;
  const as = (id: string) => ({ Authorization: 'Bearer ' + (sessions.get(id) ?? id) });
  const http = () => request(app.getHttpServer());
  const preview = async (person: string, workspace?: string, projectId?: string) => {
    const path = (workspace ? local(workspace) : base) + '/capabilities';
    const response = await http().get(path).query({ projectId }).set(as(person)).expect(200).expect('Cache-Control', 'no-store');
    const data = response.body as CapabilityAvailabilityResponse;
    expect(data.capabilities.map(c => c.capabilityId)).toEqual(CAPABILITY_IDS);
    expect(response.text).not.toContain('private responsibilities');
    return (id: CapabilityId) => data.capabilities.find(c => c.capabilityId === id)!;
  };

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      controllers: [QuestionnaireAttemptController, WorkspaceOnboardingController, WorkspacesController, WorkspaceDiscoveryController, CapabilitiesController, PersonalizationController, WorkflowsController],
      providers: [
        { provide: PrismaService, useValue: db },
        { provide: ConfigService, useValue: new ConfigService({
          AUTH_MODE: 'api-key', AUTH_SSO_ENABLED: true, AUTH_SESSION_TTL_HOURS: 24, ACCESS_CACHE_TTL_MS: 60_000,
          WEB_SOURCES_ENABLED: false, NOTES_ENABLED: true, GIT_REMOTE_ENABLED: true, PUBLIC_SHARING_ENABLED: true,
          PUBLIC_SITES_ENABLED: false, TRANSCRIPTION_PROVIDER: 'none',
        }) },
        { provide: PlatformAccessPolicyService, useValue: policy },
        { provide: AiConfigService, useValue: {
          captureSettings: async () => ({ enabled: { effective: true } }),
          resolveFor: async () => ({ enabled: false }),
        } },
        { provide: AiReadableService, useValue: { enabled: () => false } },
        { provide: AuditService, useValue: { record: vi.fn() } },
        { provide: ActivityService, useValue: { record: vi.fn() } },
        { provide: WorkflowProducer, useValue: { enqueue: vi.fn() } },
        AccessPoliciesService, AccessPolicyRegistry, WorkspaceOnboardingService, QuestionnairePublications,
        QuestionnaireAttemptService, OnboardingRequestsService,
        { provide: AnalyticsRecorder, useValue: { toolCall: vi.fn() } },
        AgentRegistryService, PersonalizationService, CapabilitiesService, CapabilityResources, NoteSettingsService,
        TokenAuthService, SessionsService, AuthPolicyService, AccessService, PermissionService, AccessCacheService,
        PermissionsResolver, EditingPolicyService, FeaturesService, PublishingSettingsService, WorkflowsService, McpService,
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: AclGuard },
        { provide: APP_INTERCEPTOR, useClass: HttpCacheInterceptor },
      ],
    }).useMocker(() => ({})).compile();
    app = mod.createNestApplication({ rawBody: true });
    await app.init();
    for (const id of people) {
      await db.user.create({ data: { id, displayName: id, email: id + '@example.test', isAdmin: id === admin, emailVerifiedAt: new Date() } });
      sessions.set(id, (await app.get(SessionsService).create(id)).token);
    }
    await db.apiKey.create({ data: { userId: alice, name: 'tool', scope: 'write', keyHash: tokenHash, prefix: token.slice(0, 11) } });
    for (const id of spaces) {
      await db.workspace.create({ data: { id, name: id } });
      await db.workspaceMember.createMany({ data: [
        { workspaceId: id, userId: alice, role: 'editor' },
        { workspaceId: id, userId: bob, role: 'viewer' },
      ] });
    }
    await db.project.create({ data: { id: project, name: project, workspaceId: one } });
    await db.project.create({ data: { id: other, name: other, workspaceId: two } });
  });

  afterAll(async () => {
    const where = { userId: { in: people } };
    const workspaces = { workspaceId: { in: spaces } };
    await db.accessGrant.deleteMany({ where: workspaces });
    await db.aiAgent.deleteMany({ where: workspaces });
    await db.workflowRun.deleteMany({ where: workspaces });
    await db.workflowDefinition.deleteMany({ where: workspaces });
    await db.documentBranch.deleteMany({ where: { document: workspaces } });
    await db.document.deleteMany({ where: workspaces });
    await db.project.deleteMany({ where: workspaces });
    await db.publishingSettings.deleteMany({ where: workspaces });
    await db.questionnaireAttempt.deleteMany({ where: workspaces });
    await db.workspaceOnboardingDraft.deleteMany({ where: workspaces });
    await db.workspaceSettings.deleteMany({ where: workspaces });
    await db.workspacePersonalization.deleteMany({ where });
    await db.personalProfile.deleteMany({ where });
    await db.workspaceMember.deleteMany({ where });
    await db.session.deleteMany({ where });
    await db.apiKey.deleteMany({ where });
    await db.identityProvider.deleteMany({ where: workspaces });
    await db.workspace.deleteMany({ where: { id: { in: spaces } } });
    await db.user.deleteMany({ where: { id: { in: people } } });
    await app?.close();
  });

  it('isolates workspace onboarding edits and rechecks both admin membership and capability ceilings (#2054)', async () => {
    const [a, b] = draftSpaces;
    const url = (id: string) => '/v1/workspaces/' + id + '/onboarding';
    const read = (id: string) => http().get(url(id)).set(as(alice)).expect('Cache-Control', 'no-store').expect(200);
    const save = (id: string, body: object) => http().put(url(id)).set(as(alice)).send(body);
    for (const user of [admin, waiting, alice, bob, token]) {
      const refusal = user === token ? 403 : 404;
      await http().get(url(a)).set(as(user)).expect(refusal);
      await http().put(url(a)).set(as(user)).send({}).expect(refusal);
    }
    await db.workspaceMember.updateMany({ where: { userId: alice, workspaceId: { in: draftSpaces } }, data: { role: 'admin' } });
    await http().get(url(a)).set(as(token)).expect(403);
    await http().put(local(a)).set(as(bob)).send({ interests: [{ capabilityId: 'search', interest: 'essential' }] }).expect(200);
    const start = (user: string) => http().post(local(a) + '/attempts').set(as(user)).send({}).expect(200);
    const before: QuestionnaireAttemptResponse = (await start(bob)).body;
    const inherited = ({ form, active }: QuestionnaireAttemptResponse) => ({
      version: form.version,
      questions: form.questions.flatMap(q => q.type === 'choice' && active.includes(q.id)
        ? [{ prompt: q.prompt, audience: q.audience, options: q.options.map(o => o.label) }] : []),
    });
    const profiles = vi.spyOn(app.get(PersonalizationService), 'profile');
    const overrides = vi.spyOn(app.get(PersonalizationService), 'workspace');
    try {
      const first = (await read(a)).body;
      expect(first.revision).toBeNull();
      expect(first.inherited).toEqual(inherited(before));
      for (const id of ['connected-clients', 'personal-notes']) {
        const question = before.form.questions.find(q => q.key === 'interests.' + id);
        expect(before.active).toContain(question?.id);
        expect(first.capabilities).not.toContain(id);
      }
      expect(first.capabilities).toContain('git-remote');
      expect(await db.workspaceOnboardingDraft.count({ where: { workspaceId: a } })).toBe(0);
      const label = { en: 'A only', ru: 'Только А' };
      const content = {
        welcome: label, resources: [{ label, url: 'https://a.example.test/guide' }],
        questions: [{ label }], tasks: [{ label, capabilityId: 'git-remote' }],
      };
      const edit = { revision: null, content };
      for (const extra of [{ workspaceId: b }, { inherited: {} }, { rules: [] }, { answers: [] }]) {
        await save(a, { ...edit, ...extra }).expect(400);
      }
      await save(a, { ...edit, content: { ...content, questions: [{ label, audience: 'workspace' }] } }).expect(400);
      for (const capabilityId of ['web-sources', 'published-sites', 'personal-notes']) {
        expect(first.capabilities).not.toContain(capabilityId);
        await save(a, { ...edit, content: { ...content, tasks: [{ label, capabilityId }] } }).expect(400);
      }
      const create = await Promise.all([save(a, edit), save(a, edit)]);
      expect(create.map(r => r.status).sort()).toEqual([200, 409]);
      const saved = create.find(r => r.status === 200)!.body;
      expect(saved).toEqual({ ...first, revision: expect.any(String), content });
      expect((await read(a)).body).toEqual(saved);
      expect((await start(bob)).body).toEqual(before);
      expect((await start(alice)).body.form).toEqual(before.form);
      const update = { ...edit, revision: saved.revision };
      await save(b, update).expect(409);
      expect((await read(b)).body).toEqual(first);
      const race = await Promise.all([save(a, update), save(a, update)]);
      expect(race.map(r => r.status).sort()).toEqual([200, 409]);
      const revision = race.find(r => r.status === 200)!.body.revision;
      await db.workspaceSettings.create({ data: { workspaceId: a, disabledFeatures: ['git'] } });
      await save(a, { revision, content }).expect(400);
      const restricted = (await read(a)).body;
      expect(restricted.capabilities).not.toContain('git-remote');
      expect(restricted.inherited).toEqual(inherited((await start(bob)).body));
      expect(restricted.inherited.questions.length).toBeLessThan(first.inherited.questions.length);
      expect(restricted.revision).toBe(revision);
      await save(a, { revision, content: first.content }).expect(200);
      expect(profiles).not.toHaveBeenCalled();
      expect(overrides).not.toHaveBeenCalled();
      await db.workspaceMember.delete({ where: { workspaceId_userId: { workspaceId: a, userId: alice } } });
      await http().get(url(a)).set(as(alice)).expect(404);
      await save(a, edit).expect(404);
      expect((await read(b)).body).toEqual(first);
    } finally {
      profiles.mockRestore();
      overrides.mockRestore();
    }
  });

  it('uses one feature snapshot when Git is disabled during a draft save (#2054)', async () => {
    const workspaceId = policySpace;
    await db.workspaceMember.update({
      where: { workspaceId_userId: { workspaceId, userId: alice } }, data: { role: 'admin' },
    });
    const url = '/v1/workspaces/' + workspaceId + '/onboarding';
    const read = async () => (await http().get(url).set(as(alice)).expect(200)).body;
    const before = await read();
    expect(before.capabilities).toContain('git-remote');
    const tasks = [{ capabilityId: 'git-remote', label: { en: 'Git', ru: 'Git' } }];
    const content = { ...before.content, tasks };
    const service = app.get(CapabilitiesService);
    const options = service.workspaceOptions.bind(service);
    const flip = vi.spyOn(service, 'workspaceOptions').mockImplementationOnce(async (actor, id) => {
      const snapshot = await options(actor, id);
      // Commit the policy change independently before inherited questions render.
      await db.$transaction(tx => tx.workspaceSettings.create({ data: { workspaceId, disabledFeatures: ['git'] } }));
      return snapshot;
    });
    try {
      const { body: saved } = await http().put(url).set(as(alice)).send({ revision: null, content }).expect(200);
      expect(saved.capabilities).toEqual(before.capabilities);
      expect(saved.inherited).toEqual(before.inherited);
      const after = await read();
      expect(after.capabilities).not.toContain('git-remote');
      expect(after.inherited.questions.length).toBeLessThan(saved.inherited.questions.length);
      await http().put(url).set(as(alice)).send({ revision: saved.revision, content }).expect(400);
    } finally {
      flip.mockRestore();
    }
  });

  it('holds membership and session through the draft write and rolls back atomically (#2054)', async () => {
    const workspaceId = lockSpace;
    const member = { workspaceId, userId: alice };
    await db.workspaceMember.update({ where: { workspaceId_userId: member }, data: { role: 'admin' } });
    const { token, session } = await app.get(SessionsService).create(alice);
    const actor = await app.get(TokenAuthService).resolve(token);
    const service = app.get(WorkspaceOnboardingService);
    const edit = { revision: null, content: (await service.read(actor, workspaceId)).content };
    const rollback = new Error('abort after writing');
    const revocations: Promise<unknown>[] = [];
    // Pause the service's own transaction immediately before commit.
    const transact = db.withTransaction.bind(db);
    const boundary = vi.spyOn(db, 'withTransaction').mockImplementationOnce(fn =>
      transact(async () => {
        await fn();
        expect(await db.workspaceOnboardingDraft.findUnique({ where: { workspaceId } })).not.toBeNull();
        // Independent connections must wait on this exact transaction, even after the write.
        revocations.push(
          db.$transaction(tx => tx.session.update({ where: { id: session.id }, data: { revokedAt: new Date() } })),
          db.$transaction(tx => tx.workspaceMember.delete({ where: { workspaceId_userId: member } })),
        );
        await vi.waitFor(async () => {
          const blocked = await db.$queryRaw`
            SELECT DISTINCT pid FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
          `;
          expect(blocked).toHaveLength(2);
        }, { timeout: 3000 });
        throw rollback;
      }),
    );
    try {
      await expect(service.save(actor, workspaceId, edit)).rejects.toBe(rollback);
    } finally {
      boundary.mockRestore();
      await Promise.all(revocations);
    }
    await expect(service.save(actor, workspaceId, edit)).rejects.toMatchObject({ status: 403 });
    expect(await db.workspaceOnboardingDraft.findUnique({ where: { workspaceId } })).toBeNull();
  });

  it('hides private workspace existence and SSO settings from nonmembers on both route families', async () => {
    const unknown = randomUUID();
    const read = (id: string, suffix: string) => http().get('/v1/workspaces/' + id + '/' + suffix).set(as(waiting));
    const enforce = vi.spyOn(app.get(AuthPolicyService), 'enforce');
    try {
      for (const [route, status] of [['discovery', 404], ['features', 403]] as const) {
        const missing = await read(unknown, route).expect(status);
        const hidden = await read(one, route).expect(status);
        expect(JSON.stringify(hidden.body).replaceAll(one, unknown)).toBe(JSON.stringify(missing.body));
      }
      const principal = await app.get(TokenAuthService).resolve(sessions.get(waiting)!);
      const tools = app.get(McpService).guardFor(principal);
      for (const id of [one, unknown]) {
        await expect(tools.ws(id, 'viewer')).rejects.toMatchObject({ status: 403 });
        await expect(tools.pages(id)).rejects.toMatchObject({ status: 403 });
      }
      expect(enforce).not.toHaveBeenCalled();
    } finally {
      enforce.mockRestore();
    }
  });

  it('uses current creation policy before membership and refuses foreign contexts and API keys', async () => {
    const account = await preview(waiting);
    expect(account('connected-clients').status).toBe('enabled');
    expect(account('personal-notes')).toMatchObject({ reason: 'notes-enabled', actions: ['learn', 'enable-notes'] });
    expect(account('file-import')).toMatchObject({ reason: 'workspace', actions: ['learn'] });
    expect((await preview(admin))('file-import').actions).toContain('create-workspace');
    await http().get(local(one) + '/capabilities').set(as(waiting)).expect(403);
    await http().get(local(one) + '/capabilities').query({ projectId: other }).set(as(admin)).expect(404);
    await http().get(local(two) + '/capabilities').query({ projectId: 'bad' }).set(as(alice)).expect(400);
    for (const path of [base, local(one)]) await http().get(path + '/capabilities').set(as(token)).expect(403);
  });

  it('explains a rejected dependency alongside a missing prerequisite only in the selected workspace', async () => {
    const scoped = local(one) + '/recommendations';
    const personal = base + '/recommendations';
    for (const path of [personal, scoped]) await http().get(path).set(as(token)).expect(403);
    await http().get(scoped).set(as(waiting)).expect(403);
    await http().get(scoped).query({ projectId: other }).set(as(admin)).expect(404);
    await http().put(base).set(as(admin)).send({
      responsibilities: 'private responsibilities', interests: [{ capabilityId: 'api-reference', interest: 'interested' }],
    }).expect(200);
    const saved = await http().put(local(one)).set(as(admin)).send({ interests: [
      { capabilityId: 'api-testing', interest: 'essential' }, { capabilityId: 'api-reference', interest: 'not-relevant' },
    ] }).expect(200);
    const read = () => http().get(scoped).query({ projectId: project }).set(as(admin)).expect(200).expect('Cache-Control', 'no-store');
    const response = await read();
    expect(response.text).not.toContain('private responsibilities');
    expect(response.body).toMatchObject({
      suggestions: [], rejected: ['api-reference'],
      blocked: [{ capabilityId: 'api-testing', reason: 'http-operation', actions: ['learn'] }],
      conflicts: [{ kind: 'dependency', capabilityId: 'api-testing', requires: 'api-reference' }],
    });
    expect((await read()).body).toEqual(response.body);
    expect((await http().get(personal).set(as(admin)).expect(200)).body.rejected).toEqual([]);
    expect((await http().get(scoped).set(as(bob)).expect(200)).body.rejected).toEqual([]);
    // Simulate another API node disabling Tester while the local registry is warm.
    expect((await app.get(AgentRegistryService).resolve(one, 'tester')).enabled).toBe(true);
    const agent = await db.aiAgent.create({ data: { workspaceId: one, key: 'tester', builtIn: true, enabled: false } });
    try {
      expect((await read()).body.blocked).toMatchObject([{ capabilityId: 'api-testing', reason: 'workspace-policy' }]);
    } finally {
      await db.aiAgent.delete({ where: { id: agent.id } });
    }
    await http().get(local(one)).set(as(admin)).expect(200).expect('ETag', saved.headers.etag);
  });

  it('keeps a hidden setup reachable, including while missing a prerequisite, and enforces a real disablement', async () => {
    const interests = [{ capabilityId: 'workflows', interest: 'later' }];
    await http().put(base).set(as(alice)).send({ responsibilities: 'private responsibilities', interests }).expect(200);
    const principal = await app.get(TokenAuthService).resolve(token, { mcp: true });
    const { server } = app.get(McpService).buildServer(principal);
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0.0.0' });
    await server.connect(serverSide);
    await client.connect(clientSide);
    const list = () => http().get('/v1/workflows').query({ workspaceId: one }).set(as(alice));
    const tool = () => client.callTool({ name: 'knowledge_list_workflows', arguments: { workspaceId: one } });
    try {
      expect((await preview(alice, one, project))('workflows')).toMatchObject({
        status: 'missing-prerequisite', reason: 'page', hidden: true, actions: ['learn', 'write-page'],
      });
      await list().expect(200, { workflows: [] });
      expect((await tool()).isError).toBeFalsy();
      await db.document.create({ data: { id: page, workspaceId: one, projectId: project, title: 'Root', path: '/' + page + '/' } });
      expect((await preview(alice, one, project))('workflows')).toMatchObject({ reason: 'workflow', actions: ['learn'] });
      const input = { workspaceId: one, rootDocumentId: page, definitionId: randomUUID() };
      const start = () => http().post('/v1/workflows/runs').set(as(alice)).send(input);
      const runTool = () => client.callTool({ name: 'knowledge_start_workflow', arguments: input });
      await start().expect(404);
      expect((await runTool()).isError).toBe(true);
      await db.workflowDefinition.create({ data: {
        id: input.definitionId, workspaceId: one, projectId: project, name: 'Steps',
        graph: { steps: [{ id: 'check', kind: 'review', title: 'Check', next: [] }] },
      } });
      expect((await preview(alice, one, project))('workflows')).toMatchObject({
        status: 'enabled', hidden: true, actions: ['learn', 'setup', 'restore'],
      });
      expect((await list().expect(200)).body.workflows).toHaveLength(1);
      expect((await tool()).content).toEqual([expect.objectContaining({ text: expect.stringContaining('Steps') })]);
      await start().expect(201);
      // Use a second root so the one-live-run constraint does not block the MCP call.
      const second = await db.document.create({ data: { workspaceId: one, projectId: project, title: 'Second' } });
      input.rootDocumentId = second.id;
      expect((await runTool()).isError).toBeFalsy();
      expect((await preview(bob, one, project))('workflows')).toMatchObject({ hidden: false, status: 'denied', actions: ['learn'] });
      expect((await preview(admin, one, project))('workflows').hidden).toBe(false);
      const restored = await http().put(local(one)).set(as(alice)).send({
        interests: [{ capabilityId: 'workflows', interest: 'essential' }],
      }).expect(200);
      expect((await preview(alice, one, project))('workflows')).toMatchObject({ hidden: false, status: 'enabled' });
      expect((await preview(alice, two, other))('workflows').hidden).toBe(true);
      // A change on another server can precede its cache invalidation message.
      expect(await app.get(FeaturesService).disabled(one)).not.toContain('workflows');
      await db.workspaceSettings.create({ data: { workspaceId: one, disabledFeatures: ['workflows'] } });
      expect((await preview(alice, one, project))('workflows')).toMatchObject({
        status: 'unavailable', reason: 'workspace-policy', actions: ['learn'],
      });
      app.get(FeaturesService).invalidate(one);
      await http().put(local(one)).set(as(alice)).set('If-Match', restored.headers.etag).send({}).expect(200);
      expect((await preview(alice, one, project))('workflows')).toMatchObject({ hidden: true, status: 'unavailable' });
      await list().expect(404);
      await start().expect(404);
      expect((await tool()).isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('counts only visible evidence and current HTTP operations, even for a QA reader', async () => {
    const [id, spec, revision] = [randomUUID(), randomUUID(), randomUUID()];
    await db.project.create({ data: { workspaceId: one, id, name: id } });
    await db.document.create({ data: {
      id: spec, workspaceId: one, projectId: id, kind: 'openapi', title: 'Private API',
      path: '/' + spec + '/', restricted: true, restrictedBy: [spec],
    } });
    await db.documentBranch.create({ data: { documentId: spec, name: 'main', headRevisionId: revision } });
    await db.apiOperation.create({ data: {
      workspaceId: one, documentId: spec, revisionId: revision, entityKey: 'get /items',
      protocol: 'http', path: '/items', method: 'GET', pointer: '/paths/~1items/get',
    } });
    await db.workspaceMember.update({
      where: { workspaceId_userId: { workspaceId: one, userId: bob } },
      data: { capabilities: ['api-test-suites.generate', 'api-test-suites.run'] },
    });
    const invisible = await preview(bob, one, id);
    expect(invisible('page-comments').reason).toBe('page');
    expect(invisible('api-testing').reason).toBe('http-operation');
    await db.accessGrant.create({ data: {
      workspaceId: one, resourceType: 'document', resourceId: spec, subjectType: 'user', subjectId: bob, level: 'view',
    } });
    const visible = await preview(bob, one, id);
    expect(visible('page-comments').status).toBe('enabled');
    expect(visible('api-reference').status).toBe('denied');
    expect(visible('api-testing')).toMatchObject({ reason: 'ai-provider', actions: ['learn'] });
    await db.documentBranch.updateMany({ where: { documentId: spec }, data: { headRevisionId: randomUUID() } });
    expect((await preview(bob, one, id))('api-testing').reason).toBe('http-operation');
    await db.publishingSettings.create({ data: { workspaceId: one, allowShareLinks: true } });
    expect((await preview(admin, one, id))('share-links').reason).toBe('page');
    await db.document.update({ where: { id: spec }, data: { restricted: false, restrictedBy: [] } });
    expect((await preview(alice, one, id))('share-links').status).toBe('enabled');
  });

  it('checks the Git key policy even when the current browser session satisfies SSO', async () => {
    const workspaceId = ssoSpace;
    const provider = await db.identityProvider.create({ data: { workspaceId, kind: 'oidc', name: 'Test', enabled: true } });
    const project = await db.project.create({ data: { workspaceId, name: 'Git' } });
    await db.workspaceSettings.create({ data: { workspaceId, ssoEnforced: true, allowApiKeys: false } });
    const git = async (id: string) => {
      const { token } = await app.get(SessionsService).create(id, { authMethod: 'oidc', providerId: provider.id });
      return (await preview(token, workspaceId, project.id))('git-remote');
    };
    expect(await git(alice)).toMatchObject({ status: 'unavailable', reason: 'workspace-policy', actions: ['learn'] });
    expect((await git(admin)).status).toBe('enabled');

    // A local admin who also has the platform bypass may personally use Git,
    // but cannot add it to the shared draft while keys are disabled.
    await db.workspaceMember.create({ data: { workspaceId, userId: admin, role: 'admin' } });
    await db.workspaceMember.update({ where: { workspaceId_userId: { workspaceId, userId: alice } }, data: { role: 'admin' } });
    const path = '/v1/workspaces/' + workspaceId + '/onboarding';
    const label = { en: 'Clone', ru: '' };
    const { token } = await app.get(SessionsService).create(alice, { authMethod: 'oidc', providerId: provider.id });
    const shared = (await http().get(path).set(as(token)).expect(200)).body;
    expect(shared.capabilities).not.toContain('git-remote');
    expect((await http().get(path).set(as(admin)).expect(200)).body).toEqual(shared);
    const body = { revision: null, content: { ...shared.content, tasks: [{ label, capabilityId: 'git-remote' }] } };
    await http().put(path).set(as(admin)).send(body).expect(400);
    await db.workspaceSettings.update({ where: { workspaceId }, data: { allowApiKeys: true } });
    expect((await git(alice)).status).toBe('enabled');
    await http().put(path).set(as(admin)).send(body).expect(200);
  });

  it('checks enabled workflow scopes in bulk and keeps a fallback behind a disabled namesake', async () => {
    const workspaceId = workflowSpace;
    const blueprintId = randomUUID();
    const projects = Array.from({ length: 120 }, () => randomUUID());
    const hidden = randomUUID();
    await db.project.createMany({ data: projects.map(id => ({ id, name: id, workspaceId, blueprintId })) });
    await db.project.create({ data: { id: hidden, workspaceId, name: 'Hidden', restricted: true } });
    await db.document.createMany({ data: projects.map(projectId => {
      const id = randomUUID();
      return { id, workspaceId, projectId, title: 'Root', path: '/' + id + '/' };
    }) });
    const graph = { steps: [{ id: 'check', kind: 'review', title: 'Check', next: [] }] };
    await db.workflowDefinition.create({ data: { workspaceId, projectId: hidden, name: 'Private', graph } });
    const scopes = vi.spyOn(db.project, 'findUnique');
    const definitions = vi.spyOn(db.workflowDefinition, 'findMany');
    try {
      expect((await preview(alice, workspaceId))('workflows').reason).toBe('workflow');
      expect(scopes.mock.calls.length).toBeLessThanOrEqual(1);
      expect(definitions.mock.calls.length).toBeLessThanOrEqual(1);
    } finally {
      scopes.mockRestore();
      definitions.mockRestore();
    }
    // Reassigning a methodology workflow can leave both scopes populated.
    const mixed = await db.workflowDefinition.create({ data: {
      workspaceId, projectId: projects[0], blueprintId: randomUUID(), name: 'Mixed', graph,
    } });
    for (const selected of [projects[0], undefined]) {
      expect((await preview(alice, workspaceId, selected))('workflows').reason).toBe('workflow');
    }
    await db.workflowDefinition.update({ where: { id: mixed.id }, data: { blueprintId } });
    for (const selected of [projects[0], undefined]) {
      expect((await preview(alice, workspaceId, selected))('workflows').status).toBe('enabled');
    }
    await db.workflowDefinition.update({ where: { id: mixed.id }, data: { enabled: false } });
    await db.workflowDefinition.createMany({ data: [
      { workspaceId, blueprintId, name: 'Review', graph },
      { workspaceId, projectId: projects[0], name: 'REVIEW', graph, enabled: false },
    ] });
    expect((await preview(alice, workspaceId, projects[0]))('workflows').status).toBe('enabled');
    expect((await preview(alice, workspaceId))('workflows').status).toBe('enabled');
  });

  it('resolves grant and project changes, platform ceilings and missing resources without cross-project hints', async () => {
    const noProject = await preview(alice, two);
    expect(noProject('file-import')).toMatchObject({ reason: 'project', actions: ['learn', 'select-project', 'create-project'] });
    expect(noProject('web-sources')).toMatchObject({ status: 'unavailable', reason: 'platform' });
    const reader = await preview(bob, two, other);
    expect(reader('file-import').actions).toEqual(['learn']);
    expect(reader('api-testing').status).toBe('denied');
    expect(reader('ai-chat')).toMatchObject({ reason: 'ai-provider', actions: ['learn'] });
    expect(reader('assisted-research')).toMatchObject({ reason: 'dependency', blockedBy: 'ai-chat' });
    expect(reader('share-links').reason).toBe('workspace-policy');
    expect(reader('published-sites').reason).toBe('platform');
    await db.workspaceMember.update({
      where: { workspaceId_userId: { workspaceId: two, userId: bob } },
      data: { capabilities: ['api-test-suites.generate', 'api-test-suites.run'] },
    });
    expect((await preview(bob, two, other))('api-testing')).toMatchObject({ reason: 'http-operation', actions: ['learn'] });
    await db.project.update({ where: { id: other }, data: { restricted: true } });
    await http().get(local(two) + '/capabilities').query({ projectId: other }).set(as(bob)).expect(404);
    for (const [subjectId, level] of [[alice, 'view'], [bob, 'edit']]) {
      await db.accessGrant.create({ data: { workspaceId: two, resourceType: 'project', resourceId: other, subjectType: 'user', subjectId, level } });
    }
    expect((await preview(alice, two, other))('file-import')).toMatchObject({
      status: 'denied', reason: 'project-edit', actions: ['learn', 'request-project-edit'],
    });
    const child = randomUUID();
    await db.document.create({ data: {
      id: child, workspaceId: two, projectId: other, title: 'Parent', path: '/' + child + '/',
      restricted: true, restrictedBy: [other, child],
    } });
    await db.accessGrant.create({ data: {
      workspaceId: two, resourceType: 'document', resourceId: child, subjectType: 'user', subjectId: alice, level: 'edit',
    } });
    const underParent = await preview(alice, two, other);
    for (const id of ['page-writing', 'file-import', 'api-reference', 'test-fixtures'] as const) {
      expect(underParent(id)).toMatchObject({ status: 'enabled', actions: ['learn', 'setup'] });
    }
    await db.workspaceMember.delete({ where: { workspaceId_userId: { workspaceId: two, userId: bob } } });
    await http().get(local(two) + '/capabilities').set(as(bob)).expect(403);
  });
});
