import { AGENT_OUTCOME_MIN_RUNS, type SkillUsage } from '@knowledge/contracts';
import type { AiSkill, PersonalSkill } from '@prisma/client';
import { FINDINGS, FINDING_MR, outcomeCaseSql } from '../ai/agent-outcomes.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';

export const DAY = 86_400_000;
export const EMPTY_USAGE: SkillUsage = { uses: 0, accepted: 0, failed: 0, corrections: 0, unknown: 0, lastUsed: null };
export type LiveSkill = AiSkill | PersonalSkill;

/** Only aggregate events for a single authorized skill. Count each run once,
 * even with multiple findings. A correction is independent of the vote. */
export async function skillUsage(db: PrismaService, skill: LiveSkill, now: Date) {
  const { workspaceId, id } = skill;
  const match = JSON.stringify([{ id }]);
  const rows = await db.$queryRaw<(Omit<SkillUsage, 'lastUsed' | 'unknown'> & { version: Date; lastUsed: Date })[]>`
    WITH events AS (
      SELECT skill_version AS version, created_at AS used, 'pending' AS outcome, false AS corrected
        FROM mcp_tool_calls
       WHERE workspace_id = ${workspaceId}::uuid AND skill_id = ${id}::uuid AND skill_version IS NOT NULL
         AND ok AND tool = 'knowledge_load_skill'
      UNION ALL
      SELECT (s->>'version')::timestamptz, m.created_at, ${outcomeCaseSql('answer', now)},
             EXISTS (SELECT 1 FROM assistant_messages c WHERE c.thread_id = m.thread_id
                       AND c.skill_signals->>'correctionOf' = m.id::text)
        FROM assistant_messages m JOIN assistant_threads t ON t.id = m.thread_id
        CROSS JOIN LATERAL jsonb_array_elements(m.skill_signals->'skills') s
        LEFT JOIN answer_feedback af ON af.message_id = m.id AND af.created_by = t.created_by
          AND af.workspace_id = t.workspace_id AND af.kind = 'vote'
       WHERE t.workspace_id = ${workspaceId}::uuid AND NOT t.private_package AND s->>'id' = ${id}
         AND m.skill_signals @> ${JSON.stringify({ skills: [{ id }] })}::jsonb
      UNION ALL
      SELECT (s->>'version')::timestamptz, r.created_at,
             CASE WHEN r.status = 'failed' THEN 'failed'
                  WHEN bool_or(${outcomeCaseSql('finding', now)} = 'dismissed') THEN 'failed'
                  WHEN count(f.finding) > 0 AND bool_and(${outcomeCaseSql('finding', now)} = 'accepted') THEN 'accepted'
                  ELSE 'pending' END, false
        FROM agent_runs r CROSS JOIN LATERAL jsonb_array_elements(r.applied_skills) s
        LEFT JOIN LATERAL ${FINDINGS} AS f(finding) ON true
        ${FINDING_MR}
       WHERE r.workspace_id = ${workspaceId}::uuid AND r.status IN ('succeeded', 'failed')
         AND r.applied_skills @> ${match}::jsonb AND s->>'id' = ${id}
       GROUP BY r.id, s
    )
    SELECT version, count(*)::int AS uses, max(used) AS "lastUsed",
           count(*) FILTER (WHERE outcome = 'accepted')::int AS accepted,
           count(*) FILTER (WHERE outcome IN ('failed', 'downvoted'))::int AS failed,
           count(*) FILTER (WHERE corrected)::int AS corrections
      FROM events GROUP BY version`;
  return new Map(rows.map(({ version, lastUsed, ...counts }) => [version.toISOString(), {
    ...counts, lastUsed: lastUsed.toISOString(), unknown: counts.uses - counts.accepted - counts.failed,
  }]));
}

export function flagFor(now: Date, revision: Date, current: SkillUsage, previous?: SkillUsage) {
  const known = current.accepted + current.failed;
  if (previous && known >= AGENT_OUTCOME_MIN_RUNS) {
    const before = previous.accepted + previous.failed;
    // Compare the twenty percentage point drop as integers, including the exact boundary.
    if (before >= AGENT_OUTCOME_MIN_RUNS &&
        5 * (previous.accepted * known - current.accepted * before) >= known * before) return 'regression';
  }
  const last = current.lastUsed ? Date.parse(current.lastUsed) : revision.getTime();
  return now.getTime() - last >= 90 * DAY ? 'stale' : null;
}

function steps(text: string) {
  return new Set(text.toLowerCase().split('\n').filter(line => /^\d+\. /.test(line))
    .map(line => line.replace(/^\d+\. /, '').trim()).filter(Boolean));
}

/** Compare only older peers in exactly the same audience. Two shared steps
 * and 80% coverage of both procedures keep common boilerplate out. */
export async function overlapWith(db: PrismaService, skill: LiveSkill) {
  const own = steps(skill.instructions);
  if (own.size < 2) return null;
  const where = {
    workspaceId: skill.workspaceId, curation: { notIn: ['archived', 'pinned'] },
    OR: [{ createdAt: { lt: skill.createdAt } }, { createdAt: skill.createdAt, id: { lt: skill.id } }],
  };
  // ponytail: 50 older peers per audience, index normalized steps if larger rosters miss matches.
  const args = { select: { name: true, instructions: true }, take: 50, orderBy: { id: 'asc' } } as const;
  const peers = 'ownerId' in skill
    ? await db.personalSkill.findMany({ ...args, where: { ...where, ownerId: skill.ownerId } })
    : await db.aiSkill.findMany({ ...args, where: {
      ...where, projectId: skill.projectId, kind: 'skill', enabled: true, source: 'generated', blueprintId: null,
    } });
  for (const peer of peers) {
    const other = steps(peer.instructions);
    const common = [...own].filter(step => other.has(step)).length;
    if (common >= 2 && common >= 0.8 * Math.max(own.size, other.size)) return peer.name;
  }
  return null;
}
