import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CONNECTOR_PLUGIN_API_VERSION,
  pipelineFromConfig,
  pipelineHash,
  type ConnectorParserSelection,
  type ConnectorPipelineResolution,
  type ConnectorPluginCapabilities,
  type ConnectorPluginKind,
  type ConnectorPluginManifest,
} from '@knowledge/contracts';

/**
 * The repository pipeline file through the host (#1735, docs/features/91 § Scope
 * inheritance and the repository file).
 *
 * The host reads `.knowledge/pipeline.yml` once per run and narrows the
 * connector's pipeline with it: a disabled parser stages nothing and moves no
 * other parser's versions, a parser the file changed gets the applied-selection
 * salt and nothing else does, a refused entry is a run warning and never a
 * failed run, and a file that cannot be read leaves the connector's own pipeline
 * exactly as it was.
 *
 * The sandbox for the plugin cases is the real 6.2 `runPlugin` over the 6.2
 * fixture, the same door `plugin-run.spec.ts` opens.
 */
vi.mock('../src/common/safe-fetch.js', () => ({ safeFetch: vi.fn() }));
vi.mock('../src/connectors/adapters/repo-archive.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/connectors/adapters/repo-archive.js')>();
  return { ...real, downloadRepoArchive: vi.fn(), downloadRepoArchiveAtTag: vi.fn() };
});

const { safeFetch } = await import('../src/common/safe-fetch.js');
const archive = await import('../src/connectors/adapters/repo-archive.js');
const { PipelineHost } = await import('../src/connectors/adapters/pipeline/pipeline.host.js');
const { TreeSitterService } = await import('../src/connectors/adapters/tree-sitter.service.js');
const { ConnectorSyncService } = await import('../src/connectors/connector-sync.service.js');
const { unitInputHash } = await import('../src/connectors/adapters/repo-map.js');
const mockFetch = vi.mocked(safeFetch);
const download = vi.mocked(archive.downloadRepoArchive);

type Ctx = import('../src/connectors/adapters/connector.types.js').ConnectorContext;
type ResolvedConnectorPlugin = import('../src/connectors/adapters/connector.types.js').ResolvedConnectorPlugin;

{
  const { Test } = await import('@nestjs/testing');
  const { I18nJsonLoader, I18nModule } = await import('nestjs-i18n');
  const { I18nRegistry } = await import('../src/i18n/t.js');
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

const enc = new TextEncoder();
const files = (entries: Record<string, string>) =>
  new Map(Object.entries(entries).map(([path, text]) => [path, enc.encode(text)]));

/** A small repository with a spec and enough structure for the repo map. */
const REPO: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'demo', private: true, dependencies: { lodash: '1' } }),
  'apps/api/package.json': JSON.stringify({ name: '@demo/api', dependencies: { '@demo/core': '1' } }),
  'apps/api/src/main.ts':
    "import { load } from '../../../packages/core/src/index.js';\nexport function bootstrap(): void { load('a'); }\n",
  'packages/core/package.json': JSON.stringify({ name: '@demo/core' }),
  'packages/core/src/index.ts': 'export function load(id: string): number { return 1; }\n',
  'openapi.yaml': ['openapi: 3.0.0', 'info:', '  title: Demo API', '  version: 1.0.0', 'paths: {}', ''].join('\n'),
};

/** Every built-in parser, with the api-specs glob the connector itself names. */
const EXPLICIT: ConnectorParserSelection[] = [
  { id: 'knowledge.repo-map', version: 1, config: {} },
  { id: 'knowledge.wiki', version: 1, config: {} },
  { id: 'knowledge.changelog', version: 1, config: {} },
  { id: 'knowledge.api-specs', version: 1, config: { globs: ['openapi.yaml'] } },
  { id: 'knowledge.imports', version: 1, config: {} },
];

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

function serveHistory() {
  mockFetch.mockImplementation(async (url: string | URL) => {
    const u = String(url);
    if (u.includes('/tags?')) return json([{ name: 'v1.0.0', commit: { sha: 'a'.repeat(40) } }]);
    if (u.includes('/search/issues')) return json({ items: [] });
    if (u.includes('/compare/')) {
      return json({
        total_commits: 1,
        commits: [
          {
            sha: '1'.repeat(40),
            commit: { message: 'feat(api): add the users list (#3)', committer: { date: '2026-10-02T00:00:00Z' } },
          },
        ],
        files: [{ filename: 'apps/api/src/main.ts' }],
      });
    }
    if (u.includes('/commits?')) {
      return json([
        {
          sha: '1'.repeat(40),
          commit: { message: 'feat(api): add the users list (#3)', committer: { date: '2026-10-02T00:00:00Z' } },
        },
      ]);
    }
    return new Response('not found', { status: 404 });
  });
}

function serveRepo(entries: Record<string, string> = REPO) {
  download.mockResolvedValue({
    files: files(entries),
    skipped: { oversize: 0, binary: 0 },
    branch: 'main',
    headSha: 'b'.repeat(40),
  });
}

function values(): Record<string, unknown> {
  return {
    WIKI_MAX_EFFORT: 'medium',
    WIKI_DIAGRAM_MAX_NODES: 40,
    WIKI_HIGH_EFFORT_MAX_TOOL_CALLS: 5,
    CHANGELOG_MAX_RELEASES: 10,
    CHANGELOG_MAX_COMMITS_PER_RELEASE: 500,
    CONNECTOR_PLUGIN_SCRIPTS: true,
    CONNECTOR_PLUGIN_TIMEOUT_MS: 5_000,
  };
}

function host() {
  return new PipelineHost(
    new TreeSitterService(),
    { resolve: async () => ({ enabled: false, config: { enabled: false }, instructions: '', missing: [] }) } as never,
    { chat: vi.fn(async () => 'prose') } as never,
    { assertWithinBudget: async () => undefined } as never,
    { get: (key: string) => values()[key] } as never,
  );
}

interface RunOptions {
  /** The `.knowledge/pipeline.yml` body. Absent = no file. */
  file?: string;
  config?: Record<string, unknown>;
  pipeline?: ConnectorPipelineResolution;
  /** The connector's `pipeline_source` column (#1736). */
  pipelineSource?: Ctx['pipelineSource'];
  ctx?: Partial<Ctx>;
}

const CONFIG: Record<string, unknown> = {
  repoUrl: 'https://github.com/acme/demo',
  branch: 'main',
  wiki: 'on',
  wikiEffort: 'low',
  apiSpecs: 'openapi.yaml',
  changelog: 'on',
};

function ctxOf(opts: RunOptions, warnings: string[]): Ctx {
  const config = opts.config ?? CONFIG;
  const pipeline: ConnectorPipelineResolution = opts.pipeline ?? {
    source: 'explicit',
    parsers: EXPLICIT,
    builders: [{ id: 'knowledge.component-usage', version: 1, config: {} }],
  };
  return {
    connectorId: 'c1',
    workspaceId: 'w1',
    config,
    pipeline,
    pipelineSource: opts.pipelineSource,
    credential: null,
    onStage: async () => undefined,
    debug: () => undefined,
    allowPrivate: false,
    userId: 'u1',
    locale: 'en',
    warn: (message: string) => warnings.push(message),
    ...opts.ctx,
  };
}

/** One run: the archive (with the file, when there is one), the plan and the units it stages. */
async function run(opts: RunOptions = {}) {
  const entries = opts.file === undefined ? REPO : { ...REPO, '.knowledge/pipeline.yml': opts.file };
  serveRepo(entries);
  const warnings: string[] = [];
  const c = ctxOf(opts, warnings);
  const h = host();
  const units = await h.units(c);
  const plan = await h.plan(c);
  return {
    units,
    plan,
    warnings,
    byId: new Map(units.map((unit) => [unit.externalId, unit])),
    versions: Object.fromEntries(units.map((unit) => [unit.externalId, unit.version])),
  };
}

/** The legacy connector every pre-pipeline row still resolves to. */
function legacy(config: Record<string, unknown> = CONFIG): ConnectorPipelineResolution {
  return {
    source: 'legacy',
    parsers: pipelineFromConfig(config).parsers,
    builders: [{ id: 'knowledge.component-usage', version: 1, config: {} }],
  };
}

// --- the plugin fixtures (the same 6.2 corpus plugin-run.spec.ts drives) ---

const FIXTURES = join(import.meta.dirname, 'fixtures', 'plugins');

const CAPABILITIES_BY_KIND: Record<ConnectorPluginKind, ConnectorPluginCapabilities> = {
  parser: { units: true },
  builder: { edges: true },
  both: { units: true, edges: true },
};

function pluginRow(pluginId: string, version: string, kind: ConnectorPluginKind = 'parser'): ResolvedConnectorPlugin {
  const artifact = new Uint8Array(readFileSync(join(FIXTURES, 'deterministic-echo.js')));
  const manifest: ConnectorPluginManifest = {
    id: pluginId,
    version,
    kind,
    apiVersion: CONNECTOR_PLUGIN_API_VERSION,
    entry: 'index.js',
    config: [],
    capabilities: CAPABILITIES_BY_KIND[kind],
    description: 'a fixture plugin for the steering spec',
  };
  return {
    id: `row-${pluginId}-${version}`,
    pluginId,
    version,
    kind,
    manifest,
    artifact,
    checksum: createHash('sha256').update(artifact).digest('hex'),
  };
}

/** The salt rule of the issue, recomputed here: `pipeline:<sha256(canonical effective selection)>`. */
function expectedSalt(selection: { id: string; version: number | string; config: Record<string, unknown> }): string {
  return `pipeline:${pipelineHash({ source: 'explicit', parsers: [selection], builders: [] })}`;
}

beforeEach(() => {
  vi.clearAllMocks();
  download.mockReset();
  mockFetch.mockReset();
  serveHistory();
});

describe('the repository pipeline file through the host (#1735)', () => {
  it('stages the connector pipeline unchanged when there is no file', async () => {
    const { byId, warnings } = await run();
    expect(warnings).toEqual([]);
    expect([...byId.keys()].filter((id) => id.startsWith('changelog')).length).toBeGreaterThan(0);
  });

  it('a file that disables knowledge.changelog stages no release unit and leaves every other version alone', async () => {
    const plain = await run();
    const shaped = await run({
      file: [
        'parsers:',
        '  - id: knowledge.repo-map',
        '  - id: knowledge.wiki',
        '  - id: knowledge.api-specs',
        '  - id: knowledge.imports',
        '',
      ].join('\n'),
    });

    expect([...shaped.byId.keys()].some((id) => id.startsWith('changelog'))).toBe(false);
    // Disabling a parser is narrowing, not a mistake: no warning.
    expect(shaped.warnings).toEqual([]);
    // Every module page is the same unit, byte for byte: the file moved the
    // changelog's selection only, so no other parser carries a salt. The overview
    // is the one page whose body names the changelog hub, so its own version
    // moves with that hub's presence — the wiki's sections and the module list do not.
    for (const [id, version] of Object.entries(shaped.versions)) {
      if (id === 'overview') continue;
      expect(version, id).toBe(plain.versions[id]);
    }
    expect(shaped.plan.wiki.changelog.enabled).toBe(false);
  });

  it('a legacy connector with no file keeps the pre-4.2 versions, and a file can disable its changelog too', async () => {
    const plain = await run({ pipeline: legacy() });
    expect([...plain.byId.keys()].some((id) => id.startsWith('changelog'))).toBe(true);

    const shaped = await run({
      pipeline: legacy(),
      file: ['parsers:', '  - id: knowledge.repo-map', '  - id: knowledge.wiki', '  - id: knowledge.api-specs', '  - id: knowledge.imports', ''].join('\n'),
    });
    expect([...shaped.byId.keys()].some((id) => id.startsWith('changelog'))).toBe(false);
    for (const [id, version] of Object.entries(shaped.versions)) {
      if (id === 'overview') continue;
      expect(version, id).toBe(plain.versions[id]);
    }
  });

  it('adds the applied-selection salt to the parser the file moved, and to nothing else', async () => {
    // The connector names no globs, so it stages no spec page; the file fills
    // the config in for the one selection the connector left empty.
    const base: ConnectorParserSelection[] = EXPLICIT.map((parser) =>
      parser.id === 'knowledge.api-specs' ? { ...parser, config: {} } : parser,
    );
    const pipeline: ConnectorPipelineResolution = {
      source: 'explicit',
      parsers: base,
      builders: [{ id: 'knowledge.component-usage', version: 1, config: {} }],
    };
    const plain = await run({ pipeline });
    expect([...plain.byId.keys()].some((id) => id.startsWith('spec:'))).toBe(false);

    const // The connector's own pipeline, globs and all: what the spec page hashes
      // without any file steering it.
      unsteered = await run();
    const specVersion = unsteered.byId.get('spec:openapi.yaml')!.version!;

    const shaped = await run({
      pipeline,
      file: [
        'parsers:',
        '  - id: knowledge.repo-map',
        '  - id: knowledge.wiki',
        '  - id: knowledge.changelog',
        '  - id: knowledge.api-specs',
        '    config:',
        '      globs: [openapi.yaml]',
        '  - id: knowledge.imports',
        '',
      ].join('\n'),
    });

    expect(shaped.byId.get('spec:openapi.yaml')?.version).toBe(
      unitInputHash(shaped.plan.archive.files, [], [
        specVersion,
        expectedSalt({ id: 'knowledge.api-specs', version: 1, config: { globs: ['openapi.yaml'] } }),
      ]),
    );
    // The other parsers' selections did not change: their versions are the ones
    // the connector's own pipeline produces.
    for (const [id, version] of Object.entries(plain.versions)) {
      expect(shaped.versions[id], id).toBe(version);
    }
  });

  it('adds no salt when the file only restates the connector’s own selection and config', async () => {
    // The connector's api-specs config wins over the file's: `{...file, ...connector}`
    // leaves the effective selection identical, so the digest comparison sees no move.
    const plain = await run();
    const shaped = await run({
      file: [
        'parsers:',
        '  - id: knowledge.repo-map',
        '  - id: knowledge.wiki',
        '  - id: knowledge.changelog',
        '  - id: knowledge.api-specs',
        '    config:',
        '      globs: [nothing-matches/**]',
        '  - id: knowledge.imports',
        '',
      ].join('\n'),
    });
    expect(shaped.warnings).toEqual([]);
    expect(shaped.versions).toEqual(plain.versions);
  });

  it('re-derives only the wiki units when the file changes the wiki config', async () => {
    const file = (sections: string) =>
      [
        'parsers:',
        '  - id: knowledge.repo-map',
        '  - id: knowledge.wiki',
        '    config:',
        `      sections: ${sections}`,
        '      effort: low',
        '  - id: knowledge.changelog',
        '  - id: knowledge.api-specs',
        '  - id: knowledge.imports',
        '',
      ].join('\n');
    const before = await run({ file: file('[overview, architecture, modules]') });
    const after = await run({ file: file('[overview, architecture, modules, data-flow]') });

    // The wiki's own pages moved (a new section, and the salt over the selection).
    expect(after.byId.has('wiki:data-flow')).toBe(true);
    expect(after.versions['wiki:architecture']).not.toBe(before.versions['wiki:architecture']);
    // Nothing else did: the module pages and the spec page are untouched.
    for (const id of ['module:apps/api', 'module:packages/core', 'spec:openapi.yaml']) {
      expect(after.versions[id], id).toBe(before.versions[id]);
    }
  });

  it('maps a knowledge.wiki entry’s sections and effort into the wiki config, connector config still winning', async () => {
    const file = [
      'parsers:',
      '  - id: knowledge.repo-map',
      '  - id: knowledge.wiki',
      '    config:',
      '      sections: [overview, architecture]',
      '      effort: high',
      '  - id: knowledge.imports',
      '',
    ].join('\n');
    // The connector asks for effort low: the connector's value wins over the file's.
    const { plan } = await run({ file, config: { ...CONFIG, wikiEffort: 'low' } });
    expect(plan.wiki.sections).toEqual(['overview', 'architecture']);
    expect(plan.wiki.effort.asked).toBe('low');

    // Without a connector override the file's effort is asked for (the deployment's
    // WIKI_MAX_EFFORT ceiling still clamps what applies).
    const shaped = await run({ file, config: { ...CONFIG, wikiEffort: '' } });
    expect(shaped.plan.wiki.sections).toEqual(['overview', 'architecture']);
    expect(shaped.plan.wiki.effort.asked).toBe('high');
  });

  it('refuses a parser the connector did not select, and adds nothing', async () => {
    const { byId, warnings } = await run({
      file: [
        'parsers:',
        '  - id: knowledge.repo-map',
        '  - id: knowledge.api-specs',
        '  - id: knowledge.imports',
        '  - id: knowledge.wiki',
        '',
      ].join('\n'),
      pipeline: {
        source: 'explicit',
        parsers: [
          { id: 'knowledge.repo-map', version: 1, config: {} },
          { id: 'knowledge.api-specs', version: 1, config: { globs: ['openapi.yaml'] } },
          { id: 'knowledge.imports', version: 1, config: {} },
        ],
        builders: [],
      },
    });
    expect(byId.has('wiki:architecture')).toBe(false);
    expect(warnings.some((w) => w.includes('knowledge.wiki') && w.includes('does not select it'))).toBe(true);
  });

  it('warns on an unknown id and on a built-in version key, and keeps running', async () => {
    const { warnings } = await run({
      file: [
        'parsers:',
        '  - id: knowledge.repo-map',
        '    version: "9"',
        '  - id: knowledge.not-a-parser',
        '  - id: knowledge.api-specs',
        '  - id: knowledge.imports',
        '  - id: knowledge.changelog',
        '  - id: knowledge.wiki',
        '',
      ].join('\n'),
    });
    expect(warnings.some((w) => w.includes('knowledge.not-a-parser') && w.includes('neither a built-in nor a plugin id'))).toBe(true);
    expect(warnings.some((w) => w.includes('knowledge.repo-map') && w.includes("catalogue's version"))).toBe(true);
  });

  it('warns that a required parser cannot be disabled, and keeps it', async () => {
    const { byId, warnings } = await run({
      file: ['parsers:', '  - id: knowledge.api-specs', '  - id: knowledge.imports', ''].join('\n'),
    });
    expect(byId.has('overview')).toBe(true);
    expect(warnings.some((w) => w.includes('knowledge.repo-map') && w.includes('stays selected'))).toBe(true);
  });

  it('warns on an invalid file and on an oversized one, and still stages the connector’s pipeline', async () => {
    const plain = await run();
    const broken = await run({ file: 'parsers: [not: valid: yaml' });
    expect(broken.warnings.some((w) => w.includes('.knowledge/pipeline.yml') && w.includes('not valid YAML'))).toBe(true);
    expect(broken.versions).toEqual(plain.versions);

    const huge = await run({ file: `${'# a comment line to pad the file to the cap\n'.repeat(2000)}` });
    expect(huge.warnings.some((w) => w.includes('larger than'))).toBe(true);
    expect(huge.versions).toEqual(plain.versions);
  });

  it('keys the plan on the effective pipeline and the file’s bytes', async () => {
    const plain = await run();
    const shaped = await run({
      file: ['parsers:', '  - id: knowledge.repo-map', '  - id: knowledge.wiki', '  - id: knowledge.api-specs', '  - id: knowledge.imports', ''].join('\n'),
    });
    expect(shaped.plan.key).not.toBe(plain.plan.key);
    expect(shaped.plan.key.endsWith(`:${shaped.plan.repoSteering.hash}`)).toBe(true);
  });

  it('lets the file name a plugin only when the connector allows it, and warns otherwise', async () => {
    const file = (id: string) =>
      ['parsers:', '  - id: knowledge.repo-map', '  - id: knowledge.api-specs', '  - id: knowledge.imports', `  - id: ${id}`, ''].join('\n');
    const asked: string[] = [];
    const resolvePlugin = vi.fn(async (pluginId: string, version: string) => {
      asked.push(`${pluginId}@${version}`);
      return null;
    });

    // pipelineSource defaults to the connector: the repository may not choose plugins.
    const refused = await run({ file: file('acme.foo'), ctx: { resolvePlugin } });
    expect(refused.warnings.some((w) => w.includes('acme.foo') && w.includes('does not let the repository choose plugins'))).toBe(true);
    expect(asked).toEqual([]);
    expect([...refused.byId.keys()].some((id) => id.startsWith('echo'))).toBe(false);

    // pipelineSource: repo — the entry is honoured, but nothing is approved yet.
    const unapproved = await run({
      file: file('acme.foo'),
      pipelineSource: 'repo',
      ctx: { resolvePlugin, resolveLatestPlugin: async () => null },
    });
    expect(unapproved.warnings.some((w) => w.includes('acme.foo') && w.includes('no approved version'))).toBe(true);
    expect(asked).toEqual([]);

    // Once an admin publishes a version, the same file runs it.
    const approved = await run({
      file: file('acme.foo'),
      pipelineSource: 'repo',
      ctx: {
        resolvePlugin: async (pluginId: string, version: string) => pluginRow(pluginId, version),
        resolveLatestPlugin: async (pluginId: string) => pluginRow(pluginId, '1.0.0'),
      },
    });
    expect(approved.warnings.filter((w) => w.includes('acme.foo'))).toEqual([]);
    expect(approved.byId.has('echo-1')).toBe(true);
    // A plugin the file added carries the applied salt of its effective selection.
    expect(approved.byId.get('echo-1')?.version).toBe(
      unitInputHash(approved.plan.archive.files, [], [
        `plugin:acme.foo@1.0.0`,
        'echo-1',
        expectedSalt({ id: 'acme.foo', version: '1.0.0', config: {} }),
      ]),
    );
  });
});

describe('indexCode follows the effective pipeline (#1735)', () => {
  it('leaves the stored index alone when the repository file disables knowledge.imports', async () => {
    const replace = vi.fn(async () => 1);
    const codeImports = vi.fn(async () => ({ headSha: null, edges: [], files: [], exports: [] }));
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const service = new ConnectorSyncService(
      { connector: { updateMany } } as never,
      { get: () => 12 } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { replace } as never,
      {} as never,
      {} as never,
    );
    const row = {
      id: 'c1',
      workspaceId: 'w1',
      config: { repoUrl: 'https://github.com/acme/demo', branch: 'main' },
      pipeline: { version: 1, parsers: EXPLICIT },
    };
    const warnings: string[] = [];
    const indexCode = (
      service as unknown as {
        indexCode: (row: unknown, adapter: unknown, ctx: unknown, warnings: string[]) => Promise<void>;
      }
    ).indexCode.bind(service);

    // The stored selection names knowledge.imports, but the file narrowed it away.
    await indexCode(row, { codeImports, effectiveParserIds: async () => ['knowledge.repo-map'] }, {}, warnings);
    expect(codeImports).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(updateMany).toHaveBeenCalledWith({ where: { id: row.id }, data: { codeIndexIssue: 'disabled' } });

    // The positive control: the effective pipeline still runs imports.
    await indexCode(
      row,
      { codeImports, effectiveParserIds: async () => ['knowledge.repo-map', 'knowledge.imports'] },
      { debug: vi.fn() },
      warnings,
    );
    expect(codeImports).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledTimes(1);
  });
});
