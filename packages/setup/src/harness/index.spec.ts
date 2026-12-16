import { describe, expect, it } from 'vitest';
import { hasProjectConfig, mcpClients } from '@knowledge/contracts';
import { HARNESSES, harnessOf } from '@knowledge/setup/harness';

const clients = mcpClients({ url: 'https://kb.test/v1/mcp', serverName: 'knowledge', auth: true, key: null });

describe('harness descriptors (#1780)', () => {
  it('has one descriptor per client in the contracts table, and no extra', () => {
    expect(HARNESSES.map((h) => h.id).sort()).toEqual(clients.map((c) => c.id).sort());
    for (const client of clients) {
      const harness = harnessOf(client.id);
      expect(harness, client.id).toBeDefined();
      expect(harness!.name, client.id).toBe(client.name);
      expect(harness!.note, client.id).toBe(client.note);
      expect(harness!.docs, client.id).toBe(client.docs);
    }
  });

  it('matches every client with a skills directory, and only those', () => {
    for (const client of clients) {
      const harness = harnessOf(client.id)!;
      if (client.skillDir) {
        expect(harness.skills.global.supported, client.id).toBe(true);
        if (harness.skills.global.supported) expect(harness.skills.global.path, client.id).toBe(client.skillDir);
      } else {
        expect(harness.skills.global.supported, client.id).toBe(false);
      }
    }
  });

  it('matches the project-config refusals and paths of the client table', () => {
    for (const client of clients) {
      const harness = harnessOf(client.id)!;
      if (hasProjectConfig(client)) {
        expect(harness.mcp.project.supported, client.id).toBe(true);
        if (harness.mcp.project.supported) expect(harness.mcp.project.path, client.id).toBe(client.projectConfig.path);
      } else {
        expect(harness.mcp.project.supported, client.id).toBe(false);
        if (!harness.mcp.project.supported && client.id !== 'http' && 'refused' in client.projectConfig) {
          expect(harness.mcp.project.reason, client.id).toBe(client.projectConfig.refused);
        }
      }
    }
  });

  it('says OAuth exactly where the client table documents a sign-in', () => {
    for (const client of clients) {
      const harness = harnessOf(client.id)!;
      expect(harness.mcp.oauth, client.id).toBe(client.signIn !== undefined || client.oauth === true);
    }
  });

  it('describes Antigravity 2.0: MCP files, skills, hooks and sign-in', () => {
    const a = harnessOf('antigravity')!;
    expect(a.mcp.format).toBe('json');
    expect(a.mcp.global).toMatchObject({ supported: true, path: '~/.gemini/config/mcp_config.json' });
    expect(a.mcp.project).toMatchObject({ supported: false, reason: 'no-env-in-headers' });
    expect(a.mcp.oauth).toBe(true);
    expect(a.mcp.keyInline).toBe(true);
    expect(a.skills.global).toMatchObject({ supported: true, path: '~/.agents/skills' });
    expect(a.skills.project).toMatchObject({ supported: true, path: '.agents/skills' });
    expect(a.hooks.global).toMatchObject({ supported: true, path: '~/.gemini/config/hooks.json' });
    expect(a.hooks.project).toMatchObject({ supported: true, path: '.agents/hooks.json' });
    expect(a.hooks.events).toEqual(['SessionStart', 'Stop', 'PreInvocation', 'PostInvocation', 'PreToolUse', 'PostToolUse']);
    expect(a.hooks.note).toMatch(/trust/i);
  });

  it('keeps Codex hooks project-only, Claude Desktop global on macOS only, and http manual', () => {
    const codex = harnessOf('codex')!;
    expect(codex.hooks.global).toEqual({ supported: false, reason: 'no-global-hooks' });
    expect(codex.hooks.project).toMatchObject({ supported: true, path: '.codex/hooks.json' });

    const desktop = harnessOf('claude-desktop')!;
    expect(desktop.mcp.global).toMatchObject({ supported: true, onlyOs: ['macos'] });

    const http = harnessOf('http')!;
    expect(http.mcp.global).toEqual({ supported: false, reason: 'manual-client' });
    expect(http.mcp.project).toEqual({ supported: false, reason: 'manual-client' });
  });
});
