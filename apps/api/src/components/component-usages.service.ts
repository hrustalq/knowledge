import { Injectable, NotFoundException } from '@nestjs/common';
import type { CodeLink, CodeSubmodule, CodeUsagePage, CodeUsageSource, CodeUsagesResponse, ComponentDeclarationWarning } from '@knowledge/contracts';
import { blankToNull } from '@knowledge/utils/blank-to-null';
import { LISTED_PAGE } from '../common/listed-page.js';
import { t } from '../i18n/t.js';
import { inside, codeLinksFor } from './code-links.js';
import { mergeUsages, targetStatus, type UsagePart } from './merge-usages.js';
import { canSeeProject, visibilityWhere, type AccessScope } from '../permissions/access-scope.js';
import { PermissionService } from '../permissions/permission.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  DEFAULT_USAGE_LIMIT,
  coversFile,
  declaredChanges,
  documentingPages,
  importedPathPrefilter,
  overlayImports,
  repositoryMatches,
  usageSites,
  type ChangedFile,
  type ImportRow,
} from './component-match.js';
import { ComponentsService } from './components.service.js';

/** What a pull request's head imports, laid over the index (`PullRequestService.headImports`). */
export interface ImportOverlay {
  rows: ImportRow[];
  replaced: string[];
  baseFiles: ReadonlySet<string>;
}

/** What a change touches through component declarations (#236, phase 4). */
export interface ChangeImpact {
  /** Component pages declaring a changed file, with the changed files they declare and their paths. */
  declared: Array<{ documentId: string; title: string; files: string[]; paths: string[] }>;
  /** Pages documenting a file that uses changed declared code, most usage files first. */
  affected: Array<{ documentId: string; title: string; sites: string[]; uses: string[] }>;
  /** Declared or affected pages the scope may not open — counted, never titled. */
  hiddenPages: number;
  /** Usage files no page documents, sorted. */
  undocumented: string[];
  /** The overlay the answer was computed with; null when it could not be read. */
  overlay: ImportOverlay | null;
}

interface Ask {
  connectorId: string | null;
  warning: ComponentDeclarationWarning | null;
  paths: string[];
  symbols: string[];
  /** The component page asking, never listed as documenting its own usages. */
  selfId: string | null;
  limit: number;
  expectedHeadSha?: string;
}

/**
 * Where a component's code is used (#236, phase 3), computed on every read
 * from the connector's import index — never written into a page.
 *
 * Paths are code, and the caller has already been let into the component page
 * (or the workspace), so every usage path is listed. Pages are not: each one
 * is checked against the caller's scope, and a page they may not open is a
 * count, never a title.
 */
@Injectable()
export class ComponentUsagesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly components: ComponentsService,
    private readonly permissions: PermissionService,
  ) {}

  /** The usages of the component a page declares. `symbols`, when given, replaces the declared ones. */
  async forDocument(
    scope: AccessScope,
    documentId: string,
    opts: { symbols?: string[]; limit?: number; expectedHeadSha?: string } = {},
  ): Promise<CodeUsagesResponse> {
    const view = await this.components.view(documentId);
    if (!view) throw new NotFoundException(t('error.component.notDeclared', { id: documentId }));
    return this.lookup(scope, {
      repository: view.repository, paths: view.paths, contextDocumentId: documentId,
      symbols: opts.symbols?.length ? opts.symbols : view.symbols,
      selfId: documentId, expectedHeadSha: opts.expectedHeadSha, limit: opts.limit ?? DEFAULT_USAGE_LIMIT,
    });
  }

  links(scope: AccessScope) {
    return codeLinksFor(this.prisma, scope);
  }

  async forPath(
    scope: AccessScope,
    input: { path: string; expectedHeadSha?: string; connectorId?: string; repository?: string | null; symbols?: string[]; limit?: number;
      projectId?: string; contextDocumentId?: string },
  ): Promise<CodeUsagesResponse> {
    const paths = [input.path.trim().replace(/^\.?\//, '')].filter(Boolean);
    return this.lookup(scope, {
      ...input, paths, symbols: input.symbols ?? [], selfId: null, limit: input.limit ?? DEFAULT_USAGE_LIMIT,
    });
  }

  private async lookup(scope: AccessScope, input: Omit<Ask, 'connectorId' | 'warning'> & {
    connectorId?: string; repository?: string | null; projectId?: string; contextDocumentId?: string;
  }): Promise<CodeUsagesResponse> {
    let projectId = input.projectId;
    const { contextDocumentId, connectorId, paths, limit } = input;
    const workspaceId = scope.workspaceId;
    if (contextDocumentId) {
      const doc = await this.prisma.document.findFirst({
        where: { id: contextDocumentId, workspaceId, projectId, archivedAt: null, ...visibilityWhere(scope) },
        select: { projectId: true },
      });
      if (!doc) throw new NotFoundException();
      projectId = doc.projectId;
    } else if (projectId) {
      const project = await this.prisma.project.findFirst({ where: { id: projectId, workspaceId }, select: { id: true, restricted: true } });
      if (!project || !canSeeProject(scope, project)) throw new NotFoundException();
    }
    const repository = blankToNull(input.repository);
    const [connectors, links] = await Promise.all([this.components.codeConnectors(workspaceId, scope), this.links(scope)]);
    const candidates = connectors.filter(c => (!connectorId || c.id === connectorId) && (!projectId || projectId === c.projectId));
    const legacy = candidates.filter(c => repositoryMatches(c.repoUrl, repository));
    const scoped = links.filter(l =>
      (!l.projectId || l.projectId === projectId) && (!l.documentId || l.documentId === contextDocumentId) &&
      (!connectorId || l.id === connectorId || l.repositoryId === connectorId));
    const groups = new Map<string, CodeLink[]>();
    for (const link of scoped) {
      if (!repositoryMatches(link.repoUrl, repository)) continue;
      if (!paths.some(p => /[*?]/.test(p) || inside(link.folder, p) || inside(p.replace(/\/+$/, ''), link.folder))) continue;
      groups.set(link.repositoryId, []);
    }
    // A second visible folder may contain the importer even if it cannot contain the target.
    for (const link of scoped) groups.get(link.repositoryId)?.push(link);
    const ask: Ask = { ...input, connectorId: null, warning: null };
    if (!paths.length || (!legacy.length && !groups.size)) {
      ask.warning = 'no-connector';
      if (repository && (candidates.length || scoped.length)) ask.warning = 'unknown-repository';
      if (!paths.length) ask.warning = 'no-paths';
      return this.empty(ask);
    }
    const parts: UsagePart[] = [];
    // Bound concurrent queries even when a workspace has a large number of bindings.
    if (groups.size + legacy.length > 1) ask.limit = Number.MAX_SAFE_INTEGER;
    for (const { id, repoUrl, branch } of legacy) {
      const result = await this.answer(scope, { ...ask, connectorId: id });
      const status = result.indexStatus === 'indexed' ? 'indexed' : 'unavailable';
      const source = result.sources?.[0] ?? { id, repoUrl, branch: branch ?? '', headSha: result.headSha, status, submodules: [] };
      parts.push({ result, source });
    }
    for (const group of groups.values()) parts.push(await this.sharedAnswer(scope, ask, group));
    return mergeUsages(parts, limit, input.expectedHeadSha);
  }

  private empty(ask: Ask): CodeUsagesResponse {
    return {
      connector: null,
      indexStatus: 'unresolved', targetStatus: 'unknown',
      headSha: null,
      paths: ask.paths,
      symbols: ask.symbols,
      components: [],
      hiddenComponents: 0,
      usages: [],
      truncated: 0,
      warning: ask.warning,
    };
  }

  private async sharedAnswer(scope: AccessScope, ask: Ask, group: CodeLink[]): Promise<UsagePart> {
    const { workspaceId } = scope;
    const { paths } = ask;
    const { repositoryId: id, repoUrl, branch, headSha, indexedAt } = group[0];
    const submodules = [...new Map(group.flatMap(l => l.submodules).map(m => [m.path, m])).values()];
    const status = group.some(l => l.status === 'partial') ? 'partial' : group[0].status;
    const result = this.empty(ask);
    result.headSha = headSha;
    result.indexStatus = 'unavailable';
    const source: CodeUsageSource = {
      id, repoUrl, branch, headSha, status, submodules, indexedAt, folders: [...new Set(group.map(l => l.folder))],
      targetStatus: 'unknown',
    };
    if (status === 'indexing') source.issue = 'refreshing';
    if (status === 'failed') source.issue = 'failed';
    if (indexedAt) {
      result.indexStatus = status === 'indexed' ? 'indexed' : 'partial';
      const prefilter = importedPathPrefilter(paths);
      const rows = await this.prisma.codeRepositoryImport.findMany({
        where: { repositoryId: id, ...(prefilter && { OR: prefilter.map(importedPath => ({ importedPath })) }) },
        select: { importerPath: true, importedPath: true, names: true },
      });
      const allowed = (path: string) => group.some(l => inside(l.folder, path));
      const visible = rows.filter(r => allowed(r.importedPath) && allowed(r.importerPath));
      const sites = usageSites(paths, ask.symbols, visible);
      const inventory = group[0].hasInventory ? await this.prisma.codeRepositoryFile.findMany({
        where: { repositoryId: id, ...(prefilter && { OR: prefilter.map(path => ({ path })) }) },
        select: { path: true, skipped: true },
      }) : [];
      // The checkout may have been replaced between scope resolution and either read.
      const sameIndex = await this.prisma.codeRepository.findFirst({
        where: { id, workspaceId, headSha, indexedAt }, select: { id: true },
      });
      if (!sameIndex) {
        result.indexStatus = 'unavailable';
        result.headSha = null;
        return { result, source: { ...source, headSha: null, status: 'unavailable', issue: 'stale' } };
      }
      source.targetStatus = targetStatus(
        inventory.filter(f => allowed(f.path) && coversFile(paths, f.path)),
        !!group[0].hasInventory && status === 'indexed', visible.some(r => coversFile(paths, r.importedPath)),
      );
      const workspaceWide = group.some(l => !l.projectId);
      const destinations = group.map(l => ({ projectId: l.projectId ?? undefined, id: l.documentId ?? undefined }));
      const declarations = await this.prisma.componentDeclaration.findMany({
        where: {
          workspaceId,
          document: { workspaceId, archivedAt: null, ...LISTED_PAGE, ...visibilityWhere(scope), OR: workspaceWide ? undefined : destinations },
        },
        select: { documentId: true, paths: true, symbols: true, componentKey: true, repository: true, document: { select: { title: true } } },
      });
      const live = declarations.filter(d => d.documentId !== ask.selfId && repositoryMatches(repoUrl, d.repository));
      const titles = new Map(live.map(d => [d.documentId, d.document.title]));
      const page = (id: string) => ({ id, title: titles.get(id)! });
      result.components = live.filter(d => paths.some(p => allowed(p) && coversFile(d.paths, p))).map(d => page(d.documentId));
      result.usages = sites.map(site => ({
        ...site, pages: documentingPages(site.path, live, []).map(page), hiddenPages: 0,
      }));
    }
    return { result, source };
  }

  /**
   * The component pages a pull request's changed files are declared by, and
   * the pages documenting the code that uses them — the drift check's two new
   * ties (#236, phase 4). Null when no live declaration covers a changed file,
   * before `overlay` is asked for: a change that touches no component costs
   * one query.
   *
   * Usage is read from the default-branch index with the head's imports of
   * the changed files laid over it, so an importer the pull request adds
   * counts and one it removes does not. A failed overlay (`null`) leaves the
   * default branch's answer, which is still right about every unchanged file.
   */
  async forChange(
    scope: AccessScope,
    connectorId: string,
    files: readonly ChangedFile[],
    overlay: () => Promise<ImportOverlay | null>,
  ): Promise<ChangeImpact | null> {
    const declarations = await this.prisma.componentDeclaration.findMany({
      where: { connectorId, warning: null },
      select: { documentId: true, componentKey: true, paths: true, symbols: true },
    });
    if (!declarations.some((d) => declaredChanges(d.paths, files).length > 0)) return null;

    const links = await this.prisma.connectorLink.findMany({
      where: { connectorId, externalId: { startsWith: 'module:' } },
      select: { externalId: true, documentId: true },
    });
    const titles = new Map(
      (
        await this.prisma.document.findMany({
          where: {
            workspaceId: scope.workspaceId,
            archivedAt: null,
            ...LISTED_PAGE,
            id: { in: [...new Set([...declarations.map((d) => d.documentId), ...links.map((l) => l.documentId)])] },
          },
          select: { id: true, title: true },
        })
      ).map((d) => [d.id, d.title]),
    );
    const live = declarations.filter((d) => titles.has(d.documentId));
    const touched = live.map((d) => ({ ...d, files: declaredChanges(d.paths, files) })).filter((d) => d.files.length > 0);
    if (touched.length === 0) return null;
    const modules = links
      .filter((l) => titles.has(l.documentId))
      .map((l) => ({ dir: l.externalId.slice('module:'.length), documentId: l.documentId }));

    const changed = new Set(files.flatMap((f) => (f.previousPath ? [f.path, f.previousPath] : [f.path])));
    const head = await overlay();
    const base = await this.prisma.codeImport.findMany({
      where: { connectorId, importedPath: { in: [...changed] } },
      select: { importerPath: true, importedPath: true, names: true },
    });
    const rows = (head ? overlayImports(base, head.rows, head.replaced) : base).filter((r) => changed.has(r.importedPath));

    const affected = new Map<string, { sites: Set<string>; uses: Set<string> }>();
    const undocumented = new Set<string>();
    for (const d of touched) {
      for (const site of usageSites(d.paths, d.symbols, rows)) {
        const pages = documentingPages(site.path, live, modules).filter((id) => id !== d.documentId);
        if (pages.length === 0) undocumented.add(site.path);
        for (const id of pages) {
          const entry = affected.get(id) ?? { sites: new Set<string>(), uses: new Set<string>() };
          entry.sites.add(site.path);
          for (const used of site.imports) entry.uses.add(used.path);
          affected.set(id, entry);
        }
      }
    }

    const visible = await this.permissions.visibleDocumentIds(scope, [...touched.map((d) => d.documentId), ...affected.keys()]);
    const hidden = new Set([...touched.map((d) => d.documentId), ...affected.keys()].filter((id) => !visible.has(id)));
    const sorted = (set: Set<string>) => [...set].sort();
    return {
      declared: touched
        .filter((d) => visible.has(d.documentId))
        .map((d) => ({ documentId: d.documentId, title: titles.get(d.documentId)!, files: d.files, paths: d.paths })),
      affected: [...affected]
        .filter(([id]) => visible.has(id))
        .map(([id, e]) => ({ documentId: id, title: titles.get(id)!, sites: sorted(e.sites), uses: sorted(e.uses) }))
        .sort((a, b) => b.sites.length - a.sites.length || a.title.localeCompare(b.title)),
      hiddenPages: hidden.size,
      undocumented: sorted(undocumented),
      overlay: head,
    };
  }

  private async answer(scope: AccessScope, ask: Ask): Promise<CodeUsagesResponse> {
    if (!ask.connectorId) return this.empty(ask);
    const connectorId = ask.connectorId;

    const prefilter = importedPathPrefilter(ask.paths);
    const [connector, rows, declarations, links] = await Promise.all([
      this.prisma.connector.findUnique({ where: { id: connectorId }, select: { id: true, name: true, config: true, codeSubmodules: true, codeIndexedAt: true, codeIndexIssue: true, lastSyncedAt: true } }),
      this.prisma.codeImport.findMany({
        where: { connectorId, ...(prefilter ? { OR: prefilter.map((importedPath) => ({ importedPath })) } : {}) },
        select: { importerPath: true, importedPath: true, names: true, headSha: true },
      }),
      this.prisma.componentDeclaration.findMany({
        where: { connectorId, warning: null },
        select: { documentId: true, componentKey: true, paths: true, symbols: true },
      }),
      this.prisma.connectorLink.findMany({
        where: { connectorId, externalId: { startsWith: 'module:' } },
        select: { externalId: true, documentId: true },
      }),
    ]);
    if (!connector) return this.empty(ask);
    // A repository can have files but no internal imports. The host may also
    // omit its SHA, so the presence of a stored row is the evidence of an index.
    const index = rows[0] ??
      (await this.prisma.codeImport.findFirst({ where: { connectorId }, select: { headSha: true } })) ??
      (await this.prisma.codeFile.findFirst({ where: { connectorId }, select: { headSha: true } }));

    // A page that is archived, or still head-less behind a merge request,
    // documents nothing a reader should be sent to — the rule the edges follow.
    const candidates = new Set([...declarations.map((d) => d.documentId), ...links.map((l) => l.documentId)]);
    const titles = new Map(
      (
        await this.prisma.document.findMany({
          where: { workspaceId: scope.workspaceId, archivedAt: null, ...LISTED_PAGE, id: { in: [...candidates] } },
          select: { id: true, title: true },
        })
      ).map((d) => [d.id, d.title]),
    );
    const live = declarations.filter((d) => titles.has(d.documentId));
    const modules = links
      .filter((l) => titles.has(l.documentId))
      .map((l) => ({ dir: l.externalId.slice('module:'.length), documentId: l.documentId }));

    const sites = usageSites(ask.paths, ask.symbols, rows);
    const shown = sites.slice(0, ask.limit);
    const pagesBySite = shown.map((s) => documentingPages(s.path, live, modules).filter((id) => id !== ask.selfId));
    const componentIds = live
      .filter((d) => d.documentId !== ask.selfId && ask.paths.some((p) => coversFile(d.paths, p)))
      .map((d) => d.documentId);

    const visible = await this.permissions.visibleDocumentIds(scope, [...pagesBySite.flat(), ...componentIds]);
    const split = (ids: string[]): { pages: CodeUsagePage[]; hidden: number } => {
      const unique = [...new Set(ids)];
      const pages = unique.filter((id) => visible.has(id)).map((id) => ({ id, title: titles.get(id)! }));
      return { pages, hidden: unique.length - pages.length };
    };

    const components = split(componentIds);
    const submodules = (connector.codeSubmodules ?? []) as unknown as CodeSubmodule[];
    const config = (connector.config ?? {}) as Record<string, string>;
    let indexStatus: CodeUsagesResponse['indexStatus'] = index ? 'indexed' : 'unavailable';
    if (index && (connector.codeIndexIssue || submodules.some(s => s.status !== 'indexed'))) indexStatus = 'partial';
    let issue: CodeUsageSource['issue'];
    if (connector.codeIndexIssue === 'disabled' || connector.codeIndexIssue === 'failed') issue = connector.codeIndexIssue;
    else if (!index) issue = connector.lastSyncedAt ? 'no-index' : 'first-pull';
    const files = index ? await this.prisma.codeFile.findMany({
      where: { connectorId, ...(prefilter && { OR: prefilter.map(path => ({ path })) }) },
      select: { path: true },
    }) : [];
    const target = targetStatus(files.filter(f => coversFile(ask.paths, f.path)),
      indexStatus === 'indexed', rows.some(r => coversFile(ask.paths, r.importedPath)));
    return {
      connector: { id: connector.id, name: connector.name },
      indexStatus,
      sources: [{
        id: connector.id, repoUrl: config.repoUrl, branch: config.branch ?? '', headSha: index?.headSha ?? null, status: indexStatus, submodules,
        indexedAt: connector.codeIndexedAt?.toISOString() ?? null, folders: [''], issue, targetStatus: target,
      }],
      headSha: index?.headSha ?? null,
      paths: ask.paths,
      symbols: ask.symbols,
      components: components.pages,
      hiddenComponents: components.hidden,
      usages: shown.map((site, i) => {
        const { pages, hidden } = split(pagesBySite[i]);
        return { ...site, pages, hiddenPages: hidden };
      }),
      truncated: sites.length - shown.length,
      warning: null,
    };
  }
}
