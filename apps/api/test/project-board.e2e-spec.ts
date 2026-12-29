import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaService } from '../src/prisma/prisma.service.js';
import { ReadCache } from '../src/cache/read-cache.service.js';
import { systemScope } from '../src/permissions/access-scope.js';
import { BoardService } from '../src/projects/board.service.js';
import type { BoardTaskDto } from '../src/projects/board.dto.js';

const db = createPrismaService();
const entries = new Map<string, string>();
const redis = {
  mget: async (...keys: string[]) => keys.map(key => entries.get(key) ?? null),
  pipeline: () => ({
    set: (key: string, value: string) => entries.set(key, value),
    exec: async () => [],
  }),
};
const cache = new ReadCache({ get: () => true } as never, { client: redis } as never);
const board = new BoardService(db, cache);
const workspaceId = randomUUID();
const scope = { ...systemScope(workspaceId), readOnly: false };
const project = randomUUID();
const other = randomUUID();
const lanes = randomUUID();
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
    await db.boardTask.deleteMany({ where: { projectId: { in: [project, other, lanes] } } });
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
    expect((await board.forTool({ projectId: project, taskId }, scope)).releases).toEqual([{ id: tag.id, name: tag.name }]);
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

  it('filters by lanes, open blockers, pages, area and tag the same way for REST, chat and MCP', async () => {
    const page = randomUUID();
    await db.project.create({ data: { id: lanes, workspaceId, name: lanes } });
    await db.document.create({ data: { id: page, workspaceId, projectId: lanes, title: 'Brief', restrictedBy: [page] } });
    const make = (patch: Partial<BoardTaskDto>) => board.save(lanes, scope, { ...task, area: '', tags: [], ...patch });
    const open = await make({ title: 'Open blocker', status: 'in-progress' });
    const closed = await make({ title: 'Closed blocker', status: 'done' });
    const waiting = await make({ title: 'Waiting', blockedBy: [open.id, closed.id], area: 'Billing', tags: ['api'], documentIds: [page] });
    const free = await make({ title: 'Free', blockedBy: [closed.id], area: 'billing', status: 'review' });
    const ids = (tasks: { id: number }[]) => tasks.map(x => x.id);
    const list = (filter: object) => board.forTool({ projectId: lanes, ...filter }, scope);

    expect(ids((await list({ blocked: true })).tasks)).toEqual([waiting.id]);
    expect(ids((await list({ blocked: false })).tasks)).toEqual([open.id, closed.id, free.id]);
    expect(ids((await list({ status: ['review', 'in-progress'] })).tasks)).toEqual([open.id, free.id]);
    expect(ids((await list({ area: 'BILLING' })).tasks)).toEqual([waiting.id, free.id]);
    expect(ids((await list({ area: '' })).tasks)).toEqual([open.id, closed.id]);
    expect(ids((await list({ tag: 'api', hasDocuments: true })).tasks)).toEqual([waiting.id]);
    expect(ids((await list({ documentId: page, blocked: true, status: 'ready' })).tasks)).toEqual([waiting.id]);
    expect(ids((await list({ hasDocuments: false })).tasks)).toEqual([open.id, closed.id, free.id]);

    // Compact rows: no description, a page count, empty fields gone, the open blocker marked.
    const all = await list({});
    expect(all.total).toBe(4);
    expect(await list({ limit: 0, blocked: true })).toEqual({ projectId: lanes, total: 1, tasks: [], nextOffset: null });
    expect(await list({ limit: 1, offset: 1 })).toMatchObject({ total: 4, tasks: [{ id: closed.id }], nextOffset: 2 });
    expect(all.tasks.find(x => x.id === waiting.id)).toEqual({
      id: waiting.id, version: 1, title: 'Waiting', kind: 'task', status: 'ready',
      blockedBy: [open.id, closed.id], blocked: true, area: 'Billing', tags: ['api'], documents: 1,
    });
    expect(all.tasks.find(x => x.id === free.id)).not.toHaveProperty('blocked');
    expect(all).not.toHaveProperty('releases');
    expect((await list({ status: 'done' })).total).toBe(1);
    expect((await board.forTool({ projectId: lanes, taskId: waiting.id }, scope)).task).toMatchObject({ blocked: true, description: task.description });

    // A page the reader cannot open neither matches nor counts.
    const limited = { ...scope, bypass: false, denied: new Set([page]) };
    expect((await board.forTool({ projectId: lanes, hasDocuments: true }, limited)).tasks).toEqual([]);
    expect((await board.read(lanes, limited, { hasDocuments: false })).tasks).toHaveLength(4);
    expect(ids((await board.read(lanes, scope, { blocked: true, area: 'billing' })).tasks)).toEqual([waiting.id]);
    const workspace = await board.workspace(scope, undefined, { status: ['review'], blocked: false, area: 'billing' });
    expect(ids(workspace.tasks)).toEqual([free.id]);
    expect(ids((await board.workspace(scope, lanes, { tag: 'api' })).tasks)).toEqual([waiting.id]);
    // The other cases count this workspace's projects and tasks.
    await db.boardTask.deleteMany({ where: { projectId: lanes } });
    await db.document.delete({ where: { id: page } });
    await db.project.delete({ where: { id: lanes } });
  });

  it('paginates filtered tool results without exposing inaccessible documents', async () => {
    const args = { projectId: other, title: 'Batch', children: Array.from({ length: 25 }, (_, i) => 'Task ' + i) };
    await board.saveFromTool(args, scope);
    const first = await board.forTool({ projectId: other, status: 'backlog' }, scope);
    expect(first.tasks).toHaveLength(25);
    expect(first.nextOffset).toBe(25);
    expect(first.total).toBe(26);
    const last = await board.forTool({ projectId: other, status: 'backlog', offset: 25 }, scope);
    expect(last.tasks).toMatchObject([{ title: 'Task 24' }]);
    expect(last.nextOffset).toBeNull();
    const limited = { ...scope, bypass: false, denied: new Set([doc]) };
    expect((await board.forTool({ projectId: project, documentId: doc }, limited)).tasks).toEqual([]);
  });

  it('shortens dense tool pages and resumes without losing or repeating tasks', async () => {
    const projectId = other;
    await board.saveFromTool({
      projectId, title: 'Dense', area: 'Dense', description: 'x'.repeat(16000),
      tags: Array.from({ length: 32 }, (_, i) => String(i).padStart(48, 'a')),
      children: Array.from({ length: 12 }, (_, i) => 'Dense ' + i),
    }, scope);
    const titles = [];
    let offset = 0;
    while (offset < 13) {
      const page = await board.forTool({ projectId, area: 'Dense', offset }, scope);
      expect(JSON.stringify(page).length).toBeLessThan(12500);
      expect(page.tasks.length).toBeGreaterThan(0);
      titles.push(...page.tasks.map(task => task.title));
      offset += page.tasks.length;
      expect(page.nextOffset).toBe(offset < 13 ? offset : null);
    }
    expect(titles).toEqual(['Dense', ...Array.from({ length: 12 }, (_, i) => 'Dense ' + i)]);
  });

  it('shares only versioned task fields across filters, never project access, sources or pins', async () => {
    const { id } = await board.save(project, scope, { ...task, documentIds: [doc] });
    const all = await board.workspace(scope);
    expect(new Set(all.tasks.map(x => x.projectId))).toEqual(new Set([project, other]));
    expect(all.tasks.find(x => x.id === id)?.documentIds).toEqual([doc]);
    const key = `cache:${workspaceId}:board-task:${id}:1`;
    expect(JSON.parse(entries.get(key)!)).not.toHaveProperty('documentIds');
    expect(JSON.parse(entries.get(key)!)).not.toHaveProperty('releaseId');
    const filtered = await board.workspace(scope, project);
    expect(filtered.tasks.every(x => x.projectId === project)).toBe(true);
    expect(filtered.projects).toHaveLength(2);
    const guest = { ...scope, guest: true, bypass: false, granted: new Set([project]), denied: new Set([doc]) };
    const shared = await board.workspace(guest);
    expect(shared.projects).toMatchObject([{ id: project, editable: false }]);
    expect(shared.tasks.find(x => x.id === id)?.documentIds).toEqual([]);
    expect(shared.releases).toEqual([]);
    expect((await board.workspace(guest, other)).tasks).toEqual([]);
    expect((await board.workspace({ ...guest, granted: new Set([doc]) })).tasks).toEqual([]);
    expect((await board.workspace(systemScope(randomUUID()))).tasks).toEqual([]);
    await board.saveFromTool({ projectId: project, taskId: id, version: 1, title: 'Updated' }, scope);
    expect((await board.workspace(scope)).tasks.find(x => x.id === id)).toMatchObject({ title: 'Updated', version: 2 });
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
