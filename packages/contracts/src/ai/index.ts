import type {
  AnswerCitation,
  AnswerConfidence,
  ApiErrorPayload,
  AssistantSource,
  AssistantToolCall,
  AssistantWebSource,
  Locale,
  ScopedSetting,
  SourceVerificationState,
} from '@knowledge/contracts/core';
import type { SkillScriptOutcome, SkillTaskRole } from '@knowledge/contracts/ai/skills';
import type { RelationInput } from '@knowledge/contracts/documents';
import type { AiActionId } from '@knowledge/contracts/content';
import type { ApiBreakingChangePolicy, ApiDriftSpec } from '@knowledge/contracts/api';
import type { WorkItemConflictRule, WorkItemIssueRule, WorkItemVerificationRule } from '@knowledge/contracts/connectors';
import type { FlowAnswer, FlowKey } from '@knowledge/contracts/flows';
import type { NoteAuditDropReason, NoteAuditFinding } from '@knowledge/contracts/notes';
import type { WorkspaceFeature, WorkspaceUse } from '@knowledge/contracts/identity';
import { mergeRequestNumber, type LintPolicy, type ReviewThreadAnchor } from '@knowledge/contracts/reviews';
import type { WorkflowGraph, WorkflowTrigger } from '@knowledge/contracts/workflows';
import type { A2uiActionMessage, A2uiMessage } from '@knowledge/a2ui';

// (docs/features/09 follow-up). The chat is an append-only intent log; the
// sidebar materializes from each assistant message's toolCalls trace rather
// than parsed chat text. AI-authored writes never touch a document directly:
// create_document makes a brand-new page (nothing existing to protect,
// mirrors the plain POST /v1/documents flow). propose_update drafts one revision
// per page on a fresh project branch and opens one merge request for review.
// ---------------------------------------------------------------------------

export type AssistantMessageRole = 'user' | 'assistant';

// Only server-assigned labels on successful writes are evidence of a new MR.
// A number in prose, a review card or a read tool can refer to any request.
export function openedMergeRequests(calls: Pick<AssistantToolCall, 'tool' | 'label' | 'ok'>[]): number[] {
  return calls.flatMap(({ tool, ok, label }) => {
    if (!ok || (tool !== 'propose_update' && tool !== 'capture_decision') || !label?.startsWith('!')) return [];
    return mergeRequestNumber(label.slice(1)) ?? [];
  });
}

export const ASSISTANT_SHARE_MODES = ['read-only', 'cowork'] as const;
export type AssistantShareMode = (typeof ASSISTANT_SHARE_MODES)[number];

export function canReceiveAssistantChat(ownerId: string, member: { userId: string; role: string; disabled: boolean }) {
  return member.userId !== ownerId && !member.disabled && member.role !== 'guest';
}

/** A bounded hit in the caller's own saved history. Title-only hits have no message. */
export interface AssistantSessionHit {
  threadId: string;
  title: string | null;
  archived: boolean;
  date: string;
  messageId: string | null;
  excerpt: string;
}

export interface AssistantRecallPreference {
  enabled: boolean;
}

export interface AssistantSessionPage {
  sessions: AssistantSessionHit[];
  nextCursor: string | null;
}

export interface AssistantSessionWindow {
  threadId: string;
  title: string | null;
  archived: boolean;
  messages: { messageId: string; role: AssistantMessageRole; date: string; content: string }[];
}

export interface AssistantThreadSummary {
  /** Only present for a recipient. Only owners receive the grant list. */
  sharedMode?: AssistantShareMode;
  shares?: { userId: string; mode: AssistantShareMode }[];
  archivedAt?: string | null;
  /** Visible only to the owner. Independent of archive state. */
  excludedFromAgentSearch?: boolean;
  id: string;
  workspaceId: string;
  documentId: string | null;
  title: string | null;
  /** Increases even when a rename keeps the same text. */
  titleVersion?: number;
  /** The model pinned to this thread, when the member picked one. */
  modelId: string | null;
  /** The methodology level the thread works at (#1121), a key from GET /v1/projects/{id}/levels. */
  level: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  /** Truncated content of the most recent message — history-list preview. */
  lastMessagePreview?: string;
}

/** 'ask' = read-only tools only (default, safe); 'agent' = also allows create_document/propose_update. */
export type AssistantChatMode = 'ask' | 'agent';

/** Ad hoc file content attached to one turn (e.g. from the composer's upload/drop widget) — used as extra
 * context for that turn only, never persisted verbatim into thread history. */
export interface AssistantChatAttachment {
  filename: string;
  content: string;
}

/** Generative UI: instead of only prose, the assistant can ask the chat pane to render one of a small,
 * fixed whitelist of EXISTING product components inline — the same GraphView/ActivityFeed/SearchWidget
 * already used on document pages, not bespoke chat-only widgets. `props` is forwarded verbatim to that
 * Vue component; the backend tool that produces a block validates/resolves everything in it (workspace
 * ownership of any documentId) before it ever reaches the client, so the client can render blindly. */
export type AssistantUiComponent = 'graph' | 'activity' | 'search';
export interface AssistantViewBlock {
  component: AssistantUiComponent;
  props: Record<string, unknown>;
}

/**
 * An A2UI surface (docs/features/92): the agent→renderer messages one turn
 * produced, validated server-side against the catalog and safe to replay.
 *
 * A turn carries only what it added — a follow-up turn sends `updateComponents`
 * or `updateDataModel` for the same `surfaceId`, and the client folds every
 * turn's messages for that surface together in order. Nothing here is code.
 */
export interface AssistantA2uiBlock {
  component: 'a2ui';
  surfaceId: string;
  messages: A2uiMessage[];
}

/** One block in a turn: a `render_component` view, or an A2UI surface. */
export type AssistantUiBlock = AssistantViewBlock | AssistantA2uiBlock;

/**
 * The assistant asking the user something, instead of guessing.
 *
 * Distinct from {@link AssistantUiBlock}, which renders a view: a prompt is
 * answerable, and its answer becomes the next turn. The assistant raises one
 * by calling a tool, so the pane never has to infer "it wants me to pick
 * something" by reading the prose — the same rule that keeps the documents
 * sidebar off the chat text.
 *
 * Only the newest message's prompt is live. Once it has been answered the
 * answer is in the transcript above it, so an older prompt renders as the
 * record of a question already settled.
 */
export interface AssistantPromptOption {
  value: string;
  label: string;
  /** One line of help under the option — for the recommended one, why. */
  description?: string;
  /** The option the assistant suggests. Pre-selected, marked "Suggested". */
  recommended?: boolean;
}

export type AssistantPromptField =
  /** Exactly one of the options — radios. */
  | { type: 'choice'; name: string; label: string; options: AssistantPromptOption[]; required?: boolean }
  /** Any number of the options — checkboxes. */
  | { type: 'checklist'; name: string; label: string; options: AssistantPromptOption[]; required?: boolean }
  /** Free text, for what the options cannot cover. */
  | { type: 'text'; name: string; label: string; placeholder?: string; multiline?: boolean; required?: boolean };

/** Rounds after which an interview settles on whatever the model says (#731). Enforced by the server, not the prompt. */
export const INTERVIEW_MAX_ROUNDS = 5;
/** Questions in one round. */
export const INTERVIEW_MAX_QUESTIONS = 4;
/** Options on one question. */
export const INTERVIEW_MAX_OPTIONS = 6;

/** A question's answer: an option value, the ticked values, the person's own words, or `null` when skipped. */
export type InterviewAnswer = string | string[] | null;

/**
 * One round of a model-led interview (#731, #934): the questions asked and,
 * once answered, the person's answers keyed by question `name`. The client
 * sends every round back on each call; there is no interview table.
 */
export interface InterviewRound {
  questions: AssistantPromptField[];
  answers?: Record<string, InterviewAnswer>;
}

// POST /v1/workspaces/:id/purpose/interview (workspace admin)

/** Rounds after which the purpose interview picks from whatever it has. Enforced by the server, not the prompt. */
export const PURPOSE_INTERVIEW_MAX_ROUNDS = 3;
/** Questions in one of its rounds. */
export const PURPOSE_INTERVIEW_MAX_QUESTIONS = 3;

/** A use the interview picked, with one sentence saying what in the admin's words led to it. */
export interface WorkspaceUsePick {
  use: WorkspaceUse;
  reason: string;
}

/**
 * The purpose interview's reply (#934). `asking`: one more round. `done`: the
 * uses picked from the catalogue and the sections the map suggests off for
 * them. `unavailable`: no model can be used here, so the caller shows the
 * checklist. Nothing is written in any case.
 */
export type PurposeInterviewResponse =
  | { status: 'asking'; round: InterviewRound }
  | { status: 'done'; picks: WorkspaceUsePick[]; suggestedDisabled: WorkspaceFeature[] }
  | { status: 'unavailable' };

export interface AssistantFormPrompt {
  kind: 'form';
  /** What is being asked, in the assistant's own words. */
  question: string;
  fields: AssistantPromptField[];
  submitLabel?: string;
  /** Adds a free-text box so the user can answer outside the offered options. */
  allowOther?: boolean;
  /**
   * Set when the form is one step of a code-defined question flow
   * (`@knowledge/contracts/flows`): which flow, which question, and the
   * "Question {step} of {of}" counter. Absent on an ad hoc `ask_user` form.
   */
  flow?: FlowKey;
  questionId?: string;
  step?: number;
  of?: number;
}

/**
 * The assistant wanted to write something while the chat was in Ask mode.
 * Rather than telling the user to go and flip a toggle, it hands them the
 * toggle: switching re-sends `intent` as an Agent turn.
 *
 * With `agent` it is the specialist handoff instead (#1478): an interactive
 * agent that cannot write offers the request to one that can, and accepting
 * sends the intent to that agent with what the conversation has gathered.
 */
export interface AssistantModeSwitchPrompt {
  kind: 'mode-switch';
  /** What it will do once it can write — shown before the user agrees to it. */
  intent: string;
  /**
   * Set only for an agent-to-agent handoff; absent is the plain Ask → Agent
   * switch. The accepting turn names this agent and continues from the
   * offering message.
   */
  agent?: BuiltInAgentKey;
}

export type AssistantPrompt = AssistantFormPrompt | AssistantModeSwitchPrompt;

/**
 * A person's answer to one step of a question flow (#425), sent beside the
 * readable `Label: value` text and stored on their message. The API rebuilds
 * the open flow from these, so the web never parses labels back into values.
 */
export interface AssistantFlowAnswer {
  flow: FlowKey;
  questionId: string;
  /** An option value, the ticked values of a checklist, free text, or `null` for a skipped optional question. */
  value: FlowAnswer;
}

// ---------------------------------------------------------------------------
// Answer feedback (docs/features/38, issue #67 phase 2)
// ---------------------------------------------------------------------------

/**
 * Where an answer was given, and therefore where a vote on it came from. A
 * closed list because the admin tab (phase 5) filters by it in SQL and the
 * surveyor (phase 4) reports the mix per cluster.
 *
 * `editor-assistant` is the same `ChatPane` as `assistant`, mounted beside a
 * draft (docs/features/34): the API cannot tell the two apart from a message
 * row, so the client says which pane it is voting from and the API only
 * checks the value is one of these.
 *
 * `chat` is a chat-platform bot (issue #71): a Telegram DM or channel turn,
 * persisted as an assistant thread like the pane's, but answered somewhere
 * the web app cannot vote from.
 */
export const ANSWER_SURFACES = ['assistant', 'editor-assistant', 'ask', 'mcp', 'chat'] as const;
export type AnswerSurface = (typeof ANSWER_SURFACES)[number];

export const ANSWER_RATINGS = ['up', 'down'] as const;
export type AnswerRating = (typeof ANSWER_RATINGS)[number];

/**
 * Why an answer was voted down. Required on `down`, optional on `up`: a thumbs
 * up needs no explanation, and a thumbs down with none is a number nobody can
 * act on. `wrong` and `outdated` are the two that name a page (phase 3 lets
 * such a vote file a report against the cited pages).
 */
export const ANSWER_FEEDBACK_REASONS = [
  'wrong',
  'outdated',
  'incomplete',
  'irrelevant-sources',
  'no-answer',
  'unclear',
  'other',
] as const;
export type AnswerFeedbackReason = (typeof ANSWER_FEEDBACK_REASONS)[number];

/**
 * Signals used for coverage analysis: an explicit vote, or a miss the
 * harness noticed on its own. Misses only — a good answer nobody rated writes
 * nothing, which keeps the table bounded and keeps measurement in the JSONL
 * stream where it belongs.
 */
export const ANSWER_SIGNAL_KINDS = ['vote', 'low-confidence', 'no-answer'] as const;
export type AnswerSignalKind = (typeof ANSWER_SIGNAL_KINDS)[number];

/** A manual report is independent of the vote and does not imply a coverage gap. */
export const ANSWER_FEEDBACK_KINDS = [...ANSWER_SIGNAL_KINDS, 'report'] as const;
export type AnswerFeedbackKind = (typeof ANSWER_FEEDBACK_KINDS)[number];

export const ANSWER_FEEDBACK_COMMENT_MAX_CHARS = 2_000;

/** The caller's own vote on one answer — what the thumbs under a message show. */
export interface AnswerVote {
  rating: AnswerRating;
  reason: AnswerFeedbackReason | null;
  comment: string | null;
  createdAt: string;
}

/** One stored feedback row, as the vote routes and the admin tab (phase 5) return it. */
export interface AnswerFeedbackInfo {
  id: string;
  workspaceId: string;
  kind: AnswerFeedbackKind;
  surface: AnswerSurface;
  rating: AnswerRating | null;
  reason: AnswerFeedbackReason | null;
  comment: string | null;
  /** The question the answer was for. */
  query: string;
  /** Null for a one-shot `/ask` answer or an MCP vote: nothing persisted to point at. */
  messageId: string | null;
  threadId: string | null;
  /** MCP only: the `knowledge_search` call the agent built its answer from. */
  traceId: string | null;
  citedDocumentIds: string[];
  /** The answer's confidence when it was given, so a vote can be read against it later. */
  confidence: AnswerConfidence | null;
  createdBy: string;
  createdAt: string;
}

// PUT /v1/assistant/messages/:id/feedback, POST /v1/assistant/ask/feedback
/**
 * One row of the admin Feedback tab (phase 5): a vote, a report or an implicit signal,
 * with the first part of the answer and the cited pages resolved to titles.
 */
export interface AnswerFeedbackListEntry extends AnswerFeedbackInfo {
  answerExcerpt: string | null;
  citedDocuments: Array<{ id: string; title: string | null }>;
}

export interface ListAnswerFeedbackResponse {
  workspaceId: string;
  entries: AnswerFeedbackListEntry[];
  nextCursor: string | null;
}

/** Counts over `answer_feedback` and `knowledge_issues` in a window — no aggregate table behind it. */
export interface AnswerFeedbackSummary {
  workspaceId: string;
  from: string;
  to: string;
  votes: { up: number; down: number };
  signals: { 'low-confidence': number; 'no-answer': number };
  byReason: Array<{ reason: AnswerFeedbackReason; count: number }>;
  bySurface: Array<{ surface: AnswerSurface; count: number }>;
  issues: Array<{ status: KnowledgeIssueStatus; count: number }>;
  /** Votes the export turns into a `FeedbackBacktestCase`: cited at least one page, and either an up-vote or a down-vote that blames the pages. */
  datasetVotes: number;
}

export interface SetAnswerFeedbackResponse {
  feedback: AnswerFeedbackInfo;
}

// DELETE /v1/assistant/messages/:id/feedback
export interface DeleteAnswerFeedbackResponse {
  ok: true;
  /** False when there was no vote to retract — still a 200, the end state is the same. */
  removed: boolean;
}

// ---------------------------------------------------------------------------
// Knowledge issues (docs/features/38, issue #67 phase 3): a reported problem
// with a page — from an agent over MCP, from a person on the page, or from a
// down-vote that named the pages it cited.
// ---------------------------------------------------------------------------

/** What is wrong with the page, in the reporter's words. Closed: the sentinel judges `stale`/`wrong`, the rest wait for a person. */
export const KNOWLEDGE_ISSUE_KINDS = ['stale', 'wrong', 'missing', 'duplicate', 'other'] as const;
export type KnowledgeIssueKind = (typeof KNOWLEDGE_ISSUE_KINDS)[number];

/**
 * Where a report is on its way to a fix.
 *
 * `open` waits for a person; `checking` has a sentinel run queued or running;
 * `proposed` has a merge request to review; `resolved` and `dismissed` are
 * closed. The first three count as *open* for the page's `flagged` state and
 * for dedupe — `isOpenIssueStatus` is that predicate, and the guard, the
 * provenance count and the rail all read it rather than a copy.
 */
export const KNOWLEDGE_ISSUE_STATUSES = ['open', 'checking', 'proposed', 'resolved', 'dismissed'] as const;
export type KnowledgeIssueStatus = (typeof KNOWLEDGE_ISSUE_STATUSES)[number];
export const OPEN_KNOWLEDGE_ISSUE_STATUSES: readonly KnowledgeIssueStatus[] = ['open', 'checking', 'proposed'];
export function isOpenIssueStatus(status: string): boolean {
  return (OPEN_KNOWLEDGE_ISSUE_STATUSES as readonly string[]).includes(status);
}

/** The two terminal states a person may set by hand. */
export const KNOWLEDGE_ISSUE_CLOSE_STATUSES = ['resolved', 'dismissed'] as const;

/** Where a report came from: an answer surface, or the page itself. */
export const KNOWLEDGE_ISSUE_SURFACES = [...ANSWER_SURFACES, 'web'] as const;
export type KnowledgeIssueSurface = (typeof KNOWLEDGE_ISSUE_SURFACES)[number];

export const KNOWLEDGE_ISSUE_DETAIL_MAX_CHARS = 4_000;
export const KNOWLEDGE_ISSUE_EVIDENCE_MAX = 10;
export const KNOWLEDGE_ISSUE_EVIDENCE_ITEM_MAX_CHARS = 2_000;
export const KNOWLEDGE_ISSUE_SUGGESTION_MAX_CHARS = 200_000;

/** One piece of evidence behind a report. Untrusted text, every field. */
export interface KnowledgeIssueEvidence {
  /** A passage of the page the reporter disputes. */
  quote?: string;
  /** Where the correct information is. */
  url?: string;
  /** Anything else — a verdict the sentinel attached is a note too. */
  note?: string;
}

export interface KnowledgeIssueInfo {
  id: string;
  workspaceId: string;
  documentId: string;
  documentTitle: string | null;
  /** The revision the reporter read, when they said. */
  revisionId: string | null;
  kind: KnowledgeIssueKind;
  status: KnowledgeIssueStatus;
  detail: string;
  evidence: KnowledgeIssueEvidence[];
  /** Whether a corrected body came with the report; the body itself is not returned on a list. */
  hasSuggestion: boolean;
  surface: KnowledgeIssueSurface;
  /** Reports folded into this one: a second report of the same (page, kind) while it is open. */
  reportCount: number;
  /** The sentinel run checking it, once one was queued. */
  agentRunId: string | null;
  /** The merge request that proposes the fix, once one exists. */
  mergeRequestId: string | null;
  createdBy: string;
  resolvedBy: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

// POST /v1/knowledge-issues, knowledge_report_issue
export interface ReportKnowledgeIssueResponse {
  issue: KnowledgeIssueInfo;
  /** True when the report folded into an issue that was already open for the page and kind. */
  deduplicated: boolean;
  /** Set when a folded report's corrected body opened no merge request: the reporter cannot edit the page, or the issue has one. */
  suggestionIgnored?: boolean;
}

// GET /v1/knowledge-issues?workspaceId=&documentId=&status=
export interface ListKnowledgeIssuesResponse {
  workspaceId: string;
  issues: KnowledgeIssueInfo[];
}

// PATCH /v1/knowledge-issues/:id
export interface UpdateKnowledgeIssueResponse {
  issue: KnowledgeIssueInfo;
}

export interface AssistantMessageInfo {
  /** Dated source supplied automatically to this private reply. No excerpt is copied here. */
  recalledMessage?: { threadId: string; messageId: string; date: string };
  /** Explicit selections on a user turn. These are requests, separate from reply citations. */
  documentRefs?: string[];
  skillIds?: string[];
  /** Live private reply only. History, broadcasts and agent logs omit the streams. */
  scriptOutcome?: SkillScriptOutcome;
  /** The agent that answered, absent on user messages and older replies. */
  agentKey?: string;
  /** Legacy user turns belong to the thread owner. */
  authorId?: string | null;
  id: string;
  threadId: string;
  role: AssistantMessageRole;
  content: string;
  toolCalls: AssistantToolCall[];
  sources: AssistantSource[];
  uiBlocks: AssistantUiBlock[];
  /** Set when the turn ended by asking the user something. At most one per turn. */
  prompt: AssistantPrompt | null;
  /**
   * Sentence-level citations into `content` (docs/features/38). Empty for user
   * turns and for assistant rows persisted before the feature.
   */
  citations: AnswerCitation[];
  /** Null for user turns and pre-feature rows; the badge is simply not drawn. */
  confidence: AnswerConfidence | null;
  /** A user turn that answered a question-flow step (#425); null otherwise. */
  answer?: AssistantFlowAnswer | null;
  /**
   * The caller's own vote on this answer (docs/features/38, phase 2). Present
   * only when a thread is read back — a `done` frame carries none, because a
   * reply nobody has seen yet cannot have been rated.
   */
  feedback?: AnswerVote | null;
  createdAt: string;
}

export interface CreateAssistantThreadResponse {
  thread: AssistantThreadSummary;
}

export interface ListAssistantThreadsResponse {
  threads: AssistantThreadSummary[];
  /** Null when this page is the last one. */
  nextCursor: string | null;
}

// GET /v1/assistant/threads/:id
export interface GetAssistantThreadResponse {
  /** Pass as cursor to read the next older page, or null at the beginning. */
  nextCursor: string | null;
  thread: AssistantThreadSummary;
  messages: AssistantMessageInfo[];
  /** Latest occurrence of each source before the first page, oldest first. */
  earlierSources?: AssistantSource[];
  /** Merge requests opened before the first page, oldest first. */
  earlierMergeRequests?: number[];
  /** How full the thread's context window is (#1790); null before the first call. */
  context: AssistantThreadContext | null;
}

/**
 * How much of the model's context window a chat thread occupies (#1790). Sized
 * from the thread's latest model call — its prompt is the whole conversation
 * the model saw, and its completion becomes the next prompt's tail — against
 * the window of the model the thread would run on now.
 */
export interface AssistantThreadContext {
  /** Opaque meter key shared by the calls of one turn. Absent on older replies. */
  meterId?: string;
  /** One-based model call within this turn, unchanged by streaming updates. */
  callSequence?: number;
  /** Prompt + completion tokens of the latest call; 0 before any. */
  usedTokens: number;
  /** The model's context window; null when neither its row nor the code table knows one. */
  limitTokens: number | null;
  /** The model the numbers are for (the resolved chat model, or the thread's pin). */
  model: string;
  /** True when the usage row was a local estimate, not the provider's own count. */
  estimated: boolean;
  /** Latest call only. Older replies have a total but no resource measurements. */
  breakdown?: AssistantContextBreakdown;
  /** Original model when comparing the last call with a different model's window. */
  measuredModel?: string;
}

/** Prompt shares are estimated from the actual input sizes and reconciled to the prompt total. */
export interface AssistantContextBreakdown {
  chat: number;
  documents: number;
  attachments: number;
  web: number;
  tools: number;
  skills: number;
  memory: number;
  system: number;
  /** The latest completion, including any structured output. */
  output: number;
}

export interface UpdateAssistantThreadResponse {
  thread: AssistantThreadSummary;
}

// DELETE /v1/assistant/threads/:id — the thread and its whole message history.
export interface DeleteAssistantThreadResponse {
  ok: boolean;
}

// DELETE /v1/assistant/threads/:id/messages/:messageId
// Rewinds the thread: drops that message and every message after it. What the
// per-message reset and edit controls cut with — both cut inclusively, which
// is why there is no mode flag.
export interface TruncateAssistantThreadResponse {
  /** Pass as cursor to read the next older page, or null at the beginning. */
  nextCursor: string | null;
  /** How many messages were dropped. */
  removed: number;
  thread: AssistantThreadSummary;
  /** Newest page of surviving messages, oldest first. */
  messages: AssistantMessageInfo[];
  /** Latest occurrence of each source before the first page, oldest first. */
  earlierSources?: AssistantSource[];
  /** Merge requests opened before the first page, oldest first. */
  earlierMergeRequests?: number[];
  /** Recomputed for the surviving history (#1790). */
  context: AssistantThreadContext | null;
}

/** A person requests one exact entrypoint. Reuse requestId on every retry. */
export type AgentScriptRequest = { requestId: string; installationId: string; path: string };

export const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return (REASONING_EFFORTS as readonly unknown[]).includes(value);
}

// POST /v1/assistant/threads/:id/messages
export interface PostAssistantMessageRequest {
  /** Allow automatic history lookup for this private turn if the saved preference is on. */
  proactiveRecall?: boolean;
  /** A selected chat agent or 'auto'. Omit to follow the level or mode default. */
  agentKey?: string;
  /** Overrides the legacy reasoning flag for one private streamed reply. */
  effort?: ReasoningEffort;
  skillScript?: AgentScriptRequest;
  /** Opt into extra reasoning for this streamed private reply only. */
  reasoning?: boolean;
  /** Active project for skills when no page grounds the turn. */
  skillProjectId?: string;
  taskRole?: SkillTaskRole;
  skillIds?: string[];
  content: string;
  /** Overrides the thread's default grounding document for this turn. */
  documentId?: string;
  /** Defaults to 'ask' server-side when omitted. */
  mode?: AssistantChatMode;
  attachments?: AssistantChatAttachment[];
  /** Existing workspace documents manually picked ("Apply documents" widget) to ground this turn in,
   * in addition to (or instead of) the thread's default grounding document. Full content is fetched
   * server-side from the documentId — the model never receives raw pasted text for these. */
  documentRefs?: string[];
  /**
   * The page as it stands in the author's editor right now, unstaged edits and
   * all (docs/features/34). Grounds the turn in what is on screen rather than
   * the published head, and is what offers the model `edit_draft` — an edit to
   * a draft nobody sent would have nowhere to land.
   */
  draft?: AssistantDraft;
  /** This message answers a step of a question flow (#425); `content` is its readable form. */
  answer?: AssistantFlowAnswer;
  /**
   * Set when the turn was triggered by a component inside an A2UI surface
   * (docs/features/92): the action's resolved context becomes wrapped data in
   * the prompt, and `content` is the readable form the transcript shows.
   */
  a2uiAction?: A2uiActionMessage;
}

/** Longest draft the editor may send — a long page, not a book. The prompt still slices it. */
export const ASSISTANT_DRAFT_MAX_CHARS = 100_000;

export interface AssistantDraft {
  title: string;
  markdown: string;
  /**
   * The template this new page was started from (issue #69). Tells the turn
   * the draft is a skeleton to fill in, section by section; the template's
   * own notes ride along wrapped as untrusted. A ref the workspace cannot
   * resolve is ignored rather than refused — the draft is still a draft.
   */
  template?: AssistantDraftTemplate;
}

export interface AssistantDraftTemplate {
  /** A template id or `builtin:<key>` (`TemplateRef`). */
  ref: string;
  version: number;
}

/**
 * Where an `edit_draft` lands. Block-level on purpose: the model quotes text to
 * find the block(s) it means, and the edit replaces or sits beside those whole
 * blocks — the unit an author accepts or discards, and the one a markdown quote
 * can find again in a rich document.
 */
export const DRAFT_EDIT_OPS = ['replace', 'insert_after', 'insert_before', 'append', 'rewrite'] as const;
export type DraftEditOp = (typeof DRAFT_EDIT_OPS)[number];

/** Ops that need an `anchor` quote; `append` and `rewrite` address the whole page. */
export function draftEditNeedsAnchor(op: DraftEditOp): boolean {
  return op !== 'append' && op !== 'rewrite';
}

/**
 * One suggested change to the author's draft, as it streams.
 *
 * The same `id` arrives many times: `streaming` while the model is still
 * writing the tool call's arguments (`markdown` grows, never shrinks), then
 * exactly one terminal state. Nothing is written anywhere by this — the editor
 * shows it as a suggestion the author accepts or discards.
 */
export interface AssistantDraftEdit {
  id: string;
  op: DraftEditOp;
  /** A quote from the draft's markdown naming the block(s) to act on; null for append/rewrite. */
  anchor: string | null;
  markdown: string;
  /**
   * `ready`: the arguments are complete and the anchor was found.
   * `rejected`: refused server-side (anchor not in the draft, bad op) — the
   * editor drops whatever it previewed, and the model is told to try again.
   */
  state: 'streaming' | 'ready' | 'rejected';
  /** The agent the turn runs as — what a shared draft (#80) credits the suggestion to. */
  agent: { key: string; name: string };
}
export interface PostAssistantMessageResponse {
  /** False when ASSISTANT_PROVIDER=none — UI degrades instead of erroring. */
  enabled: boolean;
  userMessage: AssistantMessageInfo;
  assistantMessage: AssistantMessageInfo;
}



// ---------------------------------------------------------------------------
// Streamed turn: POST /v1/assistant/threads/:id/messages/stream
// ---------------------------------------------------------------------------
// Same turn as POST .../messages, delivered as it happens instead of in one
// response. It is a POST, so EventSource cannot read it — the client posts
// with fetch and parses the `text/event-stream` body itself (which also means
// the Authorization header works normally, no ?token= escape hatch).
//
// The harness runs in rounds: the model may narrate, call tools, then narrate
// again. Every round's prose streams as `delta` frames; a `tool-call` frame
// with phase 'started' closes the current round, so the client folds whatever
// it has buffered into the visible reasoning trail and starts a fresh buffer.
// Only the final round survives as the persisted message, which arrives whole
// in `done` — so a client that ignores every delta still ends up correct.


export type AssistantStreamFrame =
  /** Current round's estimate, superseded by the saved reply on completion. */
  | { type: 'context'; context: AssistantThreadContext }
  /** The user's turn, persisted, with its real id — replaces the client's optimistic copy. */
  | { type: 'user-message'; message: AssistantMessageInfo; agentKey?: string; title?: string; titleVersion?: number }
  /** Coarse phase for the status line, ahead of any token. */
  | { type: 'status'; phase: 'thinking' | 'responding' }
  /** A chunk of the current round's prose. Append verbatim; never re-order. */
  | { type: 'delta'; text: string }
  /** One complete displayable provider summary part. Never part of the message. */
  | { type: 'reasoning-summary'; text: string }
  /** The resolved model or thread no longer supports the requested option. */
  | { type: 'reasoning-unavailable' }
  /** Tool lifecycle. 'started' also means "close the current round". */
  | { type: 'tool-call'; phase: 'started'; tool: string; arguments?: string }
  | { type: 'tool-call'; phase: 'finished'; tool: string; ok: boolean }
  /** A generative-UI block resolved server-side, safe to render as it lands. */
  | { type: 'ui-block'; block: AssistantUiBlock }
  /** The turn is ending in a question for the user; `done` carries it too. */
  | { type: 'prompt'; prompt: AssistantPrompt }
  /** Grounding documents accumulated so far — the sidebar can fill in mid-turn. */
  | { type: 'sources'; sources: AssistantSource[] }
  /** A suggested edit to the draft the turn was sent with, streaming into the editor (docs/features/34). */
  | { type: 'draft-edit'; edit: AssistantDraftEdit }
  /** Terminal success: the persisted assistant message, authoritative over every delta, and the thread's context use after it. */
  | { type: 'done'; message: AssistantMessageInfo; context?: AssistantThreadContext | null }
  /** Terminal failure. The user message is already persisted; the turn is not. */
  | { type: 'error'; error: ApiErrorPayload };

// ---------------------------------------------------------------------------
// Auth flow — login / signup / password restoration (session tokens on top of
// workspace: provider config, skills, MCP plugins, token accounting, call log.
// ---------------------------------------------------------------------------

/**
 * Which layer an effective config field came from.
 *
 * `clamped` (docs/features/25) is neither: the workspace asked for one thing
 * and the deployment ceiling gave it another. It exists because a silent clamp
 * is a lie about what the workspace is configured to do — the badge has to be
 * able to say "you asked for open; this deployment allows allowlist".
 */
export type AiSettingsSource = 'db' | 'env' | 'clamped';
export interface AiSettingsSourceMap {
  provider: AiSettingsSource;
  baseUrl: AiSettingsSource;
  model: AiSettingsSource;
  apiKey: AiSettingsSource;
  temperature: AiSettingsSource;
  maxToolCalls: AiSettingsSource;
  timeoutMs: AiSettingsSource;
  extractionMinConfidence: AiSettingsSource;
  extractionMaxChunks: AiSettingsSource;
  /** docs/features/25 — 'clamped' when the ceiling overrode the workspace. */
  webAccessMode: AiSettingsSource;
  /** Issue #68 — 'clamped' when AI_EXTERNAL_ACTIONS_ENABLED=false overrode the workspace. */
  externalAiActions: AiSettingsSource;
}

/**
 * Whether a page's AI actions menu may offer "Open in ChatGPT / Claude /
 * Cursor", which send the page to a vendor inside a URL (issue #68).
 *
 * The env flag is a ceiling, not a default: `effective` is the narrower of the
 * two, and `requested` survives beside it so the admin page can say that the
 * deployment overrode the workspace rather than silently showing "off".
 */
export interface ExternalAiActionsSettings {
  /** What the workspace asked for. Null = inherit the ceiling. */
  requested: boolean | null;
  /** The deployment ceiling (AI_EXTERNAL_ACTIONS_ENABLED). */
  ceiling: boolean;
  /** What applies: `requested ?? ceiling`, never above `ceiling`. */
  effective: boolean;
  /** 'clamped' when the workspace asked for true and the ceiling said false. */
  source: AiSettingsSource;
}

/**
 * A workspace setting the deployment caps: `requested` beside `ceiling` and
 * what applies, so the settings page can say the deployment overrode the
 * workspace instead of silently showing the lower value. The shape of
 * ExternalAiActionsSettings, for any value type.
 */
export interface CeilingSetting<T> {
  /** What the workspace asked for. Null = inherit the ceiling. */
  requested: T | null;
  /** The deployment ceiling (the env var). */
  ceiling: T;
  /** What applies: `requested ?? ceiling`, never above `ceiling`. */
  effective: T;
  /** 'clamped' when the workspace asked for more than the ceiling. */
  source: AiSettingsSource;
}

/** A workspace override of an env default that is not a ceiling — raising it widens nothing. */
export interface OverrideSetting<T> {
  /** What the workspace set. Null = inherit the env default. */
  requested: T | null;
  /** What applies. */
  effective: T;
  source: 'db' | 'env';
}

/**
 * Agent-session memory settings (issue #73). The switch and the two rate
 * limits are capped by CAPTURE_*; the thresholds are tuning — an embedding
 * model's cosine scale differs, and moving them widens nothing.
 */
export interface CaptureSettings {
  enabled: CeilingSetting<boolean>;
  /** Captures one API key may stage per rolling hour. */
  perKeyPerHour: CeilingSetting<number>;
  /** Captures the workspace accepts per rolling day, all keys together. */
  perWorkspacePerDay: CeilingSetting<number>;
  /** Cosine to the nearest page at or above which a capture is a duplicate candidate. */
  dedupeThreshold: OverrideSetting<number>;
  /** Cosine at or above which a capture amends that page instead of starting a new one. Never above `dedupeThreshold`. */
  amendThreshold: OverrideSetting<number>;
  /** The page new captured pages nest under; null for the project root. */
  parentDocumentId: string | null;
}

// ---- Web research: access mode and source policies (docs/features/25) ------

/**
 * How much of the open web this workspace may reach.
 *
 * - `off` — the two web tools are not offered to the model at all. The default,
 *   and what every deployment that never sets WEB_ACCESS_MODE keeps.
 * - `allowlist` — an unlisted domain is refused; policy rows say what may be
 *   fetched.
 * - `open` — an unlisted domain is fetched; policy rows say what may not be.
 *
 * The same value is both the env ceiling and the workspace setting, and the
 * effective one is the *narrower* of the two: a settings row must never widen
 * what the model reaches (the rule feature 20 committed to for tool
 * allowlists).
 */
export type WebAccessMode = 'off' | 'allowlist' | 'open';

/** Narrowness order — index 0 is the narrowest. Exported so the clamp is one comparison. */
export const WEB_ACCESS_MODES: readonly WebAccessMode[] = ['off', 'allowlist', 'open'];

/** The effective web-access configuration, with the ceiling shown beside it. */
export interface WebAccessSettings {
  /** What the workspace asked for. Null = inherit the ceiling. */
  requested: WebAccessMode | null;
  /** The deployment ceiling (WEB_ACCESS_MODE). */
  ceiling: WebAccessMode;
  /** What actually applies: the narrower of `requested` and `ceiling`. */
  effective: WebAccessMode;
  /** 'clamped' when `requested` was wider than `ceiling` — the page must say so. */
  source: AiSettingsSource;
  /** False when WEB_SEARCH_URL is unset: fetching works, searching cannot. */
  searchConfigured: boolean;
}

/**
 * One exception to whatever the mode's default reading is.
 *
 * `allow` is the only enforceable field, so it is the only field there is — a
 * tier ladder (trusted/untrusted) reduces to instructions in a prompt, and a
 * prompt rule is advisory. Under `allowlist`, rows with `allow: true` are what
 * may be fetched; under `open`, rows with `allow: false` are what may not be.
 * The boolean exists for the exception inside either reading: `open` with
 * `example.com` denied and `docs.example.com` allowed.
 */
export interface SourcePolicy {
  id: string;
  workspaceId: string;
  /** Host pattern: `example.com` (matches subdomains) or `docs.example.com`. */
  pattern: string;
  allow: boolean;
  /** Why this row exists, for whoever inherits the list. */
  note: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
}

export interface ListSourcePoliciesResponse {
  policies: SourcePolicy[];
  /** The access configuration these rows are read under — the list means nothing without it. */
  webAccess: WebAccessSettings;
}

export interface CreateSourcePolicyRequest {
  workspaceId: string;
  pattern: string;
  allow: boolean;
  note?: string | null;
}

export interface UpdateSourcePolicyRequest {
  pattern?: string;
  allow?: boolean;
  note?: string | null;
}

/** Why a URL was refused — the reason a refusal message names. */
export type WebAccessDenial = 'mode-off' | 'not-allowlisted' | 'blocked' | 'unsafe';


export interface CheckSourcePolicyResponse {
  allowed: boolean;
  /** Absent when allowed. */
  reason?: WebAccessDenial;
  /** The host the decision was made about. */
  host: string;
  /** The row that decided it, when a row did. Null means the mode's own default. */
  matchedPattern: string | null;
  effective: WebAccessMode;
}

export const AI_PROVIDERS = ['none', 'openai-compatible', 'deepseek', 'gen-api', 'opencode', 'opencode-go'] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];

export interface QualityAuditSettings {
  days: number;
  source: 'db' | 'env';
  /** QUALITY_AUDIT_DAYS — what a cleared override goes back to. */
  defaultDays: number;
}

// GET /v1/ai/settings?workspaceId= — the credential itself is never returned.
export interface AiSettingsResponse {
  workspaceId: string;
  provider: AiProvider;
  baseUrl: string;
  model: string;
  /** A key is configured (from the DB or from env). */
  hasApiKey: boolean;
  /** Last-4 hint of the stored key, when one is stored in the DB. */
  apiKeyHint: string | null;
  /** A key is stored but no longer decrypts (#1106): calls go without one until it is saved again. */
  apiKeyUnreadable: boolean;
  temperature: number;
  maxToolCalls: number;
  timeoutMs: number;
  /** Relation-extraction tuning, resolved from the DB override or EXTRACTOR_*. */
  extractionMinConfidence: number;
  extractionMaxChunks: number;
  agentModeEnabled: boolean;
  pricePromptPerMTok: number | null;
  priceCompletionPerMTok: number | null;
  priceCachedPerMTok: number | null;
  priceCurrency: CostCurrency | null;
  /** Quotas. null = unlimited; only enforced while enforceBudget is true. */
  workspaceMonthlyTokenBudget: number | null;
  defaultUserMonthlyTokenBudget: number | null;
  enforceBudget: boolean;
  sources: AiSettingsSourceMap;
  /** How much of the open web the assistant may reach (docs/features/25). */
  webAccess: WebAccessSettings;
  /**
   * How often the auditor re-scores an unchanged page (#74). `days` applies;
   * `source` says whether it is this workspace's override or QUALITY_AUDIT_DAYS.
   */
  qualityAudit: QualityAuditSettings;
  /** Whether the page AI actions menu may open external AI vendors (issue #68). */
  externalAiActions: ExternalAiActionsSettings;
  /** Agent-session memory: whether coding agents may propose captures, and how many (issue #73). */
  capture: CaptureSettings;
  /** Per-purpose routing into the workspace's provider profiles. */
  routing: AiRouting;
  /** The decision pre-filters (#530): whether the deployment allows them, and their thresholds. */
  decision: DecisionSettings;
  /** False when SETTINGS_ENCRYPTION_KEY is unset — the UI must disable key entry. */
  canStoreSecrets: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
}

/**
 * GET /v1/ai/page-actions?workspaceId= — what a page's AI actions menu may
 * offer (issue #68). Viewer-readable, unlike the admin-only settings: every
 * reader sees the menu, and the menu must not offer what the workspace has
 * switched off.
 */
export interface AiPageActionsResponse {
  /** The effective external-actions switch, already clamped by the env ceiling. */
  externalAiActions: boolean;
  /** Menu entries, in menu order; the external ones are absent when switched off. */
  actions: AiActionId[];
  /** Inline-prompt size before "Open in…" falls back to the clipboard (AI_ACTION_INLINE_MAX_CHARS). */
  inlineMaxChars: number;
}

// ---- Provider profiles & routing -------------------------------------------

export const AI_PROVIDER_KINDS = ['openai-compatible', 'deepseek', 'gen-api', 'opencode', 'opencode-go'] as const;
export type AiProviderKind = (typeof AI_PROVIDER_KINDS)[number];
export type AiProviderStatus = 'unknown' | 'ok' | 'error';

/**
 * Per-provider defaults, so `provider=deepseek` works with nothing but an API
 * key. Here rather than in the resolver because the settings page shows what an
 * empty field falls back to, and must not guess.
 */
export const PROVIDER_DEFAULTS: Readonly<Record<string, { baseUrl: string; model: string }>> = {
  deepseek: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' },
  /**
   * gen-api.ru is an OpenAI-compatible aggregator (the shape OpenRouter has):
   * one credential, many upstream models addressed by id, on a dedicated
   * proxy subdomain rather than the marketing domain. `model` is therefore a
   * default rather than a constraint — `claude-sonnet-4-5`, `gemini-2-5-flash`
   * and the rest are all valid values for it.
   */
  'gen-api': { baseUrl: 'https://proxy.gen-api.ru/v1', model: 'gpt-6-2-sol' },
  /**
   * OpenCode's OpenAI-compatible inference endpoint. `opencode` is the
   * pay-as-you-go Console API; `opencode-go` is the Go subscription, whose
   * inference calls additionally require `x-opencode-session` (#1761).
   */
  opencode: { baseUrl: 'https://opencode.ai/inference/openai/v1', model: 'deepseek-v4.1-flash' },
  'opencode-go': { baseUrl: 'https://opencode.ai/inference/go/openai/v1', model: 'deepseek-v4.1-flash' },
};

/** The currencies a price or a cost is held in. No rate between them is kept, so they are never added together. */
export const COST_CURRENCIES = ['USD', 'RUB'] as const;
export type CostCurrency = (typeof COST_CURRENCIES)[number];

/** What gen-api bills and reports in: `cost` from gen-stt and `usage.cost` from its chat proxy (#793). */
export const GEN_API_COST_CURRENCY: CostCurrency = 'RUB';

/** An amount, in millionths of its currency. */
export interface CostAmount {
  micros: number;
  currency: CostCurrency;
}

/**
 * List prices per 1M tokens, used only to put a number next to the token counts.
 * Overridable per provider because this table will go stale and self-hosted
 * models are free. Standard rates; a model the vendor stops listing comes off.
 *
 * Every row was compared with its vendor's page on 2026-11-07: https://developers.openai.com/api/docs/pricing,
 * https://platform.claude.com/docs/en/about-claude/pricing, https://gen-api.ru/pricing
 * (rubles per 1K tokens there, so × 1000 here). DeepSeek's page
 * (https://api-docs.deepseek.com/quick_start/pricing.md) no longer lists
 * `deepseek-chat` or `deepseek-reasoner`, and its prices move with the hour, so
 * a DeepSeek provider sets its own.
 */
const MODEL_LIST_PRICES: Readonly<
  Record<string, { prompt: number; cachedPrompt?: number; completion: number; currency: CostCurrency }>
> = {
  'gpt-4o': { prompt: 2.5, cachedPrompt: 1.25, completion: 10, currency: 'USD' },
  'gpt-4o-mini': { prompt: 0.15, cachedPrompt: 0.075, completion: 0.6, currency: 'USD' },
  'gpt-4.1': { prompt: 2, cachedPrompt: 0.5, completion: 8, currency: 'USD' },
  'gpt-4.1-mini': { prompt: 0.4, cachedPrompt: 0.1, completion: 1.6, currency: 'USD' },
  'claude-sonnet-4-5': { prompt: 3, cachedPrompt: 0.3, completion: 15, currency: 'USD' },
  'claude-opus-4-5': { prompt: 5, cachedPrompt: 0.5, completion: 25, currency: 'USD' },
  // gen-api's own ids. A chat call reports what it was charged, so this only prices one that does not.
  // 636/2282 ₽ per 1M tokens: measured 2026-11-25 against gen-api's own billing (two probes, max_tokens=1).
  'gpt-6-2-sol': { prompt: 636, completion: 2282, currency: 'RUB' },
  // TypeSafe Jev through gen-api (#530): input only, output is free.
  'jev-1-13': { prompt: 10.5, completion: 0, currency: 'RUB' },
  'jev-latest': { prompt: 10.5, completion: 0, currency: 'RUB' },
};

export interface ModelPrice {
  /** Per 1M tokens, in `currency`. */
  prompt: number;
  completion: number;
  /** Per 1M prompt tokens served from the provider's cache; null charges them at `prompt`. */
  cachedPrompt: number | null;
  currency: CostCurrency;
  /** True when a configured price decided either side, rather than the list alone. */
  custom: boolean;
}

/** A model's own prices: a row of `ai_settings` or `ai_models`, or nothing. */
export interface ConfiguredPrice {
  pricePromptPerMTok?: number | null;
  priceCompletionPerMTok?: number | null;
  priceCachedPerMTok?: number | null;
  priceCurrency?: CostCurrency | null;
}

/**
 * Context windows of well-known model codes, in tokens (#1790). Only a fallback
 * for a model whose row carries no window of its own (the inline default config
 * has no row at all) or whose provider's `/models` does not report one: discovery
 * reads `limit.context`, `max_input_tokens`, `context_length` and `max_model_len`
 * where a provider publishes one, and an admin may set one per model. A code
 * missing here simply has no window shown or checked — never guessed. Checked
 * against the vendors' docs, opencode's model list and DeepSeek's pricing page on
 * 2026-12-17 (DeepSeek's `/models` reports no window at all).
 */
const MODEL_CONTEXT_LIMITS: Readonly<Record<string, number>> = {
  'deepseek-v4.1-flash': 1_000_000,
  // DeepSeek's current API names (pricing page: context length 1M, output 384K).
  'deepseek-flash': 1_000_000,
  'deepseek-v4-pro': 1_000_000,
  'gpt-4o': 128_000,
  'gpt-4o-mini': 128_000,
  'gpt-4.1': 1_047_576,
  'gpt-4.1-mini': 1_047_576,
  'claude-sonnet-4-5': 200_000,
  'claude-opus-4-5': 200_000,
};

/**
 * The context window a call to `model` fits in, or null when unknown: the
 * row's own number wins, else the code table. The one rule behind both the
 * donut a member sees and the check before a call (#1790).
 */
export function contextWindowOf(model: string, configured?: number | null): number | null {
  if (configured != null) return configured;
  return MODEL_CONTEXT_LIMITS[model] ?? null;
}

/**
 * What a call to `model` is priced at, or null when it cannot be priced — the
 * one rule behind both the stored cost estimate and the settings row, so the
 * page cannot promise a number the usage table then leaves empty. Each side
 * falls back to the list on its own; a model missing a side has no price.
 */
export function effectiveModelPrice(model: string, configured: ConfiguredPrice = {}): ModelPrice | null {
  const { pricePromptPerMTok, priceCompletionPerMTok, priceCachedPerMTok } = configured;
  const custom = pricePromptPerMTok != null || priceCompletionPerMTok != null;
  const listed = MODEL_LIST_PRICES[model];
  // A price stored before #793 has no currency, and was entered in USD.
  const currency = configured.priceCurrency ?? (custom ? 'USD' : (listed?.currency ?? 'USD'));
  // The list fills a side only in its own currency: there is no rate to convert it at.
  const list = listed?.currency === currency ? listed : undefined;
  const prompt = pricePromptPerMTok ?? list?.prompt;
  const completion = priceCompletionPerMTok ?? list?.completion;
  if (prompt == null || completion == null) return null;
  // A list cached rate discounts the list prompt rate, so a configured prompt rate does not borrow it.
  const cachedPrompt = priceCachedPerMTok ?? (pricePromptPerMTok == null ? (list?.cachedPrompt ?? null) : null);
  return { prompt, completion, cachedPrompt, currency, custom };
}

/**
 * A named provider: a connection. What it serves is listed separately
 * ({@link AiModelSummary}), and each purpose is routed at a model.
 */
export interface AiProviderSummary {
  id: string;
  workspaceId: string;
  name: string;
  provider: AiProviderKind;
  baseUrl: string | null;
  hasApiKey: boolean;
  apiKeyHint: string | null;
  /** A key is stored but no longer decrypts (#1106): calls go without one until it is saved again. */
  apiKeyUnreadable: boolean;
  temperature: number | null;
  maxToolCalls: number | null;
  timeoutMs: number | null;
  enabled: boolean;
  status: AiProviderStatus;
  lastError: string | null;
  lastCheckedAt: string | null;
  createdAt: string;
  updatedAt: string;
}
// GET /v1/ai/providers?workspaceId=
export interface ListAiProvidersResponse {
  providers: AiProviderSummary[];
}

/**
 * What a provider is being used for. Chat and agent turns, background draft
 * review/suggestion, and the worker's relation extraction are the three jobs
 * a workspace may want on different models.
 *
 * `decision` (#530) is the odd one: a typed yes/no model (TypeSafe Jev through
 * gen-api, docs/features/67) that pre-filters a few LLM calls. It never falls
 * back to the inline config — with no profile routed to it, nothing is asked.
 */
export type AiPurpose = 'chat' | 'review' | 'extraction' | 'decision';

/**
 * Which model serves each purpose. null = fall back to the inline config, then
 * env — except `decision`, where null means off.
 */
export interface AiRouting {
  chat: string | null;
  review: string | null;
  extraction: string | null;
  decision: string | null;
}

/** The call sites a decision pre-filters (#530). */
export const DECISION_SITES = ['arbiter', 'citation', 'harvest', 'memory'] as const;
export type DecisionSite = (typeof DECISION_SITES)[number];

/**
 * The Jev model a decision route asks when its profile names none of its own.
 * Pinned: `jev-latest` moves on every vendor release, and a threshold tuned on
 * one release can shift on the next (docs/features/67).
 */
export const DECISION_DEFAULT_MODEL = 'jev-1-13';

/**
 * The probability at or above which a pre-filter lets an item through, as
 * measured in docs/features/67 on {@link DECISION_DEFAULT_MODEL}. A workspace
 * override is sparse and records the model it was saved against.
 */
export const DECISION_THRESHOLDS: Record<DecisionSite, number> = {
  arbiter: 0.2,
  citation: 0.5,
  harvest: 0.5,
  // ponytail: not measured (#993) — the arbiter's pair-screen value; tune on real banks before trusting the cut
  memory: 0.2,
};

export interface DecisionSettings {
  /** False when the deployment's DECISION_PROVIDER is `none`: no route is honoured, whatever is saved. */
  available: boolean;
  /** Per site, the override (null = the code default) and what applies. */
  thresholds: Record<DecisionSite, { requested: number | null; effective: number }>;
  /** The model the thresholds were tuned on: the code default's, or the route's when an override was saved. */
  tunedOn: string;
}

/** How a model joined the workspace: ticked from a provider's list, or typed by its code name. */
export const AI_MODEL_SOURCES = ['fetched', 'manual'] as const;
export type AiModelSource = (typeof AI_MODEL_SOURCES)[number];

/** A model a provider serves, by the code name its API knows it under. */
export interface AiModelSummary extends Required<ConfiguredPrice> {
  effortLevels: ReasoningEffort[];
  id: string;
  workspaceId: string;
  /** Null on a model of the default config, which has no provider row. */
  providerId: string | null;
  providerName: string | null;
  code: string;
  source: AiModelSource;
  /** Whether members may pick it for a thread. An agent or a route may use it either way. */
  inChat: boolean;
  /** False while its provider is off: hidden from every picker, and pins at it fall through. */
  available: boolean;
  /** The provider's kind, or the default config's. */
  kind: AiProvider;
  /** Admin-declared capabilities, overriding the model table. Null = use the table. */
  capabilities: AgentCapability[] | null;
  /** Its class (#1121), set by an admin; null = unknown, never picked for an agent's minimum tier. */
  tier: ModelTier | null;
  /**
   * The context window, in tokens (#1790): the provider's discovered number or
   * an admin's own; null = unknown. The fallback code table is applied when
   * resolving a call, not stored here.
   */
  contextLimit: number | null;
}
// GET /v1/ai/models?workspaceId=
export interface ListAiModelsResponse {
  models: AiModelSummary[];
}

/** What a member sees for a thread: a code and whose it is, never endpoints or credentials. */
export interface AiModelChoice {
  effortLevels: ReasoningEffort[];
  /** Supports one-turn reasoning summaries on this connection. */
  reasoning?: boolean;
  id: string;
  code: string;
  /** Null for a model of the default config. */
  providerName: string | null;
}
// GET /v1/ai/models/choices?workspaceId=
export interface ListAiModelChoicesResponse {
  defaultEffortLevels: ReasoningEffort[];
  defaultReasoning?: boolean;
  /** "In chat" models of every enabled provider. Empty hides the picker. */
  models: AiModelChoice[];
  /** The code an unpinned thread runs on; null when nothing can run. */
  defaultModel: string | null;
}

/**
 * One model a provider says it serves (#1760), with the list price it publishes.
 * The prices are per 1M tokens, in USD — the shape opencode and models.dev list
 * (`cost.text.input.price`), which is the only one read; a provider that sends
 * none leaves them out rather than guessing.
 */
export interface AiDiscoveredModel {
  code: string;
  /** The display name, when the upstream differs from the code. */
  name?: string;
  /** The context window, in tokens. */
  contextLimit?: number;
  /** The most tokens one reply may ask for. */
  outputLimit?: number;
  /** Separate input ceiling, when the provider publishes one. */
  inputLimit?: number;
  /** Maximum tool executions. An explicit zero disables tool use. */
  maxToolCalls?: number;
  /** Optional per-result token limit, separate from generated output. */
  toolResultLimit?: number;
  pricePromptPerMTok?: number;
  priceCompletionPerMTok?: number;
  priceCachedPerMTok?: number;
}

// POST /v1/ai/models/discover
export interface DiscoverAiModelsResponse {
  ok: boolean;
  /** What the provider says it serves, sorted by code. Nothing is added until an admin ticks it. */
  models: AiDiscoveredModel[];
  /** The upstream message, verbatim: many endpoints have no model list at all. */
  error?: string;
}

// POST /v1/ai/settings/test
export interface AiConnectionTestResponse {
  ok: boolean;
  model: string;
  latencyMs: number;
  error?: string;
}

// ---- Skills ----------------------------------------------------------------

/**
 * Where a skill's text came from (#70). `manual`: an admin wrote it. `repo`: a
 * guidance file in a connected repository (`AGENTS.md`, `CLAUDE.md`, …),
 * imported disabled. Generated skills come from the proposal review workflow.
 */
export const AI_SKILL_SOURCES = ['manual', 'repo', 'generated'] as const;
export type AiSkillSource = (typeof AI_SKILL_SOURCES)[number];

/** A skill's instruction budget — the DTO's cap and one turn's whole skill budget. */
export const AI_SKILL_INSTRUCTIONS_MAX = 8_000;

export interface SkillProposalSummary {
  id: string;
  operationId: string;
  /** A private correction to a shared reference creates a personal skill. */
  action: 'create' | 'patch';
  ownerId: string | null;
  projectId: string | null;
  createdBy: string;
  agentKey: string;
  createdAt: string;
  name: string;
  targetId: string | null;
  baseRevision: string | null;
  before: string | null;
  /** New instructions or the replacement for the single line in before. */
  instructions: string;
  rationale: string;
  bankId: string;
  evidenceIds: string[];
  mode: SkillLearningMode;
  canReview: boolean;
  canApprove: boolean;
  stale: boolean;
  edit: number;
  editedBy: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'auto';
  decidedBy: string | null;
  decidedAt: string | null;
  skillId: string | null;
}

export interface ListSkillProposalsResponse {
  proposals: SkillProposalSummary[];
}

export const SKILL_CURATION_ACTIONS = ['keep', 'pin', 'unpin', 'archive', 'restore', 'opt-in', 'opt-out'] as const;
export type SkillCurationAction = (typeof SKILL_CURATION_ACTIONS)[number];
export type SkillCuration = 'active' | 'stale' | 'regression' | 'overlap' | 'pinned' | 'archived';

export interface SkillUsage {
  uses: number;
  lastUsed: string | null;
  accepted: number;
  failed: number;
  unknown: number;
  corrections: number;
}

export interface SkillRevisionSummary {
  usage: SkillUsage;
  id: string;
  revision: string;
  instructions: string;
  action: 'base' | 'approved' | 'auto' | 'rollback' | 'archive' | 'auto-archive' | 'restore';
  actorId: string | null;
  agentKey: string | null;
  proposalId: string | null;
  restoredFrom: string | null;
}

export interface SkillHistoryResponse {
  canCurate: boolean;
  curation: SkillCuration;
  overlapWith: string | null;
  /** Null unless this revision is eligible for a personal opt-in. */
  autoArchive: boolean | null;
  usage: SkillUsage;
  currentRevision: string;
  canRollback: boolean;
  revisions: SkillRevisionSummary[];
}

export interface AiSkillSummary {
  curation?: SkillCuration;
  /** Present only on the caller's private generated skills. */
  ownerId?: string;
  /** Null for a workspace skill. A project skill applies only in its project. */
  projectId: string | null;
  id: string;
  workspaceId: string;
  name: string;
  description: string;
  instructions: string;
  triggers: string[];
  enabled: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  source: AiSkillSource;
  /** The repository connector a `repo` skill was imported from; null for `manual`. */
  sourceConnectorId: string | null;
  /** That connector's current name, resolved on read; null once the connector is gone. */
  sourceConnectorName: string | null;
  /** Repo-relative path of the guidance file. */
  sourcePath: string | null;
  /** SHA-256 of the file's content as last seen upstream. */
  sourceSha: string | null;
  /**
   * Upstream text that differs from `instructions` and waits for an admin's
   * Accept. An enabled skill's live text never changes on a sync.
   */
  pendingInstructions: string | null;
  /** When the file disappeared upstream; the skill was disabled then. */
  sourceRemovedAt: string | null;
}
// GET /v1/ai/skills?workspaceId=
export interface ListAiSkillsResponse {
  skills: AiSkillSummary[];
}

// ---- Styleguides (#74) -------------------------------------------------------

/**
 * What an `ai_skills` row is. A `skill` joins a turn by trigger word or pick; a
 * `styleguide` never does — the linter injects it explicitly, and it is listed
 * under its own routes, never in `GET /v1/ai/skills`.
 */
export const AI_SKILL_KINDS = ['skill', 'styleguide'] as const;
export type AiSkillKind = (typeof AI_SKILL_KINDS)[number];

/** A rule's severity is the rule's, never the model's: a violation inherits it. */
export const STYLE_RULE_SEVERITIES = ['error', 'warning', 'suggestion'] as const;
export type StyleRuleSeverity = (typeof STYLE_RULE_SEVERITIES)[number];

/** One rule's text, and each side of its example. */
export const STYLE_RULE_TEXT_MAX = 500;
/**
 * A rule id: a stable slug, so a finding, a thread and the dashboard can name
 * the rule a violation breaks after its text is reworded.
 */
export const STYLE_RULE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface StyleRule {
  id: string;
  /** The rule in plain words, as the team agreed it. Trusted: only admins write it. */
  text: string;
  severity: StyleRuleSeverity;
  enabled: boolean;
  example?: { bad: string; good: string };
}

export interface StyleguideSummary {
  id: string;
  workspaceId: string;
  /** Null = the workspace's styleguide; set = it replaces that one for this project. */
  projectId: string | null;
  name: string;
  description: string;
  rules: StyleRule[];
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * GET /v1/ai/styleguides?workspaceId=&projectId=
 *
 * `styleguide` is the one that applies to a page of that project: the project's
 * own when it has one, else its methodology's (#1121), else the workspace's. `scope` says which it was, so the
 * editor can show "inherited" rather than pretend the project wrote it.
 */
export interface GetStyleguideResponse {
  styleguide: StyleguideSummary | null;
  scope: 'project' | 'methodology' | 'workspace' | null;
  /** STYLEGUIDE_MAX_RULES — the form's limit, and the PUT's. */
  maxRules: number;
}

/** One rule broken by the text, grounded in a verbatim quote of it. */
export interface LintViolation {
  ruleId: string;
  /** Copied from the rule, whatever the model said. */
  severity: StyleRuleSeverity;
  /** Found verbatim in the linted text — an ungrounded quote is dropped, not shown. */
  quote: string;
  message: string;
  suggestion?: string;
}

// POST /v1/assistant/lint
export interface AssistantLintResponse {
  /** False when no model is configured for the linter, or the linter agent is disabled. */
  enabled: boolean;
  /** The styleguide the text was checked against; null when none applies (no model call then). */
  styleguide: { id: string; name: string; scope: 'project' | 'methodology' | 'workspace' } | null;
  violations: LintViolation[];
  /**
   * Violations the model reported but the harness refused: an unknown or
   * disabled rule id, or a quote not found in the text. Counted so a model that
   * invents is visible as one, never shown as a finding.
   */
  dropped: number;
}

// ---- Repo guidance import (#70) ---------------------------------------------

/**
 * The guidance files read from a connected repository, at the repository root
 * and at the connector's `subdir` root. Exact paths, plus one directory of
 * Cursor rule files. One list read by the importer and shown by the UI.
 */
export const GUIDANCE_FILE_PATTERNS = [
  'AGENTS.md',
  'CLAUDE.md',
  '.cursorrules',
  '.github/copilot-instructions.md',
  '.cursor/rules/*.mdc',
] as const;

/** A guidance file above this is skipped, not truncated: it is not a rules file. */
export const GUIDANCE_FILE_MAX_BYTES = 65_536;
/** Files one import takes at most — `.cursor/rules/` can hold dozens. */
export const GUIDANCE_MAX_FILES = 20;

const GUIDANCE_EXACT: ReadonlySet<string> = new Set(['AGENTS.md', 'CLAUDE.md', '.cursorrules', '.github/copilot-instructions.md']);

/**
 * The guidance paths among a repository's files, sorted, at the root and at
 * `subdir`'s root. `.cursor/rules/` is read one level deep only.
 */
export function guidancePaths(paths: Iterable<string>, subdir: string): string[] {
  const roots = [''];
  const sub = subdir.replace(/^\/+|\/+$/g, '');
  if (sub) roots.push(`${sub}/`);
  const found = new Set<string>();
  for (const path of paths) {
    for (const root of roots) {
      if (!path.startsWith(root)) continue;
      const rest = path.slice(root.length);
      const rule = rest.startsWith('.cursor/rules/') ? rest.slice('.cursor/rules/'.length) : null;
      if (GUIDANCE_EXACT.has(rest) || (rule !== null && rule.endsWith('.mdc') && !rule.includes('/'))) found.add(path);
    }
  }
  return [...found].sort();
}

// POST /v1/connectors/:id/guidance/import
export interface RepoGuidanceImportResponse {
  connectorId: string;
  /** Guidance files found, before the size and count caps. */
  found: number;
  created: number;
  /** Disabled skills whose text was replaced with the new upstream text. */
  updated: number;
  /** Enabled skills whose new upstream text now waits in `pendingInstructions`. */
  pending: number;
  /** Skills disabled because their file is gone upstream. */
  removed: number;
  unchanged: number;
  /** Files read but cut to `AI_SKILL_INSTRUCTIONS_MAX` characters. */
  truncated: string[];
  skipped: Array<{ path: string; reason: 'oversize' | 'empty' | 'limit' }>;
}

// ---- Plugins (MCP servers) -------------------------------------------------

export type AiPluginTransport = 'streamable-http' | 'sse';
export type AiPluginStatus = 'unknown' | 'connected' | 'error';

/** One tool discovered from an MCP server's listTools(). */
export interface AiPluginTool {
  name: string;
  description: string;
  /** The server's own JSON Schema for the tool's arguments, passed to the model verbatim. */
  inputSchema?: Record<string, unknown>;
}

export interface AiPluginSummary {
  id: string;
  workspaceId: string;
  name: string;
  transport: AiPluginTransport;
  url: string;
  authHeader: string | null;
  /** A credential is stored for this plugin (the value itself is never returned). */
  hasAuthValue: boolean;
  enabled: boolean;
  /** Tools offered to the model. Empty = every discovered tool. */
  enabledTools: string[];
  discoveredTools: AiPluginTool[];
  status: AiPluginStatus;
  lastError: string | null;
  lastCheckedAt: string | null;
  createdAt: string;
  updatedAt: string;
}
// GET /v1/ai/plugins?workspaceId=
export interface ListAiPluginsResponse {
  plugins: AiPluginSummary[];
}
// POST /v1/ai/plugins/:id/test
export interface AiPluginTestResponse {
  ok: boolean;
  tools: AiPluginTool[];
  error?: string;
}

// ---- Usage & budgets -------------------------------------------------------

export type AiUsageOperation =
  | 'ask'
  | 'chat'
  | 'chat-stream'
  | 'chat-title'
  | 'review'
  | 'suggest'
  | 'glossary'
  | 'import'
  | 'workflow'
  /** The router's classifier call (docs/features/20). */
  | 'route'
  /** A background agent run (docs/features/20). */
  | 'agent'
  /** Cleaning up or merging a staged connector item (docs/features/26). */
  | 'connector'
  /**
   * Deriving a documentation page from source code (docs/features/27). One row
   * per unit, so a repository's first sync is visible as the spend it is — and
   * a re-sync of an unchanged module is visible as the absence of one.
   */
  | 'codebase'
  /**
   * The repo wiki's own model calls (docs/features/46): a flow's sequence
   * diagram, drafted as JSON, and a section read with the code tools at effort
   * `high`. Separate from `codebase` so the extra spend the wiki adds over the
   * one narration per page is visible as its own line.
   */
  | 'wiki'
  /** A release page's summary and its "possibly breaking" suspicions (docs/features/46). */
  | 'changelog'
  /** Drafting a page from a chat conversation somebody saved (issue #71). */
  | 'chat-capture'
  /** Drafting a component page from its code, for "Document this component" (#236). */
  | 'component-draft'
  /** Checking text against the styleguide (#74): the editor's check, the MCP tool, a merge request's lint. */
  | 'lint'
  /** Scoring a page's clarity, completeness and style for the quality auditor (#74). */
  | 'audit'
  /**
   * One `note-auditor` pass's model calls (#1439, docs/features/88 §
   * Cross-workspace audit): a note read against the pages **one** workspace can
   * open. Distinct from `audit`, which scores a page's quality — this one
   * compares a person's note to pages.
   *
   * One row per upstream model round (doc 41: every upstream call writes one
   * usage row), each carrying the pass's `agent_runs` row and attributed to the
   * workspace whose budget gated it, so a workspace's report shows exactly what
   * its audit spent.
   */
  | 'note-audit'
  /** Judging whether two passages contradict each other, one call per pair (#81). */
  | 'contradiction'
  /** Summarising one community of pages for global questions (#81). */
  | 'community'
  /** Reading a chat thread a person asked to harvest into captures (#82). */
  | 'harvest'
  /** Asking the decision model whether a cited passage supports its sentence (#530). One row per cited sentence. */
  | 'citation_check'
  /**
   * The learner's `coach` drafting one proposed learning from a cluster of
   * dismissed findings (#305). Billed to no person: the row's `userId` is the
   * zeros stub, since no one asked for it.
   */
  | 'coach'
  /** Splitting retained text into facts for a memory bank (#986). One row per extraction call. */
  | 'memory-extract'
  /** Asking the decision model whether a recalled memory helps the query (#986), when the request asks to prune. One row per candidate. */
  | 'memory-recall'
  /** Answering a question over a memory bank's recalled memories (#986): one row per reflect. */
  | 'memory-reflect'
  /** One background review of retained evidence for a skill draft (#1832). */
  | 'skill-review'
  /** One isolated review request for an immutable imported package (#1914). */
  | 'skill-package-review'
  /** Generating a saved mental model, or structured output from its merged delta document (#1160). */
  | 'memory-mental-model'
  /** The `consolidator` folding a bank's new facts into observations (#993). One row per batch, billed to no person (the zeros stub). */
  | 'memory-consolidate'
  /** Asking the decision model whether a new fact bears on an existing observation (#993), before consolidation. One row per pair. */
  | 'memory-consolidate-screen'
  /**
   * Inferring graph relations from a chunk during ingestion. One row per chunk
   * call, so a reindex of a large corpus is visible as the spend it is.
   */
  | 'extraction'
  /**
   * A question to a published site's Ask (issue #77 phase 3). No person asked
   * it as a member: the row's `userId` is the site's id, and usage labels it
   * by the site's slug.
   */
  | 'public_ask'
  /** The `tester` filling one operation's QA test suite (#468). One row per Generate; a cached suite costs none. */
  | 'test-suite'
  /** The `tester` ranking one operation's fixture candidates (#483). One row per Ask tester on a new candidate set. */
  | 'test-fixture-ranking'
  /**
   * Transcribing one memo's recording (#551). One row per memo, billed to its
   * uploader; tokens are zero and `audioSeconds` carries the length.
   */
  | 'transcription'
  /**
   * Comparing one memo's or note's diarized voices with the workspace's voice
   * profiles (#1404 / 3.4, docs/features/89 § Thresholds). One row per matching run,
   * billed by the audio seconds the sampler actually embedded; the model runs
   * locally, so tokens are zero and no cost is recorded.
   */
  | 'speaker-match'
  /** The `secretary` reading one memo's transcript and proposing pages (#551). */
  | 'memo'
  /** Sorting one memo before it is analysed: its type, project and tags (#879). One row per memo, on the secretary's model. */
  | 'memo-triage'
  /** The `interpreter` drafting a `web` source's extraction recipe (#674): on a held version, or a person's Draft. */
  | 'source-recipe'
  /** The `sentinel` judging a page that links a `web` source against what its new version changed (#674, phase 5b). One row per page. */
  | 'source-judge'
  /** The `scaffolder` drafting a derived blueprint's styleguide and page guidance (#716). One row per derive. */
  | 'blueprint-derive'
  /** The `scaffolder` drafting a whole blueprint from a person's description, with read tools (#716, Describe it). One row per model round. */
  | 'blueprint-generate'
  /** One round of the Describe it interview: the `scaffolder` asking what the brief left open (#731). The draft that ends it is `blueprint-generate`. */
  | 'blueprint-interview'
  /** One call of the workspace purpose interview (#934): a round of questions or the picked uses, on the scaffolder's model. */
  | 'purpose-interview'
  /** The `configurator` drafting a configuration proposal from a goal, with read tools (#1250). One row per model round. */
  | 'configurator';

export type AiUsageGroupBy = 'user' | 'model' | 'day' | 'project';
/** The `project` breakdown's bucket for calls made for no single project (#927). */
export const AI_USAGE_UNATTRIBUTED = 'unattributed';

/** One row of the per-user (or per-model, or per-project) usage breakdown. */
export interface AiUsageBucket {
  /** userId, model name, ISO date, or project id ({@link AI_USAGE_UNATTRIBUTED} for none) — depending on `groupBy`. */
  key: string;
  /** Display label resolved server-side (an email for a user bucket). */
  label: string;
  calls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** One amount per currency in the bucket, never one sum across them. Empty when no call was priced. */
  costs: CostAmount[];
  errors: number;
}

/** A day on the usage sparkline. */
export interface AiUsageSeriesPoint {
  date: string;
  totalTokens: number;
  calls: number;
  costs: CostAmount[];
}

// GET /v1/ai/usage?workspaceId=&from=&to=&groupBy=user|model|day|project
export interface AiUsageResponse {
  from: string;
  to: string;
  groupBy: AiUsageGroupBy;
  totals: {
    calls: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    /** One total per currency, never one sum across them. */
    costs: CostAmount[];
    /** Calls with no known price — the cost total excludes them, so the UI can say so. */
    unpricedCalls: number;
    errors: number;
  };
  buckets: AiUsageBucket[];
  series: AiUsageSeriesPoint[];
}

/** One upstream LLM call, as shown in the Logs tab. */
export interface AiUsageLogEntry {
  id: string;
  userId: string;
  userLabel: string;
  operation: AiUsageOperation;
  provider: string;
  model: string;
  /** The named profile that served the call, when one did. */
  providerId: string | null;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimated: boolean;
  /** In `costCurrency`; null when the call could not be priced. */
  costMicros: number | null;
  costCurrency: CostCurrency;
  durationMs: number;
  ok: boolean;
  errorCode: string | null;
  error: string | null;
  threadId: string | null;
  toolCallCount: number;
  /** A `transcription` row's recording length (#551); null for every token-billed call. */
  audioSeconds: number | null;
  createdAt: string;
}
// GET /v1/ai/usage/logs?workspaceId=&cursor=&userId=&operation=&ok=
export interface ListAiUsageLogsResponse {
  entries: AiUsageLogEntry[];
  nextCursor: string | null;
}

/** Budget state for one principal — drives both the admin table and the chat chip. */
export interface AiBudgetInfo {
  userId: string;
  /** null = unlimited. */
  monthlyTokenBudget: number | null;
  /** True when this user has an explicit ai_user_budgets row. */
  overridden: boolean;
  usedTokens: number;
  remainingTokens: number | null;
  enforced: boolean;
  /** Start of the current accounting month (UTC), ISO. */
  periodStart: string;
}
// GET /v1/ai/usage/me?workspaceId=
export interface AiMyUsageResponse {
  budget: AiBudgetInfo;
  calls: number;
  totalTokens: number;
  costs: CostAmount[];
}
// GET /v1/ai/budgets?workspaceId=
export interface ListAiBudgetsResponse {
  workspace: {
    monthlyTokenBudget: number | null;
    usedTokens: number;
    remainingTokens: number | null;
    enforced: boolean;
    periodStart: string;
  };
  users: AiBudgetInfo[];
}


// ---------------------------------------------------------------------------
// Agents (docs/features/20): named, configurable actors. An agent is the tuple
// this codebase already wrote three times anonymously — instructions + tool
// allowlist + model + output contract — given a name, so it can be reused,
// edited by an admin, and pointed at a provider profile of its own.
// ---------------------------------------------------------------------------

/**
 * Built-in agent keys. Closed set: each maps to a code default in the API's
 * built-in registry, and an `ai_agents` row is a *sparse override* of one —
 * null columns inherit the code default. That is what makes "reset to default"
 * meaningful, and what lets a release improve a shipped prompt for every
 * workspace that never touched it.
 */
export const MAINTENANCE_AGENTS = ['fact-checker', 'reconciler', 'board-groomer'] as const;
export const MAINTENANCE_ACTIONS = ['report', 'propose', 'apply'] as const;
export type MaintenanceAction = (typeof MAINTENANCE_ACTIONS)[number];
export function isMaintenanceAgent(key: string): key is (typeof MAINTENANCE_AGENTS)[number] {
  return MAINTENANCE_AGENTS.some(k => k === key);
}

export const BUILT_IN_AGENT_KEYS = [
  ...MAINTENANCE_AGENTS,
  'router',
  'researcher',
  'author',
  'reviewer',
  'drafter',
  'planner',
  'extractor',
  'glossarist',
  'transcriber',
  'curator',
  /** Designs a workflow definition from a description (docs/features/17). */
  'architect',
  /** Proposes the relations a page should declare (docs/features/28). */
  'cartographer',
  /** Reverse-documents a connected repository's undeclared business logic (docs/features/31). */
  'archaeologist',
  /** Checks the pages a pull or merge request may have made wrong (docs/features/35). */
  'sentinel',
  /** Clusters the questions answers failed on into coverage gaps (docs/features/38, phase 4). */
  'surveyor',
  /** Summarises what changed in the workspace since its last digest (#70). */
  'digest',
  /** Checks text against the workspace's styleguide rules (#74). */
  'linter',
  /** Scores every page's quality and reports the worst ones (#74). */
  'auditor',
  /** Finds passages in two pages that contradict each other (#81). */
  'arbiter',
  /** Groups pages into communities and summarises each, for global questions (#81). */
  'atlas',
  /** Proposes captures from a chat thread a person asked to harvest (#82). */
  'harvester',
  /**
   * Drafts a proposed learning from findings people kept dismissing (#305).
   * Run only by the learner process, never from the Run button.
   */
  'coach',
  /** Drafts pages a tracker ticket asks for, as merge requests (#433). Started only by a `work-item.updated` trigger. */
  'scribe',
  /** Fills one API operation's QA test suite (#468). Started only by Generate on the operation card. */
  'tester',
  /** Proposes the pages a memo's transcript changes, as merge requests (#551). Started only by the memo worker. */
  'secretary',
  /**
   * Audits one note against one workspace its owner can read (#1394, phase 3.3).
   * One run per workspace, started only by the notes worker — never from the
   * Run button, because a pass with no note has nothing to read.
   */
  'note-auditor',
  /** Drafts a `web` source's extraction recipe when a version fails its checks (#674). Never from the Run button. */
  'interpreter',
  /** Drafts a project blueprint's styleguide and page guidance from a derived tree (#716). Never from the Run button. */
  'scaffolder',
  /** Splits what an agent retains into facts for its memory bank (#986). Called only by retain, never from the Run button. */
  'memorist',
  /** Answers a question from a memory bank's recalled memories (#986). Called only by reflect, never from the Run button. */
  'reflector',
  /** Folds a memory bank's new facts into observations with their evidence (#993). Called only by consolidation, never from the Run button. */
  'consolidator',
  /** Proposes schedules, triggers and settings for a goal (#1250). Writes only proposals; a person applies them. Never from the Run button. */
  'configurator',
] as const;
export type BuiltInAgentKey = (typeof BUILT_IN_AGENT_KEYS)[number];

/**
 * A class of model, smallest first (#1121). An admin assigns one to a model; a
 * methodology's agent asks for a minimum instead of naming a model it cannot
 * know the workspace has. Order matters: "at least `medium`" reads this list.
 */
export const MODEL_TIERS = ['small', 'medium', 'large'] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];

export function isModelTier(value: unknown): value is ModelTier {
  return (MODEL_TIERS as readonly unknown[]).includes(value);
}

/** Whether `tier` is at least `min`. An unknown tier meets no minimum. */
export function meetsTier(tier: unknown, min: ModelTier): boolean {
  return isModelTier(tier) && MODEL_TIERS.indexOf(tier) >= MODEL_TIERS.indexOf(min);
}

/**
 * Agents whose run is scoped to one repository connector (docs/features/31).
 *
 * One predicate for the API, which refuses to start such a run without a
 * connector it can resolve, and for the web, which asks for one before
 * pressing Run. A declaration is not a fact: if the two read different lists,
 * the Run button and the 400 it gets back disagree about what is runnable.
 */
export const CONNECTOR_SCOPED_AGENT_KEYS = ['archaeologist'] as const;
export function isConnectorScopedAgent(key: string): boolean {
  return (CONNECTOR_SCOPED_AGENT_KEYS as readonly string[]).includes(key);
}

/**
 * Agents whose run is about one tracker ticket (#433): the trigger's
 * `work-item.updated` event is their only input, so they have no Run button
 * and no schedule — a run with no ticket would have nothing to read.
 */
export const TICKET_SCOPED_AGENT_KEYS = ['scribe'] as const;
export function isTicketScopedAgent(key: string): boolean {
  return (TICKET_SCOPED_AGENT_KEYS as readonly string[]).includes(key);
}

/**
 * Agents a person may start from the Run button or a schedule (#823). Declared
 * here rather than beside the worker's runners so the API can refuse a run at
 * the point somebody asks for it without loading worker code; the worker's
 * `AGENT_RUNNERS` must hold a runner for each (`test/agent-runners.spec.ts`).
 * The other runnable agents need an input only their own starter supplies —
 * a pull request, a ticket, a memo, an operation, a merge request.
 */
export const RUNNABLE_AGENTS: ReadonlySet<string> = new Set<BuiltInAgentKey>([
  ...MAINTENANCE_AGENTS,
  'curator',
  'reviewer',
  'glossarist',
  'cartographer',
  'archaeologist',
  'surveyor',
  'digest',
  'auditor',
  'arbiter',
  'atlas',
]);

/** Includes workers launched by a dedicated entry point, such as a memo or a pull request. */
export const BACKGROUND_RUN_AGENTS: ReadonlySet<string> = new Set([
  ...RUNNABLE_AGENTS, ...TICKET_SCOPED_AGENT_KEYS, 'sentinel', 'linter', 'tester', 'secretary', 'note-auditor',
]);

/**
 * Agents a trigger may start: the runnable ones, plus those whose only input
 * is the event that starts them (#433) — no Run button, no schedule.
 */
export function isTriggerableAgent(key: string): boolean {
  return (!isMaintenanceAgent(key) && RUNNABLE_AGENTS.has(key)) || isTicketScopedAgent(key);
}

/**
 * What a run was asked to do — `agent_runs.input`. `note` seeds an extra
 * instruction; `connectorId` scopes a connector-scoped agent to one repository;
 * `pullRequest` names the change a sentinel run checks (docs/features/35);
 * `issueId` the report it judges (docs/features/38).
 */
export interface AgentRunInput {
  maintenanceAction?: MaintenanceAction;
  effort?: ReasoningEffort;
  skillScript?: AgentScriptRequest;
  /** Explicit selection for shared packages. Absent for legacy runs. */
  taskRole?: SkillTaskRole;
  /** Internal reference for reauthorizing a queued run. Never a bearer token. */
  apiKeyId?: string;
  note?: string;
  connectorId?: string;
  /**
   * Restrict a page-reading run (see PAGE_SCOPED_AGENT_KEYS) to these pages
   * instead of the workspace's most recent ones (#70). Still read under the
   * run's scope: a page the owner cannot open is dropped, never read. At most
   * {@link AGENT_RUN_MAX_DOCUMENTS}.
   */
  documentIds?: string[];
  pullRequest?: AgentRunPullRequest;
  /**
   * The knowledge issue a sentinel run judges (docs/features/38, phase 3). A
   * run carries either this or `pullRequest`, never both: one is a report to
   * check against the page, the other a change to check the page against.
   */
  issueId?: string;
  /**
   * The spec document an on-demand sentinel run compares against its
   * repository's routes (#78, phase 8), with `connectorId` naming the
   * repository. No pull request: the default branch is checked as it stands.
   */
  apiSpecDocumentId?: string;
  /**
   * The operation a `tester` run fills a QA suite for (#468), at the spec
   * revision that was the head when Generate was pressed. The run stores the
   * suite under the key that revision and its own agent config produce.
   */
  apiTestSuite?: { documentId: string; entityKey: string; revisionId: string };
  /** The operation whose fixture candidates a `tester` run ranks (#483), and the candidate set it was asked about. */
  apiFixtureRanking?: { documentId: string; entityKey: string; candidatesHash: string };
  /** The memo a `secretary` run reads (#551). Set only by the memo worker once the transcript is written. */
  memo?: { memoId: string };
  /**
   * The note a `note-auditor` run reads (#1394, phase 3.3), and the projects a
   * `projects` audit narrows that pass to. Ids only: the note's words stay on
   * the note, so nothing the model said reaches a run's `input`, and the pass
   * re-reads the transcript under its own scope. The workspace is the run's
   * own — one run per workspace, and `workspaceId` on the run is what binds it.
   */
  noteAudit?: { noteId: string; projectIds?: string[] | null };
  /**
   * How far back a surveyor run reads answer feedback (docs/features/38,
   * phase 4). Absent, the worker uses `COVERAGE_WINDOW_DAYS`.
   */
  coverage?: { windowDays: number };
  /**
   * Set once the API has acted on a finished sentinel run — proposals opened,
   * the pull request commented on — or on a component draft (#236), its merge
   * request opened. The claim that stops two sweeps doing it twice; never set
   * by anything else.
   */
  publishedAt?: string;
  /**
   * When the pull request a sentinel run checked was merged (docs/features/35,
   * issue #66 phase 4). Stamped by `DriftTriggerService` on a merged delivery,
   * which starts no check: it is what turns the pages the run flagged
   * `requested` into `outdated`.
   */
  mergedAt?: string;
  /** The sweeper's claim that it acted on `mergedAt`, once. Never set by anything else. */
  outdatedAt?: string;
  /**
   * What started an `'event'` run (#70): the trigger event, the bus type it was
   * heard on, and that event's subject. `revisionId` is set for `page.indexed`
   * and is what keeps a re-index of one revision from firing twice.
   */
  event?: AgentRunEvent;
  /**
   * The body of the webhook delivery that started the run (#70), cut to
   * {@link AGENT_WEBHOOK_PAYLOAD_MAX_CHARS}. Written by whoever holds the
   * trigger's secret and relaying text anyone may have typed, so an executor
   * only ever shows it to a model inside `wrapUntrusted`.
   */
  payload?: string;
  /**
   * An archaeologist run asked to document one component (#236, phase 5)
   * rather than to excavate the repository: the files to read, and the name
   * the page gets. Settled by the API at enqueue — the files exist in the
   * connector's head, the name is final — so the worker only reads and writes.
   * `connectorId` names the repository. `ComponentDraftSweeper` opens the draft
   * as a merge request, as the run's owner, and stamps `publishedAt`.
   */
  component?: AgentRunComponent;
  /**
   * A linter run (#74, phase 2): the merge request, the source head it lints
   * and the `merge_request_checks` row it answers. Set only by
   * `LintTriggerService`, which also settles the head — the worker lints that
   * revision even if the branch has moved since.
   */
  lint?: AgentRunLint;
  /**
   * A sentinel run judging the pages that link a source-backed page against
   * what its new version changed (#674, phase 5b). Set only by
   * `SourceDependentsService`; a run still pending absorbs a newer version by
   * moving `toRevisionId`, so `fromRevisionId` stays the last version judged.
   */
  sourceChange?: AgentRunSourceChange;
}

/** What a source-change sentinel run compares (#674). */
export interface AgentRunSourceChange {
  documentId: string;
  fromRevisionId: string;
  toRevisionId: string;
  /**
   * Pages the deterministic pass flagged for this change (a removed section, a
   * dropped key). Skipped like any flagged page, except in `propose` mode:
   * a page linking the source is judged anyway, for the fix, and its flag
   * keeps the pass's note.
   */
  flagged?: string[];
}

/** What a linter run checks (#74). */
export interface AgentRunLint {
  mergeRequestId: string;
  headRevisionId: string;
  checkId: string;
}

/** What a "Document this component" run documents (#236). */
export interface AgentRunComponent {
  name: string;
  paths: string[];
  symbols?: string[];
  /** Where the page goes once merged; the connector's destination when absent. */
  projectId?: string;
  parentId?: string;
}

export interface AgentRunEvent {
  type: AgentTriggerEvent;
  source: string;
  subjectId?: string;
  documentId?: string;
  revisionId?: string;
  /**
   * `X-Knowledge-Delivery` of a `webhook` run: one delivery starts one run
   * however often the sender retries it.
   */
  deliveryId?: string;
  /**
   * SHA-256 hex of what a `webhook` delivery's signature covers
   * (`<timestamp>.<body>`), #1106. The delivery id is not signed, so a captured
   * request resent under a fresh id is recognised by this instead.
   */
  signed?: string;
  /** The discussion a `comment.mention` run answers into. */
  threadId?: string;
}

/** How much of a webhook body a run keeps — and a prompt therefore sees. */
export const AGENT_WEBHOOK_PAYLOAD_MAX_CHARS = 8_000;

/**
 * The headers a signed delivery to an agent trigger carries (#70).
 *
 * `signature` is `sha256=` + hex HMAC-SHA256, under the trigger's secret, of
 * `<timestamp>.<raw body>` — the timestamp is signed so a captured delivery
 * cannot be replayed under a fresh header. `timestamp` is Unix seconds and must
 * be within `AGENT_WEBHOOK_TOLERANCE_SECONDS` of the server's clock. `delivery`
 * is the sender's id for this delivery: a retry with the same id starts nothing.
 */
export const AGENT_WEBHOOK_HEADERS = {
  signature: 'x-knowledge-signature',
  timestamp: 'x-knowledge-timestamp',
  delivery: 'x-knowledge-delivery',
} as const;

/**
 * The most pages one page-scoped run may name. Each executor still reads no
 * more than its own per-run cap, so this bounds the input, not the cost.
 */
export const AGENT_RUN_MAX_DOCUMENTS = 20;

/** The agents whose executors honour {@link AgentRunInput.documentIds}. */
export const PAGE_SCOPED_AGENT_KEYS = ['curator', 'reviewer', 'glossarist', 'arbiter'] as const;

export function isPageScopedAgent(key: string): boolean {
  return (PAGE_SCOPED_AGENT_KEYS as readonly string[]).includes(key);
}

/**
 * The pull request (GitHub) or merge request (GitLab) a sentinel run checks.
 *
 * `number` is the host's per-repository number — GitHub's `number`, GitLab's
 * `iid` — because that is what every API call and every URL is keyed on.
 * `headSha` is what makes a run specific: a push to the branch is a new head
 * and a new check, a redelivery of the same head is the same one.
 */
export interface AgentRunPullRequest {
  number: number;
  title: string;
  url: string;
  headSha: string;
  headRef: string | null;
  baseRef: string | null;
  author: string | null;
}

/**
 * Where an agent may run. The surface caps its tools: `background` has nobody
 * to answer an `ask_user` form, and per feature 17 may not write to the page
 * tree — the worker generates, the API publishes.
 */
export const AGENT_SURFACES = ['interactive', 'background', 'workflow'] as const;
export type AgentSurface = (typeof AGENT_SURFACES)[number];

/**
 * What a model must support for an agent to run on it. The router filters
 * provider profiles by these before anything else, so a vision agent can never
 * be routed at a blind model — a confident transcription of an image the model
 * cannot see is worse than a refusal.
 */
export const AGENT_CAPABILITIES = ['tools', 'vision', 'json'] as const;
export type AgentCapability = (typeof AGENT_CAPABILITIES)[number];

/**
 * Longest message a person may send the assistant in one turn.
 *
 * Lives here for the reason ASSISTANT_WRITE_TOOL_NAMES does: the server
 * validates against it and the composer counts against it, and when those were
 * two numbers the cap was only discoverable by pressing send and being refused.
 *
 * 4_000 was the old server-side value, which is under two pages — too small for
 * the thing people actually do, which is paste a spec and ask about it. At
 * 32_000 the worst-case prompt is roughly this plus the grounding page (30k)
 * plus three attachments (20k each), which still sits comfortably inside a
 * 128k-token context; anything larger belongs on the attachment path.
 */
export const ASSISTANT_MESSAGE_MAX_CHARS = 32_000;



export const ASSISTANT_SESSION_TOOL_NAMES = ['list_sessions', 'search_sessions', 'read_session'] as const;

export const ASSISTANT_SKILL_TOOL_NAMES = ['load_skill', 'list_skill_files', 'read_skill_file', 'run_skill_script'] as const;

/**
 * The built-in tool vocabulary an agent's allowlist is validated against.
 * Lives here rather than being derived from AssistantToolsService so the API
 * can validate a write and the settings form can render the picker from the
 * same list — an agent may additionally be given `mcp__<slug>__<tool>` names
 * from the workspace's enabled plugins, which are discovered at runtime.
 */
export const ASSISTANT_TOOL_NAMES = [
  ...ASSISTANT_SKILL_TOOL_NAMES,
  'search_knowledge',
  'global_overview',
  'web_search',
  'web_fetch',
  'read_document',
  'explore_document_graph',
  /** What a page declares in frontmatter, beside what the graph holds (docs/features/28). */
  'list_relations',
  /** Browse the page tree, so placement is a decision (docs/features/08). */
  'list_document_tree',
  /** The page templates on offer, and one template's skeleton (issue #69). */
  'list_templates',
  'get_template',
  /**
   * Searchable groups' chat (#339). Read-only, offered only while the
   * workspace has a searchable group; the conversational agents name it.
   */
  'search_chat',
  ...ASSISTANT_SESSION_TOOL_NAMES,
  'ask_user',
  'request_agent_mode',
  'render_component',
  'read_merge_request',
  'create_document',
  'move_document',
  'propose_update',
  'resolve_merge_conflicts',
  /** Edits the page's frontmatter relations, as a merge request (docs/features/28). */
  'edit_relations',
  /**
   * Suggests an edit to the draft open in the author's editor (docs/features/34).
   * Offered only on a turn that carries a draft, and not a write: nothing is
   * stored until the author accepts it and publishes, which is why it is
   * available in Ask mode too.
   */
  'edit_draft',
  /**
   * Question-flow tasks (#425): with an argument missing they ask the person,
   * one question per turn, instead of guessing. Writes, so Agent mode only.
   */
  'capture_decision',
  'mark_outdated',
  /** Read a connected repository (docs/features/31). Opt-in, like the web pair. */
  'code_tree',
  'code_read',
  'code_search',
  'code_outline',
  /** Native project board items. */
  'board_read',
  'board_save',
  /** Issues and pull requests on a connected repository (docs/features/32). */
  'task_list',
  'task_read',
  'task_create',
  'task_comment',
] as const;

/**
 * The tools that read a connected repository (docs/features/31).
 *
 * One list for the same reason the write set is one list: the harness filters
 * on it, the built-in agents compose their allowlists from it, and the settings
 * picker renders it. Reads only — nothing here can change a repository or a
 * page, which is what lets the harness run them in parallel.
 */
export const ASSISTANT_CODE_TOOL_NAMES = [
  'code_tree',
  'code_read',
  'code_search',
  'code_outline',
] as const;

/**
 * The tools that reach the work on a connected repository (docs/features/32).
 *
 * One list for the reason the code set is one list: the harness filters on it,
 * the built-in agents compose their allowlists from it, and the settings picker
 * renders it.
 *
 * Unlike the code set this one is **not** reads-only, which is why it is not in
 * `PARALLEL_SAFE_TOOLS`. `task_create` and `task_comment` are also in
 * `ASSISTANT_WRITE_TOOL_NAMES`, and they are the only writes in this product
 * whose effect lands **outside** the workspace: a page can be reverted, a
 * comment on somebody's issue cannot. So they are offered in Agent mode only,
 * and the `editor` check runs on execution rather than on offer.
 */
export const ASSISTANT_TASK_TOOL_NAMES = ['task_list', 'task_read', 'task_create', 'task_comment'] as const;

/** The half of the task tools that only reads. Parallel-safe; offered in Ask mode. */
export const ASSISTANT_TASK_READ_TOOL_NAMES = ['task_list', 'task_read'] as const;

/**
 * The tools that change the workspace.
 *
 * One list, because there were three: `assistant.tools.ts` filters and
 * role-checks on it, `built-in-agents.ts` composes the author's allowlist from
 * it, and `assistant.service.ts` decides from it whether an agent may hold a
 * turn in Ask mode. Allowlists intersect rather than union, so a name missing
 * from one copy did not raise an error — it silently removed the tool. Three
 * hand-maintained copies of one set is a drift waiting to happen.
 */
export const ASSISTANT_WRITE_TOOL_NAMES = [
  'board_save',
  'create_document',
  'move_document',
  'propose_update',
  'resolve_merge_conflicts',
  'edit_relations',
  /** A decision proposed as a captured page (#73), and the outdated flag on a page or subtree (#425). */
  'capture_decision',
  'mark_outdated',
  /**
   * These two leave the workspace (docs/features/32). Grouped with the page
   * writes because the gate is the same — `editor`, checked on execution, and
   * absent from Ask mode — but they are the stronger case for that gate, not
   * the weaker one: an issue opened on somebody's repository is not ours to
   * undo.
   */
  'task_create',
  'task_comment',
] as const;

export const AGENT_MEMORY_MODES = ['all', 'durable', 'off'] as const;
export type AgentMemoryMode = (typeof AGENT_MEMORY_MODES)[number];

export const SKILL_LEARNING_MODES = ['off', 'propose', 'auto'] as const;
export type SkillLearningMode = (typeof SKILL_LEARNING_MODES)[number];

/** Recall follows the workspace switch. Learning requires separate opt-in and never widens retention. */
export interface AgentMemoryPolicy {
  mode: AgentMemoryMode;
  personal: AgentMemoryMode;
  project: AgentMemoryMode;
  skillLearning: SkillLearningMode;
}

/** A missing or malformed stored value retains the pre-policy behavior rather than disabling memory. */
export function resolveAgentMemoryPolicy(value: unknown): AgentMemoryPolicy {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const mode = (AGENT_MEMORY_MODES as readonly unknown[]).includes(input.mode) ? input.mode as AgentMemoryMode : 'all';
  return {
    mode,
    skillLearning: input.skillLearning === 'auto' || input.skillLearning === 'propose' ? input.skillLearning : 'off',
    personal: (AGENT_MEMORY_MODES as readonly unknown[]).includes(input.personal) ? input.personal as AgentMemoryMode : mode,
    project: (AGENT_MEMORY_MODES as readonly unknown[]).includes(input.project) ? input.project as AgentMemoryMode : mode,
  };
}

/** Effective configuration of one agent: the code default ⊕ this workspace's override row. */
export interface AiAgentSummary {
  /** Tools this agent's harness accepts. Dedicated services can have no editable tools. */
  availableTools: string[];
  /** Saved background preference and levels supported by the current route. */
  effort: ReasoningEffort | null;
  effortLevels: ReasoningEffort[];
  /** Null until the workspace has actually overridden something. */
  id: string | null;
  key: string;
  builtIn: boolean;
  /**
   * The methodology that owns it (#1121): its text comes from there and an admin
   * may only switch it and pin a model. Null for every other agent.
   */
  blueprintId: string | null;
  /** The weakest model class it asks for; with no model pinned it runs on one at least this strong. */
  minTier: ModelTier | null;
  name: string;
  description: string;
  instructions: string;
  tools: string[];
  skillIds: string[];
  /** Live assignments for visible installation pins. */
  packagePins?: { installationId: string; taskRoles: SkillTaskRole[] }[];
  memoryPolicy: AgentMemoryPolicy;
  /** The model pinned to this agent; null falls through to the purpose route. */
  modelId: string | null;
  /** What it runs on now, pinned or not: the code, and the named provider serving it. */
  model: string;
  providerName: string | null;
  temperature: number;
  maxToolCalls: number;
  timeoutMs: number;
  surfaces: AgentSurface[];
  /**
   * A `background` surface says an agent *may* run unattended; this says one
   * actually can — a background executor exists for it. The two differ while
   * the executor catalogue is smaller than the surface declaration, and the UI
   * must follow this one, or it offers a Run button the API refuses.
   */
  runnable: boolean;
  requires: AgentCapability[];
  /**
   * Required capabilities the routed model does not offer. Non-empty means this
   * agent will refuse to run — surfaced so an admin sees the misconfiguration
   * in the roster rather than in a failed job.
   */
  missing: AgentCapability[];
  purpose: AiPurpose;
  enabled: boolean;
  /** Field names this workspace has overridden — drives the "from default" badges. */
  overridden: string[];
  /** Background schedule. Off unless an admin turned it on and named an owner. */
  scheduleEnabled: boolean;
  /** Never null on the wire: a row with no kind stored is an interval schedule. */
  scheduleKind: AgentScheduleKind;
  scheduleMinutes: number | null;
  /** `HH:MM`, 24-hour, in `scheduleTimezone`. Daily and weekly schedules only. */
  scheduleTime: string | null;
  /** 0 = Sunday … 6 = Saturday. Weekly schedules only. */
  scheduleWeekdays: number[] | null;
  /** IANA zone; null reads as UTC. */
  scheduleTimezone: string | null;
  scheduleNote: string | null;
  scheduleProjectId?: string | null;
  scheduleAction?: MaintenanceAction;
  scheduleOwner: string | null;
  lastRunAt: string | null;
  /**
   * When the sweeper will next start this agent, from {@link nextScheduledRun}.
   * Null while the schedule is off or incomplete. A time at or before now
   * means "on the next tick", which is up to five minutes away.
   */
  nextRunAt: string | null;
  updatedAt: string | null;
}

/**
 * How an agent's background schedule is expressed (#70).
 *
 * `interval` is the original shape — every N minutes since the last run.
 * `daily` and `weekly` fire at a wall-clock time in a timezone; `weekly` on the
 * named weekdays only, which is also how "weekdays at 09:00" is spelled.
 *
 * There are no cron expressions on purpose: the sweeper is a due check inside
 * a fixed five-minute tick (CLAUDE.md: no cron in this repo), so a schedule
 * cannot be more precise than that tick, and a syntax that promises minute
 * precision would lie about it.
 */
export const AGENT_SCHEDULE_KINDS = ['interval', 'daily', 'weekly'] as const;
export type AgentScheduleKind = (typeof AGENT_SCHEDULE_KINDS)[number];

/** `HH:MM`, 00:00–23:59. The DTO, the database CHECK and the predicate agree on it. */
export const AGENT_SCHEDULE_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

/** The sweeper's tick. A schedule fires on the first tick at or after its slot. */
export const AGENT_SCHEDULE_TICK_MINUTES = 5;

/** What {@link nextScheduledRun} needs to know about a schedule. */
export interface AgentScheduleSpec {
  /** Null reads as `interval`, which is what every row written before #70 is. */
  kind: AgentScheduleKind | null;
  minutes: number | null;
  time: string | null;
  weekdays: readonly number[] | null;
  timezone: string | null;
}

/** What has happened to a schedule: its last run, and its last edit. */
export interface AgentScheduleState {
  lastRunAt: Date | null;
  /**
   * When the schedule's shape last changed. A daily or weekly schedule counts
   * slots from the later of this and `lastRunAt`, so moving 09:00 to 08:00 at
   * ten o'clock does not fire "the missed 08:00 slot" the moment it is saved.
   * An interval schedule ignores it, which keeps the pre-#70 rows exact.
   */
  changedAt: Date | null;
}

/**
 * When a schedule next fires — the one predicate the sweeper, the summary's
 * `nextRunAt` and the editor's preview all read (CLAUDE.md: a guard, a sweeper
 * and the UI must not disagree about what is runnable).
 *
 * A daily or weekly schedule returns the first slot after it last ran (or was
 * changed). A worker that was down across several slots therefore sees one
 * slot in the past, fires once, and moves past all of them: a missed slot
 * fires once, never once per slot missed.
 *
 * Null when the schedule cannot fire: an interval with no minutes, a time-of-day
 * schedule with no time, or a weekly one with no weekdays.
 */
export function nextScheduledRun(spec: AgentScheduleSpec, state: AgentScheduleState, now: Date): Date | null {
  const kind = spec.kind ?? 'interval';
  if (kind === 'interval') {
    if (!spec.minutes || spec.minutes <= 0) return null;
    // Exactly the pre-#70 rule: never run means due now.
    return state.lastRunAt ? new Date(state.lastRunAt.getTime() + spec.minutes * 60_000) : now;
  }

  const time = spec.time ? AGENT_SCHEDULE_TIME_PATTERN.exec(spec.time) : null;
  if (!time) return null;
  const [hour, minute] = spec.time!.split(':').map(Number);
  const days = kind === 'weekly' ? new Set(spec.weekdays ?? []) : null;
  if (days && days.size === 0) return null;
  const zone = scheduleZone(spec.timezone);

  const anchor = latest(state.lastRunAt, state.changedAt);
  if (!anchor) {
    // Never run and never stamped (a row written by hand): the most recent
    // slot is owed, else the next one.
    return slotNear(now, zone, hour, minute, days, 'at-or-before') ?? slotNear(now, zone, hour, minute, days, 'after');
  }
  return slotNear(anchor, zone, hour, minute, days, 'after');
}

/** `nextScheduledRun(...) <= now` — the sweeper's question. */
export function isScheduleDue(spec: AgentScheduleSpec, state: AgentScheduleState, now: Date): boolean {
  const next = nextScheduledRun(spec, state, now);
  return next !== null && next.getTime() <= now.getTime();
}

/** True when `zone` is an IANA name this runtime knows. */
export function isValidTimezone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * An unknown zone reads as UTC rather than throwing: the DTO refuses one on
 * write, and a runtime whose zone database lost a name must not stop every
 * other schedule in the sweep.
 */
function scheduleZone(zone: string | null): string {
  return zone && isValidTimezone(zone) ? zone : 'UTC';
}

function latest(a: Date | null, b: Date | null): Date | null {
  if (!a) return b;
  if (!b) return a;
  return a.getTime() >= b.getTime() ? a : b;
}

const zoneFormatters = new Map<string, Intl.DateTimeFormat>();

/** The wall-clock fields of `at` in `zone`. */
function wallClock(at: Date, zone: string) {
  let format = zoneFormatters.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    zoneFormatters.set(zone, format);
  }
  const parts: Record<string, number> = {};
  for (const part of format.formatToParts(at)) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour, minute: parts.minute, second: parts.second };
}

/** `zone`'s offset from UTC at `at`, in milliseconds. */
function zoneOffset(at: number, zone: string): number {
  const w = wallClock(new Date(at), zone);
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) - Math.floor(at / 1000) * 1000;
}

/**
 * The instant that reads `hour:minute` on the calendar day (y, m, d) in `zone`.
 * Two passes settle a DST boundary. A wall time the spring-forward gap skips
 * has no instant, and lands on the later candidate (02:30 → 03:30), so that
 * day's slot still fires once; a repeated fall-back hour takes its first
 * occurrence.
 */
function zonedInstant(y: number, m: number, d: number, hour: number, minute: number, zone: string): Date {
  const guess = Date.UTC(y, m - 1, d, hour, minute);
  const first = guess - zoneOffset(guess, zone);
  const second = guess - zoneOffset(first, zone);
  const reads = (at: number) => {
    const w = wallClock(new Date(at), zone);
    return w.hour === hour && w.minute === minute;
  };
  if (reads(second)) return new Date(second);
  if (reads(first)) return new Date(first);
  return new Date(Math.max(first, second));
}

/**
 * The nearest slot to `ref`: the first one strictly after it, or the last one
 * at or before it. Scans nine calendar days, which covers a weekly schedule
 * with a single weekday on either side of a DST change.
 */
function slotNear(
  ref: Date,
  zone: string,
  hour: number,
  minute: number,
  days: Set<number> | null,
  direction: 'after' | 'at-or-before',
): Date | null {
  const local = wallClock(ref, zone);
  // Forward from the day before (an offset can put `ref`'s local day one off
  // the slot's), or backward from the day after.
  const step = direction === 'after' ? 1 : -1;
  for (let offset = -step; Math.abs(offset) <= 9; offset += step) {
    // Day arithmetic on a UTC date carries month and year boundaries for free.
    const day = new Date(Date.UTC(local.year, local.month - 1, local.day + offset));
    if (days && !days.has(day.getUTCDay())) continue;
    const slot = zonedInstant(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hour, minute, zone);
    if (direction === 'after' ? slot.getTime() > ref.getTime() : slot.getTime() <= ref.getTime()) return slot;
  }
  return null;
}

// GET /v1/ai/agents?workspaceId=
export interface ListAiAgentsResponse {
  agents: AiAgentSummary[];
}

/** Read-only configuration checks. Only the model call can be blocked. */
export const AI_HEALTH_CHECKS = ['noProvider', 'fallback', 'missingTools'] as const;
export type AiHealthCheck = (typeof AI_HEALTH_CHECKS)[number];

export interface AiHealthFinding {
  check: AiHealthCheck;
  agentKey: string;
  agentName: string;
  /** Null for workspace agents. One methodology can serve several projects. */
  methodology: string | null;
  projects: string[];
  /** The selected fallback model code, or the unavailable plugin tool names. */
  evidence: string[];
}

export interface AiHealthResponse {
  checkedAt: string;
  checkedAgents: number;
  findings: AiHealthFinding[];
}

/** Background agent runs (docs/features/20). */
export const AGENT_RUN_STATUSES = ['pending', 'running', 'succeeded', 'failed', 'cancelled'] as const;
export type AgentRunStatus = (typeof AGENT_RUN_STATUSES)[number];

/**
 * How a run was started. Deliberately only what the code emits — a closed
 * vocabulary that promises a value nothing produces is the defect this feature
 * was written against (`WorkflowStep.tools`, declared and ignored).
 *
 * `'event'` is emitted by exactly one service, `AgentTriggerService` (#70),
 * which carries WorkflowTriggerService's guards: it came back together with
 * them, as docs/features/20-agents-todo.md said it must.
 *
 * `'webhook'` is not that `'event'`: it is emitted by exactly one service,
 * `DriftTriggerService`, for exactly one agent, and never from the event bus —
 * so none of the re-trigger guards a bus-driven run would need apply to it.
 */
export const AGENT_RUN_TRIGGERS = [
  'manual',
  'schedule',
  /** A bus event matched one of the agent's triggers (#70). */
  'event',
  /** A pull or merge request webhook started a sentinel run (docs/features/35). */
  'webhook',
  /**
   * A knowledge issue started a sentinel run (docs/features/38, phase 3).
   * Emitted by exactly one service, `KnowledgeIssuesService`, the way
   * `'webhook'` is by `DriftTriggerService`.
   */
  'report',
  /**
   * A merge request's source head needed a style lint (#74, phase 2). Emitted
   * by exactly one service, `LintTriggerService`, for exactly one agent, the
   * `linter`, and never from the event bus.
   */
  'merge-request',
  /**
   * A source-backed page's new version needed the pages linking it judged
   * (#674, phase 5b). Emitted by exactly one service, `SourceDependentsService`,
   * for the `sentinel`, and never from the event bus.
   */
  'source',
] as const;
export type AgentRunTrigger = (typeof AGENT_RUN_TRIGGERS)[number];

/**
 * What an agent trigger listens for (#70) — the product's names, not the bus's.
 *
 * `webhook` and `comment.mention` are not heard on the bus at all: a signed
 * delivery fires its trigger inline in `AgentWebhookController`, and a mention
 * in `MentionRepliesService` while the comment is being posted — each knows
 * exactly which trigger it is for, and the mention needs the commenter, whom
 * no bus event carries.
 */
export const AGENT_TRIGGER_EVENTS = [
  'page.merged',
  'page.indexed',
  'merge-request.opened',
  'connector.synced',
  'webhook',
  'comment.mention',
  // #424: a ticket opened, closed, reopened or relabelled in its tracker —
  // the hook for "a ticket starts agent work" (#433). Subject `issue:<workItemId>`.
  'work-item.updated',
] as const;
export type AgentTriggerEvent = (typeof AGENT_TRIGGER_EVENTS)[number];

/**
 * The bus types each trigger event is heard on. One constant read by the DTO,
 * the listener and the editor's picker, so the three cannot disagree about
 * what "a merge request was opened" means.
 *
 * `page.indexed` rather than `document.updated`: the latter fires on every
 * autosave of a draft, the former once per revision that reached the index.
 */
export const AGENT_TRIGGER_EVENT_SOURCES: Record<AgentTriggerEvent, readonly string[]> = {
  'page.merged': ['merge-request.merged'],
  'page.indexed': ['revision.indexed'],
  'merge-request.opened': ['merge-request.created', 'repo.pull-request.opened'],
  'connector.synced': ['connector.run.succeeded'],
  // Fired inline, never from the bus — see AGENT_TRIGGER_EVENTS.
  webhook: [],
  'comment.mention': [],
  'work-item.updated': ['repo.issue.opened', 'repo.issue.closed', 'repo.issue.reopened', 'repo.issue.labeled'],
};

/** The trigger event a bus type is heard as, or null for one no trigger listens to. */
export function agentTriggerEventFor(busType: string): AgentTriggerEvent | null {
  for (const event of AGENT_TRIGGER_EVENTS) {
    if (AGENT_TRIGGER_EVENT_SOURCES[event].includes(busType)) return event;
  }
  return null;
}

/**
 * Narrows which events of a kind start a run. Every field is optional and an
 * absent one matches everything — the sparse-override rule.
 *
 * `branch` applies to page events: the merge request's target branch for
 * `page.merged` and `merge-request.opened`, the indexed revision's branch for
 * `page.indexed`. Absent, `page.indexed` hears only a page's default branch —
 * a draft branch being edited is not "the page changed".
 */
export interface AgentTriggerFilter {
  categories?: string[];
  connectorIds?: string[];
  branch?: string;
  /**
   * `work-item.updated` only (#433): the ticket carries at least one of these
   * labels, compared case-insensitively. A label-filtered trigger treats the
   * ticket as a request and answers it once — one run per (trigger, ticket),
   * for good — and the tracker poll watches these labels too, so a Jira
   * ticket carrying only `docs` is seen at all.
   */
  labels?: string[];
}

/**
 * Which filter fields mean something for which event — read by the editor
 * (which fields to show) and the API (which to keep). A field the event has no
 * dimension for would never match, so it is dropped rather than stored as a
 * trigger that silently never fires.
 */
export const AGENT_TRIGGER_FILTER_FIELDS: Record<AgentTriggerEvent, readonly (keyof AgentTriggerFilter)[]> = {
  'page.merged': ['categories', 'branch'],
  'page.indexed': ['categories', 'branch'],
  'merge-request.opened': ['categories', 'connectorIds', 'branch'],
  'connector.synced': ['connectorIds'],
  webhook: [],
  'comment.mention': ['categories'],
  // The anchored page's category; the ticket's connector and labels.
  'work-item.updated': ['categories', 'connectorIds', 'labels'],
};

/**
 * The events an agent can be triggered by. A connector-scoped agent reads one
 * repository, so only an event that can name one — a pull request, a sync — is
 * offered to it; any other would skip on every delivery. A mention starts a
 * run about the page under discussion, so only an agent that can be scoped to
 * one page answers it.
 */
export function agentTriggerEventsFor(agentKey: string): readonly AgentTriggerEvent[] {
  if (isConnectorScopedAgent(agentKey)) return ['merge-request.opened', 'connector.synced'];
  if (isTicketScopedAgent(agentKey)) return ['work-item.updated'];
  return isPageScopedAgent(agentKey) ? AGENT_TRIGGER_EVENTS : AGENT_TRIGGER_EVENTS.filter((e) => e !== 'comment.mention');
}

/** Bounds of `agent_triggers.cooldown_minutes`; 0 turns the cooldown off. */
export const AGENT_TRIGGER_COOLDOWN_MAX_MINUTES = 10_080;

export interface AgentTriggerSummary {
  id: string;
  workspaceId: string;
  /** Null hears every project in the workspace. */
  projectId: string | null;
  agentKey: string;
  event: AgentTriggerEvent;
  filter: AgentTriggerFilter;
  /** Off on creation: nothing fires until an admin turns it on. */
  enabled: boolean;
  /**
   * Who the runs execute and bill as — the admin who last enabled it. A
   * trigger without one starts nothing.
   */
  ownerId: string | null;
  /** Minutes before the same subject may start this trigger again. */
  cooldownMinutes: number;
  /** Seeded into each run's `input.note`. */
  note: string | null;
  /**
   * Where a `webhook` trigger is delivered to, and whether it has a secret yet
   * — it refuses every delivery until one is set. Null for any other event.
   * The secret itself is never read back; rotating is the only way to see one.
   */
  webhook: { url: string; secretSet: boolean } | null;
  lastFiredAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

// POST /v1/ai/agents/triggers/:id/rotate-secret
export interface RotateAgentTriggerSecretResponse {
  /** Shown once. The previous secret stops verifying at once. */
  secret: string;
  url: string;
}

// GET /v1/ai/agents/triggers?workspaceId=
export interface ListAgentTriggersResponse {
  triggers: AgentTriggerSummary[];
  /**
   * Whether this server listens at all (`AGENT_TRIGGERS_ENABLED`). An enabled
   * trigger on a server that does not listen fires nothing, and the editor
   * says so rather than letting the toggle claim otherwise.
   */
  listening: boolean;
}

/**
 * Recipes (#70): a ready-made configuration of an agent that already exists —
 * a schedule, a trigger, or both — applied in one press.
 *
 * A recipe writes the same rows an admin would write by hand, through the same
 * services, so nothing downstream knows a recipe was involved: the sweeper and
 * the trigger listener read the schedule and the trigger, never this list.
 * Everything a recipe writes starts **disabled**. Turning it on is a separate,
 * deliberate act, and whoever does it becomes the owner its runs execute and
 * bill as — the rule every schedule and trigger already follows.
 *
 * Applying is idempotent: a schedule the agent already has, or a trigger it
 * already has for the event, is kept as it is, never overwritten.
 */
export const AGENT_RECIPE_KEYS = ['weekly-digest', 'freshness-sweep', 'glossary-suggester', 'docs-from-tickets'] as const;
export type AgentRecipeKey = (typeof AGENT_RECIPE_KEYS)[number];

export interface AgentRecipe {
  key: AgentRecipeKey;
  agentKey: BuiltInAgentKey;
  /** A time-of-day schedule, in the timezone the person applying it sends (UTC without one). */
  schedule?: { kind: Exclude<AgentScheduleKind, 'interval'>; time: string; weekdays?: number[] };
  trigger?: { event: AgentTriggerEvent; filter?: AgentTriggerFilter };
}

export const AGENT_RECIPES: Record<AgentRecipeKey, AgentRecipe> = {
  /** The digest agent, Mondays at 09:00 — a week of changes in one page-shaped summary. */
  'weekly-digest': { key: 'weekly-digest', agentKey: 'digest', schedule: { kind: 'weekly', time: '09:00', weekdays: [1] } },
  /**
   * The curator, told to look for staleness: weekly, and after every connector
   * sync, which is when imported pages most often fall behind their source.
   */
  'freshness-sweep': {
    key: 'freshness-sweep',
    agentKey: 'curator',
    schedule: { kind: 'weekly', time: '08:00', weekdays: [1] },
    trigger: { event: 'connector.synced' },
  },
  /** The glossarist on every merge, scoped to the merged page. */
  'glossary-suggester': { key: 'glossary-suggester', agentKey: 'glossarist', trigger: { event: 'page.merged' } },
  /** The scribe on every tracker ticket labelled `docs` (#433). */
  'docs-from-tickets': {
    key: 'docs-from-tickets',
    agentKey: 'scribe',
    trigger: { event: 'work-item.updated', filter: { labels: ['docs'] } },
  },
};

// POST /v1/ai/agents/recipes/:recipe/apply
export interface ApplyAgentRecipeResponse {
  recipe: AgentRecipeKey;
  agent: AiAgentSummary;
  /** Every trigger the recipe asks for, whether this press created it or found it. */
  triggers: AgentTriggerSummary[];
  /** What this press wrote. A re-apply writes nothing that is already there. */
  created: { schedule: boolean; triggers: number };
}

// ---------------------------------------------------------------------------
// The configurator (#1250): a goal in, a proposal of concrete configuration
// changes out. The model only proposes; a person applies, change by change,
// through the same services the settings screens write with.
// ---------------------------------------------------------------------------

/**
 * What a proposal may change. Closed: the model's output, the apply route's
 * dispatch and the review screen all read this list, so a kind cannot be
 * proposed without something to apply it (#1311; later phases add kinds).
 */
export const CONFIGURATION_CHANGE_KINDS = [
  'agent-schedule',
  'agent-trigger',
  'connector-drift-check',
  'workflow-draft',
  'page-template',
  'project-setting',
  'methodology-link',
  'custom-agent',
] as const;
export type ConfigurationChangeKind = (typeof CONFIGURATION_CHANGE_KINDS)[number];

/** Give an agent a schedule, or reshape the one it has. Never switches it on or off. */
export interface AgentScheduleChangeSpec {
  kind: 'agent-schedule';
  agentKey: string;
  scheduleKind: AgentScheduleKind;
  /** `interval` only. */
  scheduleMinutes: number | null;
  /** `daily` / `weekly`: `HH:MM`. */
  scheduleTime: string | null;
  /** `weekly`: 0 (Sunday) – 6. */
  scheduleWeekdays: number[] | null;
  /** IANA zone; null reads as UTC. */
  scheduleTimezone: string | null;
  scheduleNote: string | null;
}

/** Add a trigger to an agent, disabled. */
export interface AgentTriggerChangeSpec {
  kind: 'agent-trigger';
  agentKey: string;
  event: AgentTriggerEvent;
  /** Null hears every project. */
  projectId: string | null;
  filter: AgentTriggerFilter;
  note: string | null;
}

/** Set a repository connector's drift check (docs/features/35) — what runs the sentinel on its pull requests. */
export interface ConnectorDriftCheckChangeSpec {
  kind: 'connector-drift-check';
  connectorId: string;
  mode: 'off' | 'report' | 'propose';
}

/** A new workflow definition, created disabled (#1312). Its graph compiled before it was offered. */
export interface WorkflowDraftChangeSpec {
  kind: 'workflow-draft';
  name: string;
  description: string | null;
  /** Null = every project. */
  projectId: string | null;
  graph: WorkflowGraph;
  trigger: WorkflowTrigger;
}

/** A new page template (#1312): a project's needs editor, a workspace-wide one admin. */
export interface PageTemplateChangeSpec {
  kind: 'page-template';
  name: string;
  description: string | null;
  /** Null = workspace-wide. */
  projectId: string | null;
  /** Markdown with frontmatter, as `POST /v1/templates` takes it. */
  source: string;
}

/**
 * The project settings (docs/features/76) a proposal may set (#1313), a subset
 * of `PROJECT_SETTING_KEYS`. Not the capture parent: the configurator reads no
 * pages, so it has no page id to name. Not the methodology: switching one has
 * its own preview of what moves.
 */
export const CONFIGURABLE_PROJECT_SETTINGS = ['verification', 'workItems', 'breakingChanges', 'lintPolicy'] as const;
export type ConfigurableProjectSetting = (typeof CONFIGURABLE_PROJECT_SETTINGS)[number];

/**
 * Override one project setting through its own writer (#1313). `values` names
 * only the keys the change sets; a key set to null goes back to inheriting.
 */
export type ProjectSettingChangeSpec = { kind: 'project-setting'; projectId: string } & (
  | {
      setting: 'verification';
      values: Partial<{ reviewIntervalDays: number | null; remindBeforeDays: number | null; inactiveAfterDays: number | null; emptyMaxChars: number | null }>;
    }
  | {
      setting: 'workItems';
      values: Partial<{ issues: WorkItemIssueRule | null; conflicts: WorkItemConflictRule | null; verification: WorkItemVerificationRule | null }>;
    }
  | { setting: 'breakingChanges'; values: { policy: ApiBreakingChangePolicy | null } }
  | { setting: 'lintPolicy'; values: { policy: LintPolicy | null } }
);

/**
 * Link a project to a methodology (#1314) through its own route's service,
 * creating the sections the project settings screen would tick: every missing
 * one on a first link, none on a switch. `locale` is the drafter's: sections are
 * matched and titled in it.
 */
export interface MethodologyLinkChangeSpec {
  kind: 'methodology-link';
  projectId: string;
  /** As `GET /v1/blueprints` lists it: a built-in key or a saved blueprint's id. */
  blueprintKey: string;
  locale: Locale;
}

/**
 * A workspace custom agent copied from a methodology's declaration (#1314).
 * Only references: the instructions are trusted prompt text, so they are read
 * from the blueprint, never from the model.
 */
export interface CustomAgentChangeSpec {
  kind: 'custom-agent';
  blueprintKey: string;
  /** The declared key, which the copy keeps. */
  agentKey: string;
}

export type ConfigurationChangeSpec =
  | AgentScheduleChangeSpec
  | AgentTriggerChangeSpec
  | ConnectorDriftCheckChangeSpec
  | WorkflowDraftChangeSpec
  | PageTemplateChangeSpec
  | ProjectSettingChangeSpec
  | MethodologyLinkChangeSpec
  | CustomAgentChangeSpec;

/**
 * `unavailable` is decided when the proposal is written and never offered for
 * apply: the change is already in place, its target does not exist or cannot
 * take it, or the server's env switches it off.
 */
export const CONFIGURATION_CHANGE_STATES = ['pending', 'applied', 'dismissed', 'unavailable'] as const;
export type ConfigurationChangeState = (typeof CONFIGURATION_CHANGE_STATES)[number];

export const CONFIGURATION_UNAVAILABLE_REASONS = [
  /** Today's configuration already says this. */
  'already-configured',
  /** The agent cannot be scheduled or triggered, or not by this event. */
  'agent-unsupported',
  /** The agent, project or connector is not in this workspace. */
  'not-found',
  /** The connector's kind has no drift check. */
  'connector-unsupported',
  /** `AGENT_SCHEDULE_ENABLED` is off: no schedule would ever run. */
  'schedules-off',
  /** `AGENT_TRIGGERS_ENABLED` is off: no trigger would ever fire. */
  'triggers-off',
  /** The workspace has the `workflows` section switched off (workflow drafts, templates). */
  'section-off',
  /** A workflow or template of that name already exists where it would land. */
  'name-taken',
  /** A workflow draft no longer compiles: a template its graph names went away. */
  'invalid',
  /** What applying would write is no longer what was reviewed: the blueprint or the project changed since (#1314). */
  'stale',
] as const;
export type ConfigurationUnavailableReason = (typeof CONFIGURATION_UNAVAILABLE_REASONS)[number];

/**
 * What applies at one side of a project-setting change (#1313): the value, the
 * level that decides it, and what holds it below the levels' ask. `held` is
 * `ceiling` when the deployment's env clamps it (`STYLE_LINT_POLICY`,
 * `WORK_ITEM_AUTOCREATE_MAX_PER_TICK`), `agent-off` when the style linter is
 * switched off — never a silent clamp.
 */
export interface ConfigurationAppliedValue {
  value: unknown;
  source: ScopedSetting<unknown>['source'];
  held: 'ceiling' | 'agent-off' | null;
}

/** One field of a change: what it is today and what applying makes it. */
export interface ConfigurationDiffRow {
  /** The spec's field name (`scheduleTime`, `event`, `mode`, …). */
  field: string;
  /** Null when nothing is set today (a new trigger has no before). A project setting: the project's own value, null = inherits. */
  before: unknown;
  after: unknown;
  /** A project setting only: what applies today and once applied, beside the project's own value. */
  applies?: { before: ConfigurationAppliedValue; after: ConfigurationAppliedValue };
}

export interface ConfigurationChange {
  /** Stable within its proposal (`c1`, `c2`, …). */
  id: string;
  spec: ConfigurationChangeSpec;
  /** The model's one-line why. Untrusted text. */
  reason: string;
  /** Display name of the target (agent, connector), resolved when written. */
  target: string;
  diff: ConfigurationDiffRow[];
  state: ConfigurationChangeState;
  unavailable: ConfigurationUnavailableReason | null;
  /**
   * The role apply requires on execution: `editor` for a project's page
   * template, `maintainer` (`requireProjectManage`) for a project setting that
   * is not a merge gate or a methodology link, else workspace `admin`.
   */
  requires: 'admin' | 'editor' | 'maintainer';
  appliedAt: string | null;
  appliedBy: string | null;
  /** What applying created or changed: the trigger, agent, connector, workflow, template or project id. */
  resultId: string | null;
}

export interface ConfigurationProposal {
  id: string;
  workspaceId: string;
  goal: string;
  /** The model's closing message. Untrusted text. */
  summary: string;
  changes: ConfigurationChange[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

// POST /v1/ai/configurator/proposals
export interface ProposeConfigurationResponse {
  /** Null when the model proposed nothing; `reply` then says why or asks. */
  proposal: ConfigurationProposal | null;
  reply: string;
}

// GET /v1/ai/configurator/proposals
export interface ListConfigurationProposalsResponse {
  proposals: ConfigurationProposal[];
}

/**
 * Learnings (#70): a correction a person taught an agent, kept and handed to
 * that agent's later turns as "team guidance".
 *
 * Only `active` text ever reaches a prompt, and only an admin makes a learning
 * active — the text is trusted because a person approved it, the rule skills
 * already follow. `proposed` is what anyone with edit rights (or an MCP client)
 * may write; `archived` keeps the provenance of a learning nobody wants applied.
 */
export const AGENT_LEARNING_STATUSES = ['proposed', 'active', 'archived'] as const;
export type AgentLearningStatus = (typeof AGENT_LEARNING_STATUSES)[number];

/**
 * Where a learning came from — what its provenance link points at. `derived`
 * is written only by the learner (#305): a correction the `coach` drafted from
 * findings several people dismissed, always `proposed`, with `evidence`.
 */
export const AGENT_LEARNING_SOURCES = ['document-thread', 'mr-thread', 'finding', 'manual', 'derived'] as const;
export type AgentLearningSource = (typeof AGENT_LEARNING_SOURCES)[number];

/** The sources a person (or an MCP client) may name when writing a learning. `derived` is the learner's alone. */
export const AGENT_LEARNING_PERSON_SOURCES = ['document-thread', 'mr-thread', 'finding', 'manual'] as const satisfies readonly AgentLearningSource[];
export type AgentLearningPersonSource = (typeof AGENT_LEARNING_PERSON_SOURCES)[number];

/**
 * The learning target for external agents connected over MCP — Claude Code,
 * Cursor and the rest (#305, phase 3). Not an agent: nothing runs under it, so
 * it is not in BUILT_IN_AGENT_KEYS and the registry, the agent UI and
 * `resolveFor` never see it. Its active learnings are rendered into the MCP
 * server instructions and `knowledge://skill`, and never into a built-in
 * agent's prompt. Reserved as a custom agent key.
 */
export const MCP_LEARNING_TARGET = 'mcp';

/** Who a learning may teach: a built-in agent, or the MCP target. A custom agent is checked against its row. */
export const LEARNING_TARGETS = [...BUILT_IN_AGENT_KEYS, MCP_LEARNING_TARGET] as const;

/**
 * One failure a derived learning was drafted from (#305): a dismissed finding
 * (its run and its position in it), or, for the `mcp` target, an MCP agent's
 * capture a person rejected or whose merge request was closed unmerged, or a
 * downvote on an answer it built from `knowledge_search`.
 */
export type AgentLearningEvidenceRef = { runId: string; findingIndex: number } | { captureId: string } | { feedbackId: string };

/** A piece of evidence the viewer may see: the finding (or capture, or answer) as it was recorded. */
export type AgentLearningEvidenceFinding = AgentLearningEvidenceRef & {
  agentKey: string;
  kind: string;
  title: string;
  dismissedAt: string | null;
};

/**
 * A derived learning's evidence as one viewer sees it (#305). A finding whose
 * cited pages the viewer cannot open, or whose run is gone, is only counted in
 * `hidden` — never titled.
 */
export interface AgentLearningEvidence {
  findings: AgentLearningEvidenceFinding[];
  hidden: number;
}

/** Runs on one side of a learning's activation, their findings and how many of those were dismissed. */
export interface AgentLearningSideCounts {
  runs: number;
  findings: number;
  dismissed: number;
}

/**
 * The learner's before/after check of an active learning (#305), stored with
 * the proposed-archive flag it raised. Counts only. `keptAt` records an admin
 * keeping the learning active anyway; the learner then never flags it again
 * until it is approved anew.
 */
export interface AgentLearningArchiveCheck {
  before: AgentLearningSideCounts;
  after: AgentLearningSideCounts;
  checkedAt: string;
  keptAt?: string;
  keptBy?: string;
}

/** Longest learning a person may write. A learning is a rule, not a page. */
export const AGENT_LEARNING_MAX_CHARS = 1_000;

export interface AgentLearningSummary {
  id: string;
  workspaceId: string;
  /** Null applies in every project. */
  projectId: string | null;
  /** Null applies to every agent. */
  agentKey: string | null;
  text: string;
  status: AgentLearningStatus;
  sourceKind: AgentLearningSource;
  /** A thread id for a thread source; null otherwise. */
  sourceId: string | null;
  /** The page a `document-thread` source sits on, or a `finding` source cites. */
  sourceDocumentId: string | null;
  /** The merge request an `mr-thread` source sits on. */
  sourceMergeRequestId: string | null;
  /** The run and finding a `finding` source was dismissed from. */
  runId: string | null;
  findingIndex: number | null;
  /** How many dismissed findings back it (#305). Zero for a learning nobody derived. */
  evidenceCount: number;
  /**
   * Those findings as the caller may see them. Only `GET /v1/ai/agents/learnings`
   * resolves it; absent elsewhere.
   */
  evidence?: AgentLearningEvidence;
  /** Set when the learner found no drop in dismissals since activation (#305). An admin decides. */
  archiveProposedAt: string | null;
  archiveCheck: AgentLearningArchiveCheck | null;
  /** The zeros stub for a `derived` learning: no person proposed it. */
  createdBy: string;
  approvedBy: string | null;
  approvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

// GET /v1/ai/agents/learnings?workspaceId=&agentKey=&status=
export interface ListAgentLearningsResponse {
  learnings: AgentLearningSummary[];
  /** How many `active` learnings a prompt takes at most (`AGENT_LEARNINGS_MAX`). Newest first. */
  promptLimit: number;
}

// POST /v1/ai/agents/runs/:id/findings/:index/dismiss
export interface DismissAgentFindingResponse {
  dismissedAt: string;
  dismissedBy: string;
  /** The proposed learning "Remember why" wrote — the first press's, on a repeat. */
  learningId: string | null;
  /** False when somebody had already dismissed it; nothing was written. */
  dismissed: boolean;
}

/**
 * The learning-loop ledger (#305): what became of an agent's output.
 *
 * Derived, never stored, the `activityKindFor` rule. The inputs are rows that
 * already exist (a run's findings, the merge request a finding was proposed
 * as, a vote on an answer), and the API's `outcomeCaseSql` is this function
 * written in SQL, clause for clause, so a count is filtered in Postgres and
 * never by loading rows. `edited` (merged after a person changed it) is not
 * here: nothing computes it yet, and a closed vocabulary must not promise a
 * value the code never emits.
 */
export const AGENT_OUTCOMES = ['accepted', 'dismissed', 'downvoted', 'pending'] as const;
export type AgentOutcome = (typeof AGENT_OUTCOMES)[number];

/** What an outcome is counted over: a background run's findings, or votes on answers. */
export const AGENT_OUTCOME_SOURCES = ['finding', 'answer'] as const;
export type AgentOutcomeSource = (typeof AGENT_OUTCOME_SOURCES)[number];

/** A finding nobody dismissed or acted on is `accepted` once its run is this many days old. */
export const AGENT_OUTCOME_SETTLE_DAYS = 14;

/**
 * Below this many runs (or votes) a group shows raw counts, never a rate:
 * "4 of 9 dismissed" is a fact, "44 % dismissed" over nine is a guess.
 */
export const AGENT_OUTCOME_MIN_RUNS = 20;

/** How `GET /v1/agent-outcomes` splits each agent's counts. */
export const AGENT_OUTCOME_SPLITS = ['none', 'prompt', 'model'] as const;
export type AgentOutcomeSplit = (typeof AGENT_OUTCOME_SPLITS)[number];

/**
 * One classified thing. A finding carries its own dismissal, the status of the
 * merge request it was proposed as (null when it was not, or the row is gone)
 * and when its run finished; an answer vote carries its rating.
 */
export type AgentOutcomeSubject =
  | {
      source: 'finding';
      dismissedAt?: string | null;
      mergeRequestStatus: string | null;
      finishedAt: Date | string | null;
    }
  | { source: 'answer'; rating: string | null };

/**
 * The classifier. Precedence for a finding: a dismissal wins; then the merge
 * request it became decides (merged = accepted, closed = dismissed, still open
 * = pending); then a finding left standing past `AGENT_OUTCOME_SETTLE_DAYS` is
 * accepted. A vote: up = accepted, down = downvoted.
 */
export function outcomeFor(subject: AgentOutcomeSubject, now: Date = new Date()): AgentOutcome {
  if (subject.source === 'answer') {
    if (subject.rating === 'up') return 'accepted';
    if (subject.rating === 'down') return 'downvoted';
    return 'pending';
  }
  if (subject.dismissedAt) return 'dismissed';
  if (subject.mergeRequestStatus === 'merged') return 'accepted';
  if (subject.mergeRequestStatus === 'closed') return 'dismissed';
  if (subject.mergeRequestStatus !== null) return 'pending';
  const finished = subject.finishedAt === null ? null : new Date(subject.finishedAt);
  if (finished && finished.getTime() <= now.getTime() - AGENT_OUTCOME_SETTLE_DAYS * 86_400_000) return 'accepted';
  return 'pending';
}

/** One row of the ledger: an agent (or the answers), optionally one prompt hash or model of it. */
export interface AgentOutcomeGroup {
  source: AgentOutcomeSource;
  /** The run's agent. Null for answers: a vote records the model, not which agent answered. */
  agentKey: string | null;
  /** Set when split by prompt. Null there means unattributed (a run from before the ledger). */
  promptHash: string | null;
  /** Set when split by model. Null there means unattributed, or an MCP agent's own model. */
  model: string | null;
  /** Finished runs for findings, votes for answers: the n a rate would be over. */
  runs: number;
  /** Findings (or votes) per outcome. */
  counts: Record<AgentOutcome, number>;
}

// GET /v1/agent-outcomes?workspaceId=&agentKey=&projectId=&since=&split=
export interface AgentOutcomesResponse {
  workspaceId: string;
  /** The window start actually applied (the default is 90 days back). */
  since: string;
  split: AgentOutcomeSplit;
  settleDays: number;
  /** `AGENT_OUTCOME_MIN_RUNS`, so the client does not keep a copy of the threshold. */
  minRuns: number;
  groups: AgentOutcomeGroup[];
}

export const AGENT_FINDING_KINDS = [
  'stale',
  'duplicate',
  'contradiction',
  'orphan',
  'gap',
  /** A relation the page should declare but does not (docs/features/28). */
  'relation',
  /** A styleguide rule the text breaks (#74). Carries `ruleId` and `anchor`. */
  'style',
  /** A page the quality auditor scored below the threshold, or whose links are broken (#74). */
  'quality',
  'other',
] as const;
export type AgentFindingKind = (typeof AGENT_FINDING_KINDS)[number];

/**
 * One thing an agent noticed. Never a change — a proposal a person acts on.
 *
 * `documentIds` is not decoration: plan.md §12.7 requires source-backed
 * citations and never a bare LLM answer, so a finding that cites nothing is
 * dropped by the executor rather than shown.
 */
export interface AgentFinding {
  /** Original position for actions after filtering inaccessible citations. */
  runIndex?: number;
  kind: AgentFindingKind;
  severity: 'info' | 'warning' | 'error';
  title: string;
  detail: string;
  documentIds: string[];
  documentTitles: string[];
  /**
   * The merge request this finding was turned into, once somebody proposed a
   * fix for it. A finding is still only ever a proposal — this records that a
   * person acted on it, and is what stops the same finding opening a second
   * merge request.
   */
  mergeRequestId?: string | null;
  /**
   * Claimed the moment a proposal starts, before the model is called, so two
   * simultaneous presses cannot both open one. Cleared again if the proposal
   * fails.
   */
  proposedAt?: string | null;
  /**
   * When a person marked the cited page outdated from this finding
   * (docs/features/39, issue #66). Explicit, never automatic, and recorded so
   * the button does not offer the same declaration twice.
   */
  flaggedAt?: string | null;
  /**
   * When a person dismissed this finding as wrong or not worth acting on (#70).
   * Set once — a second press changes nothing. The runs panel hides it by
   * default, and the agent's next runs are told not to report it again.
   */
  dismissedAt?: string | null;
  dismissedBy?: string | null;
  /**
   * The persisted conflict this finding reported (#81). The arbiter writes the
   * conflict row as it finds it; the finding is the run's view of the same thing.
   */
  conflictId?: string;
  /**
   * A memo proposal (#551): what it asked for — kept here because publishing a
   * create writes the new page into `documentIds` — and the transcript
   * segments (`MemoSegment.i`) it rests on, checked before it was kept.
   */
  memo?: { action: 'create' | 'update'; segments: number[] };
  /** The proposed learning written with the dismissal ("Remember why"), if any. */
  learningId?: string | null;
  /**
   * The knowledge issue this finding answers (docs/features/38, phase 3): a
   * sentinel judging a report points its verdict back at the report, which is
   * what lets the publisher move the issue on without guessing.
   */
  issueId?: string;
  /**
   * The relations this finding proposes the first cited page should declare
   * (docs/features/28). Set only by the cartographer, and what lets the finding
   * be applied as a frontmatter edit instead of being handed to a model that
   * would rewrite the prose. A finding without it is a prose finding.
   */
  relations?: RelationInput[];
  /**
   * Pages on the open web this finding rests on (docs/features/29).
   *
   * Web-only on purpose. A cited workspace page is already `documentIds` +
   * `documentTitles`, and widening this to `AssistantSource` would give one
   * finding two ways to cite the same page — the shape `assistantSourceKey`
   * exists to keep straight.
   *
   * What it changes is what counts as *grounded*: `readFinding` drops any
   * finding citing no page that exists, so a finding whose whole evidence is
   * off-platform was discarded in silence. It now survives if it cites either.
   */
  sources?: AssistantWebSource[];
  /**
   * A new page this finding proposes (docs/features/31). Set only by the
   * archaeologist, whose findings cite source files rather than pages: there
   * is nothing to rewrite, so `propose` does not apply — a person creates the
   * page instead, and `documentIds` then records where it went. A finding with
   * a draft and no document is one nobody has acted on yet.
   */
  draft?: AgentFindingDraft;
  /**
   * The questions this finding stands on (docs/features/38, phase 4). Set
   * only by the surveyor, whose findings are grounded in answer feedback
   * rather than in pages: a cluster of questions the workspace could not
   * answer is a fact computed from `answer_feedback`, and the page ids and
   * draft are the model's proposal for closing it.
   */
  coverage?: AgentFindingCoverage;
  /**
   * The `component.paths` edits this finding proposes for the first cited page
   * (#236): a declared path the change removed (`to: null`) or moved. Set only
   * by the sentinel, from the diff, never by a model. Applied by `propose` as a
   * frontmatter edit against the page's head, beside the corrected body when
   * the finding has a draft.
   */
  componentPaths?: ComponentPathFix[];
  /**
   * The spec ↔ code comparison this finding reports, for the spec document it
   * cites (#78, phase 8). Set only by the sentinel, from static analysis,
   * never by a model; such a finding carries no draft — a spec page is the
   * repository's file, corrected there and synced back.
   */
  apiDrift?: ApiDriftSpec;
  /**
   * The styleguide rule a `style` finding breaks (#74). Its severity is the
   * rule's, mapped by the linter, never the model's.
   */
  ruleId?: string;
  /** The passage a `style` finding quotes, as a review-thread anchor on the revision it read. */
  anchor?: ReviewThreadAnchor;
  /** A rewrite the linter offered for the quoted passage. Applying it is a person's act. */
  suggestion?: string;
  /**
   * The glossary entry a glossarist finding proposes (#74), as `suggest`
   * returned it, so *Add to glossary* needs no second model call. `projectId`
   * is the cited page's project — where the term lands, never the caller's
   * choice.
   */
  term?: AgentFindingTerm;
  /** The glossary term a person created from this finding. Set once; the button becomes a link. */
  termId?: string | null;
}

/** A proposed glossary entry carried on a glossarist finding (#74). */
export interface AgentFindingTerm {
  term: string;
  aliases: string[];
  definition: string;
  projectId: string;
}

/** One declared path a change removed or moved (#236). */
export interface ComponentPathFix {
  from: string;
  /** The path it moved to; null when it is gone. */
  to: string | null;
}

/**
 * One page that documents code using what a pull request changed (#236): the
 * drift check's Affected usages, grouped by page.
 */
export interface DriftAffectedPage {
  documentId: string;
  title: string;
  /** The usage files this page documents, sorted. */
  sites: string[];
  /** The changed files those sites import. */
  uses: string[];
  /** Whether this run judged the page. False past `MAX_DRIFT_PAGES`, or when no model ran. */
  judged: boolean;
}

/** What a drift check found that is not a finding: where the changed code is used. */
export interface DriftAffectedUsages {
  pages: DriftAffectedPage[];
  /** Pages documenting a usage that the run's scope may not open — counted, never titled. */
  hiddenPages: number;
  /** Usage files no page documents, sorted and capped. */
  undocumented: string[];
  undocumentedTotal: number;
}

/**
 * A finished run's output beside its findings (`agent_runs.details`). Only the
 * sentinel writes it today; every field is optional so a run that has nothing
 * to say writes nothing.
 */
export interface AgentRunDetails {
  maintenance?: {
    cursor?: string;
    offsets?: Record<string, number>;
    fileHashes?: Record<string, string>;
    heads?: Record<string, string>;
    edits?: Array<{ index: number; taskId: number; version: number; description?: string; related?: number[]; blockedBy?: number[] }>;
  };
  affectedUsages?: DriftAffectedUsages;
  /**
   * Every spec document the check compared against the code (#78, phase 8),
   * with the spec's own diff when the change edited it — what the comment's
   * API section reads, including specs with nothing wrong.
   */
  apiSpecs?: ApiDriftSpec[];
  /**
   * The head revisions the glossarist read (#74). The next run skips a page
   * whose head is in any earlier run's list, so the glossarist walks the whole
   * workspace over time instead of rereading the newest pages.
   */
  glossaryScanned?: string[];
  /** First unreported definition in each partially reviewed glossary revision. */
  glossaryOffsets?: Record<string, number>;
  /**
   * A tester run's order of one operation's fixture candidates (#483), for the
   * candidate set it read: `candidatesHash` is what the candidates route
   * compares, so a ranking of a set that has since changed is not applied.
   */
  fixtureRanking?: { candidatesHash: string; order: Array<{ documentId: string; explanation: string | null }> };
  /**
   * The dependent pages a source-change run left unjudged (#674, phase 5b):
   * past the cap, or restricted from the workspace audience the run reads
   * under. Ids only, never titles; the publisher flags each `requested`.
   */
  sourceUnchecked?: Array<{ documentId: string; reason: 'cap' | 'restricted' }>;
  /**
   * What one `note-auditor` pass found (#1394, phase 3.3): the findings the code
   * kept and the ones it dropped, with the reason. A finding rides on the run
   * rather than in a table because the generic {@link AgentFinding} shape
   * (title/detail/documentIds/severity) cannot carry a segment index or a
   * revision quote; 3.4 (#1439) reads `details.noteAudit.findings` and writes
   * `note_findings` rows, one workspace at a time.
   */
  noteAudit?: {
    findings: NoteAuditFinding[];
    dropped: Array<{ reason: NoteAuditDropReason }>;
    /**
     * The note-level error analysis this pass answered (#1448), reduced to the
     * note lines it may cite. A pass cannot know a `note_findings` id — the
     * rows do not exist yet — so its citations are `segmentIndices`, and the
     * sweeper that writes the rows maps them to the ids it just created. Null
     * when the note reported no failure, or when no citation survived.
     */
    errorAnalysis?: { wentWrong: string; cause: string; fix: string; segmentIndices: number[] } | null;
    /**
     * The action proposals this pass's findings opened (#1440, phase 3.5), and
     * the map from a projected finding's position in the run's `findings` to
     * the audit entry it came from. Written once per settled run, as the
     * pass's claim: a second sweep sees it and leaves the run alone.
     * `entries` is what lets `draft` find the note line a suggestion answers
     * without the line entering the run itself.
     */
    proposals?: {
      at: string;
      attempted: number;
      opened: number;
      entries: Array<{ index: number; findingIndex: number }>;
    };
  };
}

/**
 * What a surveyor finding proposes (docs/features/38, phase 4). Closed: the
 * executor validates the model's answer against it, the web picks the button
 * from it, and a value the code never emits would be a button that does
 * nothing.
 */
export const COVERAGE_RECOMMENDATIONS = ['create-page', 'update-page', 'run-archaeologist'] as const;
export type CoverageRecommendation = (typeof COVERAGE_RECOMMENDATIONS)[number];

/** One cluster of questions answers failed on, and what to do about it. */
export interface AgentFindingCoverage {
  /** Representative questions, most asked first. Capped; `count` is the whole cluster. */
  questions: string[];
  /** Signals in the cluster — one per feedback row, so a question asked three times counts three. */
  count: number;
  /** How the signals arrived: down-votes, low-confidence turns, turns with no answer. */
  signals: Record<AnswerSignalKind, number>;
  /** Where they were asked. */
  surfaces: AnswerSurface[];
  recommendation: CoverageRecommendation;
}

/** The page a finding would become: written by the run, published by a person. */
export interface AgentFindingDraft {
  title: string;
  markdown: string;
  /**
   * The template the draft was written into (#236): recorded on the page as
   * its provenance when the draft is published. Absent for a free-form draft.
   */
  template?: { ref: string; version: number };
}

// POST /v1/ai/agents/runs/:id/findings/:index/propose
export interface ProposeAgentFindingResponse {
  mergeRequestId: string;
  documentId: string;
  documentTitle: string;
  branch: string;
  title: string;
}

// POST /v1/ai/agents/runs/:id/findings/:index/mark-outdated
export interface FlagFindingOutdatedResponse {
  documentId: string;
  documentTitle: string;
  /** The page's derived state after the flag — `outdated`, unless a report outranks it. */
  verification: SourceVerificationState;
}

// POST /v1/ai/agents/runs/:id/findings/:index/add-term
export interface AddFindingTermResponse {
  termId: string;
  term: string;
  /** Always a project: a finding's term is filed where its page lives, never as a workspace term. */
  projectId: string;
}

// POST /v1/ai/agents/runs/:id/findings/:index/create-page
export interface CreatePageFromFindingResponse {
  documentId: string;
  title: string;
}

/** A finding's draft opened as a new page behind a merge request (#236). */
export interface DraftPageProposalResponse {
  mergeRequestId: string;
  /** The page, hidden until the merge request merges. */
  documentId: string;
  title: string;
}

export interface AgentRunSummary {
  /** Server-generated progress counts for project maintenance. */
  maintenanceSummary?: string;
  id: string;
  workspaceId: string;
  agentKey: string;
  agentName: string;
  trigger: AgentRunTrigger;
  /** The agent trigger behind an `'event'` run, null for any other. It may since have been deleted. */
  triggerId: string | null;
  /** What the run is about — `doc:<id>`, `mr:<id>`, `connector:<id>`; null for an unscoped run. */
  subjectKey: string | null;
  status: AgentRunStatus;
  createdBy: string;
  /** Zero-based. Earlier attempts retain their own steps. */
  attempt: number;
  componentDraft: boolean;
  published: boolean;
  /** Populated only on explicit findings reads. */
  findings: AgentFinding[];
  findingCount: number;
  /**
   * Why a `pending` run has not started (#1248): another run — of any agent —
   * is `running` on the same subject, and this one starts when it settles.
   * Null for any other run, and when the reader may not see the blocker.
   */
  queuedBehind: { runId: string; agentName: string } | null;
  /** Only recognized executor stages are public. */
  stage: string | null;
  /** 0–1 where the executor can honestly say how far in it is; null where it cannot. */
  progress: number | null;
  warningCount: number;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
}

// GET /v1/ai/agents/runs?workspaceId=&agentKey=&status=&cursor=
export interface ListAgentRunsResponse {
  runs: AgentRunSummary[];
  nextCursor: string | null;
  counts: Record<AgentRunStatus, number>;
}

/** Workspace activity, with no raw run or step evidence. */
export interface ActiveAgentRun {
  id: string;
  agentName: string | null;
  subjectTitle: string | null;
  /** Creation time until the attempt starts. */
  startedAt: string;
  status: 'pending' | 'running';
  queuedBehind: { agentName: string } | null;
  model: string | null;
  stage: string | null;
  action: { kind: AgentRunStepKind; name: string | null; ok: boolean | null } | null;
}

export const ACTIVE_RUNS_PAGE = 8;

export interface ActiveAgentRunsResponse {
  total: number;
  offset: number;
  runs: ActiveAgentRun[];
}

/** What one step of a run's log is (#1247). */
export const AGENT_RUN_STEP_KINDS = [
  'model', 'tool', 'warning', 'model-start', 'tool-start', 'claimed', 'requeued',
  'exhausted', 'succeeded', 'failed', 'cancelled', 'truncated',
] as const;
export type AgentRunStepKind = (typeof AGENT_RUN_STEP_KINDS)[number];

export const AGENT_RUN_STAGES = [
  'candidates', 'clustering', 'comparing', 'diff', 'docs', 'facts', 'graph', 'judging',
  'linting', 'reading', 'related', 'report', 'reviewing', 'routes', 'scanning', 'scoring',
  'screening', 'searching', 'signals', 'snapshot', 'summarising', 'terms', 'thinking', 'topics', 'writing',
] as const;

/** Viewer activity. Raw evidence stays in storage. */
export interface AgentRunStep {
  id: string;
  kind: AgentRunStepKind;
  attempt: number | null;
  callId: string | null;
  /** Approved built-in operation, or null for a generic label. */
  name: string | null;
  /** Only call outcomes have a success flag. */
  ok: boolean | null;
  tokens: number | null;
  durationMs: number | null;
  createdAt: string;
}

// GET /v1/ai/agents/runs/:id/steps?workspaceId=&cursor=
export interface ListAgentRunStepsResponse {
  /** Oldest first. */
  steps: AgentRunStep[];
  nextCursor: string | null;
  /** Every model call billed to the run so far, from `ai_usage`. */
  usage: {
    calls: number;
    totalTokens: number;
    /** Some call reported no usage, so part of the count is a local estimate. */
    estimated: boolean;
    /** Summed per currency: a run can mix providers that bill in different ones. */
    costs: CostAmount[];
  };
}

/** Why the router chose what it chose — the dry-run endpoint's answer. */
export interface AgentRouteDecision {
  agentKey: string;
  providerId: string | null;
  providerName: string | null;
  model: string;
  /** explicit | only-candidate | rules | model | fallback */
  via: string;
  reason: string;
  confidence: number;
  /** Agents considered and dropped, with the reason — this is what makes routing debuggable. */
  rejected: Array<{ agentKey: string; reason: string }>;
}

/** Viewer-safe projection: no instructions, no tools, no provider endpoints. */
export interface AiAgentChoice {
  key: string;
  name: string;
  description: string;
}

/** Editor-only launch choices. No agent configuration or repository settings. */
export interface ListRunnableAgentsResponse {
  agents: Array<{ key: string; name: string }>;
}

export interface AgentRunTargetsResponse {
  effort: ReasoningEffort | null;
  effortLevels: ReasoningEffort[];
  pages: Array<{ id: string; title: string; projectId: string }>;
  repositories: Array<{ id: string; name: string }>;
}

// GET /v1/ai/agents/choices?workspaceId=
export interface ListAiAgentChoicesResponse {
  agents: AiAgentChoice[];
}

// ---------------------------------------------------------------------------
// Glossary (docs/features/14): workspace vocabulary + automatic term linking
