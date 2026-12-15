import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  CONNECTOR_PLUGIN_API_VERSION,
  type ConnectorPluginCapabilities,
  type ConnectorPluginKind,
  type ConnectorPluginManifest,
} from '@knowledge/contracts';
import { ComponentsService } from '../src/components/components.service.js';
import type { ResolvedConnectorPlugin } from '../src/connectors/adapters/connector.types.js';
import type { ConnectorPluginLatestResolver, ConnectorPluginResolver } from '../src/connectors/plugin-resolver.module.js';
import type { RepoArchive } from '../src/connectors/adapters/repo-archive.js';
import type { CodeEdge } from '../src/graph/code-edge.js';

// The plugin-builder pass (#1721, docs/features/91 § Plugins): a stored
// pipeline's plugin selections run through the 6.2 sandbox and their emitted
// edges persist, alongside the built-ins'.
//
// Every case here is an acceptance criterion from the issue. The fixture is
// test/fixtures/plugins/builder-edges.js — a builder plugin that emits a fixed
// pair of edges; its sources are what the cases anchor or withhold.

const FIXTURES = join(import.meta.dirname, 'fixtures', 'plugins');

function fixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURES, name)));
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function manifestFor(
  id: string,
  kind: ConnectorPluginKind,
  capabilities: ConnectorPluginCapabilities,
): ConnectorPluginManifest {
  return {
    id,
    version: '1.0.0',
    kind,
    apiVersion: CONNECTOR_PLUGIN_API_VERSION,
    entry: 'index.js',
    config: [],
    capabilities,
    description: 'a fixture plugin for the builder spec',
  };
}

/** The approved row `resolveApproved` would hand back: manifest, artifact, checksum. */
function resolvedFor(
  pluginId: string,
  kind: ConnectorPluginKind,
  fixtureName: string,
  capabilities: ConnectorPluginCapabilities,
): ResolvedConnectorPlugin {
  const artifact = fixture(fixtureName);
  const manifest = manifestFor(pluginId, kind, capabilities);
  return {
    id: `row-${pluginId}`,
    pluginId,
    version: manifest.version,
    kind,
    manifest,
    artifact,
    checksum: sha256(artifact),
  };
}

/** The builder fixture's approved row: `acme.edges@1.0.0`, kind builder, edges capability. */
const edgesRow = (pluginId = 'acme.edges'): ResolvedConnectorPlugin =>
  resolvedFor(pluginId, 'builder', 'builder-edges.js', { edges: true });

/** A parser-kind row for the builders-slot kindMismatch case; never runs, so the artifact is inert. */
const parserRow = (pluginId = 'acme.parser'): ResolvedConnectorPlugin =>
  resolvedFor(pluginId, 'parser', 'deterministic-echo.js', { units: true });

function fakeArchive(): RepoArchive {
  return {
    files: new Map([['README.md', new TextEncoder().encode('# hello')]]),
    skipped: { oversize: 0, binary: 0 },
    branch: 'main',
    headSha: 'abc123',
  };
}

/**
 * The no-ctx download seam, counted so the archive cache proves itself: the
 * acceptance criterion is that a second rebuild at the same head makes no
 * download call, so the cache check must sit ahead of this override. Every case
 * boots this subclass — the real seam reaches the network, and no case here is
 * about the download itself.
 */
class CountingService extends ComponentsService {
  downloads = 0;
  /** Extra archive files beside the README — a `.knowledge/pipeline.yml` for the steering cases. */
  entries: Record<string, string> = {};
  protected override async downloadPluginArchive(): Promise<RepoArchive> {
    this.downloads += 1;
    const base = fakeArchive();
    const files = new Map(base.files);
    for (const [path, text] of Object.entries(this.entries)) files.set(path, new TextEncoder().encode(text));
    return { ...base, files };
  }
}

const declaration = (over: Record<string, unknown>) => ({
  workspaceId: 'w1',
  revisionId: 'r1',
  componentName: 'Widget',
  repository: 'acme/api',
  symbols: [],
  warning: null,
  missingPaths: [],
  documentId: 'doc',
  componentKey: 'component:doc',
  paths: [],
  document: { projectId: 'p2' },
  ...over,
});

/** Declares the repo path the builder fixture's first edge sources from. */
const dWidget = () =>
  declaration({ documentId: 'doc-widget', componentKey: 'component:widget', componentName: 'Widget', paths: ['src/widget.ts'] });

/** Declares the card directory the built-in component-usage builder turns into an edge. */
const dCard = () =>
  declaration({ documentId: 'doc-card', componentKey: 'component:card', componentName: 'Card', paths: ['src/card/'] });

const connectorRow = (pipeline: unknown, config: Record<string, unknown> = {}, pipelineSource = 'connector') => ({
  id: 'B',
  workspaceId: 'w1',
  projectId: 'p2',
  config: { repoUrl: 'https://github.com/acme/api', ...config },
  pipeline,
  pipelineSource,
  kind: 'codebase',
  locale: 'en',
});

/** A stored pipeline selecting the given builder ids, in order. */
const PLUGIN = (ids: string[]) => ({
  version: 1,
  parsers: [],
  builders: ids.map((id) => ({ id, version: 1, config: {} })),
});

interface ServiceOptions {
  pipeline?: unknown;
  declarations?: Array<Record<string, unknown>>;
  imports?: Array<Record<string, unknown>>;
  files?: Array<Record<string, unknown>>;
  links?: Array<{ externalId: string; documentId: string }>;
  docs?: Array<{ id: string; title: string }>;
  gate?: boolean;
  resolver?: ConnectorPluginResolver;
  latest?: ConnectorPluginLatestResolver;
  headSha?: string | null;
  /** The connector's own config, beside `repoUrl`. */
  config?: Record<string, unknown>;
  /** The connector's `pipeline_source` column (#1736); defaults to `'connector'`. */
  pipelineSource?: string;
  /** Files the no-ctx archive carries beside the README (e.g. `.knowledge/pipeline.yml`). */
  archive?: Record<string, string>;
}

function service(opts: ServiceOptions = {}) {
  const connector = connectorRow(opts.pipeline ?? PLUGIN(['acme.edges']), opts.config, opts.pipelineSource);
  const declarations = opts.declarations ?? [dWidget()];
  const imports = opts.imports ?? [];
  const files = opts.files ?? [];
  const links = opts.links ?? [];
  const docs = opts.docs ?? [
    { id: 'doc-widget', title: 'Widget' },
    { id: 'doc-card', title: 'Card' },
  ];
  const gate = opts.gate ?? true;
  const resolver =
    opts.resolver ??
    vi.fn(async (_workspaceId: string, pluginId: string, _version: string): Promise<ResolvedConnectorPlugin | null> =>
      pluginId === 'acme.edges' ? edgesRow() : null,
    );
  const head = { sha: opts.headSha ?? 'abc123' };

  let writtenEdges: CodeEdge[] = [];
  const graph = {
    replaceCodeFacts: vi.fn(async ({ edges }: { edges: CodeEdge[] }) => {
      writtenEdges = edges;
      return edges.length;
    }),
  };
  const config = {
    get: vi.fn((key: string) => {
      if (key === 'CONNECTOR_PLUGIN_SCRIPTS') return gate;
      if (key === 'CONNECTOR_PLUGIN_TIMEOUT_MS') return 5_000;
      return undefined;
    }),
  };
  const prisma = {
    connector: {
      findUnique: vi.fn(async () => connector),
      findMany: vi.fn(async () => [connector]),
    },
    componentDeclaration: {
      findMany: vi.fn(async () => declarations),
      update: vi.fn(async () => undefined),
    },
    codeFile: {
      findMany: vi.fn(async () => files),
    },
    codeImport: {
      findMany: vi.fn(async () => imports),
      findFirst: vi.fn(async () => ({ headSha: head.sha })),
    },
    connectorLink: {
      findMany: vi.fn(
        async ({ where }: { where: { externalId?: { startsWith?: string } } }) =>
          where.externalId?.startsWith === 'module:'
            ? links.filter((l) => l.externalId.startsWith('module:'))
            : links,
      ),
    },
    document: {
      findMany: vi.fn(async () => docs),
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) => docs.find((d) => d.id === where.id) ?? null),
    },
  };
  const storage = { getObjectText: vi.fn(async () => '') };
  const svc = new CountingService(
    prisma as never,
    graph as never,
    storage as never,
    config as never,
    resolver as never,
    opts.latest as never,
  );
  svc.entries = opts.archive ?? {};
  return { svc, resolver, head, edges: () => writtenEdges };
}

describe('plugin builders in a stored pipeline (#1721)', () => {
  it('writes an approved plugin builder’s edges, each anchored to the page its source resolves to', async () => {
    const { svc, edges } = service({
      pipeline: PLUGIN(['acme.edges']),
      declarations: [dWidget()],
      links: [{ externalId: 'card-1', documentId: 'doc-card' }],
    });
    // Edge 1 sources from a repo path a declaring page anchors; edge 2 sources
    // from a connector link's externalId. Both resolve, so both write.
    expect(await svc.rebuildConnector('B')).toEqual({ written: 2, warnings: [] });
    expect(edges().map((e) => [e.documentId, e.type, e.target.key])).toEqual([
      ['doc-widget', 'DEPENDS_ON', 'component:widget'],
      ['doc-card', 'IMPLEMENTS', 'component:card'],
    ]);
  });

  it('refuses a plugin’s whole edge set when one source anchors to no page, while the built-in still writes', async () => {
    const { svc, edges } = service({
      pipeline: PLUGIN(['knowledge.component-usage', 'acme.edges']),
      declarations: [dWidget(), dCard()],
      imports: [{ importerPath: 'src/app/b.ts', importedPath: 'src/card/Card.vue', names: ['default'] }],
      files: [{ path: 'src/card/Card.vue', exports: [] }],
      // Only the module link: the fixture's 'card-1' source has no link and no
      // declaring page, so the plugin's whole set is refused — no partial write.
      links: [{ externalId: 'module:src/app', documentId: 'm-app-b' }],
      docs: [
        { id: 'doc-widget', title: 'Widget' },
        { id: 'doc-card', title: 'Card' },
        { id: 'm-app-b', title: 'App B' },
      ],
    });
    const result = await svc.rebuildConnector('B');
    expect(result.warnings).toEqual([{ builder: 'acme.edges', error: 'edge source "card-1" resolves to no page' }]);
    // The built-in's edge is unaffected and still writes.
    expect(edges().map((e) => [e.documentId, e.target.key])).toEqual([['m-app-b', 'component:card']]);
  });

  it('warns on an unapproved builder ref and a parser-kind plugin in the builders slot, and still writes the built-ins', async () => {
    const resolver = vi.fn(
      async (_workspaceId: string, pluginId: string, _version: string): Promise<ResolvedConnectorPlugin | null> =>
        pluginId === 'acme.parser' ? parserRow() : null,
    );
    const { svc, edges } = service({
      pipeline: PLUGIN(['knowledge.component-usage', 'acme.unapproved', 'acme.parser']),
      declarations: [dCard()],
      imports: [{ importerPath: 'src/app/b.ts', importedPath: 'src/card/Card.vue', names: ['default'] }],
      files: [{ path: 'src/card/Card.vue', exports: [] }],
      links: [{ externalId: 'module:src/app', documentId: 'm-app-b' }],
      docs: [
        { id: 'doc-card', title: 'Card' },
        { id: 'm-app-b', title: 'App B' },
      ],
      resolver,
    });
    const result = await svc.rebuildConnector('B');
    expect(result.warnings).toEqual([
      { builder: 'acme.unapproved', error: 'not approved in this workspace' },
      { builder: 'acme.parser', error: 'the plugin\'s kind "parser" does not run in the builders slot' },
    ]);
    expect(edges().map((e) => [e.documentId, e.target.key])).toEqual([['m-app-b', 'component:card']]);
  });

  it('downloads the archive once per indexed head, not once per rebuild', async () => {
    const { svc, head } = service({
      pipeline: PLUGIN(['acme.edges']),
      declarations: [dWidget()],
      links: [{ externalId: 'card-1', documentId: 'doc-card' }],
    });
    const counting = svc as CountingService;
    await svc.rebuildConnector('B');
    expect(counting.downloads).toBe(1);
    // A second rebuild between pulls reuses the cached archive: no download call.
    await svc.rebuildConnector('B');
    expect(counting.downloads).toBe(1);
    // A pull moved the head: the cache is a miss and the new head is downloaded.
    head.sha = 'def456';
    await svc.rebuildConnector('B');
    expect(counting.downloads).toBe(2);
  });

  it('never asks the approval check, and runs no plugin, when the gate is off', async () => {
    const resolver = vi.fn(async (): Promise<ResolvedConnectorPlugin | null> => edgesRow());
    const { svc, edges } = service({
      pipeline: PLUGIN(['acme.edges']),
      declarations: [dWidget()],
      links: [{ externalId: 'card-1', documentId: 'doc-card' }],
      gate: false,
      resolver,
    });
    const result = await svc.rebuildConnector('B');
    expect(resolver).not.toHaveBeenCalled();
    expect(result.warnings).toEqual([{ builder: 'acme.edges', error: 'plugin scripts are disabled' }]);
    expect(edges()).toEqual([]);
  });
});

// The repository pipeline file narrows the builders a rebuild runs (#1735): the
// same `.knowledge/pipeline.yml` the host reads for parsers, applied to the
// builder list `rebuildConnector` selects.
describe('the repository pipeline file narrows the builders a rebuild runs (#1735)', () => {
  it('runs none when the file disables every optional builder, and clears the edges it used to assert', async () => {
    const { svc, edges } = service({
      pipeline: {
        version: 1,
        parsers: [],
        builders: [{ id: 'knowledge.component-usage', version: 1, config: {} }],
      },
      declarations: [dCard()],
      imports: [{ importerPath: 'src/app/b.ts', importedPath: 'src/card/Card.vue', names: ['default'] }],
      files: [{ path: 'src/card/Card.vue', exports: [] }],
      links: [{ externalId: 'module:src/app', documentId: 'm-app-b' }],
      docs: [
        { id: 'doc-card', title: 'Card' },
        { id: 'm-app-b', title: 'App B' },
      ],
      archive: { '.knowledge/pipeline.yml': 'builders: []\n' },
    });
    const result = await svc.rebuildConnector('B');
    expect(result).toEqual({ written: 0, warnings: [] });
    expect(edges()).toEqual([]);
  });

  it('applies the file’s builder config under the connector’s, and reports a refused entry', async () => {
    // The connector selected no mention builder, so the file cannot add one. This
    // spec boots no i18n registry, so a warning is the catalogue key it translates
    // from — the sentence itself is asserted in pipeline-steering-host.spec.ts.
    const { svc } = service({
      pipeline: {
        version: 1,
        parsers: [],
        builders: [{ id: 'knowledge.component-usage', version: 1, config: {} }],
      },
      declarations: [dCard()],
      links: [{ externalId: 'module:src/app', documentId: 'm-app-b' }],
      docs: [
        { id: 'doc-card', title: 'Card' },
        { id: 'm-app-b', title: 'App B' },
      ],
      archive: {
        '.knowledge/pipeline.yml': [
          'builders:',
          '  - id: knowledge.component-usage',
          '  - id: knowledge.path-mentions',
          '',
        ].join('\n'),
      },
    });
    const result = await svc.rebuildConnector('B');
    expect(result.warnings).toEqual([
      { builder: '.knowledge/pipeline.yml', error: 'connector.warning.pipelineSteering.notSelected' },
    ]);
  });

  it('resolves a bare plugin builder id in the file to the newest approved version', async () => {
    const resolver = vi.fn(async (): Promise<ResolvedConnectorPlugin | null> => edgesRow('acme.edges'));
    // The registry's newest-approved lookup answers 1.0.0; the connector itself
    // pins nothing, so the file's bare id is what names the selection.
    const latest = vi.fn(async (_workspaceId: string, pluginId: string) =>
      pluginId === 'acme.edges' ? edgesRow('acme.edges') : null,
    );
    const { svc, edges } = service({
      pipeline: { version: 1, parsers: [], builders: [] },
      declarations: [dWidget()],
      links: [{ externalId: 'card-1', documentId: 'doc-card' }],
      config: { repoUrl: 'https://github.com/acme/api' },
      pipelineSource: 'repo',
      resolver,
      latest,
      archive: { '.knowledge/pipeline.yml': ['builders:', '  - id: acme.edges', ''].join('\n') },
    });
    const result = await svc.rebuildConnector('B');
    expect(result.warnings).toEqual([]);
    expect(latest).toHaveBeenCalledWith('w1', 'acme.edges');
    expect(edges().map((e) => e.target.key)).toEqual(['component:widget', 'component:card']);
  });
});
