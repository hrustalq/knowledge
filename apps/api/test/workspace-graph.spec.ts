import { describe, expect, it, vi } from 'vitest';
import { DocumentsService } from '../src/documents/documents.service.js';
import { systemScope, visibilityWhere } from '../src/permissions/access-scope.js';

const scope = { ...systemScope('ws'), bypass: false, denied: new Set(['restricted']) };
const fact = (documentId: string, targetKey: string) => ({ documentId, targetKey, type: 'DESCRIBES', confidence: 1, extractor: 'explicit' });

function fixture(facts = [fact('restricted', 'secret'), fact('A', 'billing')]) {
  const docs = ['A', 'B', 'C', 'D', 'E'].map((id) => ({
    id, title: id, defaultBranch: 'stable', branches: [{ name: 'stable', headRevisionId: id + '1' }],
  }));
  const prisma = {
    document: { findMany: vi.fn().mockResolvedValue(docs) },
    documentRevision: { findMany: vi.fn().mockResolvedValue([]) },
    $queryRaw: vi.fn().mockResolvedValue([{ from: 'A', to: 'B' }, { from: 'B', to: 'A' }, { from: 'C', to: 'D' }]),
  };
  const graph = { getWorkspaceRelationGraph: async () => ({ edges: facts, entities: {} }) };
  const permissions = { documentFilterFor: async () => ({}) };
  const s = {} as never;
  const service = new DocumentsService(prisma as never, s, graph as never, s, s, s, s, s, s, s, permissions as never, s, s, s, s, s);
  return { service, prisma };
}

describe('workspace graph page links', () => {
  it('scopes both endpoints to the listed active pages before collapsing anchors and counting', async () => {
    const { service, prisma } = fixture();
    const result = await service.getWorkspaceGraph(scope, 'project');
    expect(prisma.document.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { workspaceId: 'ws', projectId: 'project', archivedAt: null, pendingMergeRequestId: null, AND: [visibilityWhere(scope)] },
    }));
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    const ids = ['A', 'B', 'C', 'D', 'E'];
    const [, ...args] = prisma.$queryRaw.mock.calls[0]!;
    expect(args).toEqual(['ws', ids, ids, 4001]);
    expect(result.pageLinks).toHaveLength(3);
    expect(result.nodes.map((n) => [n.id, n.degree])).toEqual([['A', 3], ['B', 2], ['C', 1], ['D', 1], ['E', 0], ['billing', 1]]);
    expect(JSON.stringify(result)).not.toMatch(/secret|restricted/);
    expect(result.truncated).toBe(false);
  });

  it('never queries the current link index for a snapshot', async () => {
    const { service, prisma } = fixture();
    const result = await service.getWorkspaceGraph(scope, undefined, { at: 1, knownAt: null } as never);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(result.pageLinks).toEqual([]);
    expect(result.nodes[1]!.degree).toBe(0);
  });

  it('shares the budget with facts and drops entities outside the slice', async () => {
    const { service } = fixture(Array.from({ length: 3998 }, (_, i) => fact('A', 'entity' + i)));
    const result = await service.getWorkspaceGraph(scope);
    expect(result.truncated).toBe(true);
    expect(result.edges).toHaveLength(3997);
    expect(result.nodes.some((n) => n.id === 'entity3997')).toBe(false);
  });
});
