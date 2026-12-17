import { describe, expect, it, vi } from 'vitest';
import { AssistantToolsService } from '../src/assistant/assistant.tools.js';
import { DEV_PRINCIPAL } from '../src/auth/principal.js';
import { parseMarkdown } from '../src/common/frontmatter.js';

const ctx = { principal: DEV_PRINCIPAL, workspaceId: 'ws', mode: 'agent' as const };
const first = { documentId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', markdown: '# First' };
const second = { documentId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', markdown: '# Second' };
const batch = { title: 'Update terms', description: 'Consistent names', pages: [first, second] };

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
  return { svc, other, documents, create, withTransaction };
}

describe('Assistant Chat propose_update', () => {
  it('offers the array in Agent mode and refuses it in Ask mode', async () => {
    const { svc, withTransaction } = fixture();
    const definition = (mode: 'agent' | 'ask') => svc.definitions(mode).find(t => t.function.name === 'propose_update');
    expect(definition('agent')?.function.parameters).toMatchObject({
      required: ['title'],
      properties: { pages: { type: 'array', maxItems: 20, items: { required: ['documentId', 'markdown'] } } },
    });
    expect(definition('ask')).toBeUndefined();
    expect((await svc.execute('propose_update', batch, { ...ctx, mode: 'ask' })).ok).toBe(false);
    expect(withTransaction).not.toHaveBeenCalled();
  });

  it('writes both full bodies with their own frontmatter and opens one MR on the shared branch', async () => {
    const { svc, documents, create, withTransaction } = fixture();
    const result = await svc.execute('propose_update', batch, ctx);
    const pages = [{ documentId: first.documentId, title: 'One' }, { documentId: second.documentId, title: 'Two' }];
    expect(result.ok).toBe(true);
    expect(result.sources).toEqual(pages);
    expect(result.uiBlock).toMatchObject({
      component: 'a2ui', messages: [{ createSurface: { components: [{ component: 'MergeRequest', number: 42 }] } }],
    });
    const reply = JSON.parse(result.content);
    expect(reply).toMatchObject({ mergeRequestId: 'mr', pages, branch: expect.stringMatching(/^assistant\//) });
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
    expect(withTransaction).not.toHaveBeenCalled();
  });

  it.each([
    { pages: [] }, { pages: null }, { pages: [first, null] }, { pages: Array(21).fill(first) },
    { pages: [first, { ...first, documentId: first.documentId.toUpperCase() }] },
    { pages: [first, { ...second, markdown: ' ' }] }, { pages: [second], ...first },
  ])('rejects malformed or ambiguous batches (#%#)', async (args) => {
    const { svc, documents, withTransaction } = fixture();
    expect((await svc.execute('propose_update', { title: 'Edit', ...args }, ctx)).ok).toBe(false);
    expect(documents.getContent).not.toHaveBeenCalled();
    expect(withTransaction).not.toHaveBeenCalled();
  });

  it('does not propose a page with lost frontmatter when its base cannot be read', async () => {
    const { svc, documents, withTransaction } = fixture();
    documents.getContent.mockRejectedValueOnce(new Error('unavailable'));
    expect((await svc.execute('propose_update', batch, ctx)).ok).toBe(false);
    expect(withTransaction).not.toHaveBeenCalled();
  });
});
