import { describe, expect, it } from 'vitest';
import { AssistantClient } from '../src/assistant/assistant.client.js';
import type { ResolvedAiConfig } from '../src/ai/ai-config.service.js';

/**
 * OpenCode Go's inference endpoint refuses a call without `x-opencode-session`
 * (400 MissingSessionID, #1761): the SDK client carries a stable `ses_…` header
 * per client instance, and no other provider kind sends one.
 */
function config(over: Partial<ResolvedAiConfig> = {}): ResolvedAiConfig {
  return {
    enabled: true,
    provider: 'opencode-go',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    apiKey: 'oc_sk_test',
    timeoutMs: 1_000,
    privateOk: false,
    ...over,
  } as ResolvedAiConfig;
}

type Sdk = { _options: { defaultHeaders?: Record<string, string | undefined> } };

const headersOf = (sdk: unknown) => (sdk as Sdk)._options.defaultHeaders ?? {};
const clientFor = (client: AssistantClient, c: ResolvedAiConfig) =>
  (client as unknown as { clientFor(config: ResolvedAiConfig): unknown }).clientFor(c);

describe('AssistantClient OpenCode Go session header', () => {
  it('sends a stable ses_… header per client, and none for another kind', () => {
    const client = new AssistantClient({} as never);

    const session = headersOf(clientFor(client, config()))['x-opencode-session'];
    expect(session).toMatch(/^ses_/);
    // The cached client is reused, so every call it makes carries the same id.
    expect(headersOf(clientFor(client, config()))['x-opencode-session']).toBe(session);

    const plain = clientFor(client, config({ provider: 'opencode', baseUrl: 'https://opencode.ai/inference/openai/v1' }));
    expect(headersOf(plain)['x-opencode-session']).toBeUndefined();
  });
});
