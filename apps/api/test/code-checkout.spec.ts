import { describe, expect, it, vi } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { safeFetch } from '../src/common/safe-fetch.js';
import { codeCheckout, mountSubmodules, remoteUrl } from '../src/connectors/adapters/code-checkout.js';
import type { ConnectorContext } from '../src/connectors/adapters/connector.types.js';
import { TreeSitterService } from '../src/connectors/adapters/tree-sitter.service.js';
import { CodeRepositoriesService } from '../src/connectors/code-repositories.service.js';

vi.mock('../src/common/safe-fetch.js', () => ({ safeFetch: vi.fn() }));

const root = 'a'.repeat(40);
const pin = 'b'.repeat(40);
const nested = 'c'.repeat(40);
const packagesTree = 'd'.repeat(40);
const manifest = '[submodule "lib"]\n path = packages/lib\n url = ../lib.git\n branch = moving\n' +
  '[submodule "other"]\n path = closed\n url = https://gitlab.com/team/closed.git\n';
const ctx = () => ({
  config: { repoUrl: 'https://github.com/org/root', branch: 'Release/V1' },
  allowPrivate: true, credential: 'test', debug: vi.fn(),
}) as unknown as ConnectorContext;

function archive(files: Record<string, string>) {
  const bytes = zipSync(Object.fromEntries(Object.entries(files).map(([file, value]) => ['wrapper/' + file, strToU8(value)])));
  return new Response(new Uint8Array(bytes));
}

function github() {
  const link = (path: string, sha: string) => ({ mode: '160000', type: 'commit', path, sha });
  return vi.mocked(safeFetch).mockReset().mockImplementation(async (url) => {
    const path = String(url);
    if (path.endsWith('/commits/Release%2FV1')) return Response.json({ sha: root });
    if (path.endsWith('/root/zip/' + root)) return archive({
      '.gitmodules': manifest, 'app.ts': "import { add } from './packages/lib/math'; add()",
    });
    if (path.endsWith('/git/trees/' + root)) {
      return Response.json({ tree: [{ path: 'packages', type: 'tree', mode: '040000', sha: packagesTree }, link('closed', nested)] });
    }
    if (path.endsWith('/git/trees/' + packagesTree)) return Response.json({ tree: [link('lib', pin)] });
    if (path.endsWith('/lib/zip/' + pin)) return archive({
      'math.ts': "export { add } from './src/add'",
      '.gitmodules': '[submodule "nested"]\npath=src\nurl=git@github.com:org/math.git',
    });
    if (path.endsWith('/git/trees/' + pin)) return Response.json({ tree: [link('src', nested)] });
    if (path.endsWith('/math/zip/' + nested)) return archive({ 'add.ts': 'export const add = () => 1' });
    return new Response('missing', { status: 404 });
  });
}

describe('pinned code checkout', () => {
  it('resolves relative and SSH remotes, preserving nested GitLab namespaces', () => {
    expect(remoteUrl('../shared.git', 'https://gitlab.com/group/sub/repo')).toBe('https://gitlab.com/group/sub/shared');
    expect(remoteUrl('git@github.com:Team/App.git')).toBe('https://github.com/team/app');
    expect(remoteUrl('https://user@github.com/team/repo')).toBeNull();
    expect(remoteUrl('https://gitlab.internal/g/p', 'https://github.com/team/repo')).toBeNull();
  });

  it('uses exact pins recursively and sends no credentials to another origin', async () => {
    const fetch = github();
    const { files, headSha, submodules } = await codeCheckout(ctx());
    expect(headSha).toBe(root);
    expect(files.has('packages/lib/src/add.ts')).toBe(true);
    expect(submodules).toMatchObject([
      { path: 'packages/lib', commit: pin, status: 'indexed' },
      { path: 'packages/lib/src', commit: nested, status: 'indexed' },
      { path: 'closed', commit: nested, status: 'unavailable' },
    ]);
    const cross = fetch.mock.calls.find(([url]) => String(url).includes('gitlab.com'))!;
    expect(cross[1]?.headers).toEqual({});
    expect(cross[2]).toBe(false);
    expect(fetch.mock.calls.filter(([url]) => String(url).includes('/commits/'))).toHaveLength(1);
  });

  it('follows paginated GitLab gitlinks in a subgroup and stops recursive cycles', async () => {
    const fetch = vi.mocked(safeFetch).mockReset().mockImplementation(async url => {
      if (String(url).endsWith('page=1')) return Response.json([], { headers: { 'x-next-page': '2' } });
      return Response.json([{ mode: '160000', type: 'commit', id: root, path: 'again' }]);
    });
    const gitlab = { ...ctx(), config: { repoUrl: 'https://gitlab.com/group/sub/repo' } };
    const parent = { headSha: root, branch: 'main', skipped: { oversize: 0, binary: 0 },
      files: new Map([['.gitmodules', strToU8('[submodule "loop"]\npath=again\nurl=../repo.git')]]) };
    const { submodules } = await mountSubmodules(gitlab, parent);
    expect(submodules).toMatchObject([{ path: 'again', status: 'cycle', commit: root }]);
    expect(fetch.mock.calls[1][0]).toContain('/group%2Fsub%2Frepo/repository/tree?path=&per_page=100&ref=' + root + '&page=2');
    fetch.mockClear();
    expect((await mountSubmodules(gitlab, { ...parent, headSha: null })).submodules[0].status).toBe('unavailable');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('indexes a parent import across a gitlink with the real parser and ignores a superseded run', async () => {
    github();
    const imports = { deleteMany: vi.fn(), createMany: vi.fn() };
    const repo = { findFirst: vi.fn(async () => ({ id: 'r' })), updateMany: vi.fn(async () => ({ count: 1 })) };
    const inventory = { deleteMany: vi.fn(), createMany: vi.fn() };
    const prisma = { codeRepositoryFile: inventory, codeRepository: repo, codeRepositoryImport: imports, $transaction: (cb: (tx: unknown) => unknown) => cb(prisma) };
    const service = new CodeRepositoriesService(prisma as never, { codeIndexContext: ctx } as never, {} as never, new TreeSitterService());
    await service.index('r', 'first');
    expect(imports.createMany).toHaveBeenCalledWith({ data: expect.arrayContaining([
      { repositoryId: 'r', importerPath: 'app.ts', importedPath: 'packages/lib/math.ts', names: ['add'] },
    ]) });
    expect(inventory.createMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.arrayContaining([expect.objectContaining({ path: 'packages/lib/math.ts' })]),
    }));
    repo.updateMany.mockResolvedValueOnce({ count: 0 });
    await service.index('r', 'stale');
    expect(imports.deleteMany).toHaveBeenCalledTimes(1);
    vi.mocked(safeFetch).mockResolvedValue(new Response('', { status: 404 }));
    await expect(service.index('r', 'failed')).rejects.toThrow('Code indexing failed');
    expect(repo.updateMany).toHaveBeenLastCalledWith({ where: { id: 'r', pendingId: 'failed' }, data: { pendingId: null, failed: true } });
    expect(imports.deleteMany).toHaveBeenCalledTimes(1);
  });
});
