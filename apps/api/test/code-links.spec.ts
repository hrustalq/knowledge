import { describe, expect, it, vi } from 'vitest';
import { ComponentUsagesService } from '../src/components/component-usages.service.js';
import { CodeRepositoriesService } from '../src/connectors/code-repositories.service.js';
import { systemScope } from '../src/permissions/access-scope.js';

const scope = systemScope('ws');
const repoUrl = 'https://github.com/org/app';
const base = { id: 'r', repoUrl, branch: 'main', indexedAt: new Date(), headSha: 'abc', submodules: [] };
function link(id: string, folder: string, projectId: string | null = null, documentId: string | null = null) {
  return {
    id, projectId, documentId, folder, repository: base,
    project: projectId ? { id: projectId, workspaceId: 'ws', restricted: true } : null,
    document: documentId ? { projectId } : null,
  };
}
const path = 'lib/math.ts';
const edges = ['lib/util.ts', 'apps/web.ts', 'apps2/private.ts', 'docs/code.ts', 'lib2/private.ts']
  .map(importerPath => ({ importedPath: path, importerPath, names: ['add'] }));

function reader(bindings: ReturnType<typeof link>[], refreshed = false) {
  const imports = vi.fn(async () => edges);
  const prisma = {
    codeBinding: { findMany: async () => bindings },
    codeRepository: { findFirst: async () => refreshed ? null : { id: 'r' } },
    codeRepositoryImport: { findMany: imports },
    codeRepositoryFile: { findMany: async () => [{ path: 'lib/alone.ts' }, { path: 'lib/java.java' }, { path: 'private/x.ts' }] },
    componentDeclaration: { findMany: async () => [] },
    document: { findFirst: async ({ where }: { where: { id: string; projectId?: string } }) =>
      where.id === 'doc' && (!where.projectId || where.projectId === 'p') ? { projectId: 'p' } : null },
    project: { findFirst: async () => ({ id: 'p', restricted: true }) },
  };
  const components = {
    codeConnectors: async () => [],
    view: async () => ({ repository: 'org/app', warning: 'no-connector', paths: [path], symbols: [] }),
  };
  return { usage: new ComponentUsagesService(prisma as never, components as never, {} as never), imports };
}

describe('scope union', () => {
  it('reads one index once, unions visible folders and excludes siblings outside the context', async () => {
    const { usage, imports } = reader([
      link('w', 'lib'), link('p', 'lib', 'p'), link('a', 'apps', 'p'), link('d', 'lib', 'p', 'doc'),
      link('docsrc', 'docs', 'p', 'doc'), link('otherDoc', 'lib2', 'p', 'other'), link('otherProj', 'apps2', 'other'),
    ]);
    const paths = (r: Awaited<ReturnType<typeof usage.forPath>>) => r.usages.map(s => s.path);
    expect(paths(await usage.forPath(scope, { path }))).toEqual(['lib/util.ts']);
    expect(paths(await usage.forPath(scope, { path, projectId: 'p' }))).toEqual(['apps/web.ts', 'lib/util.ts']);
    imports.mockClear();
    const result = await usage.forPath(scope, { path, contextDocumentId: 'doc' });
    expect(imports).toHaveBeenCalledTimes(1);
    expect(paths(result)).toEqual(['apps/web.ts', 'docs/code.ts', 'lib/util.ts']);
    expect(result.sources).toHaveLength(1);
    expect(paths(await usage.forDocument(scope, 'doc'))).toEqual(paths(result));
    expect(paths(await usage.forPath(scope, { path, connectorId: 'w', contextDocumentId: 'doc' }))).toEqual(['lib/util.ts']);
    expect(await usage.forPath(scope, { path, contextDocumentId: 'doc', limit: 1 })).toMatchObject({ truncated: 2 });
  });

  it('drops rows when the checkout changed during the read', async () => {
    const { usage } = reader([link('w', 'lib')], true);
    expect(await usage.forPath(scope, { path, expectedHeadSha: 'abc' })).toMatchObject({
      matchesExpectedHead: false, sources: [{ issue: 'stale' }], usages: [],
    });
  });

  it('keeps source evidence but excludes other commits, including a complete miss', async () => {
    const { usage } = reader(['abc', 'def'].map(headSha => ({
      ...link(headSha, 'lib'), repository: { ...base, id: headSha, headSha },
    })));
    const res = await usage.forPath(scope, { path, expectedHeadSha: 'def' });
    expect(res).toMatchObject({ matchesExpectedHead: true, mixedRevisions: true, headSha: 'def', usages: [{ sourceIds: ['def'] }] });
    expect(res.sources).toHaveLength(2);
    expect(await usage.forPath(scope, { path, expectedHeadSha: 'other' })).toMatchObject({
      indexStatus: 'unavailable', targetStatus: 'unknown', matchesExpectedHead: false, headSha: null, usages: [],
    });
  });

  it('distinguishes a known file, an unsupported one and a missing path without exposing siblings', async () => {
    const { usage } = reader([{ ...link('w', 'lib'), repository: { ...base, hasInventory: true } }]);
    for (const [path, targetStatus] of [['lib/alone.ts','present'], ['lib/java.java','unsupported'], ['lib/missing.ts','missing'], ['**/x.ts','missing']]) {
      expect(await usage.forPath(scope, { path })).toMatchObject({ targetStatus, usages: [] });
    }
    expect((await reader([link('w', 'lib')]).usage.forPath(scope, { path: 'lib/alone.ts' })).targetStatus).toBe('unknown');
  });

  it('deduplicates equal checkouts across connections, keeping unequal repos and heads separate', async () => {
    const bindings = ['r', 'dup', 'different', 'newer'].map(id => ({
      ...link(id, 'lib'), repository: { ...base, id, repoUrl: id === 'different' ? repoUrl + '2' : repoUrl, headSha: id === 'newer' ? 'def' : 'abc' },
    }));
    const { usage } = reader(bindings);
    const result = await usage.forPath(scope, { path, limit: 1 });
    expect(result.usages[0].sourceIds).toEqual(['r', 'dup']);
    expect(result.truncated).toBe(2);
    expect(result.headSha).toBeNull();
    expect((await usage.forPath(scope, { path, repository: 'org/app' })).usages).toHaveLength(2);
  });

  it('rejects a missing or mismatched document and filters restricted projects before reading imports', async () => {
    const { usage, imports } = reader([link('d', '', 'p', 'doc'), link('p', '', 'p')]);
    await expect(usage.forPath(scope, { path, contextDocumentId: 'doc', projectId: 'other' })).rejects.toMatchObject({ status: 404 });
    await expect(usage.forPath(scope, { path, contextDocumentId: 'other' })).rejects.toMatchObject({ status: 404 });
    const member = { ...scope, bypass: false, denied: new Set(['p']) };
    await expect(usage.forPath(member, { path, projectId: 'p' })).rejects.toMatchObject({ status: 404 });
    expect(await usage.links(member)).toEqual([]);
    expect(await usage.forPath(scope, { path, connectorId: 'd' })).toMatchObject({ indexStatus: 'unresolved' });
    expect(imports).not.toHaveBeenCalled();
  });
});

describe('code repository lifecycle', () => {
  function setup() {
    const enqueueCode = vi.fn();
    const repository = { findMany: vi.fn(async () => [{ id: 'r', connectionId: 'c', requestedAt: null }]), upsert: vi.fn(async () => ({ id: 'r' })), updateMany: vi.fn(async () => ({ count: 1 })), deleteMany: vi.fn() };
    const binding = { upsert: vi.fn(), findFirst: vi.fn(async () => ({ repositoryId: 'r' })), delete: vi.fn() };
    const prisma = {
      project: { count: vi.fn(async () => 1) }, document: { count: vi.fn(async () => 0) },
      codeRepository: repository, codeBinding: binding, $transaction: (fn: (tx: unknown) => unknown) => fn(prisma),
    };
    const service = new CodeRepositoriesService(prisma as never, { validateCodeRepository: vi.fn() } as never, { enqueueCode } as never, {} as never);
    return { service, enqueueCode, repository, binding, prisma };
  }

  it('claims a due refresh once across competing sweepers', async () => {
    const { service, repository, enqueueCode } = setup();
    repository.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    await Promise.all([service.refreshDue(), service.refreshDue()]);
    expect(repository.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: 'r', requestedAt: null }),
    }));
    expect(enqueueCode).toHaveBeenCalledTimes(1);
    expect(enqueueCode).toHaveBeenCalledWith('r', expect.any(String), true);
  });

  it('does not require a project, uses a canonical identity and only drops the last unlinked index', async () => {
    const { service, enqueueCode, repository, binding, prisma } = setup();
    await service.link('connection', 'ws', { scope: 'workspace', repoUrl: 'git@github.com:Org/App.git', branch: 'Dev', folder: '/apps/web/' }, vi.fn());
    expect(prisma.project.count).not.toHaveBeenCalled();
    expect(repository.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: { workspaceId: 'ws', connectionId: 'connection', branch: 'Dev', repoUrl } }));
    expect(binding.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: { repositoryId: 'r', projectId: null, documentId: null, target: 'workspace:ws', folder: 'apps/web' },
    }));
    expect(enqueueCode).toHaveBeenCalledWith('r', expect.any(String), false);
    await service.unlink('connection', 'w');
    expect(repository.deleteMany).toHaveBeenCalledWith({ where: { connectionId: 'connection', id: 'r', bindings: { none: {} } } });
  });

  it('refuses mismatched destinations and invalid folders before saving', async () => {
    const { service, repository } = setup();
    await expect(service.link('c', 'ws', { repoUrl, scope: 'document', documentId: 'd', projectId: 'p' }, vi.fn())).rejects.toMatchObject({ status: 404 });
    await expect(service.link('c', 'ws', { repoUrl, scope: 'project' }, vi.fn())).rejects.toMatchObject({ status: 400 });
    await expect(service.link('c', 'ws', { repoUrl, scope: 'workspace', folder: 'app/../hidden' }, vi.fn())).rejects.toMatchObject({ status: 400 });
    expect(repository.upsert).not.toHaveBeenCalled();
  });
});
