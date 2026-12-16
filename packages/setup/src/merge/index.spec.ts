import { describe, expect, it } from 'vitest';
import { mergeJson, mergeJsonText, upsertTomlTable } from '@knowledge/setup/merge';

describe('mergeJson', () => {
  it('keeps unrelated servers and settings and replaces our server whole', () => {
    const existing = {
      permissions: { allow: ['Bash(ls)'] },
      mcpServers: {
        other: { type: 'stdio', command: 'other' },
        knowledge: { type: 'http', url: 'https://stale', headers: { Authorization: 'Bearer old' } },
      },
    };
    const patch = {
      mcpServers: { knowledge: { type: 'http', url: 'https://kb.test/v1/mcp', headers: { Authorization: 'Bearer ${KNOWLEDGE_API_KEY}' } } },
    };
    expect(mergeJson(existing, patch)).toEqual({
      permissions: { allow: ['Bash(ls)'] },
      mcpServers: {
        other: { type: 'stdio', command: 'other' },
        knowledge: { type: 'http', url: 'https://kb.test/v1/mcp', headers: { Authorization: 'Bearer ${KNOWLEDGE_API_KEY}' } },
      },
    });
  });

  it('combines two object values shallowly (no recursive merge)', () => {
    expect(mergeJson({ a: { x: 1, y: 2 } }, { a: { y: 3, z: 4 } })).toEqual({ a: { x: 1, y: 3, z: 4 } });
    expect(mergeJson({ a: { nested: { x: 1 } } }, { a: { nested: { y: 2 } } })).toEqual({ a: { nested: { y: 2 } } });
    expect(mergeJson({ a: 1 }, { a: { b: 2 } })).toEqual({ a: { b: 2 } });
    expect(mergeJson({ a: { b: 2 } }, { a: 1 })).toEqual({ a: 1 });
  });
});

describe('mergeJsonText', () => {
  it('writes the patch pretty-printed with a trailing newline when the file is absent or blank', () => {
    const patch = JSON.stringify({ mcpServers: { knowledge: { url: 'u' } } });
    expect(mergeJsonText(null, patch)).toBe(`${JSON.stringify(JSON.parse(patch), null, 2)}\n`);
    expect(mergeJsonText('  \n', patch)).toBe(`${JSON.stringify(JSON.parse(patch), null, 2)}\n`);
  });

  it('merges into an existing file and keeps its other keys', () => {
    const existing = JSON.stringify({ keep: true, mcpServers: { other: { command: 'x' } } });
    const out = mergeJsonText(existing, JSON.stringify({ mcpServers: { knowledge: { url: 'u' } } }));
    expect(JSON.parse(out)).toEqual({ keep: true, mcpServers: { other: { command: 'x' }, knowledge: { url: 'u' } } });
    // A second run reproduces the same text.
    expect(mergeJsonText(out, JSON.stringify({ mcpServers: { knowledge: { url: 'u' } } }))).toBe(out);
  });

  it('refuses a file that is not JSON', () => {
    expect(() => mergeJsonText('{not json', '{}')).toThrow(/not valid JSON/);
  });
});

describe('upsertTomlTable', () => {
  const table = '[mcp_servers.knowledge]\nurl = "https://kb.test/v1/mcp"\nbearer_token_env_var = "KNOWLEDGE_API_KEY"\n';

  it('appends the table when it is absent and keeps existing content', () => {
    const existing = 'model = "gpt-5"\n\n# my servers\n[mcp_servers.other]\nurl = "https://other"\n';
    const out = upsertTomlTable(existing, table);
    expect(out.startsWith(existing.replace(/\n$/, ''))).toBe(true);
    expect(out).toContain('\n\n[mcp_servers.knowledge]\n');
    expect(out.endsWith('\n')).toBe(true);
    expect(out.match(/\[mcp_servers\.knowledge\]/g)).toHaveLength(1);
  });

  it('replaces an existing table once, in place, keeping comments and tables around it', () => {
    const existing = [
      '# top comment',
      'model = "gpt-5"',
      '',
      '[mcp_servers.knowledge]',
      'url = "https://stale"',
      '# a comment inside the old table is replaced with the table',
      'bearer_token_env_var = "OLD"',
      '',
      '# keep this comment',
      '[mcp_servers.other]',
      'url = "https://other"',
      '',
    ].join('\n');
    const out = upsertTomlTable(existing, table);
    expect(out).toBe(
      `${[
        '# top comment',
        'model = "gpt-5"',
        '',
        table.replace(/\n$/, ''),
        '',
        '# keep this comment',
        '[mcp_servers.other]',
        'url = "https://other"',
      ].join('\n')}\n`,
    );
    // Idempotent.
    expect(upsertTomlTable(out, table)).toBe(out);
  });

  it('replaces a table that sits between two others without eating the next', () => {
    const existing = '[a]\nx = 1\n[mcp_servers.knowledge]\nurl = "stale"\n[b]\ny = 2\n';
    const out = upsertTomlTable(existing, '[mcp_servers.knowledge]\nurl = "new"\n');
    expect(out).toContain('[a]\nx = 1\n');
    expect(out).toContain('[b]\ny = 2\n');
    expect(out).toContain('url = "new"');
    expect(out).not.toContain('stale');
    expect(out.match(/\[mcp_servers\.knowledge\]/g)).toHaveLength(1);
  });

  it('writes the table alone into an absent or empty source', () => {
    expect(upsertTomlTable(null, table)).toBe(table);
    expect(upsertTomlTable('', table)).toBe(table);
  });

  it('preserves CRLF line endings', () => {
    const existing = 'model = "x"\r\n\r\n[mcp_servers.knowledge]\r\nurl = "stale"\r\n';
    const out = upsertTomlTable(existing, table);
    expect(out).toContain('\r\n');
    expect(out.replace(/\r\n/g, '')).not.toContain('\r');
    expect(out).toContain('url = "https://kb.test/v1/mcp"');
  });

  it('refuses a table that does not start with its header', () => {
    expect(() => upsertTomlTable(null, 'url = "x"\n')).toThrow(/\[header\]/);
  });
});
