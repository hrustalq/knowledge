import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, expect, it } from 'vitest';
import { main } from '../src/commands.js';
import { emptyConfig, readConfig, writeConfig } from '../src/config.js';
import { configPath } from '../src/paths.js';
import { parseMemberPath } from '@knowledge/contracts/member-path';

const origin = 'https://knowledge.hrustalq.dev';
const link = origin + '/personal/network/documents';
const workspaceId = '11111111-1111-4111-8111-111111111111';
const projectId = '22222222-2222-4222-8222-222222222222';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function setup(configured = true) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'member-cli-')));
  dirs.push(cwd);
  const env: NodeJS.ProcessEnv = { HOME: cwd };
  const file = configPath(env);
  if (configured) writeConfig({ ...emptyConfig(), profiles: { default: { url: origin, apiKey: 'secret' } } }, file);
  const projects = [{ workspaceId, projectId, slug: 'network', name: 'Network Services' }];
  const calls: string[] = [];
  const searches: unknown[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push(url);
    expect(new URL(url).origin).toBe(origin);
    switch (new URL(url).pathname) {
      case '/api/v1/mcp/connection':
      case '/v1/mcp/connection': return Response.json({ url: origin + '/v1/mcp', authMode: 'api-key',
        memory: { workspaceId, access: 'write', scope: 'write', mcpOnly: false, reason: null, auto: true } });
      case '/v1/workspaces': return Response.json({ workspaces: [{ workspaceId, slug: 'personal', name: 'My Space' }] });
      case '/v1/search':
        searches.push(JSON.parse(String(init?.body)));
        return Response.json({ results: [] });
      case '/v1/projects': return Response.json({ projects, nextCursor: null });
      case '/v1/memory/session': return Response.json({ workspaceId, personal: { id: null, bankId: 'agent:external:user:me', projectId: null }, project: { id: null, bankId: 'project:' + projectId, projectId } });
      default: throw new Error('unexpected route');
    }
  };
  async function run(...args: string[]) {
    let text = '';
    const sink = new Writable({ write(chunk, _, done) { text += chunk; done(); } });
    const code = await main([...args, '--json'], { cwd, env, stdout: sink, stderr: sink, interactive: false, fetch: fetcher });
    expect(text).not.toContain('secret');
    return { text, code, result: text.startsWith('{') ? JSON.parse(text) : undefined };
  }
  return { run, file, calls, projects, cwd, searches, env };
}

it('accepts a full member URL in setup, stores only the trusted origin and IDs, and resolves it for binding', async () => {
  const { run, file, calls, cwd } = setup(false);
  const result = await run('init', '--profile-only', '--url', link + '?tab=files#top', '--api-key', 'secret', '--yes');
  expect(result.code, result.text).toBe(0);
  expect(result.result.resolved).toMatchObject({ workspaceSlug: 'personal', projectSlug: 'network', path: '/documents', workspaceId, projectId });
  expect(readConfig(file).profiles.default).toMatchObject({ url: origin, workspaceId, projectId });
  expect(calls.every(url => url.startsWith(origin + '/v1/'))).toBe(true);
  const binding = await run('bind', 'set', cwd, '--profile', 'default', '--project', link);
  expect(binding.code, binding.text).toBe(0);
  expect(readConfig(file).bindings).toEqual([{ root: cwd, profile: 'default', workspaceId, projectId }]);
});

it('offers partial name discovery, requires unique exact targets and distinguishes workspace routes', async () => {
  const { run, projects } = setup();
  expect((await run('projects', 'search', 'netw')).result.projects).toMatchObject([{ memberPath: '/personal/network' }]);
  for (const input of ['Network Services', 'network', 'personal/network', projectId, link]) {
    expect((await run('resolve', input)).result).toMatchObject({ workspaceId, projectId });
  }
  for (const selector of ['Network Services', projectId]) {
    const named = await run('init', '--project', selector, '--profile-only', '--dry-run');
    expect(named.result.resolved).toMatchObject({ workspaceId, projectId });
  }
  projects.push({ ...projects[0]!, projectId: 'other', slug: 'other' });
  expect((await run('resolve', 'Network Services')).text).toMatch(/ambiguous/i);
  expect((await run('resolve', link)).result.projectId).toBe(projectId);
  expect((await run('resolve', '--path', '/personal/documents')).result).toMatchObject({ workspaceId, projectId: null, path: '/documents' });
  expect(parseMemberPath('/personal/network/documents/getting-started/edit?x=1#ref')).toMatchObject({ path: '/documents/getting-started/edit' });
});

it('rejects foreign and malformed links before sending a key or changing config', async () => {
  const { run, file, calls, env } = setup();
  const original = fs.readFileSync(file, 'utf8');
  for (const input of ['https://foreign.invalid/personal/network', '/personal/%2f/documents',
    '/personal/../documents', '//foreign.invalid/redirect', '/personal/network%ZZ']) {
    expect((await run('resolve', input)).code).not.toBe(0);
  }
  expect((await run('init', '--url', 'https://foreign.invalid/personal/network', '--yes')).code).not.toBe(0);
  env.KNOWLEDGE_API_KEY = 'secret';
  const unsafe = await run('init', '--url', 'https://foreign.invalid/personal/network', '--profile', 'other',
    '--auth', 'env', '--api-key', 'flag-value', '--profile-only', '--yes');
  expect(unsafe.code).toBe(1);
  expect(calls).toEqual([]);
  expect(fs.readFileSync(file, 'utf8')).toBe(original);
});

it('scopes CLI document search to the same project by display name or full link', async () => {
  const { run, searches } = setup();
  for (const selector of [['--project', 'Network Services'], ['--path', link]]) {
    const response = await run('search', 'dns', ...selector);
    expect(response.code, response.text).toBe(0);
    expect(response.result.target).toMatchObject({ workspaceId, projectId });
  }
  expect(searches).toEqual(Array(2).fill({ workspaceId, query: 'dns', filters: { projectIds: [projectId] }, groupBy: 'page', limit: 8 }));
  expect((await run('search', 'dns', '--project', 'does-not-exist')).code).toBe(1);
  expect(searches).toHaveLength(2);
});

it('looks up a pasted deployment URL with an explicit key before setup without persisting credentials', async () => {
  const { run, file } = setup(false);
  const resolved = await run('resolve', '--url', link, '--api-key', 'secret');
  expect(resolved.code, resolved.text).toBe(0);
  expect(resolved.result).toMatchObject({ workspaceId, projectId, path: '/documents' });
  expect(fs.existsSync(file)).toBe(false);
});

it('keeps stored and environment keys on their exact REST base, including on the same origin', async () => {
  const { run, calls, file, env } = setup();
  const url = origin + '/api';
  writeConfig({ ...emptyConfig(), profiles: { default: { url, apiKey: 'secret' } } }, file);
  const before = fs.readFileSync(file, 'utf8');
  for (const base of [origin, origin + '/different', 'https://foreign.invalid/api']) {
    expect((await run('projects', '--api-base', base)).code).toBe(1);
    expect((await run('init', '--profile-only', '--api-base', base)).code).toBe(1);
    expect((await run('config', 'set', 'url', base)).code).toBe(1);
  }
  expect((await run('resolve', 'https://other.invalid/personal/network')).code).toBe(1);
  env.KNOWLEDGE_URL = origin;
  expect((await run('version')).code).toBe(1);
  env.KNOWLEDGE_API_KEY = 'env-secret';
  expect((await run('init', '--profile-only', '--url', url)).code).toBe(1);
  expect((await run('skills', 'lock', '--harness', 'codex', '--url', url)).code).toBe(1);
  expect(calls).toEqual([]);
  expect(fs.readFileSync(file, 'utf8')).toBe(before);
});

it('validates the REST base before setup and rejects a mismatched advertised endpoint', async () => {
  const { run, calls, file } = setup(false);
  const init = (base: string) => run('init', '--profile-only', '--api-base', base, '--api-key', 'secret');
  for (const base of ['https://', 'https://secret@kb.test/api', 'ftp://kb.test/api', origin + '/api?', origin + '/api#',
    origin + '/api?query', origin + '/api#section', origin + '/api/../other', origin + '/api/v1/mcp']) {
    expect((await init(base)).code).not.toBe(0);
  }
  expect(calls).toEqual([]);
  expect((await init(origin + '/api')).code).toBe(1);
  expect(calls).toEqual([origin + '/api/v1/mcp/connection']);
  expect(fs.existsSync(file)).toBe(false);
});
