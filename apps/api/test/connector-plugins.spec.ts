import { createHash } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The pipeline plugin registry's API half (#1713, feature 91 phase 6.1): the
 * `connector_plugins` table's first reader.
 *
 * The provider is a mocked Prisma delegate and a mocked archive download — no
 * real stack, no real repository. What the cases prove, in the issue's own
 * words: a POST stores exactly the entry bytes and `checksum = sha256(entry)`,
 * and the summary carries no `artifact`; a re-POST of the same `id@version` —
 * approved or disabled — is the 409 the unique index decides, and a second
 * version leaves the first row's bytes byte-identical; a wrong checksum, a
 * missing manifest, a malformed manifest, an id/version mismatch, a
 * `repoUrl`-less connector and a differing `headSha` each answer their own
 * keyed 400 and write no row; a skipped path is `entryTooLarge` while an
 * absent one is `entryMissing`; PATCH moves `approved` → `disabled` and nothing
 * else, is idempotent, and refuses to go back; with the flag off all three
 * routes 404 without touching a row; and a plugin id from another workspace is
 * a 403 from the ACL, resolved from the row, before the handler runs.
 */
vi.mock('../src/i18n/t.js', () => ({ t: (key: string, args?: object) => `${key} ${JSON.stringify(args ?? {})}` }));
vi.mock('../src/connectors/adapters/repo-archive.js', () => ({ downloadRepoArchiveAtCommit: vi.fn() }));

const { downloadRepoArchiveAtCommit } = await import('../src/connectors/adapters/repo-archive.js');
const { AccessService } = await import('../src/auth/access.service.js');
const { AclGuard } = await import('../src/auth/acl.guard.js');
const { ConnectorPluginsController } = await import('../src/connectors/connector-plugins.controller.js');
const { ConnectorPluginsService } = await import('../src/connectors/connector-plugins.service.js');
const mockDownload = vi.mocked(downloadRepoArchiveAtCommit);

const WS = '11111111-1111-4111-8111-111111111111';
const WS_B = '22222222-2222-4222-8222-222222222222';
const CONN = '44444444-4444-4444-8444-444444444444';
const COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const COMMIT_B = 'bbbb2c3d4e5f60718293a4b5c6d7e8f901234567';
const PLUGIN = 'acme.parser';
const ENTRY_NAME = 'index.js';
const ENTRY = new TextEncoder().encode('export default function parse(doc) { return doc; }');
const ENTRY_B = new TextEncoder().encode('export default function parse(doc) { return doc.trim(); }');
const CHECKSUM = createHash('sha256').update(ENTRY).digest('hex');
const CHECKSUM_B = createHash('sha256').update(ENTRY_B).digest('hex');

/** A manifest the contracts' validator accepts: `parser` with `units` true. */
const manifest = (over: Record<string, unknown> = {}) => ({
  id: PLUGIN,
  version: '1.0.0',
  kind: 'parser',
  apiVersion: 1,
  entry: ENTRY_NAME,
  config: [],
  capabilities: { units: true },
  description: 'Parses acme documents.',
  ...over,
});

const manifestBytes = (over: Record<string, unknown> = {}) => new TextEncoder().encode(JSON.stringify(manifest(over)));

/** One repository archive: the manifest, the entry, and what the host said about the commit. */
function archive(over: { files?: Map<string, Uint8Array>; skippedPaths?: string[]; headSha?: string | null } = {}) {
  const files =
    over.files ??
    new Map<string, Uint8Array>([
      [`.knowledge/plugins/${PLUGIN}/plugin.json`, manifestBytes()],
      [`.knowledge/plugins/${PLUGIN}/${ENTRY_NAME}`, ENTRY],
    ]);
  return { files, skipped: { oversize: 0, binary: 0 }, skippedPaths: [], branch: COMMIT, headSha: COMMIT, ...over };
}

const connectorRow = (over: Record<string, unknown> = {}) => ({
  id: CONN,
  workspaceId: WS,
  config: { repoUrl: 'https://github.com/acme/site' },
  ...over,
});

const pluginRow = (over: Record<string, unknown> = {}) => ({
  id: `00000000-0000-4000-8000-${String(Math.floor(Math.random() * 1e12)).padStart(12, '0')}`,
  workspaceId: WS,
  pluginId: PLUGIN,
  version: '1.0.0',
  kind: 'parser',
  manifest: manifest(),
  artifact: ENTRY,
  sizeBytes: ENTRY.length,
  checksum: CHECKSUM,
  source: 'repo',
  sourceRepo: 'https://github.com/acme/site',
  sourceCommit: COMMIT,
  status: 'approved',
  approvedBy: null,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  disabledAt: null,
  ...over,
});

interface Seed {
  connectors?: Array<Record<string, unknown>>;
  plugins?: Array<Record<string, unknown>>;
}

/**
 * A Prisma fake that applies every predicate the code asks of it — the
 * compound unique key, the workspace filter, the newest-first order, the
 * `select` — so a negative case fails when the production line drops its
 * `where`, not when the fixture happens to be empty. `create` enforces
 * `@@unique([workspaceId, pluginId, version])` the way PostgreSQL does.
 */
function fakePrisma(seed: Seed = {}) {
  const connectors = [...(seed.connectors ?? [])];
  const plugins = [...(seed.plugins ?? [])];
  let seq = 0;

  const pick = (row: Record<string, unknown>, select?: Record<string, boolean>) => {
    if (!select) return { ...row };
    return Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]]));
  };

  const prisma = {
    connector: {
      findFirst: vi.fn(async ({ where }: { where: { id: string; workspaceId: string } }) => {
        const row = connectors.find((c) => c.id === where.id && c.workspaceId === where.workspaceId);
        if (!row) return null;
        return { ...row };
      }),
    },
    connectorPlugin: {
      findUnique: vi.fn(
        async ({ where, select }: { where: Record<string, unknown>; select?: Record<string, boolean> }) => {
          let row: Record<string, unknown> | undefined;
          if (where.workspaceId_pluginId_version) {
            const key = where.workspaceId_pluginId_version as Record<string, string>;
            row = plugins.find(
              (p) => p.workspaceId === key.workspaceId && p.pluginId === key.pluginId && p.version === key.version,
            );
          } else if (where.id) {
            row = plugins.find((p) => p.id === where.id);
          }
          return row ? pick(row, select) : null;
        },
      ),
      findMany: vi.fn(
        async ({
          where,
          orderBy,
          select,
        }: {
          where?: { workspaceId?: string };
          orderBy?: Array<Record<string, string>>;
          select?: Record<string, boolean>;
        } = {}) => {
          const rows = plugins.filter((p) => !where?.workspaceId || p.workspaceId === where.workspaceId);
          // The order the route asks for: created_at desc, id desc.
          rows.sort((a, b) => {
            const at = (b.createdAt as Date).getTime() - (a.createdAt as Date).getTime();
            return at !== 0 ? at : String(b.id).localeCompare(String(a.id));
          });
          expect(orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
          return rows.map((p) => pick(p, select));
        },
      ),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const clash = plugins.find(
          (p) => p.workspaceId === data.workspaceId && p.pluginId === data.pluginId && p.version === data.version,
        );
        if (clash) throw Object.assign(new Error('Unique constraint failed on the fields: (`workspace_id`,`plugin_id`,`version`)'), { code: 'P2002' });
        const row = {
          id: `00000000-0000-4000-8000-${String((seq += 1)).padStart(12, '0')}`,
          createdAt: new Date(Date.UTC(2026, 0, 1) + seq * 1000),
          disabledAt: null,
          status: 'approved',
          ...data,
        };
        plugins.push(row);
        return { ...row };
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = plugins.find((p) => p.id === where.id);
        if (!row) throw new Error(`no plugin ${where.id}`);
        Object.assign(row, data);
        return { ...row };
      }),
    },
  };
  return { prisma, plugins, connectors };
}

/** The service under a flag, with the archive download mocked and the connector seam faked. */
function harness(seed: Seed = {}, flag = true) {
  const { prisma, plugins, connectors } = fakePrisma(seed);
  const config = { get: (key: string) => (key === 'CONNECTOR_PLUGIN_SCRIPTS' ? flag : undefined) };
  const connectorSvc = { pluginApprovalContext: vi.fn(async (row: Record<string, unknown>) => ({ config: row, debug: () => undefined })) };
  const service = new ConnectorPluginsService(prisma as never, connectorSvc as never, config as never);
  return { prisma, plugins, connectors, service, connectorSvc };
}

const request = (over: Record<string, unknown> = {}) => ({
  workspaceId: WS,
  connectorId: CONN,
  pluginId: PLUGIN,
  version: '1.0.0',
  commit: COMMIT,
  checksum: CHECKSUM,
  ...over,
});

const messageOf = (err: unknown): string => (err as { getResponse: () => { message: string } }).getResponse().message;

beforeEach(() => {
  mockDownload.mockReset();
});

describe('approval (#1713)', () => {
  it('stores exactly the entry bytes and their sha256, and answers a summary without the artifact', async () => {
    const { service, plugins, prisma } = harness({ connectors: [connectorRow()] });
    mockDownload.mockResolvedValue(archive());

    const summary = await service.approve(request(), 'admin-1');

    const row = plugins[0];
    expect(Buffer.from(row.artifact as Uint8Array).equals(Buffer.from(ENTRY))).toBe(true);
    expect(row.sizeBytes).toBe(ENTRY.length);
    expect(row.checksum).toBe(CHECKSUM);
    expect(row.status).toBe('approved');
    expect(row.approvedBy).toBe('admin-1');
    expect(row.source).toBe('repo');
    expect(row.sourceRepo).toBe('https://github.com/acme/site');
    expect(row.sourceCommit).toBe(COMMIT);
    expect(summary).not.toHaveProperty('artifact');
    expect(summary.id).toBe(row.id);
    expect(prisma.connectorPlugin.create).toHaveBeenCalledTimes(1);
  });

  it('downloads the archive at the requested commit through the binding\'s own context', async () => {
    const { service, connectorSvc } = harness({ connectors: [connectorRow()] });
    mockDownload.mockResolvedValue(archive());

    await service.approve(request(), null);

    expect(connectorSvc.pluginApprovalContext).toHaveBeenCalledTimes(1);
    expect(mockDownload).toHaveBeenCalledWith(expect.objectContaining({ config: expect.anything() }), COMMIT);
  });

  it('refuses a checksum that does not match the bytes, writing no row', async () => {
    const { service, prisma } = harness({ connectors: [connectorRow()] });
    mockDownload.mockResolvedValue(archive());

    const err = await service.approve(request({ checksum: 'f'.repeat(64) }), null).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(messageOf(err)).toContain('error.connectorPlugin.checksumMismatch');
    expect(prisma.connectorPlugin.create).not.toHaveBeenCalled();
  });

  it('refuses a missing manifest with the repository\'s own path', async () => {
    const { service, prisma } = harness({ connectors: [connectorRow()] });
    const files = new Map(archive().files);
    files.delete(`.knowledge/plugins/${PLUGIN}/plugin.json`);
    mockDownload.mockResolvedValue(archive({ files }));

    const err = await service.approve(request(), null).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(messageOf(err)).toContain('error.connectorPlugin.notFoundInRepo');
    expect(prisma.connectorPlugin.create).not.toHaveBeenCalled();
  });

  it('refuses a malformed manifest — unparseable and validator-refused alike — with the reason', async () => {
    const { service, prisma } = harness({ connectors: [connectorRow()] });
    const notJson = new Map<string, Uint8Array>([
      [`.knowledge/plugins/${PLUGIN}/plugin.json`, new TextEncoder().encode('{not json')],
      [`.knowledge/plugins/${PLUGIN}/${ENTRY_NAME}`, ENTRY],
    ]);
    mockDownload.mockResolvedValue(archive({ files: notJson }));
    const bad = await service.approve(request(), null).catch((e: unknown) => e);
    expect(bad).toBeInstanceOf(BadRequestException);
    expect(messageOf(bad)).toContain('error.connectorPlugin.manifestInvalid');

    const invalid = new Map<string, Uint8Array>([
      [`.knowledge/plugins/${PLUGIN}/plugin.json`, manifestBytes({ kind: 'nope' })],
      [`.knowledge/plugins/${PLUGIN}/${ENTRY_NAME}`, ENTRY],
    ]);
    mockDownload.mockResolvedValue(archive({ files: invalid }));
    const refused = await service.approve(request(), null).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(BadRequestException);
    expect(messageOf(refused)).toContain('error.connectorPlugin.manifestInvalid');
    expect(prisma.connectorPlugin.create).not.toHaveBeenCalled();
  });

  it('refuses a manifest whose id or version disagrees with the request', async () => {
    const { service, prisma } = harness({ connectors: [connectorRow()] });
    const wrongId = new Map<string, Uint8Array>([
      [`.knowledge/plugins/${PLUGIN}/plugin.json`, manifestBytes({ id: 'other.parser' })],
      [`.knowledge/plugins/${PLUGIN}/${ENTRY_NAME}`, ENTRY],
    ]);
    mockDownload.mockResolvedValue(archive({ files: wrongId }));
    const idErr = await service.approve(request(), null).catch((e: unknown) => e);
    expect(idErr).toBeInstanceOf(BadRequestException);
    expect(messageOf(idErr)).toContain('error.connectorPlugin.idMismatch');

    const wrongVersion = new Map<string, Uint8Array>([
      [`.knowledge/plugins/${PLUGIN}/plugin.json`, manifestBytes({ version: '2.0.0' })],
      [`.knowledge/plugins/${PLUGIN}/${ENTRY_NAME}`, ENTRY],
    ]);
    mockDownload.mockResolvedValue(archive({ files: wrongVersion }));
    const versionErr = await service.approve(request(), null).catch((e: unknown) => e);
    expect(versionErr).toBeInstanceOf(BadRequestException);
    expect(messageOf(versionErr)).toContain('error.connectorPlugin.versionMismatch');
    expect(prisma.connectorPlugin.create).not.toHaveBeenCalled();
  });

  it('refuses a connector without a repository — absent, foreign, or repoUrl-less — with the one key', async () => {
    const noRepo = harness({ connectors: [connectorRow({ config: {} })] });
    mockDownload.mockResolvedValue(archive());
    const err = await noRepo.service.approve(request(), null).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(messageOf(err)).toContain('error.connectorPlugin.sourceNotRepo');
    expect(mockDownload).not.toHaveBeenCalled();
    expect(noRepo.prisma.connectorPlugin.create).not.toHaveBeenCalled();

    const foreign = harness({ connectors: [connectorRow({ workspaceId: WS_B })] });
    const foreignErr = await foreign.service.approve(request(), null).catch((e: unknown) => e);
    expect(foreignErr).toBeInstanceOf(BadRequestException);
    expect(messageOf(foreignErr)).toContain('error.connectorPlugin.sourceNotRepo');
    expect(foreign.prisma.connectorPlugin.create).not.toHaveBeenCalled();
  });

  it('refuses a commit whose headSha differs from the requested one', async () => {
    const { service, prisma } = harness({ connectors: [connectorRow()] });
    mockDownload.mockResolvedValue(archive({ headSha: COMMIT_B }));

    const err = await service.approve(request(), null).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(messageOf(err)).toContain('error.connectorPlugin.commitMismatch');
    expect(prisma.connectorPlugin.create).not.toHaveBeenCalled();
  });

  it('answers entryTooLarge for a path the loader skipped, entryMissing only for an absent one', async () => {
    const { service, prisma } = harness({ connectors: [connectorRow()] });
    const files = new Map(archive().files);
    files.delete(`.knowledge/plugins/${PLUGIN}/${ENTRY_NAME}`);
    mockDownload.mockResolvedValue(archive({ files, skippedPaths: [`.knowledge/plugins/${PLUGIN}/${ENTRY_NAME}`] }));

    const tooLarge = await service.approve(request(), null).catch((e: unknown) => e);
    expect(tooLarge).toBeInstanceOf(BadRequestException);
    expect(messageOf(tooLarge)).toContain('error.connectorPlugin.entryTooLarge');

    mockDownload.mockResolvedValue(archive({ files }));
    const missing = await service.approve(request(), null).catch((e: unknown) => e);
    expect(missing).toBeInstanceOf(BadRequestException);
    expect(messageOf(missing)).toContain('error.connectorPlugin.entryMissing');
    expect(prisma.connectorPlugin.create).not.toHaveBeenCalled();
  });

  it('refuses a re-POST of the same id@version — approved or disabled — with the 409 the unique index decides', async () => {
    const { service, prisma } = harness({ connectors: [connectorRow()] });
    mockDownload.mockResolvedValue(archive());

    await service.approve(request(), null);
    const clash = await service.approve(request(), null).catch((e: unknown) => e);
    expect(clash).toBeInstanceOf(ConflictException);
    expect(messageOf(clash)).toContain('error.connectorPlugin.alreadyApproved');

    // The row is immutable: a disabled version is never resurrected by a re-POST.
    await service.disable('00000000-0000-4000-8000-000000000001', 'disabled');
    const afterDisable = await service.approve(request(), null).catch((e: unknown) => e);
    expect(afterDisable).toBeInstanceOf(ConflictException);
    expect(messageOf(afterDisable)).toContain('error.connectorPlugin.alreadyApproved');
    // Every attempt reaches the index; only the first one is stored.
    expect(prisma.connectorPlugin.create).toHaveBeenCalledTimes(3);
  });

  it('leaves the first version\'s artifact and checksum byte-identical when a second version lands', async () => {
    const { service, plugins } = harness({ connectors: [connectorRow()] });
    mockDownload.mockResolvedValue(archive());
    await service.approve(request(), null);

    const files = new Map<string, Uint8Array>([
      [`.knowledge/plugins/${PLUGIN}/plugin.json`, manifestBytes({ version: '2.0.0' })],
      [`.knowledge/plugins/${PLUGIN}/${ENTRY_NAME}`, ENTRY_B],
    ]);
    mockDownload.mockResolvedValue(archive({ files }));
    await service.approve(request({ version: '2.0.0', checksum: CHECKSUM_B }), null);

    const first = plugins.find((p) => p.version === '1.0.0');
    expect(Buffer.from(first!.artifact as Uint8Array).equals(Buffer.from(ENTRY))).toBe(true);
    expect(first!.checksum).toBe(CHECKSUM);
    expect(plugins).toHaveLength(2);
  });
});

describe('disable (#1713)', () => {
  it('moves approved to disabled, and resolveApproved then answers null', async () => {
    const { service, prisma } = harness({ connectors: [connectorRow()] });
    mockDownload.mockResolvedValue(archive());
    const summary = await service.approve(request(), null);

    const disabled = await service.disable(summary.id, 'disabled');
    expect(disabled.status).toBe('disabled');
    expect(disabled.disabledAt).not.toBeNull();
    expect(await service.resolveApproved(WS, PLUGIN, '1.0.0')).toBeNull();
    expect(prisma.connectorPlugin.update).toHaveBeenCalledTimes(1);
  });

  it('is idempotent: a second PATCH answers 200 and changes nothing', async () => {
    const { service, prisma, plugins } = harness({
      plugins: [pluginRow()],
    });

    const first = await service.disable(plugins[0].id as string, 'disabled');
    const second = await service.disable(plugins[0].id as string, 'disabled');
    expect(second.status).toBe('disabled');
    expect(second.disabledAt).toBe(first.disabledAt);
    expect(prisma.connectorPlugin.update).toHaveBeenCalledTimes(1);
  });

  it('refuses any other status with the keyed 400, leaving the row alone', async () => {
    const { service, prisma, plugins } = harness({ plugins: [pluginRow()] });

    const err = await service.disable(plugins[0].id as string, 'approved').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(messageOf(err)).toContain('error.connectorPlugin.status');
    expect(plugins[0].status).toBe('approved');
    expect(prisma.connectorPlugin.update).not.toHaveBeenCalled();
  });

  it('answers 404 for a missing id', async () => {
    const { service } = harness();
    const err = await service.disable('99999999-9999-4999-8999-999999999999', 'disabled').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotFoundException);
    expect(messageOf(err)).toContain('error.connectorPlugin.notFound');
  });

  it('resolves an approved id@version to its row, and null for a missing one', async () => {
    const { service } = harness({ plugins: [pluginRow()] });

    const resolved = await service.resolveApproved(WS, PLUGIN, '1.0.0');
    expect(resolved).toMatchObject({ pluginId: PLUGIN, version: '1.0.0', kind: 'parser', checksum: CHECKSUM });
    expect(Buffer.from(resolved!.artifact).equals(Buffer.from(ENTRY))).toBe(true);
    expect(await service.resolveApproved(WS, PLUGIN, '9.9.9')).toBeNull();
    expect(await service.resolveApproved(WS_B, PLUGIN, '1.0.0')).toBeNull();
  });
});

describe('the gate (#1713)', () => {
  it('with the flag off, GET, POST and PATCH each answer 404 and touch no row', async () => {
    const { service, prisma } = harness(
      { connectors: [connectorRow()], plugins: [pluginRow()] },
      false,
    );

    const list = await service.list(WS).catch((e: unknown) => e);
    expect(list).toBeInstanceOf(NotFoundException);
    const approve = await service.approve(request(), null).catch((e: unknown) => e);
    expect(approve).toBeInstanceOf(NotFoundException);
    const disable = await service.disable('00000000-0000-4000-8000-000000000001', 'disabled').catch((e: unknown) => e);
    expect(disable).toBeInstanceOf(NotFoundException);

    expect(prisma.connector.findFirst).not.toHaveBeenCalled();
    expect(prisma.connectorPlugin.findMany).not.toHaveBeenCalled();
    expect(prisma.connectorPlugin.findUnique).not.toHaveBeenCalled();
    expect(prisma.connectorPlugin.create).not.toHaveBeenCalled();
    expect(prisma.connectorPlugin.update).not.toHaveBeenCalled();
    expect(mockDownload).not.toHaveBeenCalled();
  });

  it('leaves resolveApproved ungated: the worker may ask what is approved while the routes are dark', async () => {
    const { service } = harness({ plugins: [pluginRow()] }, false);
    const resolved = await service.resolveApproved(WS, PLUGIN, '1.0.0');
    expect(resolved).toMatchObject({ pluginId: PLUGIN, version: '1.0.0' });
  });
});

describe('list (#1713)', () => {
  it('lists approved and disabled newest first, without the artifact', async () => {
    const { service } = harness({
      plugins: [
        pluginRow({ id: '00000000-0000-4000-8000-000000000001', createdAt: new Date('2026-01-01T00:00:00.000Z') }),
        pluginRow({
          id: '00000000-0000-4000-8000-000000000002',
          version: '1.1.0',
          status: 'disabled',
          disabledAt: new Date('2026-01-03T00:00:00.000Z'),
          createdAt: new Date('2026-01-02T00:00:00.000Z'),
        }),
        pluginRow({
          id: '00000000-0000-4000-8000-000000000003',
          version: '2.0.0',
          createdAt: new Date('2026-01-04T00:00:00.000Z'),
        }),
        pluginRow({ id: '00000000-0000-4000-8000-000000000004', workspaceId: WS_B }),
      ],
    });

    const { plugins } = await service.list(WS);
    expect(plugins.map((p) => p.id)).toEqual([
      '00000000-0000-4000-8000-000000000003',
      '00000000-0000-4000-8000-000000000002',
      '00000000-0000-4000-8000-000000000001',
    ]);
    for (const plugin of plugins) expect(plugin).not.toHaveProperty('artifact');
  });
});

describe('the ACL (#1713)', () => {
  /** The guard, with the real row-source resolution and the membership check stubbed to its answer. */
  function guardOver(seed: Seed) {
    const { prisma } = fakePrisma(seed);
    const access = new AccessService(prisma as never, {} as never, {} as never);
    const requireRole = vi.fn(async (_principal: unknown, workspaceId: string, _role: string) => {
      if (workspaceId !== WS) throw new ForbiddenException('not a member of that workspace');
    });
    const guard = new AclGuard(
      new Reflector(),
      { workspaceOf: access.workspaceOf.bind(access), requireRole } as never,
      {} as never,
      {} as never,
      { run: async () => undefined } as never,
    );
    return { guard, requireRole };
  }

  const principal = { mode: 'session', userId: 'u-1', isAdmin: false } as never;
  const ctx = (handler: object, params: Record<string, string>) =>
    ({
      getHandler: () => handler,
      getClass: () => ConnectorPluginsController,
      switchToHttp: () => ({ getRequest: () => ({ principal, method: 'PATCH', params, query: {}, body: {} }) }),
    }) as never;

  it('answers a plugin id from another workspace with a 403, resolved from its own row', async () => {
    const { guard } = guardOver({ plugins: [pluginRow({ id: '00000000-0000-4000-8000-000000000009', workspaceId: WS_B })] });

    await expect(
      guard.canActivate(ctx(ConnectorPluginsController.prototype.disable, { id: '00000000-0000-4000-8000-000000000009' })),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('passes the route for a plugin in the caller\'s workspace', async () => {
    const { guard, requireRole } = guardOver({ plugins: [pluginRow({ id: '00000000-0000-4000-8000-000000000001' })] });

    await expect(guard.canActivate(ctx(ConnectorPluginsController.prototype.disable, { id: '00000000-0000-4000-8000-000000000001' }))).resolves.toBe(
      true,
    );
    expect(requireRole.mock.calls.map((call) => [call[2], call[1]])).toEqual([['admin', WS]]);
  });
});