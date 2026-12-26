import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { main } from '../src/commands.js';
import { emptyConfig, writeConfig } from '../src/config.js';
import { IMPORT_MAX_CHARS } from '../src/memory-import.js';
import { configPath } from '../src/paths.js';
import { Reporter } from '../src/report.js';

class Capture {
  text = '';
  write(chunk: string): boolean {
    this.text += chunk;
    return true;
  }
}

interface Call {
  method: string;
  path: string;
  body: unknown;
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const PERSONAL = '55555555-5555-4555-8555-555555555555';
const NAMED = '66666666-6666-4666-8666-666666666666';
const BANK = {
  id: 'b-1',
  bankId: 'default',
  name: 'Default',
  projectId: null,
  facts: 0,
  observations: 0,
  lastWriteAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
};
const DISPOSITION = { skepticism: 3, literalism: 3, empathy: 3 };

/** A shape-valid answer per memory route, so the human formatting runs for real. */
function defaultAnswer(call: Call): unknown {
  const pathname = new URL(`https://kb.test${call.path}`).pathname;
  const segments = pathname.split('/').filter(Boolean);
  const tail = segments[segments.length - 1];
  if (call.method === 'DELETE') {
    if (tail === 'observations') return { deleted: 0 };
    return undefined;
  }
  if (pathname === '/v1/memory/banks') {
    return call.method === 'POST' ? BANK : { banks: [BANK], apiUrl: 'https://kb.test/api', consolidation: false };
  }
  if (tail === 'profile') return { bankId: 'default', name: 'Default', mission: '', disposition: DISPOSITION };
  if (tail === 'settings') {
    return {
      bankId: 'default',
      enableObservations: true,
      reflectMission: '',
      observationsMission: '',
      maxObservationsPerScope: -1,
      consolidationSourceFactsMaxTokens: 4096,
      consolidationSourceFactsMaxTokensPerObservation: -1,
      consolidationStrategies: [],
      disposition: DISPOSITION,
    };
  }
  if (tail === 'retain') return { bankId: 'default', itemsCount: 1, async: false, operationId: null };
  if (tail === 'recall') return { results: [] };
  if (tail === 'reflect') return { text: 'answer' };
  if (tail === 'consolidate') return { operationId: 'o-1', deduplicated: false };
  if (tail === 'memories') return { bank: BANK, items: [], total: 0 };
  if (tail === 'observations' || tail === 'scopes') {
    return tail === 'scopes'
      ? { scopes: [], total: 0, limit: 10, offset: 0 }
      : { bank: BANK, items: [], total: 0 };
  }
  if (tail === 'mental-models') {
    return call.method === 'POST' ? { mentalModelId: 'm1', operationId: 'o-1' } : { items: [], total: 0, limit: 50, offset: 0 };
  }
  if (tail === 'directives') return call.method === 'POST' ? directive() : { items: [], total: 0, limit: 50, offset: 0 };
  if (tail === 'operations') return { bankId: 'default', total: 0, limit: 50, offset: 0, operations: [] };
  if (tail === 'stats') {
    return {
      bankId: 'default',
      totalNodes: 0,
      totalDocuments: 0,
      nodesByFactType: {},
      pendingOperations: 0,
      failedOperations: 0,
      lastMemoryWriteAt: null,
      pendingConsolidation: 0,
      totalObservations: 0,
      pausedMentalModels: 0,
    };
  }
  if (tail === 'history') return { items: [] };
  if (tail === 'promote') {
    return {
      captureId: 'c-1',
      state: 'proposed',
      outcome: null,
      mergeRequestId: 'mr-1',
      targetDocumentId: null,
      glossaryTermId: null,
      webUrl: null,
      similar: [],
    };
  }
  if (segments.includes('mental-models')) {
    if (tail === 'refresh') return { operationId: 'o-1', status: 'queued' };
    return model();
  }
  if (segments.includes('directives')) return directive();
  if (segments.includes('memories') && segments.length === 6) return memoryDetail();
  if (segments.includes('operations')) return { operationId: 'o1', status: 'queued' };
  return BANK;
}

function model() {
  return {
    id: 'm1',
    bankId: 'default',
    name: 'Profile',
    sourceQuery: 'q',
    content: 'c',
    tags: [],
    maxTokens: null,
    trigger: null,
    lastRefreshedAt: null,
    lastMemorySeenAt: null,
    lastRefreshFailedAt: null,
    lastFullRefreshedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    isStale: false,
    reflectResponse: null,
  };
}

function directive() {
  return {
    id: 'd1',
    bankId: 'default',
    name: 'Rule',
    content: 'Be terse',
    priority: 5,
    isActive: true,
    tags: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function memoryDetail() {
  return {
    id: 'm-1',
    type: 'world',
    text: 'a fact',
    context: null,
    documentId: 'doc-1',
    tags: [],
    sourceMemoryIds: [],
    proofCount: 1,
    metadata: {},
    occurredStart: null,
    occurredEnd: null,
    mentionedAt: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

/** A HOME whose default profile points at a fake server, and the fetch recording what each command calls. */
function harness(responder: (call: Call) => unknown = defaultAnswer): {
  env: NodeJS.ProcessEnv;
  cwd: string;
  calls: Call[];
  fetch: typeof globalThis.fetch;
} {
  const root = tempDir('knowledge-cli-memory-');
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH ?? '' };
  const cfg = emptyConfig();
  cfg.profiles.default = { url: 'https://kb.test', apiKey: 'kn_x', workspaceId: 'w-1', projectId: 'p-1', bankId: 'old-workspace' };
  writeConfig(cfg, configPath(env));
  const calls: Call[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(url));
    const call: Call = {
      method: init?.method ?? 'GET',
      path: `${u.pathname}${u.search}`,
      body: init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined,
    };
    if (u.pathname === '/v1/mcp/connection') {
      return Response.json({
        url: 'https://kb.test/v1/mcp', authMode: 'api-key',
        memory: { workspaceId: 'w-1', scope: 'write', access: 'write', reason: null, mcpOnly: false, auto: true },
      });
    }
    if (u.pathname === '/v1/workspaces') return Response.json({ workspaces: [{ workspaceId: 'w-1', name: 'Work', slug: 'work' }] });
    if (u.pathname === '/v1/projects') return Response.json({ projects: [{ projectId: 'p-2', name: 'Network', slug: 'network' }] });
    if (u.pathname === '/v1/memory/session') {
      const projectId = u.searchParams.get('projectId');
      const project = projectId ? { id: null, projectId, bankId: 'project:' + projectId } : null;
      return Response.json({ workspaceId: 'w-1', personal: { bankId: 'agent:external:user:alice', id: PERSONAL, projectId: null }, project });
    }
    if (u.pathname === '/v1/memory/banks' && call.method === 'GET') {
      // Name lookup and list share this endpoint.
      calls.push(call);
      return Response.json({ banks: [{ ...BANK, id: NAMED, bankId: 'agent' }] });
    }
    calls.push(call);
    const answer = responder(call);
    if (answer === undefined) return new Response(null, { status: 204 });
    return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;
  return { env, cwd: repo, calls, fetch };
}

async function runMemory(
  argv: string[],
  h: ReturnType<typeof harness>,
  extra: { stdin?: string } = {},
): Promise<{ code: number; out: string; err: string }> {
  const out = new Capture();
  const err = new Capture();
  const code = await main(argv, {
    env: h.env,
    cwd: h.cwd,
    fetch: h.fetch,
    reporter: new Reporter(false, out as unknown as NodeJS.WritableStream, err as unknown as NodeJS.WritableStream),
    interactive: false,
    ...(extra.stdin === undefined ? {} : { stdin: extra.stdin }),
  });
  return { code, out: out.text, err: err.text };
}

describe('knowledge memory route mapping', () => {
  const cases: { name: string; argv: string[]; method: string; path: string; body?: unknown }[] = [
    { name: 'banks list', argv: ['memory', 'banks', 'list'], method: 'GET', path: '/v1/memory/banks?workspaceId=w-1' },
    {
      name: 'banks create',
      argv: ['memory', 'banks', 'create', 'agent', '--name', 'Agent', '--mission', 'Keep notes'],
      method: 'POST',
      path: '/v1/memory/banks',
      body: { workspaceId: 'w-1', bankId: 'agent', name: 'Agent', mission: 'Keep notes' },
    },
    { name: 'banks get', argv: ['memory', 'banks', 'get', 'agent'], method: 'GET', path: '/v1/memory/banks/agent' },
    {
      name: 'banks bind to the workspace',
      argv: ['memory', 'banks', 'bind', 'agent', '--project', 'none'],
      method: 'PATCH',
      path: '/v1/memory/banks/agent',
      body: { projectId: null },
    },
    {
      name: 'banks bind to a project',
      argv: ['memory', 'banks', 'bind', 'agent', '--project', 'p-2'],
      method: 'PATCH',
      path: '/v1/memory/banks/agent',
      body: { projectId: 'p-2' },
    },
    {
      name: 'banks delete (confirmed)',
      argv: ['memory', 'banks', 'delete', 'agent', '--confirm', 'agent'],
      method: 'DELETE',
      path: '/v1/memory/banks/agent?confirm=agent',
    },
    { name: 'profile get', argv: ['memory', 'profile'], method: 'GET', path: '/v1/memory/banks/default/profile' },
    {
      name: 'profile set',
      argv: ['memory', 'profile', 'set', '--mission', 'M', '--skepticism', '3', '--literalism', '4', '--empathy', '5'],
      method: 'PUT',
      path: '/v1/memory/banks/default/profile',
      body: { mission: 'M', disposition: { skepticism: 3, literalism: 4, empathy: 5 } },
    },
    { name: 'settings get', argv: ['memory', 'settings'], method: 'GET', path: '/v1/memory/banks/default/settings' },
    {
      name: 'settings set',
      argv: ['memory', 'settings', 'set', '--observations', 'off', '--max-observations', '10'],
      method: 'PATCH',
      path: '/v1/memory/banks/default/settings',
      body: { enableObservations: false, maxObservationsPerScope: 10 },
    },
    { name: 'settings reset', argv: ['memory', 'settings', 'reset'], method: 'DELETE', path: '/v1/memory/banks/default/settings' },
    {
      name: 'retain text with source id, tags and context',
      argv: ['memory', 'retain', 'remember this', '--document-id', 'doc-1', '--tag', 'a', '--tag', 'b', '--context', 'ctx'],
      method: 'POST',
      path: '/v1/memory/session/retain',
      body: { workspaceId: 'w-1', agentKey: 'external', projectId: 'p-1', items: [{ content: 'remember this', documentId: 'doc-1', context: 'ctx', tags: ['a', 'b'] }] },
    },
    {
      name: 'retain from stdin into a chosen bank',
      argv: ['memory', 'retain', '--stdin', '--bank', 'agent', '--update-mode', 'append', '--async'],
      method: 'POST',
      path: '/v1/memory/banks/agent/retain',
      body: { items: [{ content: 'from stdin', updateMode: 'append' }], async: true },
    },
    {
      name: 'recall',
      argv: ['memory', 'recall', 'what?', '--tag', 'a', '--type', 'world', '--max-tokens', '100'],
      method: 'POST',
      path: '/v1/memory/banks/default/recall',
      body: { query: 'what?', tags: ['a'], types: ['world'], maxTokens: 100 },
    },
    {
      name: 'reflect',
      argv: ['memory', 'reflect', 'why?', '--context', 'ctx', '--include-facts'],
      method: 'POST',
      path: '/v1/memory/banks/default/reflect',
      body: { query: 'why?', context: 'ctx', includeFacts: true },
    },
    {
      name: 'consolidate with a tag scope',
      argv: ['memory', 'consolidate', '--scope', 'a,b'],
      method: 'POST',
      path: '/v1/memory/banks/default/consolidate',
      body: { observationScopes: [['a', 'b']] },
    },
    { name: 'memories list', argv: ['memory', 'memories'], method: 'GET', path: '/v1/memory/banks/default/memories' },
    {
      name: 'memories list filters',
      argv: ['memory', 'memories', 'list', '--type', 'world', '--q', 'foo', '--limit', '5'],
      method: 'GET',
      path: '/v1/memory/banks/default/memories?limit=5&q=foo&type=world',
    },
    { name: 'memories show', argv: ['memory', 'memories', 'show', 'm-1'], method: 'GET', path: '/v1/memory/banks/default/memories/m-1' },
    { name: 'memories forget', argv: ['memory', 'memories', 'forget', 'm-1'], method: 'DELETE', path: '/v1/memory/banks/default/memories/m-1' },
    { name: 'forget shorthand', argv: ['memory', 'forget', 'm-1'], method: 'DELETE', path: '/v1/memory/banks/default/memories/m-1' },
    { name: 'memories history', argv: ['memory', 'memories', 'history', 'm-1'], method: 'GET', path: '/v1/memory/banks/default/memories/m-1/history' },
    {
      name: 'memories promote (project from the profile)',
      argv: ['memory', 'memories', 'promote', 'm-1', '--title', 'T', '--kind', 'gotcha'],
      method: 'POST',
      path: '/v1/memory/banks/default/memories/m-1/promote',
      body: { projectId: 'p-1', title: 'T', kind: 'gotcha' },
    },
    { name: 'observations list', argv: ['memory', 'observations'], method: 'GET', path: '/v1/memory/banks/default/observations' },
    {
      name: 'observations scopes',
      argv: ['memory', 'observations', 'scopes', '--limit', '10'],
      method: 'GET',
      path: '/v1/memory/banks/default/observations/scopes?limit=10',
    },
    { name: 'observations delete', argv: ['memory', 'observations', 'delete', '--yes'], method: 'DELETE', path: '/v1/memory/banks/default/observations' },
    { name: 'mental models list', argv: ['memory', 'mental-models'], method: 'GET', path: '/v1/memory/banks/default/mental-models' },
    {
      name: 'mental models show',
      argv: ['memory', 'mental-models', 'show', 'm1', '--detail', 'full'],
      method: 'GET',
      path: '/v1/memory/banks/default/mental-models/m1?detail=full',
    },
    {
      name: 'mental models create',
      argv: ['memory', 'mental-models', 'create', 'Profile', '--source-query', 'Who is the user?', '--id', 'user-profile', '--tag', 'a'],
      method: 'POST',
      path: '/v1/memory/banks/default/mental-models',
      body: { name: 'Profile', sourceQuery: 'Who is the user?', id: 'user-profile', tags: ['a'] },
    },
    {
      name: 'mental models update',
      argv: ['memory', 'mental-models', 'update', 'm1', '--name', 'New'],
      method: 'PATCH',
      path: '/v1/memory/banks/default/mental-models/m1',
      body: { name: 'New' },
    },
    { name: 'mental models delete', argv: ['memory', 'mental-models', 'delete', 'm1'], method: 'DELETE', path: '/v1/memory/banks/default/mental-models/m1' },
    {
      name: 'mental models refresh',
      argv: ['memory', 'mental-models', 'refresh', 'm1', '--mode', 'full'],
      method: 'POST',
      path: '/v1/memory/banks/default/mental-models/m1/refresh',
      body: { mode: 'full' },
    },
    {
      name: 'mental models clear',
      argv: ['memory', 'mental-models', 'clear', 'm1'],
      method: 'POST',
      path: '/v1/memory/banks/default/mental-models/m1/clear',
      body: {},
    },
    { name: 'mental models history', argv: ['memory', 'mental-models', 'history', 'm1'], method: 'GET', path: '/v1/memory/banks/default/mental-models/m1/history' },
    { name: 'directives list', argv: ['memory', 'directives'], method: 'GET', path: '/v1/memory/banks/default/directives' },
    { name: 'directives list active only', argv: ['memory', 'directives', 'list', '--active', 'yes'], method: 'GET', path: '/v1/memory/banks/default/directives?activeOnly=true' },
    { name: 'directives show', argv: ['memory', 'directives', 'show', 'd1'], method: 'GET', path: '/v1/memory/banks/default/directives/d1' },
    {
      name: 'directives create',
      argv: ['memory', 'directives', 'create', 'Rule', '--content', 'Be terse', '--priority', '5', '--tags', 'x,y'],
      method: 'POST',
      path: '/v1/memory/banks/default/directives',
      body: { name: 'Rule', content: 'Be terse', priority: 5, tags: ['x', 'y'] },
    },
    {
      name: 'directives update',
      argv: ['memory', 'directives', 'update', 'd1', '--active', 'no'],
      method: 'PATCH',
      path: '/v1/memory/banks/default/directives/d1',
      body: { isActive: false },
    },
    { name: 'directives delete', argv: ['memory', 'directives', 'delete', 'd1'], method: 'DELETE', path: '/v1/memory/banks/default/directives/d1' },
    { name: 'directives activate', argv: ['memory', 'directives', 'activate', 'd1'], method: 'POST', path: '/v1/memory/banks/default/directives/d1/activate', body: {} },
    { name: 'directives deactivate', argv: ['memory', 'directives', 'deactivate', 'd1'], method: 'POST', path: '/v1/memory/banks/default/directives/d1/deactivate', body: {} },
    { name: 'operations list', argv: ['memory', 'operations'], method: 'GET', path: '/v1/memory/banks/default/operations' },
    { name: 'operations get', argv: ['memory', 'operations', 'get', 'o1'], method: 'GET', path: '/v1/memory/banks/default/operations/o1' },
    { name: 'operations cancel', argv: ['memory', 'operations', 'cancel', 'o1'], method: 'DELETE', path: '/v1/memory/banks/default/operations/o1' },
    { name: 'stats', argv: ['memory', 'stats'], method: 'GET', path: '/v1/memory/banks/default/stats' },
    { name: 'stats for a bank flag', argv: ['memory', '--bank', 'agent', 'stats'], method: 'GET', path: '/v1/memory/banks/agent/stats' },
  ];

  for (const c of cases) {
    it(c.name, async () => {
      const h = harness();
      const res = await runMemory(c.argv, h, { stdin: 'from stdin' });
      expect(res.code, res.err).toBe(0);
      const named = c.path.startsWith('/v1/memory/banks/agent');
      expect(h.calls).toEqual([
        ...(named ? [{ method: 'GET', path: '/v1/memory/banks?workspaceId=w-1' }] : []),
        { method: c.method, path: c.path.replace('/banks/default/', '/banks/' + PERSONAL + '/').replace('/banks/agent', '/banks/' + NAMED), ...(c.body === undefined ? {} : { body: c.body }) },
      ]);
    });
  }

  it('shares only a deliberate decision and never sends files or imports to project memory', async () => {
    const h = harness();
    const flags = ['--project', 'p-2', '--share-with-project'];
    const saved = await runMemory(['memory', 'retain', 'Limit retries to three', ...flags], h);
    expect(saved.code, saved.err).toBe(0);
    for (const args of [['retain', '--file', 'draft.md'], ['retain', '--stdin'], ['import', 'private'], ['retain', 'text', '--bank', 'team']]) {
      const refused = await runMemory(['memory', ...args, ...flags], h);
      expect(refused.err).toContain('standalone decision');
    }
    expect(h.calls).toEqual([{
      method: 'POST', path: '/v1/memory/session/retain',
      body: { workspaceId: 'w-1', agentKey: 'external', projectId: 'p-2', shareWithProject: true, items: [{ content: 'Limit retries to three' }] },
    }]);
  });

  it('retains a file as one item', async () => {
    const h = harness();
    fs.writeFileSync(path.join(h.cwd, 'note.md'), 'note body\n');
    const res = await runMemory(['memory', 'retain', '--file', 'note.md'], h);
    expect(res.code, res.err).toBe(0);
    expect(h.calls).toEqual([
      { method: 'POST', path: '/v1/memory/session/retain', body: { workspaceId: 'w-1', agentKey: 'external', projectId: 'p-1', items: [{ content: 'note body\n' }] } },
    ]);
  });

  it('refuses a bank delete without the typed id', async () => {
    const h = harness();
    const res = await runMemory(['memory', 'banks', 'delete', 'agent', '--confirm', 'other'], h);
    expect(res.code).toBe(1);
    expect(res.err).toContain('--confirm agent');
    expect(h.calls).toEqual([]);
  });

  it('refuses observations delete without --yes when non-interactive', async () => {
    const h = harness();
    const res = await runMemory(['memory', 'observations', 'delete'], h);
    expect(res.code).toBe(1);
    expect(res.err).toContain('--yes');
    expect(h.calls).toEqual([]);
  });
});

describe('knowledge memory import', () => {
  it('reads a mem0-style memory.jsonl into one retain per batch and skips bad lines', async () => {
    const h = harness(() => ({ bankId: 'default', itemsCount: 2, async: false, operationId: null }));
    const dir = tempDir('knowledge-import-');
    const file = path.join(dir, 'memory.jsonl');
    fs.writeFileSync(
      file,
      [
        JSON.stringify({ memory: 'Alice works at Google', id: 'm-1', tags: ['people'], created_at: '2026-01-01' }),
        'not json',
        JSON.stringify({ nothing: 'here' }),
        JSON.stringify('Bob likes tea'),
      ].join('\n'),
    );
    const res = await runMemory(['memory', 'import', file, '--tag', 'imported'], h);
    expect(res.code, res.err).toBe(0);
    expect(h.calls).toEqual([
      {
        method: 'POST',
        path: '/v1/memory/session/retain',
        body: {
          workspaceId: 'w-1', agentKey: 'external', projectId: 'p-1',
          items: [
            { content: 'Alice works at Google', documentId: 'm-1', timestamp: '2026-01-01', tags: ['people'] },
            { content: 'Bob likes tea' },
          ],
          documentTags: ['imported'],
        },
      },
    ]);
    expect(res.out).toContain('retained 2 item(s)');
  });

  it('imports a local memories folder file by file and dry-run sends nothing', async () => {
    const h = harness(() => ({ bankId: 'default', itemsCount: 2, async: false, operationId: null }));
    const dir = path.join(tempDir('knowledge-memories-'), 'memories');
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.md'), 'Alpha\n');
    fs.writeFileSync(path.join(dir, 'sub', 'b.txt'), 'Beta\n');
    fs.writeFileSync(path.join(dir, 'ignored.bin'), 'xxx');
    const dry = await runMemory(['memory', 'import', dir, '--dry-run'], h);
    expect(dry.code, dry.err).toBe(0);
    expect(h.calls).toEqual([]);
    expect(dry.out).toContain('Would retain 2 item(s)');

    const real = await runMemory(['memory', 'import', dir], h);
    expect(real.code, real.err).toBe(0);
    expect(h.calls[0]!.method).toBe('POST');
    expect((h.calls[0]!.body as { items: { documentId: string }[] }).items.map((i) => i.documentId)).toEqual(['a.md', 'sub/b.txt']);
  });

  it('bounds a CLAUDE.md / AGENTS.md extract at the import cap', async () => {
    const h = harness(() => ({ bankId: 'default', itemsCount: 1, async: false, operationId: null }));
    const dir = path.join(tempDir('knowledge-claude-'), 'repo');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'CLAUDE.md');
    fs.writeFileSync(file, 'x'.repeat(IMPORT_MAX_CHARS + 50));
    const res = await runMemory(['memory', 'import', file], h);
    expect(res.code, res.err).toBe(0);
    const item = (h.calls[0]!.body as { items: { content: string; documentId: string }[] }).items[0]!;
    expect(item.content.length).toBe(IMPORT_MAX_CHARS);
    expect(item.documentId).toBe('CLAUDE.md');
    expect(res.out).toContain('cut at 20000 characters');
  });

  it('splits more than a hundred items into several retains', async () => {
    const h = harness(() => ({ bankId: 'default', itemsCount: 100, async: false, operationId: null }));
    const dir = path.join(tempDir('knowledge-many-'), 'memories');
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 101; i++) fs.writeFileSync(path.join(dir, `m${String(i).padStart(3, '0')}.md`), `note ${i}\n`);
    const res = await runMemory(['memory', 'import', dir], h);
    expect(res.code, res.err).toBe(0);
    expect(h.calls.length).toBe(2);
    expect((h.calls[0]!.body as { items: unknown[] }).items.length).toBe(100);
    expect((h.calls[1]!.body as { items: unknown[] }).items.length).toBe(1);
  });

  it('refuses an empty or missing source', async () => {
    const h = harness();
    const missing = await runMemory(['memory', 'import', '/no/such/path'], h);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain('no such path');
    const emptyDir = tempDir('knowledge-empty-');
    const empty = await runMemory(['memory', 'import', emptyDir], h);
    expect(empty.code).toBe(1);
    expect(empty.err).toContain('nothing to import');
  });
});

describe('knowledge memory revoke', () => {
  const items = [
    { id: 'm-old', type: 'world', text: 'old fact', createdAt: '2026-01-01T00:00:00.000Z' },
    { id: 'm-new', type: 'world', text: 'new fact', createdAt: '2026-06-01T00:00:00.000Z' },
  ];
  const lister = (call: Call): unknown => {
    if (call.method === 'GET') return { bank: { bankId: 'default' }, items, total: items.length };
    return undefined;
  };

  it('lists, then deletes the matches with --yes', async () => {
    const h = harness(lister);
    const res = await runMemory(['memory', 'revoke', '--before', '2026-03-01', '--yes'], h);
    expect(res.code, res.err).toBe(0);
    expect(res.out).toContain('m-old');
    expect(h.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `GET /v1/memory/banks/${PERSONAL}/memories?limit=200&offset=0`,
      `DELETE /v1/memory/banks/${PERSONAL}/memories/m-old`,
    ]);
    expect(res.out).toContain('deleted 1 memory(ies)');
  });

  it('lists and refuses to delete without --yes', async () => {
    const h = harness(lister);
    const res = await runMemory(['memory', 'revoke', '--query', 'fact'], h);
    expect(res.code).toBe(1);
    expect(res.out).toContain('m-old');
    expect(res.out).toContain('m-new');
    expect(h.calls.filter((c) => c.method === 'DELETE')).toEqual([]);
    expect(res.err).toContain('--yes');
  });

  it('needs exactly one of --query and --before', async () => {
    const h = harness();
    const neither = await runMemory(['memory', 'revoke'], h);
    expect(neither.code).toBe(1);
    const both = await runMemory(['memory', 'revoke', '--query', 'x', '--before', '2026-01-01'], h);
    expect(both.code).toBe(1);
    expect(h.calls).toEqual([]);
  });
});
