import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CONNECTOR_PARSERS,
  CONNECTOR_PLUGIN_API_VERSION,
  type ConnectorParserSelection,
  type ConnectorPluginCapabilities,
  type ConnectorPluginKind,
  type ConnectorPluginManifest,
  type ConnectorPipelineResolution,
} from '@knowledge/contracts';

/**
 * Plugin parser resolution (#1720, docs/features/91 § Plugins, § The sandbox).
 *
 * Every case is an acceptance criterion from the issue: an approved plugin
 * runs and stages its units attributed to the plugin, every refusal — scripts
 * off, nothing approved, a kind the slot does not take, a sandbox failure — is
 * a run warning naming `id@version` and the reason while the run continues,
 * the version salt moves only the plugin's units, and the gate off means
 * nothing runs and the resolver is never called.
 *
 * The sandbox is the real 6.2 `runPlugin` over the 6.2 fixtures — this spec
 * is the worker's door, so the door itself must be real. The resolver fake
 * answers exactly what the production lookup answers: the row for an approved
 * `id@version`, null for unknown and disabled alike.
 */
vi.mock('../src/common/safe-fetch.js', () => ({ safeFetch: vi.fn() }));
vi.mock('../src/connectors/adapters/repo-archive.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/connectors/adapters/repo-archive.js')>();
  return { ...real, downloadRepoArchive: vi.fn(), downloadRepoArchiveAtTag: vi.fn() };
});

const archive = await import('../src/connectors/adapters/repo-archive.js');
const { PipelineHost } = await import('../src/connectors/adapters/pipeline/pipeline.host.js');
const { resolvePluginForSlot } = await import('../src/connectors/plugin-resolution.js');
const { unitInputHash } = await import('../src/connectors/adapters/repo-map.js');
const { TreeSitterService } = await import('../src/connectors/adapters/tree-sitter.service.js');
const download = vi.mocked(archive.downloadRepoArchive);

type Ctx = import('../src/connectors/adapters/connector.types.js').ConnectorContext;
type ResolvedConnectorPlugin = import('../src/connectors/adapters/connector.types.js').ResolvedConnectorPlugin;
type ExternalRef = import('../src/connectors/adapters/connector.types.js').ExternalRef;
type PluginResolver = import('../src/connectors/plugin-discovery.js').PluginResolver;
type BuiltInParser = import('../src/connectors/adapters/pipeline/pipeline.types.js').BuiltInParser;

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

const FIXTURES = join(import.meta.dirname, 'fixtures', 'plugins');
const enc = new TextEncoder();

function fixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURES, name)));
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** A manifest the contracts' validator accepts, for the kind under test. */
const CAPABILITIES_BY_KIND: Record<ConnectorPluginKind, ConnectorPluginCapabilities> = {
  parser: { units: true },
  builder: { edges: true },
  both: { units: true, edges: true },
};

function manifestFor(id: string, version: string, kind: ConnectorPluginKind): ConnectorPluginManifest {
  const capabilities: ConnectorPluginCapabilities = CAPABILITIES_BY_KIND[kind];
  return {
    id,
    version,
    kind,
    apiVersion: CONNECTOR_PLUGIN_API_VERSION,
    entry: 'index.js',
    config: [],
    capabilities,
    description: 'a fixture plugin for the run spec',
  };
}

/** The approved row the production lookup would answer with for `id@version`. */
function rowFor(
  pluginId: string,
  version: string,
  artifactName: string,
  kind: ConnectorPluginKind = 'parser',
): ResolvedConnectorPlugin {
  const artifact = fixture(artifactName);
  return {
    id: `row-${pluginId}-${version}`,
    pluginId,
    version,
    kind,
    manifest: manifestFor(pluginId, version, kind),
    artifact,
    checksum: sha256(artifact),
  };
}

/**
 * The workspace's approval table, answering exactly what the production lookup
 * answers: the row for an approved `id@version`, null for an unknown id and
 * for a version the table marks disabled — the collapse #1713 shipped. A fake
 * that ignored its arguments would make every negative case pass for the wrong
 * reason, so the table keys on `id@version` and honours `disabled`.
 */
function resolver(
  table: Record<string, { row?: ResolvedConnectorPlugin; disabled?: boolean }>,
): { fn: PluginResolver; asked: string[] } {
  const asked: string[] = [];
  const fn: PluginResolver = async (pluginId, version) => {
    asked.push(`${pluginId}@${version}`);
    const entry = table[`${pluginId}@${version}`];
    if (!entry || entry.disabled) return null;
    return entry.row ?? null;
  };
  return { fn, asked };
}

/** The archive the run reads: a few source files, no plugin packages. */
function fixtureArchive(): import('../src/connectors/adapters/repo-archive.js').RepoArchive {
  const files = new Map<string, Uint8Array>();
  files.set('package.json', enc.encode(JSON.stringify({ name: 'demo', private: true })));
  files.set('src/index.ts', enc.encode('export function main(): void {}\n'));
  files.set('src/util.ts', enc.encode('export function util(): number { return 1; }\n'));
  return { files, skipped: { oversize: 0, binary: 0 }, branch: 'main', headSha: 'b'.repeat(40) };
}

function values(pluginScripts: boolean, timeoutMs: number): Record<string, unknown> {
  return {
    WIKI_MAX_EFFORT: 'medium',
    WIKI_DIAGRAM_MAX_NODES: 40,
    WIKI_HIGH_EFFORT_MAX_TOOL_CALLS: 5,
    CHANGELOG_MAX_RELEASES: 10,
    CHANGELOG_MAX_COMMITS_PER_RELEASE: 500,
    CONNECTOR_PLUGIN_SCRIPTS: pluginScripts,
    CONNECTOR_PLUGIN_TIMEOUT_MS: timeoutMs,
  };
}

function host(pluginScripts = true, timeoutMs = 5_000, parsers?: readonly BuiltInParser[]) {
  return new PipelineHost(
    new TreeSitterService(),
    { resolve: async () => ({ enabled: true, config: { enabled: true, maxToolCalls: 24 }, instructions: '', missing: [] }) } as never,
    { chat: vi.fn() } as never,
    { assertWithinBudget: async () => undefined } as never,
    { get: (key: string) => values(pluginScripts, timeoutMs)[key] } as never,
    parsers,
  );
}

/** A built-in parser the spec injects under a real catalogue id, emitting fixed units. */
function injectedParser(units: ExternalRef[]): BuiltInParser {
  const info = CONNECTOR_PARSERS.find((parser) => parser.id === 'knowledge.repo-map')!;
  return { info, parse: async () => ({ units, warnings: [] }) };
}

function ctx(parsers: ConnectorParserSelection[], resolvePlugin?: PluginResolver): Ctx {
  const pipeline: ConnectorPipelineResolution = { source: 'explicit', parsers, builders: [] };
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

describe('the plugin parser path', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('runs an approved plugin in the sandbox, stages its units and attributes them to the plugin', async () => {
    download.mockResolvedValue(fixtureArchive());
    const approvals = resolver({ 'acme.foo@1.0.0': { row: rowFor('acme.foo', '1.0.0', 'deterministic-echo.js') } });
    // The injected built-in collides with the plugin's unit on purpose: the
    // duplicate warning names the plugin as the first owner, which is the
    // owner map's only observable face.
    const c = ctx(
      [
        { id: 'acme.foo', version: '1.0.0', config: {} },
        { id: 'knowledge.repo-map', version: 1, config: {} },
      ],
      approvals.fn,
    );
    const warnings: string[] = [];
    c.warn = (message) => warnings.push(message);
    const units = await host(true, 5_000, [injectedParser([{ externalId: 'echo-1', title: 'a collision' }])]).units(c);

    expect(units.map((unit) => unit.externalId)).toContain('echo-1');
    // The unit is the plugin's: the host stamped the version with the plugin's salt.
    const echo = units.find((unit) => unit.externalId === 'echo-1');
    expect(echo?.version).toBe(unitInputHash(fixtureArchive().files, [], ['plugin:acme.foo@1.0.0', 'echo-1']));
    // Attribution: the collision warning names the plugin first, then the built-in.
    expect(
      warnings.some(
        (warning) =>
          warning.includes('echo-1') && warning.includes('acme.foo') && warning.includes('knowledge.repo-map'),
      ),
    ).toBe(true);
    // The resolver was asked exactly once, for the exact ref.
    expect(approvals.asked).toEqual(['acme.foo@1.0.0']);
  });

  it('warns and moves on when the version is unknown, disabled or of the wrong kind', async () => {
    download.mockResolvedValue(fixtureArchive());
    const approvals = resolver({
      'acme.disabled@1.0.0': { row: rowFor('acme.disabled', '1.0.0', 'deterministic-echo.js'), disabled: true },
      'acme.builder@1.0.0': { row: rowFor('acme.builder', '1.0.0', 'deterministic-echo.js', 'builder') },
    });
    const c = ctx(
      [
        { id: 'acme.unknown', version: '9.9.9', config: {} }, // not in the table at all
        { id: 'acme.disabled', version: '1.0.0', config: {} }, // a row exists, but disabled
        { id: 'acme.builder', version: '1.0.0', config: {} }, // builder kind, parsers slot
        { id: 'knowledge.repo-map', version: 1, config: {} }, // a built-in still stages
      ],
      approvals.fn,
    );
    const warnings: string[] = [];
    c.warn = (message) => warnings.push(message);
    const units = await host(true, 5_000, [injectedParser([{ externalId: 'built-in-unit', title: 'still alive' }])]).units(c);

    // The run completed and the worker stayed alive: the built-in's unit staged.
    expect(units.map((unit) => unit.externalId)).toContain('built-in-unit');
    // Unknown and disabled alike: one shared reason, each naming its own id@version.
    expect(
      warnings.some((warning) => warning.includes('acme.unknown@9.9.9') && warning.includes('no approved version')),
    ).toBe(true);
    expect(
      warnings.some((warning) => warning.includes('acme.disabled@1.0.0') && warning.includes('no approved version')),
    ).toBe(true);
    // The builder kind is refused in the parsers slot, naming the kind and the slot.
    expect(
      warnings.some(
        (warning) => warning.includes('acme.builder@1.0.0') && warning.includes('builder') && warning.includes('parsers'),
      ),
    ).toBe(true);
    // The sandbox never ran for any of them.
    expect(units.filter((unit) => unit.externalId === 'echo-1')).toHaveLength(0);
    // The worker stays alive: the same host serves a healthy run afterwards.
    const healthy = resolver({ 'acme.foo@1.0.0': { row: rowFor('acme.foo', '1.0.0', 'deterministic-echo.js') } });
    const c2 = ctx([{ id: 'acme.foo', version: '1.0.0', config: {} }], healthy.fn);
    const units2 = await host(true).units(c2);
    expect(units2.map((unit) => unit.externalId)).toContain('echo-1');
  });

  it('contributes no units and one runFailed warning when the plugin times out, and the next run still serves', async () => {
    download.mockResolvedValue(fixtureArchive());
    const h = host(true, 200);
    const spinning = resolver({ 'acme.spin@1.0.0': { row: rowFor('acme.spin', '1.0.0', 'infinite-loop.js') } });
    const c = ctx([{ id: 'acme.spin', version: '1.0.0', config: {} }], spinning.fn);
    const warnings: string[] = [];
    c.warn = (message) => warnings.push(message);
    const units = await h.units(c);
    expect(units).toEqual([]);
    // One warning, exactly: the plugin is the only selection, nothing else warns.
    expect(warnings).toHaveLength(1);
    const failed = warnings.filter((warning) => warning.includes('acme.spin@1.0.0'));
    expect(failed).toHaveLength(1);
    expect(failed[0]).toContain('timeout');
    // The same host serves the next run: a fresh context, a healthy plugin.
    const healthy = resolver({ 'acme.foo@1.0.0': { row: rowFor('acme.foo', '1.0.0', 'deterministic-echo.js') } });
    const c2 = ctx([{ id: 'acme.foo', version: '1.0.0', config: {} }], healthy.fn);
    const units2 = await h.units(c2);
    expect(units2.map((unit) => unit.externalId)).toContain('echo-1');
  });

  it('contributes no units and one runFailed warning when the plugin breaches a cap', async () => {
    download.mockResolvedValue(fixtureArchive());
    const approvals = resolver({ 'acme.huge@1.0.0': { row: rowFor('acme.huge', '1.0.0', 'oversized-units.js') } });
    const c = ctx([{ id: 'acme.huge', version: '1.0.0', config: {} }], approvals.fn);
    const warnings: string[] = [];
    c.warn = (message) => warnings.push(message);
    const units = await host(true).units(c);
    expect(units).toEqual([]);
    // One warning, exactly: the plugin is the only selection, nothing else warns.
    expect(warnings).toHaveLength(1);
    const failed = warnings.filter((warning) => warning.includes('acme.huge@1.0.0'));
    expect(failed).toHaveLength(1);
    expect(failed[0]).toContain('cap');
    // The next run still serves: a fresh context, a healthy plugin.
    const healthy = resolver({ 'acme.foo@1.0.0': { row: rowFor('acme.foo', '1.0.0', 'deterministic-echo.js') } });
    const c2 = ctx([{ id: 'acme.foo', version: '1.0.0', config: {} }], healthy.fn);
    const units2 = await host(true).units(c2);
    expect(units2.map((unit) => unit.externalId)).toContain('echo-1');
  });

  it('moves only the plugin’s units when the plugin’s version changes, and re-runs byte-identically', async () => {
    download.mockResolvedValue(fixtureArchive());
    const h = host(true);
    const run = async (version: string): Promise<ExternalRef[]> => {
      const approvals = resolver({
        [`acme.foo@${version}`]: { row: rowFor('acme.foo', version, 'deterministic-echo.js') },
      });
      const c = ctx(
        [
          { id: 'knowledge.repo-map', version: 1, config: {} },
          { id: 'acme.foo', version, config: {} },
        ],
        approvals.fn,
      );
      const warnings: string[] = [];
      c.warn = (message) => warnings.push(message);
      return h.units(c);
    };
    const first = await run('1.0.0');
    const second = await run('2.0.0');
    const rerun = await run('1.0.0');

    const echoOf = (units: ExternalRef[]) => units.find((unit) => unit.externalId === 'echo-1');
    // The plugin's unit moves with the plugin's version…
    expect(echoOf(second)?.version).not.toBe(echoOf(first)?.version);
    // …and only with it: the same version over the same archive hashes identically,
    // title included — two runs of one artifact are byte-identical.
    expect(echoOf(rerun)).toEqual(echoOf(first));
    // Built-in units are byte-identical throughout — the archive never moved.
    const builtIns = (units: ExternalRef[]) =>
      units.filter((unit) => unit.externalId !== 'echo-1').map((unit) => [unit.externalId, unit.version]);
    expect(builtIns(second)).toEqual(builtIns(first));
    expect(builtIns(rerun)).toEqual(builtIns(first));
  });

  it('keeps a pinned plugin version when the repository file names the same plugin without one', async () => {
    const base = fixtureArchive();
    base.files.set(
      '.knowledge/pipeline.yml',
      enc.encode(['parsers:', '  - id: knowledge.repo-map', '  - id: acme.foo', ''].join('\n')),
    );
    download.mockResolvedValue(base);
    const approvals = resolver({ 'acme.foo@1.0.0': { row: rowFor('acme.foo', '1.0.0', 'deterministic-echo.js') } });
    const latest = vi.fn(async () => rowFor('acme.foo', '2.0.0', 'deterministic-echo.js'));
    const c = ctx(
      [
        { id: 'acme.foo', version: '1.0.0', config: {} },
        { id: 'knowledge.repo-map', version: 1, config: {} },
      ],
      approvals.fn,
    );
    // The file may steer the plugin only when the connector lets it, and it never
    // bumps a version the connector pinned: the newest-approved lookup is not asked.
    c.config = { ...c.config, pipelineSource: 'repo' };
    c.resolveLatestPlugin = latest;
    const warnings: string[] = [];
    c.warn = (message) => warnings.push(message);

    const units = await host(true, 5_000, [injectedParser([])]).units(c);
    expect(latest).not.toHaveBeenCalled();
    expect(approvals.asked).toEqual(['acme.foo@1.0.0']);
    expect(units.map((unit) => unit.externalId)).toEqual(['echo-1']);
    expect(warnings.filter((warning) => warning.includes('pipeline.yml'))).toEqual([]);
  });

  it('executes nothing and warns when the gate is off, without ever calling the resolver', async () => {
    download.mockResolvedValue(fixtureArchive());
    const approvals = resolver({ 'acme.foo@1.0.0': { row: rowFor('acme.foo', '1.0.0', 'deterministic-echo.js') } });
    const c = ctx([{ id: 'acme.foo', version: '1.0.0', config: {} }], approvals.fn);
    const warnings: string[] = [];
    c.warn = (message) => warnings.push(message);
    const units = await host(false).units(c);
    // The gate is checked before the resolver: off means off, nothing is asked.
    expect(approvals.asked).toEqual([]);
    expect(
      warnings.some((warning) => warning.includes('acme.foo@1.0.0') && warning.includes('plugin scripts are disabled')),
    ).toBe(true);
    expect(units).toEqual([]);
  });

  it('warns not-approved when the context carries no resolver', async () => {
    download.mockResolvedValue(fixtureArchive());
    const c = ctx([{ id: 'acme.foo', version: '1.0.0', config: {} }], undefined);
    const warnings: string[] = [];
    c.warn = (message) => warnings.push(message);
    const units = await host(true).units(c);
    expect(
      warnings.some((warning) => warning.includes('acme.foo@1.0.0') && warning.includes('no approved version')),
    ).toBe(true);
    expect(units).toEqual([]);
  });
});

describe('resolvePluginForSlot', () => {
  it('refuses with gateOff before the resolver is ever called', async () => {
    const approvals = resolver({ 'acme.foo@1.0.0': { row: rowFor('acme.foo', '1.0.0', 'deterministic-echo.js') } });
    const resolution = await resolvePluginForSlot(approvals.fn, 'parsers', { id: 'acme.foo', version: '1.0.0' }, false);
    expect(resolution).toEqual({ ok: false, reason: 'gateOff' });
    expect(approvals.asked).toEqual([]);
  });

  it('refuses with notApproved when the resolver answers null', async () => {
    const approvals = resolver({});
    const resolution = await resolvePluginForSlot(approvals.fn, 'parsers', { id: 'acme.foo', version: '1.0.0' }, true);
    expect(resolution).toEqual({ ok: false, reason: 'notApproved' });
    expect(approvals.asked).toEqual(['acme.foo@1.0.0']);
  });

  it('takes the kinds each slot allows and refuses the rest, carrying the row', async () => {
    const table = {
      'acme.parser@1.0.0': { row: rowFor('acme.parser', '1.0.0', 'deterministic-echo.js', 'parser') },
      'acme.both@1.0.0': { row: rowFor('acme.both', '1.0.0', 'deterministic-echo.js', 'both') },
      'acme.builder@1.0.0': { row: rowFor('acme.builder', '1.0.0', 'deterministic-echo.js', 'builder') },
    };
    // The parsers slot takes parser and both.
    for (const id of ['acme.parser', 'acme.both']) {
      const resolution = await resolvePluginForSlot(resolver(table).fn, 'parsers', { id, version: '1.0.0' }, true);
      expect(resolution.ok, id).toBe(true);
    }
    // The builders slot takes builder and both.
    for (const id of ['acme.builder', 'acme.both']) {
      const resolution = await resolvePluginForSlot(resolver(table).fn, 'builders', { id, version: '1.0.0' }, true);
      expect(resolution.ok, id).toBe(true);
    }
    // The parsers slot refuses the builder kind, and the refusal carries the
    // row so the caller's warning can name the kind it refused.
    const refused = await resolvePluginForSlot(resolver(table).fn, 'parsers', { id: 'acme.builder', version: '1.0.0' }, true);
    expect(refused).toEqual({ ok: false, reason: 'kindMismatch', plugin: table['acme.builder@1.0.0']?.row });
    // The refusal is symmetric: the builders slot refuses the parser kind, carrying its row.
    const refusedParser = await resolvePluginForSlot(resolver(table).fn, 'builders', { id: 'acme.parser', version: '1.0.0' }, true);
    expect(refusedParser).toEqual({ ok: false, reason: 'kindMismatch', plugin: table['acme.parser@1.0.0']?.row });
  });
});