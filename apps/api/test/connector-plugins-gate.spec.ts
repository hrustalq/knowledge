import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NotFoundException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import {
  CONNECTOR_PLUGIN_API_VERSION,
  type ConnectorPluginCapabilities,
  type ConnectorPluginKind,
  type ConnectorPluginManifest,
} from '@knowledge/contracts';

/**
 * The phase 6.4 gate (#1732, docs/features/91 § Plugins, § Verification): the
 * 6.2 escape/limit corpus and determinism driven through the **real worker
 * path**, not a fake resolver and not `runPlugin` directly.
 *
 * What is real here: `PluginResolverModule`'s factory (the `{ strict: false }`
 * token lookup, decision D1), `ConnectorPluginsService` (approval writes the
 * bytes, `resolveApproved` reads them), `ConnectorsService.contextFor` (closes
 * the workspace-scoped `resolvePlugin`), `CodebaseAdapter` and its
 * `PipelineHost`, and `ComponentsService.rebuildConnector` for the builder
 * slot. What is faked: the Prisma client (stateful over the rows it is asked
 * about, so a dropped `where` fails rather than passes), the archive download
 * seam, and the tree-sitter/agent collaborators none of these cases touch.
 *
 * Every case is an acceptance criterion of the gate: the whole corpus is a
 * warning naming `id@version` with no staged unit or edge and the process
 * lives on; a deterministic plugin re-runs byte-identically; the gate off
 * executes nothing and asks nothing; and the plugin migration is additive, so
 * the previous image never reads the table.
 */
vi.mock('../src/common/safe-fetch.js', () => ({ safeFetch: vi.fn() }));
vi.mock('../src/connectors/adapters/repo-archive.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/connectors/adapters/repo-archive.js')>();
  return { ...real, downloadRepoArchive: vi.fn(), downloadRepoArchiveAtCommit: vi.fn() };
});

const archive = await import('../src/connectors/adapters/repo-archive.js');
const { ConfigService } = await import('@nestjs/config');
const { Test } = await import('@nestjs/testing');
const { PrismaService } = await import('../src/prisma/prisma.service.js');
const { ConnectorsService } = await import('../src/connectors/connectors.service.js');
const { ConnectorPluginsService } = await import('../src/connectors/connector-plugins.service.js');
const { PluginResolverModule, CONNECTOR_PLUGIN_RESOLVER, CONNECTOR_PLUGINS_SERVICE } = await import(
  '../src/connectors/plugin-resolver.module.js'
);
const { ConnectorRegistry } = await import('../src/connectors/adapters/connector.registry.js');
const { ProjectsService } = await import('../src/projects/projects.service.js');
const { GithubAppService } = await import('../src/connectors/github/github-app.service.js');
const { FigmaOauthService } = await import('../src/embeds/figma-oauth.service.js');
const { SourceSettingsService } = await import('../src/connectors/source-settings.service.js');
const { CodebaseAdapter } = await import('../src/connectors/adapters/codebase.adapter.js');
const { TreeSitterService } = await import('../src/connectors/adapters/tree-sitter.service.js');
const { ComponentsService } = await import('../src/components/components.service.js');
const { unitInputHash } = await import('../src/connectors/adapters/repo-map.js');
const { I18nJsonLoader, I18nModule } = await import('nestjs-i18n');
const { I18nRegistry } = await import('../src/i18n/t.js');

type RepoArchive = import('../src/connectors/adapters/repo-archive.js').RepoArchive;
type ConnectorPluginResolver = import('../src/connectors/plugin-resolver.module.js').ConnectorPluginResolver;
type ConnectorContext = import('../src/connectors/adapters/connector.types.js').ConnectorContext;
type ExternalRef = import('../src/connectors/adapters/connector.types.js').ExternalRef;
type CodeEdge = import('../src/graph/code-edge.js').CodeEdge;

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

const download = vi.mocked(archive.downloadRepoArchive);
const downloadAtCommit = vi.mocked(archive.downloadRepoArchiveAtCommit);

const FIXTURES = join(import.meta.dirname, 'fixtures', 'plugins');
const enc = new TextEncoder();

const WS = '11111111-1111-4111-8111-111111111111';
const CONNECTOR = '44444444-4444-4444-8444-444444444444';
const COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

function fixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURES, name)));
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const CAPABILITIES: Record<ConnectorPluginKind, ConnectorPluginCapabilities> = {
  parser: { units: true },
  builder: { edges: true },
  both: { units: true, edges: true },
};

function manifestFor(
  id: string,
  version: string,
  kind: ConnectorPluginKind,
  capabilities: ConnectorPluginCapabilities,
): ConnectorPluginManifest {
  return {
    id,
    version,
    kind,
    apiVersion: CONNECTOR_PLUGIN_API_VERSION,
    entry: 'index.js',
    config: [],
    capabilities,
    description: 'a fixture plugin for the phase gate',
  };
}

interface PackageSpec {
  pluginId: string;
  version?: string;
  kind: ConnectorPluginKind;
  fixtureName: string;
}

/**
 * The repository archive a run reads: ordinary source files plus the plugin's
 * package at `.knowledge/plugins/<id>/` — the layout discovery scans and the
 * approval route reads.
 */
function archiveFor(spec: PackageSpec): RepoArchive {
  const version = spec.version ?? '1.0.0';
  const entry = fixture(spec.fixtureName);
  const manifest = manifestFor(spec.pluginId, version, spec.kind, CAPABILITIES[spec.kind]);
  const files = new Map<string, Uint8Array>([
    ['package.json', enc.encode(JSON.stringify({ name: 'demo', private: true }))],
    ['src/widget.ts', enc.encode('export const widget = 1;\n')],
    [`.knowledge/plugins/${spec.pluginId}/plugin.json`, enc.encode(JSON.stringify(manifest))],
    [`.knowledge/plugins/${spec.pluginId}/index.js`, entry],
  ]);
  return { files, skipped: { oversize: 0, binary: 0 }, branch: 'main', headSha: COMMIT };
}

function connectorRow() {
  return {
    id: CONNECTOR,
    workspaceId: WS,
    kind: 'codebase',
    name: 'acme/site · Product',
    enabled: true,
    config: { repoUrl: 'https://github.com/acme/site' },
    pipeline: null as unknown,
    projectId: '66666666-6666-4666-8666-666666666666',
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
  };
}

/** A stored pipeline with one parser selection, the shape `PUT :id/pipeline` stores. */
function parserPipeline(id: string, version = '1.0.0') {
  return { version: 1, parsers: [{ id, version, config: {} }], builders: [] };
}

/** A stored pipeline with one builder selection. */
function builderPipeline(id: string, version = '1.0.0') {
  return { version: 1, parsers: [], builders: [{ id, version, config: {} }] };
}

interface BuilderFacts {
  declarations?: Array<Record<string, unknown>>;
  links?: Array<{ externalId: string; documentId: string }>;
  docs?: Array<{ id: string; title: string }>;
}

interface GateOptions extends BuilderFacts {
  gate?: boolean;
  timeoutMs?: number;
}

/**
 * The stateful Prisma the gate runs over: the `connector_plugins` table the
 * approval service writes and resolves (compound unique and workspace filter
 * applied the way PostgreSQL applies them), the connector rows, and the reads
 * the builder pass makes — empty unless a case seeds them.
 */
function fakePrisma(connector: ReturnType<typeof connectorRow>, facts: BuilderFacts) {
  const plugins: Array<Record<string, unknown>> = [];
  const links = facts.links ?? [];
  const docs = facts.docs ?? [];
  let seq = 0;

  // Prisma hands out a fresh parse of the JSON columns on every query; a shared
  // `config` reference would also share repo-archive's per-context download cache.
  const connectorCopy = () =>
    connector.pipeline === null
      ? { ...connector, config: { ...connector.config } }
      : { ...connector, config: { ...connector.config }, pipeline: JSON.parse(JSON.stringify(connector.pipeline)) };

  const prisma = {
    connector: {
      findFirst: async ({ where }: { where: { id?: string; workspaceId?: string } }) =>
        where.id === connector.id && where.workspaceId === connector.workspaceId ? connectorCopy() : null,
      findUnique: async ({ where }: { where: { id?: string } }) =>
        where.id === connector.id ? connectorCopy() : null,
      findMany: async () => [connectorCopy()],
    },
    connectorPlugin: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const clash = plugins.some(
          (row) => row.workspaceId === data.workspaceId && row.pluginId === data.pluginId && row.version === data.version,
        );
        if (clash) {
          const err = new Error('unique violation') as Error & { code?: string };
          err.code = 'P2002';
          throw err;
        }
        seq += 1;
        const row = { id: `plugin-row-${seq}`, disabledAt: null, createdAt: new Date(), ...data };
        plugins.push(row);
        return { ...row };
      },
      findUnique: async ({
        where,
      }: {
        where: { id?: string; workspaceId_pluginId_version?: { workspaceId: string; pluginId: string; version: string } };
      }) => {
        const key = where.workspaceId_pluginId_version;
        const row = key
          ? plugins.find(
              (p) => p.workspaceId === key.workspaceId && p.pluginId === key.pluginId && p.version === key.version,
            )
          : plugins.find((p) => p.id === where.id);
        if (!row) return null;
        return { ...row };
      },
    },
    componentDeclaration: {
      findMany: async () => facts.declarations ?? [],
      update: async () => undefined,
    },
    codeImport: { findMany: async () => [] },
    codeFile: { findMany: async () => [] },
    connectorLink: {
      findMany: async ({ where }: { where: { externalId?: { startsWith?: string } } }) =>
        where.externalId?.startsWith === 'module:' ? [] : links,
    },
    document: {
      findMany: async () => docs,
      findFirst: async ({ where }: { where: { id: string } }) => docs.find((d) => d.id === where.id) ?? null,
    },
  };

  return { prisma, pluginRows: plugins };
}

/**
 * The gate's harness: the real service graph booted through Nest so
 * `PluginResolverModule`'s factory resolves the string token exactly as
 * `ConnectorsCoreModule` binds it, a real `ConnectorsService` carrying that
 * resolver, the real sandbox, real `ComponentsService`, and an archive whose
 * `download` answers the package under test.
 */
async function gate(opts: GateOptions = {}) {
  const connector = connectorRow();
  const db = fakePrisma(connector, opts);
  const values: Record<string, unknown> = {
    SETTINGS_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    CONNECTOR_ALLOW_PRIVATE_URLS: false,
    WEB_SOURCES_ENABLED: false,
    WEB_SOURCE_ALLOW_PRIVATE: false,
    CONNECTOR_DEBUG: false,
    CONNECTOR_PLUGIN_SCRIPTS: opts.gate ?? true,
    CONNECTOR_PLUGIN_TIMEOUT_MS: opts.timeoutMs ?? 5_000,
    ARCHIVE_MAX_INFLATED_BYTES: 10_000_000,
    WIKI_MAX_EFFORT: 'medium',
    WIKI_DIAGRAM_MAX_NODES: 40,
    WIKI_HIGH_EFFORT_MAX_TOOL_CALLS: 5,
    CHANGELOG_MAX_RELEASES: 10,
    CHANGELOG_MAX_COMMITS_PER_RELEASE: 500,
  };
  const config = { get: (key: string) => values[key] };

  const moduleRef = await Test.createTestingModule({
    imports: [PluginResolverModule],
    providers: [
      { provide: PrismaService, useValue: db.prisma },
      { provide: ConfigService, useValue: config },
      { provide: ConnectorRegistry, useValue: {} },
      { provide: ProjectsService, useValue: {} },
      { provide: GithubAppService, useValue: {} },
      { provide: FigmaOauthService, useValue: {} },
      { provide: SourceSettingsService, useValue: null },
      ConnectorsService,
      ConnectorPluginsService,
      // ConnectorsCoreModule's own binding of the string token the factory looks up.
      { provide: CONNECTOR_PLUGINS_SERVICE, useExisting: ConnectorPluginsService },
    ],
  }).compile();

  const connectors = moduleRef.get(ConnectorsService);
  const plugins = moduleRef.get(ConnectorPluginsService);
  const resolver = moduleRef.get<ConnectorPluginResolver>(CONNECTOR_PLUGIN_RESOLVER);
  const adapter = new CodebaseAdapter(
    new TreeSitterService(),
    {} as never,
    {} as never,
    {} as never,
    config as never,
  );
  let written: CodeEdge[] = [];
  const graph = {
    replaceCodeFacts: vi.fn(async ({ edges }: { edges: CodeEdge[] }) => {
      written = edges;
      return edges.length;
    }),
  };
  const components = new ComponentsService(db.prisma as never, graph as never, {} as never, config as never, resolver);

  let current: RepoArchive = archiveFor({ pluginId: 'acme.placeholder', kind: 'parser', fixtureName: 'deterministic-echo.js' });
  download.mockImplementation(async () => current);
  downloadAtCommit.mockImplementation(async () => current);

  /** Approve an exact `id@version` through the real service, then point the run's archive at it. */
  async function publish(spec: PackageSpec) {
    const version = spec.version ?? '1.0.0';
    current = archiveFor(spec);
    const entry = fixture(spec.fixtureName);
    const summary = await plugins.approve(
      { workspaceId: WS, connectorId: CONNECTOR, pluginId: spec.pluginId, version, commit: COMMIT, checksum: sha256(entry) },
      'admin-1',
    );
    return { summary, entry, version };
  }

  async function contextFor(warnings: string[]): Promise<ConnectorContext> {
    const ctx = await connectors.contextFor(connector as never, async () => undefined);
    ctx.warn = (message) => warnings.push(message);
    return ctx;
  }

  async function list(ctx: ConnectorContext): Promise<ExternalRef[]> {
    const units: ExternalRef[] = [];
    for await (const unit of adapter.list(ctx)) units.push(unit);
    return units;
  }

  return {
    connector,
    plugins,
    resolver,
    adapter,
    components,
    pluginRows: db.pluginRows,
    publish,
    contextFor,
    list,
    edges: () => written,
  };
}

describe('the phase 6.4 gate: the corpus through the real worker path (#1732)', () => {
  it('approves through the service, resolves through PluginResolverModule and stages the plugin’s unit via the adapter', async () => {
    const g = await gate();
    const { entry } = await g.publish({
      pluginId: 'acme.echo',
      kind: 'parser',
      fixtureName: 'deterministic-echo.js',
    });
    g.connector.pipeline = parserPipeline('acme.echo');

    // The factory's strict:false lookup landed on the real service and read the stored bytes back.
    const resolved = await g.resolver(WS, 'acme.echo', '1.0.0');
    expect(resolved?.checksum).toBe(sha256(entry));
    expect(Buffer.from(resolved?.artifact as Uint8Array).equals(Buffer.from(entry))).toBe(true);
    // Another workspace's question answers null: the approval is workspace-scoped.
    expect(await g.resolver('22222222-2222-4222-8222-222222222222', 'acme.echo', '1.0.0')).toBeNull();

    const warnings: string[] = [];
    const ctx = await g.contextFor(warnings);
    const units = await g.list(ctx);
    expect(units.map((unit) => unit.externalId)).toEqual(['echo-1']);
    // The version is the host's salt over the archive, not the plugin's own claim.
    const archiveFiles = archiveFor({ pluginId: 'acme.echo', kind: 'parser', fixtureName: 'deterministic-echo.js' }).files;
    expect(units[0]?.version).toBe(unitInputHash(archiveFiles, [], ['plugin:acme.echo@1.0.0', 'echo-1']));
    // Discovery reported the package as installed — the run's resolver answered with the row.
    expect(warnings.some((w) => w.includes('acme.echo@1.0.0') && w.includes('installed'))).toBe(true);
  });

  it('holds the escape corpus inside the sandbox through the worker path, then still serves a healthy plugin', async () => {
    const g = await gate();
    await g.publish({ pluginId: 'acme.escape', kind: 'parser', fixtureName: 'escape.js' });
    g.connector.pipeline = parserPipeline('acme.escape');

    const warnings: string[] = [];
    const units = await g.list(await g.contextFor(warnings));
    // The escape fixture emits one unit proving the walk survived; the probes are in the log warnings.
    expect(units.map((unit) => unit.externalId)).toEqual(['escape-corpus']);
    for (const probe of [
      'fetch=undefined',
      'require=undefined',
      'process=undefined',
      'setTimeout=undefined',
      'import-decl=threw:SyntaxError',
      'dynamic-import=promise:function',
      'function-process=threw:ReferenceError',
      'constructor-chain=threw:ReferenceError',
      'host-names=emitUnit,listFiles,log,readText,repo',
    ]) {
      expect(warnings, `${probe} must be in the run's warnings`).toContain(probe);
    }

    // The same gate serves a healthy plugin next: the worker stayed alive.
    await g.publish({ pluginId: 'acme.echo', kind: 'parser', fixtureName: 'deterministic-echo.js' });
    g.connector.pipeline = parserPipeline('acme.echo');
    const next = await g.list(await g.contextFor([]));
    expect(next.map((unit) => unit.externalId)).toEqual(['echo-1']);
  });

  it('refuses the escape/limit corpus through the parser slot: no unit stages, the warning names id@version and the reason, and the gate lives on', async () => {
    const corpus = [
      { fixtureName: 'infinite-loop.js', failure: 'timeout', needle: 'ms' },
      { fixtureName: 'memory-hog.js', failure: 'memory', needle: 'memory limit' },
      { fixtureName: 'oversized-units.js', failure: 'cap', needle: '500' },
      { fixtureName: 'oversized-markdown.js', failure: 'cap', needle: 'per-unit cap' },
      { fixtureName: 'oversized-log.js', failure: 'cap', needle: '20' },
      { fixtureName: 'huge-array.js', failure: 'escape-refusal', needle: 'entries' },
      { fixtureName: 'unknown-field.js', failure: 'escape-refusal', needle: 'smuggled' },
      { fixtureName: 'proto-pollution.js', failure: 'escape-refusal', needle: '__proto__' },
      { fixtureName: 'unclaimed-emitter.js', failure: 'error', needle: 'TypeError' },
    ];

    // One gate, one adapter, one resolver across the whole corpus: a sandbox
    // failure must not take any of them down for the next plugin.
    const g = await gate({ timeoutMs: 200 });
    for (const [index, kase] of corpus.entries()) {
      const pluginId = `acme.case-${index}`;
      await g.publish({ pluginId, kind: 'parser', fixtureName: kase.fixtureName });
      g.connector.pipeline = parserPipeline(pluginId);

      const warnings: string[] = [];
      const units = await g.list(await g.contextFor(warnings));

      // No partial unit survives a failed plugin: the only parser was the plugin.
      expect(units, `${kase.fixtureName} staged a unit`).toEqual([]);
      const refusal = warnings.find(
        (w) => w.includes(`${pluginId}@1.0.0`) && w.includes(`(${kase.failure})`) && w.includes(kase.needle),
      );
      expect(refusal, `${kase.fixtureName} produced no refusal naming the plugin: ${warnings.join(' | ')}`).toBeDefined();
    }

    // The same process still serves a healthy plugin after the whole corpus.
    await g.publish({ pluginId: 'acme.after', kind: 'parser', fixtureName: 'deterministic-echo.js' });
    g.connector.pipeline = parserPipeline('acme.after');
    const after = await g.list(await g.contextFor([]));
    expect(after.map((unit) => unit.externalId)).toEqual(['echo-1']);
  }, 30_000);

  it('refuses the builder corpus through ComponentsService and writes no edge, while a healthy plugin builder writes', async () => {
    const hostile = await gate();
    await hostile.publish({ pluginId: 'acme.cap-edges', kind: 'builder', fixtureName: 'oversized-edges.js' });
    hostile.connector.pipeline = builderPipeline('acme.cap-edges');
    const hostileWarnings: string[] = [];
    const refused = await hostile.components.rebuildConnector(CONNECTOR, {
      ctx: await hostile.contextFor(hostileWarnings),
    });
    expect(refused.written).toBe(0);
    expect(hostile.edges()).toEqual([]);
    expect(refused.warnings.some((w) => w.builder === 'acme.cap-edges' && w.error.includes('failed (cap)'))).toBe(true);

    // The healthy control: the same worker path persists an approved builder's edges.
    const healthy = await gate({
      declarations: [
        {
          workspaceId: WS,
          revisionId: 'r1',
          componentName: 'Widget',
          repository: 'acme/site',
          symbols: [],
          warning: null,
          missingPaths: [],
          documentId: 'doc-widget',
          componentKey: 'component:widget',
          paths: ['src/widget.ts'],
          document: { projectId: '66666666-6666-4666-8666-666666666666' },
        },
      ],
      links: [{ externalId: 'card-1', documentId: 'doc-card' }],
      docs: [
        { id: 'doc-widget', title: 'Widget' },
        { id: 'doc-card', title: 'Card' },
      ],
    });
    await healthy.publish({ pluginId: 'acme.edges', kind: 'builder', fixtureName: 'builder-edges.js' });
    healthy.connector.pipeline = builderPipeline('acme.edges');
    const written = await healthy.components.rebuildConnector(CONNECTOR, {
      ctx: await healthy.contextFor([]),
    });
    expect(written.warnings).toEqual([]);
    expect(healthy.edges().map((e) => [e.documentId, e.type, e.target.key])).toEqual([
      ['doc-widget', 'DEPENDS_ON', 'component:widget'],
      ['doc-card', 'IMPLEMENTS', 'component:card'],
    ]);
  }, 30_000);

  it('re-runs a deterministic plugin byte-identically, and a new version moves only that plugin’s unit', async () => {
    const g = await gate();
    await g.publish({ pluginId: 'acme.echo', kind: 'parser', fixtureName: 'deterministic-echo.js' });
    g.connector.pipeline = parserPipeline('acme.echo');

    const first = await g.list(await g.contextFor([]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await g.list(await g.contextFor([]));
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));

    // A new approved version is a new row; 1.0.0 stays selectable and unchanged.
    await g.publish({ pluginId: 'acme.echo', version: '1.0.1', kind: 'parser', fixtureName: 'deterministic-echo.js' });
    g.connector.pipeline = parserPipeline('acme.echo', '1.0.1');
    const bumped = await g.list(await g.contextFor([]));
    expect(bumped[0]?.version).not.toBe(first[0]?.version);

    g.connector.pipeline = parserPipeline('acme.echo', '1.0.0');
    const back = await g.list(await g.contextFor([]));
    expect(back).toEqual(first);
  });

  it('executes nothing and never asks the resolver when CONNECTOR_PLUGIN_SCRIPTS is off, and the routes 404', async () => {
    const g = await gate({ gate: false });
    // The row exists from before the flag was flipped (approval itself is gated and could not write it now).
    const entry = fixture('deterministic-echo.js');
    g.pluginRows.push({
      id: 'plugin-row-seeded',
      workspaceId: WS,
      pluginId: 'acme.echo',
      version: '1.0.0',
      kind: 'parser',
      manifest: manifestFor('acme.echo', '1.0.0', 'parser', CAPABILITIES.parser),
      artifact: entry,
      sizeBytes: entry.length,
      checksum: sha256(entry),
      source: 'repo',
      sourceRepo: 'https://github.com/acme/site',
      sourceCommit: COMMIT,
      status: 'approved',
      approvedBy: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      disabledAt: null,
    });
    const asked = vi.spyOn(g.plugins, 'resolveApproved');
    g.connector.pipeline = parserPipeline('acme.echo');

    const warnings: string[] = [];
    const units = await g.list(await g.contextFor(warnings));
    expect(units).toEqual([]);
    expect(asked).not.toHaveBeenCalled();
    expect(warnings.some((w) => w.includes('acme.echo@1.0.0') && w.includes('plugin scripts are disabled'))).toBe(true);
    // Discovery does not scan while the gate is off: no "found" line either.
    expect(warnings.some((w) => w.includes('plugin(s) found'))).toBe(false);

    // The three admin routes 404 through the gated service (the controller's own 404s are #1713's spec).
    await expect(g.plugins.list(WS)).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      g.plugins.approve(
        { workspaceId: WS, connectorId: CONNECTOR, pluginId: 'acme.echo', version: '1.0.0', commit: COMMIT, checksum: sha256(entry) },
        'admin-1',
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(g.plugins.disable('plugin-row-seeded', 'disabled')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('keeps the connector_plugins migration purely additive: the previous image never reads or writes the table', () => {
    const sql = readFileSync(
      join(import.meta.dirname, '..', 'prisma', 'migrations', '20270223150000_connector_plugins', 'migration.sql'),
      'utf8',
    );
    // Only new objects, all inside the one new table: no ALTER, DROP, UPDATE or DELETE on anything existing.
    expect(sql).not.toMatch(/\b(ALTER|DROP|UPDATE|DELETE|TRUNCATE)\b/i);
    const statements = sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
      .split(';')
      .map((statement) => statement.trim())
      .filter((statement) => statement.length > 0);
    expect(statements.length).toBeGreaterThan(0);
    for (const statement of statements) {
      expect(statement).toMatch(/^CREATE (TABLE|INDEX|UNIQUE INDEX) "connector_plugins/);
    }
  });
});
