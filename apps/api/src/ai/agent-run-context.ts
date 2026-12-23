import { AsyncLocalStorage } from 'node:async_hooks';
import type { ReasoningEffort } from '@knowledge/contracts';
import type { AgentActivityEvent } from '@knowledge/contracts/observability';

/**
 * The background agent run the current code is executing for (#305).
 *
 * Opened once by `AgentExecutor.run`, so every model call a run makes, through
 * whichever service makes it (the glossarist calls the settings page's
 * `suggest`), is attributed to the run without threading two ids through every
 * `AiCallContext`. `AiUsageService.record` reads it. Outside a run it is
 * undefined and the usage row stays unattributed, which is the truth.
 */
export interface AgentRunContext {
  agentKey: string;
  effort?: ReasoningEffort | null;
  tools?: readonly string[];
  agentRunId: string;
  /** Bound to the current execution, even if another attempt takes the same run ID. */
  log?: AgentRunLog;
  /** The one project the run is about (#927), from `projectOfRun`; null when it names none or several. */
  projectId?: string | null;
}

const store = new AsyncLocalStorage<AgentRunContext>();

export function withAgentRun<T>(ctx: AgentRunContext, fn: () => T): T {
  return store.run(ctx, fn);
}

export function currentAgentRun(): AgentRunContext | undefined {
  return store.getStore();
}

/** One step of a run's log (#1247), as a call reports it; the processor truncates, stamps and writes it. */
export interface AgentRunStepInput {
  kind: 'model-start' | 'tool-start' | 'model' | 'tool' | 'warning' | 'truncated';
  callId?: string;
  round?: number;
  schemaHash?: string;
  name?: string;
  args?: string;
  output?: string;
  sources?: Array<{ documentId: string; title: string }>;
  ok?: boolean;
  tokens?: number;
  durationMs?: number;
  errorCode?: AgentActivityEvent['errorCode'];
}

/**
 * A run's step log and its stop line (#1247), owned by the processor for the
 * same reason the reporter is: only it knows whether this execution still owns
 * the row. Every model and tool call of a run goes through `AgentServices.client`,
 * which asks `live` before the call and appends a step after it.
 */
export interface AgentRunLog {
  /** Appends one step. Never throws; one that cannot land means the run is no longer ours. */
  step(step: AgentRunStepInput): Promise<void>;
  /** Whether the run is still this execution's — false once a person cancelled it or the sweeper re-queued it. */
  live(callModel?: string): Promise<boolean>;
  /** Aborted once `live` has said no: a tool loop in flight stops at its next round. */
  signal: AbortSignal;
  /** Called only after this execution wins the guarded success write. */
  remember?: () => void;
  promptHash?: string;
  counts?: { steps: number; failures: number; calls: number; dropped: number };
}
