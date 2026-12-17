import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  headerPath,
  planJsonMerge,
  planTomlTable,
  unmergeJsonText,
  unmergeTomlText,
} from '../src/fileops.js';

describe('JSON merge planning', () => {
  const patch = `${JSON.stringify({ mcpServers: { knowledge: { type: 'http', url: 'https://kb.test/v1/mcp' } } }, null, 2)}\n`;

  it('adds when there is no file', () => {
    const outcome = planJsonMerge(null, patch);
    expect(outcome.kind).toBe('add');
  });

  it('is unchanged when the entry is already there, even in another formatting', () => {
    const existing = `${JSON.stringify({ mcpServers: { knowledge: { type: 'http', url: 'https://kb.test/v1/mcp' }, other: { url: 'x' } } })}\n`;
    const outcome = planJsonMerge(existing, patch);
    expect(outcome.kind).toBe('unchanged');
    if (outcome.kind === 'unchanged') expect(outcome.desired).toBe(existing);
  });

  it('replaces and keeps every other server and setting', () => {
    const existing = `${JSON.stringify({ theme: 'dark', mcpServers: { other: { url: 'x' }, knowledge: { url: 'old' } } }, null, 2)}\n`;
    const outcome = planJsonMerge(existing, patch);
    expect(outcome.kind).toBe('replace');
    if (outcome.kind !== 'replace') return;
    const parsed = JSON.parse(outcome.desired) as { theme: string; mcpServers: Record<string, { url: string }> };
    expect(parsed.theme).toBe('dark');
    expect(parsed.mcpServers.other!.url).toBe('x');
    expect(parsed.mcpServers.knowledge!.url).toBe('https://kb.test/v1/mcp');
  });

  it('refuses a file that is not JSON', () => {
    expect(planJsonMerge('{ not json', patch)).toEqual({ kind: 'skipped', reason: 'unreadable-json' });
  });
});

describe('TOML table planning', () => {
  const table = '[mcp_servers.knowledge]\nurl = "https://kb.test/v1/mcp"\n';

  it('adds when there is no file', () => {
    expect(planTomlTable(null, table).kind).toBe('add');
  });

  it('is unchanged when the table already holds the same values', () => {
    const existing = `# mine\nmodel = "gpt"\n\n[mcp_servers.knowledge]\nurl = "https://kb.test/v1/mcp" # inline comment\n`;
    expect(planTomlTable(existing, table).kind).toBe('unchanged');
  });

  it('replaces the table in place and keeps the rest of the file', () => {
    const existing = `model = "gpt"\n\n[mcp_servers.knowledge]\nurl = "https://old.test/v1/mcp"\n\n[mcp_servers.other]\nurl = "x"\n`;
    const outcome = planTomlTable(existing, table);
    expect(outcome.kind).toBe('replace');
    if (outcome.kind !== 'replace') return;
    expect(outcome.desired).toContain('model = "gpt"');
    expect(outcome.desired).toContain('[mcp_servers.other]\nurl = "x"');
    expect(outcome.desired).toContain('url = "https://kb.test/v1/mcp"');
    expect(outcome.desired).not.toContain('https://old.test');
  });

  it('refuses a file that is not TOML', () => {
    expect(planTomlTable('[broken\n', table)).toEqual({ kind: 'skipped', reason: 'unreadable-toml' });
  });

  it('reads table headers with quotes', () => {
    expect(headerPath('[mcp_servers."knowledge"] # ours')).toEqual(['mcp_servers', 'knowledge']);
    expect(headerPath('[[array_table]]')).toEqual(['array_table']);
  });
});

describe('unmerge', () => {
  it('removes only the named entry and keeps the rest of a JSON config', () => {
    const text = JSON.stringify({ theme: 'dark', mcpServers: { knowledge: { url: 'a' }, other: { url: 'b' } } }, null, 2);
    const result = unmergeJsonText(text, 'knowledge');
    expect(result.changed).toBe(true);
    const parsed = JSON.parse(result.text) as { theme: string; mcpServers: Record<string, unknown> };
    expect(parsed.theme).toBe('dark');
    expect(Object.keys(parsed.mcpServers)).toEqual(['other']);
  });

  it('removes hook entries that run our script, and nothing else', () => {
    const text = JSON.stringify({
      hooks: {
        PostToolUse: [
          { matcher: 'Edit', hooks: [{ type: 'command', command: '"$HOME"/.claude/hooks/knowledge-capture.sh edited' }] },
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo other' }] },
        ],
      },
    });
    const result = unmergeJsonText(text, 'knowledge-capture.sh');
    expect(result.changed).toBe(true);
    const parsed = JSON.parse(result.text) as { hooks: { PostToolUse: { matcher: string }[] } };
    expect(parsed.hooks.PostToolUse.map((e) => e.matcher)).toEqual(['Bash']);
  });

  it('leaves a file with no such entry untouched', () => {
    const text = '{"mcpServers":{"other":{"url":"x"}}}';
    expect(unmergeJsonText(text, 'knowledge')).toEqual({ changed: false, text });
  });

  it('removes our TOML table and keeps the other tables and comments', () => {
    const text = '# top\nmodel = "gpt"\n\n[mcp_servers.knowledge]\nurl = "a"\n\n[mcp_servers.other]\nurl = "b"\n';
    const result = unmergeTomlText(text, 'knowledge');
    expect(result.changed).toBe(true);
    expect(result.text).toContain('# top');
    expect(result.text).toContain('[mcp_servers.other]');
    expect(result.text).not.toContain('[mcp_servers.knowledge]');
  });

  it('canonicalises any JSON value', () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] })).toBe('{"a":[2,{"c":4,"d":3}],"b":1}');
  });
});
