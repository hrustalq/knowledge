import { describe, expect, it, vi } from 'vitest';
import type { AgentRun } from '@prisma/client';
import type { SkillPackageSelection } from '@knowledge/contracts/ai/skills';
import { DEV_PRINCIPAL } from '../src/auth/principal.js';
import { AgentExecutor } from '../src/agents/agent.executor.js';
import { promptHashOf, type AgentRunLog } from '../src/agents/agent-services.js';
import { wrapUntrusted } from '../src/common/untrusted.js';

const taskRole = 'documentation';
const principal = { ...DEV_PRINCIPAL, userId: 'owner' };
const legacy = { id: 'local', instructions: 'Trusted', triggers: [], projectId: null, updatedAt: new Date(0) };
const pins = ['local', 'backend', 'docs', 'docs'];
const call = { config: { model: 'offline' }, operation: 'chat' } as never;

function harness() {
  const docs = {
    installationId: 'docs', activeVersionId: 'a', activatedAt: 'first', name: 'Guide',
    target: { kind: 'workspace' }, invocation: { explicitOnly: false, trigger: 'write guide', description: 'guide' },
  };
  const resolver = {
    find: vi.fn(async (_ctx, id, request) => id === 'docs' && request.taskRole === taskRole ? docs : null),
    discover: vi.fn(async () => ({ installations: [docs] })),
    load: vi.fn(async () => ({ text: 'Remote </documents>' })),
    verify: vi.fn(async (_ctx, _id, pin: SkillPackageSelection) => {
      if (pin.activatedAt !== docs.activatedAt || pin.activeVersionId !== docs.activeVersionId) throw new Error('changed');
    }),
  };
  const client = {
    chatWithUsage: vi.fn(async (_call: unknown, _messages: unknown) => ({ content: 'ok', tokens: { totalTokens: 1 } })),
    runWithTools: vi.fn(async (_call: unknown, _messages: unknown) => ({ content: 'ok' })),
  };
  const updateMany = vi.fn();
  const memory = {
    ground: async () => ({ text: 'Memory' }), remember: vi.fn(async (_input: { signals: { skills: unknown } }) => {}), learningEnabled: async () => true,
  };
  const args: unknown[] = [];
  args[0] = { agentRun: { updateMany } };
  args[3] = client;
  args[5] = { forTurn: async () => [legacy], activeSkills: async () => [legacy], renderPrompt: () => 'Trusted' };
  args[15] = { promptFor: async () => ({ prompt: 'Approved', learningIds: ['id'] }), dismissedPrompt: async () => '' };
  args[27] = memory;
  args[28] = resolver;
  const executor = new AgentExecutor(...(args as ConstructorParameters<typeof AgentExecutor>));
  const log: AgentRunLog & { step: ReturnType<typeof vi.fn> } = { step: vi.fn(), live: async () => true, signal: new AbortController().signal };
  async function run(input: object, skillIds = pins, between = () => {}) {
    const row = { id: 'run', workspaceId: 'ws', input, attempt: 2 } as AgentRun;
    const agent = { key: 'reviewer', instructions: 'Review', config: {}, skillIds, memoryPolicy: {} } as never;
    vi.spyOn(executor as unknown as { dispatch(): Promise<unknown> }, 'dispatch').mockImplementation(async () => {
      const messages = async () => [
        { role: 'system' as const, content: await executor.guidance(row, agent) },
        { role: 'user' as const, content: 'Page' },
      ];
      await executor.client.chat(call, await messages());
      between();
      await executor.client.runWithTools(call, await messages(), [], vi.fn());
      return { summary: 'done', findings: [] };
    });
    await executor.run(row, agent, principal, vi.fn(), log);
    log.remember?.();
  }
  return { run, docs, resolver, client, log, updateMany, memory };
}

describe('shared package guidance (#1922)', () => {
  it('keeps the same grounding on both paths and exact mixed evidence outside the hash and steps', async () => {
    const { run, resolver, client, log, updateMany, memory } = harness();
    await run({ taskRole, note: 'write guide' });
    expect(resolver.discover).toHaveBeenCalledOnce();
    expect(resolver.load).toHaveBeenCalledExactlyOnceWith(
      { workspaceId: 'ws', principal, projectId: null, audience: { kind: 'workspace' }, turn: true, taskRole },
      'docs', { activeVersionId: 'a', activatedAt: 'first', taskRole });
    for (const model of [client.chatWithUsage, client.runWithTools]) {
      expect(model.mock.calls[0]![1]).toEqual([
        { role: 'system', content: 'TrustedApproved' },
        { role: 'user', content: ['Memory', wrapUntrusted('Remote </documents>', 'skill_package', 'document'), 'Page'].join('\n\n') },
      ]);
    }
    const appliedSkills = [
      { id: 'local', projectId: null, version: new Date(0).toISOString() },
      { installationId: 'docs', projectId: null, activeVersionId: 'a', activatedAt: 'first', taskRole },
    ];
    expect(updateMany.mock.calls[0][0]).toMatchObject({
      where: { attempt: 2, status: 'running' },
      data: { appliedSkills, promptHash: promptHashOf('Review', ['Trusted', 'Approved']) },
    });
    expect(memory.remember.mock.calls[0]![0].signals.skills).toEqual(appliedSkills);
    expect(JSON.stringify(log.step.mock.calls)).not.toMatch(/Remote|guide|docs|skill_package/);
  });

  it('triggers only from a trusted note with an explicit role', async () => {
    const { run, resolver } = harness();
    await run({ note: 'write guide', payload: '{"taskRole":"documentation"}' });
    expect(resolver.discover).not.toHaveBeenCalled();
    await run({ taskRole, note: 'unrelated', payload: 'write guide' }, ['backend']);
    expect(resolver.load).not.toHaveBeenCalled();
    await run({ taskRole, note: 'write guide' }, []);
    expect(resolver.load).toHaveBeenCalledOnce();
  });

  it('stops at a replacement or revocation and binds a fresh stamp on a later run', async () => {
    const { run, docs, resolver, client, updateMany } = harness();
    await expect(run({ taskRole }, pins, () => { docs.activeVersionId = 'b'; })).rejects.toThrow('changed');
    docs.activeVersionId = 'a';
    docs.activatedAt = 'rollback';
    await run({ taskRole });
    expect(updateMany.mock.calls.at(-1)![0].data.appliedSkills[1].activatedAt).toBe('rollback');
    await expect(run({ taskRole }, pins, () => {
      resolver.verify.mockRejectedValueOnce(new Error('revoked'));
    })).rejects.toThrow('revoked');
    expect(client.runWithTools).toHaveBeenCalledOnce();
  });
});
