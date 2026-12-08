import { internalWrite } from '../documents/write-authority.js';
import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma, type ConnectorRun, type ConnectorRunItem } from '@prisma/client';
import {
  allowedItemEvents,
  isApiSpecKind,
  allowedRunEvents,
  type ConnectorItemAction,
  type ConnectorItemEventType,
  type ConnectorRunEventType,
  type ConnectorRunInfo,
  type ConnectorRunItemInfo,
  type ConnectorRunItemStatus,
  type ConnectorSyncMode,
} from '@knowledge/contracts';
import { definedProperties } from '@knowledge/utils/defined-properties';
import { when } from '@knowledge/utils/when';
import { DocumentsService } from '../documents/documents.service.js';
import { EventsPublisher } from '../events/events.publisher.js';
import { t } from '../i18n/t.js';
import type { AccessScope } from '../permissions/access-scope.js';
import { PermissionService } from '../permissions/permission.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ProjectCascadeService } from '../projects/project-cascade.service.js';
import { StorageService } from '../storage/storage.service.js';
import { ConnectorProducer } from './connector.producer.js';
import type { RunWarning } from './connector-sync.service.js';
import type { ItemDraft } from './connector-staging.service.js';
import { sourceConnectorOf } from '../documents/source-backed.js';
import { sha256, stagedObject } from './connector-markdown.js';
import { addToRun, NO_COUNTS, toRunInfo } from './connectors.service.js';
import { hiddenRunItems } from './run-visibility.js';

/**
 * Everything a person does to a staged import (docs/features/26).
 *
 * API-side on purpose. Approving is somebody's act and is attributed to them;
 * reverting can delete a page, which is the one operation in this feature that
 * destroys something. Neither belongs in a worker that runs unattended.
 */
@Injectable()
export class ConnectorItemsService {
  private readonly logger = new Logger(ConnectorItemsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly documents: DocumentsService,
    private readonly storage: StorageService,
    private readonly producer: ConnectorProducer,
    // The product's only page-teardown path. Revert reuses it rather than
    // reimplementing the delete ordering.
    private readonly cascade: ProjectCascadeService,
    private readonly events: EventsPublisher,
    private readonly permissions: PermissionService,
  ) {}

  // --- reads ---

  async listItems(runId: string, scope: AccessScope): Promise<{ items: ConnectorRunItemInfo[]; truncated: boolean }> {
    const run = await this.requireRun(runId);
    const rows = await this.prisma.connectorRunItem.findMany({
      where: { runId },
      orderBy: [{ depth: 'asc' }, { position: 'asc' }],
    });
    const warned = readWarnings(run).some((w) => w.externalId === null && /max/i.test(w.message));
    const hidden = await hiddenRunItems(this.prisma, scope, rows);
    return { items: rows.map((r) => (hidden.has(r.id) ? toHiddenItemInfo(r) : toItemInfo(r))), truncated: warned };
  }

  /**
   * One item with its prepared text.
   *
   * `incoming` is returned only when it differs from what would be applied — an
   * unchanged copy beside an identical one is noise, and its presence is the
   * signal that something (a person or a model) altered the conversion.
   */
  async getItem(runId: string, itemId: string, scope: AccessScope) {
    const item = await this.requireItem(runId, itemId);
    await this.assertReadable(item, scope);
    const markdown = item.stagedKey ? await this.readObject(item.stagedKey) : '';
    const incomingRaw = item.incomingKey ? await this.readObject(item.incomingKey) : null;
    const incoming = incomingRaw !== null && incomingRaw !== markdown ? incomingRaw : null;

    let localHead: string | null = null;
    // `unchanged` is included deliberately. It writes no staged copy at all —
    // the two sides already agree — so without the page itself the review pane
    // has nothing to show, and on a second sync almost every row is `unchanged`.
    if (item.documentId && (item.action === 'conflict' || item.action === 'update' || item.action === 'unchanged')) {
      localHead = await this.documents
        .getContent(item.documentId)
        .then((c) => c.markdown)
        .catch(() => null);
    }

    // An `unchanged` item was never fetched, so its draft does not say it is a
    // spec (#78); the page it agrees with does, and the pane needs to know.
    const info = toItemInfo(item);
    if (!info.specKind && item.documentId) {
      const kind = (await this.prisma.document.findUnique({ where: { id: item.documentId }, select: { kind: true } }))?.kind;
      if (isApiSpecKind(kind)) info.specKind = kind;
    }

    return { item: info, markdown, incoming, localHead };
  }

  /** The standard page refusal, which names no title; a page-less item has nothing to request access to. */
  private async assertReadable(item: ConnectorRunItem, scope: AccessScope): Promise<void> {
    if ((await hiddenRunItems(this.prisma, scope, [item])).size === 0) return;
    if (item.documentId) await this.permissions.requireLevel(scope, { type: 'document', id: item.documentId }, 'view');
    throw new NotFoundException(t('error.connector.itemNotFound'));
  }

  /** For a route that acts on one item: acting on a page you cannot open is refused like reading it (#783). */
  async requireReadable(runId: string, itemId: string, scope: AccessScope): Promise<void> {
    await this.assertReadable(await this.requireItem(runId, itemId), scope);
  }

  // --- edit ---

  async updateItem(
    runId: string,
    itemId: string,
    patch: { title?: string; markdown?: string },
    scope: AccessScope,
  ): Promise<ConnectorRunItemInfo> {
    const item = await this.requireItem(runId, itemId);
    await this.assertReadable(item, scope);
    // Editing what has already been written would be a lie: the page is the
    // thing to edit at that point, and it has its own editor.
    if (item.status !== 'staged' && item.status !== 'failed') {
      throw new ConflictException(t('error.connector.itemNotEditable'));
    }

    const data: Prisma.ConnectorRunItemUpdateInput = {};
    if (patch.title !== undefined) data.title = patch.title.trim() || item.title;

    if (patch.markdown !== undefined) {
      const run = await this.requireRun(runId);
      const staged = stagedObject((item.draft as ItemDraft | null)?.spec, 'staged');
      const key = item.stagedKey ?? this.storage.connectorItemObjectKey(run.workspaceId, runId, item.id, staged.name);
      await this.storage.putObjectText(key, patch.markdown, staged.contentType);
      data.stagedKey = key;
      data.contentHash = sha256(patch.markdown);
      const draft: ItemDraft = { ...(item.draft as ItemDraft | null), edited: true };
      data.draft = draft as unknown as Prisma.InputJsonValue;
    }

    const updated = await this.prisma.connectorRunItem.update({ where: { id: item.id }, data });
    return toItemInfo(updated);
  }

  // --- item events ---

  async sendItemEvent(
    runId: string,
    itemId: string,
    type: ConnectorItemEventType,
    subtree: boolean,
    scope: AccessScope,
  ): Promise<{ items: ConnectorRunItemInfo[]; run: ConnectorRunInfo }> {
    const root = await this.requireItem(runId, itemId);
    await this.assertReadable(root, scope);
    // A subtree event passes over what the caller cannot open, as it does what cannot take the event.
    const tree = subtree ? await this.subtreeOf(runId, root) : [root];
    const hidden = await hiddenRunItems(this.prisma, scope, tree);
    const targets = tree.filter((i) => !hidden.has(i.id));

    // Filling is the one event the API does not perform: it needs the adapter,
    // and a branch can be hundreds of pages. The rows are left exactly as they
    // are and a scoped `fill` task claims them one at a time, so this works on a
    // paused run without disturbing the walk it was paused in.
    if (type === 'FETCH') {
      const fillable = targets.filter((i) => i.status === 'discovered');
      if (fillable.length === 0) {
        if (subtree) return { items: [], run: await this.runInfo(runId) };
        throw new ConflictException(t('error.connector.itemEvent', { status: root.status }));
      }
      await this.producer.enqueueTask(
        runId,
        { kind: 'fill', itemIds: fillable.map((i) => i.id) },
        String(Date.now()),
      );
      return { items: fillable.map(toItemInfo), run: await this.runInfo(runId) };
    }

    const touched: ConnectorRunItem[] = [];
    // Deepest first: a revert must remove children before their parent, and for
    // every other event the order is harmless.
    const ordered = type === 'REVERT' ? [...targets].sort((a, b) => b.depth - a.depth) : targets;

    for (const item of ordered) {
      // A subtree event applies to whatever in it can take the event, and quietly
      // passes over the rest — asking someone to approve a subtree and having it
      // refuse because one page inside it is already applied would be useless.
      if (!allowedItemEvents({ status: item.status as ConnectorRunItemStatus }).includes(type)) {
        if (subtree) continue;
        throw new ConflictException(t('error.connector.itemEvent', { status: item.status }));
      }
      touched.push(await this.applyItemEvent(item, type));
    }

    const run = await this.resume(runId, type);
    return { items: touched.map(toItemInfo), run };
  }

  private async applyItemEvent(item: ConnectorRunItem, type: ConnectorItemEventType): Promise<ConnectorRunItem> {
    switch (type) {
      case 'FETCH':
        // Handled before the loop: it enqueues rather than writing a row.
        return item;
      case 'APPROVE':
        // Marked only: the worker writes. One apply path for reviewed and
        // unattended runs alike, so the reviewed one is not a second
        // implementation that drifts.
        return this.prisma.connectorRunItem.update({ where: { id: item.id }, data: { status: 'approved' } });
      case 'SKIP':
        return this.prisma.connectorRunItem.update({ where: { id: item.id }, data: { status: 'skipped' } });
      case 'REJECT':
        return this.prisma.connectorRunItem.update({ where: { id: item.id }, data: { status: 'rejected' } });
      case 'RETRY':
        return this.prisma.connectorRunItem.update({
          where: { id: item.id },
          data: { status: 'discovered', error: null, attempt: { increment: 1 } },
        });
      case 'REVERT':
        return this.revertItem(item);
    }
  }

  /**
   * Undo one applied item.
   *
   * A created page is deleted outright. An updated one is **restored by writing
   * a new revision**, never by deleting the one the import added: the revision
   * DAG is immutable, and a history with a hole in it is worse than a history
   * that records the mistake and the correction.
   *
   * The link is rolled back too. Without that, the next sync would see the far
   * side unchanged, decide there was nothing to do, and leave the revert
   * standing — or worse, see a difference and redo exactly what was undone.
   */
  private async revertItem(item: ConnectorRunItem): Promise<ConnectorRunItem> {
    if (!item.documentId) throw new ConflictException(t('error.connector.itemNotApplied'));

    if (item.createdDocument) {
      // Refuse rather than orphan. A subtree revert deletes deepest-first, so
      // anything still under this page was put there by someone else — deleting
      // it silently, or stranding it at the root, are both worse than stopping.
      const children = await this.prisma.document.count({ where: { parentId: item.documentId } });
      if (children > 0) {
        throw new ConflictException(t('error.connector.revertHasChildren', { count: children }));
      }

      // Outside any boundary: `cascadeDocuments` opens a raw `$transaction`,
      // which deadlocks against an open one (prisma/transaction.ts). A crash
      // after it leaves the item `applied` over a deleted page, and a second
      // REVERT finds no page and only records the revert.
      const document = await this.prisma.document.findUnique({ where: { id: item.documentId } });
      if (document) {
        await this.cascade.cascadeDocuments([item.documentId], document.workspaceId);
      }
      return this.recordRevert(item);
    }
    if (!item.previousRevisionId) throw new ConflictException(t('error.connector.revertNoPrevious'));
    const previous = await this.prisma.documentRevision.findUnique({ where: { id: item.previousRevisionId } });
    if (!previous) throw new ConflictException(t('error.connector.revertNoPrevious'));
    const markdown = await this.storage.getObjectText(previous.s3Key, previous.s3VersionId);

    // The restoring revision, the link's `contentHash` and the item commit
    // together (#658), or the next pull reads our own revert as a local edit.
    // The MinIO PUT is inside, hence `createPage`'s raised timeout.
    const documentId = item.documentId;
    // A source-backed page (#674) is written only by its own connector — this
    // item's — and a revert pauses its source, or the next sync undoes it.
    const source = await sourceConnectorOf(this.prisma, documentId);
    return this.prisma.withTransaction(
      async () => {
        const revision = await this.documents.writeRevision(
          documentId,
          { text: markdown, message: t('connector.revertRevisionMessage'), contentType: 'text/markdown' },
          // Undoing a sync is the connector's page going back to what it held (#958).
          internalWrite('connector-sync'),
          undefined,
          source ? { connectorId: source } : undefined,
        );
        if (item.linkId) {
          const data: Prisma.ConnectorLinkUpdateInput = definedProperties({
            contentHash: sha256(markdown),
            revisionId: revision.revisionId,
            pausedAt: when(source, new Date()),
            aheadCount: when(source, 0),
            aheadHash: when(source, null),
          });
          await this.prisma.connectorLink.update({ where: { id: item.linkId }, data });
        }
        return this.recordRevert(item);
      },
      { timeout: 30_000, maxWait: 10_000 },
    );
  }

  /** The run's counter and the item's status move together; the frame follows the commit. */
  private recordRevert(item: ConnectorRunItem): Promise<ConnectorRunItem> {
    return this.prisma.withTransaction(async () => {
      const run = await this.prisma.connectorRun.update({
        where: { id: item.runId },
        data: { reverted: { increment: 1 } },
        include: { connector: { select: { projectId: true } } },
      });
      this.prisma.onCommit(() =>
        this.events.publish({
          workspaceId: run.workspaceId,
          type: 'connector.item.reverted',
          subjectId: run.id,
          projectId: run.connector.projectId,
          documentId: item.documentId ?? undefined,
          title: item.title,
        }),
      );
      return this.prisma.connectorRunItem.update({
        where: { id: item.id },
        data: { status: 'reverted', createdDocument: false },
      });
    });
  }

  // --- run events ---

  async sendRunEvent(runId: string, type: ConnectorRunEventType, scope: AccessScope): Promise<ConnectorRunInfo> {
    const run = await this.requireRun(runId);
    // Approve all writes every staged page, so it is refused while one is a page the caller cannot open (#783).
    if (type === 'APPROVE_ALL') {
      const staged = await this.prisma.connectorRunItem.findMany({ where: { runId, status: 'staged' } });
      const hidden = await hiddenRunItems(this.prisma, scope, staged);
      const first = staged.find((i) => hidden.has(i.id));
      if (first) await this.assertReadable(first, scope);
    }
    const awaiting = await this.awaitingCount(runId);
    const legal = allowedRunEvents({
      status: run.status as never,
      mode: run.mode as ConnectorSyncMode,
      awaitingReview: awaiting,
      phase: run.phase as never,
      discovered: run.discovered,
    });
    if (!legal.includes(type)) {
      throw new ConflictException(t('error.connector.runEvent', { status: run.status }));
    }

    switch (type) {
      case 'PAUSE': {
        // A guarded write, because the worker is writing to this row too. If it
        // has already moved on, the pause simply did not catch it — the next
        // event will.
        const paused = await this.prisma.connectorRun.updateMany({
          where: { id: runId, status: { in: ['queued', 'running'] } },
          data: { status: 'paused', stage: null },
        });
        if (paused.count === 1) {
          await this.publishRun(run, 'connector.run.paused');
        }
        break;
      }
      case 'RESUME':
        await this.moveRun(run, { status: 'queued' });
        await this.producer.enqueueRetry(runId, String(run.discovered + run.applied + 1));
        await this.publishRun(run, 'connector.run.resumed');
        break;
      case 'FILL': {
        // Stop walking and work with what the walk found. Moving the phase
        // pointer past `discovering` is what ends the walk: it is only ever read
        // forwards, so discovery never resumes. The frontier is deliberately
        // left in `cursor` — unused, but it is the record of what went unread,
        // and `finish()` clears it.
        const unwalked = Array.isArray(run.cursor) ? (run.cursor as unknown[]).length : 0;
        await this.prisma.withTransaction(async () => {
          await this.moveRun(run, { status: 'queued', phase: 'fetching' });
          // A lossy import that says nothing is the failure this feature exists
          // to prevent, and stopping the walk is exactly that kind of loss.
          if (unwalked > 0) {
            await addToRun(this.prisma, runId, NO_COUNTS, [
              { externalId: null, title: null, message: t('connector.warning.discoveryStopped', { count: unwalked }) },
            ]);
          }
        });
        // Salted by clock rather than by the run's counters, which every other
        // event uses to collapse a double-click. Those counters do not move when
        // the phase does, so a FILL issued just after a RESUME would carry that
        // job's id, be dropped as a duplicate, and leave the run `queued` with
        // nothing coming for it.
        await this.producer.enqueueRetry(runId, `fill-${Date.now()}`);
        await this.publishRun(run, 'connector.run.resumed');
        break;
      }
      case 'NEXT':
        await this.moveRun(run, { status: 'queued', phase: 'fetching' });
        await this.producer.enqueueRetry(runId, String(run.discovered + run.applied + 1));
        break;
      case 'CANCEL':
        await this.moveRun(run, { status: 'cancelled', phase: null, stage: null, completedAt: new Date() });
        break;
      case 'APPROVE_ALL':
        // One commit (#658): approved items under a run still `awaiting-review`
        // hide APPROVE_ALL and strand the run.
        await this.prisma.withTransaction(async () => {
          await this.prisma.connectorRunItem.updateMany({
            where: { runId, status: 'staged' },
            data: { status: 'approved' },
          });
          await this.startApplying(runId, run);
        });
        break;
    }

    return this.runInfo(runId);
  }

  /**
   * Write what is approved.
   *
   * A paused run gets a scoped `apply` task instead of the phase flip: it must
   * come out of this still paused, with its discovery frontier where it was.
   * Approval is a person's decision about one page, not an instruction to
   * restart the walk they stopped.
   */
  private async startApplying(runId: string, run: ConnectorRun): Promise<void> {
    // Enqueues are post-commit: APPROVE_ALL calls this inside its boundary.
    if (run.status === 'paused') {
      this.prisma.onCommit(() => this.producer.enqueueTask(runId, { kind: 'apply' }, String(Date.now())));
      return;
    }
    await this.moveRun(run, { status: 'queued', phase: 'applying' });
    this.prisma.onCommit(() => this.producer.enqueueRetry(runId, String(run.discovered + run.applied + 1)));
  }

  /**
   * An approval is what sets a parked run going again — and now a paused one
   * too, where `startApplying` writes without lifting the pause.
   */
  private async resume(runId: string, type: ConnectorItemEventType): Promise<ConnectorRunInfo> {
    if (type === 'APPROVE') {
      const run = await this.requireRun(runId);
      if (run.status === 'awaiting-review' || run.status === 'paused') await this.startApplying(runId, run);
    }
    return this.runInfo(runId);
  }

  // --- helpers ---

  /**
   * A run event's write, guarded on the status the event was checked against
   * (#810): the worker writes this row too, and a CANCEL must not land over a
   * run that finished in between, nor a RESUME revive a cancelled one.
   */
  private async moveRun(run: ConnectorRun, data: Prisma.ConnectorRunUpdateManyMutationInput): Promise<void> {
    const { count } = await this.prisma.connectorRun.updateMany({ where: { id: run.id, status: run.status }, data });
    if (count === 0) {
      const now = await this.requireRun(run.id);
      throw new ConflictException(t('error.connector.runEvent', { status: now.status }));
    }
  }

  async runInfo(runId: string): Promise<ConnectorRunInfo> {
    const run = await this.requireRun(runId);
    return toRunInfo(run, await this.awaitingCount(runId));
  }

  private awaitingCount(runId: string): Promise<number> {
    return this.prisma.connectorRunItem.count({ where: { runId, status: 'staged' } });
  }

  /** Every descendant of an item, the tree walked in Node over one query. */
  private async subtreeOf(runId: string, root: ConnectorRunItem): Promise<ConnectorRunItem[]> {
    const all = await this.prisma.connectorRunItem.findMany({ where: { runId } });
    const byParent = new Map<string | null, ConnectorRunItem[]>();
    for (const item of all) {
      const list = byParent.get(item.parentItemId) ?? [];
      list.push(item);
      byParent.set(item.parentItemId, list);
    }

    const out: ConnectorRunItem[] = [];
    const queue = [root];
    // `seen` guards against a parent cycle the far side allowed somebody to
    // build; without it this walk would not terminate.
    const seen = new Set<string>();
    while (queue.length > 0) {
      const item = queue.shift() as ConnectorRunItem;
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
      queue.push(...(byParent.get(item.id) ?? []));
    }
    return out;
  }

  private async publishRun(run: ConnectorRun, type: string): Promise<void> {
    const connector = await this.prisma.connector.findUnique({ where: { id: run.connectorId } });
    await this.events.publish({
      workspaceId: run.workspaceId,
      type,
      subjectId: run.id,
      ...(connector ? { title: connector.name } : {}),
    });
  }

  private async readObject(key: string): Promise<string> {
    return this.storage.getObjectText(key).catch(() => '');
  }

  async requireRun(runId: string): Promise<ConnectorRun> {
    const run = await this.prisma.connectorRun.findUnique({ where: { id: runId } });
    if (!run) throw new NotFoundException(t('error.connector.runNotFound'));
    return run;
  }

  async requireItem(runId: string, itemId: string): Promise<ConnectorRunItem> {
    const item = await this.prisma.connectorRunItem.findUnique({ where: { id: itemId } });
    // Checked against the run in the path, not just fetched by id: the ACL guard
    // authorised *this run*, so an item id from another one must not resolve.
    if (!item || item.runId !== runId) throw new NotFoundException(t('error.connector.itemNotFound'));
    return item;
  }
}

export function toItemInfo(row: ConnectorRunItem): ConnectorRunItemInfo {
  const draft = (row.draft as ItemDraft | null) ?? {};
  return {
    id: row.id,
    runId: row.runId,
    parentItemId: row.parentItemId,
    externalId: row.externalId,
    externalUrl: row.externalUrl,
    externalVersion: row.externalVersion,
    title: row.title,
    depth: row.depth,
    position: row.position,
    hasChildren: row.hasChildren,
    status: row.status as ConnectorRunItemStatus,
    action: (row.action as ConnectorItemAction | null) ?? null,
    warnings: draft.warnings ?? [],
    aiOp: draft.aiOp ?? null,
    edited: draft.edited ?? false,
    specKind: draft.spec?.kind ?? null,
    documentId: row.documentId,
    error: row.error,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** A row of a run's tree for someone who may not read the page: its place and status, nothing of the page. */
function toHiddenItemInfo(row: ConnectorRunItem): ConnectorRunItemInfo {
  return {
    ...toItemInfo(row),
    externalId: row.id,
    externalUrl: null,
    externalVersion: null,
    title: t('connector.restrictedItem'),
    warnings: [],
    aiOp: null,
    edited: false,
    specKind: null,
    documentId: null,
    error: null,
  };
}

function readWarnings(run: ConnectorRun): RunWarning[] {
  return Array.isArray(run.warnings) ? (run.warnings as unknown as RunWarning[]) : [];
}
