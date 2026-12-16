import { describe, expect, it } from 'vitest';
import { HARNESSES, harnessOf, type Os } from '@knowledge/setup/harness';
import { planFiles, resolvePath, scopeTarget } from '@knowledge/setup/plan';
import { STACK_MARKER } from '@knowledge/setup/skill-installer';

const URL = 'https://kb.test/v1/mcp';
const base = { url: URL, serverName: 'knowledge', auth: true, key: null } as const;
const OSES: Os[] = ['macos', 'linux', 'windows'];
const SECRET = 'kn_secret_value';

/** Where a client's JSON snippet holds its server entry (most use `mcpServers`). */
function serverEntry(harnessId: string, value: unknown): unknown {
  const root = value as Record<string, Record<string, unknown> | undefined>;
  if (harnessId === 'opencode') return root.mcp?.knowledge;
  if (harnessId === 'zed') return root.context_servers?.knowledge;
  return root.mcpServers?.knowledge;
}

describe('resolvePath', () => {
  it('expands ~ to the shell home of the OS and converts separators on Windows', () => {
    expect(resolvePath('~/.claude.json', 'macos')).toBe('$HOME/.claude.json');
    expect(resolvePath('~/.claude.json', 'linux')).toBe('$HOME/.claude.json');
    expect(resolvePath('~/.gemini/config/mcp_config.json', 'windows')).toBe('%USERPROFILE%\\.gemini\\config\\mcp_config.json');
    expect(resolvePath('.agents/mcp_config.json', 'macos')).toBe('.agents/mcp_config.json');
    expect(resolvePath('.agents/mcp_config.json', 'windows')).toBe('.agents\\mcp_config.json');
    expect(resolvePath('~', 'linux')).toBe('$HOME');
  });
});

describe('the MCP plan matrix — every harness, OS and scope', () => {
  for (const harness of HARNESSES) {
    for (const os of OSES) {
      for (const scope of ['global', 'project'] as const) {
        it(`${harness.id} · ${os} · ${scope}`, () => {
          const target = harness.mcp[scope];
          const resolution = scopeTarget(harness, 'mcp', scope, os);
          const plan = planFiles({ ...base, harness: harness.id, os, mcp: { scope } });
          if (!resolution.supported) {
            expect(plan.files).toEqual([]);
            expect(plan.refused).toEqual([{ part: 'mcp', scope, reason: resolution.reason }]);
            return;
          }
          expect(plan.refused).toEqual([]);
          expect(plan.files).toHaveLength(1);
          const file = plan.files[0]!;
          expect(file.part).toBe('mcp');
          expect(file.path).toBe(resolution.path);
          expect(file.path).toBe(resolvePath(target.supported ? target.path : '', os));
          expect(file.marker).toBe('knowledge');
          if (scope === 'project') {
            expect(file.action).toBe('merge-json');
          } else if (harness.mcp.format === 'json') {
            expect(file.action).toBe('merge-json');
            // Every JSON snippet is a real object and holds the server under its client's map.
            expect(serverEntry(harness.id, JSON.parse(file.content)), harness.id).toBeDefined();
          } else if (harness.mcp.format === 'toml') {
            expect(file.action).toBe('upsert-toml');
            expect(file.content.startsWith('[mcp_servers.knowledge]\n')).toBe(true);
          } else {
            expect(file.action).toBe('manual');
          }
        });
      }
    }
  }

  it('refuses a project config that cannot stay key-free for every client, never writing the key', () => {
    for (const harness of HARNESSES) {
      for (const os of OSES) {
        const plan = planFiles({ ...base, key: SECRET, harness: harness.id, os, mcp: { scope: 'project' } });
        for (const file of plan.files) {
          expect(file.content, harness.id).not.toContain(SECRET);
          expect(file.content, harness.id).toMatch(/KNOWLEDGE_API_KEY/);
          expect(serverEntry(harness.id, JSON.parse(file.content)), harness.id).toBeDefined();
        }
      }
    }
  });

  it('keeps the key out of the environment-reading configs and notes the inline ones', () => {
    for (const harness of HARNESSES) {
      const plan = planFiles({ ...base, key: SECRET, harness: harness.id, os: 'macos', mcp: { scope: 'global' } });
      const file = plan.files[0];
      if (!file) continue;
      if (harness.mcp.keyInline) {
        expect(file.content, harness.id).toContain(SECRET);
        expect(plan.notes.join('\n'), harness.id).toMatch(/cannot read the key from the environment/);
      } else {
        expect(file.content, harness.id).not.toContain(SECRET);
      }
    }
  });

  it('writes the Antigravity global config as mcpServers.serverUrl with headers only when a key is used', () => {
    const withKey = planFiles({ ...base, key: SECRET, harness: 'antigravity', os: 'macos', mcp: { scope: 'global' } });
    expect(withKey.files[0]!.path).toBe('$HOME/.gemini/config/mcp_config.json');
    expect(JSON.parse(withKey.files[0]!.content)).toEqual({
      mcpServers: { knowledge: { serverUrl: URL, headers: { Authorization: `Bearer ${SECRET}` } } },
    });
    const signIn = planFiles({ ...base, auth: false, key: null, harness: 'antigravity', os: 'linux', mcp: { scope: 'global' } });
    expect(JSON.parse(signIn.files[0]!.content)).toEqual({ mcpServers: { knowledge: { serverUrl: URL } } });
    expect(signIn.notes).toEqual([]);
  });

  it('refuses a macOS-only client elsewhere with a named reason', () => {
    expect(scopeTarget(harnessOf('claude-desktop')!, 'mcp', 'global', 'macos').supported).toBe(true);
    for (const os of ['linux', 'windows'] as const) {
      expect(scopeTarget(harnessOf('claude-desktop')!, 'mcp', 'global', os)).toEqual({ supported: false, reason: 'os-unsupported' });
      expect(planFiles({ ...base, harness: 'claude-desktop', os, mcp: { scope: 'global' } }).refused).toEqual([
        { part: 'mcp', scope: 'global', reason: 'os-unsupported' },
      ]);
    }
  });
});

describe('skills plans', () => {
  const files = [
    { path: 'knowledge-core/SKILL.md', content: 'core\n' },
    { path: 'knowledge-graph/SKILL.md', content: 'graph\n' },
  ];

  it('places the stack under the client skills directory for global and project scopes', () => {
    const global = planFiles({ ...base, harness: 'claude-code', os: 'macos', skills: { scope: 'global', files } });
    expect(global.refused).toEqual([]);
    expect(global.files.map((f) => [f.path, f.action, f.marker])).toEqual([
      ['$HOME/.claude/skills/knowledge-core/SKILL.md', 'write', STACK_MARKER],
      ['$HOME/.claude/skills/knowledge-graph/SKILL.md', 'write', STACK_MARKER],
    ]);
    expect(global.files[0]!.content).toBe('core\n');

    const project = planFiles({ ...base, harness: 'antigravity', os: 'windows', skills: { scope: 'project', files } });
    expect(project.refused).toEqual([]);
    expect(project.files.map((f) => f.path)).toEqual([
      '.agents\\skills\\knowledge-core\\SKILL.md',
      '.agents\\skills\\knowledge-graph\\SKILL.md',
    ]);
    const codex = planFiles({ ...base, harness: 'codex', os: 'linux', skills: { scope: 'project', files } });
    expect(codex.files.map((f) => f.path)[0]).toBe('.agents/skills/knowledge-core/SKILL.md');
  });

  it('refuses a scope a harness has no skills directory for', () => {
    expect(planFiles({ ...base, harness: 'gemini', os: 'linux', skills: { scope: 'project', files } }).refused).toEqual([
      { part: 'skills', scope: 'project', reason: 'no-project-skills' },
    ]);
    expect(planFiles({ ...base, harness: 'claude-desktop', os: 'macos', skills: { scope: 'global', files } }).refused).toEqual([
      { part: 'skills', scope: 'global', reason: 'no-skills' },
    ]);
  });

  it('refuses a stack path that escapes the skills directory or carries unsafe characters', () => {
    for (const path of ['../evil/SKILL.md', '/abs/SKILL.md', 'a b/SKILL.md']) {
      expect(() => planFiles({ ...base, harness: 'claude-code', os: 'linux', skills: { scope: 'global', files: [{ path, content: 'x' }] } })).toThrow(/unsafe|unsupported/);
    }
  });
});

describe('hooks plans', () => {
  it('resolves a global hook file against the home directory and keeps project paths relative', () => {
    const global = planFiles({
      ...base,
      harness: 'claude-code',
      os: 'linux',
      hooks: { scope: 'global', files: [{ path: '~/hook.sh', content: '#!/bin/sh\n', marker: 'knowledge-capture', executable: true }] },
    });
    expect(global.refused).toEqual([]);
    expect(global.files[0]).toEqual({
      part: 'hooks',
      path: '$HOME/hook.sh',
      content: '#!/bin/sh\n',
      action: 'write',
      marker: 'knowledge-capture',
      executable: true,
    });
    const project = planFiles({
      ...base,
      harness: 'antigravity',
      os: 'macos',
      hooks: { scope: 'project', files: [{ path: '.agents/hooks.json', content: '{}', action: 'merge-json' }] },
    });
    expect(project.files[0]).toMatchObject({ path: '.agents/hooks.json', action: 'merge-json' });
    expect(project.notes.join('\n')).toMatch(/trust/i);
  });

  it('refuses unsupported hook scopes with a named reason', () => {
    const files = [{ path: '~/hooks.json', content: '{}' }];
    expect(planFiles({ ...base, harness: 'codex', os: 'macos', hooks: { scope: 'global', files } }).refused).toEqual([
      { part: 'hooks', scope: 'global', reason: 'no-global-hooks' },
    ]);
    expect(planFiles({ ...base, harness: 'gemini', os: 'macos', hooks: { scope: 'project', files } }).refused).toEqual([
      { part: 'hooks', scope: 'project', reason: 'no-hooks' },
    ]);
  });
});

describe('multiple components in one plan', () => {
  it('still plans the supported components when another is refused', () => {
    const plan = planFiles({
      ...base,
      harness: 'antigravity',
      os: 'linux',
      mcp: { scope: 'project' },
      hooks: { scope: 'project', files: [{ path: '.agents/hooks.json', content: '{}' }] },
    });
    expect(plan.refused).toEqual([{ part: 'mcp', scope: 'project', reason: 'no-env-in-headers' }]);
    expect(plan.files.map((f) => [f.part, f.path])).toEqual([['hooks', '.agents/hooks.json']]);
  });

  it('throws on an unknown harness', () => {
    expect(() => planFiles({ ...base, harness: 'notepad', os: 'linux' })).toThrow(/unknown harness/);
  });
});
