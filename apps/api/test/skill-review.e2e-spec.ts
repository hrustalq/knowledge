import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createPrismaService } from '../src/prisma/prisma.service.js';
import { MemoryAccessService } from '../src/memory/memory-access.service.js';
import { MemoryIntakeService } from '../src/memory/memory-intake.service.js';
import { MemoryOperationsService } from '../src/memory/memory-operations.service.js';
import { MemoryRetainService } from '../src/memory/memory-retain.service.js';
import { SkillDraftService } from '../src/memory/skill-draft.service.js';
import { SkillReviewService } from '../src/memory/skill-review.service.js';
import { MemoryProducer } from '../src/memory/memory.producer.js';
import { personalMemoryBankId } from '../src/memory/memory-reserved.js';

/** PostgreSQL fixture. No live model, vector store, or Redis. Only the fixture's rows are touched. */
it('retains a masked digest, coalesces Stop/compact, restarts and claims one review and deduplicates concurrent drafts', async () => {
  const db = createPrismaService();
  const workspaceId = randomUUID();
  const userId = randomUUID();
  const agentKey = 'external';
  const config = { get: () => 10_000 } as never;
  const queue = { add: vi.fn() };
  const producer = new MemoryProducer(queue as never);
  const auth = { principalFor: async () => ({ userId, mode: 'api-key' }), requireRole: vi.fn() } as never;
  const features = { offEverywhere: async () => [] } as never;
  const permissions = { toolScope: async () => ({ workspaceId, userId }) } as never;
  const procedure = 'Check the schema. Run the import. Row counts match.';
  const chat = vi.fn(async (_ctx, [, message]) => {
    const id = /"evidence":\[\{"id":"([^"]+)"/.exec(message.content)![1];
    return JSON.stringify({
      action: 'create', name: 'Validated import', applicability: 'Before importing records',
      steps: ['Check the schema', 'Run the import'], verification: 'Row counts match',
      pitfalls: ['Stale schema'], rationale: 'Check the source first', evidenceIds: [id],
    });
  });
  const drafts = new SkillDraftService(db,
    { resolve: async () => ({ config: { enabled: true }, enabled: true, missing: [] }) } as never,
    { assertWithinBudget: vi.fn() } as never, { check: vi.fn() } as never, { chat } as never);
  const reviews = () => new SkillReviewService(db, auth, features, permissions, new MemoryAccessService(db, auth, features, permissions), producer, drafts);
  try {
    await db.user.create({ data: { id: userId, email: `${userId}@example.org`, displayName: 'Fixture' } });
    const key = await db.apiKey.create({ data: { workspaceId, userId, name: 'hook', prefix: 'fixture', scope: 'capture' } });
    await db.aiAgent.create({ data: { workspaceId, key: agentKey, memoryPolicy: { skillLearning: 'propose' } } });
    const bank = await db.memoryBank.create({ data: {
      workspaceId, bankId: personalMemoryBankId(agentKey, userId), agentKey, ownerId: userId, createdBy: userId, name: 'Fixture',
    } });
    const graph = { memoryIndexReady: async () => true, upsertMemoryUnits: vi.fn(), deleteMemoryUnits: async () => undefined };
    const retainer = new MemoryRetainService(db, graph as never, { embedBatch: async () => [[1]] } as never,
      { resolve: async () => ({ enabled: false }) } as never, {} as never, {} as never,
      { invalidateFacts: async () => [], addScopeMemberships: vi.fn(), deleteBareObservations: async () => [] } as never, reviews());
    const intake = new MemoryIntakeService({ recordWrite: vi.fn() } as never, retainer, {} as never, { check: vi.fn() } as never,
      config, { sessionBank: async () => bank } as never);
    const save = (suffix: string, optIn = true, session = 'private-session') => intake.retain(
      { workspaceId, principal: { userId, apiKey: { id: key.id } } } as never,
      { agentKey, skillLearning: optIn ? 'auto' : 'off' },
      { items: [{ document_id: 'session:codex:' + session, content: `Last messages:\n- check bob@example.com\n- ${suffix}` }] },
    );
    await save('ordinary memory', false);
    expect(await db.memoryOperation.count({ where: { workspaceId } })).toBe(0);
    await save('first');
    await save('corrected');
    const operations = await db.memoryOperation.findMany({ where: { workspaceId } });
    expect(operations).toHaveLength(1);
    const [row] = operations;
    const unit = await db.memoryUnit.findFirstOrThrow({ where: { workspaceId } });
    expect(unit.sourceText).toBe('Last messages:\n- check [EMAIL_1]\n- corrected');
    expect(row).toMatchObject({ type: 'skill_review', status: 'queued', payload: { unitIds: [unit.id], mode: 'propose' } });
    expect(JSON.stringify(row)).not.toMatch(/private-session|bob@|corrected/);
    await db.$disconnect();
    const worker = new MemoryOperationsService(db, retainer, {} as never, {} as never, producer, config, reviews());
    // Scope the global sweeper to this fixture, including its retention pass.
    const scoped = {
      memoryOperation: {
        findMany: ({ where, select }: NonNullable<Parameters<typeof db.memoryOperation.findMany>[0]>) =>
          db.memoryOperation.findMany({ where: { ...where, workspaceId }, select }),
        deleteMany: async () => ({ count: 0 }),
      },
    };
    const sweeper = new MemoryOperationsService(scoped as never, retainer, {} as never, {} as never, producer, config, reviews());
    await sweeper.sweep(Date.now() + 180_000);
    expect(queue.add).toHaveBeenCalledExactlyOnceWith('retain', { operationId: row!.id }, expect.anything());
    await Promise.all([worker.run(row!.id), worker.run(row!.id)]);
    const done = await db.memoryOperation.findUniqueOrThrow({ where: { id: row!.id } });
    expect(done).toMatchObject({ status: 'completed', attempts: 1, payload: [], result: {
      mode: 'propose', outcome: 'unknown', audience: { ownerId: userId }, unitIds: [unit.id],
    } });
    expect(JSON.stringify(done.result)).not.toContain(key.id);
    expect(done.result).toMatchObject({ decision: { action: 'none' } });
    expect(chat).toHaveBeenCalledTimes(1);

    await save(procedure, true, 'first-import');
    await save(procedure, true, 'second-import');
    const imports = await db.memoryOperation.findMany({ where: { workspaceId, status: 'queued' } });
    expect(imports).toHaveLength(2);
    await Promise.all(imports.map(op => worker.run(op.id)));
    await worker.run(imports[0]!.id);
    const results = await db.memoryOperation.findMany({ where: { workspaceId, id: { in: imports.map(op => op.id) } } });
    expect(results.map(op => op.result)).toEqual(expect.arrayContaining([
      expect.objectContaining({ decision: expect.objectContaining({ action: 'create' }) }),
      expect.objectContaining({ decision: { action: 'none', reason: 'duplicate' } }),
    ]));
    expect(chat).toHaveBeenCalledTimes(3);
    expect(await db.aiSkill.count({ where: { workspaceId } })).toBe(0);

    chat.mockRejectedValueOnce(new Error('timeout with private input'));
    await save(procedure, true, 'timeout');
    const timedOut = await db.memoryOperation.findFirstOrThrow({ where: { workspaceId, status: 'queued' } });
    await worker.run(timedOut.id);
    expect(await db.memoryOperation.findUnique({ where: { id: timedOut.id } })).toMatchObject({
      status: 'failed', error: 'Skill review unavailable', payload: [], result: null,
    });

    await save('another', true, 'revoked-session');
    const pending = await db.memoryOperation.findFirstOrThrow({ where: { workspaceId, status: 'queued' } });
    await db.apiKey.update({ where: { id: key.id }, data: { revokedAt: new Date() } });
    await worker.run(pending.id);
    expect(await db.memoryOperation.findUnique({ where: { id: pending.id } })).toMatchObject({
      status: 'cancelled', payload: [], result: null,
    });
  } finally {
    await db.memoryBank.deleteMany({ where: { workspaceId } });
    await db.aiAgent.deleteMany({ where: { workspaceId } });
    await db.user.deleteMany({ where: { id: userId } });
    await db.$disconnect();
  }
});
