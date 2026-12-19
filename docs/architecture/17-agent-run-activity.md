# 17 — Following one agent run

[Discovery #1859](https://github.com/hrustalq/knowledge/issues/1859) · 2026-12-19 · reviewed on [dev at 446cf4b9](https://github.com/hrustalq/knowledge/tree/446cf4b91d26d13244bc1912efa24987277b8bf6)

**Decision.** Keep the existing run page. Link to it directly after launch and
from each collapsed run row. Put the run outcome and the last recorded activity
together above findings. First restrict what the API sends to viewers. A more
prominent link today would also make tool arguments and results easier to find.
Apply this filter when serving the viewer. Preserve the underlying evidence
for diagnostics and collect separate, reproducible cases for backtesting.
This decision changes no runtime behaviour.

## How to find a run today

1. In **Settings → AI → Agents**, choose **Run now**. The
   [panel](../../apps/web/src/modules/assistant/components/AiAgentsPanel.vue)
   shows a confirmation and stays on Agents. The launch response already
   contains the new run ID, but the confirmation has no link.
2. Open **Runs** (`/settings/ai/runs`), identify the agent and relative
   creation time, expand its row, then choose **Open run**. The
   [list](../../apps/web/src/modules/assistant/components/AgentRunsPanel.vue)
   shows the newest 25 visible runs and ignores the next cursor. Similar
   launches are hard to distinguish. [Home](../../apps/web/src/modules/home/components/HomeAgents.vue)
   links directly to the running items it shows. An [agent notification](../../apps/web/src/modules/notifications/model/notification-ui.ts)
   with a run ID also links directly.
3. On [`/agents/runs/:id`](../../apps/web/src/modules/assistant/pages/AgentRunPage.vue),
   check the status at the top, then **Steps** below any findings. Follow
   **Load more steps** until there are no more pages before calling a row the
   last recorded step. Reload if an open run appears stuck.

## Two examples

These two manual launches were replayed in the local Vue client with Playwright
and Chrome. The API responses and WebSocket frames were fixtures. The times below
come from those responses, in UTC. The page shows relative run timing and
individual durations where present, but omits step timestamps. No production
traffic, live worker or provider was involved.

| Time | Run A · followed while active | Run B · followed through failure | Evidence |
| --- | --- | --- | --- |
| 12:00:00 | Queued | Queued | Run creation |
| 12:00:01 | Running | Running | Run start |
| 12:00:02 | Model call succeeded · 45 tokens · 800 ms | Warning | Step 1 |
| 12:00:03 | Search failed · 120 ms | Model call failed · 1 s | Step 2 |
| 12:00:04 | Model call succeeded · 62 tokens · 800 ms | **Failed** | A's step 3 and B's finish |
| 12:00:05 | **Succeeded** | — | A's finish |

Run A reproduces the sequence from [#1855](16-assistant-diagnostics.md#a-failed-tool-in-run-r)
with illustrative timings. Reloading while active restored all three steps
in order. A later success frame refreshed the header. In B, the warning and
failed model call remained after reload alongside the failure in the header.
Neither run had a final status row in Steps. **Use the run status for the
outcome.** B's model call was the last recorded work. The log alone cannot
prove which operation ended the run.

## Which gaps need new data?

**Navigation and presentation** can use the existing [run and step reads](../../apps/api/src/ai/ai-agents.service.ts).
Both take `workspaceId` at `GET /v1/ai/agents/runs/:id` and its `/steps` subresource.

- Use the returned ID for **Open run** after launch. Keep the row toggle for
  findings. Let people page back through older runs.
- Show the recorded time, outcome in words, duration and token count when
  available. Keep ascending step ID order across pages. The [step timestamp](../../apps/api/prisma/schema.prisma)
  records a write. Calls can overlap, so it cannot establish start order.
  Label creation, start and finish separately using the run timestamps.
- In a 201-step replay the header changed to **Failed** while only the first
  200 steps were visible. The failed tool at step 201 appeared after requesting
  the next cursor (the last step ID, `200` in this fixture). Reload returned
  to the first page. Offer **Show latest** that
  follows `nextCursor` to the end without moving someone reading earlier rows.
  Until then, label the history partial. Usage covers the entire run.
- A failed first steps request (simulated 403) and a successful empty read
  after a preflight failure both displayed “This run logged no steps.”
  Distinguish loading, unavailable with retry, empty while active and empty
  after settlement. A failure before the first call can leave zero steps.

**Live updates and missing events** limit what a viewer can infer.

- The list polls every five seconds while a listed run is pending or running.
  Detail has no interval. In the replay, `agent.run.started`, `agent.run.step`
  and terminal frames triggered fresh reads of the run and steps through the
  [live cache](../../apps/web/src/shared/api/live-cache.ts). The
  [processor](../../apps/api/src/agents/agent.processor.ts) sends no frame for
  a stage-only update. Delivery is [best effort](../../apps/api/src/events/events.publisher.ts).
  Refresh active detail on reconnect and offer a manual refresh.
- The [call wrappers](../../apps/api/src/agents/agent-services.ts) record
  outcomes after a call returns or throws. A worker can stop mid-call without
  leaving a row. Settlement clears the current stage. If the exact stopping
  point matters, record a safe operation code and start time for each call
  and link its outcome by ID. Mark an unmatched start as outcome unknown.
- [Each job gets one attempt](../../apps/api/src/agents/agent.producer.ts).
  The [sweeper](../../apps/api/src/agents/agent-schedule.sweeper.ts) can requeue
  a stale run under the same ID or fail it after retries run out. Neither
  path publishes a run frame. A new claim replaces `startedAt` and resets
  progress and warnings. Earlier steps remain. In a simulated requeue the
  page stayed **Running** until the next start frame. After reload two
  identical calls appeared together, with 90 tokens across both and only
  the last execution's two seconds in the header.
- The worker checks the attempt on writes, but the summary omits it and steps
  carry no attempt number. Step logging is best effort and stops at 2,000
  entries per execution without a truncation marker. Keep “last recorded”
  even on the last page. For reliable retry history, persist attempt
  boundaries and step attribution, signal truncation and publish recovery
  changes. Never infer retries from repeated names, time gaps or token totals.
  [#1855's proposed outcome event](16-assistant-diagnostics.md#smallest-useful-change)
  would help operators correlate traces. It cannot reconstruct missing steps
  or supply viewer history. Keep raw diagnostics operator-only.

## Detecting failures and backtesting fixes

The viewer timeline loses information needed for replay. Keep the existing
step records and measurements independent of the viewer response. In
particular, applying the viewer filter at capture time would discard evidence
of bad arguments, irrelevant results and wrong answers that look successful.

**What the report misses today.** I ran `make backtest ARGS=--report` against
an isolated JSONL file with the two successful `ai.call` events from the
example above. It reported **0/2 failed**. In a separate local check of the
[real search tool](../../apps/api/src/assistant/assistant-read-tools.service.ts)
with stubbed permissions and retrieval, `search_knowledge({})` returned
`ok=false` and “query is required” before any search. No `search.executed`
event could describe that failure. The [report](../../apps/api/src/scripts/backtest.main.ts)
counts failed model calls and empty searches but never reads agent steps.
[Feedback replay](../features/38-answer-provenance.md#phase-5--feedback-as-a-backtest-dataset-and-the-feedback-tab)
scores retrieval against labelled pages. Neither exercises the agent loop.

**What to measure on every attempt.** Extend the operator diagnostics in
[#1855](16-assistant-diagnostics.md) with one start and outcome per invocation,
including validation failures before dispatch. Join by workspace, run, attempt,
trace, model round and call ID. Record the build, prompt and tool schema
versions, provider/model, tool, required fields missing or invalid, bounded
error code, duration, result count, retries and final run status. Correlate
retrieval events by invocation ID. Count failures independently of the step
display cap. Report failed tools / calls, successful runs with failed tools,
repeated attempts and incomplete traces separately. For A, expect **1/1 tool
calls failed, 0/2 model calls failed, run succeeded**. Missing outcomes and
dropped events must be visible as gaps in coverage.

**What to keep for replay.** For a reported issue or a flagged trace, build
a versioned case for [#1856](https://github.com/hrustalq/knowledge/issues/1856).
Include a sample of apparently successful runs from opted-in workspaces.
Compare their answers with labelled facts or human feedback to find silent
errors that never triggered an exception. Use synthetic data
or an explicitly authorized, sanitized snapshot of the relevant input,
prior turns and retained facts, effective instructions, offered tool schemas,
caller scope, model replies, ordered calls with actual argument values, tool
results or errors, source revisions and final answer. Preserve missing fields,
types and references across calls. For approved captures, take the snapshot
before clipping. For past incidents with only a 2,000-character prefix,
mark gaps and build a synthetic reproduction. Never claim an exact replay
from partial evidence. Keep secrets out, restrict and audit access by
workspace and run, and expire diagnostic copies within the 30-day window
proposed in #1855. Keep reviewed synthetic regression cases separately.

| Offline check | Expected evidence | Regression to flag |
| --- | --- | --- |
| Replay the invalid call | Empty arguments, validation failure, zero searches, failure visible even after a successful reply | A clean report or a fabricated result |
| Replay the valid control | `{"query":"retention"}` reaches the search stub once and returns page D1 with “7 days” | Changed argument, missing or duplicate call, wrong source |
| Score the answer against the labelled fact | The answer cites D1 and retains “7 days” on follow-up | “30 days” or an unsupported citation even if every call succeeded |

The first two tool paths were checked locally. Answer scoring is proposed.
Run the same cases before and after a change with fixed provider replies,
stubbed external services and writes disabled. Diff the first divergent call,
arguments, result, retained facts and final assertions. A fixed reply tests
how the application handles a tool choice. To test whether a model chooses
the right tool, evaluate fresh replies separately against the same expectations.

## Viewer boundary

Keep the [workspace viewer checks](../../apps/api/src/ai/ai.controller.ts) and
[run privacy rules](../../apps/api/src/ai/run-privacy.ts) on every page of
results. In authenticated mode, memo and restricted runs admit their creator
or a platform admin. Note runs admit only their creator. Exclude hidden runs
from lists and counts, return 404 on direct reads and address private live
frames only to the creator. A run link grants no access to a source page.

Today the step response includes arguments, output and source IDs and titles.
The page shows arguments inline and in a tooltip, warnings as text and results
or errors in expandable sections. The run can also carry free-text errors.
Clipping to 2,000 characters or collapsing a section still sends the text.

For viewer activity, **allowlist response fields on the server** across list, detail
and steps. Send identifiers needed for navigation and ordering, status,
timestamps, safe stage and warning codes, step kind, approved built-in
operation labels, success flag, duration and aggregate spend or token counts.
Use generic labels for custom tools and unknown errors. Keep prompts, inputs,
arguments, outputs, raw warnings and exceptions, URLs and source metadata out
of activity responses and live frames. Keep findings separate and check current
page access before showing a citation. Test with sentinel text in every excluded
field and verify it is absent from network responses as well as the rendered page.
