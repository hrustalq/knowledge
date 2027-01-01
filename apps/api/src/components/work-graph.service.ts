import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { WorkGraphEdge, WorkGraphNode, WorkGraphRequest, WorkGraphResponse } from '@knowledge/contracts';
import { Prisma } from '@prisma/client';
import { estimateTokens } from '../ai/ai-usage.service.js';
import { LISTED_PAGE, listedSql } from '../common/listed-page.js';
import { pageText } from '../common/page-text.js';
import { canSeeProject, visibilitySql, visibilityWhere, type AccessScope } from '../permissions/access-scope.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { t } from '../i18n/t.js';
import { WorkGraphCode, type FileRef } from './work-graph-code.js';

const taskFields = { id: true, title: true, version: true, status: true, parentId: true, related: true, blockedBy: true } as const;
const pageFields = {
  id: true, title: true, urlSlug: true, defaultBranch: true,
  branches: { where: { restricted: false }, select: { name: true, headRevisionId: true } },
  componentDeclaration: { select: {
    revisionId: true, workspaceId: true, connectorId: true, repository: true, paths: true, symbols: true,
  } },
} as const;
type Page = Prisma.DocumentGetPayload<{ select: typeof pageFields }>;
type Task = Prisma.BoardTaskGetPayload<{ select: typeof taskFields }>;
type Entry = { node: WorkGraphNode; page?: Page; task?: Task; file?: FileRef };

function pageEntry(page: Page): Entry {
  const revisionId = page.branches.find(b => b.name === page.defaultBranch)?.headRevisionId ?? null;
  return { page, node: { kind: 'document', title: page.title, documentId: page.id, urlSlug: page.urlSlug, revisionId } };
}

function taskEntry(task: Task): Entry {
  return { task, node: { kind: 'task', taskId: task.id, title: task.title, version: task.version, status: task.status } };
}

function identity({ node, file }: Entry) {
  if (node.kind === 'task') return 'task:' + node.taskId;
  if (node.kind === 'document') return 'page:' + node.documentId;
  return JSON.stringify([node.sourceId, node.headSha, file?.context, node.title]);
}

/** Breadth-first discovery means trimming the tail never disconnects a retained node. */
export function packWorkGraph(graph: WorkGraphResponse, budget: number) {
  graph.notices = [...new Set(graph.notices)];
  while (estimateTokens(pageText(graph, 'knowledge_work_graph', 'repo')) > budget) {
    graph.truncated = true;
    if (graph.nodes.length <= 1) throw new BadRequestException(t('error.workGraph.budget'));
    graph.nodes.pop();
    graph.edges = graph.edges.filter(e => Math.max(e.from, e.to) < graph.nodes.length);
  }
  return graph;
}

@Injectable()
export class WorkGraphService {
  constructor(private readonly db: PrismaService) {}

  async read(scope: AccessScope, projectId: string, input: WorkGraphRequest, pins?: string[] | null) {
    if (scope.guest) throw new ForbiddenException();
    if (pins?.length && !pins.includes(projectId.toLowerCase())) throw new NotFoundException();
    if ([input.path, input.documentId, input.taskId].filter(Boolean).length !== 1 || (input.path && !input.sourceId)) {
      throw new BadRequestException(t('error.workGraph.root'));
    }
    // A refresh replaces the entire index. Pin every hop to one database snapshot.
    return this.db.withTransaction(async () => {
      const project = await this.db.project.findFirst({
        where: { id: projectId, workspaceId: scope.workspaceId }, select: { id: true, restricted: true },
      });
      if (!project || !canSeeProject(scope, project)) throw new NotFoundException();
      return new Walk(this.db, scope, project.id, input).run();
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }
}

class Walk {
  private readonly graph: WorkGraphResponse = { nodes: [], edges: [], notices: [], truncated: false };
  private readonly queue: (Entry & { depth: number })[] = [];
  private readonly positions = new Map<string, number>();
  private readonly code: WorkGraphCode;
  private readonly visible: Prisma.DocumentWhereInput;
  private declarations?: Page[];

  constructor(
    private readonly db: PrismaService,
    private readonly scope: AccessScope,
    private readonly projectId: string,
    private readonly input: WorkGraphRequest,
  ) {
    this.visible = { workspaceId: scope.workspaceId, projectId, archivedAt: null, ...LISTED_PAGE, ...visibilityWhere(scope) };
    this.code = new WorkGraphCode(db, scope, projectId, input, this.graph);
  }

  private add(entry: Entry, depth: number) {
    const key = identity(entry);
    const found = this.positions.get(key);
    if (found !== undefined) {
      // Multiple pages at the same depth can declare different exports from one module.
      const prior = this.queue[found];
      if (prior.depth === depth && prior.file?.symbols && entry.file?.symbols) {
        const a = prior.file.symbols;
        const b = entry.file.symbols;
        prior.file.symbols = a.length && b.length ? [...new Set([...a, ...b])] : [];
      }
      return found;
    }
    if (this.queue.length >= (this.input.limit ?? 16)) {
      this.graph.truncated = true;
      return;
    }
    const index = this.queue.length;
    this.positions.set(key, index);
    this.queue.push({ ...entry, depth });
    this.graph.nodes.push(entry.node);
    return index;
  }

  private connect(index: number, entry: Entry, relation: WorkGraphEdge['relation'], reverse = false, names?: string[]) {
    const other = this.add(entry, this.queue[index].depth + 1);
    if (other === undefined || index === other) return;
    const [from, to] = reverse ? [other, index] : [index, other];
    if (this.graph.edges.some(e => e.from === from && e.to === to && e.relation === relation)) return;
    const edge: WorkGraphEdge = { from, to, relation };
    if (names?.length) {
      edge.names = names.slice(0, 6);
      if (names.length > 6) this.graph.truncated = true;
    }
    this.graph.edges.push(edge);
  }

  async run() {
    const { taskId, documentId, path } = this.input;
    if (taskId) {
      const task = await this.db.boardTask.findFirst({ where: { id: taskId, projectId: this.projectId }, select: taskFields });
      if (!task) throw new NotFoundException();
      this.add(taskEntry(task), 0);
    } else if (documentId) {
      const page = await this.db.document.findFirst({ where: { ...this.visible, id: documentId }, select: pageFields });
      if (!page) throw new NotFoundException();
      this.add(pageEntry(page), 0);
    } else if (path) {
      const [file] = await this.code.files([path]);
      if (file) this.add({ file, node: file.node }, 0);
    }
    for (const [i, entry] of this.queue.entries()) {
      if (entry.depth >= (this.input.depth ?? 3)) break;
      if (entry.task && i === 0) await this.task(i, entry.task);
      if (entry.page) await this.page(i, entry.page);
      if (entry.file) await this.file(i, entry.file);
    }
    return packWorkGraph(this.graph, this.input.budget ?? 1600);
  }

  private async task(index: number, task: Task) {
    const pages = await this.db.document.findMany({
      where: { ...this.visible, boardTasks: { some: { id: task.id } } }, select: pageFields, orderBy: { id: 'asc' }, take: 25,
    });
    for (const page of pages) this.connect(index, pageEntry(page), 'uses-page');
    const ids = [...task.related, ...task.blockedBy];
    if (task.parentId) ids.push(task.parentId);
    const peers = await this.db.boardTask.findMany({
      where: { projectId: this.projectId, OR: [
        { id: { in: ids } }, { parentId: task.id }, { blockedBy: { has: task.id } }, { related: { has: task.id } },
      ] },
      select: taskFields, orderBy: { id: 'asc' }, take: 25,
    });
    for (const peer of peers) {
      const entry = taskEntry(peer);
      if (peer.id === task.parentId || peer.parentId === task.id) this.connect(index, entry, 'parent', peer.id === task.parentId);
      if (task.blockedBy.includes(peer.id)) this.connect(index, entry, 'blocks', true);
      if (peer.blockedBy.includes(task.id)) this.connect(index, entry, 'blocks');
      if (task.related.includes(peer.id) || peer.related.includes(task.id)) this.connect(index, entry, 'related');
    }
  }

  private async page(index: number, page: Page) {
    const { componentDeclaration: declaration, id } = page;
    const current = page.branches.find(b => b.name === page.defaultBranch)?.headRevisionId;
    if (declaration && declaration.workspaceId === this.scope.workspaceId) {
      if (declaration.revisionId !== current) this.graph.notices.push('stale-declaration');
      else if (declaration.paths.length) {
        const files = await this.code.files(declaration.paths, id, declaration);
        for (const file of files) {
          file.symbols = declaration.symbols;
          this.connect(index, { node: file.node, file }, 'documents', false, declaration.symbols);
        }
      }
    }
    // A task never fans out to unrelated tasks merely because they cite the same page.
    if (!this.input.taskId) {
      const tasks = await this.db.boardTask.findMany({
        where: { projectId: this.projectId, documents: { some: { id } } }, select: taskFields, orderBy: { id: 'asc' }, take: 25,
      });
      for (const task of tasks) this.connect(index, taskEntry(task), 'uses-page', true);
    }
    // Collapse anchors and apply visibility before the limit, including for incoming links.
    const links = await this.db.$queryRaw<{ id: string; incoming: boolean }[]>`
      SELECT DISTINCT d.id, l.target_document_id = ${id}::uuid AS incoming
      FROM page_links l
      JOIN documents s ON s.id = l.source_document_id
      JOIN document_branches b ON b.document_id = s.id AND b.name = s.default_branch AND NOT b.restricted
        AND b.head_revision_id = l.source_revision_id
      JOIN documents d ON d.id = CASE WHEN l.target_document_id = ${id}::uuid THEN l.source_document_id ELSE l.target_document_id END
      WHERE l.workspace_id = ${this.scope.workspaceId}::uuid AND d.workspace_id = l.workspace_id
        AND (l.source_document_id = ${id}::uuid OR l.target_document_id = ${id}::uuid)
        AND d.id <> ${id}::uuid AND d.project_id = ${this.projectId}::uuid
        AND d.archived_at IS NULL AND ${listedSql('d')} AND ${visibilitySql(this.scope, 'd')}
      ORDER BY 1, 2 LIMIT 49`;
    if (!links.length) return;
    if (links.length === 49) this.graph.truncated = true;
    const targets = await this.db.document.findMany({
      where: { ...this.visible, id: { in: links.map(l => l.id) } }, select: pageFields, orderBy: { id: 'asc' },
    });
    for (const link of links) {
      const peer = targets.find(d => d.id === link.id);
      if (peer) this.connect(index, pageEntry(peer), 'links', link.incoming);
    }
  }

  private async file(index: number, file: FileRef) {
    for (const reverse of [true, false]) {
      for (const hit of await this.code.imports(file, reverse)) {
        this.connect(index, { node: hit.ref.node, file: hit.ref }, 'imports', reverse, hit.names);
      }
    }
    this.declarations ??= await this.db.document.findMany({
      where: { ...this.visible, componentDeclaration: { workspaceId: this.scope.workspaceId } },
      select: pageFields, orderBy: { id: 'asc' }, take: 201,
    });
    if (this.declarations.length === 201) this.graph.truncated = true;
    for (const page of this.declarations) {
      const d = page.componentDeclaration;
      if (!d || d.revisionId !== page.branches.find(b => b.name === page.defaultBranch)?.headRevisionId) continue;
      if (await this.code.documents(file, page.id, d)) this.connect(index, pageEntry(page), 'documents', true, d.symbols);
    }
  }
}
