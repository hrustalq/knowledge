import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { emitPowerShell, emitShell } from '@knowledge/setup/emit';
import { planFiles } from '@knowledge/setup/plan';

const URL = 'https://kb.test/v1/mcp';
const base = { url: URL, serverName: 'knowledge', auth: true, key: null } as const;
const hasJq = spawnSync('sh', ['-c', 'command -v jq']).status === 0;
const hasPwsh = spawnSync('sh', ['-c', 'command -v pwsh']).status === 0;

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'kn-setup-emit-'));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function runSh(script: string) {
  const res = spawnSync('sh', ['-s'], {
    input: script,
    env: { PATH: process.env.PATH, HOME: home, TMPDIR: home },
    cwd: home,
  });
  return { status: res.status, out: `${res.stdout}${res.stderr}` };
}

describe('emitShell', () => {
  it('reads a POSIX script that writes files, creates directories and sets the executable bit', () => {
    const plan = planFiles({
      ...base,
      harness: 'claude-code',
      os: 'linux',
      skills: { scope: 'global', files: [{ path: 'knowledge-core/SKILL.md', content: '---\nname: knowledge-core\n---\n' }] },
      hooks: { scope: 'global', files: [{ path: '~/hook.sh', content: '#!/bin/sh\nexit 0\n', executable: true }] },
    });
    const script = emitShell(plan);
    expect(script.startsWith('#!/bin/sh\n')).toBe(true);
    const res = runSh(script);
    expect(res.status, res.out).toBe(0);
    expect(readFileSync(join(home, '.claude/skills/knowledge-core/SKILL.md'), 'utf8')).toBe(
      '---\nname: knowledge-core\n---\n',
    );
    expect(readFileSync(join(home, 'hook.sh'), 'utf8')).toBe('#!/bin/sh\nexit 0\n');
    expect(statSync(join(home, 'hook.sh')).mode & 0o111).not.toBe(0);
    expect(res.out).toContain('Setup done.');
  });

  it.runIf(hasJq)('merges JSON into an existing config, keeping unrelated servers and settings, and is stable on re-run', () => {
    const plan = planFiles({ ...base, harness: 'claude-code', os: 'linux', mcp: { scope: 'global' } });
    const target = join(home, '.claude.json');
    writeFileSync(
      target,
      JSON.stringify({
        permissions: { allow: ['Bash(ls)'] },
        mcpServers: {
          other: { type: 'stdio', command: 'other' },
          knowledge: { type: 'http', url: 'https://stale' },
        },
      }),
    );
    const script = emitShell(plan);
    const first = runSh(script);
    expect(first.status, first.out).toBe(0);
    const merged = JSON.parse(readFileSync(target, 'utf8'));
    expect(merged.permissions).toEqual({ allow: ['Bash(ls)'] });
    expect(merged.mcpServers.other).toEqual({ type: 'stdio', command: 'other' });
    expect(merged.mcpServers.knowledge).toMatchObject({
      type: 'http',
      url: URL,
      headers: { Authorization: 'Bearer ${KNOWLEDGE_API_KEY}' },
    });
    // A second run leaves the file unchanged.
    const afterFirst = readFileSync(target, 'utf8');
    expect(runSh(script).status).toBe(0);
    expect(readFileSync(target, 'utf8')).toBe(afterFirst);
  });

  it('creates the file when it is absent', () => {
    const plan = planFiles({ ...base, harness: 'cursor', os: 'linux', mcp: { scope: 'global' } });
    const res = runSh(emitShell(plan));
    expect(res.status, res.out).toBe(0);
    expect(JSON.parse(readFileSync(join(home, '.cursor/mcp.json'), 'utf8')).mcpServers.knowledge.url).toBe(URL);
  });

  it('upserts the Codex TOML table, keeping other tables and comments, and does not duplicate on re-run', () => {
    const plan = planFiles({ ...base, harness: 'codex', os: 'linux', mcp: { scope: 'global' } });
    mkdirSync(join(home, '.codex'));
    const target = join(home, '.codex/config.toml');
    const existing = '# my config\nmodel = "gpt-5"\n\n# keep\n[mcp_servers.other]\nurl = "https://other"\n';
    writeFileSync(target, existing);
    const script = emitShell(plan);
    const first = runSh(script);
    expect(first.status, first.out).toBe(0);
    const out = readFileSync(target, 'utf8');
    expect(out).toContain('# my config\nmodel = "gpt-5"');
    expect(out).toContain('# keep\n[mcp_servers.other]\nurl = "https://other"\n');
    expect(out).toContain('[mcp_servers.knowledge]\nurl = "https://kb.test/v1/mcp"');
    expect(out).toContain('bearer_token_env_var = "KNOWLEDGE_API_KEY"');
    expect(out.match(/\[mcp_servers\.knowledge\]/g)).toHaveLength(1);
    expect(runSh(script).status).toBe(0);
    expect(readFileSync(target, 'utf8')).toBe(out);
  });

  it('prints a manual config instead of writing one it cannot merge', () => {
    const plan = planFiles({ ...base, harness: 'deepseek', os: 'linux', mcp: { scope: 'global' } });
    const res = runSh(emitShell(plan));
    expect(res.status, res.out).toBe(0);
    expect(res.out).toContain('apply this mcp configuration by hand');
    expect(res.out).toContain('@deepseek-ai/dsh-mcp-client');
    expect(existsSync(join(home, '.dsh/cordis.patch.yml'))).toBe(false);
  });

  it('prints a named refusal and still exits 0', () => {
    const plan = planFiles({ ...base, harness: 'codex', os: 'linux', hooks: { scope: 'global', files: [] } });
    const res = runSh(emitShell(plan));
    expect(res.status, res.out).toBe(0);
    expect(res.out).toContain('skipped: hooks (global) is not supported for Codex: no-global-hooks');
  });

  it('writes Windows home paths as %USERPROFILE% (the PowerShell emitter owns those runs)', () => {
    const plan = planFiles({ ...base, harness: 'antigravity', os: 'windows', mcp: { scope: 'global' } });
    const script = emitShell(plan);
    expect(script).toContain('${USERPROFILE:-$HOME}/.gemini/config/mcp_config.json');
  });

  it('refuses content that would close the heredoc delimiter', () => {
    const plan = planFiles({
      ...base,
      harness: 'claude-code',
      os: 'linux',
      skills: { scope: 'global', files: [{ path: 'knowledge-core/SKILL.md', content: 'a\nKNOWLEDGE_SETUP_EOF\nb\n' }] },
    });
    expect(() => emitShell(plan)).toThrow(/heredoc delimiter/);
  });
});

describe('emitPowerShell', () => {
  it('renders the same plan for Windows with PowerShell paths, JSON merge and TOML upsert', () => {
    const json = planFiles({ ...base, harness: 'antigravity', os: 'windows', mcp: { scope: 'global' } });
    const script = emitPowerShell(json);
    expect(script).toContain('# Knowledge setup for Antigravity (windows)');
    expect(script).toContain("$ErrorActionPreference = 'Stop'");
    expect(script).toContain('Write-KnowledgeFile');
    expect(script).toContain('"$env:USERPROFILE\\.gemini\\config\\mcp_config.json"');
    expect(script).toContain('ConvertFrom-Json -AsHashtable');
    expect(script).toContain('@\'');

    const toml = planFiles({ ...base, harness: 'codex', os: 'windows', mcp: { scope: 'global' } });
    const tomlScript = emitPowerShell(toml);
    expect(tomlScript).toContain('"$env:USERPROFILE\\.codex\\config.toml"');
    expect(tomlScript).toContain('$table =');
    expect(tomlScript).toContain('$kept');
    expect(tomlScript).toContain('[mcp_servers.knowledge]');
  });

  it('prints named refusals and manual configs', () => {
    const plan = planFiles({
      ...base,
      harness: 'claude-desktop',
      os: 'windows',
      mcp: { scope: 'global' },
      skills: { scope: 'global', files: [] },
    });
    const script = emitPowerShell(plan);
    expect(script).toContain('skipped: mcp (global) is not supported for Claude Desktop: os-unsupported');
    expect(script).toContain('skipped: skills (global) is not supported for Claude Desktop: no-skills');
    const manual = planFiles({ ...base, harness: 'deepseek', os: 'windows', mcp: { scope: 'global' } });
    expect(emitPowerShell(manual)).toContain('apply this mcp configuration by hand');
  });

  it('refuses content that would close the PowerShell here-string', () => {
    const plan = planFiles({
      ...base,
      harness: 'claude-code',
      os: 'windows',
      skills: { scope: 'global', files: [{ path: 'knowledge-core/SKILL.md', content: "a\n'@\nb\n" }] },
    });
    expect(() => emitPowerShell(plan)).toThrow(/here-string delimiter/);
  });

  it.runIf(hasPwsh)('writes and merges files when run by PowerShell', () => {
    const plan = planFiles({ ...base, harness: 'claude-code', os: 'linux', mcp: { scope: 'global' } });
    const target = join(home, '.claude.json');
    writeFileSync(target, JSON.stringify({ keep: true, mcpServers: { other: { command: 'x' } } }));
    const scriptPath = join(home, 'setup.ps1');
    writeFileSync(scriptPath, emitPowerShell(plan));
    chmodSync(scriptPath, 0o755);
    // PowerShell's first start on a CI runner is slower than vitest's 5 s default.
    execFileSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', scriptPath], {
      cwd: home,
      env: { PATH: process.env.PATH, HOME: home },
      timeout: 25_000,
    });
    const merged = JSON.parse(readFileSync(target, 'utf8'));
    expect(merged.keep).toBe(true);
    expect(merged.mcpServers.other).toEqual({ command: 'x' });
    expect(merged.mcpServers.knowledge.url).toBe(URL);
  }, 30_000);
});
