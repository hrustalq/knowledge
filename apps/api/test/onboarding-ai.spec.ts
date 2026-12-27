import { describe, expect, it, vi } from 'vitest';
import { suggestGoal } from '../src/ai/onboarding-provider.js';
import { safeFetch } from '../src/common/safe-fetch.js';

vi.mock('../src/common/safe-fetch.js', () => ({ safeFetch: vi.fn() }));

describe('optional goal suggestion (#2057)', () => {
  const provider = { baseUrl: 'https://example.test', model: 'mock' };
  const ask = () => suggestGoal(provider, 'test', '{"text":"write"}');

  it.each([
    'not JSON', '{}', '{"goal":"invented"}', '{"goal":"other","action":"write"}',
    JSON.stringify({ goal: 'other', text: 'x'.repeat(20_000) }),
  ])('rejects malformed, out-of-catalogue, actionable and oversized content (%#)', async content => {
    vi.mocked(safeFetch).mockResolvedValueOnce(Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] }));
    expect(await ask()).toEqual({ status: 'unavailable' });
  });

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
