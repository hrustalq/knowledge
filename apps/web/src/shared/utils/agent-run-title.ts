import type { NotificationAgentRun } from '@knowledge/contracts'
import { formatDateTime } from './format'

/** Shared by run surfaces. A subject name must come from the authorized read. */
export function agentRunTitle(
  run: Pick<NotificationAgentRun, 'agentName' | 'subjectTitle' | 'startedAt'>,
  fallback: string,
): string {
  return `${run.agentName?.trim() || fallback} · ${run.subjectTitle?.trim() || formatDateTime(run.startedAt)}`
}
