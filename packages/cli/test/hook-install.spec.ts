import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MEMORY_HOOK_EVENTS,
  MEMORY_HOOK_MARKER,
  planMemoryHooks,
  type MemoryHookOptions,
} from '../src/hook-install.js';
import type { PlannedChange } from '../src/plan.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function workspace(): { env: NodeJS.ProcessEnv; repo: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-cli-hookinstall-'));
  dirs.push(root);
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  return { env: { HOME: home, USERPROFILE: home }, repo };
}

function options(env: NodeJS.ProcessEnv, repo: string, overrides: Partial<MemoryHookOptions> = {}): MemoryHookOptions {
  return {
    harness: 'claude-code',
    os: 'macos',
    mode: 'nudge',
    scope: 'project',
    repoRoot: repo,
    env,
    key: { workspaceId: 'w-1', toolsets: null },
    memoryOffered: true,
    ...overrides,
  };
}

function writeChange(changes: PlannedChange[], endsWith: string): PlannedChange {
  const change = changes.find((c) => c.action === 'write' && c.path.endsWith(endsWith));
  if (!change) throw new Error(`no write change ending with ${endsWith}`);
  return change;
}

function mergeChange(changes: PlannedChange[]): PlannedChange {
  const change = changes.find((c) => c.action === 'merge-json');
  if (!change) throw new Error('no merge-json change');
  return change;
}

describe('memory hook install plan', () => {
  it('writes shell and PowerShell scripts and registers the shell form on macOS', () => {
    const { env, repo } = workspace();
    const { changes, refused } = planMemoryHooks(options(env, repo));
    expect(refused).toEqual([]);
    const sh = writeChange(changes, 'knowledge-memory.sh');
    const ps = writeChange(changes, 'knowledge-memory.ps1');
    expect(sh.path).toBe('.claude/hooks/knowledge-memory.sh');
    expect(sh.executable).toBe(true);
    expect(sh.content).toContain('Knowledge memory hooks');
    expect(sh.content).toContain('knowledge hook "${1:-session-start}" --harness claude-code');
    expect(sh.content).not.toMatch(/kn_|apiKey|https?:\/\//);
    expect(ps.path).toBe('.claude/hooks/knowledge-memory.ps1');
    expect(ps.content).toContain('[Console]::In.ReadToEnd() | & knowledge hook $HookEvent --harness claude-code');
    expect(ps.content).not.toMatch(/kn_|apiKey|https?:\/\//);

    const merge = mergeChange(changes);
    expect(merge.path).toBe('.claude/settings.json');
    expect(merge.marker).toBe(MEMORY_HOOK_MARKER);
    const hooks = (JSON.parse(merge.content) as { hooks: Record<string, { hooks: { command: string; timeout: number }[] }[]> }).hooks;
    expect(Object.keys(hooks).sort()).toEqual(MEMORY_HOOK_EVENTS['claude-code']!.map((e) => e.event).sort());
    expect(hooks.SessionStart![0]!.hooks[0]!.command).toBe('"$CLAUDE_PROJECT_DIR"/.claude/hooks/knowledge-memory.sh session-start');
    expect(hooks.Stop![0]!.hooks[0]!.command).toBe('"$CLAUDE_PROJECT_DIR"/.claude/hooks/knowledge-memory.sh stop');
    expect(hooks.PreCompact![0]!.hooks[0]!.command).toBe('"$CLAUDE_PROJECT_DIR"/.claude/hooks/knowledge-memory.sh pre-compact');
  });

  it('registers the PowerShell form on Windows', () => {
    const { env, repo } = workspace();
    const { changes } = planMemoryHooks(options(env, repo, { os: 'windows' }));
    const merge = mergeChange(changes);
    const hooks = (JSON.parse(merge.content) as { hooks: Record<string, { hooks: { command: string }[] }[]> }).hooks;
    expect(hooks.SessionStart![0]!.hooks[0]!.command).toBe(
      'powershell -NoProfile -ExecutionPolicy Bypass -File "%CLAUDE_PROJECT_DIR%\\.claude\\hooks\\knowledge-memory.ps1" session-start',
    );
  });

  it('keeps the capture kit Stop hook beside the memory Stop hook, and re-runs converge', () => {
    const { env, repo } = workspace();
    fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.claude', 'settings.json'),
      `${JSON.stringify(
        { theme: 'dark', hooks: { Stop: [{ hooks: [{ type: 'command', command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/knowledge-capture.sh stop', timeout: 5 }] }] } },
        null,
        2,
      )}\n`,
    );
    const first = planMemoryHooks(options(env, repo));
    const merge = mergeChange(first.changes);
    const hooks = (JSON.parse(merge.content) as { hooks: { Stop: { hooks: { command: string }[] }[] } }).hooks;
    const commands = hooks.Stop.map((entry) => entry.hooks[0]!.command);
    expect(commands).toEqual([
      '"$CLAUDE_PROJECT_DIR"/.claude/hooks/knowledge-capture.sh stop',
      '"$CLAUDE_PROJECT_DIR"/.claude/hooks/knowledge-memory.sh stop',
    ]);

    // The second run reads the merged file: the same entries, not duplicates.
    fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), merge.content);
    const second = planMemoryHooks(options(env, repo));
    expect(JSON.parse(mergeChange(second.changes).content)).toEqual(JSON.parse(merge.content));
  });

  it('installs Antigravity at both scopes and Codex at project scope only', () => {
    const { env, repo } = workspace();
    const antigravity = planMemoryHooks(options(env, repo, { harness: 'antigravity', scope: 'global', repoRoot: null }));
    expect(antigravity.refused).toEqual([]);
    const agMerge = mergeChange(antigravity.changes);
    expect(agMerge.path).toBe('~/.gemini/config/hooks.json');
    const agHooks = JSON.parse(agMerge.content) as { hooks: Record<string, unknown> };
    expect(Object.keys(agHooks.hooks).sort()).toEqual(['SessionStart', 'Stop']);
    expect(writeChange(antigravity.changes, 'knowledge-memory.sh').path).toBe('~/.gemini/config/knowledge-memory.sh');

    const codexGlobal = planMemoryHooks(options(env, repo, { harness: 'codex', scope: 'global' }));
    expect(codexGlobal.changes).toEqual([]);
    expect(codexGlobal.refused).toEqual([{ part: 'memory-hooks', scope: 'global', reason: 'no-global-hooks' }]);

    const codex = planMemoryHooks(options(env, repo, { harness: 'codex' }));
    expect(codex.refused).toEqual([]);
    const codexHooks = JSON.parse(mergeChange(codex.changes).content) as { hooks: Record<string, unknown> };
    expect(Object.keys(codexHooks.hooks)).toEqual(['SessionStart', 'Stop']);
    expect(mergeChange(codex.changes).path).toBe('.codex/hooks.json');
    const windows = planMemoryHooks(options(env, repo, { harness: 'codex', os: 'windows' }));
    expect(JSON.parse(mergeChange(windows.changes).content).hooks.SessionStart).toMatchObject([
      { hooks: [{ command: expect.stringContaining('knowledge-memory.ps1" session-start') }] },
    ]);
    expect(writeChange(windows.changes, 'knowledge-memory.ps1').content).toContain('--harness codex');
  });

  it('names the reason it refuses a key that is not workspace-pinned or is toolset-limited', () => {
    const { env, repo } = workspace();
    const unpinned = planMemoryHooks(options(env, repo, { key: { workspaceId: null, toolsets: null } }));
    expect(unpinned.changes).toEqual([]);
    expect(unpinned.refused[0]).toMatchObject({ part: 'memory-hooks', reason: expect.stringContaining('memory-key-unpinned') });

    const limited = planMemoryHooks(options(env, repo, { key: { workspaceId: 'w-1', toolsets: ['memory'] } }));
    expect(limited.changes).toEqual([]);
    expect(limited.refused[0]).toMatchObject({
      part: 'memory-hooks',
      reason: expect.stringContaining('memory-key-toolset-limited'),
    });

    const noMemory = planMemoryHooks(options(env, repo, { memoryOffered: false, memoryNotOfferedReason: 'feature-off' }));
    expect(noMemory.refused[0]).toMatchObject({ part: 'memory-hooks', reason: 'memory-not-offered (feature-off)' });

    const fallback = planMemoryHooks(options(env, repo, { key: null, profileWorkspaceId: 'w-1' }));
    expect(fallback.refused).toEqual([]);
    const fallbackUnpinned = planMemoryHooks(options(env, repo, { key: null, profileWorkspaceId: null }));
    expect(fallbackUnpinned.refused[0]!.reason).toContain('memory-key-unpinned');
  });

  it('refuses unsupported harnesses, a missing repository and mode off', () => {
    const { env, repo } = workspace();
    const cursor = planMemoryHooks(options(env, repo, { harness: 'cursor' }));
    expect(cursor.changes).toEqual([]);
    expect(cursor.refused[0]).toMatchObject({ reason: expect.stringContaining('memory-hooks-unsupported') });

    const noRepo = planMemoryHooks(options(env, repo, { repoRoot: null }));
    expect(noRepo.refused).toEqual([{ part: 'memory-hooks', scope: 'project', reason: 'no-repo' }]);

    const off = planMemoryHooks(options(env, repo, { mode: 'off' }));
    expect(off).toEqual({ changes: [], refused: [], notes: [] });
  });
});
