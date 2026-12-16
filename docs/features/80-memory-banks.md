# 80 — Memory banks: a Hindsight-compatible memory for agents

> Milestone [#986](https://github.com/hrustalq/knowledge/issues/986): phases 0–5
> ([#987](https://github.com/hrustalq/knowledge/issues/987)–[#992](https://github.com/hrustalq/knowledge/issues/992)),
> observations ([#993](https://github.com/hrustalq/knowledge/issues/993)) and the web section, promote and this
> page ([#994](https://github.com/hrustalq/knowledge/issues/994)). Milestone
> [#1006](https://github.com/hrustalq/knowledge/issues/1006) (memory interop): verbatim retain and profile routing
> ([#1007](https://github.com/hrustalq/knowledge/issues/1007)), the graph wire
> ([#1008](https://github.com/hrustalq/knowledge/issues/1008)), the memory tool wire
> ([#1009](https://github.com/hrustalq/knowledge/issues/1009)), and their web tabs and this page's sections on them
> ([#1010](https://github.com/hrustalq/knowledge/issues/1010)).

## What

An agent connected to the platform could read pages and propose changes to them, but had
nowhere to keep what it learns for itself between sessions. A capture opens a merge request:
right for shared knowledge, wrong for working memory, which has to be readable the moment it
is written.

The rule: **a memory is a row an agent wrote for itself: live at once, readable only through
its bank, never a page and never in page search. A bank belongs to one workspace. Anything
that should become shared knowledge leaves through the capture → merge request path.**

## Agent runtime memory

With `MEMORY_ENABLED` and the workspace `memory` section on, the assistant and background agents
use memory automatically, not only through the external API. Before a turn or run, recall grounds
the model in two separate contexts; after a successful one, its request and outcome are eligible for
retention under an idempotent `assistant-turn:<message id>` or `agent-run:<run id>` document id.
Retention is fire-and-forget and never throws: a finished turn or run is never failed or delayed by
its memory, and a recall failure leaves it ungrounded.

- **Personal:** `agent:<agent key>:user:<user id>` holds that agent's working context for that
  user. `agent_key` + `owner_id` describe it, and only the owner can read it — an admin bypass
  does not open somebody else's personal bank.
- **Project:** `project:<project id>` holds requirements, constraints, decisions and lessons for
  everyone who may open the project. It follows the existing project ACL and is shared across agents.

The two are recalled and retained independently: personal preferences never become project
requirements merely because both grounded one run. Every recalled block reaches the model through
`wrapUntrusted`, and ordinary retain still masks, extracts, embeds and consolidates the outcome.
A viewer recalls but does not retain, matching the public memory API; an editor's turn writes each
scope the policy enables. A chat answer visible to a whole group does not recall or retain either
scope, since its readers may include people outside the owner or project audience. The worker and
API use the same `MemoryRuntimeService`; no Hindsight sidecar is involved.

Where the two scopes meet a wider audience, the narrower one wins, and the rule is enforced where
the bank is read or written, never in a prompt:

- **Runtime bank ids are reserved.** No wire creates a bank, an alias or a transfer target named
  `agent:<key>:user:<id>` or `project:<id>` (400); only `MemoryBanksService.runtimeBank` does. The
  runtime reads its banks by direct id, never through an alias, and uses a row only while its owner,
  agent and project equal the ones the runtime would give it (`holdsRuntimeIdentity`). A row that
  fails the check is skipped with a warning, so that scope has no runtime memory until the row is
  deleted.
- **A background run never touches a personal bank.** Its summary and findings are listed to every
  member, so it recalls and retains only project banks visible under `WORKSPACE_AUDIENCE`. A private
  run (a memo's, a restricted project's check) retains nothing.
- **A background run recalls at most once**, on its first model call, and every later call of the
  run carries the same block. Grounding is applied by the model client `AgentServices` hands every
  runner (`svc.client`, and `callModel` over it), so a runner — or a helper it passes that client
  to, like the code-reading loop — cannot skip it. The query is the run's brief (a note or a webhook
  body), else the titles of its subject pages (`subjectPagesOfRun`: `doc:`/`mr:`/`issue:` subjects
  and the pages in its input) that the whole workspace may open. A run with neither does not recall:
  the agent's description would be the same query on every run, and a workspace-wide run has no
  project bank to read anyway.
- **The glossarist does not recall** (a deliberate non-goal): it calls `GlossaryService.suggest`,
  the same call the settings page makes, with that service's own client. It extracts terms from the
  page in front of it, where earlier project work adds nothing to check against. It still retains
  its outcome like every run. Memory's own extraction and consolidation calls are never grounded.
- **An agent mention reply** (feature 21) recalls and retains under the page's audience
  (`{ kind: 'document' }`): never the commenter's personal bank, and the project bank only when the
  page's readers may open it. The reply is copied to the project bank (`mention-reply:<comment id>`)
  only when the page is restricted by nothing but its project — `withinProjectAudience` on the scope
  clamped to the page's readers — since the reply quotes the page and thread. A mention answered by
  a run (`comment.mention` trigger) is an ordinary background run.
- **An assistant turn reaches the project bank only when its readers could have seen all of it:**
  neither it nor an earlier turn in its thread recalled the asker's personal bank or carried a draft
  or attachment, and the asker's scope reads nothing the project's readers cannot
  (`withinProjectAudience`). Otherwise it is retained to the personal bank only. The thread keeps
  the first such turn in `assistant_threads.private_context_at` (#1169), because a later answer can
  repeat what an earlier one was told; the migration marks every thread that existed before it,
  since whether those turns carried a draft or an attachment was never stored. A re-sent question is
  a new turn with its own message id, so it is retained as one, not as a retry.
- **Only a relevant memory counts as recalled** (#1187). Runtime recall drops vector hits below
  `MEMORY_RUNTIME_MIN_SEMANTIC` (cosine, default 0.4) in both banks, so an unrelated personal memory
  neither grounds the turn nor marks it personal. Without the floor the vector leg returns the
  bank's nearest rows for any question, and every turn of anyone with a personal bank stayed out of
  project memory. A keyword match is kept whatever its cosine. 0.4 was measured on bge-m3: related
  questions scored 0.42–0.55 against production banks, unrelated ones at most 0.34; another
  embedding model may need its own value, and 0 restores the old behaviour.
- **Workflows use neither** (a deliberate non-goal): a step's items and drafts become pages and
  merge requests, and rerunning a step on the same page should give the same result rather than one
  that drifts with whatever the bank learned since. Neither do the one-shot review / suggest / ask
  calls, public Ask or the Knowledge MCP tools.
- `test/agent-memory-runtime.e2e-spec.ts` proves the loop against live infra on a stub model: an
  assistant turn retains to both banks, the next turn recalls both, and a reviewer run (a direct
  client call, no note) recalls the project bank on its subject title, never the personal one, and
  retains its outcome there. It also asserts every caller is actually injected with the runtime —
  until #1167, a type-only import left every background run with none.

Each agent's `memoryPolicy` controls retention only, with `mode: all | durable | off` and optional
`personal` and `project` overrides. Missing policy is `all`, exactly the previous behavior; `off`
skips bank creation and writes without disabling recall. In `durable`, the extraction prompt tells
the memorist to keep durable facts only (`DURABLE_ONLY_RULE` in `memory-facts.ts`: preferences,
decisions, requirements, constraints, conventions, lessons), so status and chatter are dropped within
an item, not only whole items of it (#1169); an item it answers with an explicitly empty fact list
stores nothing. `all` sends the prompt unchanged. A missing extraction route, spent budget, failed call or unreadable answer still stores
the masked request/outcome verbatim, so durable filtering is not claimed when extraction could not
run. The same source id replaces earlier facts on retry, including replacing them with none.

**A bank is one store with several wires.** Each wire keeps its interface exactly — tool names,
schemas, answer strings, error strings — and underneath is the same bank, resolved by the same
`MemoryAccessService`. What any wire writes, Hindsight `recall` on that bank finds.

| Wire | Where | Reference it matches |
| --- | --- | --- |
| Hindsight | `/v1/default/banks/{bank_id}/…`, `/mcp/{bank_id}/` | [Hindsight](https://github.com/vectorize-io/hindsight) OpenAPI v1.2.1, with the selected management surface below |
| Knowledge graph | `/mcp/{bank_id}/graph` | the MCP reference memory server, `@modelcontextprotocol/server-memory` 2.1.1 |
| Memory files | `POST /v1/default/banks/{bank_id}/memory-tool`, `/mcp/{bank_id}/files` | Anthropic's memory tool (`memory_20250818`) and the SDK's `BetaLocalFilesystemMemoryTool` (`@anthropic-ai/sdk` 1.8.0) |

"Compatible" is defined by tests that run the reference and this API side by side:
`apps/api/test/hindsight-compat.e2e-spec.ts` (the official `@vectorize-io/hindsight-client`),
`memory-graph-compat.e2e-spec.ts` (the reference server over stdio on a temporary file) and
`memory-files-compat.e2e-spec.ts` (the SDK's filesystem handler on a temporary directory). No model
is called by any of them. Hindsight routes outside the selected surface answer 404. Where this server differs from a
reference, the difference is listed under that wire below and in the management matrix.

## Switching it on

Off by default, twice:

- `MEMORY_ENABLED` (env, default `false`) is the server's ceiling. Off, every memory route
  answers 404 and no memory table is written.
- `memory` is a workspace section, on unless an admin switched it off — under Settings → Features,
  or with the switch at the top of Settings → Memory banks.

The worker must have started once: it creates the `MemoryUnit` vector type and its index in
ArcadeDB on boot. Without the index a retain answers 503 and says so.

## Connecting a client

Production forwards `/api/*` to the API, so a client's base URL is `https://<host>/api`.
The key must be **pinned to one workspace**: the literal `default` in
`/v1/default/banks/...` means that workspace. A key with no pin gets a 400; a key limited to
MCP toolsets is refused on every memory route.

```ts
import { HindsightClient } from '@vectorize-io/hindsight-client';

const memory = new HindsightClient({ baseUrl: 'https://<host>/api', apiKey: 'kn_…' });
await memory.retain('my-agent', 'Alice works at Google as a software engineer');
const { results } = await memory.recall('my-agent', 'What does Alice do?');
const { text } = await memory.reflect('my-agent', 'What does Alice do?');
```

Over MCP, one endpoint per bank:

```bash
# Claude Code
claude mcp add --transport http memory https://<host>/api/mcp/my-agent/ \
  --header "Authorization: Bearer kn_…"
```

```json
{
  "mcpServers": {
    "memory": {
      "url": "https://<host>/api/mcp/my-agent/",
      "headers": { "Authorization": "Bearer kn_…" }
    }
  }
}
```

`https://<host>/api/mcp` with an `X-Bank-Id` header is the same server without a bank in the
URL; its tools also take an optional `bank_id`, and it adds `list_banks`. The header form is
Hindsight-only: `/mcp/graph` already means "the bank named graph".

A profile after the bank picks the wire: `/mcp/{bank_id}/hindsight` (the same as the bare path),
`/mcp/{bank_id}/graph` and `/mcp/{bank_id}/files`; any other name is a 404 (`MEMORY_MCP_PROFILES`
in `memory-mcp.ts`). An application backing Claude's memory tool needs no MCP at all: it posts each
`tool_use.input` to `POST https://<host>/api/v1/default/banks/{bank_id}/memory-tool` and hands the
answer back as the tool result.

```ts
import { betaMemoryTool } from '@anthropic-ai/sdk/helpers/beta/memory';
import { ToolError } from '@anthropic-ai/sdk/lib/tools/ToolError';

async function forward(input: unknown): Promise<string> {
  const res = await fetch('https://<host>/api/v1/default/banks/my-agent/memory-tool', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.KNOWLEDGE_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw new Error(`memory bank answered ${res.status}`);
  const { content, is_error } = (await res.json()) as { content: string; is_error: boolean };
  if (is_error) throw new ToolError(content); // the SDK runner sends it back verbatim, with is_error
  return content;
}

export const memory = betaMemoryTool({ view: forward, create: forward, str_replace: forward, insert: forward, delete: forward, rename: forward });
```

Settings → Memory banks shows these URLs for the server it runs on, with the same handler in
Python (which answers the `tool_use` block by hand and needs no SDK helper).

**Clients that start only local (stdio) servers** — the reference memory server is stdio-only, so
many configs expect a command — connect through [`mcp-remote`](https://github.com/geelen/mcp-remote):
`npx mcp-remote <url> --header "Authorization: Bearer …"`. No stdio entrypoint is shipped. Put the
space of `Bearer …` in env, not in args, because several hosts split args on spaces:

```json
{
  "mcpServers": {
    "memory": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://<host>/api/mcp/my-agent/graph", "--header", "Authorization:${AUTH_HEADER}", "--transport", "http-only"],
      "env": { "AUTH_HEADER": "Bearer kn_…" }
    }
  }
}
```

Under `AUTH_MODE=none` there is no key to read a workspace from, so the workspace is named by
an `X-Workspace-Id` header.

## Routes

| Route | Role | |
| --- | --- | --- |
| `GET /version`, `GET /health` | public | the probes a client sends first; 404 while memory is off |
| `GET /v1/default/banks` | viewer | the banks the caller may read |
| `PUT`, `PATCH`, `DELETE /v1/default/banks/{bank_id}` | editor | create or update, update, delete |
| `GET`, `PUT …/profile` | viewer, editor | name, mission, disposition |
| `POST …/memories` | editor, `capture` key | retain; `async: true` returns an `operation_id` |
| `POST …/memories/recall` | viewer | recall |
| `POST …/reflect` | viewer | one answer over a recall; active matching directives constrain it |
| `GET`, `POST …/directives` | viewer, editor | list/filter directives; create a named rule set |
| `GET`, `PATCH`, `DELETE …/directives/{directive_id}` | viewer, editor, editor | read, update/activate/deactivate, delete |
| `GET …/memories/list`, `GET …/memories/{id}`, `GET …/stats` | viewer | |
| `GET …/observations/scopes` | viewer | exact observation scopes and their counts |
| `GET …/documents`, `GET`, `PATCH`, `DELETE …/documents/{id}` | viewer, editor | document projection, tag/scope update, delete |
| `GET …/documents/{id}/chunks`, `GET /v1/default/chunks/{id}` | viewer | retained source chunks |
| `GET …/tags` | viewer | memory or mental-model tags with counts |
| `DELETE …/observations`, `DELETE …/memories/{id}/observations` | editor | clear all or one fact's observations and queue rebuild |
| `GET`, `POST`, `PATCH`, `DELETE …/aliases…` | viewer, editor | additional ids for the same ACL-resolved bank |
| `GET …/export`, `POST …/import` | viewer, editor | bank template export/import, with dry run |
| `POST …/files/retain` | editor | asynchronous file parsing and retain |
| `POST …/document-transfer…`, `POST …/transfer/…`, `POST …/clone` | editor | asynchronous export, import, restore and clone |
| `GET /v1/default/files/download/{key}` | viewer | a bank-owned transfer archive: authorized here, then a 302 to a presigned bucket URL (#1165); the official client follows it |
| `GET …/audit-logs…` | viewer | the bank's platform audit events and daily counts, from this bank's lifetime only (a deleted bank frees its id) and without the request IP, which stays on the admin-only workspace trail |
| `DELETE …/memories` | editor | every memory, or one fact type; the memory tool's file chunks stay (#1018) |
| `GET`, `PATCH …/config` | viewer, editor | observation scopes/strategies, `enable_observations`, missions and disposition traits; unsupported keys are a 400 |
| `POST …/consolidate` | editor | one full or targeted consolidation pass as an operation; 409 with the reason while it cannot run |
| `GET …/operations`, `GET …/operations/{id}` | viewer | an id the bank does not hold reads `not_found` |
| `DELETE …/operations/{id}` | editor | cancel a pending one |
| `POST /mcp/{bank_id}/`, `POST /mcp` | per tool | `retain`, `sync_retain`, `recall`, `reflect` (+ `list_banks`); `/mcp/{bank_id}/hindsight` is the same server |
| `POST /mcp/{bank_id}/graph` | per tool | the reference memory server's nine tools; see [The knowledge graph wire](#the-knowledge-graph-wire) |
| `POST /mcp/{bank_id}/files`, `POST …/memory-tool` | per command | the memory tool's six commands; see [The memory files wire](#the-memory-files-wire) |

Errors under these paths leave as `{"detail": …}`, FastAPI's shape, including an unmatched
route and a body-parser error; a failed validation is a 422 with one entry per violation.
None of these routes is in `openapi.json`, the generated web client or the docs reference.

**Every write is audited** (#1168), so `/version` reports `audit_log: true`. Each successful write
records one `audit_logs` row: `target` is the bank's own `bank_id` (a request through an alias
files under the bank it names), `actor` the caller, `params` the ids the request named and the
operation, never memory text, a path, a query or tags. The action is one of the `memory.*` values
of `AUDIT_ACTIONS`. A write reachable by REST only records through `@MemoryAudit` on its route
(`MemoryAuditInterceptor`, after the handler resolved, so a refused or failed write records
nothing). A write MCP reaches too records at its shared door: retain in `MemoryIntakeService.retain`,
the memory tool's five write commands in `MemoryFilesService.execute`, the graph's six writes in
`MemoryGraphService`. A bank the worker makes (restore, clone) is `memory.bank_created` under the
operation's author, and a `PUT` that creates a bank is its creation alone. **Not audited:** recall
and reflect (reads, and the busiest calls), and the runtime's own per-turn retention, which follows
every assistant turn and agent run and is visible in the bank instead. The rows sit on the
workspace's audit trail too, which is admin-only; the bank route serves them without the IP.

## How a request is resolved

`MemoryAccessService` (`apps/api/src/memory/`) is the one place a memory request becomes a
workspace and a bank; every route and every MCP tool asks it, on execution:

1. `MEMORY_ENABLED` off → 404.
2. The workspace is the key's pin (`X-Workspace-Id` in dev mode); none → 400.
3. `AccessService.requireRole`: membership, the role, what the key narrows. A read-only key
   never retains; a `capture` key is lifted to editor for retain and nothing else.
4. The workspace's `memory` section → 404 when off.
5. A bank bound to a project (`memory_banks.project_id`) follows that project's restriction
   (`canSeeProject`): hidden, as a 404, from whoever cannot see the project. Guests get nothing.

## Storage

Postgres holds the truth: `memory_banks`, `memory_units`, `memory_unit_entities`,
`memory_operations`, reflect rules in `memory_directives`, for observations `memory_observation_scopes`, `memory_observation_scope_members`,
`memory_observation_evidence` and `memory_observation_history`, for the graph wire `memory_entities` and
`memory_relations`, and for the files wire `memory_files` — all cascading from the bank and filed in the
workspace teardown inventory. ArcadeDB holds only the vector, as a third vector type (`MemoryUnit`)
beside `Chunk` and `ChatChunk`. A vector is written before its row; recall loads the final
rows from Postgres by id, workspace and bank, so an orphan vector is never served, and the
worker's `MemoryReapSweeper` removes it. Deleting a bank or a workspace removes its rows and
its vectors.

Memory entities use the canonical key format (`normalizeEntityKey`, resolved through
`entity_aliases`) but are rows only: no vertex and no edge is written to the workspace
relation graph.

## Retain

`MemoryRetainService`, for both doors: the API runs it inside a sync request, the worker for
an async one.

- **Masked first** with the chat masker (`common/mask.ts`): secrets, addresses, phone and
  identity numbers become placeholders before a model or a store sees the text.
- **Facts are extracted** by the `memorist` agent (purpose `extraction`) when a model is
  routed there and the budget allows. A missing route, a spent budget, a failed call or an
  unreadable answer stores the masked text verbatim: retain never fails for want of a model.
  A fact keeps the language of the item it comes from (#1022): the call carries no reply-language
  directive (`locale: 'source'` in `AiCallContext`), whatever the caller's locale.
- **A `document_id` retained before is replaced** (`update_mode: append` keeps it). A client id
  starting with `graph:` or `file:` is a 400 (`error.memory.documentIdReserved`, #1108): those ids
  belong to the graph and files wires, and a retain under one would replace their rows.
- **Async**: the items are stored, masked, in a `memory_operations` row whose id is the
  client's `operation_id` when it sent one; the job carries only the id. An API-side sweeper
  re-enqueues a job the queue lost, re-queues or fails a row a dead worker left claimed, and
  purges finished rows after `MEMORY_OPERATION_RETENTION_DAYS`. A running row beats (`updated_at`)
  every third of `MEMORY_OPERATION_TIMEOUT_MS` (#1165), so only a row that went quiet — its worker
  gone — is re-queued; an import that outlasts the timeout runs once.

**Verbatim retain** (#1007): a wire whose interface stores exactly what it was given sets
`RetainInput.verbatim`, which skips the `memorist` and stores one unit per item, still masked and
embedded; `consolidated` writes the units with `consolidated_at` already set, so consolidation never
claims them. Both wires below write through `MemoryIntakeService` (`admit` → rows of their own →
`store`), so the retain rate, the ceilings and the bank's creation are the same as a retain's. The
files wire's chunks are the one exception: they are an index of text already admitted, written by
`MemoryFilesService.reindex` straight through `MemoryRetainService` with a `guard` (see below).

## Recall and reflect

Recall fuses four legs with `fuseHits` (`search/ranking.ts`): nearest vectors, `tsvector`
rank over any of the query's words, memories sharing an entity with the best hits, and the
occurred span when the request gives a `temporal_window`. A tag or type filter is decided in
Postgres first and handed to every leg. With `MEMORY_RERANKER_PROVIDER=openai-compatible`, the
fused rows (after the same workspace, bank, type and tag checks) are scored against the original
query through the operator's `/rerank` endpoint. Raw logits are sigmoid-normalized to `0`–`1`;
that value is both `scores.reranker` and the scored row's `scores.final`. The candidate cap is
bounded, overflow stays in RRF order (and is left out under any score floor, since its `final` is still an RRF score, #1166), and query/document payload sizes and provider latency are
capped. `min_scores.reranker` and `min_scores.final` are inclusive and run before token cutting.
A provider failure falls back to RRF; an explicit reranker floor instead returns no unverifiable
rows. With no provider, response shapes and RRF behavior are unchanged and a reranker floor is a
400. Results are cut to `max_tokens` by an estimate (~4 characters a token), best first.
`rerank.prune` remains a separate decision-model pre-filter, asked only when one is routed.

Reflect starts with one mandatory recall, then the `reflector` agent (purpose `chat`) runs in the
bounded tool harness with only this bank's `recall` tool. It can gather more evidence in up to ten
additional recalls before the final, toolless answer. Repeated memories are dropped, labels stay
stable across rounds (`[M1]`, `[M2]`, …), `based_on.memories` lists exactly what the model was
shown, and `trace` is present when it recalled again. `usage` aggregates every model round. The
bank's mission and disposition are trusted system lines; memories from every round reach the model
only inside `wrapUntrusted`. With no model configured reflect answers 409 and bills nothing.

**Scoped directives** (#1159) are named, prioritized sets of hard rules managed through
`/directives` with the official client. Untagged directives are global; tagged ones match the reflect
scope by tags exactly as the reference server's `list_directives` filters them (#1166): the request's tags filter the directive's as recall filters a memory's — `all` needs the directive to carry every requested tag, `any` one of them, `exact` the same set — and with no request tags only untagged directives apply, at most 24,000 characters of name plus content per reflect, highest priority first, and `apply_all_directives: true` selects every active directive in
the already ACL-resolved bank. Inactive directives never apply. The selected content is a trusted system
instruction, separate from and taking precedence over untrusted memory text, but is never evidence:
an empty bank still has no factual answer merely because a directive exists. `include.facts` returns
exactly the applied `{id, name, content}` rows in `based_on.directives`. Directives do not affect retain,
consolidation or ordinary assistant/agent turns.

## Observations

A bank's facts are folded, in the background, into **observations**: durable statements with verbatim
evidence quotes (`memory_observation_evidence`). An observation is a `memory_units` row of type
`observation`, with its own vector, so recall ranks it like any memory. Its proof count is derived from
its evidence rows.

**Observation scopes** (#1157) decide which facts may consolidate together. Retain's per-item
`observation_scopes` accepts:

- `combined` (the default): one scope containing all of the memory's tags;
- `shared`: the global, untagged scope, while source facts keep volatile tags such as session ids;
- `per_tag`: one independent scope per tag;
- `all_combinations`: every non-empty subset;
- explicit tag lists, with `*` globs matched against the memory's own tags. A custom scope that matches
  nothing is skipped. Resolution is canonical, deduplicated and capped at 100 scopes per memory.

`memory_observation_scopes` holds each canonical exact tag set and
`memory_observation_scope_members` holds one fact's independent `consolidated_at` / `claimed_at` in each
scope. Extraction still runs once: every extracted fact joins all of its scopes without another model
call. An observation names its scope through `observation_scope_id`; candidate reads and evidence writes
are restricted to it. The migration backfills legacy exact-tag memberships and observation associations,
preserving evidence, history and pending/claim state. `memory_units.consolidated_at` remains an aggregate
of all memberships for rollback compatibility.

`GET …/observations/scopes` lists scopes that have observations, most populous first, with exact tags,
counts and pagination. `POST …/consolidate` accepts optional `observation_scopes`: a source fact is
selected when its full tags contain every tag in at least one requested scope. A queued targeted pass
deduplicates only against the same selection.

`PATCH …/documents/{document_id}` with `observation_scopes` moves existing facts without re-extraction.
A change that resolves to the same memberships is a no-op. Otherwise, observations supported by the moved
facts are deleted, their surviving co-sources are reset in those scopes, and the changed memberships are
rebuilt as pending. Re-retaining or deleting a fact uses the same invalidation: an observation it
supported is removed and its other sources are queued again, rather than retaining a partially rebuilt
claim. The next worker pass restores both streams independently.

Bank config adds `observations_mission`, `max_observations_per_scope`,
`consolidation_source_facts_max_tokens`, `consolidation_source_facts_max_tokens_per_observation` and
`consolidation_strategies`. A strategy has alternative `scopes` rules (`tags` globs plus `all` or `exact`)
and any of those four overrides. The first matching non-empty strategy wins **whole**; unset fields inherit
bank defaults, never a later strategy. No rule claims the untagged global scope. Source-fact budgets use
the same ~4-characters-per-token estimate as recall; the observation cap limits new observations in the
scope while still allowing refinements.

- **Who and when.** The routed `consolidator` agent (purpose `extraction`, never inline/env) makes one JSON
  call per scope batch of at most ten facts. The worker sweeps each bank once a minute and an on-demand
  operation runs up to ten calls. Consolidation requires `enable_observations`, budget room and room under
  `MEMORY_CONSOLIDATION_DAILY_CALLS`, checked before the paid call. The daily counter uses one guarded
  `UPDATE`; a stop reports `disabled`, `no-model`, `cap`, `budget` or `failed`.
- **Claimed once per scope.** One guarded `UPDATE` claims membership rows with `FOR UPDATE SKIP LOCKED`.
  A claim older than ten minutes is recoverable; stopped/failed batches release it. A scope update that
  lands while the model is running removes the membership, so its answer cannot write into the old scope.
- **Candidates and evidence.** The nearest five same-scope observations per fact (twenty overall) are
  offered. The optional decision model only screens pairs. `readConsolidation` drops unverifiable quotes,
  unknown labels and evidence-less entries. Refinements keep old wording in `memory_observation_history`
  and add evidence under the bank lock.
- **Language and trust.** Facts and observations reach the model inside `wrapUntrusted`; bank and strategy
  missions are trusted configuration. Observation text stays in the source facts' language (`source`
  locale), while reflect answers in the caller's locale.

Recall returns observations when `types` includes `observation` (no `types` = all), each with
`source_fact_ids`. `prefer_observations` drops covered raw facts and backfills the freed room;
`include.source_facts` applies its token budgets and reports truncation. List/get expose `proof_count` and
`source_memory_ids`; stats count distinct facts with any pending membership. `/version` reports
`observations` and `bank_config_api` true.

## The knowledge graph wire

`/mcp/{bank_id}/graph` (#1008) serves the nine tools of `@modelcontextprotocol/server-memory` 2.1.1 —
`create_entities`, `create_relations`, `add_observations`, `delete_entities`, `delete_observations`,
`delete_relations`, `read_graph`, `search_nodes`, `open_nodes` — with the reference's names, titles,
descriptions, input and output schemas, annotations and answer strings (`memory-graph-mcp.ts`; the
pure rules and strings in `memory-graph.ts`, the rows in `MemoryGraphService`). The differential test
compares `tools/list` and every step's `isError`, `content` and `structuredContent` with no
re-sorting, because the reference fixes every order.

- **Storage.** An entity is a `memory_entities` row (exact name, unique per bank; type; the folded
  `normalizeEntityKey(name)` as the link to recall's entity leg) and a relation a `memory_relations`
  row (from, to, type, unique per triple). Both carry a SERIAL `position`, so reads return stored order.
  They are rows of the bank, never a vertex or an edge of the workspace relation graph.
- **An observation is a fact** — a `memory_units` row with `document_id = graph:{entityId}:{seq}`
  (`memory_entities.observation_seq` hands out the numbers), context `Name (type)`, written verbatim
  and masked through the intake. `recall` finds it and consolidation reads it. (An MCP "observation" is
  one fact string; this platform's observation is a consolidated statement — they are different things.)
- **Deletes** go through `MemoryUnitsService.deleteWhere`, the one delete path: under the bank lock,
  the entity rows in the same transaction (`MemoryGraphService.removeEntities`), bare observations
  swept, vectors dropped after commit. Relations cascade with either entity.
- **Roles on execution.** A viewer reads; an editor or a `capture` key creates entities and relations
  and adds observations; only an editor deletes. A read-only key is offered only `read_graph`,
  `search_nodes` and `open_nodes`. A bank that does not exist reads as an empty graph, and only a write
  that stores something creates it. Reads spend the recall rate, writes the retain rate.

**Differences from the reference:**

1. `read_graph` and `search_nodes` stop at `MEMORY_GRAPH_READ_MAX_ENTITIES` entities and say so in a
   second text block. The JSON text and `structuredContent` keep their shape.
2. Names, entity types and relation types are capped at 500 characters: each is a unique-index key.
3. One `create_entities` or `add_observations` call is held to `MEMORY_RETAIN_MAX_ITEMS` observations in
   total, and each observation to `MEMORY_RETAIN_MAX_CHARS`.
4. Observation text is masked on write, and what comes back is the masked text. Deleting by the
   original secret's text matches nothing; two observations that mask to the same text are duplicates.
5. The reference serialises every mutation; this server does not. Two concurrent `add_observations`
   calls with the same text can both add it. Entity names and relation triples are protected by unique
   indexes.
6. The server is named `knowledge-memory` (the reference: `memory-server`) and carries short
   instructions saying read results are data. There is no `memory://knowledge-graph` resource.

## The memory files wire

`POST /v1/default/banks/{bank_id}/memory-tool` (#1009) takes the raw `tool_use.input` of Anthropic's
memory tool and returns `{content, is_error}`; `/mcp/{bank_id}/files` serves the same six commands as
one tool named `memory`. Both call `MemoryFilesService.execute`, the one door, so the two wires return
the same strings: the SDK's own (`memory-files.ts` holds them, with the path rules, the two-level
listing, six-wide line numbers and the 16,000-character view cut). The route sits in
`MemoryUnitsController`, so it stays out of the generated client.

- **Storage.** A file is a `memory_files` row: bank, canonical path (unique per bank), content,
  timestamps. Directories are implied by paths.
- **Recall.** Each write replaces the file's chunks — whole lines up to 2,000 characters, never more
  than `MEMORY_RETAIN_MAX_ITEMS` — as units with `document_id = file:<path>`, the path as context,
  verbatim and **born consolidated**, so consolidation never reads them. A file emptied of text keeps
  no chunk. A delete takes the chunks with the rows (`deleteWhere`); a rename moves rows and chunks in
  one transaction. A Hindsight clear keeps them (#1018), because they mirror files it does not touch.
- **The index stays level with the text** (#1018). `memory_files.indexed_at` is the `updated_at` of
  the content the chunks hold, and a file is stale when the two differ. `MemoryFilesService.reindex`
  runs after each write: it reads the file and embeds it. Then, under the bank lock and in the
  transaction that writes the chunks, it writes only if the row still holds that text at that path
  (`RetainInput.guard`), marking it indexed in the same step. Otherwise it reads again (three
  attempts). A write, rename or delete that commits meanwhile is therefore never overwritten with
  older text, and a deleted path gets no chunk back. `MemoryFilesIndexSweeper` (API-only, 60 s tick)
  rewrites what is left stale after a 30 s grace: an index that failed (no embedding provider, store
  not ready), a writer that ran out of attempts, a rename (whose moved vectors still carry the old
  path), a row never indexed. Three failures end a tick.
- **Locks.** `memory-files:{bank}` serialises writes and is taken before `memory-bank:{bank}`
  wherever both are held. A path that takes the bank lock takes it before it touches a file row,
  because an index holds the bank lock while it marks one. Prefix matches use `starts_with()`, never `LIKE`: paths hold `_`.
- **Roles on execution**, before anything is read: `view` needs a viewer, `create` an editor or a
  `capture` key, every other command an editor. A `create` over a file that exists replaces it, so
  it asks for an editor again without the lift (#1108): a `capture` key adds files, never rewrites one. Memory off, a missing role and a spent rate are HTTP
  errors (404/403/429); a refused path or content is an `is_error: true` result. A `view` spends the
  recall rate, a write the retain rate.
- **Masked on write**, held to `MEMORY_RETAIN_MAX_CHARS` (checked again after an edit). A bank is
  created by its first `create`; every other command on a missing bank reads an empty `/memories`,
  whose root listing is not an error.

**Differences from `BetaLocalFilesystemMemoryTool`:**

1. `create` on an existing file overwrites it, as the documentation allows and Claude's tool
   description ("creates or overwrites") says. The SDK refuses.
2. Any `..` segment is refused — including one that would resolve inside `/memories`
   (`/memories/a/../b`), a URL-encoded one (decoded repeatedly, so `%252e%252e` counts) and one using
   `\` as the separator. `/memoriesX/…` is outside `/memories`; the SDK maps it inside. Control
   characters and canonical paths over 1,024 characters are refused.
3. Directories are implied: an emptied directory is gone, and every directory lists as `4.0K`. A file
   cannot sit under a file (`Cannot write X: Y is a file`).
4. A file view stops at a whole line past 16,000 characters and appends
   `[Truncated: … Use view_range to read from line N.]`. Claude's tool description promises the cut; the
   SDK has none.
5. `str_replace` also matches an `old_str` spanning lines, which the SDK's per-line match never finds.
   Without a newline the two agree, two hits on one line included. An omitted `new_str` deletes
   `old_str`, as the documentation says; the SDK writes "undefined".
6. `.png`, `.jpg` and `.jpeg` are refused on view, on create and as a file's rename target:
   `X is an image file. This memory store holds text files only`.
7. Over MCP `command` is an enum, so an unknown command is an MCP input-validation error rather than
   `Error: <x> not implemented`. REST gives the SDK's string.
8. Own messages where the SDK would leak a raw errno: moving a directory into itself, a size over the
   cap, a field of the wrong type.

A chunk is never deleted on its own (#1018): the web route refuses it, the Memories tab offers "open
the file" instead of delete, and the Hindsight wire has no single-memory delete. Known gap: a file's
recall lags its text by up to a sweep (about 90 s) after a failed index or a rename.

## Mental models

`POST /v1/default/banks/:bank/mental-models` creates a named, bank-local saved reflect response and returns
`mental_model_id` + an operation id. `create_mental_model` and `refresh_mental_model` operations run on the memory
worker. The rest of the Hindsight surface is `GET` list/get (metadata, content or full detail), `PATCH`, `DELETE`,
`POST …/:id/clear`, `POST …/:id/refresh` (optional `{ "mode": "full" }`) and `GET …/:id/history`. Viewers read,
editors mutate; every route resolves through `MemoryAccessService`, so personal and project-bank rules are unchanged.
A model never creates a Knowledge document, revision or merge request.

A refresh resolves the model's tags (tagged models default to `all_strict`), fact types and a database-time snapshot,
then reflects over only that window. `last_memory_seen_at` is the newest in-scope memory actually read;
`last_refreshed_at` records a completed run. The two make `is_stale` scope-aware: unrelated writes do not refresh a
model, and untagged writes do not stale a tagged model under the widening `any`/`all` modes. An empty retrieval window
completes without a model call and leaves content alone. A failed retrieval, generation, structured-output extraction
or delta application preserves content, evidence and watermarks, appends a failure history entry and pauses automatic
triggers until an explicit refresh succeeds. `paused_mental_models` on bank stats counts these.

`trigger.refresh_after_consolidation`, `refresh_cron` and `full_refresh_cron` are due checks on the existing fixed
operation tick, never a second timer. The first two are mutually exclusive; setting one through a trigger patch clears
the other. Scheduled refreshes require scoped staleness, and a scheduled full refresh of a delta model requires a later
delta. `min_refresh_interval_seconds` (or `MEMORY_MENTAL_MODEL_MIN_REFRESH_INTERVAL_SECONDS`) parks an automatic
operation until the floor expires; further triggers coalesce into it and an explicit refresh releases it. One model has
at most one queued refresh and never two running writes. A full request joining a queued delta upgrades it to full.

Full mode rebuilds from scratch. Delta mode sends operations against stable section/block ids in `structured_doc`;
unknown ids are skipped, an unreadable or wholly unapplied edit fails, and untouched blocks render byte-identically.
A populated document is never replaced by an empty delta. `based_on.memories` accumulates evidence across delta runs.
`trigger.response_schema` additionally stores validated `structured_output`; delta extraction reads the merged document.
`keep_trace` retains the reflect trace. Reflection searches matching models before observations/raw facts, offers
`search_mental_models` and `read_mental_models` tools, honours `exclude_mental_models` / ids, and reports exactly the
models shown in `based_on.mental_models`. Compound `tag_groups` are refused at model configuration rather than ignored.

## The web section

**Settings → Memory banks** (`apps/web/src/modules/memory/`), on this platform's own routes:

| Route | Role | |
| --- | --- | --- |
| `GET /v1/memory/banks?workspaceId=` | viewer | the banks the caller may read, with fact and observation counts, last write, `apiUrl` (`API_PUBLIC_URL`) and whether consolidation can run |
| `GET /v1/memory/banks/:id/memories` | viewer | a bank's memories, newest first; `type`, `q`, `limit` (≤ 200), `offset` |
| `PATCH /v1/memory/banks/:id` | editor | bind to a project or the whole workspace; needs `requireProjectManage` on the project it leaves and the one it joins |
| `DELETE /v1/memory/banks/:id?confirm=<bank id>` | editor | the bank and everything in it; the typed id is checked again here |
| `DELETE /v1/memory/banks/:id/memories/:memoryId` | editor | one memory, and any observation it leaves bare. A chunk of a memory tool file is refused, 409 with `fileId` and `path` (#1018): the file deletes instead. A chunk whose file is gone deletes |
| `POST /v1/memory/banks/:id/memories/:memoryId/promote` | editor | see below |
| `GET /v1/memory/banks/:id/entities` | viewer | the graph's entities in creation order, each with its observations (id + text), and every relation touching one; `q` (name, type or observation text), `limit` (≤ 200), `offset` |
| `DELETE /v1/memory/banks/:id/entities/:entityId` | editor | one entity, its observations and every relation touching it (`MemoryGraphService.removeEntities`) |
| `DELETE /v1/memory/banks/:id/relations/:relationId` | editor | one relation; both entities stay. An observation deletes through the memories route: it is a fact |
| `GET /v1/memory/banks/:id/files` | viewer | the memory tool's files by path, with size in bytes, without their text; `q` (path), `limit`, `offset` |
| `GET /v1/memory/banks/:id/files/:fileId` | viewer | one file's text as stored (masked) |
| `DELETE /v1/memory/banks/:id/files/:fileId` | editor | one file and its recall chunks, under the files lock (`MemoryFilesService.removeFile`) |

`:id` is the bank's row id, resolved to its workspace in PG first (`@Access` source `memory-bank`);
a bank bound to a project the caller cannot see is a 404 from `MemoryWebService`. All of them carry
`@Feature('memory')`, so they 404 with the section off or `MEMORY_ENABLED` off, and they are in the
OpenAPI document and the generated client — unlike the Hindsight routes, which stay out of both.

The section hides its nav row while the server has memory off and, reached directly, says so instead
of showing a switch. It carries no `meta.feature`: an admin who switched the section off comes back
here to switch it on (everyone else is told it is off). A bank's page does carry it.

The section shows how to connect, for every wire: the Hindsight base URL, the three MCP endpoints, the
memory tool endpoint with a handler to paste (TypeScript and Python, `model/connection.ts`) and the
`mcp-remote` config for stdio-only clients; then the banks, with delete (the bank id typed). A bank's
page has three tabs (`?tab=entities|files` opens one; an opening instruction, not two-way state):

- **Memories** — facts and observations, with delete, promote and the project binding for editors.
  A chunk of a memory tool file names its file (`file` on each item) and opens it on the Files tab
  instead of offering delete.
- **Entities** — each entity with its type, its observations and its relations; delete of an entity
  (confirmed), an observation or a relation for editors.
- **Files** — by path, with size and last write; a file opens in place to its text. Delete (confirmed)
  for editors.

Everything a bank holds is agent-written from sources nobody reviewed: memories, observations, entity
names and file contents are shown as plain text, never rendered markdown. Editing a file or an entity
in the UI is not built; the wires are the only writers.

## The native API (#1763)

`/v1/memory/banks/:id/…` is the one memory API: everything a bank keeps is reachable
there, documented in `apps/api/openapi.json` and typed in
`packages/api-client/src/schema.d.ts` and `packages/contracts/src/memory/index.ts`.
Bodies and answers are this platform's (camelCase, `ApiErrorPayload` errors — never
`{"detail": …}`); every write is audited (`@MemoryAudit`), and every route carries
`@Access` and `@Feature('memory')`, so `:id` resolves the bank's workspace first and a
bank bound to a project the caller cannot see is a 404. Each route delegates to the
service the Hindsight wire also calls, and the native shapes live in
`memory-api.dto.ts` / `memory-api.map.ts`.

| Group | Routes (`/v1/memory`) | Role |
| --- | --- | --- |
| Banks | `POST banks`, `GET banks/:id`, `PATCH banks/:id` (bind + profile), `DELETE banks/:id?confirm=` | editor for writes |
| Profile & settings | `GET`/`PUT banks/:id/profile` (mission, disposition), `GET`/`PATCH`/`DELETE banks/:id/settings` (observations on/off, missions, caps, tag-scoped consolidation strategies, disposition) | viewer / editor |
| Retain, recall, reflect, consolidation | `POST banks/:id/retain`, `…/recall`, `…/reflect`, `…/consolidate` | retain: editor or capture key; recall/reflect: viewer |
| Memories & observations | `GET banks/:id/memories`, `GET`/`DELETE banks/:id/memories/:memoryId`, `GET …/history`, `DELETE …/observations`, `GET`/`DELETE banks/:id/observations`, `GET banks/:id/observations/scopes` | viewer / editor |
| Mental models | `GET`/`POST banks/:id/mental-models`, `GET`/`PATCH`/`DELETE …/:mentalModelId`, `POST …/refresh`, `POST …/clear`, `GET …/history` | viewer / editor |
| Directives | `GET`/`POST banks/:id/directives`, `GET`/`PATCH`/`DELETE …/:directiveId`, `POST …/activate`, `POST …/deactivate` | viewer / editor |
| Operations & stats | `GET banks/:id/operations`, `GET`/`DELETE banks/:id/operations/:operationId`, `GET banks/:id/stats` | viewer / editor |

Not in the native API, by milestone decision (#1762): aliases, bank templates,
export/import/transfer/clone, `documents`/`chunks`, `tags`, and recall's
`include.entities`/`include.chunks`. The Hindsight-shaped routes stay until #1766
deletes them; the MCP toolset below is #1764, and #1765 rewrites the web pages on
these routes.

## The memory toolset (#1764)

The platform's one MCP server (`POST /v1/mcp` and the stdio server) carries the
`memory` toolset, so giving an agent memory no longer needs a second MCP server. It
is filed in `MCP_TOOLSETS` (`packages/contracts/src/identity/index.ts`) with
`feature: 'memory'`, and the tools live in `apps/api/src/mcp/tools/memory.ts`.

| Tool | Service the route uses | Who may call it |
| --- | --- | --- |
| `knowledge_retain_memory` | `MemoryIntakeService.retain` | editor, or a `capture` key (`CAPTURE_TOOLS`) |
| `knowledge_recall_memory` | `MemoryRecallService.recall` + `MemoryRateService` | viewer |
| `knowledge_reflect_memory` | `MemoryReflectService.reflect` + `MemoryRateService` | viewer |
| `knowledge_list_memories` | `MemoryWebService.memories` | viewer |
| `knowledge_forget_memory` | `MemoryWebService.deleteUnit` | editor (`WRITE_TOOLS`) |

Arguments and answers are the native camelCase shapes of the `/v1/memory` routes.
Every tool takes `bankId` (the bank's id in the workspace, `"default"` when left
out) and, only under `AUTH_MODE=none`, `workspaceId`; a first retain creates the
bank, and every other tool answers a 404 for a bank that does not exist. Each
handler opens with `guard.memory(…)`, which is `MemoryAccessService.caller` —
`MEMORY_ENABLED`, the key's pinned workspace, the role and its scope, and the
workspace's `memory` section — and `MemoryAccessService.bank` then resolves the bank
row, so offering is never the check. The toolset's `feature: 'memory'` is what
switches it off wherever `MEMORY_ENABLED` is off or a workspace disabled the
section: gone from the tool list, the instructions, the skill and
`knowledge_whoami`'s `toolsets`. Recall, reflect and list wrap the bank's text as
untrusted (`memories`), since a memory is what somebody wrote; retain and forget
answer plain ids and status. The services behind them live in `MemoryCoreModule`
(shared with the worker) and `MemoryWebCoreModule` (API and MCP only, because
`promote` reaches captures).

## Promote to a page

`POST …/memories/:memoryId/promote` (`{ projectId, title, kind }`, kind `gotcha` | `convention` |
`howto`) hands the memory to `CaptureService.capture` as a note whose body is the memory's text and
whose `appliesTo` is its entity keys. It is an ordinary capture from there: the capture switch, the
project and secret checks, the rate limits and the dedupe all apply, and it arrives as a merge request
with `provenance: 'captured'`. The origin is server-set, never a request field:
`{ platform: 'memory', chatTitle: <bank>, from, to }` (`MEMORY_ORIGIN_PLATFORM`), so the merge
request and the Captures inbox name the bank. The memory stays in the bank. API-only: the worker never
reaches `apps/api/src/captures/`.

## Generated pages stay outside authoritative knowledge (#1162)

A memory bank is the agent's own notebook; a Knowledge page is what the team stands behind. The two
never meet by side effect.

- **No memory path writes a page.** Retain, consolidation, reflect, mental-model refresh, transfers
  and the runtime's per-turn retention write `memory_*` rows and vectors only — never a `Document`, a
  revision or a merge request. Promote (above) is the one road out: a person's act on the bank page,
  through capture, landing as a merge request someone reviews. `test/memory-boundary.spec.ts` pins
  it by source (a memory file that writes a page, imports the documents or merge-request modules, or
  reaches capture anywhere but the bank page's service fails), and the last case of
  `hindsight-compat.e2e-spec.ts` pins it live: every page the whole suite left behind is a promotion
  waiting on its merge request.
- **Hindsight's generated pages are not built.** Its `…/knowledge-base/*` and `…/pages/*` routes are
  living markdown documents backed by mental models; here they answer 404 (the matrix below) rather
  than being aliased to Knowledge documents, which would let memory output skip merge review.
- **If page-wire compatibility is ever proposed**, it is a separate design and a separate product
  decision, and it must hold all of this: the pages are a bank-local tree of artifacts built from that
  bank's observations and mental models only (never from sibling generated pages); they are never
  `Document` rows, never in page search, `llms.txt` or the relation graph, and follow the bank's own
  access rule (owner-only or project), not page permissions; and export to Knowledge is an explicit
  person's act through capture → merge request, never a background write.

## Environment

| Variable | Default | |
| --- | --- | --- |
| `MEMORY_ENABLED` | `false` | the ceiling over the workspace `memory` section |
| `MEMORY_RETAIN_MAX_ITEMS` | `100` | items one retain request may carry |
| `MEMORY_RETAIN_MAX_CHARS` | `50000` | characters one item may hold |
| `MEMORY_RETAIN_RATE_PER_MIN` | `120` | retain requests a key may send a minute |
| `MEMORY_RECALL_RATE_PER_MIN` | `300` | recall requests a key may send a minute |
| `MEMORY_RERANKER_PROVIDER` | `none` | `openai-compatible` enables cross-encoder recall; `none` preserves RRF-only behavior |
| `MEMORY_RERANKER_BASE_URL` | empty | operator endpoint, including `/v1`; required when enabled |
| `MEMORY_RERANKER_MODEL` | empty | cross-encoder model name; required when enabled |
| `MEMORY_RERANKER_API_KEY` | empty | optional bearer credential |
| `MEMORY_RERANKER_TIMEOUT_MS` | `5000` | provider latency ceiling |
| `MEMORY_RERANKER_CANDIDATE_CAP` | `50` | fused candidates sent for scoring, maximum `100` |
| `MEMORY_REFLECT_RATE_PER_MIN` | `30` | reflect requests a key may send a minute; refused when the limiter is unreachable |
| `MEMORY_OPERATION_TIMEOUT_MS` | `600000` | how long a claimed operation may go without a heartbeat (every third of this) before it counts as lost |
| `MEMORY_OPERATION_RETENTION_DAYS` | `7` | how long a finished operation's row is kept |
| `MEMORY_MENTAL_MODEL_MIN_REFRESH_INTERVAL_SECONDS` | `300` | default floor between automatic refreshes of one model; a model may override it. Automatic refreshes spend the bank creator's budget (#1166) |
| `MEMORY_CONSOLIDATION_DAILY_CALLS` | `20` | consolidation calls one bank may make a UTC day; `0` turns observations off for the server |
| `MEMORY_GRAPH_READ_MAX_ENTITIES` | `500` | entities one `read_graph` or `search_nodes` returns before it says it cut |

## Hindsight management compatibility matrix

This matrix is generated from the routes in `@vectorize-io/hindsight-client` **1.2.1** (`generated/sdk.gen.ts`), the pinned OpenAPI client used by `hindsight-compat.e2e-spec.ts`. **Compatible** means the official client exercises the route without request or response patches. **Non-goal** routes deliberately answer 404; they never return an empty success. The phase-6 test `keeps intentional non-goals explicit as 404s` covers every non-goal family below.

| Hindsight route | Status | Compatibility proof or decision |
| --- | --- | --- |
| `GET /health` | Compatible | phase-0 probe test |
| `GET /health/ready`, `GET /health/live`, `GET /metrics` | Non-goal | Knowledge has its own process health and metrics contracts |
| `GET /version` | Compatible | phase-0 probe and feature-flag test |
| `GET …/graph` | Non-goal | the MCP knowledge-graph wire is supported instead; no Hindsight memory-link graph exists |
| `GET …/memories/list`, `GET …/memories/{id}` | Compatible | phase-1 list/get tests |
| `POST …/memories/dry-run-extract`, `POST …/prompts/preview` | Non-goal | no dry-run extraction or prompt-preview product surface |
| `PATCH …/memories/{id}` | Non-goal | memory curation/editing is not selected; file chunks remain managed by their file |
| `GET …/memories/{id}/history` | Compatible | phase-6 observation-history test |
| `POST …/memories/recall`, `POST …/reflect` | Compatible | recall and reflect suites |
| `GET /v1/default/banks` | Compatible | phase-0 list and ACL tests |
| `GET …/stats` | Compatible | phase-1 stats test |
| `POST …/health/llm` | Non-goal | no per-bank provider configuration or connectivity probe |
| `GET …/stats/memories-timeseries` | Non-goal | usage charts per bank are not selected |
| `GET …/entities`, `GET …/entities/graph`, `GET …/entities/{id}` | Non-goal | the graph wire is MCP; no Hindsight entity-management projection |
| `POST …/entities/{id}/regenerate` | Non-goal | deprecated upstream; mental models replace entity observations |
| `GET`, `POST …/mental-models` | Compatible | phase-5 list/create tests |
| `GET`, `PATCH`, `DELETE …/mental-models/{id}` | Compatible | phase-5 lifecycle tests |
| `GET …/mental-models/{id}/history`, `POST …/refresh`, `POST …/clear` | Compatible | phase-5 refresh/history/clear tests |
| `POST …/mental-models/{id}/dry-run-refresh` | Non-goal | no refresh-preview surface |
| `GET …/knowledge-base/tree`, `GET …/pages/tree` | Non-goal | bank-local generated pages are not built; never aliased to Knowledge documents ([#1162](#generated-pages-stay-outside-authoritative-knowledge-1162)) |
| `POST …/knowledge-base/folders`, `POST …/pages/folders` | Non-goal | see the row above (#1162) |
| `POST …/knowledge-base/pages`, `POST …/pages` | Non-goal | see the row above (#1162) |
| `GET …/knowledge-base/export`, `GET …/pages/export` | Non-goal | see the row above (#1162) |
| `GET …/knowledge-base/search`, `GET …/pages/search` | Non-goal | see the row above (#1162) |
| `GET …/knowledge-base/pages/{id}`, `GET …/pages/{id}` | Non-goal | see the row above (#1162) |
| `DELETE`, `PATCH …/knowledge-base/nodes/{id}` | Non-goal | see the row above (#1162) |
| `DELETE`, `PATCH …/pages/nodes/{id}` | Non-goal | see the row above (#1162) |
| `GET`, `POST …/directives` | Compatible | phase-4 list/create tests |
| `GET`, `PATCH`, `DELETE …/directives/{id}` | Compatible | phase-4 lifecycle tests |
| `GET …/documents` | Compatible | phase-6 document list test |
| `GET …/documents/{id}/chunks` | Compatible | phase-6 chunk list test |
| `GET …/documents/{id}/history` | Non-goal | operation history does not retain a complete per-document event ledger |
| `POST …/documents/{id}/reprocess` | Non-goal | retain the same `document_id` to replace/re-extract instead |
| `DELETE`, `GET`, `PATCH …/documents/{id}` | Compatible | phase-6 document read/update/delete coverage |
| `GET …/tags` | Compatible | phase-6 memory and mental-model tag projection |
| `GET /v1/default/chunks/{id}` | Compatible | phase-6 chunk read test |
| `GET …/operations`, `GET …/operations/{id}`, `DELETE …/operations/{id}` | Compatible | phase-3 operation tests |
| `POST …/operations/{id}/retry` | Non-goal | settled operations deliberately discard retained payloads; submit a new retain instead |
| `DELETE …/operations/{id}/delete` | Compatible | phase-6 terminal-operation deletion test |
| `GET`, `PUT …/profile` | Compatible | deprecated upstream routes retained for existing clients |
| `POST …/background` | Non-goal | removed upstream; use `PATCH …/config` with `reflect_mission` |
| `GET`, `POST …/aliases` | Compatible | phase-6 alias creation/list/read test |
| `DELETE`, `PATCH …/aliases/{alias}` | Compatible | phase-6 alias delete/primary test |
| `DELETE`, `PATCH`, `PUT …/banks/{id}` (under `/v1/default`) | Compatible | phase-0 bank lifecycle tests |
| `POST …/import`, `GET …/export` | Compatible | phase-6 template dry-run/import/export test |
| `GET …/document-transfer` | Non-goal | removed synchronous export; use `POST …/document-transfer/export` |
| `POST …/document-transfer` | Compatible | phase-6 document import test |
| `POST …/document-transfer/export` | Compatible | phase-6 archive export/download test |
| `POST …/transfer/export`, `POST …/transfer/import`, `POST …/clone` | Compatible | phase-6 restore/clone tests |
| `GET …/attachments/{id}` | Non-goal | inline multimodal attachments are not stored |
| `GET /v1/default/files/download/{key}` | Compatible | the official export helper downloads through it in phase 6 |
| `GET /v1/bank-template-schema` | Compatible | phase-6 schema test |
| `DELETE …/observations`, `DELETE …/memories/{id}/observations` | Compatible | phase-6 clear/rebuild tests |
| `GET …/observations/scopes`, `POST …/consolidate` | Compatible | phase-2 scope and consolidation tests |
| `POST …/consolidation-strategies/preview`, `POST …/consolidation/recover` | Non-goal | no strategy-preview or permanent-failure recovery surface |
| `DELETE`, `GET`, `PATCH …/config` | Compatible | config tests plus reset |
| `GET`, `POST`, `PATCH`, `DELETE …/webhooks…` | Non-goal | outbound per-bank webhooks are not selected |
| `DELETE …/memories`, `POST …/memories` | Compatible | phase-1 retain/clear tests |
| `POST …/files/retain` | Compatible | phase-6 official multipart upload and worker parse test |
| `GET …/audit-logs`, `GET …/audit-logs/stats`, `GET …/audit-logs/{id}` | Compatible | phase-6 audit list/read/stats test over `audit_logs`, and a test that retain, alias, document delete, export and clone each record their row (#1168); `request`/`response` bodies are null, and `transport` is always `http` |
| `GET …/llm-requests`, `GET …/llm-requests/stats` | Non-goal | `ai_usage` has no reliable bank identity; returning it as bank traces would leak or misattribute calls |

Documents and chunks are projections of `memory_units`: document text is the masked `source_text`, and a chunk is one distinct retained source item. Updates replace or increment tags on every source fact and invalidate only memberships whose resolved scopes moved. Transfers zip a versioned `transfer.json` carrying source facts, entity names and optional bank configuration; imports re-embed through the normal retain store without an extraction model. Transfers leave out `file:*` and `graph:*` documents, which belong to their own wires (`documents_skipped_reserved` in the result), and the document routes refuse those ids (400). An archive is validated whole before anything is written, and a failed restore or clone removes the bank it created. A restore or clone target's row id is its operation's id, so a re-run after a lost worker replaces the target its own earlier run half-built, and an export upserts its one archive row and object; under `on_conflict: new-id` the new id is derived from the operation, so a re-run rewrites it instead of adding one (#1165). A merge import re-run after a lost worker re-imports the documents the lost run finished: harmless under `skip` and `replace`, a second copy under `new-id`. Only a mental model's definition is imported (empty content until a refresh; archive-supplied content and evidence are ignored), into the target bank only. A null item timestamp imports as timeless. Derived observations are rebuilt, so `include_observations=true` is a 400 rather than a false claim. Audit and LLM history are likewise not transferable. Archives are zips in the bucket under `workspaces/{ws}/memory-banks/{bank}/operations/{op}/`, with a bank-owned row holding the key, and disappear with their operation, bank or workspace.

A multipart upload is checked for the editor role before any byte is read, must send `Content-Length` and is at most 65 MiB in all (413 otherwise). Parsed file text is masked like any retain, and a file longer than `MEMORY_RETAIN_MAX_CHARS` is split on paragraph boundaries into several items under one `document_id`. Upload bytes go to the bucket (`…/operations/{op}/input`) before the operation row is written, and the row carries only the key (#1165); the object is purged, every version, when the operation settles or is cancelled, and with the operation's purge, the bank and the workspace. File retain uses the existing parser registry (plain text/Markdown, PDF, DOCX, PPTX, HTML, tabular formats and configured OCR), always asynchronously. The multipart ceiling is 100 files of at most 16 MiB each; transfer archives are at most 64 MiB compressed or inflated. Personal-bank ownership and project visibility apply to source, target and download alike; restore and clone inherit the source bank's owner/project binding rather than trusting archive metadata.

## Hardening after review (#1155)

- **Mental models.** Ids are unique per bank (`(bank_id, id)`), so two banks can each hold `user-profile`. Changing a model's tags, `trigger.tags_match` or `trigger.fact_types` marks it stale and makes the next refresh full. A full refresh that finds nothing left in scope empties the model (history keeps the old content); `based_on.memories` lists only memories that still exist, newest 200. A cron trigger is due once the schedule has fired since the last refresh, not only on the exact minute. Deleting a model cancels its queued and running refreshes, and a running one never writes into a model deleted or re-created meanwhile. Every refresh is billed as `memory-mental-model`; an automatic one (cron or after consolidation) spends the bank creator's budget. Any memory deleted from the bank after a model's last refresh marks it stale (`memory_banks.memories_deleted_at`, stamped by `MemoryUnitsService.deleteWhere`, #1166), whatever its scope.
- **Observation scopes.** Glob patterns match in linear time (`*` = any run of characters, case-sensitive, anchored); `exact` pairs each pattern with its own tag. `consolidation_strategies` is capped at 20 strategies × 20 scopes × 20 tags, each pattern at most 100 characters. An untagged memory retained with `per_tag` or `all_combinations` joins the untagged scope. Consolidation writes only while it still holds its claim on every fact of the batch; a batch retaken, reset or moved mid-flight writes nothing and is read again. The worker files rows written by a pre-scope image (rolling deploy, rollback) into their exact-tag scope on its first tick and hourly.
- **Reranker.** `MEMORY_RERANKER_SCORE` (`logit` default | `normalized`) says whether the endpoint returns raw logits or 0–1 scores (Cohere, Jina, LiteLLM, Infinity), so `min_scores.reranker` keeps its meaning. After a failure recall skips the reranker for 30 s and uses RRF.
- **Operations.** Deleting an unknown operation is 404; a non-terminal one is 409. An archive download is confined to the caller's workspace.

## Not built

Hindsight's generated knowledge-base pages (#1162), webhooks, raw LLM-request logs, `tag_groups`, memory text curation and the other non-goals named in the matrix; consolidating across banks; editing a file or an entity in the UI; a graph view of memory entities; usage charts per bank. For the other wires: a stdio entrypoint or a published package; importing an existing `memory.jsonl` or a local `/memories` folder; the reference server's subscribable `memory://knowledge-graph` resource; Managed Agents memory stores, mem0, Zep, Letta; file conventions such as Cline's `memory-bank/` or `CLAUDE.md`.
