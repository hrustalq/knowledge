import { expect, it } from 'vitest';
import { ACCESS_META } from '../src/auth/access.decorator.js';
import { AiController } from '../src/ai/ai.controller.js';
import { AiAgentsService } from '../src/ai/ai-agents.service.js';
import { AiConfigService } from '../src/ai/ai-config.service.js';
import { AiModelsService } from '../src/ai/ai-models.service.js';
import { AiProvidersService } from '../src/ai/ai-providers.service.js';
import { AiPluginsService } from '../src/ai/ai-plugins.service.js';
import { AgentRegistryService } from '../src/agents/agent-registry.service.js';

it('requires admin in the workspace named by the health query', () => {
  expect(Reflect.getMetadata(ACCESS_META, AiController.prototype.health)).toMatchObject({ role: 'admin', source: 'query' });
});

// Exercise the execution services over a local store. No HTTP client is provided.
function setup() {
  const settings = { provider: 'none', reviewModelId: null as string | null };
  const provider = { workspaceId: 'ws', provider: 'deepseek', enabled: false, baseUrl: 'https://secret.test' };
  const plugin = {
    workspaceId: 'ws', name: 'Books', enabledTools: ['list'], createdAt: new Date(), updatedAt: new Date(),
    discoveredTools: [{ name: 'list' }, { name: 'read', description: 'secret' }], lastError: 'secret',
  };
  const agents = [
    { key: 'reviewer', name: 'Reviewer', modelId: 'pin', instructions: 'secret' },
    { key: 'off', enabled: false, tools: ['mcp__books__missing'], modelId: 'pin' },
    { key: 'reader', name: 'Reader', blueprintId: 'bp', tools: ['search_knowledge', 'mcp__books__read', 'mcp__books__list'] },
  ];
  type Query = { where: { workspaceId: string; id: string } };
  const db = {
    aiSettings: { findUnique: async () => settings },
    aiAgent: { findMany: async ({ where }: Query) => where.workspaceId === 'ws' ? agents : [] },
    aiModel: { findFirst: async ({ where }: Query) => where.workspaceId === 'ws'
      ? { id: where.id, code: where.id + '-model', providerId: where.id === 'pin' ? 'disabled' : 'active' }
      : null },
    aiProvider: { findUnique: async ({ where }: Query) => where.id === 'disabled' ? provider : { ...provider, enabled: true } },
    aiPlugin: {
      findMany: async ({ where }: Query) => where.workspaceId === 'ws' ? [plugin] : [],
      findUnique: async () => plugin,
      update: async ({ data }: { data: object }) => Object.assign(plugin, data),
    },
    projectBlueprint: { findMany: async ({ where }: Query) => {
      expect(where.workspaceId).toBe('ws');
      return [{ id: 'bp', versions: [{ blueprint: { name: { en: 'Method' } } }] }];
    } },
    project: { findMany: async ({ where }: Query) => {
      expect(where.workspaceId).toBe('ws');
      return [{ blueprintId: 'bp', name: 'Billing' }, { blueprintId: 'bp', name: 'Returns' }];
    } },
  } as never;
  const env = { get: (name: string) => name === 'SETTINGS_ENCRYPTION_KEY' ? Buffer.alloc(32).toString('base64') : 'secret' } as never;
  const models = new AiModelsService(db);
  const providers = new AiProvidersService(db, models, env);
  const config = new AiConfigService(env, db, providers, models, { webAccess: () => ({ source: 'env' }) } as never);
  const plugins = new AiPluginsService(db, env, config, { release: async () => {} } as never);
  const service = new AiAgentsService(db, new AgentRegistryService(db, config), plugins, models);
  return { service, settings, provider, config, plugins };
}

it('distinguishes a blocked call from route and base fallbacks, and clears both warnings after repair', async () => {
  const { service, settings, provider, config, plugins } = setup();
  const first = await service.health('ws');
  expect(first.findings.filter(f => f.agentKey === 'reviewer').map(f => f.check)).toEqual(['noProvider']);
  expect(first.findings.some(f => f.agentKey === 'off')).toBe(false);
  expect(first.findings.filter(f => f.check === 'missingTools')).toEqual([{
    agentKey: 'reader', agentName: 'Reader', check: 'missingTools', evidence: ['mcp__books__read'],
    methodology: 'Method', projects: ['Billing', 'Returns'],
  }]);

  settings.reviewModelId = 'route';
  config.invalidate('ws');
  const routed = await service.health('ws');
  expect(routed.findings.find(f => f.agentKey === 'reviewer')).toMatchObject({ check: 'fallback', evidence: ['route-model'] });
  expect(JSON.stringify(routed)).not.toContain('secret');

  settings.provider = 'deepseek';
  settings.reviewModelId = null;
  config.invalidate('ws');
  await plugins.update('books', { enabledTools: [] });
  const base = await service.health('ws');
  expect(base.findings).toEqual([expect.objectContaining({ check: 'fallback', agentKey: 'reviewer' })]);
  provider.enabled = true;
  expect((await service.health('ws')).findings).toEqual([]);
});

it('does not reuse another workspace’s agent overrides, projects or plugin selection', async () => {
  const { service, settings } = setup();
  settings.provider = 'deepseek';
  const ours = await service.health('ws');
  const other = await service.health('other');
  expect(ours.checkedAgents).toBe(other.checkedAgents + 1);
  expect(other.findings).toEqual([]);
});
