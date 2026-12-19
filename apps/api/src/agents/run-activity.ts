import { ASSISTANT_TOOL_NAMES, type AgentRunStepKind } from '@knowledge/contracts';
import type { AgentRun, Prisma } from '@prisma/client';
import { currentTrace, emitBacktest, startTrace } from '@knowledge/observability';
import type { AgentActivityEvent } from '@knowledge/contracts/observability';
import { PRODUCT_VERSION } from '../config/version.js';
import type { PrismaService } from '../prisma/prisma.service.js';

const tools = new Set<string>(ASSISTANT_TOOL_NAMES);
const operations = new Set(['agent', 'audit', 'chat', 'community', 'component-draft', 'contradiction', 'lint',
  'memo', 'note-audit', 'source-judge', 'test-fixture-ranking', 'test-suite']);

export function publicOperation(kind: AgentRunStepKind, name?: string | null): string | null {
  if (!name) return null;
  if (kind === 'tool' || kind === 'tool-start') return tools.has(name) ? name : null;
  if (kind === 'model' || kind === 'model-start') return operations.has(name) ? name : null;
  return null;
}

type Run = Pick<AgentRun, 'id' | 'attempt' | 'workspaceId'>;

export function measureRun(row: Run, data: Pick<AgentActivityEvent, 'phase'> &
  Partial<Pick<AgentActivityEvent, 'durationMs' | 'operation' | 'ok' | 'round' | 'schemaHash' | 'promptHash' | 'callId' | 'errorCode' | 'resultCount' | 'calls' | 'failures' | 'dropped'>>) {
  const { traceId, source } = currentTrace() ?? startTrace('job');
  emitBacktest({
    kind: 'agent.activity', ts: new Date().toISOString(), traceId, source, build: PRODUCT_VERSION,
    workspaceId: row.workspaceId, runId: row.id, attempt: row.attempt, durationMs: 0, ...data,
  });
}

/** Commit an attempt boundary only with the guarded transition that won it. */
export function transitionRun(
  prisma: PrismaService,
  row: Run,
  kind: Extract<AgentRunStepKind, 'claimed' | 'requeued' | 'exhausted' | 'failed' | 'succeeded' | 'cancelled'>,
  change: Prisma.AgentRunUpdateManyArgs,
  totals?: { promptHash?: string; durationMs: number; calls: number; failures: number; dropped: number },
) {
  return prisma.withTransaction(async () => {
    const result = await prisma.agentRun.updateMany({
      ...change, where: { ...change.where, id: row.id, attempt: row.attempt },
    });
    if (result.count) {
      await prisma.agentRunStep.create({
        data: { workspaceId: row.workspaceId, runId: row.id, attempt: row.attempt, kind },
      });
      prisma.onCommit(async () => measureRun(row, { phase: kind, ...totals }));
    }
    return result;
  });
}
