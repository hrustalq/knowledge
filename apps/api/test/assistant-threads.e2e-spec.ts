import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { AssistantThreadsService } from '../src/assistant/assistant-threads.service.js';

describe('assistant conversation history', () => {
  const prisma = new PrismaClient();
  const threads = new AssistantThreadsService(prisma as never, {} as never, {} as never, {} as never);
  const workspaceId = randomUUID();
  const owner = randomUUID();
  const list = (archived?: string) => threads.listThreads(workspaceId, owner, { archived });

  afterAll(async () => {
    await prisma.assistantMessage.deleteMany({ where: { thread: { workspaceId } } });
    await prisma.assistantThread.deleteMany({ where: { workspaceId } });
    await prisma.$disconnect();
  });

  it('restores sources from outside the newest page and removes them on rewind', async () => {
    const { thread } = await threads.createThread(workspaceId, randomUUID());
    const page = { documentId: randomUUID(), title: 'Updated' };
    const web = { kind: 'web', url: 'https://example.com', site: 'example.com', title: 'Site' };
    const chat = { kind: 'chat', chunkId: randomUUID(), title: 'Team' };
    const ids = Array.from({ length: 4 }, () => randomUUID()).sort();
    const createdAt = new Date();
    await prisma.assistantMessage.createMany({
      data: [[{ ...page, title: 'Old' }, web], [chat], [page], []].map((sources, i) => ({
        id: ids[i], threadId: thread.id, role: 'user', content: String(i), createdAt, sources,
      })),
    });
    const latest = await threads.getThread(thread.id, undefined, { limit: 1 });
    expect(latest.earlierSources).toEqual([web, chat, page]);
    const older = await threads.getThread(thread.id, undefined, { limit: 1, cursor: latest.nextCursor! });
    expect(older.earlierSources).toBeUndefined();
    const rewind = await threads.truncateFrom(thread.id, ids[1]!);
    expect(rewind.earlierSources).toBeUndefined();
    expect(rewind.messages[0].sources).toEqual([{ ...page, title: 'Old' }, web]);
  });

  it('pages timestamp ties, archives and forks an independent private prefix', async () => {
    const source = await prisma.assistantThread.create({
      data: { workspaceId, createdBy: owner, documentId: randomUUID(), modelId: randomUUID(), privateContextAt: new Date() },
    });
    const ids = Array.from({ length: 17 }, () => randomUUID()).sort();
    const createdAt = new Date();
    await prisma.assistantMessage.createMany({
      data: ids.map((id, i) => ({ id, threadId: source.id, role: 'user', content: String(i), createdAt })),
    });
    const newest = await threads.getThread(source.id, undefined, { limit: 5 });
    expect(newest.messages.map(m => m.id)).toEqual(ids.slice(-5));
    const earlier = await threads.getThread(source.id, undefined, { limit: 12, cursor: newest.nextCursor! });
    expect(earlier.messages.map(m => m.id)).toEqual(ids.slice(0, 12));
    expect(earlier.nextCursor).toBeNull();
    expect((await list()).threads[0]?.lastMessagePreview).toBe('16');

    await threads.updateThread(source.id, { archived: true });
    expect((await list()).threads).toEqual([]);
    expect((await list('true')).threads[0]?.id).toBe(source.id);
    const { thread } = await threads.forkThread(source.id, ids[6]);
    expect(thread).toMatchObject({ archivedAt: null, documentId: source.documentId, modelId: source.modelId, createdBy: owner });
    expect((await prisma.assistantThread.findUniqueOrThrow({ where: { id: thread.id } })).privateContextAt).toEqual(source.privateContextAt);
    const copy = await threads.getThread(thread.id);
    expect(copy.messages.map(m => m.content)).toEqual(['0', '1', '2', '3', '4', '5', '6']);
    expect(copy.messages.some(m => ids.includes(m.id))).toBe(false);
    await expect(threads.forkThread(thread.id, ids[0])).rejects.toMatchObject({ status: 404 });
    await expect(threads.getThread(thread.id, undefined, { cursor: ids[0] })).rejects.toMatchObject({ status: 404 });
    await threads.updateThread(source.id, { archived: false });
    expect((await list()).threads).toHaveLength(2);
    const rewind = await threads.truncateFrom(source.id, ids[14]!);
    expect(rewind.removed).toBe(3);
    expect(rewind.nextCursor).toBe(ids[2]);
    expect((await threads.getThread(thread.id)).messages).toEqual(copy.messages);
  });
});
