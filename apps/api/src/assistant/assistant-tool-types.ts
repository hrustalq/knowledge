import type { SkillTaskRole } from '@knowledge/contracts/ai/skills';
import { ASSISTANT_SESSION_TOOL_NAMES, ASSISTANT_SKILL_TOOL_NAMES, ASSISTANT_CODE_TOOL_NAMES, ASSISTANT_TASK_READ_TOOL_NAMES, ASSISTANT_TASK_TOOL_NAMES } from '@knowledge/contracts';
import type { AnalyticsChannel, AssistantChatMode, AssistantPrompt, AssistantSource, AssistantViewBlock } from '@knowledge/contracts';
import type { ActiveFlow, DecisionDraft } from './flow-chain.js';
import type { Principal } from '../auth/principal.js';
import type { Audience } from '../permissions/access-scope.js';

/**
 * The shared vocabulary of a tool run, in a leaf module on purpose.
 *
 * These lived in assistant.tools.ts, which is fine while one service owns every
 * tool. AssistantReadToolsService now owns the read half (so the agent worker
 * can run it without loading anything that writes), and it needs these types —
 * importing them back out of assistant.tools.ts would close a cycle in the
 * module graph. Type-only, so it would never bite at runtime, but `make deps`
 * checks for cycles and this codebase does not keep any. assistant.tools.ts
 * re-exports both names, so no existing importer changes.
 *
 * The name sets moved here for the runtime version of the same cycle
 * (docs/features/31). `assistant.client.ts` needs FREE_TOOLS and
 * PARALLEL_SAFE_TOOLS, and the codebase adapter injects the client — so the
 * chain registry → adapter → client → assistant.tools.ts already exists. The
 * moment assistant.tools.ts injects a service that reaches back into the
 * connectors layer (the code research tools do), that chain is a cycle. A leaf
 * that imports nothing but contracts cannot be part of one.
 */

// Reading a past session seals the destination. Keep it out of parallel and background reads.
export const SESSION_TOOLS = new Set<string>(ASSISTANT_SESSION_TOOL_NAMES);

// Package operations share mutable selection and file budgets. Keep the entire
// sequence out of PARALLEL_SAFE_TOOLS so a read can follow a load in one round.
export const SKILL_TOOLS = new Set<string>(ASSISTANT_SKILL_TOOL_NAMES);

export type InspectedConflicts = Map<number, Array<{ documentId: string; sourceHeadRevisionId: string; targetHeadRevisionId: string }>>;

/**
 * Everything a tool run is allowed to see. `workspaceId` is pinned from the
 * request AFTER AclGuard verified the caller's membership — the model's tool
 * arguments can never widen it, so a prompt-injected "read workspace X"
 * instruction dead-ends here (context-engineering containment).
 */
export interface AssistantToolContext {
  /** Space allocated to this result in the next model prompt. */
  maxResultChars?: number;
  /** Only the interactive harness supplies this after checking the agent's allowlist. */
  session?: { threadId: string; seal: () => Promise<void> };
  /** Only heads whose complete conflict text was returned during this chat turn. */
  inspectedConflicts?: InspectedConflicts;
  taskRole?: SkillTaskRole;
  /** Bound by the server to the turn roster, audience and remaining budget. */
  skillSignal?: AbortSignal;
  skillTool?: (name: string, args: unknown, role?: SkillTaskRole, signal?: AbortSignal) => Promise<AssistantToolResult>;
  principal: Principal;
  workspaceId: string;
  /**
   * The turn's citation labeller (docs/features/38): hands a source its `S#`
   * label so the tool can print it in the result the model reads. Optional —
   * a background agent's tool loop has no answer to cite into and passes none.
   */
  cite?: (source: AssistantSource) => string;
  /**
   * Narrows retrieval to one project — a chat channel bound to a project
   * (issue #71). Pinned like `workspaceId`, never read from tool arguments.
   * Organizational, not an ACL: `read_document` still reaches any page the
   * caller can open by id.
   */
  projectId?: string;
  /**
   * The methodology level the turn works at (#1128): `search_knowledge` leans
   * towards pages at it. Set by the turn, never from tool arguments.
   */
  level?: string;
  /**
   * Who reads what this run writes, when that is not only the caller (#76): a
   * background agent's findings, a bot answer in a group. Every read tool then
   * sees the caller's pages clamped to that audience
   * (`PermissionService.audienceScope`). Absent for a person's own turn, which
   * sees exactly what they can open. Pinned by the harness, never from args.
   */
  audience?: Audience;
  /**
   * Which surface the turn runs on, for the analytics log (#79): a chat bot
   * or a background agent. Absent is the in-app assistant.
   */
  channel?: Extract<AnalyticsChannel, 'chat' | 'agent'>;
  /**
   * The question flow this turn answers a step of (#425), rebuilt by the
   * harness from the thread's stored answers. A flow tool takes its answers
   * from here and nowhere else — the model never relays them.
   */
  flow?: ActiveFlow;
  /**
   * The turn's mode. A write tool runs only in `agent` (GHSA-q976-7233-2h43):
   * Ask mode leaves them off the offered list, and this is the same rule
   * checked on execution. Absent is Ask.
   */
  mode?: AssistantChatMode;
  /**
   * Whether a URL was handed to the model rather than written by it: typed by
   * the person in this thread, or returned by this turn's web tools (#1105).
   * `web_fetch` sends any other URL without its query. Absent = none was.
   */
  seenUrl?: (url: string) => boolean;
  /** Turn-local URL to opaque search candidate id. Never serialized. */
  webCandidates?: Map<string, string>;
  /**
   * The agent this turn runs as (docs/features/20), pinned by the harness.
   * `request_agent_mode` reads it to refuse a handoff to the agent itself; it
   * is never taken from tool arguments.
   */
  agentKey?: string;
  /**
   * Whether this agent's own allowlist reaches a page write (#1478), pinned by
   * the harness. In Agent mode a write-less agent must name a handoff target:
   * the plain switch would flip a mode that is already on.
   */
  agentCanWrite?: boolean;
}

export interface AssistantToolResult {
  /** JSON string fed back to the model as the tool message. */
  content: string;
  ok: boolean;
  /** Sources discovered or read by the tool. Citation is settled with the answer. */
  sources: AssistantSource[];
  /**
   * The text a source was handed out with, by `assistantSourceKey`, where it
   * is more than the source's `snippet` (a page read whole). Kept for the
   * citation support check (#530), never persisted.
   */
  passages?: Map<string, string>;
  /** Only render_component returns a view. A2UI comes from the assistant reply. */
  uiBlock?: AssistantViewBlock;
  /** Set by ask_user / request_agent_mode — a question for the user that ends the turn. */
  prompt?: AssistantPrompt;
  /** Kept with the opening form on the server, outside the tool trace and stream. */
  decisionDraft?: DecisionDraft;
  /** Assigned by the server, including when the final answer has no prose. */
  openedMergeRequest?: number;
}

/**
 * The tools that only ever read the workspace. Owned by
 * AssistantReadToolsService, which re-exports the set; declared here so the
 * parallel-safe union below can be built without importing a service file.
 */
export const READ_TOOL_NAMES = new Set([
  'search_knowledge',
  'read_document',
  'explore_document_graph',
  'list_relations',
  'list_document_tree',
  // Page templates (issue #69). A template is workspace data like a page:
  // reading one changes nothing, so it batches with the other reads.
  'list_templates',
  'get_template',
  // Community summaries for broad questions (#81). Reads the graph's
  // communities; changes nothing.
  'global_overview',
  // Searchable groups' chat (#339). Offered only when `definitions({ chat })`
  // asks for it, so a background agent never sees it.
  'search_chat',
]);

/**
 * What a search tool's `query` is (#402), for every search a model can call:
 * search_knowledge, search_chat and their MCP twins. Left unsaid, models
 * translate a Russian question into English and pad it with keywords, and the
 * English terms then match code identifiers and table headers through BM25.
 * A prompt, not enforcement — #400 and #401 make retrieval hold up whatever
 * query arrives; this only stops the model from making it worse.
 */
export const SEARCH_QUERY_RULE =
  "The user's question in their own words and language. Do not translate it, do not turn it into a list of " +
  'keywords, and do not add synonyms or English terms: pages match on the words they are written in, so a ' +
  'reworded query finds pages that share a stray word instead of the answer. Reword only to replace a ' +
  'reference to earlier in the conversation ("it", "that page") with what it names.';

/** Fallback for endpoints that publish neither a context nor an output limit. */
export const FALLBACK_TOOL_RESULT_CHARS = 28_000;

/**
 * Tools that do not count against the turn's tool budget.
 *
 * The budget bounds *work* — searches, reads, graph walks, writes. Asking the
 * user something is not work: it touches nothing, and it is how a turn that
 * has run out of room is supposed to end. Billing it produced exactly the
 * failure it should have prevented: the model spent its budget finding out
 * what the options were, then had no tool left to offer them with, and wrote
 * the question out as prose for the user to answer by hand.
 */
export const FREE_TOOLS = new Set([
  'ask_user',
  'request_agent_mode',
  // docs/features/34. Costs no call upstream and reaches nothing: an edit is
  // text the author decides about. Rationing it would make a model that read
  // three pages unable to write the section it read them for. Serial, not
  // parallel-safe — each edit is checked against the draft the last one left.
  'edit_draft',
]);

/**
 * Tools that put a question in front of the user and end the turn. The prose a
 * model writes in the same round as one of these is its answer, not reasoning:
 * it may answer what it can and then offer the form or the Agent-mode switch,
 * and the closing round after the call often only describes the button (#1186).
 */
export const PROMPT_TOOLS = new Set(['ask_user', 'request_agent_mode']);

/**
 * The two tools that leave the workspace (docs/features/25).
 *
 * Offered only when the caller opts in — `definitions(mode, { web: true })` —
 * and never by default. `/v1/assistant/ask` is the one model call site with no
 * agent behind it, so an allowlist cannot narrow what it is handed; adding
 * these to the base list would silently widen a page-scoped question into the
 * open web. Every list stays explicit.
 */
export const WEB_TOOLS = new Set(['web_search', 'web_fetch']);

/**
 * The tools that read a connected repository (docs/features/31). Opt-in the
 * same way as the web pair — `definitions(mode, { code: true })` — and offered
 * only when the workspace actually has a repository connector to read.
 */
export const CODE_TOOLS = new Set<string>(ASSISTANT_CODE_TOOL_NAMES);

/**
 * The tools that reach the work on a connected repository (docs/features/32).
 * Opt-in like the two sets above — `definitions(mode, { tasks: true })` — and
 * offered only when the workspace has a connector whose kind has work items.
 */
export const TASK_TOOLS = new Set<string>(ASSISTANT_TASK_TOOL_NAMES);

/**
 * The half of the task set that only reads.
 *
 * Split out because the other half writes to somebody else's repository, and
 * the parallel-safe union below is an allowlist of calls with no side effects.
 */
export const TASK_READ_TOOLS = new Set<string>(ASSISTANT_TASK_READ_TOOL_NAMES);

/**
 * Tools the harness may run concurrently inside one round (docs/features/29).
 *
 * An allowlist of calls known to have no side effects — deliberately NOT the
 * complement of the write set. An `mcp__<slug>__<tool>` call is an external
 * server's code whose effects this process cannot see, so reading "not a
 * declared write" as "safe to batch" would parallelise somebody else's
 * mutation, and a batch in flight cannot be interrupted between its members the
 * way a serial loop can.
 *
 * Reads are also where the whole win is: ten `web_fetch` calls in one round
 * were ten sequential fetches, which at WEB_TIMEOUT_MS apiece is minutes of
 * wall clock for work the model asked to do at once.
 */
export const PARALLEL_SAFE_TOOLS = new Set<string>([
  ...READ_TOOL_NAMES,
  ...WEB_TOOLS,
  ...CODE_TOOLS,
  // The read half only. `task_create` and `task_comment` are in TASK_TOOLS and
  // deliberately absent here: batching a write to somebody's repository is the
  // one thing this allowlist exists to prevent.
  ...TASK_READ_TOOLS,
]);
