import { describe, expect, it, vi } from 'vitest';
import { NoteAuditSweeper } from '../src/notes/note-audit.sweeper.js';
import { AUDIT_LEASE_MS, AUDIT_SETTLE_GRACE_MS } from '../src/notes/notes.constants.js';

/**
 * The audit lease's sweeper (#1438, docs/features/88 § Cross-workspace audit):
 * what keeps a lease alive, what frees it, and what a stale pass must not
 * touch. The fakes apply the predicates the sweeper passes — the grace cutoff
 * and the ordering included — and count their own calls: a `count` that ignored
 * `where`, or a `findMany` that returned its fixtures regardless of the `lt`,
 * would make every “kept” case pass for the wrong reason.
 */

interface NoteRow {
  id: string;
  auditClaimedAt: Date | null;
}

interface RunRow {
  subjectKey: string | null;
  status: string;
}

interface JobRow {
  noteId: string;
  type: string;
  status: string;
}

const now = new Date('2026-11-29T12:00:00.000Z');
const ago = (ms: number) => new Date(now.getTime() - ms);

function harness(options: { notes?: NoteRow[]; runs?: RunRow[]; jobs?: JobRow[] } = {}) {
  const notes = (options.notes ?? []).map((note) => ({ ...note }));
  const runs = options.runs ?? [];
  const jobs = options.jobs ?? [];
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
              (note) =>
                note.auditClaimedAt !== null &&
                note.auditClaimedAt.getTime() < args.where.auditClaimedAt.lt.getTime(),
            )
            .sort((a, b) =>
              args.orderBy.auditClaimedAt === 'desc'
                ? b.auditClaimedAt!.getTime() - a.auditClaimedAt!.getTime()
                : a.auditClaimedAt!.getTime() - b.auditClaimedAt!.getTime(),
            )
            .slice(0, args.take)
            .map((note) => ({ id: note.id, auditClaimedAt: note.auditClaimedAt })),
      ),
      updateMany: vi.fn(async (args: { where: { id: string; auditClaimedAt: Date | null }; data: { auditClaimedAt: null } }) => {
        const note = notes.find((row) => row.id === args.where.id);
        if (!note) return { count: 0 };
        // Guarded on the value read: a lease that moved is somebody else's.
        const same =
          args.where.auditClaimedAt === null
            ? note.auditClaimedAt === null
            : note.auditClaimedAt?.getTime() === args.where.auditClaimedAt.getTime();
        if (!same) return { count: 0 };
        note.auditClaimedAt = null;
        return { count: 1 };
      }),
    },
    agentRun: {
      count: vi.fn(
        async (args: { where: { subjectKey: string; status: { in: string[] } } }) =>
          runs.filter(
            (run) => run.subjectKey === args.where.subjectKey && args.where.status.in.includes(run.status),
          ).length,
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
    },
  };
  const sweeper = new NoteAuditSweeper(prisma as never);
  return { sweeper, prisma, notes };
}

describe('NoteAuditSweeper', () => {
  it('never reads a fresh lease: the settle grace is the query’s cutoff', async () => {
    const { sweeper, prisma } = harness({
      notes: [{ id: 'n1', auditClaimedAt: ago(AUDIT_SETTLE_GRACE_MS - 1_000) }],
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
      notes: [{ id: 'n1', auditClaimedAt: claimedAt }],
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
      notes: [{ id: 'n1', auditClaimedAt: ago(5 * 60_000) }],
      runs: [{ subjectKey: 'note:n1', status }],
    });

    await sweeper.sweep(now);

    expect(prisma.agentRun.count).toHaveBeenCalledTimes(1);
    expect(prisma.note.updateMany).not.toHaveBeenCalled();
  });

  it.each([['queued'], ['running']])('keeps the lease while an audit job is %s', async (status) => {
    const { sweeper, prisma } = harness({
      notes: [{ id: 'n1', auditClaimedAt: ago(5 * 60_000) }],
      jobs: [{ noteId: 'n1', type: 'audit', status }],
    });

    await sweeper.sweep(now);

    expect(prisma.noteJob.count).toHaveBeenCalledTimes(1);
    expect(prisma.note.updateMany).not.toHaveBeenCalled();
  });

  it('counts only the rows the predicate names: another note’s run and a transcribe job keep nothing', async () => {
    const { sweeper, prisma } = harness({
      notes: [{ id: 'n1', auditClaimedAt: ago(5 * 60_000) }],
      runs: [{ subjectKey: 'note:n2', status: 'running' }],
      jobs: [{ noteId: 'n1', type: 'transcribe', status: 'running' }],
    });

    await sweeper.sweep(now);

    expect(prisma.note.updateMany).toHaveBeenCalledTimes(1);
  });

  it('does not clear a lease a new request moved after this pass read it', async () => {
    const read = ago(5 * 60_000);
    const moved = ago(1_000);
    const { sweeper, prisma, notes } = harness({ notes: [{ id: 'n1', auditClaimedAt: moved }] });
    // The pass read the stale value; the row moved under it.
    prisma.note.findMany.mockResolvedValueOnce([{ id: 'n1', auditClaimedAt: read }]);

    await sweeper.sweep(now);

    expect(prisma.note.updateMany).toHaveBeenCalledWith({
      where: { id: 'n1', auditClaimedAt: read },
      data: { auditClaimedAt: null },
    });
    // The guarded write matched nothing, so a live pass keeps its lease.
    expect(notes[0]!.auditClaimedAt).toEqual(moved);
  });

  it('leaves a dead running job alone: the route’s lease window is what reopens the note', async () => {
    // A worker killed mid-fan-out leaves a `running` job row behind. The
    // sweeper treats it as live, so the lease stays — and the route retakes a
    // lease older than AUDIT_LEASE_MS anyway, which is what keeps one crash
    // from freezing a note's audits.
    const { sweeper, prisma } = harness({
      notes: [{ id: 'n1', auditClaimedAt: ago(AUDIT_LEASE_MS + 1_000) }],
      jobs: [{ noteId: 'n1', type: 'audit', status: 'running' }],
    });

    await sweeper.sweep(now);

    expect(prisma.note.updateMany).not.toHaveBeenCalled();
  });

  it('reads its batch newest-eligible first, so a lease that can never clear cannot hold the batch', async () => {
    const { sweeper, prisma } = harness({
      notes: [
        { id: 'new', auditClaimedAt: ago(2 * 60_000) },
        { id: 'old', auditClaimedAt: ago(60 * 60_000) },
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
