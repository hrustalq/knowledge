import { describe, expect, it } from 'vitest';
import {
  CONNECTOR_PIPELINE_VERSION,
  PIPELINE_CONFIG_MAX_BYTES,
  PIPELINE_CONFIG_PATH,
  applyRepoPipeline,
  type ConnectorPipeline,
  type PipelineSteeringFile,
} from '@knowledge/contracts';
import {
  parsePipelineSteering,
  pipelineSteeringFromText,
  readPipelineSteering,
} from '../src/connectors/adapters/pipeline-steering.js';

/**
 * `.knowledge/pipeline.yml` (#1734, docs/features/91 § Scope inheritance and the
 * repository file): the loader (cap → `JSON_SCHEMA` + alias cap → zod → hash)
 * and the pure narrowing function the host, the effective view and the scope
 * apply all call.
 *
 * The cases are the issue's own: a valid file round-trips; a bad bytes file is
 * reported and never fatal; the hash moves with the bytes; the file narrows a
 * connector's pipeline but never adds a built-in selection, never bumps a
 * version and never overrides the connector's config; a plugin is honoured only
 * when `pipelineSource` is `'repo'`.
 */

const enc = new TextEncoder();
const files = (entries: Record<string, string>) =>
  new Map(Object.entries(entries).map(([path, text]) => [path, enc.encode(text)]));

const VALID_FILE = [
  'version: 1',
  'parsers:',
  '  - id: knowledge.repo-map',
  '  - id: knowledge.wiki',
  '    config: { sections: [architecture, data-flow], effort: low }',
  '  - id: acme.terraform-docs',
  'builders:',
  '  - id: knowledge.component-usage',
  '  - id: knowledge.path-mentions',
  '    config: { ignore: ["**/generated/**"] }',
].join('\n');

describe('parsePipelineSteering', () => {
  it('accepts a full file and keeps what it says', () => {
    const { file, errors } = parsePipelineSteering(VALID_FILE);
    expect(errors).toEqual([]);
    expect(file).toEqual({
      version: 1,
      parsers: [
        { id: 'knowledge.repo-map' },
        { id: 'knowledge.wiki', config: { sections: ['architecture', 'data-flow'], effort: 'low' } },
        { id: 'acme.terraform-docs' },
      ],
      builders: [
        { id: 'knowledge.component-usage' },
        { id: 'knowledge.path-mentions', config: { ignore: ['**/generated/**'] } },
      ],
    });
  });

  it('reports a bad YAML file without throwing', () => {
    const { file, errors } = parsePipelineSteering('parsers: [unclosed\n');
    expect(file).toBeNull();
    expect(errors[0]).toMatch(/not valid YAML/);
  });

  it('refuses YAML tags outside the JSON schema', () => {
    const { file, errors } = parsePipelineSteering('parsers: !!js/function "function () {}"');
    expect(file).toBeNull();
    expect(errors[0]).toMatch(/not valid YAML/);
  });

  it('refuses an alias bomb', () => {
    const bomb = ['parsers:', '  - id: &a acme.foo', ...Array.from({ length: 60 }, () => '  - id: *a')].join('\n');
    const { file, errors } = parsePipelineSteering(bomb);
    expect(file).toBeNull();
    expect(errors[0]).toMatch(/not valid YAML/);
  });

  it('names the path of an unknown key at either level', () => {
    const top = parsePipelineSteering('version: 1\nparsers: []\nstages: []\n');
    expect(top.file).toBeNull();
    expect(top.errors.some((e) => e.startsWith('(root):'))).toBe(true);

    const entry = parsePipelineSteering('parsers:\n  - id: knowledge.wiki\n    when: always\n');
    expect(entry.file).toBeNull();
    expect(entry.errors.some((e) => e.startsWith('parsers.0:'))).toBe(true);
  });

  it('refuses a version it does not know', () => {
    const { file, errors } = parsePipelineSteering('version: 2\n');
    expect(file).toBeNull();
    expect(errors.some((e) => e.startsWith('version:'))).toBe(true);
  });

  it('treats an empty file as one that says nothing', () => {
    expect(parsePipelineSteering('')).toEqual({ file: {}, errors: [] });
  });
});

describe('readPipelineSteering', () => {
  it('falls back to defaults when the file is absent', () => {
    expect(readPipelineSteering(files({}))).toEqual({ file: null, source: 'default', errors: [], hash: 'default' });
  });

  it('reads the file at the repository root and nothing else', () => {
    const steering = readPipelineSteering(files({ [PIPELINE_CONFIG_PATH]: VALID_FILE }));
    expect(steering.source).toBe('repo-file');
    expect(steering.errors).toEqual([]);
    expect(steering.file?.parsers?.map((p) => p.id)).toEqual(['knowledge.repo-map', 'knowledge.wiki', 'acme.terraform-docs']);
  });

  it('refuses an oversized file before parsing it, but still hashes it', () => {
    const big = `version: 1\n# ${'x'.repeat(PIPELINE_CONFIG_MAX_BYTES)}\n`;
    const steering = readPipelineSteering(files({ [PIPELINE_CONFIG_PATH]: big }));
    expect(steering.source).toBe('default');
    expect(steering.file).toBeNull();
    expect(steering.errors[0]).toMatch(/larger than/);
    expect(steering.hash).not.toBe('default');
  });

  it('moves the hash with the bytes, not with the parse', () => {
    const a = readPipelineSteering(files({ [PIPELINE_CONFIG_PATH]: 'parsers: [unclosed\n' }));
    const b = readPipelineSteering(files({ [PIPELINE_CONFIG_PATH]: 'parsers: [still-unclosed\n' }));
    expect(a.hash).not.toBe(b.hash);

    const invalid = readPipelineSteering(files({ [PIPELINE_CONFIG_PATH]: 'version: 2\n' }));
    const valid = readPipelineSteering(files({ [PIPELINE_CONFIG_PATH]: 'version: 1\n' }));
    expect(invalid.source).toBe('default');
    expect(valid.source).toBe('repo-file');
    expect(invalid.hash).not.toBe(valid.hash);
  });

  it('reads the same bytes from text, and treats null as no file', () => {
    expect(pipelineSteeringFromText(null)).toEqual({
      file: null,
      source: 'default',
      errors: [],
      hash: 'default',
    });
    expect(pipelineSteeringFromText(VALID_FILE).file).toEqual(parsePipelineSteering(VALID_FILE).file);
  });
});

const BASE: ConnectorPipeline = {
  version: CONNECTOR_PIPELINE_VERSION,
  parsers: [
    { id: 'knowledge.repo-map', version: 1, config: { subdir: 'src', maxModules: 24 } },
    { id: 'knowledge.wiki', version: 1, config: {} },
    { id: 'knowledge.changelog', version: 1, config: {} },
  ],
  builders: [
    { id: 'knowledge.component-usage', version: 1, config: {} },
    { id: 'knowledge.path-mentions', version: 1, config: { minSegments: 3, ignore: ['**/dist/**'] } },
  ],
};

const apply = (
  file: PipelineSteeringFile | null,
  pipelineSource: 'connector' | 'repo' = 'connector',
  base: ConnectorPipeline = BASE,
) => applyRepoPipeline(base, file, { pipelineSource });

describe('applyRepoPipeline', () => {
  it('leaves the connector pipeline alone when there is no file', () => {
    const applied = apply(null);
    expect(applied.parsers).toEqual(BASE.parsers);
    expect(applied.builders).toEqual(BASE.builders);
    expect(applied.disabled).toEqual([]);
    expect(applied.warnings).toEqual([]);
  });

  it('narrows nothing when a slot key is absent', () => {
    const applied = apply({ version: 1, builders: [] });
    expect(applied.parsers).toEqual(BASE.parsers);
    expect(applied.disabled).toEqual(['knowledge.component-usage', 'knowledge.path-mentions']);
  });

  it('disables an omitted optional silently, and keeps the required parser', () => {
    const applied = apply({ parsers: [{ id: 'knowledge.wiki' }] });
    expect(applied.parsers.map((p) => p.id)).toEqual(['knowledge.repo-map', 'knowledge.wiki']);
    expect(applied.disabled).toEqual(['knowledge.changelog']);
    expect(applied.warnings).toEqual([]);
  });

  it('keeps the required parser and disables every optional on an empty list', () => {
    const applied = apply({ parsers: [], builders: [] });
    expect(applied.parsers.map((p) => p.id)).toEqual(['knowledge.repo-map']);
    expect(applied.disabled).toEqual([
      'knowledge.wiki',
      'knowledge.changelog',
      'knowledge.component-usage',
      'knowledge.path-mentions',
    ]);
    expect(applied.warnings).toEqual([]);
  });

  it('keeps the required parser even when the file leaves it out', () => {
    const applied = apply({ parsers: [{ id: 'knowledge.changelog' }] });
    expect(applied.parsers.map((p) => p.id)).toEqual(['knowledge.repo-map', 'knowledge.changelog']);
    expect(applied.disabled).toEqual(['knowledge.wiki']);
  });

  it('refuses a built-in the connector did not select, and does not add it', () => {
    const applied = apply({ parsers: [{ id: 'knowledge.api-specs' }] });
    expect(applied.parsers.map((p) => p.id)).toEqual(['knowledge.repo-map']);
    expect(applied.warnings).toEqual([{ code: 'not-selected', slot: 'parsers', id: 'knowledge.api-specs' }]);
  });

  it('refuses an id that is neither a built-in nor a plugin id', () => {
    const applied = apply({ parsers: [{ id: 'terraform-docs' }] });
    expect(applied.warnings).toEqual([{ code: 'unknown-id', slot: 'parsers', id: 'terraform-docs' }]);
    // The refused entry is ignored, so a list holding only it narrows like an empty one.
    expect(applied.parsers.map((p) => p.id)).toEqual(['knowledge.repo-map']);
    expect(applied.disabled).toEqual(['knowledge.wiki', 'knowledge.changelog']);
  });

  it('merges config field-wise with the connector winning', () => {
    const applied = apply({
      parsers: [{ id: 'knowledge.repo-map', config: { subdir: 'wiki', maxModules: 5 } }],
      builders: [{ id: 'knowledge.path-mentions', config: { ignore: ['**/generated/**'], minSegments: 9 } }],
    });
    expect(applied.parsers[0]).toEqual({
      id: 'knowledge.repo-map',
      version: 1,
      config: { subdir: 'src', maxModules: 24 },
    });
    expect(applied.builders.find((b) => b.id === 'knowledge.path-mentions')).toEqual({
      id: 'knowledge.path-mentions',
      version: 1,
      config: { minSegments: 3, ignore: ['**/dist/**'] },
    });
  });

  it('lets the file fill a config field the connector left unset', () => {
    const base: ConnectorPipeline = {
      ...BASE,
      parsers: [{ id: 'knowledge.repo-map', version: 1, config: { subdir: 'src' } }],
    };
    const applied = apply({ parsers: [{ id: 'knowledge.repo-map', config: { subdir: 'ignored', maxModules: 5 } }] }, 'connector', base);
    expect(applied.parsers[0]?.config).toEqual({ subdir: 'src', maxModules: 5 });
  });

  it('refuses a version key on a built-in and keeps the catalogue version', () => {
    const applied = apply({ parsers: [{ id: 'knowledge.wiki', version: '1.0.0' }] });
    expect(applied.parsers.map((p) => p.id)).toEqual(['knowledge.repo-map', 'knowledge.wiki']);
    expect(applied.parsers[1]?.version).toBe(1);
    expect(applied.warnings).toEqual([{ code: 'built-in-version', slot: 'parsers', id: 'knowledge.wiki' }]);
  });

  it('refuses a plugin unless the connector allows the repository to choose one', () => {
    const applied = apply({ parsers: [{ id: 'acme.terraform-docs' }] });
    expect(applied.parsers.map((p) => p.id)).toEqual(['knowledge.repo-map']);
    expect(applied.warnings).toEqual([{ code: 'plugin-not-allowed', slot: 'parsers', id: 'acme.terraform-docs' }]);
  });

  it('keeps a connector-pinned plugin the file restates, with no refusal', () => {
    const base: ConnectorPipeline = {
      ...BASE,
      parsers: [
        { id: 'knowledge.repo-map', version: 1, config: {} },
        { id: 'acme.foo', version: '1.0.0', config: { format: 'md' } },
      ],
      builders: [{ id: 'acme.edges', version: '1.0.0', config: { depth: 1 } }],
    };
    const applied = apply(
      {
        parsers: [{ id: 'knowledge.repo-map' }, { id: 'acme.foo', config: { extra: true } }],
        builders: [{ id: 'acme.edges' }],
      },
      'connector',
      base,
    );
    expect(applied.parsers).toEqual([
      { id: 'knowledge.repo-map', version: 1, config: {} },
      { id: 'acme.foo', version: '1.0.0', config: { format: 'md', extra: true } },
    ]);
    expect(applied.builders).toEqual([{ id: 'acme.edges', version: '1.0.0', config: { depth: 1 } }]);
    expect(applied.disabled).toEqual([]);
    expect(applied.warnings).toEqual([]);
  });

  it('still disables a connector-selected plugin the file omits', () => {
    const base: ConnectorPipeline = {
      ...BASE,
      parsers: [
        { id: 'knowledge.repo-map', version: 1, config: {} },
        { id: 'acme.foo', version: '1.0.0', config: {} },
      ],
    };
    const applied = apply({ parsers: [{ id: 'knowledge.repo-map' }] }, 'connector', base);
    expect(applied.parsers.map((p) => p.id)).toEqual(['knowledge.repo-map']);
    expect(applied.disabled).toEqual(['acme.foo']);
    expect(applied.warnings).toEqual([]);
  });

  it('warns when the file restates a connector-pinned plugin with another version', () => {
    const base: ConnectorPipeline = {
      ...BASE,
      parsers: [
        { id: 'knowledge.repo-map', version: 1, config: {} },
        { id: 'acme.foo', version: '1.0.0', config: {} },
      ],
    };
    const applied = apply(
      { parsers: [{ id: 'knowledge.repo-map' }, { id: 'acme.foo', version: '2.0.0' }] },
      'connector',
      base,
    );
    expect(applied.parsers[1]).toEqual({ id: 'acme.foo', version: '1.0.0', config: {} });
    expect(applied.warnings).toEqual([{ code: 'plugin-version-locked', slot: 'parsers', id: 'acme.foo' }]);
  });

  it('accepts a plugin when pipelineSource is repo: bare is unresolved, pinned keeps its semver', () => {
    const applied = apply(
      {
        parsers: [{ id: 'acme.terraform-docs' }, { id: 'acme.lint', version: '1.2.3' }],
        builders: [{ id: 'acme.edges', version: '0.1.0', config: { depth: 2 } }],
      },
      'repo',
    );
    expect(applied.parsers).toEqual([
      { id: 'knowledge.repo-map', version: 1, config: { subdir: 'src', maxModules: 24 } },
      { id: 'acme.terraform-docs', version: null, config: {} },
      { id: 'acme.lint', version: '1.2.3', config: {} },
    ]);
    expect(applied.builders.at(-1)).toEqual({ id: 'acme.edges', version: '0.1.0', config: { depth: 2 } });
    expect(applied.warnings).toEqual([]);
  });

  it('treats a plugin version that is not a strict semver as bare and says so', () => {
    const applied = apply({ parsers: [{ id: 'acme.terraform-docs', version: 'v1.2' }] }, 'repo');
    expect(applied.parsers.at(-1)).toEqual({ id: 'acme.terraform-docs', version: null, config: {} });
    expect(applied.warnings).toEqual([{ code: 'plugin-version', slot: 'parsers', id: 'acme.terraform-docs' }]);
  });

  it('never lets the file bump a plugin the connector already pinned', () => {
    const base: ConnectorPipeline = {
      ...BASE,
      parsers: [
        { id: 'knowledge.repo-map', version: 1, config: {} },
        { id: 'acme.terraform-docs', version: '1.0.0', config: { format: 'md' } },
      ],
    };
    const applied = apply(
      { parsers: [{ id: 'acme.terraform-docs', version: '2.0.0', config: { format: 'html', extra: true } }] },
      'repo',
      base,
    );
    expect(applied.parsers[1]).toEqual({
      id: 'acme.terraform-docs',
      version: '1.0.0',
      config: { format: 'md', extra: true },
    });
    expect(applied.warnings).toEqual([
      { code: 'plugin-version-locked', slot: 'parsers', id: 'acme.terraform-docs' },
    ]);
  });

  it('takes the first of a duplicated id and warns', () => {
    const applied = apply({
      parsers: [
        { id: 'knowledge.wiki', config: { effort: 'low' } },
        { id: 'knowledge.wiki', config: { effort: 'high' } },
      ],
    });
    expect(applied.parsers.find((p) => p.id === 'knowledge.wiki')?.config).toEqual({ effort: 'low' });
    expect(applied.warnings).toEqual([{ code: 'duplicate', slot: 'parsers', id: 'knowledge.wiki' }]);
  });

  it('narrows the builders slot with the same rules', () => {
    const applied = apply({ builders: [{ id: 'knowledge.path-mentions' }, { id: 'knowledge.symbol-mentions' }] });
    expect(applied.builders.map((b) => b.id)).toEqual(['knowledge.path-mentions']);
    expect(applied.disabled).toEqual(['knowledge.component-usage']);
    expect(applied.warnings).toEqual([{ code: 'not-selected', slot: 'builders', id: 'knowledge.symbol-mentions' }]);
  });

  it('never mutates the base pipeline', () => {
    const base: ConnectorPipeline = structuredClone(BASE);
    const applied = apply({ parsers: [{ id: 'knowledge.repo-map', config: { subdir: 'wiki' } }] }, 'connector', base);
    applied.parsers[0]!.config.injected = true;
    expect(base).toEqual(BASE);
  });

  it('applies the packaged file end to end: load, then narrow', () => {
    const steering = readPipelineSteering(files({ [PIPELINE_CONFIG_PATH]: VALID_FILE }));
    expect(steering.file).not.toBeNull();
    const applied = apply(steering.file, 'connector');
    expect(applied.parsers.map((p) => p.id)).toEqual(['knowledge.repo-map', 'knowledge.wiki']);
    expect(applied.disabled).toEqual(['knowledge.changelog']);
    expect(applied.warnings).toEqual([{ code: 'plugin-not-allowed', slot: 'parsers', id: 'acme.terraform-docs' }]);
  });
});
