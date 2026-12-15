import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Prisma } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONNECTOR_BUILDER_IDS,
  CONNECTOR_BUILDERS,
  CONNECTOR_PARSERS,
  CONNECTOR_PIPELINE_VERSION,
  pipelineFromConfig,
  pipelineHash,
  validateConnectorPipeline,
  type ConnectorBuilderSelection,
  type ConnectorPipeline,
  type ConnectorPipelineResolution,
} from '@knowledge/contracts';

/**
 * Per-connector pipelines (#1694, feature 91 phase 4.1), the relation-builder
 * catalogue (#1701, phase 5.1) and the plugin refs a stored pipeline may name
 * (#1718, phase 6.3): the catalogues, the strict validator, the legacy
 * resolver, the hash and `PUT :id/pipeline`.
 *
 * What the cases prove, in the issues' own words: every refusal names its
 * reason and writes nothing; `pipelineFromConfig` maps today's config to the
 * five parsers and the component-usage builder without inventing a value; a
 * stored phase-4 row (no `builders`) resolves to that builder at every read
 * boundary and its column is never rewritten; the hash ignores key order and
 * builders, and moves on a parser version or config change — and on a plugin
 * ref's version; the route stores a known pipeline, clears with `Prisma.DbNull`,
 * refuses a `markdown-git` connector with `error.connector.pipelineKind`,
 * refuses a plugin ref with `pipeline-plugin-scripts-off` while the feature
 * gate is off and stores it when on, and a non-admin gets a 403.
 */
vi.mock('../src/i18n/t.js', () => ({ t: (key: string, args?: object) => `${key} ${JSON.stringify(args ?? {})}` }));

const { AccessService } = await import('../src/auth/access.service.js');
const { AclGuard } = await import('../src/auth/acl.guard.js');
const { ConnectorsController } = await import('../src/connectors/connectors.controller.js');
const { ConnectorsService } = await import('../src/connectors/connectors.service.js');
const { PutConnectorPipelineDto } = await import('../src/connectors/connectors.dto.js');
const { resolveConnectorPipeline, resolvedPipelineHash } = await import('../src/connectors/pipeline.js');

const WS = '11111111-1111-4111-8111-111111111111';
const WS_B = '22222222-2222-4222-8222-222222222222';
const CONNECTOR = '99999999-9999-4999-8999-999999999999';

/** The digest of `pipelineFromConfig({})`, verified against Node's crypto — a drift alarm for the catalogue or the hash. */
const EMPTY_CONFIG_HASH = 'f4b3fcbe8811a13d2681e5a937c97cef9a5d216a4f60187c528a633c5031433f';

/** The builder an absent `builders` key means — the one every phase-4 connector already runs. */
const COMPONENT_USAGE: ConnectorBuilderSelection = { id: 'knowledge.component-usage', version: 1, config: {} };

const connectorRow = (over: Record<string, unknown> = {}) => ({
  id: CONNECTOR,
  workspaceId: WS,
  kind: 'codebase',
  name: 'acme/site · Product',
  enabled: true,
  config: { repoUrl: 'https://github.com/acme/site' },
  pipeline: null,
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
  ...over,
});

/** The pipeline the route cases store: repo-map with a subdir, plus the required imports parser and the default builder. */
const storedPipeline = (): ConnectorPipeline => ({
  version: 1,
  parsers: [
    { id: 'knowledge.repo-map', version: 1, config: { subdir: 'apps/api' } },
    { id: 'knowledge.imports', version: 1, config: {} },
  ],
  builders: [COMPONENT_USAGE],
});

/**
 * A row written before phase 5: the same parsers and no `builders` key. The
 * column keeps this shape; every read boundary fills the default.
 */
const phase4Pipeline = (): Omit<ConnectorPipeline, 'builders'> => ({
  version: 1,
  parsers: [
    { id: 'knowledge.repo-map', version: 1, config: { subdir: 'apps/api' } },
    { id: 'knowledge.imports', version: 1, config: {} },
  ],
});

interface Seed {
  connectors?: Array<Record<string, unknown>>;
}

/**
 * A Prisma fake that answers from real rows and applies the writes the service
 * makes — `update` assigns into the row it matches, so "the stored row is
 * unchanged" is the fixture itself, not a missing call. `findUnique` is what
 * both `require` and the ACL guard's workspace resolution read.
 */
function fakePrisma(seed: Seed = {}) {
  const connectors = [...(seed.connectors ?? [])];
  const prisma = {
    connector: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = connectors.find((c) => c.id === where.id);
        if (!row) return null;
        return { ...row };
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = connectors.find((c) => c.id === where.id);
        if (!row) throw new Error(`no connector ${where.id}`);
        // Model the write, not the call: `Prisma.DbNull` stores SQL NULL, which
        // reads back as `null` — a fake that kept the sentinel would pass a case
        // asserting a state PostgreSQL cannot produce.
        Object.assign(row, data, 'pipeline' in data ? { pipeline: data.pipeline === Prisma.DbNull ? null : data.pipeline } : {});
        return { ...row };
      }),
    },
    connectorLink: { count: vi.fn(async () => 0) },
    connectorRun: { findFirst: vi.fn(async () => null) },
    connection: { findUnique: vi.fn(async () => null) },
    connectorScope: { findUnique: vi.fn(async () => null) },
  };
  return { prisma, connectors };
}

function serviceOver(seed: Seed = {}, pluginScripts = false) {
  const { prisma, connectors } = fakePrisma(seed);
  const config = {
    get: (key: string) => {
      if (key === 'SETTINGS_ENCRYPTION_KEY') return randomBytes(32).toString('base64');
      // The feature gate the save-time refusal reads (#1718); every other key
      // stays off, exactly as the fake answered before the gate existed.
      if (key === 'CONNECTOR_PLUGIN_SCRIPTS') return pluginScripts;
      return false;
    },
  };
  const service = new ConnectorsService(prisma as never, config as never, {} as never, {} as never, {} as never, {} as never);
  return { service, prisma, rows: connectors };
}

/** The controller with only what the pipeline route touches; every other collaborator is unused on this path. */
function controllerOver(service: InstanceType<typeof ConnectorsService>) {
  const activity = { record: vi.fn(async () => undefined) };
  const controller = new ConnectorsController(
    service,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    activity as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { controller, activity };
}

/**
 * The request as Nest runs it: the DTO validator first (the global
 * `ValidationPipe`), then the handler only when it passed. That ordering is the
 * point of the case — a bad pipeline is a 400 before any write.
 */
async function putPipeline(controller: InstanceType<typeof ConnectorsController>, id: string, body: unknown) {
  const dto = plainToInstance(PutConnectorPipelineDto, body);
  // The global pipe is whitelist + transform (main.ts), with no
  // skipMissingProperties: an unknown body key is stripped, an absent one reaches
  // the validator. Mirrored here so the harness cannot pass a body the API refuses.
  const errors = await validate(dto, { whitelist: true });
  if (errors.length > 0) {
    return { status: 400 as const, reasons: errors.flatMap((error) => Object.values(error.constraints ?? {})) };
  }
  const principal = { mode: 'session', userId: 'u-1', isAdmin: false };
  return { status: 200 as const, response: await controller.setPipeline(id, dto, principal as never) };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('the parser catalogue (#1694)', () => {
  it('is the five phase-4 parsers, repo-map required and imports the only code-facts one', () => {
    expect(CONNECTOR_PARSERS.map((parser) => parser.id)).toEqual([
      'knowledge.repo-map',
      'knowledge.wiki',
      'knowledge.changelog',
      'knowledge.api-specs',
      'knowledge.imports',
    ]);
    expect(CONNECTOR_PIPELINE_VERSION).toBe(1);
    expect(CONNECTOR_PARSERS.map((parser) => [parser.id, parser.version, parser.required, parser.emits])).toEqual([
      ['knowledge.repo-map', 1, true, 'units'],
      ['knowledge.wiki', 1, false, 'units'],
      ['knowledge.changelog', 1, false, 'units'],
      ['knowledge.api-specs', 1, false, 'units'],
      ['knowledge.imports', 1, false, 'code-facts'],
    ]);
    // The settings form renders these; only the two parsers that own knobs carry them.
    expect(CONNECTOR_PARSERS.map((parser) => [parser.id, parser.configFields.map((field) => field.key)])).toEqual([
      ['knowledge.repo-map', ['subdir', 'maxModules']],
      ['knowledge.wiki', []],
      ['knowledge.changelog', []],
      ['knowledge.api-specs', ['globs']],
      ['knowledge.imports', []],
    ]);
  });
});

describe('the builder catalogue (#1701)', () => {
  it('is the three phase-5 builders at version 1, every one opt-in', () => {
    expect(CONNECTOR_BUILDER_IDS).toEqual([
      'knowledge.component-usage',
      'knowledge.path-mentions',
      'knowledge.symbol-mentions',
    ]);
    expect(CONNECTOR_BUILDERS.map((builder) => [builder.id, builder.version, builder.label])).toEqual([
      ['knowledge.component-usage', 1, 'Component usage'],
      ['knowledge.path-mentions', 1, 'Path mentions'],
      ['knowledge.symbol-mentions', 1, 'Symbol mentions'],
    ]);
    // Only the mention builders take settings, and both are text: the contract's
    // `ConnectorConfigField.kind` has no number kind, so 5.3 parses the string.
    expect(CONNECTOR_BUILDERS.map((builder) => [builder.id, builder.configFields.map((field) => [field.key, field.kind])])).toEqual([
      ['knowledge.component-usage', []],
      ['knowledge.path-mentions', [['minSegments', 'text'], ['ignore', 'text']]],
      ['knowledge.symbol-mentions', []],
    ]);
    expect(CONNECTOR_BUILDERS[1]?.configFields).toEqual([
      {
        key: 'minSegments',
        label: 'Minimum segments',
        kind: 'text',
        required: false,
        placeholder: '2',
        help: 'A path needs at least this many segments to count; default 2.',
      },
      {
        key: 'ignore',
        label: 'Ignore globs',
        kind: 'text',
        required: false,
        placeholder: '**/generated/**',
        help: 'Globs to skip, comma- or newline-separated.',
      },
    ]);
  });

  it('describes each builder as the edge it asserts, evidence and all', () => {
    expect(CONNECTOR_BUILDERS.map((builder) => builder.description)).toEqual([
      'A page documenting a usage site DEPENDS_ON the component that site uses.',
      'A declaring page that names a repository path at the head gets a RELATED_TO file:<path> edge. Evidence, never a usage claim.',
      'A declaring page that names an exported symbol gets a RELATED_TO symbol:<name> edge (component:<key> when the symbol is declared). Evidence, never a usage claim.',
    ]);
  });
});

describe('validateConnectorPipeline (#1694)', () => {
  const selection = (over: Record<string, unknown> = {}) => ({ id: 'knowledge.repo-map', version: 1, config: {}, ...over });
  const builder = (over: Record<string, unknown> = {}) => ({ id: 'knowledge.component-usage', version: 1, config: {}, ...over });
  // A JSON body cannot carry an inherited key; this pins the guard that refuses
  // one anyway. The inherited key is unknown, so only the prototype check can
  // explain the refusal — not the unknown-key loop, which sees own keys only.
  const inherited = Object.assign(Object.create({ enabled: true }) as Record<string, unknown>, { version: 1, parsers: [selection()] });

  it.each([
    ['a non-object', null, 'pipeline-not-object'],
    ['an array', [], 'pipeline-not-object'],
    ['a missing body', undefined, 'pipeline-not-object'],
    ['an object whose key is inherited', inherited, 'pipeline-not-object'],
    ['an unknown top-level key', { version: 1, parsers: [selection()], enabled: true }, 'pipeline-unknown-key:enabled'],
    ['another version', { version: 2, parsers: [selection()] }, 'pipeline-version'],
    ['an empty parser list', { version: 1, parsers: [] }, 'pipeline-empty'],
    ['an unknown id', { version: 1, parsers: [selection({ id: 'knowledge.terraform' })] }, 'pipeline-unknown-parser:knowledge.terraform'],
    ['an unknown version', { version: 1, parsers: [selection({ version: 2 })] }, 'pipeline-unknown-version:knowledge.repo-map@2'],
    // No coercion: the string is an unknown version, never read as the number.
    ['a stringified version', { version: 1, parsers: [selection({ version: '1' })] }, 'pipeline-unknown-version:knowledge.repo-map@1'],
    ['an unknown selection key', { version: 1, parsers: [selection({ enabled: false })] }, 'pipeline-unknown-key:enabled'],
    ['a non-object config', { version: 1, parsers: [selection({ config: null })] }, 'pipeline-invalid-config:knowledge.repo-map'],
    [
      'a duplicate id',
      { version: 1, parsers: [selection(), selection({ config: { subdir: 'src' } })] },
      'pipeline-duplicate-parser:knowledge.repo-map',
    ],
    // No partial acceptance: one bad selection refuses the whole pipeline.
    [
      'a valid selection beside an unknown id',
      { version: 1, parsers: [selection(), { id: 'knowledge.terraform', version: 1, config: {} }] },
      'pipeline-unknown-parser:knowledge.terraform',
    ],
    ['a missing required parser', { version: 1, parsers: [{ id: 'knowledge.wiki', version: 1, config: {} }] }, 'pipeline-missing-required:knowledge.repo-map'],
    // Builders: each refusal has its own stable reason and refuses the whole
    // pipeline, exactly like a parser's.
    ['a non-array builders', { version: 1, parsers: [selection()], builders: null }, 'pipeline-builders-not-array'],
    ['a string builders', { version: 1, parsers: [selection()], builders: 'knowledge.component-usage' }, 'pipeline-builders-not-array'],
    ['a builder entry that is not an object', { version: 1, parsers: [selection()], builders: [null] }, 'pipeline-invalid-builder'],
    ['an unknown builder id', { version: 1, parsers: [selection()], builders: [builder({ id: 'knowledge.terraform' })] }, 'pipeline-unknown-builder:knowledge.terraform'],
    ['an unknown builder version', { version: 1, parsers: [selection()], builders: [builder({ version: 2 })] }, 'pipeline-unknown-builder-version:knowledge.component-usage@2'],
    // No coercion here either.
    ['a stringified builder version', { version: 1, parsers: [selection()], builders: [builder({ version: '1' })] }, 'pipeline-unknown-builder-version:knowledge.component-usage@1'],
    ['an unknown builder selection key', { version: 1, parsers: [selection()], builders: [builder({ enabled: false })] }, 'pipeline-unknown-key:enabled'],
    ['a non-object builder config', { version: 1, parsers: [selection()], builders: [builder({ config: null })] }, 'pipeline-invalid-builder-config:knowledge.component-usage'],
    [
      'a duplicate builder id',
      { version: 1, parsers: [selection()], builders: [builder(), builder({ config: { minSegments: '3' } })] },
      'pipeline-duplicate-builder:knowledge.component-usage',
    ],
    [
      'a valid builder beside an unknown id',
      { version: 1, parsers: [selection()], builders: [builder(), { id: 'knowledge.terraform', version: 1, config: {} }] },
      'pipeline-unknown-builder:knowledge.terraform',
    ],
  ] as const)('refuses %s with its stable reason', (_label, value, reason) => {
    expect(validateConnectorPipeline(value)).toEqual({ ok: false, reason });
  });

  it('accepts a known pipeline, fills an omitted parser config and defaults an omitted builders key', () => {
    const result = validateConnectorPipeline({
      version: 1,
      parsers: [{ id: 'knowledge.repo-map', version: 1, config: { subdir: 'src' } }, { id: 'knowledge.wiki', version: 1 }],
    });
    expect(result).toEqual({
      ok: true,
      pipeline: {
        version: 1,
        parsers: [
          { id: 'knowledge.repo-map', version: 1, config: { subdir: 'src' } },
          // An omitted config is stored as `{}` rather than left to a reader.
          { id: 'knowledge.wiki', version: 1, config: {} },
        ],
        // An omitted builders key is the phase-4 default, not an absence.
        builders: [COMPONENT_USAGE],
      },
    });
  });

  it('normalises an omitted builders key to exactly the component-usage builder', () => {
    expect(validateConnectorPipeline({ version: 1, parsers: [selection()] })).toEqual({
      ok: true,
      pipeline: { version: 1, parsers: [selection()], builders: [COMPONENT_USAGE] },
    });
  });

  it('keeps an explicit empty builders array empty — a connector may run none', () => {
    expect(validateConnectorPipeline({ version: 1, parsers: [selection()], builders: [] })).toEqual({
      ok: true,
      pipeline: { version: 1, parsers: [selection()], builders: [] },
    });
  });

  it('accepts all three builders, filling only their omitted config', () => {
    const result = validateConnectorPipeline({
      version: 1,
      parsers: [selection()],
      builders: [
        { id: 'knowledge.component-usage', version: 1 },
        { id: 'knowledge.path-mentions', version: 1, config: { minSegments: '3', ignore: '**/dist/**' } },
        { id: 'knowledge.symbol-mentions', version: 1, config: {} },
      ],
    });
    expect(result).toEqual({
      ok: true,
      pipeline: {
        version: 1,
        parsers: [selection()],
        builders: [
          COMPONENT_USAGE,
          { id: 'knowledge.path-mentions', version: 1, config: { minSegments: '3', ignore: '**/dist/**' } },
          { id: 'knowledge.symbol-mentions', version: 1, config: {} },
        ],
      },
    });
  });
});

describe('plugin refs in a stored pipeline (#1718)', () => {
  const selection = (over: Record<string, unknown> = {}) => ({ id: 'knowledge.repo-map', version: 1, config: {}, ...over });
  const plugin = (over: Record<string, unknown> = {}) => ({ id: 'acme.foo', version: '1.0.0', config: {}, ...over });
  // The four versions a plugin ref must not carry: a number, a `v` prefix, a
  // two-part version and a prerelease — the strict triple is the whole rule.
  const badVersions = [
    ['a number', 1],
    ['a v-prefixed string', 'v1.0.0'],
    ['a two-part version', '1.0'],
    ['a prerelease', '1.0.0-beta'],
  ] as const;

  it('accepts a plugin ref in parsers and builders, storing the caller’s semver string as sent', () => {
    const result = validateConnectorPipeline({
      version: 1,
      parsers: [selection(), plugin({ config: { repo: 'acme/site' } })],
      builders: [{ id: 'acme.bar', version: '2.1.3', config: {} }],
    });
    expect(result).toEqual({
      ok: true,
      pipeline: {
        version: 1,
        parsers: [
          { id: 'knowledge.repo-map', version: 1, config: {} },
          { id: 'acme.foo', version: '1.0.0', config: { repo: 'acme/site' } },
        ],
        builders: [{ id: 'acme.bar', version: '2.1.3', config: {} }],
      },
    });
  });

  it.each(badVersions)('refuses a plugin parser whose version is %s with pipeline-plugin-version', (_label, version) => {
    expect(validateConnectorPipeline({ version: 1, parsers: [selection(), plugin({ version })] })).toEqual({
      ok: false,
      reason: 'pipeline-plugin-version:acme.foo',
    });
  });

  it.each(badVersions)('refuses a plugin builder whose version is %s with the same token', (_label, version) => {
    expect(
      validateConnectorPipeline({ version: 1, parsers: [selection()], builders: [{ id: 'acme.bar', version, config: {} }] }),
    ).toEqual({ ok: false, reason: 'pipeline-plugin-version:acme.bar' });
  });

  it('refuses a knowledge.-prefixed id as an unknown parser, not as a plugin ref', () => {
    // The reserved prefix is excluded by the plugin-id rule itself, so the
    // existing unknown-parser reason is the whole refusal — no new reason.
    expect(
      validateConnectorPipeline({ version: 1, parsers: [selection(), { id: 'knowledge.foo', version: '1.0.0', config: {} }] }),
    ).toEqual({ ok: false, reason: 'pipeline-unknown-parser:knowledge.foo' });
  });

  it('refuses duplicate plugin ids, in parsers and in builders alike', () => {
    expect(
      validateConnectorPipeline({
        version: 1,
        parsers: [selection(), plugin(), plugin({ version: '1.0.1' })],
      }),
    ).toEqual({ ok: false, reason: 'pipeline-duplicate-parser:acme.foo' });
    expect(
      validateConnectorPipeline({
        version: 1,
        parsers: [selection()],
        builders: [
          { id: 'acme.bar', version: '1.0.0', config: {} },
          { id: 'acme.bar', version: '1.0.1', config: {} },
        ],
      }),
    ).toEqual({ ok: false, reason: 'pipeline-duplicate-builder:acme.bar' });
  });

  it('keeps a plugin config a free record, and refuses a non-object one', () => {
    expect(validateConnectorPipeline({ version: 1, parsers: [selection(), plugin({ config: null })] })).toEqual({
      ok: false,
      reason: 'pipeline-invalid-config:acme.foo',
    });
  });

  it('still demands the required built-in parser — a plugin ref never stands in for it', () => {
    expect(validateConnectorPipeline({ version: 1, parsers: [plugin()] })).toEqual({
      ok: false,
      reason: 'pipeline-missing-required:knowledge.repo-map',
    });
  });
});

describe('pipelineFromConfig (#1694)', () => {
  it('maps today’s config to repo-map + wiki + changelog + api-specs + imports, with only the read values, plus the default builder', () => {
    const pipeline = pipelineFromConfig({
      wiki: 'true',
      changelog: 'true',
      apiSpecs: 'openapi.yaml, specs/**/*.json, openapi.yaml',
      subdir: '/apps/api/',
      maxModules: '8',
      wikiEffort: 'low',
      branch: 'main',
    });

    expect(pipeline).toEqual({
      version: 1,
      parsers: [
        { id: 'knowledge.repo-map', version: 1, config: { subdir: 'apps/api', maxModules: 8 } },
        { id: 'knowledge.wiki', version: 1, config: {} },
        { id: 'knowledge.changelog', version: 1, config: {} },
        { id: 'knowledge.api-specs', version: 1, config: { globs: ['openapi.yaml', 'specs/**/*.json'] } },
        { id: 'knowledge.imports', version: 1, config: {} },
      ],
      // A legacy connector keeps the edges it derives today, without a rewrite.
      builders: [COMPONENT_USAGE],
    });
    // The wiki effort and the branch are adapter-side inputs, never parser settings.
    expect(JSON.stringify(pipeline)).not.toContain('low');
    expect(JSON.stringify(pipeline)).not.toContain('main');
  });

  it('leaves wiki and changelog out when their keys are off, keeping the always-on parsers and the builder', () => {
    const pipeline = pipelineFromConfig({ wiki: 'false', changelog: 'off' });
    expect(pipeline.parsers.map((parser) => parser.id)).toEqual(['knowledge.repo-map', 'knowledge.api-specs', 'knowledge.imports']);
    expect(pipeline.parsers[1]).toEqual({ id: 'knowledge.api-specs', version: 1, config: {} });
    expect(pipeline.builders).toEqual([COMPONENT_USAGE]);
  });

  it('omits an unreadable subdir, maxModules or glob list rather than defaulting it', () => {
    const pipeline = pipelineFromConfig({ subdir: '   ', maxModules: '-3', apiSpecs: ' , ' });
    expect(pipeline.parsers.map((parser) => [parser.id, parser.config])).toEqual([
      ['knowledge.repo-map', {}],
      ['knowledge.api-specs', {}],
      ['knowledge.imports', {}],
    ]);
    // `positiveInt`'s parse: a leading integer counts, a non-number does not.
    expect(pipelineFromConfig({ maxModules: '12abc' }).parsers[0]?.config).toEqual({ maxModules: 12 });
  });

  it('reads a connector with no config at all as the three always-on parsers and the component-usage builder', () => {
    const pipeline = pipelineFromConfig(null);
    expect(pipeline.parsers.map((parser) => parser.id)).toEqual([
      'knowledge.repo-map',
      'knowledge.api-specs',
      'knowledge.imports',
    ]);
    expect(pipeline.builders).toEqual([COMPONENT_USAGE]);
  });
});

describe('pipelineHash (#1694)', () => {
  const resolved = (
    parsers: ConnectorPipelineResolution['parsers'],
    builders: ConnectorBuilderSelection[] = [COMPONENT_USAGE],
  ): ConnectorPipelineResolution => ({ source: 'explicit', parsers, builders });

  it('is a fixed digest for the empty-config legacy pipeline', () => {
    // The phase-4 contract: adding builders must not move this digest. If it
    // does, the hash is reading something it must not.
    expect(pipelineHash({ source: 'legacy', parsers: pipelineFromConfig({}).parsers, builders: [COMPONENT_USAGE] })).toBe(
      EMPTY_CONFIG_HASH,
    );
  });

  it('does not move on a builders-only difference — builders emit edges, not units', () => {
    const parsers = pipelineFromConfig({}).parsers;
    const none: ConnectorPipelineResolution = { source: 'legacy', parsers, builders: [] };
    const mentions: ConnectorPipelineResolution = {
      source: 'legacy',
      parsers,
      builders: [
        COMPONENT_USAGE,
        { id: 'knowledge.path-mentions', version: 1, config: { minSegments: '3', ignore: '**/dist/**' } },
      ],
    };
    expect(pipelineHash(none)).toBe(EMPTY_CONFIG_HASH);
    expect(pipelineHash(mentions)).toBe(EMPTY_CONFIG_HASH);
  });

  it('does not move with config key order or parser order, and does move on a version or a config change', () => {
    const base = resolved([
      { id: 'knowledge.repo-map', version: 1, config: { subdir: 'src', maxModules: 8 } },
      { id: 'knowledge.imports', version: 1, config: {} },
    ]);
    const reordered = resolved([
      { id: 'knowledge.imports', version: 1, config: {} },
      { id: 'knowledge.repo-map', version: 1, config: { maxModules: 8, subdir: 'src' } },
    ]);
    expect(pipelineHash(reordered)).toBe(pipelineHash(base));

    // The probes keep the same membership, so only the version or the config can
    // explain the delta — a one-parser pipeline would move for membership alone.
    const versionBump = resolved([
      { id: 'knowledge.repo-map', version: 2, config: { subdir: 'src', maxModules: 8 } },
      { id: 'knowledge.imports', version: 1, config: {} },
    ]);
    const configChanged = resolved([
      { id: 'knowledge.repo-map', version: 1, config: { subdir: 'lib', maxModules: 8 } },
      { id: 'knowledge.imports', version: 1, config: {} },
    ]);
    expect(pipelineHash(versionBump)).not.toBe(pipelineHash(base));
    expect(pipelineHash(configChanged)).not.toBe(pipelineHash(base));
  });

  it('hashes a legacy resolution exactly like the explicit pipeline selecting the same parsers', () => {
    const config = { wiki: 'on', changelog: 'on', subdir: 'apps/api', maxModules: '8', apiSpecs: 'openapi.yaml' };
    const legacy: ConnectorPipelineResolution = {
      source: 'legacy',
      parsers: pipelineFromConfig(config).parsers,
      builders: [COMPONENT_USAGE],
    };
    const explicit: ConnectorPipelineResolution = {
      source: 'explicit',
      parsers: [...pipelineFromConfig(config).parsers].reverse(),
      // A different builder set on purpose: only the parsers are the plan.
      builders: [],
    };
    expect(resolvedPipelineHash({ config, pipeline: null })).toBe(pipelineHash(legacy));
    // A stored phase-4 row keeps its parsers as stored and gains the default
    // builders; its hash still equals the legacy resolution's.
    expect(resolveConnectorPipeline({ config, pipeline: { version: 1, parsers: explicit.parsers } })).toEqual({
      ...explicit,
      builders: [COMPONENT_USAGE],
    });
    expect(pipelineHash(explicit)).toBe(pipelineHash(legacy));
  });

  it('moves with a plugin ref’s version and ignores config key order (#1718)', () => {
    // The plan key is `connectorId:headSha:pipelineHash`, so a plugin ref's
    // version has to move the hash like a built-in's does — the string flows
    // through the canonical JSON unchanged.
    const ref = (version: string, config: Record<string, unknown>) =>
      resolved([
        { id: 'knowledge.repo-map', version: 1, config: {} },
        { id: 'acme.foo', version, config },
      ]);
    const base = ref('1.0.0', { b: 1, a: 2 });
    const bumped = ref('1.0.1', { b: 1, a: 2 });
    const reordered = ref('1.0.0', { a: 2, b: 1 });
    expect(pipelineHash(bumped)).not.toBe(pipelineHash(base));
    expect(pipelineHash(reordered)).toBe(pipelineHash(base));
  });
});

describe('resolveConnectorPipeline (#1694)', () => {
  it('resolves a NULL column through config and reports it as legacy, builders included', () => {
    const row = { config: { wiki: 'on', subdir: 'src' }, pipeline: null };
    const resolution = resolveConnectorPipeline(row);
    expect(resolution.source).toBe('legacy');
    expect(resolution.parsers.map((parser) => parser.id)).toEqual([
      'knowledge.repo-map',
      'knowledge.wiki',
      'knowledge.api-specs',
      'knowledge.imports',
    ]);
    expect(resolution.parsers[0]?.config).toEqual({ subdir: 'src' });
    expect(resolution.builders).toEqual([COMPONENT_USAGE]);
  });

  it('returns a stored pipeline as stored and reports it as explicit', () => {
    const pipeline = storedPipeline();
    expect(resolveConnectorPipeline({ config: { wiki: 'on' }, pipeline })).toEqual({
      source: 'explicit',
      parsers: pipeline.parsers,
      builders: pipeline.builders,
    });
  });

  it('defaults an absent builders key on a phase-4 row, without rewriting the row', () => {
    const row = { config: {}, pipeline: phase4Pipeline() };
    expect(resolveConnectorPipeline(row)).toEqual({
      source: 'explicit',
      parsers: phase4Pipeline().parsers,
      builders: [COMPONENT_USAGE],
    });
    // The resolver reads the column as written; the default exists only in its result.
    expect(row.pipeline).not.toHaveProperty('builders');
  });

  it('returns an explicit empty builders list as stored — the opt-out survives the read', () => {
    const pipeline = { ...phase4Pipeline(), builders: [] };
    expect(resolveConnectorPipeline({ config: {}, pipeline }).builders).toEqual([]);
  });

  it('reads a config that is not an object as no config', () => {
    const resolution = resolveConnectorPipeline({ config: 'oops', pipeline: undefined });
    expect(resolution.parsers.map((parser) => parser.id)).toEqual([
      'knowledge.repo-map',
      'knowledge.api-specs',
      'knowledge.imports',
    ]);
    expect(resolution.builders).toEqual([COMPONENT_USAGE]);
  });
});

describe('ConnectorSummary.pipeline (#1694)', () => {
  it('is the stored pipeline on a codebase connector and null on every other kind', async () => {
    const codebase = serviceOver({ connectors: [connectorRow({ pipeline: storedPipeline() })] });
    expect((await codebase.service.get(CONNECTOR)).pipeline).toEqual(storedPipeline());

    // A value on a kind that cannot read one is not configuration the API hands out.
    const markdown = serviceOver({ connectors: [connectorRow({ kind: 'markdown-git', pipeline: storedPipeline() })] });
    expect((await markdown.service.get(CONNECTOR)).pipeline).toBeNull();
  });

  it('fills an absent builders key on a phase-4 row, so the summary has one shape', async () => {
    const phase4 = phase4Pipeline();
    const { service } = serviceOver({ connectors: [connectorRow({ pipeline: phase4 })] });
    expect((await service.get(CONNECTOR)).pipeline).toEqual({ ...phase4, builders: [COMPONENT_USAGE] });
  });

  it('keeps an explicit empty builders list empty — the opt-out is what was stored', async () => {
    const pipeline = { ...phase4Pipeline(), builders: [] };
    const { service } = serviceOver({ connectors: [connectorRow({ pipeline })] });
    expect((await service.get(CONNECTOR)).pipeline).toEqual(pipeline);
  });

  it('carries pipelineSource and pipelineInherited from the row (#1736)', async () => {
    const { service } = serviceOver({ connectors: [connectorRow({ pipelineSource: 'repo', pipelineInherited: false })] });
    expect(await service.get(CONNECTOR)).toMatchObject({ pipelineSource: 'repo', pipelineInherited: false });

    // A row written before the column (absent fields) reads as the defaults.
    const legacy = serviceOver({ connectors: [connectorRow()] });
    expect(await legacy.service.get(CONNECTOR)).toMatchObject({ pipelineSource: 'connector', pipelineInherited: true });
  });
});

describe('PUT /v1/connectors/:id/pipeline (#1694)', () => {
  it('stores a known pipeline, returns the connector with it, and records the field', async () => {
    const { service, prisma } = serviceOver({ connectors: [connectorRow()] });
    const { controller, activity } = controllerOver(service);

    const result = await putPipeline(controller, CONNECTOR, { pipeline: storedPipeline() });

    expect(result.status).toBe(200);
    const response = 'response' in result ? result.response : null;
    expect(response?.connector.pipeline).toEqual(storedPipeline());
    expect(prisma.connector.update).toHaveBeenCalledTimes(1);
    expect(prisma.connector.update.mock.calls[0]?.[0]).toMatchObject({
      where: { id: CONNECTOR },
      data: { pipeline: storedPipeline() },
    });
    expect(activity.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'connector.updated', metadata: { title: 'acme/site · Product', fields: ['pipeline'] } }));
  });

  it('stores a phase-4 pipeline exactly as sent and reads it back with the default builder', async () => {
    const { service, prisma, rows } = serviceOver({ connectors: [connectorRow()] });
    const { controller } = controllerOver(service);
    const phase4 = phase4Pipeline();

    const result = await putPipeline(controller, CONNECTOR, { pipeline: phase4 });

    expect(result.status).toBe(200);
    // The validator accepts an absent `builders`, but the column keeps the
    // caller's object: no rewrite, no migration.
    expect(prisma.connector.update.mock.calls[0]?.[0]?.data?.pipeline).toEqual(phase4);
    expect(rows[0]?.pipeline).not.toHaveProperty('builders');
    // The read boundary fills it, so the response carries the one shape.
    const response = 'response' in result ? result.response : null;
    expect(response?.connector.pipeline).toEqual({ ...phase4, builders: [COMPONENT_USAGE] });
  });

  it('clears with Prisma.DbNull, so the column reads SQL NULL rather than the JSON value null', async () => {
    const { service, prisma, rows } = serviceOver({ connectors: [connectorRow({ pipeline: storedPipeline() })] });
    const { controller } = controllerOver(service);

    const result = await putPipeline(controller, CONNECTOR, { pipeline: null });

    expect(result.status).toBe(200);
    // The write carries the sentinel; the fake stores what PostgreSQL would.
    expect(prisma.connector.update.mock.calls[0]?.[0]?.data?.pipeline).toBe(Prisma.DbNull);
    expect(rows[0]?.pipeline).toBeNull();
    // And the cleared connector reads back as legacy, not as a stored `null` pipeline.
    expect((await service.get(CONNECTOR)).pipeline).toBeNull();
  });

  it('marks a scoped child as its own override; an unscoped connector has nothing to inherit (#1736)', async () => {
    const scoped = serviceOver({
      connectors: [connectorRow({ scopeId: '88888888-8888-4888-8888-888888888888', pipelineInherited: true })],
    });
    await scoped.service.setPipeline(CONNECTOR, { pipeline: storedPipeline() });
    expect(scoped.prisma.connector.update.mock.calls[0]?.[0]?.data).toMatchObject({ pipelineInherited: false });
    expect(scoped.rows[0]?.pipelineInherited).toBe(false);

    const unscoped = serviceOver({ connectors: [connectorRow({ pipelineInherited: true })] });
    await unscoped.service.setPipeline(CONNECTOR, { pipeline: storedPipeline() });
    expect(unscoped.prisma.connector.update.mock.calls[0]?.[0]?.data).not.toHaveProperty('pipelineInherited');
  });

  it('refuses an unknown parser or builder before any write, leaving the stored row unchanged', async () => {
    const { service, prisma, rows } = serviceOver({ connectors: [connectorRow({ pipeline: storedPipeline() })] });
    const { controller } = controllerOver(service);

    const unknownId = await putPipeline(controller, CONNECTOR, {
      pipeline: { version: 1, parsers: [{ id: 'knowledge.terraform', version: 1, config: {} }] },
    });
    const unknownVersion = await putPipeline(controller, CONNECTOR, {
      pipeline: { version: 1, parsers: [{ id: 'knowledge.repo-map', version: 9, config: {} }] },
    });
    const unknownBuilder = await putPipeline(controller, CONNECTOR, {
      pipeline: {
        version: 1,
        parsers: [{ id: 'knowledge.repo-map', version: 1, config: {} }],
        builders: [{ id: 'knowledge.terraform', version: 1, config: {} }],
      },
    });

    expect(unknownId).toEqual({ status: 400, reasons: ['pipeline-unknown-parser:knowledge.terraform'] });
    expect(unknownVersion).toEqual({ status: 400, reasons: ['pipeline-unknown-version:knowledge.repo-map@9'] });
    expect(unknownBuilder).toEqual({ status: 400, reasons: ['pipeline-unknown-builder:knowledge.terraform'] });
    expect(prisma.connector.update).not.toHaveBeenCalled();
    expect(rows[0]?.pipeline).toEqual(storedPipeline());
  });

  it('refuses an absent pipeline key as its own error, not as "clear it"', async () => {
    const { service, prisma } = serviceOver({ connectors: [connectorRow()] });
    const { controller } = controllerOver(service);

    expect(await putPipeline(controller, CONNECTOR, {})).toEqual({ status: 400, reasons: ['pipeline-not-object'] });
    expect(prisma.connector.update).not.toHaveBeenCalled();
  });

  it('refuses a markdown-git connector with the translated key and writes nothing', async () => {
    const { service, prisma } = serviceOver({ connectors: [connectorRow({ kind: 'markdown-git' })] });

    const error = await service.setPipeline(CONNECTOR, { pipeline: storedPipeline() }).catch((e: unknown) => e);
    expect((error as { getResponse: () => unknown }).getResponse()).toMatchObject({ statusCode: 400 });
    expect(((error as { getResponse: () => { message: string } }).getResponse().message)).toContain('error.connector.pipelineKind');
    expect(prisma.connector.update).not.toHaveBeenCalled();

    // Both catalogues carry the sentence, with the placeholder the service fills.
    const catalogue = (lang: string) =>
      JSON.parse(readFileSync(join(import.meta.dirname, `../src/i18n/${lang}/error.json`), 'utf8')) as {
        connector: Record<string, string>;
      };
    expect(catalogue('en').connector.pipelineKind).toContain('codebase');
    expect(catalogue('en').connector.pipelineKind).toContain('{kind}');
    expect(catalogue('ru').connector.pipelineKind).toContain('{kind}');
  });
});

describe('the plugin-ref gate (#1718)', () => {
  /** A pipeline naming a plugin parser ref beside the required built-in and the default builder. */
  const pluginPipeline = (): ConnectorPipeline => ({
    version: 1,
    parsers: [
      { id: 'knowledge.repo-map', version: 1, config: {} },
      { id: 'acme.foo', version: '1.0.0', config: {} },
    ],
    builders: [COMPONENT_USAGE],
  });

  it('refuses a plugin ref with pipeline-plugin-scripts-off while the flag is off, writing nothing', async () => {
    const { service, prisma, rows } = serviceOver({ connectors: [connectorRow({ pipeline: storedPipeline() })] });
    const { controller } = controllerOver(service);

    // The DTO admits the shape — the refusal is the service's feature gate, so
    // the case drives the whole request path and catches the route's 400.
    const error = await putPipeline(controller, CONNECTOR, { pipeline: pluginPipeline() }).catch((e: unknown) => e);
    const response = (error as { getResponse: () => { statusCode: number; message: string } }).getResponse();
    expect(response).toMatchObject({ statusCode: 400, message: 'pipeline-plugin-scripts-off' });
    expect(prisma.connector.update).not.toHaveBeenCalled();
    expect(rows[0]?.pipeline).toEqual(storedPipeline());
  });

  it('stores a plugin ref exactly as sent when the flag is on', async () => {
    const { service, prisma, rows } = serviceOver({ connectors: [connectorRow()] }, true);
    const { controller } = controllerOver(service);
    const pipeline = pluginPipeline();

    const result = await putPipeline(controller, CONNECTOR, { pipeline });

    expect(result.status).toBe(200);
    expect(prisma.connector.update).toHaveBeenCalledTimes(1);
    expect(prisma.connector.update.mock.calls[0]?.[0]).toMatchObject({
      where: { id: CONNECTOR },
      data: { pipeline },
    });
    expect(rows[0]?.pipeline).toEqual(pipeline);
    const response = 'response' in result ? result.response : null;
    expect(response?.connector.pipeline).toEqual(pipeline);
  });

  it('keeps storing a built-in pipeline untouched by the gate, flag or no flag', async () => {
    // The gate reads the flag only for a pipeline naming a plugin ref, so a
    // built-in pipeline stores the same with the flag off as it always did.
    const { service, prisma } = serviceOver({ connectors: [connectorRow()] });
    const { controller } = controllerOver(service);

    const result = await putPipeline(controller, CONNECTOR, { pipeline: storedPipeline() });

    expect(result.status).toBe(200);
    expect(prisma.connector.update).toHaveBeenCalledTimes(1);
  });
});

describe('the pipeline route is admin-only (#1694)', () => {
  /** The guard with the real row-source resolution and membership refused outside the caller's workspace. */
  function guardOver(seed: Seed) {
    const { prisma } = fakePrisma(seed);
    const access = new AccessService(prisma as never, {} as never, {} as never);
    const requireRole = vi.fn(async (_principal: unknown, workspaceId: string, _role: string) => {
      if (workspaceId !== WS) throw new ForbiddenException('not a member of that workspace');
    });
    const guard = new AclGuard(
      new Reflector(),
      { workspaceOf: access.workspaceOf.bind(access), requireRole } as never,
      // A connector route asks this after the role check (#555); the pipeline
      // route is held to its project's visibility like every other one.
      { requireConnectorVisible: vi.fn(async () => undefined) } as never,
      {} as never,
      { run: async () => undefined } as never,
    );
    return { guard, requireRole };
  }

  const principal = { mode: 'session', userId: 'u-1', isAdmin: false } as never;
  const ctx = (handler: object, params: Record<string, string>) =>
    ({
      getHandler: () => handler,
      getClass: () => ConnectorsController,
      switchToHttp: () => ({ getRequest: () => ({ principal, method: 'PUT', params, query: {}, body: {} }) }),
    }) as never;

  it('demands admin on the connector and resolves the workspace from its own row', async () => {
    const { guard, requireRole } = guardOver({ connectors: [connectorRow()] });
    await expect(guard.canActivate(ctx(ConnectorsController.prototype.setPipeline, { id: CONNECTOR }))).resolves.toBe(true);
    expect(requireRole.mock.calls.map((call) => [call[2], call[1]])).toEqual([['admin', WS]]);
  });

  it('answers a connector from another workspace with a 403, resolved from its own row', async () => {
    const { guard, requireRole } = guardOver({ connectors: [connectorRow({ workspaceId: WS_B })] });
    await expect(guard.canActivate(ctx(ConnectorsController.prototype.setPipeline, { id: CONNECTOR }))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(requireRole.mock.calls.map((call) => [call[2], call[1]])).toEqual([['admin', WS_B]]);
  });

  it('propagates a non-admin refusal as a 403 — the role check is the gate, not a suggestion', async () => {
    const { guard, requireRole } = guardOver({ connectors: [connectorRow()] });
    requireRole.mockRejectedValueOnce(new ForbiddenException('not an admin') as never);
    await expect(guard.canActivate(ctx(ConnectorsController.prototype.setPipeline, { id: CONNECTOR }))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
});
