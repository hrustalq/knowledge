import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Repository scopes (#1676, feature 91 phase 2.1): the schema, the preview and
 * the CRUD routes.
 *
 * The provider is a mocked `fetch` and a mocked Prisma, exactly as
 * `connections-namespaces.spec.ts` fakes phase 1: a GitLab group of three
 * projects, a namespace of 501 repositories, a GitHub org whose repositories
 * carry archived and fork, and a GitHub App installation that must read the
 * same flags. What the cases prove, in the issue's own words: create stores
 * every field with the settings defaults; preview applies the four filters,
 * pages one page at a time and writes nothing; over the cap the preview says so
 * and create inserts no row; a failed listing carries its error and refuses
 * create; a duplicate is a 409 naming the existing id while the same namespace
 * in another project is accepted; a GitLab connection refuses an `org` scope
 * and a GitHub one refuses `group`; delete nulls `scope_id`, clears
 * `scope_paused` and leaves `enabled` alone; a cross-workspace id is a 403; and
 * `ConnectorSummary` carries the three new fields.
 */
vi.mock('../src/common/safe-fetch.js', () => ({ safeFetch: vi.fn() }));
vi.mock('../src/i18n/t.js', () => ({ t: (key: string, args?: object) => `${key} ${JSON.stringify(args ?? {})}` }));

const { safeFetch } = await import('../src/common/safe-fetch.js');
const { AccessService } = await import('../src/auth/access.service.js');
const { AclGuard } = await import('../src/auth/acl.guard.js');
const { ConnectorScopesController } = await import('../src/connectors/connector-scopes.controller.js');
const { ConnectorScopesService } = await import('../src/connectors/connector-scopes.service.js');
const { ConnectionsService } = await import('../src/connectors/connections.service.js');
const { ConnectorsService } = await import('../src/connectors/connectors.service.js');
const mockFetch = vi.mocked(safeFetch);

const WS = '11111111-1111-4111-8111-111111111111';
const WS_B = '22222222-2222-4222-8222-222222222222';
const CONN = '44444444-4444-4444-8444-444444444444';
const CONN_G = '45454545-4545-4545-8545-454545454545';
const CONN_APP = '46464646-4646-4646-8646-464646464646';
const CONN_B = '55555555-5555-4555-8555-555555555555';
const PROJECT = '66666666-6666-4666-8666-666666666666';
const PROJECT_2 = '67676767-6767-4676-8676-676767676767';
const PROJECT_B = '77777777-7777-4777-8777-777777777777';
const SCOPE_B = '88888888-8888-4888-8888-888888888888';
const CONNECTOR = '99999999-9999-4999-8999-999999999999';
const GITLAB = 'https://gitlab.com';

interface Answer {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}
type Route = (url: URL) => Answer | undefined;

/** A GitLab project payload; `archived` is what the namespace listing maps. */
const project = (path: string, extra: Record<string, unknown> = {}) => ({
  path_with_namespace: path,
  namespace: { full_path: path.split('/').slice(0, -1).join('/') },
  visibility: 'private',
  default_branch: 'main',
  last_activity_at: '2026-01-01T00:00:00.000Z',
  web_url: `${GITLAB}/${path}`,
  archived: false,
  ...extra,
});

/** A GitHub repository payload, with the two flags the scope filters read. */
const repo = (fullName: string, extra: Record<string, unknown> = {}) => ({
  full_name: fullName,
  name: fullName.split('/')[1],
  owner: { login: fullName.split('/')[0], type: 'Organization' },
  private: true,
  description: null,
  default_branch: 'main',
  html_url: `https://github.com/${fullName}`,
  pushed_at: '2026-01-01T00:00:00.000Z',
  archived: false,
  fork: false,
  ...extra,
});

/** One page of a GitLab group listing: `count` projects named `page-<p>-<i>`. */
function gitlabPage(namespace: string, page: number, count: number): Answer {
  return {
    body: Array.from({ length: count }, (_, i) => project(`${namespace}/repo-${page}-${i}`)),
    headers: { 'x-next-page': count >= 100 ? String(page + 1) : '', 'x-total-pages': '' },
  };
}

const connection = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  workspaceId: WS,
  provider: 'gitlab',
  method: 'token',
  site: GITLAB,
  externalRef: null,
  credentialId: null,
  accountId: '1',
  accountLabel: 'ann',
  accountAvatarUrl: null,
  createdBy: null,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  ...over,
});

const scopeRow = (over: Record<string, unknown> = {}) => ({
  id: '00000000-0000-4000-8000-000000000001',
  workspaceId: WS,
  connectionId: CONN,
  kind: 'codebase',
  projectId: PROJECT,
  parentId: null,
  category: 'other',
  provider: 'gitlab',
  scopeType: 'group',
  externalId: 'acme',
  recursive: true,
  include: [],
  exclude: [],
  includeArchived: false,
  includeForks: true,
  pipeline: null,
  settings: { syncMode: 'auto', conflict: 'manual', syncIntervalMinutes: null, aclMode: 'off', subdir: null },
  enabled: true,
  syncIntervalMinutes: null,
  lockedAt: null,
  lastReconciledAt: null,
  createdBy: null,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  ...over,
});

const connectorRow = (over: Record<string, unknown> = {}) => ({
  id: `00000000-0000-4000-8000-${String(Math.floor(Math.random() * 1e12)).padStart(12, '0')}`,
  workspaceId: WS,
  kind: 'codebase',
  name: 'acme/site · Product',
  enabled: true,
  config: { repoUrl: 'https://github.com/acme/site' },
  projectId: PROJECT,
  parentId: null,
  category: 'other',
  direction: 'pull',
  conflict: 'manual',
  pushOnPublish: false,
  syncMode: 'auto',
  preserveHierarchy: false,
  syncIntervalMinutes: null,
  webhookSecret: null,
  lastRunId: null,
  lastSyncedAt: null,
  changeCursor: null,
  taskCursor: null,
  aclMode: 'off',
  aclSyncIntervalMinutes: null,
  aclAudienceGroupId: null,
  aclSyncedAt: null,
  locale: 'en',
  connectionId: CONN,
  ownerDocumentId: null,
  scopeId: null,
  scopePaused: false,
  pipelineSource: 'connector',
  pipelineInherited: true,
  createdBy: null,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  ...over,
});

interface Seed {
  connections?: Array<Record<string, unknown>>;
  projects?: Array<Record<string, unknown>>;
  scopes?: Array<Record<string, unknown>>;
  connectors?: Array<Record<string, unknown>>;
  browse?: Record<string, unknown>;
}

/**
 * A Prisma fake that applies every predicate the code asks of it — the compound
 * scope key, the connection filter, the three grouped counts, the child sweep —
 * so a negative case fails when the production line drops its `where`, not when
 * the fixture happens to be empty.
 */
function fakePrisma(seed: Seed = {}) {
  const connections = [...(seed.connections ?? [])];
  const projects = [...(seed.projects ?? [])];
  const scopes = [...(seed.scopes ?? [])];
  const connectors = [...(seed.connectors ?? [])];
  let seq = 0;

  const pick = (row: Record<string, unknown>, select?: Record<string, boolean>) => {
    if (!select) return { ...row };
    return Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]]));
  };

  const prisma = {
    connection: {
      findUnique: vi.fn(async ({ where, select }: { where: { id: string }; select?: Record<string, boolean> }) => {
        const row = connections.find((c) => c.id === where.id);
        return row ? pick(row, select) : null;
      }),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => {
        const at = connections.findIndex((c) => c.id === where.id);
        return connections.splice(at, 1)[0];
      }),
    },
    project: {
      findFirst: vi.fn(async ({ where }: { where: { id: string; workspaceId?: string } }) => {
        const row = projects.find((p) => p.id === where.id && (!where.workspaceId || p.workspaceId === where.workspaceId));
        if (!row) return null;
        return { id: row.id };
      }),
    },
    codeRepository: { findMany: vi.fn(async () => []) },
    connectorScope: {
      findUnique: vi.fn(async ({ where, select }: { where: Record<string, never> & { id?: string }; select?: Record<string, boolean> }) => {
        const key = (where as unknown as { connectionId_kind_scopeType_externalId_projectId?: Record<string, string> })
          .connectionId_kind_scopeType_externalId_projectId;
        const row = where.id
          ? scopes.find((s) => s.id === where.id)
          : scopes.find(
              (s) =>
                key &&
                s.connectionId === key.connectionId &&
                s.kind === key.kind &&
                s.scopeType === key.scopeType &&
                s.externalId === key.externalId &&
                s.projectId === key.projectId,
            );
        return row ? pick(row, select) : null;
      }),
      findMany: vi.fn(async ({ where, orderBy }: { where?: { connectionId?: string }; orderBy?: { createdAt?: string } } = {}) => {
        const rows = scopes.filter((s) => !where?.connectionId || s.connectionId === where.connectionId);
        if (orderBy?.createdAt === 'desc') rows.sort((a, b) => (b.createdAt as Date).getTime() - (a.createdAt as Date).getTime());
        return rows.map((s) => ({ ...s }));
      }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const now = new Date(Date.UTC(2026, 0, 1) + (seq += 1) * 1000);
        const row = { id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`, pipeline: null, lockedAt: null, lastReconciledAt: null, createdAt: now, updatedAt: now, ...data };
        scopes.push(row);
        return { ...row };
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = scopes.find((s) => s.id === where.id)!;
        // Prisma.DbNull is SQL NULL; the fake stores the value a reader sees.
        const stored = data.pipeline === Prisma.DbNull ? { ...data, pipeline: null } : data;
        Object.assign(row, stored, { updatedAt: new Date() });
        return { ...row };
      }),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => {
        const at = scopes.findIndex((s) => s.id === where.id);
        if (at < 0) throw new Error(`no scope ${where.id}`);
        return scopes.splice(at, 1)[0];
      }),
    },
    connector: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = connectors.find((c) => c.id === where.id);
        if (!row) return null;
        return { ...row };
      }),
      findMany: vi.fn(
        async ({ where, select }: { where?: { connectionId?: string; scopeId?: string | null }; select?: Record<string, boolean> } = {}) =>
          connectors
            .filter((c) => !where?.connectionId || c.connectionId === where.connectionId)
            .filter((c) => where?.scopeId === undefined || c.scopeId === where.scopeId)
            .map((c) => pick(c, select)),
      ),
      updateMany: vi.fn(
        async ({ where, data }: { where: { scopeId: string; pipelineInherited?: boolean }; data: Record<string, unknown> }) => {
          let count = 0;
          for (const c of connectors) {
            if (c.scopeId !== where.scopeId) continue;
            if (where.pipelineInherited !== undefined && c.pipelineInherited !== where.pipelineInherited) continue;
            Object.assign(c, data.pipeline === Prisma.DbNull ? { ...data, pipeline: null } : data);
            count += 1;
          }
          return { count };
        },
      ),
      count: vi.fn(async ({ where }: { where: { scopeId: string; pipelineInherited?: boolean } }) =>
        connectors.filter(
          (c) =>
            c.scopeId === where.scopeId &&
            (where.pipelineInherited === undefined || c.pipelineInherited === where.pipelineInherited),
        ).length,
      ),
      groupBy: vi.fn(async ({ where }: { where: { scopeId: { in: string[] }; scopePaused?: boolean; lastSyncedAt?: null } }) => {
        const wanted = new Set<string>(where.scopeId.in);
        const counts = new Map<string, number>();
        for (const c of connectors) {
          const scopeId = typeof c.scopeId === 'string' ? c.scopeId : null;
          if (!scopeId || !wanted.has(scopeId)) continue;
          if (where.scopePaused === true && c.scopePaused !== true) continue;
          if (where.lastSyncedAt === null && c.lastSyncedAt !== null) continue;
          counts.set(scopeId, (counts.get(scopeId) ?? 0) + 1);
        }
        return [...counts].map(([scopeId, n]) => ({ scopeId, _count: { _all: n } }));
      }),
    },
    connectorLink: { count: vi.fn(async () => 0) },
    connectorRun: { findFirst: vi.fn(async () => null) },
    $transaction: vi.fn(async (ops: Array<Promise<unknown>>) => Promise.all(ops)),
  };
  return { prisma, scopes, connectors, connections };
}

function harness(seed: Seed = {}, route: Route = () => undefined) {
  const { prisma, scopes, connectors } = fakePrisma(seed);
  const asked: string[] = [];
  mockFetch.mockImplementation(async (input: unknown) => {
    const url = new URL(String(input));
    asked.push(url.toString());
    const answer = route(url);
    if (!answer) throw new Error(`unexpected request: ${url}`);
    return new Response(JSON.stringify(answer.body ?? null), {
      status: answer.status ?? 200,
      headers: { 'content-type': 'application/json', ...(answer.headers ?? {}) },
    });
  });
  const config = { get: (k: string) => (k === 'SETTINGS_ENCRYPTION_KEY' ? randomBytes(32).toString('base64') : false) };
  const connections = new ConnectionsService(
    prisma as never,
    config as never,
    {} as never,
    { configured: false } as never,
    { configured: false } as never,
    seed.browse as never,
    {} as never,
  );
  const scopesService = new ConnectorScopesService(prisma as never, connections);
  return { prisma, connections, scopes: scopesService, rows: scopes, children: connectors, asked };
}

const world = (over: Seed = {}): Seed => ({
  connections: [connection(CONN), connection(CONN_G, { provider: 'github', site: null }), connection(CONN_B, { workspaceId: WS_B })],
  projects: [
    { id: PROJECT, workspaceId: WS, name: 'Product' },
    { id: PROJECT_2, workspaceId: WS, name: 'Platform' },
    { id: PROJECT_B, workspaceId: WS_B, name: 'Other' },
  ],
  scopes: [],
  connectors: [],
  ...over,
});

/** The standard namespace: one group, three projects, no next page. */
const acme: Route = (url) =>
  url.pathname === '/api/v4/groups/acme/projects'
    ? { body: [project('acme/site'), project('acme/platform/core'), project('acme/platform/api')], headers: { 'x-next-page': '', 'x-total-pages': '1' } }
    : undefined;

beforeEach(() => {
  mockFetch.mockReset();
});

describe('create and list (#1676)', () => {
  it('stores every field with the settings defaults, and lists it with connectorCount: 0', async () => {
    const { scopes } = harness(world(), acme);

    const created = await scopes.create(
      CONN,
      {
        kind: 'codebase',
        scopeType: 'group',
        externalId: 'acme',
        recursive: false,
        include: ['acme/**'],
        exclude: ['**/archive/**'],
        includeArchived: false,
        includeForks: false,
        projectId: PROJECT,
        parentId: null,
        category: 'reference',
        enabled: false,
        syncIntervalMinutes: 60,
      },
      'u-1',
    );

    expect(created).toMatchObject({
      workspaceId: WS,
      connectionId: CONN,
      kind: 'codebase',
      projectId: PROJECT,
      parentId: null,
      category: 'reference',
      provider: 'gitlab',
      scopeType: 'group',
      externalId: 'acme',
      recursive: false,
      include: ['acme/**'],
      exclude: ['**/archive/**'],
      includeArchived: false,
      includeForks: false,
      pipeline: null,
      enabled: false,
      syncIntervalMinutes: 60,
      createdBy: 'u-1',
      lockedAt: null,
      lastReconciledAt: null,
      connectorCount: 0,
      pausedCount: 0,
      neverSyncedCount: 0,
    });
    // Absent settings are stored as the documented defaults, not left out.
    expect(created.settings).toEqual({ syncMode: 'auto', conflict: 'manual', syncIntervalMinutes: null, aclMode: 'off', subdir: null, pipelineSource: 'connector' });

    const listed = await scopes.list(CONN);
    expect(listed).toMatchObject({ workspaceId: WS, connectionId: CONN });
    expect(listed.scopes.map((s) => [s.id, s.externalId, s.connectorCount])).toEqual([[created.id, 'acme', 0]]);
  });

  it('merges a supplied settings object over the defaults', async () => {
    const { scopes } = harness(world(), acme);
    const created = await scopes.create(
      CONN,
      {
        kind: 'codebase',
        scopeType: 'group',
        externalId: 'acme',
        projectId: PROJECT,
        settings: { syncMode: 'review', subdir: 'docs/{repo}', syncIntervalMinutes: 120 },
      },
      null,
    );
    expect(created.settings).toEqual({ syncMode: 'review', conflict: 'manual', syncIntervalMinutes: 120, aclMode: 'off', subdir: 'docs/{repo}', pipelineSource: 'connector' });
    expect(created.createdBy).toBeNull();
  });

  it('counts children in grouped queries: every child, the paused ones, the never-synced ones', async () => {
    const { scopes, prisma } = harness(
      world({
        scopes: [scopeRow({ id: SCOPE_B, externalId: 'acme' })],
        connectors: [
          connectorRow({ id: CONNECTOR, scopeId: SCOPE_B, scopePaused: true, lastSyncedAt: null }),
          connectorRow({ scopeId: SCOPE_B, scopePaused: false, lastSyncedAt: new Date('2026-02-01T00:00:00.000Z') }),
          connectorRow({ scopeId: SCOPE_B, scopePaused: false, lastSyncedAt: null }),
          connectorRow({ scopeId: null }),
        ],
      }),
      acme,
    );

    const listed = await scopes.list(CONN);
    expect(listed.scopes[0]).toMatchObject({ connectorCount: 3, pausedCount: 1, neverSyncedCount: 2 });
    // One grouped read per count — never one read per scope row.
    expect(prisma.connector.groupBy).toHaveBeenCalledTimes(3);
  });

  it('lists only the connection it was asked about', async () => {
    const { scopes } = harness(
      world({
        scopes: [scopeRow({ id: SCOPE_B, connectionId: CONN }), scopeRow({ id: '00000000-0000-4000-8000-000000000002', connectionId: CONN_B, workspaceId: WS_B })],
      }),
      acme,
    );
    const listed = await scopes.list(CONN);
    expect(listed.scopes.map((s) => s.id)).toEqual([SCOPE_B]);
  });
});

describe('preview (#1676)', () => {
  it('lists the namespace and applies include as a whitelist and exclude as a removal', async () => {
    const { scopes } = harness(world(), acme);

    const all = await scopes.preview(CONN, { kind: 'codebase', scopeType: 'group', externalId: 'acme' }, 'u-1');
    expect(all).toMatchObject({ listable: true, total: 3, matched: 3, overCap: false, error: null });
    expect(all.resources.map((r) => r.id)).toEqual(['acme/site', 'acme/platform/core', 'acme/platform/api']);

    const onlyPlatform = await scopes.preview(
      CONN,
      { kind: 'codebase', scopeType: 'group', externalId: 'acme', include: ['acme/platform/**'] },
      'u-1',
    );
    expect(onlyPlatform.resources.map((r) => r.id)).toEqual(['acme/platform/core', 'acme/platform/api']);
    expect(onlyPlatform).toMatchObject({ total: 3, matched: 2 });

    // The bare-filename form matches at any depth: `**/core` is what removes
    // the subgroup's project, and a full path is what keeps one.
    const oneLevel = await scopes.preview(CONN, { kind: 'codebase', scopeType: 'group', externalId: 'acme', include: ['acme/site'] }, 'u-1');
    expect(oneLevel.resources.map((r) => r.id)).toEqual(['acme/site']);

    // Exclude always removes, whitelist or not.
    const withoutCore = await scopes.preview(
      CONN,
      { kind: 'codebase', scopeType: 'group', externalId: 'acme', exclude: ['**/core'] },
      'u-1',
    );
    expect(withoutCore.resources.map((r) => r.id)).toEqual(['acme/site', 'acme/platform/api']);

    const nothing = await scopes.preview(
      CONN,
      { kind: 'codebase', scopeType: 'group', externalId: 'acme', include: ['acme/platform/**'], exclude: ['acme/platform/**'] },
      'u-1',
    );
    expect(nothing).toMatchObject({ total: 3, matched: 0 });
    expect(nothing.resources).toEqual([]);
  });

  it('reads one page at a time, all 250 repositories through three requests', async () => {
    const { scopes, asked } = harness(world(), (url) => {
      if (url.pathname !== '/api/v4/groups/many/projects') return undefined;
      const page = Number(url.searchParams.get('page'));
      return page < 3 ? gitlabPage('many', page, 100) : gitlabPage('many', page, 50);
    });

    const res = await scopes.preview(CONN, { kind: 'codebase', scopeType: 'group', externalId: 'many' }, 'u-1');
    expect(res).toMatchObject({ total: 250, matched: 250, overCap: false });
    expect(res.resources).toHaveLength(250);
    expect(asked.map((u) => new URL(u).searchParams.get('page'))).toEqual(['1', '2', '3']);
    expect(asked.every((u) => new URL(u).searchParams.get('per_page') === '100')).toBe(true);
  });

  it('writes no scope and no connector', async () => {
    const { scopes, prisma, rows, children } = harness(world(), acme);
    const before = { scopes: rows.length, connectors: children.length };

    await scopes.preview(CONN, { kind: 'codebase', scopeType: 'group', externalId: 'acme', include: ['acme/**'] }, 'u-1');

    expect(prisma.connectorScope.create).not.toHaveBeenCalled();
    expect({ scopes: rows.length, connectors: children.length }).toEqual(before);
  });

  it('refuses a scope type its provider does not have, and a kind the connection cannot read', async () => {
    const { scopes } = harness(world(), acme);

    await expect(
      scopes.preview(CONN, { kind: 'codebase', scopeType: 'org', externalId: 'acme' }, 'u-1'),
    ).rejects.toThrow(/error\.connectorScope\.typeMismatch/);
    await expect(
      scopes.preview(CONN, { kind: 'codebase', scopeType: 'user', externalId: 'acme' }, 'u-1'),
    ).rejects.toThrow(/error\.connectorScope\.typeMismatch/);
    // GitLab has no org tree at all, so a `group` scope on GitHub is refused too.
    await expect(
      scopes.preview(CONN_G, { kind: 'codebase', scopeType: 'group', externalId: 'acme' }, 'u-1'),
    ).rejects.toThrow(/error\.connectorScope\.typeMismatch/);
    // A Confluence connection has no repository namespace to scope.
    await expect(
      scopes.create(CONN_G, { kind: 'confluence' as never, scopeType: 'org', externalId: 'acme', projectId: PROJECT }, null),
    ).rejects.toThrow(/error\.connector\.connectionMismatch/);
  });
});

describe('the 500-repository refusal (#1676)', () => {
  it('answers overCap with a sentence naming include/exclude, and creates no row', async () => {
    const { scopes, prisma, rows, asked } = harness(world(), (url) => {
      if (url.pathname !== '/api/v4/groups/big/projects') return undefined;
      const page = Number(url.searchParams.get('page'));
      return gitlabPage('big', page, page < 6 ? 100 : 1);
    });

    const res = await scopes.preview(CONN, { kind: 'codebase', scopeType: 'group', externalId: 'big' }, 'u-1');
    expect(res).toMatchObject({ listable: true, overCap: true, total: 501, resources: [] });
    expect(res.error).toContain('error.connectorScope.overCap');
    // The sentence the API answers is the one stored in the en catalogue: it has
    // to name include/exclude, which is the only way out of the refusal.
    const catalogue = JSON.parse(readFileSync(join(import.meta.dirname, '../src/i18n/en/error.json'), 'utf8')) as {
      connectorScope: Record<string, string>;
    };
    expect(catalogue.connectorScope.overCap).toContain('include');
    expect(catalogue.connectorScope.overCap).toContain('exclude');
    expect(catalogue.connectorScope.overCap).toContain('{max}');
    // Six pages, not ten: the read stops on the page that proved the cap.
    expect(asked).toHaveLength(6);

    await expect(
      scopes.create(CONN, { kind: 'codebase', scopeType: 'group', externalId: 'big', projectId: PROJECT }, 'u-1'),
    ).rejects.toThrow(/error\.connectorScope\.overCap/);
    expect(prisma.connectorScope.create).not.toHaveBeenCalled();
    expect(rows).toHaveLength(0);
  });

  it('never truncates a listing under the cap, and allows an empty namespace', async () => {
    const { scopes } = harness(world(), (url) =>
      url.pathname === '/api/v4/groups/empty/projects' ? { body: [], headers: { 'x-next-page': '', 'x-total-pages': '1' } } : undefined,
    );

    const empty = await scopes.preview(CONN, { kind: 'codebase', scopeType: 'group', externalId: 'empty' }, 'u-1');
    expect(empty).toMatchObject({ total: 0, matched: 0, overCap: false, error: null });

    // A group that exists and holds nothing yet is a legitimate scope.
    const created = await scopes.create(CONN, { kind: 'codebase', scopeType: 'group', externalId: 'empty', projectId: PROJECT }, 'u-1');
    expect(created.externalId).toBe('empty');
  });
});

describe('a failed listing (#1676)', () => {
  const refusing: Route = (url) => (url.pathname === '/api/v4/groups/secret/projects' ? { status: 403, body: { message: 'Forbidden' } } : undefined);

  it('carries the upstream refusal in the preview envelope instead of throwing', async () => {
    const { scopes } = harness(world(), refusing);
    const res = await scopes.preview(CONN, { kind: 'codebase', scopeType: 'group', externalId: 'secret' }, 'u-1');
    expect(res.listable).toBe(true);
    expect(res.resources).toEqual([]);
    expect(res.error).toBeTruthy();
  });

  it('refuses create rather than storing a scope it could not list', async () => {
    const { scopes, prisma, rows } = harness(world(), refusing);
    await expect(
      scopes.create(CONN, { kind: 'codebase', scopeType: 'group', externalId: 'secret', projectId: PROJECT }, 'u-1'),
    ).rejects.toThrow(/error\.connectorScope\.listingFailed/);
    expect(prisma.connectorScope.create).not.toHaveBeenCalled();
    expect(rows).toHaveLength(0);
  });
});

describe('GitHub, the App path and the two flags (#1676)', () => {
  const orgRepos = (url: URL): Answer | undefined => {
    if (url.pathname !== '/orgs/acme/repos') return undefined;
    return {
      body: [
        repo('acme/live'),
        repo('acme/legacy', { archived: true }),
        repo('acme/forked', { fork: true }),
        repo('acme/both', { archived: true, fork: true }),
      ],
    };
  };

  it('drops archived repositories by default and keeps forks, on a token connection', async () => {
    const { scopes } = harness(world(), orgRepos);

    const plain = await scopes.preview(CONN_G, { kind: 'codebase', scopeType: 'org', externalId: 'acme' }, 'u-1');
    expect(plain.resources.map((r) => [r.id, r.archived, r.fork])).toEqual([
      ['acme/live', false, false],
      ['acme/forked', false, true],
    ]);

    const archived = await scopes.preview(CONN_G, { kind: 'codebase', scopeType: 'org', externalId: 'acme', includeArchived: true }, 'u-1');
    expect(archived.resources.map((r) => r.id)).toEqual(['acme/live', 'acme/legacy', 'acme/forked', 'acme/both']);

    const noForks = await scopes.preview(CONN_G, { kind: 'codebase', scopeType: 'org', externalId: 'acme', includeForks: false }, 'u-1');
    expect(noForks.resources.map((r) => r.id)).toEqual(['acme/live']);

    // The two switches are independent: archived in, forks out.
    const archivedNoForks = await scopes.preview(
      CONN_G,
      { kind: 'codebase', scopeType: 'org', externalId: 'acme', includeArchived: true, includeForks: false },
      'u-1',
    );
    expect(archivedNoForks.resources.map((r) => r.id)).toEqual(['acme/live', 'acme/legacy']);
  });

  it('carries the same flags on an App connection, so one filter behaves the same for both', async () => {
    const repositories = vi.fn(async () => ({
      ok: true,
      repositories: [
        { fullName: 'acme/live', name: 'live', ownerLogin: 'acme', private: true, description: null, defaultBranch: 'main', htmlUrl: 'https://github.com/acme/live', pushedAt: null, language: null, archived: false, fork: false },
        { fullName: 'acme/legacy', name: 'legacy', ownerLogin: 'acme', private: true, description: null, defaultBranch: 'main', htmlUrl: 'https://github.com/acme/legacy', pushedAt: null, language: null, archived: true, fork: false },
        { fullName: 'acme/forked', name: 'forked', ownerLogin: 'acme', private: true, description: null, defaultBranch: 'main', htmlUrl: 'https://github.com/acme/forked', pushedAt: null, language: null, archived: false, fork: true },
      ],
    }));
    const { scopes } = harness(
      world({ connections: [connection(CONN_APP, { provider: 'github', site: null, method: 'app', externalRef: '42' })], browse: { repositories } }),
      () => undefined,
    );

    const plain = await scopes.preview(CONN_APP, { kind: 'codebase', scopeType: 'org', externalId: 'acme' }, 'u-1');
    expect(plain.resources.map((r) => [r.id, r.archived, r.fork])).toEqual([
      ['acme/live', false, false],
      ['acme/forked', false, true],
    ]);
    const archived = await scopes.preview(CONN_APP, { kind: 'codebase', scopeType: 'org', externalId: 'acme', includeArchived: true }, 'u-1');
    expect(archived.resources.map((r) => r.id)).toEqual(['acme/live', 'acme/legacy', 'acme/forked']);
    // The fork switch reads the installation's flag exactly as it reads a token's.
    const noForks = await scopes.preview(CONN_APP, { kind: 'codebase', scopeType: 'org', externalId: 'acme', includeForks: false }, 'u-1');
    expect(noForks.resources.map((r) => r.id)).toEqual(['acme/live']);
    const archivedNoForks = await scopes.preview(
      CONN_APP,
      { kind: 'codebase', scopeType: 'org', externalId: 'acme', includeArchived: true, includeForks: false },
      'u-1',
    );
    expect(archivedNoForks.resources.map((r) => r.id)).toEqual(['acme/live', 'acme/legacy']);
    // The App listing is read as the person configuring the scope, not as the installation.
    expect(repositories).toHaveBeenCalledWith(WS, 'u-1', '42', '', 1000);
  });
});

describe('duplicates and the project (#1676)', () => {
  it('answers 409 naming the existing scope, and accepts the same namespace in another project', async () => {
    const { scopes, rows } = harness(world(), acme);
    const input = { kind: 'codebase' as const, scopeType: 'group' as const, externalId: 'acme' };

    const first = await scopes.create(CONN, { ...input, projectId: PROJECT }, 'u-1');
    const error = await scopes.create(CONN, { ...input, projectId: PROJECT }, 'u-1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as { getResponse: () => unknown }).getResponse()).toMatchObject({
      statusCode: 409,
      scopeId: first.id,
    });
    expect(((error as { getResponse: () => { message: string } }).getResponse().message)).toContain(first.id);
    expect(rows).toHaveLength(1);

    // The same group into a second project is a second, legitimate scope.
    const second = await scopes.create(CONN, { ...input, projectId: PROJECT_2 }, 'u-1');
    expect(second.projectId).toBe(PROJECT_2);
    expect(rows).toHaveLength(2);
  });

  it('refuses a project that is not in the connection’s workspace', async () => {
    const { scopes, rows } = harness(world(), acme);
    await expect(
      scopes.create(CONN, { kind: 'codebase', scopeType: 'group', externalId: 'acme', projectId: PROJECT_B }, 'u-1'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(rows).toHaveLength(0);
  });
});

describe('update and delete (#1676)', () => {
  it('updates the filters and the settings without touching the namespace or the project', async () => {
    const { scopes } = harness(world({ scopes: [scopeRow({ id: SCOPE_B })] }), acme);

    const updated = await scopes.update(SCOPE_B, {
      include: ['acme/**'],
      includeArchived: true,
      recursive: false,
      enabled: false,
      syncIntervalMinutes: 30,
      settings: { aclMode: 'mirror' },
    });

    expect(updated).toMatchObject({
      id: SCOPE_B,
      externalId: 'acme',
      projectId: PROJECT,
      include: ['acme/**'],
      includeArchived: true,
      recursive: false,
      enabled: false,
      syncIntervalMinutes: 30,
    });
    expect(updated.settings).toEqual({ syncMode: 'auto', conflict: 'manual', syncIntervalMinutes: null, aclMode: 'mirror', subdir: null, pipelineSource: 'connector' });
  });

  it('deletes the scope, nulls scope_id, clears scope_paused and leaves enabled alone', async () => {
    const { scopes, children, rows } = harness(
      world({
        scopes: [scopeRow({ id: SCOPE_B })],
        connectors: [
          connectorRow({ id: CONNECTOR, scopeId: SCOPE_B, scopePaused: true, enabled: false }),
          connectorRow({ id: '00000000-0000-4000-8000-000000000011', scopeId: SCOPE_B, scopePaused: false, enabled: true }),
          connectorRow({ id: '00000000-0000-4000-8000-000000000012', scopeId: null, enabled: false }),
        ],
      }),
      acme,
    );

    await scopes.remove(SCOPE_B);

    expect(rows).toHaveLength(0);
    // The connectors stay; only provenance and the pause flag move.
    expect(children).toHaveLength(3);
    expect(children.slice(0, 2).map((c) => [c.id, c.scopeId, c.scopePaused, c.enabled])).toEqual([
      [CONNECTOR, null, false, false],
      ['00000000-0000-4000-8000-000000000011', null, false, true],
    ]);
    // A connector the scope had paused stays disabled: a person enables it.
    expect(children.find((c) => c.id === CONNECTOR)?.enabled).toBe(false);
  });
});

describe('workspace scoping (#1676)', () => {
  /** The guard, with the real row-source resolution and the membership check stubbed to its answer. */
  function guardOver(seed: Seed) {
    const { prisma } = fakePrisma(seed);
    const access = new AccessService(prisma as never, {} as never, {} as never);
    const requireRole = vi.fn(async (_principal: unknown, workspaceId: string, _role: string) => {
      if (workspaceId !== WS) throw new ForbiddenException('not a member of that workspace');
    });
    const guard = new AclGuard(
      new Reflector(),
      { workspaceOf: access.workspaceOf.bind(access), requireRole } as never,
      {} as never,
      {} as never,
      { run: async () => undefined } as never,
    );
    return { guard, requireRole };
  }

  const principal = { mode: 'session', userId: 'u-1', isAdmin: false } as never;
  const ctx = (handler: object, params: Record<string, string>) =>
    ({
      getHandler: () => handler,
      getClass: () => ConnectorScopesController,
      switchToHttp: () => ({ getRequest: () => ({ principal, method: 'GET', params, query: {}, body: {} }) }),
    }) as never;

  it('answers a scope from another workspace with a 403, resolved from its own row', async () => {
    const { guard } = guardOver({
      connections: [connection(CONN), connection(CONN_B, { workspaceId: WS_B })],
      scopes: [scopeRow({ id: SCOPE_B, workspaceId: WS_B, connectionId: CONN_B })],
    });

    await expect(guard.canActivate(ctx(ConnectorScopesController.prototype.get, { id: SCOPE_B }))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(guard.canActivate(ctx(ConnectorScopesController.prototype.update, { id: SCOPE_B }))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(guard.canActivate(ctx(ConnectorScopesController.prototype.remove, { id: SCOPE_B }))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('answers a connection from another workspace with a 403 on every scope route', async () => {
    const { guard } = guardOver({
      connections: [connection(CONN), connection(CONN_B, { workspaceId: WS_B })],
    });

    await expect(guard.canActivate(ctx(ConnectorScopesController.prototype.list, { id: CONN_B }))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(guard.canActivate(ctx(ConnectorScopesController.prototype.preview, { id: CONN_B }))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(guard.canActivate(ctx(ConnectorScopesController.prototype.create, { id: CONN_B }))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('passes the same routes for a workspace the caller belongs to', async () => {
    const { guard, requireRole } = guardOver({ connections: [connection(CONN)], scopes: [scopeRow({ id: SCOPE_B })] });
    await expect(guard.canActivate(ctx(ConnectorScopesController.prototype.list, { id: CONN }))).resolves.toBe(true);
    await expect(guard.canActivate(ctx(ConnectorScopesController.prototype.get, { id: SCOPE_B }))).resolves.toBe(true);
    expect(requireRole.mock.calls.map((call) => [call[2], call[1]])).toEqual([
      ['admin', WS],
      ['admin', WS],
    ]);
  });
});

describe('the connection delete (#1676)', () => {
  it('is refused while a scope reads through the connection, with its own key', async () => {
    const { connections, prisma } = harness(
      world({ connections: [connection(CONN)], scopes: [scopeRow({ id: SCOPE_B, externalId: 'acme/platform' })] }),
    );

    const error = await connections.remove(CONN).catch((e: unknown) => e);
    expect((error as { getResponse: () => unknown }).getResponse()).toMatchObject({
      statusCode: 409,
      connectors: [],
      scopes: ['acme/platform'],
    });
    expect(((error as { getResponse: () => { message: string } }).getResponse().message)).toContain('error.connection.scopeInUse');
    expect(prisma.connection.delete).not.toHaveBeenCalled();
  });

  it('keeps a connection while a code-only link depends on it', async () => {
    const { connections, prisma } = harness(world({ connections: [connection(CONN)] }));
    prisma.codeRepository.findMany.mockResolvedValueOnce([{ repoUrl: 'https://github.com/org/repo' }] as never);
    await expect(connections.remove(CONN)).rejects.toMatchObject({ response: { statusCode: 409, connectors: ['https://github.com/org/repo'] } });
    expect(prisma.connection.delete).not.toHaveBeenCalled();
  });

  it('still names the connectors when only connectors use it', async () => {
    const { connections } = harness(world({ connections: [connection(CONN)], connectors: [connectorRow({ name: 'acme/site · Product' })] }));
    const error = await connections.remove(CONN).catch((e: unknown) => e);
    expect((error as { getResponse: () => unknown }).getResponse()).toMatchObject({ connectors: ['acme/site · Product'] });
    expect(((error as { getResponse: () => { message: string } }).getResponse().message)).toContain('error.connection.inUse');
  });
});

describe('ConnectorSummary carries the scope (#1676)', () => {
  function summaryFor(row: Record<string, unknown>) {
    const { prisma } = fakePrisma({ connectors: [row], scopes: [scopeRow({ id: SCOPE_B, externalId: 'acme/platform' })] });
    const config = { get: () => false };
    const connectors = new ConnectorsService(
      prisma as never,
      config as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    return { connectors, prisma };
  }

  it('names the scope of a scoped connector', async () => {
    const { connectors } = summaryFor(connectorRow({ id: CONNECTOR, scopeId: SCOPE_B, scopePaused: true }));
    const summary = await connectors.get(CONNECTOR);
    expect(summary).toMatchObject({ scopeId: SCOPE_B, scopeName: 'acme/platform', scopePaused: true });
  });

  it('answers null / null / false for an unscoped connector, without reading any scope', async () => {
    const { connectors, prisma } = summaryFor(connectorRow({ id: CONNECTOR, scopeId: null }));
    const summary = await connectors.get(CONNECTOR);
    expect(summary).toMatchObject({ scopeId: null, scopeName: null, scopePaused: false });
    expect(prisma.connectorScope.findUnique).not.toHaveBeenCalled();
  });
});

describe('scope pipeline template (#1736)', () => {
  const TEMPLATE = {
    version: 1 as const,
    parsers: [{ id: 'knowledge.repo-map', version: 1, config: {} }],
    builders: [{ id: 'knowledge.component-usage', version: 1, config: {} }],
  };

  it('sets the template and clears it with null, reading back as the summary carries it', async () => {
    const { scopes } = harness(world({ scopes: [scopeRow({ id: SCOPE_B })] }), acme);

    const set = await scopes.setPipeline(SCOPE_B, TEMPLATE);
    expect(set.pipeline).toEqual(TEMPLATE);

    const cleared = await scopes.setPipeline(SCOPE_B, null);
    expect(cleared.pipeline).toBeNull();
  });

  it('applies the template only to children that inherit it, reporting { updated, skipped }', async () => {
    const { scopes, children } = harness(
      world({
        scopes: [scopeRow({ id: SCOPE_B, pipeline: TEMPLATE })],
        connectors: [
          connectorRow({ id: CONNECTOR, scopeId: SCOPE_B, pipeline: null, pipelineInherited: true }),
          connectorRow({
            id: '00000000-0000-4000-8000-000000000011',
            scopeId: SCOPE_B,
            pipeline: { version: 1, parsers: [], builders: [] },
            pipelineInherited: false,
          }),
          connectorRow({ id: '00000000-0000-4000-8000-000000000012', scopeId: null, pipeline: null, pipelineInherited: true }),
        ],
      }),
      acme,
    );

    const result = await scopes.applyPipeline(SCOPE_B);
    expect(result).toEqual({ updated: 1, skipped: 1 });
    // The inheriting child gets the template; the override keeps its own; an
    // unscoped connector is not this scope's child at all.
    expect(children.find((c) => c.id === CONNECTOR)?.pipeline).toEqual(TEMPLATE);
    expect(children.find((c) => c.id === '00000000-0000-4000-8000-000000000011')?.pipeline).toEqual({
      version: 1,
      parsers: [],
      builders: [],
    });
    expect(children.find((c) => c.id === '00000000-0000-4000-8000-000000000012')?.pipeline).toBeNull();
  });

  it('copies the pipelineSource setting as an ordinary inherited setting', async () => {
    const { scopes } = harness(world(), acme);
    const created = await scopes.create(
      CONN,
      { kind: 'codebase', scopeType: 'group', externalId: 'acme', projectId: PROJECT, settings: { pipelineSource: 'repo' } },
      'u-1',
    );
    expect(created.settings.pipelineSource).toBe('repo');
  });
});
