import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaService } from '../src/prisma/prisma.service.js';
import { systemScope } from '../src/permissions/access-scope.js';
import { BoardService } from '../src/projects/board.service.js';
import type { BoardTaskDto } from '../src/projects/board.dto.js';

const db = createPrismaService();
const board = new BoardService(db);
const workspaceId = randomUUID();
const scope = { ...systemScope(workspaceId), readOnly: false };
const project = randomUUID();
const other = randomUUID();
const doc = randomUUID();
const release = randomUUID();
const task: BoardTaskDto = {
  title: 'Apply a filter', description: 'Only show matching events.', kind: 'task', status: 'ready',
  area: 'Activity', tags: ['web', ' web '], documentIds: [], blockedBy: [], related: [],
};

describe('project board in PostgreSQL', () => {
  beforeAll(async () => {
    await db.project.createMany({ data: [project, other].map(id => ({ id, workspaceId, name: id })) });
    await db.document.create({ data: { id: doc, workspaceId, projectId: project, title: 'Spec', restrictedBy: [doc] } });
    await db.releaseTag.create({ data: { id: release, workspaceId, projectId: project, name: 'v1', createdBy: scope.userId, at: new Date() } });
  });

  afterAll(async () => {
    await db.boardTask.deleteMany({ where: { projectId: { in: [project, other] } } });
    await db.document.deleteMany({ where: { workspaceId } });
    await db.releaseTag.deleteMany({ where: { workspaceId } });
    await db.project.deleteMany({ where: { workspaceId } });
    await db.$disconnect();
  });

  it('creates a linked epic atomically, filters hidden references and preserves them through edits', async () => {
    const { id } = await board.save(project, scope, {
      ...task, kind: 'epic', releaseId: release, documentIds: [doc], children: ['First', 'Second'],
    });
    const read = await board.read(project, scope);
    expect(read.tasks).toHaveLength(3);
    expect(read.tasks[1]).toMatchObject({ parentId: id, documentIds: [doc], tags: ['web'], area: 'Activity', releaseId: release });
    expect(read.tasks[2].title).toBe('Second');
    const limited = { ...scope, bypass: false, denied: new Set([doc]) };
    const filtered = await board.read(project, limited);
    expect(filtered.documents).toEqual([]);
    expect(filtered.tasks.every(x => x.documentIds.length === 0)).toBe(true);
    await expect(board.save(project, limited, { ...task, documentIds: [doc] })).rejects.toThrow('error.board.link');
    await board.save(project, limited, { ...filtered.tasks[0], status: 'review' }, { taskId: id, version: 1 });
    expect((await board.read(project, scope)).tasks[0]).toMatchObject({ documentIds: [doc], status: 'review', version: 2 });
    await expect(board.save(project, scope, task, { taskId: id, version: 1 })).rejects.toThrow('error.board.stale');
    await expect(board.save(project, scope, { ...task, parentId: read.tasks[1].id }, { taskId: id, version: 2 })).rejects.toThrow('error.board.link');
    await db.releaseTag.delete({ where: { id: release } });
    expect((await board.read(project, scope)).tasks[0].releaseId).toBeNull();
  });

  it('keeps newly visible links until explicitly unlinked, and refuses hidden removals', async () => {
    const { id: taskId } = await board.save(project, scope, { ...task, documentIds: [doc] });
    const limited = { ...scope, bypass: false, denied: new Set([doc]) };
    const draft = (await board.read(project, limited)).tasks.find(x => x.id === taskId)!;
    expect(draft.documentIds).toEqual([]);
    await board.save(project, scope, { ...draft, status: 'review' }, { taskId, version: 1 });
    const read = () => board.forTool({ projectId: project, taskId }, scope);
    expect((await read()).task?.documentIds).toEqual([doc]);
    const unlink = { projectId: project, taskId, version: 2, unlinkDocumentIds: [doc] };
    await expect(board.saveFromTool(unlink, limited)).rejects.toThrow('error.board.link');
    await board.saveFromTool(unlink, scope);
    expect((await read()).task?.documentIds).toEqual([]);
  });

  it('keeps workspace release names and pins out of guest reads and guest edits', async () => {
    const tag = await db.releaseTag.create({ data: { workspaceId, name: 'Unannounced', createdBy: scope.userId, at: new Date() } });
    const guest = { ...scope, bypass: false, guest: true, granted: new Set([project]) };
    const { id: taskId } = await board.save(project, scope, { ...task, releaseId: tag.id });
    const read = await board.forTool({ projectId: project, taskId }, guest);
    expect(read.releases).toEqual([]);
    expect(read.task?.releaseId).toBeNull();
    await expect(board.save(project, guest, { ...task, releaseId: tag.id })).rejects.toThrow('error.board.link');
    await board.saveFromTool({ projectId: project, taskId, version: 1, status: 'review' }, guest);
    expect((await board.forTool({ projectId: project, taskId }, scope)).task).toMatchObject({ releaseId: tag.id, status: 'review' });
  });

  it('refuses foreign references and edits, and maintains reciprocal related links', async () => {
    const a = await board.save(project, scope, task);
    const b = await board.save(project, scope, { ...task, related: [a.id] });
    for (const patch of [{ related: [a.id] }, { blockedBy: [a.id] }, { parentId: a.id }, { documentIds: [doc] }, { releaseId: release }]) {
      await expect(board.save(other, scope, { ...task, ...patch })).rejects.toThrow('error.board.link');
    }
    await expect(board.save(other, scope, task, { taskId: a.id, version: 2 })).rejects.toThrow('error.board.missing');
    expect((await board.read(other, scope)).tasks).toEqual([]);
    const read = async (id: number) => (await board.read(project, scope)).tasks.find(x => x.id === id);
    expect((await read(a.id))?.related).toEqual([b.id]);
    await board.save(project, scope, task, { taskId: a.id, version: 2 });
    expect((await read(b.id))?.related).toEqual([]);
  });

  it('applies partial tool edits with version checks and returns linked work by document', async () => {
    const projectId = project;
    const { id: taskId } = await board.saveFromTool({
      projectId, title: 'Scope the change', description: 'Retain this', documentIds: [doc], children: ['Check it'],
    }, scope);
    await expect(board.saveFromTool({ projectId, taskId, status: 'done' }, scope)).rejects.toThrow('error.board.stale');
    await board.saveFromTool({ projectId, taskId, version: 1, status: 'ready' }, scope);
    const detail = await board.forTool({ projectId, taskId }, scope);
    expect(detail.task).toMatchObject({ version: 2, status: 'ready', description: 'Retain this', documentIds: [doc] });
    expect(detail.children).toHaveLength(1);
    const page = await board.forTool({ projectId, documentId: doc, status: 'ready' }, scope);
    expect(page.tasks).toEqual([expect.objectContaining({ id: taskId })]);
    await expect(board.saveFromTool({ projectId, taskId, version: 1, area: 'A' }, scope)).rejects.toThrow('error.board.stale');
    await expect(board.forTool({ projectId: other, taskId }, scope)).rejects.toThrow('error.board.missing');
  });

  it('paginates filtered tool results without exposing inaccessible documents', async () => {
    const args = { projectId: other, title: 'Batch', children: Array.from({ length: 25 }, (_, i) => 'Task ' + i) };
    await board.saveFromTool(args, scope);
    const first = await board.forTool({ projectId: other, status: 'backlog' }, scope);
    expect(first.tasks).toHaveLength(25);
    expect(first.nextOffset).toBe(25);
    const last = await board.forTool({ projectId: other, status: 'backlog', offset: 25 }, scope);
    expect(last.tasks).toMatchObject([{ title: 'Task 24' }]);
    expect(last.nextOffset).toBeNull();
    const limited = { ...scope, bypass: false, denied: new Set([doc]) };
    expect((await board.forTool({ projectId: project, documentId: doc }, limited)).tasks).toEqual([]);
  });

  it('serializes opposing concurrent dependencies so only one succeeds', async () => {
    const a = await board.save(project, scope, task);
    const b = await board.save(project, scope, task);
    const results = await Promise.allSettled([[a, b], [b, a]].map(([from, to]) =>
      board.save(project, scope, { ...task, blockedBy: [to.id] }, { taskId: from.id, version: 1 }),
    ));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(r => r.status === 'rejected')?.reason.message).toBe('error.board.link');
  });
});
