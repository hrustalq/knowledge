# 16 — Diagnosing assistant turns and agent runs

[Discovery #1855](https://github.com/hrustalq/knowledge/issues/1855) · 2026-12-19 · reviewed on [dev at fbf054ae](https://github.com/hrustalq/knowledge/tree/fbf054ae69cd16b130218a81f8a738c99e23e906)

**Recommendation.** Add one small outcome record per assistant turn or agent
attempt to the existing measurement stream. Give support a way to connect a
message or run to a request trace and see how it ended. A successful model
call can hide a failed tool, and HTTP 200 can hide a failed reply. This decision record
changes no runtime behaviour.

## How to investigate today

Start with the workspace, approximate UTC time, and either a thread and message
ID or an agent run ID. For a live request, keep the response `x-request-id`.
Keep message content out of the ticket. A request ID can come from the client and can repeat, so
check the workspace, route and time before attributing events.

| Evidence | Who can inspect it | What it establishes |
| --- | --- | --- |
| [Thread](../features/09-ai-assistant.md) at `GET /v1/assistant/threads/:id` | Owner and current read-only or cowork recipients with workspace access | Message IDs and times, saved tool names, labels when present, success flags, sources and the thread context meter. A share grants no page rights. |
| [Run](../../apps/api/src/ai/ai-agents.service.ts) at `GET /v1/ai/agents/runs/:id` and `/steps` with `workspaceId` | Workspace viewer subject to [run privacy](../../apps/api/src/ai/run-privacy.ts). Memo and restricted runs allow the owner or platform admin. Note runs remain owner-only even for admins in authenticated mode. | Run model, start, finish, status, warnings and final error. Page through steps by cursor for individual durations, outcomes and tokens where recorded. Usage totals cover the whole run. |
| [Usage logs](../../apps/api/src/ai/ai-usage.service.ts) at `GET /v1/ai/usage/logs?workspaceId=…` | Workspace admin. Members get their own totals at `/v1/ai/usage/me`. | Provider, model, input/output tokens, estimate flag, duration, tool count, error and thread ID. The log response omits the database's `agentRunId`. There is no turn or trace key. |
| [Measurements](../../packages/observability/src/backtest.ts) and process logs | Operators with file or log access | Match `traceId` across `http.request`, `ai.call`, `search.executed` and scoped warnings. The HTTP route can identify the thread. Check retrieval stage timings, hit counts and degraded legs. |
| [Admin errors](../../apps/api/src/admin/admin-errors.controller.ts) | Platform admin | The [Nest logger](../../apps/api/src/observability/nest-logger.ts) copies errors and fatal records to `ops_events` when enabled. Warnings alone leave no entry here. |

An operator can check a single HTTP trace without printing search text.
Set `FILE` to the relevant `ops-api-YYYY-MM-DD.jsonl` file, `WS` to the
workspace ID and `RID` to the request ID. Check adjacent UTC dates if needed.

```sh
jq -c --arg ws "$WS" --arg id "$RID" '
  select(.workspaceId == $ws and .traceId == $id and .traceId != "unscoped")
  | {ts, kind, durationMs, status, model, promptTokens, completionTokens,
     estimated, toolCallCount, ok, vectorHits, fulltextHits, degraded}
  | with_entries(select(.value != null))' "$FILE"
```

## Two local replays

A temporary Vitest harness used the real HTTP trace middleware, JSONL writer,
assistant client and usage service. It captured Prisma writes and agent step
inputs in memory. Provider replies, permissions, stored messages and search
backends were fixtures. Timings below illustrate the recorded fields. The replay
used no production traffic or live queue.

### A failed tool in run R

Under `withAgentRun`, the provider requested `search_knowledge` with an empty
argument object. The [read tool](../../apps/api/src/assistant/assistant-read-tools.service.ts)
returned `ok=false` before retrieval because the query was missing. It emitted no
search event or exception warning. The model then answered.

| In order | [Agent steps](../../apps/api/src/agents/agent-services.ts) | Usage writes for R | JSONL |
| --- | --- | --- | --- |
| Model, round 1 | 45 tokens, 1 ms | 40 + 5, OK, 1 tool requested | `ai.call`, OK, `unscoped` |
| Search tool | Failed, 0 ms | None | None |
| Model, round 2 | 62 tokens, 0 ms | 55 + 7, OK, 0 tools requested | `ai.call`, OK, `unscoped` |

The run total is 107 tokens. Only the step shows which tool failed. Check
the run row separately for the final outcome. The [processor](../../apps/api/src/agents/agent.processor.ts)
records an uncaught run error there, logs a warning and guards settlement by
attempt. Its step log is best effort and stops at 2,000 entries per execution.
The [run context](../../apps/api/src/ai/agent-run-context.ts) attributes usage
but opens no job trace. Never group unrelated `unscoped` events together.

### A resumed thread T

1. An earlier call used 13 tokens. For the follow-up, [turn preparation](../../apps/api/src/assistant/assistant.service.ts)
   reads up to 65 saved messages for ordinary pane chat and excludes the new
   user message. With 64 prior messages of 200 characters, an 8,000-token
   window and 10,000 characters already allocated, [history selection](../../apps/api/src/assistant/chat-history.ts)
   retained 15 and left 3,000 characters spare. The transcript page size
   does not determine the prompt. Recent page excerpts require fresh access.
2. On the follow-up trace, `ai.call` (60 + 4 tokens) preceded
   [`search.executed`](../../apps/api/src/search/search.service.ts) (one vector hit,
   zero full-text hits, full-text degraded, 1.15 ms), then `ai.call` (80 + 6)
   and `http.request` (200). The [meter](../../apps/api/src/assistant/context-meter.ts)
   showed 86 tokens for the last call. The turn used 150. All three usage
   rows carried T. Neither the selected history count nor the turn boundary
   can be recovered reliably from those rows.
3. On a separate streamed follow-up, the provider threw. Usage marked the call
   failed with estimated tokens and a null error code. The [controller](../../apps/api/src/assistant/assistant.controller.ts)
   warned and sent an SSE error with status 503 and empty `requestId`.
   The response header still had the trace ID and HTTP still reported 200.
   A failure before `finishTurn` can leave only the user's message. A client
   abort can also leave a partial reply and an OK usage row.

## Gaps in order of diagnostic value

1. **Did this turn or attempt finish?** Concurrent turns share a thread. Agent
   attempts share a run. A lost stream frame can remove the only visible
   final error. Joining by timestamp is ambiguous even with complete billing.
2. **Where did the time go?** The [tool loop](../../apps/api/src/assistant/assistant.client.ts)
   saves tool outcomes on completed replies without durations or round IDs.
   Reads can overlap. Search timings lack a tool invocation ID, and a
   pre-search rejection produces no retrieval record. Adding durations can
   double-count time.
3. **What context survived?** A saved answer and its last-call meter cannot
   explain which history was clipped, how many pages were refreshed or which
   retrieval fell back.
4. **Was work repeated?** The SDK allows one retry for ordinary chat inside
   one measured call. Actual transport attempts are unknown. BullMQ gets one
   attempt per job. The [stale sweeper](../../apps/api/src/agents/agent-schedule.sweeper.ts)
   increments the run's attempt for a new job. Steps and usage lack that
   number, so totals can span attempts.

## Smallest useful change

Start with gap 1. Echo the HTTP trace ID in streamed errors. Bind the stored
user message ID to the turn’s model and search events so even reused request
IDs can be disambiguated. Keep it absent for failures before the first save.
Open a fresh job trace around each claimed agent execution. Emit one typed,
best-effort completion event through `emitBacktest` on success, failure,
cancellation or supersession. Include only time, workspace ID, trace ID,
thread ID and user/reply message IDs when available **or** run ID and attempt,
elapsed milliseconds, outcome, a bounded error code, and tool and failure
counts. Include the first failed built-in tool name when known. Group custom
tools under a fixed label. A missing event means unknown, including after a
worker crash. The persisted run remains authoritative.

This lets operators find the existing call and retrieval measurements without
duplicating billing or adding a store. Defer exact usage-row joins, per-tool
timings, history counts and SDK retry instrumentation. Test two overlapping
turns, a recovered tool failure, a streamed error and a requeued run. Each
must resolve to the right outcome without guessing by time.

**Access and retention.** Keep raw files operator-only. Support receives
only the necessary fields after checking workspace and thread or run access,
including private runs. Never forward raw JSONL or step payloads. Search
events contain queries and result IDs. Non-web tool arguments, step output
and upstream errors can contain private text even when clipped. Construct
the new event from an allowlist, excluding raw routes, prompts, queries,
URLs, arguments, results, credentials, exception text and stacks.

`OPS_JSONL_ENABLED` defaults on. The writer starts a new file each day in
`LOG_DIR` (default `logs/`) and does not expire old files. Set a 30-day
maximum for new diagnostics and verify removal before rollout. If backtests
need longer history, strip diagnostic fields and events from retained copies.

Stdout lifetime depends on the deployment. The worker's
[retention sweep](../../apps/api/src/observability/ops-retention.sweeper.ts)
covers only `ops_events` ([`OPS_EVENTS_RETENTION_DAYS`](../../apps/api/src/config/env.ts), default 30 days).
Messages, steps and billing follow their own database lifecycles. Steps cascade with run
deletion and usage can outlive a run.
