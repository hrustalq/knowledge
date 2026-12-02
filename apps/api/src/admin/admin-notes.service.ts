import { Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AdminNotesResponse, CostAmount, CostCurrency, NoteStatus } from '@knowledge/contracts';
import { NOTE_STATUSES } from '@knowledge/contracts';
import type { Env } from '../config/env.js';
import { readAuditDetails } from '../notes/note-audit.persist.js';
import { NOTE_AUDITOR_AGENT_KEY } from '../notes/note-quota.js';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * Nearest-rank p95 over whole-ms durations: the `ceil(0.95 · n)`-th smallest,
 * not an interpolated percentile — a handful of runs must not invent a number
 * between two real ones. `null` for an empty list, never `0`.
 */
function p95Of(durations: readonly number[]): number | null {
  if (durations.length === 0) return null;
  const sorted = [...durations].sort((a, b) => a - b);
  return Math.round(sorted[Math.ceil(0.95 * sorted.length) - 1]!);
}

/**
 * The admin console's notes view (#1506, docs/features/88 § Operations): how
 * the feature is behaving over one window, read from the tables the feature
 * already writes.
 *
 * **Aggregates only, by construction.** No query selects a note's id, title,
 * transcript or quote, so § *The rule*'s "no admin bypass" cannot be broken by
 * a field someone adds here later without changing the query too. Each block
 * counts one thing and answers one question; the failure windows sit on the
 * failure stamp (`note_jobs.completedAt`, `notes.updatedAt`), because a note
 * created days ago that failed an hour ago is the failure an operator is
 * looking for.
 *
 * The five reads go as one `$transaction` batch, never as concurrent promises:
 * the report is one unit of work, and a read that fails must fail the report
 * instead of leaving four promises running behind it.
 *
 * Gated by the env ceiling alone (#1517, docs/features/88 § The admin read):
 * with `NOTES_ENABLED` off it answers the same bare 404 every notes route
 * gives. The caller's own `note_settings` row is deliberately never read — the
 * report is an aggregate over other people's notes, so an admin with notes
 * switched off still sees the feature's health while the ceiling is on, and
 * `NoteSettingsService.availableFor` is the wrong predicate here.
 */
@Injectable()
export class AdminNotesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async read(hours: number): Promise<AdminNotesResponse> {
    // Read on execution, like every permission here; the answer names nothing.
    if (!this.config.get('NOTES_ENABLED', { infer: true })) throw new NotFoundException();
    const since = new Date(Date.now() - hours * 3_600_000);
    const [notesByStatus, runs, failedJobs, failedByStage, spendByCurrency] = await this.prisma.$transaction([
      this.prisma.note.groupBy({
        by: ['status'],
        where: { createdAt: { gte: since } },
        _count: { _all: true },
      }),
      this.prisma.agentRun.findMany({
        where: { agentKey: NOTE_AUDITOR_AGENT_KEY, createdAt: { gte: since } },
        select: { status: true, startedAt: true, finishedAt: true, details: true },
      }),
      this.prisma.noteJob.count({ where: { status: 'failed', completedAt: { gte: since } } }),
      this.prisma.note.groupBy({
        by: ['stage'],
        where: { status: 'failed', updatedAt: { gte: since }, stage: { not: null } },
        _count: { _all: true },
      }),
      this.prisma.aiUsage.groupBy({
        by: ['costCurrency'],
        where: { operation: 'note-audit', createdAt: { gte: since } },
        _count: { _all: true },
        _sum: { costMicros: true },
      }),
    ]);

    // Zero-filled over the closed catalogue: a reader should not have to know
    // which statuses exist to read the object. A row outside it (a hand-edited
    // database) still counts in `total`, and the object keeps the wire's shape.
    const byStatus = Object.fromEntries(NOTE_STATUSES.map((status) => [status, 0])) as Record<NoteStatus, number>;
    let total = 0;
    for (const row of notesByStatus) {
      total += row._count._all;
      if ((NOTE_STATUSES as readonly string[]).includes(row.status)) byStatus[row.status as NoteStatus] = row._count._all;
    }

    const succeededRuns = runs.filter((run) => run.status === 'succeeded');
    // A `null` reading is a pass that read nothing (3.3 writes no `details`);
    // it counts as empty, because "nothing reported" is what it answered.
    const emptyRuns = succeededRuns.filter((run) => {
      const reading = readAuditDetails(run.details);
      return reading === null || reading.findings.length === 0;
    }).length;
    const durations = succeededRuns.flatMap((run) =>
      run.startedAt && run.finishedAt ? [run.finishedAt.getTime() - run.startedAt.getTime()] : [],
    );

    const spendCalls = spendByCurrency.reduce((sum, row) => sum + row._count._all, 0);
    // Mirrors `AiUsageService`: an unpriced call is counted in `calls` and adds
    // nothing to a currency total, so a window with no priced call answers `[]`.
    const costs = spendByCurrency
      .flatMap((row): CostAmount[] =>
        row._sum.costMicros === null ? [] : [{ micros: row._sum.costMicros, currency: row.costCurrency as CostCurrency }],
      )
      .sort((a, b) => a.currency.localeCompare(b.currency));

    return {
      hours,
      notes: { total, byStatus },
      audit: {
        runs: runs.length,
        succeeded: succeededRuns.length,
        failed: runs.filter((run) => run.status === 'failed').length,
        // `cancelled` is not one of the four counters: it stays in `runs` alone.
        running: runs.filter((run) => run.status === 'running').length,
        emptyRate: succeededRuns.length === 0 ? null : emptyRuns / succeededRuns.length,
        p95DurationMs: p95Of(durations),
      },
      jobs: {
        failed: failedJobs,
        byStage: Object.fromEntries(failedByStage.map((row) => [row.stage!, row._count._all])),
      },
      spend: { calls: spendCalls, costs },
    };
  }
}
