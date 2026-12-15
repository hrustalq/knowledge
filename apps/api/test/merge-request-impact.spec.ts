import { describe, expect, it, vi } from 'vitest';
import { CompareService } from '../src/documents/compare.service.js';
import { MergeRequestsService } from '../src/documents/merge-requests.service.js';
import { systemScope } from '../src/permissions/access-scope.js';

const scope = systemScope('workspace');
const emptyFacts = { tagsAdded: [], tagsRemoved: [], relationsAdded: [], relationsRemoved: [] };

describe('merge request impact facts (#1640)', () => {
  it('separates tags from typed relations and never reads embeddings', async () => {
    const graph = {
      getDocumentRelations: vi.fn(async () => [
        { revisionId: 'from', type: 'TAGGED_WITH', targetKey: 'tag:old', extractor: 'frontmatter', confidence: 1 },
        { revisionId: 'from', type: 'DEPENDS_ON', targetKey: 'service:old', extractor: 'frontmatter', confidence: 1 },
        { revisionId: 'from', type: 'DESCRIBES', targetKey: 'service:same', extractor: 'frontmatter', confidence: 1 },
        { revisionId: 'to', type: 'TAGGED_WITH', targetKey: 'tag:new', extractor: 'frontmatter', confidence: 1 },
        { revisionId: 'to', type: 'CALLS', targetKey: 'operation:new', extractor: 'fixture', confidence: 0.8 },
        { revisionId: 'to', type: 'DESCRIBES', targetKey: 'service:same', extractor: 'frontmatter', confidence: 1 },
      ]),
      revisionEmbeddingShift: vi.fn(),
    };
    const compare = new CompareService({} as never, {} as never, graph as never, {} as never);

    await expect(compare.impactFacts('workspace', 'a', 'from', 'to')).resolves.toEqual({
      tagsAdded: ['tag:new'],
      tagsRemoved: ['tag:old'],
      relationsAdded: [{ type: 'CALLS', targetKey: 'operation:new', extractor: 'fixture', confidence: 0.8 }],
      relationsRemoved: [{ type: 'DEPENDS_ON', targetKey: 'service:old', extractor: 'frontmatter', confidence: 1 }],
    });
    await expect(compare.impactFacts('workspace', 'a', null, 'to')).resolves.toMatchObject({
      tagsAdded: ['tag:new'],
      tagsRemoved: [],
    });
    expect(graph.revisionEmbeddingShift).not.toHaveBeenCalled();
  });
});

function fixture() {
  const pairs = [
    { documentId: 'a', fromRevisionId: 'target-a', toRevisionId: 'source-a' },
    { documentId: 'b', fromRevisionId: null, toRevisionId: 'source-b' },
  ];
  const mr = {
    id: 'mr', documentId: 'a', status: 'merged', strategy: 'merge-commit', mergedPages: pairs,
    sourceBranch: { name: 'fix', headRevisionId: 'later-source' },
    targetBranch: { name: 'main', headRevisionId: 'later-target' },
  };
  const docs = [
    { id: 'a', title: 'Spec', kind: 'openapi', workspaceId: 'workspace', projectId: 'project-a' },
    { id: 'b', title: 'Guide', kind: 'markdown', workspaceId: 'workspace', projectId: 'project-b' },
    { id: 'c', title: 'Consumer', kind: 'markdown', workspaceId: 'workspace', projectId: 'project-c' },
    { id: 'd', title: 'Fixture', kind: 'api-test-fixture', workspaceId: 'workspace', projectId: 'project-d' },
    { id: 'e', title: 'Backlink', kind: 'markdown', workspaceId: 'workspace', projectId: 'project-e' },
  ];
  const prisma = {
    mergeRequest: { findUnique: vi.fn(async () => mr) },
    document: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => docs.filter((d) => where.id.in.includes(d.id))),
    },
  };
  const compare = {
    findMergeBase: vi.fn(async (_doc: string, from: string) => from),
    impactFacts: vi.fn(async (_workspaceId: string, documentId: string) => documentId === 'a'
      ? { ...emptyFacts, tagsAdded: ['tag:new'] }
      : { ...emptyFacts, relationsAdded: [{ type: 'DESCRIBES', targetKey: 'service:b', extractor: 'frontmatter', confidence: 1 }] }),
  };
  const documents = {
    getBacklinks: vi.fn(async (documentId: string) => ({
      documentId,
      backlinks: documentId === 'a' ? [
        { documentId: 'b', title: 'Guide', projectId: 'project-b', anchors: [] },
        { documentId: 'c', title: 'Consumer', projectId: 'project-c', anchors: [] },
        { documentId: 'e', title: 'Backlink', projectId: 'project-e', anchors: [] },
      ] : [],
    })),
  };
  const permissions = { visibleDocumentIds: vi.fn(async () => new Set(['a', 'b'])) };
  const apiDiffs = {
    diff: vi.fn(async () => ({ changes: [
      { entityKey: 'operation:get' }, { entityKey: 'operation:get' }, { entityKey: 'operation:post' },
    ] })),
  };
  const entities = {
    inboundPages: vi.fn(async () => new Map([
      ['operation:get', [
        { documentId: 'b', title: 'Guide', relationType: 'CALLS', extractor: 'fixture' },
        { documentId: 'c', title: 'Consumer', relationType: 'CALLS', extractor: 'fixture' },
        { documentId: 'd', title: 'Fixture', relationType: 'CALLS', extractor: 'fixture' },
      ]],
      ['operation:post', [
        { documentId: 'c', title: 'Consumer', relationType: 'CALLS', extractor: 'fixture' },
      ]],
    ])),
  };
  const empty = {} as never;
  const service = new MergeRequestsService(
    prisma as never, empty, documents as never, compare as never, empty, empty, empty, empty, empty,
    permissions as never, apiDiffs as never, entities as never, empty, empty, empty, empty,
  );
  return { service, compare, documents, permissions, apiDiffs };
}

describe('merge request impact pages (#1640)', () => {
  it('uses recorded merged pairs and merges backlink/operation reasons without repeating MR pages', async () => {
    const f = fixture();
    const result = await f.service.impact('mr', scope);

    expect(result).toMatchObject({ mergeRequestId: 'mr', hiddenPages: 0 });
    expect(result.pages.map((p) => p.documentId)).toEqual(['a', 'b']);
    expect(result.pages[0].facts.tagsAdded).toEqual(['tag:new']);
    expect(result.pages[0].affected).toEqual([
      { documentId: 'e', title: 'Backlink', projectId: 'project-e', reasons: ['links-here'] },
      {
        documentId: 'c', title: 'Consumer', projectId: 'project-c', reasons: ['links-here', 'calls-operation'],
        operationKeys: ['operation:get', 'operation:post'],
      },
      {
        documentId: 'd', title: 'Fixture', projectId: 'project-d', reasons: ['calls-operation'],
        operationKeys: ['operation:get'],
      },
    ]);
    expect(f.compare.impactFacts).toHaveBeenCalledWith('workspace', 'a', 'target-a', 'source-a');
    expect(f.compare.impactFacts).toHaveBeenCalledWith('workspace', 'b', null, 'source-b');
    expect(f.apiDiffs.diff).toHaveBeenCalledTimes(1);
  });

  it('omits changed pages the caller cannot open and counts them', async () => {
    const f = fixture();
    f.permissions.visibleDocumentIds.mockResolvedValue(new Set(['a']));
    const result = await f.service.impact('mr', scope);

    expect(result.pages.map((p) => p.documentId)).toEqual(['a']);
    expect(result.hiddenPages).toBe(1);
    expect(f.compare.impactFacts).not.toHaveBeenCalledWith('workspace', 'b', null, 'source-b');
    expect(result.pages[0].affected.some((p) => p.documentId === 'b')).toBe(false);
  });
});
