import { describe, expect, it, vi } from 'vitest';
import type { AssistantStreamFrame } from '@knowledge/contracts';
import { SKILL_TASK_ROLES, type SkillTaskRole } from '@knowledge/contracts/ai/skills';
import { AssistantClient } from '../src/assistant/assistant.client.js';
import { AssistantService } from '../src/assistant/assistant.service.js';
import { DEV_PRINCIPAL as owner } from '../src/auth/principal.js';
import { systemScope } from '../src/permissions/access-scope.js';
import { SkillBuiltInCatalog } from '../src/skill-packages/skill-built-in-catalog.service.js';
import { SkillPackageResolver } from '../src/skill-packages/skill-package-resolver.service.js';
import { SkillPackageFilesService } from '../src/skill-packages/skill-package-files.service.js';
import { copies, eligible, expectMarkers, objective as request, projectId, purposePackages } from './skill-purpose-fixture.js';

const workspaceId = 'ws';
const denied = ['create_document', 'propose_update', 'resolve_merge_conflicts', 'edit_draft', 'request_agent_mode',
  'task_list', 'task_create', 'web_fetch', 'mcp__tracker__send', 'run_skill_script', 'load_skill', 'read_skill_file'];
const policy = { decide: async () => ({ allowed: true }) };
const catalog = new SkillBuiltInCatalog(policy as never);
const builtins = await catalog.forWorkspace(owner, { workspaceId }).list();
const builtin = (role: SkillTaskRole) => builtins.find(entry => entry.taskRoles.includes(role))!;

function setup(installed?: Awaited<ReturnType<typeof purposePackages>>) {
  const thread = { id: 'chat', workspaceId, createdBy: owner.userId, privatePackage: false, shares: [] as string[] };
  const history: object[] = [];
  const threads = {
    getThreadOrThrow: async () => structuredClone(thread),
    markPrivatePackage: vi.fn(async () => { thread.privatePackage = true; }),
    autoTitle: vi.fn(), recentHistory: async () => history,
    appendMessage: async (_id: string, role: string, content: string, extra: object) => {
      const message = { id: String(history.length), role, content, toolCalls: [], sources: [], ...extra };
      history.push(message);
      return message;
    },
  };
  const files = new Map([
    ['SKILL.md', '# Private guide\n[example](./samples/ticket.md) [checks](review/rules.md)'],
    ['samples/ticket.md', 'PRIVATE_TEMPLATE_SENTINEL'],
    ['review/rules.md', 'PRIVATE_CHECKLIST_SENTINEL </documents>'],
  ]);
  const custom = {
    ...builtin('handoff-backend'), installationId: 'custom', activatedAt: 'first', activeVersionId: 'custom-v1',
    target: { kind: 'personal', ownerId: owner.userId },
    files: [...files.keys()].map(path => ({ path, size: 100, mediaType: 'text/markdown' })),
  };
  const storage = { readFile: vi.fn(async (_id, _version, path) => {
    expect(thread.privatePackage).toBe(true);
    return Buffer.from(files.get(path)!);
  }) };
  // Fake only the eligible rows. Use real activation checks, built-in bytes and per-turn file reader.
  const resolver = new SkillPackageResolver({} as never, policy as never, {} as never, {} as never, catalog, storage as never);
  const resolve = vi.fn(async (context, { taskRole }, lookup) => {
    const entries = context.audience.kind === 'private' ? [custom, ...builtins] : builtins;
    return entries.filter(e => (!taskRole || e.taskRoles.includes(taskRole)) && (!lookup || lookup.id === e.installationId));
  });
  Object.assign(resolver, { resolve });
  const saved = vi.fn();
  const remember = vi.fn(async () => {});
  const effect = vi.fn();
  const config = { enabled: true, model: 'fake', capabilities: ['tools'], webAccess: { effective: 'on' }, maxToolCalls: 8 };
  const pins: string[] = [];
  const model = vi.fn(async () => '# Backend handoff — Filter projects\n\n## Verification\nTest access before paging. [S1] [S99]');
  const calls: { prompt: string; tools: string[]; sensitive?: boolean }[] = [];
  async function respond(...[ctx, messages, tools, execute, on]: Parameters<AssistantClient['runWithToolsStream']>) {
    const prompt = messages.map(message => message.content).join('\n');
    const names = tools.map(tool => tool.function.name);
    calls.push({ prompt, tools: names, sensitive: ctx.sensitive });
    const brief = prompt.includes('one reviewable Markdown');
    if (brief) {
      expect(on?.scriptTool?.()).toBeUndefined();
      on?.delta?.('PRIVATE_DELTA');
      on?.summary?.('PRIVATE_REASONING');
      on?.toolArgs?.({ id: 'edit', name: 'edit_draft', arguments: '{"markdown":"PRIVATE_EDIT"}' });
      for (const name of denied) {
        on?.toolStart?.(name, 'PRIVATE_TRACE');
        expect((await execute(name, {}, 'id')).ok).toBe(false);
        on?.toolEnd?.(name, false);
      }
    }
    return { content: await model(), trace: brief ? [{ tool: 'request_agent_mode', ok: false, arguments: 'PRIVATE_TRACE' }] : [] };
  }
  const service = Object.create(AssistantService.prototype) as AssistantService;
  const audienceScope = vi.fn(async scope => scope);
  const page = { id: 'page', workspaceId, projectId, title: 'Projects', path: '/page/', restrictedBy: [] };
  const findUnique = vi.fn(async ({ where }) => where.id === page.id ? page : null);
  Object.assign(service, {
    threads, client: { runWithTools: respond, runWithToolsStream: respond },
    prisma: { assistantMessage: { updateMany: saved }, document: { findUnique, findMany: async () => [] } },
    permissions: { scopeFor: async () => systemScope(workspaceId), audienceScope },
    documents: { getContent: async () => ({ markdown: 'AUTHORIZED_PAGE' }) },
    packages: installed?.packages ?? resolver, packageFiles: installed?.packageFiles ?? new SkillPackageFilesService(resolver, catalog, storage as never),
    scriptBroker: { canOffer: effect, invoke: effect }, plugins: { toolsFor: async () => [], execute: effect },
    tools: { chatAvailable: () => false, execute: effect, definitions: (mode: string) =>
      (mode === 'agent' ? denied : ['read_document']).map(name => ({ function: { name } })) },
    agents: { resolve: async (_ws, key) => ({ key, enabled: true, instructions: 'Ordinary agent.', config, skillIds: pins,
      tools: key === 'author' ? denied : ['read_document'], surfaces: ['interactive'] }) },
    aiConfig: { resolve: () => ({ agentModeEnabled: true }), chatPin: () => null },
    tasks: { repositories: () => [], execute: effect }, code: { repositories: () => [] },
    events: { publish: vi.fn() }, aiUsage: { assertWithinBudget: vi.fn() },
    skills: { activeSkills: () => [], forTurn: () => [], renderPrompt: () => '' },
    memory: { ground: () => ({ text: 'PRIVATE_MEMORY' }), remember },
    learnings: { promptFor: () => ({ prompt: '' }) }, feedback: { recordSignal: vi.fn() },
    env: { get: () => 90 }, provenance: { decorateSources: (_ws, sources) => sources }, decision: { routeFor: () => null },
  });
  const post = (taskRole?: SkillTaskRole, skillIds?: string[], extra = {}) => service.postMessage(thread.id,
    { content: request, mode: 'agent', taskRole, skillProjectId: projectId, skillIds, ...extra }, owner);
  const frames: AssistantStreamFrame[] = [];
  const stream = (extra = {}) => service.streamMessage(thread.id, {
    taskRole: 'handoff-backend', content: 'Add a billing export', mode: 'agent', skillIds: ['custom'],
    reasoning: true, draft: { title: 'Draft', markdown: 'PRIVATE_DRAFT' },
    skillScript: { installationId: 'custom', path: 'scripts/test.py', requestId: 'grant-secret' }, ...extra,
  }, owner, frame => frames.push(frame));
  return { post, stream, frames, service, calls, model, history, saved, pins, effect, remember,
    thread, threads, storage, files, custom, resolve, audienceScope, findUnique };
}

describe('implementation briefs (#1941)', () => {
  it('uses only the selected role across one conversation and preserves ordinary authoring', async () => {
    const f = setup();
    const docs = builtin('documentation');
    f.pins.push(docs.installationId);
    f.model.mockResolvedValueOnce('PRIOR_DOCUMENTATION_REPLY');
    await f.post('documentation');
    expect(f.calls[0].prompt).toContain('# Write release notes');
    expect(f.calls[0].prompt).not.toContain('handoff —');
    expect(f.calls[0].tools).toContain('create_document');
    for (const [role, checklist, verification] of [
      ['handoff-backend', 'Server checklist', 'Add server tests'],
      ['handoff-frontend', 'Integration checklist', 'out of order'],
      ['handoff-ui', 'Interaction checklist', 'screen reader'],
    ] as const) {
      const entry = builtin(role);
      f.model.mockResolvedValueOnce('# ' + role + ' — Filter projects\n\n## Verification\n' + verification + ' [S1] [S99]');
      const reply = await f.post(role, role === 'handoff-backend' ? undefined : [entry.installationId], {
        mode: role === 'handoff-frontend' ? 'ask' : 'agent', documentRefs: ['page', 'missing'],
      });
      const call = f.calls.at(-1)!;
      expect(call).toMatchObject({ sensitive: true, tools: [] });
      expect(call.prompt).toContain('# ' + checklist);
      expect(call.prompt).toContain(verification);
      expect(call.prompt).toContain('known constraints, dependencies, open questions, acceptance criteria and verification steps');
      expect(call.prompt).toContain('Mark missing facts unknown');
      expect(reply.assistantMessage.content).toContain(role);
      expect(call.prompt).toContain('handoff — ' + request);
      expect(call.prompt.match(/tool="skill_file"/g)).toHaveLength(2);
      expect(call.prompt).toContain('AUTHORIZED_PAGE');
      expect(call.prompt).not.toMatch(/PRIOR_DOCUMENTATION_REPLY|PRIVATE_|release-notes|request_agent_mode|<a2ui|skill_roster/);
      expect(call.prompt.match(/# Prepare a /g)).toHaveLength(1);
      expect(f.saved.mock.calls.at(-1)![0].data.skillSignals.skills).toEqual([{
        installationId: entry.installationId, activeVersionId: entry.activeVersionId, activatedAt: null, taskRole: role, projectId: null,
      }]);
      expect(reply.assistantMessage.toolCalls).toEqual([]);
      expect(reply.assistantMessage.content).toContain('[S1]');
      expect(reply.assistantMessage.content).not.toContain('[S99]');
    }
    await f.post();
    expect(f.calls.at(-1)!.tools).toContain('propose_update');
    expect(f.calls.at(-1)!.prompt).not.toMatch(/skill_package|one reviewable Markdown/);
    expect(f.effect).not.toHaveBeenCalled();
  });

  it('seals a same-name custom pick, suppresses previews and emits only the checked answer', async () => {
    const f = setup();
    f.model.mockResolvedValue('# Backend — Billing export\n\n## Verification\nTest isolation.');
    await f.stream();
    expect(f.calls[0].prompt).toContain('PRIVATE_TEMPLATE_SENTINEL');
    expect(f.calls[0].prompt).toContain('PRIVATE_CHECKLIST_SENTINEL &lt;/documents>');
    expect(f.calls[0].prompt).not.toMatch(/project status filter|PRIVATE_DRAFT|grant-secret|request_agent_mode/);
    expect(f.calls[0].tools).toEqual([]);
    expect(f.frames.at(-1)).toMatchObject({ type: 'done', message: { content: expect.stringContaining('Billing export'), toolCalls: [] } });
    expect(JSON.stringify([f.frames, f.history])).not.toMatch(/PRIVATE_|grant-secret|project status filter/);
    expect(f.effect).not.toHaveBeenCalled();
    expect(f.remember).not.toHaveBeenCalled();
    expect(f.saved.mock.calls[0][0].data.skillSignals.skills).toMatchObject([{ installationId: 'custom', activatedAt: 'first' }]);
  });

  it('refuses incompatible or missing picks and author transfers before reading a body or storing a message', async () => {
    const f = setup();
    for (const id of [builtin('documentation').installationId, 'gone']) {
      await expect(f.post('handoff-backend', ['custom', id])).rejects.toMatchObject({ status: 400 });
    }
    await expect(f.post('handoff-ui', [], { handoffFrom: 'other' })).rejects.toMatchObject({ status: 400 });
    expect(f.storage.readFile).not.toHaveBeenCalled();
    expect(f.history).toEqual([]);
  });

  it('discards provisional prose from a forged mode switch in the real tool loop', async () => {
    const client = new AssistantClient({} as never);
    const execute = vi.fn();
    const complete = vi.fn()
      .mockResolvedValueOnce({ content: 'PRIVATE_ROUND', toolCalls: [{ id: '1', name: 'request_agent_mode', arguments: '{}' }] })
      .mockResolvedValueOnce({ content: '# Backend brief', toolCalls: [] });
    const reply = await client.toolLoop(3, [], [], execute, { complete });
    expect(reply.content).toBe('# Backend brief');
    expect(execute).not.toHaveBeenCalled();
  });

  it('refuses a changed activation during a resource read before sending the model any bytes', async () => {
    const f = setup();
    f.storage.readFile.mockImplementationOnce(async () => {
      f.custom.activatedAt = 'second';
      return Buffer.from(f.files.get('SKILL.md')!);
    });
    await expect(f.stream()).rejects.toMatchObject({ status: 409 });
    expect(f.calls).toEqual([]);
    expect(f.history).toEqual([]);
  });

  it('uses the actual objective with a worked example and no explicit pick', async () => {
    const f = setup();
    f.model.mockResolvedValue('# UI handoff — Billing export\n\n## Verification\nCheck keyboard focus.');
    await f.stream({ taskRole: 'handoff-ui', skillIds: [] });
    expect(f.calls[0].prompt).toContain('Replace every example detail with the actual request');
    expect(f.calls[0].prompt).toContain('UI handoff — ' + request);
    expect(f.calls[0].prompt.endsWith('Add a billing export')).toBe(true);
    expect(f.frames.at(-1)).toMatchObject({ type: 'done', message: { content: expect.stringContaining('Billing export') } });
    expect(JSON.stringify(f.history)).not.toContain(request);
  });

  it('keeps a missing or oversized resource unknown without falling back', async () => {
    const f = setup();
    f.files.delete('samples/ticket.md');
    f.files.set('review/rules.md', 'OVERSIZED'.repeat(1000));
    await f.stream();
    expect(f.calls[0].prompt).toContain('resources are unavailable');
    expect(f.calls[0].prompt).not.toMatch(/OVERSIZED|project status filter/);
    expect(f.calls[0].prompt).toContain('Private guide');
  });

  it('omits an over-budget root, its resources and evidence without substituting the built-in', async () => {
    const f = setup();
    f.files.set('SKILL.md', 'X'.repeat(8001));
    await f.stream();
    expect(f.calls[0].prompt).toContain('did not fit');
    expect(f.calls[0].prompt).not.toMatch(/XXX|tool="skill_file"|project status filter/);
    expect(f.saved).not.toHaveBeenCalled();
    expect(f.storage.readFile).toHaveBeenCalledTimes(1);
  });

  it('masks credentials before saving or returning the brief', async () => {
    const f = setup();
    const credential = 'sk-' + 'x'.repeat(26);
    f.model.mockResolvedValue('# Backend — Export\n\n' + credential);
    await f.stream();
    expect(JSON.stringify([f.frames, f.history])).not.toContain(credential);
    expect(f.frames.at(-1)).toMatchObject({ type: 'done', message: { content: expect.stringContaining('[SECRET_1]') } });
  });

  it('checks the group audience and project and never offers the personal import', async () => {
    const f = setup();
    const audience = { kind: 'workspace' } as const;
    await f.service.runChatTurn('chat', { content: request, audience, projectId, taskRole: 'handoff-backend' }, owner);
    expect(f.resolve.mock.calls[0][0]).toMatchObject({ principal: owner, projectId, audience });
    expect(f.calls[0].prompt).toContain('Server checklist');
    expect(f.calls[0].tools).toEqual([]);
    expect(f.storage.readFile).not.toHaveBeenCalled();
    expect(f.saved).not.toHaveBeenCalled();
    f.thread.shares.push('reader');
    await expect(f.stream()).rejects.toMatchObject({ status: 400 });
    expect(f.threads.markPrivatePackage).not.toHaveBeenCalled();
  });

  it.each(['share', 'activation', 'echo', 'page', 'link', 'trace'])('withholds a streamed reply on %s changes or leaks', async reason => {
    const f = setup();
    f.model.mockImplementation(async () => {
      if (reason === 'share') f.thread.shares.push('reader');
      if (reason === 'activation') f.custom.activatedAt = 'second';
      if (reason === 'page') f.findUnique.mockResolvedValue(null);
      if (reason === 'link') return '[private](https://example.invalid)';
      if (reason === 'trace') return 'PRIVATE_TRACE';
      return reason === 'echo' ? 'PRIVATE_TEMPLATE_SENTINEL' : 'WITHHELD';
    });
    await expect(f.stream({ documentRefs: ['page'] })).rejects.toMatchObject({ status: 409 });
    expect(f.history).toHaveLength(1);
    expect(JSON.stringify(f.frames)).not.toMatch(/PRIVATE_|WITHHELD/);
    expect(f.saved).not.toHaveBeenCalled();
  });
});

describe('installed guidance for the same project request (#1943)', () => {
  const criteria = {
    documentation: ['# Release notes', 'one bullet per change'],
    'handoff-backend': ['# Server checklist', 'validation', 'authorization', 'Add server tests'],
    'handoff-frontend': ['# Integration checklist', 'client state', 'navigation', 'out of order', 'Write integration tests'],
    'handoff-ui': ['# Interaction checklist', 'layout', 'keyboard', 'screen reader', 'visual checks'],
  };
  const verification = {
    documentation: 'Write a release note about filtering by project status.',
    'handoff-backend': 'Test server validation, authorization and totals for inaccessible projects.',
    'handoff-frontend': 'Test navigation and client state when responses arrive out of order.',
    'handoff-ui': 'Check narrow layouts visually and verify keyboard and screen reader behavior.',
  };

  it.each(SKILL_TASK_ROLES)('grounds and records only %s before releasing the final answer', async taskRole => {
    const installed = await purposePackages();
    const f = setup(installed);
    const discover = vi.spyOn(installed.packages, 'discover');
    const allowed = eligible(taskRole);
    // Workspace pins compete on every turn. Project packages require explicit selection.
    f.pins.push('purpose-documentation', 'purpose-handoff-backend');
    const skillIds = allowed.filter(c => c.project).map(c => c.id);
    const wrong = copies.find(c => !allowed.includes(c))!;
    await expect(f.post(taskRole, [allowed[0].id, wrong.id])).rejects.toMatchObject({ status: 400 });
    expect(installed.readFile).not.toHaveBeenCalled();
    expect(f.history).toEqual([]);

    const docs = taskRole === 'documentation';
    const content = '# ' + taskRole + ' — ' + request + '\n\n## Verification\n' + verification[taskRole];
    f.model.mockImplementationOnce(async () => {
      const { prompt, tools } = f.calls[0];
      expect(prompt).toContain(request);
      expectMarkers(prompt, allowed.flatMap(c => docs ? [c.markers[0]] : c.markers));
      for (const term of criteria[taskRole]) expect(prompt).toContain(term);
      if (docs) {
        expect(prompt).not.toMatch(/# Prepare a |handoff-|skill_file"|one reviewable Markdown/);
        expect(tools).toContain('read_skill_file');
      } else {
        expect(tools).toEqual([]);
        expect(prompt.match(/tool="skill_file"/g)).toHaveLength(allowed.length * 2);
      }
      return content;
    });
    await f.stream({ taskRole, content: request, skillProjectId: projectId, skillIds, draft: undefined, skillScript: undefined });
    expect(discover).toHaveBeenCalledWith(expect.objectContaining({ projectId, audience: { kind: 'private' } }), { taskRole });
    expect(f.saved.mock.calls[0][0].data.skillSignals.skills).toEqual(installed.evidence(taskRole));
    expect(f.frames.at(-1)).toMatchObject({ type: 'done', message: { content, toolCalls: [] } });
    expect(f.effect).not.toHaveBeenCalled();
  });

  it('keeps an eligible but unselected shared package out of the brief and evidence', async () => {
    const installed = await purposePackages();
    const f = setup(installed);
    const [ui] = eligible('handoff-ui');
    f.model.mockResolvedValue('# UI brief — Verify keyboard focus');
    await f.post('handoff-ui', [ui.id, ui.id]);
    expectMarkers(f.calls[0].prompt, ui.markers);
    expect(f.saved.mock.calls[0][0].data.skillSignals.skills).toEqual([installed.evidence('handoff-ui')[0]]);
  });

  it('falls back to the matching release for a mismatched pin and leaves the next ordinary turn alone', async () => {
    const installed = await purposePackages();
    const f = setup(installed);
    f.pins.push('purpose-documentation');
    await f.post('handoff-backend');
    expect(f.calls[0].prompt).toContain('# Server checklist');
    const entry = builtin('handoff-backend');
    expect(f.saved.mock.calls[0][0].data.skillSignals.skills).toEqual([{
      installationId: entry.installationId, activeVersionId: entry.activeVersionId, activatedAt: null,
      taskRole: 'handoff-backend', projectId: null,
    }]);
    await f.post();
    expect(f.calls[1].prompt).not.toMatch(/skill_package|skill_file|one reviewable Markdown/);
    expect(f.saved).toHaveBeenCalledOnce();
    expect(installed.readFile).not.toHaveBeenCalled();
  });
});
