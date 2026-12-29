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
- **Chats are private by default** (#772). The owner can open **Share chat**
  in the thread menu, find another active workspace member by name or email,
  and choose **Read-only** or **Cowork**. Guests cannot receive access.
  Both modes include the full saved history, sources and future replies. Review
  existing answers for private material before sharing. Only the owner can
  change access, rename, archive, fork, rewind, delete or pin a model.
  **Copy link** uses `/<workspace>/assistant/<threadId>` and grants no access itself.
- **Chat names** (#1871). The opening line supplies a short fallback. The
  server masks recognizable credentials and contact details before clipping
  it. If nothing usable remains, the chat shows **New chat** in the request
  language. After a substantive question gets a nonempty reply, a new chat
  can receive one suggested name. Greetings, stopped turns, errors and
  tool-only output leave that opportunity open. Explicit names, forks and
  chats from before this change never enter generation.
  - The workspace chat provider receives up to 240 characters of the
    redacted request as untrusted text. The answer can quote private sources,
    so it stays out of the prompt along with attachments and tool data.
    The tool-free call is billed as `chat-title`, with a 48-token output cap
    and a timeout of at most five seconds. Supported DeepSeek routes disable
    thinking for this call so the budget goes to the name. The reply never
    waits for it.
  - The database claims the attempt before the call. A refusal, timeout or
    invalid suggestion leaves the fallback in place without retrying. The
    owner can rename during a reply or clear the field to restore the opening
    name. Both advance `titleVersion`, even if the text stays the same.
    A late suggestion needs the same version, origin and fallback to apply.
    Other tabs refetch on `assistant.thread.changed`, which carries no title
    or message text.
- **Access and authorship.** `PUT /v1/assistant/threads/:id/shares/:userId`
  accepts `{ "mode": "read-only" }`, `{ "mode": "cowork" }` or
  `{ "mode": null }` to revoke. The owner's summary includes `shares` and
  each recipient sees just their own `sharedMode`. The chat appears in their
  usual list and search. `AccessService.requireThreadAccess` checks the grant
  on each request. Coworkers can send regular and streamed turns under their
  own identity and permissions. Stored user messages carry `authorId`.
  Earlier user messages without an author belong to the owner.
- **Shared turns.** The assistant skips automatic editor drafts and agent
  memory in a shared chat. Page grounding and read tools use the workspace
  audience filter. Sharing a chat grants no additional page permissions.
  Other participants' messages enter the prompt as untrusted context.
- **Message links.** `/<workspace>/assistant/<threadId>?message=<messageId>`
  opens a read-only excerpt of the owner's eligible chat, with up to three
  messages on each side and 2,000 characters per message. The browser session
  must still have access. Missing, excluded and mismatched targets show the
  same unavailable state. **Jump to latest** opens the ordinary thread without
  changing its archive status.
- **Conversation history.** `GET /v1/assistant/threads/:id` returns the newest
  page in chronological order. The default `limit` is 12 and the maximum is
  100. Pass `nextCursor` as `cursor` to read the page before it. The cursor is
  the oldest message ID on the current page and belongs to that thread.
  The newest page supplies the context meter and `earlierSources`, the latest
  copy of each citation from older pages. It also supplies `earlierMergeRequests`
  for writes before that page. Rewinding recomputes both lists.
  The web client requests six rows for server rendering and estimates two
  screens from the mounted transcript height and the virtualizer's row estimate.
  The top marker loads earlier pages while the virtualizer keeps the reader's
  place. Switching cancels a stale history read. Each running turn retains its
  own messages and Stop control until it finishes.
- **Archive and restore.** `PATCH /v1/assistant/threads/:id` accepts
  `{ archived: true }` or `{ archived: false }`. The default roster and
  search include active chats. Use `archived=true` to browse the archive.
  Archived chats can still be opened, continued and forked.
- **Agent search.** Existing and new chats are included by default, even in
  the archive. Only the owner can see and change `excludedFromAgentSearch`
  on the thread. Set it to `true` with the same PATCH to block future agent
  searches and direct history reads, or `false` to include the chat again.
  Each lookup checks current workspace access and ownership. Receiving a
  share grants no agent history access. Human search, sharing and earlier
  answers stay unchanged. A fork starts with the source's setting and can
  then be changed independently.
- **On-demand lookup.** Ask about an earlier decision in a private chat.
  The assistant can browse with `list_sessions`, find matches with
  `search_sessions` and inspect a turn with `read_session`. A dated link
  points back to the original message. Check current pages for current
  policy. Past discussions can be wrong or out of date.
  Returning history makes this chat and future forks permanently private.
  This keeps replies out of shared memory and prevents a later share.
  The model receives excerpts as untrusted text. Once it reads history,
  the rest of that turn can only look up more evidence.
- **Automatic lookup.** Open **Past chats** in the composer and select
  **Search past chats automatically**. This starts off. The choice applies
  to your private chats in this workspace across devices. The composer
  refreshes the setting when opened or when you return to the tab.
  Turn it off to stop automatic searches from the next message. You can
  still ask for a search. Existing replies and their links remain.
  - Only a new private message with `proactiveRecall: true` can trigger
    lookup. The server checks the stored opt-in before each search, so
    turning it off also stops a stale client. Read your setting with
    `GET /v1/assistant/recall?workspaceId=…`. To change it, send
    `workspaceId` and `enabled` to `PUT /v1/assistant/recall`. Both require
    a signed-in session and use the caller's identity.
    The agent must have `search_sessions`. Shared chats, background
    runs, form answers, handoffs and interface actions skip it.
  - Messages over 200 characters and short prompts without a ticket ID
    or two distinct words of at least five characters skip lookup. Search
    uses the ticket ID or the request text. An exact match or a semantic
    score of at least 0.85 can supply one message excerpt of up to 320
    characters. A title alone is insufficient. The lookup waits at most
    one second and needs 1,200 spare context characters.
  - The assistant shows **Earlier chat** and the date under the reply.
    Open that link to check the original exchange. As with manual lookup,
    using an excerpt prevents sharing the chat or its forks and disables
    actions that could publish its contents for that turn.
- **History results.** `AssistantHistoryService` lists active and archived
  chats together, including the owner's saved bot exchanges. It skips the
  current chat, received shares and excluded chats. It never queries raw
  channel messages. The human roster keeps its separate archive filter.
  - A literal, case-insensitive query (up to 200 characters) returns one
    result per chat. The excerpt shows up to 320 characters around the
    latest match. A title-only match uses the chat's update time and has
    no message ID. A blank query returns nothing. Omit it to browse.
  - Literal hits sort newest first, with IDs breaking ties. A page defaults to
    five results and holds at most 20. Continue with the same filters and
    the returned cursor. Dates include the start and exclude the end.
  - A project filter uses the current project of the visible page the
    chat was opened from. An agent filter matches only replies carrying
    that agent key. Unattributed entries cannot match those filters.
  - A read returns the cited message and up to three turns on each side,
    or the newest seven without a target. Each turn contains at most
    2,000 characters of saved prose. Tool arguments, attachment bodies
    and internal context stay out. Missing or rewound targets fail closed.
- **Semantic search.** Eligible private excerpts go to the configured
  embedding provider automatically when the assistant section, workspace
  chat provider and a real embedding provider are enabled. This indexing
  is independent of automatic lookup. Set `ASSISTANT_HISTORY_EMBEDDINGS_ENABLED=false`
  on readers and the worker to disable it and retain keyword search. The worker
  rotates through workspaces in batches of up to 32 saved turns, embedding
  the first 2,000 characters. The separate `SessionMessage` index stores
  vectors and identifiers. It does not feed page, channel or operator queries.
  Each pass also removes obsolete vectors. PostgreSQL checks ownership,
  exclusion and filters even before cleanup catches up.
  - Among up to 80 vector candidates, cosine must reach at least 0.4 and
    the deployment search floor. Literal messages take priority, then
    semantic matches in 0.05 score bands, newest first within each band.
    An unavailable index or an 800 ms timeout leaves literal search working.
  - The fixed-vector fixture in `test/session-index.e2e-spec.ts` searches
    for “why reject retries” against “Avoid duplicate deliveries”. Keyword
    search finds neither turn. Hybrid search finds both, newer first. An
    exact incident ID stays first even with two semantic competitors.
- **Fork.** `POST /v1/assistant/threads/:id/fork` copies all saved messages
  or the prefix through an optional `messageId`. The independent, active
  chat retains its owner, grounding document, model, methodology level and
  private-context flag. The fork preserves authorship. Access grants, votes and billing records stay with the original.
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

## Implementation briefs (#1941)

For one message, send `taskRole` as `handoff-backend`, `handoff-frontend` or
`handoff-ui`. The assistant returns a Markdown brief for review in the reply.
Include the full objective in this message and use `documentRefs` for supporting
pages. The brief uses the current page and applied pages under the conversation’s
access rules. It skips old turns, memory, unsaved drafts and attachments.
Missing facts go in the open questions.

Select a matching installed package with `skillIds`. With no matching pick
or pin, the assistant uses the role’s built-in package when available.
An invalid explicit pick fails. Linked Markdown resources share the turn’s
instruction budget. A personal package keeps the conversation private.

In Ask and Agent mode, brief preparation has no model tools. It ignores script
requests and rejects accepted mode switches and form answers on the same
message. Streaming delivers the checked reply in the final `done` frame.
The composer reuses the purpose and recipient on subsequent sends in the
open chat. Individual skill picks apply once. Open **Apply skills** to change
the purpose or select **Ordinary chat** to omit the role. API clients supply
the role on each request.

## Reasoning effort in private chat

Use the dial beside the model picker to choose a reasoning effort. Hover
over a level to see a reminder about time and cost. The selection stays
with this chat across pauses, agent handoffs, completed replies and thread
switches in the current tab. If a reply can't use the selected level, the
composer shows a warning and keeps your choice for the next turn.
Choose **Model default** to clear it. Manually changing the model,
sharing the chat or reloading the page also clears it.
The model choices endpoint lists `effortLevels` per choice and
`defaultEffortLevels` for the workspace chat route. The server checks the
actual agent, provider and thread again. An unavailable level or a shared
thread gets ordinary chat and a `reasoning-unavailable` frame.

- Direct OpenAI GPT-5.4 and GPT-5.4 mini support low, medium, high and
  extra high. Selecting an effort uses Responses with automatic summaries,
  the published output limit (16,384 tokens if absent) and `store: false`. Older callers
  sending `reasoning: true` still request medium.
- Supported DeepSeek models on their default DeepSeek and OpenCode routes
  offer low, high and max through Chat Completions. Tool continuation
  stays in memory for that reply. No reasoning summary is displayed.

[Provider summary parts](../architecture/18-reasoning-summaries.md) arrive
as separate `reasoning-summary` frames after screening, up to 8,000 characters
per reply. Encrypted tool continuation stays in memory for that turn. The
answer, sources, tools, Stop and usage accounting follow the normal paths.

Switching back to a running chat restores its live summary in this tab.
Stop discards it. After completion, leaving the view or reloading drops it.
Other tabs and readers of a shared chat see only the saved conversation.
If a request fails, check for completed actions before retrying with the
option off.

The context meter measures the latest model call. During a task, tool results
accumulate across rounds. The next reply builds a fresh prompt from recent
messages and selected page excerpts. Its count can drop sharply while the
saved conversation stays intact.

## Moving pages in Assistant Chat

In Agent mode an editor can ask the Author to move a page and its subtree.
`move_document` takes `documentId`, a destination `parentId` (explicitly
`null` for the project root) and an optional `beforeId` for ordering among
siblings. Omitting `beforeId` appends the page. A move changes the tree
immediately. It requires edit access to the page and destination, stays in
the same project and cannot create a cycle.

## Proposing changes in Assistant Chat

In Agent mode, an editor can ask for one merge request covering related edits
to existing pages. In `propose_update`, `title` names the merge request and
`description` explains it. Each of the 1–20 entries in `pages` takes a
`documentId` and one or both of the following fields.

- `documentTitle` proposes a new name in the page tree, search and breadcrumbs.
  Omit `markdown` to preserve the entire source, including YAML comments.
- `markdown` supplies the full replacement body. A bare body keeps the page's
  frontmatter. Omit `documentTitle` to keep the current name.

Use `pages` even for one page. The server still accepts older single-page
calls with the edit fields at the top level. If a proposal lacks page IDs
or edits, the tool returns an example so the agent can correct the call.
Repeated incomplete proposals in a single batch count as one attempt.
After three incomplete attempts without a complete proposal, the assistant
stops trying to write and can ask for clarification.

The tool checks edit access on every page. All pages must be distinct and share a project and
default branch. If a batch includes an unchanged page, the tool identifies it
so the agent can retry with only the changed pages.

The **Changes** tab shows the old and proposed title for each visible page.
A rename has its own source revision even when the body is identical.
The live title and body change together on merge. If someone renames a page
in the meantime, the merge stops. Check the current name and propose the
change again. Merge requests with title changes must be merged through the
app or API because a Git commit only records the file path.

**Page headings** follow the same convention for assistant-created pages,
including rendered templates, and proposed Markdown bodies. The page title
is H1. The assistant removes matching opening headings and starts sections
at H2, keeping sibling sections together and nesting one level at a time.
Code blocks and quoted examples keep their original text.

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

The agent picker, level defaults and `#` menu use the same chat roster.
Ask offers Researcher and enabled read-only workspace agents. Agent mode
also offers Author and agents that use write tools. A workspace that disables
Agent mode gets the Ask roster. Specialists for reviews, wizards, workflows
and background runs stay on their own surfaces.

The composer shows the selected agent’s icon. Each live and saved reply
shows the agent the server actually resolved, including after Auto routing
or a handoff. Older replies without an agent key use the generic bot icon.

The agent picker searches names, keys and descriptions. Results scroll
below the search field. In a narrow pane the agent picker and Ask/Agent
switch show icons only. Voice input sits beside Send. The browser remembers
the selected agent and mode per person, workspace and thread. Follow-ups,
prompt replies, retries and edits use that selection. Accepting a handoff
selects the named agent for follow-ups. Auto keeps routing each new turn
independently. Unsent drafts and attachments stay
in memory while switching threads and are cleared on a browser reload.

**Apply documents**, `/page`, `@` and `$` search the full workspace title
index under the reader's permissions. Sidebar filters and pagination have
no effect. The assistant's `search_knowledge` and MCP's `knowledge_search`
also check for exact current titles, case-insensitively. A matching indexed
page can supply its opening passage when its body missed both search legs.
Historical searches skip this lookup.

The assistant can [match skills to your recent requests](12-ai-settings.md#automatic-selection-in-conversations).
For a direct match, send a unique trigger phrase on its own or put a colon
after it, as in `release notes: summarize this version`.

Use `@` or `$` to find a page and `/` to find a skill at the start of a
message or after whitespace. Choosing a result inserts `@Page title` or
`/Skill name` at the cursor and keeps the text on both sides. The message
can include up to five distinct pages and five distinct skills. Deleting
the last mention removes that selection unless it was also picked in the
toolbar. Typing a name alone doesn't attach anything.

The assistant receives the message text and the selected IDs. The thread
stores those IDs on the user message. The transcript uses the viewer’s
page and skill lists to show page links and skill labels. Selections with
no matching inline text appear below the message. These are the sender’s
selections, separate from the assistant’s citations. Retrying a reply
reuses the original selections. Arrow Up recalls inline mentions with
the text and leaves the current toolbar selections in place. Older
messages without IDs stay as written.

At the start of a message, `/` also searches commands and `#` opens agents.
Tabs let you browse one list at a time. Recent choices come first until you type a filter.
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

- **Commands run in the composer.** `ComposerCommandMenu.vue` reads the
  active fragment. `ChatComposer` inserts page and skill mentions or runs
  the chosen action through the same controls as the pickers.
- **A command is offered exactly when its control is**: `/agent` to editors,
  `/model` when the model picker shows, `/agent-key` when the mode has
  chat agents, `/skill` when it has enabled skills, `/capture` to editors when the
  latest reply cites a page and is not saved yet.
- **Plain text stays editable.** `commandRange` in `model/chat-references.ts`
  finds the prefix at the caret. `composerState` in `model/slash-commands.ts`
  leaves prices, Markdown headings and issue numbers alone. Unmatched slash
  text can still be sent.
- **Names and descriptions are `CHAT_COMMANDS`** in `@knowledge/contracts/chat`,
  shared with the bots' `/` menu ([47](47-chat-bots.md)): a name both offer
  (`new`, `ask`, `capture`, `help`) is described once.

## Ask harness & access control

Chat and background tool loops use the selected model’s [saved limits](12-ai-settings.md)
and refresh them from `GET /models`. Each connection shares a ten-minute cache.
A lookup times out after two seconds. Each limit missing from a live response
falls back to its saved value. A provider that disables tools receives no tool
definitions. A provider’s explicit call cap counts every execution, including forms.

`ASSISTANT_MAX_TOOL_CALLS` limits work to 256 calls by default (0–1024).
Zero disables all tools. Agent and workflow budgets can reduce the work allowance.
Three consecutive identical batches of read calls with unchanged results also
end research. A closing question can still use `ask_user` or `request_agent_mode`
if the pane offered it and the provider allows it. A successful question ends tool
use. When no tools remain, the assistant is instructed to ask in plain text and
only refer to a form after a successful call.

The loop checks elapsed time (`ASSISTANT_TURN_TIME_MS`, default 600000) and
cumulative input plus output tokens (`ASSISTANT_TURN_TOKENS`, default 10000000)
between rounds. These soft limits allow an in-flight batch to finish and one
final answer. Repeated prompt tokens count each time, including cached tokens.
A separate round ceiling leaves eight extra rounds for closing or refused calls,
with a minimum of 12 and a maximum of 264.

Before running a batch, the harness compares the provider’s token count
with its local prompt estimate. It reserves 10% of the window for the
answer, up to the model’s output limit, and respects a separate input limit.
Results share the remaining room. A published per-result limit takes
precedence over the model’s general output limit. The estimate uses four
characters per token, as the context meter does. Only endpoints with no
known window or output limit use the old 28,000-character fallback.
When the budget runs out, the model gets a final round to answer.

Four common read tools are `search_knowledge`, `read_document`,
`explore_document_graph` and `list_relations`.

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
show the latest model call's token count. The composer and source rows round
counts of 1,000 or more up to whole thousands. Open the ring by hover, click,
tap or keyboard for the exact counts of tokens used, tokens left and the model
limit. The ring turns amber at 80% and red at 100%. An unknown window still
shows usage and the breakdown.

**Current call · estimated** tracks the live prompt and output. **Last completed
call** keeps the estimate label when the provider omitted usage. Each call
builds its own prompt. The count can fall on a follow-up because the previous
turn's raw tool results stay out of that prompt. Returning to an idle chat under
the same pin keeps the saved count. Stop immediately restores it while the
client waits for the server to reconcile any partial reply. (#1873)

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
nullable `context_usage` JSON use the same measurement. New measurements
include an opaque random `meterId` per turn and a one-based `callSequence`.
Both travel with the counts and model metadata under existing thread access.
Reload and rewind use the newest surviving measurement.
Changing the thread's model compares that usage with the new window and names
the original model. Older replies fall back to the last successful chat usage
row through the surviving reply's timestamp, without a resource breakdown.

For a chat they can already open, platform admins and the dev principal can
inspect the ring button's `data-context-diagnostic` in browser developer tools.
It shows the current source (`live-estimate`, `final-frame`, `cached-view` or
`thread-response`), meter key and call number when available, model, original
model if different, estimate flag, used tokens and limit. Compare the same
key and call before sending again. The browser keeps only the current reading,
without a log or an upload. It excludes timestamps, account, thread and message
IDs, prompts, tool arguments and page content. See the
[diagnostic access rules](../architecture/16-assistant-diagnostics.md).

The next call can have different history, grounding and tools. The pre-call
guard in `AssistantClient.create` and `createStream` counts message text,
locale instructions, tool definitions and replayed tool arguments against
the resolved window ([12](12-ai-settings.md)). It returns 400 with
`error.assistant.contextWindowExceeded` if that estimate exceeds the window.
Unknown limits skip the check.

### What carries over to the next message

The count can fall sharply after a document search or a merge request.
Tool results stay in the turn that requested them. Opening an MR leaves
the thread intact. Each follow-up starts from recent conversation text
and assembles its own prompt.

The pane reserves room for the last 15 messages and can include up to 64
when earlier messages fit alongside the excerpt and long-reply allowances.
Each gets up to 4,000 characters first. Longer messages keep their beginning and ending, including links
near the end. When space permits, the pane spends up to 12,000 more
characters on longer messages, newest first. Newly opened merge requests
from `propose_update` and `capture_decision` retain their assigned numbers
even when the reply contains only a review card. Stopping a reply keeps
any form already shown and the record of completed writes.

For agents with `read_document`, the server looks up current titles for up
to 24 distinct recent page IDs under the caller's current permissions.
It omits archived pages, pending pages and pages already supplied this
turn. From the last three replies it refreshes up to three page bodies,
preferring citations within each reply. Wrapped excerpts take up to 24,000
characters in total and receive fresh citation labels. Unused excerpts
do not become sources on the next reply. A separate list of titles and
IDs takes up to 4,000 characters and lets the agent reopen other pages.
Previous snippets and tool arguments stay out of both.

Chat history, excerpts and references share a 60,000-character ceiling.
The extra allowance shrinks for small windows and large current prompts.
Handoffs carry their own references. Structured answers and external chat
bots skip the extra history and page lookup.

### Sources and artifacts

The **Artifacts** tab beside **Sources** lists merge requests opened in the
thread, newest first. Both tabs move into a sheet below the desktop layout.
Only successful `propose_update` and `capture_decision` calls carrying an
assigned number count. The client combines older numbers with the loaded
messages, removes duplicates and resolves titles and states with the
viewer's current workspace access when the tab opens. Each batch has ten rows.

The model sees ordinary `!number` references in earlier turns. The server
removes standalone bracketed history notes and skipped-tool prefixes from
replies while streaming, before calculating citations and when reading older
messages. Fenced examples and user messages keep their original text.

### Investigating a missing fact

The **Sources** panel lists references saved across the chat. A link can
remain there after its excerpt drops out of the next request. The token
meter measures usage and cannot tell you whether a specific fact was sent.

Reproduce with invented facts in a test workspace. Keep the model, agent,
project and permissions fixed. Ask the same follow-up from the same saved
turn in place, after switching chats and back, and after a reload. Find
the first point where the fact goes missing.

1. **Save.** Check the stored user text, page reference and successful
   write’s MR number. A review card can have empty reply text.
2. **Restore.** Compare the thread response and the visible conversation.
   Load older pages before calling a message missing. Check `earlierSources`
   for references outside the first page.
3. **Request.** Inspect the test provider’s input. Check history limits,
   clipping, excerpt age and current page access. A title alone carries
   no page text. Raw tool results and proposal arguments expire each turn.
4. **Answer.** If the request contains the fact, check the provider’s
   answer separately, then compare it with the displayed reply.

In public reports, give the navigation steps, synthetic expectations and
first failing check. Keep private conversations, prompts, tool data and
screenshots of real chats out of the report.

## Future work

- ~~Autogeneration of documents from templates + graph context.~~ Shipped as
  "Fill with AI" in [42](42-page-templates.md): the editor's assistant fills a
  template's sections as `edit_draft` suggestions.
- Review comments anchored to line ranges; MR-diff review mode.
- MCP tools (`knowledge_review_draft`) for agent-side authoring.
