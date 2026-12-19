import { UUID_RE, type AgentRunInput, type NotificationAgentRun } from '@knowledge/contracts';
import { BUILT_IN_AGENT_DEFAULTS } from '../agents/built-in-agents.js';
import { mayReadRun, MEMO_RUN_PREFIX, RESTRICTED_RUN_PREFIX } from '../ai/run-privacy.js';
import type { Principal } from '../auth/principal.js';
import { t } from '../i18n/t.js';
import { NOTE_RUN_PREFIX } from '../notes/notes.constants.js';
import { canSeeProject, visibilityWhere, type AccessScope } from '../permissions/access-scope.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/** Some lock keys identify deliveries or hashes. Only resource ids may lead to display text. */
function subjects(key: string | null, input: AgentRunInput): string[] {
  const keys = new Set<string>();
  if (key?.startsWith('mr:') && input.event?.source === 'repo.pull-request.opened') {
    keys.add(key.replace('mr:', 'item:'));
  } else if (key?.startsWith('issue:')) {
    keys.add(key.replace('issue:', 'item:'));
  } else if (key?.startsWith('api-drift:')) {
    keys.add(key.replace('api-drift:', 'doc:'));
  } else if (key && !/^(webhook|component|api-test-suite|api-fixture-ranking):/.test(key)) {
    keys.add(key);
  }
  if (input.lint) keys.add('mr:' + input.lint.mergeRequestId);
  if (input.issueId) keys.add('report:' + input.issueId);
  for (const id of [
    input.apiSpecDocumentId, input.apiTestSuite?.documentId, input.apiFixtureRanking?.documentId,
    input.sourceChange?.documentId, input.event?.documentId, ...(input.documentIds ?? []),
  ]) {
    if (id) keys.add('doc:' + id);
  }
  if (input.connectorId) keys.add('connector:' + input.connectorId);
  return [...keys];
}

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
  const runs = rows.filter((r) => mayReadRun(r, principal)).map((r) => {
    const keys = subjects(r.subjectKey, (r.input ?? {}) as AgentRunInput);
    return { ...r, keys };
  });
  if (!runs.length) return result;

  const keys = new Set(runs.flatMap((r) => r.keys));
  const idsFor = (prefix: string) => [...keys].filter((k) => k.startsWith(prefix))
    .map((k) => k.slice(prefix.length)).filter((id) => UUID_RE.test(id));
  const mr = idsFor('mr:');
  const reports = idsFor('report:');
  const items = idsFor('item:');
  const connectors = idsFor('connector:');
  const projects = idsFor(RESTRICTED_RUN_PREFIX);
  const memos = idsFor(MEMO_RUN_PREFIX);
  const notes = idsFor(NOTE_RUN_PREFIX);
  const visible = { workspaceId, ...visibilityWhere(scope) };
  const project = { select: { id: true, restricted: true } };
  const [agents, requests, issues, workItems, repos, restricted, recordings, personal] = await Promise.all([
    db.aiAgent.findMany({
      where: { workspaceId, key: { in: [...new Set(runs.map((r) => r.agentKey))] } },
      select: { key: true, name: true },
    }),
    mr.length ? db.mergeRequest.findMany({
      where: { id: { in: mr }, document: visible }, select: { id: true, title: true },
    }) : [],
    reports.length ? db.knowledgeIssue.findMany({
      where: { workspaceId, id: { in: reports } }, select: { id: true, documentId: true },
    }) : [],
    items.length ? db.connectorWorkItem.findMany({
      where: { workspaceId, id: { in: items } },
      select: { id: true, title: true, documentId: true, connector: { select: { project } } },
    }) : [],
    connectors.length ? db.connector.findMany({
      where: { workspaceId, id: { in: connectors } }, select: { id: true, name: true, project },
    }) : [],
    projects.length ? db.project.findMany({
      where: { workspaceId, id: { in: projects } }, select: { id: true, name: true, restricted: true },
    }) : [],
    memos.length ? db.memo.findMany({
      where: { workspaceId, id: { in: memos }, createdBy: principal.isAdmin ? undefined : principal.userId },
      select: { id: true, title: true },
    }) : [],
    // A personal note can be audited in several workspaces. Only its owner can name it.
    notes.length ? db.note.findMany({
      where: { id: { in: notes }, ownerId: principal.userId }, select: { id: true, title: true },
    }) : [],
  ]);
  const pages = new Set(idsFor('doc:'));
  for (const row of [...issues, ...workItems]) if (row.documentId) pages.add(row.documentId);
  const documents = pages.size ? await db.document.findMany({
    where: { ...visible, id: { in: [...pages] } }, select: { id: true, title: true },
  }) : [];
  const titles = new Map<string, string>();
  for (const d of documents) titles.set('doc:' + d.id, d.title);
  for (const m of requests) titles.set('mr:' + m.id, m.title);
  for (const i of issues) {
    const title = titles.get('doc:' + i.documentId);
    if (title) titles.set('report:' + i.id, title);
  }
  for (const i of workItems) {
    if (canSeeProject(scope, i.connector.project) && (!i.documentId || titles.has('doc:' + i.documentId))) {
      titles.set('item:' + i.id, i.title);
    }
  }
  for (const c of repos) if (canSeeProject(scope, c.project)) titles.set('connector:' + c.id, c.name);
  for (const p of restricted) if (canSeeProject(scope, p)) titles.set(RESTRICTED_RUN_PREFIX + p.id, p.name);
  for (const m of recordings) titles.set(MEMO_RUN_PREFIX + m.id, m.title);
  for (const n of personal) titles.set(NOTE_RUN_PREFIX + n.id, n.title);

  const names = new Map(agents.map((a) => [a.key, a.name]));
  for (const run of runs) {
    if (run.keys.some((key) => !titles.has(key))) continue;
    const { status, agentKey } = run;
    if (status !== 'succeeded' && status !== 'failed' && status !== 'cancelled') continue;
    const base = BUILT_IN_AGENT_DEFAULTS[agentKey as keyof typeof BUILT_IN_AGENT_DEFAULTS];
    const [first, second] = run.keys;
    const multiPage = first?.startsWith('doc:') && second?.startsWith('doc:');
    result.set(run.id, {
      agentName: names.get(agentKey)?.trim() || (base ? t(base.name) : null),
      subjectTitle: first && !multiPage ? titles.get(first) ?? null : null,
      startedAt: (run.startedAt ?? run.createdAt).toISOString(),
      status,
      findingCount: status === 'succeeded' && Array.isArray(run.findings) ? run.findings.length : 0,
      hasWarnings: Array.isArray(run.warnings) && run.warnings.length > 0,
    });
  }
  return result;
}
