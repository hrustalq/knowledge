import { randomUUID } from 'node:crypto';
import { ACTIVE_RUNS_PAGE } from '@knowledge/contracts';
import { AgentRunsService } from '../src/ai/ai-agents.service.js';
import { DEV_PRINCIPAL } from '../src/auth/principal.js';
import { systemScope } from '../src/permissions/access-scope.js';
import { createPrismaService } from '../src/prisma/prisma.service.js';

// Exercise the real privateRunWhere, subject ACL and reverse step lookup together.
it('pages visible activity, including step 201 but never another attempt or a hidden blocker', async () => {
  if (!process.env.DATABASE_URL) process.loadEnvFile('.env');
  const db = createPrismaService();
  const workspaceId = randomUUID();
  const createdBy = randomUUID();
  const viewer = { ...DEV_PRINCIPAL, mode: 'session' as const, isAdmin: false, userId: createdBy };
  const page = randomUUID();
  const projectId = randomUUID();
  const scope = { ...systemScope(workspaceId), userId: createdBy, bypass: false, denied: new Set([page]) };
  const service = new AgentRunsService(db, { choices: async () => [{ key: 'reviewer', name: 'Reviewer' }] } as never, {} as never, {} as never,
    {} as never, { scopeFor: async () => scope } as never);
  const subjectKey = 'note:' + randomUUID();
  const secret = 'SENTINEL';
  const base = { workspaceId, createdBy, agentKey: 'reviewer', input: { note: secret }, error: secret, stage: secret };
  const runId = randomUUID();
  const queued = randomUUID();
  const other = randomUUID();
  try {
    await db.project.create({ data: { id: projectId, workspaceId, name: 'Activity' } });
    await db.document.create({ data: { id: page, projectId, workspaceId, title: secret, restrictedBy: [page] } });
    await db.agentRun.createMany({ data: [
      { ...base, id: runId, status: 'running', subjectKey: 'doc:' + page, model: 'current', attempt: 1 },
      { ...base, id: other, status: 'running', stage: 'searching', model: secret, promptHash: 'final' },
      { ...base, id: queued, status: 'pending', subjectKey, model: secret },
      { ...base, status: 'running', subjectKey, createdBy: randomUUID(), agentKey: secret },
      ...['succeeded', 'failed', 'cancelled'].map(status => ({ ...base, status })),
      ...Array.from({ length: ACTIVE_RUNS_PAGE }, () => ({ ...base, status: 'pending', createdAt: new Date(0) })),
    ] });
    const step = { workspaceId, runId, attempt: 1, kind: 'tool', args: secret, output: secret };
    await db.agentRunStep.createMany({ data: Array.from({ length: 200 }, () => ({ ...step, name: secret })) });
    await db.agentRunStep.create({ data: { ...step, name: 'search_knowledge' } });
    await db.agentRunStep.create({ data: { ...step, attempt: 0, name: 'read_document' } });
    await db.agentRunStep.create({ data: { ...step, runId: other, attempt: 0, name: secret } });

    const total = ACTIVE_RUNS_PAGE + 3;
    expect(await service.active(workspaceId, viewer)).toEqual({ total, offset: 0, runs: [] });
    const first = await service.active(workspaceId, viewer, 0);
    expect(first.total).toBe(total);
    expect(first.runs).toHaveLength(ACTIVE_RUNS_PAGE);
    expect(first.runs.find(r => r.id === queued)).toMatchObject({ queuedBehind: null, stage: null, model: null });
    expect(first.runs.find(r => r.id === runId)).toMatchObject({
      subjectTitle: null, stage: null, model: 'current', action: { kind: 'tool', name: 'search_knowledge', ok: true },
    });
    expect(first.runs.find(r => r.id === other)).toMatchObject({ stage: 'searching', action: { name: null }, model: null });
    expect(JSON.stringify(first)).not.toContain(secret);
    const last = await service.active(workspaceId, viewer, ACTIVE_RUNS_PAGE);
    expect(last.runs).toHaveLength(3);
    expect(new Set([...first.runs, ...last.runs].map(r => r.id)).size).toBe(total);

    await db.agentRun.update({ where: { id: queued }, data: { subjectKey: 'doc:' + page } });
    await db.agentRun.update({ where: { id: runId }, data: { attempt: 2, model: null } });
    const retry = await service.active(workspaceId, viewer, 0);
    expect(retry.runs.find(r => r.id === queued)?.queuedBehind).toEqual({ agentName: 'Reviewer' });
    expect(retry.runs.find(r => r.id === runId)).toMatchObject({ action: null, model: null });
  } finally {
    await db.agentRun.deleteMany({ where: { workspaceId } });
    await db.document.deleteMany({ where: { workspaceId } });
    await db.project.deleteMany({ where: { workspaceId } });
    await db.$disconnect();
  }
});
