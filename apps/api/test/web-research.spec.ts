import { currentTrace, withTrace } from '@knowledge/observability/trace';
import { Logger } from '@nestjs/common';
import { lookup } from 'node:dns/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SourcePolicyService } from '../src/ai/source-policy.service.js';
import { AssistantService } from '../src/assistant/assistant.service.js';
import { AssistantToolsService } from '../src/assistant/assistant.tools.js';
import { CiteLabels } from '../src/assistant/citations.js';
import { WebResearchService } from '../src/assistant/web-research.service.js';
import { safeFetch } from '../src/common/safe-fetch.js';

vi.mock('node:dns/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:dns/promises')>(),
  lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]),
}));
vi.mock('../src/common/safe-fetch.js', () => ({ safeFetch: vi.fn() }));

const query = 'PostgreSQL connection pooling';
const start = 'https://docs.example/start';
const final = 'https://docs.example/manual';
const adult = 'https://cdn.adult.example./private';
const blocked = 'https://blocked.example./hidden';
const searchRows = [
  { title: 'Holiday recipes', url: 'https://bakery.example', engine: 'yahoo' },
  { title: query, url: adult, engine: 'bing' },
  { title: query, url: blocked, engine: 'mwmbl' },
  { title: 'Настройка PostgreSQL', url: start, engine: 'wikipedia', positions: [2] },
  { title: query, url: start, engine: 'bing' },
  { title: query, url: 'https://other.example', content: 'XXX videos', engine: 'yahoo' },
  { title: 'PostgreSQL pool', url: final, engine: 'https://sensitive.example' },
];

function setup() {
  const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {
    expect(currentTrace()).not.toHaveProperty('workspaceId');
    expect(currentTrace()).not.toHaveProperty('userId');
    expect(currentTrace()?.traceId).not.toBe('inbound');
  });
  const search = vi.fn(async (_url: URL) => Response.json({ results: searchRows }));
  vi.stubGlobal('fetch', search);
  const config = { get: (key: string) => {
    if (key === 'WEB_SEARCH_URL') return 'http://search.example';
    if (key === 'WEB_ALLOW_PRIVATE_URLS') return false;
    return 10000;
  } };
  const policies = new SourcePolicyService({} as never, config as never);
  vi.spyOn(policies, 'list').mockResolvedValue([{ pattern: 'blocked.example', allow: false }] as never);
  const web = new WebResearchService(config as never, policies);
  const ctx = { webCandidates: new Map<string, string>() };
  const events = () => log.mock.calls.map(([event]) => event);
  return { web, ctx, search, events };
}

describe('web research provenance (#1854)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('filters before shortlisting, resolves only permitted hosts and links redacted search and HTTP events', async () => {
    const { web, ctx, search, events } = setup();
    const result = await withTrace(
      { source: 'http', traceId: 'inbound', workspaceId: 'secret-workspace', userId: 'secret-user' },
      () => web.search('secret-workspace', query, 'open', 1, 'general', ctx),
    );
    expect(search).toHaveBeenCalledTimes(1);
    expect(Object.fromEntries(search.mock.calls[0][0].searchParams)).toMatchObject({ safesearch: '2', language: 'en' });
    expect(result.sources).toMatchObject([{ url: start, retrieval: 'search' }]);
    expect(result.sources[0]).not.toHaveProperty('fetchedAt');
    expect(result.content).toContain('Настройка PostgreSQL');
    expect(result.content).not.toMatch(/bakery|recipes|adult|blocked|manual/);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(safeFetch).not.toHaveBeenCalled();
    const { searchId } = events()[0];
    const candidateId = ctx.webCandidates.get(start);
    expect(candidateId).toBeTruthy();
    expect(events()).toEqual(expect.arrayContaining([
      expect.objectContaining({ searchId, language: 'en', safeSearch: '2' }),
      expect.objectContaining({ searchId, engine: 'yahoo', rank: 1, outcome: 'off-topic' }),
      expect.objectContaining({ searchId, engine: 'bing', rank: 2, outcome: 'adult' }),
      expect.objectContaining({ searchId, engine: 'mwmbl', rank: 3, outcome: 'blocked' }),
      expect.objectContaining({ searchId, candidateId, engine: 'wikipedia', rank: 4, position: 2, event: 'web.dns' }),
    ]));
    expect(events().some(e => e.event === 'web.http.attempt')).toBe(false);

    vi.mocked(safeFetch).mockResolvedValueOnce(Response.redirect(adult));
    expect(await web.fetchPage('secret-workspace', start, 'open', ctx)).toMatchObject({ ok: false, sources: [] });
    const attempt = events().find(e => e.event === 'web.http.attempt');
    expect(attempt).toMatchObject({ candidateId, hop: 0 });
    expect(events()).toContainEqual(expect.objectContaining({ fetchId: attempt.fetchId, hop: 0, redirect: true }));
    expect(events()).toContainEqual(expect.objectContaining({ fetchId: attempt.fetchId, hop: 1, outcome: 'adult' }));
    expect(safeFetch).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(events())).not.toMatch(/example|https?:|PostgreSQL|secret-workspace|Настройка|recipes/);
  });

  it('refuses direct adult URLs and blocked redirects before DNS or a page request to that host', async () => {
    const { web } = setup();
    expect(await web.fetchPage('ws', adult, 'open')).toMatchObject({ ok: false, sources: [] });
    expect(lookup).not.toHaveBeenCalled();
    expect(safeFetch).not.toHaveBeenCalled();
    vi.mocked(safeFetch).mockResolvedValueOnce(Response.redirect(blocked));
    expect(await web.fetchPage('ws', start, 'open')).toMatchObject({ ok: false, sources: [] });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(safeFetch).toHaveBeenCalledTimes(1);
  });

  it('keeps one source per URL through failure, redirect, repeated search and independent citation', async () => {
    const { web, ctx, events } = setup();
    const tools = Object.assign(Object.create(AssistantToolsService.prototype), {
      web, access: { requireRole: vi.fn() }, aiConfig: { resolve: async () => ({ webAccess: { effective: 'open' } }) },
    });
    const service = Object.assign(Object.create(AssistantService.prototype), {
      tools, events: { publish: vi.fn() }, plugins: { isPluginTool: () => false },
      provenance: { decorateSources: (_ws: string, sources: unknown[]) => sources },
      env: { get: () => 30 },
    });
    const turn = {
      ...ctx, labels: new CiteLabels(), collected: new Map(), passages: new Map(), toolErrors: 0,
      agent: { tools: [], surfaces: [] },
    };
    const run = (name: string, args: object) => service.runTool(name, args, { turn, thread: { workspaceId: 'ws' } });
    const search = await run('web_search', { query });
    expect(search.content).toContain('S2');
    expect(search.content).not.toMatch(/sensitive|other.example|XXX videos/);
    expect(events()).toContainEqual(expect.objectContaining({ rank: 5, outcome: 'duplicate' }));
    expect(events()).toContainEqual(expect.objectContaining({ rank: 6, outcome: 'adult' }));
    vi.mocked(safeFetch).mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect(await run('web_fetch', { url: start })).toMatchObject({ ok: false, label: undefined });
    expect(turn.collected.get(start).retrieval).toBe('search');
    vi.mocked(safeFetch).mockResolvedValueOnce(Response.redirect(final))
      .mockResolvedValueOnce(new Response('<h1>Private article</h1><p>Pool sizing.</p>', { headers: { 'content-type': 'text/html' } }));
    expect(await run('web_fetch', { url: start })).toMatchObject({ ok: true, label: 'docs.example/manual' });
    await run('web_search', { query });
    const answer = await service.settleAnswer('ws', 'A search result. [S1]', [...turn.collected.values()], turn.labels, [], 1, 8);
    expect(JSON.parse(JSON.stringify(answer.sources))).toMatchObject([
      { url: start, retrieval: 'search', cite: 'S1', cited: true },
      { url: final, retrieval: 'read', cite: 'S2', cited: false, fetchedAt: expect.any(String), snippet: expect.stringContaining('Pool sizing') },
    ]);
    expect(JSON.stringify(events())).not.toMatch(/example|https?:|PostgreSQL|Private article|Pool sizing/);
  });
});
