import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A stand-in deployment for CLI discovery, setup and memory requests.
 * The request log records methods and URLs without authorization headers.
 */
export interface Fixture {
  url: string;
  state: {
    stamp: string;
    renderSkills?: (files: { path: string; content: string; toolset: string }[]) => void;
    kitVersion: number;
    serverVersion: string;
    workspaceId: string;
    projectId: string;
    sessionProjects: Map<string, string | null>;
    repositories: Map<string, string>;
    banks: { id: string; bankId: string; projectId: string | null }[];
    createdKeys: { name: string; workspaceId?: string; apiKey: string }[];
    keys: { apiKey: string; prefix: string; scope: string; access?: string; workspaceId: string | null; projectIds?: string[]; toolsets?: string[] | null }[];
    /** What memory `retain` stored, and the queries `recall` was asked (#1783). */
    memories: { bankId: string; content: string; documentId?: string; updateMode?: string; tags?: string[]; context?: string }[];
    recalls: { bankId: string; query: string }[];
    requests: string[];
    lastRetain?: Record<string, unknown>;
  };
  close(): Promise<void>;
}

export const KEY = 'kn_test_key_1a2b3c4d5e6f';

export async function startFixture(ids?: Partial<Pick<Fixture['state'], 'workspaceId' | 'projectId'>> & { prefix?: string; multi?: boolean }): Promise<Fixture> {
  const rowId = '55555555-5555-4555-8555-555555555555';
  const state: Fixture['state'] = {
    stamp: 'abc123def456',
    kitVersion: 5,
    serverVersion: '0.69.0',
    workspaceId: ids?.workspaceId ?? '11111111-1111-4111-8111-111111111111',
    projectId: ids?.projectId ?? '22222222-2222-4222-8222-222222222222',
    sessionProjects: new Map(),
    repositories: new Map(),
    banks: [{ id: rowId, bankId: 'default', projectId: null }],
    createdKeys: [],
    keys: [{ apiKey: KEY, prefix: KEY.slice(0, 11), scope: 'write', workspaceId: null, toolsets: null }],
    memories: [],
    recalls: [],
    requests: [],
  };

  state.sessionProjects.set(state.projectId, null);
  const prefix = ids?.prefix ?? '';
  let url = '';
  const server = http.createServer((req, res) => {
    const request = new URL(req.url ?? '/', 'http://127.0.0.1');
    state.requests.push(`${req.method} ${req.url}`);
    if (request.pathname === '/redirect/v1/mcp/connection') {
      res.writeHead(307, { location: url + '/v1/mcp/connection' });
      return res.end();
    }
    if (!request.pathname.startsWith(prefix + '/')) {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<html>Web app</html>');
    }
    const path = request.pathname.slice(prefix.length);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? null;

    if (path === '/healthz') return json(200, { status: 'ok' });
    if (bearer === null) return json(401, { message: 'API key required' });

    if (path === '/v1/me') {
      return json(200, {
        userId: '33333333-3333-4333-8333-333333333333',
        email: 'dev@example.test',
        displayName: 'Dev Person',
        avatarUrl: null,
        mode: 'api-key',
        isAdmin: false,
        locale: 'en',
        authMethod: null,
        emailVerified: true,
        emailVerificationRequired: false,
        canCreateWorkspace: false,
        memberships: [
          {
            workspaceId: state.workspaceId,
            role: 'admin',
            trustedOperator: false,
            capabilities: [],
            source: 'manual',
          },
        ],
      });
    }
    if (path === '/v1/me/api-keys' && req.method === 'GET') {
      return json(200, {
        keys: state.keys.map((k, i) => ({
          id: `key-${i}`,
          name: `key ${i}`,
          prefix: k.prefix,
          scope: k.scope,
          workspaceId: k.workspaceId,
          projectIds: k.projectIds ?? null,
          toolsets: k.toolsets ?? null,
          oauth: false,
          install: false,
          expiresAt: null,
          lastUsedAt: null,
          createdAt: '2026-01-01T00:00:00.000Z',
        })),
      });
    }
    if (path === '/v1/me/api-keys' && req.method === 'POST') {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c: string) => (body += c));
      req.on('end', () => {
        const input = JSON.parse(body) as { name: string; workspaceId?: string };
        const apiKey = `kn_pinned_${state.createdKeys.length + 1}_${Math.random().toString(16).slice(2, 10)}`;
        const entry = { apiKey, prefix: apiKey.slice(0, 11), scope: 'write', workspaceId: input.workspaceId ?? null };
        state.keys.push(entry);
        state.createdKeys.push({ name: input.name, ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}), apiKey });
        json(201, { key: { id: 'new-key', name: input.name, prefix: entry.prefix, scope: 'write', workspaceId: entry.workspaceId, projectIds: null, toolsets: null, oauth: false, install: false, expiresAt: null, lastUsedAt: null, createdAt: '2026-01-01T00:00:00.000Z' }, apiKey });
      });
      return;
    }
    if (path === '/v1/workspaces') {
      return json(200, {
        workspaces: [
          { workspaceId: state.workspaceId, slug: 'oms', name: 'RTech OMS', createdAt: '2026-01-01T00:00:00.000Z', memberCount: 2, myRole: 'admin' },
          ...(ids?.multi ? [{ workspaceId: 'second', slug: 'vpn', name: 'VPN' }] : []),
        ],
      });
    }
    if (path === '/v1/search') return json(200, { results: [] });
    if (path === '/v1/projects') {
      if (ids?.multi && request.searchParams.get('workspaceId') === 'second') {
        return json(200, { projects: [{ projectId: 'research', slug: 'research', name: 'Ресерч' }] });
      }
      return json(200, {
        projects: [
          {
            projectId: state.projectId,
            workspaceId: state.workspaceId,
            name: 'Orders',
            slug: 'orders',
            description: null,
            avatarUrl: null,
            avatarEmoji: null,
            avatarColor: null,
            documentCount: 3,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        nextCursor: null,
      });
    }
    const current = state.keys.find((k) => bearer === k.apiKey);
    if (path === '/v1/mcp/connection') {
      if (!current) return json(401, { message: 'Unrecognized key' });
      const access = current.workspaceId ? current.access ?? current.scope : null;
      const mcpOnly = !!current.toolsets;
      return json(200, {
        url: `${url}/v1/mcp`,
        serverName: 'knowledge',
        authMode: 'api-key',
        oauth: true,
        version: state.serverVersion,
        memory: {
          workspaceId: current.workspaceId, scope: current.scope, mcpOnly, access,
          reason: access ? null : 'workspace-required', auto: !!access && access !== 'read' && !mcpOnly,
        },
        tools: [
          { name: 'knowledge_whoami', description: 'Who am I', toolset: 'core', readOnly: true },
          { name: 'knowledge_search', description: 'Search', toolset: 'core', readOnly: true },
          ...(!current.toolsets || current.toolsets.includes('agents')
            ? ['knowledge_list_skills', 'knowledge_load_skill', 'knowledge_read_skill_file'].map(name => ({ name, toolset: 'agents', readOnly: true })) : []),
          ...(access && access !== 'read' ? [{ name: 'knowledge_retain_memory', description: 'Retain', toolset: 'memory', readOnly: false }] : []),
          ...(access ? [{ name: 'knowledge_recall_memory', description: 'Recall', toolset: 'memory', readOnly: true }] : []),
        ],
        notOffered: [],
        skill: { stamp: state.stamp, kitVersion: state.kitVersion },
      });
    }
    if (path === '/v1/mcp/skills') {
      const dir = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('dir') === 'claude' ? '~/.claude/skills' : '~/.agents/skills';
      const files = [
        {
          path: 'knowledge-core/SKILL.md',
          content: `---\nname: knowledge-core\n---\n\n# Core\n\n<!-- knowledge-skill-stack v1 stamp ${state.stamp}: generated by ${url}/skills. -->\n`,
          toolset: 'core',
        },
        {
          path: 'knowledge-search/SKILL.md',
          content: `---\nname: knowledge-search\n---\n\n# Search\n\n<!-- knowledge-skill-stack v1 stamp ${state.stamp}: generated by ${url}/skills. -->\n`,
          toolset: 'search',
        },
      ];
      state.renderSkills?.(files);
      return json(200, { version: 1, dir, files });
    }
    if (path === '/v1/mcp/skill') {
      res.writeHead(200, { 'content-type': 'text/markdown' });
      res.end(`---\nname: knowledge-platform\n---\n\n# Knowledge platform\n\nThis skill was generated with stamp \`${state.stamp}\`.\n`);
      return;
    }
    if (path === '/v1/mcp/capture-kit') {
      const client = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('client');
      return json(200, { ...kitOf(client ?? '', state.kitVersion), version: state.kitVersion });
    }
    if (path === '/v1/memory/session' && req.method === 'GET') {
      if (!current) return json(401, { message: 'Unrecognized key' });
      const query = new URL(req.url!, url).searchParams;
      const projectId = query.get('projectId') ?? state.repositories.get(query.get('repo') ?? '') ?? null;
      if (projectId && current.projectIds?.length && !current.projectIds.includes(projectId)) {
        return json(403, { message: 'Project is forbidden' });
      }
      const id = projectId && state.sessionProjects.get(projectId);
      const project = projectId && id !== undefined ? { id, bankId: 'project:' + projectId, projectId } : null;
      const agent = query.get('agentKey') ?? 'external';
      const personal = { id: rowId, bankId: 'agent:' + agent + ':user:alice', projectId: null };
      return json(200, { workspaceId: state.workspaceId, personal, project });
    }
    if (path === '/v1/memory/banks' && req.method === 'GET') {
      return json(200, { banks: state.banks });
    }
    const memoryRoute = /^\/v1\/memory\/banks\/([^/]+)\/(retain|recall)$/.exec(path);
    if ((memoryRoute || path === '/v1/memory/session/retain') && req.method === 'POST') {
      const row = memoryRoute?.[1];
      const named = state.banks.find(b => b.id === row);
      if (row && !named) return json(400, { message: 'expected bank row UUID' });
      const action = memoryRoute?.[2] ?? 'retain';
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c: string) => (body += c));
      req.on('end', () => {
        const input = body ? (JSON.parse(body) as Record<string, unknown>) : {};
        let bankId = 'agent:external:user:alice';
        if (input.shareWithProject) bankId = 'project:' + String(input.projectId);
        else if (named && row !== rowId) bankId = named.bankId;
        if (action === 'retain') {
          state.lastRetain = input;
          const items = (input.items as Record<string, unknown>[]) ?? [];
          for (const item of items) {
            state.memories.push({
              bankId,
              content: String(item.content ?? ''),
              ...(typeof item.documentId === 'string' ? { documentId: item.documentId } : {}),
              ...(typeof item.updateMode === 'string' ? { updateMode: item.updateMode } : {}),
              ...(Array.isArray(item.tags) ? { tags: item.tags as string[] } : {}),
              ...(typeof item.context === 'string' ? { context: item.context } : {}),
            });
          }
          json(200, { bankId, itemsCount: items.length, async: Boolean(input.async), operationId: null });
          return;
        }
        state.recalls.push({ bankId, query: String(input.query ?? '') });
        json(200, {
          results: state.memories
            .filter((m) => m.bankId === bankId)
            .map((m, i) => ({
              id: `mem-${i}`,
              text: m.content,
              type: 'world',
              context: m.context ?? null,
              occurredStart: null,
              occurredEnd: null,
              mentionedAt: null,
              documentId: m.documentId ?? `mem-${i}`,
              metadata: {},
              tags: m.tags ?? [],
              sourceFactIds: [],
            })),
        });
      });
      return;
    }
    return json(404, { message: `no route ${path}` });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  url = 'http://127.0.0.1:' + port + prefix;
  return {
    url,
    state,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function kitOf(client: string, version: number) {
  const skillBody = 'Use the knowledge-capture skill.';
  if (client === 'claude-code') {
    return {
      client,
      files: [
        { path: '.claude/skills/knowledge-capture/SKILL.md', content: `---\nname: knowledge-capture\n---\n\n${skillBody}\n`, mode: 'write', executable: false },
        { path: '.claude/hooks/knowledge-capture.sh', content: `#!/bin/sh\n# Knowledge capture kit v${version} for Claude Code: generated by fixture.\n# Usage: knowledge-capture.sh edited\n`, mode: 'write', executable: true },
        {
          path: '.claude/settings.json',
          content: `${JSON.stringify({ hooks: { PostToolUse: [{ matcher: 'Edit|Write', hooks: [{ type: 'command', command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/knowledge-capture.sh edited', timeout: 5 }] }] } }, null, 2)}\n`,
          mode: 'merge',
          executable: false,
        },
      ],
    };
  }
  if (client === 'codex') {
    return {
      client,
      files: [
        { path: '.agents/skills/knowledge-capture/SKILL.md', content: `---\nname: knowledge-capture\n---\n\n${skillBody}\n`, mode: 'write', executable: false },
        { path: '.codex/hooks/knowledge-capture.sh', content: `#!/bin/sh\n# Knowledge capture kit v${version} for Codex: generated by fixture.\n# Usage: knowledge-capture.sh edited\n`, mode: 'write', executable: true },
        {
          path: '.codex/hooks.json',
          content: `${JSON.stringify({ hooks: { PostToolUse: [{ matcher: 'Edit|Write', hooks: [{ type: 'command', command: '"$(git rev-parse --show-toplevel)/.codex/hooks/knowledge-capture.sh edited"', timeout: 5 }] }] } }, null, 2)}\n`,
          mode: 'merge',
          executable: false,
        },
      ],
    };
  }
  return {
    client: 'cursor',
    files: [
      { path: '.cursor/rules/knowledge-capture.mdc', content: `---\ndescription: knowledge-capture\n---\n\n${skillBody}\n`, mode: 'write', executable: false },
      { path: '.cursor/hooks/knowledge-capture.sh', content: `#!/bin/sh\n# Knowledge capture kit v${version} for Cursor: generated by fixture.\n# Usage: knowledge-capture.sh edited\n`, mode: 'write', executable: true },
      {
        path: '.cursor/hooks.json',
        content: `${JSON.stringify({ version: 1, hooks: { afterFileEdit: [{ command: '.cursor/hooks/knowledge-capture.sh edited' }] } }, null, 2)}\n`,
        mode: 'merge',
        executable: false,
      },
    ],
  };
}
