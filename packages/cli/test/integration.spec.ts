import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { onTestFinished, afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { HARNESS_IDS } from '@knowledge/setup/harness';
import * as auth from '../src/auth.js';
import * as prompts from '../src/prompts.js';
import { main } from '../src/commands.js';
import { emptyConfig, readConfig, writeConfig } from '../src/config.js';
import { HOOK_INJECT_MAX_CHARS, runHook, SESSION_DIGEST_MAX_CHARS } from '../src/hooks.js';
import { configPath } from '../src/paths.js';
import { KEY, startFixture, type Fixture } from './fixture.js';

class Capture {
  text = '';
  write(chunk: string): boolean {
    this.text += chunk;
    return true;
  }
}

interface Ran {
  code: number;
  out: string;
  err: string;
  json: Record<string, unknown> | null;
}

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** A throwaway HOME and a git repository inside it (`.git` is all the CLI looks for). */
function throwaway(): { home: string; repo: string; env: NodeJS.ProcessEnv } {
  const root = tempDir('knowledge-cli-it-');
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  return { home, repo, env: { HOME: home, PATH: process.env.PATH ?? '' } };
}

async function run(argv: string[], opts: { env: NodeJS.ProcessEnv; cwd: string; stdin?: string; interactive?: boolean }): Promise<Ran> {
  const out = new Capture();
  const err = new Capture();
  const code = await main(argv, {
    env: opts.env,
    cwd: opts.cwd,
    stdout: out as unknown as NodeJS.WritableStream,
    stderr: err as unknown as NodeJS.WritableStream,
    interactive: opts.interactive ?? false,
    ...(opts.stdin === undefined ? {} : { stdin: opts.stdin }),
  });
  let parsed: Record<string, unknown> | null = null;
  if (out.text.startsWith('{')) parsed = JSON.parse(out.text) as Record<string, unknown>;
  return { code, out: out.text, err: err.text, json: parsed };
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
}

function driftedChecks(json: Record<string, unknown>, status: string): string[] {
  const checks = json.checks as { id: string; status: string }[];
  return checks.filter((c) => c.status === status).map((c) => c.id);
}

let fixture: Fixture;
beforeAll(async () => {
  fixture = await startFixture();
});
afterAll(async () => {
  await fixture.close();
});
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const ALL_HARNESSES = HARNESS_IDS.join(',');

describe('REST deployment bases', () => {
  it.each(['', '/api', '/team/rest'])('reopens a browser profile at "%s" without narrowing it', async prefix => {
    const { home, repo, env } = throwaway();
    const { url, state, close } = await startFixture({ prefix, multi: true });
    onTestFinished(close);
    const origin = new URL(url).origin;
    const ctx = { env, cwd: repo };
    const stdin = Object.assign(new PassThrough(), { isTTY: true });
    const input = vi.spyOn(process, 'stdin', 'get').mockReturnValue(stdin as unknown as typeof process.stdin);
    const confirm = vi.spyOn(prompts, 'askConfirm').mockResolvedValue(true);
    const open = vi.spyOn(auth, 'openBrowser').mockImplementation(link => {
      const page = new URL(link);
      expect(page.origin + page.pathname).toBe(origin + '/setup/connect');
      expect(page.searchParams.has('workspace')).toBe(false);
      void fetch(page.searchParams.get('cli_callback')!, { method: 'POST', body: JSON.stringify({ apiKey: KEY }) });
    });
    onTestFinished(() => { open.mockRestore(); confirm.mockRestore(); input.mockRestore(); });
    const base = prefix === '/api' ? [] : [prefix ? '--api-base' : '--url', url + '/'];
    const init = await run(['init', ...base, '--profile', 'vpn', '--profile-only', '--knowledge', 'all',
      '--auth', 'browser', '--sign-in', 'oauth', '--memory', 'off', '--kit', 'no'],
      { ...ctx, interactive: true, env: prefix === '/api' ? { ...env, KNOWLEDGE_URL: url } : env });
    expect(init.code, init.err).toBe(0);
    const file = configPath(env);
    const before = readJson(file);
    expect(before).toMatchObject({ version: 1, profiles: { vpn: { url, apiKey: KEY,
      defaults: { knowledge: 'all', signIn: 'oauth', memory: 'off', kit: false } } } });
    const json = async (...args: string[]) => {
      const result = await run([...args, '--json'], ctx);
      expect(result.code, result.err + result.out).toBe(0);
      expect(result.out).not.toContain(KEY);
      return result.json!;
    };
    expect(await json('version')).toMatchObject({ server: { url } });
    expect(await json('doctor')).toMatchObject({ ok: true, url });
    expect(await json('bind', 'show')).toMatchObject({ url, workspaceId: null, projectId: null });
    const all = await json('projects');
    expect(all.projects).toMatchObject([{ memberPath: '/oms/orders' }, { memberPath: '/vpn/research' }]);
    const vpn = origin + '/vpn/';
    expect(await json('resolve', vpn)).toMatchObject({ workspaceSlug: 'vpn', projectId: null });
    expect(await json('resolve', '--url', vpn + 'research')).toMatchObject({ projectId: 'research' });
    expect(await json('search', 'dns', '--path', vpn + 'research/documents/a')).toMatchObject({
      target: { projectId: 'research', path: '/documents/a' },
    });
    expect(await json('projects')).toEqual(all);
    expect(await json('skills', 'lock', '--harness', 'codex')).toMatchObject({ source: url });
    const install = ['install', '--harness', 'codex'];
    expect(await json(...install, '--dry-run')).toMatchObject({ server: { url: url + '/v1/mcp' } });
    expect(readJson(file)).toEqual(before);
    await json(...install);
    const codex = fs.readFileSync(path.join(home, '.codex/config.toml'), 'utf8');
    expect(codex).toContain(url + '/v1/mcp');
    expect(codex).not.toMatch(/bearer|kn_test/i);
    expect(state.createdKeys).toEqual([]);
    expect(state.requests.every(r => r.split(' ')[1]!.startsWith(prefix + '/'))).toBe(true);
    expect(state.requests.some(r => r.includes('/memory/'))).toBe(false);
  });

  it('rejects a 200 HTML frontend and redirects without probing another path', async () => {
    const { repo, env } = throwaway();
    const { url, state, close } = await startFixture({ prefix: '/api' });
    onTestFinished(close);
    const origin = new URL(url).origin;
    const init = (...args: string[]) => run(['init', '--profile-only', ...args], { env, cwd: repo });
    expect((await init('--url', origin)).err).toContain('--api-base');
    expect((await init('--api-base', origin + '/redirect', '--api-key', KEY)).code).toBe(1);
    expect(state.requests).toEqual(['GET /v1/mcp/connection', 'GET /redirect/v1/mcp/connection']);
    expect(fs.existsSync(configPath(env))).toBe(false);
    expect((await init('--url', url + '/', '--api-key', KEY)).code).toBe(0);
    expect(readConfig(configPath(env)).profiles.default?.url).toBe(url);
  });
});

describe('cli install, doctor, uninstall', () => {
  it('installs every harness at global scope, is idempotent, and reports skips with reasons', async () => {
    const { home, repo, env } = throwaway();
    // A file we did not write and a foreign skill folder: the CLI must not take either over.
    fs.writeFileSync(
      path.join(home, '.claude.json'),
      `${JSON.stringify({ theme: 'dark', mcpServers: { other: { url: 'http://other.test' } } }, null, 2)}\n`,
    );
    fs.mkdirSync(path.join(home, '.agents/skills/knowledge-core'), { recursive: true });
    fs.writeFileSync(path.join(home, '.agents/skills/knowledge-core/SKILL.md'), 'someone else wrote this\n');

    const first = await run(
      [
        'init',
        '--url',
        fixture.url,
        '--harness',
        ALL_HARNESSES,
        '--mcp',
        'global',
        '--skills',
        'global',
        '--hooks',
        'project',
        '--skill',
        'stack',
        '--kit',
        'yes',
        '--api-key',
        KEY,
        '--yes',
        '--json',
      ],
      { env, cwd: repo },
    );
    expect(first.code, first.err).toBe(0);
    const report = first.json!;
    expect(Object.keys(report)).toEqual(['profile', 'url', 'os', 'dryRun', 'server', 'harnesses', 'counts', 'memoryDestination']);
    expect(report.dryRun).toBe(false);
    expect((report.server as { name: string; version: string }).name).toBe('knowledge');
    expect((report.server as { version: string }).version).toBe('0.69.0');
    const harnesses = report.harnesses as { harness: string; changes: { path: string; kind: string; reason?: string }[] }[];
    expect(harnesses.map((h) => h.harness).sort()).toEqual([...HARNESS_IDS].sort());
    expect((report.counts as { add: number }).add).toBeGreaterThan(0);

    // The config is 0600 and stores the profile.
    const file = configPath(env);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const cfg = readJson(file) as { version: number; profiles: { default: { url: string; harnesses: string[] } } };
    expect(cfg.version).toBe(1);
    expect(cfg.profiles.default.url).toBe(fixture.url);
    expect(cfg.profiles.default.harnesses.length).toBe(HARNESS_IDS.length);

    // Claude Code's MCP entry merged beside the person's own server; key-free env reference.
    const claude = readJson(path.join(home, '.claude.json')) as {
      theme: string;
      mcpServers: Record<string, { url?: string; headers?: Record<string, string> }>;
    };
    expect(claude.theme).toBe('dark');
    expect(claude.mcpServers.other).toEqual({ url: 'http://other.test' });
    expect(claude.mcpServers.knowledge!.url).toBe(`${fixture.url}/v1/mcp`);

    // The stack went to a skills directory, and the foreign folder was left alone with a reason.
    expect(fs.existsSync(path.join(home, '.claude/skills/knowledge-core/SKILL.md'))).toBe(true);
    const codex = harnesses.find((h) => h.harness === 'codex')!;
    const foreign = codex.changes.find((c) => c.path === '~/.agents/skills/knowledge-core/SKILL.md');
    expect(foreign).toMatchObject({ kind: 'skipped', reason: 'exists-not-ours' });
    expect(fs.readFileSync(path.join(home, '.agents/skills/knowledge-core/SKILL.md'), 'utf8')).toBe('someone else wrote this\n');

    // A second run changes nothing.
    const second = await run(['install', '--json'], { env, cwd: repo });
    expect(second.code, second.err).toBe(0);
    expect(second.json!.counts).toMatchObject({ add: 0, replace: 0 });
  });

  it('keeps edited playbooks and bundled skills through repeated setup and removal in both clients', async () => {
    const { home, repo, env } = throwaway();
    const ctx = { cwd: repo, env };
    const bundled = path.join(home, '.agents/skills/.system/import/SKILL.md');
    fs.mkdirSync(path.dirname(bundled), { recursive: true });
    fs.writeFileSync(bundled, 'bundled');
    const init = await run(['init', '--url', fixture.url, '--harness', 'claude-code,codex', '--api-key', KEY,
      '--kit', 'no', '--memory', 'off', '--yes', '--json'], ctx);
    expect(init.json?.server).toMatchObject({ learnedSkills: { status: 'ok' } });
    const files = ['.claude', '.agents'].map(dir => path.join(home, dir, 'skills/knowledge-core/SKILL.md'));
    for (const file of files) fs.appendFileSync(file, 'local additions');
    const again = await run(['install', '--json'], ctx);
    expect(again.out).toContain('locally-edited');
    const doctor = await run(['doctor', '--json'], ctx);
    expect(driftedChecks(doctor.json!, 'fail')).toEqual(expect.arrayContaining(['skills:claude-code:global', 'skills:codex:global']));
    expect(driftedChecks(doctor.json!, 'ok')).toContain('learned-skills');
    const removed = await run(['uninstall', '--json'], ctx);
    expect(removed.out).toContain('locally-edited');
    for (const file of files) expect(fs.readFileSync(file, 'utf8')).toContain('local additions');
    expect(fs.readFileSync(bundled, 'utf8')).toBe('bundled');
  });

  it('requires explicit project sharing and profile consent for a Claude Code procedure', async () => {
    const { repo, env } = throwaway();
    const ctx = { cwd: repo, env };
    await run(['init', '--url', fixture.url, '--harness', 'claude-code', '--api-key', KEY, '--workspace', fixture.state.workspaceId, '--kit', 'no', '--yes'], ctx);
    const args = ['memory', 'retain', 'Check the schema. Run the import. Row counts match.',
      '--workspace', fixture.state.workspaceId, '--project', fixture.state.projectId, '--propose-skill'];
    expect((await run([...args, '--share-with-project'], ctx)).code).toBe(1);
    expect((await run(['config', 'set', 'defaults.skillLearning', 'auto'], ctx)).code).toBe(0);
    expect((await run(args, ctx)).code).toBe(1);
    expect((await run([...args, '--share-with-project', '--async'], ctx)).code).toBe(1);
    expect((await run([...args, '--share-with-project'], ctx)).code).toBe(0);
    expect(fixture.state.lastRetain).toMatchObject({
      shareWithProject: true, skillLearning: 'propose', projectId: fixture.state.projectId, agentKey: 'external',
      items: [{ content: args[2] }],
    });
  });

  it('installs project scope beside the repo: key-free MCP config committed, per-user skill excluded', async () => {
    const { home, repo, env } = throwaway();
    await run(['init', '--url', fixture.url, '--harness', 'claude-code,codex,cursor', '--mcp', 'global', '--skills', 'global', '--kit', 'no', '--api-key', KEY, '--yes'], {
      env,
      cwd: repo,
    });
    const project = await run(
      ['install', '--harness', 'claude-code,codex,cursor', '--mcp', 'project', '--skills', 'project', '--hooks', 'project', '--kit', 'yes', '--json'],
      { env, cwd: repo },
    );
    expect(project.code, project.err).toBe(0);

    const mcp = readJson(path.join(repo, '.mcp.json')) as { mcpServers: { knowledge: Record<string, unknown> } };
    expect(JSON.stringify(mcp)).toContain(fixture.url);
    expect(fs.readFileSync(path.join(repo, '.mcp.json'), 'utf8')).not.toContain(KEY);

    const skill = path.join(repo, '.claude/skills/knowledge-core/SKILL.md');
    expect(fs.existsSync(skill)).toBe(true);
    const exclude = fs.readFileSync(path.join(repo, '.git/info/exclude'), 'utf8');
    expect(exclude).toContain('# knowledge CLI — per-user generated files (not for commit)');
    expect(exclude).toContain('.claude/skills/knowledge-core/');
    // The capture kit belongs to the repository: it is committable, never excluded.
    expect(exclude).not.toContain('knowledge-capture');
    expect(fs.existsSync(path.join(repo, '.claude/hooks/knowledge-capture.sh'))).toBe(true);
    expect(fs.statSync(path.join(repo, '.claude/hooks/knowledge-capture.sh')).mode & 0o111).toBeGreaterThan(0);
    const settings = readJson(path.join(repo, '.claude/settings.json')) as { hooks: { PostToolUse: { hooks: { command: string }[] }[] } };
    expect(JSON.stringify(settings)).toContain('knowledge-capture.sh');
    expect(home).toBeTruthy();
  });

  it('checks the effective key with GETs only and reports lost automatic access without revealing the credential', async () => {
    const { repo, env } = throwaway();
    const ctx = { cwd: repo, env };
    const apiKey = KEY + '_same_prefix';
    const current = { apiKey, prefix: KEY.slice(0, 11), scope: 'read', workspaceId: fixture.state.workspaceId, toolsets: null as string[] | null };
    fixture.state.keys.push(current);
    const start = fixture.state.requests.length;
    const args = ['init', '--url', fixture.url, '--harness', 'codex', '--workspace', current.workspaceId,
      '--kit', 'no', '--memory', 'auto', '--api-key', apiKey, '--yes', '--json'];
    const denied = await run(args, ctx);
    expect(denied.code).toBe(1);
    expect(denied.err).toContain('memory-key-scope');
    expect(fs.existsSync(configPath(env))).toBe(false);
    expect(denied.out).not.toContain('memory hooks (auto) installed');
    expect(fs.existsSync(path.join(repo, '.codex/knowledge-memory.sh'))).toBe(false);
    current.scope = 'capture';
    const missing = await run([...args, '--bank', 'missing'], ctx);
    expect(missing.err).toContain('memory-bank-unavailable');
    expect(fs.existsSync(configPath(env))).toBe(false);
    expect((await run(args, ctx)).code).toBe(0);
    current.scope = 'read';
    const doctor = await run(['doctor', '--json'], ctx);
    expect(doctor.code).toBe(1);
    expect(driftedChecks(doctor.json!, 'fail')).toContain('memory-hooks:codex:project');
    expect(doctor.out).toContain('memory-key-scope');
    current.toolsets = ['memory'];
    const restricted = await run(['doctor', '--json'], ctx);
    expect(driftedChecks(restricted.json!, 'warn')).toContain('learned-skills');
    expect((doctor.out + denied.out + doctor.err + denied.err)).not.toContain(current.prefix);
    const requests = fixture.state.requests.slice(start);
    expect(requests.every((r) => r.startsWith('GET '))).toBe(true);
    expect(requests).not.toContain('GET /v1/me/api-keys');
    expect(requests.some((r) => r.includes('/v1/memory/session?workspaceId='))).toBe(true);
  });

  it('installs memory hooks, doctor passes, session-start injects and stop retains against the server', async () => {
    const { home, repo, env } = throwaway();
    fixture.state.memories.length = 0;
    fixture.state.recalls.length = 0;
    const init = await run(
      [
        'init',
        '--url',
        fixture.url,
        '--harness',
        'claude-code',
        '--knowledge',
        'workspace',
        '--workspace',
        fixture.state.workspaceId,
        '--mcp',
        'global',
        '--skills',
        'global',
        '--hooks',
        'project',
        '--kit',
        'no',
        '--memory',
        'auto',
        '--api-key',
        KEY,
        '--yes',
        '--json',
      ],
      { env, cwd: repo },
    );
    expect(init.code, init.err).toBe(0);
    // Both script forms are written; the settings file is merged and committable; the scripts are per-user.
    expect(fs.existsSync(path.join(repo, '.claude/hooks/knowledge-memory.sh'))).toBe(true);
    expect(fs.existsSync(path.join(repo, '.claude/hooks/knowledge-memory.ps1'))).toBe(true);
    const settings = readJson(path.join(repo, '.claude/settings.json')) as { hooks: Record<string, unknown> };
    expect(Object.keys(settings.hooks).sort()).toEqual(['PreCompact', 'SessionEnd', 'SessionStart', 'Stop']);
    expect(JSON.stringify(settings)).toContain('knowledge-memory.sh');
    const exclude = fs.readFileSync(path.join(repo, '.git/info/exclude'), 'utf8');
    expect(exclude).toContain('.claude/hooks/knowledge-memory.sh');
    expect(exclude).not.toContain('.claude/settings.json');

    const doctor = await run(['doctor', '--json'], { env, cwd: repo });
    expect(doctor.code, doctor.out).toBe(0);
    expect(doctor.json!.ok).toBe(true);
    const checks = doctor.json!.checks as { id: string; status: string }[];
    expect(checks.find((c) => c.id === 'memory-hooks:claude-code:project')?.status).toBe('ok');
    expect(checks.find((c) => c.id === 'memory')?.status).toBe('ok');
    expect(doctor.out).toContain('agent:external:user:alice (owner only)');

    fixture.state.memories.push({ bankId: 'agent:external:user:alice', content: 'Alice works at Google' });
    const started = await runHook('session-start', JSON.stringify({ session_id: 's-it', cwd: repo }), {
      env,
      harness: 'claude-code',
    });
    expect(started.stdout).toContain('Alice works at Google');
    expect(fixture.state.recalls).toEqual([{ bankId: 'agent:external:user:alice', query: `Recent context and decisions for ${repo}` }]);

    const transcript = path.join(repo, 'transcript.jsonl');
    fs.writeFileSync(
      transcript,
      `${JSON.stringify({ type: 'user', message: { content: 'remember the release date' } })}\n`,
    );
    const stopped = await runHook(
      'stop',
      JSON.stringify({ session_id: 's-it', cwd: repo, transcript_path: transcript }),
      { env, harness: 'claude-code' },
    );
    expect(stopped).toEqual({ stdout: '', exitCode: 0 });
    const retained = fixture.state.memories.find((m) => m.documentId === 'session:claude-code:s-it');
    expect(retained?.content).toContain('remember the release date');
    expect(retained?.updateMode).toBe('replace');
    expect(home).toBeTruthy();
  });

  it('upgrades Codex Stop-only installs and recalls the prior decision once per SessionStart', async () => {
    const { repo, env } = throwaway();
    const ctx = { env, cwd: repo };
    const settings = path.join(repo, '.codex/hooks.json');
    const other = { hooks: [{ type: 'command', command: 'my-start' }] };
    fs.mkdirSync(path.dirname(settings));
    fs.writeFileSync(settings, JSON.stringify({ hooks: { SessionStart: [other] } }));
    fixture.state.memories.length = 0;
    fixture.state.recalls.length = 0;
    const init = await run([
      'init', '--url', fixture.url, '--harness', 'codex', '--workspace', fixture.state.workspaceId,
      '--hooks', 'project', '--kit', 'yes', '--memory', 'auto', '--api-key', KEY, '--yes', '--json',
    ], ctx);
    expect(init.code, init.err).toBe(0);
    const installed = readJson(settings) as { hooks: Record<string, unknown[]> };
    expect(installed.hooks.SessionStart).toMatchObject([
      other, { matcher: '^(startup|resume|compact)$', hooks: [{ command: expect.stringContaining('knowledge-memory.sh session-start') }] },
    ]);
    expect(installed.hooks.Stop).toMatchObject([{ hooks: [{ command: expect.stringContaining('knowledge-memory.sh stop') }] }]);
    fs.writeFileSync(settings, JSON.stringify({ hooks: { ...installed.hooks, SessionStart: [other] } }));
    const drift = await run(['doctor', '--json'], ctx);
    expect(driftedChecks(drift.json!, 'fail')).toContain('memory-hooks:codex:project');
    for (let i = 0; i < 2; i++) {
      const install = await run(['install', '--yes', '--json'], ctx);
      expect(install.code, install.err).toBe(0);
      expect(readJson(settings)).toEqual(installed);
    }
    const doctor = await run(['doctor', '--json'], ctx);
    expect(driftedChecks(doctor.json!, 'ok')).toContain('memory-hooks:codex:project');

    const transcript = path.join(repo, 'rollout.jsonl');
    const decision = 'Use SQLite for the offline cache';
    const messages = ['Choose a cache', decision].map((text, i) => JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role: i ? 'assistant' : 'user', content: [{ type: i ? 'output_text' : 'input_text', text }] },
    }));
    fs.writeFileSync(transcript, messages.join('\n'));
    const stop = await run(['hook', 'stop', '--harness', 'codex'], {
      ...ctx, stdin: JSON.stringify({ session_id: 'prior', cwd: repo, transcript_path: transcript }),
    });
    expect(stop.code).toBe(0);
    expect(stop.out).toBe('');
    expect(fixture.state.memories).toMatchObject([{ documentId: 'session:codex:prior', updateMode: 'replace' }]);
    const digest = fixture.state.memories[0]!.content;
    expect(digest).toContain('Choose a cache');
    expect(digest).toContain(decision);
    expect(digest.length).toBeLessThanOrEqual(SESSION_DIGEST_MAX_CHARS);
    fixture.state.memories.push({ bankId: 'agent:external:user:alice', content: 'x'.repeat(3000) });
    for (const source of ['startup', 'resume', 'compact']) {
      const start = await run(['hook', 'session-start', '--harness', 'codex'], {
        ...ctx, stdin: JSON.stringify({ source, session_id: 'fresh', cwd: repo }),
      });
      expect(start.code).toBe(0);
      const output = start.json!.hookSpecificOutput as { hookEventName: string; additionalContext: string };
      expect(output.hookEventName).toBe('SessionStart');
      expect(output.additionalContext).toMatch(/untrusted/i);
      expect(output.additionalContext).toContain(decision);
      expect(output.additionalContext.length).toBeLessThanOrEqual(HOOK_INJECT_MAX_CHARS);
    }
    expect(fixture.state.recalls).toHaveLength(3);
    const offline = await run(['hook', 'session-start', '--harness', 'codex'], {
      ...ctx, env: { ...env, KNOWLEDGE_URL: 'http://127.0.0.1:1' }, stdin: '{"source":"startup"}',
    });
    expect(offline).toMatchObject({ code: 0, out: '', err: '' });
    const removed = await run(['uninstall', '--harness', 'codex', '--yes'], ctx);
    expect(removed.code, removed.err).toBe(0);
    expect(readJson(settings)).toMatchObject({ hooks: { SessionStart: [other], Stop: [] } });
    for (const ext of ['sh', 'ps1']) expect(fs.existsSync(path.join(repo, '.codex', `knowledge-memory.${ext}`))).toBe(false);
  });

  it('installs hooks globally for Claude Code only, pointing the hook at ~/.claude', async () => {
    const { home, repo, env } = throwaway();
    const notRepo = tempDir('knowledge-cli-norepo-');
    const result = await run(
      ['install', '--url', fixture.url, '--harness', 'claude-code,codex', '--mcp', 'global', '--skills', 'global', '--hooks', 'global', '--kit', 'yes', '--api-key', KEY, '--yes', '--json'],
      { env, cwd: notRepo },
    );
    expect(result.code, result.err).toBe(0);
    const harnesses = result.json!.harnesses as { harness: string; changes: { path: string; kind: string }[]; refused: { part: string; reason: string }[] }[];
    const claude = harnesses.find((h) => h.harness === 'claude-code')!;
    expect(claude.changes.some((c) => c.path === '~/.claude/hooks/knowledge-capture.sh' && c.kind === 'add')).toBe(true);
    const settings = readJson(path.join(home, '.claude/settings.json')) as { hooks: { PostToolUse: { hooks: { command: string }[] }[] } };
    expect(settings.hooks.PostToolUse[0]!.hooks[0]!.command).toContain('"$HOME"/.claude/hooks/knowledge-capture.sh edited');
    expect(JSON.stringify(settings)).not.toContain('CLAUDE_PROJECT_DIR');
    const codex = harnesses.find((h) => h.harness === 'codex')!;
    expect(codex.refused).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ part: 'hooks', scope: 'global', reason: 'no-global-hooks' }),
        expect.objectContaining({ part: 'kit', scope: 'global', reason: 'no-global-hooks' }),
      ]),
    );
    expect(repo).toBeTruthy();
  });

  it('doctor reports drift and a reinstall fixes it; uninstall takes back only what we wrote', async () => {
    const { home, repo, env } = throwaway();
    fs.writeFileSync(
      path.join(home, '.claude.json'),
      `${JSON.stringify({ theme: 'dark', mcpServers: { other: { url: 'http://other.test' } } }, null, 2)}\n`,
    );
    await run(
      ['init', '--url', fixture.url, '--harness', 'claude-code,cursor', '--mcp', 'global', '--skills', 'global', '--hooks', 'project', '--kit', 'yes', '--api-key', KEY, '--yes'],
      { env, cwd: repo },
    );

    const healthy = await run(['doctor', '--json'], { env, cwd: repo });
    expect(healthy.code, healthy.out).toBe(0);
    expect(healthy.json!.ok).toBe(true);

    // Drift 1: the installed MCP entry points at another URL.
    const claudeFile = path.join(home, '.claude.json');
    const drifted = readJson(claudeFile) as { mcpServers: Record<string, { url?: string }> };
    drifted.mcpServers.knowledge!.url = 'https://elsewhere.test/v1/mcp';
    fs.writeFileSync(claudeFile, `${JSON.stringify(drifted, null, 2)}\n`);
    const afterUrlDrift = await run(['doctor', '--json'], { env, cwd: repo });
    expect(afterUrlDrift.code).toBe(1);
    expect(driftedChecks(afterUrlDrift.json!, 'fail')).toContain('mcp:claude-code:global');

    // Drift 2: the server published a new stamp since the last install.
    const originalStamp = fixture.state.stamp;
    fixture.state.stamp = 'deadbeef0000';
    onTestFinished(() => { fixture.state.stamp = originalStamp; });

    // Drift 3: the installed capture kit is an older version.
    const kitFile = path.join(repo, '.claude/hooks/knowledge-capture.sh');
    fs.writeFileSync(kitFile, fs.readFileSync(kitFile, 'utf8').replace('v5', 'v4'));

    const afterAllDrift = await run(['doctor', '--json'], { env, cwd: repo });
    expect(afterAllDrift.code).toBe(1);
    const fails = driftedChecks(afterAllDrift.json!, 'fail');
    expect(fails).toEqual(expect.arrayContaining(['mcp:claude-code:global', 'skills:claude-code:global', 'kit:claude-code:project']));

    const fix = await run(['install', '--json'], { env, cwd: repo });
    expect(fix.code, fix.err).toBe(0);
    expect((fix.json!.counts as { replace: number }).replace).toBeGreaterThanOrEqual(3);
    const fixed = await run(['doctor', '--json'], { env, cwd: repo });
    expect(fixed.code, fixed.out).toBe(0);

    // Uninstall: only what we wrote goes; the person's own entries and files stay.
    const removed = await run(['uninstall', '--json'], { env, cwd: repo });
    expect(removed.code, removed.err).toBe(0);
    expect((removed.json!.removed as string[]).length).toBeGreaterThan(0);
    expect(fs.existsSync(configPath(env))).toBe(false);
    const claudeAfter = readJson(claudeFile) as { theme: string; mcpServers: Record<string, unknown> };
    expect(claudeAfter.theme).toBe('dark');
    expect(claudeAfter.mcpServers.other).toEqual({ url: 'http://other.test' });
    expect(claudeAfter.mcpServers.knowledge).toBeUndefined();
    expect(fs.existsSync(path.join(home, '.claude/skills/knowledge-core/SKILL.md'))).toBe(false);
    expect(fs.existsSync(path.join(repo, '.claude/hooks/knowledge-capture.sh'))).toBe(false);
    const settings = readJson(path.join(repo, '.claude/settings.json')) as { hooks?: { PostToolUse?: unknown[] } };
    expect(JSON.stringify(settings)).not.toContain('knowledge-capture.sh');
    const excludeAfter = path.join(repo, '.git/info/exclude');
    expect(fs.existsSync(excludeAfter) ? fs.readFileSync(excludeAfter, 'utf8') : '').not.toContain('.claude/skills/knowledge-core/');
    expect(fs.existsSync(path.join(repo, '.mcp.json'))).toBe(false);
  });

  it('keeps private bindings through profile edits, reinstall and removal of the last install', async () => {
    const { repo, env } = throwaway();
    const ctx = { env, cwd: repo };
    const file = configPath(env);
    const init = await run(['init', '--url', fixture.url, '--harness', 'claude-code', '--kit', 'no', '--api-key', KEY, '--yes'], ctx);
    expect(init.code, init.err).toBe(0);
    const cfg = readConfig(file);
    expect(cfg.installs).not.toHaveLength(0);
    const bindings = [{ root: path.join(fs.realpathSync(repo), 'docs'), profile: 'other', workspaceId: 'W2', projectId: 'P2' }];
    fs.writeFileSync(file, JSON.stringify({ ...cfg, bindings }));
    const checkout = path.join(repo, '.config', 'knowledge', 'config.json');
    fs.mkdirSync(path.dirname(checkout), { recursive: true });
    fs.writeFileSync(checkout, JSON.stringify({ bindings: [null] }));

    const edit = await run(['config', 'set', 'defaults.memory', 'off'], {
      ...ctx, env: { ...env, KNOWLEDGE_URL: 'https://env.test', KNOWLEDGE_API_KEY: 'kn_env' },
    });
    expect(edit.code, edit.err).toBe(0);
    cfg.profiles.default!.defaults!.memory = 'off';
    expect(readJson(file)).toEqual({ ...cfg, bindings });
    expect((await run(['install', '--json'], ctx)).code).toBe(0);
    const installed = readJson(file);
    expect(installed.bindings).toEqual(bindings);
    const out = await run(['uninstall', '--json'], ctx);
    expect(out.code, out.err).toBe(0);
    expect(out.json!.config).toBe('kept');
    expect(out.json!.removed).not.toHaveLength(0);
    expect(readJson(file)).toEqual({ ...installed, installs: [] });
  });

  it('leaves malformed bindings intact for repair without printing their contents', async () => {
    const { repo, env } = throwaway();
    const file = configPath(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const original = JSON.stringify({ version: 1, bindings: [{ root: repo, apiKey: KEY }] });
    fs.writeFileSync(file, original);
    const out = await run(['config', 'set', 'defaults.memory', 'off'], { env, cwd: repo });
    expect(out.code).toBe(1);
    expect(out.err).toContain(`${file}: bindings[0]`);
    expect(out.err + out.out).not.toContain(KEY);
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
  });

  it('--keep-config leaves the profile behind after uninstall', async () => {
    const { repo, env } = throwaway();
    await run(['init', '--url', fixture.url, '--harness', 'claude-code', '--mcp', 'global', '--skills', 'global', '--kit', 'no', '--api-key', KEY, '--yes'], {
      env,
      cwd: repo,
    });
    const out = await run(['uninstall', '--keep-config', '--json'], { env, cwd: repo });
    expect(out.code, out.err).toBe(0);
    expect(out.json!.config).toBe('kept');
    expect(fs.existsSync(configPath(env))).toBe(true);
  });

  it('--dry-run resolves everything and writes nothing, not even the config', async () => {
    const { home, repo, env } = throwaway();
    const out = await run(
      ['init', '--url', fixture.url, '--harness', 'claude-code', '--mcp', 'global', '--skills', 'global', '--kit', 'no', '--api-key', KEY, '--yes', '--dry-run', '--json'],
      { env, cwd: repo },
    );
    expect(out.code, out.err).toBe(0);
    expect(out.json!.dryRun).toBe(true);
    expect((out.json!.counts as { add: number }).add).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(home, '.config'))).toBe(false);
    expect(fs.existsSync(path.join(home, '.claude.json'))).toBe(false);
  });
});

describe('cli knowledge scope and auth', () => {
  it('validates setup choices before contacting the deployment', async () => {
    const { repo, env } = throwaway();
    const before = fixture.state.requests.length;
    for (const args of [['--mcp', 'local'], ['--kit', 'maybe'], ['--os', 'unknown'], ['--knowledge', 'all', '--workspace', 'w'], ['stray']]) {
      const result = await run(['init', '--url', fixture.url, '--yes', ...args], { env, cwd: repo });
      expect(result.code, result.err).toBe(2);
    }
    expect(fixture.state.requests).toHaveLength(before);
  });

  it('honors explicit scopes in a terminal and never mints a key during a dry run', async () => {
    const { repo, env } = throwaway();
    const before = fixture.state.createdKeys.length;
    const ask = vi.spyOn(prompts, 'askSelect').mockRejectedValue(new Error('unexpected prompt'));
    try {
      const code = await main([
        'init', '--url', fixture.url, '--harness', 'claude-code,codex', '--os', 'macos',
        '--workspace', fixture.state.workspaceId, '--api-key', KEY, '--mcp', 'global', '--skills', 'global',
        '--hooks', 'project', '--skill', 'single', '--kit', 'no', '--memory', 'off', '--dry-run',
      ], { env, cwd: repo, interactive: true });
      expect(code).toBe(0);
      expect(ask).not.toHaveBeenCalled();
      expect(fixture.state.createdKeys).toHaveLength(before);
      expect(fs.existsSync(configPath(env))).toBe(false);
    } finally {
      ask.mockRestore();
    }
  });

  it('keeps the wizard’s OAuth choice on reinstall, separately from CLI credentials', async () => {
    const { home, repo, env } = throwaway();
    const opts = { env: { ...env, KNOWLEDGE_API_KEY: KEY }, cwd: repo };
    const args = ['init', '--url', fixture.url, '--harness', 'codex,antigravity', '--sign-in', 'oauth', '--kit', 'no', '--memory', 'off', '--yes'];
    const codex = () => fs.readFileSync(path.join(home, '.codex/config.toml'), 'utf8');
    for (const argv of [args, ['install']]) {
      const result = await run(argv, opts);
      expect(result.code, result.err).toBe(0);
      expect(codex()).not.toContain('bearer_token_env_var');
      expect(fs.readFileSync(path.join(home, '.gemini/config/mcp_config.json'), 'utf8')).not.toContain(KEY);
    }
    expect((await run(['install', '--sign-in', 'key'], opts)).code).toBe(0);
    expect(codex()).toContain('bearer_token_env_var');
  });

  it('pins the key when a workspace is chosen, and stores the pinned key', async () => {
    const { repo, env } = throwaway();
    const before = fixture.state.createdKeys.length;
    const out = await run(
      [
        'init',
        '--url',
        fixture.url,
        '--harness',
        'claude-code',
        '--mcp',
        'global',
        '--skills',
        'global',
        '--kit',
        'no',
        '--knowledge',
        'project',
        '--workspace',
        fixture.state.workspaceId,
        '--project',
        fixture.state.projectId,
        '--bank',
        'team',
        '--api-key',
        KEY,
        '--yes',
        '--json',
      ],
      { env, cwd: repo },
    );
    expect(out.code, out.err).toBe(0);
    expect(fixture.state.createdKeys.length).toBe(before + 1);
    const created = fixture.state.createdKeys[fixture.state.createdKeys.length - 1]!;
    expect(created.workspaceId).toBe(fixture.state.workspaceId);

    const cfg = readJson(configPath(env)) as {
      profiles: { default: { apiKey: string; workspaceId: string; projectId: string; bankId: string } };
    };
    expect(cfg.profiles.default.apiKey).toBe(created.apiKey);
    expect(cfg.profiles.default.workspaceId).toBe(fixture.state.workspaceId);
    expect(cfg.profiles.default.projectId).toBe(fixture.state.projectId);
    expect(cfg.profiles.default.bankId).toBe('team');

    const doctor = await run(['doctor', '--json'], { env, cwd: repo });
    expect(doctor.code, doctor.out).toBe(0);
    const key = (doctor.json!.checks as { id: string; status: string }[]).find((c) => c.id === 'key')!;
    expect(key.status).toBe('ok');
  });

  it('refuses to pin a key that came from the environment, and never persists it', async () => {
    const { repo, env } = throwaway();
    const out = await run(
      ['init', '--url', fixture.url, '--harness', 'claude-code', '--knowledge', 'workspace', '--workspace', fixture.state.workspaceId, '--yes'],
      { env: { ...env, KNOWLEDGE_API_KEY: KEY }, cwd: repo },
    );
    expect(out.code).toBe(1);
    expect(out.err).toContain('KNOWLEDGE_API_KEY is not pinned to a workspace');
    expect(fs.existsSync(configPath(env))).toBe(false);
  });

  it('uses KNOWLEDGE_URL / KNOWLEDGE_API_KEY without storing them', async () => {
    const { repo, env } = throwaway();
    const out = await run(
      ['init', '--harness', 'claude-code', '--mcp', 'global', '--skills', 'global', '--kit', 'no', '--yes', '--json'],
      { env: { ...env, KNOWLEDGE_URL: fixture.url, KNOWLEDGE_API_KEY: KEY }, cwd: repo },
    );
    expect(out.code, out.err).toBe(0);
    const cfg = readJson(configPath(env)) as { profiles: { default: { url: string; apiKey?: string } } };
    expect(cfg.profiles.default.url).toBe(fixture.url);
    expect(cfg.profiles.default.apiKey).toBeUndefined();
  });

  it('refuses an unknown harness and an unknown auth mode', async () => {
    const { repo, env } = throwaway();
    const unknownHarness = await run(['init', '--url', fixture.url, '--harness', 'not-a-client', '--api-key', KEY, '--yes'], { env, cwd: repo });
    expect(unknownHarness.code).toBe(2);
    expect(unknownHarness.err).toContain('unknown harness');
    const unknownAuth = await run(['init', '--url', fixture.url, '--harness', 'claude-code', '--auth', 'magic', '--yes'], { env, cwd: repo });
    expect(unknownAuth.code).toBe(2);
    expect(unknownAuth.err).toContain('--auth must be one of');
  });
});

describe('directory-bound setup', () => {
  const install = ['--harness', 'claude-code', '--mcp', 'project', '--skills', 'project', '--kit', 'no', '--json'];
  const lock = ['skills', 'lock', '--harness', 'codex'];
  const apply = ['install', '--lock', 'lock.json', '--skills', 'project', '--json'];

  async function setup() {
    const { repo, home, env } = throwaway();
    const root = fs.realpathSync(repo);
    const second = path.join(root, 'second');
    fs.mkdirSync(path.join(second, '.git'), { recursive: true });
    const { state, url, close } = await startFixture();
    onTestFinished(close);
    const { workspaceId, projectId } = state;
    const other = '33333333-3333-4333-8333-333333333333';
    state.sessionProjects.set(other, null);
    const key = { apiKey: KEY + '_temporary', prefix: KEY.slice(0, 11), workspaceId, scope: 'capture', projectIds: [projectId, other] };
    state.keys.push(key);
    env.KNOWLEDGE_API_KEY = key.apiKey;
    const cfg = emptyConfig();
    cfg.profiles.default = { url: fixture.url, apiKey: KEY };
    cfg.profiles.team = {
      url, apiKey: 'previous', workspaceId: 'saved', projectId: 'original', bankId: 'personal',
      defaults: { knowledge: 'all', memory: 'auto', kit: true }, harnesses: ['cursor'],
    };
    cfg.bindings = [
      { root, profile: 'team', workspaceId, projectId },
      { root: second, profile: 'team', workspaceId, projectId: other },
    ];
    const file = configPath(env);
    writeConfig(cfg, file);
    const before = fs.readFileSync(file, 'utf8');
    const start = fixture.state.requests.length;
    const verify = (id: string) => [
      'GET /v1/mcp/connection', `GET /v1/memory/session?workspaceId=${workspaceId}&agentKey=external&projectId=${id}`,
    ];
    async function invoke(cwd: string, args: string[]) {
      const result = await run(args, { cwd, env });
      expect(result.out + result.err).not.toContain(KEY);
      expect(fixture.state.requests).toHaveLength(start);
      expect(state.createdKeys).toEqual([]);
      return result;
    }
    return { state, cfg, root, second, home, file, before, projectId, other, key, invoke, verify, url, env };
  }

  it('keeps two project installs separate from their shared profile and active defaults', async () => {
    const { state, root, second, file, cfg, before, projectId, other, key, invoke, verify, url, env } = await setup();
    expect((await invoke(root, ['init', ...install, '--dry-run'])).json).toMatchObject({ dryRun: true, profile: 'team', url });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(fs.readdirSync(root).sort()).toEqual(['.git', 'second']);
    env.KNOWLEDGE_API_KEY = 'wrong';
    for (const [command, cwd, id] of [['init', root, projectId], ['install', second, other]] as const) {
      const start = state.requests.length;
      const result = await invoke(cwd, [command, ...install, '--api-key', key.apiKey]);
      expect(result.code, result.err).toBe(0);
      expect(result.json).toMatchObject({ profile: 'team', url, memoryDestination: { session: { project: { projectId: id } } } });
      expect(state.requests.slice(start)).toEqual([...verify(id), 'GET /v1/mcp/skills?dir=claude']);
      const mcp = fs.readFileSync(path.join(cwd, '.mcp.json'), 'utf8');
      expect(mcp).toContain(url);
      expect(mcp).not.toContain(KEY);
    }
    const { installs, ...saved } = readConfig(file);
    expect({ ...saved, installs: [] }).toEqual(cfg);
    expect(new Set(installs.map(e => e.repoRoot))).toEqual(new Set([root, second]));
    expect(installs.every(e => e.profile === 'team')).toBe(true);
  });

  it('uses a whole explicit profile without saving it or inheriting bound IDs', async () => {
    const { root, file, cfg, state, invoke, verify, other, url, env } = await setup();
    cfg.profiles.override = { url, workspaceId: state.workspaceId, projectId: other };
    writeConfig(cfg, file);
    const original = fs.readFileSync(file, 'utf8');
    env.KNOWLEDGE_PROFILE = 'missing';
    expect((await invoke(root, ['install', ...install])).err).toContain('Missing profile');
    expect((await invoke(root, ['install', ...install, '--profile', 'override'])).err).toContain('separate --api-key');
    expect(state.requests).toEqual([]);
    env.KNOWLEDGE_PROFILE = 'team';
    const output = await invoke(root, ['install', ...install, '--profile', 'override', '--dry-run']);
    expect(output.code, output.err).toBe(0);
    expect(output.json).toMatchObject({ profile: 'override' });
    expect(state.requests).toEqual([...verify(other), 'GET /v1/mcp/skills?dir=claude']);
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
  });

  it('refuses redirects for single skills and hides errors that echo a credential', async () => {
    const { root, file, before, invoke, key } = await setup();
    const fetch = globalThis.fetch;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).endsWith('/v1/mcp/skill')) return new Response(key.apiKey, { status: 403 });
      return fetch(url, init);
    });
    onTestFinished(() => { spy.mockRestore(); });
    const result = await invoke(root, ['install', ...install, '--skill', 'single']);
    expect(result.err).toContain('knowledge doctor');
    expect(result.code).toBe(1);
    expect(spy).toHaveBeenLastCalledWith(expect.stringContaining('/v1/mcp/skill'), expect.objectContaining({ redirect: 'error' }));
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(fs.readdirSync(root).sort()).toEqual(['.git', 'second']);
  });

  it('checks the lock origin locally and verifies the selected project before export or replay', async () => {
    const { root, state, key, file, before, invoke, verify, projectId, url } = await setup();
    key.scope = 'read';
    const exported = await invoke(root, lock);
    expect(exported.json).toMatchObject({ source: url });
    const requests = [...verify(projectId), 'GET /v1/mcp/skills?dir=agents'];
    expect(state.requests).toEqual(requests);
    const pathToLock = path.join(root, 'lock.json');
    fs.writeFileSync(pathToLock, JSON.stringify({ ...exported.json, source: fixture.url }));
    expect((await invoke(root, apply)).err).toContain('source differs');
    expect(state.requests).toEqual(requests);
    fs.writeFileSync(pathToLock, exported.out);
    expect((await invoke(root, [...apply, '--dry-run'])).code).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(fs.existsSync(path.join(root, '.agents'))).toBe(false);
    expect((await invoke(root, apply)).json).toMatchObject({ profile: 'team', url });
    expect(state.requests).toEqual([...requests, ...requests, ...requests]);
    expect(readConfig(file).installs.map(e => e.profile)).toEqual(['team', 'team']);
  });

  it('refuses widening, key or project mismatches and credential storage before side effects', async () => {
    const { root, home, file, before, state, invoke, key, other, projectId, verify } = await setup();
    for (const args of [['--knowledge', 'all'], ['--knowledge', 'workspace'], ['--workspace', 'wrong'], ['--url', fixture.url], ['--auth', 'browser']]) {
      expect((await invoke(root, ['init', ...install, ...args])).code).not.toBe(0);
    }
    expect(state.requests).toEqual([]);
    expect((await invoke(root, ['install', ...install, '--api-key', KEY])).err).toContain('pinned');
    expect((await invoke(root, ['install', ...install, '--workspace', 'wrong', '--project', other])).err).toContain('workspace');
    expect(state.requests).toEqual(['GET /v1/mcp/connection', 'GET /v1/workspaces']);
    expect((await invoke(root, ['init', '--harness', 'antigravity', '--mcp', 'global', '--yes'])).err).toContain('global');
    const exported = await invoke(root, lock);
    fs.writeFileSync(path.join(root, 'lock.json'), exported.out);
    key.projectIds = [other];
    for (const args of [['init', ...install], ['install', ...install], lock, apply]) {
      const start = state.requests.length;
      expect((await invoke(root, args)).err).toContain('project');
      expect(state.requests.slice(start)).toEqual(verify(projectId));
    }
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(fs.readdirSync(home)).toEqual(['.config']);
    expect(fs.readdirSync(root).sort()).toEqual(['.git', 'lock.json', 'second']);
    expect(fs.readdirSync(path.join(root, '.git'))).toEqual([]);
  });

  it('honors explicit environment auth and checks only global MCP files the client can write', async () => {
    const { root, file, key, before, invoke } = await setup();
    const args = ['install', '--auth', 'env', '--api-key', 'unused', '--harness', 'claude-desktop', '--os', 'linux', '--dry-run', '--json'];
    key.scope = 'read';
    expect((await invoke(root, args)).err).toContain('capture');
    const preview = await invoke(root, [...args, '--memory', 'off']);
    expect(preview.code, preview.err).toBe(0);
    expect(preview.out).toContain('os-unsupported');
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('keeps profile repair and uninstall independent of the launch directory', async () => {
    const { root, second, file, invoke, state } = await setup();
    expect((await invoke(root, ['install', ...install])).code).toBe(0);
    const start = state.requests.length;
    expect((await invoke(second, ['config', 'get', 'url'])).out.trim()).toBe(fixture.url);
    expect((await invoke(second, ['profile', 'set', 'projectId', 'fixed', '--profile', 'team'])).code).toBe(0);
    expect(readConfig(file).profiles.team?.projectId).toBe('fixed');
    expect((await invoke(second, ['uninstall', '--json'])).json).toMatchObject({ profile: 'default', removed: [] });
    const mcp = path.join(root, '.mcp.json');
    expect(fs.readFileSync(mcp, 'utf8')).toContain('knowledge');
    expect((await invoke(second, ['uninstall', '--profile', 'team', '--json'])).json).toMatchObject({ profile: 'team' });
    expect(readConfig(file).installs).toEqual([]);
    expect(fs.readFileSync(mcp, 'utf8')).not.toContain('knowledge');
    expect(state.requests).toHaveLength(start);
  });
});

describe('hook event directories', () => {
  async function setupHooks() {
    const { repo, env } = throwaway();
    const root = fs.realpathSync(repo);
    const docs = path.join(root, 'docs');
    fs.mkdirSync(docs);
    const transcript = path.join(root, 'session.jsonl');
    fs.writeFileSync(transcript, '{"role":"user","content":"decision"}');
    const { url, state, close } = await startFixture();
    onTestFinished(close);
    const { workspaceId, projectId } = state;
    const parent = '33333333-3333-4333-8333-333333333333';
    const row = '66666666-6666-4666-8666-666666666666';
    state.keys[0]!.workspaceId = workspaceId;
    state.sessionProjects.set(parent, null);
    state.sessionProjects.set(projectId, row);
    state.banks.push({ id: row, bankId: 'project:' + projectId, projectId });
    state.memories.push({ bankId: 'project:' + projectId, content: 'docs only' });
    const cfg = emptyConfig();
    cfg.profiles.default = { url, apiKey: KEY, workspaceId, projectId: parent, defaults: { memory: 'auto' } };
    cfg.profiles.docs = { url, apiKey: KEY, defaults: { memory: 'auto' } };
    cfg.bindings = [
      { root, profile: 'default', workspaceId, projectId: parent },
      { root: docs, profile: 'docs', workspaceId, projectId },
    ];
    const file = configPath(env);
    writeConfig(cfg, file);
    const verify = (id: string) => [
      'GET /v1/mcp/connection', `GET /v1/memory/session?workspaceId=${workspaceId}&agentKey=external&projectId=${id}`,
    ];
    async function hook(event: string, cwd: string, eventDir?: unknown, ...args: string[]) {
      const before = fs.readFileSync(file, 'utf8');
      const stdin = JSON.stringify({ cwd: eventDir, session_id: 's', transcript_path: transcript, prompt: 'query' });
      const result = await run(['hook', event, '--harness', 'codex', ...args], { cwd, env, stdin });
      expect(result).toMatchObject({ code: 0, err: '' });
      expect(result.out).not.toContain(KEY);
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
      return result.out;
    }
    return { state, root, docs, parent, projectId, row, verify, hook, cfg, file, env };
  }

  it('uses the event directory in either direction and the launch directory only when absent', async () => {
    const { state, root, docs, parent, projectId, row, hook, verify } = await setupHooks();
    const personal = `POST /v1/memory/banks/${state.banks[0]!.id}/recall`;
    const shared = `POST /v1/memory/banks/${row}/recall`;
    for (const [cwd, eventDir, project] of [[root, docs, projectId], [docs, root, parent], [docs, undefined, projectId]] as const) {
      const start = state.requests.length;
      const output = await hook('session-start', cwd, eventDir);
      expect(output.includes('docs only')).toBe(project === projectId);
      expect(state.requests.slice(start, start + 2)).toEqual(verify(project));
      expect(state.requests.slice(start + 2).sort()).toEqual(project === projectId ? [personal, shared].sort() : [personal]);
    }
    expect(state.recalls.map(r => r.query)).toEqual(Array(5).fill('query'));
  });

  it.each(['stop', 'session-end', 'pre-compact'])('verifies %s independently before an owner-only replacement', async event => {
    const { state, root, docs, projectId, hook, verify } = await setupHooks();
    expect(await hook(event, root, docs, '--share-with-project')).toBe('');
    expect(state.requests).toEqual([...verify(projectId), 'POST /v1/memory/session/retain']);
    expect(state.lastRetain).toEqual({
      workspaceId: state.workspaceId, projectId, agentKey: 'external',
      items: [{ documentId: 'session:codex:s', updateMode: 'replace', context: 'session s',
        content: `Harness: codex; working directory: ${docs}\nLast messages:\n- decision` }],
    });
    expect(state.memories.at(-1)?.bankId).toBe('agent:external:user:alice');
  });

  it('only verifies after revocation, even when the parent still works', async () => {
    const { state, root, docs, parent, projectId, hook, verify } = await setupHooks();
    expect(await hook('session-start', root, docs)).toContain('docs only');
    state.keys[0]!.projectIds = [parent];
    for (const event of ['stop', 'pre-compact', 'session-end', 'session-start']) {
      const start = state.requests.length;
      expect(await hook(event, root, docs)).toBe('');
      expect(state.requests.slice(start)).toEqual(verify(projectId));
    }
    state.keys[0]!.scope = 'read';
    expect(await hook('stop', docs, root)).toBe('');
    expect(state.requests.at(-1)).toBe('GET /v1/mcp/connection');
    expect(state.lastRetain).toBeUndefined();
  });

  it('selects the mode after profile overrides and refuses invalid or redirected directories locally', async () => {
    const { state, root, docs, cfg, env, file, hook } = await setupHooks();
    cfg.profiles.docs!.defaults = { memory: 'off' };
    cfg.profiles.reminder = { url: fixture.url, agentKey: 'other', defaults: { memory: 'nudge' } };
    writeConfig(cfg, file);
    expect(await hook('session-start', root, docs)).toBe('');
    expect(await hook('stop', root, docs)).toBe('');
    env.KNOWLEDGE_PROFILE = 'reminder';
    expect(await hook('session-start', root, docs)).toContain('other');
    expect(await hook('session-start', root, docs, '--profile', 'docs')).toBe('');
    delete env.KNOWLEDGE_PROFILE;
    fs.rmdirSync(docs);
    fs.symlinkSync(root, docs, 'dir');
    for (const dir of [docs, null, 42, '', '.', file, path.join(root, 'missing')]) {
      expect(await hook('session-start', root, dir)).toBe('');
      expect(await hook('stop', root, dir)).toBe('');
    }
    expect(state.requests).toEqual([]);
  });
});

describe('directory bindings', () => {
  function directoryConfig() {
    const { repo, home, env } = throwaway();
    const root = fs.realpathSync(repo);
    const docs = path.join(root, 'docs');
    fs.mkdirSync(path.join(docs, 'api'), { recursive: true });
    const { workspaceId, projectId } = fixture.state;
    const cfg = emptyConfig();
    cfg.profiles.default = { url: 'https://active.invalid', apiKey: KEY, workspaceId: 'W1', projectId: 'P1' };
    cfg.profiles.docs = { url: fixture.url, apiKey: KEY + '_docs' };
    cfg.bindings = [
      { root, profile: 'default', workspaceId: 'W1', projectId: 'parent' },
      { root: docs, profile: 'docs', workspaceId, projectId },
    ];
    const entry = {
      part: 'mcp', scope: 'global', action: 'merge-json', repoRoot: null, marker: 'knowledge',
      skillStamp: null, kitVersion: null, cliVersion: '1', writtenAt: '',
    } as const;
    cfg.installs = [
      { ...entry, profile: 'default', harness: 'cursor', path: '~/.cursor/missing.json' },
      { ...entry, profile: 'docs', harness: 'claude-code', path: '~/.claude.json' },
    ];
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { knowledge: { url: fixture.url + '/v1/mcp' } } }));
    const file = configPath(env);
    writeConfig(cfg, file);
    const before = fs.readFileSync(file, 'utf8');
    const start = fixture.state.requests.length;
    function checkReadOnly() {
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
      expect(fixture.state.requests.slice(start).every(r => r.startsWith('GET '))).toBe(true);
    }
    return { home, env, root, docs, cfg, start, workspaceId, projectId, checkReadOnly };
  }

  function pinnedKey(apiKey: string, projectIds?: string[]) {
    const { workspaceId } = fixture.state;
    fixture.state.keys.push({ apiKey, prefix: apiKey.slice(0, 11), scope: 'read', workspaceId, projectIds });
    onTestFinished(() => { fixture.state.keys.pop(); });
  }

  it('verifies a new root through an alias and removes only the exact child offline', async () => {
    const { env, root, home, docs, cfg, workspaceId, projectId, start } = directoryConfig();
    const file = configPath(env);
    const child = cfg.bindings.pop()!;
    cfg.profiles.docs!.defaults = { memory: 'off', knowledge: 'all' };
    writeConfig(cfg, file);
    fs.symlinkSync(docs, path.join(home, 'alias'), 'junction');
    const ctx = { env, cwd: root };
    const key = KEY + '_temporary';
    pinnedKey(key);
    const set = ['bind', 'set', '~/alias', '--profile', 'docs', '--workspace', workspaceId, '--project', projectId, '--api-key', key, '--json'];
    expect((await run([...set, '--dry-run'], ctx)).json).toMatchObject({ change: 'add', next: child, dryRun: true });
    expect(readConfig(file)).toEqual(cfg);
    const added = await run(set, ctx);
    expect(added.code, added.err).toBe(0);
    expect(added.out + added.err).not.toContain(KEY);
    expect(readConfig(file)).toEqual({ ...cfg, bindings: [...cfg.bindings, child] });
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const inode = fs.statSync(file).ino;
    expect((await run(set, ctx)).json?.change).toBe('unchanged');
    expect(fs.statSync(file).ino).toBe(inode);
    expect((await run(['bind', 'show', 'docs/api', '--json'], ctx)).json).toMatchObject({ matchedRoot: docs, projectId });
    const verified = fixture.state.requests.slice(start);
    expect(verified.every(r => r.startsWith('GET '))).toBe(true);
    expect(verified.at(-1)).toContain('projectId=' + projectId);
    expect((await run(['bind', 'remove', 'docs/api'], ctx)).code).toBe(1);
    expect((await run(['bind', 'remove', 'docs', '--dry-run', '--json'], ctx)).json).toMatchObject({ change: 'remove', previous: child });
    expect(fs.statSync(file).ino).toBe(inode);
    expect((await run(['bind', 'remove', 'docs'], ctx)).code).toBe(0);
    expect(readConfig(file)).toEqual(cfg);
    expect((await run(['bind', 'show', 'docs/api', '--json'], ctx)).json).toMatchObject({ matchedRoot: root, projectId: 'parent' });
    expect(fixture.state.requests.slice(start)).toEqual(verified);
  });

  it('previews both targets and replaces only after confirmation', async () => {
    const { env, root, docs, cfg, workspaceId, projectId } = directoryConfig();
    const file = configPath(env);
    const previous = cfg.bindings[1]!;
    const next = { root: docs, profile: 'new', workspaceId, projectId };
    cfg.profiles.new = { url: fixture.url, apiKey: KEY + '_new', projectId: 'stored' };
    pinnedKey(KEY + '_new');
    writeConfig(cfg, file);
    const before = fs.readFileSync(file, 'utf8');
    const set = ['bind', 'set', 'docs', '--profile', 'new', '--workspace', workspaceId, '--project', projectId];
    const ctx = { env, cwd: root, interactive: true };
    const confirm = vi.spyOn(prompts, 'askConfirm').mockResolvedValue(false);
    onTestFinished(() => { confirm.mockRestore(); });
    const preview = await run([...set, '--dry-run'], ctx);
    expect(preview.out).toContain('old  ' + docs + '  profile docs');
    expect(preview.out).toContain('new  ' + docs + '  profile new');
    const blocked = await run([...set, '--json'], ctx);
    expect(blocked.json).toMatchObject({ change: 'replace', previous, next, needsConfirmation: true });
    expect(blocked.code).toBe(1);
    expect((await run(set, { env, cwd: root })).err).toContain('--yes');
    expect(confirm).not.toHaveBeenCalled();
    expect((await run(set, ctx)).code).toBe(130);
    expect(confirm).toHaveBeenCalledWith(expect.any(String), false);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    confirm.mockImplementationOnce(async () => {
      cfg.activeProfile = 'docs';
      writeConfig(cfg, file);
      return true;
    });
    expect((await run(set, ctx)).err).toContain('Config changed');
    expect(readConfig(file)).toEqual(cfg);
    const applied = await run([...set, '--yes', '--json'], ctx);
    expect(applied.code, applied.err).toBe(0);
    expect(confirm).toHaveBeenCalledTimes(2);
    for (const result of [preview, blocked, applied]) expect(result.out + result.err).not.toContain(KEY);
    expect(readConfig(file)).toEqual({ ...cfg, bindings: [cfg.bindings[0], next] });
  });

  it('refuses incomplete, inaccessible and conflicting targets without changing config', async () => {
    const { env, root, workspaceId, projectId, checkReadOnly } = directoryConfig();
    const ctx = { env, cwd: root };
    const set = ['bind', 'set', 'docs', '--profile', 'docs', '--workspace', workspaceId];
    for (const args of [set, ['bind', 'remove'], ['bind', 'remove', 'docs', 'extra']]) {
      expect((await run(args, ctx)).code).toBe(2);
    }
    pinnedKey(KEY + '_docs', ['other']);
    for (const flags of [[], ['--profile', 'missing'], ['--workspace', 'wrong'], ['--url', 'https://other.test', '--api-key', KEY]]) {
      const denied = await run([...set, '--project', projectId, '--yes', '--json', ...flags], ctx);
      expect(denied.code).toBe(1);
      expect(denied.out + denied.err).not.toContain(KEY);
    }
    checkReadOnly();
  });

  it.each([false, true])('removes a missing profile at a stale root offline (redirected %s)', async redirected => {
    const { env, root, docs, cfg, start } = directoryConfig();
    const file = configPath(env);
    delete cfg.profiles.docs;
    writeConfig(cfg, file);
    fs.renameSync(docs, path.join(root, 'moved'));
    if (redirected) fs.symlinkSync(root, docs, 'junction');
    expect((await run(['bind', 'remove', docs], { env, cwd: root })).code).toBe(0);
    expect(readConfig(file)).toEqual({ ...cfg, bindings: [cfg.bindings[0]] });
    expect(fixture.state.requests).toHaveLength(start);
  });

  it('shows the deepest match, active profile and whole-profile overrides without contacting a server', async () => {
    const { env, root, home, docs, workspaceId, projectId, checkReadOnly } = directoryConfig();
    const offline = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error(KEY));
    onTestFinished(() => { offline.mockRestore(); });
    const ctx = { env, cwd: root };
    const show = await run(['bind', 'show', 'docs/api', '--api-key', KEY, '--json'], ctx);
    expect(show.json).toMatchObject({
      directory: path.join(docs, 'api'), matchedRoot: docs, url: fixture.url, profile: 'docs', workspaceId, projectId,
      sources: { profile: 'binding', workspace: 'binding', project: 'binding', apiKey: 'flag' },
    });
    const plain = await run(['bind', 'show'], { env, cwd: docs });
    expect(plain.out).toContain('Profile: docs (binding)');
    expect(plain.out).toContain('Project: ' + projectId);
    expect((await run(['bind', 'show', home, '--json'], ctx)).json).toMatchObject({
      matchedRoot: null, profile: 'default', projectId: 'P1', sources: { profile: 'active' },
    });
    env.KNOWLEDGE_PROFILE = 'default';
    expect((await run(['bind', 'show', docs, '--json'], ctx)).json).toMatchObject({
      matchedRoot: docs, profile: 'default', projectId: 'P1', sources: { profile: 'env' },
    });
    const overridden = await run(['bind', 'show', docs, '--profile', 'docs', '--json'], ctx);
    expect(overridden.json).toMatchObject({ profile: 'docs', workspaceId: null, projectId: null, sources: { profile: 'flag' } });
    expect(show.out + show.err + plain.out + overridden.out).not.toContain(KEY.slice(0, 11));
    expect(offline).not.toHaveBeenCalled();
    checkReadOnly();
  });

  it('lists broken roots and refuses invalid children without probing their parent', async () => {
    const { env, root, docs: child, cfg, start } = directoryConfig();
    fs.rmSync(child, { recursive: true });
    cfg.bindings[1]!.profile = 'gone';
    writeConfig(cfg, configPath(env));
    const ctx = { env, cwd: root };
    const list = await run(['bind', 'list', '--json'], ctx);
    expect(list.json?.bindings).toEqual([
      { ...cfg.bindings[0], stale: false, missingProfile: false },
      { ...cfg.bindings[1], stale: true, missingProfile: true },
    ]);
    expect(list.out).not.toContain(KEY.slice(0, 11));
    expect((await run(['bind', 'list'], ctx)).out).toContain('stale root, missing profile');
    expect((await run(['bind', 'show', child], ctx)).err).toContain('stale binding');
    fs.mkdirSync(child);
    for (const args of [['bind', 'show'], ['doctor'], ['version']]) {
      const denied = await run(args, { env, cwd: child });
      expect(denied.code).toBe(1);
      expect(denied.err).toContain('Missing profile "gone"');
    }
    expect(fixture.state.requests).toHaveLength(start);
  });

  it('checks the selected ledger and live project with read access, then reports revoked access', async () => {
    const { env, docs, workspaceId, projectId, start, checkReadOnly } = directoryConfig();
    const key = { apiKey: KEY + '_docs', prefix: KEY.slice(0, 11), scope: 'read', workspaceId, projectIds: [projectId] };
    fixture.state.keys.push(key);
    onTestFinished(() => { fixture.state.keys.pop(); });
    const ctx = { env, cwd: docs };
    const version = await run(['version', '--json'], ctx);
    expect(version.json?.server).toMatchObject({ url: fixture.url, version: fixture.state.serverVersion });
    const healthy = await run(['doctor', '--json'], ctx);
    expect(healthy.json).toMatchObject({ ok: true, profile: 'docs', url: fixture.url });
    expect(driftedChecks(healthy.json!, 'ok')).toEqual(expect.arrayContaining(['target', 'mcp:claude-code:global']));
    key.projectIds = ['other'];
    const denied = await run(['doctor', '--json'], ctx);
    expect(denied.code).toBe(1);
    expect(driftedChecks(denied.json!, 'fail')).toContain('target');
    expect(denied.out).toContain('--project');
    expect(fixture.state.requests.slice(start).filter(r => r.includes('/memory/'))).toEqual(
      Array(2).fill(`GET /v1/memory/session?workspaceId=${workspaceId}&agentKey=external&projectId=${projectId}`),
    );
    const conflict = await run(['doctor', '--url', 'https://' + KEY + '@elsewhere.test'], ctx);
    expect(conflict.code).toBe(1);
    for (const result of [healthy, denied, conflict, version]) expect(result.out + result.err).not.toContain(key.prefix);
    checkReadOnly();
  });
});

it('isolates two repositories across commands, hook events, revoked access and removal (#1857)', async () => {
  const base = fs.realpathSync.native(tempDir('knowledge-isolation-'));
  const env = { HOME: path.join(base, 'home'), PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' };
  const shop = path.join(base, 'shop');
  const src = path.join(shop, 'src');
  const docs = path.join(shop, 'docs');
  const api = path.join(docs, 'api');
  const sibling = path.join(base, 'shop-old');
  const worktree = path.join(base, 'worktree');
  for (const dir of [src, api, sibling]) fs.mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: shop, env });
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '--no-gpg-sign', '-m', 'base');
  git('worktree', 'add', '-q', '--detach', worktree);
  git('init', '-q', docs);
  const checkout = fs.readdirSync(shop, { recursive: true }).sort();

  const { state: work, url: workUrl, close: closeWork } = await startFixture();
  onTestFinished(closeWork);
  const { state: nested, url: docsUrl, close: closeDocs } = await startFixture({
    workspaceId: '33333333-3333-4333-8333-333333333333', projectId: '44444444-4444-4444-8444-444444444444',
  });
  onTestFinished(closeDocs);
  const parent = { root: shop, profile: 'work', workspaceId: work.workspaceId, projectId: work.projectId };
  const child = { root: docs, profile: 'docs', workspaceId: nested.workspaceId, projectId: nested.projectId };
  const temporary = KEY + '_once';
  const childKey = KEY + '_docs';
  work.keys[0]!.workspaceId = work.workspaceId;
  const key = nested.keys[0]!;
  key.workspaceId = nested.workspaceId;
  key.apiKey = temporary;
  const personal = 'agent:external:user:alice';
  work.memories.push({ bankId: personal, content: 'shop only' });
  const file = configPath(env);
  const legacy = {
    version: 1, activeProfile: 'personal', installs: [],
    profiles: {
      personal: {},
      work: { url: workUrl, apiKey: KEY, workspaceId: work.workspaceId, projectId: work.projectId, defaults: { memory: 'auto' } },
      docs: { url: docsUrl, apiKey: childKey, defaults: { memory: 'auto' } },
    },
  };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(legacy), { mode: 0o600 });
  const transcript = path.join(env.HOME, 'session.jsonl');
  fs.writeFileSync(transcript, '{"role":"user","content":"private draft"}');

  async function cli(cwd: string, args: string[], eventDir?: string) {
    const stdin = JSON.stringify({ cwd: eventDir, session_id: 'one', transcript_path: transcript, prompt: 'query' });
    const result = await run(args, { env, cwd, stdin });
    expect(result.code, result.err).toBe(0);
    expect(result.err).toBe('');
    expect(result.out).not.toContain(KEY);
    expect(readConfig(file).activeProfile).toBe('personal');
    return result;
  }
  const show = async (cwd: string) => (await cli(cwd, ['bind', 'show', '--json'])).json;
  const hook = async (event: string, cwd: string, eventDir: string) =>
    (await cli(cwd, ['hook', event, '--harness', 'codex'], eventDir)).out;
  for (const { root, profile, workspaceId, projectId } of [parent, child]) {
    const args = ['bind', 'set', root, '--profile', profile, '--workspace', workspaceId, '--project', projectId];
    if (root === docs) args.push('--api-key', temporary);
    await cli(base, args);
  }
  key.apiKey = childKey;
  expect(readJson(file)).toEqual({ ...legacy, bindings: [parent, child] });
  expect(await show(src)).toMatchObject({ matchedRoot: shop, profile: 'work', workspaceId: work.workspaceId, projectId: work.projectId });
  expect(await show(api)).toMatchObject({ matchedRoot: docs, profile: 'docs', workspaceId: nested.workspaceId, projectId: nested.projectId });
  for (const cwd of [sibling, worktree]) expect(await show(cwd)).toMatchObject({ matchedRoot: null, profile: 'personal' });

  const recall = ['memory', 'recall', 'query'];
  expect((await cli(src, recall)).out).toContain('shop only');
  expect(await hook('stop', src, api)).toBe('');
  expect(nested.lastRetain).toMatchObject({ workspaceId: nested.workspaceId, projectId: nested.projectId });
  expect(nested.lastRetain).not.toHaveProperty('shareWithProject');
  expect(nested.memories).toMatchObject([{ bankId: personal, content: expect.stringContaining('private draft') }]);
  await cli(api, ['memory', 'retain', 'Reviewed decision', '--share-with-project']);
  expect(nested.lastRetain).toMatchObject({ workspaceId: nested.workspaceId, projectId: nested.projectId, shareWithProject: true });
  expect(nested.memories[1]).toEqual({ bankId: 'project:' + nested.projectId, content: 'Reviewed decision' });
  expect(await hook('session-start', src, api)).toContain('private draft');
  expect(await hook('session-start', api, src)).toContain('shop only');

  expect(work.requests.filter(r => r.startsWith('POST '))).toEqual(Array(2).fill(`POST /v1/memory/banks/${work.banks[0]!.id}/recall`));
  expect(nested.requests.filter(r => r.startsWith('POST '))).toEqual([
    'POST /v1/memory/session/retain', 'POST /v1/memory/session/retain', `POST /v1/memory/banks/${nested.banks[0]!.id}/recall`,
  ]);

  // Only discovery and the denied P2 session may reach either server during these three attempts.
  key.projectIds = [work.projectId];
  const beforeWork = work.requests.length;
  const beforeDocs = nested.requests.length;
  const denied = await run(['memory', 'retain', 'must stay local'], { cwd: api, env });
  expect(denied.code).toBe(1);
  expect(denied.err).toContain('accessible --project');
  expect(denied.out + denied.err).not.toContain(KEY);
  expect(await hook('session-start', src, api)).toBe('');
  expect(await hook('stop', src, api)).toBe('');
  expect(work.requests).toHaveLength(beforeWork);
  expect(nested.requests.slice(beforeDocs)).toEqual(Array(3).fill([
    'GET /v1/mcp/connection', `GET /v1/memory/session?workspaceId=${nested.workspaceId}&agentKey=external&projectId=${nested.projectId}`,
  ]).flat());
  expect(work.memories).toHaveLength(1);
  expect(nested.memories).toHaveLength(2);

  expect((await cli(src, recall)).out).toContain('shop only');
  key.projectIds = [nested.projectId];
  expect((await cli(api, recall)).out).toContain('private draft');
  const restored = nested.requests.length;
  expect((await cli(api, [...recall, '--profile', 'work'])).out).toContain('shop only');
  expect(await show(api)).toMatchObject({ matchedRoot: docs, projectId: nested.projectId });
  await cli(api, ['bind', 'remove', docs]);
  expect(await show(api)).toMatchObject({ matchedRoot: shop, workspaceId: work.workspaceId, projectId: work.projectId });
  expect(await hook('session-start', src, api)).toContain('shop only');
  expect(nested.requests).toHaveLength(restored);
  expect(readJson(file)).toEqual({ ...legacy, bindings: [parent] });
  expect(fs.readdirSync(shop, { recursive: true }).sort()).toEqual(checkout);
});

describe('directory memory commands', () => {
  const projectRow = '44444444-4444-4444-8444-444444444444';
  const namedRow = '66666666-6666-4666-8666-666666666666';
  const other = '77777777-7777-4777-8777-777777777777';

  async function setup() {
    const { repo, env } = throwaway();
    const { state, url, close } = await startFixture();
    onTestFinished(close);
    const root = fs.realpathSync(repo);
    const cwd = path.join(root, 'src');
    fs.mkdirSync(cwd);
    const { workspaceId, projectId } = state;
    const key = { apiKey: KEY + '_bound', prefix: KEY.slice(0, 11), workspaceId, scope: 'capture', projectIds: [projectId] };
    state.keys.push(key);
    state.sessionProjects.set(projectId, projectRow);
    state.banks.push(
      { id: projectRow, bankId: 'project:' + projectId, projectId },
      { id: namedRow, bankId: 'team', projectId },
      { id: other, bankId: 'elsewhere', projectId: other },
    );
    const cfg = emptyConfig();
    cfg.profiles.default = { url: fixture.url, apiKey: KEY };
    cfg.profiles.unbound = { url, apiKey: key.apiKey, workspaceId };
    cfg.profiles.bound = { url, apiKey: key.apiKey, bankId: 'elsewhere', projectId: other, defaults: { skillLearning: 'propose' } };
    cfg.bindings = [{ root, profile: 'bound', workspaceId, projectId }];
    const file = configPath(env);
    writeConfig(cfg, file);
    const before = fs.readFileSync(file, 'utf8');
    const start = fixture.state.requests.length;
    async function memory(...args: string[]) {
      const result = await run(['memory', ...args], { cwd, env });
      expect(result.out + result.err).not.toContain(key.prefix);
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
      expect(fixture.state.requests).toHaveLength(start);
      return result;
    }
    return { cwd, env, memory, state, key, workspaceId, projectId };
  }

  it('keeps retain, import and recall personal and requires explicit sharing and project reads', async () => {
    const { cwd, memory, state, key, workspaceId, projectId } = await setup();
    fs.writeFileSync(path.join(cwd, 'AGENTS.md'), 'Private setup');
    expect((await memory('retain', 'Private note', '--project', projectId)).code).toBe(0);
    expect(state.lastRetain).toEqual({ workspaceId, projectId, agentKey: 'external', items: [{ content: 'Private note' }] });
    expect((await memory('import', 'AGENTS.md')).code).toBe(0);
    expect(state.lastRetain).not.toHaveProperty('shareWithProject');
    expect((await memory('retain', 'Reviewed', '--share-with-project', '--propose-skill')).code).toBe(0);
    expect(state.lastRetain).toMatchObject({ workspaceId, projectId, shareWithProject: true, skillLearning: 'propose' });
    const personal = 'agent:external:user:alice';
    const shared = 'project:' + projectId;
    expect(state.memories.map(m => m.bankId)).toEqual([personal, personal, shared]);
    key.scope = 'read';
    expect((await memory('recall', 'private')).code).toBe(0);
    expect((await memory('recall', 'public', '--project', projectId)).code).toBe(0);
    expect(state.recalls).toEqual([{ bankId: personal, query: 'private' }, { bankId: shared, query: 'public' }]);
    const session = `GET /v1/memory/session?workspaceId=${workspaceId}&agentKey=external&projectId=${projectId}`;
    expect(state.requests.filter(r => r.startsWith('GET '))).toEqual(Array(5).fill(['GET /v1/mcp/connection', session]).flat());
  });

  it('ignores Git for a binding and verifies the inferred project once outside the binding', async () => {
    const { cwd, env, memory, state, key, projectId } = await setup();
    const git = (...args: string[]) => execFileSync('git', args, { cwd, env: { ...env, GIT_CONFIG_NOSYSTEM: '1' } });
    git('init', '-q');
    git('remote', 'add', 'origin', 'https://user:private@example.test/other.git?token=secret');
    state.repositories.set('https://example.test/other.git', other);
    state.sessionProjects.set(other, null);
    key.projectIds.push(other);
    const args = ['retain', 'Decision', '--share-with-project'];
    expect((await memory(...args)).code).toBe(0);
    expect(state.lastRetain?.projectId).toBe(projectId);
    expect(state.requests.join(' ')).not.toContain('repo=');
    const outside = tempDir('knowledge-unbound-');
    fs.renameSync(path.join(cwd, '.git'), path.join(outside, '.git'));
    const result = await run(['memory', ...args, '--profile', 'unbound'], { cwd: outside, env });
    expect(result.code, result.err).toBe(0);
    expect(state.requests.at(-2)).toContain('&repo=' + encodeURIComponent('https://example.test/other.git'));
    expect(state.lastRetain).toMatchObject({ projectId: other, shareWithProject: true });
    expect(state.lastRetain).not.toHaveProperty('repo');
    state.repositories.clear();
    const start = state.requests.length;
    const denied = await run(['memory', ...args, '--profile', 'unbound'], { cwd: outside, env });
    expect(denied.err).toContain('eligible project');
    expect(state.requests.slice(start).every(r => r.startsWith('GET '))).toBe(true);
  });

  it('checks visible bank names and UUIDs against the selected project before sending content', async () => {
    const { memory, state } = await setup();
    for (const bank of ['team', namedRow]) {
      expect((await memory('retain', 'Reviewed', '--bank', bank)).code).toBe(0);
      expect(state.requests.at(-1)).toBe('POST /v1/memory/banks/' + namedRow + '/retain');
    }
    const start = state.requests.length;
    for (const bank of ['elsewhere', other, 'default', projectRow]) {
      const result = await memory('retain', 'Private', '--bank', bank);
      expect(result.code).toBe(1);
      expect(result.err).toMatch(/bank/i);
    }
    expect(state.requests.slice(start).every(r => r.startsWith('GET '))).toBe(true);
    expect(state.memories.map(m => m.bankId)).toEqual(['team', 'team']);
  });

  it('stops before reading or writing memory on conflicting overrides, insufficient rights and revoked projects', async () => {
    const { cwd, memory, state, key, projectId } = await setup();
    fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), 'private');
    expect((await memory('retain', 'note', '--workspace', 'other')).err).toContain('--project');
    expect((await memory('retain', 'note', '--url', fixture.url)).err).toContain('--profile');
    expect((await memory('retain', 'note', '--share-with-project', '--context', 'private')).err).toContain('standalone');
    expect((await memory('import', 'CLAUDE.md', '--bank', 'team')).code).toBe(1);
    expect((await memory('banks', 'bind', namedRow, '--project', 'none')).code).toBe(1);
    expect(state.requests).toEqual([]);
    expect((await memory('retain', 'note', '--api-key', KEY)).err).toContain('pinned');
    expect((await memory('retain', 'note', '--project', other)).err).toContain('project');
    expect((await memory('forget', 'list')).err).toContain('write');
    key.scope = 'read';
    expect((await memory('retain', 'note')).err).toContain('capture');
    key.scope = 'write';
    state.sessionProjects.delete(projectId);
    for (const args of [['retain', 'note'], ['import', 'CLAUDE.md'], ['recall', 'secret'], ['retain', 'note', '--bank', namedRow],
      ['banks', 'create', 'new', '--project', projectId], ['banks', 'delete', namedRow, '--confirm', 'team']]) {
      const result = await memory(...args);
      expect(result.code).toBe(1);
      expect(result.err).toContain('project');
    }
    expect(state.requests.every(r => r.startsWith('GET '))).toBe(true);
    expect(state.memories).toEqual([]);
    expect(state.recalls).toEqual([]);
  });
});

describe('cli config, profile and version', () => {
  it('manages profiles through config and the profile alias', async () => {
    const { repo, env } = throwaway();
    await run(['init', '--url', fixture.url, '--harness', 'claude-code', '--mcp', 'global', '--skills', 'global', '--kit', 'no', '--api-key', KEY, '--yes'], {
      env,
      cwd: repo,
    });
    const pathOut = await run(['config', 'path'], { env, cwd: repo });
    expect(pathOut.out.trim()).toBe(configPath(env));

    const set = await run(['profile', 'set', 'workspaceId', fixture.state.workspaceId], { env, cwd: repo });
    expect(set.code, set.err).toBe(0);
    const get = await run(['config', 'get', 'workspaceId'], { env, cwd: repo });
    expect(get.out.trim()).toBe(fixture.state.workspaceId);

    const setKey = await run(['config', 'set', 'apiKey', 'kn_newkey_123456'], { env, cwd: repo });
    expect(setKey.code, setKey.err).toBe(0);
    const masked = await run(['config', 'get', 'apiKey', '--json'], { env, cwd: repo });
    expect((masked.json!.value as string).startsWith('kn_newke')).toBe(true);
    expect(masked.out).not.toContain('kn_newkey_123456');

    const list = await run(['config', 'list', '--json'], { env, cwd: repo });
    expect(list.json!.activeProfile).toBe('default');
    const profiles = list.json!.profiles as { name: string; url: string; apiKeyPrefix: string }[];
    expect(profiles[0]).toMatchObject({ name: 'default', url: fixture.url });
    expect(profiles[0]!.apiKeyPrefix).not.toContain('kn_newkey_123456');

    // A second profile for another deployment, then switching back.
    const cfg = readJson(configPath(env)) as { profiles: Record<string, unknown>; activeProfile: string; installs: unknown[]; version: number };
    cfg.profiles.work = { url: 'https://work.test' };
    fs.writeFileSync(configPath(env), `${JSON.stringify(cfg, null, 2)}\n`);
    const use = await run(['config', 'use', 'work'], { env, cwd: repo });
    expect(use.code, use.err).toBe(0);
    expect((readJson(configPath(env)) as { activeProfile: string }).activeProfile).toBe('work');
    const bad = await run(['config', 'use', 'nope'], { env, cwd: repo });
    expect(bad.code).toBe(1);
    const badAction = await run(['config', 'frobnicate'], { env, cwd: repo });
    expect(badAction.code).toBe(1);
  });

  it('uses the final JSON flag and explicit server for version and doctor', async () => {
    const { repo, env } = throwaway();
    const args = ['--url', fixture.url, '--api-key', KEY];
    const version = await run(['version', ...args, '--json', '--json=false'], { env, cwd: repo });
    expect(version.out).toContain(`server ${fixture.state.serverVersion} at ${fixture.url}`);
    const doctor = await run(['doctor', ...args, '--json=true'], { env, cwd: repo });
    expect(doctor.json?.url).toBe(fixture.url);
  });

  it('--version reports the CLI and the server product version', async () => {
    const { repo, env } = throwaway();
    const bare = await run(['--version'], { env, cwd: repo });
    expect(bare.code).toBe(0);
    expect(bare.out.split('\n')[0]).toMatch(/^knowledge \d+\.\d+\.\d+/);
    expect(bare.out).toContain('server not configured');

    await run(['init', '--url', fixture.url, '--harness', 'claude-code', '--mcp', 'global', '--skills', 'global', '--kit', 'no', '--api-key', KEY, '--yes'], {
      env,
      cwd: repo,
    });
    const version = await run(['version', '--json'], { env, cwd: repo });
    const doc = version.json as { cli: string; server: { url: string; version: string } };
    expect(doc.server.version).toBe('0.69.0');
    expect(doc.server.url).toBe(fixture.url);
  });

  it('hook runs the runtime and exits 0 with empty output for an event with no handler', async () => {
    const { repo, env } = throwaway();
    const out = await run(['hook', 'session-start'], { env, cwd: repo, stdin: '{"session_id":"s-1"}' });
    expect(out.code).toBe(0);
    expect(out.out).toBe('');
  });
});

describe.each([['codex', 'agents'], ['claude-code', 'claude']])('skill locks for %s', (harness, dir) => {
  const exportArgs = ['skills', 'lock', '--harness', harness];
  const install = ['install', '--lock', 'skill-lock.json', '--skills', 'project', '--json'];

  async function setup() {
    const { repo, env, home } = throwaway();
    const ctx = { cwd: repo, env: { ...env, KNOWLEDGE_API_KEY: KEY } };
    await run(['config', 'set', 'url', fixture.url], ctx);
    const stamp = fixture.state.stamp;
    onTestFinished(() => {
      fixture.state.stamp = stamp;
      delete fixture.state.renderSkills;
    });
    const file = path.join(repo, 'skill-lock.json');
    const config = configPath(env);
    const folder = `.${dir}/skills`;
    const core = path.join(repo, folder, 'knowledge-core/SKILL.md');
    const search = path.join(repo, folder, 'knowledge-search/SKILL.md');
    const exported = await run(exportArgs, ctx);
    expect(exported.code, exported.err).toBe(0);
    fs.writeFileSync(file, exported.out);
    return { ctx, home, file, config, core, search, folder, exported };
  }

  it('exports stable metadata, previews and applies only reviewed skills, then checks and removes them', async () => {
    const { ctx, file, config, core, search, exported } = await setup();
    const original = readJson(config);
    const exclude = path.join(ctx.cwd, '.git/info/exclude');
    const digest = expect.stringMatching(/^[a-f0-9]{64}$/);
    expect(exported.json).toEqual({
      version: 1, source: fixture.url, harness, stamp: fixture.state.stamp,
      skills: [{ name: 'knowledge-core', sha256: digest }, { name: 'knowledge-search', sha256: digest }],
    });
    fixture.state.renderSkills = files => files.reverse();
    expect((await run(exportArgs, ctx)).out).toBe(exported.out);
    const before = fixture.state.requests.length;
    expect((await run([...install, '--dry-run'], ctx)).json?.counts).toMatchObject({ add: 2 });
    expect(readJson(config)).toEqual(original);
    for (const p of [core, search, exclude]) expect(fs.existsSync(p)).toBe(false);
    const applied = await run(install, ctx);
    expect(applied.code, applied.err).toBe(0);
    expect(applied.json?.counts).toMatchObject({ add: 2 });
    expect(fixture.state.requests.slice(before)).toEqual(
      Array(2).fill(['GET /v1/mcp/connection', `GET /v1/mcp/skills?dir=${dir}`]).flat(),
    );
    const ledger = readJson(config);
    expect(ledger.profiles).toEqual(original.profiles);
    expect(ledger.installs).toEqual(Array(2).fill(expect.objectContaining({ part: 'skills', harness, scope: 'project', skillHash: digest })));
    expect((await run(install, ctx)).json?.counts).toEqual({ add: 0, replace: 0, unchanged: 2, skipped: 0 });
    expect(readJson(config)).toEqual(ledger);
    expect((await run(['doctor'], ctx)).code).toBe(0);

    fixture.state.stamp = '001122334455';
    expect((await run(install, ctx)).err).toContain('stamp');
    expect(readJson(config)).toEqual(ledger);
    expect((await run(['doctor'], ctx)).code).toBe(1);
    fs.writeFileSync(file, (await run(exportArgs, ctx)).out);
    expect((await run([...install, '--dry-run'], ctx)).json?.counts).toMatchObject({ replace: 2 });
    expect(fs.readFileSync(core, 'utf8')).not.toContain(fixture.state.stamp);
    expect((await run(install, ctx)).json?.counts).toMatchObject({ replace: 2 });
    expect(fs.readFileSync(core, 'utf8')).toContain(fixture.state.stamp);

    fs.appendFileSync(core, 'local edit');
    expect((await run([...install, '--dry-run'], ctx)).out).toContain('locally-edited');
    expect((await run(install, ctx)).json?.counts).toMatchObject({ skipped: 1, unchanged: 1 });
    const doctor = await run(['doctor', '--json'], ctx);
    expect(driftedChecks(doctor.json!, 'fail')).toContain(`skills:${harness}:project`);
    expect((await run(['uninstall', '--keep-config'], ctx)).out).toContain('locally-edited');
    expect(fs.existsSync(search)).toBe(false);
    expect(fs.readFileSync(core, 'utf8')).toContain('local edit');
    expect(readJson(config).installs).toEqual([]);
  });

  it('never adopts unverified or user-owned files, and leaves unlisted skills alone', async () => {
    const { ctx, file, config, home, folder, core, search, exported } = await setup();
    const skills = exported.json!.skills as unknown[];
    fs.writeFileSync(file, JSON.stringify({ ...exported.json, skills: skills.slice(0, 1) }));
    expect((await run([...install.slice(0, 4), 'global'], ctx)).code).toBe(0);
    const global = path.join(home, folder, 'knowledge-core/SKILL.md');
    expect(fs.existsSync(path.join(home, folder, 'knowledge-search'))).toBe(false);
    const ledger = readJson(config);
    for (const p of [core, search]) fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.copyFileSync(global, core);
    fs.writeFileSync(search, 'my skill');
    fs.writeFileSync(file, exported.out);
    const conflicts = await run(install, ctx);
    expect(conflicts.out).toContain('unverified-skill');
    expect(conflicts.out).toContain('exists-not-ours');
    expect(readJson(config)).toEqual(ledger);
    await run(['uninstall'], ctx);
    expect(fs.existsSync(core)).toBe(true);
    expect(fs.readFileSync(search, 'utf8')).toBe('my skill');
  });

  it('refuses invalid locks and source changes before sending credentials', async () => {
    const { ctx, file, exported, core, config } = await setup();
    const original = readJson(config);
    const count = fixture.state.requests.length;
    const first = (exported.json!.skills as object[])[0]!;
    for (const patch of [
      { version: undefined }, { version: 2 }, { harness: 'http' }, { stamp: '' }, { skills: [] },
      { source: 'https://other.invalid' }, { script: 'sh' }, { skills: [first, first] },
      { skills: [{ ...first, name: '../outside' }] }, { skills: [{ ...first, sha256: 'abc' }] },
    ]) {
      fs.writeFileSync(file, JSON.stringify({ ...exported.json, ...patch }));
      expect((await run(install, ctx)).code).not.toBe(0);
    }
    fs.writeFileSync(file, exported.out);
    for (const flags of [['--force'], ['--harness', 'codex,claude-code'], ['--url', 'https://other.invalid'], ['--mcp', 'global']]) {
      expect((await run([...install, ...flags], ctx)).code).not.toBe(0);
    }
    expect(fixture.state.requests).toHaveLength(count);
    expect(fs.existsSync(core)).toBe(false);
    expect(readJson(config)).toEqual(original);
  });

  it('refuses an unavailable source without falling back to an unpinned install', async () => {
    const { ctx, config, core } = await setup();
    const original = readJson(config);
    const offline = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
    try {
      expect((await run(install, ctx)).code).toBe(1);
      expect(offline).toHaveBeenCalledExactlyOnceWith(`${fixture.url}/v1/mcp/connection`, expect.objectContaining({ redirect: 'error' }));
      expect(fs.existsSync(core)).toBe(false);
      expect(readJson(config)).toEqual(original);
    } finally {
      offline.mockRestore();
    }
  });

  it('preflights the entire offer and all destinations before writing the first file', async () => {
    const { ctx, core, search, config, home } = await setup();
    const original = readJson(config);
    for (const change of [
      (files: { content: string }[]) => { files.pop(); },
      (files: { content: string }[]) => { files[1]!.content = files[1]!.content.replace('# Search', '# Changed'); },
      (files: { content: string }[]) => { files[1]!.content = files[1]!.content.replace('skill-stack', 'bad-marker'); },
      (files: { path: string }[]) => { files[1]!.path = '../outside'; },
    ]) {
      fixture.state.renderSkills = change;
      expect((await run(install, ctx)).code).toBe(1);
      expect(fs.existsSync(core)).toBe(false);
    }
    delete fixture.state.renderSkills;
    fs.mkdirSync(path.dirname(path.dirname(search)), { recursive: true });
    fs.symlinkSync(home, path.dirname(search), 'dir');
    expect((await run(install, ctx)).err).toContain('unsafe skill path');
    expect(fs.existsSync(path.join(home, 'SKILL.md'))).toBe(false);
    expect(fs.existsSync(core)).toBe(false);
    expect(readJson(config)).toEqual(original);
  });
});
