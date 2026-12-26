import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/commands.js';
import { emptyConfig, readConfig, writeConfig, type ConfigFile } from '../src/config.js';
import { configPath } from '../src/paths.js';
import { parseClient } from '../src/mcp-file.js';
import { commitRevisions, restore } from '../src/recovery.js';
import * as prompts from '../src/prompts.js';
import { KEY, startFixture } from './fixture.js';

const temps: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function workspace() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-mcp-')));
  temps.push(dir);
  const home = path.join(dir, 'home');
  const parent = path.join(dir, 'src,work');
  const repo = path.join(parent, 'repo');
  const docs = path.join(repo, 'docs');
  const env: NodeJS.ProcessEnv = { HOME: home };
  const config = configPath(env);
  const save = (name: string, text: string) => {
    fs.mkdirSync(path.dirname(name), { recursive: true });
    fs.writeFileSync(name, text);
    return name;
  };
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  save(path.join(docs, '.git'), 'gitdir: /not-followed');
  const requests: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    requests.push(url);
    if (url.includes('registry.npmjs.org')) {
      expect(init?.headers).toBeUndefined();
      return Response.json({ version: '10.1.0' });
    }
    if (!url.startsWith('http://127.0.0.1:')) throw new Error('unexpected network');
    return fetch(input, init);
  };
  async function run(args: string[], interactive = false) {
    let out = '';
    let err = '';
    const stdout = new Writable({ write(chunk, _encoding, done) { out += chunk; done(); } });
    const stderr = new Writable({ write(chunk, _encoding, done) { err += chunk; done(); } });
    const code = await main(interactive ? args : [...args, '--json'], { cwd: repo, env, fetch: fetcher, stdout, stderr, interactive });
    expect(out + err).not.toContain(KEY);
    expect(out + err).not.toContain('never-expose');
    return { code, out, err, result: interactive || !out ? undefined : JSON.parse(out) };
  }
  return { run, requests, env, home, config, repo, parent, docs, save };
}

function legacy(url: string): ConfigFile {
  return { ...emptyConfig(), profiles: { default: { url, apiKey: KEY, defaults: { signIn: 'key' }, bankId: 'legacy' } } };
}

describe('MCP inventory', () => {
  it('reads global, nested, worktree, JSONC, TOML and YAML registrations offline, once each', async () => {
    const { home, repo, parent, docs, save, requests, run, config } = workspace();
    save(path.join(home, '.codex/config.toml'), '[mcp_servers.knowledge]\nurl = "https://other.invalid?never-expose"');
    save(path.join(home, '.hermes/config.yaml'), 'mcp_servers:\n  hermes:\n    command: never-expose\n');
    save(path.join(home, '.dsh/cordis.patch.yml'), '- insert:\n    - name: "@deepseek-ai/dsh-mcp-client"\n      config:\n        serverName: deep\n        url: https://other.invalid\n        headers:\n          Authorization: !!js never-expose\n');
    save(path.join(repo, '.mcp.json'), '{"mcpServers":{"github":{"command":"never-expose","args":["never-expose"]}}}');
    save(path.join(docs, '.vscode/mcp.json'), '{// comment\n"servers":{"docs":{"url":"https://never-expose","disabled":true},}}');
    save(path.join(parent, 'node_modules/test/.mcp.json'), 'broken');
    save(path.join(home, '.claude.json'), '{"projects":{"/project":{"mcpServers":{"local":{"command":"foo"}}}}}');
    const { code, result, out } = await run(['mcp', 'list', '--root', parent, '--root', repo]);
    expect(code, out).toBe(0);
    expect(result.roots).toEqual([repo, docs]);
    expect(result.entries.map((r: { name: string }) => r.name).sort()).toEqual(['deep', 'docs', 'github', 'hermes', 'knowledge', 'local']);
    expect(result.entries).toContainEqual(expect.objectContaining({ disabled: true, name: 'docs' }));
    expect((await run(['mcp', 'list', '--repo', docs])).result.entries).toHaveLength(1);
    expect(requests).toEqual([]);
    expect(fs.existsSync(config)).toBe(false);
  });

  it('reports bad files and symlinks without hiding other roots', async () => {
    const { home, parent, repo, docs, run, save } = workspace();
    save(path.join(home, '.claude.json'), '{"mcpServers":{},"mcpServers":{}}');
    const file = save(path.join(docs, '.mcp.json'), '{"mcpServers":{"other":{"command":"test"}}}');
    fs.symlinkSync(file, path.join(repo, '.mcp.json'));
    const { code, result } = await run(['mcp', 'list', '--root', parent]);
    expect(code).toBe(1);
    expect(result.entries).toHaveLength(1);
    expect(result.issues).toHaveLength(2);
  });

  it('discovers other checkouts from user-level client history without crawling their children', async () => {
    const { home, parent, run, save } = workspace();
    const fromClaude = path.join(parent, 'legacy');
    const fromCodex = path.join(parent, 'another');
    save(path.join(home, '.claude.json'), JSON.stringify({ projects: { [fromClaude]: {} } }));
    save(path.join(home, '.codex/config.toml'), '[projects.' + JSON.stringify(fromCodex) + ']\ntrust_level = "trusted"');
    for (const dir of [fromClaude, fromCodex, path.join(fromCodex, 'nested')]) {
      save(path.join(dir, '.mcp.json'), '{"mcpServers":{"git":{"command":"echo"}}}');
    }
    const result = await run(['mcp', 'list']);
    expect(result.result.entries.map((e: { repoRoot: string }) => e.repoRoot).sort()).toEqual([fromCodex, fromClaude]);
  });

  it('lets a user cancel setup after reviewing changes without creating any files', async ({ onTestFinished }) => {
    const api = await startFixture();
    onTestFinished(() => api.close());
    const { run, home } = workspace();
    vi.spyOn(prompts, 'intro').mockImplementation(() => {});
    vi.spyOn(prompts, 'askConfirm').mockResolvedValue(false);
    const result = await run(['init', '--url', api.url, '--api-key', KEY, '--sign-in', 'key', '--knowledge', 'all',
      '--harness', 'claude-code', '--mcp', 'global', '--skills', 'global', '--skill', 'single', '--os', 'macos',
      '--kit', 'no', '--memory', 'off', '--hooks', 'project'], true);
    expect(result.code, result.err).toBe(130);
    expect(result.out).toContain('~/.claude.json');
    expect(fs.readdirSync(home)).toEqual([]);
    expect(api.state.createdKeys).toEqual([]);
  });

  it('offers an offline review from bare init and permits leaving without authentication', async () => {
    const { run, config, requests } = workspace();
    vi.spyOn(prompts, 'intro').mockImplementation(() => {});
    vi.spyOn(prompts, 'askSelect').mockResolvedValue('review');
    vi.spyOn(prompts, 'askConfirm').mockResolvedValue(false);
    const result = await run(['init'], true);
    expect(result.code).toBe(0);
    expect(requests).toHaveLength(0);
    expect(fs.existsSync(config)).toBe(false);
  });
});

describe('Knowledge-only updates', () => {
  it('adopts a reviewed alias, leaves a same-name third party alone and restores the entire original run', async ({ onTestFinished }) => {
    const api = await startFixture();
    onTestFinished(() => api.close());
    const { run, home, parent, repo, docs, save, config, requests } = workspace();
    const cfg = legacy(api.url);
    const original = JSON.stringify({ ...cfg, bindings: undefined, futureSetting: true });
    save(config, original);
    const global = save(path.join(home, '.codex/config.toml'), '[mcp_servers.knowledge]\nurl="https://other.invalid/v1/mcp"\n');
    const manual = '{\n// keep comment\n"mcpServers":{"manual":{"url":"' + api.url + '/v1/mcp","timeout":60},"git":{"command":"never-expose"}}}';
    const file = save(path.join(docs, '.cursor/mcp.json'), manual);
    const other = save(path.join(repo, '.mcp.json'), '{"mcpServers":{"knowledge":{"url":"https://never-expose/v1/mcp"}}}');
    const preview = await run(['migrate', '--root', parent, '--dry-run']);
    expect(preview.result.cli).toMatchObject({ status: 'outdated', latest: '10.1.0' });
    expect(preview.result.selected).toHaveLength(1);
    expect(fs.readFileSync(config, 'utf8')).toBe(original);
    expect(fs.readFileSync(file, 'utf8')).toBe(manual);
    const id = preview.result.selected[0];
    const adopt = ['migrate', '--repo', docs, '--adopt', id];
    expect((await run(adopt)).code).toBe(2);
    const applied = await run([...adopt, '--yes']);
    expect(applied.code, applied.out).toBe(0);
    expect(applied.result.runId).toBeTruthy();
    expect(fs.readFileSync(file, 'utf8')).toContain('// keep comment');
    expect(parseClient(fs.readFileSync(file, 'utf8'), 'cursor')).toMatchObject({
      mcpServers: { manual: { timeout: 60, headers: { Authorization: 'Bearer ' + '$' + '{env:KNOWLEDGE_API_KEY}' } }, git: { command: 'never-expose' } },
    });
    expect(readConfig(config)).toMatchObject({ futureSetting: true, version: 2, profiles: cfg.profiles, installs: [{ marker: 'manual' }] });
    const after = fs.readFileSync(config, 'utf8');
    const repeat = await run(['mcp', 'update', '--all-managed', '--yes']);
    expect(repeat.code, repeat.out).toBe(0);
    expect(repeat.result.selected).toEqual([]);
    expect(fs.readFileSync(config, 'utf8')).toBe(after);
    expect(requests.every(u => u.startsWith(api.url) || u.startsWith('https://registry.npmjs.org/'))).toBe(true);
    expect(fs.readFileSync(global, 'utf8')).toContain('other.invalid');
    expect(fs.readFileSync(other, 'utf8')).toContain('never-expose');
    const rollback = ['migrate', 'restore', applied.result.runId];
    expect((await run([...rollback, '--dry-run'])).result.files).toHaveLength(2);
    expect(fs.readFileSync(config, 'utf8')).toBe(after);
    expect((await run([...rollback, '--yes'])).code).toBe(0);
    expect(fs.readFileSync(config, 'utf8')).toBe(original);
    expect(fs.readFileSync(file, 'utf8')).toBe(manual);
  });

  it('detects stale auth, verifies independent profiles and never sends credentials to a changed URL', async ({ onTestFinished }) => {
    const a = await startFixture();
    const b = await startFixture();
    onTestFinished(async () => { await a.close(); await b.close(); });
    b.state.keys[0]!.apiKey = KEY + '_other';
    const { run, home, repo, docs, save, config, requests } = workspace();
    const cfg = legacy(a.url);
    cfg.profiles.work = { url: b.url, apiKey: KEY + '_other' };
    const old = { part: 'mcp', marker: 'knowledge', skillStamp: null, kitVersion: null, cliVersion: '0.69.0', writtenAt: '' } as const;
    cfg.installs = [
      { ...old, harness: 'codex', profile: 'default', scope: 'global', path: '~/.codex/config.toml', repoRoot: null, action: 'upsert-toml' },
      { ...old, harness: 'gemini', profile: 'work', scope: 'project', path: '.gemini/settings.json', repoRoot: repo, action: 'merge-json' },
      { ...old, harness: 'cursor', profile: 'work', scope: 'project', path: '.cursor/mcp.json', repoRoot: docs, action: 'merge-json' },
    ];
    writeConfig(cfg, config);
    const global = save(path.join(home, '.codex/config.toml'), '[mcp_servers.knowledge]\nurl = "' + a.url + '/v1/mcp"\n[another.knowledge]\nfoo = true\n');
    const gemini = save(path.join(repo, '.gemini/settings.json'), JSON.stringify({ mcpServers: { knowledge: { httpUrl: b.url + '/v1/mcp' } } }));
    const mismatch = save(path.join(docs, '.cursor/mcp.json'), '{"mcpServers":{"knowledge":{"url":"https://never-expose/v1/mcp"}}}');
    const checked = await run(['mcp', 'check']);
    expect(checked.code).toBe(1);
    expect(checked.result.entries.map((e: { status: string }) => e.status).sort()).toEqual(['conflict', 'outdated', 'outdated']);
    const selected = await run(['mcp', 'update', '--repo', repo, '--yes']);
    expect(selected.code, selected.out).toBe(0);
    expect(fs.readFileSync(gemini, 'utf8')).toContain('$KNOWLEDGE_API_KEY');
    expect(fs.readFileSync(global, 'utf8')).not.toContain('bearer_token_env_var');
    const globalUpdate = await run(['mcp', 'update', '--all-managed', '--profile', 'default', '--yes']);
    expect(globalUpdate.code, globalUpdate.out).toBe(0);
    expect(fs.readFileSync(global, 'utf8')).toContain('bearer_token_env_var');
    expect(fs.readFileSync(global, 'utf8')).toContain('[another.knowledge]');
    expect(fs.readFileSync(mismatch, 'utf8')).toContain('never-expose');
    expect(requests.every(u => !u.includes('never-expose'))).toBe(true);
    expect((await run(['mcp', 'check', '--repo', repo])).code).toBe(0);
  });

  it('does not take ownership of credentials, custom wrappers, or entries matched only by name', async ({ onTestFinished }) => {
    const api = await startFixture();
    onTestFinished(() => api.close());
    const { run, repo, save, config } = workspace();
    const init = await run(['init', '--profile-only', '--url', api.url, '--api-key', KEY, '--yes']);
    expect(init.code).toBe(0);
    expect(readConfig(config).installs).toEqual([]);
    const url = api.url + '/v1/mcp';
    const file = save(path.join(repo, '.mcp.json'), JSON.stringify({ mcpServers: {
      knowledge: { url, headers: { Authorization: 'Bearer never-expose' } },
      wrapper: { command: 'never-expose', args: [url] }, foreign: { url: 'https://other.invalid/v1/mcp' },
    } }));
    const original = fs.readFileSync(file, 'utf8');
    const preview = await run(['migrate', '--dry-run']);
    expect(preview.result.selected).toEqual([]);
    expect((await run(['install', '--mcp', 'project', '--harness', 'claude-code', '--memory', 'off', '--kit', 'no', '--yes'])).out).toContain('unmanaged-use-migrate');
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    expect(fs.readFileSync(config, 'utf8')).not.toContain('never-expose');
  });

  it('uninstall restores an adopted entry and retains unrelated nested keys', async ({ onTestFinished }) => {
    const api = await startFixture();
    onTestFinished(() => api.close());
    const { run, repo, save, config } = workspace();
    writeConfig(legacy(api.url), config);
    const original = { url: api.url + '/v1/mcp' };
    const doc = { mcpServers: { knowledge: original }, nested: { knowledge: 1 }, array: ['knowledge'] };
    const file = save(path.join(repo, '.mcp.json'), JSON.stringify(doc));
    const id = (await run(['migrate', '--dry-run'])).result.selected[0];
    expect((await run(['migrate', '--adopt', id, '--yes'])).code).toBe(0);
    expect((await run(['uninstall', '--keep-config'])).code).toBe(0);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(doc);
  });

  it('leaves v1 intact when hooks still need a CLI upgrade', async ({ onTestFinished }) => {
    const api = await startFixture();
    onTestFinished(() => api.close());
    const { run, repo, save, config } = workspace();
    const cfg = legacy(api.url);
    cfg.installs.push({
      profile: 'default', part: 'memory-hooks', scope: 'project', harness: 'claude-code', repoRoot: repo,
      path: '.claude/settings.json', action: 'merge-json', marker: 'knowledge',
      skillStamp: null, kitVersion: null, cliVersion: '0.69.0', writtenAt: '',
    });
    writeConfig(cfg, config);
    const original = JSON.stringify({ mcpServers: { knowledge: { url: api.url + '/v1/mcp' } } });
    const file = save(path.join(repo, '.mcp.json'), original);
    const id = (await run(['migrate', '--dry-run'])).result.selected[0];
    const result = await run(['migrate', '--adopt', id, '--yes']);
    expect(result.code).toBe(1);
    expect(result.out).toContain('PATH');
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    expect(readConfig(config)).toEqual(cfg);
  });

  it('protects changes made while the user reviews a migration', async ({ onTestFinished }) => {
    const api = await startFixture();
    onTestFinished(() => api.close());
    const { run, repo, save, config } = workspace();
    const cfg = legacy(api.url);
    writeConfig(cfg, config);
    const original = JSON.stringify({ mcpServers: { knowledge: { url: api.url + '/v1/mcp' } } });
    const file = save(path.join(repo, '.mcp.json'), original);
    const id = (await run(['migrate', '--dry-run'])).result.selected[0];
    vi.spyOn(prompts, 'askMulti').mockResolvedValue([id]);
    vi.spyOn(prompts, 'askConfirm').mockImplementation(async () => {
      fs.appendFileSync(file, '\n');
      return true;
    });
    const result = await run(['migrate'], true);
    expect(result.code).toBe(1);
    expect(result.err).toContain('changed during review');
    expect(fs.readFileSync(file, 'utf8')).toBe(original + '\n');
    expect(readConfig(config)).toEqual(cfg);
  });

  it('refuses to restore over later edits and recovers an interrupted write', () => {
    const { env, repo, save } = workspace();
    const a = save(path.join(repo, 'one'), 'one');
    const b = save(path.join(repo, 'two'), 'two');
    const changes = [a, b].map(file => ({ file, root: repo, before: path.basename(file), after: 'updated' }));
    const id = commitRevisions(env, changes);
    fs.writeFileSync(b, 'edited');
    expect(() => restore(env, id, false)).toThrow('changed after');
    expect(fs.readFileSync(a, 'utf8')).toBe('updated');
    fs.writeFileSync(b, 'two');
    restore(env, id, false);
    expect(fs.readFileSync(a, 'utf8')).toBe('one');
  });
});
