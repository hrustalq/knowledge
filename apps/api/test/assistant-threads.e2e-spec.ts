import { randomUUID } from 'node:crypto';
import { Reflector } from '@nestjs/core';
import { AssistantController } from '../src/assistant/assistant.controller.js';
import { AccessService } from '../src/auth/access.service.js';
import { AclGuard } from '../src/auth/acl.guard.js';
import { newAccessContext, runInAccessContext } from '../src/auth/access-context.js';
import { DEV_PRINCIPAL } from '../src/auth/principal.js';
import { AccessCacheService } from '../src/permissions/access-cache.service.js';
import { PrismaClient } from '@prisma/client';
import { AssistantThreadsService } from '../src/assistant/assistant-threads.service.js';

describe('assistant conversation history', () => {
  const prisma = new PrismaClient();
  const publish = vi.fn();
  const threads = new AssistantThreadsService(prisma as never, {} as never, {} as never, { publish } as never);
  const workspaceId = randomUUID();
  const owner = randomUUID();
  const list = (archived?: string) => threads.listThreads(workspaceId, owner, { archived });

  afterAll(async () => {
    await prisma.assistantMessage.deleteMany({ where: { thread: { workspaceId } } });
    await prisma.assistantThread.deleteMany({ where: { workspaceId } });
    await prisma.$disconnect();
  });

  it('keeps a rename ahead of a late opening write and restores the sanitized first request on clear', async () => {
    const { thread } = await threads.createThread(workspaceId, owner);
    const opening = await threads.getThreadOrThrow(thread.id);
    await threads.appendMessage(thread.id, 'user', 'Review billing for a@example.org');
    await threads.updateThread(thread.id, { title: 'Pinned' });
    await threads.autoTitle(opening);
    expect((await threads.getThreadOrThrow(thread.id)).title).toBe('Pinned');
    await threads.appendMessage(thread.id, 'user', 'Unrelated follow-up');
    const cleared = await threads.updateThread(thread.id, { title: null });
    expect(cleared.thread.title).toBe('Review billing for');
    expect(publish).toHaveBeenCalledWith({ type: 'assistant.thread.changed', workspaceId, subjectId: thread.id, userId: owner });
    expect(JSON.stringify(publish.mock.calls)).not.toContain('example.org');
    await threads.deleteThread(thread.id);
  });

  async function opened(question: string) {
    const { thread } = await threads.createThread(workspaceId, owner);
    const snapshot = await threads.getThreadOrThrow(thread.id);
    await threads.appendMessage(thread.id, 'user', question);
    await threads.autoTitle(snapshot);
    return snapshot;
  }

  it('spends once across concurrent completions, past a greeting and before a change of topic', async () => {
    const thread = await opened('Привет!');
    const question = 'Почему произошёл сбой индексации?';
    const suggest = vi.fn(async () => 'Причины сбоя индексации');
    await threads.refineTitle(thread, 'Привет!', 'Здравствуйте!', suggest);
    await threads.refineTitle(thread, question, '  ', suggest);
    expect(suggest).not.toHaveBeenCalled();
    await Promise.all([1, 2].map(() => threads.refineTitle(thread, question, 'Ответ', suggest)));
    await threads.refineTitle(thread, 'Review billing changes', 'Reply', suggest);
    expect(suggest).toHaveBeenCalledExactlyOnceWith(question);
    expect(await threads.getThreadOrThrow(thread.id)).toMatchObject({
      title: 'Причины сбоя индексации', titleVersion: 2, titleOrigin: 'generated',
    });
    const renamed = await threads.updateThread(thread.id, { title: 'Pinned' });
    expect(renamed.thread).toMatchObject({ title: 'Pinned', titleVersion: 3 });
    await threads.deleteThread(thread.id);
  });

  it.each(['same', 'clear', 'delete', 'failure', 'invalid'])('discards late results after %s and never retries', async action => {
    const question = 'Check the billing API';
    const thread = await opened(question);
    const suggest = vi.fn(async () => {
      if (action === 'failure') throw new Error('timeout');
      if (action === 'invalid') return null;
      if (action === 'delete') await threads.deleteThread(thread.id);
      else await threads.updateThread(thread.id, { title: action === 'same' ? question : null });
      return 'Review billing API changes';
    });
    const pending = threads.refineTitle(thread, question, 'Reply', suggest);
    if (action === 'failure') await expect(pending).rejects.toThrow('timeout');
    else await pending;
    await threads.refineTitle(thread, 'Change the topic', 'Reply', suggest);
    expect(suggest).toHaveBeenCalledTimes(1);
    const saved = await prisma.assistantThread.findUnique({ where: { id: thread.id } });
    if (action === 'delete') return expect(saved).toBeNull();
    expect(saved?.title).toBe(question);
    if (action === 'same' || action === 'clear') expect(saved?.titleVersion).toBe(2);
    await threads.deleteThread(thread.id);
  });

  it('skips manual, forked and legacy chats, including a rename before completion', async () => {
    const question = 'Review the billing API';
    const thread = await opened(question);
    await threads.updateThread(thread.id, { title: question });
    const fork = await threads.forkThread(thread.id);
    const explicit = await threads.createThread(workspaceId, owner, { title: 'My title' });
    const legacy = await prisma.assistantThread.create({ data: { workspaceId, createdBy: owner } });
    const suggest = vi.fn();
    await threads.refineTitle(thread, question, 'Reply', suggest);
    for (const id of [thread.id, fork.thread.id, explicit.thread.id, legacy.id]) {
      const current = await threads.getThreadOrThrow(id);
      const before = current.title;
      await threads.autoTitle(current);
      await threads.refineTitle(current, question, 'Reply', suggest);
      expect((await threads.getThreadOrThrow(id)).title).toBe(before);
      await threads.deleteThread(id);
    }
    expect(suggest).not.toHaveBeenCalled();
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

  it('keeps only confirmed writes from earlier replies and drops them on rewind', async () => {
    const { thread } = await threads.createThread(workspaceId, randomUUID());
    const reply = await threads.appendMessage(thread.id, 'assistant', 'Review !755', {
      contextUsage: { model: 'test', pin: null, usedTokens: 20, limitTokens: null, estimated: true },
      toolCalls: [
        { tool: 'propose_update', ok: true, label: '!755', arguments: 'private' },
        { tool: 'capture_decision', ok: false, label: '!756', arguments: '' },
        { tool: 'read_merge_request', ok: true, label: '!757', arguments: '' },
      ],
    });
    await threads.appendMessage(thread.id, 'user', 'Next');
    const latest = await threads.getThread(thread.id, undefined, { limit: 1 });
    expect(latest.earlierMergeRequests).toEqual([755]);
    expect((await threads.truncateFrom(thread.id, reply.id)).earlierMergeRequests).toBeUndefined();
  });

  it('checks owner, exclusion and current membership on agent reads even with a warm access cache', async () => {
    const recipient = randomUUID();
    const principal = { ...DEV_PRINCIPAL, mode: 'session' as const, isAdmin: false, userId: owner };
    const coworker = { ...principal, userId: recipient };
    const cache = new AccessCacheService({ get: () => 60_000 } as never);
    const access = new AccessService(prisma as never, { enforce: async () => {} } as never, cache);
    const guard = new AclGuard(new Reflector(), access, {} as never, {} as never, {} as never);
    const { thread } = await threads.createThread(workspaceId, owner);
    const id = thread.id;
    const read = async (who = principal) => prisma.assistantThread.findUnique({
      where: { id, ...await access.agentThreadWhere(who, workspaceId) }, select: { id: true },
    });
    await prisma.workspace.create({ data: { id: workspaceId, name: 'Chat history' } });
    try {
      for (const userId of [owner, recipient]) {
        await prisma.user.create({ data: { id: userId, displayName: 'Member', email: userId + '@example.org' } });
        await prisma.workspaceMember.create({ data: { workspaceId, userId } });
      }
      await prisma.assistantThreadShare.create({ data: { threadId: id, userId: recipient, mode: 'cowork' } });
      await expect(guard.canActivate({
        getHandler: () => AssistantController.prototype.updateThread,
        getClass: () => AssistantController,
        switchToHttp: () => ({ getRequest: () => ({
          principal: coworker, method: 'PATCH', params: { id }, body: { excludedFromAgentSearch: true },
        }) }),
      } as never)).rejects.toMatchObject({ status: 404 });
      expect(await read(coworker)).toBeNull();
      expect(await read()).toEqual({ id });
      await threads.appendMessage(id, 'user', 'Find this decision');
      await threads.updateThread(id, { excludedFromAgentSearch: true });
      await threads.updateThread(id, { archived: true });
      expect(await read()).toBeNull();
      const query = { archived: 'true', search: 'decision' };
      expect((await threads.listThreads(workspaceId, owner, query)).threads).toMatchObject([{ id, excludedFromAgentSearch: true }]);
      expect((await threads.listThreads(workspaceId, recipient, query)).threads[0]).not.toHaveProperty('excludedFromAgentSearch');
      await threads.updateThread(id, { excludedFromAgentSearch: false });
      expect(await read()).toEqual({ id });
      await runInAccessContext(newAccessContext(), async () => {
        await access.requireRole(principal, workspaceId, 'viewer');
        await prisma.workspaceMember.delete({ where: { workspaceId_userId: { workspaceId, userId: owner } } });
        await expect(read()).rejects.toMatchObject({ status: 403 });
      });
    } finally {
      await threads.deleteThread(id);
      await prisma.workspaceMember.deleteMany({ where: { workspaceId } });
      await prisma.user.deleteMany({ where: { id: { in: [owner, recipient] } } });
      await prisma.workspace.delete({ where: { id: workspaceId } });
    }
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

    await threads.updateThread(source.id, { excludedFromAgentSearch: true });
    await threads.updateThread(source.id, { archived: true });
    expect((await list()).threads).toEqual([]);
    expect((await list('true')).threads[0]?.id).toBe(source.id);
    const { thread } = await threads.forkThread(source.id, ids[6]);
    expect(thread).toMatchObject({ archivedAt: null, excludedFromAgentSearch: true, documentId: source.documentId, modelId: source.modelId, createdBy: owner });
    expect((await prisma.assistantThread.findUniqueOrThrow({ where: { id: thread.id } })).privateContextAt).toEqual(source.privateContextAt);
    const copy = await threads.getThread(thread.id);
    expect(copy.messages.map(m => m.content)).toEqual(['0', '1', '2', '3', '4', '5', '6']);
    expect(copy.messages.some(m => ids.includes(m.id))).toBe(false);
    await expect(threads.forkThread(thread.id, ids[0])).rejects.toMatchObject({ status: 404 });
    await expect(threads.getThread(thread.id, undefined, { cursor: ids[0] })).rejects.toMatchObject({ status: 404 });
    const restored = await threads.updateThread(source.id, { archived: false });
    expect(restored.thread.excludedFromAgentSearch).toBe(true);
    expect((await list()).threads).toHaveLength(2);
    const rewind = await threads.truncateFrom(source.id, ids[14]!);
    expect(rewind.removed).toBe(3);
    expect(rewind.nextCursor).toBe(ids[2]);
    expect((await threads.getThread(thread.id)).messages).toEqual(copy.messages);
  });
});
