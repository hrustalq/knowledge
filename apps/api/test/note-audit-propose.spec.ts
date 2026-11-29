import { describe, expect, it, vi } from 'vitest';
import type { AgentFinding, NoteAuditFinding } from '@knowledge/contracts';
import { AgentFindingsService } from '../src/ai/agent-findings.service.js';
import { NoteProposalSweeper } from '../src/notes/note-audit.propose.js';

/**
 * A filed note's action proposals (#1440, phase 3.5 of docs/features/88 §
 * Cross-workspace audit).
 *
 * What is pinned:
 * 1. **The due set** — the latest succeeded `note-auditor` pass of each
 *    (note, workspace), with findings and no proposal marker. A superseded, a
 *    marked and a failed run propose nothing; the query's own predicates are
 *    what the fake applies, so a gate dropped from the SQL makes a case go red.
 * 2. **Filing is the consent** — an unfiled note, or a project its owner can no
 *    longer open, writes nothing at all, and no marker, so filing later can
 *    still propose from the set the person sees.
 * 3. **The projection is note-free** — its title and detail carry the page and
 *    the page's quote, never a line of the transcript, the note's title or its
 *    id, because the merge request it becomes is readable by every viewer.
 * 4. **The evidence path** — `propose` → `draft` shows the drafter the note line
 *    the finding answers, wrapped as `note`; the merge request's description
 *    does not carry it; and any malformed map or a non-note run leaves the
 *    draft exactly as it was.
 */

const WS = 'ws1';
const OWNER = 'u1';
/** The note's title: never a proposal's business, and the fixture carries it so a leak would show. */
const NOTE_TITLE = 'Call with the platform team';
/** A line no page would ever say, so “the description does not carry it” is provable. */
const NOTE_LINE = 'Zebra-quokka-9174 said to restart the flux capacitor';

interface RunRow {
  id: string;
  workspaceId: string;
  agentKey: string;
  subjectKey: string | null;
  status: string;
  finishedAt: Date | null;
  findings: unknown;
  details: unknown;
  createdBy: string;
  locale: string;
  input: unknown;
}

interface NoteRow {
  id: string;
  ownerId: string;
  workspaceId: string | null;
  projectId: string | null;
  /** Never selected by the sweeper: a note's title is not a proposal's business. */
  title: string;
  locale: string;
  transcript: unknown;
}

interface ProjectRow {
  id: string;
  workspaceId: string;
  restricted: boolean;
}

interface PageRow {
  id: string;
  workspaceId: string;
  title: string;
}

const note = (over: Partial<NoteRow> = {}): NoteRow => ({
  id: 'note-1',
  ownerId: OWNER,
  workspaceId: WS,
  projectId: 'p1',
  title: NOTE_TITLE,
  locale: 'en',
  transcript: [
    { i: 0, start: 0, end: 4, text: NOTE_LINE },
    { i: 1, start: 4, end: 8, text: 'And the deploy page has the old restart order' },
  ],
  ...over,
});

const auditFinding = (over: Partial<NoteAuditFinding> = {}): NoteAuditFinding => ({
  kind: 'contradiction',
  segmentIndex: 0,
  documentId: 'd1',
  revisionId: 'rev-1',
  quote: 'restart the worker before draining the queue',
  ...over,
});

const detailsOf = (findings: unknown[], proposals?: unknown) => ({
  noteAudit: { findings, dropped: [], ...(proposals ? { proposals } : {}) },
});

const run = (over: Partial<RunRow> = {}): RunRow => ({
  id: 'run-1',
  workspaceId: WS,
  agentKey: 'note-auditor',
  subjectKey: 'note:note-1',
  status: 'succeeded',
  finishedAt: new Date('2026-11-29T10:00:00.000Z'),
  findings: null,
  details: detailsOf([auditFinding()]),
  createdBy: OWNER,
  locale: 'en',
  input: { noteAudit: { noteId: 'note-1' } },
  ...over,
});

const page = (id: string, title: string, workspaceId = WS): PageRow => ({ id, workspaceId, title });

/** A viewer's scope, optionally denied on a restricted project or page. */
const scopeOf = (denied: string[] = []) => ({
  workspaceId: WS,
  userId: OWNER,
  role: 'viewer',
  bypass: false,
  guest: false,
  readOnly: false,
  groupIds: new Set<string>(),
  denied: new Set(denied),
  granted: new Set<string>(),
});

/**
 * The due query, reimplemented over fixtures.
 *
 * Every predicate is read from the SQL the sweeper actually sent: a gate
 * removed from the production query stops filtering here, so the case that
 * relies on it goes red. The latest-run subquery is modelled with the same
 * `finished_at DESC NULLS LAST, id DESC` rule the SQL spells.
 */
function dueRows(sql: string, limit: number, runs: readonly RunRow[], notes: readonly NoteRow[]) {
  const byNote = new Map(notes.map((row) => [row.id, row]));
  const auditorOnly = sql.includes("r.agent_key = 'note-auditor'");
  const subquery = sql.includes('SELECT r2.id FROM agent_runs r2');
  const subqueryAuditor = sql.includes("r2.agent_key = 'note-auditor'");
  const subquerySucceeded = sql.includes("r2.status = 'succeeded'");
  const newestFirst = sql.includes('r2.finished_at DESC');
  const tieBreakById = sql.includes('r2.id DESC');
  const candidates = runs.filter((row) => (auditorOnly ? row.agentKey === 'note-auditor' : true));
  const at = (row: RunRow) => row.finishedAt?.getTime() ?? -Infinity;
  const latest = new Map<string, RunRow>();
  for (const row of candidates) {
    if (subqueryAuditor && row.agentKey !== 'note-auditor') continue;
    if (subquerySucceeded && row.status !== 'succeeded') continue;
    const key = `${row.subjectKey}|${row.workspaceId}`;
    const best = latest.get(key);
    const ahead = best ? (newestFirst ? at(row) > at(best) : at(row) < at(best)) : true;
    if (ahead || (best && tieBreakById && at(row) === at(best) && row.id > best.id)) latest.set(key, row);
  }
  const onlySucceeded = sql.includes("r.status = 'succeeded'");
  const withFindings = sql.includes('jsonb_array_length');
  const unmarked = sql.includes("'proposals' IS NULL");
  const filedWorkspace = sql.includes('n.workspace_id IS NOT NULL');
  const filedProject = sql.includes('n.project_id IS NOT NULL');
  const due: Array<{ id: string; workspace_id: string; note_id: string }> = [];
  for (const row of candidates) {
    const noteId = row.subjectKey?.startsWith('note:') ? row.subjectKey.slice('note:'.length) : null;
    const note = noteId ? byNote.get(noteId) : undefined;
    if (!noteId || !note) continue;
    if (onlySucceeded && row.status !== 'succeeded') continue;
    if (subquery && latest.get(`${row.subjectKey}|${row.workspaceId}`) !== row) continue;
    const audit = (row.details as { noteAudit?: { findings?: unknown; proposals?: unknown } } | null)?.noteAudit;
    if (withFindings && !(Array.isArray(audit?.findings) && audit.findings.length > 0)) continue;
    if (unmarked && audit?.proposals != null) continue;
    if (filedWorkspace && !note.workspaceId) continue;
    if (filedProject && !note.projectId) continue;
    due.push({ id: row.id, workspace_id: row.workspaceId, note_id: note.id });
  }
  const ordered = [...due].sort((a, b) => {
    const atOf = (id: string) => at(runs.find((row) => row.id === id)!);
    return atOf(a.id) - atOf(b.id);
  });
  return ordered.slice(0, limit);
}

function harness(
  options: {
    runs?: RunRow[];
    notes?: NoteRow[];
    projects?: ProjectRow[];
    pages?: PageRow[];
    denied?: string[];
    refuse?: number[];
  } = {},
) {
  const runs = (options.runs ?? [run()]).map((row) => ({ ...row }));
  const notes = options.notes ?? [note()];
  const projects = options.projects ?? [{ id: 'p1', workspaceId: WS, restricted: false }];
  const pages = options.pages ?? [page('d1', 'Deploy runbook'), page('d2', 'Release checklist')];
  const events: string[] = [];
  const proposals: Array<[string, string, number, unknown]> = [];

  const prisma = {
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) =>
      dueRows(strings.join(''), values[0] as number, runs, notes),
    ),
    $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('');
      if (sql.includes('pg_advisory_xact_lock')) return 1;
      if (sql.includes('SET findings =')) {
        const payload = JSON.parse(values[0] as string) as AgentFinding[];
        const id = values[1] as string;
        const row = runs.find((candidate) => candidate.id === id)!;
        const empty = row.findings === null || (Array.isArray(row.findings) && row.findings.length === 0);
        // The guard is read from the statement: a write that lost it overwrites
        // a non-empty array, and the case that keeps one goes red.
        if (sql.includes("findings IS NULL OR findings = '[]'") && !empty) return 0;
        row.findings = payload;
        events.push('findings');
        return 1;
      }
      if (sql.includes('{noteAudit,proposals,opened}')) {
        // Template order: `opened`, `runId`, `at`.
        const id = values[1] as string;
        const row = runs.find((candidate) => candidate.id === id)!;
        const stored = (row.details as { noteAudit?: { proposals?: { at: string; opened: number } } }).noteAudit
          ?.proposals;
        if (!stored) return 0;
        if (sql.includes("'proposals' ->> 'at' =") && stored.at !== values[2]) return 0;
        stored.opened = values[0] as number;
        events.push('final');
        return 1;
      }
      if (sql.includes('{noteAudit,proposals}')) {
        const payload = JSON.parse(values[0] as string);
        const id = values[1] as string;
        const row = runs.find((candidate) => candidate.id === id)!;
        const details = row.details as { noteAudit?: { findings?: unknown; proposals?: unknown } };
        // The pass's claim: a marked run is somebody else's, when the statement
        // still carries the predicate.
        if (sql.includes("'proposals' IS NULL") && details.noteAudit?.proposals != null) return 0;
        row.details = { ...details, noteAudit: { ...details.noteAudit, proposals: payload } };
        events.push('marker');
        return 1;
      }
      return 0;
    }),
    note: {
      // Prisma returns only the selected columns; the fixture carries a title so
      // a select that starts asking for it is visible, and a projection that
      // copies it fails the note-free case.
      findUnique: vi.fn(async (args: { where: { id: string }; select: Record<string, boolean> }) => {
        const row = notes.find((candidate) => candidate.id === args.where.id);
        if (!row) return null;
        const all: Record<string, unknown> = {
          ownerId: row.ownerId,
          workspaceId: row.workspaceId,
          projectId: row.projectId,
          locale: row.locale,
          transcript: row.transcript,
          title: row.title,
        };
        const selected: Record<string, unknown> = {};
        for (const key of Object.keys(args.select)) selected[key] = all[key];
        return selected;
      }),
    },
    project: {
      findUnique: vi.fn(async (args: { where: { id: string } }) => {
        const row = projects.find((candidate) => candidate.id === args.where.id);
        return row ? { ...row } : null;
      }),
    },
    agentRun: {
      findUnique: vi.fn(async (args: { where: { id: string } }) => {
        const row = runs.find((candidate) => candidate.id === args.where.id);
        if (!row) return null;
        return { id: row.id, workspaceId: row.workspaceId, details: row.details, findings: row.findings };
      }),
    },
    document: {
      findMany: vi.fn(async (args: { where: { id: { in: string[] }; workspaceId: string } }) =>
        pages
          .filter((candidate) => args.where.id.in.includes(candidate.id) && candidate.workspaceId === args.where.workspaceId)
          .map((candidate) => ({ id: candidate.id, title: candidate.title })),
      ),
    },
  };

  const findings = {
    propose: vi.fn(async (workspaceId: string, runId: string, index: number, principal: unknown) => {
      events.push(`propose:${index}`);
      if (options.refuse?.includes(index)) throw new Error('the page cannot be edited');
      proposals.push([workspaceId, runId, index, principal]);
      return { mergeRequestId: `mr-${index}` };
    }),
  };
  const principal = { userId: OWNER, locale: 'en' };
  const access = { principalFor: vi.fn(async () => principal) };
  const permissions = { scopeFor: vi.fn(async () => scopeOf(options.denied)) };
  const sweeper = new NoteProposalSweeper(prisma as never, findings as never, access as never, permissions as never);
  return { sweeper, prisma, findings, access, permissions, principal, runs, events, proposals };
}

const projectedOf = (result: ReturnType<typeof harness>) => result.runs[0]!.findings as AgentFinding[];

describe('NoteProposalSweeper — the due set and the projection', () => {
  it('proposes a filed note’s contradiction and stale reference, in audit order, as the owner', async () => {
    const h = harness({
      runs: [
        run({
          details: detailsOf([
            auditFinding({ kind: 'contradiction', segmentIndex: 0, documentId: 'd1', quote: 'restart the worker' }),
            auditFinding({ kind: 'relevant', segmentIndex: 1, documentId: 'd2', quote: null }),
            auditFinding({ kind: 'stale-reference', segmentIndex: 1, documentId: 'd2', quote: 'deprecated flags' }),
            auditFinding({ kind: 'gap', segmentIndex: 1, documentId: null, revisionId: null, quote: null }),
          ]),
        }),
      ],
    });

    await h.sweeper.sweep();

    // `relevant`, `gap` and a `resource` never propose: only a page whose text
    // the finding says is wrong can be rewritten.
    expect(h.proposals).toEqual([
      [WS, 'run-1', 0, h.principal],
      [WS, 'run-1', 1, h.principal],
    ]);
    const projected = projectedOf(h);
    expect(projected).toHaveLength(2);
    expect(projected[0]).toMatchObject({
      kind: 'contradiction',
      severity: 'warning',
      documentIds: ['d1'],
      documentTitles: ['Deploy runbook'],
    });
    expect(projected[1]!.documentIds).toEqual(['d2']);
    // A bare unit test has no catalogue, so `t` answers the key: what the
    // projection chose is the kind-specific one.
    expect(projected[1]!.title).toBe('agent.noteAudit.proposalTitleStale');
    // The audit's entry index, not the projection's, is what `draft` re-reads.
    expect(h.runs[0]!.details).toMatchObject({
      noteAudit: {
        proposals: {
          attempted: 2,
          opened: 2,
          entries: [
            { index: 0, findingIndex: 0 },
            { index: 1, findingIndex: 2 },
          ],
        },
      },
    });
  });

  it('is note-free: the page’s quote and title travel, no transcript line, note title or note id does', async () => {
    const h = harness();
    await h.sweeper.sweep();

    const projected = projectedOf(h);
    expect(projected[0]!.detail).toContain('restart the worker before draining the queue');
    // The note is read for its transcript only, and a merge request is
    // readable by every viewer of the page: neither a spoken line, the note's
    // title nor its id (the run's own input) may be projected.
    const serialized = JSON.stringify(projected);
    expect(serialized).not.toContain(NOTE_LINE);
    expect(serialized).not.toContain(NOTE_TITLE);
    expect(serialized).not.toContain('note-1');
    expect(projected[0]!.documentTitles).toEqual(['Deploy runbook']);
  });

  it('writes nothing for an unfiled note: no findings, no marker, no call', async () => {
    // The query already excludes it (`n.workspace_id IS NOT NULL`); forced onto
    // the pass, the re-read withdraws the consent a filing between the read and
    // the pass would have removed.
    const h = harness({ notes: [note({ workspaceId: null })] });
    h.prisma.$queryRaw.mockResolvedValueOnce([{ id: 'run-1', workspace_id: WS, note_id: 'note-1' }]);

    await h.sweeper.sweep();

    expect(h.findings.propose).not.toHaveBeenCalled();
    expect(h.prisma.$executeRaw).not.toHaveBeenCalled();
    expect(h.runs[0]!.findings).toBeNull();
    expect(h.runs[0]!.details).not.toMatchObject({ noteAudit: { proposals: expect.anything() } });
  });

  it('proposes nothing for a filed project its owner can no longer open, and marks nothing', async () => {
    const h = harness({
      projects: [{ id: 'p1', workspaceId: WS, restricted: true }],
      denied: ['p1'],
    });

    await h.sweeper.sweep();

    expect(h.permissions.scopeFor).toHaveBeenCalledWith(h.principal, WS);
    expect(h.findings.propose).not.toHaveBeenCalled();
    expect(h.prisma.$executeRaw).not.toHaveBeenCalled();
    expect(h.runs[0]!.details).not.toMatchObject({ noteAudit: { proposals: expect.anything() } });
  });

  it('skips a finding whose note line is missing or empty, and proposes the rest', async () => {
    const h = harness({
      notes: [
        note({
          transcript: [
            { i: 0, start: 0, end: 4, text: '   ' },
            { i: 1, start: 4, end: 8, text: 'the release checklist is out of date' },
          ],
        }),
      ],
      runs: [
        run({
          details: detailsOf([
            auditFinding({ kind: 'contradiction', segmentIndex: 7, documentId: 'd1' }),
            auditFinding({ kind: 'contradiction', segmentIndex: 0, documentId: 'd1' }),
            auditFinding({ kind: 'stale-reference', segmentIndex: 1, documentId: 'd2' }),
          ]),
        }),
      ],
    });

    await h.sweeper.sweep();

    // Only the line that resolves is projected — and its audit index (2) is
    // what the evidence map keeps.
    expect(h.proposals.map(([, , index]) => index)).toEqual([0]);
    expect(h.runs[0]!.details).toMatchObject({
      noteAudit: { proposals: { attempted: 1, entries: [{ index: 0, findingIndex: 2 }] } },
    });
  });

  it('skips a page that moved out of the run’s workspace, and proposes the rest', async () => {
    const h = harness({
      pages: [page('d1', 'Deploy runbook'), page('d2', 'Release checklist', 'ws2')],
      runs: [
        run({
          details: detailsOf([
            auditFinding({ kind: 'contradiction', segmentIndex: 0, documentId: 'd1' }),
            auditFinding({ kind: 'stale-reference', segmentIndex: 1, documentId: 'd2' }),
          ]),
        }),
      ],
    });

    await h.sweeper.sweep();

    expect(h.proposals).toHaveLength(1);
    expect(projectedOf(h)).toHaveLength(1);
    expect(projectedOf(h)[0]!.documentIds).toEqual(['d1']);
  });

  it.each([
    [
      'a superseded pass',
      // A later succeeded pass in the same workspace owns the set — even one
      // that found nothing, which is a reading and replaces with the empty set.
      [run({ id: 'run-2', finishedAt: new Date('2026-11-29T11:00:00.000Z'), details: detailsOf([]) }), run({ id: 'run-1' })],
    ],
    [
      'a marked pass',
      [
        run({
          details: detailsOf([auditFinding()], {
            at: '2026-11-29T10:05:00.000Z',
            attempted: 1,
            opened: 1,
            entries: [{ index: 0, findingIndex: 0 }],
          }),
        }),
      ],
    ],
    ['a failed pass with findings', [run({ status: 'failed' })]],
    ['a pass with no audit findings', [run({ details: detailsOf([]) })]],
    // The same note, workspace and findings as the filed case: only the two
    // agent-key predicates (outer and subquery) keep it out, so the fixture no
    // longer passes for the wrong reason.
    ['another agent’s run', [run({ agentKey: 'curator' })]],
  ])('%s is not due', async (_label, runs) => {
    const h = harness({ runs });

    await h.sweeper.sweep();

    expect(h.findings.propose).not.toHaveBeenCalled();
    expect(h.prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it('the latest pass of a workspace is the one that proposes, even when two share a finished_at', async () => {
    const shared = new Date('2026-11-29T10:00:00.000Z');
    const h = harness({
      runs: [
        run({ id: 'run-a', finishedAt: shared, details: detailsOf([auditFinding({ documentId: 'd1' })]) }),
        run({ id: 'run-b', finishedAt: shared, details: detailsOf([auditFinding({ documentId: 'd2' })]) }),
      ],
    });

    await h.sweeper.sweep();

    // The subquery's `id DESC` tie-break: run-b wins, so only its page is due.
    expect(h.proposals).toHaveLength(1);
    const projected = h.runs.find((row) => row.id === 'run-b')!.findings as AgentFinding[];
    expect(projected[0]!.documentIds).toEqual(['d2']);
    expect(h.runs.find((row) => row.id === 'run-a')!.findings).toBeNull();
  });

  it('a later failed pass does not shadow the last succeeded set', async () => {
    const h = harness({
      runs: [
        run({ id: 'run-1', finishedAt: new Date('2026-11-29T10:00:00.000Z') }),
        // A re-audit that failed writes nothing, so the workspace keeps the set
        // its last succeeded pass read — and that pass is still the one to
        // propose from.
        run({ id: 'run-2', status: 'failed', finishedAt: new Date('2026-11-29T11:00:00.000Z') }),
      ],
    });

    await h.sweeper.sweep();

    expect(h.proposals).toEqual([[WS, 'run-1', 0, h.principal]]);
  });

  it('one refusal is one log line: the other proposal still opens, and the marker counts what opened', async () => {
    const h = harness({
      refuse: [0],
      runs: [
        run({
          details: detailsOf([
            auditFinding({ kind: 'contradiction', segmentIndex: 0, documentId: 'd1' }),
            auditFinding({ kind: 'stale-reference', segmentIndex: 1, documentId: 'd2' }),
          ]),
        }),
      ],
    });

    await expect(h.sweeper.sweep()).resolves.toBeUndefined();

    expect(h.findings.propose).toHaveBeenCalledTimes(2);
    expect(h.runs[0]!.details).toMatchObject({ noteAudit: { proposals: { attempted: 2, opened: 1 } } });
  });

  it('claims the pass before the first merge request, so `draft` can read the note line', async () => {
    const h = harness({
      runs: [
        run({
          details: detailsOf([
            auditFinding({ kind: 'contradiction', segmentIndex: 0, documentId: 'd1' }),
            auditFinding({ kind: 'stale-reference', segmentIndex: 1, documentId: 'd2' }),
          ]),
        }),
      ],
    });

    await h.sweeper.sweep();

    expect(h.events).toEqual(['findings', 'marker', 'propose:0', 'propose:1', 'final']);
    expect(h.runs[0]!.details).toMatchObject({
      noteAudit: { proposals: { at: expect.any(String), attempted: 2, opened: 2 } },
    });
  });

  it('a second sweep leaves a marked run alone', async () => {
    const h = harness();
    await h.sweeper.sweep();
    expect(h.findings.propose).toHaveBeenCalledTimes(1);

    await h.sweeper.sweep();

    expect(h.findings.propose).toHaveBeenCalledTimes(1);
    expect(h.prisma.$executeRaw).toHaveBeenCalledTimes(3);
  });

  it('keeps a projection that is already there: the guarded write is applied, and its order is the one used', async () => {
    const preexisting: AgentFinding[] = [
      {
        kind: 'stale',
        severity: 'info',
        title: 'already projected',
        detail: 'kept',
        documentIds: ['d2'],
        documentTitles: ['Release checklist'],
      },
    ];
    const h = harness({ runs: [run({ findings: preexisting })] });

    await h.sweeper.sweep();

    expect(h.runs[0]!.findings).toEqual(preexisting);
    expect(h.proposals).toEqual([[WS, 'run-1', 0, h.principal]]);
  });

  it('reads the owner’s principal in the note’s own language', async () => {
    const h = harness({ notes: [note({ locale: 'ru' })] });

    await h.sweeper.sweep();

    expect(h.access.principalFor).toHaveBeenCalledWith(OWNER, 'ru');
    // The catalogue resolves inside `withLocale` in a running API; here the key
    // is the proof that the contradiction title was the one requested.
    expect(projectedOf(h)[0]!.title).toBe('agent.noteAudit.proposalTitleContradiction');
  });
});

/** The positional constructor `subject-lock.spec.ts` builds, with only this path's collaborators real. */
function findingsService(options: {
  run: Record<string, unknown>;
  note?: { ownerId: string; transcript: unknown } | null;
  entries?: unknown;
  findingIndex?: number;
}) {
  const page = { id: 'd1', workspaceId: WS, title: 'Deploy runbook' };
  const baseFinding = {
    kind: 'contradiction',
    severity: 'warning',
    title: 'A note contradicts Deploy runbook',
    detail: "The note's audit compared this page with the note. The page says:\n\n> restart the worker",
    documentIds: ['d1'],
    documentTitles: ['Deploy runbook'],
  };
  const run = {
    id: 'run-1',
    workspaceId: WS,
    agentKey: 'note-auditor',
    subjectKey: 'note:note-1',
    status: 'succeeded',
    createdBy: OWNER,
    locale: 'en',
    input: { noteAudit: { noteId: 'note-1' } },
    findings: [baseFinding],
    summary: null,
    error: null,
    details: {
      noteAudit: {
        findings: [
          { kind: 'contradiction', segmentIndex: 3, documentId: 'd1', revisionId: 'rev-1', quote: 'restart' },
          { kind: 'relevant', segmentIndex: 0, documentId: 'd1', revisionId: 'rev-1', quote: null },
        ],
        dropped: [],
        proposals: {
          at: '2026-11-29T10:05:00.000Z',
          attempted: 1,
          opened: 0,
          entries: options.entries ?? [{ index: 0, findingIndex: 0 }],
        },
      },
    },
    ...options.run,
  };
  const prisma = {
    agentRun: { findUnique: vi.fn(async () => run) },
    document: {
      findUnique: vi.fn(async () => page),
      update: vi.fn(async () => undefined),
    },
    mergeRequest: { findFirst: vi.fn(async () => null) },
    note: { findUnique: vi.fn(async () => options.note ?? { ownerId: OWNER, transcript: [{ i: 3, start: 0, end: 4, text: NOTE_LINE }] }) },
    $executeRaw: vi.fn(async () => 1),
    withTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  };
  const documents = {
    getContent: vi.fn(async () => ({ markdown: '# Deploy runbook\n\nRestart the worker.', frontmatter: {} })),
    createBranch: vi.fn(async () => undefined),
    writeRevision: vi.fn(async () => undefined),
  };
  const descriptions: string[] = [];
  const mergeRequests = {
    create: vi.fn(async (_documentId: string, dto: { description?: string }) => {
      descriptions.push(dto.description ?? '');
      return { mergeRequest: { mergeRequestId: 'mr-1' } };
    }),
  };
  const registry = {
    resolve: vi.fn(async () => ({ enabled: true, config: { enabled: true }, missing: [], instructions: '' })),
  };
  const messages: Array<Array<{ role: string; content: string }>> = [];
  const client = {
    chat: vi.fn(async (_call: unknown, sent: Array<{ role: string; content: string }>) => {
      messages.push(sent);
      return '# Deploy runbook\n\nRestart the worker before draining the queue.';
    }),
  };
  const permissions = {
    scopeFor: vi.fn(async () => scopeOf()),
    requireLevel: vi.fn(async () => undefined),
    audienceScope: vi.fn(async (scope: unknown) => scope),
    visibleDocumentIds: vi.fn(async (_audience: unknown, ids: string[]) => new Set(ids)),
  };
  const service = new AgentFindingsService(
    prisma as never,
    documents as never,
    {} as never,
    mergeRequests as never,
    registry as never,
    client as never,
    { assertWithinBudget: vi.fn(async () => undefined) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    permissions as never,
  );
  return { service, prisma, client, messages, descriptions };
}

describe('the evidence path — the drafter sees the note line, the request does not', () => {
  it('puts the claim in the drafter’s message, wrapped as `note`, and never in the description', async () => {
    const h = findingsService({ run: {} });

    await h.service.propose(WS, 'run-1', 0, { userId: OWNER } as never);

    expect(h.prisma.note.findUnique).toHaveBeenCalledTimes(1);
    const user = h.messages[0]![1]!.content;
    expect(user).toContain('The note line this finding answers:');
    // The line must sit INSIDE the wrapper, not merely appear in the message.
    expect(user).toMatch(/<note tool="note">[\s\S]*Zebra-quokka-9174[\s\S]*<\/note>/);

    expect(h.descriptions).toHaveLength(1);
    expect(h.descriptions[0]).toContain('restart the worker');
    expect(h.descriptions[0]).not.toContain(NOTE_LINE);
    expect(h.descriptions[0]).not.toContain('<note');
  });

  it('never reads a note for another agent’s run, and opens the same request', async () => {
    const h = findingsService({ run: { agentKey: 'curator', subjectKey: 'doc:d1' } });

    await h.service.propose(WS, 'run-1', 0, { userId: OWNER } as never);

    expect(h.prisma.note.findUnique).not.toHaveBeenCalled();
    expect(h.messages[0]![1]!.content).not.toContain('The note line this finding answers:');
    expect(h.descriptions[0]).not.toContain('<note');
  });

  it('refuses the claim of a note that is not the run owner’s, and still opens the request', async () => {
    const h = findingsService({ run: {}, note: { ownerId: 'someone-else', transcript: [{ i: 3, start: 0, end: 4, text: NOTE_LINE }] } });

    await h.service.propose(WS, 'run-1', 0, { userId: OWNER } as never);

    expect(h.messages[0]![1]!.content).not.toContain(NOTE_LINE);
    expect(h.descriptions).toHaveLength(1);
  });

  it.each([
    ['no entry for the finding’s index', []],
    ['a findingIndex outside the audit‘s findings', [{ index: 0, findingIndex: 9 }]],
    ['an entry for another index', [{ index: 4, findingIndex: 0 }]],
  ])('a malformed map (%s) leaves the draft as it was, and the request still opens', async (_label, entries) => {
    const h = findingsService({ run: {}, entries });

    await h.service.propose(WS, 'run-1', 0, { userId: OWNER } as never);

    expect(h.messages[0]![1]!.content).not.toContain('The note line this finding answers:');
    expect(h.descriptions).toHaveLength(1);
  });
});
