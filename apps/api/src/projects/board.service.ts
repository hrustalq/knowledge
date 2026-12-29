import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { BoardTaskInfo, ProjectBoardResponse } from '@knowledge/contracts';
import { LISTED_PAGE } from '../common/listed-page.js';
import { withSubjectLock } from '../common/subject-lock.js';
import { t } from '../i18n/t.js';
import { type AccessScope, visibilityWhere } from '../permissions/access-scope.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { BoardRead, BoardSave } from './board-tools.js';
import type { BoardTaskDto } from './board.dto.js';

const PAGE_SIZE = 25;

export const boardLock = (projectId: string) => `board:${projectId.toLowerCase()}`;

function visiblePages(projectId: string, scope: AccessScope) {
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

@Injectable()
export class BoardService {
  constructor(private readonly db: PrismaService) {}

  private async items(projectId: string, scope: AccessScope, filter?: BoardRead): Promise<BoardTaskInfo[]> {
    const visible = visiblePages(projectId, scope);
    const rows = await this.db.boardTask.findMany({
      where: {
        projectId, id: filter?.taskId, status: filter?.status,
        ...(filter?.documentId && { documents: { some: { ...visible, id: filter.documentId } } }),
      },
      orderBy: { id: 'asc' },
      ...(filter && !filter.taskId && { skip: filter.offset ?? 0, take: PAGE_SIZE + 1 }),
      select: {
        id: true, version: true, title: true, description: true, kind: true, status: true,
        parentId: true, blockedBy: true, related: true, tags: true, area: true, releaseId: true,
        documents: { where: visible, select: { id: true } },
      },
    });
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

  private releases(projectId: string, scope: AccessScope) {
    if (scope.guest) return [];
    return this.db.releaseTag.findMany({
      where: availableReleases(projectId, scope.workspaceId), select: { id: true, name: true }, orderBy: { at: 'desc' },
    });
  }

  async read(projectId: string, scope: AccessScope): Promise<ProjectBoardResponse> {
    const [tasks, documents, releases] = await Promise.all([
      this.items(projectId, scope), this.documents(projectId, scope), this.releases(projectId, scope),
    ]);
    return { tasks, documents, releases };
  }

  async forTool(input: BoardRead, scope: AccessScope) {
    const { projectId, taskId, offset = 0 } = input;
    const [rows, releases] = await Promise.all([this.items(projectId, scope, input), this.releases(projectId, scope)]);
    if (taskId) {
      const task = rows[0];
      if (!task) throw new NotFoundException(t('error.board.missing'));
      const [documents, links] = await Promise.all([
        this.documents(projectId, scope, task.documentIds),
        this.db.boardTask.findMany({
          where: { projectId, OR: [{ parentId: taskId }, { blockedBy: { has: taskId } }] },
          select: { id: true, parentId: true, blockedBy: true }, orderBy: { id: 'asc' },
        }),
      ]);
      return {
        projectId, task, documents, releases,
        children: links.filter(x => x.parentId === taskId).map(x => x.id),
        blocks: links.filter(x => x.blockedBy.includes(taskId)).map(x => x.id),
      };
    }
    const tasks = rows.slice(0, PAGE_SIZE).map(({ description: _description, ...task }) => task);
    return { projectId, tasks, releases, nextOffset: rows.length > PAGE_SIZE ? offset + PAGE_SIZE : null };
  }

  /** Partial agent edits keep every omitted field and use the same version gate as the form. */
  async saveFromTool(input: BoardSave, scope: AccessScope) {
    const { projectId, taskId, version, unlinkDocumentIds, ...patch } = input;
    if ((taskId == null) !== (version == null)) throw new BadRequestException(t('error.board.stale'));
    if (taskId && version) {
      const [task] = await this.items(projectId, scope, { projectId, taskId });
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
