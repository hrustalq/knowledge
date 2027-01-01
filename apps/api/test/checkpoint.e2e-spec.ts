import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaService } from '../src/prisma/prisma.service.js';
import { systemScope } from '../src/permissions/access-scope.js';
import { CheckpointService } from '../src/projects/checkpoint.service.js';

const db = createPrismaService();
const service = new CheckpointService(db);
const workspaceId = randomUUID();
const projectId = randomUUID();
const other = randomUUID();
const doc = randomUUID();
const author = { ...systemScope(workspaceId), userId: randomUUID(), readOnly: false };
const reader = { ...author, userId: randomUUID(), bypass: false };
const work = { workspaceId, projectId, workId: 'standalone/12' };
const note = { progress: 'First import resolved', nextAction: 'Check the other folder', expectedVersion: 0 };
const task = { projectId, title: 'Import', description: '', kind: 'task', status: 'ready', area: '', createdBy: author.userId };
let taskId: number;
let sibling: number;

describe('checkpoint isolation in PostgreSQL', () => {
  beforeAll(async () => {
    await db.project.createMany({ data: [projectId, other].map(id => ({ id, workspaceId, name: id })) });
    await db.document.create({ data: { id: doc, workspaceId, projectId, title: 'Spec', restrictedBy: [doc] } });
    await db.documentBranch.create({ data: { name: 'main', documentId: doc, headRevisionId: randomUUID() } });
    sibling = (await db.boardTask.create({ data: task })).id;
    taskId = (await db.boardTask.create({ data: { ...task, blockedBy: [sibling], documents: { connect: { id: doc } } } })).id;
  });
  afterAll(async () => {
    await db.boardTask.deleteMany({ where: { projectId } });
    await db.mergeRequest.deleteMany({ where: { documentId: doc } });
    await db.documentBranch.deleteMany({ where: { documentId: doc } });
    await db.document.deleteMany({ where: { workspaceId } });
    await db.project.deleteMany({ where: { workspaceId } });
    expect(await db.taskCheckpoint.count({ where: { workspaceId } })).toBe(0);
    await db.$disconnect();
  });

  it('returns only matching active choices and never guesses a sibling, owner, project or audience', async () => {
    const target = { workspaceId, projectId, taskId };
    expect(await service.candidates(author, projectId, 'import')).toEqual([
      { id: taskId, title: 'Import' }, { id: sibling, title: 'Import' },
    ]);
    expect(await service.read(author, target)).toMatchObject({
      note: null, version: 0, task: { blockedBy: [sibling] }, pages: [{ id: doc, title: 'Spec' }],
    });
    const input = { ...target, ...note, taskVersion: 1, headSha: 'a'.repeat(40) };
    expect(await service.save(author, input)).toEqual({ version: 1 });
    expect(await service.save(author, input)).toEqual({ version: 1 });
    expect((await service.read(author, { ...target, taskId: sibling })).note).toBeNull();
    expect((await service.read(reader, target)).note).toBeNull();
    expect((await service.read(author, { ...target, audience: 'project' })).note).toBeNull();
    await expect(service.read(author, { ...target, projectId: other })).rejects.toMatchObject({ status: 404 });
    await expect(service.read({ ...author, workspaceId: randomUUID() }, target)).rejects.toMatchObject({ status: 404 });
    await expect(service.read({ ...reader, guest: true }, target)).rejects.toMatchObject({ status: 403 });
    await expect(service.save({ ...author, readOnly: true }, input)).rejects.toMatchObject({ status: 403 });
    await expect(service.save(author, { ...input, taskVersion: 2, expectedVersion: 1 })).rejects.toMatchObject({ status: 409 });
    await db.boardTask.update({ where: { id: taskId }, data: { version: 2, status: 'done' } });
    await db.documentBranch.updateMany({ where: { documentId: doc }, data: { headRevisionId: randomUUID() } });
    expect(await service.read(author, { ...target, headSha: 'b'.repeat(40) })).toMatchObject({
      changes: { documents: [doc], code: 'changed', task: 'changed' }, task: { version: 2, status: 'done' },
    });
    expect(await service.candidates(author, projectId, 'Import')).toEqual([{ id: sibling, title: 'Import' }]);
  });

  it('isolates shared work, suppresses inaccessible sources and rejects a hidden replacement', async () => {
    const target = { ...work, audience: 'project' as const };
    const input = { ...target, ...note, documentIds: [doc] };
    await service.save(author, input);
    expect((await service.read(reader, target)).note).toMatchObject({ progress: note.progress });
    expect((await service.read(reader, work)).note).toBeNull();
    const restricted = { ...reader, denied: new Set([doc]) };
    expect(await service.read(restricted, target)).toMatchObject({ pages: [], note: null, version: 0 });
    await expect(service.save(restricted, { ...target, ...note, expectedVersion: 1 })).rejects.toMatchObject({ status: 404 });
    await expect(service.save(restricted, { ...input, audience: 'private' })).rejects.toMatchObject({ status: 404 });
    await expect(service.save(author, { ...input, projectId: other })).rejects.toMatchObject({ status: 404 });
  });

  it('tracks a pending proposal separately and suppresses a private source branch', async () => {
    const source = await db.documentBranch.create({ data: { documentId: doc, name: 'draft' } });
    const main = await db.documentBranch.findFirstOrThrow({ where: { name: 'main', documentId: doc } });
    const proposal = await db.mergeRequest.create({ data: {
      documentId: doc, sourceBranchId: source.id, targetBranchId: main.id, title: 'Change', authorId: author.userId,
    } });
    const target = { ...work, workId: 'proposal', audience: 'project' as const };
    await service.save(author, { ...target, ...note, proposalId: proposal.id });
    expect(await service.read(reader, target)).toMatchObject({
      proposal: { id: proposal.id, status: 'open' }, pages: [], changes: { proposal: false },
    });
    await db.mergeRequest.update({ where: { id: proposal.id }, data: { status: 'closed' } });
    expect(await service.read(reader, target)).toMatchObject({ changes: { proposal: true } });
    await db.documentBranch.update({ where: { id: source.id }, data: { restricted: true } });
    expect((await service.read(reader, target)).note).toBeNull();
  });

  it('compares a scoped issue projection and withholds notes after detachment', async () => {
    const target = { projectId, workspaceId, connectorId: randomUUID(), workItemId: randomUUID() };
    const item = {
      id: target.workItemId, workspaceId, connectorId: target.connectorId, title: 'Import', state: 'open',
      documentId: doc, updatedAt: new Date(0),
    };
    await service.save(author, { ...target, ...note }, undefined, item as never);
    const updated = { ...item, updatedAt: new Date(1), state: 'closed' };
    expect(await service.read(author, target, updated as never)).toMatchObject({
      tracker: { state: 'closed' }, pages: [{ id: doc }], changes: { task: 'changed', code: 'unknown' },
    });
    expect(await service.read(author, target, { ...updated, documentId: null } as never)).toMatchObject({ note: null, eraseOnly: true });
    await expect(service.read(author, target)).rejects.toMatchObject({ status: 404 });
  });

  it('serializes competing saves, bounds retained versions and erases without permitting stale retries', async () => {
    const writes = await Promise.allSettled(['A', 'B'].map(progress => service.save(author, { ...work, ...note, progress })));
    expect(writes.filter(w => w.status === 'fulfilled')).toHaveLength(1);
    expect(writes.find(w => w.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
    for (let i = 1; i < 22; i++) await service.save(author, { ...work, ...note, expectedVersion: i });
    const where = { projectId, workKey: 'work:' + work.workId, audience: author.userId };
    expect(await db.taskCheckpoint.count({ where })).toBe(20);
    const erase = { ...work, expectedVersion: 22, delete: true };
    expect(await service.save(author, erase)).toEqual({ version: 23 });
    expect(await service.save(author, erase)).toEqual({ version: 23 });
    expect(await db.taskCheckpoint.findMany({ where })).toMatchObject([{ version: 23, content: null }]);
    await expect(service.save(author, { ...work, ...note })).rejects.toMatchObject({ status: 409 });
    expect(await service.read(author, work)).toMatchObject({ version: 23, note: null });
  });
});
