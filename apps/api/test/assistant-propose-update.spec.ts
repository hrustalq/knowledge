import { describe, expect, it, vi } from 'vitest';
import type { ChatCompletionFunctionTool, ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { AssistantClient, type AiCallContext } from '../src/assistant/assistant.client.js';
import { AssistantToolsService } from '../src/assistant/assistant.tools.js';
import { DEV_PRINCIPAL } from '../src/auth/principal.js';
import { parseMarkdown } from '../src/common/frontmatter.js';

const ctx = { principal: DEV_PRINCIPAL, workspaceId: 'ws', mode: 'agent' as const };
const first = { documentId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', markdown: '## First' };
const second = { documentId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', markdown: '## Second' };
const batch = { title: 'Update terms', description: 'Consistent names', pages: [first, second] };
const metadata = { title: batch.title, description: batch.description };

function fixture() {
  const other = { projectId: 'project', defaultBranch: 'main', workspaceId: 'ws', level: 'edit' };
  const findUnique = vi.fn(async ({ where }: { where: { id: string } }) => {
    const id = where.id.toLowerCase();
    const common = { id, projectId: 'project', defaultBranch: 'main', workspaceId: 'ws' };
    if (id === first.documentId) return { ...common, title: 'One' };
    return { ...common, ...other, title: 'Two' };
  });
  const permissions = {
    scopeFor: vi.fn(),
    levelFor: vi.fn(async (_scope, { id }) => id === first.documentId ? 'edit' : other.level),
  };
  const documents = {
    getContent: vi.fn(async (id: string) => ({ revisionId: 'base-' + id, frontmatter: { tags: [id] } })),
    getSource: vi.fn(async (id: string) => ({ markdown: '---\n# comment\n---\n# Original\n', contentType: 'text/markdown', expectedHeadRevisionId: 'base-' + id })),
    createBranch: vi.fn(),
    writeRevision: vi.fn(async (_id: string, _input: { text: string }, _authority: unknown, _user: string) => ({ deduplicated: false })),
  };
  const create = vi.fn(async () => ({ mergeRequest: { mergeRequestId: 'mr', number: 42, pageCount: documents.writeRevision.mock.calls.length } }));
  const withTransaction = vi.fn(async (work: () => Promise<unknown>) => work());
  const svc = Object.create(AssistantToolsService.prototype) as AssistantToolsService;
  Object.assign(svc, {
    documents, permissions,
    access: { requireRole: vi.fn() },
    prisma: { document: { findUnique }, withTransaction },
    mergeRequests: { create },
    logger: { warn: vi.fn() },
    readTools: { definitions: () => [] },
    code: { definitions: () => [] },
  });
  return { svc, other, documents, create, withTransaction, findUnique };
}

// Split plain JSON across deltas and interleave calls by index, as in Chat Completions.
function streamedProposals(rounds: object[][], maxToolCalls = 20) {
  const f = fixture();
  const client = new AssistantClient({ record: vi.fn() } as never);
  const name = 'propose_update';
  const complete = vi.fn(async ({ tools }: { tools?: ChatCompletionFunctionTool[]; messages: ChatCompletionMessageParam[] }) => {
    const calls = tools?.some(t => t.function.name === name) && rounds.shift();
    if (!calls) return [{ choices: [{ delta: { content: 'Done' } }] }];
    const json = calls.map(args => JSON.stringify(args));
    return [0, 1].map(part => ({ choices: [{ delta: {
      tool_calls: json.map((args, index) => part === 0
        ? { index, id: `call-${rounds.length}-${index}`, function: { name, arguments: args.slice(0, 18) } }
        : { index, function: { arguments: args.slice(18) } }),
    } }] }));
  });
  Object.assign(client, { clientFor: () => ({ chat: { completions: { create: complete } } }) });
  const execute = vi.fn((tool: string, args: Record<string, unknown>) => f.svc.execute(tool, args, ctx));
  const call = {
    config: { enabled: true, provider: 'opencode-go', model: 'deepseek-v4.1-flash', maxToolCalls },
    userId: 'me', locale: 'source', operation: 'chat-stream',
  } as AiCallContext;
  const tools = f.svc.definitions('agent').filter(t => t.function.name === name);
  const run = () => client.runWithToolsStream(call, [], tools, execute, {
    delta: vi.fn(), toolStart: vi.fn(), toolEnd: vi.fn(), roundEnd: vi.fn(),
  });
  const replies = () => complete.mock.calls.at(-1)![0].messages.filter(m => m.role === 'tool');
  return { ...f, run, execute, complete, replies };
}

describe('Assistant Chat propose_update', () => {
  it('offers the array in Agent mode and refuses it in Ask mode', async () => {
    const { svc, withTransaction } = fixture();
    const definition = (mode: 'agent' | 'ask') => svc.definitions(mode).find(t => t.function.name === 'propose_update');
    expect(definition('agent')?.function.parameters).toMatchObject({
      type: 'object', required: ['title', 'pages'],
      properties: { pages: { type: 'array', minItems: 1, maxItems: 20, items: {
        required: ['documentId'], anyOf: [{ required: ['markdown'] }, { required: ['documentTitle'] }],
        properties: { documentId: { type: 'string' }, documentTitle: { type: 'string' }, markdown: { type: 'string' } },
      } } },
    });
    expect(definition('ask')).toBeUndefined();
    expect((await svc.execute('propose_update', batch, { ...ctx, mode: 'ask' })).ok).toBe(false);
    expect(withTransaction).not.toHaveBeenCalled();
  });

  it.each([metadata, { ...metadata, pages: [first, { documentId: second.documentId }] }])(
    'explains how to supply missing page edits before looking up any page (#%#)', async args => {
      const { svc, findUnique, withTransaction } = fixture();
      const result = await svc.execute('propose_update', args, ctx);
      expect(result.ok).toBe(false);
      const { error } = JSON.parse(result.content);
      for (const field of ['read_document', '"pages"', '"documentId"', '"markdown"', 'documentTitle']) {
        expect(error).toContain(field);
      }
      expect(findUnique).not.toHaveBeenCalled();
      expect(withTransaction).not.toHaveBeenCalled();
    },
  );

  it('replays recovery guidance and executes the entire corrected stream beyond the trace limit', async () => {
    const corrected = { ...batch, pages: [{ ...first, markdown: 'body '.repeat(150) }, second] };
    const f = streamedProposals([[metadata], [corrected]]);
    const result = await f.run();
    expect(result.trace.map(call => call.ok)).toEqual([false, true]);
    expect(f.replies()[0].content).toContain('read_document');
    expect(result.trace[1].arguments).toHaveLength(500);
    expect(f.execute.mock.calls[1][1]).toEqual(corrected);
    expect(f.documents.writeRevision).toHaveBeenCalledTimes(2);
    expect(f.create).toHaveBeenCalledOnce();
  });

  it('bounds metadata-only retries even when the wording changes, then asks for an answer', async () => {
    const f = streamedProposals(Array.from({ length: 11 }, (_, i) => [{ ...metadata, title: 'Edit ' + i }]));
    const result = await f.run();
    expect(result.content).toBe('Done');
    expect(f.execute).toHaveBeenCalledTimes(3);
    expect(f.complete.mock.calls.at(-1)![0].tools).toBeUndefined();
    expect(f.withTransaction).not.toHaveBeenCalled();
  });

  it('answers every call in a burst without spending the corrected proposal’s budget on repeats', async () => {
    const f = streamedProposals([[metadata, metadata, metadata, batch]], 2);
    await f.run();
    expect(f.execute).toHaveBeenCalledTimes(2);
    expect(f.replies().map(m => m.tool_call_id)).toEqual(['call-0-0', 'call-0-1', 'call-0-2', 'call-0-3']);
    expect(f.replies()[2].content).toContain('read_document');
    expect(f.create).toHaveBeenCalledOnce();
  });

  it('keeps page-level refusals separate from the missing-arguments limit', async () => {
    const rename = { title: 'Rename', documentId: first.documentId, documentTitle: 'New name' };
    const f = streamedProposals([[metadata], [metadata], [batch], [metadata], [rename]]);
    f.other.level = 'view';
    const result = await f.run();
    expect(result.trace.map(call => call.ok)).toEqual([false, false, false, false, true]);
    expect(f.replies()[2].content).toContain('but not edit it');
    expect(f.documents.getSource).toHaveBeenCalledExactlyOnceWith(first.documentId);
    expect(f.create).toHaveBeenCalledOnce();
  });

  it('writes both full bodies with their own frontmatter and opens one MR on the shared branch', async () => {
    const { svc, documents, create, withTransaction } = fixture();
    const result = await svc.execute('propose_update', batch, ctx);
    const pages = [{ documentId: first.documentId, title: 'One' }, { documentId: second.documentId, title: 'Two' }];
    expect(result.ok).toBe(true);
    expect(result.sources).toEqual(pages);
    expect(result.uiBlock).toBeUndefined();
    const reply = JSON.parse(result.content);
    expect(reply).toMatchObject({ mergeRequestId: 'mr', number: 42, pages, branch: expect.stringMatching(/^assistant\//) });
    expect(withTransaction).toHaveBeenCalledTimes(1);
    expect(documents.createBranch).toHaveBeenCalledTimes(2);
    expect(documents.writeRevision).toHaveBeenCalledTimes(2);
    for (const [i, { documentId, markdown }] of batch.pages.entries()) {
      expect(documents.createBranch).toHaveBeenNthCalledWith(i + 1, documentId, { name: reply.branch });
      const [id, input, authority, user] = documents.writeRevision.mock.calls[i];
      expect([id, authority, user]).toEqual([documentId, { internal: 'proposal' }, DEV_PRINCIPAL.userId]);
      expect(input).toMatchObject({ branch: reply.branch, expectedHeadRevisionId: 'base-' + id });
      const parsed = parseMarkdown(input.text);
      expect(parsed.data.tags).toEqual([documentId]);
      expect(parsed.body.trim()).toBe(markdown);
    }
    expect(create).toHaveBeenCalledExactlyOnceWith(
      first.documentId, { sourceBranch: reply.branch, title: batch.title, description: batch.description },
      DEV_PRINCIPAL.userId, expect.objectContaining({ provenance: 'agent' }),
    );
  });

  it('returns the proposed page title separately from the MR title', async () => {
    const { svc, create } = fixture();
    const result = await svc.execute('propose_update', { ...first, title: 'Edit', documentTitle: 'Renamed' }, ctx);
    expect(create).toHaveBeenCalledWith(first.documentId, expect.objectContaining({ title: 'Edit' }), DEV_PRINCIPAL.userId,
      expect.objectContaining({ proposedTitles: { [first.documentId]: { from: 'One', to: 'Renamed' } } }));
    expect(JSON.parse(result.content)).toMatchObject({ documentTitle: 'Renamed' });
  });

  it('combines an exact-source rename and an edited body with its own heading hierarchy', async () => {
    const { svc, documents, create } = fixture();
    const result = await svc.execute('propose_update', { title: 'Rename pages', pages: [
      { documentId: first.documentId, documentTitle: ' First ' },
      { ...second, documentTitle: 'Second', markdown: '# Two\n\n# Section\n\n## Detail' },
    ] }, ctx);
    expect(result.ok).toBe(true);
    expect(JSON.parse(result.content).pages.map((p: { title: string }) => p.title)).toEqual(['First', 'Second']);
    expect(documents.writeRevision.mock.calls[0][1]).toMatchObject({
      text: '---\n# comment\n---\n# Original\n', dedupe: false, expectedHeadRevisionId: 'base-' + first.documentId,
    });
    const parsed = parseMarkdown(documents.writeRevision.mock.calls[1][1].text);
    expect(parsed.body.trim()).toBe('## Section\n\n### Detail');
    expect(parsed.data.tags).toEqual([second.documentId]);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('keeps the original single-page arguments and response fields', async () => {
    const { svc } = fixture();
    const result = await svc.execute('propose_update', { ...first, title: 'Edit' }, ctx);
    expect(JSON.parse(result.content)).toMatchObject({ documentId: first.documentId, documentTitle: 'One', mergeRequestId: 'mr' });
  });

  it('identifies an unchanged page so the model can retry without it', async () => {
    const { svc, documents, create } = fixture();
    documents.writeRevision.mockResolvedValueOnce({ deduplicated: false }).mockResolvedValueOnce({ deduplicated: true });
    const result = await svc.execute('propose_update', batch, ctx);
    expect(result.ok).toBe(false);
    expect(result.content).toContain(second.documentId);
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    { workspaceId: 'other' }, { projectId: 'other' }, { defaultBranch: 'other' }, { level: 'view' }, { level: 'none' },
  ])('refuses the whole proposal before reading bodies if the second page is incompatible (%j)', async (change) => {
    const { svc, other, documents, withTransaction } = fixture();
    Object.assign(other, change);
    expect((await svc.execute('propose_update', batch, ctx)).ok).toBe(false);
    expect(documents.getContent).not.toHaveBeenCalled();
    expect(documents.getSource).not.toHaveBeenCalled();
    expect(withTransaction).not.toHaveBeenCalled();
  });

  it.each([
    { documentId: first.documentId, documentTitle: 'One' }, { ...first, documentTitle: ' ' },
    { ...first, documentTitle: null }, { ...first, documentTitle: 'a'.repeat(301) },
    { pages: [first], documentTitle: 'Ambiguous' }, { documentId: first.documentId },
    { pages: [] }, { pages: null }, { pages: [first, null] }, { pages: Array(21).fill(first) },
    { pages: [first, { ...first, documentId: first.documentId.toUpperCase() }] },
    { pages: [first, { ...second, markdown: ' ' }] }, { pages: [second], ...first },
  ])('rejects malformed or ambiguous batches (#%#)', async (args) => {
    const { svc, documents, withTransaction } = fixture();
    expect((await svc.execute('propose_update', { title: 'Edit', ...args }, ctx)).ok).toBe(false);
    expect(documents.getContent).not.toHaveBeenCalled();
    expect(documents.getSource).not.toHaveBeenCalled();
    expect(withTransaction).not.toHaveBeenCalled();
  });

  it('does not propose a page with lost frontmatter when its base cannot be read', async () => {
    const { svc, documents, withTransaction } = fixture();
    documents.getContent.mockRejectedValueOnce(new Error('unavailable'));
    expect((await svc.execute('propose_update', batch, ctx)).ok).toBe(false);
    expect(withTransaction).not.toHaveBeenCalled();
  });
});
