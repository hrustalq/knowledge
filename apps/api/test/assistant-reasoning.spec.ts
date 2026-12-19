import { expect, it, vi } from 'vitest';
import { AssistantClient, type AiCallContext } from '../src/assistant/assistant.client.js';
import { AssistantService } from '../src/assistant/assistant.service.js';
import { AiController } from '../src/ai/ai.controller.js';
import { DEV_PRINCIPAL } from '../src/auth/principal.js';
import type { AssistantStreamFrame } from '@knowledge/contracts';

const config = {
  enabled: true, model: 'gpt-5.4-mini', provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1',
  maxToolCalls: 4, webAccess: { effective: 'off' },
};
const summary = (text: string) => ({ type: 'response.reasoning_summary_text.done', text });
const done = (output: unknown[] = []) => ({
  type: 'response.completed',
  response: { output, usage: { input_tokens: 40, output_tokens: 12, total_tokens: 52,
    input_tokens_details: { cached_tokens: 5 }, output_tokens_details: { reasoning_tokens: 8 } } },
});

function setup() {
  const record = vi.fn();
  const client = new AssistantClient({ record } as never);
  const responses = vi.fn();
  const chat = vi.fn(async () => [{ choices: [{ delta: { content: 'Ordinary' } }] }]);
  Object.assign(client, { clientFor: () => ({ responses: { create: responses }, chat: { completions: { create: chat } } }) });
  const execute = vi.fn(async () => ({ content: 'Found' }));
  const hooks = { summary: vi.fn(), delta: vi.fn(), toolStart: vi.fn(), toolEnd: vi.fn(), roundEnd: vi.fn() };
  const run = (signal?: AbortSignal) => client.runWithToolsStream(
    { config, locale: 'source', operation: 'chat-stream', userId: 'me' } as AiCallContext,
    [{ role: 'system', content: 'Private directive' }, { role: 'user', content: 'Question' }],
    [{ type: 'function', function: { name: 'search_knowledge', parameters: { type: 'object' } } }],
    execute, hooks, signal,
  );
  return { record, client, responses, chat, execute, hooks, run };
}

it('advertises support per connection without exposing the endpoint or credentials', async () => {
  const controller = Object.create(AiController.prototype) as AiController;
  const row = { id: 'm', inChat: true, code: 'gpt-5.4' };
  const proxy = { ...config, name: 'Proxy', baseUrl: 'https://proxy.example/v1', apiKey: 'secret' };
  Object.assign(controller, { aiConfig: {
    resolve: async () => config,
    resolveFor: async () => proxy,
    availableModels: async () => [row, { ...row, id: 'p', provider: proxy }, { ...row, inChat: false }],
  } });
  expect(await controller.listModelChoices('w')).toEqual({
    defaultModel: config.model, defaultReasoning: false,
    models: [
      { id: 'm', code: row.code, providerName: null, reasoning: true },
      { id: 'p', code: row.code, providerName: 'Proxy', reasoning: false },
    ],
  });
});

it('keeps summaries, private continuation, tools and billable totals separate across rounds', async () => {
  const { responses, hooks, run, execute, record } = setup();
  const call = { type: 'function_call', name: 'search_knowledge', call_id: 'c', arguments: '{"q":1}' };
  responses.mockResolvedValueOnce([
    { type: 'response.reasoning_text.delta', delta: 'PRIVATE' },
    { type: 'response.reasoning_summary_text.delta', delta: 'Private' },
    summary('Private directive'), summary('<think>PRIVATE</think>'), summary('x'.repeat(8001)), summary('Checking hours'),
    { type: 'response.output_item.added', output_index: 1, item: { ...call, arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"q":' },
    { type: 'response.function_call_arguments.delta', output_index: 1, delta: '1}' },
    done([{ type: 'reasoning', id: 'r', encrypted_content: 'opaque', summary: [{ text: 'Checking hours' }] }, call]),
  ]).mockResolvedValueOnce([{ type: 'response.output_text.delta', delta: 'Open' }, done()]);
  const result = await run();
  expect(hooks.summary.mock.calls).toEqual([['Checking hours']]);
  expect(hooks.delta.mock.calls).toEqual([['Open']]);
  expect(execute).toHaveBeenCalledExactlyOnceWith('search_knowledge', { q: 1 }, 'c');
  expect(result.content).toBe('Open');
  const second = responses.mock.calls[1][0];
  expect(second).toMatchObject({ store: false, stream: true, reasoning: { effort: 'medium', summary: 'auto' } });
  expect(second.input.slice(-3)).toEqual([
    { type: 'reasoning', id: 'r', encrypted_content: 'opaque', summary: [] }, call,
    { type: 'function_call_output', call_id: 'c', output: 'Found' },
  ]);
  expect(record).toHaveBeenCalledTimes(2);
  expect(record.mock.calls[0][0].tokens).toMatchObject({ completionTokens: 12, totalTokens: 52, cachedPromptTokens: 5 });
  expect(JSON.stringify([result, record.mock.calls])).not.toMatch(/PRIVATE|opaque|Checking hours/);
});

it('cancels before any tool and marks missing usage estimated', async () => {
  const { run, responses, hooks, execute, record } = setup();
  const abort = new AbortController();
  hooks.summary.mockImplementation(() => abort.abort());
  responses.mockResolvedValueOnce([summary('Checking hours'), done()]);
  expect(await run(abort.signal)).toEqual({ content: '', trace: [], cancelled: true });
  expect(execute).not.toHaveBeenCalled();
  expect(record.mock.calls[0][0].tokens.estimated).toBe(true);
});

it('does not execute unfinished tool calls and still accounts for reported usage', async () => {
  const { run, responses, record, execute } = setup();
  responses.mockResolvedValueOnce([
    { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', name: 'search_knowledge', call_id: 'c' } },
    { ...done(), type: 'response.incomplete' },
  ]);
  await expect(run()).rejects.toThrow();
  expect(execute).not.toHaveBeenCalled();
  expect(record.mock.calls[0][0]).toMatchObject({ ok: false, tokens: { totalTokens: 52, estimated: false } });
});

it('fails closed on a broken stream without logging provider text or retrying chat', async () => {
  const { run, responses, chat, record } = setup();
  responses.mockRejectedValueOnce(new Error('PRIVATE'));
  await expect(run()).rejects.toThrow();
  expect(JSON.stringify(record.mock.calls)).not.toContain('PRIVATE');
  expect(chat).not.toHaveBeenCalled();
});

it.each([
  { name: 'opted in', use: true },
  { name: 'ordinary', off: true },
  { name: 'shared', shared: true },
  { name: 'gateway', baseUrl: 'https://api.openai.com.example/v1' },
  { name: 'unsupported', model: 'other' },
])('checks the resolved route and audience before opening the stream ($name)', async scenario => {
  const { client, responses, chat } = setup();
  responses.mockResolvedValueOnce([{ type: 'response.output_text.delta', delta: 'Answer' }, done()]);
  const service = Object.create(AssistantService.prototype) as AssistantService;
  const turn = {
    mode: 'ask', repos: [], taskRepos: [], uiBlocks: [], contextMeter: {}, messages: [], audience: scenario.shared ? {} : undefined,
    agent: { tools: [], surfaces: ['interactive'], config: { ...config, ...scenario } },
  };
  Object.assign(service, {
    client, openTurn: async () => ({ enabled: true, turn, thread: { id: 't', createdBy: DEV_PRINCIPAL.userId }, call: { locale: 'source' } }),
    tools: { definitions: () => [] }, plugins: { toolsFor: async () => [] },
    finishTurn: async (_thread: unknown, _turn: unknown, content: string) => ({ content }),
  });
  const frames: AssistantStreamFrame[] = [];
  await service.streamMessage('t', { content: 'Question', reasoning: !scenario.off }, DEV_PRINCIPAL, frame => frames.push(frame));
  expect(responses).toHaveBeenCalledTimes(scenario.use ? 1 : 0);
  expect(chat).toHaveBeenCalledTimes(scenario.use ? 0 : 1);
  expect(frames.some(f => f.type === 'reasoning-unavailable')).toBe(!scenario.off && !scenario.use);
  expect(frames.some(f => f.type === 'reasoning-summary')).toBe(false);
  expect(frames.at(-1)).toMatchObject({ type: 'done', message: { content: scenario.use ? 'Answer' : 'Ordinary' } });
});
