import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, type Connector, type ConnectorLink, type ConnectorRun, type ConnectorRunItem } from '@prisma/client';
import { isApiSpecKind, type ConnectorRunPhase } from '@knowledge/contracts';
import { errorText } from '@knowledge/utils/error-text';
import type { Env } from '../config/env.js';
import { DocumentsService } from '../documents/documents.service.js';
import { EventsPublisher } from '../events/events.publisher.js';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CodeImportsService } from './code-imports.service.js';
import { resolveConnectorPipeline } from './pipeline.js';
import { addToRun, ConnectorsService, MAX_WARNINGS, NO_COUNTS, type RunCounts } from './connectors.service.js';
import { ConnectorDiscoveryService } from './connector-discovery.service.js';
import { sha256 } from './connector-markdown.js';
import { ComponentsService } from '../components/components.service.js';
import { ConnectorStagingService } from './connector-staging.service.js';
import { WebSourcesService } from './web-sources.service.js';
import type { ConnectorTask } from './connector.producer.js';
import type { ConnectorAdapter, ConnectorContext } from './adapters/connector.types.js';

/** Stage writes are throttled the way ImportProcessor throttles its own. */
const STAGE_THROTTLE_MS = 400;

export interface RunWarning {
  externalId: string | null;
  title: string | null;
  message: string;
}

/** What the processor does next: ask for another slice, or stop. */
export interface RunStep {
  done: boolean;
}

/**
 * The sync engine (docs/features/19, reshaped by 26).
 *
 * Everything here is driven by one idea: `connector_links` records the content
 * hash and external version the two sides last agreed on, so both directions
 * can ask "did anything actually change?" before writing. That is what makes a
 * re-sync idempotent, and it is what breaks the pull -> push -> webhook -> pull
 * echo loop, because a pull leaves the link agreeing with what it just wrote.
 *
 * Feature 26 turned the pull inside out. It used to drain the whole scope into
 * an array and write pages as it went; now discovery, staging and applying are
 * separate budgeted phases over `connector_run_items` rows, so the work can be
 * watched, paused, reviewed and undone. Push is untouched — there is nothing to
 * stage on the way out.
 */
@Injectable()
export class ConnectorSyncService {
  private readonly logger = new Logger(ConnectorSyncService.name);
  private readonly maxItems: number;
  private readonly batchSize: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly connectors: ConnectorsService,
    private readonly discovery: ConnectorDiscoveryService,
    private readonly staging: ConnectorStagingService,
    // Push still reads page content directly; the pull path goes through the
    // staging service instead.
    private readonly documents: DocumentsService,
    private readonly events: EventsPublisher,
    private readonly codeImports: CodeImportsService,
    private readonly components: ComponentsService,
    private readonly webSources: WebSourcesService,
  ) {
    this.maxItems = this.config.get('CONNECTOR_SYNC_MAX_ITEMS', { infer: true });
    this.batchSize = this.config.get('CONNECTOR_SYNC_BATCH', { infer: true });
  }

  /** Links for this connector, keyed the way the staging loop looks them up. */
  private async linksByExternalId(connectorId: string): Promise<Map<string, ConnectorLink>> {
    const links = await this.prisma.connectorLink.findMany({ where: { connectorId } });
    return new Map(links.map((l) => [l.externalId, l]));
  }

  /**
   * One slice of a run's work, then return (docs/features/26).
   *
   * `RunStep.continue` means "there is more, enqueue me again" — the processor
   * re-enqueues rather than looping here, so a large space cannot die on
   * `CONNECTOR_SYNC_TIMEOUT_MS` and a pause is noticed within one batch instead
   * of at the end of a thousand pages.
   */
  async run(row: Connector, runRow: ConnectorRun, signal?: AbortSignal): Promise<RunStep> {
    const warnings: RunWarning[] = [];
    const totals: RunCounts = { ...NO_COUNTS };

    let lastStageWrite = 0;
    const onStage = async (stage: string, progress?: number | null): Promise<void> => {
      const now = Date.now();
      if (now - lastStageWrite < STAGE_THROTTLE_MS) return;
      lastStageWrite = now;
      await this.prisma.connectorRun
        .update({ where: { id: runRow.id }, data: { stage, progress: progress ?? null } })
        .catch(() => undefined);
    };

    const adapter = this.connectors.adapterFor(row);
    const ctx = await this.connectors.contextFor(row, onStage, signal);
    // Discovery's run-level warnings (#338): what an adapter will not import,
    // said once even when a resumed walk asks the same folder twice.
    const said = new Set(readWarnings(runRow).filter((w) => w.externalId === null).map((w) => w.message));
    ctx.warn = (message) => {
      if (said.has(message)) return;
      said.add(message);
      pushWarning(warnings, null, null, message);
    };

    // Push has nothing to stage or review; it keeps the pre-feature shape whole.
    if (runRow.direction === 'push') {
      const scope = Array.isArray(runRow.scope) ? (runRow.scope as unknown as string[]) : null;
      await onStage(t('connector.stage.connecting'), null);
      await this.push(row, adapter, ctx, scope, totals, warnings);
      await this.finish(row, runRow, totals, warnings);
      return { done: true };
    }

    return this.pullStep(row, runRow, adapter, ctx, onStage, totals, warnings);
  }

  /**
   * Discover → stage → (park for review) → apply, one budgeted slice at a time.
   *
   * The phases are checked in order on every call rather than held in a local
   * variable, because the run row is the only thing that survives between
   * slices — the same reason the item tree is rows and not a snapshot.
   */
  private async pullStep(
    row: Connector,
    runRow: ConnectorRun,
    adapter: ConnectorAdapter,
    ctx: ConnectorContext,
    onStage: (stage: string, progress?: number | null) => Promise<void>,
    totals: RunCounts,
    warnings: RunWarning[],
  ): Promise<RunStep> {
    const budget = this.batchSize;

    // --- discovery ---
    if (runRow.phase === null || runRow.phase === 'discovering') {
      await this.setPhase(runRow.id, 'discovering');
      await onStage(t('connector.stage.listing'), null);

      const outcome = await this.discovery.step(row, runRow, adapter, ctx, budget);
      if (outcome.truncated) {
        pushWarning(warnings, null, null, t('connector.stoppedAtMax', { max: this.discovery.max(ctx) }));
      }
      if (outcome.removed) {
        pushWarning(warnings, null, null, t('connector.warning.removedFound', { count: outcome.removed }));
      }
      if (!outcome.done) {
        await this.checkpoint(runRow.id, totals, warnings);
        return { done: false };
      }

      // A crawled tree hangs by URL path, not by the page that happened to link first (#674).
      if (!outcome.incremental) await this.discovery.nest(runRow, adapter, ctx);
      const orphans = outcome.incremental ? 0 : await this.discovery.repairOrphans(runRow, adapter, ctx);
      if (orphans > 0) pushWarning(warnings, null, null, t('connector.warning.orphansFound', { count: orphans }));

      if (adapter.codeImports) await this.indexCode(row, adapter, ctx, warnings);

      await this.setPhase(runRow.id, 'fetching');
      await this.checkpoint(runRow.id, totals, warnings);
      return { done: false };
    }

    // --- staging ---
    if (runRow.phase === 'fetching') {
      // `step` mode releases exactly one page at a time, which is what makes a
      // misbehaving space debuggable without pulling all of it.
      const take = runRow.mode === 'step' ? 1 : budget;
      const pending = await this.prisma.connectorRunItem.findMany({
        where: { runId: runRow.id, status: 'discovered' },
        orderBy: [{ depth: 'asc' }, { position: 'asc' }],
        take,
      });

      if (pending.length > 0) {
        await this.stageBatch(row, runRow, adapter, ctx, onStage, pending, totals, warnings);
        await this.checkpoint(runRow.id, totals, warnings);
        // A stepping run hands control back after each page.
        if (runRow.mode === 'step') return this.parkForReview(row, runRow, totals, warnings);
        return { done: false };
      }

      // Everything fetched. An unattended run applies; anything else waits —
      // and so does a crawl whose change is too large to land unasked (#674).
      // It becomes a reviewed run, so its staged pages are decided one by one like any other's.
      const confirm = runRow.mode === 'auto' && row.kind === 'web' ? await this.webSources.confirmation(row, runRow) : null;
      if (confirm) {
        pushWarning(warnings, null, null, confirm);
        await this.prisma.connectorRun.update({ where: { id: runRow.id }, data: { mode: 'review' } });
        return this.parkForReview(row, runRow, totals, warnings);
      }
      if (runRow.mode === 'auto') {
        await this.prisma.connectorRunItem.updateMany({
          where: { runId: runRow.id, status: 'staged' },
          data: { status: 'approved' },
        });
        await this.setPhase(runRow.id, 'applying');
        await this.checkpoint(runRow.id, totals, warnings);
        return { done: false };
      }
      return this.parkForReview(row, runRow, totals, warnings);
    }

    // --- applying ---
    if (runRow.phase === 'applying') {
      const approved = await this.prisma.connectorRunItem.findMany({
        where: { runId: runRow.id, status: 'approved' },
        // Parents first: a child needs its parent's document id to nest under.
        orderBy: [{ depth: 'asc' }, { position: 'asc' }],
        take: budget,
      });

      if (approved.length > 0) {
        await this.applyBatch(row, runRow, ctx, onStage, approved, totals, warnings);
        await this.checkpoint(runRow.id, totals, warnings);
        return { done: false };
      }

      // Nothing approved is left. A reviewed run may still hold staged items a
      // person has not decided on, so it goes back to waiting rather than ending.
      const staged = await this.prisma.connectorRunItem.count({
        where: { runId: runRow.id, status: 'staged' },
      });
      if (staged > 0 && runRow.mode !== 'auto') return this.parkForReview(row, runRow, totals, warnings);

      // Again after applying: a first pull only now has the module pages a
      // usage site falls back to (#236).
      if (adapter.codeImports) await this.rebuildCodeEdges(row, warnings, ctx);
      await this.finish(row, runRow, totals, warnings);
      return { done: true };
    }

    // 'awaiting-review' / 'reverting' are not the worker's to advance.
    return { done: true };
  }

  // --- the two units of work ---

  /**
   * Fetch a batch of discovered items and decide what each would do.
   *
   * Shared by the `fetching` phase and by a scoped `fill` task, so filling a
   * chosen branch is the same code as filling the whole tree — the feature's own
   * rule that a reviewed import must not become a second implementation.
   */
  private async stageBatch(
    row: Connector,
    runRow: ConnectorRun,
    adapter: ConnectorAdapter,
    ctx: ConnectorContext,
    onStage: (stage: string, progress?: number | null) => Promise<void>,
    items: ConnectorRunItem[],
    totals: RunCounts,
    warnings: RunWarning[],
  ): Promise<void> {
    const links = await this.linksByExternalId(row.id);
    const total = Math.max(runRow.discovered, 1);

    for (const item of items) {
      // The per-item claim is the mutex: a scoped fill racing the walk (or
      // another fill) loses the row rather than fetching it twice.
      const claimed = await this.prisma.connectorRunItem.updateMany({
        where: { id: item.id, status: 'discovered' },
        data: { status: 'fetching' },
      });
      if (claimed.count !== 1) continue;

      const done = await this.prisma.connectorRunItem.count({
        where: { runId: runRow.id, status: { notIn: ['discovered', 'fetching'] } },
      });
      await onStage(t('connector.stage.fetching', { title: item.title }), done / total);

      try {
        const outcome = await this.staging.stage(row, runRow, adapter, ctx, item, links.get(item.externalId) ?? null);
        if (outcome.unchanged) totals.skipped += 1;
      } catch (err) {
        totals.failed += 1;
        pushWarning(warnings, item.externalId, item.title, (err as Error).message.slice(0, 500));
        await this.failItem(item.id, (err as Error).message);
        ctx.debug('item: failed', { id: item.externalId, error: (err as Error).message });
      }
    }
  }

  /** Write a batch of approved items. Shared by the `applying` phase and a scoped `apply` task. */
  private async applyBatch(
    row: Connector,
    runRow: ConnectorRun,
    ctx: ConnectorContext,
    onStage: (stage: string, progress?: number | null) => Promise<void>,
    items: ConnectorRunItem[],
    totals: RunCounts,
    warnings: RunWarning[],
  ): Promise<void> {
    for (const item of items) {
      const claimed = await this.prisma.connectorRunItem.updateMany({
        where: { id: item.id, status: 'approved' },
        data: { status: 'applying' },
      });
      if (claimed.count !== 1) continue;

      await onStage(t('connector.stage.writing', { title: item.title }), null);
      try {
        await this.staging.apply(row, runRow, item);
        if (item.action === 'create') totals.created += 1;
        else if (item.action === 'conflict') totals.conflicts += 1;
        else if (item.action === 'update') totals.updated += 1;
        if (item.action !== 'unchanged') totals.applied += 1;
      } catch (err) {
        totals.failed += 1;
        pushWarning(warnings, item.externalId, item.title, (err as Error).message.slice(0, 500));
        await this.failItem(item.id, (err as Error).message);
        ctx.debug('item: apply failed', { id: item.externalId, error: (err as Error).message });
      }
    }
  }

  /**
   * One scoped pass over a run, asked for by a person (docs/features/26).
   *
   * `fill` reads the named items; `apply` writes whatever is already approved.
   * Deliberately writes no `status`, no `phase` and no `cursor`, and calls
   * neither `finish()` nor `parkForReview()` — a paused run must come out of
   * this still paused, with its discovery frontier exactly where it was. That is
   * the whole point: the walk is stopped, but the pages it already found are
   * not held hostage to it.
   *
   * Returns the task still to do when the time budget runs out, so the processor
   * can re-enqueue the remainder, or `null` when there is nothing left.
   */
  async runTask(
    row: Connector,
    runRow: ConnectorRun,
    task: ConnectorTask,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<ConnectorTask | null> {
    const warnings: RunWarning[] = [];
    const totals: RunCounts = { ...NO_COUNTS };

    let lastStageWrite = 0;
    const onStage = async (stage: string, progress?: number | null): Promise<void> => {
      const now = Date.now();
      if (now - lastStageWrite < STAGE_THROTTLE_MS) return;
      lastStageWrite = now;
      await this.prisma.connectorRun
        .update({ where: { id: runRow.id }, data: { stage, progress: progress ?? null } })
        .catch(() => undefined);
    };

    const adapter = this.connectors.adapterFor(row);
    const ctx = await this.connectors.contextFor(row, onStage, signal);

    try {
      return task.kind === 'fill'
        ? await this.fillTask(row, runRow, adapter, ctx, onStage, task.itemIds, totals, warnings, deadline)
        : await this.applyTask(row, runRow, ctx, onStage, totals, warnings, deadline);
    } finally {
      await this.checkpoint(runRow.id, totals, warnings);
      // The stage line described this pass, not the run. Leaving it behind would
      // have a paused run permanently claiming to be fetching something.
      await this.prisma.connectorRun
        .update({ where: { id: runRow.id }, data: { stage: null, progress: null } })
        .catch(() => undefined);
    }
  }

  private async fillTask(
    row: Connector,
    runRow: ConnectorRun,
    adapter: ConnectorAdapter,
    ctx: ConnectorContext,
    onStage: (stage: string, progress?: number | null) => Promise<void>,
    itemIds: string[],
    totals: RunCounts,
    warnings: RunWarning[],
    deadline: number,
  ): Promise<ConnectorTask | null> {
    let rest = itemIds;
    while (rest.length > 0) {
      const slice = rest.slice(0, this.batchSize);
      rest = rest.slice(this.batchSize);

      // Re-read rather than trusting the ids: a row the walk reached first is no
      // longer `discovered`, and `stageBatch`'s claim would skip it anyway.
      const items = await this.prisma.connectorRunItem.findMany({
        where: { id: { in: slice }, runId: runRow.id, status: 'discovered' },
        orderBy: [{ depth: 'asc' }, { position: 'asc' }],
      });
      if (items.length > 0) {
        await this.stageBatch(row, runRow, adapter, ctx, onStage, items, totals, warnings);
        await this.checkpoint(runRow.id, totals, warnings);
      }

      if (rest.length > 0 && Date.now() > deadline) return { kind: 'fill', itemIds: rest };
    }
    return null;
  }

  private async applyTask(
    row: Connector,
    runRow: ConnectorRun,
    ctx: ConnectorContext,
    onStage: (stage: string, progress?: number | null) => Promise<void>,
    totals: RunCounts,
    warnings: RunWarning[],
    deadline: number,
  ): Promise<ConnectorTask | null> {
    for (;;) {
      const approved = await this.prisma.connectorRunItem.findMany({
        where: { runId: runRow.id, status: 'approved' },
        // Parents first: a child needs its parent's document id to nest under.
        orderBy: [{ depth: 'asc' }, { position: 'asc' }],
        take: this.batchSize,
      });
      if (approved.length === 0) return null;

      await this.applyBatch(row, runRow, ctx, onStage, approved, totals, warnings);
      await this.checkpoint(runRow.id, totals, warnings);

      if (Date.now() > deadline) return { kind: 'apply' };
    }
  }

  /** Hand the run to a person and stop asking for slices. */
  private async parkForReview(
    row: Connector,
    runRow: ConnectorRun,
    totals: RunCounts,
    warnings: RunWarning[],
  ): Promise<RunStep> {
    await this.checkpoint(runRow.id, totals, warnings);
    // Guarded (#810): a PAUSE or CANCEL that landed during the slice stands.
    const { count } = await this.prisma.connectorRun.updateMany({
      where: { id: runRow.id, status: 'running' },
      data: { status: 'awaiting-review', phase: 'awaiting-review', stage: null },
    });
    if (count === 0) return { done: true };
    await this.events.publish({
      workspaceId: row.workspaceId,
      type: 'connector.run.awaiting-review',
      subjectId: runRow.id,
      title: row.name,
      projectId: row.projectId,
    });
    return { done: true };
  }

  /**
   * Write what is known so far.
   *
   * Counters used to be written once at the very end, which meant a run that hit
   * the timeout lost every count and every warning it had gathered — the run
   * that most needed to explain itself was the one that said nothing.
   */
  // `totals` and `warnings` hold only what this writer gathered since its last
  // write (#810): each write adds them to the row and empties them.
  private async checkpoint(runId: string, totals: RunCounts, warnings: RunWarning[]): Promise<void> {
    await addToRun(this.prisma, runId, totals, warnings);
    Object.assign(totals, NO_COUNTS);
    warnings.length = 0;
  }

  private async recordIndexIssue(id: string, codeIndexIssue: 'disabled' | 'failed') {
    try {
      await this.prisma.connector.updateMany({ where: { id }, data: { codeIndexIssue } });
    } catch (err) {
      this.logger.warn(`Could not record index status for ${id}: ${errorText(err)}`);
    }
  }

  /**
   * The code-usage index (#236) follows the head discovery just read — on
   * every pull, reviewed or not, because it describes the code, not the pages.
   * A failure warns and leaves the previous head's index in place; it never
   * fails the run, whose pages are a separate matter.
   */
  private async indexCode(
    row: Connector,
    adapter: ConnectorAdapter,
    ctx: ConnectorContext,
    warnings: RunWarning[],
  ): Promise<void> {
    // A pipeline that does not assert imports leaves the previous index alone:
    // the adapter answers an empty index, and replacing the stored facts with
    // it would erase what an earlier pull read for a binding that simply
    // stopped running the parser (#1696). The **effective** pipeline decides
    // (#1735): a `.knowledge/pipeline.yml` that disables `knowledge.imports`
    // must leave the stored index alone just as a stored selection without it
    // does.
    const parserIds = adapter.effectiveParserIds
      ? await adapter.effectiveParserIds(ctx)
      : resolveConnectorPipeline(row).parsers.map((parser) => parser.id);
    if (!parserIds.includes('knowledge.imports')) {
      await this.recordIndexIssue(row.id, 'disabled');
      return;
    }
    try {
      const index = await adapter.codeImports!(ctx);
      const rows = await this.codeImports.replace(row, index);
      ctx.debug('code imports stored', { rows, headSha: index.headSha });
    } catch (err) {
      const message = errorText(err);
      await this.recordIndexIssue(row.id, 'failed');
      this.logger.warn(`code index for connector ${row.id} failed: ${message}`);
      pushWarning(warnings, null, null, t('connector.warning.codebase.indexFailed', { error: message }));
      return;
    }
    // A reviewed run may park before it applies; its declarations still see
    // the new head now rather than whenever the review ends.
    await this.rebuildCodeEdges(row, warnings, ctx);
  }

  /**
   * Re-resolve the pulled connector's declarations and rebuild that connector's
   * `code` edges (#236, #1703).
   *
   * Scoped to the connector: it is the binding whose head moved, and the other
   * bindings in the workspace rebuild on their own pulls. The other direction
   * is handled by ingestion — a declaration that moves between connectors
   * returns both ids there, so neither side keeps a stale edge.
   *
   * The run's `ctx` is threaded through (#1721, D2) so a plugin builder reads
   * the archive the pull already downloaded, instead of downloading again.
   */
  private async rebuildCodeEdges(row: Connector, warnings: RunWarning[], ctx: ConnectorContext): Promise<void> {
    try {
      const { warnings: builderWarnings } = await this.components.rebuildConnector(row.id, { ctx });
      // A selected builder this image cannot run, or one whose edges were
      // refused, rides the run: the alternative is a graph that is quietly
      // missing a binding's edges.
      for (const warning of builderWarnings) {
        pushWarning(
          warnings,
          null,
          null,
          t('connector.warning.codebase.builderFailed', { builder: warning.builder, error: warning.error }),
        );
      }
    } catch (err) {
      const message = errorText(err);
      this.logger.warn(`code edges for workspace ${row.workspaceId} failed: ${message}`);
      pushWarning(warnings, null, null, t('connector.warning.codebase.edgesFailed', { error: message }));
    }
  }

  private async setPhase(runId: string, phase: ConnectorRunPhase): Promise<void> {
    await this.prisma.connectorRun.update({ where: { id: runId }, data: { phase } });
  }

  private async failItem(itemId: string, message: string): Promise<void> {
    await this.prisma.connectorRunItem
      .update({ where: { id: itemId }, data: { status: 'failed', error: message.slice(0, 1000) } })
      .catch(() => undefined);
  }

  /** Terminal bookkeeping, shared by the pull and push paths. */
  async finish(row: Connector, runRow: ConnectorRun, totals: RunCounts, warnings: RunWarning[]): Promise<void> {
    await this.checkpoint(runRow.id, totals, warnings);
    // The row's count, not this slice's: earlier slices and tasks failed items too.
    // ponytail: a task failing an item between this read and the write below leaves `succeeded`; a CASE in SQL if that shows up.
    const { failed } = await this.prisma.connectorRun.findUniqueOrThrow({ where: { id: runRow.id }, select: { failed: true } });
    // Guarded (#810): a PAUSE or CANCEL that landed during the slice stands.
    const { count } = await this.prisma.connectorRun.updateMany({
      where: { id: runRow.id, status: 'running' },
      data: {
        status: failed > 0 ? 'partial' : 'succeeded',
        phase: null,
        stage: null,
        progress: 1,
        cursor: Prisma.DbNull,
        completedAt: new Date(),
      },
    });
    if (count === 0) return;
    await this.prisma.connector.update({
      where: { id: row.id },
      data: {
        lastRunId: runRow.id,
        lastSyncedAt: new Date(),
        // The change feed's bookmark moves only now (#338): a run that failed
        // or was cancelled leaves it, so the next one re-reads those changes.
        ...(runRow.changeCursor ? { changeCursor: runRow.changeCursor } : {}),
      },
    });
    await this.events.publish({
      workspaceId: row.workspaceId,
      type: failed > 0 ? 'connector.run.failed' : 'connector.run.succeeded',
      subjectId: row.id,
      title: row.name,
      projectId: row.projectId,
    });
    // A web source's transient failures are retried by a later run, and a crawl counts its dropped pages (#674).
    if (row.kind === 'web') await this.webSources.afterRun(row, runRow);
  }

  private async push(
    row: Connector,
    adapter: ConnectorAdapter,
    ctx: ConnectorContext,
    scope: string[] | null,
    totals: RunCounts,
    warnings: Array<{ externalId: string | null; title: string | null; message: string }>,
  ): Promise<void> {
    if (!adapter.push) {
      warnings.push({ externalId: null, title: null, message: t('connector.warning.pushUnsupported', { kind: row.kind }) });
      return;
    }

    const links = await this.prisma.connectorLink.findMany({
      where: {
        connectorId: row.id,
        ...(scope?.length ? { OR: [{ externalId: { in: scope } }, { documentId: { in: scope } }] } : {}),
      },
      take: this.maxItems,
    });

    let done = 0;
    for (const link of links) {
      done += 1;
      const progress = links.length ? done / links.length : null;
      try {
        const document = await this.prisma.document.findUnique({ where: { id: link.documentId } });
        if (!document) {
          await this.prisma.connectorLink.delete({ where: { id: link.id } });
          warnings.push({
            externalId: link.externalId,
            title: link.externalTitle,
            message: t('connector.warning.documentMissing'),
          });
          totals.skipped += 1;
          continue;
        }
        // A synced API spec (#78) only ever comes in: the repository is its
        // source of truth, and its stored copy may be a bundle of many files.
        if (isApiSpecKind(document.kind)) {
          totals.skipped += 1;
          continue;
        }

        const content = await this.documents.getContent(link.documentId);
        const hash = sha256(content.markdown);

        // Nothing of ours changed since the last agreement — this is the half of
        // the loop guard that stops a pull's own revision bouncing straight back.
        if (link.contentHash === hash) {
          totals.skipped += 1;
          continue;
        }

        await ctx.onStage(t('connector.stage.pushing', { title: document.title }), progress);
        const ref = await adapter.push(ctx, {
          documentId: link.documentId,
          title: document.title,
          markdown: content.markdown,
          ref: {
            externalId: link.externalId,
            title: link.externalTitle ?? document.title,
            url: link.externalUrl ?? undefined,
            version: link.externalVersion ?? undefined,
          },
        });

        await this.prisma.connectorLink.update({
          where: { id: link.id },
          data: {
            contentHash: hash,
            revisionId: content.revisionId,
            externalVersion: ref.version ?? null,
            externalUrl: ref.url ?? link.externalUrl,
            externalTitle: document.title,
            lastPushedAt: new Date(),
          },
        });
        totals.updated += 1;
      } catch (err) {
        totals.failed += 1;
        warnings.push({
          externalId: link.externalId,
          title: link.externalTitle,
          message: (err as Error).message.slice(0, 500),
        });
      }
    }
  }
}

/**
 * Warnings now survive between slices, so they are read back off the row rather
 * than starting empty — a run that reports only what its last batch noticed is
 * worse than one that reports nothing, because it looks complete.
 */
function readWarnings(run: ConnectorRun): RunWarning[] {
  return Array.isArray(run.warnings) ? (run.warnings as unknown as RunWarning[]) : [];
}

function pushWarning(warnings: RunWarning[], externalId: string | null, title: string | null, message: string): void {
  if (warnings.length >= MAX_WARNINGS) return;
  warnings.push({ externalId, title, message });
}
