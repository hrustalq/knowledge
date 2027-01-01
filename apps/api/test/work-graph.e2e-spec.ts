import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaService } from '../src/prisma/prisma.service.js';
import { systemScope } from '../src/permissions/access-scope.js';
import { WorkGraphService } from '../src/components/work-graph.service.js';
import { pageText } from '../src/common/page-text.js';

const db = createPrismaService();
const graph = new WorkGraphService(db);
const workspaceId = randomUUID();
const projectId = randomUUID();
const other = randomUUID();
const doc = randomUUID();
const linked = randomUUID();
const hidden = randomUUID();
const old = randomUUID();
const foreign = randomUUID();
const revisionId = randomUUID();
const scope = { ...systemScope(workspaceId), bypass: false, denied: new Set([hidden]) };
const sha = 'a'.repeat(40);
const repoUrl = 'https://github.com/test/payments';
const sourceId = randomUUID();
const connectionId = randomUUID();
const path = 'src/pay.ts';
const importer = 'src/order.ts';
const task = { projectId, title: 'Pay', kind: 'task', status: 'ready', area: '', description: 'Long unrelated body', createdBy: scope.userId };
let taskId: number;
let blocker: number;

describe('one project work graph in PostgreSQL', () => {
  beforeAll(async () => {
    await db.project.createMany({ data: [projectId, other].map(id => ({ id, workspaceId, name: id })) });
    for (const id of [doc, hidden, linked, old, foreign]) {
      await db.document.create({ data: {
        id, workspaceId, projectId: id === foreign ? other : projectId, title: id, restrictedBy: id === hidden || id === doc ? [id] : [],
        branches: { create: { name: 'main', headRevisionId: revisionId } },
      } });
    }
    await db.pageLink.createMany({ data: [linked, hidden, old, foreign].map(targetDocumentId => ({
      workspaceId, sourceRevisionId: targetDocumentId === old ? randomUUID() : revisionId, sourceDocumentId: doc, targetDocumentId,
    })) });
    await db.componentDeclaration.create({ data: {
      documentId: doc, revisionId, workspaceId, repository: 'test/payments',
      componentKey: 'component:pay', componentName: 'Pay', symbols: ['pay'], paths: [path],
    } });
    blocker = (await db.boardTask.create({ data: { ...task, title: 'Blocked by this' } })).id;
    const documents = { connect: [{ id: doc }, { id: hidden }] };
    taskId = (await db.boardTask.create({ data: { ...task, documents, blockedBy: [blocker] } })).id;
    await db.boardTask.create({ data: { ...task, documents, title: 'Unrelated task' } });
    await db.connection.create({ data: { id: connectionId, workspaceId, provider: 'github', method: 'app' } });
    for (const branch of ['main', 'other']) {
      await db.codeRepository.create({ data: {
        id: branch === 'main' ? sourceId : randomUUID(), workspaceId, connectionId, repoUrl, branch,
        hasInventory: true, indexedAt: new Date(), headSha: branch === 'main' ? sha : 'b'.repeat(40),
        bindings: { create: { projectId, target: projectId, folder: 'src' } },
        files: { create: [{ path }, { path: importer }, { path: 'internal/token.ts' }] },
        imports: { create: [
          { importerPath: importer, importedPath: path, names: ['pay'] },
          { importerPath: path, importedPath: importer, names: ['order'] },
          { importerPath: 'internal/token.ts', importedPath: path, names: ['private'] },
          { importerPath: path, importedPath: 'internal/token.ts', names: ['private'] },
        ] },
      } });
    }
  });
  afterAll(async () => {
    await db.connector.deleteMany({ where: { workspaceId } });
    await db.connection.deleteMany({ where: { workspaceId } });
    await db.boardTask.deleteMany({ where: { projectId } });
    await db.pageLink.deleteMany({ where: { workspaceId } });
    await db.documentBranch.deleteMany({ where: { documentId: { in: [doc, hidden, linked, old, foreign] } } });
    await db.document.deleteMany({ where: { workspaceId } });
    await db.project.deleteMany({ where: { workspaceId } });
    await db.$disconnect();
  });

  it('walks both directions of a cycle without duplicate nodes, stale links or unrelated tasks', async () => {
    const result = await graph.read(scope, projectId, { taskId, expectedHeadSha: sha, depth: 4 });
    expect(result.nodes[0]).toMatchObject({ kind: 'task', taskId });
    expect(result.nodes.map(n => n.title)).toEqual(['Pay', doc, 'Blocked by this', path, linked, importer]);
    expect(result.edges).toEqual(expect.arrayContaining([
      { from: 2, to: 0, relation: 'blocks' }, { from: 0, to: 1, relation: 'uses-page' },
      { from: 1, to: 3, relation: 'documents', names: ['pay'] }, { from: 1, to: 4, relation: 'links' },
      { from: 5, to: 3, relation: 'imports', names: ['pay'] }, { from: 3, to: 5, relation: 'imports', names: ['order'] },
    ]));
    expect(result.edges).toHaveLength(6);
    expect(JSON.stringify(result)).not.toMatch(/internal|private|Unrelated|Long unrelated/);
    expect(result.notices).toContain('head-mismatch');
  });

  it('starts at code, distinguishes revisions, and follows the declaring page back to its board', async () => {
    const files = await graph.read(scope, projectId, { documentId: doc, depth: 1 });
    expect(files.nodes.filter(n => n.kind === 'file').map(n => n.headSha).sort()).toEqual([sha, 'b'.repeat(40)]);
    const answer = await graph.read(scope, projectId, { sourceId, path: importer });
    expect(answer.nodes.map(n => n.title)).toEqual([importer, path, doc, 'Pay', 'Unrelated task', linked]);
    const mismatch = await graph.read(scope, projectId, { sourceId, path, expectedHeadSha: 'c'.repeat(40) });
    expect(mismatch).toMatchObject({ nodes: [], edges: [], notices: ['head-mismatch'] });
    expect((await graph.read(scope, projectId, { sourceId, path: 'internal/token.ts' })).nodes).toEqual([]);
  });

  it('applies project, workspace and page visibility at the root and after each hop', async () => {
    for (const documentId of [hidden, foreign]) {
      await expect(graph.read(scope, projectId, { documentId })).rejects.toMatchObject({ status: 404 });
    }
    await expect(graph.read({ ...scope, guest: true }, projectId, { taskId })).rejects.toMatchObject({ status: 403 });
    await expect(graph.read({ ...scope, workspaceId: randomUUID() }, projectId, { taskId })).rejects.toMatchObject({ status: 404 });
    await expect(graph.read(scope, other, { taskId })).rejects.toMatchObject({ status: 404 });
    await expect(graph.read(scope, projectId, { taskId }, [other])).rejects.toMatchObject({ status: 404 });
    const limited = await graph.read(scope, projectId, { taskId, limit: 2 });
    expect(limited.nodes).toHaveLength(2);
    expect(limited.truncated).toBe(true);
    const wire = await graph.read(scope, projectId, { taskId, depth: 4, budget: 600 });
    expect(pageText(wire, 'knowledge_work_graph', 'repo').length).toBeLessThanOrEqual(2400);
  });

  it('does not mix document-only bindings with a file root or an unrelated page', async () => {
    await db.codeBinding.updateMany({ where: { repositoryId: sourceId }, data: { documentId: doc } });
    try {
      expect((await graph.read(scope, projectId, { sourceId, path })).nodes).toEqual([]);
      expect((await graph.read(scope, projectId, { sourceId, documentId: doc })).nodes.some(n => n.title === importer)).toBe(true);
      const denied = { ...scope, denied: new Set([doc, hidden]) };
      expect((await graph.read(denied, projectId, { taskId })).nodes.map(n => n.title)).toEqual(['Pay', 'Blocked by this']);
    } finally {
      await db.codeBinding.updateMany({ where: { repositoryId: sourceId }, data: { documentId: null } });
    }
  });

  it('narrows a component to its named exports but keeps the entire file available as a root', async () => {
    const importerPath = 'src/other.ts';
    await db.codeRepositoryImport.create({ data: { repositoryId: sourceId, importerPath, importedPath: path, names: ['refund'] } });
    try {
      const viaPage = await graph.read(scope, projectId, { taskId, sourceId });
      expect(viaPage.nodes.map(n => n.title)).not.toContain(importerPath);
      const viaFile = await graph.read(scope, projectId, { path, sourceId });
      expect(viaFile.nodes.map(n => n.title)).toContain(importerPath);
    } finally {
      await db.codeRepositoryImport.deleteMany({ where: { repositoryId: sourceId, importerPath } });
    }
  });

  it('reads indexed publishing connectors and reports partial coverage without using a disabled connector', async () => {
    const id = randomUUID();
    await db.connector.create({ data: {
      id, workspaceId, projectId, name: 'Checkout', kind: 'codebase', enabled: true,
      config: { repoUrl, branch: 'feature' }, codeIndexIssue: 'failed',
      codeFiles: { create: [path, importer].map(path => ({ path, workspaceId, headSha: sha })) },
      codeImports: { create: { importerPath: importer, importedPath: path, names: ['pay'], workspaceId, headSha: sha } },
    } });
    const args = { sourceId: id, path, expectedHeadSha: sha };
    const answer = await graph.read(scope, projectId, args);
    expect(answer.nodes.slice(0, 2)).toMatchObject([
      { title: path, branch: 'feature', sourceId: id, headSha: sha }, { title: importer, sourceId: id },
    ]);
    expect(answer.notices).toEqual(['partial-index']);
    expect(answer.nodes.some(n => n.title === doc)).toBe(true);
    await db.connector.update({ where: { id }, data: { enabled: false } });
    expect(await graph.read(scope, projectId, args)).toMatchObject({ nodes: [], notices: ['no-index'] });
  });

  it('does not guess a checkout from a path shared by different repositories', async () => {
    const id = randomUUID();
    await db.codeRepository.create({ data: {
      id, workspaceId, connectionId, repoUrl: 'https://git.example/test/payments', branch: 'main',
      indexedAt: new Date(), hasInventory: true, headSha: sha,
      bindings: { create: { projectId, target: projectId, folder: '' } }, files: { create: { path } },
    } });
    try {
      const result = await graph.read(scope, projectId, { documentId: doc });
      expect(result.notices).toEqual(['ambiguous-source']);
      expect(result.nodes.some(n => n.kind === 'file')).toBe(false);
      const pinned = await graph.read(scope, projectId, { documentId: doc, sourceId });
      expect(pinned.nodes.some(n => n.kind === 'file' && n.sourceId === sourceId)).toBe(true);
    } finally {
      await db.codeRepository.delete({ where: { id } });
    }
  });

  it('withholds a declaration after the document advances beyond the index', async () => {
    await db.documentBranch.updateMany({ where: { documentId: doc }, data: { headRevisionId: randomUUID() } });
    const result = await graph.read(scope, projectId, { documentId: doc });
    expect(result.notices).toEqual(['stale-declaration']);
    expect(result.nodes.every(n => n.kind === 'task' || n.title === doc)).toBe(true);
  });
});
