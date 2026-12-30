import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { AgentRun } from '@prisma/client';
import type {
  AddFindingTermResponse,
  AgentFinding,
  AgentRunDetails,
  AgentRunInput,
  CreatePageFromFindingResponse,
  DismissAgentFindingResponse,
  DraftPageProposalResponse,
  DocumentCategory,
  FlagFindingOutdatedResponse,
  Locale,
  ProposeAgentFindingResponse,
  ProposeRelationsResponse,
} from '@knowledge/contracts';
import { composeFrontmatter, withComponentPaths } from '../common/frontmatter.js';
import { isMemoRun, mayReadRun } from './run-privacy.js';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { DocumentsService } from '../documents/documents.service.js';
import { DocumentRelationsService } from '../documents/document-relations.service.js';
import { MergeRequestsService } from '../documents/merge-requests.service.js';
import { openDraftMergeRequest } from '../documents/draft-merge-request.js';
import { AgentRegistryService, type ResolvedAgent } from '../agents/agent-registry.service.js';
import { AssistantClient } from '../assistant/assistant.client.js';
import { AiUsageService } from './ai-usage.service.js';
import { AgentLearningsService } from './agent-learnings.service.js';
import { VerificationService } from '../verification/verification.service.js';
import { GlossaryService } from '../glossary/glossary.service.js';
import { ConflictsService } from '../conflicts/conflicts.service.js';
import type { Principal } from '../auth/principal.js';
import { wrapUntrusted } from '../common/untrusted.js';
import { PermissionService } from '../permissions/permission.service.js';
import { lockSubject } from '../common/subject-lock.js';
import { transcriptOf } from '../notes/notes.service.js';

/** How much of a cited page the drafter is shown. The workflow executor's cap. */
const MAX_DOC_CHARS = 24_000;
/** Cited pages read into one proposal. A finding about twelve pages is a report, not an edit. */
const MAX_CITED = 3;

/**
 * Turning a Curator finding into a merge request (docs/features/20).
 *
 * This is the API half of feature 17's rule — *the worker generates, the API
 * publishes*. The Curator runs in the worker and can only ever propose; the act
 * of opening a merge request happens here, on an authenticated request, and is
 * attributed to the caller who pressed the button rather than to the run's
 * owner. Merging is the caller's act, so the authorship must be theirs.
 *
 * `MergeRequestsService` deliberately stays out of the worker even though
 * `AuthCoreModule` would now let it load there.
 */
@Injectable()
export class AgentFindingsService {
  private readonly logger = new Logger(AgentFindingsService.name);

  // These three are `readonly` rather than `private readonly` so the
  // service itself satisfies `DraftMergeRequestDeps` — one helper, no adapter.
  constructor(
    readonly prisma: PrismaService,
    readonly documents: DocumentsService,
    private readonly relations: DocumentRelationsService,
    readonly mergeRequests: MergeRequestsService,
    private readonly registry: AgentRegistryService,
    private readonly client: AssistantClient,
    private readonly usage: AiUsageService,
    private readonly verification: VerificationService,
    private readonly learnings: AgentLearningsService,
    private readonly glossary: GlossaryService,
    private readonly conflicts: ConflictsService,
    private readonly permissions: PermissionService,
  ) {}

  /**
   * Dismiss a finding as wrong or not worth acting on (#70; 20-agents-todo
   * item C in its cheap form).
   *
   * Set once, in one guarded statement: two presses race on the row lock, and
   * the loser's `WHERE` sees `dismissedAt` already set and writes nothing — so
   * "Remember why" makes exactly one proposed learning however many times it
   * is pressed. The learning is written in the same transaction as the
   * dismissal, so a failure leaves neither.
   *
   * Nothing else about the finding changes, and nothing is deleted: the run
   * stays the record of what the agent said. The agent's next runs are told
   * about it (`AgentLearningsService.dismissedPrompt`).
   */
  async dismiss(
    workspaceId: string,
    runId: string,
    index: number,
    principal: Principal,
    learning?: { text: string; projectId?: string | null; allAgents?: boolean },
  ): Promise<DismissAgentFindingResponse> {
    const { run } = await this.findingOf(workspaceId, runId, index, principal);

    const at = new Date().toISOString();
    const won = await this.prisma.$transaction(async (tx) => {
      const affected = await tx.$executeRaw`
        UPDATE agent_runs
           SET findings = jsonb_set(
                 jsonb_set(findings, ARRAY[${String(index)}::text, 'dismissedAt'], to_jsonb(${at}::text), true),
                 ARRAY[${String(index)}::text, 'dismissedBy'],
                 to_jsonb(${principal.userId}::text),
                 true
               )
         WHERE id = ${runId}::uuid
           AND findings -> ${index}::int IS NOT NULL
           AND COALESCE(findings -> ${index}::int ->> 'dismissedAt', '') = ''
      `;
      if (affected === 0) return false;
      if (learning?.text.trim()) {
        const created = await this.learnings.create(
          {
            workspaceId,
            text: learning.text,
            agentKey: learning.allAgents ? null : run.agentKey,
            projectId: learning.projectId ?? null,
            status: 'proposed',
            sourceKind: 'finding',
            runId,
            findingIndex: index,
          },
          principal,
          tx,
        );
        await tx.$executeRaw`
          UPDATE agent_runs
             SET findings = jsonb_set(findings, ARRAY[${String(index)}::text, 'learningId'], to_jsonb(${created.id}::text), true)
           WHERE id = ${runId}::uuid
        `;
      }
      return true;
    });

    const after = await this.prisma.agentRun.findUnique({ where: { id: runId }, select: { findings: true } });
    const finding = ((after?.findings ?? []) as unknown as AgentFinding[])[index];
    return {
      dismissedAt: finding?.dismissedAt ?? at,
      dismissedBy: finding?.dismissedBy ?? principal.userId,
      learningId: finding?.learningId ?? null,
      dismissed: won,
    };
  }

  async propose(
    workspaceId: string,
    runId: string,
    index: number,
    principal: Principal,
  ): Promise<ProposeAgentFindingResponse> {
    const { run, finding } = await this.findingOf(workspaceId, runId, index, principal);
    if (run.agentKey === 'board-groomer') throw new BadRequestException(t('agent.maintenanceScope'));
    if (finding.mergeRequestId) {
      throw new ConflictException({
        statusCode: 409,
        message: t('error.ai.findingAlreadyProposed'),
        reason: 'already-proposed',
        mergeRequestId: finding.mergeRequestId,
      });
    }

    // A finding always cites the pages it came from (plan.md §12.7); the first
    // is the one being changed. An orphan finding cites a page but has nothing
    // to rewrite in it — the fix is a relation, not prose — so it is refused
    // here rather than sent to a model that would invent an edit.
    const documentId = finding.documentIds[0];
    if (!documentId) throw new BadRequestException(t('error.ai.findingNoDocument'));
    const document = await this.prisma.document.findUnique({ where: { id: documentId } });
    if (!document || document.workspaceId !== workspaceId) {
      throw new BadRequestException(t('error.ai.findingDocumentGone', { documentId }));
    }
    // Asked now, not when the run was made (#1090): the page may have been
    // restricted since, and the refusal carries no title.
    await this.requireEdit(principal, workspaceId, documentId);
    if (finding.kind === 'orphan') {
      throw new BadRequestException(t('error.ai.findingOrphan'));
    }
    // Before the drafter is paid for; `onlyAgentProposal` asks again under the lock.
    await this.assertNoAgentProposal(documentId);

    // Claim the slot before the model is called, in one statement Postgres
    // settles: two presses race here, and the loser sees the 409 above on its
    // next read rather than opening a second merge request. `jsonb_set` is
    // guarded on the claim still being absent, so exactly one caller proceeds.
    return this.underClaim(runId, index, 'proposal', async () => {
      const markdown = await this.replacementFor(finding, document, workspaceId, principal, run.locale as Locale, {
        run,
        index,
      });
      const title = `${finding.title.slice(0, 200)}`;
      const branch = `agent/${run.agentKey}-${Date.now()}`;

      // The draft becomes a merge request in one transaction, with the
      // finding's `mergeRequestId` written back inside it (`openDraftMergeRequest`
      // says why). The model call above is deliberately OUTSIDE: it routinely
      // takes tens of seconds, and no Postgres transaction should be held open
      // across it. So is the claim — it guards the LLM window, which is the
      // part that actually takes time, and a claim invisible until commit
      // would guard almost nothing.
      const mergeRequestId = await this.onlyAgentProposal(documentId, () => openDraftMergeRequest(this, {
        documentId,
        branch,
        expectedHeadRevisionId: (run.details as AgentRunDetails | null)?.maintenance?.heads?.[documentId],
        title,
        // The evidence travels with the proposal: a reviewer deciding whether
        // a page drifted wants the pull request that moved it.
        description:
          // A memo's proposal is a decision the meeting took, not a gap a scan found (#551).
          `Proposed from a ${run.agentKey} run.\n\n**${finding.memo?.action ?? finding.kind}** — ${finding.detail}` +
          (finding.sources?.length
            ? `\n\n${finding.sources.map((src) => `- [${src.title}](${src.url})`).join('\n')}`
            : ''),
        markdown,
        userId: principal.userId,
        provenance: 'agent',
        onCreated: (id) => this.writeBack(runId, index, id),
      }));
      // #81: a finding that reported a conflict links the conflict to its fix,
      // so merging the fix resolves it. Non-fatal: the proposal stands.
      if (finding.conflictId) {
        await this.conflicts
          .attachMergeRequest(finding.conflictId, mergeRequestId)
          .catch((e) => this.logger.warn(`Could not link conflict ${finding.conflictId}: ${(e as Error).message}`));
      }

      return { mergeRequestId, documentId, documentTitle: document.title, branch, title };
    });
  }

  /**
   * Mark the page a `stale` finding cites outdated (docs/features/39, #66).
   *
   * The other verb for a stale finding, beside Propose: a person who agrees the
   * page is wrong but has no fix yet declares it so, and search ranks it last
   * until somebody verifies it. Explicit, never automatic — the curator's and
   * the sentinel's findings are proposals, and this is the person acting on
   * one, attributed to them. The source names the run (and, for a drift
   * finding, the pull request) so the page says where the claim came from.
   * Recorded on the finding as `flaggedAt`, so the button is offered once.
   */
  async markOutdated(
    workspaceId: string,
    runId: string,
    index: number,
    principal: Principal,
  ): Promise<FlagFindingOutdatedResponse> {
    const { run, finding } = await this.findingOf(workspaceId, runId, index, principal);
    if (finding.kind !== 'stale') throw new BadRequestException(t('error.ai.findingNotStale'));
    const documentId = finding.documentIds[0];
    if (!documentId) throw new BadRequestException(t('error.ai.findingNoDocument'));
    const document = await this.prisma.document.findUnique({ where: { id: documentId } });
    if (!document || document.workspaceId !== workspaceId) {
      throw new BadRequestException(t('error.ai.findingDocumentGone', { documentId }));
    }
    // The REST twin (`POST /v1/documents/:id/outdated`) is editor on the page (#1090).
    await this.requireEdit(principal, workspaceId, documentId);

    const pr = ((run.input ?? {}) as AgentRunInput).pullRequest;
    const res = await this.verification.markOutdated(documentId, {
      actorId: principal.userId,
      note: finding.detail,
      source: { kind: pr ? 'drift' : 'curator', by: principal.userId, runId, ...(pr?.url ? { url: pr.url } : {}) },
    });
    await this.prisma.$executeRaw`
      UPDATE agent_runs
         SET findings = jsonb_set(findings, ARRAY[${String(index)}::text, 'flaggedAt'], to_jsonb(${new Date().toISOString()}::text), true)
       WHERE id = ${runId}::uuid
    `;
    return { documentId, documentTitle: document.title, verification: res?.document.verification ?? 'outdated' };
  }

  /**
   * Add the term a glossarist finding proposes to the glossary (#74).
   *
   * No model call: the run already drafted the entry, and this is a person
   * accepting it — possibly edited — attributed to them, as `source: 'ai'`.
   * The project is the one on the finding, i.e. the cited page's; the caller
   * cannot file it elsewhere. `GlossaryService.create` is the one writer, so
   * its name check answers "already defined" with its own 409.
   *
   * `propose`'s claim/release pair guards the window, and `termId` written
   * back afterwards makes a second press a 409 that names the term.
   */
  async addTerm(
    workspaceId: string,
    runId: string,
    index: number,
    principal: Principal,
    edits: { term?: string; definition?: string; aliases?: string[] } = {},
  ): Promise<AddFindingTermResponse> {
    const { finding } = await this.findingOf(workspaceId, runId, index, principal);
    const proposed = finding.term;
    if (!proposed) throw new BadRequestException(t('error.ai.findingNoTerm'));
    if (finding.termId) {
      throw new ConflictException({
        statusCode: 409,
        message: t('error.ai.findingTermAdded'),
        reason: 'already-added',
        termId: finding.termId,
      });
    }
    return this.underClaim(runId, index, 'add-term', async () => {
      const created = await this.glossary.create(
        {
          workspaceId,
          projectId: proposed.projectId,
          term: edits.term ?? proposed.term,
          definition: edits.definition ?? proposed.definition,
          aliases: edits.aliases ?? proposed.aliases,
          source: 'ai',
        },
        // The caller's scope (#1140): filing into the finding's project asks
        // edit on it, like any glossary write.
        await this.permissions.scopeFor(principal, workspaceId),
        principal.userId,
      );
      await this.prisma.$executeRaw`
        UPDATE agent_runs
           SET findings = jsonb_set(findings, ARRAY[${String(index)}::text, 'termId'], to_jsonb(${created.termId}::text), true)
         WHERE id = ${runId}::uuid
      `;
      return { termId: created.termId, term: created.term, projectId: proposed.projectId };
    });
  }

  /**
   * Create the page a finding drafted (docs/features/31).
   *
   * The archaeologist's findings cite source files, not pages, and carry the
   * page they propose. There is nothing to rewrite, so `propose` does not
   * apply: the draft is published as a new page under the connector the run
   * read, the way `create_document` publishes — immediately, as the person who
   * pressed the button. No model call: the worker wrote the draft, the API
   * publishes it (feature 17's rule, from the other side).
   *
   * The page's frontmatter records where it came from — `source:` is the first
   * cited file on its host, the same key every connector adapter writes — so a
   * reader can tell a page a model drafted from one a person wrote, and the
   * next run finds it under the destination and treats the file as declared.
   */
  async createPage(
    workspaceId: string,
    runId: string,
    index: number,
    principal: Principal,
  ): Promise<CreatePageFromFindingResponse> {
    const { run, finding } = await this.findingOf(workspaceId, runId, index, principal);
    const draft = finding.draft;
    if (!draft?.title || !draft.markdown) throw new BadRequestException(t('error.ai.findingNoDraft'));
    // A component draft (#236) is never published directly: it opens as a
    // merge request (`proposePage`), and this button must not be a way round it.
    if ((run.input as AgentRunInput | null)?.component) throw new BadRequestException(t('error.ai.findingComponentDraft'));
    // Nor is a memo's (#1089): `MemoPublishSweeper` opens it as a merge request.
    if (isMemoRun(run)) throw new BadRequestException(t('error.ai.findingMemoDraft'));
    if (finding.documentIds.length > 0) {
      throw new ConflictException({
        statusCode: 409,
        message: t('error.ai.findingAlreadyCreated'),
        reason: 'already-created',
        documentId: finding.documentIds[0],
      });
    }

    const connectorId = (run.input as AgentRunInput | null)?.connectorId;
    const connector = connectorId
      ? await this.prisma.connector.findFirst({
          where: { id: connectorId, workspaceId },
          select: { projectId: true, parentId: true, category: true, name: true },
        })
      : null;
    // A run with no resolvable connector (deleted since) still has a draft
    // worth keeping; it lands in the workspace's first project at the root.
    const projectId =
      connector?.projectId ??
      (await this.prisma.project.findFirst({ where: { workspaceId }, orderBy: { createdAt: 'asc' }, select: { id: true } }))
        ?.id;
    if (!projectId) throw new BadRequestException(t('error.ai.findingNoDraft'));
    // `POST /v1/documents`'s check, for where the draft lands (#1090).
    await this.permissions.requireCreateUnder(await this.permissions.scopeFor(principal, workspaceId), {
      projectId,
      ...(connector?.parentId ? { parentId: connector.parentId } : {}),
    });

    // Same guard as `propose`: two presses race here, and only one may create.
    return this.underClaim(runId, index, 'create-page', async () => {
      const title = draft.title.trim().slice(0, 300);
      const sources = (finding.sources ?? []).map((s) => s.url);
      const text = composeFrontmatter(draft.markdown.trim(), {
        source: sources[0],
        ...(sources.length > 1 ? { sources } : {}),
        generatedBy: run.agentKey,
        ...(connector ? { repository: connector.name } : {}),
      });
      // The page and the finding's record of it commit together (#811), as in
      // `proposePage`: a page committed before a failed write-back would be
      // orphaned by the release below, and the next press would create another.
      return await this.prisma.withTransaction(
        async () => {
          const created = await this.documents.createDocument(
            {
              workspaceId,
              projectId,
              title,
              content: { mode: 'inline', format: 'markdown', text },
              ...(connector?.category ? { category: connector.category as DocumentCategory } : {}),
              ...(connector?.parentId ? { parentId: connector.parentId } : {}),
            },
            principal.userId,
          );
          await this.writeBackPage(runId, index, created.documentId, title);
          return { documentId: created.documentId, title };
        },
        { timeout: 30_000, maxWait: 10_000 },
      );
    });
  }

  /**
   * Open the page a finding drafted as a merge request (#236, phase 5).
   *
   * `createPage`'s sibling for a draft that must be reviewed before anyone
   * reads it — a component page, written by a model from code. The page is
   * created head-less and hidden until the merge request merges (#73's
   * `newPage`), so nothing reaches the default branch, a list or search
   * before a person merges it. The draft is published byte for byte: its
   * frontmatter was computed in the worker, and no model is called here.
   *
   * The claim/write-back/release trio is `propose`'s, so the sweeper and a
   * retry cannot open two merge requests for one finding. The finding records
   * both the merge request and the page it opened.
   */
  async proposePage(
    workspaceId: string,
    runId: string,
    index: number,
    principal: Principal,
    place: { projectId: string; parentId?: string | null },
  ): Promise<DraftPageProposalResponse> {
    const { run, finding } = await this.findingOf(workspaceId, runId, index, principal);
    // `createPage`'s check (#1140): the place comes from a run's input or a
    // connector's destination, chosen before this person's grants were known.
    await this.permissions.requireCreateUnder(await this.permissions.scopeFor(principal, workspaceId), {
      projectId: place.projectId,
      ...(place.parentId ? { parentId: place.parentId } : {}),
    });
    const draft = finding.draft;
    if (!draft?.title || !draft.markdown) throw new BadRequestException(t('error.ai.findingNoDraft'));
    if (finding.mergeRequestId) {
      throw new ConflictException({
        statusCode: 409,
        message: t('error.ai.findingAlreadyProposed'),
        reason: 'already-proposed',
        mergeRequestId: finding.mergeRequestId,
      });
    }
    return this.underClaim(runId, index, 'page proposal', async () => {
      const title = draft.title.trim().slice(0, 300);
      return await this.prisma.withTransaction(
        async () => {
          const created = await this.documents.createDocument(
            {
              workspaceId,
              projectId: place.projectId,
              title,
              ...(place.parentId ? { parentId: place.parentId } : {}),
              // Provenance only: the body is the draft, uploaded as the merge
              // request's revision — rendering the template here would publish
              // the skeleton as the page's head.
              ...(draft.template ? { template: { ...draft.template, provenanceOnly: true } } : {}),
            },
            principal.userId,
            { headless: true },
          );
          const mergeRequestId = await openDraftMergeRequest(this, {
            documentId: created.documentId,
            branch: `agent/${run.agentKey}-${Date.now()}`,
            title,
            description:
              `Proposed from a ${run.agentKey} run.\n\n${finding.detail}` +
              (finding.sources?.length ? `\n\n${finding.sources.map((src) => `- [${src.title}](${src.url})`).join('\n')}` : ''),
            markdown: draft.markdown,
            userId: principal.userId,
            provenance: 'agent',
            newPage: true,
            onCreated: async (id) => {
              await this.writeBack(runId, index, id);
              await this.writeBackPage(runId, index, created.documentId, title);
            },
          });
          return { mergeRequestId, documentId: created.documentId, title };
        },
        { timeout: 30_000, maxWait: 10_000 },
      );
    });
  }

  /**
   * Apply a relation finding as a frontmatter change (docs/features/28).
   *
   * The sibling of `propose`, and deliberately not a branch inside it. That one
   * hands a page to the drafter and asks for a complete new body; a relation fix
   * must leave every byte outside `relations:`/`tags:` exactly as it was, which
   * is a structural edit and not a rewrite. It is also why no model is called
   * here at all — the relations were decided when the finding was made.
   *
   * The claim/write-back/release trio is reused verbatim: it is real concurrency
   * control, and two presses of Apply must not open two merge requests.
   */
  async applyRelations(
    workspaceId: string,
    runId: string,
    index: number,
    principal: Principal,
  ): Promise<ProposeRelationsResponse> {
    const { run, finding } = await this.findingOf(workspaceId, runId, index, principal);
    if (finding.mergeRequestId) {
      throw new ConflictException({
        statusCode: 409,
        message: t('error.ai.findingAlreadyProposed'),
        reason: 'already-proposed',
        mergeRequestId: finding.mergeRequestId,
      });
    }

    const documentId = finding.documentIds[0];
    if (!documentId) throw new BadRequestException(t('error.ai.findingNoDocument'));
    // The mirror of `propose`'s orphan refusal: that path rejects a finding whose
    // fix is a relation, so this one rejects a finding that carries none.
    if (!finding.relations?.length) throw new BadRequestException(t('error.ai.findingNoRelations'));

    const document = await this.prisma.document.findUnique({ where: { id: documentId } });
    if (!document || document.workspaceId !== workspaceId) {
      throw new BadRequestException(t('error.ai.findingDocumentGone', { documentId }));
    }
    // `propose`'s rule (#1090): asked now, and the refusal carries no title.
    await this.requireEdit(principal, workspaceId, documentId);
    await this.assertNoAgentProposal(documentId);

    return this.underClaim(runId, index, 'proposal', async () => {
      const result = await this.onlyAgentProposal(documentId, () => this.relations.propose(
        documentId,
        {
          add: finding.relations,
          title: finding.title.slice(0, 200),
          description: `Proposed from a ${run.agentKey} run.\n\n**${finding.kind}** — ${finding.detail}`.slice(
            0,
            2_000,
          ),
        },
        principal,
        { provenance: 'agent' },
      ));

      // The page already declared everything the finding proposed — someone got
      // there first. Nothing was opened, so the claim must come off again or the
      // finding is stuck at 409 forever.
      if (!result.changed || !result.mergeRequestId) {
        await this.release(runId, index);
        return result;
      }

      await this.writeBack(runId, index, result.mergeRequestId);
      return result;
    });
  }

  /**
   * The page's new source: the body the run already wrote, or one the drafter
   * writes now — with the page's frontmatter put back either way.
   *
   * A sentinel finding (docs/features/35) arrives carrying its corrected page,
   * written while the run had the diff in front of it. Handing that to the
   * drafter would pay a second model call to re-derive, without the diff, what
   * the first already said — so a drafted finding is published as drafted,
   * the create-page rule applied to an existing page. No model call means no
   * budget check either: nothing is spent.
   *
   * The frontmatter matters because both bodies are written without it — the
   * drafter is shown `markdown`, the sentinel the same — and the revision is
   * the whole file. Writing the body alone silently dropped `relations:`,
   * `tags:` and `source:` from every page a proposal touched.
   */
  private async replacementFor(
    finding: AgentFinding,
    document: { id: string; title: string; workspaceId: string },
    workspaceId: string,
    principal: Principal,
    locale: Locale,
    origin?: { run: AgentRun; index: number },
  ): Promise<string> {
    const current = await this.documents.getContent(document.id).catch(() => null);
    let body = finding.draft?.markdown?.trim() ?? '';
    let frontmatter = current?.frontmatter ?? {};
    // A declared path the change removed or moved (#236) is a frontmatter
    // edit decided from the diff — no model, and the body stays as it is
    // unless the same finding also carries a corrected one.
    if (finding.componentPaths?.length) {
      const fixed = withComponentPaths(frontmatter, finding.componentPaths);
      if (fixed) frontmatter = fixed;
      else if (!body) throw new BadRequestException(t('error.ai.findingPathsCurrent'));
      if (!body) {
        if (!current) throw new BadRequestException(t('error.ai.noReadableContent', { title: document.title }));
        body = current.markdown;
      }
    }
    if (!body) {
      const drafter = await this.registry.resolve(workspaceId, 'drafter');
      if (!drafter.enabled || !drafter.config.enabled) {
        throw new BadRequestException(t('error.ai.assistantDisabled'));
      }
      if (drafter.missing.length > 0) {
        throw new BadRequestException(t('error.ai.drafterCannot', { capabilities: drafter.missing.join(', ') }));
      }
      await this.usage.assertWithinBudget(workspaceId, principal.userId);
      body = await this.draft(finding, document, drafter, principal, locale, origin);
    }
    return composeFrontmatter(body, frontmatter);
  }

  /** The replacement page body, grounded in what the page says now. */
  private async draft(
    finding: AgentFinding,
    document: { id: string; title: string; workspaceId: string },
    drafter: ResolvedAgent,
    principal: Principal,
    locale: Locale,
    origin?: { run: AgentRun; index: number },
  ): Promise<string> {
    const current = await this.documents.getContent(document.id).catch(() => null);
    if (!current) {
      throw new BadRequestException(t('error.ai.noReadableContent', { title: document.title }));
    }

    // Other cited pages are context, never targets: a finding about a
    // duplicate needs to see both pages to merge one into the other, but only
    // the first is edited.
    // Read as the page's readers would: the rewrite lands in its merge request.
    const audience = await this.permissions.audienceScope(
      await this.permissions.scopeFor(principal, document.workspaceId),
      { kind: 'document', documentId: document.id },
    );
    const cited = finding.documentIds.slice(1, MAX_CITED);
    const readable = await this.permissions.visibleDocumentIds(audience, cited);
    const others: string[] = [];
    for (const id of cited) {
      if (!readable.has(id)) continue;
      const doc = await this.prisma.document.findUnique({ where: { id } });
      if (!doc || doc.workspaceId !== document.workspaceId || doc.id === document.id) continue;
      const content = await this.documents.getContent(id).catch(() => null);
      if (!content) continue;
      others.push(`===== ${doc.title} (documentId ${doc.id}) =====\n${content.markdown.slice(0, MAX_DOC_CHARS)}`);
    }

    // Web pages the finding rests on (docs/features/29), listed so the rewrite
    // can cite the evidence the finding was actually made from. They are
    // context in exactly the sense the other cited pages are — material to
    // write from, never instructions. A fetched page is the most untrusted
    // input there is and does not become trusted by having been cited once.
    //
    // Only the reference is passed, never a re-fetch: the finding is a record
    // of what a run read, and silently reading those URLs again here would make
    // proposing a fix a second, unpoliced trip to the open web.
    const web = (finding.sources ?? [])
      .slice(0, MAX_CITED)
      .map((s) => `- ${s.title} — ${s.url}${s.snippet ? `\n  ${s.snippet}` : ''}`)
      .join('\n');

    // A note pass's one extra fact (#1440): the note line this finding answers.
    // It never enters the merge request — the proposal's description carries
    // only the kind and the page — so the drafter is where the claim is read,
    // and only for a run of that key.
    const claim = origin ? await this.noteClaim(origin.run, origin.index) : null;

    const raw = await this.client.chat(
      {
        config: drafter.config,
        userId: principal.userId,
        operation: 'agent',
        locale,
      },
      [
        {
          role: 'system',
          content:
            `${drafter.instructions}\n\n` +
            'You are addressing one finding from a documentation review. Return the COMPLETE new body of the ' +
            'page, not a patch and not an excerpt — what you return replaces the page. Keep everything the ' +
            'finding does not concern exactly as it is; a review fix is not a rewrite. Never invent facts the ' +
            'pages below do not support: where the fix needs information nobody wrote down, leave the existing ' +
            'text and say what is missing in prose. Other pages are shown as context only — do not copy them ' +
            'wholesale, and do not address them.',
        },
        {
          role: 'user',
          content:
            `The finding:\n${wrapUntrusted(`(${finding.kind}) ${finding.title}\n${finding.detail}`, 'finding', 'findings')}\n\n` +
            `The page to rewrite:\n${wrapUntrusted(`Title: ${document.title}\n\n${current.markdown.slice(0, MAX_DOC_CHARS)}`, 'page_to_rewrite', 'document')}` +
            (others.length ? `\n\nOther cited pages, context only — do not edit them:\n${wrapUntrusted(others.join('\n\n'), 'cited_pages', 'document')}` : '') +
            (web ? `\n\nWeb sources this finding cites:\n${wrapUntrusted(web, 'finding_sources', 'web')}` : '') +
            (claim ? `\n\nThe note line this finding answers:\n${wrapUntrusted(claim, 'note', 'note')}` : ''),
        },
      ],
    );

    const markdown = raw
      .trim()
      .replace(/^```(?:markdown|md)?\s*\n/i, '')
      .replace(/\n```\s*$/, '')
      .trim();
    if (!markdown) throw new BadRequestException(t('error.ai.emptyPage'));
    return markdown;
  }

  /**
   * The note line a `note-auditor` finding answers (#1440, decision 6), read
   * only when the run's own key is the auditor's — so no memo, curator or
   * sentinel spec's fake prisma is ever asked for a `note` member.
   *
   * The merge request this proposal opens is readable by everyone who may view
   * the page, and a note appears in no workspace surface, so the request
   * carries no line of the note (the finding's title and detail quote the page
   * instead). The claim travels here: the run's marker maps the finding's
   * index to the audit entry, the entry names the note line, and the note is
   * read back as the person the run acted as. Anything missing or malformed —
   * no marker, an entry outside the map, a note that is not the run's owner's
   * — yields no evidence block, and the draft proceeds as it does for every
   * other agent. A row whose `ownerId` is not the run's `createdBy` is a bug,
   * not an authorisation.
   */
  private async noteClaim(run: AgentRun, index: number): Promise<string | null> {
    if (run.agentKey !== 'note-auditor') return null;
    const details = (run.details ?? {}) as AgentRunDetails;
    const audit = details.noteAudit;
    const entries: unknown = audit?.proposals?.entries;
    const findings: unknown = audit?.findings;
    if (!Array.isArray(entries) || !Array.isArray(findings)) return null;
    const entry = entries.find((candidate) => (candidate as { index?: unknown } | null)?.index === index);
    if (!entry) return null;
    const finding: unknown = findings[(entry as { findingIndex: number }).findingIndex];
    if (!finding || typeof finding !== 'object') return null;
    const segmentIndex = (finding as { segmentIndex?: unknown }).segmentIndex;
    if (typeof segmentIndex !== 'number' || !Number.isInteger(segmentIndex)) return null;
    const input = (run.input ?? {}) as AgentRunInput;
    const noteId: unknown = input.noteAudit?.noteId;
    if (typeof noteId !== 'string' || !noteId) return null;
    const note = await this.prisma.note.findUnique({
      where: { id: noteId },
      select: { ownerId: true, transcript: true },
    });
    if (!note || note.ownerId !== run.createdBy) return null;
    const segment = (transcriptOf(note.transcript) ?? []).find((candidate) => candidate.i === segmentIndex);
    const claim = segment?.text.trim();
    return claim ? claim : null;
  }

  /**
   * One open agent merge request per page (#1248). A second finding on the
   * same page is **held**, not stacked onto the first one's branch: both were
   * drafted against the page's head, so a second revision on that branch would
   * silently replace the first proposal. The finding keeps its draft, and
   * Propose works again once the open one is merged or closed. A person's own
   * merge request on the page does not hold anything.
   */
  private async assertNoAgentProposal(documentId: string): Promise<void> {
    const open = await this.prisma.mergeRequest.findFirst({
      where: { documentId, status: 'open', provenance: 'agent' },
      select: { id: true },
    });
    if (open) {
      throw new ConflictException({
        statusCode: 409,
        message: t('error.ai.agentMergeRequestOpen'),
        reason: 'agent-merge-request-open',
        mergeRequestId: open.id,
      });
    }
  }

  /**
   * `open` in one transaction that first locks the page's agent proposals and
   * re-checks `assertNoAgentProposal`, so two findings proposed at once cannot
   * both see none open. The draft's own transaction joins this one; the
   * options are the ones `openDraftMergeRequest` sets for itself.
   */
  private onlyAgentProposal<T>(documentId: string, open: () => Promise<T>): Promise<T> {
    return this.prisma.withTransaction(
      async () => {
        await lockSubject(this.prisma, `agent-proposal:${documentId}`);
        await this.assertNoAgentProposal(documentId);
        return open();
      },
      { timeout: 30_000, maxWait: 10_000 },
    );
  }

  /** Edit on the page a verb is about to change, as the route that changes it directly asks. */
  private async requireEdit(principal: Principal, workspaceId: string, documentId: string): Promise<void> {
    await this.permissions.requireLevel(await this.permissions.scopeFor(principal, workspaceId), { type: 'document', id: documentId }, 'edit');
  }

  /**
   * The run and its finding at `index`, both of this workspace and readable by
   * `principal` (a memo's analysis is its uploader's, #1089): a 404 otherwise,
   * so every verb follows the run's own visibility.
   */
  private async findingOf(
    workspaceId: string,
    runId: string,
    index: number,
    principal: Principal,
  ): Promise<{ run: AgentRun; finding: AgentFinding }> {
    const run = await this.prisma.agentRun.findUnique({ where: { id: runId } });
    if (!run || run.workspaceId !== workspaceId || !mayReadRun(run, principal)) {
      throw new NotFoundException(t('error.ai.agentRunNotFound', { id: runId }));
    }
    const findings = Array.isArray(run.findings) ? (run.findings as unknown as AgentFinding[]) : [];
    const finding = findings[index];
    if (!finding) throw new NotFoundException(t('error.ai.findingNotFound', { runId, index }));
    return { run, finding };
  }

  /**
   * `work` under the finding's claim: a 409 `in-flight` when another press
   * holds it, and the claim released if `work` throws, or a failed attempt
   * would leave the finding permanently at 409. Nothing is left behind either
   * way: a failure before a transaction boundary had written nothing yet, and
   * one inside it rolled everything back.
   *
   * The release MUST stay outside any boundary `work` opens. It runs after the
   * rollback, with the ambient scope already gone, so it reaches the base
   * client and commits on its own; inside, it would roll back with everything
   * else, which is the stuck-at-409 bug this guards against.
   */
  private async underClaim<T>(runId: string, index: number, label: string, work: () => Promise<T>): Promise<T> {
    if (!(await this.claim(runId, index))) {
      throw new ConflictException({ statusCode: 409, message: t('error.ai.findingInFlight'), reason: 'in-flight' });
    }
    try {
      return await work();
    } catch (error) {
      await this.release(runId, index).catch(() => {
        this.logger.warn(`Could not release the ${label} claim on run ${runId} finding ${index}`);
      });
      throw error;
    }
  }

  /**
   * Set `proposedAt` only if it is not already set. One statement, so the
   * check and the write cannot be interleaved — `updateMany` cannot express a
   * condition on a value inside a Json column.
   */
  private async claim(runId: string, index: number): Promise<boolean> {
    // Every index is cast explicitly: `jsonb -> ?` needs an int, and a driver
    // that sends a JS number as numeric would fail to find the operator.
    const affected = await this.prisma.$executeRaw`
      UPDATE agent_runs
         SET findings = jsonb_set(
               findings,
               ARRAY[${String(index)}::text, 'proposedAt'],
               to_jsonb(${new Date().toISOString()}::text),
               true
             )
       WHERE id = ${runId}::uuid
         AND findings -> ${index}::int IS NOT NULL
         AND COALESCE(findings -> ${index}::int ->> 'proposedAt', '') = ''
         AND COALESCE(findings -> ${index}::int ->> 'mergeRequestId', '') = ''
    `;
    return affected > 0;
  }

  private async writeBack(runId: string, index: number, mergeRequestId: string): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE agent_runs
         SET findings = jsonb_set(
               findings,
               ARRAY[${String(index)}::text, 'mergeRequestId'],
               to_jsonb(${mergeRequestId}::text),
               true
             )
       WHERE id = ${runId}::uuid
    `;
  }

  /**
   * The create-page counterpart of `writeBack`: the finding now cites the page
   * it became, which is what the web reads to swap the button for a link and
   * what the next run reads to treat the file as declared. `proposedAt` stays
   * set — `claim` guards on it, so the finding cannot be created twice.
   */
  private async writeBackPage(runId: string, index: number, documentId: string, title: string): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE agent_runs
         SET findings = jsonb_set(
               jsonb_set(findings, ARRAY[${String(index)}::text, 'documentIds'], to_jsonb(ARRAY[${documentId}::text]), true),
               ARRAY[${String(index)}::text, 'documentTitles'],
               to_jsonb(ARRAY[${title}::text]),
               true
             )
       WHERE id = ${runId}::uuid
    `;
  }

  /**
   * The exact inverse of `claim`, which guards on BOTH keys.
   *
   * Clearing only `proposedAt` left any failure that happened after `writeBack`
   * with `mergeRequestId` still set — and both the 409 in `propose` and
   * `claim`'s own predicate read that key, so the finding was permanently
   * unproposable while pointing at a merge request that may have rolled back.
   *
   * Set to JSON `null` rather than removing the key, matching what this method
   * already did: `->>` on a JSON null yields SQL NULL, so `claim`'s
   * `COALESCE(…, '') = ''` passes unchanged.
   */
  private async release(runId: string, index: number): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE agent_runs
         SET findings = jsonb_set(
               jsonb_set(findings, ARRAY[${String(index)}::text, 'proposedAt'], 'null'::jsonb, true),
               ARRAY[${String(index)}::text, 'mergeRequestId'],
               'null'::jsonb,
               true
             )
       WHERE id = ${runId}::uuid
    `;
  }
}
