---
title: The assistant
section: Using the app
summary: A chat that answers out of the workspace, with tools bounded by the caller's own permissions.
route: /assistant
---

A chat grounded in the workspace. It answers from pages it actually read, and cites them.

If a reply pauses, **Working…** appears below the text. When the assistant
uses a tool, the status names the action. Open **Show steps** to review
what it has done so far.

## The tools it has

The assistant can search the knowledge base, read documents and explore the
page tree and graph. In Agent mode, editors can also move and reorder pages.
The selected model and the space left in its context window determine how
much tool output fits. The server caps calls per turn.

Two rules make it safe to point at real content:

- **The workspace is pinned server-side.** It comes from the request, not from anything
  the model produced.
- **Every tool call is re-authorized against the caller's session.** The model asking to
  read a document is not permission to read it — the same access check an HTTP request
  would face runs again. Prompt-injected instructions inside a page cannot widen what the
  assistant reaches, because the model never held the access in the first place.

## The other endpoints

| Endpoint | What it does |
| --- | --- |
| `/v1/assistant/ask` | the chat above — tools, citations, streaming |
| `/v1/assistant/review` | reads a page and returns issues with severities (also the MR sidebar's AI check) |
| `/v1/assistant/suggest` | drafting help inside the editor |
| `/v1/assistant/related` | related pages — **no LLM at all**, it reuses search |

That last row is worth noticing: "related pages" is a search problem, so it is answered by
search.

## Skills

Open **Apply skills** beside the document picker to choose a purpose and
[installed packages](/settings/docs/skill-packages). The purpose and handoff
recipient stay selected for follow-ups in the open chat. Pick packages again
for each message that needs them. Choose **Ordinary chat** to clear the purpose.

Their instructions and files are untrusted reference material. Ordinary chat
can still use [manual and learned procedures](/settings/ai/skills).
Selecting a skill never widens access.

## Providers

Which model answers comes from workspace AI settings, and a member can pin a specific
provider to their own thread. With `ASSISTANT_PROVIDER=none` the assistant is off and the
UI says so rather than failing at request time.

Configure everything at [Settings → AI → Configuration](/settings/ai/config).
