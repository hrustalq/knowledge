import { describe, expect, it, vi } from 'vitest';
import { MergeRequestsService } from '../src/documents/merge-requests.service.js';
import { systemScope } from '../src/permissions/access-scope.js';

const scope = systemScope('workspace');
const pairs = [
  { documentId: 'a', fromRevisionId: 'target-a', toRevisionId: 'source-a' },
  { documentId: 'b', fromRevisionId: null, toRevisionId: 'source-b' },
];

function fixture(strategy = 'merge-commit', mergedPages: typeof pairs | null = pairs) {
  const mr = {
    id: 'mr', documentId: 'a', status: 'merged', strategy, mergedPages, mergedRevisionId: 'merged',
    sourceBranch: { name: 'fix', headRevisionId: 'later-source' },
    targetBranch: { name: 'main', headRevisionId: 'later-target' },
  };
  const prisma = {
    mergeRequest: { findUnique: vi.fn(async () => mr), updateMany: vi.fn(async () => ({ count: 1 })) },
    documentRevision: { findFirst: vi.fn(async (): Promise<{ id: string } | null> => ({ id: 'merged' })) },
    revisionParent: { findMany: vi.fn(async () => [
      { parentRevisionId: 'target-a' }, ...(strategy === 'merge-commit' ? [{ parentRevisionId: 'source-a' }] : []),
    ]) },
    document: {
      findMany: vi.fn(async () => pairs.map((p) => ({ id: p.documentId, title: p.documentId, kind: 'openapi', workspaceId: 'workspace', projectId: 'project' }))),
      updateMany: vi.fn(),
    },
  };
  const response = (documentId: string, from: string | null, to: string) => ({
    documentId, from: from ? { revisionId: from } : null, to: { revisionId: to },
    summary: { additions: 2, deletions: 1 }, hunks: [{ lines: ['-old', '+new', '+line'] }],
  });
  const compare = {
    compare: vi.fn(async (doc: string, from: string, to: string) => response(doc, from, to)),
    compareWithNothing: vi.fn(async (doc: string, to: string) => response(doc, null, to)),
    findMergeBase: vi.fn(async (_doc: string, from: string) => from),
  };
  const permissions = { visibleDocumentIds: vi.fn(async () => new Set(['a', 'b'])) };
  const apiDiffs = { breakingPolicy: vi.fn(async () => 'allow'), diff: vi.fn(async () => ({ changes: [], summary: { breaking: 1 } })) };
  const empty = {} as never;
  const service = new MergeRequestsService(prisma as never, empty, empty, compare as never, empty, empty,
    empty, empty, empty, permissions as never, apiDiffs as never, { inboundPages: async () => new Map() } as never, empty, empty, empty,
    { headCommit: async () => 'later-commit' } as never);
  vi.spyOn(service as never, 'toDetail').mockResolvedValue({} as never);
  return { service, prisma, compare, permissions, apiDiffs, mr };
}

describe('merged request comparisons (#1639)', () => {
  it.each(['merge-commit', 'squash'])('retains all reviewed pairs after %s and later branch writes', async (strategy) => {
    const f = fixture(strategy);
    const result = await f.service.diff('mr', scope);
    expect(result.pages).toHaveLength(2);
    expect(result.compare).toMatchObject({ from: { revisionId: 'target-a' }, to: { revisionId: 'source-a' }, summary: { additions: 2, deletions: 1 } });
    expect(f.compare.compare).toHaveBeenCalledWith('a', 'target-a', 'source-a', 'merge-base', expect.anything());
    expect(f.compare.compareWithNothing).toHaveBeenCalledWith('b', 'source-b', expect.anything());
    expect(f.prisma.revisionParent.findMany).not.toHaveBeenCalled();
  });

  it('retains reviewed renames and never includes hidden titles in the diff', async () => {
    const f = fixture();
    const change = { from: 'Scenario 1 — Setup', to: 'Setup' };
    Object.assign(f.mr, { proposedTitles: { a: change, b: { from: 'Hidden', to: 'Secret' } } });
    f.permissions.visibleDocumentIds.mockResolvedValue(new Set(['a']));
    const result = await f.service.diff('mr', scope);
    expect(result.pages).toMatchObject([{ documentId: 'a', titleChange: change }]);
    expect(JSON.stringify(result)).not.toContain('Secret');
  });

  it('filters recorded pages by current visibility before comparing them', async () => {
    const f = fixture();
    f.permissions.visibleDocumentIds.mockResolvedValue(new Set(['a']));
    const result = await f.service.diff('mr', scope);
    expect(result.pages?.map((p) => p.documentId)).toEqual(['a']);
    expect(result.hiddenPages).toBe(1);
    expect(f.compare.compareWithNothing).not.toHaveBeenCalled();
  });

  it.each(['merge-commit', 'squash'])('recovers the opening page of a legacy %s', async (strategy) => {
    const f = fixture(strategy, null);
    const result = await f.service.diff('mr', scope);
    expect(result.pages).toHaveLength(1);
    expect(result.compare).toMatchObject({ from: { revisionId: 'target-a' }, to: { revisionId: strategy === 'squash' ? 'merged' : 'source-a' } });
  });

  it('recovers a legacy first-page merge without treating its source parent as a target', async () => {
    const f = fixture('merge-commit', null);
    f.prisma.revisionParent.findMany.mockResolvedValue([{ parentRevisionId: 'source-a' }]);
    expect((await f.service.diff('mr', scope)).compare.from).toBeNull();
    expect(f.compare.compareWithNothing).toHaveBeenCalledWith('a', 'source-a', expect.anything());
  });

  it('does not recover another page as the legacy opening page', async () => {
    const f = fixture('merge-commit', null);
    f.prisma.documentRevision.findFirst.mockResolvedValue(null);
    expect((await f.service.diff('mr', scope)).pages).toEqual([]);
    expect(f.prisma.revisionParent.findMany).not.toHaveBeenCalled();
  });

  it('classifies API changes using the retained pairs', async () => {
    const f = fixture();
    expect(await f.service.apiChanges('mr', scope)).toMatchObject({ applicable: true, documentId: 'a' });
    expect(f.apiDiffs.diff).toHaveBeenCalledWith('a', 'target-a', 'source-a');
    expect(f.apiDiffs.diff).toHaveBeenCalledWith('b', null, 'source-b');
  });

  it('writes the pairs in the same conditional update as merged status', async () => {
    const f = fixture();
    await (f.service as any).flipMerged(f.mr, 'squash', 'merged', ['a', 'b'], pairs.map((p) => ({
      documentId: p.documentId, target: { headRevisionId: p.fromRevisionId }, source: { headRevisionId: p.toRevisionId },
    })));
    expect(f.prisma.mergeRequest.updateMany).toHaveBeenCalledWith({
      where: { id: 'mr', status: 'open' },
      data: expect.objectContaining({ status: 'merged', mergedPages: pairs }),
    });
  });
});
