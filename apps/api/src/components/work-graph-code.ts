import type { CodeSubmodule, WorkGraphNode, WorkGraphRequest, WorkGraphResponse } from '@knowledge/contracts';
import type { ComponentDeclaration } from '@prisma/client';
import type { AccessScope } from '../permissions/access-scope.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { codeLinksFor, inside } from './code-links.js';
import { coversFile, importedPathPrefilter, repositoryMatches, repositorySegments, usesSymbols } from './component-match.js';

type Declaration = Pick<ComponentDeclaration, 'repository' | 'paths' | 'connectorId'>;
type Grant = { documentId: string | null; folder: string; partial: boolean };
interface Source {
  id: string;
  repoUrl: string;
  branch: string;
  headSha: string | null;
  shared: boolean;
  grants: Grant[];
  indexed: boolean;
}

export interface FileRef {
  node: Extract<WorkGraphNode, { kind: 'file' }>;
  source: Source;
  folders: string[];
  /** A document-only grant cannot be combined with a grant on another document. */
  context?: string;
  /** When a component names exports, its other exports do not establish a use of that component. */
  symbols?: string[];
}

function file(source: Source, title: string, folders: string[], context?: string): FileRef {
  return {
    source, folders, context,
    node: {
      kind: 'file', title, sourceId: source.id, headSha: source.headSha,
      repository: repositorySegments(source.repoUrl).join('/'), branch: source.branch,
    },
  };
}

function foldersFor(source: Source, doc?: string) {
  return source.grants.filter(g => !g.documentId || g.documentId === doc).map(g => g.folder);
}

function allowed(folders: string[], path: string) {
  return folders.some(folder => inside(folder, path));
}

// Prisma startsWith uses LIKE. Recheck every returned path with inside() too.
function prefixes(folders: string[]) {
  return folders.includes('') ? undefined : folders.map(folder => ({ startsWith: folder + '/' }));
}

/** Per-walk snapshot of authorized checkout identities. No raw repository contents or model calls. */
export class WorkGraphCode {
  private sources?: Source[];

  constructor(
    private readonly db: PrismaService,
    private readonly scope: AccessScope,
    private readonly projectId: string,
    private readonly query: WorkGraphRequest,
    private readonly graph: WorkGraphResponse,
  ) {}

  private async load() {
    if (this.sources) return this.sources;
    const { workspaceId } = this.scope;
    const id = this.query.sourceId;
    const rows = await this.db.connector.findMany({
      where: { workspaceId, projectId: this.projectId, id, enabled: true, scopePaused: false, kind: 'codebase' },
      select: {
        id: true, config: true, codeIndexIssue: true, codeSubmodules: true,
        codeFiles: { take: 1, select: { headSha: true } },
      },
      orderBy: { id: 'asc' },
    });
    const sources = new Map<string, Source>();
    for (const row of rows) {
      const config = row.config as Record<string, unknown> | null;
      if (typeof config?.repoUrl !== 'string') continue;
      const children = row.codeSubmodules as unknown as CodeSubmodule[];
      sources.set(row.id, {
        id: row.id, repoUrl: config.repoUrl, branch: typeof config.branch === 'string' ? config.branch : '',
        grants: [{
          documentId: null, folder: '', partial: !!row.codeIndexIssue || children.some(m => m.status !== 'indexed'),
        }], shared: false,
        headSha: row.codeFiles[0]?.headSha ?? null, indexed: !!row.codeFiles.length,
      });
    }
    const filter = { projectId: this.projectId, repositoryId: id };
    for (const link of await codeLinksFor(this.db, this.scope, undefined, filter)) {
      const source = sources.get(link.repositoryId) ?? {
        id: link.repositoryId, repoUrl: link.repoUrl, branch: link.branch, headSha: link.headSha,
        grants: [] as Grant[], shared: true, indexed: !!link.indexedAt && !!link.hasInventory,
      };
      source.grants.push({ documentId: link.documentId, folder: link.folder, partial: link.status !== 'indexed' });
      sources.set(source.id, source);
    }
    this.sources = [...sources.values()];
    return this.sources;
  }

  /** Never infer a repository from a filename shared by unrelated checkouts. */
  private async resolve(doc?: string, declaration?: Declaration, report = true) {
    let sources = (await this.load()).filter(s => foldersFor(s, doc).length && repositoryMatches(s.repoUrl, declaration?.repository));
    if (declaration?.connectorId && !declaration.repository) {
      sources = sources.filter(s => s.id === declaration.connectorId);
    }
    if (new Set(sources.map(s => repositorySegments(s.repoUrl).join('/'))).size > 1) {
      if (report) this.graph.notices.push('ambiguous-source');
      return [];
    }
    if (report && (!sources.length || sources.some(s => !s.indexed))) this.graph.notices.push('no-index');
    const expected = this.query.expectedHeadSha?.toLowerCase();
    const matches = sources.filter(s => s.indexed && (!expected || s.headSha?.toLowerCase() === expected));
    if (report && expected && matches.length < sources.filter(s => s.indexed).length) this.graph.notices.push('head-mismatch');
    if (matches.length > 8) this.graph.truncated = true;
    return matches.slice(0, 8);
  }

  async files(paths: string[], doc?: string, declaration?: Declaration) {
    const refs: FileRef[] = [];
    const filter = doc ? importedPathPrefilter(paths) : [{ equals: paths[0] }];
    // For globs, narrow the bounded scan to the literal prefix before the first wildcard.
    const candidates = filter ?? paths.map(p => ({ startsWith: p.split(/[*?]/, 1)[0] }));
    for (const s of await this.resolve(doc, declaration)) {
      const folders = foldersFor(s, doc);
      if (!doc && !allowed(folders, paths[0])) {
        this.graph.notices.push('no-index');
        continue;
      }
      const partial = s.grants.some(g => (!g.documentId || g.documentId === doc) && g.partial);
      if (partial) this.graph.notices.push('partial-index');
      const context = s.grants.some(g => g.documentId === doc) ? doc : undefined;
      const narrow = prefixes(folders);
      const where = {
        OR: narrow?.map(path => ({ path })),
        AND: [{ OR: candidates.map(path => ({ path })) }],
      };
      const select = { path: true };
      // Bound work on globs even when the checkout contains hundreds of thousands of files.
      const take = filter ? 49 : 401;
      const matches = s.shared
        ? await this.db.codeRepositoryFile.findMany({
            where: { repositoryId: s.id, ...where }, select: { ...select, skipped: true }, orderBy: { path: 'asc' }, take,
          })
        : await this.db.codeFile.findMany({
            where: { connectorId: s.id, workspaceId: this.scope.workspaceId, headSha: s.headSha, ...where },
            select, orderBy: { path: 'asc' }, take,
          });
      if (matches.length === take) this.graph.truncated = true;
      const before = refs.length;
      for (const match of matches) {
        if (!allowed(folders, match.path) || (doc && !coversFile(paths, match.path))) continue;
        if ('skipped' in match && match.skipped) this.graph.notices.push('partial-index');
        refs.push(file(s, match.path, folders, context));
      }
      if (before === refs.length && matches.length < take && !partial) this.graph.notices.push('missing-file');
    }
    return refs;
  }

  async documents(ref: FileRef, id: string, declaration: Declaration) {
    if (!coversFile(declaration.paths, ref.node.title)) return false;
    const sources = await this.resolve(id, declaration, false);
    return sources.some(s => s.id === ref.source.id && allowed(foldersFor(s, id), ref.node.title));
  }

  async imports(ref: FileRef, reverse: boolean) {
    const { source, folders, context, node } = ref;
    const narrow = prefixes(folders);
    const fixed = reverse ? 'importedPath' : 'importerPath';
    const other = reverse ? 'importerPath' : 'importedPath';
    const where = { [fixed]: node.title, OR: narrow?.map(prefix => ({ [other]: prefix })) };
    const select = { importerPath: true, importedPath: true, names: true };
    const orderBy = { [other]: 'asc' as const };
    const take = 25;
    const rows = source.shared
      ? await this.db.codeRepositoryImport.findMany({ where: { repositoryId: source.id, ...where }, orderBy, select, take })
      : await this.db.codeImport.findMany({
          where: { connectorId: source.id, workspaceId: this.scope.workspaceId, headSha: source.headSha, ...where }, orderBy, select, take,
        });
    if (rows.length === take) this.graph.truncated = true;
    return rows.filter(row =>
      allowed(folders, row[other]) && (!reverse || !ref.symbols || usesSymbols(ref.symbols, row.names, row.importedPath))
    ).map(row => ({
      ref: file(source, row[other], folders, context), names: row.names,
    }));
  }
}
