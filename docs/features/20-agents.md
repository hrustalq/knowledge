# 20 — Agents

Оригинал: «let's implement a full agentic workflow — agents configurable via
settings, and modify built-in agents; classificator should choose which agents
and model based on available ai providers and models; configure harness,
background workflows, automation»

## What this is

A named, configurable actor behind every AI call the product makes. An agent is
instructions + a tool allowlist + a model + an output contract, stored once and
reused — editable by a workspace admin, and shipped with ten built-ins that
cover every model call site that existed before this feature.

On top of that: a **router** that picks the agent and the model from what the
workspace actually has configured, and a **background surface** that lets an
agent run on a schedule and report what it found.

## Why

The agent tuple already existed in this codebase three times, anonymously:

| Where                                            | Had                                            | Missing                                   |
| ------------------------------------------------ | ---------------------------------------------- | ----------------------------------------- |
| `ai_skills` (feature 12)                         | instructions, trigger words                    | tools, model, output contract             |
| `ai_settings.{chat,review,extraction}ProviderId` | model routing                                  | a closed three-value enum                 |
| `WorkflowStep` (feature 17)                      | `prompt` + `tools` + `skillIds` + `providerId` | inline per step; not nameable or reusable |

`WorkflowStep` is the tell. A workflow author was already writing the whole
tuple by hand, per step, with no way to name it or use it again — and
`step.tools` was **declared and ignored**, because `workflow.executors.ts`
called `client.chat` with no tool loop at all. The same file re-implemented
`AiSkillsService.renderPrompt`, because that service is API-only and the
executors run in the worker.

Three half-abstractions is one abstraction too few.

## Decisions

**Built-ins are code defaults with sparse override rows.** `ai_agents` stores
only what an admin changed; `null` means inherit. An empty table reproduces the
old behaviour of every call site exactly — which is the property the first phase
was verified against, by reconstructing each prompt from git and comparing byte
for byte. It is also what gives "reset to default" a meaning, and what lets a
release improve a shipped prompt for every workspace that never touched it.
Seeded rows would have frozen each workspace at its install date.

**Provider resolution delegates rather than replaces.** `AgentRegistryService`
folds default ⊕ row and then calls feature 12's `resolveFor`, so the chain grows
one link at the front — agent pin → purpose route → inline config → env — and
keeps every property it had: still first-hit-wins, and a removed model or one whose
provider is off still falls through instead of failing the call. Since #798 the pin
is a model (`ai_agents.model_id`), and a thread's pin outranks it. `AiPurpose` survives as
the coarse bucket each built-in declares, so the routing UI keeps working for a
workspace that never opens the agents tab.

**The classificator is deterministic first.** An LLM that picks the model is
itself a call somebody had to pick a model for, so the choice of which model
runs the classifier can never itself be classified. The way out is that
capability, budget and enablement are _facts_: they are decided in code, and the
model is only ever asked to break a tie between candidates that already passed.
With no capable provider — or in the worker, where there is no classifier at all
— the router stops at the rules and is still correct, just less specific.

**A missing capability is a refusal, not a substitution.** `MODEL_CAPABILITIES`
is a code table with a per-model override column (`ai_models.capabilities`), the
shape the list prices already had, and for the same reason: any hardcoded list of models goes stale.
An unknown model is assumed to do tools and JSON but **not** vision. The
asymmetry is the whole point — a wrong "supports tools" guess fails loudly at
call time, while a wrong "supports vision" guess produces a confident
transcription of an image the model never saw, and nothing downstream can tell
that apart from a real one.

**The tool allowlist narrows and never widens.** An agent's `tools` is
intersected with what the harness already offers for that mode and surface. An
allowlist that could add a tool would let a settings row widen what the model
can reach, which is the one thing agent configuration must never do. The
settings panel lists each built-in’s own tools. An empty built-in list
disables optional tools, including in the worker’s read and code loops.
A custom agent with no list inherits the built-in tools of its mode.
Plugins always require an explicit `mcp__<slug>__<tool>` entry and are
unavailable in chat-bot turns.

**Background reasoning effort.** In agent settings, choose an effort for
a background agent or clear it to use the provider default. Manual runs
can override it for one run from Run now or quick navigation. The worker
checks the selection against the actual model on each call. Unsupported
levels fall back to the provider default. Private chat has a separate
[effort setting for each conversation](09-ai-assistant.md#reasoning-effort-in-private-chat).

**Skills stay composable.** An agent _references_ skills rather than replacing
them: `ai_skills` is still picked in the composer and still matched by trigger
word, and an agent's own `skillIds` join that set. Merging the two concepts
would have cost the composability — three skills can apply to one turn, and one
agent cannot.

## Identity, and the defect it was written against

A background run stores `created_by` **NOT NULL** and rehydrates a real
`Principal` from `users` before it does anything, then asks the same
`AccessService.requireRole` an HTTP request asks. A disabled or demoted owner
fails the run; there is no service principal for it to become.

This was written against a defect in `workflow_runs.createdBy`, which was
nullable: a trigger-started run had no owner, so its model call billed `userId:
run.createdBy ?? 'workflow'` — a non-UUID into `ai_usage.user_id @db.Uuid`,
whose insert failed and was swallowed, making auto-triggered spend invisible.
Relatedly, `assertWithinBudget` was wired only into request paths, so no
background work checked a quota at all.

Feature 17 has since been brought to this rule rather than left as the
counter-example: its column is NOT NULL, a triggered run executes as the
definition's author, and a definition without one does not auto-start. The
shared half lives in `AccessService.principalFor`, so the two processors cannot
drift apart on what a stored `created_by` means. Agent runs still check the
budget twice — at enqueue and again in the processor — because a queued run can
wait long enough for the month's budget to be spent by something else.

`AUTH_MODE=none` is the one accommodation: the dev principal's id is the zeros
stub and it has no `users` row, so it is short-circuited to `DEV_PRINCIPAL` —
the same allowance the merge gates already make for that identity, and a no-op
under `api-key`, where no real user can hold that id.

## Past conversations

The researcher and author can use `list_sessions`, `search_sessions`
and `read_session` in private interactive chats. A named agent with an
allowlist needs the relevant tool names. A workspace grant alone cannot
enable them in the worker, a bot, a shared chat or a background run.
The server supplies the owner, workspace and current thread on each call.
The first private result locks the destination against sharing under the
same lock used to grant access. Forks inherit that protection. The tools
omit arguments from traces and do not turn the answer into project memory.
See [assistant history](09-ai-assistant.md) for limits and exclusion.

## Why the worker still cannot write

Splitting `AuthCoreModule` out of the guard-registering `AuthModule` made
`AccessService` available to the worker — which, incidentally, would now let
`MergeRequestsService` load there too. It is deliberately not loaded.

Feature 17's rule stands: **the worker generates, the API publishes.**
`AgentWorkerModule` provides `AssistantClient` directly and nothing that can
write. A background agent proposes; a person acts.

## Who writes a page, and who hands the request on

#1477 made the roster's authoring intent explicit, because "which agent can
create a page" was answerable only by reading a thousand lines of prompts and
tool lists. `AGENT_DOCUMENT_CAPABILITIES`
(`apps/api/src/agents/agent-capabilities.ts`) is that answer: one row per
built-in, derived from each agent's own instructions and description — never from
its allowlist, which is the thing the audit exists to check. Reading the list
would have blessed whatever it happens to hold.

| Agent | Document | Surface | Page tools in its allowlist | Hands off to |
| --- | --- | --- | --- | --- |
| `router` | none | background | — | — |
| `researcher` | none | interactive | — | `author` |
| `author` | create | interactive | `create_document`, `propose_update`, `move_document` | — |
| `reviewer` | none | interactive | — | `author` |
| `drafter` | none | interactive | — | `author` |
| `planner` | none | background | — | — |
| `extractor` | none | background | — | — |
| `glossarist` | none | interactive | — | `author` |
| `transcriber` | none | background | — | — |
| `curator` | none | background | — | — |
| `architect` | none | interactive | — | `author` |
| `cartographer` | none | background | — | — |
| `archaeologist` | none | background | — | — |
| `sentinel` | none | background | — | — |
| `surveyor` | none | background | — | — |
| `digest` | none | background | — | — |
| `linter` | none | interactive | — | `author` |
| `auditor` | none | background | — | — |
| `arbiter` | none | background | — | — |
| `atlas` | none | background | — | — |
| `harvester` | none | background | — | — |
| `coach` | none | background | — | — |
| `scribe` | none | background | — | — |
| `tester` | none | background | — | — |
| `secretary` | none | background | — | — |
| `note-auditor` | none | background | — | — |
| `interpreter` | none | background | — | — |
| `scaffolder` | none | interactive | — | `author` |
| `memorist` | none | background | — | — |
| `reflector` | none | background | — | — |
| `consolidator` | none | background | — | — |
| `configurator` | none | interactive | — | `author` |

Two rules hold across it, and `apps/api/test/agent-capabilities.spec.ts` checks
each against the roster rather than against the map alone:

**A page write follows the intent.** `create` means the agent's allowlist names
`create_document`, `propose_update` and `move_document`. `none` grants no page writes. An agent
that drafts pages *onto a finding* — `archaeologist`, `sentinel`, `surveyor`,
`digest`, `harvester`, `scribe`, `secretary` — is `none` as well: the worker
cannot write (above), so the draft rides on the finding and the API opens the
merge request.

**A read-only agent a person can reach names the agent that writes.** Every
`interactive` row whose document operation is `none` carries
`handoff: 'author'` — the one interactive authoring agent — and a `background`
row carries `null`, because there is nobody to offer a switch to. The switch
itself shipped in #1478 and reads this map: `handoffTarget(agent)` is the row's
`handoff`, falling back to `author` for a custom agent the matrix has no row
for, and `HANDOFF_TARGETS` — every row that both writes a page and is
interactive — is the enum `request_agent_mode` validates a named target
against. A new built-in cannot land without answering both questions.

## The curator reads, but only after the queries are answered

Which pages exist, which have no relations, when each last changed — those are
queries, not judgements. The executor still gathers them deterministically and
spends the model call only on the half that is actually judgement: duplication,
contradiction, gaps. That split is the one this codebase draws everywhere
between deterministic and inferred facts, and it is unchanged.

What changed is what the judgement half can see. It used to receive a bare
listing — id, category, title, date — and be asked to find duplicates and
contradictions in it. Titles cannot answer that. A page called "Deploys" and a
page called "Release process" are either the same thing written twice or two
different things, and nothing in the listing says which. The curator now
declares `tools: [...READ_TOOLS]` and runs `runWithTools`, so it can open both
before claiming they conflict.

Every property the old split was protecting survives. Orphan findings are still
exactly right rather than probable, because the worker still computes them. A
workspace with no model configured still gets half an answer. And the write
tools still do not exist in the worker: what the curator gained is
`AssistantReadToolsService`, which reaches search, documents, prisma and access,
and nothing else.

The built-in now declares `requires: ['json', 'tools']`. The older note here
warned that a declaration the executor does not honour is worse than no
declaration — that still holds, so `curate()` honours it by **degrading rather
than refusing**: `'tools'` is filtered out of what counts as blocking, and a
model without tool support runs the original single-shot pass instead of no
model pass at all. Declaring it blocking would have turned a capability the
agent merely prefers into a reason to skip the work entirely.

Every finding must cite pages that exist in the workspace; one that cites
nothing, or cites an id the model invented, is dropped before it is stored
(plan.md §12.7 — source-backed citations, never a bare LLM answer).

## The cartographer keeps the split, but reads

docs/features/28 added a twelfth built-in on exactly this shape, and it is worth
naming here because it is the argument above applied a second time. Which pages
declare no relations, and which carry an `inferred` edge nobody ever confirmed,
are queries — so the worker answers them deterministically and the model is
spent only on which connection is real. `RUNNABLE_AGENTS` is
`curator | reviewer | glossarist | cartographer`.

That half of the split is unchanged. What changed is the other half. The
cartographer used to declare `tools: []` and answer from a single `client.chat`
call over a pre-baked listing — and the listing says what each page *declares*,
which is not the question. Whether a connection is real is in the prose, and the
agent could not open it. It now declares `tools: [...READ_TOOLS]` and runs
`runWithTools`, so it can search, read a page and walk the graph before
proposing anything.

Two details of that are load-bearing:

- The tools are the **read half only** — `AssistantReadToolsService`, split out of
  `AssistantToolsService` precisely so the worker can load it without
  `StorageService`, `MergeRequestsService` or anything else that writes. Feature
  17's rule is untouched: the worker generates, the API publishes.
- `requires` names `'tools'` so the roster shows honestly what the agent wants,
  but `mapRelations` filters `'tools'` out of what counts as *blocking* and falls
  back to the original single-shot call on a model without tool support. A bare
  `requires` entry would have skipped the model half altogether on those
  deployments, which is a regression dressed up as a capability check.

The JSON output contract moved with it: `response_format: json_object` suppresses
tool calls, so it can only be applied on the final, toolless round —
`runWithTools` takes a `jsonFinalRound` option that does exactly that.

It also gave `orphan` findings something to do. They were refused by the
merge-request proposal path because the fix is a relation and not prose; a
finding may now carry the relations it proposes, and Apply turns that into a
frontmatter merge request without a model rewriting the page.

## The tester fills a list it did not write

**`tester`** (#468) writes one API operation's QA test suite
([52](52-api-reference.md#test-suites-468)), on the `background` surface, the
`review` purpose, `requires: ['json']`, no tools. The curator's split again:
which cases an operation needs is `testCasesFor`, a pure function of the spec,
and the model is shown that list and asked only for a realistic baseline
request and the words for each case, as JSON keyed by case id. The spec
excerpt reaches it wrapped untrusted (`spec`). `buildTestSuite` completes any
case the model left out, and throws — failing the run — rather than store one
it cannot build honestly.

It is **not** in `RUNNABLE_AGENTS` and not triggerable: only Generate on an
operation card starts it (`trigger: 'manual'`, `subjectKey` = the cache key),
and only for a member holding `api-test-suites.generate`. The run checks that
capability again before it calls the model. An admin override of its
instructions or skills, or a change of its model, is part of the suite's cache
key, so the next Generate after one asks the model again. Its calls are billed
as `test-suite`.

Its second duty (#483, [62](62-qa-fixtures-runs.md)) is **Ask tester** on a
suite's fixture candidates: the spec has already decided which fixtures are
candidates and why (`suitePrerequisites`, then the fixtures calling a
producer), and the tester is asked only to order them and say why, as JSON.
`readTesterRanking` keeps each known id once, drops any it was not shown and
appends the ones it left out unexplained, so a model can reorder the list but
never add to it. The answer stays on the run row, keyed by the candidate set's
hash, and applies only to that exact set. Nothing is bound until a person
presses Bind. The same capability (`api-test-suites.generate`) is checked at
the route and again when the run executes.

## The linter and the auditor measure, and the harness decides

Two built-ins came with doc quality ([53](53-doc-quality.md)). Both run on the
`review` purpose, require `json` and get no tools: what they need is computed
before the call, the curator's split.

- **`linter`** checks text against a styleguide, on the `interactive` surface
  (`POST /v1/assistant/lint`, `knowledge_lint_draft`) and the `background` one
  (a merge request's style check). It is **not** in `RUNNABLE_AGENTS`, the
  sentinel's reasoning: a background run exists only for a check, and only
  `LintTriggerSweeper` starts one, with the new trigger `'merge-request'`. Its
  answer passes `readLintViolations`, which drops a rule id the styleguide
  does not hold and a quote the text does not contain, and takes the severity
  from the rule. The prompt says the same, but the gate is what holds.
  Disabling the agent turns the lint policy `off` everywhere.
- **`auditor`** scores pages, on the `background` surface only. It is in
  `RUNNABLE_AGENTS`, so it has a Run button and the ordinary schedule, off
  until someone sets one. Links, ownership and near-duplicates are facts the
  executor computes; the model is asked only for clarity, completeness and
  style, and that half is reused for a revision it already judged against the
  same rules. With no model to call, the facts are still written and the
  judgements are `null`. It writes `document_quality_scores` rows from the
  worker. That is the one write a background agent makes, argued in 53 as a
  measurement rather than a publication.

The glossarist prioritizes glossary and entity pages. A workspace run skips
completed revisions and resumes unfinished definition tables from earlier
successful runs ([53](53-doc-quality.md)). Each finding carries the drafted
`term`, so **Add to glossary** needs no model call.

## Why scheduling is a sweeper and not a cron

This repo has no `@nestjs/schedule`, no `@Cron`, and no BullMQ repeatables.
Every `queue.add` is a one-shot with an explicit `jobId`, and the one
user-configurable schedule that already existed — `Connector.syncIntervalMinutes`
— is a due check inside a fixed five-minute tick. `AgentScheduleSweeper` is that
shape exactly, down to the back-pressure rule: never a second run while one is
in flight, so an agent slower than its interval falls behind rather than piling
up.

Schedules are off by default and need an owner and an interval before they can
be enabled, because the failure mode of unattended AI is an avalanche, not a
slow queue.

The same sweeper is the recovery for every run, scheduled or not (#657), and
that half runs even with `AGENT_SCHEDULE_ENABLED=false`: a `running` row with no
heartbeat for 30 minutes is retried, and a `pending` row untouched for 10
minutes — its enqueue lost after the commit — is enqueued again under its last
jobId.

A schedule can also run at a time of day (#70): `daily` at `HH:MM`, or
`weekly` on a set of weekdays, in an IANA timezone (null means UTC; the
editor fills in the browser's zone). The tick does not change. A slot is due
on the first tick at or after it, so precision is five minutes and the editor
says so. There are no cron expressions, because a syntax that promises
minute precision would misstate what the tick can do. Whether a schedule is
due is answered by one function, `nextScheduledRun` in
`@knowledge/contracts`. The sweeper, the summary's `nextRunAt` and the
editor's preview all call it. Slots are counted from the later of `lastRunAt`
and `schedule_changed_at`, which gives two guarantees: a worker that was down
across five slots runs once, and moving 09:00 to 08:00 at ten o'clock does not
fire the 08:00 slot the moment it is saved. A null `schedule_kind` is
`interval`, so rows written before #70 behave exactly as they did.

The curator, reviewer and glossarist read the pages named in
`AgentRunInput.documentIds`. The arbiter looks for conflicts involving those
pages. All four use `PAGE_SCOPED_AGENT_KEYS`. The worker still applies the
workspace audience and the caller's access when it reads the pages.

Events start runs too, since #70: a page merged or indexed, a merge request or
pull request opened, a connector sync, a signed webhook, or a mention. They are
**not** a second scheduler. `AgentTriggerService` writes the same `agent_runs`
row the sweeper does, with `trigger: 'event'`, and enqueues it on the same
queue, so the processor, the owner rule and the budget check are shared. What
it adds is the guards an unattended source needs (enabled, filter, owner,
in flight per subject, a cooldown, a per-workspace cap). Triggers, recipes,
learnings and imported repository guidance are written up in
[49](49-agent-triggers.md).

## Run from the command palette

Editors can press ⌘P or Ctrl+P and type an agent name, key or task in English
or Russian. For example, “find conflicts” opens a choice for Arbiter. Shared
phrases such as “check quality” list each matching agent separately. Use the
arrow keys and Enter to review one. Escape cancels.

The dialog shows the workspace and suggests the current page when eligible.
For page-capable agents, choose up to 20 pages or select **Entire workspace**.
Archaeologist needs one enabled repository in an unrestricted project. Other
agents work across the workspace. Only **Run** submits the selection and
optional note, then opens the activity page.

Manual starts recheck the selected pages against the same audience as the
picker. An empty list or a single unavailable page rejects the whole request.
Omit `documentIds` to request workspace scope. If a budget or concurrent run
blocks the request, the dialog keeps the selection and note for a later attempt.

## Run activity

Open **Active runs across the workspace** beside the notification bell to see
queued and running agents across projects. The badge counts all visible runs.
Choose a row to follow that run or **Runs** to browse the full history. While
open, the list checks for missed updates every 15 seconds.

`GET /v1/ai/agents/runs/active?workspaceId=…` returns the count. Add `offset=0`
for the first eight runs, newest first. The server applies the same privacy
rule to the count, rows and blockers. A hidden blocker leaves the run queued.
When the inbox title resolver cannot name a subject, the row uses the start
or creation time. The worker clears the model on claim and records the model
from the actual call context under the attempt guard. Until then the model is
pending. Only a recognized stage or the current attempt’s latest safe action
can describe ongoing work.

Choose **Open run** in the launch confirmation or on a collapsed row in
**Settings → AI → Runs**. The header gives the final outcome. A successful
run can still have failed tools. **Show latest** follows the step cursors
without scrolling away from earlier work. A partial page, a failed read and
an empty history have different states. Active detail refreshes every five
seconds and on reconnect. **Refresh** also works after settlement.

`GET /v1/ai/agents/runs/:id/steps` returns 200 records at a time in ascending
ID order. Pass the last `nextCursor` as `cursor`. Usage totals cover all attempts.
The API numbers attempts from zero. The UI starts at one. Each claim, recovery,
cancellation and settlement commits with its boundary row. Earlier calls survive
a retry. The worker assigns local UUIDs to pair starts with outcomes, even when
reads overlap. A start without an outcome after settlement means unknown.
Timestamps record writes, so they cannot establish dispatch order. Existing rows
have null attempt and call IDs. Beyond 2,000 activity records per attempt the
worker writes one truncation marker and continues counting calls.

List, detail and steps use the same private-run rules on every page. The viewer
receives only activity metadata. Request `findings=true` on list or detail to
include findings. A missing or inaccessible cited document hides the entire
finding. Use `runIndex` for actions since visible positions can shift. Private
frames go to the creator and carry only invalidation identifiers. Step evidence
remains in PostgreSQL under the existing run lifecycle.

### Operator measurements

Run `make backtest ARGS="--report"` over a private `LOG_DIR`. With
`OPS_JSONL_ENABLED`, `ops-agent-<service>-YYYY-MM-DD.jsonl` contains attempt
boundaries and bounded call measurements, including rejected calls. Join by
workspace, run, attempt and call ID. The job trace joins model and retrieval
events. The model start carries the offered schema hash for a tool loop, and
settlement carries the trusted prompt hash when available. A report can show
0/2 model failures, 1/1 tool failures and 1/1 successful runs with failed tools.
Incomplete attempts include missing starts or outcomes, missing settlement,
and gaps against the worker counters. A wholly missing trace cannot be counted.
The worker removes agent files in the shared log directory after 30 days.
Protect other streams separately. Search events can contain private text.

### Offline search cases

Run `make backtest ARGS="--agent-case retention"` for the synthetic control.
The real search argument check runs against fixed hits. No model, network,
application database or write tool is available. The only local write for
a reviewed case is its audit entry. The case checks handling of a scripted
choice. Use the conversation check below to exercise a second turn.

For a reported incident, use an explicitly authorized sanitized snapshot
or reproduce the problem synthetically. No conversation is exported
automatically. Obtain the complete values before clipping, preserve argument
types and missing keys, and replace identities and secrets consistently.
Use the [version 1 example and schema](../../apps/api/src/scripts/agent-replay.ts)
for the input, prior turns, instructions, scope, tool schemas, model replies,
ordered search calls, actual arguments, results with revisions, errors, answer
and labelled facts and citations. Mark a clipped case `truncated: true`.
It will fail as incomplete. A null expected query means the validator must
reject the call with `query is required` and perform zero lookups.

1. Check authorization for this workspace and run, including private ownership.
   Have a reviewer inspect the sanitized file. Use a dedicated operator account
   and a private `~/.knowledge-agent-replay/` directory (0700). Keep the
   following files owner-only (0600) outside the checkout.
2. Place the snapshot in `<workspaceUUID>-<runUUID>.json` and create an empty
   `access.jsonl` once. The reader appends the time, local UID, workspace, run
   and action for requested and accepted access. Preserve the audit file.
3. Beside the snapshot, place `<workspaceUUID>-<runUUID>.approval.json`
   with `workspaceId`, `runId`, `reviewer` (UUIDs), `sanitized: true`,
   `capturedAt` and `expiresAt` (UTC ISO timestamps), and `sha256` of the
   exact reviewed bytes. Expiry is at most 30 days from capture. The operator
   account is the trust boundary. The reader checks the local approval record
   offline. Arrange deletion of the snapshot and approval at expiry.
4. Run `make backtest ARGS="--agent-case <workspaceUUID>/<runUUID> --compare <workspaceUUID>/<candidateRunUUID>"`
   with two independently approved snapshots from the builds. The first
   mismatch exits nonzero without printing case text. For the retention
   control, `{}` fails with `Call 1 query missing`, a D2 citation fails with
   `Wrong citation` and “30 days” fails the expected “7 days” fact check.

### Replaying a conversation

Run `make backtest ARGS="--conversation retention-resume.json"` from the
repository root. The [synthetic case](../../apps/api/scripts/retention-resume.json)
runs offline. The provider requests a search for “retention” and answers
“7 days [S1]”. Expect two provider calls, one lookup and a citation to D1.
The runner saves the reply and source reference in memory, opens another
session and compares the follow-up prompt and answer with the uninterrupted
session. The follow-up must retain the fact and the refreshed source without
carrying over the search response. The second control sends `{}`. Expect
`failed tools 1/1`, `query is required` and zero lookups even though the
turn succeeded. Both controls must pass for exit code zero.

This exercises how the application handles a scripted choice. Evaluating a
live model’s choice requires a separate run. No provider credentials,
database or network access are needed for replay.

**Fixture format.** Start with the version 1 search case above. This runner
starts with empty `priorTurns` and `retainedFacts`. The two `replies` are the
text accompanying one batch of ordered search calls and the final reply
with inline labels. `answer` is the settled text and `citations` lists the
corresponding page IDs. Both turns must satisfy `expected.facts` and
`expected.citations`. A reply of “30 days [S1]” fails the fact check.
A correct answer pointing to D2 fails the citation check.

Add `resume` with the original attempt number, follow-up `input`, scripted
`reply` and `visible`, an array of currently permitted pages in the same
shape as search results. Supply fresh excerpts here. Removing D1 withholds
the earlier source and reply and fails the context check. The runner uses
the assistant’s tool loop, thread persistence mapping and history helpers.
The page list simulates authorization and retrieval.

For a reviewed incident, include `resume` **before** approval and use
`--conversation <workspaceUUID>/<runUUID>` with the same private files and
audit procedure as above. Use the activity call UUID for each search ID.
Match the workspace, run, attempt and call to the operator measurements.
Durations and counts describe the offline execution. Truncated or incomplete
evidence fails. The runner prints no case text and refuses `--out` for
reviewed cases. Only the built-in synthetic case accepts a result file.

**Compare two builds.** Use new file names. Relative paths start in `apps/api`.
Run the first command on the reference build and the second on the candidate.

```sh
make backtest ARGS="--conversation retention-resume.json --out /tmp/retention-before.json"
make backtest ARGS="--conversation retention-resume.json --out /tmp/retention-after.json"
make backtest ARGS="--compare-results /tmp/retention-before.json --compare /tmp/retention-after.json"
```

Matching runs print `Conversation results match`. Durations can vary. The
first difference exits nonzero. For example, removing the first query
produces `case 1, turn 1, call 1, expected retention, query missing`.

## One run per page at a time

Issue #1248. A run about one subject — `doc:<id>`, `mr:<id>`,
`connector:<id>`, anything in `agent_runs.subject_key` — never runs beside
another run on the same subject, whichever agents they are. A sentinel and a
cartographer triggered by one merge both get `doc:<id>`; the second is
accepted and stays `pending` until the first settles. It is never refused.

- **Where it is enforced.** The processor's guarded claim. Under
  `withSubjectLock(agentSubjectLockKey(ws, subject))` it counts other
  `running` rows on the subject and claims only at zero, so two workers cannot
  both count zero. A refused claim leaves the row `pending` and the job ends.
- **How the waiter starts.** When a run settles, success or failure, the
  processor re-enqueues every `pending` run on its subject, oldest first, under
  a fresh jobId (`AgentProducer.enqueueWake`). One wins the claim and the rest
  wait again. If that enqueue is lost, `relayPending` re-enqueues the row after
  10 minutes. There is no new timer.
- **Which runs have a subject.** Triggers, webhooks, mentions, memos, drift and
  test-suite runs always had one. A manual run on exactly one page now gets
  `doc:<id>`. A manual run over several pages, and every scheduled run, stays
  unscoped.
- **Unscoped runs keep the per-agent lock.** A manual start and the schedule
  sweeper count only this agent's unscoped runs (`subject_key IS NULL`), and a
  manual page run counts only this agent's runs on that page. So a curator pass
  over the workspace and a page run never block each other, and a second click
  on the same page and agent still answers 409 `in-flight`.
- **Why a run is waiting.** `AgentRunSummary.queuedBehind` names the run that
  is `running` on the subject and its agent. It is derived on read from the
  same rows the claim counts, and it is null when the reader may not see that
  run. The runs list shows it under a pending row.

Proposals from those runs are limited too. A page has at most one open agent
merge request; see
[05](../architecture/05-merge-review.md#one-open-agent-merge-request-per-page).

## Data model

| Table                       | Notes                                                                                                                                                                                                                                                                          |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ai_agents`                 | Sparse override of a built-in, or a workspace's own agent. Unique on `(workspace_id, key)`; a custom key may not shadow a built-in, or `resolve` would be ambiguous. Schedule columns live here rather than in a table of their own — a schedule _is_ a property of the agent. |
| `agent_runs`                | One background execution. `created_by` NOT NULL (above). `locale` frozen at enqueue, like `import_jobs.locale`. `findings` is `AgentFinding[]`.                                                                                                                                |
| `ai_providers.capabilities` | Admin-declared `AgentCapability[]`, overriding the model table. Same shape as the price overrides beside it.                                                                                                                                                                   |

## Modules

Five, following `import/` and `workflows/`:

- **`AgentCoreModule`** — registry + router, controller-free, loaded in both
  processes. Nothing in it may reach for anything the worker cannot load.
- **`AgentQueueModule`** — producer only, both processes.
- **`AgentWorkerModule`** — processor, executor, schedule sweeper. Worker only.
  Each agent is a runner `{ key, run }` in `agents/runners/<key>.ts`, filed in
  `AGENT_RUNNERS` (`agent-runners.ts`); `AgentExecutor` only opens the run's
  context, looks the runner up and stamps the run (#823). What every runner
  shares — the collaborators, `guidance`, `runScope`, `callModel` (the JSON
  call, or the tool loop with the contract on its last round) and `stopsPass`
  (a spent budget or a refused account ends the pass) — is the base class
  `AgentServices`, so the executor keeps one constructor.
  Which agents a person, a schedule or a trigger may start is `RUNNABLE_AGENTS`
  / `isTriggerableAgent` in `@knowledge/contracts`: the API reads them without
  loading worker code (`api-loads-no-agent-runner` in `make deps`), and
  `test/agent-runners.spec.ts` fails if one has no runner.
- **`AuthCoreModule`** — `AccessService` without the guards, re-exported by
  `AuthModule` so no existing importer changes.
- The admin write surface (`AiAgentsService`, `AgentRunsService`,
  `AgentTiebreakService`) lives in **`AiModule`**, API-only: editing an agent
  needs the plugin roster to validate a tool list, and the classifier needs
  `AssistantClient`.

The tiebreak is passed to `route()` as an **argument, not a DI token**.
`AgentCoreModule` is imported _by_ `AiModule`, so a provider registered there
would be invisible to the router — and the only implementation pulls
`DocumentsModule`. An argument makes the asymmetry explicit at each call site
instead of hiding it in module wiring.

## Routes

| Route                                  | Access | Notes                                      |
| -------------------------------------- | ------ | ------------------------------------------ |
| `GET /v1/ai/agents`                    | admin  | Effective roster: defaults ⊕ overrides     |
| `GET /v1/ai/agents/choices`            | viewer | Names and descriptions. `scope=ask` and `scope=agent` filter for chat, `offered` for interactive mentions and `all` for display names. |
| `GET /v1/ai/agents/runnable`           | editor | Names and keys of enabled manual runners |
| `GET /v1/ai/agents/:key/targets`       | editor | Eligible pages or repository connectors |
| `POST /v1/ai/agents`                   | admin  | A workspace's own agent                    |
| `PATCH /v1/ai/agents/:key`             | admin  | `null` on a field restores its default     |
| `DELETE /v1/ai/agents/:key/override`   | admin  | Reset a built-in                           |
| `DELETE /v1/ai/agents/:key`            | admin  | Custom only; built-ins reset or disable    |
| `POST /v1/ai/agents/route`             | viewer | Dry-run the router, with rejection reasons |
| `POST /v1/ai/agents/:key/run`          | editor | Runs as the caller, capped by their role   |
| `GET /v1/ai/agents/runs/active`        | viewer | Workspace count and optional activity page |
| `GET /v1/ai/agents/runs` · `/runs/:id` | viewer | Run activity and optional findings         |

Triggers, recipes, learnings and finding dismissal add routes of their own;
they are listed in [49 §Routes](49-agent-triggers.md#routes).
`POST /v1/ai/agents/runs/:id/findings/:index/add-term` (editor) turns a
glossarist finding into a glossary entry ([53](53-doc-quality.md)).

Agents are addressed by **key**, not id: a built-in has no row until it is
overridden, so it has no id to address. That means `workspaceId` always travels
in the body or the query, and the ACL source is `body`/`query` — no
`WorkspaceSource` resolver was needed.

## Web

A sixth and seventh tab on `/settings/ai` (sections since issue #182, at
`/settings/ai/agents` and `/settings/ai/runs`): **Agents** (roster, per-agent editor,
reset, capability warnings) and **Runs** (findings with links to the pages they
cite). Both follow `AiSkillsPanel`'s shape. The editor sends **only changed
fields** — sending an untouched one would turn a shipped default into an
override and freeze it against future releases.

## Scheduled project maintenance (#2250)

In **Settings → AI → Agents**, choose a project for each maintenance agent.
The project must be unrestricted and in the current workspace. Save the
project first to try **Run now**. Read the run's coverage, warnings and
findings before enabling writes. Manual runs only report. For unattended
operation enable the existing scheduler on the worker
(`AGENT_SCHEDULE_ENABLED=true`) and set the interval or local time on each
agent. A workspace has one schedule per agent. The post-publication reviewer
can continue to listen for `page.indexed` across the workspace independently.

The existing agent PATCH accepts `scheduleProjectId` and `scheduleAction`.
Omitting the action on a project change resets it to `report`. Only the
two documentation agents accept `propose`. Only the board agent accepts
`apply`. Set `scheduleMinutes` to 120 and `scheduleKind` to `interval` for a
two-hour pass. For a weekly pass use `weekly`, `scheduleWeekdays: [1]` for
Monday, a 24-hour `scheduleTime` and an IANA `scheduleTimezone`.

- **Fact checker** reads up to three cited HTTPS Markdown links per fragment
  through the workspace web policy. Links with credentials, query strings
  and internal document paths are excluded. A refusal cannot support a
  correction. The agent sends no page-derived search queries.
- **Documentation reconciler** uses the selected project's single enabled
  codebase connector. It opens the configured branch snapshot and supplies
  changed filenames between passes as leads (up to 5,000 tracked files and
  60 hints). Only a successful file read can substantiate an edit. Local
  checkouts and unpublished work are outside its view.
- Both documentation agents prioritize changed heads and rotate through
  other pages. A pass visits up to 24 candidates, stops after four grounded
  reviews, and advances through long pages in overlapping 30,000-character
  windows. A correction requires a unique passage and a matching evidence
  quote. The API opens a merge request against the reviewed revision. A
  person reviews the diff and decides whether to merge.
- **Board groomer** reads the project board and reviews open tasks in
  batches of 12. Each pass covers up to 240 tasks or 20 findings, then
  resumes next time. The first visible source page supplies evidence for
  short description corrections and additions to related or blocking links.
  Both task numbers must appear in the evidence. A dependency also requires
  explicit direction. The regular board writer checks versions and cycles.
  Ambiguous suggestions stay in the report. The agent cannot create or
  delete tasks, remove links or set status, title, release or parent.

The worker stages findings. The API checks the current project, enabled
schedule, owner, admin role, action and page head again before writing.
A disabled schedule stops further publication. The publisher claims a
ten-minute lease on completed runs from the last day. A recovered attempt
uses the existing proposal claim and task version checks. Open the run
again after publication to see applied task numbers and merge request links.
Coverage counts refer to one bounded pass. A missing source or a skipped
change needs a follow-up check.
