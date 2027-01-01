# 80 — Memory banks: a memory an agent keeps for itself

> Milestone [#986](https://github.com/hrustalq/knowledge/issues/986): phases 0–5
> ([#987](https://github.com/hrustalq/knowledge/issues/987)–[#992](https://github.com/hrustalq/knowledge/issues/992)),
> observations ([#993](https://github.com/hrustalq/knowledge/issues/993)) and the web section, promote and this
> page ([#994](https://github.com/hrustalq/knowledge/issues/994)). Milestone
> [#1006](https://github.com/hrustalq/knowledge/issues/1006) added profile routing
> ([#1007](https://github.com/hrustalq/knowledge/issues/1007)). The native memory API
> ([#1763](https://github.com/hrustalq/knowledge/issues/1763)), the platform MCP server's `memory` toolset
> ([#1764](https://github.com/hrustalq/knowledge/issues/1764)) and the web pages read from them
> ([#1765](https://github.com/hrustalq/knowledge/issues/1765)) are the memory this page describes; the earlier
> wire-shaped routes, the graph and files stores and their tables were removed in
> [#1766](https://github.com/hrustalq/knowledge/issues/1766).

## What

An agent connected to the platform could read pages and propose changes to them, but had
nowhere to keep what it learns for itself between sessions. A capture opens a merge request:
right for shared knowledge, wrong for working memory, which has to be readable the moment it
is written.

The rule: **a memory is a row an agent wrote for itself: live at once, readable only through
its bank, never a page and never in page search. A bank belongs to one workspace. Anything
that should become shared knowledge leaves through the capture → merge request path.**

One surface, three doors — all of them the same bank, resolved by the same
`MemoryAccessService`:

| Door | Where | Who reads it |
| --- | --- | --- |
| Memory API | `/v1/memory/banks/:id/…` (`MemoryApiController`, `MemoryWebController`) | the web app, scripts, the generated client |
| MCP `memory` toolset | `POST /v1/mcp` and the stdio MCP server (`apps/api/src/mcp/tools/memory.ts`) | agents |
| Runtime | `MemoryRuntimeService`, on assistant turns and background runs | neither — it never leaves the run's prompt |

## Agent runtime memory

With `MEMORY_ENABLED` and the workspace `memory` section on, the assistant and background agents
use memory automatically, not only through the API. Before a turn or run, recall grounds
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
A viewer recalls but does not retain, matching the memory API; an editor's turn writes each
scope the policy enables. A chat answer visible to a whole group does not recall or retain either
scope, since its readers may include people outside the owner or project audience. The worker and
API use the same `MemoryRuntimeService`.

Where the two scopes meet a wider audience, the narrower one wins, and the rule is enforced where
the bank is read or written, never in a prompt:

- **Runtime bank ids are reserved.** No caller can create or rebind a bank named
  `agent:<key>:user:<id>` or `project:<id>` (400); only `MemoryBanksService.runtimeBank` does. The
  runtime reads its banks by direct id and uses a row only while its owner,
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

Each agent's `memoryPolicy` controls retention with `mode: all | durable | off` and optional
`personal` and `project` overrides. Missing policy is `all`, exactly the previous behavior; `off`
skips bank creation and writes without disabling recall. In `durable`, the extraction prompt tells
the memorist to keep durable facts only (`DURABLE_ONLY_RULE` in `memory-facts.ts`: preferences,
decisions, requirements, constraints, conventions, lessons), so status and chatter are dropped within
an item, not only whole items of it (#1169); an item it answers with an explicitly empty fact list
stores nothing. `all` sends the prompt unchanged. A missing extraction route, spent budget, failed call or unreadable answer still stores
the masked request/outcome verbatim, so durable filtering is not claimed when extraction could not
run. The same source id replaces earlier facts on retry, including replacing them with none.

## Background skill review (#1831)

A workspace admin can opt one agent into review with
`PATCH /v1/ai/agents/:key` and the body
`{"workspaceId":"<uuid>","memoryPolicy":{"skillLearning":"propose"}}`.
The setting is independent of recall, retention and the older dismissal learner.
A learning-only change preserves both retention scopes.

- `off` is the default, including for previously configured agents. No history is backfilled.
- `propose` permits review for a proposed change.
- `auto` allows the API to activate a new personal skill or an update to
  the same owner’s generated skill. Shared changes always require admin review.

### What gets reviewed

A review needs a successful retain. Each operation references up to eight masked
memory units. Dropping every fact in durable mode leaves no work. When an agent uses
a skill, the record identifies the skill that actually fit the prompt and its
`updatedAt` version. The record distinguishes failed steps from the overall outcome.

- A completed private assistant reply qualifies with an applied skill, at least
  two tool calls, a failed call or a correction cue such as “Correction:” or
  “Исправь” following an earlier reply. The cue links the preceding reply by ID.
  The outcome stays `unknown` even if all tools returned successfully.
  Only the owner’s bank contributes. Shared chats are excluded.
- A successful background run qualifies after its attempt wins the terminal
  status update. The run must belong to one project the whole workspace can
  read. Its `succeeded` outcome describes execution. A private, failed,
  cancelled or superseded run contributes nothing.
- External review also requires consent in the CLI profile. Set
  `knowledge config set defaults.memory auto` and
  `knowledge config set defaults.skillLearning propose` (or `auto`).
  The profile’s `agentKey` must match an enabled agent with review enabled
  in this workspace. The default key is `external`. An unregistered key
  still retains normally. Changing keys selects a different personal bank.
  The narrower of the profile and agent modes wins. For automatic hooks, only a private synchronous
  session digest with at least two message lines and at most 4,000 characters
  qualifies. The agent must allow `all` personal retention because hook
  digests do not pass through the runtime’s durable-only filter. The outcome stays `unknown`.
- Project review requires a [separate opt-in](#cross-client-skills-1836) for one
  standalone procedure. Named banks and ordinary saves cannot opt in through item metadata.

### Scheduling and revocation

The bank and source document determine one `skill_review` memory operation.
Stop, pre-compact and session-end replace its pending unit references. After
two quiet minutes the API’s next operation sweep delivers the external job.
Other jobs are enqueued immediately. Redis receives only an operation ID.
PostgreSQL keeps the claim and retry state across restarts. Terminal operations
deduplicate the source until purged (`MEMORY_OPERATION_RETENTION_DAYS`, default 7).

Set the agent’s `skillLearning` to `off` to stop new and pending reviews.
`knowledge config set defaults.skillLearning off` stops future hook offers only.
To cancel one queued operation, use
`DELETE /v1/memory/banks/:id/operations/:operationId`. The worker rechecks
the agent policy, workspace memory switch, user, credential, source, bank and
audience before using the references. Revoking the key, sharing the chat or
forgetting a referenced unit invalidates pending work. Inspect status and
verified references with `GET` on the same operation path.

### Skill draft contract (#1832)

A claimed review can spend one JSON call through the workspace’s `reflector`
route. Usage appears as `skill-review` for the originating user. The worker
checks workspace and user token budgets and shares the key’s or person’s
`MEMORY_REFLECT_RATE_PER_MIN` limit. The provider timeout applies with no SDK
retry. A recovered worker claim must pass these checks again. A timeout,
exhausted budget or unavailable limiter fails the operation with a generic
error. Retention and ordinary recall continue independently.

The reviewer has no tools. It sees only untrusted material from the queued
document in the authorized bank and at most one current skill. In durable mode
it reads up to 1,000 characters per retained fact. Otherwise it reads the first
8,000 characters of the masked source once, citing its first unit. The worker
rechecks authority and evidence before returning a candidate.

Read `resultMetadata.decision` on a completed operation. The surrounding
metadata supplies `agentKey`, `kind`, `sourceId`, `unitIds`, `signals`,
`outcome`, `mode` and the server-selected `audience` (owner or project).

| `action` | Meaning and fields |
| --- | --- |
| `none` | No draft. This includes facts, preferences, insufficient evidence, a disabled provider, malformed replies, unsafe text and duplicates. |
| `create` | A new `name`, `applicability`, two to eight distinct `steps`, `pitfalls` and `verification`. Each step and the check must occur in the cited material. |
| `patch` | One `targetId`, the current skill’s `updatedAt` as `baseRevision`, one uniquely matching instruction line in `before` and its evidence-backed replacement in `after`. |

Both draft actions include a `rationale`, distinct `evidenceIds` drawn from
the supplied units and a server-generated `fingerprint`. A named or quoted
applied skill takes priority. Otherwise the worker looks for a uniquely named
enabled manual or generated skill in scope. Only a personal review can
consider that owner’s personal skills.
It declines ambiguous matches and excludes styleguides and repository imports.
Within a workspace and audience, the same normalized step sequence or target
and edit can yield only one draft while the operation is retained. Deleting
the operation or letting it expire removes that record.

### Review and history (#1833)

The worker stages one proposal with the completed operation, in the same
transaction. It cannot publish. The API checks eligible automatic proposals
once per minute. A draft created under `propose` stays manual even if the
agent later switches to `auto`. An edit also cancels automatic publication.

**Audience** comes from the source bank and the server-selected target.
A private session can never change a shared skill. If it corrects a shared
instruction, the owner can explicitly accept the correction as a separate
personal skill. Only the replacement text goes into that skill. The shared
target remains a reference. A successful shared run can propose a new
project skill or a patch to an existing project or workspace skill.
Only a workspace admin can decide shared changes. Neither repository imports
nor styleguides are eligible targets.

#### Review in the web app (#1834)

Open **Settings → AI → Skills**. Under **Skill learning**, workspace admins
select an agent and save only its learning mode. The agent must be enabled
and memory must be available for that audience. For an external session,
select the agent whose key matches the CLI profile and opt in there too.

**Proposals** groups pending changes above recent decisions. Opening a
proposal reads the list again for the current policy and permissions. Each
cited memory is read through its own access check. The review shows the
audience, agent, reason, and new text or proposed line replacement. **Edit**
and **Save** leave a pending draft. **Approve** or **Reject** acts on the
displayed edit. A conflict refreshes the proposal. Reject an outdated patch
and wait for a new one against the current skill.

**Instructions** labels learned skills separately from repository updates.
Open **History** on a learned or manually authored skill to inspect accepted
changes, including automatic updates. The owner or a shared skill's admin
can expand an earlier version and choose **Restore this version**. A stale
restore refreshes history for another review. The browser cases live in
`apps/web/e2e/skill-review.spec.ts`.

#### Review API under `/v1/ai`

| Request | Behaviour |
| --- | --- |
| `GET /skill-proposals?workspaceId=…` | Lists visible proposals, their source operation, cited unit IDs, rationale, proposed instructions, any original line and base, decision, and permission flags. An owner ID means personal, a project ID means project, and both null mean workspace. |
| `PATCH /skill-proposals/:id` | Send `edit` and `instructions` to replace the draft text. For a patch this is the replacement for `before`. The response increments `edit`. |
| `POST /skill-proposals/:id/decision` | Send the displayed `edit` and `decision` of `approve` or `reject`. Only one decision can win. |
| `GET /skills/:id/history` | Returns `currentRevision`, `canRollback` and immutable instruction snapshots, newest first. |
| `POST /skills/:id/rollback` | Send a prior `revisionId` and the displayed `currentRevision` as `baseRevision`. Appends a revision restoring that text, preserving the skill’s name, triggers, audience and enabled state. |

The API checks the original user, credential, policy, source, bank and
evidence again at activation. A changed target, missing evidence, disabled
learning or a competing decision returns HTTP 409. Refresh before deciding.
Reject a stale patch and obtain a fresh proposal against the new base.
A failed automatic check leaves the proposal for review. The first accepted
patch also snapshots any unversioned manual base. Review and rollback write
an audit decision without instructions or evidence. Personal audit events
omit the target ID.

#### Applying skills (#1835)

The assistant and background workers read active instructions from PostgreSQL
when they build guidance. Approval, disablement and rollback take effect on
the next eligible turn or run. Each stage of a run gets the same guidance.
Outcome review records the skill IDs, project IDs and revision timestamps
from those rows, without copying instructions into the trace.

The assistant gives your selections priority over the agent’s pinned skills,
then matches triggers in your message. Each skill counts once toward the
limit of three skills and 8,000 instruction characters. Personal skills apply
only in the owner’s private conversation. Using one keeps that turn and
later replies in the thread out of project memory. Group chats and shared
threads use workspace visibility even when the owner asks the question.

Background agents match triggers in the run note. Webhook payloads, page
titles and document content cannot select instructions. A project skill
requires a single attributed project that the owner and the whole workspace
can access. Background runs never load personal skills. Workflow steps keep
their existing workspace selection and match only the author’s prompt.

**Retention.** Proposals and their original diffs follow the operation.
Deleting its bank or operation, or the terminal-operation retention sweep
(default seven days), removes the proposal. Forgetting or replacing a cited
unit blocks activation and clears evidence links on review. The draft can
still contain excerpts until the operation is deleted. Turning learning off
stops new activation. Accepted instructions and revision history survive
source expiry or deletion, so the owner or admin can roll back without the
original evidence. History requires access to the live skill. Workspace
teardown removes proposals, personal skills and all revisions.

The PostgreSQL fixtures in `apps/api/test/skill-review.e2e-spec.ts` and
`skill-proposals.e2e-spec.ts` cover queue recovery, deduplication, competing
reviewers, source withdrawal, authorization, prompt visibility and rollback.

#### Cross-client skills (#1836)

The generated Knowledge playbook explains the API and active MCP learnings.
Approved procedures stay on the server. An external session can contribute
one **separately written, project-safe procedure**. Never share a transcript,
private context or attachments. The project can read the retained text
immediately, even if an admin later rejects the proposed skill.

1. In a test workspace, enable memory and the reflector model. Set the
   originating agent’s project retention to `all` and skill learning to
   `propose`. Use the same enabled agent key in your CLI profile. The writer
   needs editor access, a workspace-pinned capture or write key with REST
   access and permission to share with this project.
2. In Claude Code, after verifying the steps and getting approval to share
   this text, run the following with the project ID in `PROJECT_ID`.

   ```sh
   knowledge config set defaults.skillLearning propose
   knowledge memory retain "Before importing records, check the schema. Run the import. Verify that row counts match. Watch for stale schemas." \
     --project "$PROJECT_ID" --share-with-project --propose-skill
   ```

   The CLI requests synchronous session retain with `shareWithProject: true`
   and `skillLearning: "propose"`. The limit is 4,000 characters. Automatic
   hooks are optional and always retain privately. A successful retain only
   confirms the save. After two quiet minutes the next sweep can queue
   review. Weak or duplicate evidence may produce no draft. The reviewer
   can propose a new project skill or correct an existing one in that
   project. Even under `auto`, only an admin can approve.
3. In **Settings → AI → Skills**, verify the project and evidence and
   approve the proposal. In a fresh Codex session with a viewer or higher
   role and the `agents` toolset, call `knowledge_list_skills` with
   `workspaceId` and `projectId`. Find the procedure by applicability.
   Call `knowledge_load_skill` with the same scope and the returned `id`
   and `version`. Repeat in Claude Code. The two clients should receive
   the same approved instructions.
4. Edit and roll back the skill. Both earlier versions must fail to load.
   List again to see the restored text under a new version. Disable it or
   revoke project access and confirm it disappears and direct load fails.
   For a private session, send `includePersonal: true` to both tools.
   A second user, including an admin, cannot list or load the owner’s skills.

Use the current version immediately before each use. A disconnected client
must stop using previous instructions. Reconnect and list again. A server
cannot erase text a client has already seen. A read key can load skills.
A key excluding `agents` gets neither tool, and a project pin limits project
selection. An MCP-only key cannot submit the CLI review request.

With analytics enabled, a successful load records the skill ID and exact
revision in `mcp_tool_calls`. Discovery, failures and calls with DNT or GPC
leave both fields empty. A load records delivery only. The outcome remains
unknown. No instruction body or transcript goes into the event.

For a reproducible check, use a test database with migrations applied.
The test uses separate MCP SDK clients, PostgreSQL and a fixed model reply.
The CLI test uses a temporary home and a local HTTP fixture.

```sh
bunx --no-install --cwd apps/api vitest run --config vitest.config.e2e.ts test/skill-proposals.e2e-spec.ts
bunx --no-install --cwd packages/cli vitest run test/integration.spec.ts
```

#### Skill outcomes and curation (#1837)

Open **Settings → AI → Skills → Instructions → History**. The first counts
describe the current version. Expand an older version to compare it.
A personal history is visible only to its owner. A shared history follows
the skill’s workspace and project permissions. The response includes counts
and last use without message text, voter identity, or run details.

| Source | How to interpret one recorded use |
| --- | --- |
| Authorized private chat review | An upvote counts as accepted and a downvote as failed. An unrated reply stays unknown. A correction cue on a later reply is counted separately against the original reply, even without a vote. |
| Non-private background run with learning and project retention enabled | A failed run or any dismissed finding counts once as failed. A successful run with findings counts as accepted when all have settled as accepted under the [outcome ledger](55-learning-loop.md). No findings or unresolved findings leave the outcome unknown. |
| Successful MCP load with analytics | The client received that revision. Its outcome is unknown. Listing, denied requests and analytics opt-outs contribute nothing. |

These numbers reflect retained events. Deleting a message, run, vote or
analytics event can change them. Expiring a review operation alone leaves
its message attribution intact. Unrecorded activity, including offline use
of a copy, cannot reset the inactivity clock. Use **Pin** if that matters.

The API checks up to ten personal and ten shared generated skills each
minute under the memory ticker’s exclusive lock. A database claim makes
each due again after a day. There are no additional model calls or
embeddings. The cost is indexed PostgreSQL reads, a due-time update and
at most one current flag per skill. Checks require memory, an enabled
originating agent and its learning and retention policy. Manual and imported
skills stay out. Checks prefer the first applicable reason below.

1. **Fewer accepted outcomes** means a drop of at least 20 percentage points
   from the previous revision, with at least 20 known outcomes on each side.
   Unknown outcomes never enter that denominator.
2. **Inactive** means 90 days since last recorded use, or since publication
   if there is no use. Only an automatically published personal revision
   offers **Auto-archive** under the agent’s `auto` policy. The owner must
   opt in separately. The API rechecks policy and owner access at execution.
   Pinning, changing the revision or reactivating clears consent.
3. **Similar steps** compares up to 50 older unpinned, active procedures
   belonging to the same owner or the same project or workspace audience.
   At least two numbered steps must match after case and whitespace
   normalization, covering at least 80% of each procedure. Compare both
   histories before consolidating. No text is combined automatically.

**Keep for 90 days** postpones checks. **Pin** also prevents automatic
patches until you unpin. Shared actions require an admin. For direct use,
send `baseRevision` from history and `action` (`keep`, `pin`, `unpin`,
`archive`, `restore`, `opt-in` or `opt-out`) to
`POST /v1/ai/skills/:id/curation`. Refresh history after a 409.

**Recovery.** Archive removes a skill from future prompts and MCP discovery.
Existing sessions may already have the text. Open the archived row’s history
and choose **Reactivate** to publish those same instructions under a fresh
version, then list again in the client. To undo a bad edit, restore an
earlier version from history. Archive and reactivation append snapshots and
audit decisions. Neither purges history. Older application images ignore
archive state, so keep clients offline during a rollback if necessary.

The PostgreSQL scenario in `skill-proposals.e2e-spec.ts` above retains a
Claude Code procedure, approves it, loads it from a second SDK client,
checks unknown delivery and a dismissed finding, then rolls back, archives
and reactivates it. The model reply and finding are fixtures.

## Switching it on

Off by default, twice:

- `MEMORY_ENABLED` (env, default `false`) is the server's ceiling. Off, every memory route
  answers 404 and no memory table is written.
- `memory` is a workspace section, on unless an admin switched it off — under Settings → Features,
  or with the switch at the top of Settings → Memory banks.

The worker must have started once: it creates the `MemoryUnit` vector type and its index in
ArcadeDB on boot. Without the index a retain answers 503 and says so.

## Connecting a client

Production forwards `/api/*` to the API, so a client's base URL is `https://<host>/api`. For MCP,
choose a key **pinned to one workspace** and use the bank's name. For REST, read
`GET /v1/memory/banks?workspaceId=<uuid>` and use the visible bank's `id` (row UUID)
in the path. A key limited to MCP toolsets cannot use REST memory routes.

```ts
const api = 'https://<host>/api';
const headers = { Authorization: `Bearer ${process.env.KNOWLEDGE_API_KEY}`, 'Content-Type': 'application/json' };
const bank = '<bank-row-uuid>';

await fetch(`${api}/v1/memory/banks/${bank}/retain`, {
  method: 'POST',
  headers,
  body: JSON.stringify({ items: [{ content: 'Alice works at Google as a software engineer' }] }),
});
const { results } = await (await fetch(`${api}/v1/memory/banks/${bank}/recall`, {
  method: 'POST',
  headers,
  body: JSON.stringify({ query: 'What does Alice do?' }),
})).json();
const { text } = await (await fetch(`${api}/v1/memory/banks/${bank}/reflect`, {
  method: 'POST',
  headers,
  body: JSON.stringify({ query: 'What does Alice do?' }),
})).json();
```

REST retain by row UUID requires an existing bank. An editor can create one with
`POST /v1/memory/banks`. The full surface is under [Routes](#routes). The generated client
(`@knowledge/api-client`) types every call, and the docs page lists them all.

Over MCP, the platform's one MCP server at `POST https://<host>/api/v1/mcp` carries the `memory`
toolset — `knowledge_retain_memory`, `knowledge_recall_memory`, `knowledge_reflect_memory`,
`knowledge_list_memories` and `knowledge_forget_memory`, each taking an optional `bankId`. A key limited to
the `memory` toolset may call only those.

```bash
claude mcp add --transport http knowledge https://<host>/api/v1/mcp \
  --header "Authorization: Bearer kn_…"
```

**Clients that start only local (stdio) servers** — connect through
[`mcp-remote`](https://github.com/geelen/mcp-remote):
`npx mcp-remote <url> --header "Authorization: Bearer …"`. Put the space of `Bearer …` in env, not
in args, because several hosts split args on spaces:

```json
{
  "mcpServers": {
    "memory": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://<host>/api/v1/mcp", "--header", "Authorization:${AUTH_HEADER}", "--transport", "http-only"],
      "env": { "AUTH_HEADER": "Bearer kn_…" }
    }
  }
}
```

Under `AUTH_MODE=none` there is no key to read a workspace from, so the workspace is named by
an `X-Workspace-Id` header.

Settings → Memory banks shows these URLs for the server it runs on, with the stdio config to copy.

## Routes

`/v1/memory/banks/:id/…` is the one memory API: everything a bank keeps is reachable there,
documented in `apps/api/openapi.json` and typed in `packages/api-client/src/schema.d.ts` and
`packages/contracts/src/memory/index.ts`. Bodies and answers are this platform's (camelCase,
`ApiErrorPayload` errors); every write is audited (`@MemoryAudit`), and every route carries
`@Access` and `@Feature('memory')`, so `:id` resolves the bank's workspace first and a
bank bound to a project the caller cannot see is a 404.

| Group | Routes (`/v1/memory`) | Role |
| --- | --- | --- |
| Banks | `GET banks` (the web section's list), `POST banks`, `GET banks/:id`, `PATCH banks/:id` (bind + profile), `DELETE banks/:id?confirm=` | editor for writes |
| Profile & settings | `GET`/`PUT banks/:id/profile` (mission, disposition), `GET`/`PATCH`/`DELETE banks/:id/settings` (observations on/off, missions, caps, tag-scoped consolidation strategies, disposition) | viewer / editor |
| Retain, recall, reflect, consolidation | `POST banks/:id/retain`, `…/recall`, `…/reflect`, `…/consolidate` | retain: editor or capture key; recall/reflect: viewer |
| Memories & observations | `GET banks/:id/memories`, `GET`/`DELETE banks/:id/memories/:memoryId`, `GET …/history`, `POST …/memories/:memoryId/promote`, `DELETE …/memories/:memoryId/observations`, `GET`/`DELETE banks/:id/observations`, `GET banks/:id/observations/scopes` | viewer / editor |
| Mental models | `GET`/`POST banks/:id/mental-models`, `GET`/`PATCH`/`DELETE …/:mentalModelId`, `POST …/refresh`, `POST …/clear`, `GET …/history` | viewer / editor |
| Directives | `GET`/`POST banks/:id/directives`, `GET`/`PATCH`/`DELETE …/:directiveId`, `POST …/activate`, `POST …/deactivate` | viewer / editor |
| Operations & stats | `GET banks/:id/operations`, `GET`/`DELETE banks/:id/operations/:operationId`, `GET banks/:id/stats` | viewer / editor |

`:id` is the bank's row id, resolved to its workspace in PG first (`@Access` source
`memory-bank`); `POST /v1/memory/banks` takes the workspace and the free-text bank id. Not in the
API, by milestone decision (#1762, #1766): aliases, bank templates, export/import/transfer/clone,
document-level listing, a tags endpoint and recall's `include` map.

**Every write is audited** (#1168). Each successful write records one `audit_logs` row: `target`
is the bank's own `bank_id`, `actor` the caller, `params` the ids the request named and the
operation, never memory text, a path, a query or tags. The action is one of the `memory.*` values
of `AUDIT_ACTIONS`. A REST write records through `@MemoryAudit` on its route
(`MemoryAuditInterceptor`, after the handler resolved, so a refused or failed write records
nothing); a write the MCP toolset reaches too records at its shared door: retain in
`MemoryIntakeService.retain`. **Not
audited:** recall and reflect (reads, and the busiest calls), and the runtime's own per-turn
retention, which follows every assistant turn and agent run and is visible in the bank instead.
The rows sit on the workspace's audit trail too, which is admin-only.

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

Postgres holds the truth: `memory_banks`, `memory_units`, `memory_operations`, reflect rules in
`memory_directives`, and for observations
`memory_observation_scopes`, `memory_observation_scope_members`, `memory_observation_evidence`
and `memory_observation_history` — all cascading from the bank and filed in the workspace teardown
inventory. ArcadeDB holds only the vector, as a third vector type (`MemoryUnit`) beside `Chunk`
and `ChatChunk`. A vector is written before its row; recall loads the final rows from Postgres by
id, workspace and bank, so an orphan vector is never served, and the worker's `MemoryReapSweeper`
removes it. Deleting a bank or a workspace removes its rows and its vectors.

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
- **A `documentId` retained before is replaced** (`updateMode: append` keeps it).
- **Async**: the items are stored, masked, in a `memory_operations` row whose id is the
  client's `operationId` when it sent one; the job carries only the id. An API-side sweeper
  re-enqueues a job the queue lost, re-queues or fails a row a dead worker left claimed, and
  purges finished rows after `MEMORY_OPERATION_RETENTION_DAYS`. A running row beats (`updated_at`)
  every third of `MEMORY_OPERATION_TIMEOUT_MS` (#1165), so only a row that went quiet — its worker
  gone — is re-queued; an import that outlasts the timeout runs once.

## Recall and reflect

Recall fuses three legs with `fuseHits` (`search/ranking.ts`): nearest vectors, `tsvector`
rank over any of the query's words, and the occurred span when the request gives a
`temporal_window`. A tag or type filter is decided in
Postgres first and handed to every leg. With `MEMORY_RERANKER_PROVIDER=openai-compatible`, the
fused rows (after the same workspace, bank, type and tag checks) are scored against the original
query through the operator's `/rerank` endpoint. Raw logits are sigmoid-normalized to `0`–`1`;
that value is both `scores.reranker` and the scored row's `scores.final`. The candidate cap is
bounded, overflow stays in RRF order (and is left out under any score floor, since its `final` is still an RRF score, #1166), and query/document payload sizes and provider latency are
capped. `minScores.reranker` and `minScores.final` are inclusive and run before token cutting.
A provider failure falls back to RRF; an explicit reranker floor instead returns no unverifiable
rows. With no provider, response shapes and RRF behavior are unchanged and a reranker floor is a
400. Results are cut to `maxTokens` by an estimate (~4 characters a token), best first.
`prune` remains a separate decision-model pre-filter, asked only when one is routed.

Reflect starts with one mandatory recall, then the `reflector` agent (purpose `chat`) runs in the
bounded tool harness with only this bank's `recall` tool. It can gather more evidence in up to ten
additional recalls before the final, toolless answer. Repeated memories are dropped, labels stay
stable across rounds (`[M1]`, `[M2]`, …), `basedOn.memories` lists exactly what the model was
shown, and `trace` is present when it recalled again. `usage` aggregates every model round. The
bank's mission and disposition are trusted system lines; memories from every round reach the model
only inside `wrapUntrusted`. With no model configured reflect answers 409 and bills nothing.

## Directives

**Scoped directives** (#1159) are named, prioritized sets of hard rules, managed through
`/v1/memory/banks/:id/directives` and the `memory` toolset. Untagged directives are global; tagged
ones match the reflect scope by tags exactly as the reference's filter does (#1166): the request's
tags filter the directive's as recall filters a memory's — `all` needs the directive to carry every
requested tag, `any` one of them, `exact` the same set — and with no request tags only untagged
directives apply, at most 24,000 characters of name plus content per reflect, highest priority
first, and `applyAllDirectives: true` selects every active directive in the already ACL-resolved
bank. Inactive directives never apply. The selected content is a trusted system instruction,
separate from and taking precedence over untrusted memory text, but is never evidence: an empty
bank still has no factual answer merely because a directive exists. `includeFacts` returns exactly
the applied `{id, name, content}` rows in `basedOn.directives`. Directives do not affect retain,
consolidation or ordinary assistant/agent turns.

## Observations

A bank's facts are folded, in the background, into **observations**: durable statements with verbatim
evidence quotes (`memory_observation_evidence`). An observation is a `memory_units` row of type
`observation`, with its own vector, so recall ranks it like any memory. Its proof count is derived from
its evidence rows.

**Observation scopes** (#1157) decide which facts may consolidate together. Retain's per-item
`observationScopes` accepts:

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
counts and pagination. `POST …/consolidate` accepts optional `observationScopes`: a source fact is
selected when its full tags contain every tag in at least one requested scope. A queued targeted pass
deduplicates only against the same selection.

Re-retaining or deleting a fact invalidates what it supported: an observation it supported is
removed and its other sources are queued again, rather than retaining a partially rebuilt claim. The
next worker pass restores both streams independently.

Bank settings add `observationsMission`, `maxObservationsPerScope`,
`consolidationSourceFactsMaxTokens`, `consolidationSourceFactsMaxTokensPerObservation` and
`consolidationStrategies`. A strategy has alternative `scopes` rules (`tags` globs plus `all` or `exact`)
and any of those four overrides. The first matching non-empty strategy wins **whole**; unset fields inherit
bank defaults, never a later strategy. No rule claims the untagged global scope. Source-fact budgets use
the same ~4-characters-per-token estimate as recall; the observation cap limits new observations in the
scope while still allowing refinements.

- **Who and when.** The routed `consolidator` agent (purpose `extraction`, never inline/env) makes one JSON
  call per scope batch of at most ten facts. The worker sweeps each bank once a minute and an on-demand
  operation runs up to ten calls. Consolidation requires `enableObservations`, budget room and room under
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
`sourceFactIds`; `preferObservations` drops covered raw facts and backfills the freed room;
`sourceFacts` applies its token budgets and reports truncation. List/get expose
`proofCount` and `sourceMemoryIds`.

## Mental models

`POST /v1/memory/banks/:id/mental-models` creates a named, bank-local saved reflect response and returns
`mentalModelId` + an operation id. `create_mental_model` and `refresh_mental_model` operations run on the memory
worker. The rest of the surface is `GET` list/get (metadata, content or full detail), `PATCH`, `DELETE`,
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
Every tool takes an optional `bankId` (an explicit named bank, owner-only memory when omitted) and, only under `AUTH_MODE=none`, `workspaceId`; a first retain creates the
bank, and every other tool answers a 404 for a bank that does not exist. Each
handler opens with `guard.memory(…)`, which is `MemoryAccessService.caller` —
`MEMORY_ENABLED`, the key's pinned workspace, the role and its scope, and the
workspace's `memory` section. Named reads use `MemoryAccessService.bank` and session reads use `MemoryRuntimeService.sessionBank`. Discovery checks the workspace pin, key restrictions, membership and feature
switches before offering tools (#1829). `knowledge_whoami` and `GET /v1/mcp/connection`
report the credential's `memory.scope`, effective MCP `memory.access`, the reason
for an unavailable toolset and whether the credential permits automatic REST hooks
(`memory.auto`). Bank visibility is checked separately. Run `knowledge install` and
restart the session if the live skill stamp differs from the installed one. The toolset's `feature: 'memory'` is what
switches it off wherever `MEMORY_ENABLED` is off or a workspace disabled the
section: gone from the tool list, the instructions, the skill and
`knowledge_whoami`'s `toolsets`. Recall, reflect and list wrap the bank's text as
untrusted (`memories`), since a memory is what somebody wrote; retain and forget
answer plain ids and status. The services behind them live in `MemoryCoreModule`
(shared with the worker) and `MemoryWebCoreModule` (API and MCP only, because
`promote` reaches captures).

## CLI and memory hooks (#1783)

`@hrustalq/knowledge-cli` reaches the whole REST surface without server changes
(`packages/cli/src/memory.ts`, one method per route; `memory-commands.ts`):
`knowledge memory banks list|create|get|bind|delete`, `profile`, `settings`,
`retain` (text, `--file`, `--stdin`, `--document-id`, `--tag`, `--update-mode`,
`--async`), `recall`, `reflect`, `consolidate`, `memories list|show|forget|promote|history`,
`forget <id>`, `observations list|scopes|delete`, `mental-models …`, `directives …`,
`operations list|get|cancel`, `stats`. Use `--bank <name-or-row-UUID>` to select an ordinary bank deliberately.

### External session memory (#1830)

The CLI, hooks and MCP use the same owner-only bank in the pinned workspace,
`agent:<agentKey>:user:<authenticated user id>`. The agent key defaults to
`external` across clients. To separate agents, set `knowledge config set agentKey codex`
in the corresponding profile and pass the same `agentKey` in MCP calls.
A key must be pinned in authenticated mode. In development all clients use
the same synthetic owner. Use authenticated keys for real privacy.

`GET /v1/memory/session?workspaceId=…` accepts optional `agentKey`, `projectId`
and `repo`. It returns personal and eligible project bank names and row IDs
without creating anything. A null row ID means no retain yet. Explicit
project selection takes priority. Otherwise the CLI sends the host and path
of the Git origin, without credentials. Only one visible project with an
active codebase or markdown-git connector or whole-repository project code link in this workspace qualifies.
Missing, ambiguous or inaccessible projects yield no project bank.
Stale runtime identities fail resolution. The client never retries against
a workspace bank.

`POST /v1/memory/session/retain` accepts the same selection and a retain
body. It creates the destination on first use. Automatic digests and CLI
imports always stay personal. Hooks can recall both scopes. For manual
project recall use `knowledge memory recall "retry policy" --project <id>`
or pass `projectId` or `repo` to an MCP read.

Only share a standalone decision approved for everyone who can read the
project. For example, run `knowledge memory retain "Retry billing three times" --project <id> --share-with-project --document-id billing-retries`.
REST and MCP use `shareWithProject: true`. This declares the text safe to
share. The server checks the writer's project audience on each request and
accepts one item with content and an optional document ID. It cannot infer
privacy from arbitrary text. Exclude private memories, drafts, attachments
and transcripts. Extra context, tags, metadata and session source IDs are
rejected. Sharing writes only to the project. Selecting a project alone
keeps the write private.

**Upgrade.** Update the CLI, run `knowledge install` without `--bank`, and
check `knowledge doctor`. Legacy `bankId` and cached `hookBankId` no longer
route session operations. Previous entries keep their original audience.
Review those entries using `knowledge memory memories list --bank default`
or the old bank name. Use `forget <id>` or `revoke --query <text>` with
the same explicit bank to remove them. Older direct digest writes with
`session:` IDs are refused. Hook mode is independent of manual memory
commands and the capture kit.

Two local workflows sit on top of retains and deletes:

- **`knowledge memory import <path>`** — a `memory.jsonl` (mem0-style: text from
  `memory`/`text`/`content`, tags, source id, timestamp), a local `memories/` or
  `memory-bank/` folder (one item per `.md`/`.txt`, the relative path as
  `documentId`), or a bounded extract of `CLAUDE.md` / `AGENTS.md` (cut at 20 000
  characters), sent as a loop of retains of at most 100 items each. `--dry-run`
  checks access without sending file content. Imports reject `--bank`.
- **`knowledge memory revoke --query <q> | --before <date>`** — lists the
  matching memories, asks for confirmation (`--yes` or a prompt), then deletes
  them one by one.

**Memory hooks.** `knowledge install --memory auto|nudge|off` (interactive
`init` always asks; default `nudge`) installs harness hook entries that call
`knowledge hook <event>` — the hook file holds neither URL nor key, the runtime
reads the CLI profile. `session-start`, `stop`/`session-end` and `pre-compact`
behave per the profile's `defaults.memory` mode:

| mode | session-start | stop / session-end / pre-compact |
| --- | --- | --- |
| `auto` | recalls personal and eligible project memories (≤ 2000 chars) | retains a bounded digest (≤ 4000 chars; newest transcript messages) as `session:<harness>:<id>`, replacing on each event so retries do not duplicate it |
| `nudge` (default) | one line reminding the agent to recall and retain | nothing |
| `off` | nothing | nothing |

All three clients use `SessionStart` and `Stop`. Claude Code also replaces the
digest on `SessionEnd` and `PreCompact`. Claude Code and Antigravity
support global and project installs. For Codex, run `knowledge install` in the
trusted project and trust both memory hooks in `/hooks`. One
[Codex start hook](https://developers.openai.com/codex/hooks/) covers startup,
resume and post-compaction recall through `hookSpecificOutput.additionalContext`.

Recalled text is wrapped as untrusted data within the character limit. The
digest includes only recent user and assistant text, including Codex
`response_item.payload.content` blocks. Empty, unreadable or tool-only
transcripts leave the previous digest intact. The server masks retained text.

The CLI writes both `knowledge-memory.sh` and `knowledge-memory.ps1`, registers
the form for the target OS and merges the entries beside the capture kit's.
A pinned key with MCP memory access can use `nudge`, including a read key or
a toolset-limited key that includes memory. Automatic hooks also need editor
access and capture or write scope with REST access. Setup and `knowledge doctor` show the
owner-only destination and any project available for recall. Automatic
setup stops if the server cannot verify the session destination.

## The web section

**Settings → Memory banks** (`apps/web/src/modules/memory/`), over `/v1/memory` only:

| Route | Role | |
| --- | --- | --- |
| `GET /v1/memory/banks?workspaceId=` | viewer | the banks the caller may read, with fact and observation counts, last write, `apiUrl` (`API_PUBLIC_URL`) and whether consolidation can run |
| `GET /v1/memory/banks/:id/memories` | viewer | a bank's memories, newest first; `type`, `q`, `limit` (≤ 200), `offset` |
| `PATCH /v1/memory/banks/:id` | editor | bind to a project or the whole workspace; needs `requireProjectManage` on the project it leaves and the one it joins — and its name, mission and disposition |
| `DELETE /v1/memory/banks/:id?confirm=<bank id>` | editor | the bank and everything in it; the typed id is checked again here |
| `DELETE /v1/memory/banks/:id/memories/:memoryId` | editor | one memory, and any observation it leaves bare |
| `POST /v1/memory/banks/:id/memories/:memoryId/promote` | editor | see below |

All of them carry `@Feature('memory')`, so they 404 with the section off or `MEMORY_ENABLED` off,
and they are in the OpenAPI document and the generated client.

The section hides its nav row while the server has memory off and, reached directly, says so instead
of showing a switch. It carries no `meta.feature`: an admin who switched the section off comes back
here to switch it on (everyone else is told it is off). A bank's page does carry it.

The section shows how to connect: the memory API base URL, the platform MCP server with its
`memory` toolset, and the `mcp-remote` config for stdio-only clients (`model/connection.ts`); then
the banks, with delete (the bank id typed). A bank's page has four tabs (`?tab=directives|models|settings`
opens one; an opening instruction, not two-way state):

- **Memories** — facts and observations, with delete, promote and the project binding for editors.
- **Directives** — name, priority, whether it is active, its tags and its rule text; delete
  (confirmed) for editors.
- **Mental models** — name, source query, content, staleness, last refresh and a failed refresh;
  delete (confirmed) for editors.
- **Settings** — the bank's profile (name, mission, disposition), its resolved settings
  (observations on/off, missions, caps, tag-scoped strategies) and its recent operations.

Everything a bank holds is agent-written from sources nobody reviewed: memories, observations,
directive and model text are shown as plain text, never rendered markdown. Editing a bank, a
directive or a model in the UI is not built; the API and the MCP toolset are the writers.

## Promote to a page

`POST …/memories/:memoryId/promote` (`{ projectId, title, kind }`, kind `gotcha` | `convention` |
`howto`) hands the memory to `CaptureService.capture` as a note whose body is the memory's text. It
is an ordinary capture from there: the capture switch, the
project and secret checks, the rate limits and the dedupe all apply, and it arrives as a merge request
with `provenance: 'captured'`. The origin is server-set, never a request field:
`{ platform: 'memory', chatTitle: <bank>, from, to }` (`MEMORY_ORIGIN_PLATFORM`), so the merge
request and the Captures inbox name the bank. The memory stays in the bank. API-only: the worker never
reaches `apps/api/src/captures/`.

## Generated pages stay outside authoritative knowledge (#1162)

A memory bank is the agent's own notebook; a Knowledge page is what the team stands behind. The two
never meet by side effect.

- **No memory path writes a page.** Retain, consolidation, reflect, mental-model refresh and the
  runtime's per-turn retention write `memory_*` rows and vectors only — never a `Document`, a
  revision or a merge request. Promote (above) is the one road out: a person's act on the bank page,
  through capture, landing as a merge request someone reviews. `test/memory-boundary.spec.ts` pins
  it by source (a memory file that writes a page, imports the documents or merge-request modules, or
  reaches capture anywhere but the bank page's service fails).
- **Bank-local generated pages are not built.** A tree of markdown documents generated from a bank's
  mental models would let memory output skip merge review; it is a separate design and a separate
  product decision, and it must hold all of this: the pages are a bank-local tree of artifacts built
  from that bank's observations and mental models only (never from sibling generated pages); they
  are never `Document` rows, never in page search, `llms.txt` or the relation graph, and follow the
  bank's own access rule (owner-only or project), not page permissions; and export to Knowledge is
  an explicit person's act through capture → merge request, never a background write.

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

## Hardening after review (#1155)

- **Mental models.** Ids are unique per bank (`(bank_id, id)`), so two banks can each hold
  `user-profile`. Changing a model's tags, `trigger.tags_match` or `trigger.fact_types` marks it stale and makes the next refresh full. A full refresh that finds nothing left in scope empties the model (history keeps the old content); `based_on.memories` lists only memories that still exist, newest 200. A cron trigger is due once the schedule has fired since the last refresh, not only on the exact minute. Deleting a model cancels its queued and running refreshes, and a running one never writes into a model deleted or re-created meanwhile. Every refresh is billed as `memory-mental-model`; an automatic one (cron or after consolidation) spends the bank creator's budget. Any memory deleted from the bank after a model's last refresh marks it stale (`memory_banks.memories_deleted_at`, stamped by `MemoryUnitsService.deleteWhere`, #1166), whatever its scope.
- **Observation scopes.** Glob patterns match in linear time (`*` = any run of characters, case-sensitive, anchored); `exact` pairs each pattern with its own tag. `consolidation_strategies` is capped at 20 strategies × 20 scopes × 20 tags, each pattern at most 100 characters. An untagged memory retained with `per_tag` or `all_combinations` joins the untagged scope. Consolidation writes only while it still holds its claim on every fact of the batch; a batch retaken, reset or moved mid-flight writes nothing and is read again. The worker files rows written by a pre-scope image (rolling deploy, rollback) into their exact-tag scope on its first tick and hourly.
- **Reranker.** `MEMORY_RERANKER_SCORE` (`logit` default | `normalized`) says whether the endpoint returns raw logits or 0–1 scores (Cohere, Jina, LiteLLM, Infinity), so `minScores.reranker` keeps its meaning. After a failure recall skips the reranker for 30 s and uses RRF.
- **Operations.** Deleting an unknown operation is 404; a non-terminal one is 409.

## Not built

Bank-local generated knowledge-base pages (#1162), webhooks, raw LLM-request logs,
`tag_groups`, memory text curation and the other non-goals named in the route table;
consolidating across banks; editing a bank, a directive or a model in the UI; usage charts per bank. For the toolset: a stdio entrypoint of its own or a
published package; Managed Agents memory stores, mem0, Zep, Letta. Importing a local `memory.jsonl`,
a `/memories` or `memory-bank/` folder, or a bounded `CLAUDE.md` / `AGENTS.md` extract is the CLI's
`knowledge memory import` (#1783).
