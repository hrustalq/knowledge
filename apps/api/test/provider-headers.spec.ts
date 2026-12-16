import { describe, expect, it, vi } from 'vitest';

/**
 * #1788: OpenCode Go refuses an inference call without `x-opencode-session`
 * (400 MissingSessionID). #1761 sent it from AssistantClient only, so relation
 * extraction and OCR — the other two callers that dial a workspace provider —
 * still missed it. The headers now come from one helper and every dialer asks it.
 */

const sentHeaders: Array<Record<string, string>> = [];
vi.mock('../src/ai/provider-endpoint.js', () => ({
  providerFetch: () => async (_url: string, init: { headers: Record<string, string>; body: string }) => {
    sentHeaders.push(init.headers);
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"relations":[]}' } }] }), { status: 200 });
  },
}));

let openaiOptions: { defaultHeaders?: Record<string, string> } | null = null;
vi.mock('openai', () => ({
  default: class {
    chat = {
      completions: {
        create: async () => ({
          choices: [{ message: { content: '# Title' } }],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        }),
      },
    };
    constructor(options: { defaultHeaders?: Record<string, string> }) {
      openaiOptions = options;
    }
  },
}));

const { providerHeaders } = await import('../src/ai/provider-headers.js');
const { OpenAICompatibleExtractor } = await import('../src/extraction/openai-compatible.provider.js');
const { OcrParser } = await import('../src/import/parsers/ocr.parser.js');

describe('providerHeaders', () => {
  it('gives OpenCode Go a ses_… session id and a client User-Agent', () => {
    const headers = providerHeaders('opencode-go');
    expect(headers['x-opencode-session']).toMatch(/^ses_/);
    expect(headers['User-Agent']).toMatch(/^knowledge-platform\//);
  });

  it('gives the pay-as-you-go OpenCode kind the User-Agent but no session id', () => {
    const headers = providerHeaders('opencode');
    expect(headers['x-opencode-session']).toBeUndefined();
    expect(headers['User-Agent']).toMatch(/^knowledge-platform\//);
  });

  it('gives every other kind (and none) no extra headers at all', () => {
    expect(providerHeaders('openai-compatible')).toEqual({});
    expect(providerHeaders('deepseek')).toEqual({});
    expect(providerHeaders(null)).toEqual({});
    expect(providerHeaders(undefined)).toEqual({});
  });
});

describe('relation extraction headers (#1788)', () => {
  const usage = { record: vi.fn().mockResolvedValue(undefined) };
  const input = {
    documentTitle: 'T',
    chunks: [{ chunkId: 'c1', headingPath: [], text: 'body' }],
    maxChunks: 5,
    minConfidence: 0,
    config: {} as never,
    userId: null,
  };

  it('sends x-opencode-session on an OpenCode Go extractor, the same id across its calls', async () => {
    const extractor = new OpenAICompatibleExtractor('https://opencode.ai/inference/go/openai/v1', 'm', 'k', usage as never, false, 'opencode-go');
    await extractor.extract(input as never);
    await extractor.extract(input as never);
    const [first, second] = sentHeaders.slice(-2);
    expect(first!['x-opencode-session']).toMatch(/^ses_/);
    expect(second!['x-opencode-session']).toBe(first!['x-opencode-session']);
  });

  it('sends no session id for another provider kind', async () => {
    const extractor = new OpenAICompatibleExtractor('https://api.deepseek.com', 'm', 'k', usage as never, false, 'deepseek');
    await extractor.extract(input as never);
    expect(sentHeaders.at(-1)!['x-opencode-session']).toBeUndefined();
  });
});

describe('OCR headers (#1788)', () => {
  const agent = (provider: string) => ({
    enabled: true,
    missing: [],
    config: { enabled: true, provider, model: 'm', baseUrl: 'https://opencode.ai/inference/go/openai/v1', apiKey: 'k', timeoutMs: 1_000, privateOk: false },
  });
  const ctx = {
    workspaceId: 'w',
    importId: 'i',
    userId: 'u',
    filename: 'page.png',
    contentType: 'image/png',
    onStage: async () => {},
  };

  it('hands the OpenAI client the OpenCode Go session header', async () => {
    openaiOptions = null;
    const parser = new OcrParser({ resolve: async () => agent('opencode-go') } as never, { record: vi.fn().mockResolvedValue(undefined) } as never);
    await parser.parse(new Uint8Array([1, 2, 3]), ctx as never);
    expect(openaiOptions?.defaultHeaders?.['x-opencode-session']).toMatch(/^ses_/);
  });

  it('hands it nothing generation-altering for another provider kind', async () => {
    openaiOptions = null;
    const parser = new OcrParser({ resolve: async () => agent('openai-compatible') } as never, { record: vi.fn().mockResolvedValue(undefined) } as never);
    await parser.parse(new Uint8Array([1, 2, 3]), ctx as never);
    expect(openaiOptions?.defaultHeaders).toEqual({});
  });
});
