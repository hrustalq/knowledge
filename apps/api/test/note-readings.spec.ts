import { describe, expect, it, vi } from 'vitest';
import { ForbiddenException } from '@nestjs/common';
import type { Principal } from '../src/auth/principal.js';
import type { AccessScope } from '../src/permissions/access-scope.js';
import {
  auditInfoOf,
  findingStateFor,
  readNoteReadings,
  type FindingDocument,
  type NoteReadingNote,
} from '../src/notes/note-readings.js';

/**
 * The stored-finding read (#1439, docs/features/88 § Cross-workspace audit):
 * the four states, the whole `withheld` view, one scope per workspace per
 * request, a workspace the owner left, and the status the ADR derives instead
 * of storing.
 *
 * The fakes apply the `where` they are given and count their calls — a
 * `document.findMany` that returned its fixtures regardless of the workspace
 * would make “moved out of the workspace reads withheld” pass for the wrong
 * reason, and a scope read that ran per finding instead of per workspace would
 * go unnoticed.
 */

const principal = { userId: 'u1', locale: 'en', mode: 'session', isAdmin: false } as Principal;

const scope = (over: Partial<AccessScope> = {}): AccessScope => ({
  workspaceId: 'ws1',
  userId: 'u1',
  role: 'viewer',
  bypass: false,
  guest: false,
  readOnly: false,
  groupIds: new Set(),
  denied: new Set(),
  granted: new Set(),
  ...over,
});

const page = (over: Partial<FindingDocument> = {}): FindingDocument => ({
  id: 'd1',
  projectId: 'p1',
  path: '/d1/',
  restrictedBy: [],
  archivedAt: null,
  headRevisionId: 'r1',
  ...over,
});

/* -------------------------------------------------------------------------- */
/* findingStateFor                                                             */
/* -------------------------------------------------------------------------- */

describe('findingStateFor', () => {
  it('a gap — no page to re-check — is current, and the only state without one', () => {
    expect(findingStateFor(scope(), { documentId: null, revisionId: null }, null)).toBe('current');
  });

  it('a page that cannot be loaded — gone, or moved out of the workspace — is withheld', () => {
    expect(findingStateFor(scope(), { documentId: 'd1', revisionId: 'r1' }, null)).toBe('withheld');
  });

  it('a page the fresh scope cannot open is withheld, even though it still exists', () => {
    const restricted = page({ restrictedBy: ['node-1'] });
    // `denied` is every restricted node the caller holds no grant on — the
    // predicate `canSee` reads, as `scopeFor` builds it.
    expect(
      findingStateFor(scope({ denied: new Set(['node-1']) }), { documentId: 'd1', revisionId: 'r1' }, restricted),
    ).toBe('withheld');
    // The same page opens for a scope that holds the node.
    expect(findingStateFor(scope(), { documentId: 'd1', revisionId: 'r1' }, restricted)).toBe('current');
  });

  it('an open page that is archived reads archived, whatever its head', () => {
    expect(
      findingStateFor(scope(), { documentId: 'd1', revisionId: 'r0' }, page({ archivedAt: new Date(), headRevisionId: 'r1' })),
    ).toBe('archived');
  });

  it('the default branch’s head decides current from outdated', () => {
    expect(findingStateFor(scope(), { documentId: 'd1', revisionId: 'r1' }, page())).toBe('current');
    expect(findingStateFor(scope(), { documentId: 'd1', revisionId: 'r0' }, page())).toBe('outdated');
    // A page with no head yet cannot match any revision: it has moved on.
    expect(findingStateFor(scope(), { documentId: 'd1', revisionId: 'r1' }, page({ headRevisionId: null }))).toBe('outdated');
  });
});

/* -------------------------------------------------------------------------- */
/* readNoteReadings                                                            */
/* -------------------------------------------------------------------------- */

interface FindingRow {
  id: string;
  noteId: string;
  workspaceId: string;
  projectId: string | null;
  documentId: string | null;
  revisionId: string | null;
  kind: string;
  quote: string | null;
  segmentIndex: number;
  createdAt: Date;
}

interface PageRow {
  id: string;
  workspaceId: string;
  projectId: string;
  path: string;
  restrictedBy: string[];
  archivedAt: Date | null;
  defaultBranch: string;
  title: string;
}

interface BranchRow {
  documentId: string;
  name: string;
  headRevisionId: string | null;
}

interface ReferenceRow {
  id: string;
  noteId: string;
  origin: string;
  kind: string;
  label: string;
  segmentIndex: number | null;
  documentId: string | null;
  revisionId: string | null;
  url: string | null;
  createdAt: Date;
}

interface RunRow {
  subjectKey: string;
  status: string;
  createdAt: Date;
}

interface JobRow {
  noteId: string;
  type: string;
  status: string;
  createdAt: Date;
}

const finding = (over: Partial<FindingRow> = {}): FindingRow => ({
  id: 'f1',
  noteId: 'n1',
  workspaceId: 'ws1',
  projectId: 'p1',
  documentId: 'd1',
  revisionId: 'r1',
  kind: 'relevant',
  quote: 'a quote',
  segmentIndex: 1,
  createdAt: new Date('2026-11-29T10:00:00.000Z'),
  ...over,
});

const doc = (over: Partial<PageRow> = {}): PageRow => ({
  id: 'd1',
  workspaceId: 'ws1',
  projectId: 'p1',
  path: '/d1/',
  restrictedBy: [],
  archivedAt: null,
  defaultBranch: 'main',
  title: 'Deploy runbook',
  ...over,
});

const ref = (over: Partial<ReferenceRow> = {}): ReferenceRow => ({
  id: 'ref1',
  noteId: 'n1',
  origin: 'mentioned',
  kind: 'page',
  label: 'the runbook',
  segmentIndex: 0,
  documentId: 'd1',
  revisionId: null,
  url: null,
  createdAt: new Date('2026-11-29T10:00:00.000Z'),
  ...over,
});

const note = (over: Partial<NoteReadingNote> = {}): NoteReadingNote => ({
  id: 'n1',
  auditClaimedAt: null,
  auditedAt: null,
  auditSkipped: null,
  errorAnalysis: null,
  ...over,
});

function harness(
  options: {
    findings?: FindingRow[];
    references?: ReferenceRow[];
    pages?: PageRow[];
    branches?: BranchRow[];
    runs?: RunRow[];
    jobs?: JobRow[];
    scopeFor?: (principal: Principal, workspaceId: string) => Promise<AccessScope>;
  } = {},
) {
  const findings = options.findings ?? [];
  const pages = options.pages ?? [];
  const branches = options.branches ?? [];
  const runs = options.runs ?? [];
  const jobs = options.jobs ?? [];
  const prisma = {
    noteFinding: {
      findMany: vi.fn(async (args: { where: { noteId: string }; orderBy: Array<Record<string, 'asc' | 'desc'>> }) => {
        const rows = findings.filter((row) => row.noteId === args.where.noteId).slice();
        // The `orderBy` the read passes is applied, not assumed: a read that
        // stopped asking for it would return the fixtures' own order.
        const orders = args.orderBy ?? [];
        const keyOf = (row: FindingRow, field: string): string | number =>
          field === 'createdAt' ? row.createdAt.getTime() : row.workspaceId;
        rows.sort((a, b) => {
          for (const order of orders) {
            const field = Object.keys(order)[0] ?? 'workspaceId';
            const direction = order[field as keyof typeof order] === 'desc' ? -1 : 1;
            const av = keyOf(a, field);
            const bv = keyOf(b, field);
            if (av === bv) continue;
            if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * direction;
            return String(av).localeCompare(String(bv)) * direction;
          }
          return 0;
        });
        return rows.map((row) => ({ ...row }));
      }),
    },
    noteReference: {
      findMany: vi.fn(async (args: { where: { noteId: string }; orderBy: { createdAt: 'asc' | 'desc' } }) => {
        const direction = args.orderBy.createdAt === 'desc' ? -1 : 1;
        return (options.references ?? [])
          .filter((row) => row.noteId === args.where.noteId)
          .slice()
          .sort((a, b) => (a.createdAt.getTime() - b.createdAt.getTime()) * direction);
      }),
    },
    document: {
      // Two shapes: a finding's read names its workspace, a page reference's
      // read names only the ids (#1446). Both predicates are applied.
      findMany: vi.fn(async (args: { where: { workspaceId?: string; id: { in: string[] } } }) =>
        pages.filter(
          (row) =>
            (args.where.workspaceId === undefined || row.workspaceId === args.where.workspaceId) &&
            args.where.id.in.includes(row.id),
        ),
      ),
    },
    documentBranch: {
      findMany: vi.fn(async (args: { where: { documentId: { in: string[] } } }) =>
        branches.filter((row) => args.where.documentId.in.includes(row.documentId)),
      ),
    },
    agentRun: {
      findFirst: vi.fn(async (args: { where: { subjectKey: string }; orderBy: { createdAt: 'asc' | 'desc' } }) => {
        const direction = args.orderBy.createdAt === 'desc' ? -1 : 1;
        const hits = runs.filter((row) => row.subjectKey === args.where.subjectKey);
        hits.sort((a, b) => (a.createdAt.getTime() - b.createdAt.getTime()) * direction);
        return hits[0] ? { status: hits[0].status } : null;
      }),
    },
    noteJob: {
      findFirst: vi.fn(async (args: { where: { noteId: string; type: string }; orderBy: { createdAt: 'asc' | 'desc' } }) => {
        const direction = args.orderBy.createdAt === 'desc' ? -1 : 1;
        const hits = jobs.filter((row) => row.noteId === args.where.noteId && row.type === args.where.type);
        hits.sort((a, b) => (a.createdAt.getTime() - b.createdAt.getTime()) * direction);
        return hits[0] ? { status: hits[0].status } : null;
      }),
    },
  };
  const scopeFor = vi.fn(options.scopeFor ?? (async (_principal: Principal, workspaceId: string) => scope({ workspaceId })));
  const permissions = { scopeFor };
  const deps = { prisma: prisma as never, permissions: permissions as never, webBaseUrl: 'https://kb.test' };
  return { deps, prisma, scopeFor };
}

const view = (over: Record<string, unknown>) => ({
  findingId: 'f1',
  workspaceId: 'ws1',
  projectId: 'p1',
  kind: 'relevant',
  segmentIndex: 1,
  documentId: 'd1',
  revisionId: 'r1',
  state: 'current',
  title: 'Deploy runbook',
  url: 'https://kb.test/documents/d1',
  quote: 'a quote',
  ...over,
});

describe('readNoteReadings — the four states', () => {
  it('derives each state from the fresh scope and the default branch’s head', async () => {
    const { deps } = harness({
      findings: [
        finding({ id: 'f-current', documentId: 'd1', revisionId: 'r1' }),
        finding({ id: 'f-outdated', documentId: 'd2', revisionId: 'r0', projectId: 'p2' }),
        finding({ id: 'f-archived', documentId: 'd3', revisionId: 'r3', projectId: 'p3' }),
        finding({ id: 'f-withheld', documentId: 'd4', revisionId: 'r4', projectId: 'p4' }),
      ],
      pages: [
        doc({ id: 'd1', projectId: 'p1' }),
        doc({ id: 'd2', projectId: 'p2', title: 'Deploy notes' }),
        doc({ id: 'd3', projectId: 'p3', title: 'Retired runbook', archivedAt: new Date('2026-01-01T00:00:00.000Z') }),
        // d4 exists — in another workspace: the read must filter by the pass's
        // workspace, so a page that moved out reads withheld rather than loaded.
        doc({ id: 'd4', workspaceId: 'ws2', projectId: 'p4', title: 'Elsewhere' }),
      ],
      branches: [
        { documentId: 'd1', name: 'main', headRevisionId: 'r1' },
        { documentId: 'd2', name: 'main', headRevisionId: 'r1' },
        { documentId: 'd3', name: 'main', headRevisionId: 'r3' },
      ],
    });

    const readings = await readNoteReadings(deps, principal, note());

    expect(readings.findings).toHaveLength(1);
    expect(readings.findings[0]!.findings.map((row) => [row.findingId, row.state])).toEqual([
      ['f-current', 'current'],
      ['f-outdated', 'outdated'],
      ['f-archived', 'archived'],
      ['f-withheld', 'withheld'],
    ]);
  });

  it('a withheld view carries the shape and nothing else: no ids, no title, no link, no quote', async () => {
    const { deps } = harness({
      findings: [finding({ documentId: 'd4', quote: 'its words' })],
      // Nothing loads for d4.
    });

    const readings = await readNoteReadings(deps, principal, note());

    expect(readings.findings[0]!.findings[0]).toEqual({
      findingId: 'f1',
      workspaceId: 'ws1',
      projectId: 'p1',
      documentId: null,
      revisionId: null,
      kind: 'relevant',
      segmentIndex: 1,
      state: 'withheld',
      title: null,
      url: null,
      quote: null,
    });
  });

  it('an archived page keeps its quote, title and link: archive is a visibility default, not a boundary', async () => {
    const { deps } = harness({
      findings: [finding({ documentId: 'd3', revisionId: 'r3', projectId: 'p3' })],
      pages: [doc({ id: 'd3', projectId: 'p3', title: 'Retired runbook', archivedAt: new Date('2026-01-01T00:00:00.000Z') })],
      branches: [{ documentId: 'd3', name: 'main', headRevisionId: 'r3' }],
    });

    const readings = await readNoteReadings(deps, principal, note());

    expect(readings.findings[0]!.findings[0]).toEqual(
      view({ documentId: 'd3', revisionId: 'r3', projectId: 'p3', state: 'archived', title: 'Retired runbook', url: 'https://kb.test/documents/d3' }),
    );
  });

  it('a gap is current with no link and no title, and keeps its quote field as stored', async () => {
    const { deps, prisma } = harness({
      findings: [finding({ documentId: null, revisionId: null, kind: 'gap', quote: null, projectId: null })],
    });

    const readings = await readNoteReadings(deps, principal, note());

    expect(readings.findings[0]!.findings[0]).toEqual(
      view({ documentId: null, revisionId: null, kind: 'gap', quote: null, projectId: null, title: null, url: null }),
    );
    // No page to load at all.
    expect(prisma.document.findMany).not.toHaveBeenCalled();
  });

  it('groups the views by workspace, in the stored order', async () => {
    const { deps } = harness({
      findings: [
        finding({ id: 'b1', workspaceId: 'ws2', documentId: null, revisionId: null, kind: 'gap', quote: null, projectId: null }),
        // The later row arrives first on purpose: within a workspace the
        // `createdAt` ordering is what has to put a1 before a2.
        finding({ id: 'a2', workspaceId: 'ws1', documentId: 'd1', revisionId: 'r1', createdAt: new Date('2026-11-29T11:00:00.000Z') }),
        finding({ id: 'a1', workspaceId: 'ws1', documentId: 'd1', revisionId: 'r1' }),
      ],
      pages: [doc()],
      branches: [{ documentId: 'd1', name: 'main', headRevisionId: 'r1' }],
    });

    const readings = await readNoteReadings(deps, principal, note());

    expect(readings.findings.map((group) => [group.workspaceId, group.findings.map((row) => row.findingId)])).toEqual([
      ['ws1', ['a1', 'a2']],
      ['ws2', ['b1']],
    ]);
  });

  it('builds one scope per workspace, not one per finding', async () => {
    const { deps, scopeFor } = harness({
      findings: [
        // Three findings in ws1 across two pages and two projects: a cache
        // keyed by document or by project would build more than one scope.
        finding({ id: 'f1', documentId: 'd1', revisionId: 'r1' }),
        finding({ id: 'f2', documentId: 'd1', revisionId: 'r0' }),
        finding({ id: 'f3', documentId: 'd2', revisionId: 'r2', projectId: 'p2' }),
        finding({ id: 'f4', workspaceId: 'ws2', documentId: 'd9', revisionId: 'r9', projectId: 'p9' }),
      ],
      pages: [doc(), doc({ id: 'd2', projectId: 'p2', title: 'Second page' }), doc({ id: 'd9', workspaceId: 'ws2', projectId: 'p9' })],
      branches: [
        { documentId: 'd1', name: 'main', headRevisionId: 'r1' },
        { documentId: 'd2', name: 'main', headRevisionId: 'r2' },
      ],
    });

    await readNoteReadings(deps, principal, note());

    expect(scopeFor).toHaveBeenCalledTimes(2);
    expect(scopeFor.mock.calls.map(([, workspaceId]) => workspaceId)).toEqual(['ws1', 'ws2']);
  });

  it('a workspace the owner left reads withheld instead of failing the request', async () => {
    const { deps, prisma } = harness({
      findings: [
        finding({ id: 'f-left', workspaceId: 'ws2', documentId: 'd9', revisionId: 'r9', projectId: 'p9' }),
        finding({ id: 'f-here', workspaceId: 'ws1', documentId: 'd1', revisionId: 'r1' }),
      ],
      pages: [doc(), doc({ id: 'd9', workspaceId: 'ws2', projectId: 'p9' })],
      branches: [{ documentId: 'd1', name: 'main', headRevisionId: 'r1' }],
      scopeFor: async (_principal, workspaceId) => {
        if (workspaceId === 'ws2') throw new ForbiddenException('not a member');
        return scope({ workspaceId });
      },
    });

    const readings = await readNoteReadings(deps, principal, note());

    expect(readings.findings.map((group) => [group.workspaceId, group.findings.map((row) => row.state)])).toEqual([
      ['ws1', ['current']],
      ['ws2', ['withheld']],
    ]);
    // Nothing of the left workspace was loaded — not even a title.
    expect(prisma.document.findMany).toHaveBeenCalledTimes(1);
  });

  it('fails the read on any other scope error: an outage must not read as withheld', async () => {
    const { deps } = harness({
      findings: [finding()],
      scopeFor: async () => {
        throw new Error('pg down');
      },
    });

    await expect(readNoteReadings(deps, principal, note())).rejects.toThrow('pg down');
  });

  it('reads the default branch by name, so a page whose head sits on another branch keeps its state', async () => {
    const { deps } = harness({
      findings: [finding({ revisionId: 'r1' })],
      pages: [doc({ defaultBranch: 'trunk' })],
      branches: [
        // `main` is ahead; the page's own branch is `trunk`, and that is the head it is checked against.
        { documentId: 'd1', name: 'main', headRevisionId: 'r9' },
        { documentId: 'd1', name: 'trunk', headRevisionId: 'r1' },
      ],
    });

    const readings = await readNoteReadings(deps, principal, note());

    expect(readings.findings[0]!.findings[0]!.state).toBe('current');
  });

  it('a restricted page the fresh scope cannot open reads withheld', async () => {
    const { deps } = harness({
      findings: [finding({ documentId: 'd1', revisionId: 'r1' })],
      pages: [doc({ restrictedBy: ['node-1'] })],
      branches: [{ documentId: 'd1', name: 'main', headRevisionId: 'r1' }],
      scopeFor: async (_principal, workspaceId) => scope({ workspaceId, denied: new Set(['node-1']) }),
    });

    const readings = await readNoteReadings(deps, principal, note());

    expect(readings.findings[0]!.findings[0]!.state).toBe('withheld');
    expect(readings.findings[0]!.findings[0]!.title).toBeNull();
  });
});

describe('readNoteReadings — references and the audit block', () => {
  it('keeps the stored order, and returns a url row untouched', async () => {
    const { deps } = harness({
      references: [
        ref({ id: 'ref2', createdAt: new Date('2026-11-29T11:00:00.000Z'), origin: 'audit', kind: 'url', label: 'the tracker', url: 'https://tracker.test/1', documentId: null, segmentIndex: null }),
        ref(),
      ],
    });

    const readings = await readNoteReadings(deps, principal, note());

    expect(readings.references.map((row) => row.referenceId)).toEqual(['ref1', 'ref2']);
    expect(readings.references[1]).toEqual({
      referenceId: 'ref2',
      noteId: 'n1',
      origin: 'audit',
      kind: 'url',
      label: 'the tracker',
      segmentIndex: null,
      documentId: null,
      revisionId: null,
      url: 'https://tracker.test/1',
      createdAt: '2026-11-29T11:00:00.000Z',
    });
  });

  it.each([
    ['a held lease', { auditClaimedAt: new Date('2026-11-29T12:00:00.000Z') }, [], [], 'running'],
    [
      'the latest run failed',
      { auditedAt: new Date('2026-11-20T12:00:00.000Z') },
      [
        { subjectKey: 'note:n1', status: 'succeeded', createdAt: new Date('2026-11-21T12:00:00.000Z') },
        { subjectKey: 'note:n1', status: 'failed', createdAt: new Date('2026-11-22T12:00:00.000Z') },
      ],
      [],
      'failed',
    ],
    [
      'the latest run was cancelled',
      {},
      [{ subjectKey: 'note:n1', status: 'cancelled', createdAt: new Date('2026-11-22T12:00:00.000Z') }],
      [],
      'failed',
    ],
    [
      'no run at all and the fan-out’s job failed',
      {},
      [],
      [{ noteId: 'n1', type: 'audit', status: 'failed', createdAt: new Date('2026-11-22T12:00:00.000Z') }],
      'failed',
    ],
    [
      'a stamped audit',
      { auditedAt: new Date('2026-11-20T12:00:00.000Z') },
      [{ subjectKey: 'note:n1', status: 'succeeded', createdAt: new Date('2026-11-21T12:00:00.000Z') }],
      [],
      'ready',
    ],
    ['nothing yet', {}, [], [], 'none'],
  ])('derives the status from %s', async (_label, stamps, runs, jobs, expected) => {
    const { deps } = harness({ runs, jobs });

    const readings = await readNoteReadings(deps, principal, note(stamps as Partial<NoteReadingNote>));

    expect(readings.audit.status).toBe(expected);
  });

  it('reports auditedAt as an ISO string, skipped as stored, and a malformed skip list as []', async () => {
    const at = new Date('2026-11-20T12:00:00.000Z');
    const good = await readNoteReadings(
      harness().deps,
      principal,
      note({ auditedAt: at, auditSkipped: ['ws3', 'ws4'] }),
    );
    expect(good.audit).toEqual({ status: 'ready', auditedAt: at.toISOString(), skipped: ['ws3', 'ws4'] });

    const bad = await readNoteReadings(harness().deps, principal, note({ auditedAt: at, auditSkipped: { ws: 3 } }));
    expect(bad.audit.skipped).toEqual([]);
  });
});

describe('readNoteReadings — references re-checked on read (#1446)', () => {
  const withheld = {
    referenceId: 'ref1',
    noteId: 'n1',
    origin: 'mentioned',
    kind: 'page',
    label: 'the runbook',
    segmentIndex: 0,
    documentId: null,
    revisionId: null,
    url: null,
    createdAt: '2026-11-29T10:00:00.000Z',
  };

  it('a page reference with a live page carries the absolute link and its ids', async () => {
    const { deps } = harness({ references: [ref()], pages: [doc()] });

    const readings = await readNoteReadings(deps, principal, note());

    expect(readings.references).toEqual([
      { ...withheld, documentId: 'd1', url: 'https://kb.test/documents/d1' },
    ]);
  });

  it('the owner left the workspace: withheld with the label kept', async () => {
    const { deps } = harness({
      references: [ref({ documentId: 'd9' })],
      pages: [doc({ id: 'd9', workspaceId: 'ws2', projectId: 'p9' })],
      scopeFor: async (_principal, workspaceId) => {
        if (workspaceId === 'ws2') throw new ForbiddenException('not a member');
        return scope({ workspaceId });
      },
    });

    const readings = await readNoteReadings(deps, principal, note());

    // The label is the note's own words and survives; nothing of the page does.
    expect(readings.references).toEqual([withheld]);
  });

  it('a deleted page reads withheld', async () => {
    // The workspace still resolves; the page does not exist any more.
    const { deps } = harness({ references: [ref()] });

    const readings = await readNoteReadings(deps, principal, note());

    expect(readings.references).toEqual([withheld]);
  });

  it('a restricted page the fresh scope cannot open reads withheld', async () => {
    const { deps } = harness({
      references: [ref()],
      pages: [doc({ restrictedBy: ['node-1'] })],
      scopeFor: async (_principal, workspaceId) => scope({ workspaceId, denied: new Set(['node-1']) }),
    });

    const readings = await readNoteReadings(deps, principal, note());

    expect(readings.references).toEqual([withheld]);
  });

  it('a url reference is returned as stored and costs no page read', async () => {
    const { deps, prisma } = harness({
      references: [
        ref({
          kind: 'url',
          label: 'https://example.test/runbook',
          url: 'https://example.test/runbook',
          documentId: null,
          segmentIndex: 2,
          origin: 'audit',
        }),
      ],
    });

    const readings = await readNoteReadings(deps, principal, note());

    expect(readings.references).toEqual([
      {
        referenceId: 'ref1',
        noteId: 'n1',
        origin: 'audit',
        kind: 'url',
        label: 'https://example.test/runbook',
        segmentIndex: 2,
        documentId: null,
        revisionId: null,
        url: 'https://example.test/runbook',
        createdAt: '2026-11-29T10:00:00.000Z',
      },
    ]);
    // No page to re-check, so no read at all.
    expect(prisma.document.findMany).not.toHaveBeenCalled();
  });

  it('resolves one scope per workspace for a finding and a reference in the same one', async () => {
    const { deps, scopeFor } = harness({
      findings: [finding({ documentId: 'd1', revisionId: 'r1' })],
      references: [ref()],
      pages: [doc()],
      branches: [{ documentId: 'd1', name: 'main', headRevisionId: 'r1' }],
    });

    await readNoteReadings(deps, principal, note());

    expect(scopeFor).toHaveBeenCalledTimes(1);
    expect(scopeFor.mock.calls.map(([, workspaceId]) => workspaceId)).toEqual(['ws1']);
  });
});

describe('readNoteReadings — the stored error analysis (#1448)', () => {
  const analysis = (over: Record<string, unknown> = {}) => ({
    wentWrong: 'the deploy failed at the migration',
    cause: 'the release job never ran the rollback',
    fix: 'run the rollback first',
    findingIds: ['f1'],
    ...over,
  });

  it('returns the stored analysis, re-authorized: only findings this read did not withhold', async () => {
    const { deps } = harness({
      findings: [finding({ id: 'f1' }), finding({ id: 'f2', documentId: null, revisionId: null, kind: 'gap' })],
      pages: [doc()],
      branches: [{ documentId: 'd1', name: 'main', headRevisionId: 'r1' }],
    });

    const readings = await readNoteReadings(deps, principal, note({ errorAnalysis: analysis({ findingIds: ['f1', 'f2'] }) }));

    expect(readings.errorAnalysis).toEqual({
      wentWrong: 'the deploy failed at the migration',
      cause: 'the release job never ran the rollback',
      fix: 'run the rollback first',
      findingIds: ['f1', 'f2'],
    });
  });

  it('a note with no audit reads null, and never composes one', async () => {
    const readings = await readNoteReadings(harness().deps, principal, note());

    expect(readings.errorAnalysis).toBeNull();
  });

  it('drops a citation on a now-withheld finding, and reads null when nothing survives', async () => {
    // f1's page no longer loads — the owner left the workspace, or the page is
    // gone — so the finding is withheld and the analysis must not keep quoting
    // its way into the page.
    const withheldOnly = await readNoteReadings(
      harness({ findings: [finding({ id: 'f1', documentId: 'd9' })] }).deps,
      principal,
      note({ errorAnalysis: analysis({ findingIds: ['f1'] }) }),
    );
    expect(withheldOnly.findings[0]!.findings[0]!.state).toBe('withheld');
    expect(withheldOnly.errorAnalysis).toBeNull();

    const mixed = await readNoteReadings(
      harness({
        findings: [finding({ id: 'f1' }), finding({ id: 'f2', documentId: 'd9', projectId: 'p9' })],
        pages: [doc()],
        branches: [{ documentId: 'd1', name: 'main', headRevisionId: 'r1' }],
      }).deps,
      principal,
      note({ errorAnalysis: analysis({ findingIds: ['f2', 'f1'] }) }),
    );
    expect(mixed.errorAnalysis?.findingIds).toEqual(['f1']);
  });

  it('drops an id that is not a finding of this note at all', async () => {
    const readings = await readNoteReadings(
      harness({ findings: [finding({ id: 'f1' })], pages: [doc()], branches: [{ documentId: 'd1', name: 'main', headRevisionId: 'r1' }] }).deps,
      principal,
      note({ errorAnalysis: analysis({ findingIds: ['f1', 'f-other'] }) }),
    );

    expect(readings.errorAnalysis?.findingIds).toEqual(['f1']);
  });

  it.each([
    ['a column that is not an object', ['w', 'c', 'f']],
    ['a blank wentWrong', analysis({ wentWrong: '  ' })],
    ['a non-string cause', analysis({ cause: 7 })],
    ['a blank fix', analysis({ fix: '' })],
    ['findingIds that is not an array', analysis({ findingIds: 'f1' })],
    ['a findingIds entry that is not a string', analysis({ findingIds: ['f1', 2] })],
  ])('a malformed column — %s — reads null, never a partial analysis', async (_label, errorAnalysis) => {
    const readings = await readNoteReadings(
      harness({ findings: [finding({ id: 'f1' })], pages: [doc()], branches: [{ documentId: 'd1', name: 'main', headRevisionId: 'r1' }] }).deps,
      principal,
      note({ errorAnalysis }),
    );

    expect(readings.errorAnalysis).toBeNull();
  });

  it('never rewrites the stored column: the analysis is derived, not written', async () => {
    const stored = analysis();
    const readings = await readNoteReadings(
      harness({ findings: [finding({ id: 'f1' })], pages: [doc()], branches: [{ documentId: 'd1', name: 'main', headRevisionId: 'r1' }] }).deps,
      principal,
      note({ errorAnalysis: stored }),
    );

    expect(readings.errorAnalysis).not.toBe(stored);
    expect(stored.findingIds).toEqual(['f1']);
  });
});

describe('auditInfoOf (#1448)', () => {
  it('answers the audit block without reading findings, references or a scope', async () => {
    const at = new Date('2026-11-20T12:00:00.000Z');
    const { deps, prisma, scopeFor } = harness({
      runs: [{ subjectKey: 'note:n1', status: 'succeeded', createdAt: at }],
    });

    const info = await auditInfoOf(deps.prisma, note({ auditedAt: at, auditSkipped: ['w9'] }));

    expect(info).toEqual({ status: 'ready', auditedAt: at.toISOString(), skipped: ['w9'] });
    // The point of the extraction: a queue acknowledgement pays none of these.
    expect(prisma.noteFinding.findMany).not.toHaveBeenCalled();
    expect(prisma.noteReference.findMany).not.toHaveBeenCalled();
    expect(prisma.document.findMany).not.toHaveBeenCalled();
    expect(scopeFor).not.toHaveBeenCalled();
  });
});
