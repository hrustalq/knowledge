import { BadRequestException, NotFoundException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';

/**
 * The repository plugin candidate scan (#1736, docs/features/91 § Plugins):
 * `POST /v1/connectors/:id/pipeline/plugin-candidates`.
 *
 * It returns the packages a repository ships under `.knowledge/plugins/` — the
 * validated manifest, the entry checksum, the commit the archive was cut from
 * and whether that exact id@version is already approved — and never runs a
 * byte. The archive at the connector's indexed head sits behind a bounded
 * cache, so re-opening the card does not download again; the whole surface
 * 404s while `CONNECTOR_PLUGIN_SCRIPTS` is off.
 */
vi.mock('../src/i18n/t.js', () => ({
  t: (key: string, args?: object) => `${key} ${JSON.stringify(args ?? {})}`,
  currentLocale: () => 'en',
  withLocale: (_lang: string, fn: () => unknown) => fn(),
}));

const { ConnectorPluginsService } = await import('../src/connectors/connector-plugins.service.js');

const WS = '11111111-1111-4111-8111-111111111111';
const CONNECTOR = '99999999-9999-4999-8999-999999999999';
const HEAD = 'b'.repeat(40);

type RepoArchive = import('../src/connectors/adapters/repo-archive.js').RepoArchive;

const enc = new TextEncoder();

function manifest(id: string, version: string): Record<string, unknown> {
  return {
    id,
    version,
    kind: 'parser',
    apiVersion: 1,
    entry: 'index.js',
    config: [],
    capabilities: { units: true, edges: false, codeIndex: false },
    description: 'the fixture package',
  };
}

const entryBytes = enc.encode('export default function parse() { return { units: [], warnings: [] }; }\n');

function fixtureArchive(): RepoArchive {
  const files = new Map<string, Uint8Array>();
  files.set('package.json', enc.encode(JSON.stringify({ name: 'demo', private: true })));
  files.set('.knowledge/plugins/acme.foo/plugin.json', enc.encode(JSON.stringify(manifest('acme.foo', '1.0.0'))));
  files.set('.knowledge/plugins/acme.foo/index.js', entryBytes);
  files.set('.knowledge/plugins/acme.bad/plugin.json', enc.encode('{ not json'));
  files.set('.knowledge/plugins/acme.noentry/plugin.json', enc.encode(JSON.stringify(manifest('acme.noentry', '1.0.0'))));
  return { files, skipped: { oversize: 0, binary: 0 }, branch: 'main', headSha: HEAD };
}

const connectorRow = (over: Record<string, unknown> = {}) => ({
  id: CONNECTOR,
  workspaceId: WS,
  kind: 'codebase',
  name: 'acme/site · Product',
  config: { repoUrl: 'https://github.com/acme/site' },
  pipeline: null,
  pipelineSource: 'connector',
  pipelineInherited: true,
  projectId: '66666666-6666-4666-8666-666666666666',
  locale: 'en',
  ...over,
});

class CandidateService extends ConnectorPluginsService {
  downloads = 0;

  constructor(
    private readonly archive: RepoArchive,
    ...args: ConstructorParameters<typeof ConnectorPluginsService>
  ) {
    super(...args);
  }

  protected override async downloadCandidateArchive(): Promise<RepoArchive> {
    this.downloads += 1;
    return this.archive;
  }
}

function harness(row: Record<string, unknown>, opts: { gate?: boolean; approved?: string[] } = {}) {
  const approved = new Set(opts.approved ?? []);
  const prisma = {
    connector: { findUnique: vi.fn(async () => row) },
    codeImport: { findFirst: vi.fn(async () => ({ headSha: HEAD })) },
    connectorPlugin: {
      findUnique: vi.fn(async ({ where }: { where: { workspaceId_pluginId_version: { pluginId: string; version: string } } }) => {
        const key = `${where.workspaceId_pluginId_version.pluginId}@${where.workspaceId_pluginId_version.version}`;
        if (!approved.has(key)) return null;
        return { id: 'row-1', status: 'approved' };
      }),
    },
  };
  const config = {
    get: (key: string) => {
      if (key === 'CONNECTOR_PLUGIN_SCRIPTS') return opts.gate ?? true;
      return undefined;
    },
  };
  const connectors = { pluginApprovalContext: vi.fn(async () => ({})) };
  const service = new CandidateService(fixtureArchive(), prisma as never, connectors as never, config as never);
  return { service, prisma };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('repository plugin candidates (#1736)', () => {
  it('is a 404 while CONNECTOR_PLUGIN_SCRIPTS is off, before any read', async () => {
    const { service, prisma } = harness(connectorRow(), { gate: false });
    await expect(service.candidates(CONNECTOR)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.connector.findUnique).not.toHaveBeenCalled();
  });

  it('answers manifest, checksum, commit, sourceRepo and approval state, and never runs a byte', async () => {
    const { service } = harness(connectorRow(), { approved: ['acme.foo@1.0.0'] });

    const answer = await service.candidates(CONNECTOR);

    expect(answer).toMatchObject({ connectorId: CONNECTOR, commit: HEAD, sourceRepo: 'https://github.com/acme/site' });
    const byId = new Map(answer.candidates.map((c) => [c.pluginId, c]));
    expect([...byId.keys()].sort()).toEqual(['acme.bad', 'acme.foo', 'acme.noentry']);

    const foo = byId.get('acme.foo')!;
    expect(foo).toMatchObject({
      version: '1.0.0',
      kind: 'parser',
      approved: true,
      defect: null,
      checksum: createHash('sha256').update(entryBytes).digest('hex'),
    });
    expect(foo.manifest).toEqual(manifest('acme.foo', '1.0.0'));

    // A manifest that is not JSON is a defect, never a throw or an approved package.
    expect(byId.get('acme.bad')).toMatchObject({ version: null, manifest: null, checksum: null, approved: false, defect: 'not-json' });
    // A missing entry is reported as `missing`, with nothing to checksum.
    expect(byId.get('acme.noentry')).toMatchObject({ version: '1.0.0', checksum: null, approved: false, defect: 'missing' });
  });

  it('reports a package not yet approved as approved: false', async () => {
    const { service } = harness(connectorRow());
    const answer = await service.candidates(CONNECTOR);
    expect(answer.candidates.find((c) => c.pluginId === 'acme.foo')).toMatchObject({ approved: false });
  });

  it('caches the archive at the indexed head, and re-downloads when the head moves', async () => {
    const { service, prisma } = harness(connectorRow());
    await service.candidates(CONNECTOR);
    await service.candidates(CONNECTOR);
    expect(service.downloads).toBe(1);

    // Move the head: the next scan is a miss, and the moved archive is cached x2.
    prisma.codeImport.findFirst.mockResolvedValue({ headSha: 'c'.repeat(40) });
    await service.candidates(CONNECTOR);
    await service.candidates(CONNECTOR);
    expect(service.downloads).toBe(2);
  });

  it('refuses a connector with no repository, and an unknown id with a 404', async () => {
    const noRepo = harness(connectorRow({ config: {} }));
    await expect(noRepo.service.candidates(CONNECTOR)).rejects.toBeInstanceOf(BadRequestException);

    const missing = harness(connectorRow());
    missing.prisma.connector.findUnique.mockResolvedValue(null as never);
    await expect(missing.service.candidates(CONNECTOR)).rejects.toBeInstanceOf(NotFoundException);
  });
});
