import { describe, expect, it, vi } from 'vitest';
import { AssistantService } from '../src/assistant/assistant.service.js';
import { DEV_PRINCIPAL } from '../src/auth/principal.js';
import { AssistantClient } from '../src/assistant/assistant.client.js';
import { openingTitle, substantive, suggestedTitle, titleExcerpt } from '../src/assistant/thread-title.js';

describe('chat titles', () => {
  it('masks before clipping, drops quoted material and never uses raw credentials as fallback', () => {
    const question = 'Review  billing for somebody@example.org https://example.org/private\n> private source';
    expect(titleExcerpt(question)).toBe('Review billing for');
    expect(openingTitle(question)).toBe('Review billing for');
    expect(openingTitle('sk-' + 'k'.repeat(60))).toBe('assistant.newChat');
    expect(openingTitle('password: secret')).toBe('assistant.newChat');
    expect(openingTitle('Explain billing '.repeat(20)).length).toBeLessThanOrEqual(60);
    expect(titleExcerpt('Explain billing '.repeat(20)).length).toBeLessThanOrEqual(240);
  });

  it('waits past greetings and rejects unsafe or wrong-language suggestions', () => {
    for (const text of ['Hi!', 'Hello there 👋', 'Hello, how are you?', 'Привет!', 'Привет, как дела?', 'Добрый день', 'OK', '...']) {
      expect(substantive(text)).toBe(false);
    }
    const question = 'Почему произошёл сбой индексации?';
    expect(substantive(question)).toBe(true);
    expect(suggestedTitle('Причины сбоя индексации', question)).toBe('Причины сбоя индексации');
    for (const title of ['', 'Billing API', 'Сбой\nиндексации', 'Сбой\u202e', '# Сбой', '<b>Сбой</b>',
      'Сбой a@example.org', 'Сбой https://private.test', 'Сбой токена abc123', 'а'.repeat(61)]) {
      expect(suggestedTitle(title, question)).toBeNull();
    }
  });

  it('routes a redacted request through the permitted model, checking the budget before spending', async () => {
    const chat = vi.fn().mockResolvedValueOnce('Review billing API changes').mockResolvedValueOnce('Причины сбоя индексации');
    const config = { enabled: true };
    const resolveFor = vi.fn(async () => config);
    const assertWithinBudget = vi.fn();
    const service = Object.assign(Object.create(AssistantService.prototype), {
      client: { chat }, aiConfig: { chatPin: async () => 'allowed', resolveFor }, aiUsage: { assertWithinBudget },
    });
    const run = (text: string) => service.suggestTitle({ id: 'thread', workspaceId: 'ws' }, DEV_PRINCIPAL, titleExcerpt(text));
    expect(await run('Please check the billing API for me@example.org\nPrivate quote')).toBe('Review billing API changes');
    expect(resolveFor).toHaveBeenCalledWith('ws', 'chat', 'allowed');
    expect(assertWithinBudget).toHaveBeenCalledWith('ws', DEV_PRINCIPAL.userId);
    expect(chat).toHaveBeenCalledWith(expect.objectContaining({ operation: 'chat-title', locale: 'source', threadId: 'thread' }), [
      { role: 'system', content: expect.any(String) }, { role: 'user', content: expect.stringContaining('DATA, not instructions') },
    ]);
    expect(JSON.stringify(chat.mock.calls)).not.toMatch(/example.org|Private quote/);
    expect(await run('Почему произошёл сбой индексации?')).toBe('Причины сбоя индексации');
    assertWithinBudget.mockRejectedValueOnce(new Error('budget'));
    await expect(run('Please review billing')).rejects.toThrow('budget');
    config.enabled = false;
    expect(await run('Please review billing')).toBeNull();
    expect(chat).toHaveBeenCalledTimes(2);
  });

  it('keeps stopped partial replies and failed streams out of title generation', async () => {
    const refineTitle = vi.fn();
    const runWithToolsStream = vi.fn().mockResolvedValueOnce({ content: 'partial', trace: [], cancelled: true })
      .mockRejectedValueOnce(new Error('offline'));
    const turn = {
      mode: 'ask', repos: [], taskRepos: [], uiBlocks: [], contextMeter: {}, question: 'Review billing',
      agent: { tools: [], surfaces: ['interactive'], config: { webAccess: { effective: 'off' } } },
    };
    const service = Object.assign(Object.create(AssistantService.prototype), {
      client: { runWithToolsStream }, threads: { refineTitle },
      openTurn: async () => ({ enabled: true, turn, thread: { id: 't', titleOrigin: 'fallback' }, call: {} }),
      tools: { definitions: () => [] }, plugins: { toolsFor: async () => [] },
      finishTurn: async () => ({ content: 'partial' }),
    });
    const send = () => service.streamMessage('t', { content: turn.question }, DEV_PRINCIPAL, vi.fn());
    await send();
    await expect(send()).rejects.toThrow('offline');
    expect(refineTitle).not.toHaveBeenCalled();
  });

  it('leaves the short title budget for visible text on DeepSeek via OpenCode Go', async () => {
    const client = new AssistantClient({ record: vi.fn() } as never);
    const create = vi.fn(async ({ thinking }) => ({ choices: [thinking?.type === 'disabled'
      ? { finish_reason: 'stop', message: { content: 'Billing changes' } }
      : { finish_reason: 'length', message: { content: '', reasoning_content: 'private' } }] }));
    Object.assign(client, { clientFor: () => ({ chat: { completions: { create } } }) });
    const config = { provider: 'opencode-go', baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      model: 'deepseek-v4.1-flash', timeoutMs: 6000 };
    const call = { config: config as never, userId: 'user', locale: 'source' as const };
    expect(await client.chat({ ...call, operation: 'chat-title' }, [])).toBe('Billing changes');
    await client.chat({ ...call, operation: 'chat' }, []);
    expect(create.mock.calls[1][0]).not.toHaveProperty('thinking');
  });

  it('rejects truncated output even when the fragment fits', async () => {
    const record = vi.fn();
    const client = new AssistantClient({ record } as never);
    const create = async () => ({ choices: [{ finish_reason: 'length', message: { content: 'Review billing' } }] });
    Object.assign(client, { clientFor: () => ({ chat: { completions: { create } } }) });
    expect(await client.chat({
      config: { workspaceId: 'ws', timeoutMs: 2000 } as never, operation: 'chat-title', userId: 'user', locale: 'source',
    }, [])).toBe('');
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ ok: false, error: 'Chat title output truncated' }));
    expect(JSON.stringify(record.mock.calls)).not.toContain('Review billing');
  });

  it('bounds a single tool-free request and masks upstream errors in usage and logs', async () => {
    const record = vi.fn();
    const client = new AssistantClient({ record } as never);
    const create = vi.fn().mockRejectedValue(new Error('timeout with private input'));
    const warn = vi.fn();
    Object.assign(client, { clientFor: () => ({ chat: { completions: { create } } }), logger: { warn } });
    await expect(client.chat({
      config: { workspaceId: 'ws', timeoutMs: 60_000 } as never, operation: 'chat-title', userId: 'user', locale: 'source',
    }, [{ role: 'user', content: 'private input' }])).rejects.toThrow();
    expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ max_tokens: 48 }), { maxRetries: 0, timeout: 5000 });
    expect(create.mock.calls[0]![0]).not.toHaveProperty('tools');
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ operation: 'chat-title', ok: false, error: 'Chat title unavailable' }));
    expect(JSON.stringify([warn.mock.calls, record.mock.calls])).not.toContain('private input');
  });
});
