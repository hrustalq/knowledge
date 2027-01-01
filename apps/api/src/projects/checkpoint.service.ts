import { isDeepStrictEqual } from 'node:util';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type ConnectorWorkItem } from '@prisma/client';
import type { CheckpointNote, TaskCheckpointResponse } from '@knowledge/contracts';
import type { Principal } from '../auth/principal.js';
import { LISTED_PAGE } from '../common/listed-page.js';
import { withSubjectLock } from '../common/subject-lock.js';
import { t } from '../i18n/t.js';
import { canSeeProject, visibilityWhere, type AccessScope } from '../permissions/access-scope.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { boardLock } from './board.service.js';
import type { CheckpointSave, CheckpointTarget } from './checkpoint-tools.js';

interface Snapshot {
  note: CheckpointNote;
  taskVersion?: number;
  trackerUpdatedAt?: string;
  trackerDocumentId?: string;
  pages: { id: string; revisionId: string | null }[];
  proposal?: { id: string; status: string };
}

/** A project-narrowed credential cannot open a different project's personal handoff. */
export function requireCheckpointProject(principal: Principal, projectId: string) {
  const pins = principal.apiKey?.projectIds;
  if (pins?.length && !pins.includes(projectId.toLowerCase())) throw new NotFoundException();
}

function invalid(): never {
  throw new BadRequestException(t('error.checkpoint.invalid'));
}

export function hasSingleCheckpointTarget({ taskId, workId, workItemId, connectorId }: CheckpointTarget) {
  return [taskId, workId, workItemId].filter(Boolean).length === 1 && !!workItemId === !!connectorId;
}

function key(scope: AccessScope, target: CheckpointTarget) {
  if (!hasSingleCheckpointTarget(target)) invalid();
  const { taskId, workId, workItemId } = target;
  let workKey = 'work:' + workId;
  if (taskId) workKey = 'task:' + taskId;
  if (workItemId) workKey = 'tracker:' + workItemId.toLowerCase();
  const audience = target.audience === 'project' ? 'project' : scope.userId;
  return { projectId: target.projectId, workspaceId: scope.workspaceId, workKey, audience };
}

function change(before?: string | number, now?: string | number) {
  if (before === undefined || now === undefined) return 'unknown';
  return before === now ? 'same' : 'changed';
}

/** Exact lookups only. A project role never grants access to another person's private checkpoint. */
@Injectable()
export class CheckpointService {
  constructor(private readonly db: PrismaService) {}

  private async project(scope: AccessScope, projectId: string) {
    if (scope.guest) throw new ForbiddenException();
    const project = await this.db.project.findFirst({
      where: { id: projectId, workspaceId: scope.workspaceId }, select: { id: true, restricted: true },
    });
    if (!project || !canSeeProject(scope, project)) throw new NotFoundException();
  }

  async candidates(scope: AccessScope, projectId: string, query: string) {
    await this.project(scope, projectId);
    if (!query.trim()) invalid();
    return this.db.boardTask.findMany({
      where: { projectId, status: { not: 'done' }, title: { contains: query.trim(), mode: 'insensitive' } },
      select: { id: true, title: true }, take: 5, orderBy: { id: 'desc' },
    });
  }

  private async task(scope: AccessScope, target: CheckpointTarget, item?: ConnectorWorkItem) {
    const { projectId, taskId, workItemId } = target;
    await this.project(scope, projectId);
    if (workItemId && (!item || item.id !== workItemId.toLowerCase() || item.workspaceId !== scope.workspaceId ||
        item.connectorId !== target.connectorId?.toLowerCase())) throw new NotFoundException();
    if (!taskId) return;
    const task = await this.db.boardTask.findFirst({
      where: { projectId, id: taskId }, select: { id: true, version: true, status: true, title: true, blockedBy: true },
    });
    if (!task) throw new NotFoundException(t('error.board.missing'));
    if (!task.blockedBy.length) return task;
    const open = await this.db.boardTask.findMany({
      where: { projectId, id: { in: task.blockedBy }, status: { not: 'done' } }, select: { id: true },
    });
    return { ...task, blockedBy: open.map(b => b.id) };
  }

  private async pages(scope: AccessScope, target: CheckpointTarget, ids?: string[]) {
    if (!ids && !target.taskId) return [];
    if (ids && !ids.length) return [];
    const selection = ids ? { id: { in: ids } } : { boardTasks: { some: { id: target.taskId } } };
    const pages = await this.db.document.findMany({
      where: {
        workspaceId: scope.workspaceId, projectId: target.projectId, archivedAt: null,
        ...LISTED_PAGE, ...visibilityWhere(scope),
        ...selection,
      },
      select: {
        id: true, title: true, defaultBranch: true,
        branches: { where: { restricted: false }, select: { name: true, headRevisionId: true } },
      },
      orderBy: { id: 'asc' }, take: 2,
    });
    return pages.map(({ id, title, defaultBranch, branches }) => ({
      id, title, revisionId: branches.find(b => b.name === defaultBranch)?.headRevisionId ?? null,
    }));
  }

  private async proposal(scope: AccessScope, projectId: string, id?: string) {
    if (!id) return;
    return await this.db.mergeRequest.findFirst({
      where: {
        id, sourceBranch: { restricted: false },
        document: { projectId, workspaceId: scope.workspaceId, archivedAt: null, ...visibilityWhere(scope) },
      },
      select: { id: true, status: true },
    }) ?? undefined;
  }

  private async sources(scope: AccessScope, target: CheckpointTarget, ids?: string[], proposalId?: string) {
    const [pages, proposal] = await Promise.all([
      this.pages(scope, target, ids), this.proposal(scope, target.projectId, proposalId),
    ]);
    if ((ids && pages.length !== ids.length) || (proposalId && !proposal)) return;
    return { pages, proposal };
  }

  async read(scope: AccessScope, target: CheckpointTarget, item?: ConnectorWorkItem): Promise<TaskCheckpointResponse> {
    const where = key(scope, target);
    const task = await this.task(scope, target, item);
    const row = await this.db.taskCheckpoint.findFirst({ where, orderBy: { version: 'desc' } });
    const saved = row?.content as unknown as Snapshot | null;
    const out: TaskCheckpointResponse = {
      audience: target.audience ?? 'private', version: row?.version ?? 0, note: null, task, pages: [],
    };
    if (item) out.tracker = { id: item.id, title: item.title, state: item.state, updatedAt: item.updatedAt.toISOString() };
    if (!saved || !row) {
      out.pages = await this.pages(scope, target, item?.documentId ? [item.documentId] : undefined);
      return out;
    }
    const sources = await this.sources(scope, target, saved.pages.map(p => p.id), saved.proposal?.id);
    if (!sources || (saved.trackerDocumentId && saved.trackerDocumentId !== item?.documentId)) {
      if (row.authorId === scope.userId) out.eraseOnly = true;
      else out.version = 0;
      return out;
    }
    if (task && sources.pages.length < 2) {
      const linked = await this.pages(scope, target);
      const more = linked.filter(p => !sources.pages.some(s => s.id === p.id));
      sources.pages.push(...more.slice(0, 2 - sources.pages.length));
    }
    return {
      ...out, ...sources, savedAt: row.createdAt.toISOString(), note: saved.note,
      changes: {
        task: change(saved.taskVersion ?? saved.trackerUpdatedAt, task?.version ?? out.tracker?.updatedAt),
        code: change(saved.note.headSha, target.headSha),
        documents: saved.pages.filter(p => sources.pages.some(now => now.id === p.id && now.revisionId !== p.revisionId)).map(p => p.id),
        ...(saved.proposal && { proposal: saved.proposal.status !== sources.proposal?.status }),
      },
    };
  }

  async save(scope: AccessScope, input: CheckpointSave, agentId?: string, item?: ConnectorWorkItem) {
    if (scope.readOnly || scope.guest || input.workspaceId !== scope.workspaceId) throw new ForbiddenException();
    const where = key(scope, input);
    // Board writes take this same lock. A task cannot advance between the version check and the insert.
    return withSubjectLock(this.db, boardLock(input.projectId), async () => {
      const task = await this.task(scope, input, item);
      if (task?.version !== input.taskVersion) throw new ConflictException(t('error.board.stale'));
      const last = await this.db.taskCheckpoint.findFirst({ where, orderBy: { version: 'desc' } });
      const previous = last?.content as unknown as Snapshot | null;
      let content: Snapshot | null = null;
      if (!input.delete) {
        const { progress, nextAction, tests, ruledOut, files, headSha } = input;
        if (!progress || !nextAction) invalid();
        const ids = input.documentIds ?? (item?.documentId ? [item.documentId] : undefined);
        const sources = await this.sources(scope, input, ids, input.proposalId);
        if (!sources) throw new NotFoundException();
        content = {
          note: { progress, nextAction, tests, ruledOut, files, headSha },
          taskVersion: task?.version, trackerUpdatedAt: item?.updatedAt.toISOString(), trackerDocumentId: item?.documentId ?? undefined,
          pages: sources.pages.map(({ id, revisionId }) => ({ id, revisionId })), proposal: sources.proposal,
        };
      }
      const version = (last?.version ?? 0) + 1;
      if (input.expectedVersion !== version - 1) {
        // JSONB ignores object key order and undefined fields. Only the same author may replay an exact write.
        if (last?.version === input.expectedVersion + 1 && last.authorId === scope.userId &&
            isDeepStrictEqual(last.content, JSON.parse(JSON.stringify(content)))) return { version: last.version };
        throw new ConflictException(t('error.checkpoint.stale'));
      }
      if (previous && !(input.delete && last?.authorId === scope.userId)) {
        const allowed = await this.sources(scope, input, previous.pages.map(p => p.id), previous.proposal?.id);
        if (!allowed || (previous.trackerDocumentId && previous.trackerDocumentId !== item?.documentId)) throw new NotFoundException();
      }
      if (input.delete && !previous) throw new NotFoundException();
      await this.db.taskCheckpoint.create({ data: {
        ...where, version, authorId: scope.userId, agentId, content: content ? content as unknown as Prisma.InputJsonValue : Prisma.DbNull,
      } });
      // Erasure retains just the version marker, so a stale client cannot recreate the note by retrying.
      if (input.delete || version > 20) await this.db.taskCheckpoint.deleteMany({
        where: { ...where, version: { lt: input.delete ? version : version - 19 } },
      });
      return { version };
    });
  }
}
