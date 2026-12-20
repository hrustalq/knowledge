import { describe, expect, it, vi } from 'vitest';
import type { AgentRun } from '@prisma/client';
import type { BuiltInAgentKey } from '@knowledge/contracts';
import { DEV_PRINCIPAL } from '../src/auth/principal.js';
import { AssistantClient } from '../src/assistant/assistant.client.js';
import { AgentExecutor } from '../src/agents/agent.executor.js';
import { AgentProcessor } from '../src/agents/agent.processor.js';
import { AGENT_RUNNERS } from '../src/agents/agent-runners.js';
import { RunStoppedError, type AgentRunLog, type AgentRunner, type AgentServices } from '../src/agents/agent-services.js';

/** The step log and stop line of a background run (#1247). */
const WS = '11111111-1111-4111-8111-111111111111';
const run = { id: 'run-steps', workspaceId: WS, projectId: null, input: null, status: 'running' } as unknown as AgentRun;
const agent = { key: 'steps-test', name: 'Steps', description: '', instructions: '', config: { enabled: true }, missing: [] } as never;
const call = { config: { enabled: true, model: 'call-model' } as never, userId: DEV_PRINCIPAL.userId, operation: 'chat' as const, locale: 'en' as const };

function executorWith(client: object) {
  const args = Array.from({ length: 28 }, () => ({}) as never);
  args[0] = { agentRun: { updateMany: vi.fn(async () => ({ count: 1 })) } } as never;
  args[3] = client as never;
  args[27] = undefined as never;
  return new AgentExecutor(...(args as []));
}

async function runWith(executor: AgentExecutor, log: AgentRunLog, body: (svc: AgentServices) => Promise<void>) {
  const key = 'steps-test' as BuiltInAgentKey;
  const runners = AGENT_RUNNERS as Map<string, AgentRunner>;
  runners.set(key, { key, run: async (svc) => (await body(svc), { summary: '', findings: [] }) });
  try {
    return await executor.run(run, agent, DEV_PRINCIPAL, async () => undefined, log);
  } finally {
    runners.delete(key);
  }
}

const logOf = (live = true): AgentRunLog & { step: ReturnType<typeof vi.fn> } => ({
  step: vi.fn(async () => undefined),
  live: vi.fn(async () => live),
  signal: new AbortController().signal,
});

function processorLog(prisma: object, row = run, events = {}) {
  const proc = new AgentProcessor(prisma as never, {} as never, {} as never, {} as never,
    {} as never, events as never, {} as never);
  return (proc as unknown as { stepLog(r: AgentRun): AgentRunLog }).stepLog(row);
}

describe('agent run steps', () => {
  it('logs each model round and each tool call with its arguments and pages', async () => {
    const client = {
      chat: vi.fn(),
      runWithTools: vi.fn(async (_c, _m, _t, execute, opts) => {
        await opts.onRoundStart([]);
        await opts.onRound({ tokens: { totalTokens: 7 }, durationMs: 3 });
        await execute('read_document', { documentId: 'd1' });
        return { content: '{}', trace: [], usage: {}, cancelled: false };
      }),
    };
    const read = vi.fn(async () => ({ content: '<documents>…', ok: true, sources: [{ documentId: 'd1', title: 'Billing' }] }));
    const log = logOf();
    await runWith(executorWith(client), log, async (svc) => {
      await svc.callModel(call, agent, [{ role: 'user', content: 'go' }], read, []);
    });
    expect(log.live).toHaveBeenCalledWith('call-model');
    expect(read).toHaveBeenCalledOnce();
    expect(log.step.mock.calls.map(([s]) => s)).toEqual([
      { kind: 'model-start', name: 'chat', round: 1, schemaHash: expect.any(String), callId: expect.any(String) },
      { kind: 'model', name: 'chat', round: 1, callId: log.step.mock.calls[0][0].callId, tokens: 7, durationMs: 3 },
      { kind: 'tool-start', name: 'read_document', round: 1, callId: expect.any(String) },
      expect.objectContaining({
        kind: 'tool', callId: log.step.mock.calls[2][0].callId,
        name: 'read_document',
        args: '{"documentId":"d1"}',
        output: '<documents>…',
        ok: true,
        sources: [{ documentId: 'd1', title: 'Billing' }],
      }),
    ]);
  });

  it('stops a cancelled run before its next model call', async () => {
    const client = { chat: vi.fn(), runWithTools: vi.fn() };
    const log = logOf(false);
    await expect(
      runWith(executorWith(client), log, async (svc) => {
        await svc.client.chat(call, [{ role: 'user', content: 'go' }]);
      }),
    ).rejects.toBeInstanceOf(RunStoppedError);
    expect(client.chat).not.toHaveBeenCalled();
    expect(log.step).not.toHaveBeenCalled();
  });

  it('records only a live attempt’s call model and stops on losing the attempt', async () => {
    const updateMany = vi.fn().mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    const prisma = { agentRun: { updateMany, count: vi.fn(async () => 1) } };
    const log = processorLog(prisma, { ...run, attempt: 2 });
    expect(await log.live('actual')).toBe(true);
    expect(await log.live('actual')).toBe(true);
    expect(updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: run.id, status: 'running', attempt: 2 }, data: { model: 'actual' },
    });
    expect(await log.live('changed')).toBe(false);
    expect(log.signal.aborted).toBe(true);
  });

  it('a step that lands nothing marks the run stopped without asking again', async () => {
    const prisma = { $executeRaw: vi.fn(async () => 0), agentRun: { count: vi.fn(async () => 1) } };
    const events = { publish: vi.fn() };
    const log = processorLog(prisma, run, events);

    await log.step({ kind: 'tool', name: 'search_knowledge', output: 'x'.repeat(5_000) });
    expect(prisma.$executeRaw).toHaveBeenCalledOnce();
    expect(events.publish).not.toHaveBeenCalled();
    expect(log.signal.aborted).toBe(true);
    expect(await log.live()).toBe(false);
    expect(prisma.agentRun.count).not.toHaveBeenCalled();
    // Once stopped, no further step is attempted.
    await log.step({ kind: 'warning', output: 'late' });
    expect(prisma.$executeRaw).toHaveBeenCalledOnce();
  });
});

it('records a single truncation marker, keeps counting and publishes only private invalidations', async () => {
  const { MAX_RUN_STEPS } = await import('../src/agents/agent.constants.js');
  const writes = vi.fn(async () => 1);
  const publish = vi.fn();
  const log = processorLog({ $executeRaw: writes }, {
    ...run, attempt: 2, subjectKey: 'memo:SECRET', createdBy: 'owner',
  }, { publish });
  for (let i = 0; i < MAX_RUN_STEPS; i++) await log.step({ kind: 'warning', output: 'SECRET' });
  await log.step({ kind: 'tool-start', callId: 'local', name: 'SECRET' });
  await log.step({ kind: 'tool', callId: 'local', args: 'SECRET', output: 'SECRET', ok: false });
  expect(writes).toHaveBeenCalledTimes(MAX_RUN_STEPS + 1);
  expect(writes.mock.calls.at(-1)).toContain('truncated');
  expect(log.counts).toMatchObject({ calls: 1, failures: 1 });
  expect(publish).toHaveBeenLastCalledWith({
    type: 'agent.run.step', workspaceId: WS, subjectId: run.id, userId: 'owner',
  });
  expect(JSON.stringify(publish.mock.calls)).not.toContain('SECRET');
});

it('records validation and pre-dispatch refusals between successful model rounds', async () => {
  const assistant = new AssistantClient({} as never);
  const calls = ['search_knowledge', 'private_tool'].map((name, i) => ({
    type: 'function', id: 'provider-' + i, function: { name, arguments: '{}' },
  }));
  const reply = (message: object) => ({ choices: [{ message: { role: 'assistant', ...message } }] });
  Object.assign(assistant, { create: vi.fn().mockResolvedValueOnce(reply({ tool_calls: calls }))
    .mockResolvedValueOnce(reply({ content: 'done' })) });
  const execute = vi.fn(async () => ({ ok: false, content: 'query is required' }));
  const log = logOf();
  await runWith(executorWith(assistant), log, async svc => {
    const result = await svc.client.runWithTools({ ...call, config: { enabled: true, maxToolCalls: 5 } as never },
      [{ role: 'user', content: 'go' }], [{ type: 'function', function: { name: 'search_knowledge' } }], execute);
    expect(result.content).toBe('done');
  });
  expect(execute).toHaveBeenCalledOnce();
  const steps = log.step.mock.calls.map(([s]) => s);
  expect(steps.map(s => s.kind)).toEqual([
    'model-start', 'model', 'tool-start', 'tool', 'tool-start', 'tool', 'model-start', 'model',
  ]);
  expect(steps[3]).toMatchObject({ ok: false, args: '{}', errorCode: 'missing_query', callId: steps[2].callId });
  expect(steps[5]).toMatchObject({ ok: false, errorCode: 'refused', callId: steps[4].callId });
  expect(steps[7]).toMatchObject({ round: 2, callId: steps[6].callId });
  expect(new Set(steps.map(s => s.callId)).size).toBe(4);
});
