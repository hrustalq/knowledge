import type { NotificationAgentRun } from '@knowledge/contracts';
import { mayReadRun } from '../ai/run-privacy.js';
import { runTitles } from '../ai/run-titles.js';
import type { Principal } from '../auth/principal.js';
import type { AccessScope } from '../permissions/access-scope.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/** Resolve one inbox page, with at most one lookup per subject kind. */
export async function notificationRuns(
  db: PrismaService,
  scope: AccessScope,
  principal: Principal,
  ids: string[],
): Promise<Map<string, NotificationAgentRun>> {
  const result = new Map<string, NotificationAgentRun>();
  if (scope.guest || !ids.length) return result;
  const { workspaceId } = scope;
  const rows = await db.agentRun.findMany({
    where: { workspaceId, id: { in: [...new Set(ids)] } },
    select: {
      id: true, subjectKey: true, createdBy: true, agentKey: true, status: true,
      startedAt: true, createdAt: true, input: true, findings: true, warnings: true,
    },
  });
  const runs = rows.filter((r) => mayReadRun(r, principal));
  if (!runs.length) return result;
  const titles = await runTitles(db, scope, principal, runs);
  for (const run of runs) {
    const resolved = titles.get(run.id);
    if (!resolved?.visible) continue;
    const { status } = run;
    if (status !== 'succeeded' && status !== 'failed' && status !== 'cancelled') continue;
    result.set(run.id, {
      ...resolved.title,
      status,
      findingCount: status === 'succeeded' && Array.isArray(run.findings) ? run.findings.length : 0,
      hasWarnings: Array.isArray(run.warnings) && run.warnings.length > 0,
    });
  }
  return result;
}
