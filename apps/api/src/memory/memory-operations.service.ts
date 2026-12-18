import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, type MemoryBank, type MemoryOperation } from '@prisma/client';
import { UUID_RE } from '@knowledge/contracts';
import { randomUUID } from 'node:crypto';
import { requeueStale, staleFailure } from '../common/requeue-stale.js';
import { withSubjectLock } from '../common/subject-lock.js';
import type { Env } from '../config/env.js';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { MemoryConsolidationService } from './memory-consolidation.service.js';
import { readObservationScopes, type RetainItem } from './memory-facts.js';
import { MemoryMentalModelsService } from './memory-mental-models.service.js';
import { maskItems, MemoryRetainService } from './memory-retain.service.js';
import { SkillReviewService } from './skill-review.service.js';
import { MemoryProducer } from './memory.producer.js';
import type { MemoryOperationStatus } from '@knowledge/contracts';
import type { CancelOperationResponse, ConsolidationResponse, OperationResponse, OperationStatusResponse, OperationsListResponse } from './memory-service.types.js';

type Status = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

/** A queued row this old has outlived any honest queue delay: its job is taken for lost and enqueued again. */
const LOST_JOB_MS = 2 * 60_000;
const MAX_ATTEMPTS = 3;
const SWEEP_PAGE = 50;
/** Calls one `POST …/consolidate` may spend, at most; the daily cap still applies. */
const CONSOLIDATE_BATCHES = 10;
/** A row as every read but the worker's sees it: the payload can hold a whole upload, and no answer shows it. */
const NO_PAYLOAD = { payload: true } as const;

function operation(row: Omit<MemoryOperation, 'payload'>): OperationResponse {
  return {
    id: row.id,
    operation_id: row.id,
    operation_type: row.type,
    items_count: row.itemsCount,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
    status: row.status as MemoryOperationStatus,
    error_message: row.error,
    retry_count: Math.max(0, row.attempts - 1),
  };
}

/**
 * Async retain (#986 phase 3): the operation rows, on both sides of the queue.
 *
 * The API stores a row holding the masked items and enqueues a job carrying
 * its id; the worker claims the row with one guarded statement, runs the same
 * `MemoryRetainService` a sync retain runs, and settles it. The row is the
 * truth: a job the queue lost, or a worker that died holding one, is found by
 * the row (`sweep`, called from the API-side sweeper).
 */
@Injectable()
export class MemoryOperationsService {
  private readonly logger = new Logger(MemoryOperationsService.name);
  private readonly timeoutMs: number;
  private readonly retentionMs: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly retainer: MemoryRetainService,
    private readonly consolidation: MemoryConsolidationService,
    private readonly mentalModels: MemoryMentalModelsService,
    private readonly producer: MemoryProducer,
    config: ConfigService<Env, true>,
    private readonly reviews: SkillReviewService,
  ) {
    this.timeoutMs = config.get('MEMORY_OPERATION_TIMEOUT_MS', { infer: true });
    this.retentionMs = config.get('MEMORY_OPERATION_RETENTION_DAYS', { infer: true }) * 86_400_000;
  }

  /**
   * Stores an async retain and enqueues it. `operationId` is the client's, and
   * the row's identity: sent again for the same bank it returns the operation
   * it already made and creates no work; an id another operation holds is a 409.
   * The items are masked here, before the row exists.
   */
  async submit(bank: MemoryBank, input: { items: RetainItem[]; userId: string; operationId?: string | null }): Promise<string> {
    const id = input.operationId ?? randomUUID();
    try {
      await this.prisma.memoryOperation.create({
        data: {
          id,
          workspaceId: bank.workspaceId,
          bankId: bank.id,
          payload: maskItems(input.items) as unknown as Prisma.InputJsonArray,
          itemsCount: input.items.length,
          createdBy: input.userId,
        },
      });
    } catch (e) {
      if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) throw e;
      const held = await this.prisma.memoryOperation.findUnique({ where: { id }, select: { bankId: true } });
      if (held?.bankId !== bank.id) throw new ConflictException(t('error.memory.operationIdTaken'));
      return id;
    }
    // A failed enqueue leaves the row queued, and the sweeper enqueues it again.
    await this.producer.enqueue(id).catch((e: Error) => this.logger.warn(`Memory operation ${id} not enqueued, the sweeper will: ${e.message}`));
    return id;
  }

  /**
   * `POST …/consolidate` (#993): one pass of the bank's backlog, as an
   * operation the worker runs. Refused (409) while consolidation cannot run for
   * the bank, so a client is told why instead of polling an operation that
   * does nothing. A pass already waiting is returned, not doubled.
   */
  async consolidate(bank: MemoryBank, input: { userId: string; observationScopes?: unknown }): Promise<ConsolidationResponse> {
    const parsed = readObservationScopes(input.observationScopes);
    if (parsed != null && !Array.isArray(parsed)) throw new BadRequestException(t('error.memory.configValueInvalid', { key: 'observation_scopes', type: 'a list of string tag lists or null' }));
    const observationScopes = parsed as string[][] | undefined;
    const blocked = await this.consolidation.blocker(bank);
    if (blocked) throw new ConflictException(t(blocked === 'disabled' ? 'error.memory.observationsOff' : 'error.memory.noConsolidationModel'));
    const pending = await this.consolidation.pending(bank.id, observationScopes);
    const payload = { observation_scopes: observationScopes ?? null };
    const { id, deduplicated } = await withSubjectLock(this.prisma, `memory-consolidate:${bank.id}`, async () => {
      const waiting = await this.prisma.memoryOperation.findFirst({ where: { bankId: bank.id, type: 'consolidation', status: 'queued', payload: { equals: payload } }, select: { id: true } });
      if (waiting) return { id: waiting.id, deduplicated: true };
      const row = await this.prisma.memoryOperation.create({
        data: { workspaceId: bank.workspaceId, bankId: bank.id, type: 'consolidation', payload, itemsCount: pending, createdBy: input.userId },
      });
      return { id: row.id, deduplicated: false };
    });
    if (!deduplicated) await this.producer.enqueue(id).catch((e: Error) => this.logger.warn(`Memory operation ${id} not enqueued, the sweeper will: ${e.message}`));
    return { operation_id: id, deduplicated };
  }

  /** The worker's half: claim, retain, settle. Mental-model operations serialize themselves per model. */
  async run(operationId: string): Promise<void> {
    const waiting = await this.prisma.memoryOperation.findUnique({ where: { id: operationId }, select: { status: true, type: true } });
    if (!waiting || waiting.status !== 'queued') return;
    if (waiting.type === 'create_mental_model' || waiting.type === 'refresh_mental_model') return this.mentalModels.execute(operationId);
    const claimed = await this.prisma.memoryOperation.updateMany({
      where: { id: operationId, status: 'queued' },
      data: { status: 'running', startedAt: new Date(), attempts: { increment: 1 } },
    });
    if (claimed.count === 0) return;
    const row = await this.prisma.memoryOperation.findUnique({ where: { id: operationId }, include: { bank: true } });
    if (!row) return;
    // A heartbeat while it runs (#1165): the sweeper re-queues a running row only once it has gone quiet for the timeout,
    // so an import that outlasts the timeout is not run twice. A lost worker stops beating, and the row is re-queued.
    const beat = setInterval(() => {
      void this.prisma.memoryOperation.updateMany({ where: { id: row.id, status: 'running' }, data: { updatedAt: new Date() } }).catch(() => undefined);
    }, Math.max(1_000, Math.floor(this.timeoutMs / 3)));
    try {
      await this.execute(row);
    } finally {
      clearInterval(beat);
    }
  }

  private async execute(row: MemoryOperation & { bank: MemoryBank }): Promise<void> {
    if (row.type === 'skill_review') {
      try {
        const result = await this.reviews.process(row);
        if (!result || result.decision.action === 'none') {
          if (result) await this.settle(row.id, { status: 'completed', result, payload: [] });
          else await this.settle(row.id, { status: 'cancelled', payload: [] });
          return;
        }
        // Different sessions (even different personal agent banks) can discover the same procedure.
        // Serialize the lookup and the terminal write, never the upstream call.
        const { fingerprint } = result.decision;
        await withSubjectLock(this.prisma, `skill-draft:${row.workspaceId}:${fingerprint}`, async () => {
          const duplicate = await this.prisma.memoryOperation.findFirst({
            where: {
              workspaceId: row.workspaceId, type: 'skill_review', status: 'completed',
              result: { path: ['decision', 'fingerprint'], equals: fingerprint },
            },
            select: { id: true },
          });
          const settled = await this.settle(row.id, {
            status: 'completed', payload: [],
            result: duplicate ? { ...result, decision: { action: 'none', reason: 'duplicate' } } : result,
          });
          if (settled && !duplicate) await this.reviews.stage(row, result);
        });
      } catch {
        await this.settle(row.id, { status: 'failed', error: 'Skill review unavailable', payload: [] });
      }
      return;
    }
    if (row.type === 'consolidation') return this.runConsolidation(row);
    if (row.type !== 'retain') {
      await this.settle(row.id, { status: 'failed', error: `Unsupported operation type ${row.type}`, payload: [] });
      return;
    }
    try {
      await this.retainer.retain({
        workspaceId: row.workspaceId,
        bank: row.bank,
        userId: row.createdBy,
        items: row.payload as unknown as RetainItem[],
        operationId: row.id,
      });
      // The memories hold the text now; the row keeps no second copy of it.
      await this.settle(row.id, { status: 'completed', payload: [] });
    } catch (e) {
      this.logger.warn(`Memory operation ${row.id} failed: ${(e as Error).message}`);
      await this.settle(row.id, { status: 'failed', error: (e as Error).message.slice(0, 1000), payload: [] });
    }
  }

  /** A pass that read nothing because something stopped it failed, and says what; one that read facts completed. */
  private async runConsolidation(row: MemoryOperation & { bank: MemoryBank }): Promise<void> {
    try {
      const payload = row.payload as { observation_scopes?: string[][] | null };
      const done = await this.consolidation.pass(row.bank, { maxBatches: CONSOLIDATE_BATCHES, observationScopes: Array.isArray(row.payload) ? undefined : payload.observation_scopes });
      if (done.facts === 0 && done.stopped) await this.settle(row.id, { status: 'failed', error: t(`error.memory.consolidationStopped.${done.stopped === 'no-model' ? 'noModel' : done.stopped}`), payload: [] });
      else await this.settle(row.id, { status: 'completed', payload: [] });
    } catch (e) {
      this.logger.warn(`Memory operation ${row.id} failed: ${(e as Error).message}`);
      await this.settle(row.id, { status: 'failed', error: (e as Error).message.slice(0, 1000), payload: [] });
    }
  }

  private async settle(id: string, data: { status: Status; error?: string; payload: []; result?: Prisma.InputJsonObject | typeof Prisma.DbNull }) {
    const { count } = await this.prisma.memoryOperation.updateMany({ where: { id, status: 'running' }, data: { ...data, completedAt: new Date() } });
    return count === 1;
  }

  async list(bank: MemoryBank, query: { status?: string; type?: string; limit?: number; offset?: number }): Promise<OperationsListResponse> {
    const where: Prisma.MemoryOperationWhereInput = {
      bankId: bank.id,
      // A status this server never writes matches nothing, rather than everything.
      ...(query.status ? { status: query.status } : {}),
      ...(query.type ? { type: query.type } : {}),
    };
    const limit = query.limit ?? 20;
    const offset = query.offset ?? 0;
    const [rows, total] = await Promise.all([
      this.prisma.memoryOperation.findMany({ where, omit: NO_PAYLOAD, orderBy: { createdAt: 'desc' }, skip: offset, take: limit }),
      this.prisma.memoryOperation.count({ where }),
    ]);
    return { bank_id: bank.bankId, total, limit, offset, operations: rows.map(operation) };
  }

  /** One operation of this bank. An id it does not hold — never made, or purged since — reads `not_found`. */
  async status(bank: MemoryBank, operationId: string): Promise<OperationStatusResponse> {
    const row = UUID_RE.test(operationId) ? await this.prisma.memoryOperation.findFirst({ where: { id: operationId, bankId: bank.id }, omit: NO_PAYLOAD }) : null;
    if (!row) return { operation_id: operationId, status: 'not_found' };
    const { id, operation_type, created_at, updated_at, error_message, retry_count } = operation(row);
    return { operation_id: id, status: row.status as MemoryOperationStatus, operation_type, created_at, updated_at, completed_at: row.completedAt?.toISOString() ?? null, error_message, retry_count, result_metadata: row.result as Record<string, unknown> | null };
  }

  async delete(bank: MemoryBank, operationId: string) {
    const row = UUID_RE.test(operationId) ? await this.prisma.memoryOperation.findFirst({ where: { id: operationId, bankId: bank.id }, select: { id: true, status: true, workspaceId: true, bankId: true } }) : null;
    if (!row) throw new NotFoundException(t('error.memory.operationNotFound', { id: operationId }));
    if (!['completed', 'failed', 'cancelled'].includes(row.status)) throw new ConflictException(t('error.memory.operationNotTerminal', { id: operationId }));
    await this.prisma.memoryOperation.delete({ where: { id: row.id } });
    return { success: true, message: `Operation ${operationId} deleted`, operation_id: operationId };
  }

  /** Cancels an operation no worker has claimed. One guarded statement: a claim that got there first wins. */
  async cancel(bank: MemoryBank, operationId: string): Promise<CancelOperationResponse> {
    const cancelled = UUID_RE.test(operationId)
      ? await this.prisma.memoryOperation.updateMany({ where: { id: operationId, bankId: bank.id, status: 'queued' }, data: { status: 'cancelled', completedAt: new Date(), payload: [] } })
      : { count: 0 };
    if (cancelled.count === 0) throw new ConflictException(t('error.memory.operationNotPending', { id: operationId }));
    return { success: true, message: `Operation ${operationId} cancelled`, operation_id: operationId };
  }

  /** Pending and failed operations of a bank, for its stats. */
  async counts(bankId: string): Promise<{ pending: number; failed: number }> {
    const [pending, failed] = await Promise.all([
      this.prisma.memoryOperation.count({ where: { bankId, status: { in: ['queued', 'running'] } } }),
      this.prisma.memoryOperation.count({ where: { bankId, status: 'failed' } }),
    ]);
    return { pending, failed };
  }

  /**
   * The due checks, called on the API-side tick:
   * - a queued row whose job the queue lost is enqueued again (same job id, so
   *   a job that is merely waiting absorbs it);
   * - a row a dead worker left claimed goes back to the queue, or fails once it
   *   has used its attempts (`requeueStale`);
   * - a finished row past its retention is deleted.
   */
  async sweep(now = Date.now()): Promise<{ enqueued: number; requeued: number; failed: number; purged: number }> {
    const lost = await this.prisma.memoryOperation.findMany({
      where: { status: 'queued', updatedAt: { lt: new Date(now - LOST_JOB_MS) }, OR: [{ notBefore: null }, { notBefore: { lte: new Date(now) } }] },
      select: { id: true, attempts: true },
      take: SWEEP_PAGE,
    });
    for (const row of lost) await this.producer.enqueue(row.id, row.attempts);
    const { requeued, failed } = await requeueStale({
      staleField: 'updatedAt',
      staleMs: this.timeoutMs,
      maxAttempts: MAX_ATTEMPTS,
      find: (where) => this.prisma.memoryOperation.findMany({ where, select: { id: true, attempts: true, type: true, bankId: true }, take: SWEEP_PAGE }),
      attemptOf: (row) => row.attempts,
      requeue: (where) => this.prisma.memoryOperation.updateMany({ where, data: { status: 'queued' } }),
      // Only a mental-model row's payload is read, and it is a model id: an upload's bytes are never loaded here.
      fail: async (where, row) => row.type === 'create_mental_model' || row.type === 'refresh_mental_model'
        ? this.mentalModels.failStale(where, { bankId: row.bankId, payload: (await this.prisma.memoryOperation.findUnique({ where: { id: row.id }, select: { payload: true } }))?.payload ?? {} }, staleFailure(row.attempts))
        : this.prisma.memoryOperation.updateMany({ where, data: { status: 'failed', completedAt: new Date(), error: staleFailure(row.attempts), payload: [] } }),
      enqueue: (row) => this.producer.enqueue(row.id, row.attempts),
    });
    const purged = await this.prisma.memoryOperation.deleteMany({ where: { status: { in: ['completed', 'failed', 'cancelled'] }, completedAt: { lt: new Date(now - this.retentionMs) } } });
    return { enqueued: lost.length, requeued: requeued.length, failed: failed.length, purged: purged.count };
  }
}
