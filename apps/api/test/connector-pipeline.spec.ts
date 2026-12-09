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
  CONNECTOR_PARSERS,
  CONNECTOR_PIPELINE_VERSION,
  pipelineFromConfig,
  pipelineHash,
  validateConnectorPipeline,
  type ConnectorPipeline,
  type ConnectorPipelineResolution,
} from '@knowledge/contracts';

/**
 * Per-connector pipelines (#1694, feature 91 phase 4.1): the catalogue, the
 * strict validator, the legacy resolver, the hash and `PUT :id/pipeline`.
 *
 * What the cases prove, in the issue's own words: every refusal names its
 * reason and writes nothing; `pipelineFromConfig` maps today's config to the
 * five parsers without inventing a value; the hash ignores key order and moves
 * on a version or config change, and a legacy resolution hashes like the
 * explicit pipeline that selects the same parsers; the route stores a known
 * pipeline, clears with `Prisma.DbNull`, refuses a `markdown-git` connector
 * with `error.connector.pipelineKind`, and a non-admin gets a 403.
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

/** The pipeline the route cases store: repo-map with a subdir, plus the required imports parser. */
const storedPipeline = (): ConnectorPipeline => ({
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

function serviceOver(seed: Seed = {}) {
  const { prisma, connectors } = fakePrisma(seed);
  const config = { get: (key: string) => (key === 'SETTINGS_ENCRYPTION_KEY' ? randomBytes(32).toString('base64') : false) };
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

describe('validateConnectorPipeline (#1694)', () => {
  const selection = (over: Record<string, unknown> = {}) => ({ id: 'knowledge.repo-map', version: 1, config: {}, ...over });
  // A JSON body cannot carry an inherited key; this pins the guard that refuses one anyway.
  const inherited = Object.assign(Object.create({ builders: [] }) as Record<string, unknown>, { version: 1, parsers: [selection()] });

  it.each([
    ['a non-object', null, 'pipeline-not-object'],
    ['an array', [], 'pipeline-not-object'],
    ['a missing body', undefined, 'pipeline-not-object'],
    ['an object whose key is inherited', inherited, 'pipeline-not-object'],
    ['an unknown top-level key', { version: 1, parsers: [selection()], builders: [] }, 'pipeline-unknown-key:builders'],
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
  ] as const)('refuses %s with its stable reason', (_label, value, reason) => {
    expect(validateConnectorPipeline(value)).toEqual({ ok: false, reason });
  });

  it('accepts a known pipeline and fills an omitted config with an empty object', () => {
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
      },
    });
  });
});

describe('pipelineFromConfig (#1694)', () => {
  it('maps today’s config to repo-map + wiki + changelog + api-specs + imports, with only the read values', () => {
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
    });
    // The wiki effort and the branch are adapter-side inputs, never parser settings.
    expect(JSON.stringify(pipeline)).not.toContain('low');
    expect(JSON.stringify(pipeline)).not.toContain('main');
  });

  it('leaves wiki and changelog out when their keys are off, keeping the always-on parsers', () => {
    const pipeline = pipelineFromConfig({ wiki: 'false', changelog: 'off' });
    expect(pipeline.parsers.map((parser) => parser.id)).toEqual(['knowledge.repo-map', 'knowledge.api-specs', 'knowledge.imports']);
    expect(pipeline.parsers[1]).toEqual({ id: 'knowledge.api-specs', version: 1, config: {} });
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

  it('reads a connector with no config at all as the three always-on parsers', () => {
    expect(pipelineFromConfig(null).parsers.map((parser) => parser.id)).toEqual([
      'knowledge.repo-map',
      'knowledge.api-specs',
      'knowledge.imports',
    ]);
  });
});

describe('pipelineHash (#1694)', () => {
  const resolved = (parsers: ConnectorPipelineResolution['parsers']): ConnectorPipelineResolution => ({ source: 'explicit', parsers });

  it('is a fixed digest for the empty-config legacy pipeline', () => {
    expect(pipelineHash({ source: 'legacy', parsers: pipelineFromConfig({}).parsers })).toBe(EMPTY_CONFIG_HASH);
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
    const legacy: ConnectorPipelineResolution = { source: 'legacy', parsers: pipelineFromConfig(config).parsers };
    const explicit: ConnectorPipelineResolution = {
      source: 'explicit',
      parsers: [...pipelineFromConfig(config).parsers].reverse(),
    };
    expect(resolvedPipelineHash({ config, pipeline: null })).toBe(pipelineHash(legacy));
    expect(resolveConnectorPipeline({ config, pipeline: { version: 1, parsers: explicit.parsers } })).toEqual(explicit);
    expect(pipelineHash(explicit)).toBe(pipelineHash(legacy));
  });
});

describe('resolveConnectorPipeline (#1694)', () => {
  it('resolves a NULL column through config and reports it as legacy', () => {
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
  });

  it('returns a stored pipeline as-is and reports it as explicit', () => {
    const pipeline = storedPipeline();
    expect(resolveConnectorPipeline({ config: { wiki: 'on' }, pipeline })).toEqual({ source: 'explicit', parsers: pipeline.parsers });
  });

  it('reads a config that is not an object as no config', () => {
    expect(resolveConnectorPipeline({ config: 'oops', pipeline: undefined }).parsers.map((parser) => parser.id)).toEqual([
      'knowledge.repo-map',
      'knowledge.api-specs',
      'knowledge.imports',
    ]);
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

  it('refuses an unknown id or version before any write, leaving the stored row unchanged', async () => {
    const { service, prisma, rows } = serviceOver({ connectors: [connectorRow({ pipeline: storedPipeline() })] });
    const { controller } = controllerOver(service);

    const unknownId = await putPipeline(controller, CONNECTOR, {
      pipeline: { version: 1, parsers: [{ id: 'knowledge.terraform', version: 1, config: {} }] },
    });
    const unknownVersion = await putPipeline(controller, CONNECTOR, {
      pipeline: { version: 1, parsers: [{ id: 'knowledge.repo-map', version: 9, config: {} }] },
    });

    expect(unknownId).toEqual({ status: 400, reasons: ['pipeline-unknown-parser:knowledge.terraform'] });
    expect(unknownVersion).toEqual({ status: 400, reasons: ['pipeline-unknown-version:knowledge.repo-map@9'] });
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
