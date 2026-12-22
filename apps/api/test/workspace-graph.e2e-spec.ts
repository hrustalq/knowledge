import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { DocumentsService } from '../src/documents/documents.service.js';
import { systemScope } from '../src/permissions/access-scope.js';

it('reads distinct current directions only within the visible project (#1867)', async () => {
  if (!process.env.DATABASE_URL) process.loadEnvFile('.env');
  const db = new PrismaClient();
  const rollback = new Error('roll back graph fixture');
  try {
    await db.$transaction(async (tx) => {
      const workspaceId = randomUUID();
      const projectId = randomUUID();
      const restricted = randomUUID();
      const scope = { ...systemScope(workspaceId), bypass: false, denied: new Set([restricted]) };
      await tx.project.createMany({ data: [projectId, restricted].map((id) => ({ id, workspaceId, name: id })) });
      const pages = Array.from('ABCDEFGH', (title) => ({
        title, workspaceId, id: randomUUID(), defaultBranch: 'stable',
        projectId: title === 'H' ? restricted : projectId,
        restrictedBy: title === 'F' ? [restricted] : [],
        archivedAt: title === 'G' ? new Date() : null,
      }));
      await tx.document.createMany({ data: pages });
      const branches = pages.map(({ id }) => ({ documentId: id, name: 'stable', headRevisionId: randomUUID() }));
      await tx.documentBranch.createMany({ data: branches });
      const link = (a: number, b: number, targetAnchor = '') => ({
        workspaceId, sourceDocumentId: pages[a]!.id, sourceRevisionId: branches[a]!.headRevisionId,
        targetDocumentId: pages[b]!.id, targetAnchor,
      });
      await tx.pageLink.createMany({ data: [
        link(0, 1, 'one'), link(0, 1, 'two'), link(1, 0), link(2, 3),
        { ...link(0, 4), sourceRevisionId: randomUUID() },
        { ...link(4, 0), workspaceId: randomUUID() },
        ...[5, 6, 7].flatMap((i) => [link(i, 4), link(4, i)]),
      ] });
      const s = {} as never;
      const graph = { getWorkspaceRelationGraph: async () => ({ edges: [], entities: {} }) };
      const permissions = { documentFilterFor: async () => ({}) };
      const service = new DocumentsService(tx as never, s, graph as never, s, s, s, s, s, s, s, permissions as never, s, s, s, s, s);
      const result = await service.getWorkspaceGraph(scope, projectId);
      expect(result.nodes.map((n) => [n.label, n.degree])).toEqual([['A', 2], ['B', 2], ['C', 1], ['D', 1], ['E', 0]]);
      const names = new Map(result.nodes.map(({ id, label }) => [id, label]));
      expect(result.pageLinks.map(({ from, to }) => [names.get(from), names.get(to)]).sort()).toEqual([['A', 'B'], ['B', 'A'], ['C', 'D']]);
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  } finally {
    await db.$disconnect();
  }
});
