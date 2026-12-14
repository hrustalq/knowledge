import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONNECTOR_PLUGIN_API_VERSION } from '@knowledge/contracts';

/**
 * Repository plugin discovery (#1719, docs/features/91 § Plugins).
 *
 * Two surfaces, one promise: the scan reports what a repository ships under
 * `.knowledge/plugins/` — id, version, kind, entry sha256 — and never
 * evaluates a byte. The pure function is fed an in-memory `RepoArchive`
 * (decision 9); the host tests ride the real `PipelineHost` over a fixture
 * archive, with the sandbox's door (`runPlugin`) mocked to throw so that any
 * reach for it fails the run loudly.
 */
vi.mock('../src/common/safe-fetch.js', () => ({ safeFetch: vi.fn() }));
vi.mock('../src/connectors/adapters/repo-archive.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/connectors/adapters/repo-archive.js')>();
  return { ...real, downloadRepoArchive: vi.fn(), downloadRepoArchiveAtTag: vi.fn() };
});
// Nothing else in the host's graph imports the sandbox, so the mock stays
// inert until something reaches for the door — which is exactly what the
// "never run" assertions below check.
vi.mock('../src/connectors/adapters/pipeline/plugin-host.js', () => ({
  runPlugin: vi.fn(() => {
    throw new Error('runPlugin was called — discovery must never run a plugin');
  }),
}));

const archive = await import('../src/connectors/adapters/repo-archive.js');
const { PipelineHost } = await import('../src/connectors/adapters/pipeline/pipeline.host.js');
const { discoverPlugins } = await import('../src/connectors/plugin-discovery.js');
const pluginHost = await import('../src/connectors/adapters/pipeline/plugin-host.js');
const { TreeSitterService } = await import('../src/connectors/adapters/tree-sitter.service.js');
const download = vi.mocked(archive.downloadRepoArchive);
const runPlugin = vi.mocked(pluginHost.runPlugin);

type Ctx = import('../src/connectors/adapters/connector.types.js').ConnectorContext;
type ResolvedConnectorPlugin = import('../src/connectors/adapters/connector.types.js').ResolvedConnectorPlugin;
type PluginResolver = import('../src/connectors/plugin-discovery.js').PluginResolver;
type DiscoveredPlugin = import('../src/connectors/plugin-discovery.js').DiscoveredPlugin;
type PluginPackage = Extract<DiscoveredPlugin, { manifest: unknown }>;
type PluginDefect = Extract<DiscoveredPlugin, { manifestError: string }>;
type ConnectorPipelineResolution = import('@knowledge/contracts').ConnectorPipelineResolution;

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
/** The entry bytes that would fail the sandbox loudly if anything evaluated them. */
const escapeBytes = readFileSync(join(import.meta.dirname, 'fixtures/plugins/escape.js'));
const escapeSha256 = createHash('sha256').update(escapeBytes).digest('hex');

/** A manifest the contracts' validator accepts: `parser` claiming `units`. */
function manifest(id: string, version: string, entry = 'index.js'): Record<string, unknown> {
  return {
    id,
    version,
    kind: 'parser',
    apiVersion: 1,
    entry,
    config: [],
    capabilities: { units: true, edges: false, codeIndex: false },
    description: 'the fixture package',
  };
}

/**
 * The fixture archive (decision 9): four packages over a few source files —
 * `acme.foo/1.0.0` valid with the escape-corpus entry, `acme.bad` a manifest
 * that is not JSON, `acme.noentry` a valid manifest whose entry is absent,
 * `acme.big` a valid manifest whose entry the loader skipped for size.
 */
function fixtureArchive(): import('../src/connectors/adapters/repo-archive.js').RepoArchive {
  const files = new Map<string, Uint8Array>();
  files.set('package.json', enc.encode(JSON.stringify({ name: 'demo', private: true })));
  files.set('src/index.ts', enc.encode('export function main(): void {}\n'));
  files.set('src/util.ts', enc.encode('export function util(): number { return 1; }\n'));
  files.set('.knowledge/plugins/acme.foo/plugin.json', enc.encode(JSON.stringify(manifest('acme.foo', '1.0.0'))));
  files.set('.knowledge/plugins/acme.foo/index.js', escapeBytes);
  files.set('.knowledge/plugins/acme.bad/plugin.json', enc.encode('{ not json'));
  files.set(
    '.knowledge/plugins/acme.noentry/plugin.json',
    enc.encode(JSON.stringify(manifest('acme.noentry', '1.0.0'))),
  );
  files.set('.knowledge/plugins/acme.big/plugin.json', enc.encode(JSON.stringify(manifest('acme.big', '1.0.0'))));
  return {
    files,
    skipped: { oversize: 1, binary: 0 },
    skippedPaths: ['.knowledge/plugins/acme.big/index.js'],
    branch: 'main',
    headSha: 'b'.repeat(40),
  };
}

/**
 * The workspace's approval table, answering exactly what the production lookup
 * answers: the approved row for an `id@version` it holds, null for every other
 * id — unknown and disabled alike, the collapse #1713 shipped. A fake that
 * ignored its arguments would make every negative case pass for the wrong
 * reason, so the table keys on `id@version`.
 */
function resolver(approved: string[]): { fn: PluginResolver; asked: string[] } {
  const asked: string[] = [];
  const fn: PluginResolver = async (pluginId, version) => {
    asked.push(`${pluginId}@${version}`);
    return approved.includes(`${pluginId}@${version}`) ? rowFor(pluginId, version) : null;
  };
  return { fn, asked };
}

/** The row the approval lookup would answer with; discovery reads its presence only. */
function rowFor(pluginId: string, version: string): ResolvedConnectorPlugin {
  const artifact = new Uint8Array();
  return {
    id: `row-${pluginId}-${version}`,
    pluginId,
    version,
    kind: 'parser',
    manifest: {
      id: pluginId,
      version,
      kind: 'parser',
      apiVersion: CONNECTOR_PLUGIN_API_VERSION,
      entry: 'index.js',
      config: [],
      capabilities: { units: true, edges: false, codeIndex: false },
      description: 'the fixture package',
    },
    artifact,
    checksum: createHash('sha256').update(artifact).digest('hex'),
  };
}

function pkg(rows: DiscoveredPlugin[], pluginId: string): PluginPackage | undefined {
  const row = rows.find((candidate) => candidate.pluginId === pluginId);
  if (row && 'manifest' in row) return row;
  return undefined;
}

function defect(rows: DiscoveredPlugin[], pluginId: string): PluginDefect | undefined {
  const row = rows.find((candidate) => candidate.pluginId === pluginId);
  if (row && 'manifestError' in row) return row;
  return undefined;
}

describe('discoverPlugins', () => {
  it('reports the valid package with its id, version, kind and entry sha256', async () => {
    const { fn } = resolver([]);
    const rows = await discoverPlugins(fixtureArchive(), fn);
    const foo = pkg(rows, 'acme.foo');
    expect(foo).toBeDefined();
    expect(foo?.manifest.version).toBe('1.0.0');
    expect(foo?.kind).toBe('parser');
    expect(foo?.entrySha256).toBe(escapeSha256);
    expect(foo?.entryDefect).toBeNull();
  });

  it('reports an approved version installed and an unapproved one not installed', async () => {
    const approved = resolver(['acme.foo@1.0.0']);
    const rows = await discoverPlugins(fixtureArchive(), approved.fn);
    expect(pkg(rows, 'acme.foo')?.installed).toBe(true);
    // The other valid packages ship, but nothing approves them.
    expect(pkg(rows, 'acme.noentry')?.installed).toBe(false);
    expect(pkg(rows, 'acme.big')?.installed).toBe(false);
    // The approval was asked per valid package — never for the invalid one,
    // which has no version to ask about.
    expect(approved.asked).toContain('acme.foo@1.0.0');
    expect(approved.asked).toContain('acme.noentry@1.0.0');
    expect(approved.asked.some((ref) => ref.startsWith('acme.bad@'))).toBe(false);
  });

  it('reports an invalid manifest as a defect, with the validator\'s stable reason', async () => {
    const { fn } = resolver([]);
    const rows = await discoverPlugins(fixtureArchive(), fn);
    const bad = defect(rows, 'acme.bad');
    expect(bad).toBeDefined();
    expect(bad?.manifestError).toBe('not-json');
    expect(bad?.installed).toBe(false);
  });

  it('refuses a manifest over the cap before parsing it', async () => {
    const { fn } = resolver([]);
    const files = new Map<string, Uint8Array>();
    // Over 64 KB and carrying an unknown key: a parse would answer
    // `manifest-unknown-key:padding`, so `too-large` proves the cap came first.
    const huge = { ...manifest('acme.huge', '1.0.0'), padding: 'x'.repeat(70_000) };
    files.set('.knowledge/plugins/acme.huge/plugin.json', enc.encode(JSON.stringify(huge)));
    const rows = await discoverPlugins(
      { files, skipped: { oversize: 0, binary: 0 }, branch: 'main', headSha: 'b'.repeat(40) },
      fn,
    );
    expect(defect(rows, 'acme.huge')?.manifestError).toBe('too-large');
  });

  it('reports a missing entry as missing, never as skipped', async () => {
    const { fn } = resolver([]);
    const rows = await discoverPlugins(fixtureArchive(), fn);
    const noentry = pkg(rows, 'acme.noentry');
    expect(noentry?.entrySha256).toBeNull();
    expect(noentry?.entryDefect).toBe('missing');
  });

  it('reports a size-skipped entry as skipped, never as missing', async () => {
    const { fn } = resolver([]);
    const rows = await discoverPlugins(fixtureArchive(), fn);
    const big = pkg(rows, 'acme.big');
    expect(big?.entrySha256).toBeNull();
    expect(big?.entryDefect).toBe('skipped');
  });
});

describe('the run', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function values(pluginScripts: boolean): Record<string, unknown> {
    return {
      WIKI_MAX_EFFORT: 'medium',
      WIKI_DIAGRAM_MAX_NODES: 40,
      WIKI_HIGH_EFFORT_MAX_TOOL_CALLS: 5,
      CHANGELOG_MAX_RELEASES: 10,
      CHANGELOG_MAX_COMMITS_PER_RELEASE: 500,
      CONNECTOR_PLUGIN_SCRIPTS: pluginScripts,
      CONNECTOR_PLUGIN_TIMEOUT_MS: 5_000,
    };
  }

  function host(pluginScripts: boolean) {
    return new PipelineHost(
      new TreeSitterService(),
      { resolve: async () => ({ enabled: true, config: { enabled: true, maxToolCalls: 24 }, instructions: '', missing: [] }) } as never,
      { chat: vi.fn() } as never,
      { assertWithinBudget: async () => undefined } as never,
      { get: (key: string) => values(pluginScripts)[key] } as never,
    );
  }

  function ctx(resolvePlugin?: PluginResolver): Ctx {
    const pipeline: ConnectorPipelineResolution = {
      source: 'explicit',
      parsers: [{ id: 'knowledge.repo-map', version: 1, config: {} }],
      builders: [],
    };
    return {
      connectorId: 'c1',
      workspaceId: 'w1',
      config: { repoUrl: 'https://github.com/acme/demo' },
      pipeline,
      credential: null,
      onStage: async () => undefined,
      debug: () => undefined,
      allowPrivate: false,
      userId: 'u1',
      locale: 'en',
      warn: undefined,
      resolvePlugin,
    };
  }

  it('reports what the repository ships and stages its built-in units normally', async () => {
    const warnings: string[] = [];
    const { fn, asked } = resolver(['acme.foo@1.0.0']);
    const c = ctx(fn);
    c.warn = (message) => warnings.push(message);
    download.mockResolvedValue(fixtureArchive());
    const units = await host(true).units(c);
    // The built-in units stage as if the scan had not happened (decision 8).
    expect(units.map((unit) => unit.externalId)).toContain('overview');
    // The summary line names the counts, in the doc's sentence.
    expect(
      warnings.some(
        (warning) =>
          warning.includes('4 plugin(s) found') &&
          warning.includes('1 installed') &&
          warning.includes('3 not installed'),
      ),
    ).toBe(true);
    // The approved package is named with id, version, kind and entry sha256.
    const foo = warnings.find((warning) => warning.includes('acme.foo@1.0.0'));
    expect(foo).toContain('parser');
    expect(foo).toContain(escapeSha256);
    expect(foo).toContain('installed');
    // Each defect reports itself: the invalid manifest, the missing entry and
    // the size-skipped entry.
    expect(warnings.some((warning) => warning.includes('acme.bad') && warning.includes('not-json'))).toBe(true);
    expect(warnings.some((warning) => warning.includes('acme.noentry') && warning.includes('is not in the repository'))).toBe(true);
    expect(warnings.some((warning) => warning.includes('acme.big') && warning.includes('skipped'))).toBe(true);
    // The approval was asked per valid package, and never for the invalid one.
    expect(asked).toContain('acme.foo@1.0.0');
    expect(asked.some((ref) => ref.startsWith('acme.bad@'))).toBe(false);
    // No plugin byte was evaluated: the escape-corpus entry would fail the
    // sandbox loudly if anything reached for it.
    expect(runPlugin).not.toHaveBeenCalled();
  });

  it('stays invisible when CONNECTOR_PLUGIN_SCRIPTS is off', async () => {
    const warnings: string[] = [];
    const { fn, asked } = resolver(['acme.foo@1.0.0']);
    const c = ctx(fn);
    c.warn = (message) => warnings.push(message);
    download.mockResolvedValue(fixtureArchive());
    const units = await host(false).units(c);
    expect(units.map((unit) => unit.externalId)).toContain('overview');
    expect(warnings.filter((warning) => warning.includes('plugin'))).toEqual([]);
    expect(asked).toEqual([]);
    expect(runPlugin).not.toHaveBeenCalled();
  });
});