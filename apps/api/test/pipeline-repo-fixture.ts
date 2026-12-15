import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CONNECTOR_PLUGIN_API_VERSION,
  type ConnectorPluginCapabilities,
  type ConnectorPluginKind,
  type ConnectorPluginManifest,
} from '@knowledge/contracts';
import type { RepoArchive } from '../src/connectors/adapters/repo-archive.js';

/**
 * The phase 7.6 gate's fixture repository (#1739): one archive carrying every
 * repository-side input the pipeline reads — `.knowledge/pipeline.yml`,
 * `.knowledge/wiki.yml` and, when a case asks for it, a plugin package under
 * `.knowledge/plugins/<id>/` — over the small monorepo the other pipeline
 * specs share (two modules, one import edge, an OpenAPI file).
 *
 * Deterministic on purpose: the same options produce the same bytes and the
 * same map insertion order, which is what lets the gate assert byte-identical
 * unit versions across two runs and two syncs.
 */

/** The commit every fixture archive claims as its head — what `publish` approves against. */
export const FIXTURE_COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

const PIPELINE_PLUGINS_DIR = join(import.meta.dirname, 'fixtures', 'plugins');

/** The manifest-accepted capabilities for each plugin kind. */
const CAPABILITIES: Record<ConnectorPluginKind, ConnectorPluginCapabilities> = {
  parser: { units: true },
  builder: { edges: true },
  both: { units: true, edges: true },
};

/** A fixture plugin package: the manifest plus one entry file from the 6.2 corpus. */
export interface FixturePlugin {
  id: string;
  version?: string;
  kind?: ConnectorPluginKind;
  /** A file under `test/fixtures/plugins/`; the deterministic echo unless a case needs another. */
  entryFile?: string;
  /** Extra manifest fields (config, capabilities) when a case cares. */
  manifest?: Partial<ConnectorPluginManifest>;
}

export interface FixtureRepoOptions {
  /** The `.knowledge/pipeline.yml` body. Undefined = the fixture's default restatement, null = no file. */
  pipeline?: string | null;
  /** The `.knowledge/wiki.yml` body. Undefined = the fixture's default, null = no file. */
  wiki?: string | null;
  /** A plugin package the repository ships, or null for none. */
  plugin?: FixturePlugin | null;
  /** Extra repository files on top of the fixture's own (a case replacing one, say). */
  extra?: Record<string, string>;
}

/** The fixture monorepo: a workspace with two modules, an import edge and a spec file. */
const REPO: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'acme/fixture', private: true, dependencies: { lodash: '4.17.21' } }),
  'apps/api/package.json': JSON.stringify({ name: '@acme/api', dependencies: { '@acme/core': '1.0.0' } }),
  'apps/api/src/main.ts':
    "import { load } from '../../../packages/core/src/index.js';\nexport function bootstrap(): void { load('fixture'); }\n",
  'packages/core/package.json': JSON.stringify({ name: '@acme/core' }),
  'packages/core/src/index.ts': 'export function load(id: string): number { return id.length; }\n',
  'openapi.yaml': ['openapi: 3.0.0', 'info:', '  title: Fixture API', '  version: 1.0.0', 'paths: {}', ''].join('\n'),
};

/** The default `.knowledge/wiki.yml`: the changelog section on, so the baseline stages release notes. */
const DEFAULT_WIKI_YML = 'version: 1\nsections: [overview, architecture, modules, changelog]\n';

/**
 * The default `.knowledge/pipeline.yml`: a plain restatement of the connector's
 * own five-parser selection (no config, no narrowing), so a case that edits one
 * line of it changes exactly that line.
 */
const DEFAULT_PIPELINE_YML = [
  'version: 1',
  'parsers:',
  '  - id: knowledge.repo-map',
  '  - id: knowledge.wiki',
  '  - id: knowledge.changelog',
  '  - id: knowledge.api-specs',
  '  - id: knowledge.imports',
  'builders:',
  '  - id: knowledge.component-usage',
  '',
].join('\n');

/** The plugin's manifest, the same shape the approval route validates. */
function fixtureManifest(plugin: FixturePlugin): ConnectorPluginManifest {
  const version = plugin.version ?? '1.0.0';
  const kind = plugin.kind ?? 'parser';
  return {
    id: plugin.id,
    version,
    kind,
    apiVersion: CONNECTOR_PLUGIN_API_VERSION,
    entry: 'index.js',
    config: [],
    capabilities: CAPABILITIES[kind],
    description: 'a fixture plugin for the phase 7.6 gate',
    ...plugin.manifest,
  };
}

/** One entry file's bytes from the 6.2 plugin corpus. */
export function fixturePluginEntry(entryFile = 'deterministic-echo.js'): Uint8Array {
  return new Uint8Array(readFileSync(join(PIPELINE_PLUGINS_DIR, entryFile)));
}

/** sha256 over bytes, the checksum idiom the approval service stores and discovery reports. */
export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * The fixture archive. Insertion order is fixed (repo files, steering files,
 * then the plugin package) because the deterministic plugin reads `listFiles()`
 * and the version therefore depends on it.
 */
export function fixtureRepoArchive(options: FixtureRepoOptions = {}): RepoArchive {
  const enc = new TextEncoder();
  const files = new Map<string, Uint8Array>();
  for (const [path, text] of Object.entries(REPO)) files.set(path, enc.encode(text));
  if (options.wiki !== null) files.set('.knowledge/wiki.yml', enc.encode(options.wiki ?? DEFAULT_WIKI_YML));
  if (options.pipeline !== null) {
    files.set('.knowledge/pipeline.yml', enc.encode(options.pipeline ?? DEFAULT_PIPELINE_YML));
  }
  for (const [path, text] of Object.entries(options.extra ?? {})) files.set(path, enc.encode(text));
  if (options.plugin) {
    const manifest = fixtureManifest(options.plugin);
    files.set(`.knowledge/plugins/${options.plugin.id}/plugin.json`, enc.encode(JSON.stringify(manifest)));
    files.set(`.knowledge/plugins/${options.plugin.id}/index.js`, fixturePluginEntry(options.plugin.entryFile));
  }
  return { files, skipped: { oversize: 0, binary: 0 }, branch: 'main', headSha: FIXTURE_COMMIT };
}

/** The `.knowledge/pipeline.yml` body that lists exactly these parser ids and builders (the rest disabled). */
export function pipelineFile(parsers: string[], builders: string[] = ['knowledge.component-usage']): string {
  return [
    'version: 1',
    'parsers:',
    ...parsers.map((id) => `  - id: ${id}`),
    'builders:',
    ...builders.map((id) => `  - id: ${id}`),
    '',
  ].join('\n');
}
