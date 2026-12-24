import { HttpException, HttpStatus } from '@nestjs/common';
import { Prisma, type AgentRun } from '@prisma/client';
import type { AgentFinding, AgentRunDetails, AgentRunInput } from '@knowledge/contracts';
import { glossaryPriority } from '../../glossary/declared-terms.js';
import { LISTED_PAGE } from '../../common/listed-page.js';
import { t } from '../../i18n/t.js';
import { visibilityWhere } from '../../permissions/access-scope.js';
import type { Principal } from '../../auth/principal.js';
import { type AgentServices, type AgentRunner, type AgentReporter, type AgentRunResult, MAX_FINDINGS, reasonOf, pageScope } from '../agent-services.js';

/** At most one model call per page. */
const MAX_GLOSSARY_PAGES = 15;

export const glossaristRunner: AgentRunner = { key: 'glossarist', run: buildGlossary };

/**
 * Proposes glossary terms across the workspace's pages.
 *
 * This calls the very `GlossaryService.suggest` the settings page calls,
 * which is why GlossaryCoreModule exists: the prompt, the occurrence check
 * that drops ungrounded terms, and the "already defined in this project"
 * lookup are one implementation, not two. Terms are proposed as findings —
 * nothing is written to the glossary, exactly as a background agent never
 * writes. Each finding carries the term itself, so *Add to glossary* is a
 * person's click and not a second model call.
 *
 * Incremental (#74): skip completed revisions and resume partial tables.
 * Pages named on the run are always read from the beginning.
 */
async function buildGlossary(
  svc: AgentServices,
  run: AgentRun,
  _agent: unknown,
  principal: Principal,
  report: AgentReporter,
): Promise<AgentRunResult> {
  const scope = await svc.runScope(run, principal);
  const named = ((run.input ?? {}) as AgentRunInput).documentIds?.length ?? 0;
  const pages = (
    await svc.prisma.document.findMany({
      where: {
        workspaceId: run.workspaceId,
        kind: 'page',
        archivedAt: null,
        ...LISTED_PAGE,
        ...pageScope(run),
        AND: [visibilityWhere(scope)],
      },
      select: { id: true, title: true, category: true, defaultBranch: true, branches: { select: { name: true, headRevisionId: true } } },
      orderBy: [{ lastActivityAt: 'desc' }, { id: 'asc' }],
    })
  )
    .map((p) => ({
      id: p.id,
      title: p.title,
      category: p.category,
      priority: glossaryPriority(p.title, p.category),
      headRevisionId: p.branches.find((b) => b.name === p.defaultBranch)?.headRevisionId ?? null,
    }))
    .filter((p): p is typeof p & { headRevisionId: string } => p.headRevisionId !== null);
  if (pages.length === 0) return { summary: t('agent.curation.noPages'), findings: [] };

  const prior = named ? new Map<string, number | null>() : await glossaryProgress(svc, run.workspaceId, pages.map((p) => p.headRevisionId));
  const documents = pages
    .filter((p) => prior.get(p.headRevisionId) !== null)
    .sort((a, b) => a.priority - b.priority)
    .slice(0, MAX_GLOSSARY_PAGES);
  if (documents.length === 0) return { summary: t('agent.glossary.allScanned'), findings: [] };

  const results: PageResult[] = [];
  const candidates = new Map<string, Candidate>();
  let stopped: string | undefined;
  for (const [at, doc] of documents.entries()) {
    // Finish the definition pages and any explicit selection. Avoid spending
    // further calls on general pages once we have a full review.
    if (!named && doc.priority === 2 && candidates.size >= MAX_FINDINGS) break;
    await report({ stage: 'terms', progress: at / documents.length });
    try {
      const res = await svc.glossary.suggest(
        { workspaceId: run.workspaceId, documentId: doc.id, title: doc.title },
        principal,
        { revisionId: doc.headRevisionId, category: doc.category, offset: prior.get(doc.headRevisionId) ?? 0 },
      );
      if (!res.enabled) {
        stopped = t('agent.glossary.disabled');
        break;
      }
      results.push({ doc, res });
      collect(candidates, { doc, res });
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() === HttpStatus.TOO_MANY_REQUESTS) {
        stopped = t('agent.glossary.budgetSpent', { pages: t('agent.count.pages', { count: results.length }) });
        break;
      }
      if (await svc.stopsPass(error, report)) break;
      svc.logger.warn(`Glossarist could not scan "${doc.title}": ${String(error)}`);
      await report({ warning: t('agent.warning.pageNotScanned', { title: doc.title, error: reasonOf(error) }) });
    }
  }

  const findings = [...candidates.values()]
    .sort((a, b) => a.rank - b.rank)
    .slice(0, MAX_FINDINGS)
    .map(({ finding }) => finding);
  const details = progress(results, findings);
  const count = t('agent.count.pages', { count: results.length });
  const summary = findings.length
    ? t('agent.glossary.summary', { pages: count, terms: t('agent.count.terms', { count: findings.length }) })
    : t('agent.glossary.nothingNew', { pages: count });
  return { summary: stopped ?? summary, findings, details };
}

interface PageResult {
  doc: { id: string; title: string; headRevisionId: string };
  res: Awaited<ReturnType<AgentServices['glossary']['suggest']>>;
}

interface Candidate {
  rank: number;
  finding: AgentFinding;
}

/** Take each page's first term before its second. For shared terms, keep the
 * higher-priority definition, the best rank and all same-project citations. */
function collect(candidates: Map<string, Candidate>, { doc, res }: PageResult) {
  let rank = 0;
  for (const s of res.suggestions) {
    if (s.existingTermId) continue;
    const key = s.term.toLowerCase();
    const existing = candidates.get(key);
    if (existing) {
      const finding = existing.finding;
      if (finding.term?.projectId !== res.projectId || finding.documentIds.includes(doc.id)) continue;
      finding.documentIds.push(doc.id);
      finding.documentTitles.push(doc.title);
      existing.rank = Math.min(existing.rank, rank);
    } else {
      const seen = t('agent.glossary.seenOn', { count: s.occurrences, title: doc.title });
      const aliases = s.aliases.length ? t('agent.glossary.aliases', { list: s.aliases.join(', ') }) : '';
      const finding: AgentFinding = {
        kind: 'gap',
        severity: 'info',
        title: s.term,
        detail: `${s.definition}\n\n${seen} ${aliases}`.trimEnd(),
        documentIds: [doc.id],
        documentTitles: [doc.title],
      };
      if (res.projectId) finding.term = { term: s.term, aliases: s.aliases, definition: s.definition, projectId: res.projectId };
      candidates.set(key, { rank, finding });
    }
    rank++;
  }
}

function progress(results: PageResult[], findings: AgentFinding[]): AgentRunDetails | undefined {
  if (!results.length) return undefined;
  const shown = new Set(findings.map((f) => f.title.toLowerCase()));
  const offsets: Record<string, number> = {};
  const scanned: string[] = [];
  for (const { doc, res } of results) {
    const missed = res.suggestions.findIndex((s) => !shown.has(s.term.toLowerCase()));
    const next = res.rows?.[missed] ?? res.nextRow;
    if (next === undefined) scanned.push(doc.headRevisionId);
    else offsets[doc.headRevisionId] = next;
  }
  const details: AgentRunDetails = { glossaryScanned: scanned };
  if (Object.keys(offsets).length) details.glossaryOffsets = offsets;
  return details;
}

/** A completed revision wins over any earlier partial read. Only explicit
 * definitions have stable row numbers across calls for the same revision. */
async function glossaryProgress(svc: AgentServices, workspaceId: string, revisionIds: string[]) {
  const rows = await svc.prisma.$queryRaw<Array<{ id: string; offset: number | null }>>(Prisma.sql`
    WITH runs AS (
      SELECT details FROM agent_runs
       WHERE workspace_id = ${workspaceId}::uuid AND agent_key = 'glossarist' AND status = 'succeeded'
    ), progress AS (
      SELECT jsonb_array_elements_text(details -> 'glossaryScanned') AS id, NULL::int AS pos FROM runs
      UNION ALL
      SELECT key, value::int FROM runs, jsonb_each_text(details -> 'glossaryOffsets')
    )
    SELECT id, CASE WHEN bool_or(pos IS NULL) THEN NULL ELSE max(pos) END AS "offset"
      FROM progress WHERE id = ANY(${revisionIds}::text[]) GROUP BY id`);
  return new Map(rows.map(({ id, offset }) => [id, offset]));
}
