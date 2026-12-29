import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { ReadCache, READ_CACHE_FAMILIES } from '../cache/read-cache.service.js';
import { accessRank, type BoardTaskInfo, type ProjectBoardResponse, type WorkspaceBoardResponse, type WorkspaceBoardTask } from '@knowledge/contracts';
import { LISTED_PAGE } from '../common/listed-page.js';
import { withSubjectLock } from '../common/subject-lock.js';
import { t } from '../i18n/t.js';
import { type AccessScope, canSeeProject, levelOn, visibilityWhere } from '../permissions/access-scope.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { BOARD_PAGE_SIZE, type BoardFilter, type BoardRead, type BoardSave } from './board-tools.js';
import type { BoardTaskDto } from './board.dto.js';

// Stop before a link- or tag-heavy page consumes the agent's context. Never split a task.
const LIST_BYTES = 12_000;
type Page = { offset: number; limit: number };

type Scope = string | { in: string[] };

/** A list row for an agent: what it needs to pick, filter or edit a task, nothing it would have to skip. */
function brief({ description: _description, documentIds, parentId, blockedBy, related, area, tags, releaseId, ...task }: BoardTaskInfo, open: Set<number>) {
  return {
    ...task,
    ...(parentId != null && { parentId }),
    ...(blockedBy.length > 0 && { blockedBy }),
    ...(blockedBy.some(id => open.has(id)) && { blocked: true }),
    ...(related.length > 0 && { related }),
    ...(area && { area }),
    ...(tags.length > 0 && { tags }),
    ...(releaseId && { releaseId }),
    ...(documentIds.length > 0 && { documents: documentIds.length }),
  };
}

export const boardLock = (projectId: string) => `board:${projectId.toLowerCase()}`;

function visiblePages(projectId: Scope, scope: AccessScope) {
  return { projectId, workspaceId: scope.workspaceId, ...LISTED_PAGE, AND: [visibilityWhere(scope)] };
}

function availableReleases(projectId: string, workspaceId: string) {
  return { workspaceId, OR: [{ projectId }, { projectId: null }] };
}

interface Links {
  id: number;
  parentId: number | null;
  blockedBy: number[];
  related: number[];
}

function invalidLink(): never {
  throw new BadRequestException(t('error.board.link'));
}

/** Only an edge from this task can introduce a cycle. Walk each directed graph separately. */
export function validateBoardLinks(tasks: Map<number, Links>, dto: BoardTaskDto, ownId?: number) {
  if (new Set(dto.related).size !== dto.related.length || new Set(dto.blockedBy).size !== dto.blockedBy.length) invalidLink();
  if (dto.kind === 'epic' && dto.parentId != null) invalidLink();
  for (const id of dto.related) {
    if (id === ownId || !tasks.has(id)) invalidLink();
  }
  function walk(ids: number[], hierarchy: boolean) {
    const seen = new Set<number>();
    while (ids.length) {
      const id = ids.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const row = tasks.get(id);
      if (!row || id === ownId) invalidLink();
      if (!hierarchy) ids.push(...row.blockedBy);
      else if (row.parentId != null) ids.push(row.parentId);
    }
  }
  if (dto.parentId != null) walk([dto.parentId], true);
  walk([...dto.blockedBy], false);
}

const fields = {
  id: true, version: true, title: true, description: true, kind: true, status: true,
  parentId: true, blockedBy: true, related: true, tags: true, area: true,
} as const;

@Injectable()
export class BoardService {
  constructor(private readonly db: PrismaService, private readonly cache: ReadCache) {}

  async workspace(scope: AccessScope, projectId?: string, filter: BoardFilter = {}): Promise<WorkspaceBoardResponse> {
    const { workspaceId } = scope;
    const rows = await this.db.project.findMany({
      where: { workspaceId }, select: { id: true, name: true, restricted: true }, orderBy: { name: 'asc' },
    });
    // A grant on one page may put its project in the navigation, but does not grant its board.
    const visible = rows.filter(row => canSeeProject(scope, row));
    const grants = await this.db.accessGrant.findMany({
      where: { workspaceId, resourceType: 'project', resourceId: { in: visible.map(p => p.id) } },
      select: { resourceId: true, subjectId: true, subjectType: true, level: true },
    });
    const byProject = new Map<string, typeof grants>();
    for (const grant of grants) {
      const list = byProject.get(grant.resourceId) ?? [];
      list.push(grant);
      byProject.set(grant.resourceId, list);
    }
    const projects = visible.map(({ id, name, restricted }) => {
      const level = levelOn(scope, [{ id, type: 'project', restricted }], byProject.get(id) ?? []);
      return { id, name, editable: accessRank(level) >= accessRank('edit') };
    });
    const ids = projects.map(p => p.id).filter(id => !projectId || id === projectId);
    if (!ids.length) return { projects, tasks: [], releases: [] };
    const [tasks, releases] = await Promise.all([
      this.where({ in: ids }, scope, filter).then(where => this.rows({ in: ids }, scope, where)),
      scope.guest ? [] : this.db.releaseTag.findMany({
        where: { workspaceId, OR: [{ projectId: { in: ids } }, { projectId: null }] },
        select: { id: true, name: true, projectId: true }, orderBy: { at: 'desc' },
      }),
    ]);
    return { projects, tasks, releases };
  }

  /** A filter as one Prisma predicate, so a page, its count and the cache read agree on membership. */
  private async where(projectId: Scope, scope: AccessScope, filter: BoardFilter): Promise<Prisma.BoardTaskWhereInput> {
    const visible = visiblePages(projectId, scope);
    const and: Prisma.BoardTaskWhereInput[] = [];
    if (filter.documentId) and.push({ documents: { some: { ...visible, id: filter.documentId } } });
    // Only pages the reader may open count, the same set documentIds reports.
    if (filter.hasDocuments !== undefined) and.push({ documents: filter.hasDocuments ? { some: visible } : { none: visible } });
    if (filter.blocked !== undefined) {
      // Links stay inside a project, so its unfinished tasks are every possible open blocker.
      const open = await this.db.boardTask.findMany({ where: { projectId, status: { not: 'done' } }, select: { id: true } });
      const waiting = { blockedBy: { hasSome: open.map(x => x.id) } };
      and.push(filter.blocked ? waiting : { NOT: waiting });
    }
    const status = filter.status === undefined ? undefined : { in: [filter.status].flat() };
    const area = filter.area === undefined ? undefined : { equals: filter.area.trim(), mode: 'insensitive' as const };
    return { projectId, status, area, ...(filter.tag && { tags: { has: filter.tag.trim() } }), AND: and };
  }

  /** The subset of ids that are unfinished tasks of this project: what still blocks. */
  private async open(projectId: string, ids: number[]) {
    if (!ids.length) return new Set<number>();
    const rows = await this.db.boardTask.findMany({ where: { projectId, id: { in: ids }, status: { not: 'done' } }, select: { id: true } });
    return new Set(rows.map(x => x.id));
  }

  private async items(projectId: string, scope: AccessScope, where: Prisma.BoardTaskWhereInput, page?: Page): Promise<BoardTaskInfo[]> {
    const rows = await this.rows(projectId, scope, where, page);
    return rows.map(({ projectId: _projectId, ...task }) => task);
  }

  private async rows(projectId: Scope, scope: AccessScope, where: Prisma.BoardTaskWhereInput, page?: Page): Promise<WorkspaceBoardTask[]> {
    const visible = visiblePages(projectId, scope);
    const query = {
      where,
      orderBy: { id: 'asc' as const },
      ...(page !== undefined && { skip: page.offset, take: page.limit + 1 }),
    };
    const live = {
      id: true, version: true, projectId: true, releaseId: true,
      documents: { where: visible, select: { id: true } },
    } as const;
    const full = () => this.db.boardTask.findMany({ ...query, select: { ...fields, ...live } });
    const cached = async () => {
      // Only PG decides membership, order, page references and release pins. A project
      // move or a deleted release can change these independently of task.version.
      const refs = await this.db.boardTask.findMany({ ...query, select: live });
      if (!refs.length) return [];
      const { key, ttlMs } = READ_CACHE_FAMILIES.boardTask;
      const ids = new Map(refs.map(row => [key(row.id, row.version), row.id]));
      const bodies = await this.cache.many(scope.workspaceId, [...ids.keys()], async missing => {
        const rows = await this.db.boardTask.findMany({
          where: { projectId, id: { in: missing.map(k => ids.get(k)!) } }, select: fields,
        });
        return new Map(rows.map(row => [key(row.id, row.version), row]));
      }, ttlMs);
      // A concurrent edit or move between the two reads: take a fresh snapshot.
      if (refs.some(row => !bodies.has(key(row.id, row.version)))) return full();
      return refs.map(row => ({ ...bodies.get(key(row.id, row.version))!, ...row }));
    };
    // One task is a single read either way; a list reuses cached bodies whatever its filter.
    const rows = await (this.cache.enabled && where.id === undefined ? cached() : full());
    return rows.map(({ documents, kind, status, ...task }) => ({
      ...task, kind: kind as BoardTaskInfo['kind'], status: status as BoardTaskInfo['status'],
      releaseId: scope.guest ? null : task.releaseId,
      documentIds: documents.map(d => d.id),
    }));
  }

  private documents(projectId: string, scope: AccessScope, ids?: string[]) {
    return this.db.document.findMany({
      where: { ...visiblePages(projectId, scope), ...(ids && { id: { in: ids } }) },
      select: { id: true, title: true, urlSlug: true }, orderBy: { title: 'asc' },
    });
  }

  private releases(projectId: string, scope: AccessScope, ids?: string[]) {
    if (scope.guest || ids?.length === 0) return [];
    return this.db.releaseTag.findMany({
      where: { ...availableReleases(projectId, scope.workspaceId), ...(ids && { id: { in: ids } }) }, select: { id: true, name: true }, orderBy: { at: 'desc' },
    });
  }

  async read(projectId: string, scope: AccessScope, filter: BoardFilter = {}): Promise<ProjectBoardResponse> {
    const [tasks, documents, releases] = await Promise.all([
      this.where(projectId, scope, filter).then(where => this.items(projectId, scope, where)),
      this.documents(projectId, scope), this.releases(projectId, scope),
    ]);
    return { tasks, documents, releases };
  }

  /**
   * What an agent reads: a detail for one task, otherwise a compact page. Lists drop
   * descriptions and empty fields, report documents as a count and name only the
   * releases their tasks pin, so a board costs a fixed, small slice of context.
   */
  async forTool(input: BoardRead, scope: AccessScope) {
    const { projectId, taskId, offset = 0, limit = BOARD_PAGE_SIZE, ...filter } = input;
    if (taskId) {
      const [task] = await this.items(projectId, scope, { projectId, id: taskId });
      if (!task) throw new NotFoundException(t('error.board.missing'));
      const [documents, links, releases, open] = await Promise.all([
        this.documents(projectId, scope, task.documentIds),
        this.db.boardTask.findMany({
          where: { projectId, OR: [{ parentId: taskId }, { blockedBy: { has: taskId } }] },
          select: { id: true, parentId: true, blockedBy: true }, orderBy: { id: 'asc' },
        }),
        this.releases(projectId, scope, task.releaseId ? [task.releaseId] : []),
        this.open(projectId, task.blockedBy),
      ]);
      return {
        projectId, task: { ...task, ...(open.size > 0 && { blocked: true }) }, documents, releases,
        children: links.filter(x => x.parentId === taskId).map(x => x.id),
        blocks: links.filter(x => x.blockedBy.includes(taskId)).map(x => x.id),
      };
    }
    const where = await this.where(projectId, scope, filter);
    if (limit === 0) return { projectId, total: await this.db.boardTask.count({ where }), tasks: [], nextOffset: null };
    const [rows, total] = await Promise.all([
      this.items(projectId, scope, where, { offset, limit }), this.db.boardTask.count({ where }),
    ]);
    const page = rows.slice(0, limit);
    const open = await this.open(projectId, [...new Set(page.flatMap(x => x.blockedBy))]);
    const tasks: ReturnType<typeof brief>[] = [];
    let bytes = 0;
    for (const task of page) {
      const row = brief(task, open);
      bytes += Buffer.byteLength(JSON.stringify(row));
      if (tasks.length && bytes > LIST_BYTES) break;
      tasks.push(row);
    }
    const named = await this.releases(projectId, scope, tasks.flatMap(x => x.releaseId ? [x.releaseId] : []));
    return {
      projectId, total, tasks,
      ...(named.length > 0 && { releases: named }),
      nextOffset: rows.length > tasks.length ? offset + tasks.length : null,
    };
  }

  /** Partial agent edits keep every omitted field and use the same version gate as the form. */
  async saveFromTool(input: BoardSave, scope: AccessScope) {
    const { projectId, taskId, version, unlinkDocumentIds, ...patch } = input;
    if ((taskId == null) !== (version == null)) throw new BadRequestException(t('error.board.stale'));
    if (taskId && version) {
      const [task] = await this.items(projectId, scope, { projectId, id: taskId });
      if (!task) throw new NotFoundException(t('error.board.missing'));
      if (version !== task.version) throw new ConflictException(t('error.board.stale'));
      return this.save(projectId, scope, { ...task, ...patch, documentIds: patch.documentIds ?? [] }, { taskId, version, unlinkDocumentIds });
    }
    if (unlinkDocumentIds?.length) invalidLink();
    if (!patch.title) throw new BadRequestException(t('error.board.title'));
    return this.save(projectId, scope, {
      kind: 'task', status: 'backlog', area: '', description: '', blockedBy: [], related: [], documentIds: [], tags: [],
      ...patch, title: patch.title,
    });
  }

  /** Removal must be explicit. A newly granted source was absent from the editor's draft. */
  private async sources(projectId: string, scope: AccessScope, add: string[], taskId?: number, remove: string[] = []) {
    const visible = visiblePages(projectId, scope);
    const prior = taskId ? await this.db.document.findMany({
      where: { ...visible, boardTasks: { some: { id: taskId } } }, select: { id: true },
    }) : [];
    const disconnect = prior.filter(d => remove.includes(d.id));
    if (disconnect.length !== remove.length || add.some(id => remove.includes(id))) invalidLink();
    const connect = await this.db.document.findMany({
      where: { ...visible, id: { in: add } }, select: { id: true },
    });
    if (connect.length !== add.length) invalidLink();
    const inherited = [...prior.filter(d => !remove.includes(d.id) && !add.includes(d.id)), ...connect];
    if (inherited.length > 100 && inherited.length > prior.length) invalidLink();
    return { connect, disconnect, inherited };
  }

  save(projectId: string, scope: AccessScope, dto: BoardTaskDto, edit?: { taskId: number; version: number; unlinkDocumentIds?: string[] }) {
    // Serialize graph changes so simultaneous A -> B and B -> A cannot both pass.
    return withSubjectLock(this.db, boardLock(projectId), async () => {
      const rows = await this.db.boardTask.findMany({
        where: { projectId },
        select: { id: true, parentId: true, blockedBy: true, related: true, version: true },
      });
      const tasks = new Map(rows.map(row => [row.id, row]));
      const prior = edit && tasks.get(edit.taskId);
      if (edit && !prior) throw new NotFoundException(t('error.board.missing'));
      if (prior && prior.version !== edit?.version) throw new ConflictException(t('error.board.stale'));
      validateBoardLinks(tasks, dto, prior?.id);
      if (dto.releaseId && (scope.guest || !await this.db.releaseTag.findFirst({
        where: { ...availableReleases(projectId, scope.workspaceId), id: dto.releaseId }, select: { id: true },
      }))) invalidLink();
      const { connect, disconnect, inherited } = await this.sources(projectId, scope, dto.documentIds, prior?.id, edit?.unlinkDocumentIds);
      const common = {
        projectId, area: dto.area.trim(), tags: [...new Set(dto.tags.map(s => s.trim()).filter(Boolean))],
        // A guest cannot list releases. An update must leave an unseen pin alone.
        releaseId: scope.guest ? undefined : (dto.releaseId ?? null),
      };
      const data = {
        ...common, title: dto.title.trim(), description: dto.description.trim(), kind: dto.kind,
        status: dto.status, parentId: dto.parentId ?? null, blockedBy: dto.blockedBy, related: dto.related,
      };
      const createdBy = scope.userId;
      const { id } = prior
        ? await this.db.boardTask.update({
            where: { id: prior.id, projectId },
            data: { ...data, version: { increment: 1 }, documents: { connect, disconnect } },
          })
        : await this.db.boardTask.create({ data: { ...data, createdBy, documents: { connect } } });

      // Both endpoints can edit a related pair. Invalidate the peer's open form too.
      const old = prior?.related ?? [];
      for (const peerId of new Set([...old, ...dto.related])) {
        if (old.includes(peerId) === dto.related.includes(peerId)) continue;
        const peer = tasks.get(peerId)!;
        const related = peer.related.filter(n => n !== id);
        if (dto.related.includes(peerId)) related.push(id);
        if (related.length > 100) invalidLink();
        await this.db.boardTask.update({ where: { id: peerId, projectId }, data: { related, version: { increment: 1 } } });
      }
      for (const title of dto.children ?? []) {
        await this.db.boardTask.create({ data: {
          ...common, createdBy, title: title.trim(), description: '', status: 'backlog', kind: 'task',
          parentId: id, documents: { connect: inherited }, related: [], blockedBy: [],
        } });
      }
      return { id };
    });
  }
}
