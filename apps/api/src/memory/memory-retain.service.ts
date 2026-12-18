import { Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { Prisma, type MemoryBank } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { AgentRegistryService } from '../agents/agent-registry.service.js';
import { AiUsageService } from '../ai/ai-usage.service.js';
import { AssistantClient } from '../assistant/assistant.client.js';
import { createMasker } from '../common/mask.js';
import { parseModelJson } from '../common/model-json.js';
import { withSubjectLock } from '../common/subject-lock.js';
import { EMBEDDING_PROVIDER, type EmbeddingProvider } from '../embedding/embedding.provider.js';
import { GraphService } from '../graph/graph.service.js';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { extractionBatches, extractionPrompt, readFacts, resolveObservationScopes, type Fact, type RetainItem } from './memory-facts.js';
import type { ReviewInput } from './session-evidence.js';
import { SkillReviewService } from './skill-review.service.js';
import { MemoryUnitsService } from './memory-units.service.js';
import type { TokenUsage } from './memory-service.types.js';

/** Retained text one extraction call reads, at most. Batches fill up to it. */
const EXTRACTION_BATCH_CHARS = 24_000;

export interface RetainInput {
  workspaceId: string;
  bank: Pick<MemoryBank, 'id' | 'mission'>;
  /** Who retains: the row's author, and whose budget an extraction call spends. */
  userId: string;
  items: RetainItem[];
  /**
   * The async retain this run belongs to. Its items were masked before its row
   * was written (`maskItems`), so they are not masked again; and its units
   * replace whatever an earlier, interrupted run of it wrote.
   */
  operationId?: string;
  /**
   * Asks the memorist for durable facts only (`DURABLE_ONLY_RULE`), and a successful extraction's explicitly empty facts
   * mean store nothing. Failures and missing models still retain verbatim.
   */
  durableOnly?: boolean;
  /** Only the runtime and a private, opted-in hook can supply this. */
  review?: ReviewInput;
}

/** One masker for a whole request, over each item's content and context: the same value gets the same placeholder throughout. */
export function maskItems(items: RetainItem[]): RetainItem[] {
  const mask = createMasker();
  return items.map((item) => ({ ...item, content: mask(item.content), context: item.context ? mask(item.context) : null }));
}

interface Unit {
  id: string;
  item: RetainItem;
  text: string;
  sourceText: string;
  context: string | null;
  fact: Fact | null;
}

/**
 * Retain (#986 phase 1): mask, extract, embed, store. One service for both
 * doors — the API calls it inside a request for a sync retain, the worker for
 * an async one — so it takes ids, never a principal.
 *
 * - **Masked first.** One masker per request, over content and context, before
 *   a model or a store sees either. An async retain's items arrive masked:
 *   its operation row must not hold a secret either.
 * - **Never fails for want of a model.** Facts are extracted only when a model
 *   is routed at `extraction` and the budget allows; a missing route, a spent
 *   budget, a failed call or an unreadable answer all store the masked text
 *   verbatim, one unit per item. Under `durableOnly` the model is told to keep
 *   durable facts only, and an item it gives an empty fact list stores nothing.
 * - **Vector first, row second**, as chat search packs a window: a crash leaves
 *   vectors with no row, which no recall returns and the reap removes.
 * - **A `document_id` retained before is replaced**, in the transaction that
 *   writes its new units, under the bank's lock so two posts of one document
 *   cannot both insert.
 */
@Injectable()
export class MemoryRetainService {
  private readonly logger = new Logger(MemoryRetainService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly graph: GraphService,
    @Inject(EMBEDDING_PROVIDER) private readonly embeddings: EmbeddingProvider,
    private readonly agents: AgentRegistryService,
    private readonly usage: AiUsageService,
    private readonly client: AssistantClient,
    private readonly units: MemoryUnitsService,
    private readonly reviews: SkillReviewService,
  ) {}

  async retain(input: RetainInput): Promise<{ units: number; usage: TokenUsage | null }> {
    // Only the worker builds the index (on boot). Without it the rows would be
    // stored and never ranked, so say what is missing instead.
    if (!(await this.graph.memoryIndexReady(this.embeddings.dimension))) {
      throw new ServiceUnavailableException(t('error.memory.storeNotReady'));
    }
    const items = input.operationId ? input.items : maskItems(input.items);
    const { facts, usage } = await this.extract(input, items);

    const units: Unit[] = items.flatMap((item, i) => {
      const extracted = facts.get(i);
      if (input.durableOnly && extracted?.length === 0) return [];
      return (extracted?.length ? extracted : [null]).map((fact) => ({
        id: randomUUID(),
        item,
        text: fact?.text ?? item.content,
        sourceText: item.content,
        context: item.context,
        fact,
      }));
    });
    const vectors = units.length ? await this.embeddings.embedBatch(units.map((u) => (u.context ? `${u.context}\n${u.text}` : u.text))) : [];

    await this.graph.upsertMemoryUnits(input.workspaceId, input.bank.id, units.map((u, i) => ({ unitId: u.id, embedding: vectors[i]! })), Date.now());
    const replaces = [...new Set(items.filter((i) => !i.append).map((i) => i.documentId))];
    try {
      const replaced = await withSubjectLock(this.prisma, `memory-bank:${input.bank.id}`, async () => {
        const old = await this.prisma.memoryUnit.findMany({
          where: { bankId: input.bank.id, factType: { not: 'observation' }, OR: [{ documentId: { in: replaces } }, ...(input.operationId ? [{ operationId: input.operationId }] : [])] },
          select: { id: true },
        });
        const invalidated = await this.units.invalidateFacts(input.bank.id, old.map((o) => o.id));
        await this.prisma.memoryUnit.deleteMany({ where: { id: { in: old.map((o) => o.id) } } });
        await this.prisma.memoryUnit.createMany({ data: units.map((u) => this.row(input, u)) });
        await this.units.addScopeMemberships({ id: input.bank.id, workspaceId: input.workspaceId }, units.map((u) => ({ id: u.id, tags: u.item.tags, observationScopes: u.item.observationScopes })), false);
        return [...old.map((o) => o.id), ...invalidated, ...(old.length ? await this.units.deleteBareObservations(input.bank.id) : [])];
      });
      // The rows are gone already; a failure here leaves orphans for the reap.
      await this.graph.deleteMemoryUnits(input.workspaceId, replaced).catch((e: Error) => this.logger.warn(`Replaced memory vectors not deleted, the reap will: ${e.message}`));
      if (input.review && units.length) {
        const ids = units.slice(0, 8).map(unit => unit.id);
        await this.reviews.schedule(input.review, input.bank.id, input.workspaceId, units[0]!.item.documentId, ids)
          .catch(() => this.logger.warn({ msg: 'Skill review skipped', bankId: input.bank.id }));
      }
      return { units: units.length, usage };
    } catch (e) {
      await this.graph.deleteMemoryUnits(input.workspaceId, units.map((u) => u.id)).catch(() => undefined);
      throw e;
    }
  }

  private row(input: RetainInput, u: Unit): Prisma.MemoryUnitCreateManyInput {
    const at = u.item.timestamp ? new Date(u.item.timestamp) : null;
    return {
      id: u.id,
      workspaceId: input.workspaceId,
      bankId: input.bank.id,
      text: u.text,
      factType: u.fact?.type ?? 'world',
      context: u.context,
      tags: u.item.tags,
      metadata: u.item.metadata,
      documentId: u.item.documentId,
      observationScopes: u.item.observationScopes ?? Prisma.DbNull,
      sourceText: u.sourceText,
      occurredStart: u.fact?.occurredStart ?? at,
      occurredEnd: u.fact?.occurredEnd ?? null,
      mentionedAt: at,
      createdBy: input.userId,
      operationId: input.operationId ?? null,
      consolidatedAt: !resolveObservationScopes(u.item.tags, u.item.observationScopes).length ? new Date() : null,
    };
  }

  /** The facts of each item the model split, by item index; an item missing here is stored verbatim. */
  private async extract(input: RetainInput, items: RetainItem[]): Promise<{ facts: Map<number, Fact[]>; usage: TokenUsage | null }> {
    const facts = new Map<number, Fact[]>();
    const agent = await this.agents.resolve(input.workspaceId, 'memorist');
    // A model routed at extraction, or nothing: the env block's model is the
    // assistant's, and an install that configured none must still retain.
    if (!agent.enabled || !agent.config.enabled || !agent.config.modelId) return { facts, usage: null };
    const spent: TokenUsage = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
    let called = false;
    let offset = 0;
    for (const batch of extractionBatches(items, EXTRACTION_BATCH_CHARS)) {
      try {
        await this.usage.assertWithinBudget(input.workspaceId, input.userId);
        const { content, tokens } = await this.client.chatWithUsage(
          { config: agent.config, userId: input.userId, operation: 'memory-extract', locale: 'source' },
          [
            { role: 'system', content: agent.instructions },
            { role: 'user', content: extractionPrompt(batch, input.bank.mission, input.durableOnly) },
          ],
          { json: true },
        );
        called = true;
        spent.input_tokens += tokens.promptTokens;
        spent.output_tokens += tokens.completionTokens;
        spent.total_tokens += tokens.totalTokens;
        for (const [i, found] of readFacts(parseModelJson(content), batch.length)) facts.set(offset + i, found);
      } catch (e) {
        // Budget spent, provider down, timeout: this batch is stored as it was written.
        this.logger.warn({ msg: 'memory extraction skipped; storing verbatim', workspaceId: input.workspaceId, error: String(e) });
      }
      offset += batch.length;
    }
    return { facts, usage: called ? spent : null };
  }
}
