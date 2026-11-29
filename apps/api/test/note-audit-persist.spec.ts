import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import type { NoteAuditFinding } from '@knowledge/contracts';
import {
  readAuditDetails,
  replaceWorkspaceFindings,
  stampAudit,
  type NoteAuditRunRow,
} from '../src/notes/note-audit.persist.js';

/**
 * Persisting one audit cycle (#1439, docs/features/88 § Cross-workspace
 * audit): what a finished pass writes, what it refuses to write, and the guard
 * that keeps a stale pass from clearing a lease somebody else owns.
 *
 * The fakes apply the `where` they are given and record whether each write ran
 * inside the transaction, so “delete then insert, in one transaction” is a
 * recorded fact rather than an assumption from call order. #1448 adds the
 * error analysis: the ids it stores must be the rows that were just written,
 * which is why `createManyAndReturn` answers out of order — a positional
 * mapping would then be visibly wrong.
 */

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

interface Call {
  where: Record<string, unknown>;
  data?: unknown;
}

/** The reading a pass returns when it found `findings`: the 3.3 `details` shape. */
const detailsOf = (findings: NoteAuditFinding[], errorAnalysis?: unknown) => ({
  noteAudit: { findings, dropped: [], ...(errorAnalysis === undefined ? {} : { errorAnalysis }) },
});

/** The analysis the model answers, before the write turns its lines into ids. */
const analysisOf = (segmentIndices: number[] = [0]) => ({
  wentWrong: 'the deploy failed at the migration',
  cause: 'the release job never ran the rollback',
  fix: 'run the rollback, then the migration',
  segmentIndices,
});

const runOf = (over: Partial<NoteAuditRunRow> & { details: unknown }): NoteAuditRunRow => ({
  id: 'run-1',
  workspaceId: 'ws1',
  status: 'succeeded',
  summary: null,
  ...over,
});

function harness(options: { pages?: PageRow[]; stored?: StoredFinding[] } = {}) {
  const events: string[] = [];
  const store: StoredFinding[] = [...(options.stored ?? [])];
  const pages = options.pages ?? [];
  let inTx = 0;
  let minted = 0;
  const prisma = {
    noteFinding: {
      deleteMany: vi.fn(async (args: Call) => {
        events.push(inTx > 0 ? 'delete@tx' : 'delete');
        const { noteId, workspaceId } = args.where as { noteId: string; workspaceId: string };
        let removed = 0;
        for (let at = store.length - 1; at >= 0; at -= 1) {
          if (store[at]!.noteId === noteId && store[at]!.workspaceId === workspaceId) {
            store.splice(at, 1);
            removed += 1;
          }
        }
        return { count: removed };
      }),
      createManyAndReturn: vi.fn(async (args: { data: StoredFinding[] }) => {
        events.push(inTx > 0 ? 'create@tx' : 'create');
        const rows = args.data.map((row) => {
          minted += 1;
          return { id: `id-${minted}`, kind: row.kind, segmentIndex: row.segmentIndex, documentId: row.documentId };
        });
        args.data.forEach((row, at) => store.push({ ...row, id: rows[at]!.id }));
        // The order is not a contract (Prisma says so): a write that mapped by
        // position would store the wrong ids for the cited lines.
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
  prisma.$transaction.mockImplementation(async (fn: (tx: typeof prisma) => Promise<unknown>) => {
    inTx += 1;
    try {
      const result = await fn(prisma);
      events.push('commit');
      return result;
    } catch (error) {
      events.push('rollback');
      throw error;
    } finally {
      inTx -= 1;
    }
  });
  return { prisma, store, events };
}

/* -------------------------------------------------------------------------- */
/* readAuditDetails                                                            */
/* -------------------------------------------------------------------------- */

describe('readAuditDetails', () => {
  it('reads a valid answer, keeping only the fields the row stores', () => {
    const reading = readAuditDetails(
      detailsOf([
        { kind: 'contradiction', segmentIndex: 3, documentId: 'd1', revisionId: 'r1', quote: 'the page says' },
        { kind: 'gap', segmentIndex: 4, documentId: null, revisionId: null, quote: null },
      ]),
    );

    expect(reading).toEqual({
      findings: [
        { kind: 'contradiction', segmentIndex: 3, documentId: 'd1', revisionId: 'r1', quote: 'the page says' },
        { kind: 'gap', segmentIndex: 4, documentId: null, revisionId: null, quote: null },
      ],
      errorAnalysis: null,
    });
  });

  it('reads an empty reading as []: a pass that found nothing is a reading, not an absence', () => {
    expect(readAuditDetails(detailsOf([]))?.findings).toEqual([]);
  });

  it('reads the analysis with its note lines, deduped and sorted', () => {
    const reading = readAuditDetails(detailsOf([], analysisOf([2, 0, 2])));

    expect(reading?.errorAnalysis).toEqual({
      wentWrong: 'the deploy failed at the migration',
      cause: 'the release job never ran the rollback',
      fix: 'run the rollback, then the migration',
      segmentIndices: [0, 2],
    });
  });

  it.each([
    ['a missing analysis', undefined],
    ['an analysis that is not an object', ['analysis']],
    ['a blank wentWrong', { wentWrong: ' ', cause: 'c', fix: 'f', segmentIndices: [0] }],
    ['a blank cause', { wentWrong: 'w', cause: '', fix: 'f', segmentIndices: [0] }],
    ['a non-string fix', { wentWrong: 'w', cause: 'c', fix: 1, segmentIndices: [0] }],
    ['no citation list', { wentWrong: 'w', cause: 'c', fix: 'f' }],
    ['a citation list with a string', { wentWrong: 'w', cause: 'c', fix: 'f', segmentIndices: ['0'] }],
    ['a citation list with a non-integer', { wentWrong: 'w', cause: 'c', fix: 'f', segmentIndices: [0.5] }],
    ['an empty citation list', { wentWrong: 'w', cause: 'c', fix: 'f', segmentIndices: [] }],
  ])('fail-soft: %s is absent, and the findings still persist', (_label, errorAnalysis) => {
    const reading = readAuditDetails(
      detailsOf([{ kind: 'gap', segmentIndex: 1, documentId: null, revisionId: null, quote: null }], errorAnalysis),
    );

    // The whole answer is not refused: a broken analysis costs only itself.
    expect(reading?.errorAnalysis).toBeNull();
    expect(reading?.findings).toHaveLength(1);
  });

  it.each([
    ['no details', undefined],
    ['null details', null],
    ['a details that is not an object', '{"noteAudit":…}'],
    ['no noteAudit', { other: true }],
    ['a noteAudit that is not an object', { noteAudit: ['findings'] }],
    ['a findings that is not an array', { noteAudit: { findings: { kind: 'gap' } } }],
    ['a noteAudit without findings', { noteAudit: { dropped: [] } }],
    ['an entry that is not an object', { noteAudit: { findings: ['gap'] } }],
    [
      'an unknown kind',
      { noteAudit: { findings: [{ kind: 'guess', segmentIndex: 1, documentId: null, revisionId: null, quote: null }] } },
    ],
    [
      'a non-integer segment index',
      { noteAudit: { findings: [{ kind: 'gap', segmentIndex: 1.5, documentId: null, revisionId: null, quote: null }] } },
    ],
    [
      'a non-string document id',
      { noteAudit: { findings: [{ kind: 'relevant', segmentIndex: 1, documentId: 42, revisionId: null, quote: null }] } },
    ],
  ])('fail-soft: %s is null, never a throw', (_label, details) => {
    expect(readAuditDetails(details)).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* replaceWorkspaceFindings                                                    */
/* -------------------------------------------------------------------------- */

describe('replaceWorkspaceFindings', () => {
  it('deletes the workspace’s set then inserts the new one, both inside one transaction', async () => {
    const { prisma, events } = harness({
      pages: [{ id: 'd1', projectId: 'p1', workspaceId: 'ws1' }],
      stored: [
        // Something the previous pass wrote in this workspace — must go.
        { noteId: 'n1', workspaceId: 'ws1', projectId: null, documentId: null, revisionId: null, kind: 'gap', quote: null, segmentIndex: 0 },
        // Another workspace's row — must stay.
        { noteId: 'n1', workspaceId: 'ws2', projectId: null, documentId: null, revisionId: null, kind: 'gap', quote: null, segmentIndex: 0 },
      ],
    });

    const result = await replaceWorkspaceFindings(
      prisma as never,
      'n1',
      runOf({
        details: detailsOf([
          { kind: 'relevant', segmentIndex: 1, documentId: 'd1', revisionId: 'r1', quote: 'a quote' },
        ]),
      }),
    );

    expect(result).toEqual({ written: 1, errorAnalysis: null });
    expect(events).toEqual(['delete@tx', 'create@tx', 'commit']);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    // The delete named this note and this workspace only.
    expect((prisma.noteFinding.deleteMany.mock.calls[0]![0] as Call).where).toEqual({ noteId: 'n1', workspaceId: 'ws1' });
    // The other workspace's row survived.
    expect(prisma.noteFinding.createManyAndReturn.mock.calls[0]![0].data).toEqual([
      {
        noteId: 'n1',
        workspaceId: 'ws1',
        projectId: 'p1',
        documentId: 'd1',
        revisionId: 'r1',
        kind: 'relevant',
        quote: 'a quote',
        segmentIndex: 1,
      },
    ]);
  });

  it('maps the analysis to the ids of the rows it just wrote, by their own fields and not by position', async () => {
    const { prisma, store } = harness({
      pages: [
        { id: 'd1', projectId: 'p1', workspaceId: 'ws1' },
        { id: 'd2', projectId: 'p1', workspaceId: 'ws1' },
      ],
    });

    const result = await replaceWorkspaceFindings(
      prisma as never,
      'n1',
      runOf({
        details: detailsOf(
          [
            // The model answered line 1 first, then line 0 — and the fake
            // returns the created rows reversed, so only a mapping by
            // (kind, segmentIndex, documentId) can name the right rows.
            { kind: 'relevant', segmentIndex: 1, documentId: 'd1', revisionId: 'r1', quote: 'q' },
            { kind: 'resource', segmentIndex: 0, documentId: 'd2', revisionId: 'r2', quote: 'q' },
          ],
          analysisOf([0, 1]),
        ),
      }),
    );

    const bySegment = new Map(store.map((row) => [row.segmentIndex, row.id]));
    expect(result.written).toBe(2);
    // Citations ascend, and each takes the id of the row written for that line —
    // never the id the returned array held at the same position.
    expect(result.errorAnalysis).toEqual({
      wentWrong: 'the deploy failed at the migration',
      cause: 'the release job never ran the rollback',
      fix: 'run the rollback, then the migration',
      findingIds: [bySegment.get(0), bySegment.get(1)],
    });
    expect(result.errorAnalysis?.findingIds).toEqual(['id-2', 'id-1']);
  });

  it('takes every row of a cited line: two findings on one line both appear', async () => {
    const { prisma } = harness({
      pages: [
        { id: 'd1', projectId: 'p1', workspaceId: 'ws1' },
        { id: 'd2', projectId: 'p1', workspaceId: 'ws1' },
      ],
    });

    const result = await replaceWorkspaceFindings(
      prisma as never,
      'n1',
      runOf({
        details: detailsOf(
          [
            { kind: 'relevant', segmentIndex: 0, documentId: 'd1', revisionId: 'r1', quote: 'q' },
            { kind: 'gap', segmentIndex: 0, documentId: null, revisionId: null, quote: null },
          ],
          analysisOf([0]),
        ),
      }),
    );

    // Both rows for line 0, in the order the write returned them.
    expect(result.errorAnalysis?.findingIds).toEqual(['id-2', 'id-1']);
  });

  it('drops a cited line the write produced no row for, keeping the rows it did write', async () => {
    const { prisma, store } = harness({ pages: [{ id: 'd1', projectId: 'p1', workspaceId: 'ws1' }] });

    const result = await replaceWorkspaceFindings(
      prisma as never,
      'n1',
      runOf({
        details: detailsOf(
          [{ kind: 'relevant', segmentIndex: 0, documentId: 'd1', revisionId: 'r1', quote: 'q' }],
          // Line 5 answers no row: the citation is dropped, and nothing else is
          // emptied — the point the all-rows implementation would miss.
          analysisOf([5]),
        ),
      }),
    );

    expect(result.written).toBe(1);
    expect(store).toHaveLength(1);
    expect(result.errorAnalysis).toBeNull();
  });

  it('stores null for an analysis whose cited lines produced no row', async () => {
    const { prisma, store } = harness();

    const result = await replaceWorkspaceFindings(
      prisma as never,
      'n1',
      runOf({ details: detailsOf([], analysisOf([3])) }),
    );

    // No rows at all, so nothing cites anything: the analysis is absent, never
    // one without a reference.
    expect(result).toEqual({ written: 0, errorAnalysis: null });
    expect(store).toEqual([]);
  });

  it('is idempotent: persisting the same run twice leaves one set', async () => {
    const { prisma, store } = harness({ pages: [{ id: 'd1', projectId: 'p1', workspaceId: 'ws1' }] });
    const run = runOf({
      details: detailsOf([{ kind: 'relevant', segmentIndex: 1, documentId: 'd1', revisionId: 'r1', quote: null }]),
    });

    await replaceWorkspaceFindings(prisma as never, 'n1', run);
    await replaceWorkspaceFindings(prisma as never, 'n1', run);

    expect(store).toHaveLength(1);
  });

  it('stores null projectId for a page that moved out of the workspace or is gone', async () => {
    const { prisma, store } = harness({
      // d1 moved to another workspace; d2 is gone entirely.
      pages: [{ id: 'd1', projectId: 'p-elsewhere', workspaceId: 'ws2' }],
    });

    await replaceWorkspaceFindings(
      prisma as never,
      'n1',
      runOf({
        details: detailsOf([
          { kind: 'relevant', segmentIndex: 1, documentId: 'd1', revisionId: 'r1', quote: 'q' },
          { kind: 'relevant', segmentIndex: 2, documentId: 'd2', revisionId: 'r2', quote: 'q' },
        ]),
      }),
    );

    // One query, before the transaction, filtered by the pass's workspace.
    expect(prisma.document.findMany).toHaveBeenCalledTimes(1);
    expect((prisma.document.findMany.mock.calls[0]![0] as Call).where).toEqual({
      id: { in: ['d1', 'd2'] },
      workspaceId: 'ws1',
    });
    expect(store.map((row) => row.projectId)).toEqual([null, null]);
  });

  it('stores a gap with null ids and no project', async () => {
    const { prisma, store } = harness();

    await replaceWorkspaceFindings(
      prisma as never,
      'n1',
      runOf({ details: detailsOf([{ kind: 'gap', segmentIndex: 7, documentId: null, revisionId: null, quote: null }]) }),
    );

    expect(prisma.document.findMany).not.toHaveBeenCalled();
    expect(store).toEqual([
      {
        noteId: 'n1',
        workspaceId: 'ws1',
        projectId: null,
        documentId: null,
        revisionId: null,
        kind: 'gap',
        quote: null,
        segmentIndex: 7,
        id: 'id-1',
      },
    ]);
  });

  it('replaces a good set with the empty set when the pass answered zero findings', async () => {
    const { prisma, store, events } = harness({
      stored: [
        { noteId: 'n1', workspaceId: 'ws1', projectId: 'p1', documentId: 'd1', revisionId: 'r1', kind: 'relevant', quote: 'q', segmentIndex: 1 },
      ],
    });

    const result = await replaceWorkspaceFindings(prisma as never, 'n1', runOf({ details: detailsOf([]) }));

    expect(result).toEqual({ written: 0, errorAnalysis: null });
    expect(store).toEqual([]);
    // The delete still runs — an empty reading *is* a set, and clears the old
    // one — while the insert is skipped rather than called with no data.
    expect(events).toEqual(['delete@tx', 'commit']);
    expect(prisma.noteFinding.createManyAndReturn).not.toHaveBeenCalled();
  });

  it('writes nothing for a pass that read nothing (no reading at all)', async () => {
    const { prisma, events } = harness();

    const result = await replaceWorkspaceFindings(prisma as never, 'n1', runOf({ details: undefined }));

    expect(result).toEqual({ written: 0, errorAnalysis: null });
    expect(events).toEqual([]);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuses a whole reading with a non-string page id: a fabricated page-less finding never replaces a good set', async () => {
    const { prisma, store, events } = harness({
      stored: [
        { noteId: 'n1', workspaceId: 'ws1', projectId: null, documentId: null, revisionId: null, kind: 'gap', quote: null, segmentIndex: 0 },
      ],
    });

    const result = await replaceWorkspaceFindings(
      prisma as never,
      'n1',
      runOf({
        details: {
          noteAudit: { findings: [{ kind: 'relevant', segmentIndex: 1, documentId: 42, revisionId: null, quote: null }] },
        },
      }),
    );

    // A page id that is not a string would otherwise become a page-less
    // finding reading `current` for ever; the reading is refused instead.
    expect(result).toEqual({ written: 0, errorAnalysis: null });
    expect(events).toEqual([]);
    expect(store).toHaveLength(1);
  });
});

/* -------------------------------------------------------------------------- */
/* stampAudit                                                                  */
/* -------------------------------------------------------------------------- */

describe('stampAudit', () => {
  function keeper(lease: Date | null) {
    const note = {
      id: 'n1',
      auditClaimedAt: lease,
      auditedAt: null as Date | null,
      summary: null as string | null,
      auditSkipped: null as unknown,
      errorAnalysis: null as unknown,
    };
    const prisma = {
      note: {
        updateMany: vi.fn(async (args: Call) => {
          const { id, auditClaimedAt } = args.where as { id: string; auditClaimedAt: Date };
          if (note.id !== id || note.auditClaimedAt?.getTime() !== auditClaimedAt.getTime()) return { count: 0 };
          const data = args.data as {
            auditedAt: Date | null;
            summary: string | null;
            auditSkipped: unknown;
            auditClaimedAt: null;
            errorAnalysis?: unknown;
          };
          note.auditedAt = data.auditedAt;
          note.summary = data.summary;
          note.auditSkipped = data.auditSkipped;
          note.auditClaimedAt = data.auditClaimedAt;
          if ('errorAnalysis' in data) note.errorAnalysis = data.errorAnalysis;
          return { count: 1 };
        }),
      },
      noteJob: {},
      agentRun: {},
    };
    return { prisma, note };
  }

  const claimedAt = new Date('2026-11-29T12:00:00.000Z');
  const analysis = {
    wentWrong: 'the deploy failed',
    cause: 'the rollback never ran',
    fix: 'run it first',
    findingIds: ['f1'],
  };

  it('stamps the cycle and clears the lease in one guarded write', async () => {
    const { prisma, note } = keeper(claimedAt);

    const stamped = await stampAudit(prisma as never, 'n1', {
      claimedAt,
      auditedAt: new Date('2026-11-29T12:05:00.000Z'),
      summary: 'the recap',
      skipped: ['ws3'],
    });

    expect(stamped).toBe(true);
    expect(prisma.note.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.note.updateMany).toHaveBeenCalledWith({
      where: { id: 'n1', auditClaimedAt: claimedAt },
      data: {
        auditedAt: new Date('2026-11-29T12:05:00.000Z'),
        summary: 'the recap',
        auditSkipped: ['ws3'],
        auditClaimedAt: null,
      },
    });
    expect(note.auditClaimedAt).toBeNull();
    expect(note.auditSkipped).toEqual(['ws3']);
  });

  it('leaves the column out of the write when the stamp carries no analysis', async () => {
    const { prisma } = keeper(claimedAt);

    await stampAudit(prisma as never, 'n1', { claimedAt, auditedAt: claimedAt, summary: null, skipped: [] });

    // `undefined` is “leave the column alone”, and a key set to it would be the
    // same thing to Prisma — but the spec pins the absence, because the next
    // reader must not add `Prisma.JsonNull` there.
    const data = (prisma.note.updateMany.mock.calls[0]![0] as Call).data as Record<string, unknown>;
    expect('errorAnalysis' in data).toBe(false);
  });

  it('clears the column to SQL NULL with Prisma.DbNull, never a plain null or a JSON null', async () => {
    const { prisma } = keeper(claimedAt);

    await stampAudit(prisma as never, 'n1', {
      claimedAt,
      auditedAt: claimedAt,
      summary: null,
      skipped: [],
      errorAnalysis: null,
    });

    const data = (prisma.note.updateMany.mock.calls[0]![0] as Call).data as Record<string, unknown>;
    // A nullable jsonb refuses a plain `null` on write; `Prisma.JsonNull` is the
    // JSON literal `null`, a different value. The sentinel is SQL NULL.
    expect(data.errorAnalysis).toBe(Prisma.DbNull);
    expect(data.errorAnalysis).not.toBe(Prisma.JsonNull);
  });

  it('writes an analysis as the value it was handed', async () => {
    const { prisma, note } = keeper(claimedAt);

    await stampAudit(prisma as never, 'n1', {
      claimedAt,
      auditedAt: claimedAt,
      summary: null,
      skipped: [],
      errorAnalysis: analysis,
    });

    const data = (prisma.note.updateMany.mock.calls[0]![0] as Call).data as Record<string, unknown>;
    expect(data.errorAnalysis).toEqual(analysis);
    expect(note.errorAnalysis).toEqual(analysis);
  });

  it('returns false and writes nothing when a newer pass moved the lease', async () => {
    const moved = new Date('2026-11-29T12:04:00.000Z');
    const { prisma, note } = keeper(moved);

    const stamped = await stampAudit(prisma as never, 'n1', {
      claimedAt,
      auditedAt: new Date('2026-11-29T12:05:00.000Z'),
      summary: 'the recap',
      skipped: [],
    });

    expect(stamped).toBe(false);
    // The guarded write matched no row, so the new pass keeps its lease and the
    // old cycle's recap never lands.
    expect(note.auditClaimedAt).toEqual(moved);
    expect(note.auditedAt).toBeNull();
    expect(note.summary).toBeNull();
    expect(note.errorAnalysis).toBeNull();
  });

  it('clips a recap to 2 000 characters and stores an empty skip list as []', async () => {
    const { prisma, note } = keeper(claimedAt);

    await stampAudit(prisma as never, 'n1', { claimedAt, auditedAt: claimedAt, summary: 'x'.repeat(2_500), skipped: [] });

    expect(note.summary).toHaveLength(2_000);
    // `[]` is how a reader tells “audited everything” from “never audited”.
    expect(note.auditSkipped).toEqual([]);
  });
});
