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

## Slash commands in the composer

Typing `/` at the start of the chat composer opens a menu (#1249): arrow keys
choose, Enter or Tab apply, Esc closes and keeps the draft. `/new` starts a
thread, `/ask` and `/agent` switch the mode, `/model`, `/agent-key`, `/skill`
and `/page` open a list of values after a space, `/capture` saves the latest
reply to the knowledge base (the reply's bookmark button, so both read
`capturedReplies` in the store), and `/help` lists the commands.

- **A command sets what the pickers set and never reaches the model.** The menu
  (`ComposerCommandMenu.vue`) only reads the draft and emits; `ChatComposer`
  applies through the same refs and store actions as the pickers.
- **A command is offered exactly when its control is**: `/agent` to editors,
  `/model` when the model picker shows, `/agent-key` when the workspace has its
  own agents, `/skill` when it has enabled skills, `/capture` to editors when the
  latest reply cites a page and is not saved yet.
- **Anything else is sent as typed.** `slashState` (`model/slash-commands.ts`)
  returns null for a second line, a name no offered command starts with, or
  text after a command that takes none.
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

A thread's use of the model's context window is shown as a small ring beside the
model picker in the composer (`ContextDonut.vue`), filled by used / window; the
popup on hover or focus gives the numbers (used, window, remaining, the model)
and the ring turns amber from 80% and destructive at 100%. The numbers come from
the thread's latest `ai_usage` row — its prompt is the whole conversation the
model saw and its completion is the tail of the next prompt — against the window
of the model the thread would run on now: the row's `context_limit` (stored from
discovery or typed by an admin, [12](12-ai-settings.md)), else the contracts
code table. A model with no known window shows no ring.

`AssistantClient.create` / `createStream` estimate the prompt (chars/4, the same
estimate usage falls back to) and refuse a prompt past the window with a 400
naming the numbers — `error.assistant.contextWindowExceeded` — before an upstream
call that could only answer with the provider's own "maximum context length"
error. Unknown window skips the check. `GetAssistantThreadResponse` (and the
stream `done` frame, and the rewind response) carry `context:
AssistantThreadContext | null`; a rewound thread counts only usage rows at or
before its last surviving message.

## Future work

- ~~Autogeneration of documents from templates + graph context.~~ Shipped as
  "Fill with AI" in [42](42-page-templates.md): the editor's assistant fills a
  template's sections as `edit_draft` suggestions.
- Review comments anchored to line ranges; MR-diff review mode.
- MCP tools (`knowledge_review_draft`) for agent-side authoring.
