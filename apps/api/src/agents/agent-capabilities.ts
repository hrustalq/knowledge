import type { BuiltInAgentKey } from '@knowledge/contracts';

/**
 * What each built-in agent is *meant* to do to pages, where a person reaches
 * it, and who takes the request when it cannot write (docs/features/20,
 * #1477).
 *
 * Every entry is derived from that agent's own instructions, description and
 * the feature doc that introduced it — **never** from its current `tools` list.
 * Reading the allowlist would bless whatever it happens to hold today, which is
 * the bug this audit exists to find; `agent-capabilities.spec.ts` is the check
 * that runs the other way, from this map onto the roster.
 *
 * Named `AGENT_DOCUMENT_CAPABILITIES` rather than `AGENT_CAPABILITIES`, and its
 * row `AgentDocumentCapability` rather than `AgentCapability`, because both of
 * those names are already taken in `packages/contracts` by the *model*
 * capability vocabulary (`tools` / `vision` / `json`) that this roster's
 * `requires` field speaks. Two different `AgentCapability` types in one
 * codebase is a name that always resolves to the wrong one eventually.
 */

/**
 * The page operation an agent is meant to perform.
 *
 * - `create` — it may publish a new page, and (where its allowlist names it)
 *   propose changes to existing ones.
 * - `propose` — its only write is a merge request against a page that already
 *   exists.
 * - `none` — it produces something else: a judgement, a finding, a relation, a
 *   workflow, a glossary entry, configuration, a memory fact. A background
 *   agent is always `none`, whatever its prompt drafts: the worker generates
 *   and the API publishes (docs/features/17).
 */
export type AgentDocumentOperation = 'create' | 'propose' | 'none';

/**
 * Where a person can put a request to the agent and read the answer back.
 *
 * `interactive` covers a chat turn, an `@`-mention in a comment thread, a panel
 * and a wizard step — everything where somebody other than the harness reads
 * the reply. `background` is a worker, a schedule or a trigger. The router is
 * the one agent whose declaration lists both surfaces and which is filed as
 * `background` here: its answer is a routing decision the harness reads, the
 * chat refuses it by name (`conversational()`), and nobody is ever switched to
 * it or away from it.
 */
export type AgentCapabilitySurface = 'interactive' | 'background';

/** One roster row: what it writes, where it answers, and where a write goes. */
export interface AgentDocumentCapability {
  /** What the agent is meant to do to pages. */
  document: AgentDocumentOperation;
  /** Where a person can reach it at all. */
  surface: AgentCapabilitySurface;
  /**
   * The agent a confirmed switch sends the request to (#1478).
   *
   * Set exactly for an interactive agent that cannot write — the case that
   * would otherwise dead-end in prose. Null when the agent writes itself (there
   * is nothing to hand off) and for a background agent (there is nobody to ask).
   */
  handoff: BuiltInAgentKey | null;
}

/**
 * The two tools that publish a page's text. `edit_relations`,
 * `capture_decision` and `mark_outdated` write too, but they change a relation,
 * a captured decision or a flag — not a page — so the matrix does not read them
 * as authoring.
 */
export const PAGE_WRITE_TOOLS = ['create_document', 'propose_update'] as const;
export type PageWriteTool = (typeof PAGE_WRITE_TOOLS)[number];

/**
 * The page writes an agent's allowlist actually reaches.
 *
 * A background agent reaches none of them whatever its list says: the worker
 * loads no tool that can create a page or open a merge request — feature 17's
 * "the worker generates, the API publishes" is a module boundary, not a rule
 * the executor remembers to apply. On the interactive surface the list narrows
 * what the mode offers (`scopeToAgent`), and both tools are offered only in
 * Agent mode, so a name in the list is the agent's own declaration that it may
 * write. An empty list is read as "names no page write" here: every agent that
 * can take a chat turn names its reads, and the harness's empty-list branch
 * (keep everything the mode offers) is unreachable for a built-in specialist.
 */
export function pageWriteTools(agent: {
  readonly tools: readonly string[];
  readonly surfaces: readonly string[];
}): PageWriteTool[] {
  if (!agent.surfaces.includes('interactive')) return [];
  return PAGE_WRITE_TOOLS.filter((tool) => agent.tools.includes(tool));
}

/**
 * The roster's capability matrix, one row per `BuiltInAgentKey`.
 *
 * `satisfies` rather than a type annotation on purpose: a missing key and an
 * unexpected one are both compile errors here, and the literal types survive so
 * a reader can see which rows hand off.
 */
export const AGENT_DOCUMENT_CAPABILITIES = {
  // A classifier, not a conversation: it returns {agentKey, confidence, reason}
  // for the harness to read.
  router: { document: 'none', surface: 'background', handoff: null },

  // Read-only by contract: Ask mode withholds the write tools, and the prompt
  // already carries the switch — `request_agent_mode` lands the turn on `author`.
  researcher: { document: 'none', surface: 'interactive', handoff: 'author' },

  // The one interactive authoring agent: create_document, plus propose_update for
  // a page that already exists.
  author: { document: 'create', surface: 'interactive', handoff: null },

  // Judges a draft and answers in JSON. A page it says should change is the
  // author's to change.
  reviewer: { document: 'none', surface: 'interactive', handoff: 'author' },

  // Writes a page *body*, never a page: the editor's suggestion
  // (`AssistantService.suggest`) and a workflow's draft step both hand it an
  // instruction and read markdown back. It holds no tools by design — the
  // suggestion is a person's to accept and the workflow's draft is the run's to
  // publish — so a "create this page" reaches it as prose, which is why it
  // hands off.
  drafter: { document: 'none', surface: 'interactive', handoff: 'author' },

  // Returns the list of pages a step should draft next; the workflow owns them.
  planner: { document: 'none', surface: 'background', handoff: null },

  // Emits graph relations for the ingestion pipeline. No page is involved.
  extractor: { document: 'none', surface: 'background', handoff: null },

  // Proposes terms grounded in the page. A term is applied to the glossary;
  // nothing writes a page.
  glossarist: { document: 'none', surface: 'interactive', handoff: 'author' },

  // Turns an image into markdown for an import job. No page exists yet.
  transcriber: { document: 'none', surface: 'background', handoff: null },

  // Finds stale, orphaned and duplicated pages. Its findings become proposals
  // the API opens — the worker cannot write.
  curator: { document: 'none', surface: 'background', handoff: null },

  // Designs a workflow definition, which is a graph a person edits on a canvas.
  architect: { document: 'none', surface: 'interactive', handoff: 'author' },

  // Proposes relations. Apply turns them into a frontmatter merge request.
  cartographer: { document: 'none', surface: 'background', handoff: null },

  // Drafts pages onto its findings, citing the lines they rest on; a person
  // creates them.
  archaeologist: { document: 'none', surface: 'background', handoff: null },

  // Carries the corrected page on a finding; the API opens the merge request.
  sentinel: { document: 'none', surface: 'background', handoff: null },

  // Recommends a page to create or one to extend per coverage gap; a person
  // acts on the recommendation.
  surveyor: { document: 'none', surface: 'background', handoff: null },

  // Composes the digest page from queried lists; a person publishes it.
  digest: { document: 'none', surface: 'background', handoff: null },

  // Checks text against the styleguide and answers with violations. The fix is
  // an edit to a page, which is the author's job.
  linter: { document: 'none', surface: 'interactive', handoff: 'author' },

  // Scores pages. The one row it writes is a quality measurement, not a page.
  auditor: { document: 'none', surface: 'background', handoff: null },

  // Judges one pair of passages; a conflict is recorded for a person.
  arbiter: { document: 'none', surface: 'background', handoff: null },

  // Summarises a community of pages for the graph. The summary is an artefact
  // of that grouping, not a page.
  atlas: { document: 'none', surface: 'background', handoff: null },

  // Proposes captures from a chat thread; HarvestService turns them into pages.
  harvester: { document: 'none', surface: 'background', handoff: null },

  // Drafts one learning for another agent; an admin approves it before it is
  // ever applied.
  coach: { document: 'none', surface: 'background', handoff: null },

  // Drafts the pages a ticket asks for onto its findings; ScribePublishSweeper
  // opens each as a merge request.
  scribe: { document: 'none', surface: 'background', handoff: null },

  // Fills one API operation's QA suite. The suite is stored against the
  // operation, and the spec is what decides its cases.
  tester: { document: 'none', surface: 'background', handoff: null },

  // Proposes the pages a memo changes onto its findings; MemoPublishSweeper
  // opens them.
  secretary: { document: 'none', surface: 'background', handoff: null },

  // Reports what a note says against one workspace. A pass only reports.
  'note-auditor': { document: 'none', surface: 'background', handoff: null },

  // Drafts the extraction recipe a web source is read with; a person approves
  // it against a preview.
  interpreter: { document: 'none', surface: 'background', handoff: null },

  // Shapes a project's blueprint — the tree the wizard then creates. It writes
  // no page itself.
  scaffolder: { document: 'none', surface: 'interactive', handoff: 'author' },

  // Splits what an agent retains into memory facts. No page, and no tools.
  memorist: { document: 'none', surface: 'background', handoff: null },

  // Answers from a memory bank's recalled memories. It reads no pages and holds
  // no tools.
  reflector: { document: 'none', surface: 'background', handoff: null },

  // Folds new facts into observations with their evidence.
  consolidator: { document: 'none', surface: 'background', handoff: null },

  // Proposes schedules, triggers and settings; a person applies each change.
  configurator: { document: 'none', surface: 'interactive', handoff: 'author' },
} as const satisfies Record<BuiltInAgentKey, AgentDocumentCapability>;

/**
 * The agents a handoff may name (#1478): every key whose row both writes a
 * page and is reachable by a person. Computed from the matrix rather than
 * listed, so a new interactive writer joins the targets by its own row — and
 * a background agent can never be one, because there is nobody to accept the
 * switch.
 *
 * A custom agent can be the *source* of a handoff (its clause falls back to
 * {@link handoffTarget}), never the target: the matrix has no row for it.
 */
export const HANDOFF_TARGETS: BuiltInAgentKey[] = (
  Object.keys(AGENT_DOCUMENT_CAPABILITIES) as BuiltInAgentKey[]
).filter(
  (key) =>
    AGENT_DOCUMENT_CAPABILITIES[key].document !== 'none' &&
    AGENT_DOCUMENT_CAPABILITIES[key].surface === 'interactive',
);

/**
 * The agent a write-less turn names in `request_agent_mode` (#1478).
 *
 * The row's own `handoff`, and `author` for an agent with no row — a custom
 * agent the workspace authored has no matrix entry, and the one interactive
 * writer is the right default for it. The author never reaches this: its own
 * allowlist reaches page writes, so no clause is appended to its prompt.
 */
export function handoffTarget(agent: { readonly key: string }): BuiltInAgentKey {
  const row = AGENT_DOCUMENT_CAPABILITIES[agent.key as BuiltInAgentKey] as AgentDocumentCapability | undefined;
  return row?.handoff ?? 'author';
}
