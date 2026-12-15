import { BadRequestException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { pipelineFromConfig, type ConnectorPipeline } from '@knowledge/contracts';

/**
 * The effective-pipeline read (#1736, docs/features/91 § Scope inheritance and
 * the repository file): `GET /v1/connectors/:id/pipeline/effective`.
 *
 * The answer is what the next run executes — the stored (or legacy) pipeline
 * narrowed by `.knowledge/pipeline.yml` — plus what the file removed or refused
 * as stable codes the web localizes, and a named error when the repository
 * could not be downloaded. The service resolves the same pure functions the
 * host does, so the two cannot disagree.
 */
vi.mock('../src/i18n/t.js', () => ({
  t: (key: string, args?: object) => `${key} ${JSON.stringify(args ?? {})}`,
  currentLocale: () => 'en',
  withLocale: (_lang: string, fn: () => unknown) => fn(),
}));

const { ConnectorsService } = await import('../src/connectors/connectors.service.js');

const WS = '11111111-1111-4111-8111-111111111111';
const CONNECTOR = '99999999-9999-4999-8999-999999999999';
const PROJECT = '66666666-6666-4666-8666-666666666666';

type RepoArchive = import('../src/connectors/adapters/repo-archive.js').RepoArchive;
type ResolvedConnectorPlugin = import('../src/connectors/adapters/connector.types.js').ResolvedConnectorPlugin;

const enc = new TextEncoder();

const archiveOf = (entries: Record<string, string>): RepoArchive => ({
  files: new Map(Object.entries(entries).map(([path, text]) => [path, enc.encode(text)])),
  skipped: { oversize: 0, binary: 0 },
  branch: 'main',
  headSha: 'b'.repeat(40),
});

const repo = (pipeline: string): RepoArchive => archiveOf({ '.knowledge/pipeline.yml': pipeline });

const connectorRow = (over: Record<string, unknown> = {}) => ({
  id: CONNECTOR,
  workspaceId: WS,
  kind: 'codebase',
  name: 'acme/site · Product',
  enabled: true,
  config: { repoUrl: 'https://github.com/acme/site' },
  pipeline: null,
  pipelineSource: 'connector',
  pipelineInherited: true,
  projectId: PROJECT,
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

class ArchiveService extends ConnectorsService {
  constructor(
    private readonly archive: RepoArchive | Error,
    ...args: ConstructorParameters<typeof ConnectorsService>
  ) {
    super(...args);
  }

  protected override async pipelineArchive(): Promise<RepoArchive> {
    if (this.archive instanceof Error) throw this.archive;
    return this.archive;
  }
}

function harness(
  row: Record<string, unknown>,
  archive: RepoArchive | Error,
  latest?: (workspaceId: string, pluginId: string) => Promise<ResolvedConnectorPlugin | null>,
) {
  const prisma = {
    connector: { findUnique: vi.fn(async () => row) },
  };
  const config = {
    get: (key: string) => {
      if (key === 'WIKI_MAX_EFFORT') return 'medium';
      if (key === 'WIKI_DIAGRAM_MAX_NODES') return 40;
      return false;
    },
  };
  const service = new ArchiveService(
    archive,
    prisma as never,
    config as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    undefined,
    latest,
  );
  return { service, prisma };
}

const FULL: ConnectorPipeline = {
  version: 1,
  parsers: [
    { id: 'knowledge.repo-map', version: 1, config: {} },
    { id: 'knowledge.wiki', version: 1, config: {} },
    { id: 'knowledge.changelog', version: 1, config: {} },
    { id: 'knowledge.api-specs', version: 1, config: {} },
    { id: 'knowledge.imports', version: 1, config: {} },
  ],
  builders: [{ id: 'knowledge.component-usage', version: 1, config: {} }],
};

/** A stored selection of repo-map + api-specs + imports, with the component builder. */
const LEAN: ConnectorPipeline = {
  version: 1,
  parsers: [
    { id: 'knowledge.repo-map', version: 1, config: {} },
    { id: 'knowledge.api-specs', version: 1, config: {} },
    { id: 'knowledge.imports', version: 1, config: {} },
  ],
  builders: [{ id: 'knowledge.component-usage', version: 1, config: {} }],
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('the effective pipeline view (#1736)', () => {
  it('answers the legacy derivation unchanged when the repository has no file', async () => {
    const row = connectorRow();
    const { service } = harness(row, archiveOf({ 'package.json': '{}' }));

    const effective = await service.effectivePipeline(CONNECTOR);

    expect(effective).toMatchObject({
      connectorId: CONNECTOR,
      stored: null,
      legacy: true,
      error: null,
      warnings: [],
      repoSteering: {
        present: false,
        hash: 'default',
        errors: [],
        disabledParsers: [],
        disabledBuilders: [],
        refused: [],
      },
    });
    expect(effective.effective.parsers).toEqual(pipelineFromConfig(row.config).parsers);
    expect(effective.builders).toEqual(effective.effective.builders);
    expect(effective.effective.builders.map((b) => b.id)).toEqual(['knowledge.component-usage']);
  });

  it('reports what the file disabled and refused, with stable codes', async () => {
    const row = connectorRow({ pipeline: LEAN });
    const { service } = harness(
      row,
      repo(
        [
          'version: 1',
          'parsers:',
          '  - id: knowledge.repo-map',
          '  - id: knowledge.api-specs',
          '  - id: knowledge.wiki',
          '  - id: acme.foo',
          'builders: []',
          '',
        ].join('\n'),
      ),
    );

    const effective = await service.effectivePipeline(CONNECTOR);

    expect(effective.legacy).toBe(false);
    expect(effective.stored).toEqual(LEAN);
    expect(effective.effective.parsers.map((p) => p.id)).toEqual(['knowledge.repo-map', 'knowledge.api-specs']);
    expect(effective.effective.builders).toEqual([]);
    expect(effective.repoSteering).toMatchObject({
      present: true,
      errors: [],
      // knowledge.imports was in the connector's pipeline and the file left it out.
      disabledParsers: ['knowledge.imports'],
      disabledBuilders: ['knowledge.component-usage'],
    });
    expect(effective.repoSteering!.hash).toMatch(/^[0-9a-f]{16}$/);
    expect(effective.repoSteering!.refused.map((w) => [w.code, w.slot, w.id])).toEqual([
      ['not-selected', 'parsers', 'knowledge.wiki'],
      ['plugin-not-allowed', 'parsers', 'acme.foo'],
    ]);
    // The same refusals, as the stable warning codes the web localizes.
    expect(effective.warnings).toEqual([
      { code: 'not-selected', slot: 'parsers', id: 'knowledge.wiki' },
      { code: 'plugin-not-allowed', slot: 'parsers', id: 'acme.foo' },
    ]);
  });

  it('reports an invalid file and leaves the connector pipeline in force', async () => {
    const row = connectorRow({ pipeline: FULL });
    const { service } = harness(row, repo('parsers: [not: valid: yaml'));

    const effective = await service.effectivePipeline(CONNECTOR);

    expect(effective.effective.parsers.map((p) => p.id)).toEqual(FULL.parsers.map((p) => p.id));
    expect(effective.repoSteering).toMatchObject({ present: true, refused: [] });
    expect(effective.repoSteering!.errors[0]).toContain('not valid YAML');
    expect(effective.warnings).toEqual([]);
  });

  it('keeps a required parser the file left out and says so with a stable code', async () => {
    const row = connectorRow({ pipeline: LEAN });
    const { service } = harness(row, repo(['parsers:', '  - id: knowledge.api-specs', ''].join('\n')));

    const effective = await service.effectivePipeline(CONNECTOR);

    expect(effective.effective.parsers.map((p) => p.id)).toEqual(['knowledge.repo-map', 'knowledge.api-specs']);
    expect(effective.warnings).toEqual([{ code: 'required-omitted', slot: 'parsers', id: 'knowledge.repo-map' }]);
    expect(effective.repoSteering!.disabledParsers).toEqual(['knowledge.imports']);
  });

  it('resolves a bare plugin id to the newest approved version, or warns when nothing is approved', async () => {
    const file = repo(['parsers:', '  - id: knowledge.repo-map', '  - id: acme.foo', 'builders: []', ''].join('\n'));
    const row = connectorRow({ pipeline: LEAN, pipelineSource: 'repo' });

    const nothingApproved = await harness(row, file).service.effectivePipeline(CONNECTOR);
    expect(nothingApproved.effective.parsers.map((p) => p.id)).toEqual(['knowledge.repo-map']);
    expect(nothingApproved.warnings).toEqual([{ code: 'plugin-not-approved', slot: 'parsers', id: 'acme.foo' }]);

    const latest = vi.fn(async () => ({ version: '2.0.0' }) as ResolvedConnectorPlugin);
    const approved = await harness(row, file, latest).service.effectivePipeline(CONNECTOR);
    expect(latest).toHaveBeenCalledWith(WS, 'acme.foo');
    expect(approved.effective.parsers).toEqual([
      { id: 'knowledge.repo-map', version: 1, config: {} },
      { id: 'acme.foo', version: '2.0.0', config: {} },
    ]);
    expect(approved.warnings).toEqual([]);
  });

  it('names a download failure as archive-unavailable instead of answering an empty view', async () => {
    const row = connectorRow({ pipeline: LEAN });
    const { service } = harness(row, new Error('upstream 403'));

    const effective = await service.effectivePipeline(CONNECTOR);

    expect(effective).toMatchObject({
      error: { code: 'archive-unavailable', message: 'upstream 403' },
      repoSteering: null,
      warnings: [],
    });
    // The connector's own selection is still reported — nothing invented.
    expect(effective.effective.parsers.map((p) => p.id)).toEqual(LEAN.parsers.map((p) => p.id));
  });

  it('refuses a kind that cannot carry a pipeline', async () => {
    const row = connectorRow({ kind: 'markdown-git' });
    const { service } = harness(row, repo(''));

    const error = await service.effectivePipeline(CONNECTOR).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).message).toContain('error.connector.pipelineKind');
  });
});
