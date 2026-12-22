import { describe, expect, it, vi } from 'vitest';
import { BUILT_IN_BLUEPRINTS } from '../src/blueprints/built-in/index.js';
import { BUILT_IN_AGENT_KEYS, ownedAgentKey, RUNNABLE_AGENTS } from '@knowledge/contracts';
import { AgentRouterService, type AgentTiebreak } from '../src/agents/agent-router.service.js';
import { AssistantService } from '../src/assistant/assistant.service.js';
import { AiAgentsService } from '../src/ai/ai-agents.service.js';
import { AgentRegistryService } from '../src/agents/agent-registry.service.js';

describe('agent choices (#1290)', () => {
  it('only names enabled manual runners, without resolving providers or exposing admin settings', async () => {
    const rows = [
      { key: 'arbiter', enabled: true, name: 'Custom arbiter', instructions: 'private' },
      { key: 'curator', enabled: false },
      { key: 'scribe', enabled: true },
      { key: 'custom', enabled: true },
    ];
    const registry = new AgentRegistryService({ aiAgent: { findMany: async () => rows } } as never, {} as never);
    const agents = await registry.runnable('ws');
    expect(agents).toContainEqual({ key: 'arbiter', name: 'Custom arbiter' });
    expect(agents.map((agent) => agent.key).sort()).toEqual([...RUNNABLE_AGENTS].filter((key) => key !== 'curator').sort());
    for (const agent of agents) expect(Object.keys(agent).sort()).toEqual(['key', 'name']);
  });

  it('keeps both scopes byte-identical without resolving providers', async () => {
    const rows = [
      { key: 'researcher', name: 'Research override', description: null, enabled: true },
      { key: 'author', name: null, description: 'Author override', enabled: false },
      { key: 'router', name: null, description: null, enabled: true },
      { key: 'helper', name: 'Helper', description: 'Custom agent', enabled: true },
      { key: 'sleeper', name: 'Sleeper', description: 'Disabled custom agent', enabled: false },
    ];
    const prisma = { aiAgent: { findMany: vi.fn(async () => rows) } };
    const aiConfig = {
      resolveFor: vi.fn(async () => ({ model: 'unused', enabled: true, capabilities: [] })),
      resolveAtLeast: vi.fn(),
    };
    const registry = new AgentRegistryService(prisma as never, aiConfig as never);
    const service = new AiAgentsService(prisma as never, registry, {} as never, {} as never);

    const all = await service.choices('ws', 'all');
    const offered = await service.choices('ws');

    expect(prisma.aiAgent.findMany).toHaveBeenCalledTimes(1);
    expect(aiConfig.resolveFor).not.toHaveBeenCalled();
    expect(aiConfig.resolveAtLeast).not.toHaveBeenCalled();

    const resolved = await registry.list('ws');
    const expected = (scope: 'offered' | 'all') =>
      resolved
        .filter(
          (agent) =>
            scope === 'all' ||
            (agent.enabled && agent.surfaces.includes('interactive') && agent.key !== 'router'),
        )
        .map((agent) => ({ key: agent.key, name: agent.name, description: agent.description }));
    expect(JSON.stringify(all)).toBe(JSON.stringify(expected('all')));
    expect(JSON.stringify(offered)).toBe(JSON.stringify(expected('offered')));
  });
});

describe('chat roster', () => {
  const prisma = { aiAgent: { findMany: async () => [
    { key: 'proofreader', enabled: true },
    { key: 'writer', enabled: true, tools: ['create_document'] },
    { key: 'disabled', enabled: false },
  ] } };
  const aiConfig = {
    resolveFor: vi.fn(async () => ({ model: 'gpt-4o', enabled: true, capabilities: null })),
    resolve: vi.fn(async () => ({ agentModeEnabled: true })),
    chatPin: async () => null,
  };
  const agents = new AgentRegistryService(prisma as never, aiConfig as never);
  const router = new AgentRouterService(agents, aiConfig as never);

  it('localizes shipped methodology labels without changing custom text', async () => {
    const blueprintId = '12345678-0000-4000-8000-000000000000';
    const roles = Object.values(BUILT_IN_BLUEPRINTS).flatMap(b => b.agents ?? []);
    const rows = roles.map(a => ({ ...a, enabled: true, blueprintId, key: ownedAgentKey(a.key, blueprintId) }));
    const custom = { ...rows[0], key: 'custom', name: 'My agent', description: 'Custom text' };
    const db = { aiAgent: { findMany: async () => [...rows, custom] } };
    const registry = new AgentRegistryService(db as never, aiConfig as never);
    const choices = await registry.choices('ws', 'ask');
    // Without an HTTP locale, t returns the message key.
    for (const role of roles) {
      expect(choices).toContainEqual({
        key: ownedAgentKey(role.key, blueprintId),
        name: `agent.methodology.${role.key}.name`,
        description: `agent.methodology.${role.key}.description`,
      });
    }
    expect(choices).toContainEqual({ key: 'custom', name: custom.name, description: custom.description });
  });

  it('respects the workspace switch even when the composer asks for Agent mode', async () => {
    aiConfig.resolve.mockResolvedValueOnce({ agentModeEnabled: false });
    expect(await agents.choices('ws', 'agent')).toEqual(await agents.choices('ws', 'ask'));
  });

  it.each(['ask', 'agent'] as const)('offers exactly the agents that can take a %s turn', async mode => {
    const expected = mode === 'ask' ? ['researcher', 'proofreader'] : ['researcher', 'author', 'proofreader', 'writer'];
    aiConfig.resolveFor.mockClear();
    const offered = await agents.choices('ws', mode);
    expect(offered.map(a => a.key)).toEqual(expected);
    expect(aiConfig.resolveFor).not.toHaveBeenCalled();

    const assistant = Object.assign(Object.create(AssistantService.prototype), { agents, aiConfig, router });
    for (const agentKey of [...BUILT_IN_AGENT_KEYS, 'proofreader', 'writer', 'disabled']) {
      const actual = await assistant.resolveTurnAgent({ workspaceId: 'ws' }, { agentKey }, mode);
      const fallback = mode === 'ask' ? 'researcher' : 'author';
      expect(actual.key, agentKey).toBe(expected.includes(agentKey) ? agentKey : fallback);
    }

    const choose = vi.fn<AgentTiebreak['choose']>(async () => null);
    await router.route({ workspaceId: 'ws', surface: 'interactive', request: 'Help', chatMode: mode }, { choose });
    expect(choose).toHaveBeenCalledOnce();
    expect(choose.mock.calls[0][0].candidates.map(a => a.key)).toEqual(expected);
  });
});
