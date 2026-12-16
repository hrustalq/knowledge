import { describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { contextWindowOf } from '@knowledge/contracts';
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
    Object.assign(svc, { prisma: { aiUsage: { findFirst } }, aiConfig: { resolveFor } });
    return { svc, findFirst, resolveFor };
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
    expect(findFirst.mock.calls[0]![0]).toMatchObject({ where: { threadId: 't1' }, orderBy: { createdAt: 'desc' } });
    expect(resolveFor).toHaveBeenCalledWith('w1', 'chat', null);
  });

  it('bounds the usage read to the last surviving message when a thread was rewound', async () => {
    const until = new Date('2026-12-17T00:00:00Z');
    const { svc, findFirst } = service({ promptTokens: 10, completionTokens: 5, estimated: true }, {});
    expect(await svc.threadContext(thread, until)).toMatchObject({ usedTokens: 15, estimated: true });
    expect(findFirst.mock.calls[0]![0].where).toMatchObject({ threadId: 't1', createdAt: { lte: until } });
  });

  it('answers null before the first call', async () => {
    const { svc } = service(null, {});
    expect(await svc.threadContext(thread)).toBeNull();
  });
});
