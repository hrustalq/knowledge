import { randomUUID } from 'node:crypto';
import { createPrismaService } from '../src/prisma/prisma.service.js';
import { AssistantThreadsService } from '../src/assistant/assistant-threads.service.js';
import { AssistantReadToolsService } from '../src/assistant/assistant-read-tools.service.js';
import { AssistantHistoryService } from '../src/assistant/assistant-history.service.js';
import { AccessService } from '../src/auth/access.service.js';
import { DEV_PRINCIPAL } from '../src/auth/principal.js';
import { noAccessCache } from './access-cache-fakes.js';

describe('agent session history', () => {
  const prisma = createPrismaService();
  const access = new AccessService(prisma as never, {} as never, noAccessCache());
  const vectors = { nearest: vi.fn(async (): Promise<{ id: string; score: number }[]> => []) };
  const history = new AssistantHistoryService(prisma as never, access, { scopeFor: async () => ({ bypass: true }) } as never, vectors as never);
  const workspaceId = randomUUID();
  const other = randomUUID();
  const createdBy = randomUUID();
  const ctx = { workspaceId, principal: { ...DEV_PRINCIPAL, userId: createdBy } };
  const at = new Date('2026-10-01T00:00:00Z');
  const base = { workspaceId, createdBy, updatedAt: at };
  const projectId = randomUUID();
  const documentId = randomUUID();
  const [archived, active, hidden, shared, outside] = Array.from({ length: 5 }, () => randomUUID()).sort();
  const ids = Array.from({ length: 11 }, () => randomUUID()).sort();

  beforeAll(async () => {
    await prisma.project.create({ data: { id: projectId, workspaceId, name: 'History' } });
    await prisma.document.create({ data: { id: documentId, projectId, workspaceId, title: 'Queue' } });
    await prisma.assistantThread.createMany({ data: [
      { ...base, id: archived, title: 'Old decisions', archivedAt: at, documentId },
      { ...base, id: active, title: 'Queue %_proposal' },
      { ...base, id: hidden, title: 'Queue hidden', excludedFromAgentSearch: true },
      { ...base, id: shared, title: 'Queue shared', createdBy: randomUUID() },
      { ...base, id: outside, title: 'Queue elsewhere', workspaceId: other },
    ] });
    await prisma.assistantThreadShare.create({ data: { threadId: shared, userId: createdBy, mode: 'cowork' } });
    await prisma.assistantMessage.createMany({ data: ids.map((id, index) => ({
      id, threadId: archived, role: 'assistant', createdAt: at,
      content: index === 5 ? 'x'.repeat(500) + 'QUEUE rejected ' + 'y'.repeat(3000) : 'Other ' + index,
      toolCalls: [{ arguments: 'private tool payload' }], contextUsage: { agentKey: 'reviewer', pin: 'internal model' },
    })) });
  });

  afterAll(async () => {
    await prisma.assistantMessage.deleteMany({ where: { thread: { workspaceId } } });
    await prisma.assistantThread.deleteMany({ where: { workspaceId: { in: [workspaceId, other] } } });
    await prisma.document.deleteMany({ where: { id: documentId } });
    await prisma.project.deleteMany({ where: { id: projectId } });
    await prisma.$disconnect();
  });

  it('uses visible rows for tied pages, dates, archive state and literal title or older message matches', async () => {
    const first = await history.sessions(ctx, { query: 'queue', limit: 1 });
    expect(first).toMatchObject({ sessions: [{ threadId: active, messageId: null, archived: false }], nextCursor: active });
    const next = await history.sessions(ctx, { query: 'queue', cursor: first.nextCursor!, limit: 1 });
    expect(next).toMatchObject({ sessions: [{ threadId: archived, messageId: ids[5], archived: true }], nextCursor: null });
    expect(next.sessions[0].excerpt).toContain('QUEUE rejected');
    expect(next.sessions[0].excerpt.length).toBeLessThanOrEqual(320);
    expect((await history.sessions(ctx)).sessions.map(s => s.threadId)).toEqual([active, archived]);
    expect((await history.sessions(ctx, { status: 'active', query: '%_' })).sessions).toEqual(first.sessions);
    expect(await history.sessions(ctx, { query: 'queue', status: 'archived', from: at, projectId, agentKey: 'reviewer' })).toEqual(next);
    for (const filter of [{ to: at }, { agentKey: 'unknown' }, { projectId: randomUUID() }, { cursor: hidden }, { query: 'private tool' }]) {
      expect(await history.sessions(ctx, filter)).toEqual({ sessions: [], nextCursor: null });
    }
    expect((await history.sessions({ ...ctx, currentThreadId: archived })).sessions).toEqual(first.sessions);
  });

  it('returns only bounded prose around the anchor and leaves the source intact', async () => {
    const window = await history.read(ctx, archived, ids[5]);
    expect(await history.citation(ctx.principal, archived, ids[5])).toEqual(window);
    await expect(history.citation(ctx.principal, shared, ids[5])).rejects.toMatchObject({ status: 404 });
    await expect(history.citation(ctx.principal, active, ids[5])).rejects.toMatchObject({ status: 404 });
    expect(window.messages.map(m => m.messageId)).toEqual(ids.slice(2, 9));
    expect(window.messages[3].content).toHaveLength(2000);
    expect(JSON.stringify(window)).not.toMatch(/private tool|internal model/);
    expect((await history.read(ctx, archived)).messages.map(m => m.messageId)).toEqual(ids.slice(-7));
    expect(await prisma.assistantThread.findUnique({ where: { id: archived } })).toMatchObject({ archivedAt: at, updatedAt: at });
    for (const id of [active, shared, hidden, outside]) {
      await expect(history.read(ctx, id, ids[5])).rejects.toMatchObject({ status: 404 });
    }
    await expect(history.read({ ...ctx, currentThreadId: archived }, archived)).rejects.toMatchObject({ status: 404 });
  });

  it('discards a result excluded between selection and return', async () => {
    const check = access.agentThreadWhere.bind(access);
    const spy = vi.spyOn(access, 'agentThreadWhere').mockImplementationOnce(check).mockImplementationOnce(async (...args) => {
      await prisma.assistantThread.update({ where: { id: active }, data: { excludedFromAgentSearch: true } });
      return check(...args);
    });
    try {
      expect(await history.sessions(ctx, { query: 'proposal' })).toEqual({ sessions: [], nextCursor: null });
    } finally {
      spy.mockRestore();
      await prisma.assistantThread.update({ where: { id: active }, data: { excludedFromAgentSearch: false, updatedAt: at } });
    }
  });

  it('checks direct dispatch and serializes a private result against sharing, including later forks', async () => {
    const threads = new AssistantThreadsService(prisma, {} as never, {} as never, { publish: vi.fn() } as never);
    const tools = Object.assign(Object.create(AssistantReadToolsService.prototype), { prisma, history, access });
    const recipient = randomUUID();
    const { thread } = await threads.createThread(workspaceId, createdBy);
    const session = { threadId: thread.id, seal: () => threads.markPrivatePackage(thread.id, createdBy) };
    const call = (context: object) => tools.execute('search_sessions', { query: 'queue' }, { ...ctx, ...context });
    await prisma.workspace.create({ data: { id: workspaceId, name: 'Sessions' } });
    try {
      await prisma.user.create({ data: { id: recipient, displayName: 'Member', email: recipient + '@example.org' } });
      await prisma.workspaceMember.create({ data: { workspaceId, userId: recipient } });
      for (const context of [{}, { session, audience: {} }, { session, channel: 'agent' }, { session, channel: 'chat' },
        { session: { ...session, threadId: shared } }]) {
        expect(await call(context)).toMatchObject({ ok: false });
      }
      const race = await call({ session: { ...session, seal: async () => {
        await threads.shareThread(thread.id, recipient, 'cowork');
        await session.seal();
      } } });
      expect(race.ok).toBe(false);
      expect(race.content).not.toContain('Old decisions');
      expect((await call({ session })).ok).toBe(false);
      await threads.shareThread(thread.id, recipient, null);
      const result = await call({ session });
      expect(result.content).toContain('Old decisions');
      expect(result.content).toContain('Queue %_proposal');
      expect(result.content).not.toMatch(/hidden|elsewhere|shared/);
      const fork = await threads.forkThread(thread.id);
      for (const id of [thread.id, fork.thread.id]) {
        await expect(threads.shareThread(id, recipient, 'cowork')).rejects.toMatchObject({ status: 409 });
      }
      await threads.deleteThread(fork.thread.id);
    } finally {
      await threads.deleteThread(thread.id);
      await prisma.workspaceMember.deleteMany({ where: { workspaceId } });
      await prisma.user.deleteMany({ where: { id: recipient } });
      await prisma.workspace.delete({ where: { id: workspaceId } });
    }
  });

  it('caps the page and rejects stale anchors after rewind, exclusion and deletion', async () => {
    const rows = Array.from({ length: 22 }, () => ({ ...base, id: randomUUID(), title: 'Temporary' }));
    await prisma.assistantThread.createMany({ data: rows });
    expect((await history.sessions(ctx, { query: 'temporary', limit: 500 })).sessions).toHaveLength(20);
    const threadId = rows[0].id;
    const data = { threadId, role: 'user', content: 'To rewind' };
    const anchor = await prisma.assistantMessage.create({ data });
    await prisma.assistantMessage.delete({ where: { id: anchor.id } });
    await expect(history.read(ctx, threadId, anchor.id)).rejects.toMatchObject({ status: 404 });
    const second = await prisma.assistantMessage.create({ data });
    await prisma.assistantThread.update({ where: { id: threadId }, data: { excludedFromAgentSearch: true } });
    await expect(history.read(ctx, threadId, second.id)).rejects.toMatchObject({ status: 404 });
    await prisma.assistantMessage.delete({ where: { id: second.id } });
    await prisma.assistantThread.delete({ where: { id: threadId } });
    await expect(history.read(ctx, threadId, second.id)).rejects.toMatchObject({ status: 404 });
  });
});
