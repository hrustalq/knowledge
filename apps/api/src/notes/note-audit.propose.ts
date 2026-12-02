import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { AgentFinding, AgentFindingKind, NoteAuditFinding, NoteSegment } from '@knowledge/contracts';
import { AgentFindingsService } from '../ai/agent-findings.service.js';
import { AccessService } from '../auth/access.service.js';
import type { Principal } from '../auth/principal.js';
import { Ticker } from '../common/ticker.js';
import { asLocale } from '../i18n/locale.js';
import { t, withLocale } from '../i18n/t.js';
import { canSeeProject } from '../permissions/access-scope.js';
import { PermissionService } from '../permissions/permission.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { readAuditDetails } from './note-audit.persist.js';
import { transcriptOf } from './notes.service.js';

const SWEEP_INTERVAL_MS = 30_000;
const BATCH = 20;
/** The house `detail` cap a memo proposal gets too. */
const MAX_DETAIL_CHARS = 2_000;

/** One row of the due query: a settled pass, the workspace it ran in, and the note it read. */
interface DueRun {
  id: string;
  workspace_id: string;
  note_id: string;
}

/** One generic finding to materialise, and the audit entry it came from. */
export interface NoteProposal {
  /** The entry's position in `details.noteAudit.findings` — what `draft` re-reads for the note line. */
  findingIndex: number;
  finding: AgentFinding;
}

/** The two note kinds that can become a page proposal, and the generic kind each maps to. */
const PROPOSABLE: Record<string, { kind: AgentFindingKind; title: string; severity: 'warning' | 'info' }> = {
  contradiction: { kind: 'contradiction', title: 'agent.noteAudit.proposalTitleContradiction', severity: 'warning' },
  'stale-reference': { kind: 'stale', title: 'agent.noteAudit.proposalTitleStale', severity: 'info' },
};

/**
 * The generic findings a filed note's audit may propose (#1440, phase 3.5 of
 * docs/features/88 § Cross-workspace audit).
 *
 * Only `contradiction` and `stale-reference` qualify: `propose` rewrites
 * exactly one cited page, so a finding has to cite a page *and* claim the
 * page's text is wrong. `relevant` is agreement, a `resource` is a link (often
 * with no page) and a `gap` names no page at all — casting any of them into the
 * generic finding kind would be a proposal nobody asked for.
 *
 * The projection is deliberately **note-free**: it carries the page's title and
 * the page's own verbatim quote, never a line of the note's transcript, its
 * title or its id. A merge request is readable by everyone who may view the
 * page, and a note appears in no workspace surface. The note line travels
 * separately, to the drafter only (`AgentFindingsService`'s evidence path).
 *
 * A finding whose note line cannot be resolved (no segment with that index, or
 * empty text) is not projected: the drafter would be asked to fix a page
 * against nothing.
 */
export function buildNoteProposals(input: {
  findings: readonly NoteAuditFinding[];
  transcript: readonly NoteSegment[] | null;
  /** The pages this passed read that still live in its workspace, id → title. */
  pages: ReadonlyMap<string, string>;
  translate: (key: string, args?: Record<string, unknown>) => string;
}): NoteProposal[] {
  const byIndex = new Map((input.transcript ?? []).map((segment) => [segment.i, segment]));
  const proposals: NoteProposal[] = [];
  input.findings.forEach((finding, findingIndex) => {
    const target = PROPOSABLE[finding.kind];
    if (!target) return;
    const page = finding.documentId ? input.pages.get(finding.documentId) : undefined;
    if (!finding.documentId || page === undefined) return;
    const line = byIndex.get(finding.segmentIndex);
    if (!line || line.text.trim() === '') return;
    const quote = finding.quote?.trim() ? blockquote(finding.quote.trim()) : '';
    const detail = `${input.translate('agent.noteAudit.proposalDetail')}${quote ? `\n\n${quote}` : ''}`;
    proposals.push({
      findingIndex,
      finding: {
        kind: target.kind,
        severity: target.severity,
        title: input.translate(target.title, { page }),
        detail: detail.slice(0, MAX_DETAIL_CHARS),
        documentIds: [finding.documentId],
        documentTitles: [page],
      },
    });
  });
  return proposals;
}

/** A page's own words, as a markdown blockquote — the one thing a proposal may quote. */
function blockquote(text: string): string {
  return text
    .split('\n')
    .map((line) => `> ${line}`.trimEnd())
    .join('\n');
}

/**
 * Opens a filed note's page findings as merge requests (#1440, phase 3.5),
 * `MemoPublishSweeper`'s shape for its reasons: opening one needs
 * `AgentFindingsService`, which never loads in the worker, and it happens as
 * the note's owner, whose principal can be rebuilt here and whose edit on the
 * page is checked again at open time. It is API-only — `NotesCoreModule` is
 * loaded by the API *and* the MCP process, and a sweeper there would tick
 * twice.
 *
 * **What is due** is one settled pass per (note, workspace): the latest
 * succeeded `note-auditor` run of that workspace, whose `details` carry
 * findings and no `proposals` marker. That is the set the note currently
 * shows — 3.4 replaced each workspace's `note_findings` from its latest
 * succeeded pass, and an older pass's findings were superseded. The query is
 * self-draining: the marker removes the row.
 *
 * **Filing is the consent.** An unfiled note (`workspace_id` or `project_id`
 * null), or a filed project its owner can no longer open, contributes nothing —
 * checked at pass time, not when the note was filed, so the doc's “re-checked
 * at each pass” reaches the proposal too. A failing gate writes no marker: a
 * note filed later may still propose from the set its owner sees.
 *
 * **One pass per run.** The marker is the claim, written *before* the first
 * merge request: it carries the projection-index → audit-entry map that the
 * drafter re-reads for the note line, so a marker written after the loop would
 * leave every automatic proposal without its claim. A second API instance that
 * loses that guarded write opens nothing; the final `opened` count is written
 * back under the same `at`. A refusal or a failure is one log line and does not
 * abort the rest — the finding keeps its Propose button, which the owner may
 * still press (`POST /v1/agents/runs/:id/findings/:index/propose`).
 *
 * Nothing auto-merges and nothing is written to a page.
 */
@Injectable()
export class NoteProposalSweeper implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NoteProposalSweeper.name);
  private readonly ticker = new Ticker(this.logger);

  constructor(
    private readonly prisma: PrismaService,
    private readonly findings: AgentFindingsService,
    private readonly access: AccessService,
    private readonly permissions: PermissionService,
  ) {}

  onModuleInit(): void {
    this.ticker.every(SWEEP_INTERVAL_MS, () => this.sweep());
  }

  onModuleDestroy(): void {
    this.ticker.stop();
  }

  async sweep(): Promise<void> {
    return this.ticker.exclusive(async () => {
      const due = await this.prisma.$queryRaw<DueRun[]>`
        SELECT r.id, r.workspace_id, n.id AS note_id
          FROM agent_runs r
          JOIN notes n ON r.subject_key = 'note:' || n.id::text
         WHERE r.agent_key = 'note-auditor'
           AND r.status = 'succeeded'
           AND n.workspace_id IS NOT NULL
           AND n.project_id IS NOT NULL
           AND jsonb_array_length(COALESCE(r.details -> 'noteAudit' -> 'findings', '[]'::jsonb)) > 0
           AND r.details -> 'noteAudit' -> 'proposals' IS NULL
           AND r.id = (
             SELECT r2.id FROM agent_runs r2
              WHERE r2.subject_key = r.subject_key AND r2.workspace_id = r.workspace_id
                AND r2.agent_key = 'note-auditor' AND r2.status = 'succeeded'
              ORDER BY r2.finished_at DESC NULLS LAST, r2.id DESC
              LIMIT 1
           )
         ORDER BY r.finished_at ASC NULLS LAST
         LIMIT ${BATCH}
      `;
      for (const row of due) {
        // One bad run is a log line: the rest of the batch still proposes, and
        // the row keeps its findings for the owner's own Propose button.
        await this.pass(row).catch((error: unknown) =>
          this.logger.warn(`Note run ${row.id} was not proposed: ${(error as Error).message}`),
        );
      }
    });
  }

  /** The filing gate, then one run's proposals, in the owner's language. */
  private async pass(due: DueRun): Promise<void> {
    // Re-read, not the query's copy: unfiling a note between the read and the
    // pass withdraws the consent the query matched on.
    const note = await this.prisma.note.findUnique({
      where: { id: due.note_id },
      select: { ownerId: true, workspaceId: true, projectId: true, locale: true, transcript: true },
    });
    if (!note?.workspaceId || !note.projectId) return;
    const project = await this.prisma.project.findUnique({
      where: { id: note.projectId },
      select: { id: true, workspaceId: true, restricted: true },
    });
    // A project deleted or moved away leaves a stale filing: nothing to propose
    // into, and the scope below is for the note's own workspace.
    if (!project || project.workspaceId !== note.workspaceId) return;
    const principal = await this.access.principalFor(note.ownerId, asLocale(note.locale));
    const scope = await this.permissions.scopeFor(principal, note.workspaceId);
    // A project the owner cannot open contributes nothing — the doc's “checked
    // again at each pass”, applied to the filing.
    if (!canSeeProject(scope, { id: project.id, restricted: project.restricted })) return;

    await withLocale(asLocale(note.locale), () => this.proposeFor(due.id, note.transcript, principal));
  }

  /** Project, materialise, open — the run's own findings are never trusted as already projected. */
  private async proposeFor(runId: string, transcript: unknown, principal: Principal): Promise<void> {
    const run = await this.prisma.agentRun.findUnique({
      where: { id: runId },
      select: { id: true, workspaceId: true, details: true },
    });
    if (!run) return;
    // 3.4's reader, not a second parse: a row the audit could not have written
    // projects nothing (and is still marked, or every tick would read it again).
    // #1448's reader answers `{ findings, errorAnalysis }`; only the findings
    // project, and the analysis (#1448) proposes nothing.
    const findings = readAuditDetails(run.details)?.findings ?? [];
    const pages = await this.pagesFor(run.workspaceId, findings);
    const projected = buildNoteProposals({
      findings,
      transcript: transcriptOf(transcript),
      pages,
      translate: t,
    });
    const stored = await this.materialize(runId, projected.map((proposal) => proposal.finding));
    const at = new Date().toISOString();
    // A pre-existing projection is another instance's (or an earlier pass's) —
    // identical by construction, so the map is still by position.
    const entries = projected
      .map((proposal, index) => ({ index, findingIndex: proposal.findingIndex }))
      .filter((entry) => entry.index < stored.length);
    const claimed = await this.prisma.$executeRaw`
      UPDATE agent_runs
         SET details = jsonb_set(
               COALESCE(details, '{}'::jsonb),
               '{noteAudit,proposals}',
               ${JSON.stringify({ at, attempted: stored.length, opened: 0, entries })}::jsonb,
               true
             )
       WHERE id = ${runId}::uuid AND details -> 'noteAudit' -> 'proposals' IS NULL
    `;
    // Another API instance claimed the pass first: it is opening these.
    if (claimed === 0) return;

    let opened = 0;
    for (let index = 0; index < stored.length; index += 1) {
      try {
        await this.findings.propose(run.workspaceId, runId, index, principal);
        opened += 1;
      } catch (error) {
        this.logger.warn(`Note run ${runId} proposal ${index} was not opened: ${(error as Error).message}`);
      }
    }
    await this.prisma.$executeRaw`
      UPDATE agent_runs
         SET details = jsonb_set(details, '{noteAudit,proposals,opened}', to_jsonb(${opened}::int), false)
       WHERE id = ${runId}::uuid
         AND details -> 'noteAudit' -> 'proposals' ->> 'at' = ${at}
    `;
  }

  /**
   * The projection onto `run.findings`, in one guarded statement, then the
   * array as persisted.
   *
   * `findings` is the memo path's own proposal store — `claim`/`release`/
   * `writeBack` work on it unchanged — and the guard is what makes two API
   * instances agree: the loser reads the winner's array instead of overwriting
   * it, and proposes from that order.
   */
  private async materialize(runId: string, findings: AgentFinding[]): Promise<AgentFinding[]> {
    await this.prisma.$executeRaw`
      UPDATE agent_runs SET findings = ${JSON.stringify(findings)}::jsonb
       WHERE id = ${runId}::uuid AND (findings IS NULL OR findings = '[]'::jsonb)
    `;
    const after = await this.prisma.agentRun.findUnique({ where: { id: runId }, select: { findings: true } });
    return Array.isArray(after?.findings) ? (after.findings as unknown as AgentFinding[]) : [];
  }

  /** The titles of the cited pages that still live in the run's workspace; one query, like 3.4's writer. */
  private async pagesFor(workspaceId: string, findings: readonly NoteAuditFinding[]): Promise<Map<string, string>> {
    const documentIds = [...new Set(findings.flatMap((finding) => (finding.documentId ? [finding.documentId] : [])))];
    if (documentIds.length === 0) return new Map();
    const pages = await this.prisma.document.findMany({
      where: { id: { in: documentIds }, workspaceId },
      select: { id: true, title: true },
    });
    return new Map(pages.map((page) => [page.id, page.title]));
  }
}
