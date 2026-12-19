# 18 — Optional reasoning and visible summaries in chat

[Discovery #1869](https://github.com/hrustalq/knowledge/issues/1869) · 2026-12-19 · [reviewed on dev at 7240c910](https://github.com/hrustalq/knowledge/tree/7240c9105720ed80c6290032a4521f2a7d4d9537)

**Recommendation.** Keep the existing model picker. On a verified model, let
the sender request extra reasoning for **one reply**. Show a collapsible
**Reasoning summary** only when the provider supplies displayable summary
text. Keep it in the sender’s tab, separate from tool steps and the saved
answer. Pilot this in private assistant chat with OpenAI Responses. It has
a dedicated summary event and the SDK is already installed. This record
changes no runtime behaviour.

## Which providers can show progress?

A model can spend tokens reasoning without ever returning a summary. The
endpoint matters even for the same model. These are documented capabilities
on the review date. The last column describes what Knowledge would need.

| Provider and protocol | Control on supported models | What the stream can show | Decision for chat |
| --- | --- | --- | --- |
| [OpenAI Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create/) | `reasoning_effort` | Answer and tool calls. Usage can count reasoning tokens. A count supplies no summary text. | Existing transport. Offer effort alone only on tested routes, with ordinary progress. |
| [OpenAI Responses](https://developers.openai.com/api/docs/guides/reasoning) | `reasoning.effort` and independently `reasoning.summary: "auto"` | [`response.reasoning_summary_text.delta`](https://developers.openai.com/api/reference/resources/responses/streaming-events/) for an opted-in summary | First candidate. The installed SDK has the event types. Chat needs a Responses adapter and tool continuation. |
| [DeepSeek Chat](https://api-docs.deepseek.com/guides/thinking_mode/) and [Responses](https://api-docs.deepseek.com/guides/responses_api/) | Chat supports `thinking.type` and `reasoning_effort`. Responses takes effort. | Chat’s `reasoning_content` and Responses’ `reasoning_text` carry raw reasoning. Responses accepts a summary request without generating one. | Exclude both from display. Defer opt-in with tools. Chat requires replay of prior reasoning on requests carrying tools, which the streamed loop discards. |
| [Claude Messages](https://platform.claude.com/docs/en/build-with-claude/thinking) | Adaptive thinking with `display: "summarized"` | Only `thinking_delta` text from a verified summarized block. Exclude signatures and redacted blocks. | Needs a native adapter that preserves required blocks for tool continuation. |
| [Gemini Interactions](https://ai.google.dev/gemini-api/docs/thinking) | `thinking_level` and `thinking_summaries: "auto"` | Text in `thought_summary` deltas. A signature can arrive alone. | Needs a native adapter. Ignore images and signatures for display. |
| [Configured gateways and local servers](../../packages/contracts/src/ai/index.ts) including GenAPI, OpenCode and OpenCode Go | Depends on the exact route | An upstream model name gives no guarantee that a proxy preserves summary semantics. | Default to ordinary chat until the route passes the same checks as a direct provider. |

## What chat does today

[AssistantClient](../../apps/api/src/assistant/assistant.client.ts) uses Chat
Completions. Its streaming path reads prose, fragmented function calls and
usage. [AssistantService](../../apps/api/src/assistant/assistant.service.ts)
emits a `thinking` status before any model output. At tool start the
[store](../../apps/web/src/entities/assistant/model/assistant.store.ts) moves
preceding prose into [ThinkingTrail](../../apps/web/src/entities/assistant/components/ThinkingTrail.vue).
That text is ordinary narration. Relabelling it as a provider summary would
mislead readers and miss models that reason without calling tools.

A temporary Vitest replay exercised `runWithToolsStream` and the real
[context meter](../../apps/api/src/assistant/context-meter.ts) with synthetic
SDK chunks, a stub search tool and in-memory usage capture. No provider or
production data was used.

- In two rounds, extra reasoning and signature fields reached neither the
  callbacks nor the next request. The callbacks received “Checking.”, the
  round boundary, search start and finish, then “Answer.” Only “Answer.”
  came back as final content. The usage records totalled **121 tokens**
  (40 + 12 and 60 + 9). The meter showed **69**, the latest call.
- Stopping after the extra fields arrived but before prose or usage left
  no tool trace. Estimated output was zero. Upstream spend was unknown.
- A literal `<think>` fixture in ordinary content passed through as prose.
  Never infer a summary from markup. Exclude routes that mix private traces
  into prose from the pilot. The current reader cannot guarantee separation
  for arbitrary compatible servers.

## How to opt in

Keep the thread pin for choosing a model. A persistent effort setting would
also affect cheap follow-ups and could surprise another participant. Offer
**Reason more for this reply** off by default, with a warning that it can
take longer and cost more. Reset it on send or a model or thread change.
On models with fixed reasoning, model selection suffices. Where only effort
is supported, say that a summary is unavailable. Send one optional flag on
the streaming request. The server chooses a supported effort above the
default and requests summaries only where available. Leave ordinary turns
unchanged, including any reasoning the model already does by default.

Check effort levels, summary support and tool continuation separately for
the resolved endpoint, protocol and model. The [model list](../../apps/api/src/assistant/model-list.ts)
exposes limits and prices. The [agent capability table](../../apps/api/src/agents/model-capabilities.ts)
covers tools, JSON and vision. Neither can authorize display. Start with a
server allowlist and recheck after [routing and pin resolution](../../apps/api/src/ai/ai-config.service.ts)
on every turn. Hide the control for unknown routes and shared chats. If a
pin goes stale, omit unsupported parameters and report that the normal
settings applied. If the provider rejects the option, show the error and
offer a manual retry with default settings. Never silently upgrade the model
or replay the turn.

## One proposed streamed reply

The sender asks “When does the support desk close?” with extra reasoning
enabled. The [POST stream](../../apps/api/src/assistant/assistant.controller.ts)
keeps its existing [frame contract](../../packages/contracts/src/ai/index.ts)
plus one optional `reasoning-summary` frame. Selected frames below omit
payload fields unrelated to display.

| Frame in arrival order | What the sender sees |
| --- | --- |
| `user-message` (U), `status` (thinking) | The saved question, waiting status and Stop. |
| `reasoning-summary` (round 1, part 1, “Checking ”), then “support hours.” | One collapsed **Reasoning summary**. Expanding it shows “Checking support hours.” |
| `tool-call` (search_knowledge, started → finished), `sources` | A separate search step and source. The tool count increases once. |
| `reasoning-summary` (round 2, part 1, “Checking the time zone.”) | A new paragraph in the same disclosure. Its open state stays put. |
| `delta` (“The desk closes at ”), `delta` (“17:00 UTC.”) | The answer streams below both controls. |
| `done` (message A, context) | A replaces the provisional answer. The summary remains available locally for this view. |

Map provider item and summary indexes to parts within each model round.
Append deltas in order. Skip the duplicate text in completion events. Scope the
buffer to this request and U, then A on success. Ignore late frames. Render
bounded plain text with a keyboard-operable disclosure. Announce phase
changes once. Keep summary text out of markdown, citations, generated UI,
draft edits and tool execution. With no summary, omit the disclosure entirely.
Old clients can ignore the new frame and still use `done`.

## Stop, resume and retention

- **Switch chats and return during generation.** The store retains each
  running view and its Stop control. Reattach to the same buffer. On
  completion move the summary out of the live buffer before `done` clears
  it, only if that view is still active. Discard it on leaving the completed
  view, sharing, access loss or sign-out.
- **Stop or disconnect.** Closing the response aborts the provider request
  and prevents the next serial tool from starting. Work already underway
  may finish. Drop the summary immediately. Preserve the existing save
  rule for partial prose, UI blocks, a prompt or a successful write. A
  summary alone must leave only U. On error, show the error and discard
  provisional text. A lost terminal frame does not establish failure.
- **Reload or open another tab.** The fetch stream has no replay cursor.
  Read the [authorized thread](../features/09-ai-assistant.md) again with
  `GET /v1/assistant/threads/:id` and
  reconcile on `assistant.turn.finished`. Show the saved answer, tools and
  sources if present. Never resend the POST automatically. That could repeat
  a write. No summary enters history, shares, forks, export, search, memory
  or a later turn’s prompt.
- **Continue a tool round.** For Responses use `store: false` and pass the
  required completed output items, including opaque encrypted state, with
  the matching function results in memory within this turn. Drop them at
  termination. Keep the existing tool allowlist, permission checks and
  budgets. Never reconstruct continuation state from display text.

Allow only documented summary text events on verified routes. Never solicit
private reasoning or expose hidden instructions, raw reasoning, signatures,
encrypted state or provider payloads. Treat even summaries as untrusted.
Before enabling a route, test for instruction and private-context leakage,
including split fragments. Buffer each bounded summary part on the server
for screening before forwarding any of its text. Omit the part on failure
or uncertainty and let the answer continue. Sanitize
errors before logging or recording usage because upstream exceptions can
echo request content. Keep diagnostics free of summary text.

## Cost and rollout checks

OpenAI [bills internal reasoning as output](https://developers.openai.com/api/docs/guides/reasoning).
It can consume the output limit before the answer begins. Reserve room for
the answer within the context window and cap total generation per call.
Surface an incomplete response if the limit wins. Map Responses input,
cached input and output to [usage accounting](../../apps/api/src/ai/ai-usage.service.ts)
once per call. Reasoning tokens are already part of output. Sum all rounds
for spend, keep missing counts estimated and preserve the pre-turn quota
check. Stop cannot guarantee a refund.

Before rollout, compare default and opted-in turns on the same model and
questions, with and without tools. Measure median and p95 time to first
summary, first answer text and completion separately, plus missing summaries,
timeouts, cancellations and cost per completed answer. Keep the configured
timeout. Test a rejected option, an empty summary, Stop before and after a
write, switching between two live threads and reload after losing `done`.
Require the default path to send unchanged requests and preserve the saved
answer in every supported client. The replay above establishes current
behaviour only. It supplies no live latency or price measurements.
