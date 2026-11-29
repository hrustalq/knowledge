import type { AgentRun } from '@prisma/client';
import { assistantSourceKey, isPageSource, type AgentRunInput, type Locale } from '@knowledge/contracts';
import { t } from '../../i18n/t.js';
import { parseModelJson } from '../../common/model-json.js';
import { buildNoteAuditQuery } from '../../notes/note-audit.query.js';
import { readNoteFindings, type NoteAuditPassPage } from '../../notes/note-audit.read.js';
import { readNoteAuditLimits } from '../../notes/note-audit.scope.js';
import { transcriptOf } from '../../notes/notes.service.js';
import { NOTE_AUDIT_TOOL_NAME, noteAuditOutputContract, noteAuditPrompt } from '../note-audit.js';
import { type AgentReporter, type AgentRunner, type AgentRunResult, type AgentServices } from '../agent-services.js';
import type { ResolvedAgent } from '../agent-registry.service.js';
import type { Principal } from '../../auth/principal.js';

export const noteAuditorRunner: AgentRunner = { key: 'note-auditor', run: auditPass };

/**
 * One audit pass over one workspace (#1394, docs/features/88 § Cross-workspace
 * audit): the note's own lines against what its owner can read here.
 *
 * Retrieval is code and judgement is the model. One `SearchService.search`
 * runs on 3.2's note-derived query — bounded text, narrowed to the target's
 * projects when the audit named any — so `NOTE_AUDIT_MAX_PAGES` and the
 * project narrow are real rather than asked for in a prompt; the model is then
 * offered `read_document` alone, because a tool loop with `search_knowledge`
 * could retrieve outside the narrowed projects and the pass's citation
 * boundary must be the set it actually read.
 *
 * No analytics caller: a personal note's search is nobody's question, the
 * sentinel's rule for a query built from a pull request. A failed search
 * throws — a pass that could not look must not answer “nothing relevant”.
 *
 * What the model answers is a proposal. `readNoteFindings` keeps a page id
 * only if this run's own tool calls returned it, keeps a quote only if it is
 * that page's text, and keeps a line only if the query carried it; the kept
 * findings ride on the run's `details` for 3.4 (#1439) to write, and the
 * generic `findings` array stays empty because a note finding is not an
 * `AgentFinding` — it has no title, and it has a segment index and a revision
 * quote the generic shape cannot carry. The answer's error analysis (#1448)
 * rides beside them, reduced to the note lines it may cite: the reader drops a
 * citation no kept finding answers, and the sweeper turns those lines into the
 * ids of the rows it writes.
 */
async function auditPass(
  svc: AgentServices,
  run: AgentRun,
  agent: ResolvedAgent,
  principal: Principal,
  report: AgentReporter,
): Promise<AgentRunResult> {
  const input = (run.input ?? {}) as AgentRunInput;
  const noteId = input.noteAudit?.noteId;
  if (!noteId) throw new Error(t('agent.noteAudit.noNote'));
  const note = await svc.prisma.note.findUnique({ where: { id: noteId } });
  // Never another owner's note, whatever the run row says: a run is created as
  // its owner, and a row that says otherwise is a bug, not an authorisation.
  if (!note || note.ownerId !== run.createdBy) throw new Error(t('agent.noteAudit.noNote'));

  const segments = transcriptOf(note.transcript) ?? [];
  const query = buildNoteAuditQuery({ title: note.title, transcript: segments, errorAnalysis: null });
  if (!query) {
    // Nothing said, nothing to audit — and no search and no model call, so an
    // empty note spends nothing.
    return { summary: t('agent.noteAudit.nothingToAudit'), findings: [] };
  }

  const blocking = agent.missing.filter((capability) => capability !== 'tools');
  if (!agent.config.enabled || blocking.length > 0) {
    // The secretary's rule: a pass with no model says so and keeps its work.
    return { summary: t('agent.noteAudit.noModel'), findings: [] };
  }

  const limits = readNoteAuditLimits(svc.config);
  const scope = await svc.runScope(run, principal);
  const projectIds = input.noteAudit?.projectIds ?? null;
  const res = await svc.search.search(
    {
      workspaceId: run.workspaceId,
      query: query.text,
      mode: 'hybrid',
      limit: limits.maxPages,
      ...(projectIds?.length ? { filters: { projectIds: [...projectIds] } } : {}),
    },
    scope,
  );
  await report({ stage: 'searching', progress: 0.1 });

  // Every page a tool result carried, with the head it came from and the text
  // the model was shown: the only pages a finding may name or quote.
  const retrieved = new Map<string, NoteAuditPassPage>();
  const read = svc.readTool(run, principal);
  const call = {
    config: agent.config,
    userId: run.createdBy,
    // The pass's own operation (#1439): one usage row per upstream round, on
    // the workspace whose budget gated it — distinct from `audit`, which scores
    // a page's quality.
    operation: 'note-audit' as const,
    locale: run.locale as Locale,
  };
  const messages = [
    { role: 'system' as const, content: `${agent.instructions}\n\n${noteAuditOutputContract(limits.maxFindings)}` },
    {
      role: 'user' as const,
      content: noteAuditPrompt({
        title: note.title,
        segments,
        segmentIndices: query.segmentIndices,
        candidates: res.results,
      }),
    },
  ];
  const tools = svc.readTools.definitions().filter((tool) => tool.function.name === NOTE_AUDIT_TOOL_NAME);
  const raw = await svc.callModel(call, agent, messages, async (name, args) => {
    const result = await read(name, args);
    for (const source of result.sources) {
      if (!isPageSource(source)) continue;
      retrieved.set(source.documentId, {
        revisionId: source.revisionId ?? null,
        // `passages` is where a read hands the text over; a source it did not
        // hand one for is a page this pass may not quote.
        text: result.passages?.get(assistantSourceKey(source)) ?? '',
      });
    }
    return result;
  }, tools);

  const reading = readNoteFindings(parseModelJson(raw), {
    allowedIndices: new Set(query.segmentIndices),
    retrieved,
    max: limits.maxFindings,
  });
  return {
    summary:
      reading.summary ??
      t('agent.noteAudit.summary', { count: reading.findings.length, workspaces: 1 }),
    findings: [],
    // #1448: the analysis rides beside the findings. Its citations are note
    // lines here — the only thing a model can name — and the sweeper maps them
    // to the ids of the rows it writes.
    details: {
      noteAudit: {
        findings: reading.findings,
        dropped: reading.dropped,
        errorAnalysis: reading.errorAnalysis,
      },
    },
  };
}
