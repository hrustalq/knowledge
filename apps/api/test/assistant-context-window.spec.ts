import { describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { contextWindowOf } from '@knowledge/contracts';
import { ContextMeter } from '../src/assistant/context-meter.js';
import { AssistantClient } from '../src/assistant/assistant.client.js';
import { AssistantThreadsService } from '../src/assistant/assistant-threads.service.js';
import type { ResolvedAiConfig } from '../src/ai/ai-config.service.js';

/** #1790: the model's context window is resolved, shown as a donut and checked before a call. */

const config = (contextLimit: number | null): ResolvedAiConfig =>
  ({
    enabled: true,
    provider: 'opencode-go',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    model: 'deepseek-v4.1-flash',
    apiKey: 'k',
    timeoutMs: 1_000,
    privateOk: false,
    temperature: 0.2,
    maxToolCalls: 8,
    contextLimit,
  }) as ResolvedAiConfig;

describe('contextWindowOf', () => {
  it('prefers the row number over the code table, and knows no window for an unknown code', () => {
    expect(contextWindowOf('deepseek-v4.1-flash')).toBe(1_000_000);
    expect(contextWindowOf('deepseek-v4.1-flash', 128_000)).toBe(128_000);
    expect(contextWindowOf('some-unknown-model')).toBeNull();
    expect(contextWindowOf('some-unknown-model', null)).toBeNull();
  });
});

describe('AssistantClient context window guard', () => {
  type Guard = (config: ResolvedAiConfig, messages: unknown[]) => void;
  const guard = (client: AssistantClient) =>
    (client as unknown as { assertFitsContext: Guard }).assertFitsContext.bind(client);

  it('refuses a prompt larger than the window, with the numbers in the error', () => {
    const assert = guard(new AssistantClient({} as never));
    // 1000 chars ≈ 250 tokens by the chars/4 estimate; a 100-token window cannot take it.
    expect(() => assert(config(100), [{ role: 'user', content: 'x'.repeat(1_000) }])).toThrow(BadRequestException);
  });

  it('lets a prompt inside the window through', () => {
    const assert = guard(new AssistantClient({} as never));
    expect(() => assert(config(1_000), [{ role: 'user', content: 'x'.repeat(400) }])).not.toThrow();
  });

  it('skips the check when the model has no known window', () => {
    const assert = guard(new AssistantClient({} as never));
    expect(() => assert(config(null), [{ role: 'user', content: 'x'.repeat(1_000_000) }])).not.toThrow();
  });
});

describe('AssistantThreadsService.threadContext', () => {
  const thread = { id: 't1', workspaceId: 'w1', modelId: null } as never;

  function service(usage: unknown, config: Partial<ResolvedAiConfig>) {
    const findFirst = vi.fn(async () => usage);
    const resolveFor = vi.fn(async () => ({ ...({ model: 'deepseek-v4.1-flash', contextLimit: 1_000_000 } as ResolvedAiConfig), ...config }));
    const svc = Object.create(AssistantThreadsService.prototype) as AssistantThreadsService;
    const prisma = { aiUsage: { findFirst } };
    Object.assign(svc, { prisma, aiConfig: { resolveFor } });
    return { svc, prisma, findFirst, resolveFor };
  }

  it('sizes from the latest call of the thread against the resolved model window', async () => {
    const { svc, findFirst, resolveFor } = service(
      { promptTokens: 120_000, completionTokens: 3_000, estimated: false },
      { contextLimit: 1_000_000 },
    );
    expect(await svc.threadContext(thread)).toEqual({
      usedTokens: 123_000,
      limitTokens: 1_000_000,
      model: 'deepseek-v4.1-flash',
      estimated: false,
    });
    expect(findFirst.mock.calls[0]![0]).toMatchObject({ where: { threadId: 't1', ok: true, operation: { in: ['chat', 'chat-stream'] } }, orderBy: { createdAt: 'desc' } });
    expect(resolveFor).toHaveBeenCalledWith('w1', 'chat', null);
  });

  it('bounds the usage read to the last surviving message when a thread was rewound', async () => {
    const until = new Date('2026-12-17T00:00:00Z');
    const { svc, findFirst } = service({ promptTokens: 10, completionTokens: 5, estimated: true }, {});
    expect(await svc.threadContext(thread, until)).toMatchObject({ usedTokens: 15, estimated: true });
    expect(findFirst.mock.calls[0]![0].where).toMatchObject({ threadId: 't1', createdAt: { lte: until } });
  });

  it('restores the last surviving snapshot without waiting for billing, and compares a new pin', async () => {
    const { svc, prisma, findFirst } = service(null, { model: 'new', contextLimit: 80 });
    const snapshot = { model: 'agent', limitTokens: 200, usedTokens: 100, estimated: false };
    const active = { id: 't1', workspaceId: 'w1', modelId: null as string | null, createdAt: new Date(), updatedAt: new Date() };
    const messages = [
      { id: 'reply', role: 'assistant', contextUsage: { ...snapshot, pin: null }, createdAt: new Date() },
      { id: 'user', role: 'user', createdAt: new Date() },
    ];
    Object.assign(svc, { getThreadOrThrow: async () => active });
    Object.assign(prisma, { assistantMessage: { findMany: async () => messages } });
    expect((await svc.getThread('t1')).context).toEqual(snapshot);
    active.modelId = 'new-id';
    expect((await svc.getThread('t1')).context).toEqual({
      ...snapshot, model: 'new', measuredModel: 'agent', limitTokens: 80,
    });
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('answers null before the first call', async () => {
    const { svc } = service(null, {});
    expect(await svc.threadContext(thread)).toBeNull();
  });
});

describe('context measurements', () => {
  const meter = () => new ContextMeter(config(1_000), { documents: 200, attachments: 100, memory: 80, skills: 40 });
  const messages = [
    { role: 'system' as const, content: 's'.repeat(240) },
    { role: 'user' as const, content: 'q'.repeat(460) },
  ];

  it('counts each resource once, keeps the output separate and reconciles to provider usage', () => {
    const context = meter();
    context.begin(messages, undefined);
    expect(context.current).toMatchObject({
      usedTokens: 175,
      estimated: true,
      breakdown: { system: 50, skills: 10, chat: 20, documents: 50, attachments: 25, memory: 20, output: 0 },
    });
    context.finish({ promptTokens: 331, completionTokens: 27, totalTokens: 358, estimated: false });
    expect(context.current).toMatchObject({ usedTokens: 358, estimated: false, breakdown: { output: 27 } });
    expect(Object.values(context.current!.breakdown!).reduce((a, b) => a + b)).toBe(358);
  });

  it('replaces the preceding round and attributes results to their own calls, even in reverse order', () => {
    const context = meter();
    context.begin(messages, undefined);
    context.finish({ promptTokens: 500, completionTokens: 100, totalTokens: 600, estimated: false });
    const calls = ['web_fetch', 'read_document', 'custom_tool'].map((name) => ({
      type: 'function' as const, id: name + '-id', function: { name, arguments: '{}' },
    }));
    const tools = [{ type: 'function', function: { name: 'custom_tool' } }];
    context.begin([
      ...messages,
      { role: 'assistant', tool_calls: calls },
      { role: 'tool', tool_call_id: 'custom_tool-id', content: 'x'.repeat(400) },
      { role: 'tool', tool_call_id: 'read_document-id', content: 'x'.repeat(120) },
      { role: 'tool', tool_call_id: 'web_fetch-id', content: 'x'.repeat(800) },
    ], tools);
    const breakdown = context.current!.breakdown!;
    expect(breakdown).toMatchObject({ web: 200, documents: 80, chat: 20, output: 0 });
    expect(breakdown.tools).toBeCloseTo((400 + JSON.stringify(tools).length + JSON.stringify(calls).length) / 4, 0);
    expect(context.current!.usedTokens).toBe(Math.ceil((2020 + JSON.stringify(tools).length + JSON.stringify(calls).length) / 4));
  });

  it('streams bounded estimates and includes the last fragment when the provider omits usage', () => {
    const context = meter();
    context.onUpdate = vi.fn();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
    try {
      context.begin(messages, undefined);
      context.append(40);
      expect(context.onUpdate).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(200);
      context.append(40);
      expect(context.onUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ usedTokens: 195 }));
      context.append(4);
      context.finish({ promptTokens: 175, completionTokens: 0, totalTokens: 175, estimated: true });
      expect(context.current).toMatchObject({ usedTokens: 196, estimated: true, breakdown: { output: 21 } });
    } finally {
      clock.mockRestore();
    }
  });
});
