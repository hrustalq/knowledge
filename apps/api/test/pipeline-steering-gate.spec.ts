import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { pipelineHash, validateConnectorPipeline } from '@knowledge/contracts';
import {
  FIXTURE_COMMIT,
  fixturePluginEntry,
  fixtureRepoArchive,
  pipelineFile,
  sha256,
  type FixtureRepoOptions,
} from './pipeline-repo-fixture.js';

/**
 * The phase 7 gate (#1739, docs/features/91): the fixture repository carrying
 * `.knowledge/pipeline.yml`, `.knowledge/wiki.yml` and a plugin package driven
 * through the **real worker chain** — `ConnectorSyncService` →
 * `CodebaseAdapter` → `PipelineHost` → `ComponentsService.rebuildConnector` —
 * over their real database rows, plus the scope template's inheritance rules
 * through the real reconciler and scope service.
 *
 * What is real here: the i18n catalogue, `PluginResolverModule`'s factory
 * bindings, `ConnectorsService.contextFor`, `ConnectorPluginsService`
 * (approval writes the bytes and resolves them), `ConnectorDiscoveryService`,
 * `ConnectorSyncService`, `ConnectorStagingService`'s version skip,
 * `CodeImportsService`, `ComponentsService`, `CodebaseAdapter` with its real
 * `PipelineHost` and built-in parsers, `ConnectorScopesService` and
 * `ConnectorScopeReconciler`. What is faked: the Prisma client (stateful over
 * the rows it is asked about, so a dropped `where` fails rather than passes),
 * the archive download seam, `safeFetch` (the repository's release history and
 * the GitHub installation listing), DNS validation, and the model/agent/ACL
 * collaborators none of these cases touch.
 *
 * Every row of the #1668 acceptance table has one named case in
 * `ACCEPTANCE`; the determinism and rollback claims follow as their own cases.
 */
vi.mock('../src/common/safe-fetch.js', () => ({ safeFetch: vi.fn() }));
vi.mock('../src/common/safe-url.js', () => ({ assertSafeExternalUrl: vi.fn(async () => undefined) }));
vi.mock('../src/connectors/adapters/repo-archive.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/connectors/adapters/repo-archive.js')>();
  return {
    ...real,
    downloadRepoArchive: vi.fn(),
    downloadRepoArchiveAtCommit: vi.fn(),
    downloadRepoArchiveAtTag: vi.fn(),
  };
});

const { safeFetch } = await import('../src/common/safe-fetch.js');
const archiveSeam = await import('../src/connectors/adapters/repo-archive.js');
const { ConfigService } = await import('@nestjs/config');
const { Test } = await import('@nestjs/testing');
const { I18nJsonLoader, I18nModule } = await import('nestjs-i18n');
const { I18nRegistry } = await import('../src/i18n/t.js');
const { PrismaService } = await import('../src/prisma/prisma.service.js');
const { ConnectorsService } = await import('../src/connectors/connectors.service.js');
const { ConnectorPluginsService } = await import('../src/connectors/connector-plugins.service.js');
const { PluginResolverModule, CONNECTOR_PLUGIN_RESOLVER, CONNECTOR_PLUGIN_LATEST_RESOLVER, CONNECTOR_PLUGINS_SERVICE } =
  await import('../src/connectors/plugin-resolver.module.js');
const { ConnectorDiscoveryService } = await import('../src/connectors/connector-discovery.service.js');
const { ConnectorSyncService } = await import('../src/connectors/connector-sync.service.js');
const { ConnectorStagingService } = await import('../src/connectors/connector-staging.service.js');
const { ConnectorAclService } = await import('../src/connectors/connector-acl.service.js');
const { CodeImportsService } = await import('../src/connectors/code-imports.service.js');
const { ConnectorScopesService } = await import('../src/connectors/connector-scopes.service.js');
const { ConnectorScopeReconciler } = await import('../src/connectors/connector-scopes.reconciler.js');
const { CodebaseAdapter } = await import('../src/connectors/adapters/codebase.adapter.js');
const { TreeSitterService } = await import('../src/connectors/adapters/tree-sitter.service.js');
const { ComponentsService } = await import('../src/components/components.service.js');
const { unitInputHash } = await import('../src/connectors/adapters/repo-map.js');

type ConnectorPluginResolver = import('../src/connectors/plugin-resolver.module.js').ConnectorPluginResolver;
type ConnectorPluginLatestResolver = import('../src/connectors/plugin-resolver.module.js').ConnectorPluginLatestResolver;
type RepoArchive = import('../src/connectors/adapters/repo-archive.js').RepoArchive;
type FixturePlugin = import('./pipeline-repo-fixture.js').FixturePlugin;

{
  const moduleRef = await Test.createTestingModule({
    imports: [
      I18nModule.forRoot({
        fallbackLanguage: 'en',
        loader: I18nJsonLoader,
        loaderOptions: { path: join(import.meta.dirname, '../src/i18n'), watch: false },
      }),
    ],
    providers: [I18nRegistry],
  }).compile();
  await moduleRef.init();
}

const download = vi.mocked(archiveSeam.downloadRepoArchive);
const downloadAtCommit = vi.mocked(archiveSeam.downloadRepoArchiveAtCommit);
const downloadAtTag = vi.mocked(archiveSeam.downloadRepoArchiveAtTag);
const mockFetch = vi.mocked(safeFetch);

const WS = '11111111-1111-4111-8111-111111111111';
const CONNECTOR = '44444444-4444-4444-8444-444444444444';
const PROJECT = '66666666-6666-4666-8666-666666666666';
const SCOPE = '00000000-0000-4000-8000-0000000000aa';
const OTHER_SCOPE = '00000000-0000-4000-8000-0000000000bb';
const CONN_APP = '45454545-4545-4545-8545-454545454545';
const SCOPE_RUN = '00000000-0000-4000-8000-000000000101';

/** The five built-in parsers, in catalogue order, with the api-specs glob the connector itself names. */
const STORED_PIPELINE = {
  version: 1,
  parsers: [
    { id: 'knowledge.repo-map', version: 1, config: {} },
    { id: 'knowledge.wiki', version: 1, config: {} },
    { id: 'knowledge.changelog', version: 1, config: {} },
    { id: 'knowledge.api-specs', version: 1, config: { globs: ['openapi.yaml'] } },
    { id: 'knowledge.imports', version: 1, config: {} },
  ],
  builders: [{ id: 'knowledge.component-usage', version: 1, config: {} }],
};

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

/** The GitHub responses the codebase pipeline and the reconciler dial: release history and the installation's repositories. */
function routeGitHub() {
  mockFetch.mockImplementation(async (url: string | URL) => {
    const u = String(url);
    if (u.includes('/installation/repositories')) {
      return json({
        repositories: [
          {
            full_name: 'acme/fixture',
            owner: { login: 'acme' },
            html_url: 'https://github.com/acme/fixture',
            default_branch: 'main',
            private: true,
            archived: false,
            fork: false,
          },
        ],
      });
    }
    if (u.includes('/tags?')) return json([{ name: 'v1.0.0', commit: { sha: 'a'.repeat(40) } }]);
    if (u.includes('/search/issues')) return json({ items: [] });
    if (u.includes('/compare/')) {
      return json({
        total_commits: 1,
        commits: [
          {
            sha: '1'.repeat(40),
            commit: { message: 'feat(api): add the fixture (#3)', committer: { date: '2026-10-02T00:00:00Z' } },
          },
        ],
        files: [{ filename: 'packages/core/src/index.ts' }],
      });
    }
    if (u.includes('/commits?')) {
      return json([
        {
          sha: '1'.repeat(40),
          commit: { message: 'feat(api): add the fixture (#3)', committer: { date: '2026-10-02T00:00:00Z' } },
        },
      ]);
    }
    return new Response('not found', { status: 404 });
  });
}

// --- the stateful database ----------------------------------------------------

/** Prisma's scalar conditions, as much of them as the code under test uses. */
function matches(value: unknown, cond: unknown): boolean {
  if (cond === undefined) return true;
  if (cond === null) return value === null || value === undefined;
  if (typeof cond === 'object' && cond !== null) {
    const c = cond as Record<string, unknown>;
    if ('in' in c) return (c.in as unknown[]).includes(value);
    if ('notIn' in c) return !(c.notIn as unknown[]).includes(value);
    if ('not' in c) return value !== c.not;
    if ('startsWith' in c) return typeof value === 'string' && value.startsWith(c.startsWith as string);
    if ('equals' in c) return value === c.equals;
  }
  return value === cond;
}

/** Prisma.DbNull is SQL NULL; the fake stores the value a reader sees. */
function stored(data: Record<string, unknown>): Record<string, unknown> {
  return data.pipeline === Prisma.DbNull ? { ...data, pipeline: null } : data;
}

const pick = (row: Record<string, any>, select?: Record<string, any>) => {
  if (!select) return { ...row };
  return Object.fromEntries(
    Object.entries(select)
      .filter(([, on]) => on === true)
      .map(([k]) => [k, row[k]]),
  );
};

const cloneConnector = (row: Record<string, any>) => ({
  ...row,
  config: row.config === null ? null : JSON.parse(JSON.stringify(row.config)),
  pipeline: row.pipeline === null || row.pipeline === undefined ? row.pipeline : JSON.parse(JSON.stringify(row.pipeline)),
});

interface Db {
  prisma: Record<string, any>;
  connectors: Array<Record<string, any>>;
  runs: Array<Record<string, any>>;
  items: Array<Record<string, any>>;
  plugins: Array<Record<string, any>>;
  links: Array<Record<string, any>>;
  documents: Array<Record<string, any>>;
  codeImports: Array<Record<string, any>>;
  codeFiles: Array<Record<string, any>>;
  declarations: Array<Record<string, any>>;
  scopes: Array<Record<string, any>>;
  scopeRuns: Array<Record<string, any>>;
  connections: Array<Record<string, any>>;
  projects: Array<Record<string, any>>;
  /** Every delete/deleteMany the code asked for — a disabled parser's rows must never appear here. */
  deletions: Array<{ model: string; where: unknown }>;
  newRun(): Record<string, any>;
}

function createDb(): Db {
  let seq = 0;
  const nextId = (prefix: string) => `${prefix}-${(seq += 1)}`;
  const db: Db = {
    connectors: [],
    runs: [],
    items: [],
    plugins: [],
    links: [],
    documents: [],
    codeImports: [],
    codeFiles: [],
    declarations: [],
    scopes: [],
    scopeRuns: [],
    connections: [],
    projects: [],
    deletions: [],
  } as unknown as Db;

  db.newRun = () => {
    const run = {
      id: nextId('run'),
      connectorId: CONNECTOR,
      workspaceId: WS,
      direction: 'pull',
      trigger: 'manual',
      status: 'running',
      mode: 'auto',
      phase: null,
      stage: null,
      progress: null,
      scope: null,
      cursor: null,
      discovered: 0,
      created: 0,
      updated: 0,
      skipped: 0,
      failed: 0,
      conflicts: 0,
      applied: 0,
      warnings: [],
      changeCursor: null,
      startedAt: new Date('2026-01-01T00:00:00.000Z'),
      completedAt: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    };
    db.runs.push(run);
    return run;
  };

  const itemsFor = (where: Record<string, any> = {}) =>
    db.items.filter(
      (i) =>
        matches(i.runId, where.runId) &&
        (where.id === undefined || matches(i.id, where.id)) &&
        matches(i.status, where.status),
    );

  const prisma: Record<string, any> = {
    connector: {
      findUnique: async ({ where, select }: { where: Record<string, any>; select?: Record<string, any> }) => {
        const row = where.workspaceId_name
          ? db.connectors.find(
              (c) => c.workspaceId === where.workspaceId_name.workspaceId && c.name === where.workspaceId_name.name,
            )
          : db.connectors.find((c) => c.id === where.id);
        if (!row) return null;
        return select ? pick(row, select) : cloneConnector(row);
      },
      findFirst: async ({ where }: { where: Record<string, any> }) => {
        const row = db.connectors.find(
          (c) => matches(c.id, where.id) && matches(c.workspaceId, where.workspaceId),
        );
        return row ? cloneConnector(row) : null;
      },
      findMany: async ({ where = {}, select }: { where?: Record<string, any>; select?: Record<string, any> } = {}) =>
        db.connectors
          .filter(
            (c) =>
              matches(c.workspaceId, where.workspaceId) &&
              matches(c.projectId, where.projectId) &&
              matches(c.kind, where.kind) &&
              matches(c.scopeId, where.scopeId) &&
              matches(c.enabled, where.enabled) &&
              matches(c.connectionId, where.connectionId) &&
              matches(c.id, where.id),
          )
          .map((c) => (select ? pick(c, select) : cloneConnector(c))),
      create: async ({ data }: { data: Record<string, any> }) => {
        if (db.connectors.some((c) => c.workspaceId === data.workspaceId && c.name === data.name)) {
          throw Object.assign(new Error('Unique constraint failed on the fields: (workspace_id, name)'), { code: 'P2002' });
        }
        const row: Record<string, any> = {
          id: data.id ?? nextId('connector'),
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
          scopeId: null,
          scopePaused: false,
          pipelineSource: 'connector',
          pipelineInherited: true,
          createdBy: null,
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
          updatedAt: new Date('2026-01-01T00:00:00.000Z'),
          ...stored(data),
        };
        db.connectors.push(row);
        return { ...row };
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, any> }) => {
        const row = db.connectors.find((c) => c.id === where.id);
        if (!row) throw new Error(`no connector ${where.id}`);
        Object.assign(row, stored(data), { updatedAt: new Date() });
        return { ...row };
      },
      updateMany: async ({ where, data }: { where: Record<string, any>; data: Record<string, any> }) => {
        let count = 0;
        for (const row of db.connectors) {
          if (!matches(row.id, where.id) || !matches(row.scopeId, where.scopeId)) continue;
          if (!matches(row.pipelineInherited, where.pipelineInherited)) continue;
          if (!matches(row.enabled, where.enabled)) continue;
          if (!matches(row.scopePaused, where.scopePaused)) continue;
          Object.assign(row, stored(data));
          count += 1;
        }
        return { count };
      },
      count: async ({ where }: { where: Record<string, any> }) =>
        db.connectors.filter(
          (c) => matches(c.scopeId, where.scopeId) && matches(c.pipelineInherited, where.pipelineInherited),
        ).length,
    },
    connectorPlugin: {
      create: async ({ data }: { data: Record<string, any> }) => {
        const clash = db.plugins.some(
          (p) => p.workspaceId === data.workspaceId && p.pluginId === data.pluginId && p.version === data.version,
        );
        if (clash) throw Object.assign(new Error('unique violation'), { code: 'P2002' });
        const row = { id: nextId('plugin'), disabledAt: null, createdAt: new Date(), ...data };
        db.plugins.push(row);
        return { ...row };
      },
      findUnique: async ({ where }: { where: Record<string, any> }) => {
        const key = where.workspaceId_pluginId_version;
        const row = key
          ? db.plugins.find(
              (p) => p.workspaceId === key.workspaceId && p.pluginId === key.pluginId && p.version === key.version,
            )
          : db.plugins.find((p) => p.id === where.id);
        if (!row) return null;
        return { ...row };
      },
      findFirst: async ({ where }: { where: Record<string, any> }) => {
        const rows = db.plugins.filter(
          (p) => matches(p.workspaceId, where.workspaceId) && matches(p.pluginId, where.pluginId) && matches(p.status, where.status),
        );
        rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || String(b.id).localeCompare(String(a.id)));
        const best = rows[0];
        if (!best) return null;
        return { ...best };
      },
      findMany: async ({ where = {} }: { where?: Record<string, any> } = {}) =>
        db.plugins.filter((p) => matches(p.workspaceId, where.workspaceId)).map((p) => ({ ...p })),
      update: async ({ where, data }: { where: { id: string }; data: Record<string, any> }) => {
        const row = db.plugins.find((p) => p.id === where.id);
        if (!row) throw new Error(`no plugin ${where.id}`);
        Object.assign(row, data);
        return { ...row };
      },
    },
    connectorRun: {
      update: async ({ where, data }: { where: { id: string }; data: Record<string, any> }) => {
        const row = db.runs.find((r) => r.id === where.id);
        if (!row) throw new Error(`no run ${where.id}`);
        Object.assign(row, data);
        return { ...row };
      },
      updateMany: async ({ where, data }: { where: Record<string, any>; data: Record<string, any> }) => {
        let count = 0;
        for (const row of db.runs) {
          if (!matches(row.id, where.id) || !matches(row.status, where.status)) continue;
          Object.assign(row, stored(data));
          count += 1;
        }
        return { count };
      },
      findUnique: async ({ where }: { where: { id: string } }) => {
        const row = db.runs.find((r) => r.id === where.id);
        if (!row) return null;
        return { ...row };
      },
      findUniqueOrThrow: async ({ where, select }: { where: { id: string }; select?: Record<string, any> }) => {
        const row = db.runs.find((r) => r.id === where.id);
        if (!row) throw new Error(`no run ${where.id}`);
        return pick(row, select);
      },
      findFirst: async ({ where }: { where: Record<string, any> }) => {
        const rows = db.runs.filter((r) => matches(r.connectorId, where.connectorId));
        rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        const latest = rows[0];
        if (!latest) return null;
        return { ...latest };
      },
    },
    connectorRunItem: {
      create: async ({ data }: { data: Record<string, any> }) => {
        if (db.items.some((i) => i.runId === data.runId && i.externalId === data.externalId)) {
          throw new Error(`duplicate item ${data.externalId}`);
        }
        const row: Record<string, any> = {
          id: nextId('item'),
          action: null,
          linkId: null,
          documentId: null,
          contentHash: null,
          error: null,
          draft: null,
          ...data,
        };
        db.items.push(row);
        return { ...row };
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, any> }) => {
        const row = db.items.find((i) => i.id === where.id);
        if (!row) throw new Error(`no item ${where.id}`);
        Object.assign(row, data);
        return { ...row };
      },
      updateMany: async ({ where, data }: { where: Record<string, any>; data: Record<string, any> }) => {
        let count = 0;
        for (const row of itemsFor(where)) {
          Object.assign(row, data);
          count += 1;
        }
        return { count };
      },
      findMany: async ({
        where = {},
        select,
        take,
      }: {
        where?: Record<string, any>;
        select?: Record<string, any>;
        take?: number;
      } = {}) => {
        let rows = itemsFor(where);
        rows = [...rows].sort(
          (a, b) => (a.depth ?? 0) - (b.depth ?? 0) || (a.position ?? 0) - (b.position ?? 0),
        );
        if (take !== undefined) rows = rows.slice(0, take);
        return rows.map((r) => pick(r, select));
      },
      count: async ({ where = {} }: { where?: Record<string, any> } = {}) => itemsFor(where).length,
    },
    connectorLink: {
      findMany: async ({ where = {} }: { where?: Record<string, any> } = {}) =>
        db.links
          .filter(
            (l) =>
              matches(l.connectorId, where.connectorId) &&
              (where.id === undefined || matches(l.id, where.id)) &&
              (where.externalId === undefined || matches(l.externalId, where.externalId)),
          )
          .map((l) => ({ ...l })),
      update: async ({ where, data }: { where: { id: string }; data: Record<string, any> }) => {
        const row = db.links.find((l) => l.id === where.id);
        if (!row) throw new Error(`no link ${where.id}`);
        Object.assign(row, data);
        return { ...row };
      },
      count: async ({ where = {} }: { where?: Record<string, any> } = {}) =>
        db.links.filter((l) => matches(l.connectorId, where.connectorId)).length,
      delete: async ({ where }: { where: Record<string, any> }) => {
        db.deletions.push({ model: 'connectorLink', where });
        return { id: where.id };
      },
      deleteMany: async ({ where }: { where: Record<string, any> }) => {
        db.deletions.push({ model: 'connectorLink', where });
        return { count: 0 };
      },
    },
    document: {
      findMany: async ({ where = {} }: { where?: Record<string, any> } = {}) =>
        db.documents
          .filter(
            (d) =>
              matches(d.workspaceId, where.workspaceId) &&
              matches(d.archivedAt, where.archivedAt) &&
              (where.id === undefined || matches(d.id, where.id)),
          )
          .map((d) => ({ id: d.id, title: d.title })),
      findFirst: async ({ where }: { where: Record<string, any> }) =>
        db.documents.find((d) => matches(d.id, where.id)) ?? null,
      create: async ({ data }: { data: Record<string, any> }) => {
        const row = { id: nextId('doc'), archivedAt: null, ...data };
        db.documents.push(row);
        return { ...row };
      },
      deleteMany: async ({ where }: { where: Record<string, any> }) => {
        db.deletions.push({ model: 'document', where });
        return { count: 0 };
      },
    },
    componentDeclaration: {
      findMany: async ({ where = {} }: { where?: Record<string, any> } = {}) =>
        db.declarations.filter((d) => matches(d.workspaceId, where.workspaceId)),
      update: async () => undefined,
    },
    codeImport: {
      findFirst: async ({ where = {} }: { where?: Record<string, any> } = {}) =>
        db.codeImports.find((i) => matches(i.connectorId, where.connectorId)) ?? null,
      findMany: async ({ where = {} }: { where?: Record<string, any> } = {}) =>
        db.codeImports.filter((i) => matches(i.connectorId, where.connectorId)),
      deleteMany: async ({ where }: { where: Record<string, any> }) => {
        db.deletions.push({ model: 'codeImport', where });
        const before = db.codeImports.length;
        db.codeImports = db.codeImports.filter((i) => !matches(i.connectorId, where.connectorId));
        return { count: before - db.codeImports.length };
      },
      createMany: async ({ data }: { data: Array<Record<string, any>> }) => {
        db.codeImports.push(...data.map((row) => ({ ...row })));
        return { count: data.length };
      },
    },
    codeFile: {
      findMany: async ({ where = {} }: { where?: Record<string, any> } = {}) =>
        db.codeFiles.filter((f) => matches(f.connectorId, where.connectorId)),
      deleteMany: async ({ where }: { where: Record<string, any> }) => {
        const before = db.codeFiles.length;
        db.codeFiles = db.codeFiles.filter((f) => !matches(f.connectorId, where.connectorId));
        return { count: before - db.codeFiles.length };
      },
      createMany: async ({ data }: { data: Array<Record<string, any>> }) => {
        db.codeFiles.push(...data.map((row) => ({ ...row })));
        return { count: data.length };
      },
    },
    connection: {
      findUnique: async ({ where, select }: { where: { id: string }; select?: Record<string, any> }) => {
        const row = db.connections.find((c) => c.id === where.id);
        if (!row) return null;
        return select ? pick(row, select) : { ...row };
      },
    },
    project: {
      findFirst: async ({ where }: { where: { id: string; workspaceId?: string } }) => {
        const row = db.projects.find(
          (p) => p.id === where.id && (!where.workspaceId || p.workspaceId === where.workspaceId),
        );
        if (!row) return null;
        return { id: row.id, name: row.name };
      },
    },
    connectorScope: {
      findUnique: async ({
        where,
        select,
        include,
      }: {
        where: { id: string };
        select?: Record<string, any>;
        include?: Record<string, any>;
      }) => {
        const row = db.scopes.find((s) => s.id === where.id);
        if (!row) return null;
        if (include) {
          return {
            ...row,
            connection: db.connections.find((c) => c.id === row.connectionId) ?? null,
            project: db.projects.find((p) => p.id === row.projectId) ?? null,
          };
        }
        return select ? pick(row, select) : { ...row };
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, any> }) => {
        const row = db.scopes.find((s) => s.id === where.id);
        if (!row) throw new Error(`no scope ${where.id}`);
        Object.assign(row, stored(data));
        return { ...row };
      },
      findMany: async () => db.scopes.map((s) => ({ ...s })),
    },
    connectorScopeRun: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        const row = db.scopeRuns.find((r) => r.id === where.id);
        if (!row) return null;
        return { ...row };
      },
      updateMany: async ({ where, data }: { where: Record<string, any>; data: Record<string, any> }) => {
        let count = 0;
        for (const row of db.scopeRuns) {
          if (!matches(row.id, where.id) || !matches(row.status, where.status)) continue;
          Object.assign(row, data);
          count += 1;
        }
        return { count };
      },
    },
    $transaction: async (arg: unknown) =>
      typeof arg === 'function' ? (arg as (tx: unknown) => Promise<unknown>)(prisma) : Promise.all(arg as Promise<unknown>[]),
    // `addToRun` (#810) is one tagged-template UPDATE; the fake applies the same
    // counters and appends the same warning objects the SQL's jsonb_agg would.
    $executeRaw: async (_strings: TemplateStringsArray, ...values: unknown[]) => {
      const [created, updated, skipped, failed, conflicts, applied] = values as number[];
      const appended = JSON.parse(values[6] as string) as Array<Record<string, unknown>>;
      const run = db.runs.find((r) => r.id === values[values.length - 1]);
      if (!run) return 0;
      run.created += created;
      run.updated += updated;
      run.skipped += skipped;
      run.failed += failed;
      run.conflicts += conflicts;
      run.applied += applied;
      run.warnings = [...run.warnings, ...appended].slice(0, 200);
      return 1;
    },
  };
  db.prisma = prisma;
  return db;
}

// --- the writer's world -------------------------------------------------------

function connectorRow(over: Record<string, any> = {}): Record<string, any> {
  return {
    id: CONNECTOR,
    workspaceId: WS,
    kind: 'codebase',
    name: 'acme/fixture · Product',
    enabled: true,
    config: {
      repoUrl: 'https://github.com/acme/fixture',
      branch: 'main',
      wiki: 'on',
      wikiEffort: 'low',
      changelog: 'on',
      apiSpecs: 'openapi.yaml',
    },
    pipeline: JSON.parse(JSON.stringify(STORED_PIPELINE)),
    pipelineSource: 'connector',
    pipelineInherited: true,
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
    connectionId: null,
    ownerDocumentId: null,
    scopeId: null,
    scopePaused: false,
    createdBy: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...over,
  };
}

const connectionRow = (over: Record<string, any> = {}) => ({
  id: CONN_APP,
  workspaceId: WS,
  provider: 'github',
  method: 'app',
  site: null,
  externalRef: '42',
  credentialId: null,
  accountId: '42',
  accountLabel: 'acme',
  accountAvatarUrl: null,
  createdBy: null,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  ...over,
});

const scopeRow = (over: Record<string, any> = {}) => ({
  id: SCOPE,
  workspaceId: WS,
  connectionId: CONN_APP,
  kind: 'codebase',
  projectId: PROJECT,
  parentId: null,
  category: 'other',
  provider: 'github',
  scopeType: 'org',
  externalId: 'acme',
  recursive: false,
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

const scopeRunRow = (over: Record<string, any> = {}) => ({
  id: SCOPE_RUN,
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

function configValues(): Record<string, unknown> {
  return {
    SETTINGS_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    CONNECTOR_ALLOW_PRIVATE_URLS: false,
    WEB_SOURCES_ENABLED: false,
    WEB_SOURCE_ALLOW_PRIVATE: false,
    CONNECTOR_DEBUG: false,
    CONNECTOR_PLUGIN_SCRIPTS: true,
    CONNECTOR_PLUGIN_TIMEOUT_MS: 5_000,
    ARCHIVE_MAX_INFLATED_BYTES: 10_000_000,
    WIKI_MAX_EFFORT: 'medium',
    WIKI_DIAGRAM_MAX_NODES: 40,
    WIKI_HIGH_EFFORT_MAX_TOOL_CALLS: 5,
    CHANGELOG_MAX_RELEASES: 10,
    CHANGELOG_MAX_COMMITS_PER_RELEASE: 500,
    CONNECTOR_SYNC_MAX_ITEMS: 200,
    CONNECTOR_SYNC_BATCH: 50,
    CONNECTOR_SCHEDULE_ENABLED: false,
  };
}

interface GateOptions {
  connector?: Record<string, any>;
  repo?: FixtureRepoOptions;
}

/**
 * One booted world: the real service graph over a stateful database, with the
 * archive seam answering the fixture repository the case named.
 */
async function openGate(options: GateOptions = {}) {
  const db = createDb();
  db.connectors.push(connectorRow(options.connector));
  db.projects.push({ id: PROJECT, workspaceId: WS, name: 'Product' });

  const values = configValues();
  const configService = { get: (key: string) => values[key] };

  const agents = {
    resolve: async () => ({ enabled: false, config: { enabled: false }, instructions: '', missing: [] }),
  };
  const chat = { chat: vi.fn(async () => 'prose') };
  const aiUsage = { assertWithinBudget: async () => undefined };
  const adapter = new CodebaseAdapter(
    new TreeSitterService(),
    agents as never,
    chat as never,
    aiUsage as never,
    configService as never,
  );
  const registry = { resolve: (kind: string) => (kind === 'codebase' ? adapter : null) };
  const projects = {
    requireProjectInWorkspace: async (projectId: string, workspaceId: string) => {
      const row = db.projects.find((p) => p.id === projectId && p.workspaceId === workspaceId);
      if (!row) throw new Error(`project ${projectId} is not in ${workspaceId}`);
      return row;
    },
  };
  const githubApp = { installationToken: vi.fn(async () => 'ghs_installation') };

  const moduleRef = await Test.createTestingModule({
    imports: [PluginResolverModule],
    providers: [
      { provide: PrismaService, useValue: db.prisma },
      { provide: ConfigService, useValue: configService },
      { provide: (await import('../src/connectors/adapters/connector.registry.js')).ConnectorRegistry, useValue: registry },
      { provide: (await import('../src/projects/projects.service.js')).ProjectsService, useValue: projects },
      { provide: (await import('../src/connectors/github/github-app.service.js')).GithubAppService, useValue: githubApp },
      { provide: (await import('../src/embeds/figma-oauth.service.js')).FigmaOauthService, useValue: {} },
      { provide: (await import('../src/connectors/source-settings.service.js')).SourceSettingsService, useValue: null },
      ConnectorsService,
      ConnectorPluginsService,
      { provide: CONNECTOR_PLUGINS_SERVICE, useExisting: ConnectorPluginsService },
    ],
  }).compile();

  const connectors = moduleRef.get(ConnectorsService);
  const plugins = moduleRef.get(ConnectorPluginsService);
  const resolver = moduleRef.get<ConnectorPluginResolver>(CONNECTOR_PLUGIN_RESOLVER);
  const latestResolver = moduleRef.get<ConnectorPluginLatestResolver>(CONNECTOR_PLUGIN_LATEST_RESOLVER);

  const graph = {
    replaceCodeFacts: vi.fn(async ({ edges }: { edges: unknown[] }) => edges.length),
  };
  const events = { publish: vi.fn(async () => undefined) };
  const discovery = new ConnectorDiscoveryService(db.prisma as never, configService as never);
  const acl = new ConnectorAclService(db.prisma as never, configService as never, connectors, {} as never, {} as never);
  const staging = new ConnectorStagingService(
    db.prisma as never,
    {} as never,
    {} as never,
    acl,
    {} as never,
    {} as never,
  );
  const codeImports = new CodeImportsService(db.prisma as never);
  const components = new ComponentsService(
    db.prisma as never,
    graph as never,
    {} as never,
    configService as never,
    resolver,
    latestResolver,
  );
  const sync = new ConnectorSyncService(
    db.prisma as never,
    configService as never,
    connectors,
    discovery,
    staging,
    {} as never,
    events as never,
    codeImports,
    components,
    {} as never,
  );
  const scopes = new ConnectorScopesService(db.prisma as never, {} as never);
  const reconciler = new ConnectorScopeReconciler(db.prisma as never, configService as never, connectors, githubApp as never);

  let current: RepoArchive = fixtureRepoArchive(options.repo);
  download.mockImplementation(async () => current);
  downloadAtCommit.mockImplementation(async () => current);
  downloadAtTag.mockImplementation(async () => ({ ...current, branch: 'v1.0.0', headSha: null }));
  routeGitHub();

  const row = db.connectors[0]!;

  /**
   * One pull's discovery passes, stopped the moment the run switches to
   * `fetching`: every unit the effective pipeline yields is a `connector_run_items`
   * row, and the graph rebuild (`ComponentsService.rebuildConnector`) has run.
   */
  async function pull(): Promise<{ run: Record<string, any>; items: Array<Record<string, any>> }> {
    const run = db.newRun();
    for (let slice = 0; slice < 16; slice += 1) {
      await sync.run(row as never, run as never);
      if (run.phase === 'fetching') break;
    }
    return { run, items: db.items.filter((item) => item.runId === run.id) };
  }

  /** A pull driven through staging and applying to its end — the second-sync case where every item is unchanged. */
  async function pullToCompletion(): Promise<{ run: Record<string, any>; items: Array<Record<string, any>> }> {
    const run = db.newRun();
    for (let slice = 0; slice < 32; slice += 1) {
      const step = await sync.run(row as never, run as never);
      if (step.done) break;
    }
    return { run, items: db.items.filter((item) => item.runId === run.id) };
  }

  /** The links a first applied pull would leave, written from a run's own staged versions. */
  function seedLinksFrom(items: Array<Record<string, any>>): void {
    for (const [index, item] of items.entries()) {
      const documentId = `doc-${index}`;
      db.documents.push({ id: documentId, workspaceId: WS, title: item.title, archivedAt: null });
      db.links.push({
        id: `link-${index}`,
        connectorId: CONNECTOR,
        externalId: item.externalId,
        externalTitle: item.title,
        externalVersion: item.externalVersion,
        externalUrl: null,
        contentHash: 'seed',
        documentId,
        revisionId: null,
        lastPulledAt: null,
        lastPushedAt: null,
        aclHash: null,
      });
    }
  }

  async function publish(plugin: FixturePlugin): Promise<{ summary: unknown; entry: Uint8Array; checksum: string }> {
    const version = plugin.version ?? '1.0.0';
    const entry = fixturePluginEntry(plugin.entryFile);
    const checksum = sha256(entry);
    const summary = await plugins.approve(
      { workspaceId: WS, connectorId: CONNECTOR, pluginId: plugin.id, version, commit: FIXTURE_COMMIT, checksum },
      'admin-1',
    );
    return { summary, entry, checksum };
  }

  function setRepo(repo: FixtureRepoOptions): void {
    current = fixtureRepoArchive(repo);
  }

  return {
    db,
    connectors,
    scopes,
    reconciler,
    pull,
    pullToCompletion,
    seedLinksFrom,
    publish,
    setRepo,
  };
}

/** `id → externalVersion` for one pull's run items. */
function versionsOf(items: Array<Record<string, any>>): Record<string, string | null> {
  return Object.fromEntries(items.map((item) => [item.externalId as string, item.externalVersion as string | null]));
}

/** The warnings a run row carries, as plain strings. */
function warningTexts(run: Record<string, any>): string[] {
  return (run.warnings as Array<{ message: string }>).map((warning) => warning.message);
}

beforeEach(() => {
  vi.clearAllMocks();
  download.mockReset();
  downloadAtCommit.mockReset();
  downloadAtTag.mockReset();
  mockFetch.mockReset();
});

// --- the acceptance table -----------------------------------------------------

interface AcceptanceCase {
  criterion: string;
  check: () => Promise<void>;
}

const CHANGELOG_DISABLED = pipelineFile([
  'knowledge.repo-map',
  'knowledge.wiki',
  'knowledge.api-specs',
  'knowledge.imports',
]);

const WIKI_FILE = (sections: string) =>
  [
    'version: 1',
    'parsers:',
    '  - id: knowledge.repo-map',
    '  - id: knowledge.wiki',
    '    config:',
    `      sections: ${sections}`,
    '      effort: low',
    '  - id: knowledge.changelog',
    '  - id: knowledge.api-specs',
    '  - id: knowledge.imports',
    'builders:',
    '  - id: knowledge.component-usage',
    '',
  ].join('\n');

const ACCEPTANCE: AcceptanceCase[] = [
  {
    criterion: 'a repository file that disables knowledge.changelog stages no release unit and leaves the rest unchanged',
    check: async () => {
      const base = await openGate();
      const baseline = await base.pull();
      expect(baseline.items.some((i) => i.externalId.startsWith('changelog'))).toBe(true);

      const g = await openGate({ repo: { pipeline: CHANGELOG_DISABLED } });
      const shaped = await g.pull();
      expect(shaped.items.some((i) => i.externalId.startsWith('changelog'))).toBe(false);
      // Narrowing is the point of the file: no warning for the parser it disabled.
      expect(warningTexts(shaped.run)).toEqual([]);
      // Every other unit is the same page, byte for byte. The overview names the
      // changelog hub so its own body moved; nothing else did.
      const before = versionsOf(baseline.items);
      const after = versionsOf(shaped.items);
      const unchanged = Object.keys(before)
        .filter((id) => id !== 'overview' && !id.startsWith('changelog'))
        .sort();
      expect(Object.keys(after).filter((id) => id !== 'overview').sort()).toEqual(unchanged);
      for (const id of unchanged) {
        expect(after[id], id).toBe(before[id]);
      }
    },
  },
  {
    criterion: 'a file that adds a parser the connector did not select is refused with a warning and the selection wins',
    check: async () => {
      const pipeline = {
        version: 1,
        parsers: STORED_PIPELINE.parsers.filter((p) => p.id !== 'knowledge.wiki' && p.id !== 'knowledge.changelog'),
        builders: STORED_PIPELINE.builders,
      };
      const g = await openGate({
        connector: { pipeline },
        repo: { pipeline: pipelineFile(['knowledge.repo-map', 'knowledge.wiki', 'knowledge.api-specs', 'knowledge.imports']) },
      });
      const { run, items } = await g.pull();
      expect(items.some((i) => i.externalId.startsWith('wiki:'))).toBe(false);
      expect(items.some((i) => i.externalId === 'module:apps/api')).toBe(true);
      const warnings = warningTexts(run);
      expect(warnings.some((w) => w.includes('knowledge.wiki') && w.includes('does not select it'))).toBe(true);
    },
  },
  {
    criterion: 'an invalid or oversized repository file is a run warning and the pull still stages the connector pipeline',
    check: async () => {
      const base = await openGate();
      const baseline = await base.pull();

      for (const [reason, body] of [
        ['not valid YAML', 'parsers: [not: valid: yaml'],
        ['larger than', `${'# a comment line padding the file past the cap\n'.repeat(2000)}`],
      ] as const) {
        const g = await openGate({ repo: { pipeline: body } });
        const { run, items } = await g.pull();
        expect(warningTexts(run).some((w) => w.includes('.knowledge/pipeline.yml') && w.includes(reason))).toBe(true);
        // The connector's own pipeline staged exactly as without any file.
        expect(versionsOf(items)).toEqual(versionsOf(baseline.items));
      }
    },
  },
  {
    criterion: 'editing the repository file re-derives only the units whose inputs it changed',
    check: async () => {
      const g = await openGate({ repo: { pipeline: WIKI_FILE('[overview, architecture, modules]') } });
      const before = await g.pull();
      g.setRepo({ pipeline: WIKI_FILE('[overview, architecture, modules, data-flow]') });
      const after = await g.pull();

      const beforeVersions = versionsOf(before.items);
      const afterVersions = versionsOf(after.items);
      // The wiki's own pages moved (a new section, and the applied salt over the selection).
      expect(afterVersions['wiki:data-flow']).toBeDefined();
      expect(afterVersions['wiki:architecture']).not.toBe(beforeVersions['wiki:architecture']);
      // Nothing the file did not touch moved: the module pages, the spec page and the release notes.
      for (const id of ['module:apps/api', 'module:packages/core', 'spec:openapi.yaml', 'changelog']) {
        expect(beforeVersions[id], id).toBeDefined();
        expect(afterVersions[id], id).toBe(beforeVersions[id]);
      }
    },
  },
  {
    criterion: "a disabled parser's existing links and pages are untouched",
    check: async () => {
      const g = await openGate({ repo: { pipeline: CHANGELOG_DISABLED } });
      g.db.links.push({
        id: 'link-releases',
        connectorId: CONNECTOR,
        externalId: 'changelog',
        externalTitle: 'Releases',
        externalVersion: 'v1',
        externalUrl: null,
        contentHash: 'old',
        documentId: 'doc-releases',
        revisionId: 'rev-1',
        lastPulledAt: null,
        lastPushedAt: null,
        aclHash: null,
      });
      g.db.documents.push({ id: 'doc-releases', workspaceId: WS, title: 'Releases', archivedAt: null });

      const { items } = await g.pull();
      expect(items.some((i) => i.externalId.startsWith('changelog'))).toBe(false);
      expect(g.db.links.find((l) => l.id === 'link-releases')).toMatchObject({ documentId: 'doc-releases', contentHash: 'old' });
      expect(g.db.documents.find((d) => d.id === 'doc-releases')).toMatchObject({ title: 'Releases', archivedAt: null });
      // Nothing asked Postgres to delete a page or a link the parser used to own.
      expect(g.db.deletions.filter((d) => d.model === 'document' || d.model === 'connectorLink')).toEqual([]);
    },
  },
  {
    criterion: 'a pull reports a repository plugin candidate, an unapproved plugin warns and does not run, and publish-then-select stages its units',
    check: async () => {
      const plugin: FixturePlugin = { id: 'acme.echo', kind: 'parser' };
      const entry = fixturePluginEntry();
      const checksum = sha256(entry);
      const file = pipelineFile(['knowledge.repo-map', 'knowledge.api-specs', 'knowledge.imports', 'acme.echo']);

      // The connector does not let the repository choose plugins: refused, nothing asked.
      const closed = await openGate({
        connector: { pipelineSource: 'connector' },
        repo: { pipeline: file, plugin },
      });
      const refused = await closed.pull();
      expect(refused.items.some((i) => i.externalId === 'echo-1')).toBe(false);
      expect(warningTexts(refused.run).some((w) => w.includes('acme.echo') && w.includes('does not let the repository choose plugins'))).toBe(true);
      // The pull still reports what the repository ships: the candidate and its checksum, never run.
      const reported = warningTexts(refused.run);
      expect(reported.some((w) => w.includes('1 plugin(s) found') && w.includes('0 installed, 1 not installed'))).toBe(true);
      expect(reported.some((w) => w.includes('acme.echo@1.0.0') && w.includes(checksum) && w.includes('not installed'))).toBe(true);

      // pipelineSource: 'repo' — the entry is honoured, but nothing is approved yet.
      const g = await openGate({
        connector: { pipelineSource: 'repo' },
        repo: { pipeline: file, plugin },
      });
      const unapproved = await g.pull();
      expect(unapproved.items.some((i) => i.externalId === 'echo-1')).toBe(false);
      expect(warningTexts(unapproved.run).some((w) => w.includes('acme.echo') && w.includes('no approved version'))).toBe(true);

      // An admin publishes the exact id@version through the real approval service.
      const { summary } = await g.publish(plugin);
      expect(summary).toMatchObject({ pluginId: 'acme.echo', version: '1.0.0', status: 'approved' });

      const selected = await g.pull();
      const echo = selected.items.find((i) => i.externalId === 'echo-1');
      expect(echo).toBeDefined();
      // The plugin's version is the host's salt over the archive, its identity,
      // and the applied-selection salt the repository file's entry earned.
      const salt = `pipeline:${pipelineHash({
        source: 'explicit',
        parsers: [{ id: 'acme.echo', version: '1.0.0', config: {} }],
        builders: [],
      })}`;
      expect(echo?.externalVersion).toBe(
        unitInputHash(fixtureRepoArchive({ pipeline: file, plugin }).files, [], [
          'plugin:acme.echo@1.0.0',
          'echo-1',
          salt,
        ]),
      );
      const after = warningTexts(selected.run);
      expect(after.some((w) => w.includes('1 plugin(s) found') && w.includes('1 installed, 0 not installed'))).toBe(true);
      expect(after.some((w) => w.includes('acme.echo') && w.includes('did not run'))).toBe(false);
    },
  },
  {
    criterion: 'a scope template reaches a new child through the reconciler',
    check: async () => {
      const template = {
        version: 1,
        parsers: [{ id: 'knowledge.repo-map', version: 1, config: {} }],
        builders: [{ id: 'knowledge.component-usage', version: 1, config: {} }],
      };
      const g = await openGate({
        connector: { name: 'acme/unrelated · Product', config: { repoUrl: 'https://github.com/acme/unrelated' } },
      });
      g.db.connections.push(connectionRow());
      g.db.scopes.push(
        scopeRow({
          pipeline: template,
          settings: { syncMode: 'auto', conflict: 'manual', syncIntervalMinutes: null, aclMode: 'off', subdir: null, pipelineSource: 'repo' },
        }),
      );
      g.db.scopeRuns.push(scopeRunRow());

      await g.reconciler.run(SCOPE_RUN);

      const child = g.db.connectors.find((c) => c.scopeId === SCOPE);
      expect(child).toBeDefined();
      expect(child).toMatchObject({
        kind: 'codebase',
        projectId: PROJECT,
        scopeId: SCOPE,
        pipeline: template,
        pipelineInherited: true,
        pipelineSource: 'repo',
      });
      expect(g.db.scopeRuns[0]).toMatchObject({ status: 'succeeded', added: 1 });
    },
  },
  {
    criterion: 'an edited child keeps its own pipeline when the scope template is applied',
    check: async () => {
      const template = {
        version: 1,
        parsers: [{ id: 'knowledge.repo-map', version: 1, config: {} }],
        builders: [],
      };
      const own = {
        version: 1,
        parsers: [
          { id: 'knowledge.repo-map', version: 1, config: {} },
          { id: 'knowledge.api-specs', version: 1, config: { globs: ['openapi.yaml'] } },
        ],
        builders: [],
      };
      const g = await openGate();
      g.db.scopes.push(scopeRow({ pipeline: template }));
      g.db.connectors[0] = { ...g.db.connectors[0], scopeId: SCOPE, pipeline: template, pipelineInherited: true };
      g.db.connectors.push(
        connectorRow({
          id: '44444444-4444-4444-8444-444444444442',
          name: 'acme/edited · Product',
          scopeId: SCOPE,
          pipeline: template,
          pipelineInherited: true,
        }),
      );

      // Editing the child directly is the override.
      await g.connectors.setPipeline('44444444-4444-4444-8444-444444444442', { pipeline: own });
      const edited = g.db.connectors.find((c) => c.id === '44444444-4444-4444-8444-444444444442')!;
      expect(edited.pipelineInherited).toBe(false);

      const result = await g.scopes.applyPipeline(SCOPE);
      expect(result).toEqual({ updated: 1, skipped: 1 });
      expect(edited.pipeline).toEqual(own);
      expect(edited.pipelineInherited).toBe(false);
    },
  },
  {
    criterion: 'apply to children without an override changes only the inheriting children of that scope',
    check: async () => {
      const template = {
        version: 1,
        parsers: [{ id: 'knowledge.repo-map', version: 1, config: {} }],
        builders: [],
      };
      const old = { version: 1, parsers: [{ id: 'knowledge.repo-map', version: 1, config: {} }], builders: [] };
      const other = { version: 1, parsers: [], builders: [] };
      const g = await openGate();
      g.db.scopes.push(scopeRow({ pipeline: template }));
      g.db.connectors[0] = { ...g.db.connectors[0], scopeId: SCOPE, pipeline: old, pipelineInherited: true };
      g.db.connectors.push(
        connectorRow({
          id: '44444444-4444-4444-8444-444444444443',
          name: 'acme/other-scope · Product',
          scopeId: OTHER_SCOPE,
          pipeline: other,
          pipelineInherited: true,
        }),
        connectorRow({
          id: '44444444-4444-4444-8444-444444444444',
          name: 'acme/unscoped · Product',
          scopeId: null,
          pipeline: old,
          pipelineInherited: true,
        }),
      );

      const result = await g.scopes.applyPipeline(SCOPE);
      expect(result).toEqual({ updated: 1, skipped: 0 });
      const child = (id: string) => g.db.connectors.find((c) => c.id === id)!;
      expect(child(CONNECTOR).pipeline).toEqual(template);
      expect(child('44444444-4444-4444-8444-444444444443').pipeline).toEqual(other);
      expect(child('44444444-4444-4444-8444-444444444444').pipeline).toEqual(old);
    },
  },
  {
    criterion: 'the pipeline round-trips through the API, the effective view shows the narrowed result and an unknown version is refused before save',
    check: async () => {
      const g = await openGate({ repo: { pipeline: CHANGELOG_DISABLED } });
      const saved = await g.connectors.setPipeline(CONNECTOR, { pipeline: STORED_PIPELINE });
      expect(saved.id).toBe(CONNECTOR);
      expect(g.db.connectors[0]?.pipeline).toEqual(STORED_PIPELINE);

      const effective = await g.connectors.effectivePipeline(CONNECTOR);
      expect(effective.error).toBeNull();
      expect(effective.stored).toEqual(STORED_PIPELINE);
      expect(effective.effective.parsers.map((p) => p.id)).toEqual([
        'knowledge.repo-map',
        'knowledge.wiki',
        'knowledge.api-specs',
        'knowledge.imports',
      ]);
      expect(effective.repoSteering?.disabledParsers).toContain('knowledge.changelog');
      expect(effective.warnings).toEqual([]);

      const refused = validateConnectorPipeline({
        version: 1,
        parsers: [{ id: 'knowledge.repo-map', version: 2, config: {} }],
        builders: [],
      });
      expect(refused).toEqual({ ok: false, reason: 'pipeline-unknown-version:knowledge.repo-map@2' });
    },
  },
];

describe.each(ACCEPTANCE)('phase 7 acceptance: $criterion', ({ check }) => {
  it('holds through the real worker path', async () => {
    await check();
  });
});

// --- determinism and the migration -------------------------------------------

describe('phase 7 gate: determinism and rollback (#1739)', () => {
  it('re-runs the same archive and approvals byte-identically, and a second sync stages nothing', async () => {
    const plugin: FixturePlugin = { id: 'acme.echo', kind: 'parser' };
    const repo: FixtureRepoOptions = {
      plugin,
      pipeline: pipelineFile(['knowledge.repo-map', 'knowledge.api-specs', 'knowledge.imports', 'acme.echo']),
    };
    const g = await openGate({ connector: { pipelineSource: 'repo' }, repo });
    await g.publish(plugin);

    const first = await g.pull();
    // The same archive and approvals, a second context: every unit version is the same string.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await g.pull();
    expect(versionsOf(second.items)).toEqual(versionsOf(first.items));
    expect(second.items.find((i) => i.externalId === 'echo-1')?.externalVersion).toBe(
      first.items.find((i) => i.externalId === 'echo-1')?.externalVersion,
    );

    // A second sync over the links the first pull would have applied: every item
    // is unchanged by its version marker, and nothing is staged or written.
    g.seedLinksFrom(first.items);
    const documentsBefore = g.db.documents.length;
    const third = await g.pullToCompletion();
    expect(third.items.length).toBe(first.items.length);
    expect(third.items.every((item) => item.status === 'unchanged')).toBe(true);
    expect(third.run.skipped).toBe(first.items.length);
    expect(third.run.applied).toBe(0);
    expect(third.run.created).toBe(0);
    expect(g.db.documents.length).toBe(documentsBefore);
  });

  it('keeps the connectors migration additive: the previous image ignores the two new columns and keeps syncing', () => {
    const sql = readFileSync(
      join(import.meta.dirname, '..', 'prisma', 'migrations', '20270223160000_pipeline_steering', 'migration.sql'),
      'utf8',
    );
    // Additive only: two columns with defaults, no rewrite or destructive statement.
    expect(sql).toMatch(/ADD COLUMN "pipeline_source" TEXT NOT NULL DEFAULT 'connector'/);
    expect(sql).toMatch(/ADD COLUMN "pipeline_inherited" BOOLEAN NOT NULL DEFAULT true/);
    const statements = sql
      .split('\n')
      .filter((line: string) => !line.trim().startsWith('--'))
      .join('\n')
      .split(';')
      .map((statement: string) => statement.trim())
      .filter((statement: string) => statement.length > 0);
    expect(statements.length).toBeGreaterThan(0);
    for (const statement of statements) {
      expect(statement).toMatch(/^ALTER TABLE "connectors"\s+ADD COLUMN/);
      expect(statement).not.toMatch(/\b(DROP|UPDATE|DELETE|TRUNCATE|ALTER COLUMN)\b/i);
    }
  });
});
