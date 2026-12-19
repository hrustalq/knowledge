import type { AgentActivityEvent } from '@knowledge/contracts/observability';

/** Files can arrive out of order. Join by execution and local invocation, never by time. */
export function agentReport(events: AgentActivityEvent[]): string[] {
  if (!events.length) return [];
  const attempts = new Map<string, {
    claimed: boolean; end?: AgentActivityEvent; starts: Set<string>; outcomes: Set<string>; failures: number;
  }>();
  const succeeded = new Set<string>();
  const withFailure = new Set<string>();
  let tools = 0;
  let failed = 0;
  let repeated = 0;
  let truncated = 0;
  for (const e of events) {
    const run = e.workspaceId + '/' + e.runId;
    const key = run + '/' + e.attempt;
    if (!attempts.has(key)) attempts.set(key, { claimed: false, starts: new Set(), outcomes: new Set(), failures: 0 });
    const row = attempts.get(key)!;
    switch (e.phase) {
      case 'claimed':
        if (!row.claimed && e.attempt > 0) repeated++;
        row.claimed = true;
        break;
      case 'truncated':
        truncated++;
        break;
      case 'tool-start':
      case 'model-start':
        if (e.callId) row.starts.add(e.callId);
        break;
      case 'tool':
      case 'model':
        if (e.callId && row.outcomes.has(e.callId)) break;
        if (e.callId) row.outcomes.add(e.callId);
        if (!e.ok) row.failures++;
        if (e.phase === 'tool') {
          tools++;
          if (!e.ok) {
            failed++;
            withFailure.add(run);
          }
        }
        break;
      default:
        row.end = e;
        if (e.phase === 'succeeded') succeeded.add(run);
    }
  }
  let incomplete = 0;
  for (const { claimed, end, starts, outcomes, failures } of attempts.values()) {
    if (!claimed || !end || end.dropped || starts.size !== outcomes.size ||
        (end.calls !== undefined && end.calls !== starts.size) ||
        (end.failures !== undefined && end.failures !== failures) ||
        [...starts].some(id => !outcomes.has(id))) incomplete++;
  }
  return [
    `agent tools failed     ${failed}/${tools}`,
    `successful runs with failed tools  ${[...succeeded].filter(id => withFailure.has(id)).length}/${succeeded.size}`,
    `attempts ${attempts.size}  retries ${repeated}  incomplete ${incomplete}  truncated histories ${truncated}`,
  ];
}
