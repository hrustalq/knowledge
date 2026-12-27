import { describe, expect, it, vi } from 'vitest';
import { suggestAnswer } from '../src/ai/onboarding-provider.js';
import { safeFetch } from '../src/common/safe-fetch.js';

vi.mock('../src/common/safe-fetch.js', () => ({ safeFetch: vi.fn() }));

describe('optional onboarding proposals (#2057, #2058)', () => {
  const provider = { baseUrl: 'https://example.test', model: 'mock', apiKey: 'test' };
  const ask = async () => (await suggestAnswer(provider, '{"text":"write"}', 'goal')).result;

  it.each([
    'not JSON', '{}', '{"goal":"invented"}', '{"goal":"other","action":"write"}',
    JSON.stringify({ goal: 'other', text: 'x'.repeat(20_000) }),
  ])('rejects malformed, out-of-catalogue, actionable and oversized content (%#)', async content => {
    vi.mocked(safeFetch).mockResolvedValueOnce(Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] }));
    expect(await ask()).toEqual({ status: 'unavailable' });
  });

  it.each([
    { content: '{"capabilityId":"nonexistent"}' },
    { content: '{"capabilityId":"search","action":"apply"}' },
    { content: '{"goal":"research"}' },
    { content: '{"capabilityId":"search"}', tool_calls: [{ name: 'write' }] },
    { content: '{"capabilityId":"search"}', function_call: { name: 'write' } },
    { content: '{"capabilityId":"search"}', refusal: 'no' },
  ])('rejects untrusted tool output and still counts billed tokens (%#)', async message => {
    vi.mocked(safeFetch).mockResolvedValueOnce(Response.json({
      choices: [{ finish_reason: 'stop', message }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }));
    const { result, tokens } = await suggestAnswer(provider, 'private', 'tool');
    expect(result).toEqual({ status: 'unavailable' });
    expect(tokens).toMatchObject({ totalTokens: 15, estimated: false });
  });

  it.each([{ contextLimit: 8 }, { contextLimit: 8192, providerLimits: { inputLimit: 8 } }])(
    'does not disclose or charge when the configured input window is too small (%#)', async limits => {
      vi.mocked(safeFetch).mockClear();
      const reply = await suggestAnswer({ ...provider, ...limits }, 'private', 'goal');
      expect(reply).toEqual({ result: { status: 'unavailable' }, tokens: null });
      expect(safeFetch).not.toHaveBeenCalled();
    },
  );

  it.each([{ prompt_cache_hit_tokens: 6 }, { prompt_tokens_details: { cached_tokens: 6 } }])(
    'preserves cached prompt usage for discounted billing (%#)', async cache => {
      vi.mocked(safeFetch).mockResolvedValueOnce(Response.json({
        choices: [{ finish_reason: 'stop', message: { content: '{"goal":"research"}' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, ...cache },
      }));
      const { tokens } = await suggestAnswer(provider, 'private', 'goal');
      expect(tokens).toMatchObject({ promptTokens: 10, cachedPromptTokens: 6, estimated: false });
    },
  );

  it('fails closed without leaking a refusal or provider diagnostics', async () => {
    vi.mocked(safeFetch)
      .mockResolvedValueOnce(Response.json({ choices: [
        { finish_reason: 'stop', message: { content: '{"goal":"other"}', refusal: 'denied' } },
      ] }))
      .mockResolvedValueOnce(new Response('private upstream message', { status: 500 }))
      .mockRejectedValueOnce(new Error('timeout'));
    for (let i = 0; i < 3; i++) expect(await ask()).toEqual({ status: 'unavailable' });
  });
});
