import { createHash } from 'node:crypto';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Connector, ConnectorPlugin, Prisma } from '@prisma/client';
import {
  validateConnectorPluginManifest,
  type ApproveConnectorPluginRequest,
  type ConnectorPluginCandidate,
  type ConnectorPluginCandidatesResponse,
  type ConnectorPluginKind,
  type ConnectorPluginManifest,
  type ConnectorPluginSource,
  type ConnectorPluginStatus,
  type ConnectorPluginSummary,
  type ListConnectorPluginsResponse,
} from '@knowledge/contracts';
import type { Env } from '../config/env.js';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { optionalConfig, type ResolvedConnectorPlugin } from './adapters/connector.types.js';
import { downloadRepoArchive, downloadRepoArchiveAtCommit, type RepoArchive } from './adapters/repo-archive.js';
import { ConnectorsService } from './connectors.service.js';
import { discoverPlugins, type DiscoveredPlugin } from './plugin-discovery.js';
import {
  MAX_PLUGIN_BYTES,
  MAX_PLUGIN_MANIFEST_BYTES,
  pluginEntryPath,
  pluginManifestPath,
} from './connector-plugins.constants.js';

/**
 * The plugin registry's API half (#1713, docs/features/91 § Plugins): the
 * `connector_plugins` table's first reader. Approval is the trust boundary —
 * the service reads the repository archive itself, validates the manifest
 * against the contracts' validator, and stores the entry bytes with their
 * SHA-256; an approved row is immutable and `disabled` is final.
 *
 * Nothing here executes a byte: the QuickJS sandbox is 6.2, pipeline
 * resolution and discovery are 6.3.
 *
 * The gate is a deployment-level env check, not the per-workspace `@Feature`
 * mechanism: `CONNECTOR_PLUGIN_SCRIPTS` is off by default, and the three REST
 * methods call {@link ConnectorPluginsService.assertPluginScriptsEnabled} as
 * their first statement, so a request 404s before any work — exactly as an
 * unmounted route would. `resolveApproved` is deliberately **not** gated: the
 * worker's own gate is 6.3's (#1720), and a run must be able to ask what is
 * approved even while the admin routes are dark.
 */
@Injectable()
export class ConnectorPluginsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly connectors: ConnectorsService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /**
   * The deployment-wide gate (#1713 decision 1): off, the three routes answer
   * the bare 404 an unmounted route gives — no message, no body, nothing that
   * confirms the surface exists.
   */
  private assertPluginScriptsEnabled(): void {
    if (!this.config.get('CONNECTOR_PLUGIN_SCRIPTS', { infer: true })) throw new NotFoundException();
  }

  /**
   * The workspace's rows, newest first (`created_at desc, id desc`), summary
   * only: the list route selects no bytes, so `artifact` is absent from the
   * query and from the answer alike.
   */
  async list(workspaceId: string): Promise<ListConnectorPluginsResponse> {
    this.assertPluginScriptsEnabled();
    const rows = await this.prisma.connectorPlugin.findMany({
      where: { workspaceId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        pluginId: true,
        version: true,
        kind: true,
        manifest: true,
        checksum: true,
        source: true,
        sourceRepo: true,
        sourceCommit: true,
        sizeBytes: true,
        status: true,
        approvedBy: true,
        createdAt: true,
        disabledAt: true,
      },
    });
    return { plugins: rows.map(toSummary) };
  }

  /**
   * Approve one exact `id@version`: read the archive at `commit` through the
   * binding's own credential, verify the manifest and the entry against the
   * request, and store one immutable row. Every refusal is keyed and writes
   * nothing; a re-POST of an existing `id@version` — approved or disabled —
   * is the 409 the unique index decides, never a resurrection.
   */
  async approve(input: ApproveConnectorPluginRequest, principalId: string | null): Promise<ConnectorPluginSummary> {
    this.assertPluginScriptsEnabled();

    // One refusal for all three failure modes — absent, foreign workspace, or
    // no repository to read from: the route leaks nothing across tenants, and
    // the issue's contract is a single keyed 400. Only a repository-backed
    // connector can source a plugin: `source` is `repo` for every row this
    // phase writes (docs/features/91 § Plugins).
    const connector = await this.prisma.connector.findFirst({ where: { id: input.connectorId, workspaceId: input.workspaceId } });
    const repoUrl = connector ? optionalConfig((connector.config ?? {}) as Record<string, unknown>, 'repoUrl') : undefined;
    if (!connector || !repoUrl) throw new BadRequestException(t('error.connectorPlugin.sourceNotRepo'));

    const ctx = await this.connectors.pluginApprovalContext(connector);
    const archive = await downloadRepoArchiveAtCommit(ctx, input.commit);
    // The host says which commit it cut the archive from (GitLab writes it as
    // the zip's comment); when it says, it must be the commit asked for.
    if (archive.headSha !== null && archive.headSha !== input.commit) {
      throw new BadRequestException(t('error.connectorPlugin.commitMismatch', { commit: input.commit, headSha: archive.headSha }));
    }

    const manifest = await this.readManifest(archive, input, repoUrl);
    const entry = await this.readEntry(archive, input, manifest, repoUrl);

    const checksum = createHash('sha256').update(entry).digest('hex');
    if (checksum !== input.checksum) {
      throw new BadRequestException(t('error.connectorPlugin.checksumMismatch', { actual: checksum, checksum: input.checksum }));
    }

    try {
      const row = await this.prisma.connectorPlugin.create({
        data: {
          workspaceId: input.workspaceId,
          pluginId: input.pluginId,
          version: input.version,
          kind: manifest.kind,
          manifest: manifest as unknown as Prisma.InputJsonValue,
          // Prisma's `Bytes` is `Uint8Array<ArrayBuffer>`; the loader's map is
          // `Uint8Array<ArrayBufferLike>`, so the bytes are copied into a
          // backing buffer of their own on the way in.
          artifact: Buffer.from(entry),
          sizeBytes: entry.length,
          checksum,
          source: 'repo',
          sourceRepo: repoUrl,
          sourceCommit: input.commit,
          status: 'approved',
          approvedBy: principalId,
        },
      });
      return toSummary(row);
    } catch (err) {
      // The unique index on (workspace_id, plugin_id, version) is what actually
      // decides; two admins can pass the read at once, and the loser gets the
      // same 409 as the loser of a race that lost to a row it can see.
      if (!isUniqueViolation(err)) throw err;
      throw new ConflictException(t('error.connectorPlugin.alreadyApproved', { pluginId: input.pluginId, version: input.version }));
    }
  }

  /**
   * The only move a row makes: `approved` → `disabled`, and `disabled` is
   * final. Idempotent — a second `PATCH` is 200 and changes nothing — and it
   * refuses anything else with the keyed 400, which is why the DTO's `status`
   * is `@IsString()` and not `@IsIn(['disabled'])`.
   */
  async disable(id: string, status: string): Promise<ConnectorPluginSummary> {
    this.assertPluginScriptsEnabled();
    const row = await this.prisma.connectorPlugin.findUnique({ where: { id } });
    if (!row) throw new NotFoundException(t('error.connectorPlugin.notFound', { id }));
    if (status !== 'disabled') throw new BadRequestException(t('error.connectorPlugin.status', { status }));
    if (row.status === 'disabled') return toSummary(row);
    const updated = await this.prisma.connectorPlugin.update({
      where: { id },
      data: { status: 'disabled', disabledAt: new Date() },
    });
    return toSummary(updated);
  }

  /**
   * The row the pipeline resolves an `id@version` to, bytes included, or null
   * when the row is missing or disabled. Never throws, and **not gated**: the
   * worker's own gate is 6.3's (#1720), and a run must be able to ask what is
   * approved even while the admin routes are dark.
   */
  async resolveApproved(workspaceId: string, pluginId: string, version: string): Promise<ResolvedConnectorPlugin | null> {
    const row = await this.prisma.connectorPlugin.findUnique({
      where: { workspaceId_pluginId_version: { workspaceId, pluginId, version } },
    });
    if (!row || row.status !== 'approved') return null;
    return toResolved(row);
  }

  /**
   * The newest approved version of one plugin id (#1735): what a
   * `.knowledge/pipeline.yml` entry that names `acme.foo` with no version runs.
   * "Newest" is the most recently approved row, the order `list` already reads
   * (`created_at desc, id desc`) — a version is not a number in SQL, and an
   * approval is the act that makes a row selectable. Null when the workspace has
   * approved none: the caller warns and runs nothing.
   */
  async resolveLatestApproved(workspaceId: string, pluginId: string): Promise<ResolvedConnectorPlugin | null> {
    const row = await this.prisma.connectorPlugin.findFirst({
      where: { workspaceId, pluginId, status: 'approved' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return row ? toResolved(row) : null;
  }

  // --- internals ---

  /**
   * POST /v1/connectors/:id/pipeline/plugin-candidates (#1736): the packages the
   * repository ships under `.knowledge/plugins/`, discovered from the archive at
   * the connector's indexed head — never a byte executed.
   *
   * The archive is cached per connector + head behind the bounded FIFO the
   * components service's no-ctx rebuilds use, so a card re-opening does not
   * download again. `commit` is the indexed head the archive was cut from (or
   * the archive's own comment when the connector was never pulled).
   */
  async candidates(connectorId: string): Promise<ConnectorPluginCandidatesResponse> {
    this.assertPluginScriptsEnabled();
    const connector = await this.prisma.connector.findUnique({ where: { id: connectorId } });
    if (!connector) throw new NotFoundException(t('error.connector.notFound', { id: connectorId }));
    const repoUrl = optionalConfig((connector.config ?? {}) as Record<string, unknown>, 'repoUrl');
    if (!repoUrl) throw new BadRequestException(t('error.connectorPlugin.sourceNotRepo'));

    const head = await this.prisma.codeImport.findFirst({
      where: { connectorId: connector.id },
      select: { headSha: true },
    });
    const headSha = head?.headSha ?? null;
    const archive = await this.pluginArchive(connector, headSha);
    const discovered = await discoverPlugins(archive, (pluginId, version) =>
      this.resolveApproved(connector.workspaceId, pluginId, version),
    );
    return {
      connectorId: connector.id,
      commit: headSha ?? archive.headSha ?? null,
      sourceRepo: repoUrl,
      candidates: discovered.map(toCandidate),
    };
  }

  /** The bounded archive cache (`ComponentsService.pluginArchive` shape): four archives, oldest out first. */
  private readonly archives = new Map<string, { headSha: string | null; archive: RepoArchive }>();
  private static readonly ARCHIVE_CACHE_CAP = 4;

  /** A cache hit never reaches the download seam, so the spec's download count proves the cache. */
  private async pluginArchive(connector: Connector, headSha: string | null): Promise<RepoArchive> {
    const cached = this.archives.get(connector.id);
    if (cached && cached.headSha === headSha) return cached.archive;
    const archive = await this.downloadCandidateArchive(connector, headSha);
    this.archives.delete(connector.id);
    if (this.archives.size >= ConnectorPluginsService.ARCHIVE_CACHE_CAP) {
      const oldest = this.archives.keys().next().value;
      if (oldest !== undefined) this.archives.delete(oldest);
    }
    this.archives.set(connector.id, { headSha, archive });
    return archive;
  }

  /** The download seam: the archive at the indexed head through the binding's own credential. */
  protected async downloadCandidateArchive(connector: Connector, headSha: string | null): Promise<RepoArchive> {
    const ctx = await this.connectors.pluginApprovalContext(connector);
    return headSha === null ? downloadRepoArchive(ctx) : downloadRepoArchiveAtCommit(ctx, headSha);
  }

  /**
   * `.knowledge/plugins/<pluginId>/plugin.json`: missing → `notFoundInRepo`;
   * over the size cap → `manifestInvalid` before parsing; unparseable or
   * validator-refused → `manifestInvalid` carrying the reason; then the two
   * identity checks — the manifest's own id and version are the authority, and
   * a request that disagrees with them is refused, not corrected.
   */
  private async readManifest(
    archive: RepoArchive,
    input: ApproveConnectorPluginRequest,
    repoUrl: string,
  ): Promise<ConnectorPluginManifest> {
    const path = pluginManifestPath(input.pluginId);
    const bytes = archive.files.get(path);
    if (!bytes) throw new BadRequestException(t('error.connectorPlugin.notFoundInRepo', { path, repo: repoUrl }));
    if (bytes.length > MAX_PLUGIN_MANIFEST_BYTES) {
      throw new BadRequestException(t('error.connectorPlugin.manifestInvalid', { reason: 'too-large' }));
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(bytes).toString('utf8'));
    } catch {
      throw new BadRequestException(t('error.connectorPlugin.manifestInvalid', { reason: 'not-json' }));
    }
    const validated = validateConnectorPluginManifest(parsed);
    if (!validated.ok) throw new BadRequestException(t('error.connectorPlugin.manifestInvalid', { reason: validated.reason }));
    if (validated.manifest.id !== input.pluginId) {
      throw new BadRequestException(t('error.connectorPlugin.idMismatch', { manifestId: validated.manifest.id, pluginId: input.pluginId }));
    }
    if (validated.manifest.version !== input.version) {
      throw new BadRequestException(
        t('error.connectorPlugin.versionMismatch', { manifestVersion: validated.manifest.version, version: input.version }),
      );
    }
    return validated.manifest;
  }

  /**
   * The entry file at `.knowledge/plugins/<pluginId>/<manifest.entry>`. The
   * loader's per-file cap is lower than `MAX_PLUGIN_BYTES`, so a file in
   * `files` is always under it — the check is a backstop. A path the loader
   * skipped (oversize, empty or binary) is `entryTooLarge`; only a path absent
   * from the archive altogether is `entryMissing` (correction 3 of #1713).
   */
  private async readEntry(
    archive: RepoArchive,
    input: ApproveConnectorPluginRequest,
    manifest: ConnectorPluginManifest,
    repoUrl: string,
  ): Promise<Uint8Array> {
    const path = pluginEntryPath(input.pluginId, manifest.entry);
    const bytes = archive.files.get(path);
    if (!bytes) {
      if (archive.skippedPaths?.includes(path)) {
        throw new BadRequestException(t('error.connectorPlugin.entryTooLarge', { path, repo: repoUrl }));
      }
      throw new BadRequestException(t('error.connectorPlugin.entryMissing', { path, repo: repoUrl }));
    }
    if (bytes.length > MAX_PLUGIN_BYTES) {
      throw new BadRequestException(t('error.connectorPlugin.entryTooLarge', { path, repo: repoUrl }));
    }
    return bytes;
  }
}

/** One discovered package as the candidate scan answers: manifest, checksum, approval state, or its defect. */
function toCandidate(plugin: DiscoveredPlugin): ConnectorPluginCandidate {
  if ('manifestError' in plugin) {
    return {
      pluginId: plugin.pluginId,
      version: null,
      kind: null,
      manifest: null,
      checksum: null,
      approved: false,
      defect: plugin.manifestError,
    };
  }
  return {
    pluginId: plugin.pluginId,
    version: plugin.manifest.version,
    kind: plugin.kind,
    manifest: plugin.manifest,
    checksum: plugin.entrySha256,
    approved: plugin.installed,
    defect: plugin.entryDefect,
  };
}

/** A row without its bytes or its workspace — the shape every route answers with. */
type PluginRow = Omit<ConnectorPlugin, 'artifact' | 'workspaceId'>;

/** The approved row the sandbox runs: the row's bytes and identity, nothing else. */
function toResolved(row: ConnectorPlugin): ResolvedConnectorPlugin {
  return {
    id: row.id,
    pluginId: row.pluginId,
    version: row.version,
    kind: row.kind as ConnectorPluginKind,
    manifest: row.manifest as unknown as ConnectorPluginManifest,
    artifact: row.artifact,
    checksum: row.checksum,
  };
}

function toSummary(row: PluginRow): ConnectorPluginSummary {
  return {
    id: row.id,
    pluginId: row.pluginId,
    version: row.version,
    kind: row.kind as ConnectorPluginKind,
    manifest: row.manifest as unknown as ConnectorPluginManifest,
    checksum: row.checksum,
    source: row.source as ConnectorPluginSource,
    sourceRepo: row.sourceRepo,
    sourceCommit: row.sourceCommit,
    sizeBytes: row.sizeBytes,
    status: row.status as ConnectorPluginStatus,
    approvedBy: row.approvedBy,
    createdAt: row.createdAt.toISOString(),
    disabledAt: row.disabledAt?.toISOString() ?? null,
  };
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';
}