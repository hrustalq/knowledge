import { describe, expect, it, vi } from 'vitest';
import { AssistantClient, type AiCallContext } from '../src/assistant/assistant.client.js';
import { clipToolResult } from '../src/assistant/tool-budget.js';

const tools = ['read_document', 'ask_user'].map(name => ({ type: 'function' as const, function: { name, parameters: {} } }));
const hooks = { delta: vi.fn(), roundEnd: vi.fn(), toolStart: vi.fn(), toolEnd: vi.fn() };

function setup(row: object, maxToolCalls = 64) {
  const client = new AssistantClient({ record: vi.fn() } as never);
  const list = vi.fn(async () => ({ data: [{ id: 'other', max_tool_calls: 0 }, { id: 'chosen', ...row }] }));
  const create = vi.fn();
  const sdk = { models: { list }, chat: { completions: { create } } };
  Object.assign(client, { clientFor: () => sdk });
  const ctx = {
    config: { enabled: true, model: 'chosen', baseUrl: 'https://provider.test/v1', maxToolCalls, timeoutMs: 5000 },
    locale: 'source', userId: 'me', operation: 'chat',
  } as AiCallContext;
  const execute = vi.fn(async () => ({ content: 'a'.repeat(50_000), ok: true }));
  function round(names: string[], used = 50, stream = false) {
    const message = { role: 'assistant', content: names.length ? '' : 'Done',
      tool_calls: names.map((name, index) => ({ index, type: 'function', id: String(index), function: { name, arguments: '{}' } })) };
    const usage = { prompt_tokens: used - 10, completion_tokens: 10, total_tokens: used };
    if (stream) create.mockResolvedValueOnce([{ choices: [{ delta: message }], usage }]);
    else create.mockResolvedValueOnce({ choices: [{ message }], usage });
  }
  const run = () => client.runWithTools(ctx, [], tools, execute);
  const stream = () => client.runWithToolsStream(ctx, [], tools, execute, hooks);
  const results = () => create.mock.calls.at(-1)![0].messages.filter((m: { role: string }) => m.role === 'tool');
  return { client, ctx, create, execute, list, run, stream, round, results };
}

describe('model tool limits', () => {
  it('withholds an oversized skill payload instead of replaying a partial file', async () => {
    const { client, ctx, round, execute, results } = setup({ limit: { context: 100_000, output: 10_000 } });
    const read = { type: 'function' as const, function: { name: 'read_skill_file', parameters: {} } };
    round(['read_skill_file']);
    round([]);
    await client.runWithTools(ctx, [], [read], execute);
    expect(execute).toHaveBeenCalledOnce();
    expect(results()[0].content).toBe('Skill result exceeds the model input limit.');
  });

  it('uses the selected model, shares discovery and respects an explicit call cap across batches', async () => {
    const { run, list, create, round, execute, results } = setup({ limit: { context: 100_000, output: 10_000, tool_calls: 2 } });
    round(['read_document']);
    round(['ask_user', 'read_document']);
    round([]);
    await run();
    expect(execute).toHaveBeenCalledTimes(2);
    expect(results()[0].content).toHaveLength(40_000);
    expect(results()[2].content).toContain('budget');
    expect(create.mock.calls.at(-1)![0].tools).toBeUndefined();
    round([]);
    await run();
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('splits remaining context between parallel reads using actual stream usage and reserves the answer', async () => {
    const { round, stream, results, create } = setup({ limit: { context: 10_000, output: 2_000 } });
    round(['read_document', 'read_document'], 8_000, true);
    round([], 9_000, true);
    expect((await stream()).budgetExhausted).toBe(true);
    const [a, b] = results();
    expect(a.content.length).toBeGreaterThan(0);
    expect(a.content.length + b.content.length).toBeLessThanOrEqual(4_000);
    expect(a.content).toContain('truncated');
    expect(create.mock.calls[1][0].tools).toBeUndefined();
  });

  it('does not execute side effects if there is no space left to replay them', async () => {
    const { round, run, execute } = setup({ limit: { context: 1_000 } });
    round(['read_document'], 915);
    round([]);
    await run();
    expect(execute).not.toHaveBeenCalled();
  });

  it('respects disabled tool support and a server ceiling below the published count', async () => {
    const off = setup({ capabilities: { tools: { supported: false } } });
    off.round([]);
    await off.run();
    expect(off.create.mock.calls[0][0].tools).toBeUndefined();
    const limited = setup({ max_tool_calls: 4, max_tool_result_tokens: 100 }, 1);
    limited.round(['read_document', 'read_document']);
    limited.round([]);
    await limited.run();
    expect(limited.execute).toHaveBeenCalledTimes(1);
    expect(limited.results()[0].content).toHaveLength(400);
  });

  it('allows the full server ceiling even when a model calls one tool per round', async () => {
    const { round, run, execute, create } = setup({ limit: { context: 1_000_000, output: 384_000 } });
    execute.mockResolvedValue({ content: 'small result', ok: true });
    for (let i = 0; i < 64; i++) round(['read_document']);
    round([]);
    await run();
    expect(execute).toHaveBeenCalledTimes(64);
    expect(create.mock.calls[64][0].tools).toBeUndefined();
  });

  it('shares an in-flight catalogue across concurrent turns and refreshes it on explicit discovery', async () => {
    const { round, run, client, ctx, list, create } = setup({});
    round([]);
    round([]);
    await Promise.all([run(), run()]);
    expect(list).toHaveBeenCalledTimes(1);
    list.mockResolvedValueOnce({ data: [{ id: 'chosen', max_tool_calls: 0 }] });
    await client.listModels(ctx.config);
    round([]);
    await run();
    expect(list).toHaveBeenCalledTimes(2);
    expect(create.mock.calls.at(-1)![0].tools).toBeUndefined();
  });

  it('falls back safely when the catalogue is unavailable, without retrying each round', async () => {
    const { list, round, run, results } = setup({});
    list.mockRejectedValue(new Error('unsupported'));
    round(['read_document']);
    round([]);
    await run();
    expect(results()[0].content).toHaveLength(28_000);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('preserves the untrusted content fence on a clipped result', () => {
    const content = clipToolResult('<documents tool="read_document">\n' + 'a'.repeat(500) + '\n</documents>', 100);
    expect(content).toHaveLength(100);
    expect(content.endsWith('[Tool result truncated]\n</documents>')).toBe(true);
  });
});
