import { expect, it } from 'vitest';
import { DocumentThreadsService } from '../src/documents/document-threads.service.js';
import { MergeRequestThreadsService } from '../src/documents/merge-request-threads.service.js';
import { renderAnswer, runReply } from '../src/documents/mention-replies.service.js';

const calls = '<|DSML|tool_calls><|DSML|invoke name="search_knowledge"></|DSML|invoke></|DSML|tool_calls>';

it('keeps the specialist answer following a tool block', () => {
  expect(renderAnswer(calls + '{"summary":"Review","issues":[{"message":"Missing source"}]}'))
    .toBe('Review\n\n- Missing source');
});

it('renders a reviewer proposal as a suggestion after the explanation', () => {
  expect(renderAnswer('{"summary":"Be specific.","suggestion":"Retry up to three times."}'))
    .toBe('Be specific.\n\n```suggestion\nRetry up to three times.\n```')
});

it('removes repeated and unfinished calls while preserving prose', () => {
  expect(renderAnswer(`First. ${calls}<tool_calls>private</tool_calls>Second.<｜DSML｜calls>partial`))
    .toBe('First. Second.');
  expect(renderAnswer('We use DSML and tool_calls.')).toBe('We use DSML and tool_calls.');
});

it('cleans run replies before shortening findings and keeps the link', () => {
  const body = runReply({
    id: 'r', status: 'succeeded', error: null, summary: calls,
    findings: [{ severity: 'warning', title: 'Check', detail: calls.repeat(4) + 'Missing source' }],
  }, 'Reviewer');
  expect(body).toContain('mention.run.noSummary');
  expect(body).toContain('Check: Missing source');
  expect(body).toContain('/settings/ai/runs?run=r');
  expect(body).not.toContain('DSML');
});

it('cleans old agent replies on both thread surfaces and preserves pending and human comments', async () => {
  const createdAt = new Date();
  const comments = [
    { createdAt, agentKey: null, body: calls, pending: false },
    { createdAt, agentKey: 'researcher', body: calls, pending: false },
    { createdAt, agentKey: 'author', body: calls + 'Answer.', pending: false },
    { createdAt, agentKey: 'reviewer', body: '', pending: true },
  ];
  const parent = { findUnique: async () => ({ id: 'p' }) };
  const threads = { findMany: async () => [{ id: 't', createdAt, comments }] };
  const prisma = { document: parent, mergeRequest: parent, documentThread: threads, mergeRequestThread: threads };
  const pages = Object.assign(Object.create(DocumentThreadsService.prototype), { prisma }) as DocumentThreadsService;
  const reviews = Object.assign(Object.create(MergeRequestThreadsService.prototype), {
    prisma, permissions: { visibleDocumentIds: async () => new Set() },
  }) as MergeRequestThreadsService;
  for (const result of [await pages.list('p'), await reviews.list('p', {} as never)]) {
    expect(result.threads[0]!.comments.map(c => c.body)).toEqual([calls, 'mention.failed', 'Answer.', '']);
  }
  expect(comments[1]!.body).toBe(calls);
});
