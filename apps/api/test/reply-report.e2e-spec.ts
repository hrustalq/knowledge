import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { expect, it } from 'vitest';
import type { Principal } from '../src/auth/principal.js';
import { AnswerFeedbackService } from '../src/feedback/answer-feedback.service.js';
import { FeedbackDatasetService } from '../src/feedback/feedback-dataset.service.js';

it('keeps the report trace after a vote is changed, retracted and the original chat is removed', async () => {
  const prisma = new PrismaClient();
  const workspaceId = randomUUID();
  const principal = { userId: randomUUID() } as Principal;
  const feedback = new AnswerFeedbackService(prisma as never, { get: () => true } as never);
  const dataset = new FeedbackDatasetService(prisma as never);
  try {
    const thread = await prisma.assistantThread.create({ data: { workspaceId, createdBy: principal.userId } });
    const threadId = thread.id;
    await prisma.assistantMessage.create({ data: { threadId, role: 'user', content: 'When?' } });
    const reply = await prisma.assistantMessage.create({ data: { threadId, role: 'assistant', content: 'Tuesday' } });
    await feedback.vote(reply.id, principal, { rating: 'up' });
    const report = await feedback.report(reply.id, principal, { comment: 'Wrong date' });
    expect((await feedback.ownVotes([reply.id], principal.userId)).get(reply.id)?.rating).toBe('up');
    await feedback.vote(reply.id, principal, { rating: 'down', reason: 'wrong' });
    await feedback.retract(reply.id, principal);
    await prisma.assistantMessage.deleteMany({ where: { threadId } });
    await prisma.assistantThread.delete({ where: { id: threadId } });

    expect((await dataset.list(workspaceId, {})).entries).toMatchObject([{
      id: report.id, kind: 'report', messageId: reply.id, threadId, comment: 'Wrong date', query: 'When?', answerExcerpt: 'Tuesday',
    }]);
    expect((await dataset.list(randomUUID(), { kind: 'report' })).entries).toEqual([]);
  } finally {
    await prisma.answerFeedback.deleteMany({ where: { workspaceId } });
    await prisma.assistantMessage.deleteMany({ where: { thread: { workspaceId } } });
    await prisma.assistantThread.deleteMany({ where: { workspaceId } });
    await prisma.$disconnect();
  }
});
