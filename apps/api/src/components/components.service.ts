import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma } from '@prisma/client';
import {
  PIPELINE_CONFIG_PATH,
  applyRepoPipeline,
  isConnectorPluginId,
  type ComponentDeclarationView,
  type ComponentDeclarationWarning,
  type ConnectorBuilderSelection,
} from '@knowledge/contracts';
import { parseMarkdown, readComponentFrontmatter } from '../common/frontmatter.js';
import type { Env } from '../config/env.js';
import type { ConnectorContext } from '../connectors/adapters/connector.types.js';
import {
  downloadRepoArchive,
  downloadRepoArchiveAtCommit,
  repoHost,
  type RepoArchive,
} from '../connectors/adapters/repo-archive.js';
import {
  builderNeedsPageText,
  runBuilders,
  type BuilderModule,
  type BuilderPage,
  type BuilderWarning,
} from '../connectors/builders/index.js';
import {
  runPluginBuilders,
  type PluginBuilderOutcome,
  type PluginDeclaringPage,
} from '../connectors/builders/plugin-builders.js';
import type { PluginSlotResolver } from '../connectors/plugin-resolution.js';
import {
  CONNECTOR_PLUGIN_LATEST_RESOLVER,
  CONNECTOR_PLUGIN_RESOLVER,
  type ConnectorPluginLatestResolver,
  type ConnectorPluginResolver,
} from '../connectors/plugin-resolver.module.js';
import {
  pipelineSteeringWarnings,
  readPipelineSteering,
  repoPipelineSource,
  resolveBareSelections,
  type BarePluginResolver,
} from '../connectors/adapters/pipeline-steering.js';
import { resolveConnectorPipeline } from '../connectors/pipeline.js';
import type { CodeEdge } from '../graph/code-edge.js';
import { GraphService } from '../graph/graph.service.js';
import { canSeeProject, type AccessScope } from '../permissions/access-scope.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';
import { componentKeyFor, missingPaths, resolveDeclaration, type CodeConnectorRef } from './component-match.js';

/**
 * Page bodies read at once when a selection needs text: enough to keep a
 * rebuild off the object store's latency, few enough that a workspace of
 * thousands of pages does not open thousands of sockets.
 */
const PAGE_TEXT_CONCURRENCY = 8;

/**
 * Characters of a page body a mention builder sees. A mention is a token in the
 * opening prose; past this a page is a document, and parsing it costs more than
 * the edge it could add.
 */
const MAX_PAGE_TEXT = 64_000;

/**
 * A declaration row as the resolution pass reads it: the fields it re-resolves,
 * plus the page's project from the joined document (the row has none of its
 * own).
 */
type DeclarationRow = Prisma.ComponentDeclarationGetPayload<{ include: { document: { select: { projectId: true } } } }>;

/**
 * The connector row the plugin path reads (#1721): enough to build the minimal
 * context the no-ctx archive download runs with, and to name the workspace the
 * approval check is scoped to.
 */
type PluginConnectorRow = {
  id: string;
  workspaceId: string;
  config: Prisma.JsonValue;
  pipeline: Prisma.JsonValue;
  /** The connector's `pipeline_source` column (#1736): who may pick plugin ids. */
  pipelineSource?: string;
  kind: string;
  locale: string;
};

/**
 * Component pages (#236, phase 2; per-binding edges #1703): what a page
 * declares it documents, and the `code` edges derived from it.
 *
 * Two writers, one table. Ingestion records a page's declaration when its
 * default-branch head indexes; a codebase pull re-resolves the declarations it
 * affects and rebuilds the pulled connector's edges from the fresh import
 * index. Both run in the worker, which is fine here: nothing is published and
 * nothing is attributed to a person.
 *
 * Every edge belongs to the binding that asserted it: `rebuildConnector` runs
 * one connector's builders and replaces exactly that connector's edges, so two
 * bindings over the same repository no longer overwrite each other.
 */
@Injectable()
export class ComponentsService {
  private readonly logger = new Logger(ComponentsService.name);

  /**
   * CONNECTOR_PLUGIN_SCRIPTS, read once (#1721, D12): off means no plugin
   * builder executes, and the approval check is never asked.
   */
  private readonly pluginScriptsEnabled: boolean;

  /** CONNECTOR_PLUGIN_TIMEOUT_MS, read once; passed to the sandbox, clamped inside it. */
  private readonly pluginTimeoutMs: number;

  /**
   * The no-ctx archive cache (#1721, D6): the archive at each connector's
   * indexed head, so a rebuild between pulls reuses it instead of downloading
   * again. Bounded and FIFO; it holds immutable archive bytes, never
   * credentials. The ctx-threaded path never touches it — the run's WeakMap in
   * repo-archive.ts handles reuse there.
   */
  private readonly pluginArchives = new Map<string, { headSha: string | null; archive: RepoArchive }>();

  /**
   * `config` and `pluginResolver` are optional so the hand-built harnesses
   * (three positional args) keep working, and so a process that boots no
   * ConnectorsCoreModule — the rebuild-all script — reads plugin builders as
   * not-approved instead of failing to construct.
   */
  constructor(
    private readonly prisma: PrismaService,
    private readonly graph: GraphService,
    private readonly storage: StorageService,
    @Optional() private readonly config?: ConfigService<Env, true>,
    @Optional() @Inject(CONNECTOR_PLUGIN_RESOLVER) private readonly pluginResolver?: ConnectorPluginResolver,
    // The newest-approved lookup a bare plugin builder id resolves through (#1735).
    @Optional() @Inject(CONNECTOR_PLUGIN_LATEST_RESOLVER)
    private readonly latestPluginResolver?: ConnectorPluginLatestResolver,
  ) {
    this.pluginScriptsEnabled = this.config?.get('CONNECTOR_PLUGIN_SCRIPTS', { infer: true }) ?? false;
    this.pluginTimeoutMs = this.config?.get('CONNECTOR_PLUGIN_TIMEOUT_MS', { infer: true }) ?? 5_000;
  }

  /**
   * Record the declaration of a page's default-branch head, or drop it when the
   * head no longer has one.
   *
   * Returns the connectors whose edge sets this can have changed — the previous
   * and the next resolved connector, deduped, nulls dropped — so the caller
   * rebuilds exactly those. The previous id is only knowable here, before the
   * upsert overwrites it; omitting it would leave the old binding's edge for
   * this page in the graph until its own next pull.
   *
   * A page with no declaration at all never resolved, so it affects nothing and
   * the list is empty.
   */
  async record(input: {
    workspaceId: string;
    documentId: string;
    revisionId: string;
    title: string;
    /** The page's project — what makes its own project's connector win (#1703). */
    projectId: string;
    frontmatter: Record<string, unknown>;
  }): Promise<{ changed: boolean; connectorIds: string[] }> {
    const block = readComponentFrontmatter(input.frontmatter);
    const before = await this.prisma.componentDeclaration.findUnique({ where: { documentId: input.documentId } });
    if (!block) {
      if (!before) return { changed: false, connectorIds: [] };
      await this.prisma.componentDeclaration.deleteMany({ where: { documentId: input.documentId } });
      return { changed: true, connectorIds: affectedConnectors(before.connectorId, null) };
    }
    const component = componentKeyFor(block, input.frontmatter, input.title);
    const { connectorId, warning } = resolveDeclaration(block, await this.codeConnectors(input.workspaceId), input.projectId);
    const data = {
      workspaceId: input.workspaceId,
      revisionId: input.revisionId,
      componentKey: component.key,
      componentName: component.name,
      repository: block.repository,
      connectorId,
      paths: block.paths,
      symbols: block.symbols,
      warning,
    };
    await this.prisma.componentDeclaration.upsert({
      where: { documentId: input.documentId },
      create: { documentId: input.documentId, ...data },
      update: data,
    });
    const changed =
      !before ||
      before.componentKey !== data.componentKey ||
      before.componentName !== data.componentName ||
      before.connectorId !== data.connectorId ||
      before.paths.join('\n') !== data.paths.join('\n') ||
      before.symbols.join('\n') !== data.symbols.join('\n');
    return { changed, connectorIds: changed ? affectedConnectors(before?.connectorId ?? null, connectorId) : [] };
  }

  /**
   * Rebuild every code connector's edges in a workspace.
   *
   * Called after a declaration changes and — once, after a deploy — to sweep the
   * pre-5.2 rows no binding owns: those were written before `connectorId` existed
   * and no pull would ever replace them, because every pull now deletes only its
   * own connector's rows. The sweep runs before the loop, so a connector whose
   * generated set is unchanged does not resurrect a null-provenance duplicate.
   */
  async rebuild(workspaceId: string): Promise<number> {
    await this.graph.replaceCodeFacts({ workspaceId, connectorId: null, edges: [] });
    const connectors = await this.codeConnectors(workspaceId);
    // No binding left to rebuild, but a declaration still has to forget the
    // connector that just went: the FK nulls its id and this is what replaces
    // the stale "resolved" warning. Nothing else re-resolves a workspace with
    // no connectors.
    if (connectors.length === 0) {
      await this.resolveDeclarations(workspaceId);
      return 0;
    }
    let written = 0;
    for (const connector of connectors) {
      written += (await this.rebuildConnector(connector.id)).written;
    }
    this.logger.log(`code edges rebuilt for workspace ${workspaceId}: ${written}`);
    return written;
  }

  /**
   * Re-resolve the workspace's declarations and replace one connector's `code`
   * edges (#1703). Returns how many edges were written and the builders that
   * were skipped, in the shape the run's warning key takes.
   *
   * The resolution pass is not limited to this connector: a pull moves the
   * head, so every declaration's `missingPaths` can change, and a connector
   * added or deleted since the last pass moves a declaration between bindings.
   * Only edges are scoped — the rows this connector ends up owning are what its
   * builders run over, so a declaration that moved away is no longer in its set
   * and its stale edge goes with the scoped delete.
   *
   * Page text is loaded only when the resolved selection contains a builder
   * that says it reads it (#1708): the mention builders do, and a
   * component-usage-only pipeline — every connector before phase 5 — still
   * makes zero storage reads.
   *
   * A selection that names a plugin builder (#1721) runs beside the built-ins
   * in the same pass and its edges join the same single write. The pull threads
   * the run's `ctx` so the sandbox reads the archive the pull already
   * downloaded; the other callers pass none, and the plugin path then downloads
   * at the connector's indexed head — behind a bounded cache, and only when a
   * plugin builder is actually selected.
   */
  async rebuildConnector(
    connectorId: string,
    opts: { ctx?: ConnectorContext } = {},
  ): Promise<{ written: number; warnings: BuilderWarning[] }> {
    const connector = await this.prisma.connector.findUnique({
      where: { id: connectorId },
      select: { id: true, workspaceId: true, projectId: true, config: true, pipeline: true, pipelineSource: true, kind: true, locale: true },
    });
    // Deleted between a pull reading it and this rebuild: nothing to scope the
    // delete to, and its rows are gone with it (the FK cascades).
    if (!connector) return { written: 0, warnings: [] };

    const { workspaceId } = connector;
    // Plugin ids are partitioned out before the built-in dispatch (#1721, D3):
    // `runBuilders` looks ids up in BUILDER_IMPLEMENTATIONS and warns on unknown
    // ones, so a plugin id must never reach that map. Built-in and unknown
    // non-plugin ids go to `runBuilders` unchanged.
    const warnings: BuilderWarning[] = [];
    // #1735: the repository's `.knowledge/pipeline.yml` narrows the builders
    // too — the same effective selection a pull runs, so a rebuild between
    // pulls cannot re-assert a builder the file disabled.
    const selection = await this.effectiveBuilders(connector, resolveConnectorPipeline(connector).builders, opts.ctx, warnings);
    const builtinSelections = selection.filter((b) => !isConnectorPluginId(b.id));
    const pluginSelections = selection.filter((b) => isConnectorPluginId(b.id));
    const rows = await this.resolveDeclarations(workspaceId);

    const [imports, links, files] = await Promise.all([
      this.prisma.codeImport.findMany({
        where: { connectorId: connector.id },
        select: { importerPath: true, importedPath: true, names: true },
      }),
      this.prisma.connectorLink.findMany({
        where: { connectorId: connector.id, externalId: { startsWith: 'module:' } },
        select: { externalId: true, documentId: true },
      }),
      // Every file at the indexed head, with the names it exports: what a
      // mention can point at. A connector never pulled lists none.
      this.prisma.codeFile.findMany({
        where: { connectorId: connector.id },
        select: { path: true, exports: true },
      }),
    ]);

    // An archived or deleted page neither declares nor documents anything the
    // graph should show. A module page may document a usage site the
    // declarations do not cover, so both sets are candidates.
    const candidates = new Set([...rows.filter((r) => r.connectorId === connector.id).map((r) => r.documentId), ...links.map((l) => l.documentId)]);
    const titles = new Map(
      (
        await this.prisma.document.findMany({
          where: { workspaceId, archivedAt: null, id: { in: [...candidates] } },
          select: { id: true, title: true },
        })
      ).map((d) => [d.id, d.title]),
    );

    const declaring = rows.filter((row) => row.connectorId === connector.id && titles.has(row.documentId));
    const text = builtinSelections.some((builder) => builderNeedsPageText(builder.id))
      ? await this.pageText(declaring.map((row) => [row.documentId, row.revisionId] as const))
      : new Map<string, string>();
    const pages: BuilderPage[] = declaring.map((row) => ({
      documentId: row.documentId,
      title: titles.get(row.documentId)!,
      componentKey: row.componentKey,
      componentName: row.componentName,
      paths: row.paths,
      symbols: row.symbols,
      markdown: text.get(row.documentId) ?? '',
    }));
    const modules: BuilderModule[] = links
      .filter((link) => titles.has(link.documentId))
      .map((link) => ({
        dir: link.externalId.slice('module:'.length),
        documentId: link.documentId,
        title: titles.get(link.documentId)!,
      }));

    const runs = runBuilders({
      workspaceId,
      connector: { id: connector.id, projectId: connector.projectId },
      builders: builtinSelections,
      pages,
      imports,
      modules,
      files,
    });
    warnings.push(...runs.flatMap((run) => run.warnings.map((error) => ({ builder: run.builder, error }))));

    // The plugin builders (#1721): run after the built-ins, their edges
    // concatenated behind the built-ins' (the writer does not care about order;
    // the choice is named in the PR). Lazy — a selection that names no plugin
    // builder never downloads an archive.
    let pluginEdges: CodeEdge[] = [];
    if (pluginSelections.length > 0) {
      const declaringPages: PluginDeclaringPage[] = declaring.map((row) => ({
        documentId: row.documentId,
        title: titles.get(row.documentId)!,
        paths: row.paths,
      }));
      const pluginRun = await this.runConnectorPluginBuilders(connector, pluginSelections, opts.ctx, declaringPages);
      pluginEdges = pluginRun.edges;
      warnings.push(...pluginRun.warnings);
    }

    for (const warning of warnings) {
      this.logger.warn(`code builder ${warning.builder} skipped for connector ${connector.id}: ${warning.error}`);
    }
    // Written even when every builder was skipped: an emptied selection (or an
    // all-invalid set) must clear the edges this connector used to assert.
    const written = await this.graph.replaceCodeFacts({
      workspaceId,
      connectorId: connector.id,
      edges: [...runs.flatMap((run) => run.edges), ...pluginEdges],
    });
    return { written, warnings };
  }

  /**
   * The builders a rebuild runs (#1735): the connector's stored selection
   * narrowed by `.knowledge/pipeline.yml`, exactly as the parser host narrows
   * the parsers. The archive comes from the pull's context when one is threaded,
   * else the bounded cache at the connector's indexed head.
   *
   * An archive that cannot be read (the no-ctx path carries no credential, so a
   * private repository fails here) leaves the stored selection in place and is
   * logged: the next credentialed pull reads the file, and a rebuild that
   * cannot see it must still write the edges the stored selection names.
   */
  private async effectiveBuilders(
    connector: PluginConnectorRow,
    base: ConnectorBuilderSelection[],
    ctx: ConnectorContext | undefined,
    warnings: BuilderWarning[],
  ): Promise<ConnectorBuilderSelection[]> {
    let archive: RepoArchive;
    try {
      archive = ctx ? await downloadRepoArchive(ctx) : await this.pluginArchive(connector);
    } catch (err) {
      this.logger.warn(`cannot read ${PIPELINE_CONFIG_PATH} for connector ${connector.id}: ${(err as Error).message}`);
      return base;
    }

    const steering = readPipelineSteering(archive.files);
    // The parsers slot is stripped: this pass narrows the builders only.
    const file = steering.file ? { builders: steering.file.builders } : null;
    const application = applyRepoPipeline({ parsers: [], builders: base }, file, {
      pipelineSource: repoPipelineSource(connector.pipelineSource),
    });
    // A pull threads the context, and the parser host already reported this
    // file's refusals and its bare-plugin refusals for the same run: saying it
    // again here would put every warning in the run row twice.
    const report = ctx === undefined;
    const locale = connector.locale as ConnectorContext['locale'];
    if (report) {
      for (const message of pipelineSteeringWarnings(locale, steering, application, [])) {
        warnings.push({ builder: PIPELINE_CONFIG_PATH, error: message });
      }
    }

    const latest = this.barePluginResolver(connector.workspaceId, ctx);
    const resolved = await resolveBareSelections(locale, application.builders, latest);
    if (report) {
      for (const message of resolved.warnings) warnings.push({ builder: PIPELINE_CONFIG_PATH, error: message });
    }
    return resolved.selections;
  }

  /** The newest-approved lookup for a bare builder plugin id: the run's context first, else the registry token. */
  private barePluginResolver(workspaceId: string, ctx: ConnectorContext | undefined): BarePluginResolver | undefined {
    if (ctx?.resolveLatestPlugin) {
      const latest = ctx.resolveLatestPlugin;
      return async (id) => (await latest(id))?.version ?? null;
    }
    const resolver = this.latestPluginResolver;
    return resolver ? async (id) => (await resolver(workspaceId, id))?.version ?? null : undefined;
  }

  /**
   * The plugin-builder pass for one connector (#1721): gather the archive the
   * sandbox reads, the link set and declaring pages a source resolves against,
   * and run the selections through the shared plugin host.
   *
   * The archive comes from the run's ctx when one is threaded — the pull's
   * download, reused through the WeakMap in repo-archive.ts — else from the
   * connector's indexed head behind the bounded cache (D5–D7). Both are lazy:
   * the caller only reaches this method when a selection names a plugin.
   */
  private async runConnectorPluginBuilders(
    connector: PluginConnectorRow,
    pluginSelections: readonly ConnectorBuilderSelection[],
    ctx: ConnectorContext | undefined,
    declaringPages: readonly PluginDeclaringPage[],
  ): Promise<PluginBuilderOutcome> {
    let archive: RepoArchive;
    let repo: string;
    if (ctx) {
      // The pull's archive, reused for free: the download is a WeakMap keyed by
      // ctx.config, and this is the same ctx object the pull ran with.
      archive = await downloadRepoArchive(ctx);
      repo = repoHost(ctx).repo;
    } else {
      archive = await this.pluginArchive(connector);
      repo = repoHost(this.pluginContext(connector)).repo;
    }

    // The connector's full link set (D8a): a second, unfiltered query. The
    // `module:`-filtered one in rebuildConnector stays untouched — widening it
    // would pollute the modules array and the candidates set.
    const linkRows = await this.prisma.connectorLink.findMany({
      where: { connectorId: connector.id },
      select: { externalId: true, documentId: true },
    });
    const links = new Map(linkRows.map((l) => [l.externalId, l.documentId]));

    // The approval check (D4): the ctx's resolver when one is threaded, else the
    // injected token wrapped workspace-scoped. Absence folds into a resolver
    // that answers null, so an unapproved plugin reads as not-approved rather
    // than crashing the rebuild.
    const pluginResolver = this.pluginResolver;
    let resolve: PluginSlotResolver;
    if (ctx) {
      resolve = ctx.resolvePlugin ?? (async () => null);
    } else if (pluginResolver) {
      resolve = (id, version) => pluginResolver(connector.workspaceId, id, version);
    } else {
      resolve = async () => null;
    }

    return runPluginBuilders({
      workspaceId: connector.workspaceId,
      connectorId: connector.id,
      pluginSelections,
      resolve,
      gateEnabled: this.pluginScriptsEnabled,
      timeoutMs: this.pluginTimeoutMs,
      archive,
      repo,
      links,
      declaring: declaringPages,
      pageTitle: (documentId) => this.pageTitle(connector.workspaceId, documentId),
    });
  }

  /**
   * The no-ctx archive path (D5–D7): the archive at the connector's indexed
   * head, behind a bounded cache. A second rebuild between pulls is a cache hit
   * and makes no download call; moving the head (after a pull) is a miss.
   *
   * The cache check lives here, ahead of `downloadPluginArchive`, so a cache hit
   * never reaches the (overridable) download seam — the spec's download count
   * then proves the cache.
   */
  private async pluginArchive(connector: PluginConnectorRow): Promise<RepoArchive> {
    const head = await this.prisma.codeImport.findFirst({
      where: { connectorId: connector.id },
      select: { headSha: true },
    });
    const headSha = head?.headSha ?? null;
    const cached = this.pluginArchives.get(connector.id);
    if (cached && cached.headSha === headSha) return cached.archive;
    const archive = await this.downloadPluginArchive(connector, headSha);
    this.storePluginArchive(connector.id, headSha, archive);
    return archive;
  }

  /** The no-ctx cache's cap (#1721, D6): four archives, oldest out first. */
  private static readonly PLUGIN_ARCHIVE_CACHE_CAP = 4;

  /**
   * Store an archive in the bounded cache, evicting the oldest entry (FIFO)
   * past the cap. Re-setting a connector moves it to the back of the order.
   */
  private storePluginArchive(connectorId: string, headSha: string | null, archive: RepoArchive): void {
    this.pluginArchives.delete(connectorId);
    if (this.pluginArchives.size >= ComponentsService.PLUGIN_ARCHIVE_CACHE_CAP) {
      const oldest = this.pluginArchives.keys().next().value;
      if (oldest !== undefined) this.pluginArchives.delete(oldest);
    }
    this.pluginArchives.set(connectorId, { headSha, archive });
  }

  /**
   * The download seam (D7): build the minimal context and fetch the archive at
   * the indexed head — or the default branch when the connector was never
   * pulled. The spec subclasses ComponentsService and overrides this with a
   * counting fake, so the cache check must stay in `pluginArchive`, ahead of it.
   *
   * The minimal context carries no credential: ComponentsService cannot decrypt
   * secrets (that is ConnectorsService's job, and duplicating it is out), so a
   * private repo on this path fails visibly with a builderFailed warning until
   * the next credentialed pull.
   */
  protected async downloadPluginArchive(
    connector: PluginConnectorRow,
    headSha: string | null,
  ): Promise<RepoArchive> {
    const ctx = this.pluginContext(connector);
    return headSha === null ? downloadRepoArchive(ctx) : downloadRepoArchiveAtCommit(ctx, headSha);
  }

  /**
   * The minimal context the no-ctx archive path downloads with (#1721, D5).
   *
   * It mirrors `ConnectorsService.bareContext`'s computation of `allowPrivate`
   * and `archiveMaxBytes`, but carries no credential and no resolver: this
   * service cannot decrypt secrets, and the download is the only thing the
   * context is for. Built lazily, only when a plugin builder is selected.
   */
  private pluginContext(connector: PluginConnectorRow): ConnectorContext {
    return {
      connectorId: connector.id,
      workspaceId: connector.workspaceId,
      config: (connector.config ?? {}) as Record<string, unknown>,
      pipeline: resolveConnectorPipeline(connector),
      credential: null,
      onStage: async () => undefined,
      debug: () => undefined,
      allowPrivate:
        connector.kind === 'web'
          ? (this.config?.get('WEB_SOURCE_ALLOW_PRIVATE', { infer: true }) ?? false)
          : (this.config?.get('CONNECTOR_ALLOW_PRIVATE_URLS', { infer: true }) ?? false),
      archiveMaxBytes: this.config?.get('ARCHIVE_MAX_INFLATED_BYTES', { infer: true }),
      userId: null,
      locale: connector.locale as ConnectorContext['locale'],
    };
  }

  /**
   * A lazily resolved link page's title, or null when the page is archived or
   * gone (#1721, D8). The titles map cannot serve this: a link's page is not
   * necessarily a declaring page or a `module:` link.
   */
  private async pageTitle(workspaceId: string, documentId: string): Promise<string | null> {
    const doc = await this.prisma.document.findFirst({
      where: { workspaceId, archivedAt: null, id: documentId },
      select: { title: true },
    });
    return doc?.title ?? null;
  }

  /** The page's declaration as resolved, or null when its head declares none. */
  async view(documentId: string): Promise<ComponentDeclarationView | null> {
    const row = await this.prisma.componentDeclaration.findUnique({
      where: { documentId },
      include: { connector: { select: { id: true, name: true } } },
    });
    if (!row) return null;
    return {
      documentId: row.documentId,
      componentKey: row.componentKey,
      repository: row.repository,
      connector: row.connector,
      paths: row.paths,
      symbols: row.symbols,
      missingPaths: row.missingPaths,
      // A connector deleted since the last resolve leaves a null id behind the
      // FK; until the next pull re-resolves, that is "no connector" too.
      warning: (row.warning as ComponentDeclarationWarning | null) ?? (row.connectorId ? null : 'unknown-repository'),
      revisionId: row.revisionId,
    };
  }

  /**
   * The head body of each page a mention builder will read, keyed by document
   * (#1708).
   *
   * The declaration's `revisionId` already names the head, so the body is read
   * where it lives instead of being copied onto the declaration — a copy would
   * be stale for every page indexed before this session, and there is no
   * backfill to forget. A missing or non-indexed revision answers no text, and
   * a storage failure is one warning per rebuild, never a failed rebuild: edges
   * are derived, and the next rebuild retries.
   */
  private async pageText(revisions: ReadonlyArray<readonly [string, string]>): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (revisions.length === 0) return out;
    const rows = await this.prisma.documentRevision.findMany({
      where: { id: { in: [...new Set(revisions.map(([, revisionId]) => revisionId))] } },
      select: { id: true, s3Key: true, s3VersionId: true, status: true },
    });
    const heads = new Map(rows.map((row) => [row.id, row]));
    let unread = 0;
    for (let i = 0; i < revisions.length; i += PAGE_TEXT_CONCURRENCY) {
      await Promise.all(
        revisions.slice(i, i + PAGE_TEXT_CONCURRENCY).map(async ([documentId, revisionId]) => {
          const head = heads.get(revisionId);
          if (!head || head.status !== 'indexed') return;
          try {
            const body = await this.storage.getObjectText(head.s3Key, head.s3VersionId);
            out.set(documentId, parseMarkdown(body.slice(0, MAX_PAGE_TEXT)).body);
          } catch {
            unread += 1;
          }
        }),
      );
    }
    if (unread > 0) {
      this.logger.warn(`page text unreadable for ${unread} page(s); mention edges were derived from what was read`);
    }
    return out;
  }

  /** Every file at the connector's indexed head, or null when it was never indexed with its file list. */
  private async headFiles(connectorId: string): Promise<Set<string> | null> {
    const rows = await this.prisma.codeFile.findMany({ where: { connectorId }, select: { path: true } });
    return rows.length > 0 ? new Set(rows.map((r) => r.path)) : null;
  }

  /**
   * Re-resolve every declaration in the workspace against the current
   * connectors and the indexed heads, persist what moved, and return the rows
   * as they now stand.
   *
   * The page's own project is passed in so one repository linked into several
   * projects resolves to the binding the page's project owns (#1703); it comes
   * from the joined document, not from the declaration row, which carries no
   * project of its own.
   */
  private async resolveDeclarations(workspaceId: string): Promise<DeclarationRow[]> {
    const connectors = await this.codeConnectors(workspaceId);
    const rows = await this.prisma.componentDeclaration.findMany({
      where: { workspaceId },
      include: { document: { select: { projectId: true } } },
    });

    const resolved = rows.map((row) => resolveDeclaration(row, connectors, row.document.projectId));
    const used = connectors.filter((c) => resolved.some((r) => r.connectorId === c.id));
    const headFiles = new Map(await Promise.all(used.map(async (c) => [c.id, await this.headFiles(c.id)] as const)));

    for (const [i, row] of rows.entries()) {
      const next = {
        ...resolved[i],
        missingPaths: resolved[i].connectorId ? missingPaths(row.paths, headFiles.get(resolved[i].connectorId!) ?? null) : [],
      };
      if (
        next.connectorId === row.connectorId &&
        next.warning === row.warning &&
        next.missingPaths.join('\n') === row.missingPaths.join('\n')
      ) {
        continue;
      }
      await this.prisma.componentDeclaration.update({ where: { documentId: row.documentId }, data: next });
      Object.assign(row, next);
    }
    return rows;
  }

  /** Background resolution sees all bindings. Path lookups see the same projects as the connector list. */
  async codeConnectors(workspaceId: string, scope?: AccessScope): Promise<CodeConnectorRef[]> {
    const rows = await this.prisma.connector.findMany({
      where: { workspaceId, kind: 'codebase' },
      select: { id: true, config: true, projectId: true, project: scope && { select: { id: true, restricted: true } } },
      orderBy: { createdAt: 'asc' },
    });
    return rows.flatMap((r) => {
      if (scope && !canSeeProject(scope, r.project)) return [];
      const { repoUrl, branch } = (r.config as Record<string, unknown> | null) ?? {};
      if (typeof repoUrl !== 'string' || !repoUrl.trim()) return [];
      return [{ id: r.id, repoUrl, projectId: r.projectId, ...(typeof branch === 'string' && { branch }) }];
    });
  }
}

/**
 * The bindings whose edge sets a declaration change can move: the one it left
 * and the one it joined, deduped, nulls dropped. The old id is only knowable
 * before the upsert, which is why `record` answers this rather than the caller
 * re-deriving it.
 */
function affectedConnectors(previous: string | null, next: string | null): string[] {
  const ids: string[] = [];
  if (previous) ids.push(previous);
  if (next && next !== previous) ids.push(next);
  return ids;
}
