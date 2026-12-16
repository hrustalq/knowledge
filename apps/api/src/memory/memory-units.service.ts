import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { MemoryBank, MemoryUnit, Prisma } from '@prisma/client';
import { UUID_RE } from '@knowledge/contracts';
import { randomUUID } from 'node:crypto';
import { withSubjectLock } from '../common/subject-lock.js';
import { GraphService } from '../graph/graph.service.js';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { resolveObservationScopes, type ObservationScopes } from './memory-facts.js';
import type { BankStatsResponse, MemoryUnitItem } from './memory-service.types.js';

type UnitWithEvidence = MemoryUnit & { evidence: Array<{ factId: string }> };

/** What a read of a memory includes beside its row: on an observation, its evidence. */
export const UNIT_INCLUDE = { evidence: { select: { factId: true } } } as const;

export function memoryItem(row: UnitWithEvidence): MemoryUnitItem {
  const iso = (d: Date | null) => d?.toISOString() ?? null;
  return {
    id: row.id,
    text: row.text,
    context: row.context ?? '',
    document_id: row.documentId,
    mentioned_at: iso(row.mentionedAt),
    occurred_start: iso(row.occurredStart),
    occurred_end: iso(row.occurredEnd),
    // An observation's proof is its evidence; a fact is its own.
    proof_count: row.factType === 'observation' ? row.evidence.length : 1,
    tags: row.tags,
    metadata: (row.metadata ?? {}) as Record<string, unknown>,
    updated_at: row.updatedAt.toISOString(),
    source_memory_ids: row.evidence.map((e) => e.factId),
  };
}

/**
 * Reading and deleting what a bank holds (#986 phase 1). Every method takes
 * the bank row `MemoryAccessService.bank` resolved — the only way to one — so
 * each query is by that bank's id and nothing reaches across banks.
 */
@Injectable()
export class MemoryUnitsService {
  private readonly logger = new Logger(MemoryUnitsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly graph: GraphService,
  ) {}

  async get(bank: MemoryBank, memoryId: string): Promise<MemoryUnitItem & { type: string }> {
    const row = UUID_RE.test(memoryId)
      ? await this.prisma.memoryUnit.findFirst({ where: { id: memoryId, bankId: bank.id }, include: UNIT_INCLUDE })
      : null;
    if (!row) throw new NotFoundException(t('error.memory.memoryNotFound', { id: memoryId }));
    return { ...memoryItem(row), type: row.factType };
  }

  /** One memory of the bank, deleted (#994): a fact also deletes its observations and resets their other sources. False when the bank holds no such memory. */
  async deleteOne(bank: MemoryBank, memoryId: string): Promise<boolean> {
    return (await this.deleteWhere(bank, { id: memoryId })).matched > 0;
  }

  /** Add a newly retained fact to each resolved scope, without repeating extraction. */
  async addScopeMemberships(bank: Pick<MemoryBank, 'id' | 'workspaceId'>, units: Array<{ id: string; tags: string[]; observationScopes?: ObservationScopes }>, consolidated: boolean): Promise<void> {
    const resolved = units.map((unit) => ({ unit, scopes: resolveObservationScopes(unit.tags, unit.observationScopes) }));
    const tagSets = [...new Map(resolved.flatMap((r) => r.scopes).map((tags) => [JSON.stringify(tags), tags])).values()];
    if (!tagSets.length) return;
    await this.prisma.memoryObservationScope.createMany({
      data: tagSets.map((tags) => ({ id: randomUUID(), workspaceId: bank.workspaceId, bankId: bank.id, tags })),
      skipDuplicates: true,
    });
    const scopes = await this.prisma.memoryObservationScope.findMany({ where: { bankId: bank.id, OR: tagSets.map((tags) => ({ tags: { equals: tags } })) } });
    const idOf = new Map(scopes.map((scope) => [JSON.stringify(scope.tags), scope.id]));
    const at = consolidated ? new Date() : null;
    await this.prisma.memoryObservationScopeMember.createMany({
      data: resolved.flatMap(({ unit, scopes: memberships }) => memberships.map((tags) => ({
        id: randomUUID(), workspaceId: bank.workspaceId, bankId: bank.id, scopeId: idOf.get(JSON.stringify(tags))!, unitId: unit.id, consolidatedAt: at,
      }))),
      skipDuplicates: true,
    });
  }

  /** Delete observations supported by these facts and reset their co-sources only in the affected scopes. Caller holds the bank lock. */
  async invalidateFacts(bankId: string, factIds: string[]): Promise<string[]> {
    if (!factIds.length) return [];
    const affected = await this.prisma.memoryUnit.findMany({
      where: { bankId, factType: 'observation', evidence: { some: { factId: { in: factIds } } } },
      select: { id: true, observationScopeId: true, evidence: { select: { factId: true } } },
    });
    if (!affected.length) return [];
    const observationIds = affected.map((o) => o.id);
    const sourceIds = [...new Set(affected.flatMap((o) => o.evidence.map((e) => e.factId)))];
    // Only the (source, scope) pairs an observation actually stood on (#1166): a co-source keeps its other scopes'
    // consolidation. An observation with no scope (written before scopes) resets its sources in every scope.
    const pairs = new Map<string | null, Set<string>>();
    for (const o of affected) {
      const sources = pairs.get(o.observationScopeId) ?? new Set<string>();
      for (const e of o.evidence) sources.add(e.factId);
      pairs.set(o.observationScopeId, sources);
    }
    await this.prisma.memoryUnit.deleteMany({ where: { id: { in: observationIds } } });
    await this.prisma.memoryObservationScopeMember.updateMany({
      where: { OR: [...pairs].map(([scopeId, sources]) => ({ unitId: { in: [...sources] }, ...(scopeId ? { scopeId } : {}) })) },
      data: { consolidatedAt: null, claimedAt: null },
    });
    await this.prisma.memoryUnit.updateMany({ where: { id: { in: sourceIds } }, data: { consolidatedAt: null, consolidationClaimedAt: null } });
    return observationIds;
  }

  async clearObservations(bank: MemoryBank, memoryId?: string): Promise<{ deleted_count: number }> {
    const ids = await withSubjectLock(this.prisma, `memory-bank:${bank.id}`, async () => {
      if (memoryId) {
        const fact = UUID_RE.test(memoryId) ? await this.prisma.memoryUnit.findFirst({ where: { id: memoryId, bankId: bank.id, factType: { not: 'observation' } }, select: { id: true } }) : null;
        if (!fact) throw new NotFoundException(t('error.memory.memoryNotFound', { id: memoryId }));
        const removed = await this.invalidateFacts(bank.id, [fact.id]);
        return [...removed, ...(await this.deleteBareObservations(bank.id))];
      }
      const rows = await this.prisma.memoryUnit.findMany({ where: { bankId: bank.id, factType: 'observation' }, select: { id: true } });
      await this.prisma.memoryUnit.deleteMany({ where: { id: { in: rows.map((row) => row.id) } } });
      await this.prisma.memoryObservationScopeMember.updateMany({ where: { bankId: bank.id }, data: { consolidatedAt: null, claimedAt: null } });
      await this.prisma.memoryUnit.updateMany({ where: { bankId: bank.id, factType: { not: 'observation' } }, data: { consolidatedAt: null, consolidationClaimedAt: null } });
      return rows.map((row) => row.id);
    });
    await this.dropVectors(bank.workspaceId, ids);
    return { deleted_count: ids.length };
  }

  async observationHistory(bank: MemoryBank, memoryId: string) {
    const observation = UUID_RE.test(memoryId) && await this.prisma.memoryUnit.findFirst({ where: { id: memoryId, bankId: bank.id, factType: 'observation' }, include: { evidence: { include: { fact: { select: { id: true, text: true } } } }, history: { orderBy: { createdAt: 'desc' } } } });
    if (!observation) throw new NotFoundException(t('error.memory.memoryNotFound', { id: memoryId }));
    const source_facts = observation.evidence.map((row) => ({ id: row.fact.id, text: row.fact.text, quote: row.quote }));
    return [{ text: observation.text, created_at: observation.createdAt.toISOString(), source_facts }, ...observation.history.map((row) => ({ text: row.text, created_at: row.createdAt.toISOString(), source_facts: [] }))];
  }

  async observationScopes(bank: MemoryBank, query: { limit?: number; offset?: number }) {
    const where = { bankId: bank.id, observations: { some: {} } } satisfies Prisma.MemoryObservationScopeWhereInput;
    const limit = query.limit ?? 100;
    const offset = query.offset ?? 0;
    const [rows, total] = await Promise.all([
      this.prisma.memoryObservationScope.findMany({ where, include: { _count: { select: { observations: true } } }, orderBy: [{ observations: { _count: 'desc' } }, { id: 'asc' }], skip: offset, take: limit }),
      this.prisma.memoryObservationScope.count({ where }),
    ]);
    return { scopes: rows.map((row) => ({ tags: row.tags, count: row._count.observations })), total, limit, offset };
  }

  /** Delete selected rows and every observation they supported; reset surviving co-sources for a rebuild. */
  async deleteWhere(bank: MemoryBank, where: Prisma.MemoryUnitWhereInput, alongside?: () => Promise<unknown>): Promise<{ matched: number; ids: string[] }> {
    const done = await withSubjectLock(this.prisma, `memory-bank:${bank.id}`, async () => {
      const ids = (await this.prisma.memoryUnit.findMany({ where: { AND: [where, { bankId: bank.id }] }, select: { id: true } })).map((r) => r.id);
      const observations = await this.invalidateFacts(bank.id, ids);
      if (ids.length) {
        await this.prisma.memoryUnit.deleteMany({ where: { id: { in: ids } } });
        // A deletion leaves no newer row behind: the bank's stamp is what stales a mental model built before it (#1166).
        await this.prisma.memoryBank.update({ where: { id: bank.id }, data: { memoriesDeletedAt: new Date() } });
      }
      await alongside?.();
      return { matched: ids.length, ids: ids.length ? [...ids, ...observations, ...(await this.deleteBareObservations(bank.id))] : observations };
    });
    await this.dropVectors(bank.workspaceId, done.ids);
    return done;
  }

  /**
   * The bank's observations left with no evidence (#993) — their last fact was
   * deleted — deleted in turn. Call it in the transaction that deleted the
   * facts; drop the returned ids' vectors after it commits.
   */
  async deleteBareObservations(bankId: string): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      DELETE FROM memory_units o
       WHERE o.bank_id = ${bankId}::uuid AND o.fact_type = 'observation'
         AND NOT EXISTS (SELECT 1 FROM memory_observation_evidence e WHERE e.observation_id = o.id)
      RETURNING o.id`;
    return rows.map((r) => r.id);
  }

  /** The vectors of rows already deleted. A failure leaves orphans no recall returns; the reap removes them. */
  async dropVectors(workspaceId: string, unitIds: string[]): Promise<void> {
    await this.graph.deleteMemoryUnits(workspaceId, unitIds).catch((e: Error) => this.logger.warn(`Memory vectors not deleted, the reap will: ${e.message}`));
  }

  async stats(bank: MemoryBank): Promise<BankStatsResponse> {
    const [byType, documents, last, pending, paused] = await Promise.all([
      this.prisma.memoryUnit.groupBy({ by: ['factType'], where: { bankId: bank.id }, _count: { _all: true } }),
      this.prisma.memoryUnit.findMany({ where: { bankId: bank.id }, distinct: ['documentId'], select: { documentId: true } }),
      this.prisma.memoryUnit.findFirst({ where: { bankId: bank.id }, orderBy: { updatedAt: 'desc' }, select: { updatedAt: true } }),
      this.prisma.memoryUnit.count({ where: { bankId: bank.id, factType: { not: 'observation' }, scopeMembers: { some: { consolidatedAt: null } } } }),
      this.prisma.memoryMentalModel.count({ where: { bankId: bank.id, lastRefreshFailedAt: { not: null } } }),
    ]);
    const counts = Object.fromEntries(byType.map((r) => [r.factType, r._count._all]));
    return {
      bank_id: bank.bankId,
      total_nodes: byType.reduce((n, r) => n + r._count._all, 0),
      total_documents: documents.length,
      nodes_by_fact_type: counts,
      pending_operations: 0,
      failed_operations: 0,
      last_memory_write_at: last?.updatedAt.toISOString() ?? null,
      pending_consolidation: pending,
      total_observations: counts.observation ?? 0,
      paused_mental_models: paused,
    };
  }

  /** How many memories each of these banks holds, by bank row id. */
  async counts(bankIds: string[]): Promise<Map<string, number>> {
    if (!bankIds.length) return new Map();
    const rows = await this.prisma.memoryUnit.groupBy({ by: ['bankId'], where: { bankId: { in: bankIds } }, _count: { _all: true } });
    return new Map(rows.map((r) => [r.bankId, r._count._all]));
  }
}
