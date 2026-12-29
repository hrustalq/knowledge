# 92 — A2UI surfaces in the assistant

Issue [#1730](https://github.com/hrustalq/knowledge/issues/1730).

**Status: wired end to end on the API and the chat pane.** A turn can describe an
interactive view as declarative JSON, the chat draws it with the product's own
components, an input writes to the surface's data model, and a click sends the
action back as the next turn on the same surface.

## The problem

The assistant's generative UI was a hand-rolled, one-way mini-protocol. The
`render_component` tool (`apps/api/src/assistant/assistant.tools.ts`) emits
`AssistantUiBlock { component: 'graph' | 'activity' | 'search', props }`
(`packages/contracts/src/ai/index.ts`), persisted in
`assistant_messages.ui_blocks` and drawn by
`apps/web/src/entities/assistant/components/GenerativeUiBlock.vue`.

A block could show a view, but it could not carry data, bind an input, or send
anything back: the model could not ask the person to choose something inside the
view it had just drawn, and a follow-up turn could not change that view.

[A2UI v1.0](https://a2ui.org) is the same idea as a protocol: four agent →
renderer messages (`createSurface`, `updateComponents`, `updateDataModel`,
`deleteSurface`) and one renderer → agent message (`action`). Declarative data
only — no code crosses the wire, and everything the model writes is validated
against a closed catalog before a client sees it.

## The package

`@knowledge/a2ui` is one buildless package with two doors (`packages/a2ui`):

- **`@knowledge/a2ui`** (`src/core`) — Node-safe, zero npm dependencies: the
  v1.0 wire types, the JSON-pointer data model, the basic-catalog `@call`
  functions (every formatter takes an explicit locale), the closed
  `knowledgeCatalog`, the validator, the surface engine, the `<a2ui>` compiler
  and `catalogInstructions()` — the model-facing prompt generated from the
  catalog, so the two cannot drift.
- **`@knowledge/a2ui/components`** (`src/components`) — the Vue renderer
  (`A2uiSurface`, `A2uiNode`) and one node per basic catalog component, drawn on
  `@knowledge/ui`.

The catalog is the basic subset — `Text`, `Column`, `Row`, `List`, `Card`,
`Divider`, `Button`, `TextField`, `CheckBox`, `ChoicePicker`, `Tabs`, `Icon`,
`Image` — plus six Knowledge views,
`Graph`, `Activity`, `Search`, `MergeRequest`, `BoardTask` and `ProjectBoard`. These are the app's own entities, and a
package may not import an app, so the catalog declares them and the **web
registers their Vue components** through `A2uiSurface`'s `components` prop.

### Why no official SDK

`@a2ui/web_core` is ~11 MB unpacked, pulls `lit`, `@preact/signals-core` and
**zod 3** (the repo is on zod 4), and there is no official Vue renderer;
`@a2ui/agent` adds `antlr4ng`. The v1.0 wire subset the assistant needs is
~1,700 lines and has no dependencies, so it lives in the repo.

## The turn, end to end

1. **Prompt.** `catalogInstructions(knowledgeCatalog, { surfaceId: thread.id })`
   is appended to the system prompt of every chat-pane turn
   (`AssistantService.openTurn` → `withSurfacePrompt`). The surface id is the
   thread's, so a follow-up turn updates the surface already on screen instead
   of opening a second one. A team-chat turn (`runChatTurn`) is not taught the
   catalog: it has no pane to draw a surface in.
2. **Compile.** `AssistantService.finishTurn` → `compileSurface` splits the
   model's `<a2ui>…</a2ui>` blocks out of the answer, normalises the accepted
   shorthands and validates every component against `knowledgeCatalog`. The
   prose is what gets persisted as the message body and what the citations are
   settled against.
3. **A rejected block costs the view, not the turn.** `A2uiCompileError` is
   caught: the answer is stored with the block stripped (`stripA2uiBlocks`) and
   the issues are logged. There is **no second model call** — a retry would
   re-stream an answer the pane has already shown, and the prose alone still
   answers the question.
4. **Persist.** With no Prisma migration: the surface is one more entry in the
   existing `assistant_messages.ui_blocks` JSON array —
   `{ component: 'a2ui', surfaceId, messages }`, where `messages` is what that
   turn added (`createSurface`, `updateComponents`, `updateDataModel`). A turn
   that writes to an existing surface sends only its delta.
5. **Stream.** No new frame type: the block rides the existing
   `{ type: 'ui-block', block }` frame's shape and lands with the `done` frame's
   persisted message, which the client treats as authoritative. The store holds
   possible opening tags across deltas and hides unfinished blocks from both the
   answer and the thinking trail. If the turn stops inside a block, the compiler
   keeps the preceding prose and completed blocks. The pane eases bursts of
   visible prose over up to 180 ms. Reduced motion, Stop and the final message
   bypass that delay.
6. **Draw.** `GenerativeUiBlock.vue` (already lazy, via `lazy.ts`) dispatches a
   `component: 'a2ui'` block to `A2uiSurface`, passing `:locale` from vue-i18n
   and the app's `{ Graph, Activity, Search, MergeRequest, BoardTask, ProjectBoard }` registry.
7. **Fold.** A surface is the messages of every turn that wrote to it, in order
   — `ChatMessage.vue` concatenates them per `surfaceId` across the thread's
   messages. Only the **newest** turn carrying a surface renders it; earlier
   turns keep their prose. One surface, one live copy, one place to type.
8. **Action.** A click on a component with `action.event` emits an
   `A2uiActionMessage` (`name`, `surfaceId`, `sourceComponentId`, `timestamp`,
   resolved `context`); `A2uiNode` resolves the bindings, `A2uiSurface` emits it,
   and the handler chain `GenerativeUiBlock → ChatMessage → ChatTranscript →
   ChatPane` posts the next turn. `action.functionCall` `openUrl` is the one
   catalog function that runs locally.

## Project board views

Use the identifiers returned by `board_read` or `board_save`. A surface can include either component.

```json
[
  { "id": "item", "component": "BoardTask", "projectId": "550e8400-e29b-41d4-a716-446655440000", "taskId": 42 },
  { "id": "board", "component": "ProjectBoard", "projectId": "550e8400-e29b-41d4-a716-446655440000" }
]
```

The renderer resolves the project in the current workspace and loads live data through the reader's session.
Opening a row shows the same task sheet as the [project board](82-methodologies.md#project-board).
Editors can add tasks, move them, link sources or dependencies and split work from chat. A surface never
saves on render. The editor submits directly to the versioned board API. An Agent mode tool write also
refreshes open board views.

## The action turn

`PostAssistantMessageRequest` gained `a2uiAction?: A2uiActionMessage`, validated
by `A2uiActionDto` (`apps/api/src/assistant/assistant.dto.ts`) on the existing
`POST /v1/assistant/threads/:id/messages` and `…/messages/stream` routes.

- The transcript shows `content` — the component's `userMessage` when it
  declared one, else `Action: <name>` (`assistant.a2ui.action`, en + ru).
- The action's name and resolved context reach the model as **wrapped data** in
  the user turn (`wrapUntrusted(…, 'a2ui_action', 'a2ui')`, a new untrusted
  origin in `common/untrusted.ts`), ahead of that readable line. The values come
  from the surface's data model, which the person could edit, so they are DATA
  like any other.
- `@Access('viewer', 'assistant-thread')` and the thread ownership checks are the
  existing ones — no new route.

### Merge request review

Proposal, lookup and conflict resolution tools appear in the tool log.
When inviting someone to inspect, approve or merge a request, the assistant
can send `{"id":"root","component":"MergeRequest","number":42}` on the
thread's A2UI surface. The web app skips legacy tool-generated surfaces
such as `mr-42`. It resolves the number in the active workspace and shows
a single review row. Opening the popover loads the diff and permissions.
The card sends human clicks directly to the existing approval
and merge endpoints. Model-supplied actions cannot cast a vote.

## Limits and deliberate choices

- **Deltas, not snapshots.** Each turn stores only the messages it produced. A
  full snapshot per turn would put the whole surface in every turn's row
  (quadratic JSON on a long thread) and still needs the client to pick one copy
  to render. The client already holds the transcript, so folding costs nothing.
- **`render_component` stays.** `Graph`, `Activity` and `Search` are in the A2UI
  catalog too, so the model has two ways to ask for the same view. The tool (and
  its `MAX_UI_BLOCKS` cap) is retired in a follow-up once A2UI has shipped.
- **The catalog lives in the package**, not in `packages/contracts`: one value,
  read by the compiler and the prompt generator. `packages/contracts` imports the
  A2UI types **type-only** (`devDependencies`), which is why the wire types a
  message carries are the package's own.
- **No i18n catalogue in the package.** The host translates product controls
  and fallback action labels. Model-authored text comes from the surface.
- **Not `Modal`.** Not implemented, so not in the catalog.

## Out of scope

- Retiring `render_component` and `MAX_UI_BLOCKS`.
- A2UI over MCP (`a2ui.org/guides/a2ui-over-mcp`).
- The A2UI Express DSL inference format — the model writes JSON in an `<a2ui>`
  block; a DSL would be a second inference format in `skill/` + `compile/`.
- New catalog components beyond the subset above.

## Where it lives

| Piece | File |
| --- | --- |
| Wire types, engine, catalog, validator, compiler, prompt | `packages/a2ui/src/core/**` |
| Vue renderer and catalog components | `packages/a2ui/src/components/**` |
| Contracts: `AssistantA2uiBlock`, `a2uiAction` | `packages/contracts/src/ai/index.ts` |
| Prompt clause, compile, action grounding | `apps/api/src/assistant/assistant.service.ts` |
| Action DTO | `apps/api/src/assistant/assistant.dto.ts` |
| Untrusted origin `a2ui` | `apps/api/src/common/untrusted.ts` |
| Surface dispatch + domain registry | `apps/web/src/entities/assistant/components/GenerativeUiBlock.vue` |
| Folding, newest-only rendering, action emit | `apps/web/src/entities/assistant/components/ChatMessage.vue` |
| Action turn | `apps/web/src/entities/assistant/components/ChatPane.vue` |
| Wire body | `apps/web/src/entities/assistant/model/assistant.store.ts` |
| Image copies | `Dockerfile.api`, `Dockerfile.web` |

## Tests

- `packages/a2ui/test/core.spec.ts` — pointers, binding, functions, the surface
  engine, validation, the compiler, `stripA2uiBlocks`.
- `packages/a2ui/test/imports.spec.ts` — the core's self-reference rules and the
  exports map.
- `apps/api/test/assistant-a2ui.spec.ts` — compile, the rejected block, the
  team-chat exclusion, the prompt clause, the wrapped action.
- `apps/web/e2e/assistant-a2ui.spec.ts` — a route-mocked thread: the surface
  renders its bound input and button; typing and clicking posts a turn carrying
  `a2uiAction` with the resolved value; the reply's `updateComponents` updates
  the same surface; only the newest turn renders it. A paused stream checks
  that a split tag and partial JSON leave the rendered prose and height intact.
