import { randomBytes } from 'node:crypto';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { ConnectorScopeRunError } from '@knowledge/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The scope reconciler, its runs and the pause rules (#1683, feature 91 phase
 * 2.2).
 *
 * The harness is the 2.1 spec's: a mocked `safe-fetch`, a stateful fake Prisma
 * and a **real** `ConnectorsService`, so `create()` and adoption are exercised
 * rather than reimplemented. The fake applies every predicate the code asks of
 * it — status, the scope's and project's filters, the run cursor, the
 * schedule's `scopePaused: false` — so a negative case fails when the
 * production line drops its `where`, not when a fixture happens to be empty.
 *
 * What the cases prove, in the issue's own words: three repositories become
 * three children and one `succeeded` run with `added: 3`; a second pass adds
 * one and pauses one; a person's disable survives; a scope pause round-trips;
 * a hand-linked row is adopted once and another scope's is left alone; a 403
 * and an over-cap namespace fail with zero writes; a paused child is denied by
 * `createRun`, skipped by the schedule and failed by the processor; `start` is
 * idempotent; the sweeper heals and fails stale runs and starts a due scope;
 * and the runs feed pages newest first.
 */
vi.mock('../src/common/safe-fetch.js', () => ({ safeFetch: vi.fn() }));
vi.mock('../src/common/safe-url.js', () => ({ assertSafeExternalUrl: vi.fn(async () => undefined) }));
vi.mock('../src/i18n/t.js', () => ({
  t: (key: string, args?: object) => `${key} ${JSON.stringify(args ?? {})}`,
  currentLocale: () => 'en',
  withLocale: (_lang: string, fn: () => unknown) => fn(),
}));

const { safeFetch } = await import('../src/common/safe-fetch.js');
const { AccessService } = await import('../src/auth/access.service.js');
const { AclGuard } = await import('../src/auth/acl.guard.js');
const { ConnectorScopesController } = await import('../src/connectors/connector-scopes.controller.js');
const { Reflector } = await import('@nestjs/core');
const { ConnectorScopeReconciler } = await import('../src/connectors/connector-scopes.reconciler.js');
const { ConnectorScopeRunsService } = await import('../src/connectors/connector-scopes.runs.js');
const { ConnectorScopeSweeper } = await import('../src/connectors/connector-scopes.sweeper.js');
const { ConnectorScopeProcessor } = await import('../src/connectors/connector-scope.processor.js');
const { ConnectorProcessor } = await import('../src/connectors/connector.processor.js');
const { ConnectorScheduleSweeper } = await import('../src/connectors/connector-schedule.sweeper.js');
const { ConnectorsService } = await import('../src/connectors/connectors.service.js');
const mockFetch = vi.mocked(safeFetch);

const WS = '11111111-1111-4111-8111-111111111111';
const CONN = '44444444-4444-4444-8444-444444444444';
const CONN_G = '45454545-4545-4545-8545-454545454545';
const CONN_APP = '46464646-4646-4646-8646-464646464646';
const PROJECT = '66666666-6666-4666-8666-666666666666';
const PROJECT_2 = '67676767-6767-4676-8676-676767676767';
const SCOPE = '00000000-0000-4000-8000-0000000000aa';
const OTHER_SCOPE = '00000000-0000-4000-8000-0000000000bb';
const RUN_1 = '00000000-0000-4000-8000-000000000101';
const RUN_2 = '00000000-0000-4000-8000-000000000102';
const GITLAB = 'https://gitlab.com';

interface Answer {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}
type Route = (url: URL) => Answer | undefined;

/** A GitLab project payload; `archived` is the one flag the namespace listing carries. */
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

/** One page of a GitLab group listing, with the header that stops pagination. */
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
  id: SCOPE,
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
  config: { repoUrl: `${GITLAB}/acme/site` },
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
  createdBy: null,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  ...over,
});

const runRow = (over: Record<string, unknown> = {}) => ({
  id: RUN_1,
  scopeId: SCOPE,
  workspaceId: WS,
  status: 'queued',
  added: 0,
  resumed: 0,
  paused: 0,
  unchanged: 0,
  errors: null,
  startedAt: null,
  finishedAt: null,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  ...over,
});

interface Seed {
  connections?: Array<Record<string, unknown>>;
  projects?: Array<Record<string, unknown>>;
  scopes?: Array<Record<string, unknown>>;
  connectors?: Array<Record<string, unknown>>;
  runs?: Array<Record<string, unknown>>;
}

/** Prisma's scalar conditions, as much of them as the code under test uses. */
function matches(value: unknown, cond: unknown): boolean {
  if (cond === undefined) return true;
  if (cond === null) return value === null;
  if (typeof cond === 'object' && cond !== null) {
    const c = cond as Record<string, unknown>;
    if ('in' in c) return (c.in as unknown[]).includes(value);
    if ('not' in c) return value !== c.not;
    if ('lt' in c) return (value as Date).getTime() < (c.lt as Date).getTime();
    if ('lte' in c) return (value as Date).getTime() <= (c.lte as Date).getTime();
    if ('equals' in c) return value === c.equals;
  }
  return value === cond;
}

const sortNewestFirst = (rows: Array<Record<string, unknown>>) =>
  [...rows].sort(
    (a, b) => (b.createdAt as Date).getTime() - (a.createdAt as Date).getTime() || String(b.id).localeCompare(String(a.id)),
  );

/**
 * A Prisma fake that applies the predicates the reconciler, the runs service
 * and the sweeper ask for. Run creation enforces the workspace-name unique
 * index too, so a duplicate name fails through the same path Postgres would.
 */
function fakePrisma(seed: Seed = {}) {
  const connections = [...(seed.connections ?? [])];
  const projects = [...(seed.projects ?? [])];
  const scopes = [...(seed.scopes ?? [])];
  const connectors = [...(seed.connectors ?? [])];
  const runs = [...(seed.runs ?? [])];
  let seq = 0;
  const nextId = () => `00000000-0000-4000-8000-${String((seq += 1)).padStart(12, '0')}`;
  const now = () => new Date(Date.UTC(2026, 0, 1) + seq * 1000);

  const pick = (row: Record<string, unknown>, select?: Record<string, unknown>) => {
    if (!select) return { ...row };
    return Object.fromEntries(Object.entries(select).map(([k, on]) => [k, on === true ? row[k] : null]));
  };

  const scopeWith = (row: Record<string, unknown>, include?: Record<string, unknown>) => {
    if (!include) return { ...row };
    const out: Record<string, unknown> = { ...row };
    if (include.connection) out.connection = connections.find((c) => c.id === row.connectionId) ?? null;
    if (include.project) {
      const p = projects.find((project) => project.id === row.projectId);
      out.project = p ? { name: p.name } : null;
    }
    return out;
  };

  const prisma = {
    connection: {
      findUnique: vi.fn(async ({ where, select }: { where: { id: string }; select?: Record<string, unknown> }) => {
        const row = connections.find((c) => c.id === where.id);
        if (!row) return null;
        if (!select) return { ...row };
        return Object.fromEntries(Object.keys(select).map((k) => [k, k === 'credentialRow' ? null : row[k]]));
      }),
    },
    connectorScope: {
      findUnique: vi.fn(async ({ where, include, select }: { where: { id: string }; include?: Record<string, unknown>; select?: Record<string, unknown> }) => {
        const row = scopes.find((s) => s.id === where.id);
        if (!row) return null;
        return include ? scopeWith(row, include) : pick(row, select);
      }),
      findMany: vi.fn(async ({ where = {}, select }: { where?: Record<string, unknown>; select?: Record<string, unknown> } = {}) => {
        const rows = scopes.filter(
          (s) =>
            matches(s.workspaceId, where.workspaceId) &&
            matches(s.connectionId, where.connectionId) &&
            matches(s.enabled, where.enabled) &&
            matches(s.syncIntervalMinutes, where.syncIntervalMinutes),
        );
        return rows.map((s) => pick(s, select));
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = scopes.find((s) => s.id === where.id);
        if (!row) throw new Error(`no scope ${where.id}`);
        Object.assign(row, data);
        return { ...row };
      }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: nextId(), pipeline: null, lockedAt: null, lastReconciledAt: null, createdAt: now(), updatedAt: now(), ...data };
        scopes.push(row);
        return { ...row };
      }),
    },
    connectorScopeRun: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = runs.find((r) => r.id === where.id);
        if (!row) return null;
        return { ...row };
      }),
      findFirst: vi.fn(
        async ({ where, orderBy }: { where: { scopeId?: string; status?: unknown }; orderBy?: { createdAt?: string } } = { where: {} }) => {
          const found = runs.filter((r) => matches(r.scopeId, where.scopeId) && matches(r.status, where.status));
          const sorted = orderBy?.createdAt === 'desc' ? sortNewestFirst(found) : found;
          if (!sorted[0]) return null;
          return { ...sorted[0] };
        },
      ),
      findMany: vi.fn(
        async ({
          where = {},
          select,
          orderBy,
          take,
          cursor,
          skip,
        }: {
          where?: Record<string, unknown>;
          select?: Record<string, unknown>;
          orderBy?: Array<{ createdAt?: string; id?: string }> | { createdAt?: string };
          take?: number;
          cursor?: { id: string };
          skip?: number;
        } = {}) => {
          let rows = runs.filter(
            (r) =>
              matches(r.scopeId, where.scopeId) &&
              matches(r.status, where.status) &&
              matches(r.createdAt, where.createdAt) &&
              matches(r.startedAt, where.startedAt),
          );
          const ordered = Array.isArray(orderBy) || orderBy?.createdAt === 'desc' ? sortNewestFirst(rows) : rows;
          rows = ordered;
          if (cursor) {
            const at = rows.findIndex((r) => r.id === cursor.id);
            // Prisma includes the cursor row unless `skip` excludes it, so the
            // default is 0: a production call that drops `skip: 1` then pages
            // the cursor row twice and the feed case goes red.
            rows = at < 0 ? [] : rows.slice(at + (skip ?? 0));
          }
          if (take !== undefined) rows = rows.slice(0, take);
          return rows.map((r) => pick(r, select));
        },
      ),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          id: nextId(),
          status: 'queued',
          added: 0,
          resumed: 0,
          paused: 0,
          unchanged: 0,
          errors: null,
          startedAt: null,
          finishedAt: null,
          createdAt: now(),
          ...data,
        };
        runs.push(row);
        return { ...row };
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        let count = 0;
        for (const row of runs) {
          if (!matches(row.id, where.id) || !matches(row.status, where.status)) continue;
          // Prisma.DbNull is SQL NULL; the fake stores the row value a reader
          // would see, exactly as the column would.
          Object.assign(row, data.errors === Prisma.DbNull ? { ...data, errors: null } : data);
          count += 1;
        }
        return { count };
      }),
    },
    connector: {
      findMany: vi.fn(
        async ({ where = {}, select }: { where?: Record<string, unknown>; select?: Record<string, unknown> } = {}) =>
          connectors
            .filter(
              (c) =>
                matches(c.workspaceId, where.workspaceId) &&
                matches(c.projectId, where.projectId) &&
                matches(c.kind, where.kind) &&
                matches(c.scopeId, where.scopeId) &&
                matches(c.scopePaused, where.scopePaused) &&
                matches(c.enabled, where.enabled) &&
                (!Array.isArray(where.OR) ||
                  (where.OR as Array<Record<string, unknown>>).some(
                    (clause) => matches(c.syncIntervalMinutes, clause.syncIntervalMinutes) && matches(c.aclMode, clause.aclMode),
                  )),
            )
            .map((c) => pick(c, select)),
      ),
      findUnique: vi.fn(async ({ where }: { where: { id?: string; workspaceId_name?: { workspaceId: string; name: string } } }) => {
        const row = where.workspaceId_name
          ? connectors.find(
              (c) => c.workspaceId === where.workspaceId_name!.workspaceId && c.name === where.workspaceId_name!.name,
            )
          : connectors.find((c) => c.id === where.id);
        if (!row) return null;
        return { ...row };
      }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const taken = connectors.some((c) => c.workspaceId === data.workspaceId && c.name === data.name);
        if (taken) throw Object.assign(new Error(`Unique constraint failed on the fields: (workspace_id, name)`), { code: 'P2002' });
        const row = {
          id: nextId(),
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
          ownerDocumentId: null,
          scopePaused: false,
          createdBy: null,
          createdAt: now(),
          updatedAt: now(),
          ...data,
        };
        connectors.push(row);
        return { ...row };
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = connectors.find((c) => c.id === where.id);
        if (!row) throw new Error(`no connector ${where.id}`);
        Object.assign(row, data);
        return { ...row };
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        let count = 0;
        for (const row of connectors) {
          if (!matches(row.id, where.id)) continue;
          if (!matches(row.scopeId, where.scopeId)) continue;
          if (!matches(row.enabled, where.enabled)) continue;
          if (!matches(row.scopePaused, where.scopePaused)) continue;
          Object.assign(row, data);
          count += 1;
        }
        return { count };
      }),
    },
    connectorLink: { count: vi.fn(async () => 0) },
    connectorRun: {
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(async () => null),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    credential: { findUnique: vi.fn(async () => null) },
    $executeRaw: vi.fn(async () => 1),
    withTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  };

  return { prisma, connections, projects, scopes, connectors, runs };
}

const SETTINGS: Record<string, unknown> = {
  SETTINGS_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  CONNECTOR_ALLOW_PRIVATE_URLS: false,
  WEB_SOURCES_ENABLED: false,
  WEB_SOURCE_ALLOW_PRIVATE: false,
  CONNECTOR_SCHEDULE_ENABLED: true,
  CONNECTOR_SYNC_TIMEOUT_MS: 600_000,
  CONNECTOR_ACL_SYNC_DEFAULT_MIN: 60,
};

function harness(seed: Seed = {}, route: Route = () => undefined) {
  const db = fakePrisma(seed);
  const asked: string[] = [];
  const setRoute = (next: Route) => {
    mockFetch.mockImplementation(async (input: unknown) => {
      const url = new URL(String(input));
      asked.push(url.toString());
      const answer = next(url);
      if (!answer) throw new Error(`unexpected request: ${url}`);
      return new Response(JSON.stringify(answer.body ?? null), {
        status: answer.status ?? 200,
        headers: { 'content-type': 'application/json', ...(answer.headers ?? {}) },
      });
    });
  };
  setRoute(route);

  const config = { get: (key: string) => SETTINGS[key] ?? false };
  const githubApp = { installationToken: vi.fn(async () => 'ghs_installation') };
  const projects = {
    requireProjectInWorkspace: vi.fn(async (projectId: string, workspaceId: string) => {
      const row = db.projects.find((p) => p.id === projectId && p.workspaceId === workspaceId);
      if (!row) throw new Error(`project ${projectId} is not in ${workspaceId}`);
      return row;
    }),
  };
  const connectors = new ConnectorsService(
    db.prisma as never,
    config as never,
    {} as never,
    projects as never,
    githubApp as never,
    {} as never,
  );
  const reconciler = new ConnectorScopeReconciler(db.prisma as never, config as never, connectors, githubApp as never);
  const producer = {
    enqueue: vi.fn(async () => undefined),
    enqueueRetry: vi.fn(async () => undefined),
    enqueueAcl: vi.fn(async () => undefined),
    enqueueScope: vi.fn(async () => undefined),
  };
  const runs = new ConnectorScopeRunsService(db.prisma as never, producer as never);
  const sweeper = new ConnectorScopeSweeper(db.prisma as never, runs, producer as never, config as never);
  const processor = new ConnectorScopeProcessor(reconciler);
  // Read the switches and start the ticker, then stop it: a direct `sweep()`
  // shares the in-flight flag and nothing keeps a timer alive in the suite.
  sweeper.onModuleInit();
  sweeper.onModuleDestroy();

  return {
    ...db,
    config,
    githubApp,
    projects,
    // The db arrays keep `connectors` / `runs`; the services are named apart so
    // a case never confuses a row list with the class under test.
    connectorService: connectors,
    reconciler,
    producer,
    runsService: runs,
    sweeper,
    processor,
    asked,
    setRoute,
  };
}

const world = (over: Seed = {}): Seed => ({
  connections: [connection(CONN), connection(CONN_G, { provider: 'github', site: null })],
  projects: [
    { id: PROJECT, workspaceId: WS, name: 'Product' },
    { id: PROJECT_2, workspaceId: WS, name: 'Platform' },
  ],
  scopes: [scopeRow()],
  connectors: [],
  runs: [runRow()],
  ...over,
});

/** The standard namespace: one group, three projects, no next page. */
const acme: Route = (url) =>
  url.pathname === '/api/v4/groups/acme/projects'
    ? {
        body: [project('acme/site'), project('acme/platform/core'), project('acme/platform/api')],
        headers: { 'x-next-page': '', 'x-total-pages': '1' },
      }
    : undefined;

beforeEach(() => {
  mockFetch.mockReset();
});

describe('the run body (#1683)', () => {
  it('creates one child per repository, copies the scope settings, and settles one succeeded run', async () => {
    const template = {
      version: 1,
      parsers: [{ id: 'knowledge.repo-map', version: 1, config: {} }],
      builders: [{ id: 'knowledge.component-usage', version: 1, config: {} }],
    };
    const scope = scopeRow({
      pipeline: template,
      settings: {
        syncMode: 'review',
        conflict: 'external-wins',
        syncIntervalMinutes: 60,
        aclMode: 'mirror',
        subdir: 'docs/{repo}',
        pipelineSource: 'repo',
      },
    });
    const h = harness(world({ scopes: [scope] }), acme);

    await h.reconciler.run(RUN_1);

    // The three children land in the target project with the fields the issue pins.
    expect(h.connectors).toHaveLength(3);
    const byName = new Map(h.connectors.map((c) => [c.name, c]));
    expect([...byName.keys()].sort()).toEqual(['acme/platform/api · Product', 'acme/platform/core · Product', 'acme/site · Product']);
    for (const child of h.connectors) {
      expect(child).toMatchObject({
        workspaceId: WS,
        kind: 'codebase',
        projectId: PROJECT,
        connectionId: CONN,
        scopeId: SCOPE,
        enabled: true,
        lastSyncedAt: null,
        syncMode: 'review',
        conflict: 'external-wins',
        syncIntervalMinutes: 60,
        aclMode: 'mirror',
        // #1736: the new child copies the scope's pipeline template, still
        // inherits it, and carries the scope's pipelineSource setting.
        pipeline: template,
        pipelineInherited: true,
        pipelineSource: 'repo',
      });
      expect(child.config.repoUrl).toMatch(/^https:\/\/gitlab\.com\/acme\//);
    }
    expect(byName.get('acme/site · Product')?.config).toEqual({
      repoUrl: `${GITLAB}/acme/site`,
      subdir: 'docs/site',
    });
    expect(byName.get('acme/platform/core · Product')?.config).toMatchObject({ subdir: 'docs/core' });

    // One run, succeeded, with the counts and no errors; the lease is released
    // and the scope is stamped.
    const run = h.runs.find((r) => r.id === RUN_1)!;
    expect(run).toMatchObject({ status: 'succeeded', added: 3, resumed: 0, paused: 0, unchanged: 0, errors: null });
    expect(run.startedAt).toBeInstanceOf(Date);
    expect(run.finishedAt).toBeInstanceOf(Date);
    expect(h.scopes[0]).toMatchObject({ lockedAt: null });
    expect(h.scopes[0].lastReconciledAt).toBeInstanceOf(Date);

    // Discovery only: no connector run (and no child sync) was enqueued.
    expect(h.producer.enqueue).not.toHaveBeenCalled();
    expect(h.producer.enqueueRetry).not.toHaveBeenCalled();
  });

  it('a second pass adds one, pauses one, and leaves the rest unchanged', async () => {
    const h = harness(world(), (url) =>
      url.pathname === '/api/v4/groups/acme/projects'
        ? { body: [project('acme/site'), project('acme/platform/core')], headers: { 'x-next-page': '', 'x-total-pages': '1' } }
        : undefined,
    );

    await h.reconciler.run(RUN_1);
    expect(h.connectors).toHaveLength(2);

    h.runs.push(runRow({ id: RUN_2, createdAt: new Date('2026-01-02T00:00:00.000Z') }));
    h.setRoute((url) =>
      url.pathname === '/api/v4/groups/acme/projects'
        ? { body: [project('acme/site'), project('acme/onboard')], headers: { 'x-next-page': '', 'x-total-pages': '1' } }
        : undefined,
    );

    await h.reconciler.run(RUN_2);

    const run = h.runs.find((r) => r.id === RUN_2)!;
    expect(run).toMatchObject({ status: 'succeeded', added: 1, paused: 1, unchanged: 1, resumed: 0 });
    const byName = new Map(h.connectors.map((c) => [c.name, c]));
    expect(byName.size).toBe(3);
    expect(byName.get('acme/onboard · Product')?.scopeId).toBe(SCOPE);
    // The repository left the listing: paused, never deleted and never disabled.
    expect(byName.get('acme/platform/core · Product')).toMatchObject({ scopePaused: true, enabled: true });
    expect(byName.get('acme/site · Product')).toMatchObject({ scopePaused: false, enabled: true });
  });

  it('never pauses or resumes a child a person disabled, and resumes only what it paused', async () => {
    const h = harness(
      world({
        connectors: [
          // Matches, but a person disabled it: unchanged, stays disabled.
          connectorRow({ id: 'c-disabled-match', name: 'acme/site · Product', enabled: false, scopeId: SCOPE, config: { repoUrl: `${GITLAB}/acme/site` } }),
          // Left the filter, but a person disabled it earlier: never paused.
          connectorRow({ id: 'c-disabled-gone', name: 'acme/gone · Product', enabled: false, scopeId: SCOPE, config: { repoUrl: `${GITLAB}/acme/gone` } }),
          // The scope paused it, a person then disabled it, and the repository
          // returned: never resumed either — only `enabled` could revive it.
          connectorRow({
            id: 'c-disabled-paused-back',
            name: 'acme/legacy · Product',
            enabled: false,
            scopePaused: true,
            scopeId: SCOPE,
            config: { repoUrl: `${GITLAB}/acme/legacy` },
          }),
          // The scope paused it and the repository returned: resumed, and only
          // `scope_paused` moves — everything else is what it was.
          connectorRow({
            id: 'c-paused-back',
            name: 'acme/api · Product',
            enabled: true,
            scopePaused: true,
            scopeId: SCOPE,
            syncMode: 'review',
            lastSyncedAt: new Date('2026-02-01T00:00:00.000Z'),
            config: { repoUrl: `${GITLAB}/acme/api`, branch: 'main' },
          }),
        ],
      }),
      (url) =>
        url.pathname === '/api/v4/groups/acme/projects'
          ? { body: [project('acme/site'), project('acme/api'), project('acme/legacy')], headers: { 'x-next-page': '', 'x-total-pages': '1' } }
          : undefined,
    );

    await h.reconciler.run(RUN_1);

    const run = h.runs.find((r) => r.id === RUN_1)!;
    expect(run).toMatchObject({ status: 'succeeded', added: 0, paused: 0, resumed: 1, unchanged: 3 });
    const byId = new Map(h.connectors.map((c) => [c.id, c]));
    expect(byId.get('c-disabled-match')).toMatchObject({ enabled: false, scopePaused: false });
    expect(byId.get('c-disabled-gone')).toMatchObject({ enabled: false, scopePaused: false });
    // A disabled child the scope had paused is not resumed when its repository returns.
    expect(byId.get('c-disabled-paused-back')).toMatchObject({ enabled: false, scopePaused: true });
    // Resume clears `scope_paused` only: enabled, settings, config and the last
    // sync all survive it.
    expect(byId.get('c-paused-back')).toMatchObject({
      enabled: true,
      scopePaused: false,
      syncMode: 'review',
      lastSyncedAt: new Date('2026-02-01T00:00:00.000Z'),
      config: { repoUrl: `${GITLAB}/acme/api`, branch: 'main' },
    });
  });

  it('adopts a hand-linked connector once and leaves another scope’s row alone', async () => {
    const handLinked = connectorRow({
      id: 'c-hand',
      name: 'acme/site · Product',
      scopeId: null,
      syncMode: 'review',
      config: { repoUrl: `${GITLAB}/acme/site` },
    });
    const foreign = connectorRow({
      id: 'c-foreign',
      name: 'acme/foreign · Product',
      scopeId: OTHER_SCOPE,
      config: { repoUrl: `${GITLAB}/acme/foreign` },
    });
    const h = harness(
      world({
        scopes: [scopeRow(), scopeRow({ id: OTHER_SCOPE, externalId: 'other' })],
        connectors: [handLinked, foreign],
      }),
      (url) =>
        url.pathname === '/api/v4/groups/acme/projects'
          ? { body: [project('acme/site'), project('acme/foreign')], headers: { 'x-next-page': '', 'x-total-pages': '1' } }
          : undefined,
    );
    const before = h.connectors.length;

    await h.reconciler.run(RUN_1);

    expect(h.runs.find((r) => r.id === RUN_1)).toMatchObject({ status: 'succeeded', added: 1, unchanged: 1 });
    expect(h.connectors).toHaveLength(before);
    const site = h.connectors.find((c) => c.id === 'c-hand')!;
    // Adopted in place: the row, its name and its own settings survive.
    expect(site).toMatchObject({ scopeId: SCOPE, scopePaused: false, syncMode: 'review', name: 'acme/site · Product' });
    expect(site.config).toEqual({ repoUrl: `${GITLAB}/acme/site` });
    // Another scope's row keeps its owner; no duplicate was created.
    expect(h.connectors.find((c) => c.id === 'c-foreign')).toMatchObject({ scopeId: OTHER_SCOPE });
    expect(h.connectors.filter((c) => c.config.repoUrl === `${GITLAB}/acme/foreign`)).toHaveLength(1);

    // A second pass finds the adopted row as this scope's child and changes nothing.
    h.runs.push(runRow({ id: RUN_2, createdAt: new Date('2026-01-02T00:00:00.000Z') }));
    await h.reconciler.run(RUN_2);
    expect(h.runs.find((r) => r.id === RUN_2)).toMatchObject({ added: 0, unchanged: 2 });
    expect(h.connectors).toHaveLength(before);
  });

  it('keys adoption by repoUrl and subdir: a different subdir is a different connector', async () => {
    const h = harness(
      world({
        scopes: [
          scopeRow({
            settings: { syncMode: 'auto', conflict: 'manual', syncIntervalMinutes: null, aclMode: 'off', subdir: 'docs/{repo}' },
          }),
        ],
        connectors: [
          // Same repository, a different subdir: not this scope's identity.
          connectorRow({
            id: 'c-wrong-subdir',
            name: 'acme/site · Product',
            scopeId: null,
            config: { repoUrl: `${GITLAB}/acme/site`, subdir: 'src' },
          }),
          // Same repository and the subdir the scope's template computes.
          connectorRow({
            id: 'c-right-subdir',
            name: 'acme/api · Product',
            scopeId: null,
            config: { repoUrl: `${GITLAB}/acme/api`, subdir: 'docs/api' },
          }),
        ],
      }),
      (url) =>
        url.pathname === '/api/v4/groups/acme/projects'
          ? { body: [project('acme/site'), project('acme/api')], headers: { 'x-next-page': '', 'x-total-pages': '1' } }
          : undefined,
    );

    await h.reconciler.run(RUN_1);

    // The right subdir is adopted in place; the wrong one keeps its owner and
    // gains a sibling, because the key includes the subdir.
    expect(h.connectors.find((c) => c.id === 'c-right-subdir')).toMatchObject({ scopeId: SCOPE, config: { subdir: 'docs/api' } });
    expect(h.connectors.find((c) => c.id === 'c-wrong-subdir')).toMatchObject({ scopeId: null, config: { subdir: 'src' } });
    const sites = h.connectors.filter((c) => (c.config as Record<string, string>).repoUrl === `${GITLAB}/acme/site`);
    expect(sites).toHaveLength(2);
    expect(sites.find((c) => c.id !== 'c-wrong-subdir')).toMatchObject({ scopeId: SCOPE, config: { subdir: 'docs/site' } });
    expect(h.runs.find((r) => r.id === RUN_1)).toMatchObject({ status: 'succeeded', added: 2, unchanged: 0 });
  });

  it('keeps going when one repository cannot be created: the pass is succeeded with the error in errors', async () => {
    const h = harness(world(), (url) =>
      url.pathname === '/api/v4/groups/acme/projects'
        ? { body: [project('acme/site'), project('acme/broken')], headers: { 'x-next-page': '', 'x-total-pages': '1' } }
        : undefined,
    );
    const create = vi.spyOn(h.connectorService, 'create');
    create.mockRejectedValueOnce(new Error('name is taken'));

    await h.reconciler.run(RUN_1);

    const run = h.runs.find((r) => r.id === RUN_1)!;
    expect(run).toMatchObject({ status: 'succeeded', added: 1 });
    const errors = run.errors as ConnectorScopeRunError[];
    expect(errors).toHaveLength(1);
    expect(errors[0]!.externalId).toBe('acme/site');
    expect(errors[0]!.message).toContain('name is taken');
    // The other repository still landed.
    expect(h.connectors).toHaveLength(1);
    expect(h.connectors[0]!.config).toMatchObject({ repoUrl: `${GITLAB}/acme/broken` });
  });
});

describe('a failed listing changes nothing (#1683)', () => {
  it('fails the run with the upstream 403 and moves no child', async () => {
    const h = harness(
      world({
        connectors: [
          // Would be paused by a successful listing — the failed pass must leave it.
          connectorRow({ id: 'c-out', name: 'acme/out · Product', scopeId: SCOPE, config: { repoUrl: `${GITLAB}/acme/out` } }),
        ],
      }),
      (url) => (url.pathname === '/api/v4/groups/acme/projects' ? { status: 403, body: { message: 'Forbidden' } } : undefined),
    );
    const before = h.connectors.map((c) => ({ ...c }));

    await h.reconciler.run(RUN_1);

    const run = h.runs.find((r) => r.id === RUN_1)!;
    expect(run).toMatchObject({ status: 'failed', added: 0, resumed: 0, paused: 0, unchanged: 0 });
    const errors = run.errors as ConnectorScopeRunError[];
    expect(errors).toHaveLength(1);
    expect(errors[0]!.externalId).toBeNull();
    expect(errors[0]!.message).toContain('403');
    // The upstream body rides along, which is what makes the row diagnosable.
    expect(errors[0]!.message).toContain('Forbidden');
    // Nothing was written: no child moved, no connector appeared.
    expect(h.connectors).toEqual(before);
    expect(h.connectors[0]).toMatchObject({ scopePaused: false, enabled: true });
    // Even a failed terminal outcome releases the lease and stamps the scope.
    expect(h.scopes[0]).toMatchObject({ lockedAt: null });
    expect(h.scopes[0].lastReconciledAt).toBeInstanceOf(Date);
  });

  it('refuses a namespace over 500 with the over-cap sentence and writes no connector', async () => {
    const h = harness(world(), (url) => {
      if (url.pathname !== '/api/v4/groups/big/projects') return undefined;
      const page = Number(url.searchParams.get('page'));
      return gitlabPage('big', page, page < 6 ? 100 : 1);
    });
    h.scopes[0]!.externalId = 'big';

    await h.reconciler.run(RUN_1);

    const run = h.runs.find((r) => r.id === RUN_1)!;
    expect(run).toMatchObject({ status: 'failed', added: 0 });
    const errors = run.errors as ConnectorScopeRunError[];
    expect(errors[0]!.message).toContain('error.connectorScope.overCap');
    expect(h.connectors).toHaveLength(0);
    // Six pages, not ten: the read stops on the page that proves the cap.
    expect(h.asked).toHaveLength(6);
  });
});

describe('a GitHub App scope lists as the installation (#1683)', () => {
  it('mints an installation token, filters by owner.login and creates the child through the app connection', async () => {
    const appWorld = world({
      connections: [connection(CONN_APP, { provider: 'github', site: null, method: 'app', externalRef: '42' })],
      scopes: [scopeRow({ connectionId: CONN_APP, provider: 'github', scopeType: 'org', externalId: 'acme' })],
    });
    const h = harness(appWorld, (url) =>
      url.hostname === 'api.github.com' && url.pathname === '/installation/repositories'
        ? {
            body: {
              repositories: [
                { full_name: 'acme/live', owner: { login: 'acme' }, private: true, html_url: 'https://github.com/acme/live', default_branch: 'main', archived: false, fork: false },
                { full_name: 'other/live', owner: { login: 'other' }, private: true, html_url: 'https://github.com/other/live', default_branch: 'main', archived: false, fork: false },
              ],
            },
          }
        : undefined,
    );

    await h.reconciler.run(RUN_1);

    expect(h.githubApp.installationToken).toHaveBeenCalledExactlyOnceWith('42');
    expect(h.asked).toHaveLength(1);
    expect(new URL(h.asked[0]!).searchParams.get('per_page')).toBe('100');
    expect(h.connectors).toHaveLength(1);
    expect(h.connectors[0]).toMatchObject({ connectionId: CONN_APP, scopeId: SCOPE, enabled: true, name: 'acme/live · Product' });
    // `viaConnection` adds the installation the child dials with — the same one
    // the scope reads as, which is the point of listing as the installation.
    expect(h.connectors[0]!.config).toMatchObject({ repoUrl: 'https://github.com/acme/live', githubInstallationId: '42' });
  });
});

describe('pause means paused (#1683)', () => {
  it('createRun refuses a scope-paused connector with error.connector.scopePaused', async () => {
    const h = harness(world({ connectors: [connectorRow({ id: 'c-paused', enabled: true, scopePaused: true })] }));
    const row = h.connectors[0] as never;

    const error = await h.connectorService.createRun(row, 'pull', 'manual', { actorId: 'u-1' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).message).toContain('error.connector.scopePaused');
    expect(h.prisma.connectorRun).not.toHaveProperty('create');
  });

  it('the schedule sweeper asks only for unpaused connectors, so a paused child gets no pull and no ACL run', async () => {
    const connectors = [
      connectorRow({ id: 'c-paused-pull', syncIntervalMinutes: 30, scopePaused: true }),
      connectorRow({ id: 'c-paused-acl', aclMode: 'mirror', scopePaused: true }),
      connectorRow({ id: 'c-live', syncIntervalMinutes: 30, scopePaused: false, lastSyncedAt: new Date('2020-01-01T00:00:00.000Z') }),
    ];
    const prisma = {
      connectorRun: { findMany: vi.fn(async () => []), updateMany: vi.fn(async () => ({ count: 0 })) },
      connector: {
        findMany: vi.fn(
          async ({ where }: { where: { enabled?: boolean; scopePaused?: boolean } }) =>
            connectors.filter((c) => matches(c.enabled, where.enabled) && matches(c.scopePaused, where.scopePaused)),
        ),
      },
    };
    const connectorsService = { createRun: vi.fn(async () => ({ id: 'run-1' })), webSourcesEnabled: false };
    const producer = { enqueue: vi.fn(async () => undefined), enqueueRetry: vi.fn(async () => undefined), enqueueAcl: vi.fn(async () => undefined) };
    const config = {
      get: (key: string) => {
        if (key === 'CONNECTOR_SYNC_TIMEOUT_MS') return 600_000;
        return key === 'CONNECTOR_SCHEDULE_ENABLED' ? true : 60;
      },
    };
    const sweeper = new ConnectorScheduleSweeper(prisma as never, connectorsService as never, producer as never, config as never, { refreshDue: async () => {} } as never);
    sweeper.onModuleInit();
    sweeper.onModuleDestroy();

    await sweeper.sweep();

    const where = (prisma.connector.findMany.mock.calls[0] as unknown as [{ where: { scopePaused?: boolean } }])[0].where;
    expect(where.scopePaused).toBe(false);
    // The fake applied the predicate: only the live connector was considered.
    expect(connectorsService.createRun).toHaveBeenCalledTimes(1);
    expect(connectorsService.createRun.mock.calls[0]![0]).toMatchObject({ id: 'c-live' });
    expect(producer.enqueueAcl).not.toHaveBeenCalled();
  });

  it('the processor fails an already-queued run for a connector paused in the meantime', async () => {
    const prisma = {
      connectorRun: {
        findUnique: vi.fn(async () => ({ id: 'run-9', connectorId: 'c-paused', locale: 'en', status: 'running', phase: null })),
        findUniqueOrThrow: vi.fn(async () => ({ id: 'run-9', connectorId: 'c-paused', workspaceId: WS, locale: 'en', status: 'running', phase: null })),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      connectorRunItem: { updateMany: vi.fn(async () => ({ count: 0 })) },
      connector: { findUnique: vi.fn(async () => connectorRow({ id: 'c-paused', scopePaused: true })) },
    };
    const config = { get: () => 600_000 };
    const sync = { run: vi.fn(async () => ({ done: true })) };
    const processor = new ConnectorProcessor(
      prisma as never,
      config as never,
      {} as never,
      sync as never,
      {} as never,
      { publish: vi.fn() } as never,
      { refresh: vi.fn() } as never,
    );

    await processor.process({ name: 'sync', data: { runId: 'run-9' } } as never);

    const fail = (prisma.connectorRun.updateMany.mock.calls as unknown as Array<[{ where: { id: string; status: string }; data: { status: string; error: { message: string } } }]>).find(
      ([write]) => write.data.status === 'failed',
    )![0];
    expect(fail.where).toMatchObject({ id: 'run-9', status: 'running' });
    expect(fail.data.error.message).toContain('error.connector.scopePaused');
    expect(sync.run).not.toHaveBeenCalled();
  });
});

describe('starting a run (#1683)', () => {
  it('creates one queued run, stamps the lease, enqueues it, and answers the same row to a second call', async () => {
    const h = harness(world({ runs: [] }));

    const first = await h.runsService.start(SCOPE);
    expect(first).toMatchObject({ scopeId: SCOPE, workspaceId: WS, status: 'queued', added: 0, errors: null });
    expect(h.runs).toHaveLength(1);
    expect(h.scopes[0].lockedAt).toBeInstanceOf(Date);
    expect(h.producer.enqueueScope).toHaveBeenCalledExactlyOnceWith(first.id);

    const second = await h.runsService.start(SCOPE);
    expect(second.id).toBe(first.id);
    expect(h.runs).toHaveLength(1);
    // The same jobId again is a no-op in BullMQ; it is also what heals a lost job.
    expect(h.producer.enqueueScope).toHaveBeenCalledTimes(2);
    expect(h.producer.enqueueScope.mock.calls[1]![0]).toBe(first.id);
  });

  it('returns a running run instead of starting a second, and refuses a disabled scope with 400', async () => {
    const h = harness(world({ runs: [runRow({ id: RUN_1, status: 'running', startedAt: new Date() })] }));
    const running = await h.runsService.start(SCOPE);
    expect(running.id).toBe(RUN_1);
    expect(h.runs).toHaveLength(1);

    h.scopes[0]!.enabled = false;
    const error = await h.runsService.start(SCOPE).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).message).toContain('error.connectorScope.disabled');
    expect(h.runs).toHaveLength(1);
  });
});

describe('the scope sweeper (#1683)', () => {
  it('re-enqueues a stale queued run, fails a stale running one and releases its lease', async () => {
    const old = new Date(Date.now() - 16 * 60_000);
    const h = harness(
      world({
        runs: [
          runRow({ id: 'r-stale-queued', status: 'queued', createdAt: old }),
          runRow({ id: 'r-stale-running', status: 'running', createdAt: old, startedAt: old }),
          runRow({ id: 'r-fresh', status: 'queued', createdAt: new Date() }),
        ],
      }),
    );

    await h.sweeper.sweep();

    expect(h.producer.enqueueScope).toHaveBeenCalledExactlyOnceWith('r-stale-queued');
    const failed = h.runs.find((r) => r.id === 'r-stale-running')!;
    expect(failed).toMatchObject({ status: 'failed' });
    expect((failed.errors as ConnectorScopeRunError[])[0]!.message).toContain('error.connectorScope.staleRun');
    expect(failed.finishedAt).toBeInstanceOf(Date);
    expect(h.scopes[0]).toMatchObject({ lockedAt: null });
    expect(h.scopes[0].lastReconciledAt).toBeInstanceOf(Date);
    expect(h.runs.find((r) => r.id === 'r-fresh')).toMatchObject({ status: 'queued' });
  });

  it('starts a due scope, never a null-interval one, and never enqueues a child sync', async () => {
    const h = harness(
      world({
        // No queued run in this fixture: the relay pass would re-enqueue it and
        // muddy the count this case is about.
        runs: [],
        scopes: [
          scopeRow({ id: 's-due', syncIntervalMinutes: 30, lastReconciledAt: new Date(Date.now() - 31 * 60_000) }),
          scopeRow({ id: 's-not-yet', syncIntervalMinutes: 30, lastReconciledAt: new Date(Date.now() - 60_000) }),
          scopeRow({ id: 's-manual', syncIntervalMinutes: null, lastReconciledAt: null }),
          scopeRow({ id: 's-off', syncIntervalMinutes: 30, lastReconciledAt: null, enabled: false }),
        ],
      }),
    );

    await h.sweeper.sweep();

    expect(h.producer.enqueueScope).toHaveBeenCalledTimes(1);
    expect(h.runs.filter((r) => r.scopeId === 's-due')).toHaveLength(1);
    expect(h.runs.filter((r) => r.scopeId === 's-not-yet')).toHaveLength(0);
    expect(h.runs.filter((r) => r.scopeId === 's-manual')).toHaveLength(0);
    expect(h.runs.filter((r) => r.scopeId === 's-off')).toHaveLength(0);
    // The scope sweeper enqueues reconcile jobs only — never a connector sync.
    expect(h.producer.enqueue).not.toHaveBeenCalled();
  });
});

describe('the runs feed (#1683)', () => {
  it('answers newest first with counts and errors, and pages by cursor and limit', async () => {
    const h = harness(
      world({
        runs: [
          runRow({ id: 'r-old', createdAt: new Date('2026-01-01T00:00:00.000Z') }),
          runRow({
            id: 'r-mid',
            status: 'succeeded',
            added: 2,
            unchanged: 1,
            errors: [{ externalId: 'acme/x', message: 'boom' }],
            startedAt: new Date('2026-01-02T00:00:00.000Z'),
            finishedAt: new Date('2026-01-02T00:01:00.000Z'),
            createdAt: new Date('2026-01-02T00:00:00.000Z'),
          }),
          runRow({ id: 'r-new', status: 'failed', errors: [{ externalId: null, message: '403' }], createdAt: new Date('2026-01-03T00:00:00.000Z') }),
          // Another scope's run, newest of all: the scope filter is what keeps
          // it out, so the case fails if the production `where` loses it.
          runRow({ id: 'r-other', scopeId: 'other-scope', status: 'failed', createdAt: new Date('2026-01-04T00:00:00.000Z') }),
        ],
      }),
    );

    const first = await h.runsService.list(SCOPE, { limit: 2 });
    expect(first).toMatchObject({ workspaceId: WS, scopeId: SCOPE });
    expect(first.runs.map((r) => r.id)).toEqual(['r-new', 'r-mid']);
    expect(first.runs[1]).toMatchObject({
      status: 'succeeded',
      added: 2,
      unchanged: 1,
      errors: [{ externalId: 'acme/x', message: 'boom' }],
      startedAt: '2026-01-02T00:00:00.000Z',
      finishedAt: '2026-01-02T00:01:00.000Z',
    });
    expect(first.runs[0]!.errors).toEqual([{ externalId: null, message: '403' }]);
    expect(first.nextCursor).toBe('r-mid');

    const second = await h.runsService.list(SCOPE, { limit: 2, cursor: first.nextCursor! });
    expect(second.runs.map((r) => r.id)).toEqual(['r-old']);
    expect(second.nextCursor).toBeNull();
  });
});

describe('workspace scoping of the run routes (#1683)', () => {
  const WS_B = '22222222-2222-4222-8222-222222222222';

  /** The real guard over the real row source, with only the membership answer stubbed. */
  function guardOver(seed: Seed) {
    const db = fakePrisma(seed);
    const access = new AccessService(db.prisma as never, {} as never, {} as never);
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

  const principal = { mode: 'session', userId: 'u-1', isAdmin: false };
  const ctx = (handler: object, params: Record<string, string>) =>
    ({
      getHandler: () => handler,
      getClass: () => ConnectorScopesController,
      switchToHttp: () => ({ getRequest: () => ({ principal, method: 'POST', params, query: {}, body: {} }) }),
    }) as never;

  it('answers a scope from another workspace with a 403 on both run routes', async () => {
    const { guard } = guardOver({ scopes: [scopeRow({ workspaceId: WS_B })] });

    await expect(guard.canActivate(ctx(ConnectorScopesController.prototype.reconcile, { id: SCOPE }))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(guard.canActivate(ctx(ConnectorScopesController.prototype.listRuns, { id: SCOPE }))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('passes both routes for a scope in the caller’s workspace and asks for admin', async () => {
    const { guard, requireRole } = guardOver({ scopes: [scopeRow()] });

    await expect(guard.canActivate(ctx(ConnectorScopesController.prototype.reconcile, { id: SCOPE }))).resolves.toBe(true);
    await expect(guard.canActivate(ctx(ConnectorScopesController.prototype.listRuns, { id: SCOPE }))).resolves.toBe(true);
    expect(requireRole.mock.calls.map((call) => [call[2], call[1]])).toEqual([
      ['admin', WS],
      ['admin', WS],
    ]);
  });
});
