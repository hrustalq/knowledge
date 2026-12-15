import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { ConnectorScope, ConnectorScopeRun } from '@prisma/client';
import type {
  ConnectorScopeRunError,
  ConnectorScopeRunStatus,
  ConnectorScopeRunSummary,
  ListConnectorScopeRunsResponse,
} from '@knowledge/contracts';
import { withSubjectLock } from '../common/subject-lock.js';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ConnectorProducer } from './connector.producer.js';

/** One run per scope: a queued or running row is returned instead of a second insert. */
const IN_FLIGHT: ConnectorScopeRunStatus[] = ['queued', 'running'];
const DEFAULT_LIMIT = 30;

/**
 * Starting and reading a scope's reconcile runs (#1663, session 2.2).
 *
 * `start` is the one-in-flight rule: the check and the insert run under the
 * scope's advisory lock, so a double click or two API processes yield one run,
 * and the second caller gets the row already in flight. The insert and the
 * scope's lease (`locked_at`) are one transaction — a run the sweeper can see
 * always has its lease — while the enqueue happens after it: a worker must
 * never race to a row that is not committed. A repeated enqueue of the same
 * jobId is a no-op, which is what heals a queued run whose job was lost.
 *
 * Controller-free and worker-loadable: this is in `ConnectorsCoreModule`, not
 * beside the API-only `ConnectorScopesService`, because the sweeper starts due
 * runs from the worker process.
 */
@Injectable()
export class ConnectorScopeRunsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly producer: ConnectorProducer,
  ) {}

  /**
   * Queue a reconcile of `id` and answer the run to watch. A disabled scope is
   * refused (400) before any row is written; a queued/running run is returned
   * as it is, and re-enqueued under its own id.
   */
  async start(id: string): Promise<ConnectorScopeRunSummary> {
    const scope = await this.require(id);
    if (!scope.enabled) throw new BadRequestException(t('error.connectorScope.disabled'));

    const run = await withSubjectLock(this.prisma, `connector-scope:${id}`, async () => {
      const inFlight = await this.prisma.connectorScopeRun.findFirst({
        where: { scopeId: id, status: { in: IN_FLIGHT } },
        orderBy: { createdAt: 'desc' },
      });
      if (inFlight) return inFlight;

      const created = await this.prisma.connectorScopeRun.create({
        data: { scopeId: id, workspaceId: scope.workspaceId, status: 'queued' },
      });
      // The lease is written with the row, never after it: a run the sweeper
      // finds is a run whose scope says it is being reconciled.
      await this.prisma.connectorScope.update({ where: { id }, data: { lockedAt: new Date() } });
      return created;
    });

    await this.producer.enqueueScope(run.id);
    return toRunSummary(run);
  }

  /**
   * The scope's runs, newest first, a page at a time — the same keyset shape as
   * `ConnectorsService.listRuns`: the cursor is the last row's id, so a run
   * started while someone scrolls lands at the head instead of shifting every
   * later page by one.
   */
  async list(id: string, opts: { limit?: number; cursor?: string } = {}): Promise<ListConnectorScopeRunsResponse> {
    const scope = await this.require(id);
    const limit = opts.limit ?? DEFAULT_LIMIT;
    const query = {
      where: { scopeId: id },
      orderBy: [{ createdAt: 'desc' as const }, { id: 'desc' as const }],
      take: limit + 1,
    };
    // A keyset page names the last row it read; the first page names none.
    const pageQuery = opts.cursor ? { ...query, cursor: { id: opts.cursor }, skip: 1 } : query;
    const rows = await this.prisma.connectorScopeRun.findMany(pageQuery);
    const page = rows.slice(0, limit);
    return {
      workspaceId: scope.workspaceId,
      scopeId: id,
      runs: page.map(toRunSummary),
      nextCursor: rows.length > limit ? page[page.length - 1]!.id : null,
    };
  }

  /** 404 for an id that names no scope — the same answer every `/v1/scopes/:id` route gives. */
  private async require(id: string): Promise<ConnectorScope> {
    const row = await this.prisma.connectorScope.findUnique({ where: { id } });
    if (!row) throw new NotFoundException(t('error.connectorScope.notFound', { id }));
    return row;
  }
}

/**
 * A run row as the wire reads it. `errors` is a Json column: an array is the
 * per-repository list, anything else (SQL NULL, a legacy object) reads as
 * "none" rather than reaching the client as an untyped blob.
 */
export function toRunSummary(row: ConnectorScopeRun): ConnectorScopeRunSummary {
  return {
    id: row.id,
    scopeId: row.scopeId,
    workspaceId: row.workspaceId,
    status: row.status as ConnectorScopeRunStatus,
    added: row.added,
    resumed: row.resumed,
    paused: row.paused,
    unchanged: row.unchanged,
    errors: Array.isArray(row.errors) ? (row.errors as unknown as ConnectorScopeRunError[]) : null,
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}
