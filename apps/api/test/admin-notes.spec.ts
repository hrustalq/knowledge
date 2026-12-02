import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import 'reflect-metadata';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AclGuard } from '../src/auth/acl.guard.js';
import type { Principal } from '../src/auth/principal.js';
import { AdminNotesController } from '../src/admin/admin-notes.controller.js';
import { AdminNotesService } from '../src/admin/admin-notes.service.js';

/**
 * The admin console's notes read (#1506, docs/features/88 § Operations). What is pinned:
 * - the route is platform-admin only: a member gets a 403 from the real
 *   controller prototype, a platform admin passes;
 * - the env ceiling is its only switch (#1517): with `NOTES_ENABLED` off the
 *   read is the bare 404 every notes route gives, before any query runs, and
 *   the caller's own `note_settings` row is never consulted;
 * - a seeded window yields the exact `notes`, `audit`, `jobs` and `spend`
 *   objects, with the old rows each filter must exclude present and admissible;
 * - an empty window answers `null` for the two rates and `[]` for costs, never `0`;
 * - `hours` is echoed, the controller defaulting it to 24;
 * - no note id, title, transcript or quote is reachable at any depth.
 *
 * A note's progress is already visible in the library list (`status`/`stage`,
 * #1452), so this read adds no second surface and nothing under `apps/web`
 * changes.
 */

const ADMIN = { mode: 'session', userId: 'admin-1', isAdmin: true } as unknown as Principal;
const ago = (ms: number) => new Date(Date.now() - ms);
const minutes = (n: number) => n * 60_000;
const days = (n: number) => n * 86_400_000;

interface NoteRow extends Record<string, unknown> {
  status: string;
  stage: string | null;
  createdAt: Date;
  updatedAt: Date;
}
interface JobRow extends Record<string, unknown> {
  status: string;
  completedAt: Date | null;
}
interface RunRow extends Record<string, unknown> {
  agentKey: string;
  status: string;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  details: unknown;
}
interface UsageRow extends Record<string, unknown> {
  operation: string;
  costCurrency: string;
  costMicros: number | null;
  createdAt: Date;
}

/** The predicates these queries use, applied for real — a `findMany` that ignored `where` would pass every filter case. */
function matches(row: Record<string, unknown>, where: Record<string, unknown> = {}): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      const filter = cond as { gte?: Date; not?: unknown };
      if (filter.gte && !(row[key] instanceof Date && (row[key] as Date).getTime() >= filter.gte.getTime())) return false;
      if ('not' in filter && row[key] === filter.not) return false;
      return true;
    }
    return row[key] === cond;
  });
}

/** Prisma's `groupBy`: group the rows the `where` admitted, count them, and sum a nullable column ignoring nulls. */
function groupBy(
  rows: readonly Record<string, unknown>[],
  args: { by: string[]; where?: Record<string, unknown> },
  sumKey?: string,
): Array<Record<string, unknown>> {
  const key = args.by[0]!;
  const groups = new Map<string, { value: unknown; count: number; sum: number; priced: boolean }>();
  for (const row of rows.filter((r) => matches(r, args.where))) {
    const id = String(row[key]);
    const group = groups.get(id) ?? { value: row[key], count: 0, sum: 0, priced: false };
    group.count += 1;
    const amount = sumKey ? (row[sumKey] as number | null) : null;
    if (sumKey && amount !== null) {
      group.sum += amount;
      group.priced = true;
    }
    groups.set(id, group);
  }
  return [...groups.values()].map((g) => ({
    [key]: g.value,
    _count: { _all: g.count },
    ...(sumKey ? { _sum: { [sumKey]: g.priced ? g.sum : null } } : {}),
  }));
}

function harness(
  data: { notes?: NoteRow[]; jobs?: JobRow[]; runs?: RunRow[]; usage?: UsageRow[] } = {},
  opts: { ceiling?: boolean } = {},
): { prisma: Record<string, unknown>; service: AdminNotesService } {
  const prisma = {
    // The array form the service calls: resolve the batch it was handed.
    $transaction: vi.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
    note: { groupBy: vi.fn(async (args: { by: string[]; where?: Record<string, unknown> }) => groupBy(data.notes ?? [], args)) },
    noteJob: { count: vi.fn(async (args: { where?: Record<string, unknown> }) => (data.jobs ?? []).filter((r) => matches(r, args.where)).length) },
    agentRun: { findMany: vi.fn(async (args: { where?: Record<string, unknown> }) => (data.runs ?? []).filter((r) => matches(r, args.where))) },
    aiUsage: {
      groupBy: vi.fn(async (args: { by: string[]; where?: Record<string, unknown> }) => groupBy(data.usage ?? [], args, 'costMicros')),
    },
    // The caller's own row must never decide this report: any read of it fails every aggregate
    // case, so a future "does this admin have notes on?" cannot slip in unnoticed (#1517).
    noteSettings: {
      findUnique: vi.fn(async () => {
        throw new Error("the admin read must not consult the caller's note_settings row");
      }),
    },
  };
  // `NOTES_ENABLED` is the only key the service reads; its own default is on here, so every
  // aggregate case drives the read path rather than the gate.
  const config = { get: (key: string) => (key === 'NOTES_ENABLED' ? (opts.ceiling ?? true) : undefined) };
  return { prisma, service: new AdminNotesService(prisma as never, config as never) };
}

const EMPTY = {
  hours: 24,
  notes: { total: 0, byStatus: { draft: 0, transcribing: 0, indexing: 0, ready: 0, failed: 0 } },
  audit: { runs: 0, succeeded: 0, failed: 0, running: 0, emptyRate: null, p95DurationMs: null },
  jobs: { failed: 0, byStage: {} },
  spend: { calls: 0, costs: [] },
};

/** One note in each of two statuses, one failed job, two settled audits (one read nothing) and both currencies. */
function seeded() {
  const startedAt = ago(minutes(20));
  return harness({
    notes: [
      { status: 'ready', stage: null, createdAt: ago(minutes(5)), updatedAt: ago(minutes(5)) },
      { status: 'failed', stage: 'transcribing', createdAt: ago(minutes(6)), updatedAt: ago(minutes(2)) },
      // A failed note with no stage: `byStage` is a breakdown of what it can
      // attribute, not a partition, and this row must not invent an entry.
      { status: 'failed', stage: null, createdAt: ago(minutes(7)), updatedAt: ago(minutes(2)) },
      { status: 'ready', stage: null, createdAt: ago(days(3)), updatedAt: ago(days(3)) }, // outside the window
    ],
    jobs: [
      { status: 'failed', completedAt: ago(minutes(3)) },
      { status: 'failed', completedAt: ago(days(3)) }, // outside the 24 h window
      { status: 'done', completedAt: ago(minutes(4)) }, // not a failure
    ],
    runs: [
      {
        agentKey: 'note-auditor',
        status: 'succeeded',
        createdAt: startedAt,
        startedAt,
        finishedAt: new Date(startedAt.getTime() + 1_000),
        details: { noteAudit: { findings: [{ kind: 'gap', segmentIndex: 0 }], errorAnalysis: null } },
      },
      {
        agentKey: 'note-auditor',
        status: 'succeeded',
        createdAt: startedAt,
        startedAt,
        finishedAt: new Date(startedAt.getTime() + 3_000),
        details: null, // 3.3 writes no details for a pass that read nothing
      },
      {
        agentKey: 'note-auditor',
        status: 'failed',
        createdAt: startedAt,
        startedAt,
        finishedAt: new Date(startedAt.getTime() + 500),
        details: null,
      },
      // A slow failed pass: in the p95 only if the succeeded filter is dropped.
      {
        agentKey: 'note-auditor',
        status: 'failed',
        createdAt: startedAt,
        startedAt,
        finishedAt: new Date(startedAt.getTime() + 120_000),
        details: null,
      },
      { agentKey: 'note-auditor', status: 'running', createdAt: startedAt, startedAt, finishedAt: null, details: null },
      { agentKey: 'note-auditor', status: 'cancelled', createdAt: startedAt, startedAt, finishedAt: null, details: null },
      {
        agentKey: 'secretary',
        status: 'succeeded',
        createdAt: startedAt,
        startedAt,
        finishedAt: new Date(startedAt.getTime() + 9_000),
        details: null,
      },
      {
        agentKey: 'note-auditor',
        status: 'succeeded',
        createdAt: ago(days(2)),
        startedAt: ago(days(2)),
        finishedAt: ago(days(2)),
        details: null,
      }, // outside the 24 h window
    ],
    usage: [
      { operation: 'note-audit', costCurrency: 'USD', costMicros: 250, createdAt: ago(minutes(5)) },
      { operation: 'note-audit', costCurrency: 'RUB', costMicros: 400, createdAt: ago(minutes(6)) },
      { operation: 'note-audit', costCurrency: 'USD', costMicros: null, createdAt: ago(minutes(7)) }, // unpriced: counted, not summed
      { operation: 'transcription', costCurrency: 'USD', costMicros: 999, createdAt: ago(minutes(8)) }, // another operation
      { operation: 'note-audit', costCurrency: 'USD', costMicros: 100, createdAt: ago(days(2)) }, // outside the window
    ],
  });
}

describe('AdminNotesService — a populated window', () => {
  it('answers the exact notes, audit, jobs and spend objects', async () => {
    const { prisma, service } = seeded();
    const response = await service.read(24);

    expect(response).toEqual({
      hours: 24,
      notes: { total: 3, byStatus: { draft: 0, transcribing: 0, indexing: 0, ready: 1, failed: 2 } },
      // cancelled stays in `runs` alone; the secretary run and the two-day-old one are not counted.
      audit: { runs: 6, succeeded: 2, failed: 2, running: 1, emptyRate: 0.5, p95DurationMs: 3_000 },
      jobs: { failed: 1, byStage: { transcribing: 1 } },
      spend: {
        calls: 3,
        costs: [
          { micros: 400, currency: 'RUB' },
          { micros: 250, currency: 'USD' },
        ],
      },
    });

    // The window is the query's, not the fixture's: every read names `since`.
    const noteWhere = (prisma.note as { groupBy: ReturnType<typeof vi.fn> }).groupBy.mock.calls[0]![0] as {
      where: { createdAt: { gte: Date } };
    };
    expect(noteWhere.where.createdAt.gte).toBeInstanceOf(Date);
    expect(noteWhere.where.createdAt.gte.getTime()).toBeLessThanOrEqual(ago(minutes(6)).getTime());
  });

  it('echoes an explicit window', async () => {
    const { service } = seeded();
    expect((await service.read(720)).hours).toBe(720);
    expect((await service.read(7)).hours).toBe(7);
  });
});

describe('AdminNotesService — an empty window', () => {
  it('answers null for both rates and [] for costs, never 0', async () => {
    const { service } = harness();
    const response = await service.read(24);
    expect(response).toEqual(EMPTY);
    expect(response.audit.emptyRate).toBeNull();
    expect(response.audit.p95DurationMs).toBeNull();
    expect(response.spend.costs).toEqual([]);
  });
});

describe('AdminNotesService — spend', () => {
  it('counts an unpriced call in `calls` and carries no cost for it', async () => {
    const { service } = harness({
      usage: [{ operation: 'note-audit', costCurrency: 'USD', costMicros: null, createdAt: ago(minutes(5)) }],
    });
    expect((await service.read(24)).spend).toEqual({ calls: 1, costs: [] });
  });
});

describe('AdminNotesService — one batch', () => {
  it('issues one $transaction of the five reads and keeps no Promise.all', async () => {
    const { prisma, service } = seeded();
    await service.read(24);

    const tx = prisma.$transaction as ReturnType<typeof vi.fn>;
    expect(tx).toHaveBeenCalledTimes(1);
    expect(tx.mock.calls[0]![0]).toHaveLength(5);

    // The five reads inside that one batch: two groups over notes, the runs, the failed jobs, the spend.
    const note = prisma.note as { groupBy: ReturnType<typeof vi.fn> };
    const jobs = prisma.noteJob as { count: ReturnType<typeof vi.fn> };
    const runs = prisma.agentRun as { findMany: ReturnType<typeof vi.fn> };
    const usage = prisma.aiUsage as { groupBy: ReturnType<typeof vi.fn> };
    expect([
      note.groupBy.mock.calls.length,
      runs.findMany.mock.calls.length,
      jobs.count.mock.calls.length,
      usage.groupBy.mock.calls.length,
    ]).toEqual([2, 1, 1, 1]);

    const source = readFileSync(join(import.meta.dirname, '..', 'src', 'admin', 'admin-notes.service.ts'), 'utf8');
    expect(source).not.toContain('Promise.all');
  });
});

describe('AdminNotesService — the env ceiling', () => {
  it('answers the notes routes’ bare 404 while NOTES_ENABLED is off, before it reads anything', async () => {
    const { prisma, service } = harness({}, { ceiling: false });

    const read = service.read(24);
    await expect(read).rejects.toBeInstanceOf(NotFoundException);
    const error = await read.catch((e: unknown) => e);

    // Nest's bare default: no reason, no feature name, nothing to confirm the route exists.
    expect((error as NotFoundException).getResponse()).toEqual({ message: 'Not Found', statusCode: 404 });
    // The gate is the first statement, not a post-filter over an answer that already ran.
    expect(prisma.$transaction as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
  });

  it("never reads the caller's own switch: an admin with notes off still gets the report while the ceiling is on", async () => {
    const { prisma, service } = harness();

    // The fake's `noteSettings.findUnique` throws, so this resolving at all is the proof the
    // aggregate does not ask whether the caller has notes switched on (#1517).
    await expect(service.read(24)).resolves.toMatchObject({ hours: 24 });
    const settings = prisma.noteSettings as { findUnique: ReturnType<typeof vi.fn> };
    expect(settings.findUnique).not.toHaveBeenCalled();
  });
});

describe('AdminNotesController', () => {
  it('defaults hours to 24 and passes a supplied window through', async () => {
    const read = vi.fn(async (hours: number) => ({ ...EMPTY, hours }));
    const controller = new AdminNotesController({ read } as never);

    expect((await controller.read({})).hours).toBe(24);
    expect(read).toHaveBeenLastCalledWith(24);

    expect((await controller.read({ hours: 720 })).hours).toBe(720);
    expect(read).toHaveBeenLastCalledWith(720);
  });

  it('is platform-admin only: a member gets 403, a platform admin passes', async () => {
    const guard = new AclGuard(new Reflector(), {} as never, {} as never, {} as never);
    const ctx = (principal: Principal) =>
      ({
        getHandler: () => AdminNotesController.prototype.read,
        getClass: () => AdminNotesController,
        switchToHttp: () => ({ getRequest: () => ({ principal, method: 'GET', params: {}, query: {}, body: {} }) }),
      }) as never;

    const member = { mode: 'session', userId: 'u-2', isAdmin: false } as unknown as Principal;
    await expect(guard.canActivate(ctx(member))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(guard.canActivate(ctx(ADMIN))).resolves.toBe(true);
  });
});

describe('AdminNotesResponse — no note content at any depth', () => {
  it('carries only the recorded aggregate paths, none of them naming a note', async () => {
    const { service } = seeded();
    const response = await service.read(24);

    const found: string[] = [];
    const walk = (value: unknown, prefix: string): void => {
      if (Array.isArray(value)) {
        for (const item of value) walk(item, `${prefix}[]`);
        return;
      }
      if (value && typeof value === 'object') {
        if (prefix) found.push(prefix);
        for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
          walk(child, prefix ? `${prefix}.${key}` : key);
        }
        return;
      }
      found.push(prefix);
    };
    walk(response, '');
    const paths = [...new Set(found)];

    expect(paths.sort()).toEqual(
      [
        'audit',
        'audit.emptyRate',
        'audit.failed',
        'audit.p95DurationMs',
        'audit.runs',
        'audit.running',
        'audit.succeeded',
        'hours',
        'jobs',
        'jobs.byStage',
        'jobs.byStage.transcribing',
        'jobs.failed',
        'notes',
        'notes.byStatus',
        'notes.byStatus.draft',
        'notes.byStatus.failed',
        'notes.byStatus.indexing',
        'notes.byStatus.ready',
        'notes.byStatus.transcribing',
        'notes.total',
        'spend',
        'spend.calls',
        'spend.costs[]',
        'spend.costs[].currency',
        'spend.costs[].micros',
      ].sort(),
    );

    const leaf = (path: string) => path.replace(/\[\]/g, '').split('.').at(-1)!.toLowerCase();
    expect(paths.filter((path) => ['id', 'title', 'transcript', 'quote', 'ownerid', 'noteid'].includes(leaf(path)))).toEqual([]);
  });
});
