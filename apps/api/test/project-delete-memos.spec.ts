import { describe, expect, it, vi } from 'vitest';
import { ProjectCascadeService } from '../src/projects/project-cascade.service.js';
import { ProjectsService } from '../src/projects/projects.service.js';

/**
 * #901, then #1505: the rows that name a project but are not its contents.
 * A deleted project's memos moved nowhere and no screen listed them; they now
 * count as holdings, move on a move, and are destroyed with their audio on a
 * cascade. The memo settings and — docs/features/88 § Deletion 3 — the notes
 * filed to the project, with the copy of that filing on their findings, follow
 * the contents on a move and are unfiled when the project goes.
 */
const WS = 'ws-1';

/**
 * A Prisma stand-in: every delegate call is recorded, counts come from the two
 * fixtures. A delegate is created for any model, so a new write under test needs
 * no harness change — only an assertion.
 */
function fakePrisma(
  memos: Array<{ projectId: string; audioKey: string }>,
  documents: Array<{ id: string; projectId: string }> = [],
) {
  const calls: Array<[string, string, unknown]> = [];
  const delegate = (model: string) =>
    new Proxy(
      {},
      {
        get: (_o, op: string) =>
          vi.fn(async (args: { where?: { projectId?: string; id?: string; documentId?: { in: string[] } } } = {}) => {
            calls.push([model, op, args]);
            const mine = memos.filter((m) => m.projectId === args.where?.projectId);
            if (model === 'project' && op === 'findUnique') return { id: args.where?.id, workspaceId: WS, name: 'Old' };
            if (model === 'project' && op === 'count') return 1;
            if (model === 'memo' && op === 'count') return mine.length;
            if (model === 'memo' && op === 'findMany') return mine;
            if (model === 'document' && op === 'findMany') {
              return documents.filter((d) => d.projectId === args.where?.projectId);
            }
            if (op === 'count') return 0;
            if (op === 'findMany') return [];
            return { count: 0 };
          }),
      },
    );
  const prisma: Record<string, unknown> = new Proxy(
    {
      $executeRaw: async () => 1,
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
    } as Record<string, unknown>,
    { get: (o, k: string) => (k in o ? o[k] : (o[k] = delegate(k))) },
  );
  const made = (model: string, op: string) => calls.filter(([m, o]) => m === model && o === op).map(([, , a]) => a);
  /** Where in the recorded sequence a write first landed, for an ordering proof. */
  const at = (model: string, op: string) => calls.findIndex(([m, o]) => m === model && o === op);
  return { prisma, made, at };
}

const service = (prisma: unknown) => {
  const projects = new ProjectsService(
    prisma as never,
    { record: async () => undefined } as never,
    { recomputeRestrictedBy: async () => undefined } as never,
    { rehomeBranches: async () => undefined } as never,
  );
  return projects;
};

describe('deleting a project with memos (#901, #1505)', () => {
  const memos = [
    { projectId: 'p1', audioKey: 'workspaces/ws-1/memos/m1/source.mp3' },
    { projectId: 'p1', audioKey: '' },
  ];

  it('counts memos as holdings, so a project holding only memos is not empty', async () => {
    const { prisma } = fakePrisma(memos);
    await expect(service(prisma).remove('p1')).rejects.toMatchObject({
      response: { reason: 'not-empty', counts: { memos: 2 } },
    });
  });

  it('a move takes the memos and the memo settings to the destination', async () => {
    const { prisma, made } = fakePrisma(memos);
    const res = await service(prisma).remove('p1', 'u1', { moveContentsTo: 'p2' });
    expect(res.moved.memos).toBe(2);
    const moved = { where: { projectId: 'p1' }, data: { projectId: 'p2' } };
    for (const model of ['memo', 'plaudLink', 'plaudImport', 'memoType']) {
      expect(made(model, 'updateMany')).toContainEqual(moved);
    }
  });

  it('a move files the notes and their findings under the destination, keeping the workspace', async () => {
    const { prisma, made } = fakePrisma(memos);
    await service(prisma).remove('p1', 'u1', { moveContentsTo: 'p2' });
    // Both columns come from the destination's row: a move is same-workspace
    // today, and a cross-workspace one must carry the note's filing with it
    // rather than leave it naming the old workspace.
    expect(made('note', 'updateMany')).toContainEqual({
      where: { projectId: 'p1' },
      data: { projectId: 'p2', workspaceId: WS },
    });
    expect(made('noteFinding', 'updateMany')).toContainEqual({
      where: { projectId: 'p1' },
      data: { projectId: 'p2' },
    });
  });

  it('a cross-workspace move would carry the note’s filing: the destination row decides both columns', async () => {
    const { prisma, made } = fakePrisma(memos);
    const projects = service(prisma);
    // The gate refuses a destination in another workspace today, so this stubs
    // it to the destination the helper is written for: a future cross-workspace
    // move must take `workspace_id` from that row, never from the old project
    // (the two are equal on every reachable input, which is what the case above
    // cannot distinguish).
    vi.spyOn(projects, 'requireProjectInWorkspace').mockResolvedValue({
      id: 'p2',
      workspaceId: 'ws-2',
    } as never);
    await projects.remove('p1', 'u1', { moveContentsTo: 'p2' });
    expect(made('note', 'updateMany')).toContainEqual({
      where: { projectId: 'p1' },
      data: { projectId: 'p2', workspaceId: 'ws-2' },
    });
  });

  it('a cascade destroys the memos and purges their audio, and nulls the memo settings', async () => {
    const { prisma, made } = fakePrisma(memos);
    const storage = { purgeObjectVersions: vi.fn(async () => undefined) };
    const cascade = new ProjectCascadeService(prisma as never, storage as never, {} as never, {} as never);
    const res = await service(prisma).remove('p1', 'u1', {
      confirm: 'Old',
      cascade: (id, ws) => cascade.cascade(id, ws),
    });
    expect(res.destroyed?.memos).toBe(2);
    expect(made('memo', 'deleteMany')).toContainEqual({ where: { projectId: 'p1' } });
    expect(storage.purgeObjectVersions.mock.calls).toEqual([['workspaces/ws-1/memos/m1/source.mp3']]);
    const nulled = { where: { projectId: 'p1' }, data: { projectId: null } };
    for (const model of ['plaudLink', 'plaudImport', 'memoType']) {
      expect(made(model, 'updateMany')).toContainEqual(nulled);
    }
  });

  it('a cascade deletes the findings of the pages it destroys, before the pages, and keeps references', async () => {
    const { prisma, made, at } = fakePrisma(memos, [
      { id: 'd1', projectId: 'p1' },
      { id: 'd2', projectId: 'p1' },
    ]);
    const storage = { purgeObjectVersions: vi.fn(async () => undefined) };
    const graph = { deleteDocumentGraph: vi.fn(async () => undefined) };
    const cascade = new ProjectCascadeService(prisma as never, storage as never, graph as never, {} as never);
    await service(prisma).remove('p1', 'u1', { confirm: 'Old', cascade: (id, ws) => cascade.cascade(id, ws) });

    // A finding carries a verbatim quote of its page: the quote goes with the
    // page, and before the page row does — exactly as workspace teardown
    // already deletes the findings of a deleted workspace.
    expect(made('noteFinding', 'deleteMany')).toContainEqual({ where: { documentId: { in: ['d1', 'd2'] } } });
    expect(at('noteFinding', 'deleteMany')).toBeGreaterThanOrEqual(0);
    expect(at('noteFinding', 'deleteMany')).toBeLessThan(at('document', 'deleteMany'));
    // The note survives; its filing does not name a project that is gone.
    expect(made('note', 'updateMany')).toContainEqual({
      where: { projectId: 'p1' },
      data: { projectId: null, workspaceId: null },
    });
    expect(made('noteFinding', 'updateMany')).toContainEqual({
      where: { projectId: 'p1' },
      data: { projectId: null },
    });
    // A reference holds only the note's own words, so it stays and reads
    // `withheld` from the missing page.
    expect(made('noteReference', 'deleteMany')).toEqual([]);
  });

  it('an empty project still nulls the memo settings that name it', async () => {
    const { prisma, made } = fakePrisma([]);
    await service(prisma).remove('p1');
    expect(made('plaudLink', 'updateMany')).toContainEqual({ where: { projectId: 'p1' }, data: { projectId: null } });
  });

  it('an empty project’s delete unfiles the notes that name it, their findings included', async () => {
    const { prisma, made } = fakePrisma([]);
    await service(prisma).remove('p1');
    // Both filing columns go, so the note's audit starts from `all` like any
    // unfiled note's — never a `workspace_id` naming a project that is gone.
    expect(made('note', 'updateMany')).toContainEqual({
      where: { projectId: 'p1' },
      data: { projectId: null, workspaceId: null },
    });
    expect(made('noteFinding', 'updateMany')).toContainEqual({
      where: { projectId: 'p1' },
      data: { projectId: null },
    });
  });
});
