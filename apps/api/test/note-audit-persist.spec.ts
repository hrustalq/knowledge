import { describe, expect, it, vi } from 'vitest';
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
 * recorded fact rather than an assumption from call order.
 */

interface StoredFinding {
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
const detailsOf = (findings: NoteAuditFinding[]) => ({ noteAudit: { findings, dropped: [] } });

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
      createMany: vi.fn(async (args: { data: StoredFinding[] }) => {
        events.push(inTx > 0 ? 'create@tx' : 'create');
        store.push(...args.data);
        return { count: args.data.length };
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

    expect(reading).toEqual([
      { kind: 'contradiction', segmentIndex: 3, documentId: 'd1', revisionId: 'r1', quote: 'the page says' },
      { kind: 'gap', segmentIndex: 4, documentId: null, revisionId: null, quote: null },
    ]);
  });

  it('reads an empty reading as []: a pass that found nothing is a reading, not an absence', () => {
    expect(readAuditDetails(detailsOf([]))).toEqual([]);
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

    const written = await replaceWorkspaceFindings(
      prisma as never,
      'n1',
      runOf({
        details: detailsOf([
          { kind: 'relevant', segmentIndex: 1, documentId: 'd1', revisionId: 'r1', quote: 'a quote' },
        ]),
      }),
    );

    expect(written).toBe(1);
    expect(events).toEqual(['delete@tx', 'create@tx', 'commit']);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    // The delete named this note and this workspace only.
    expect((prisma.noteFinding.deleteMany.mock.calls[0]![0] as Call).where).toEqual({ noteId: 'n1', workspaceId: 'ws1' });
    // The other workspace's row survived.
    expect(prisma.noteFinding.createMany.mock.calls[0]![0].data).toEqual([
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
      },
    ]);
  });

  it('replaces a good set with the empty set when the pass answered zero findings', async () => {
    const { prisma, store, events } = harness({
      stored: [
        { noteId: 'n1', workspaceId: 'ws1', projectId: 'p1', documentId: 'd1', revisionId: 'r1', kind: 'relevant', quote: 'q', segmentIndex: 1 },
      ],
    });

    const written = await replaceWorkspaceFindings(prisma as never, 'n1', runOf({ details: detailsOf([]) }));

    expect(written).toBe(0);
    expect(store).toEqual([]);
    expect(events).toEqual(['delete@tx', 'create@tx', 'commit']);
  });

  it('writes nothing for a pass that read nothing (no reading at all)', async () => {
    const { prisma, events } = harness();

    const written = await replaceWorkspaceFindings(prisma as never, 'n1', runOf({ details: undefined }));

    expect(written).toBe(0);
    expect(events).toEqual([]);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuses a whole reading with a non-string page id: a fabricated page-less finding never replaces a good set', async () => {
    const { prisma, store, events } = harness({
      stored: [
        { noteId: 'n1', workspaceId: 'ws1', projectId: null, documentId: null, revisionId: null, kind: 'gap', quote: null, segmentIndex: 0 },
      ],
    });

    const written = await replaceWorkspaceFindings(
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
    expect(written).toBe(0);
    expect(events).toEqual([]);
    expect(store).toHaveLength(1);
  });
});

/* -------------------------------------------------------------------------- */
/* stampAudit                                                                  */
/* -------------------------------------------------------------------------- */

describe('stampAudit', () => {
  function keeper(lease: Date | null) {
    const note = { id: 'n1', auditClaimedAt: lease, auditedAt: null as Date | null, summary: null as string | null, auditSkipped: null as unknown };
    const prisma = {
      note: {
        updateMany: vi.fn(async (args: Call) => {
          const { id, auditClaimedAt } = args.where as { id: string; auditClaimedAt: Date };
          if (note.id !== id || note.auditClaimedAt?.getTime() !== auditClaimedAt.getTime()) return { count: 0 };
          const data = args.data as { auditedAt: Date | null; summary: string | null; auditSkipped: unknown; auditClaimedAt: null };
          note.auditedAt = data.auditedAt;
          note.summary = data.summary;
          note.auditSkipped = data.auditSkipped;
          note.auditClaimedAt = data.auditClaimedAt;
          return { count: 1 };
        }),
      },
      noteJob: {},
      agentRun: {},
    };
    return { prisma, note };
  }

  const claimedAt = new Date('2026-11-29T12:00:00.000Z');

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
  });

  it('clips a recap to 2 000 characters and stores an empty skip list as []', async () => {
    const { prisma, note } = keeper(claimedAt);

    await stampAudit(prisma as never, 'n1', { claimedAt, auditedAt: claimedAt, summary: 'x'.repeat(2_500), skipped: [] });

    expect(note.summary).toHaveLength(2_000);
    // `[]` is how a reader tells “audited everything” from “never audited”.
    expect(note.auditSkipped).toEqual([]);
  });
});
