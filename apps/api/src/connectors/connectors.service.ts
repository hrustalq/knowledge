import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { hasUrlLogin, stripUrlLogins } from './url-login.js';
import { ConfigService } from '@nestjs/config';
import { Prisma, type Connector, type ConnectorRun } from '@prisma/client';
import {
  connectorKindInfo,
  CHANGELOG_CONFIG_KEY,
  connectionProviderFor,
  CONNECTOR_PIPELINE_VERSION,
  defaultConnectorBuilders,
  effectiveWikiConfig,
  FIGMA_GRANT_CONFIG_KEY,
  FIGMA_HANDLE_CONFIG_KEY,
  GITHUB_INSTALLATION_CONFIG_KEY,
  isConnectorPluginId,
  webCrawls,
  wikiAutoRegenerate,
  wikiEnabled,
  applyRepoPipeline,
  type ConnectorAclMode,
  type ConnectorBuilderSelection,
  type ConnectorConflictPolicy,
  type ConnectorDirection,
  type ConnectorKind,
  type ConnectorParserSelection,
  type ConnectorPipeline,
  type ConnectorPipelineEffectiveResponse,
  type ConnectorPipelineSource,
  type ConnectorPipelineWarning,
  type ConnectorRunDirection,
  type ConnectorRunInfo,
  type ConnectorRunPhase,
  type ConnectorRunStatus,
  type ConnectorRunWarning,
  type ConnectorSummary,
  type ConnectorSyncMode,
  type ConnectorTestResponse,
  type ConnectorTrigger,
  type DocumentCategory,
} from '@knowledge/contracts';
import { decryptSecret, encryptSecret, MissingEncryptionKeyError, parseKey } from '../ai/secret-box.js';
import { slots } from '../ai/secret-slots.js';
import { assertSafeExternalUrl } from '../common/safe-url.js';
import { withSubjectLock } from '../common/subject-lock.js';
import type { Env } from '../config/env.js';
import { currentLocale, t } from '../i18n/t.js';
import { canSeeProject, type AccessScope } from '../permissions/access-scope.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ProjectsService } from '../projects/projects.service.js';
import { withVisibleWarnings } from './run-visibility.js';
import { ConnectorRegistry } from './adapters/connector.registry.js';
import { releaseMirroredAccess } from './connector-acl-release.js';
import { bindConnection, connectionSecret, type ConnectorToken } from './connection-binding.js';
import { GithubAppService } from './github/github-app.service.js';
import { FigmaOauthService } from '../embeds/figma-oauth.service.js';
import { SourceSettingsService } from './source-settings.service.js';
import { resolveConnectorPipeline } from './pipeline.js';
import type { ConnectorContext } from './adapters/connector.types.js';
import { downloadRepoArchive, downloadRepoArchiveAtCommit, type RepoArchive } from './adapters/repo-archive.js';
import { readWikiSteering } from './adapters/wiki-steering.js';
import {
  mergedWikiSteering,
  readPipelineSteering,
  repoPipelineSource,
  requiredOmitted,
  resolveBareSelections,
  type BarePluginResolver,
} from './adapters/pipeline-steering.js';
import { insertAtCataloguePosition, parserInfo } from './adapters/pipeline/pipeline.types.js';
import {
  CONNECTOR_PLUGIN_LATEST_RESOLVER,
  CONNECTOR_PLUGIN_RESOLVER,
  type ConnectorPluginLatestResolver,
  type ConnectorPluginResolver,
} from './plugin-resolver.module.js';

/** Warnings are capped: a run over a 5 000-page space must not write a novel into one row. */
const MAX_WARNINGS = 200;

/** One lock per connector for every writer that queues a run (#815). */
const connectorRunLockKey = (connectorId: string): string => `connector-run:${connectorId}`;

/**
 * Whether a stored pipeline names a plugin ref: any parser or builder
 * selection whose id satisfies {@link isConnectorPluginId}. The DTO has
 * already validated the shape, so the selections are trusted here; the
 * reserved `knowledge.` prefix is excluded by the id rule itself, so a
 * built-in id can never read as a plugin ref. A phase-4 row may omit
 * `builders` entirely — the read boundary defaults it to the built-in
 * component-usage builder, which names no plugin ref.
 */
function namesPluginRef(pipeline: ConnectorPipeline): boolean {
  const builders: readonly ConnectorBuilderSelection[] = Array.isArray(pipeline.builders) ? pipeline.builders : [];
  return [...pipeline.parsers, ...builders].some((selection) => isConnectorPluginId(selection.id));
}

export interface CreateConnectorInput {
  workspaceId: string;
  kind: string;
  name: string;
  projectId: string;
  config?: Record<string, string>;
  credential?: string;
  /** Dial through this connection (#564) instead of `credential`. */
  connectionId?: string;
  parentId?: string | null;
  category?: DocumentCategory;
  direction?: ConnectorDirection;
  conflict?: ConnectorConflictPolicy;
  pushOnPublish?: boolean;
  syncMode?: ConnectorSyncMode;
  preserveHierarchy?: boolean;
  syncIntervalMinutes?: number | null;
  webhookSecret?: string | null;
  enabled?: boolean;
  /**
   * The repository scope that discovered this connector (#1663). Provenance
   * only; the reconciler is the single writer. Null = linked by hand.
   */
  scopeId?: string | null;
  /** Access mirroring (#76) at creation, copied from a scope's settings. */
  aclMode?: ConnectorAclMode;
  /**
   * Which side may choose a plugin (#1736), copied from a scope's settings —
   * the direct create/update DTO sets it too. Absent reads as `'connector'`.
   */
  pipelineSource?: ConnectorPipelineSource;
  /**
   * The pipeline a scope's template copies into a new child (#1736). Only a
   * `codebase` child stores one; every other kind ignores it.
   */
  pipeline?: ConnectorPipeline | null;
  /** Whether the child still inherits its scope's pipeline template (#1736). */
  pipelineInherited?: boolean;
}
export type UpdateConnectorInput = Partial<
  Omit<
    CreateConnectorInput,
    'workspaceId' | 'kind' | 'credential' | 'connectionId' | 'scopeId' | 'aclMode' | 'pipeline' | 'pipelineInherited'
  >
> & {
  /** `null` clears the stored credential; absent keeps it. */
  credential?: string | null;
  /** Switch to this connection (#564); absent keeps the current one. */
  connectionId?: string;
};

/**
 * The body of `PUT /v1/connectors/:id/pipeline` after the DTO's validator ran.
 * A plain shape rather than the DTO class, so the worker-loadable service does
 * not import class-validator or Swagger.
 */
export interface SetConnectorPipelineInput {
  /** The validated pipeline, or `null` to clear to the legacy derivation. */
  pipeline: ConnectorPipeline | null;
}

/**
 * Connector configuration, credentials and run bookkeeping (docs/features/19).
 *
 * Controller-free and auth-free by construction so the worker can use it — the
 * same reason AiProvidersService parses its own encryption key rather than
 * depending on AiConfigService's load order.
 */
/**
 * Whether the person acting reaches a GitHub App installation. Passed in by
 * the API callers: the check needs their GitHub sign-in, which lives in an
 * API-only module this worker-loadable service cannot import.
 */
export type InstallationReach = (installationId: string) => Promise<boolean>;

@Injectable()
export class ConnectorsService {
  private readonly logger = new Logger(ConnectorsService.name);
  private readonly key: Buffer | null;
  private readonly allowPrivateUrls: boolean;
  /** `web` sources (#674): their own ceiling and their own private-address switch. */
  readonly webSourcesEnabled: boolean;
  private readonly webAllowPrivate: boolean;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly registry: ConnectorRegistry,
    private readonly projects: ProjectsService,
    private readonly githubApp: GithubAppService,
    private readonly figmaOauth: FigmaOauthService,
    // Optional only so the unit specs that build this by hand need not; Nest always injects it.
    private readonly sourceSettings?: SourceSettingsService,
    // The workspace's plugin approval check (#1719), token-indirected — see
    // CONNECTOR_PLUGIN_RESOLVER. Absent in a hand-built harness: discovery
    // then reports not-installed for every package and the parser dispatch
    // refuses every plugin selection, which is the honest answer.
    @Optional() @Inject(CONNECTOR_PLUGIN_RESOLVER)
    private readonly pluginResolver?: ConnectorPluginResolver,
    // The newest-approved-version lookup for a bare plugin id (#1735). Absent in
    // a hand-built harness: a `.knowledge/pipeline.yml` entry naming a plugin
    // without a version then reads as not approved, the same honest answer.
    @Optional() @Inject(CONNECTOR_PLUGIN_LATEST_RESOLVER)
    private readonly latestPluginResolver?: ConnectorPluginLatestResolver,
  ) {
    this.key = parseKey(this.config.get('SETTINGS_ENCRYPTION_KEY', { infer: true }));
    this.allowPrivateUrls = this.config.get('CONNECTOR_ALLOW_PRIVATE_URLS', { infer: true });
    this.webSourcesEnabled = this.config.get('WEB_SOURCES_ENABLED', { infer: true });
    this.webAllowPrivate = this.config.get('WEB_SOURCE_ALLOW_PRIVATE', { infer: true });
    if (!this.key) {
      this.logger.warn('SETTINGS_ENCRYPTION_KEY is not set — connector credentials cannot be saved from the UI');
    }
  }

  get canStoreSecrets(): boolean {
    return this.key !== null;
  }

  // --- reads ---

  /** The workspace's connectors in projects `scope` can open (#555), as `RepoSnapshotService.listRepos` reads them. */
  async list(scope: AccessScope): Promise<ConnectorSummary[]> {
    const rows = await this.prisma.connector.findMany({
      // A page's own source (#674) is managed from that page, not listed here.
      where: { workspaceId: scope.workspaceId, ownerDocumentId: null },
      include: { project: { select: { id: true, restricted: true } } },
      orderBy: { createdAt: 'asc' },
    });
    const summaries = await Promise.all(rows.filter((row) => canSeeProject(scope, row.project)).map((row) => this.toSummary(row)));
    const lastRuns = await withVisibleWarnings(this.prisma, scope, summaries.map((c) => c.lastRun));
    return summaries.map((c, i) => ({ ...c, lastRun: lastRuns[i] }));
  }

  async get(connectorId: string): Promise<ConnectorSummary> {
    return this.toSummary(await this.require(connectorId));
  }

  async require(connectorId: string): Promise<Connector> {
    const row = await this.prisma.connector.findUnique({ where: { id: connectorId } });
    if (!row) throw new NotFoundException(t('error.connector.notFound', { id: connectorId }));
    return row;
  }

  /**
   * The enabled connectors an App-level webhook delivery is about
   * (docs/features/32).
   *
   * Narrowed in SQL by installation id, then filtered in memory by repository.
   * `config.repoUrl` is free text — an operator typed it or the picker wrote it
   * — so matching it with a `LIKE` would bake URL-shape assumptions into a
   * query; the installation predicate has already bounded the rows to one
   * account's connectors, so the second pass is over a handful.
   *
   * Crosses workspaces on purpose: the same installation can be recorded by two
   * workspaces, and an issue moving on that repository is news to both.
   */
  /**
   * Every enabled connector on one App installation — for a delivery that
   * names no repository (a Projects v2 card, #424).
   */
  async forGithubInstallation(installationId: string): Promise<Connector[]> {
    return this.prisma.connector.findMany({
      where: { enabled: true, config: { path: [GITHUB_INSTALLATION_CONFIG_KEY], equals: installationId } },
      take: 50,
    });
  }

  async forGithubDelivery(installationId: string, repoFullName: string): Promise<Connector[]> {
    const rows = await this.prisma.connector.findMany({
      where: {
        enabled: true,
        config: { path: [GITHUB_INSTALLATION_CONFIG_KEY], equals: installationId },
      },
      take: 50,
    });
    const wanted = repoFullName.toLowerCase();
    return rows.filter((row) => {
      const url = (row.config as Record<string, unknown> | null)?.repoUrl;
      if (typeof url !== 'string') return false;
      return url.replace(/\.git$/, '').toLowerCase().endsWith(`/${wanted}`);
    });
  }

  // --- writes ---

  /** `reach` answers whether the caller's GitHub account reaches an installation; needed to bind an `app` connection. */
  async create(input: CreateConnectorInput, userId?: string, reach?: InstallationReach): Promise<ConnectorSummary> {
    const info = connectorKindInfo(input.kind);
    if (!info) throw new BadRequestException(t('error.connector.unknownKind', { kind: input.kind }));
    this.assertKindEnabled(info.kind);

    await this.projects.requireProjectInWorkspace(input.projectId, input.workspaceId);

    const config = withServerKeys(input.config ?? {}, {});
    await this.validateConfig(info.kind, config);
    if (!input.connectionId) await assertInstallationReach(config, {}, reach);
    const via = input.connectionId ? await this.viaConnection(input.workspaceId, info.kind, input.connectionId, config, reach) : null;
    const token = via ? null : this.token(input.credential ?? null);

    const taken = await this.prisma.connector.findUnique({
      where: { workspaceId_name: { workspaceId: input.workspaceId, name: input.name } },
    });
    if (taken) throw new ConflictException(t('error.connector.nameTaken', { name: input.name }));

    const id = randomUUID();
    // Only a codebase binding reads a pipeline; a markdown-git scope's template
    // is never stored on its children.
    const pipeline =
      info.kind === 'codebase' && input.pipeline
        ? (input.pipeline as unknown as Prisma.InputJsonValue)
        : Prisma.DbNull;
    const row = await this.prisma.connector.create({
      data: {
        id,
        workspaceId: input.workspaceId,
        kind: info.kind,
        name: input.name,
        projectId: input.projectId,
        parentId: input.parentId ?? null,
        category: input.category ?? 'other',
        config: config as Prisma.InputJsonValue,
        ...via,
        direction: this.checkDirection(info.kind, input.direction ?? 'pull'),
        conflict: input.conflict ?? 'manual',
        pushOnPublish: input.pushOnPublish ?? false,
        syncMode: input.syncMode ?? 'auto',
        preserveHierarchy: input.preserveHierarchy ?? false,
        syncIntervalMinutes: input.syncIntervalMinutes ?? null,
        webhookSecret: this.encrypt(input.webhookSecret ?? null, { id, workspaceId: input.workspaceId }),
        enabled: input.enabled ?? true,
        aclMode: input.aclMode ?? 'off',
        scopeId: input.scopeId ?? null,
        pipelineSource: repoPipelineSource(input.pipelineSource),
        pipelineInherited: input.pipelineInherited ?? true,
        pipeline,
        locale: currentLocale(),
        createdBy: userId ?? null,
      },
    });
    if (!via) row.connectionId = await bindConnection(this.prisma, row, this.key, token);
    return this.toSummary(row);
  }

  async update(connectorId: string, input: UpdateConnectorInput, reach?: InstallationReach): Promise<ConnectorSummary> {
    const row = await this.require(connectorId);
    const kind = row.kind as ConnectorKind;

    if (input.projectId !== undefined) {
      await this.projects.requireProjectInWorkspace(input.projectId, row.workspaceId);
    }
    if (input.config !== undefined) await this.validateConfig(kind, input.config);
    const config = input.config === undefined ? null : withServerKeys(input.config, row.config);
    if (config && !input.connectionId) await assertInstallationReach(config, row.config, reach);
    const via = input.connectionId
      ? await this.viaConnection(
          row.workspaceId,
          kind,
          input.connectionId,
          config ?? { ...(row.config as Record<string, string>) },
          // Keeping the connection it already dials through reaches nothing new.
          input.connectionId === row.connectionId ? async () => true : reach,
        )
      : null;
    // undefined keeps the token it dials with now, null clears it.
    const rebind = !via && (input.credential !== undefined || input.config !== undefined);
    const token = !rebind ? null : input.credential === undefined ? await this.currentToken(row.connectionId) : this.token(input.credential);
    if (input.name !== undefined && input.name !== row.name) {
      const taken = await this.prisma.connector.findUnique({
        where: { workspaceId_name: { workspaceId: row.workspaceId, name: input.name } },
      });
      if (taken) throw new ConflictException(t('error.connector.nameTaken', { name: input.name }));
    }

    // undefined keeps, null clears — the AiSettingsService `pick` contract.
    const keep = <K extends keyof UpdateConnectorInput>(key: K) =>
      input[key] === undefined ? {} : { [key]: input[key] };

    const updated = await this.prisma.connector.update({
      where: { id: connectorId },
      data: {
        ...keep('name'),
        ...keep('projectId'),
        ...keep('parentId'),
        ...keep('category'),
        ...keep('conflict'),
        ...keep('pushOnPublish'),
        ...keep('syncMode'),
        ...keep('pipelineSource'),
        ...keep('preserveHierarchy'),
        ...keep('syncIntervalMinutes'),
        ...keep('enabled'),
        ...(config === null ? {} : { config: config as Prisma.InputJsonValue }),
        ...(input.direction === undefined ? {} : { direction: this.checkDirection(kind, input.direction) }),
        ...(input.webhookSecret === undefined ? {} : { webhookSecret: this.encrypt(input.webhookSecret, row) }),
        ...via,
      },
    });
    // A new token, installation or repository host can mean another account.
    if (rebind) updated.connectionId = await bindConnection(this.prisma, updated, this.key, token);
    return this.toSummary(updated);
  }

  /**
   * Replace a `codebase` connector's pipeline, or clear it to the legacy
   * derivation with `pipeline: null`.
   *
   * Clearing writes `Prisma.DbNull`, never `Prisma.JsonNull`: the column has to
   * read SQL NULL, which is what "no pipeline stored" means and what a
   * `where: { pipeline: null }` filter sees. `Prisma.JsonNull` would store the
   * JSON value `null` and read back as a stored (invalid) pipeline.
   *
   * Only `codebase` may carry one — the parsers read a repository archive, and
   * session 4.2 reads the column in `CodebaseAdapter` alone, so a pipeline on
   * any other kind is dead configuration. The kind is checked here rather than
   * in the DTO because it is a property of the row, not of the body.
   *
   * A pipeline naming a plugin ref is refused while `CONNECTOR_PLUGIN_SCRIPTS`
   * is off (docs/features/91 § Plugins): the contract validator admits the
   * shape, but the feature gate is the door, and the refusal is the raw token
   * `pipeline-plugin-scripts-off` — the same verbatim-reason vocabulary every
   * `pipeline-*` validator reason uses, so a client branches on it. When the
   * gate is on, the shape validation is the whole check: approval and slot
   * kind are run-time concerns the 6.3 siblings own, never checked at the door.
   */
  async setPipeline(connectorId: string, input: SetConnectorPipelineInput): Promise<ConnectorSummary> {
    const row = await this.require(connectorId);
    if (row.kind !== 'codebase') throw new BadRequestException(t('error.connector.pipelineKind', { kind: row.kind }));
    if (input.pipeline !== null && namesPluginRef(input.pipeline) && !this.config.get('CONNECTOR_PLUGIN_SCRIPTS', { infer: true })) {
      throw new BadRequestException('pipeline-plugin-scripts-off');
    }
    const data: Prisma.ConnectorUpdateInput = {
      pipeline: input.pipeline === null ? Prisma.DbNull : (input.pipeline as unknown as Prisma.InputJsonValue),
    };
    // #1736: editing a scoped child's pipeline directly is the override a
    // scope's Apply action skips. An unscoped connector has nothing to inherit
    // from, so its flag stays as it is.
    if (row.scopeId) data.pipelineInherited = false;
    const updated = await this.prisma.connector.update({ where: { id: connectorId }, data });
    return this.toSummary(updated);
  }

  /**
   * GET /v1/connectors/:id/pipeline/effective (#1736, docs/features/91 § Scope
   * inheritance and the repository file): the pipeline the next run executes —
   * the stored (or legacy) selection narrowed by `.knowledge/pipeline.yml` —
   * plus what the file removed or refused, as stable codes the web localizes.
   *
   * The host resolves the same thing from the same pure functions
   * (`applyRepoPipeline`, `effectiveWikiConfig`, `resolveBareSelections`); this
   * method adds only the HTTP-shaped reporting. A download failure is the named
   * `archive-unavailable` error with `repoSteering: null` — never an empty view
   * that would read as "the file says nothing".
   */
  async effectivePipeline(connectorId: string): Promise<ConnectorPipelineEffectiveResponse> {
    const row = await this.require(connectorId);
    if (row.kind !== 'codebase') throw new BadRequestException(t('error.connector.pipelineKind', { kind: row.kind }));

    const stored = this.storedPipeline(row);
    const resolved = resolveConnectorPipeline(row);
    const baseBuilders = resolved.builders;
    const unavailable = (message: string): ConnectorPipelineEffectiveResponse => ({
      connectorId: row.id,
      stored,
      legacy: stored === null,
      effective: { version: CONNECTOR_PIPELINE_VERSION, parsers: resolved.parsers, builders: baseBuilders },
      builders: baseBuilders,
      repoSteering: null,
      warnings: [],
      error: { code: 'archive-unavailable', message },
    });

    let archive: RepoArchive;
    try {
      archive = await this.pipelineArchive(row);
    } catch (err) {
      return unavailable(((err as Error).message || String(err)).slice(0, 500));
    }

    const config = (row.config ?? {}) as Record<string, unknown>;
    const ceiling = {
      maxEffort: this.config.get('WIKI_MAX_EFFORT', { infer: true }),
      maxDiagramNodes: this.config.get('WIKI_DIAGRAM_MAX_NODES', { infer: true }),
    };
    const wikiSteering = readWikiSteering(archive.files);
    const steering = readPipelineSteering(archive.files);
    // The same legacy completion the host does: a wiki-on connector whose wiki
    // section names the changelog has that parser without a stored pipeline.
    const wiki = effectiveWikiConfig(config, mergedWikiSteering(wikiSteering.config, steering.file), ceiling);
    const baseParsers = [...resolved.parsers];
    if (resolved.source === 'legacy' && wiki.changelog.enabled && !baseParsers.some((p) => p.id === 'knowledge.changelog')) {
      insertAtCataloguePosition(baseParsers, {
        id: 'knowledge.changelog',
        version: parserInfo('knowledge.changelog').version,
        config: {},
      });
    }

    const source = repoPipelineSource(row.pipelineSource);
    const file = steering.file;
    const parserFile = file && file.parsers ? { parsers: file.parsers } : null;
    const builderFile = file && file.builders ? { builders: file.builders } : null;
    // Each slot is narrowed on its own so the answer can say which list removed
    // what; an absent key is no narrowing in that slot, never an empty list.
    const parserApp = applyRepoPipeline({ parsers: baseParsers, builders: [] }, parserFile, { pipelineSource: source });
    const builderApp = applyRepoPipeline({ parsers: [], builders: baseBuilders }, builderFile, { pipelineSource: source });

    const warnings: ConnectorPipelineWarning[] = [
      ...parserApp.warnings.map((w) => ({ code: w.code, slot: w.slot, id: w.id })),
      ...builderApp.warnings.map((w) => ({ code: w.code, slot: w.slot, id: w.id })),
    ];
    for (const id of requiredOmitted(baseParsers, file)) {
      warnings.push({ code: 'required-omitted', slot: 'parsers', id });
    }

    const latest: BarePluginResolver | undefined = this.latestPluginResolver
      ? async (id) => (await this.latestPluginResolver!(row.workspaceId, id))?.version ?? null
      : undefined;
    const locale = row.locale as ConnectorContext['locale'];
    const effectiveParsers = await resolveBareSelections(locale, parserApp.parsers, latest);
    const effectiveBuilders = await resolveBareSelections(locale, builderApp.builders, latest);
    // A bare plugin id nothing is approved for is refused at run time; say so
    // here with a stable code instead of silently dropping the selection.
    const bare = [
      ...parserApp.parsers
        .filter((selection) => selection.version === null)
        .map((selection) => ({ slot: 'parsers' as const, selection, kept: effectiveParsers.selections })),
      ...builderApp.builders
        .filter((selection) => selection.version === null)
        .map((selection) => ({ slot: 'builders' as const, selection, kept: effectiveBuilders.selections })),
    ];
    for (const { slot, selection, kept } of bare) {
      if (!kept.some((s) => s.id === selection.id)) warnings.push({ code: 'plugin-not-approved', slot, id: selection.id });
    }

    const parsers = effectiveParsers.selections as ConnectorParserSelection[];
    const builders = effectiveBuilders.selections as ConnectorBuilderSelection[];
    return {
      connectorId: row.id,
      stored,
      legacy: stored === null,
      effective: { version: CONNECTOR_PIPELINE_VERSION, parsers, builders },
      builders,
      repoSteering: {
        present: steering.hash !== 'default',
        hash: steering.hash,
        errors: steering.errors,
        disabledParsers: parserApp.disabled,
        disabledBuilders: builderApp.disabled,
        refused: [...parserApp.warnings, ...builderApp.warnings],
      },
      warnings,
      error: null,
    };
  }

  /**
   * The archive the effective view reads `.knowledge/pipeline.yml` from: the
   * connector's repository at its indexed head (or the default branch when it
   * was never pulled), through the connector's own credential. A seam a spec
   * overrides instead of mocking the network.
   */
  protected async pipelineArchive(row: Connector): Promise<RepoArchive> {
    const ctx = await this.pluginApprovalContext(row);
    const head = await this.prisma.codeImport.findFirst({
      where: { connectorId: row.id },
      select: { headSha: true },
    });
    const headSha = head?.headSha ?? null;
    return headSha === null ? downloadRepoArchive(ctx) : downloadRepoArchiveAtCommit(ctx, headSha);
  }

  async remove(connectorId: string): Promise<void> {
    await this.require(connectorId);
    // Links and runs cascade; the pages they produced are deliberately kept —
    // deleting a connector should not delete a workspace's knowledge. Nor
    // should it open them: what it mirrored becomes ordinary manual access.
    await releaseMirroredAccess(this.prisma, connectorId);
    await this.prisma.connector.delete({ where: { id: connectorId } });
  }

  async testConnection(connectorId: string): Promise<ConnectorTestResponse> {
    const row = await this.require(connectorId);
    const adapter = this.adapterFor(row);
    try {
      const ctx = await this.contextFor(row, async () => undefined);
      const result = await adapter.testConnection(ctx);
      return {
        ok: result.ok,
        detail: result.detail ?? null,
        ...(result.apiSpecSuggestions?.length ? { apiSpecSuggestions: result.apiSpecSuggestions } : {}),
      };
    } catch (err) {
      return { ok: false, detail: (err as Error).message.slice(0, 500) };
    }
  }

  // --- adapters & context ---

  adapterFor(row: Connector) {
    const adapter = this.registry.resolve(row.kind);
    if (!adapter) throw new BadRequestException(t('error.connector.unknownKind', { kind: row.kind }));
    return adapter;
  }

  /**
   * Builds the per-call context. Secrets are decrypted here and nowhere else,
   * and live only for the duration of the call.
   */
  /**
   * The credential an adapter will actually dial with (docs/features/30).
   *
   * A connector created through the repository picker holds no secret of its
   * own: it names a GitHub App installation, and the token is minted per run
   * and expires within the hour. One that was configured by pasting a personal
   * access token keeps using it, which is what makes the App optional.
   *
   * This is the whole integration seam. Every adapter already reads
   * `ctx.credential` and `githubHeaders` already sends it as a bearer token, so
   * nothing below this line knows or cares which of the two it got.
   *
   * Null when the mint fails — an expired installation, a revoked App, a
   * suspended org. The adapter then behaves exactly as it would for a missing
   * token, and the 404 classifier in `repo-archive.ts` says so in words.
   */
  private async credentialFor(row: Pick<Connector, 'connectionId' | 'workspaceId'>): Promise<Pick<ConnectorContext, 'credential' | 'bearer' | 'renewCredential'>> {
    // The connection (#564) is the only source, dialing with its credential (#857). None = nothing to send.
    if (!row.connectionId) return { credential: null };
    const connection = await this.prisma.connection.findUnique({ where: { id: row.connectionId } });
    // Only the server binds a connection, but a binding across workspaces
    // would dial with someone else's account: refuse it rather than trust it.
    if (!connection || connection.workspaceId !== row.workspaceId) {
      throw new ForbiddenException(t('error.connector.connectionForeign'));
    }
    if (connection.method === 'app') {
      return { credential: connection.externalRef ? await this.githubApp.installationToken(connection.externalRef) : null };
    }
    if (connection.method === 'oauth') return this.figmaGrant(connection.externalRef ?? '');
    return { credential: await connectionSecret(this.prisma, connection, this.key) };
  }

  async validateCodeRepository(workspaceId: string, connectionId: string, repoUrl: string, reach: InstallationReach) {
    this.assertKindEnabled('codebase');
    const config = { repoUrl };
    await this.validateConfig('codebase', config);
    await this.viaConnection(workspaceId, 'codebase', connectionId, config, reach);
  }

  async codeIndexContext(row: Pick<import('@prisma/client').CodeRepository, 'id' | 'connectionId' | 'workspaceId' | 'repoUrl' | 'branch'>): Promise<ConnectorContext> {
    const config = { repoUrl: row.repoUrl, branch: row.branch };
    return {
      connectorId: row.id, workspaceId: row.workspaceId, config,
      pipeline: resolveConnectorPipeline({ config, pipeline: null }),
      ...(await this.credentialFor(row)),
      allowPrivate: this.allowPrivateFor('codebase'),
      archiveMaxBytes: this.config.get('ARCHIVE_MAX_INFLATED_BYTES', { infer: true }),
      userId: null, locale: 'en', debug: () => undefined, onStage: async () => undefined,
      signal: AbortSignal.timeout(this.config.get('CONNECTOR_SYNC_TIMEOUT_MS', { infer: true })),
    };
  }

  private async figmaGrant(grant: string): Promise<Pick<ConnectorContext, 'credential' | 'bearer' | 'renewCredential'>> {
    return {
      credential: grant ? await this.figmaOauth.tokenFor(grant) : null,
      bearer: true,
      renewCredential: (rejected: string) => this.figmaOauth.tokenFor(grant, rejected),
    };
  }

  async contextFor(
    row: Connector,
    onStage: (stage: string, progress?: number | null) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<ConnectorContext> {
    return {
      ...this.bareContext(row, onStage, signal),
      ...(await this.credentialFor(row)),
      // A crawled tree stops at the workspace's page cap (#674, phase 3).
      ...(row.kind === 'web' && webCrawls(row.config) && this.sourceSettings
        ? { maxItems: (await this.sourceSettings.limits(row.workspaceId)).maxPages }
        : {}),
    };
  }

  /**
   * What verifying an unauthenticated webhook delivery needs: the decrypted
   * webhook secret and the config, never the credential. `contextFor` decrypts
   * it and, for a Figma grant or a GitHub App, mints a token over the network —
   * work anyone who knows a connector id could otherwise trigger at will. Every
   * `verifyWebhook` / `verifyHarvestDelivery` is synchronous and reads only these.
   */
  webhookContextFor(row: Connector): ConnectorContext {
    return { ...this.bareContext(row, async () => undefined), credential: null };
  }

  /**
   * The context a plugin approval dials with (#1713): the binding's own
   * credential — a minted GitHub App token included — through the path every
   * run already uses, and no stage callback. `bareContext` stays private; this
   * is the one public seam the approval service gets, and it is the same seam
   * a pull uses, so a private repository downloads with its own credential.
   */
  pluginApprovalContext(row: Connector): Promise<ConnectorContext> {
    return this.contextFor(row, async () => undefined);
  }

  private bareContext(
    row: Connector,
    onStage: (stage: string, progress?: number | null) => Promise<void>,
    signal?: AbortSignal,
  ): Omit<ConnectorContext, 'credential'> {
    // Resolved once per context rather than per call: the flag cannot change
    // mid-run, and an adapter calling `debug` in a tight pagination loop should
    // not pay a ConfigService lookup each time.
    const enabled = this.config.get('CONNECTOR_DEBUG', { infer: true });
    const logger = this.logger;
    const debug: ConnectorContext['debug'] = enabled
      ? (message, fields) => {
          const detail = fields
            ? ' ' +
              Object.entries(fields)
                .map(([k, v]) => `${k}=${String(v)}`)
                .join(' ')
            : '';
          logger.log(`[${row.kind} ${row.id}] ${message}${detail}`);
        }
      : () => undefined;

    // The workspace's plugin approval check (#1719, widened in #1720), closed
    // over the row's workspace: discovery asks it per package the archive
    // ships, and the pipeline host asks it per plugin selection to execute
    // what it resolved. No resolver wired means no field — absence reads as
    // not-approved.
    const pluginResolver = this.pluginResolver;
    const resolvePlugin: ConnectorContext['resolvePlugin'] = pluginResolver
      ? async (pluginId, version) => pluginResolver(row.workspaceId, pluginId, version)
      : undefined;
    const latestPluginResolver = this.latestPluginResolver;
    const resolveLatestPlugin: ConnectorContext['resolveLatestPlugin'] = latestPluginResolver
      ? async (pluginId) => latestPluginResolver(row.workspaceId, pluginId)
      : undefined;

    return {
      connectorId: row.id,
      workspaceId: row.workspaceId,
      config: (row.config ?? {}) as Record<string, string>,
      // Resolved once per context, like `debug`: the row cannot change mid-run,
      // and the adapter host keys its plan on this resolution.
      pipeline: resolveConnectorPipeline(row),
      pipelineSource: repoPipelineSource(row.pipelineSource),
      webhookSecret: decryptSecret(row.webhookSecret, this.key, slots.connectorWebhook(row)),
      onStage,
      debug,
      // Read once per context for the same reason `debug` is, and handed to
      // `connectorFetch` so the SSRF guard runs at the dial rather than only
      // when an admin saved the base URL.
      allowPrivate: this.allowPrivateFor(row.kind),
      archiveMaxBytes: this.config.get('ARCHIVE_MAX_INFLATED_BYTES', { infer: true }),
      // Who to bill and which language to answer in (docs/features/27). Both
      // come off the row rather than a request, because the path that needs
      // them most is the worker's, where there is no request at all.
      userId: row.createdBy,
      locale: row.locale as ConnectorContext['locale'],
      signal,
      resolvePlugin,
      resolveLatestPlugin,
    };
  }

  // --- runs ---

  // A manual run is someone's act: the overload makes every caller say whose,
  // so a new surface cannot store it with no actor (#812). `undefined` stays
  // legal for a principal-less dev request.
  async createRun(
    row: Connector,
    direction: ConnectorRunDirection,
    trigger: 'manual',
    options: { externalIds?: string[]; actorId: string | undefined; mode?: ConnectorSyncMode },
  ): Promise<ConnectorRun>;
  async createRun(
    row: Connector,
    direction: ConnectorRunDirection,
    trigger: Exclude<ConnectorTrigger, 'manual'>,
    options?: { externalIds?: string[]; mode?: ConnectorSyncMode },
  ): Promise<ConnectorRun>;
  async createRun(
    row: Connector,
    direction: ConnectorRunDirection,
    trigger: ConnectorTrigger,
    options: { externalIds?: string[]; actorId?: string; mode?: ConnectorSyncMode } = {},
  ): Promise<ConnectorRun> {
    if (!row.enabled) throw new BadRequestException(t('error.connector.disabled'));
    // A scope pause is a suppression of syncing, not a second `enabled`: the
    // repository left the namespace upstream, and syncing it would write pages
    // for something deleted. Only the reconciler resumes it.
    if (row.scopePaused) throw new BadRequestException(t('error.connector.scopePaused'));
    this.assertKindEnabled(row.kind);

    const adapter = this.adapterFor(row);
    if (direction === 'pull' && !adapter.capabilities.pull) {
      throw new BadRequestException(t('error.connector.pullNotSupported', { kind: row.kind }));
    }
    if (direction === 'push' && !adapter.capabilities.push) {
      throw new BadRequestException(t('error.connector.pushNotSupported', { kind: row.kind }));
    }
    if (row.direction !== 'both' && row.direction !== direction) {
      throw new BadRequestException(t('error.connector.directionNotAllowed', { direction }));
    }

    // One run at a time per connector: two concurrent pulls would race on the
    // same links and could both create the same page. `paused` and
    // `awaiting-review` count as in flight — a parked run still owns its items,
    // and starting a second pull behind it would stage the same pages twice.
    // Checked and inserted under the connector's run lock (#815), which the
    // webhook and push coalescers take too.
    return withSubjectLock(this.prisma, connectorRunLockKey(row.id), async () => {
      const inFlight = await this.prisma.connectorRun.findFirst({
        where: { connectorId: row.id, status: { in: ['queued', 'running', 'paused', 'awaiting-review'] } },
        select: { id: true },
      });
      if (inFlight) throw new ConflictException(t('error.connector.runInFlight'));

      // A push is a write-out, not an import: there is nothing to stage or review,
      // so it always runs straight through whatever the connector's mode says.
      const mode: ConnectorSyncMode =
        direction === 'push' ? 'auto' : (options.mode ?? (row.syncMode as ConnectorSyncMode));

      return this.prisma.connectorRun.create({
        data: {
          connectorId: row.id,
          workspaceId: row.workspaceId,
          direction,
          trigger,
          status: 'queued',
          // Frozen here, not read from the connector at execution time: editing the
          // connector must not change a run already under way.
          mode,
          scope: options.externalIds?.length ? (options.externalIds as Prisma.InputJsonValue) : Prisma.DbNull,
          locale: row.locale,
          actorId: options.actorId ?? null,
        },
      });
    });
  }

  /**
   * Webhook-triggered pulls coalesce instead of being refused.
   *
   * A burst of edits produces a burst of webhooks, and a run's scope is frozen
   * when it starts — so simply dropping the ones that arrive during a run would
   * lose those items until the next full sync. Instead the ids are merged into
   * the run that is still `queued`, and only a connector with nothing waiting
   * gets a new run. Returns the run to enqueue, or null when it merged into one
   * that is already queued.
   */
  async queueWebhookRefs(row: Connector, externalIds: string[]): Promise<ConnectorRun | null> {
    // A scope-paused child gets no webhook run either: the repository is gone
    // upstream, so a delivery would only produce a run the processor fails.
    if (!row.enabled || row.scopePaused || (row.kind === 'web' && !this.webSourcesEnabled)) return null;

    // Under the run lock (#815): two webhooks at once must merge, not both create.
    return withSubjectLock(this.prisma, connectorRunLockKey(row.id), async () => {
      const queued = await this.prisma.connectorRun.findFirst({
        where: { connectorId: row.id, status: 'queued', direction: 'pull' },
        orderBy: { createdAt: 'desc' },
      });

      if (queued) {
        // A queued run with no scope is a full sync and already covers everything.
        const scope = Array.isArray(queued.scope) ? (queued.scope as unknown as string[]) : null;
        if (!scope) return null;
        // Guarded (#658): a worker that claimed the run since the read has frozen
        // its scope, and a concurrent merge has changed it. Either way these ids
        // get a run of their own below instead of being dropped.
        const merged = [...new Set([...scope, ...externalIds])];
        const { count } = await this.prisma.connectorRun.updateMany({
          where: { id: queued.id, status: 'queued', scope: { equals: queued.scope as Prisma.InputJsonValue } },
          data: { scope: merged as Prisma.InputJsonValue },
        });
        if (count === 1) return null;
      }

      return this.prisma.connectorRun.create({
        data: {
          connectorId: row.id,
          workspaceId: row.workspaceId,
          direction: 'pull',
          trigger: 'webhook',
          status: 'queued',
          // Frozen like any other run's: a webhook must not write past a `review` connector.
          mode: row.syncMode,
          scope: [...new Set(externalIds)] as Prisma.InputJsonValue,
          locale: row.locale,
        },
      });
    });
  }

  /**
   * A push to a repository, as a run (docs/features/46).
   *
   * A push names files, and which unit a file feeds is not knowable until the
   * archive is read — so this never seeds a scope. It queues an **unscoped**
   * pull run, and `ConnectorStagingService.stage` skips every unit whose input
   * hash did not move before anything is fetched: one archive download and
   * some hashing, and model calls only for what actually changed.
   *
   * Returns null when the push is not for this connector — the wiki is off,
   * push regeneration is off, or the branch is not the one it reads — and when
   * the push folded into a run that is queued and has not started, which is
   * what turns a burst of pushes inside the debounce window into one run.
   * `ref` is a branch, or null for a release (a tag), which is always relevant.
   */
  async queueRepoPush(
    row: Connector,
    delivery: { branch: string | null; defaultBranch?: string | null },
  ): Promise<ConnectorRun | null> {
    if (!row.enabled || row.kind !== 'codebase') return null;
    const config = (row.config ?? {}) as Record<string, unknown>;
    const onPush = wikiEnabled(config) && wikiAutoRegenerate(config) === 'on-push';
    // A published release is also what writes its release notes page, so it
    // starts a run whenever release notes are on — push regeneration or not.
    const releaseNotes = delivery.branch === null && config[CHANGELOG_CONFIG_KEY] === 'on';
    if (!onPush && !releaseNotes) return null;

    if (delivery.branch !== null) {
      const configured = typeof config.branch === 'string' && config.branch.trim() ? config.branch.trim() : null;
      const reads = configured ?? delivery.defaultBranch ?? null;
      // An empty Branch means "the repository's default". A delivery that does
      // not say what that is cannot be matched, and a guess would sync on every
      // feature-branch push.
      if (!reads || reads !== delivery.branch) return null;
    }

    // Under the run lock (#815), like queueWebhookRefs.
    return withSubjectLock(this.prisma, connectorRunLockKey(row.id), async () => {
      const queued = await this.prisma.connectorRun.findFirst({
        where: { connectorId: row.id, status: 'queued', direction: 'pull', startedAt: null },
        orderBy: { createdAt: 'desc' },
      });
      if (queued) {
        // A scoped run would read only its scope; this push needs the whole
        // repository hashed, so the waiting run is widened to unscoped. Guarded
        // (#658): one the worker claimed since the read no longer folds, and the
        // push gets a run of its own below.
        const { count } = await this.prisma.connectorRun.updateMany({
          where: { id: queued.id, status: 'queued', startedAt: null },
          data: { scope: Prisma.DbNull },
        });
        if (count === 1) return null;
      }

      return this.prisma.connectorRun.create({
        data: {
          connectorId: row.id,
          workspaceId: row.workspaceId,
          direction: 'pull',
          trigger: 'webhook',
          status: 'queued',
          mode: row.syncMode,
          locale: row.locale,
        },
      });
    });
  }

  /**
   * Runs newest first, a page at a time — the activity feed's keyset shape: the
   * cursor is the last row's id, so a run started while someone scrolls lands at
   * the head instead of shifting every later page by one.
   */
  async listRuns(
    connectorId: string,
    opts: { limit?: number; cursor?: string } = {},
  ): Promise<{ runs: ConnectorRunInfo[]; nextCursor: string | null }> {
    const limit = opts.limit ?? 30;
    const rows = await this.prisma.connectorRun.findMany({
      where: { connectorId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, limit);
    return { runs: page.map(toRunInfo), nextCursor: rows.length > limit ? page[page.length - 1].id : null };
  }

  async getRun(runId: string, scope: AccessScope): Promise<ConnectorRunInfo> {
    const row = await this.prisma.connectorRun.findUnique({ where: { id: runId } });
    if (!row) throw new NotFoundException(t('error.connector.runNotFound', { id: runId }));
    return (await this.visibleRuns(scope, [toRunInfo(row)]))[0];
  }

  /** Runs as `scope` may read them (#767). */
  visibleRuns<T extends ConnectorRunInfo | null>(scope: AccessScope, runs: T[]): Promise<T[]> {
    return withVisibleWarnings(this.prisma, scope, runs);
  }

  // --- internals ---

  /**
   * The columns that bind a connector to a chosen connection (#564).
   * Mutates `config` to carry the installation or Figma sign-in.
   */
  private async viaConnection(
    workspaceId: string,
    kind: ConnectorKind,
    connectionId: string,
    config: Record<string, string>,
    reach?: InstallationReach,
  ): Promise<{ connectionId: string; config: Prisma.InputJsonValue }> {
    const connection = await this.prisma.connection.findUnique({ where: { id: connectionId } });
    if (!connection || connection.workspaceId !== workspaceId) {
      throw new ForbiddenException(t('error.connector.connectionForeign'));
    }
    // A GitHub token on a GitLab repository, or one Atlassian site's token on another, could never dial.
    const target = connectionProviderFor(kind, config);
    if (target.provider !== connection.provider || target.site !== connection.site) {
      throw new BadRequestException(t('error.connector.connectionMismatch', { provider: connection.provider }));
    }
    // An installation token syncs every repository the installation was
    // granted, so binding to one needs a person whose own GitHub account
    // reaches it, the check the picker makes (GHSA-52pw-fwcw-7mmf).
    if (connection.method === 'app' && !(connection.externalRef && reach && (await reach(connection.externalRef)))) {
      throw new ForbiddenException(t('error.connection.githubNotVisible'));
    }
    delete config[GITHUB_INSTALLATION_CONFIG_KEY];
    delete config[FIGMA_GRANT_CONFIG_KEY];
    delete config[FIGMA_HANDLE_CONFIG_KEY];
    if (connection.method === 'app' && connection.externalRef) config[GITHUB_INSTALLATION_CONFIG_KEY] = connection.externalRef;
    if (connection.method === 'oauth' && connection.externalRef) {
      config[FIGMA_GRANT_CONFIG_KEY] = connection.externalRef;
      config[FIGMA_HANDLE_CONFIG_KEY] = connection.accountLabel ?? '';
    }
    return { connectionId, config: config as Prisma.InputJsonValue };
  }

  /** A pasted token, sealed; null or empty = none. */
  private token(plaintext: string | null): ConnectorToken | null {
    if (plaintext === null || plaintext === '') return null;
    // Sealed by the binder into the credential row it lands in; refused here when it could not be.
    if (!this.key) throw new BadRequestException(t('error.connector.encryptionKeyMissing'));
    return { secret: plaintext };
  }

  /** The token a connector dials with now, so an update that does not touch it keeps it. */
  private async currentToken(connectionId: string | null): Promise<ConnectorToken | null> {
    const connection = connectionId
      ? await this.prisma.connection.findUnique({ where: { id: connectionId }, select: { method: true, credentialRow: { select: { id: true, secret: true } } } })
      : null;
    const row = connection?.method === 'token' ? connection.credentialRow : null;
    const secret = row ? decryptSecret(row.secret, this.key, slots.credential(row, 'secret')) : null;
    return secret ? { secret } : null;
  }

  private encrypt(plaintext: string | null, row: { id: string; workspaceId: string }): string | null {
    if (plaintext === null || plaintext === '') return null;
    try {
      return encryptSecret(plaintext, this.key, slots.connectorWebhook(row));
    } catch (err) {
      if (err instanceof MissingEncryptionKeyError) {
        throw new BadRequestException(t('error.connector.encryptionKeyMissing'));
      }
      throw err;
    }
  }

  /** Required fields present, and every URL run through the shared SSRF guard. */
  private async validateConfig(kind: ConnectorKind, config: Record<string, string>): Promise<void> {
    const info = connectorKindInfo(kind);
    if (!info) throw new BadRequestException(t('error.connector.unknownKind', { kind }));

    for (const field of info.fields) {
      const value = config[field.key];
      const present = typeof value === 'string' && value.trim() !== '';
      if (field.required && !present) {
        throw new BadRequestException(t('error.connector.missingField', { kind: info.label, field: field.label }));
      }
      if (present && /url$/i.test(field.key)) {
        // A token belongs in the credential store; config is returned to every
        // viewer of the connector list (#1114).
        if (hasUrlLogin(String(value))) {
          throw new BadRequestException(t('error.connector.urlCredentials', { field: field.label }));
        }
        await assertSafeExternalUrl(String(value), this.allowPrivateFor(kind), {
          invalid: 'error.connector.urlInvalid',
          notHttps: 'error.connector.urlNotHttps',
          unresolved: 'error.connector.hostUnresolved',
          private: 'error.connector.urlPrivate',
        });
      }
    }
  }

  /** WEB_SOURCES_ENABLED off: a `web` connector cannot be made or run (#674). */
  assertKindEnabled(kind: string): void {
    if (kind === 'web' && !this.webSourcesEnabled) throw new NotFoundException(t('error.source.disabled'));
  }

  allowPrivateFor(kind: string): boolean {
    return kind === 'web' ? this.webAllowPrivate : this.allowPrivateUrls;
  }

  private checkDirection(kind: ConnectorKind, direction: ConnectorDirection): ConnectorDirection {
    const info = connectorKindInfo(kind);
    if ((direction === 'push' || direction === 'both') && !info?.capabilities.push) {
      throw new BadRequestException(t('error.connector.pushNotSupported', { kind: info?.label ?? kind }));
    }
    return direction;
  }

  /**
   * The connector's stored pipeline, narrowed from Prisma's `JsonValue`.
   *
   * The only writer is {@link setPipeline}, which stores exactly what
   * `validateConnectorPipeline` accepted, so a read trusts the shape and never
   * re-validates: a row written by an older image must not turn into a refusal
   * on the way out. Anything that is not a stored object (a NULL column, a
   * hand-edited scalar) reads as `null` — the legacy pipeline.
   *
   * `builders` is filled on read when a row written before phase 5 has no key,
   * so the summary has one shape whatever the row's age; the column is never
   * rewritten.
   */
  private storedPipeline(row: Connector): ConnectorPipeline | null {
    // Only a codebase row may carry one (`setPipeline` refuses the rest), so a
    // value on any other kind is not configuration and never reaches a client.
    if (row.kind !== 'codebase') return null;
    const value = row.pipeline;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
    const pipeline = value as unknown as ConnectorPipeline;
    return Array.isArray(pipeline.builders) ? pipeline : { ...pipeline, builders: defaultConnectorBuilders() };
  }

  private async toSummary(row: Connector): Promise<ConnectorSummary> {
    const info = connectorKindInfo(row.kind);
    const [linkCount, lastRun, connection, scope] = await Promise.all([
      this.prisma.connectorLink.count({ where: { connectorId: row.id } }),
      this.prisma.connectorRun.findFirst({ where: { connectorId: row.id }, orderBy: { createdAt: 'desc' } }),
      row.connectionId
        ? this.prisma.connection.findUnique({ where: { id: row.connectionId }, select: { credentialRow: { select: { secretHint: true } } } })
        : null,
      // A scope has no name column: its namespace path is its identity, so that
      // is what the connector card shows (#1663). Unscoped connectors read nothing.
      row.scopeId ? this.prisma.connectorScope.findUnique({ where: { id: row.scopeId }, select: { externalId: true } }) : null,
    ]);

    return {
      id: row.id,
      workspaceId: row.workspaceId,
      kind: row.kind as ConnectorKind,
      name: row.name,
      enabled: row.enabled,
      // A row saved before #1138 may still hold a URL login: never hand it out (#1142).
      config: stripUrlLogins((row.config ?? {}) as Record<string, string>),
      hasCredential: row.connectionId !== null,
      credentialHint: connection?.credentialRow?.secretHint ?? null,
      connectionId: row.connectionId,
      canStoreSecrets: this.canStoreSecrets,
      projectId: row.projectId,
      parentId: row.parentId,
      category: row.category as DocumentCategory,
      direction: row.direction as ConnectorDirection,
      conflict: row.conflict as ConnectorConflictPolicy,
      pushOnPublish: row.pushOnPublish,
      syncMode: row.syncMode as ConnectorSyncMode,
      preserveHierarchy: row.preserveHierarchy,
      syncIntervalMinutes: row.syncIntervalMinutes,
      aclMode: row.aclMode as ConnectorAclMode,
      aclSyncedAt: row.aclSyncedAt?.toISOString() ?? null,
      scopeId: row.scopeId,
      scopeName: scope?.externalId ?? null,
      scopePaused: row.scopePaused,
      pipelineSource: repoPipelineSource(row.pipelineSource),
      pipelineInherited: row.pipelineInherited ?? true,
      pipeline: this.storedPipeline(row),
      hasWebhookSecret: row.webhookSecret !== null,
      webhookPath: row.webhookSecret ? `/v1/connectors/${row.id}/webhook` : null,
      capabilities: info?.capabilities ?? { pull: false, push: false, webhook: false, tree: false },
      linkCount,
      lastRun: lastRun ? toRunInfo(lastRun) : null,
      lastSyncedAt: row.lastSyncedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }
}

/**
 * `awaitingReview` is not a column: it is counted from the item rows by the
 * caller that has them, exactly as `MergeRequestsService.statsFor` batches
 * thread counts rather than denormalising them. Callers without the count pass
 * nothing and get 0, which is right for a push run and for a list row.
 */
export function toRunInfo(row: ConnectorRun, awaitingReview = 0): ConnectorRunInfo {
  return {
    id: row.id,
    connectorId: row.connectorId,
    workspaceId: row.workspaceId,
    direction: row.direction as ConnectorRunDirection,
    trigger: row.trigger as ConnectorTrigger,
    status: row.status as ConnectorRunStatus,
    mode: row.mode as ConnectorSyncMode,
    phase: (row.phase as ConnectorRunPhase | null) ?? null,
    stage: row.stage,
    progress: row.progress,
    created: row.created,
    updated: row.updated,
    skipped: row.skipped,
    failed: row.failed,
    conflicts: row.conflicts,
    discovered: row.discovered,
    applied: row.applied,
    reverted: row.reverted,
    awaitingReview,
    warnings: Array.isArray(row.warnings) ? (row.warnings as unknown as ConnectorRunWarning[]) : [],
    error: (row.error as { message: string } | null) ?? null,
    startedAt: row.startedAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export { MAX_WARNINGS };

/** What one writer adds to a run's counters since its last write. */
export interface RunCounts {
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  conflicts: number;
  applied: number;
}

export const NO_COUNTS: Readonly<RunCounts> = { created: 0, updated: 0, skipped: 0, failed: 0, conflicts: 0, applied: 0 };

/**
 * Add to a run's counters and warnings in one statement (#810). A slice, a
 * scoped task and the API write one run at once, so nothing here is an
 * absolute value: counters are incremented and warnings appended in SQL,
 * capped at MAX_WARNINGS. Writing what a writer read earlier lost every count
 * the other writer made in between.
 */
export async function addToRun(
  prisma: Pick<PrismaService, '$executeRaw'>,
  runId: string,
  counts: RunCounts,
  warnings: readonly ConnectorRunWarning[],
): Promise<void> {
  if (warnings.length === 0 && Object.values(counts).every((n) => n === 0)) return;
  const c = counts;
  await prisma.$executeRaw`
    UPDATE connector_runs SET
      created = created + ${c.created}, updated = updated + ${c.updated}, skipped = skipped + ${c.skipped},
      failed = failed + ${c.failed}, conflicts = conflicts + ${c.conflicts}, applied = applied + ${c.applied},
      warnings = COALESCE((
        SELECT jsonb_agg(w ORDER BY n) FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(warnings) = 'array' THEN warnings ELSE '[]'::jsonb END || ${JSON.stringify(warnings)}::jsonb
        ) WITH ORDINALITY AS e(w, n) WHERE n <= ${MAX_WARNINGS}
      ), '[]'::jsonb)
    WHERE id = ${runId}::uuid`;
}

/**
 * Config keys only the server writes (#557): the Figma grant a connector dials
 * with is bound by the OAuth callback, never named in a request — otherwise an
 * admin could point their connector at a grant another workspace connected.
 * Whatever the request says, the stored values stand.
 */
const SERVER_CONFIG_KEYS = [FIGMA_GRANT_CONFIG_KEY, FIGMA_HANDLE_CONFIG_KEY];

/**
 * An installation named in a request's config, the GitHub repo picker's path:
 * the person's own GitHub account must reach it, the question the picker and
 * `viaConnection` ask (GHSA-52pw-fwcw-7mmf). Otherwise an admin could name any
 * installation id and read its repositories. The one the row already holds
 * asks nothing again.
 */
export async function assertInstallationReach(config: Record<string, string>, stored: Prisma.JsonValue, reach?: InstallationReach): Promise<void> {
  const named = config[GITHUB_INSTALLATION_CONFIG_KEY]?.trim();
  if (!named) return;
  if (named === String(((stored ?? {}) as Record<string, unknown>)[GITHUB_INSTALLATION_CONFIG_KEY] ?? '').trim()) return;
  if (!(reach && (await reach(named)))) throw new ForbiddenException(t('error.connection.githubNotVisible'));
}

export function withServerKeys(incoming: Record<string, string>, stored: Prisma.JsonValue): Record<string, string> {
  const kept = (stored ?? {}) as Record<string, unknown>;
  const config = { ...incoming };
  for (const key of SERVER_CONFIG_KEYS) {
    if (typeof kept[key] === 'string') config[key] = kept[key];
    else delete config[key];
  }
  return config;
}
