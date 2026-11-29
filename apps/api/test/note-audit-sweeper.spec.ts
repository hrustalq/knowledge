import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { NoteAuditSweeper } from '../src/notes/note-audit.sweeper.js';
import { AUDIT_LEASE_MS, AUDIT_SETTLE_GRACE_MS } from '../src/notes/notes.constants.js';

/**
 * The audit lease's sweeper (#1438) and the cycle it now persists (#1439,
 * docs/features/88 § Cross-workspace audit): what keeps a lease alive, what a
 * settled cycle writes, and what a stale pass must not touch.
 *
 * The fakes apply the predicates the sweeper passes — the grace cutoff, the
 * ordering, the job's `noteId`/`type`, the runs' ids — and count their own
 * calls: a `count` that ignored `where`, or a `findMany` that returned its
 * fixtures regardless of the `lt`, would make every “kept” case pass for the
 * wrong reason.
 */

interface NoteRow {
  id: string;
  auditClaimedAt: Date | null;
  auditedAt: Date | null;
  summary: string | null;
  auditSkipped: unknown;
  /** The note's current filing; the analysis follows the pass here (#1448). */
  workspaceId?: string | null;
  /** The stored analysis, as the stamp leaves it. */
  errorAnalysis?: unknown;
}

interface RunRow {
  id?: string;
  /** The workspace the pass ran in — the one whose set a succeeded run replaces. */
  workspaceId?: string;
  subjectKey?: string | null;
  status: string;
  summary?: string | null;
  details?: unknown;
}

interface JobRow {
  noteId: string;
  type: string;
  status: string;
  payload?: unknown;
  createdAt?: Date;
}

interface StoredFinding {
  id?: string;
  noteId: string;
  workspaceId: string;
  projectId: string | null;
  documentId: string | null;
  revisionId: string | null;
  kind: string;
  quote: string | null;
  segmentIndex: number;
}

interface PageRow {
  id: string;
  projectId: string;
  workspaceId: string;
}

const now = new Date('2026-11-29T12:00:00.000Z');
const ago = (ms: number) => new Date(now.getTime() - ms);

const note = (over: Partial<NoteRow> = {}): NoteRow => ({
  id: 'n1',
  auditClaimedAt: null,
  auditedAt: null,
  summary: null,
  auditSkipped: null,
  workspaceId: null,
  ...over,
});

/** The 3.3 `details` shape one pass leaves, with #1448's analysis beside the findings. */
const detailsOf = (findings: unknown[], errorAnalysis?: unknown) => ({
  noteAudit: { findings, dropped: [], ...(errorAnalysis === undefined ? {} : { errorAnalysis }) },
});

/** The analysis a pass answers, before the sweeper maps its lines to ids. */
const analysisOf = (over: Record<string, unknown> = {}) => ({
  wentWrong: 'the deploy failed',
  cause: 'the rollback never ran',
  fix: 'run the rollback first',
  segmentIndices: [0],
  ...over,
});

function harness(
  options: { notes?: NoteRow[]; runs?: RunRow[]; jobs?: JobRow[]; pages?: PageRow[]; stored?: StoredFinding[] } = {},
) {
  const notes = (options.notes ?? []).map((row) => ({ ...row }));
  const runs = options.runs ?? [];
  const jobs = options.jobs ?? [];
  const pages = options.pages ?? [];
  const store: StoredFinding[] = [...(options.stored ?? [])];
  let minted = 0;
  const prisma = {
    note: {
      findMany: vi.fn(
        async (args: {
          where: { auditClaimedAt: { not: null; lt: Date } };
          orderBy: { auditClaimedAt: 'asc' | 'desc' };
          take: number;
        }) =>
          notes
            .filter(
              (row) => row.auditClaimedAt !== null && row.auditClaimedAt.getTime() < args.where.auditClaimedAt.lt.getTime(),
            )
            .sort((a, b) =>
              args.orderBy.auditClaimedAt === 'desc'
                ? b.auditClaimedAt!.getTime() - a.auditClaimedAt!.getTime()
                : a.auditClaimedAt!.getTime() - b.auditClaimedAt!.getTime(),
            )
            .slice(0, args.take)
            .map((row) => ({ id: row.id, auditClaimedAt: row.auditClaimedAt })),
      ),
      // The lease re-read before persisting: the row as it stands now, with the
      // filing the analysis follows (#1448).
      findUnique: vi.fn(async (args: { where: { id: string } }) => {
        const row = notes.find((candidate) => candidate.id === args.where.id);
        return row ? { auditClaimedAt: row.auditClaimedAt, workspaceId: row.workspaceId ?? null } : null;
      }),
      updateMany: vi.fn(
        async (args: {
          where: { id: string; auditClaimedAt: Date | null };
          data: {
            auditClaimedAt: null;
            auditedAt?: Date | null;
            summary?: string | null;
            auditSkipped?: unknown;
            errorAnalysis?: unknown;
          };
        }) => {
          const row = notes.find((candidate) => candidate.id === args.where.id);
          if (!row) return { count: 0 };
          // Guarded on the value read: a lease that moved is somebody else's.
          const same =
            args.where.auditClaimedAt === null
              ? row.auditClaimedAt === null
              : row.auditClaimedAt?.getTime() === args.where.auditClaimedAt.getTime();
          if (!same) return { count: 0 };
          row.auditClaimedAt = null;
          if ('auditedAt' in args.data) row.auditedAt = args.data.auditedAt ?? null;
          if ('summary' in args.data) row.summary = args.data.summary ?? null;
          if ('auditSkipped' in args.data) row.auditSkipped = args.data.auditSkipped;
          if ('errorAnalysis' in args.data) row.errorAnalysis = args.data.errorAnalysis;
          return { count: 1 };
        },
      ),
    },
    noteJob: {
      count: vi.fn(
        async (args: { where: { noteId: string; type: string; status: { in: string[] } } }) =>
          jobs.filter(
            (job) =>
              job.noteId === args.where.noteId &&
              job.type === args.where.type &&
              args.where.status.in.includes(job.status),
          ).length,
      ),
      findFirst: vi.fn(async (args: { where: { noteId: string; type: string }; orderBy: { createdAt: 'desc' } }) => {
        const hits = jobs
          .filter((job) => job.noteId === args.where.noteId && job.type === args.where.type)
          .sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0));
        return hits[0] ? { payload: hits[0].payload ?? null } : null;
      }),
    },
    agentRun: {
      count: vi.fn(
        async (args: { where: { subjectKey: string; status: { in: string[] } } }) =>
          runs.filter((run) => run.subjectKey === args.where.subjectKey && args.where.status.in.includes(run.status))
            .length,
      ),
      findMany: vi.fn(async (args: { where: { id: { in: string[] } } }) =>
        runs.filter((run) => run.id !== undefined && args.where.id.in.includes(run.id)),
      ),
    },
    noteFinding: {
      deleteMany: vi.fn(async (args: { where: { noteId: string; workspaceId: string } }) => {
        let removed = 0;
        for (let at = store.length - 1; at >= 0; at -= 1) {
          if (store[at]!.noteId === args.where.noteId && store[at]!.workspaceId === args.where.workspaceId) {
            store.splice(at, 1);
            removed += 1;
          }
        }
        return { count: removed };
      }),
      createManyAndReturn: vi.fn(async (args: { data: StoredFinding[] }) => {
        const rows = args.data.map((row) => {
          minted += 1;
          return { id: `id-${minted}`, kind: row.kind, segmentIndex: row.segmentIndex, documentId: row.documentId };
        });
        args.data.forEach((row, at) => store.push({ ...row, id: rows[at]!.id }));
        // Out of order on purpose: the mapping is by the rows' own fields.
        return [...rows].reverse();
      }),
    },
    document: {
      findMany: vi.fn(async (args: { where: { id: { in: string[] }; workspaceId?: string } }) =>
        pages.filter(
          (page) =>
            args.where.id.in.includes(page.id) &&
            (args.where.workspaceId === undefined || page.workspaceId === args.where.workspaceId),
        ),
      ),
    },
    $transaction: vi.fn(),
  };
  prisma.$transaction.mockImplementation(async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma));
  const sweeper = new NoteAuditSweeper(prisma as never);
  return { sweeper, prisma, notes, store };
}

const findingOf = (workspaceId: string, documentId: string) => ({
  kind: 'relevant',
  segmentIndex: 0,
  documentId,
  revisionId: 'r1',
  quote: 'q',
});

const storedOf = (workspaceId: string): StoredFinding => ({
  noteId: 'n1',
  workspaceId,
  projectId: null,
  documentId: null,
  revisionId: null,
  kind: 'gap',
  quote: null,
  segmentIndex: 0,
});

describe('NoteAuditSweeper', () => {
  it('never reads a fresh lease: the settle grace is the query’s cutoff', async () => {
    const { sweeper, prisma } = harness({
      notes: [note({ id: 'n1', auditClaimedAt: ago(AUDIT_SETTLE_GRACE_MS - 1_000) })],
    });

    await sweeper.sweep(now);

    const query = prisma.note.findMany.mock.calls[0]![0] as {
      where: { auditClaimedAt: { not: null; lt: Date } };
    };
    // The route commits the lease before the worker can fan out: a lease inside
    // the grace is not a candidate at all, so a job about to exist is safe.
    expect(now.getTime() - query.where.auditClaimedAt.lt.getTime()).toBe(AUDIT_SETTLE_GRACE_MS);
    expect(prisma.note.updateMany).not.toHaveBeenCalled();
    expect(prisma.agentRun.count).not.toHaveBeenCalled();
    expect(prisma.noteJob.count).not.toHaveBeenCalled();
  });

  it('clears a lease whose runs and jobs have all settled', async () => {
    const claimedAt = ago(5 * 60_000);
    const { sweeper, prisma, notes } = harness({
      notes: [note({ id: 'n1', auditClaimedAt: claimedAt })],
      // A settled run of this note and a finished job: neither is live.
      runs: [{ subjectKey: 'note:n1', status: 'succeeded' }],
      jobs: [{ noteId: 'n1', type: 'audit', status: 'done' }],
    });

    await sweeper.sweep(now);

    expect(prisma.agentRun.count).toHaveBeenCalledTimes(1);
    expect(prisma.noteJob.count).toHaveBeenCalledTimes(1);
    expect(prisma.note.updateMany).toHaveBeenCalledWith({
      where: { id: 'n1', auditClaimedAt: claimedAt },
      data: { auditClaimedAt: null },
    });
    expect(notes[0]!.auditClaimedAt).toBeNull();
  });

  it.each([['pending'], ['running']])('keeps the lease while a %s pass is live', async (status) => {
    const { sweeper, prisma } = harness({
      notes: [note({ id: 'n1', auditClaimedAt: ago(5 * 60_000) })],
      runs: [{ subjectKey: 'note:n1', status }],
    });

    await sweeper.sweep(now);

    expect(prisma.agentRun.count).toHaveBeenCalledTimes(1);
    expect(prisma.note.updateMany).not.toHaveBeenCalled();
  });

  it.each([['queued'], ['running']])('keeps the lease while an audit job is %s', async (status) => {
    const { sweeper, prisma } = harness({
      notes: [note({ id: 'n1', auditClaimedAt: ago(5 * 60_000) })],
      jobs: [{ noteId: 'n1', type: 'audit', status }],
    });

    await sweeper.sweep(now);

    expect(prisma.noteJob.count).toHaveBeenCalledTimes(1);
    expect(prisma.note.updateMany).not.toHaveBeenCalled();
  });

  it('counts only the rows the predicate names: another note’s run and a transcribe job keep nothing', async () => {
    const { sweeper, prisma } = harness({
      notes: [note({ id: 'n1', auditClaimedAt: ago(5 * 60_000) })],
      runs: [{ subjectKey: 'note:n2', status: 'running' }],
      jobs: [{ noteId: 'n1', type: 'transcribe', status: 'running' }],
    });

    await sweeper.sweep(now);

    expect(prisma.note.updateMany).toHaveBeenCalledTimes(1);
  });

  it('abandons the note when a newer request moved the lease between the batch read and the persist', async () => {
    const read = ago(5 * 60_000);
    const moved = ago(1_000);
    const { sweeper, prisma, notes, store } = harness({
      notes: [note({ id: 'n1', auditClaimedAt: moved, auditedAt: null })],
      runs: [{ id: 'run-1', subjectKey: 'note:n1', status: 'succeeded', details: detailsOf([findingOf('ws1', 'd1')]) }],
      jobs: [{ noteId: 'n1', type: 'audit', status: 'done', payload: { runs: 1, skipped: 0, runIds: ['run-1'] } }],
    });
    // The pass batched the stale value; the row moved under it.
    prisma.note.findMany.mockResolvedValueOnce([{ id: 'n1', auditClaimedAt: read }]);

    await sweeper.sweep(now);

    // A newer pass owns the note: the old cycle overwrites nothing and stamps nothing.
    expect(prisma.note.updateMany).not.toHaveBeenCalled();
    expect(prisma.agentRun.findMany).not.toHaveBeenCalled();
    expect(prisma.noteFinding.deleteMany).not.toHaveBeenCalled();
    expect(store).toEqual([]);
    expect(notes[0]!.auditClaimedAt).toEqual(moved);
    expect(notes[0]!.auditedAt).toBeNull();
  });

  it('leaves a dead running job alone: the route’s lease window is what reopens the note', async () => {
    // A worker killed mid-fan-out leaves a `running` job row behind. The
    // sweeper treats it as live, so the lease stays — and the route retakes a
    // lease older than AUDIT_LEASE_MS anyway, which is what keeps one crash
    // from freezing a note's audits.
    const { sweeper, prisma } = harness({
      notes: [note({ id: 'n1', auditClaimedAt: ago(AUDIT_LEASE_MS + 1_000) })],
      jobs: [{ noteId: 'n1', type: 'audit', status: 'running' }],
    });

    await sweeper.sweep(now);

    expect(prisma.note.updateMany).not.toHaveBeenCalled();
  });

  it('reads its batch newest-eligible first, so a lease that can never clear cannot hold the batch', async () => {
    const { sweeper, prisma } = harness({
      notes: [
        note({ id: 'new', auditClaimedAt: ago(2 * 60_000) }),
        note({ id: 'old', auditClaimedAt: ago(60 * 60_000) }),
      ],
    });

    await sweeper.sweep(now);

    const query = prisma.note.findMany.mock.calls[0]![0] as { where: unknown; orderBy: unknown; take: number };
    expect(query.where).toEqual({
      auditClaimedAt: { not: null, lt: new Date(now.getTime() - AUDIT_SETTLE_GRACE_MS) },
    });
    expect(query.orderBy).toEqual({ auditClaimedAt: 'desc' });
    expect(query.take).toBe(50);
    // Both were eligible and settled, so both were cleared — oldest included.
    expect(prisma.note.updateMany).toHaveBeenCalledTimes(2);
  });
});

describe('NoteAuditSweeper — one settled cycle, one persist (#1439)', () => {
  const claimedAt = () => ago(5 * 60_000);

  it('replaces every succeeded workspace’s set, then stamps the cycle in runIds order', async () => {
    const lease = claimedAt();
    const { sweeper, prisma, notes, store } = harness({
      notes: [note({ id: 'n1', auditClaimedAt: lease })],
      pages: [
        { id: 'd1', projectId: 'p1', workspaceId: 'ws1' },
        { id: 'd3', projectId: 'p3', workspaceId: 'ws3' },
        { id: 'd9', projectId: 'p9', workspaceId: 'ws2' },
      ],
      // The failed run's workspace keeps what it had, even though the run
      // carries findings of its own.
      stored: [storedOf('ws2')],
      runs: [
        // Neither the fixtures' order nor the summaries' order is `runIds`
        // order, so both the replace order and the recap prove the plan's.
        { id: 'run-3', workspaceId: 'ws3', subjectKey: 'note:n1', status: 'succeeded', summary: 'third recap', details: detailsOf([findingOf('ws3', 'd3')]) },
        { id: 'run-2', workspaceId: 'ws2', subjectKey: 'note:n1', status: 'failed', summary: 'failed recap', details: detailsOf([findingOf('ws2', 'd9')]) },
        { id: 'run-1', workspaceId: 'ws1', subjectKey: 'note:n1', status: 'succeeded', summary: 'first recap', details: detailsOf([findingOf('ws1', 'd1')]) },
      ],
      jobs: [
        {
          noteId: 'n1',
          type: 'audit',
          status: 'done',
          payload: { runs: 3, skipped: 1, skippedWorkspaces: ['ws4'], runIds: ['run-2', 'run-1', 'run-3'] },
        },
      ],
    });

    await sweeper.sweep(now);

    // One replace per *succeeded* workspace, in `runIds` order — the failed
    // run's workspace is not touched, findings or not.
    expect(prisma.noteFinding.deleteMany.mock.calls.map(([args]) => args.where)).toEqual([
      { noteId: 'n1', workspaceId: 'ws1' },
      { noteId: 'n1', workspaceId: 'ws3' },
    ]);
    expect(store.map((row) => [row.workspaceId, row.projectId])).toEqual([
      ['ws2', null],
      ['ws1', 'p1'],
      ['ws3', 'p3'],
    ]);
    // The stamp is one guarded write: the first *succeeded* run's recap in
    // `runIds` order — not the first entry's — the job's skipped workspaces,
    // the audit time.
    expect(prisma.note.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.note.updateMany).toHaveBeenCalledWith({
      where: { id: 'n1', auditClaimedAt: lease },
      data: {
        auditedAt: now,
        summary: 'first recap',
        auditSkipped: ['ws4'],
        auditClaimedAt: null,
        // The owning pass read its workspace but answered no analysis (#1448):
        // a reading with no analysis clears the column.
        errorAnalysis: Prisma.DbNull,
      },
    });
    expect(notes[0]!.auditedAt).toEqual(now);
    expect(notes[0]!.auditSkipped).toEqual(['ws4']);
  });

  it('a failed workspace keeps its previous rows even when its run carries findings', async () => {
    const lease = claimedAt();
    const { sweeper, prisma, notes, store } = harness({
      notes: [note({ id: 'n1', auditClaimedAt: lease })],
      pages: [{ id: 'd9', projectId: 'p9', workspaceId: 'ws2' }],
      stored: [storedOf('ws2')],
      runs: [
        { id: 'run-1', workspaceId: 'ws1', subjectKey: 'note:n1', status: 'succeeded', summary: 'ok', details: detailsOf([]) },
        // A failed pass that did read something before it failed: its partial
        // findings must not replace the set a previous pass wrote.
        {
          id: 'run-2',
          workspaceId: 'ws2',
          subjectKey: 'note:n1',
          status: 'failed',
          summary: 'partial',
          details: detailsOf([findingOf('ws2', 'd9')]),
        },
      ],
      jobs: [{ noteId: 'n1', type: 'audit', status: 'done', payload: { runs: 2, skipped: 0, runIds: ['run-1', 'run-2'] } }],
    });

    await sweeper.sweep(now);

    // Only the succeeded workspace was replaced — with the empty set it read.
    expect(prisma.noteFinding.deleteMany.mock.calls.map(([args]) => args.where.workspaceId)).toEqual(['ws1']);
    expect(store.map((row) => row.workspaceId)).toEqual(['ws2']);
    // …and the cycle is still a cycle: it read something, so it stamps.
    expect(prisma.note.updateMany).toHaveBeenCalledWith({
      where: { id: 'n1', auditClaimedAt: lease },
      data: { auditedAt: now, summary: 'ok', auditSkipped: [], auditClaimedAt: null, errorAnalysis: Prisma.DbNull },
    });
    expect(notes[0]!.auditedAt).toEqual(now);
  });

  it.each([['failed'], ['cancelled']])('a cycle with no succeeded run stamps nothing when every pass is %s', async (status) => {
    const lease = claimedAt();
    const { sweeper, prisma, notes } = harness({
      notes: [note({ id: 'n1', auditClaimedAt: lease })],
      runs: [{ id: 'run-1', subjectKey: 'note:n1', status }],
      jobs: [{ noteId: 'n1', type: 'audit', status: 'done', payload: { runs: 1, skipped: 0, runIds: ['run-1'] } }],
    });

    await sweeper.sweep(now);

    expect(prisma.noteFinding.deleteMany).not.toHaveBeenCalled();
    expect(prisma.note.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.note.updateMany).toHaveBeenCalledWith({
      where: { id: 'n1', auditClaimedAt: lease },
      data: { auditClaimedAt: null },
    });
    expect(notes[0]!.auditedAt).toBeNull();
    expect(notes[0]!.summary).toBeNull();
  });

  it('a planned: 0 cycle clears the lease and stamps nothing', async () => {
    const lease = claimedAt();
    const { sweeper, prisma, notes } = harness({
      notes: [note({ id: 'n1', auditClaimedAt: lease })],
      jobs: [{ noteId: 'n1', type: 'audit', status: 'done', payload: { planned: 0 } }],
    });

    await sweeper.sweep(now);

    expect(prisma.agentRun.findMany).not.toHaveBeenCalled();
    expect(prisma.note.updateMany).toHaveBeenCalledWith({
      where: { id: 'n1', auditClaimedAt: lease },
      data: { auditClaimedAt: null },
    });
    expect(notes[0]!.auditedAt).toBeNull();
  });

  it('a succeeded pass that read nothing replaces nothing but still counts for the stamp', async () => {
    const lease = claimedAt();
    const { sweeper, prisma, notes } = harness({
      notes: [note({ id: 'n1', auditClaimedAt: lease })],
      stored: [storedOf('ws1')],
      runs: [{ id: 'run-1', subjectKey: 'note:n1', status: 'succeeded', summary: 'no model' }],
      jobs: [{ noteId: 'n1', type: 'audit', status: 'done', payload: { runs: 1, skipped: 0, runIds: ['run-1'] } }],
    });

    await sweeper.sweep(now);

    // The workspace keeps the set it had — no reading, no replace.
    expect(prisma.noteFinding.deleteMany).not.toHaveBeenCalled();
    expect(notes[0]!.auditedAt).toEqual(now);
    expect(notes[0]!.summary).toBe('no model');
  });

  it('an older payload without skippedWorkspaces stamps an empty list', async () => {
    const lease = claimedAt();
    const { sweeper, notes } = harness({
      notes: [note({ id: 'n1', auditClaimedAt: lease })],
      runs: [{ id: 'run-1', subjectKey: 'note:n1', status: 'succeeded', details: detailsOf([]) }],
      // The row 3.3 wrote before this task: `skipped` was a count only.
      jobs: [{ noteId: 'n1', type: 'audit', status: 'done', payload: { runs: 1, skipped: 3, runIds: ['run-1'] } }],
    });

    await sweeper.sweep(now);

    expect(notes[0]!.auditSkipped).toEqual([]);
    expect(notes[0]!.auditedAt).toEqual(now);
  });

  it('a note with no audit job clears its lease and persists nothing', async () => {
    const lease = claimedAt();
    const { sweeper, prisma, notes } = harness({ notes: [note({ id: 'n1', auditClaimedAt: lease })] });

    await sweeper.sweep(now);

    expect(prisma.noteJob.findFirst).toHaveBeenCalledWith({
      where: { noteId: 'n1', type: 'audit' },
      orderBy: { createdAt: 'desc' },
      select: { payload: true },
    });
    expect(prisma.agentRun.findMany).not.toHaveBeenCalled();
    // The clear is the clear and nothing else: no stamp, no findings touched.
    expect(prisma.note.updateMany).toHaveBeenCalledWith({
      where: { id: 'n1', auditClaimedAt: lease },
      data: { auditClaimedAt: null },
    });
    expect(prisma.noteFinding.deleteMany).not.toHaveBeenCalled();
    expect(notes[0]!.auditClaimedAt).toBeNull();
  });

  it('keeps another note’s findings out of the replace: the job and the runs are this note’s', async () => {
    const lease = claimedAt();
    const { sweeper, prisma, store } = harness({
      notes: [note({ id: 'n1', auditClaimedAt: lease })],
      // A set this note already has: a job query that forgot `noteId` would
      // find n2's job, load n2's run and replace ws1 — the assertion below
      // would then fail on the delete.
      stored: [storedOf('ws1')],
      runs: [{ id: 'run-other', workspaceId: 'ws1', subjectKey: 'note:n2', status: 'succeeded', details: detailsOf([findingOf('ws1', 'd1')]) }],
      jobs: [{ noteId: 'n2', type: 'audit', status: 'done', payload: { runs: 1, skipped: 0, runIds: ['run-other'] } }],
    });

    await sweeper.sweep(now);

    // n1's latest job is n2's: it is not this note's cycle.
    expect(prisma.agentRun.findMany).not.toHaveBeenCalled();
    expect(prisma.noteFinding.deleteMany).not.toHaveBeenCalled();
    expect(prisma.noteFinding.createManyAndReturn).not.toHaveBeenCalled();
    expect(store.map((row) => row.workspaceId)).toEqual(['ws1']);
  });
});

describe('NoteAuditSweeper — which pass owns the note-level analysis (#1448)', () => {
  const claimedAt = () => ago(5 * 60_000);
  /** The data of the last stamp — the one guarded write that moves the column. */
  const stampData = (prisma: ReturnType<typeof harness>['prisma']) =>
    (prisma.note.updateMany.mock.calls.at(-1)![0] as { data: Record<string, unknown> }).data;

  it('the filed workspace’s pass wins over an earlier pass in plan order — a note re-filed mid-audit', async () => {
    const lease = claimedAt();
    const { sweeper, prisma, store } = harness({
      // The cycle was planned while the note was unfiled, and the person filed
      // it to ws2 before the passes settled.
      notes: [note({ id: 'n1', auditClaimedAt: lease, workspaceId: 'ws2' })],
      pages: [
        { id: 'd1', projectId: 'p1', workspaceId: 'ws1' },
        { id: 'd2', projectId: 'p2', workspaceId: 'ws2' },
      ],
      runs: [
        {
          id: 'run-1',
          workspaceId: 'ws1',
          subjectKey: 'note:n1',
          status: 'succeeded',
          details: detailsOf([findingOf('ws1', 'd1')], analysisOf({ wentWrong: 'from ws1' })),
        },
        {
          id: 'run-2',
          workspaceId: 'ws2',
          subjectKey: 'note:n1',
          status: 'succeeded',
          details: detailsOf([findingOf('ws2', 'd2')], analysisOf({ wentWrong: 'from ws2' })),
        },
      ],
      jobs: [{ noteId: 'n1', type: 'audit', status: 'done', payload: { runs: 2, skipped: 0, runIds: ['run-1', 'run-2'] } }],
    });

    await sweeper.sweep(now);

    const filedRow = store.find((row) => row.workspaceId === 'ws2')!;
    expect(stampData(prisma).errorAnalysis).toEqual({
      wentWrong: 'from ws2',
      cause: 'the rollback never ran',
      fix: 'run the rollback first',
      findingIds: [filedRow.id],
    });
  });

  it('an unfiled note takes the first succeeded pass in plan order', async () => {
    const lease = claimedAt();
    const { sweeper, prisma, store } = harness({
      notes: [note({ id: 'n1', auditClaimedAt: lease })],
      pages: [
        { id: 'd1', projectId: 'p1', workspaceId: 'ws1' },
        { id: 'd2', projectId: 'p2', workspaceId: 'ws2' },
      ],
      runs: [
        {
          id: 'run-1',
          workspaceId: 'ws1',
          subjectKey: 'note:n1',
          status: 'succeeded',
          details: detailsOf([findingOf('ws1', 'd1')], analysisOf({ wentWrong: 'from ws1' })),
        },
        {
          id: 'run-2',
          workspaceId: 'ws2',
          subjectKey: 'note:n1',
          status: 'succeeded',
          details: detailsOf([findingOf('ws2', 'd2')], analysisOf({ wentWrong: 'from ws2' })),
        },
      ],
      jobs: [{ noteId: 'n1', type: 'audit', status: 'done', payload: { runs: 2, skipped: 0, runIds: ['run-1', 'run-2'] } }],
    });

    await sweeper.sweep(now);

    expect(stampData(prisma).errorAnalysis).toMatchObject({ wentWrong: 'from ws1', findingIds: ['id-1'] });
    expect(store).toHaveLength(2);
  });

  it('a failed pass never owns it, even when its answer carries an analysis', async () => {
    const lease = claimedAt();
    const { sweeper, prisma } = harness({
      notes: [note({ id: 'n1', auditClaimedAt: lease, workspaceId: 'ws1' })],
      pages: [{ id: 'd2', projectId: 'p2', workspaceId: 'ws2' }],
      runs: [
        {
          id: 'run-1',
          workspaceId: 'ws1',
          subjectKey: 'note:n1',
          status: 'failed',
          details: detailsOf([], analysisOf({ wentWrong: 'from the failed pass' })),
        },
        {
          id: 'run-2',
          workspaceId: 'ws2',
          subjectKey: 'note:n1',
          status: 'succeeded',
          details: detailsOf([findingOf('ws2', 'd2')], analysisOf({ wentWrong: 'from ws2' })),
        },
      ],
      jobs: [{ noteId: 'n1', type: 'audit', status: 'done', payload: { runs: 2, skipped: 0, runIds: ['run-1', 'run-2'] } }],
    });

    await sweeper.sweep(now);

    expect(stampData(prisma).errorAnalysis).toMatchObject({ wentWrong: 'from ws2' });
  });

  it('a pass with no reading leaves the column untouched, even when a later pass answered one', async () => {
    const lease = claimedAt();
    const { sweeper, prisma, notes } = harness({
      notes: [
        note({
          id: 'n1',
          auditClaimedAt: lease,
          workspaceId: 'ws1',
          errorAnalysis: { wentWrong: 'the analysis an earlier cycle stored' },
        }),
      ],
      pages: [{ id: 'd2', projectId: 'p2', workspaceId: 'ws2' }],
      runs: [
        // The filed workspace's pass had no transcript and no model: it read
        // nothing, so it owns nothing — the column keeps what it held.
        { id: 'run-1', workspaceId: 'ws1', subjectKey: 'note:n1', status: 'succeeded', summary: 'no model' },
        {
          id: 'run-2',
          workspaceId: 'ws2',
          subjectKey: 'note:n1',
          status: 'succeeded',
          details: detailsOf([findingOf('ws2', 'd2')], analysisOf({ wentWrong: 'from ws2' })),
        },
      ],
      jobs: [{ noteId: 'n1', type: 'audit', status: 'done', payload: { runs: 2, skipped: 0, runIds: ['run-1', 'run-2'] } }],
    });

    await sweeper.sweep(now);

    expect('errorAnalysis' in stampData(prisma)).toBe(false);
    expect(notes[0]!.errorAnalysis).toEqual({ wentWrong: 'the analysis an earlier cycle stored' });
    // The later pass still replaced its own workspace's findings.
    expect(notes[0]!.auditedAt).toEqual(now);
  });

  it('a reading with no analysis clears the column: the last successful pass’s, not one ever', async () => {
    const lease = claimedAt();
    const { sweeper, prisma, notes } = harness({
      notes: [
        note({ id: 'n1', auditClaimedAt: lease, workspaceId: 'ws1', errorAnalysis: { wentWrong: 'an earlier answer' } }),
      ],
      pages: [{ id: 'd1', projectId: 'p1', workspaceId: 'ws1' }],
      runs: [
        {
          id: 'run-1',
          workspaceId: 'ws1',
          subjectKey: 'note:n1',
          status: 'succeeded',
          // The note no longer reports a failure, so the pass answers no analysis.
          details: detailsOf([findingOf('ws1', 'd1')]),
        },
      ],
      jobs: [{ noteId: 'n1', type: 'audit', status: 'done', payload: { runs: 1, skipped: 0, runIds: ['run-1'] } }],
    });

    await sweeper.sweep(now);

    expect(stampData(prisma).errorAnalysis).toBe(Prisma.DbNull);
    expect(notes[0]!.errorAnalysis).toBe(Prisma.DbNull);
  });

  it('a crash between the replace and the stamp re-maps the ids on the next tick', async () => {
    const lease = claimedAt();
    const { sweeper, prisma, notes, store } = harness({
      notes: [note({ id: 'n1', auditClaimedAt: lease, workspaceId: 'ws1' })],
      pages: [{ id: 'd1', projectId: 'p1', workspaceId: 'ws1' }],
      runs: [
        {
          id: 'run-1',
          workspaceId: 'ws1',
          subjectKey: 'note:n1',
          status: 'succeeded',
          details: detailsOf([findingOf('ws1', 'd1')], analysisOf()),
        },
      ],
      jobs: [{ noteId: 'n1', type: 'audit', status: 'done', payload: { runs: 1, skipped: 0, runIds: ['run-1'] } }],
    });
    // The first tick writes the findings, then dies before the stamp.
    prisma.note.updateMany.mockRejectedValueOnce(new Error('the process died'));

    await sweeper.sweep(now);

    expect(notes[0]!.auditedAt).toBeNull();
    expect(store.map((row) => row.id)).toEqual(['id-1']);

    // The lease is still held, so the next tick repeats the replace — fresh
    // ids — and stamps once with the ids it just wrote, not the dead ones.
    await sweeper.sweep(now);

    expect(store.map((row) => row.id)).toEqual(['id-2']);
    expect(stampData(prisma).errorAnalysis).toMatchObject({ findingIds: ['id-2'] });
    expect(notes[0]!.auditedAt).toEqual(now);
  });
});
