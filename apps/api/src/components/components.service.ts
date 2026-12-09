import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { ComponentDeclarationView, ComponentDeclarationWarning } from '@knowledge/contracts';
import { parseMarkdown, readComponentFrontmatter } from '../common/frontmatter.js';
import {
  builderNeedsPageText,
  runBuilders,
  type BuilderModule,
  type BuilderPage,
  type BuilderWarning,
} from '../connectors/builders/index.js';
import { resolveConnectorPipeline } from '../connectors/pipeline.js';
import { GraphService } from '../graph/graph.service.js';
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

  constructor(
    private readonly prisma: PrismaService,
    private readonly graph: GraphService,
    private readonly storage: StorageService,
  ) {}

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
   */
  async rebuildConnector(connectorId: string): Promise<{ written: number; warnings: BuilderWarning[] }> {
    const connector = await this.prisma.connector.findUnique({
      where: { id: connectorId },
      select: { id: true, workspaceId: true, projectId: true, config: true, pipeline: true },
    });
    // Deleted between a pull reading it and this rebuild: nothing to scope the
    // delete to, and its rows are gone with it (the FK cascades).
    if (!connector) return { written: 0, warnings: [] };

    const { workspaceId } = connector;
    const builders = resolveConnectorPipeline(connector).builders;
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
    const text = builders.some((selection) => builderNeedsPageText(selection.id))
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
      builders,
      pages,
      imports,
      modules,
      files,
    });
    const warnings: BuilderWarning[] = runs.flatMap((run) =>
      run.warnings.map((error) => ({ builder: run.builder, error })),
    );
    for (const warning of warnings) {
      this.logger.warn(`code builder ${warning.builder} skipped for connector ${connector.id}: ${warning.error}`);
    }
    // Written even when every builder was skipped: an emptied selection (or an
    // all-invalid set) must clear the edges this connector used to assert.
    const written = await this.graph.replaceCodeFacts({
      workspaceId,
      connectorId: connector.id,
      edges: runs.flatMap((run) => run.edges),
    });
    return { written, warnings };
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

  /** The workspace's codebase connectors that name a repository, oldest first. */
  async codeConnectors(workspaceId: string): Promise<CodeConnectorRef[]> {
    const rows = await this.prisma.connector.findMany({
      where: { workspaceId, kind: 'codebase' },
      select: { id: true, config: true, projectId: true },
      orderBy: { createdAt: 'asc' },
    });
    return rows.flatMap((r) => {
      const repoUrl = (r.config as Record<string, unknown> | null)?.repoUrl;
      return typeof repoUrl === 'string' && repoUrl.trim() ? [{ id: r.id, repoUrl, projectId: r.projectId }] : [];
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
