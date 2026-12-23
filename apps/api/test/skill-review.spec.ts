import { describe, expect, it, vi } from 'vitest';
import { AiAgentsService } from '../src/ai/ai-agents.service.js';
import { SkillReviewService } from '../src/memory/skill-review.service.js';
import { appliedSkills, turnSignals } from '../src/memory/session-evidence.js';

const userId = 'user';
const workspaceId = 'workspace';
const agentKey = 'researcher';
const projectId = 'one';

function fixture(kind: 'agent-run' | 'assistant-turn' | 'session' = 'assistant-turn') {
  const shared = kind === 'agent-run';
  const bank = {
    id: 'bank', workspaceId, bankId: shared ? 'project:one' : 'agent:researcher:user:user',
    projectId: shared ? projectId : null, ownerId: shared ? null : userId, agentKey: shared ? null : agentKey,
  };
  const agent = { enabled: true, memoryPolicy: { skillLearning: 'auto', personal: 'all', project: 'all' } };
  const key = { id: 'key', scope: 'write', workspaceId };
  const prisma = {
    aiAgent: { findUnique: vi.fn(async () => agent) },
    apiKey: { findFirst: vi.fn(async () => key) },
    assistantMessage: { updateMany: vi.fn(), findFirst: vi.fn(async () => ({ id: 'reply' })) },
    agentRun: { findFirst: vi.fn(async () => ({ subjectKey: 'doc:1' })) },
    memoryUnit: {
      count: vi.fn(async () => 1),
      findMany: vi.fn(async () => [{ id: 'unit', documentId: kind + ':source', sourceText: 'masked text' }]),
    },
    memoryBank: { findUnique: vi.fn(async () => bank) },
    memoryOperation: { createMany: vi.fn(async () => ({ count: 1 })) },
    withTransaction: (fn: () => Promise<unknown>) => fn(),
    $executeRaw: vi.fn(),
  };
  const auth = { principalFor: async () => ({ userId, mode: 'api-key' }), requireRole: vi.fn() };
  const access = {
    visible: vi.fn(async () => [bank]), withinProjectAudience: vi.fn(async () => true),
    sessionProject: vi.fn(async () => projectId),
  };
  const producer = { enqueue: vi.fn() };
  const draft = vi.fn(async () => ({ action: 'none' }));
  const reviews = new SkillReviewService(prisma as never, auth as never, { offEverywhere: async () => [] } as never,
    { toolScope: async () => ({ userId }) } as never, access as never, producer as never, { draft } as never);
  const skills = appliedSkills([{ id: 'skill', updatedAt: new Date(0), projectId: null }] as never);
  const signals = turnSignals(skills, [{ tool: 'read', arguments: 'private', ok: false }], 'Correction: run tests first', 'previous');
  const input = { principal: { userId, apiKey: shared ? undefined : key }, kind, agentKey, projectId, mode: 'auto', durableOnly: false, signals };
  const schedule = () => reviews.schedule(input as never, bank.id, workspaceId, kind + ':source', ['unit']);
  const process = () => reviews.process({ ...prisma.memoryOperation.createMany.mock.calls[0]![0].data[0], bank } as never);
  return { schedule, process, prisma, agent, access, producer, input, draft };
}

describe('skill review eligibility', () => {
  it('records the applied revision, correction and failed attempt without claiming task success', async () => {
    const f = fixture();
    await f.schedule();
    const [arg] = f.prisma.memoryOperation.createMany.mock.calls[0]!;
    expect(JSON.stringify(arg)).not.toMatch(/private|run tests/);
    expect(f.producer.enqueue).toHaveBeenCalledExactlyOnceWith(arg.data[0].id);
    expect(await f.process()).toMatchObject({
      kind: 'assistant-turn', sourceId: 'source', audience: { ownerId: userId }, outcome: 'unknown', mode: 'auto',
      signals: { failures: 1, steps: 1, correctionOf: 'previous', skills: [{ id: 'skill', version: new Date(0).toISOString() }] },
    });
    expect(f.prisma.assistantMessage.updateMany).toHaveBeenCalledWith({
      where: { id: 'source', role: 'assistant', thread: { workspaceId, createdBy: userId, privatePackage: false, shares: { none: {} } } },
      data: { skillSignals: f.input.signals },
    });
    expect(f.prisma.assistantMessage.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'source', role: 'assistant', thread: { workspaceId, createdBy: userId, privatePackage: false, shares: { none: {} } } },
    }));
  });

  it('requires verified terminal success and caps even auto at a project proposal', async () => {
    const f = fixture('agent-run');
    f.input.signals = turnSignals([], [], 'check');
    await f.schedule();
    expect(await f.process()).toMatchObject({ audience: { projectId }, mode: 'propose', outcome: 'succeeded' });
    expect(f.prisma.agentRun.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'source', workspaceId, projectId, createdBy: userId, agentKey, status: 'succeeded' },
    }));
    f.access.withinProjectAudience.mockResolvedValue(false);
    expect(await f.process()).toBeNull();
  });

  it('never schedules private, cancelled or cross-project runs', async () => {
    const f = fixture('agent-run');
    f.prisma.agentRun.findFirst.mockResolvedValueOnce({ subjectKey: 'memo:private' }).mockResolvedValueOnce(null);
    await f.schedule();
    await f.schedule();
    f.input.signals.skills[0]!.projectId = 'different';
    await f.schedule();
    expect(f.prisma.memoryOperation.createMany).not.toHaveBeenCalled();
  });

  it('skips disabled learning and retention, and rechecks both after enqueue', async () => {
    const f = fixture();
    f.agent.memoryPolicy.skillLearning = 'off';
    await f.schedule();
    f.agent.memoryPolicy = { skillLearning: 'auto', project: 'all', personal: 'off' };
    await f.schedule();
    expect(f.prisma.memoryOperation.createMany).not.toHaveBeenCalled();
    expect(f.prisma.assistantMessage.updateMany).not.toHaveBeenCalled();
    f.agent.memoryPolicy.personal = 'all';
    await f.schedule();
    f.agent.memoryPolicy.skillLearning = 'propose';
    expect(await f.process()).toMatchObject({ mode: 'propose' });
    f.agent.memoryPolicy.skillLearning = 'off';
    expect(await f.process()).toBeNull();
    f.agent.memoryPolicy.skillLearning = 'auto';
    f.agent.memoryPolicy.personal = 'durable';
    expect(await f.process()).toBeNull();
    f.agent.memoryPolicy.personal = 'off';
    expect(await f.process()).toBeNull();
  });

  it('cancels after sharing, losing project access, forgetting or key revocation', async () => {
    const f = fixture();
    await f.schedule();
    f.prisma.assistantMessage.findFirst.mockResolvedValueOnce(null);
    expect(await f.process()).toBeNull();
    f.access.sessionProject.mockResolvedValueOnce(null);
    expect(await f.process()).toBeNull();
    f.prisma.memoryUnit.findMany.mockResolvedValueOnce([]);
    expect(await f.process()).toBeNull();
    const external = fixture('session');
    await external.schedule();
    external.prisma.apiKey.findFirst.mockResolvedValueOnce(null);
    expect(await external.process()).toBeNull();
    expect(external.prisma.apiKey.findFirst.mock.calls.at(-1)![0].where).toMatchObject({ id: 'key', userId, revokedAt: null });
  });

  it('rejects a substituted document and never sends the original text under durable retention', async () => {
    const f = fixture();
    f.input.durableOnly = true;
    await f.schedule();
    const unit = { id: 'unit', documentId: 'assistant-turn:source', sourceText: 'private', text: 'durable fact' };
    f.prisma.memoryUnit.findMany.mockResolvedValueOnce([{ ...unit, documentId: 'assistant-turn:different' }]).mockResolvedValueOnce([unit]);
    expect(await f.process()).toBeNull();
    expect(f.draft).not.toHaveBeenCalled();
    await f.process();
    expect(f.draft.mock.calls[0]![3]).toEqual([{ id: 'unit', text: 'durable fact' }]);
    expect(f.prisma.memoryUnit.findMany.mock.calls[0]![0].where).toMatchObject({
      workspaceId, bankId: 'bank', createdBy: userId, id: { in: ['unit'] },
    });
  });

  it('discards the candidate if consent is withdrawn during the call', async () => {
    const f = fixture();
    await f.schedule();
    f.draft.mockImplementationOnce(async () => {
      f.agent.memoryPolicy.skillLearning = 'off';
      return { action: 'create' };
    });
    expect(await f.process()).toBeNull();
    expect(f.draft).toHaveBeenCalledOnce();
  });

  it('preserves independent retention choices when an admin opts in', async () => {
    const existing = { updatedAt: new Date(), memoryPolicy: { mode: 'off', project: 'durable' } };
    const upsert = vi.fn();
    const service = new AiAgentsService({ aiAgent: { findUnique: async () => existing, upsert } } as never,
      { invalidate: vi.fn(), resolve: async () => ({ config: {} }) } as never, {} as never, {} as never);
    await service.update(workspaceId, agentKey, { memoryPolicy: { skillLearning: 'propose' } } as never);
    expect(upsert.mock.calls[0]![0].update.memoryPolicy).toEqual({ mode: 'off', personal: 'off', project: 'durable', skillLearning: 'propose' });
  });
});
