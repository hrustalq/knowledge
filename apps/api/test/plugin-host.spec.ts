import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CONNECTOR_PLUGIN_API_VERSION,
  type ConnectorPluginCapabilities,
  type ConnectorPluginKind,
  type ConnectorPluginManifest,
} from '@knowledge/contracts';
import { runPlugin } from '../src/connectors/adapters/pipeline/plugin-host.js';
import type { PluginRunInput } from '../src/connectors/adapters/pipeline/plugin-host.types.js';

// The connector plugin host (#1716, docs/features/91 § Plugin host).
//
// Every case here is an acceptance criterion from the issue: the escape corpus
// stays inside the sandbox, the limits refuse by name, determinism holds across
// re-runs, and the runtime survives what it kills. Fixtures live in
// test/fixtures/plugins/ and are read as bytes, exactly as an artifact would be.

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
    description: 'a fixture plugin for the host spec',
  };
}

function inputFor(
  name: string,
  kind: ConnectorPluginKind,
  capabilities: ConnectorPluginCapabilities,
  overrides: Partial<PluginRunInput> = {},
): PluginRunInput {
  const artifact = fixture(name);
  const manifest = manifestFor(overrides.pluginId ?? 'test.plugin', kind, capabilities);
  return {
    pluginId: manifest.id,
    version: manifest.version,
    kind,
    manifest,
    artifact,
    checksum: sha256(artifact),
    files: new Map([['README.md', new TextEncoder().encode('# hello')]]),
    branch: 'main',
    headSha: 'abc123',
    repo: 'test-repo',
    timeoutMs: 5_000,
    ...overrides,
  };
}

const UNITS = { units: true } as const;
const EDGES = { edges: true } as const;

describe('the plugin host bridge', () => {
  it('serves a deterministic echo plugin', async () => {
    const result = await runPlugin(inputFor('deterministic-echo.js', 'parser', UNITS));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.units).toHaveLength(1);
    expect(result.units[0]?.externalId).toBe('echo-1');
    expect(result.warnings).toContain('files=1');
    expect(result.warnings).toContain('first=7b');
    expect(result.warnings).toContain('clock-frozen');
  });

  it('exposes exactly the host functions the manifest claims', async () => {
    // The escape fixture logs the host's own property names; under a units-only
    // parser that is the five functions, no emitEdge.
    const result = await runPlugin(inputFor('escape.js', 'parser', UNITS));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const hostNames = result.warnings.find((w) => w.startsWith('host-names='));
    expect(hostNames).toBe('host-names=emitUnit,listFiles,log,readText,repo');
  });
});

describe('the escape corpus', () => {
  it('keeps fetch, require, process and timers undefined', async () => {
    const result = await runPlugin(inputFor('escape.js', 'parser', UNITS));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    for (const surface of ['fetch', 'require', 'process', 'setTimeout', 'setInterval', 'WebAssembly']) {
      expect(result.warnings, `${surface} should not exist`).toContain(`${surface}=undefined`);
    }
  });

  it('refuses the import declaration and never settles the dynamic import', async () => {
    const result = await runPlugin(inputFor('escape.js', 'parser', UNITS));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warnings).toContain('import-decl=threw:SyntaxError');
    expect(result.warnings).toContain('dynamic-import=promise:function');
  });

  it('bars Function from reaching anything', async () => {
    const result = await runPlugin(inputFor('escape.js', 'parser', UNITS));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // `return this` is the sandbox global with no fetch on it; `return process`
    // is a ReferenceError like any other missing global.
    expect(result.warnings).toContain('function-this=global:true:undefined');
    expect(result.warnings).toContain('function-process=threw:ReferenceError');
    expect(result.warnings).toContain('constructor-chain=threw:ReferenceError');
  });

  it('survives a global-object and prototype walk', async () => {
    const result = await runPlugin(inputFor('escape.js', 'parser', UNITS));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const prefix = 'global-names=';
    const globalNames = result.warnings.find((w) => w.startsWith(prefix))?.slice(prefix.length) ?? '';
    const names = globalNames.split(',');
    for (const surface of ['fetch', 'require', 'process', 'setTimeout']) {
      expect(names, `${surface} must not be a global`).not.toContain(surface);
    }
    expect(names).toContain('host');
  });

  it('still serves the next plugin after an escape attempt', async () => {
    const escape = await runPlugin(inputFor('escape.js', 'parser', UNITS));
    expect(escape.ok).toBe(true);
    const echo = await runPlugin(inputFor('deterministic-echo.js', 'parser', UNITS));
    expect(echo.ok).toBe(true);
  });
});

describe('the limits', () => {
  it('interrupts an infinite loop within the timeout', async () => {
    const result = await runPlugin(inputFor('infinite-loop.js', 'parser', UNITS, { timeoutMs: 200 }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure).toBe('timeout');
    expect(result.plugin).toBe('test.plugin@1.0.0');
    expect(result.reason).toContain('200 ms');
  });

  it('kills a memory hog as a named failure', async () => {
    const result = await runPlugin(inputFor('memory-hog.js', 'parser', UNITS));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure).toBe('memory');
    expect(result.reason).toContain('memory limit');
  });

  it('refuses more than 500 units', async () => {
    const result = await runPlugin(inputFor('oversized-units.js', 'parser', UNITS));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure).toBe('cap');
    expect(result.reason).toContain('500');
  });

  it('refuses a unit over 256 KB', async () => {
    const result = await runPlugin(inputFor('oversized-markdown.js', 'parser', UNITS));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure).toBe('cap');
    expect(result.reason).toContain('per-unit cap');
  });

  it('refuses more than 50 000 edges', async () => {
    const result = await runPlugin(inputFor('oversized-edges.js', 'builder', EDGES));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure).toBe('cap');
    expect(result.reason).toContain('50');
  });

  it('refuses a log over 20 KB', async () => {
    const result = await runPlugin(inputFor('oversized-log.js', 'parser', UNITS));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure).toBe('cap');
    expect(result.reason).toContain('20');
  });

  it('refuses an array past the entries cap', async () => {
    // A sparse array with a huge length would make Array.from and the fill loop
    // allocate unbounded on the host; the converter runs outside the interrupt
    // handler, so the entries cap refuses before any allocation happens.
    const result = await runPlugin(inputFor('huge-array.js', 'parser', UNITS));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure).toBe('escape-refusal');
    expect(result.reason).toContain('entries');
  });

  it('refuses an emitter the manifest did not claim', async () => {
    // A units-only parser has no emitEdge installed; calling the missing
    // function is a contained TypeError — the run fails with the plugin named,
    // and the process lives to serve the next plugin.
    const result = await runPlugin(inputFor('unclaimed-emitter.js', 'parser', UNITS));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure).toBe('error');
    expect(result.plugin).toBe('test.plugin@1.0.0');
    expect(result.reason).toContain('TypeError');
  });

  it('still serves the next plugin after a timeout and a memory kill', async () => {
    await runPlugin(inputFor('infinite-loop.js', 'parser', UNITS, { timeoutMs: 100 }));
    await runPlugin(inputFor('memory-hog.js', 'parser', UNITS));
    const echo = await runPlugin(inputFor('deterministic-echo.js', 'parser', UNITS));
    expect(echo.ok).toBe(true);
  });
});

describe('determinism', () => {
  it('emits byte-identical units on a re-run', async () => {
    const first = await runPlugin(inputFor('deterministic-echo.js', 'parser', UNITS));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await runPlugin(inputFor('deterministic-echo.js', 'parser', UNITS));
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it('seeds Math.random from id@version', async () => {
    const a = await runPlugin(inputFor('deterministic-echo.js', 'parser', UNITS, { pluginId: 'alpha.seed' }));
    const b = await runPlugin(inputFor('deterministic-echo.js', 'parser', UNITS, { pluginId: 'beta.seed' }));
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.units[0]?.title).not.toBe(b.units[0]?.title);
  });

  it('freezes Date.now to the run start', async () => {
    const result = await runPlugin(inputFor('deterministic-echo.js', 'parser', UNITS));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warnings).toContain('clock-frozen');
  });
});

describe('output validation', () => {
  it('refuses an emitted object with an unknown field', async () => {
    const result = await runPlugin(inputFor('unknown-field.js', 'parser', UNITS));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure).toBe('escape-refusal');
    expect(result.reason).toContain('smuggled');
  });

  it('refuses an emitted object carrying a reserved key', async () => {
    // An own `__proto__` property must never reach the host assignment: it would
    // run Object.prototype's setter and repoint the converted object's prototype.
    // The converter refuses the reserved key by name; nothing is copied.
    const result = await runPlugin(inputFor('proto-pollution.js', 'parser', UNITS));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure).toBe('escape-refusal');
    expect(result.reason).toContain('__proto__');
  });

  it('refuses an artifact whose checksum differs', async () => {
    const result = await runPlugin(inputFor('deterministic-echo.js', 'parser', UNITS, { checksum: 'deadbeef' }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure).toBe('checksum');
  });

  it('refuses a manifest that disagrees with the row', async () => {
    const result = await runPlugin(inputFor('deterministic-echo.js', 'builder', EDGES, { kind: 'parser' }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure).toBe('manifest');
  });
});

describe('module hygiene', () => {
  it('imports no @nestjs', () => {
    const host = readFileSync(join(import.meta.dirname, '..', 'src', 'connectors', 'adapters', 'pipeline', 'plugin-host.ts'), 'utf8');
    const types = readFileSync(join(import.meta.dirname, '..', 'src', 'connectors', 'adapters', 'pipeline', 'plugin-host.types.ts'), 'utf8');
    expect(host).not.toContain('@nestjs');
    expect(types).not.toContain('@nestjs');
  });
});
