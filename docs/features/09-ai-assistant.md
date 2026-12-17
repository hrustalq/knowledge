# 09 — AI assistant

> Оригинал: «ИИ помощник при создании / ревью документов, автогенерации,
> подсказки, проверка на ошибки, поиск релевантных файлов»

## What it is (MVP scope)

Assistant endpoints backing an editor sidebar: LLM review of a draft, LLM
writing suggestions, and relevant-document lookup (which needs no LLM at all).

## Design

Mirrors the embeddings/extractor pattern — pluggable provider behind an env
switch, `none` by default, zero new hard dependencies:

- **Env**: `ASSISTANT_PROVIDER` = `none` | `openai-compatible` | `deepseek`,
  `ASSISTANT_BASE_URL` (must include `/v1`; defaulted for `deepseek`),
  `ASSISTANT_MODEL` (default `deepseek-chat` for `deepseek`),
  `ASSISTANT_API_KEY`, `ASSISTANT_MAX_TOOL_CALLS`, `ASSISTANT_TIMEOUT_MS`.
  Validated by zod in `config/env.ts`.
- **Module**: `src/assistant/` — `AssistantClient` (official `openai` SDK:
  chat, JSON mode, error mapping, and the bounded tool-calling loop),
  `AssistantToolsService` (tool definitions + session-authorized execution),
  `AssistantService`, `AssistantController`.
- **Threads are personal** (#772). A person lists, reads and changes only their
  own chat threads, and to anyone else a thread or one of its messages is a 404,
  admins included. A turn runs under its asker's scope, so its answers can quote
  pages nobody else may open. `AclGuard` enforces this for the `assistant-thread`
  and `assistant-message` sources through `AccessService.requireOwnThread`.
- **API** (all `viewer` role, workspace from body):
  - `POST /v1/assistant/review` — `{ workspaceId, title, markdown }` →
    `{ enabled, issues: [{ severity, message, section? }], summary }`.
    With provider `none` → `{ enabled: false, issues: [], summary }` so the
    UI can degrade gracefully instead of erroring.
  - `POST /v1/assistant/suggest` — `{ workspaceId, title, markdown,
instruction }` → `{ enabled, suggestion }` (outline, continuation,
    rewrite — the instruction decides).
  - `POST /v1/assistant/related` — `{ workspaceId, text, limit? }` → reuses
    `SearchService` (hybrid search over an excerpt of the draft). Works with
    the stub embedding provider; always enabled.
- **Web**: assistant panel in the editor (feature 03): Review button renders
  the issue list with severity badges; Related shows matching documents live;
  Suggest appends the model's text below the cursor. Disabled-provider state
  shows a hint about `ASSISTANT_PROVIDER`.

## Proposing changes in Assistant Chat

In Agent mode, an editor can ask for one merge request covering related edits
to existing pages. The author calls `propose_update` with a `title`, an optional
`description` and a `pages` array of 1–20 `{ documentId, markdown }` entries.
Each entry supplies the full replacement body. A single page can still use
top-level `documentId` and `markdown` instead of `pages`.

The tool checks edit access on every page. All pages must be distinct and share
a project and default branch. Each body keeps its own frontmatter. The branches,
revisions and one merge request commit together. If a body in a multi-page
proposal is unchanged, the tool identifies that page and asks the agent to
retry with only the changed pages. Separate calls open separate requests,
and the live pages stay unchanged until merge.

## Reviewing a merge request

Type `!42` anywhere in a message. The pane links it to `/merge-requests/42`.
The assistant looks up the first ten distinct numbers in the thread's workspace
under the caller's page visibility rules. In Ask or Agent mode,
`read_merge_request` fetches visible changes and conflict markers. Titles and
page content reach the model as untrusted data. Review context stays private
to the thread.

In Agent mode, ask “Resolve the conflicts in !42 and keep both examples.”
The assistant must inspect the conflicts in the same turn before using
`resolve_merge_conflicts`. The server binds each full replacement to the
source and target revisions it returned. Hidden conflicts, more than 20
conflicting pages or bodies too large for the tool result require manual
review. Branch updates use the same permission checks and transaction as the
full review. The live target stays unchanged.

Proposals, inspections and conflict resolutions appear in the tool log.
When the assistant invites you to review a specific request, it can also
show a single row with the number, title and status. Hover, click, tap or
press Enter on the row to open the review. Expand a page for its diff.
**Approve** records a vote on the entire MR, including all
its commits. An author's own vote does not satisfy required approvals.
**Merge** uses a merge commit and the usual gates. Open the title for squash,
checks or discussion. Both actions require a person's click.

## Slash commands in the composer

The agent picker searches names, keys and descriptions. Results scroll
below the search field. In a narrow pane the agent picker and Ask/Agent
switch show icons only. Voice input sits beside Send.

Start a message with `/` to search enabled skills and commands together.
`@` or `$` opens page references and `#` opens agents. Tabs let you browse
one list at a time. Recent choices come first until you type a filter.
The browser remembers up to 50 keys per user and workspace. It stores no
drafts or skill text in that history.

Before filtering, Left and Right switch tabs. Shift+Tab focuses the tabs.
Up and Down move through results, Home and End jump to either end, and
Page Up and Page Down move by a screen. Enter or Tab applies a choice.
Escape closes the menu and keeps the text. The help button and `/help`
open the same keyboard and command reference.

`/new` starts a thread, `/ask` and `/agent` switch the mode, and `/model`,
`/agent-key`, `/skill` and `/page` open a list of values after a space.
`/capture` saves the latest reply to the knowledge base through the same
action as the reply’s bookmark button.

- **A command sets what the pickers set and never reaches the model.** The menu
  (`ComposerCommandMenu.vue`) only reads the draft and emits; `ChatComposer`
  applies through the same refs and store actions as the pickers.
- **A command is offered exactly when its control is**: `/agent` to editors,
  `/model` when the model picker shows, `/agent-key` when the workspace has its
  own agents, `/skill` when it has enabled skills, `/capture` to editors when the
  latest reply cites a page and is not saved yet.
- **Plain text stays editable.** `composerState` in `model/slash-commands.ts`
  leaves prices, Markdown headings, issue numbers and multiline drafts alone.
  Only a leading symbol opens the menu. Unmatched slash text can still be sent.
- **Names and descriptions are `CHAT_COMMANDS`** in `@knowledge/contracts/chat`,
  shared with the bots' `/` menu ([47](47-chat-bots.md)): a name both offer
  (`new`, `ask`, `capture`, `help`) is described once.

## Ask harness & access control

`POST /v1/assistant/ask` runs a bounded agentic loop (`ASSISTANT_MAX_TOOL_CALLS`,
default 24, ceiling 64) with four read-only tools: `search_knowledge` (hybrid
search + 1 graph hop), `read_document`, `explore_document_graph` and
`list_relations`. The default was 6, which one real question spent on
search → read ×2 → explore → list_relations before the harness forced a toolless
final round, so the model answered from half the evidence it had asked for. The
round ceiling is derived from the budget rather than fixed, or raising the budget
would buy nothing.

The four live in `AssistantReadToolsService`, which `AssistantToolsService`
delegates to — the same implementations the background agents run, so what the
chat offers and what an agent may call cannot drift apart. Containment against
context engineering / prompt injection:

- `workspaceId` is pinned server-side after AclGuard's membership check — tool
  arguments cannot name a workspace, so injected "read workspace X" text
  dead-ends.
- Every tool execution re-runs `AccessService.requireRole(principal, ws,
  'viewer')` against the *caller's session* — revoking access cuts the model
  off mid-conversation; the assistant can never read more than the user could.
- Model-supplied document ids are re-verified to belong to the pinned
  workspace before content is fetched.
- The harness runs only a tool it offered in that round
  (GHSA-q976-7233-2h43). A provider may return any tool name, so
  `AssistantClient.toolLoop` answers an unoffered call with an error result and
  never executes it. That is where mode, an agent's allowlist and the pane-only
  tools are enforced for every caller. `AssistantToolsService.execute` also
  refuses a write tool unless the context's `mode` is `agent` (absent means
  Ask).
- Retrieved content is untrusted data and travels as such (#1102): the
  current page, the draft, applied pages and attachments — titles and
  breadcrumbs included — go in the user turn, each through `wrapUntrusted`
  (`common/untrusted.ts`, origins `document` / `attachment`), and the system
  message keeps only what the code wrote (instructions, cite labels, ids). The
  read tools return the row's facts (ids, cite labels, trust status) as plain
  JSON and the page's text inside the wrapper. The wrapper defuses any
  wrapper's closing tag in the payload (`&lt;/pages`), so text cannot end its
  own block, matched as a reader folds it (#1141: NFKC per code point,
  zero-width and other invisible characters dropped), so `<\u200B/pages>` and
  `＜／pages＞` are defused too while text that closes nothing is kept as it
  was; plugin output goes through it too (origin `plugin`, error text
  included). Review and suggest wrap the draft (origin `draft`), with the
  person's instruction after the block; `global_overview` answers facts plain
  and titles and summaries wrapped; the curator, cartographer and digest list
  page titles inside one wrapper; the arbiter's decision pre-filter carries the
  title inside each passage's wrapper.
  `untrusted-coverage.spec.ts` fails on a hand-written `<page>` / `<document>`
  block in `assistant/`, `agents/`, mention replies or memo triage, and on a
  runner's page-title listing outside a wrapper. Tool errors
  return `{"error"}` payloads instead of stack traces, and when the budget is
  spent the final round runs without tools so the model must answer.
- The response reports `toolCalls` (tool, arguments, ok) and `model` for
  transparency; every touched document surfaces in `sources`.

The chat pane (not `/ask`) adds two tools that ask before they write,
`capture_decision` and `mark_outdated`: with an argument missing they put one
server-built question in front of the person per turn instead of running. That
is [61 — question flows](61-question-flows.md), shared with MCP.

## Context window use and the over-limit refusal (#1790)

The composer shows a context ring beside the model picker. Wider panes also
show the latest model call's token count. Counts use thousands throughout
the composer and popover, so 800 tokens appear as `0.8k`.
Open the context control by hover, click, tap or keyboard to see the model,
the remaining window and sources ranked by token count. The ring turns amber
at 80% and red at 100%. An unknown window still shows usage and the breakdown.

`ContextMeter` measures each round separately after prompt assembly. It counts
chat, documents (including the draft and knowledge reads), attachments, web
search and fetched pages, tools (definitions, calls and other results), skills,
memory, instructions and model output. Input shares are estimates based on
character counts. They sum to the provider's prompt count when available.
The completion count includes structured output. Without reported usage the
estimate is one token per four characters. Several tool rounds can reuse the
same text, so adding their billing rows would overstate the context size.

The stream sends a `context` frame at the start of each model call and updates
the estimate during generation. The final `done` frame and the assistant reply's
nullable `context_usage` JSON use the same measurement. It stores counts and
model metadata only. Reload and rewind use the newest surviving measurement.
Changing the thread's model compares that usage with the new window and names
the original model. Older replies fall back to the last successful chat usage
row through the surviving reply's timestamp, without a resource breakdown.

The next call can have different history, grounding and tools. The pre-call
guard in `AssistantClient.create` and `createStream` checks the message text
against the resolved window ([12](12-ai-settings.md)). It returns 400 with
`error.assistant.contextWindowExceeded` if that estimate exceeds the window.
Unknown limits skip the check.

## Future work

- ~~Autogeneration of documents from templates + graph context.~~ Shipped as
  "Fill with AI" in [42](42-page-templates.md): the editor's assistant fills a
  template's sections as `edit_draft` suggestions.
- Review comments anchored to line ranges; MR-diff review mode.
- MCP tools (`knowledge_review_draft`) for agent-side authoring.
