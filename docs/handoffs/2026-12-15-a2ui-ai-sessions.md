# Handoff — A2UI for AI sessions

**Branch**: `feat/a2ui-package` (off `dev`, commit `feat(a2ui): …`)
**State**: phase 1 done — the `@knowledge/a2ui` package exists and passes every
gate. **Nothing is wired into the assistant yet**: no API prompt, no stream
frame, no web rendering, no Dockerfile copy. This file is the map for phase 2.

---

## What A2UI is, in one paragraph

[A2UI v1.0](https://a2ui.org) is a generative-UI protocol: an agent describes an
interactive view as JSON — a flat list of catalog components plus a reactive
JSON data model — and the client draws it with its own native components. Four
agent→renderer messages (`createSurface`, `updateComponents`,
`updateDataModel`, `deleteSurface`) and one renderer→agent message (`action`,
sent when a component with `action.event` is clicked, which becomes the next
turn). Declarative data only; no code ever crosses the wire. The docs ship as
markdown at `https://a2ui.org/<path>.md` (`concepts/overview`, `concepts/messages`,
`concepts/data-binding`, `concepts/actions-and-functions`, `guides/client-integration`,
`guides/agent-integration`, `guides/defining-a-catalog`); the v1.0 basic catalog
is `https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json`.

Today Knowledge has a hand-rolled mini version of this: the `render_component`
tool (`apps/api/src/assistant/assistant.tools.ts:324`) produces
`AssistantUiBlock { component: 'graph'|'activity'|'search', props }`
(`packages/contracts/src/ai/index.ts:64`), persisted in
`assistant_messages.ui_blocks`, drawn by
`apps/web/src/entities/assistant/components/GenerativeUiBlock.vue`. A2UI is the
same idea done as a protocol: data model + bindings + two-way inputs + actions.

## Phase 1 — what exists (read these first)

`packages/a2ui` — one buildless package, two export doors:

```jsonc
"exports": {
  ".": "./src/core/index.ts",                  // Node-safe: API imports this
  "./protocol" | "./pointer" | "./functions" | "./catalog" | "./validate"
  | "./surface" | "./compile" | "./skill": "…/src/core/<module>/index.ts",
  "./components": "./src/components/index.ts"  // Vue only: web imports this
}
```

- **`src/core`** — zero npm deps, no `.vue` reachable, imports itself by package
  name (`@knowledge/a2ui/surface`). Each module is its own folder because
  dependency-cruiser's `local` type cannot tell a self-reference from a relative
  import when both sit in one folder (`packages/a2ui/.dependency-cruiser.cjs`).
  - `protocol/` — the v1.0 wire types (`A2uiMessage`, `A2uiComponent`,
    `A2uiSurfaceState`, `A2uiActionMessage`, bindings `{"@path": …}` / `{"@call": …}`,
    list template `{path, componentId}`).
  - `pointer/` — RFC 6901 read / immutable write (`null` deletes a key, per v1.0).
  - `functions/` — `resolveDynamic()` and the basic-catalog `@call` functions
    (formatString/Number/Currency/Date, pluralize, required/length/numeric/email/regex,
    and/or/not, openUrl stub, `@index`). **Every formatter takes an explicit
    locale** (`ctx.locale`) — the API passes one, the web passes vue-i18n's.
  - `catalog/` — `knowledgeCatalog` = basic subset (`Text`, `Column`, `Row`,
    `List`, `Card`, `Divider`, `Button`, `TextField`, `CheckBox`,
    `ChoicePicker`, `Tabs`, `Icon`, `Image`) + `Graph`, `Activity`, `Search`.
    `KNOWLEDGE_A2UI_CATALOG_ID`. Closed vocabulary: unknown prop is refused.
  - `validate/` — `validateComponents(components, catalog, { requireRoot, knownIds })`
    → `{ componentId, message }[]`.
  - `surface/` — the engine: `applyMessage(s)`, `resolveComponentProps`,
    `resolveChildren` (list template expansion with per-item scope),
    `setSurfaceValue`, `boundPath`, `componentAction`, `eventActionMessage`.
  - `compile/` — `compileAgentTurn(output, { surfaceId, catalog?, catalogId? })`
    → `{ prose, messages }`; parses `<a2ui>…</a2ui>` JSON blocks, accepts
    shorthand (`{components, dataModel}` or a bare component list), validates,
    throws `A2uiCompileError { issues: string[] }` (issues are written to be
    sent back to the model for a retry).
  - `skill/` — `catalogInstructions(catalog, { surfaceId })` generates the
    model-facing prompt block from the catalog (component signatures + the
    `<a2ui>` wire example and rules).
- **`src/components`** — Vue: `A2uiSurface.vue` (props `messages` / `surface` /
  `surfaceId` / `locale` / `components` registry override; emits `action`),
  `A2uiNode.vue` (resolves props, wires bound props via `onUpdate:<prop>` and
  clicks via `onAction`), `injection.ts` (`useA2ui`, `A2UI_RENDER`),
  `A2uiChildren.ts` (functional child renderer — breaks the node↔container
  cycle), `registry.ts`, `basic/*Node.vue` on `@knowledge/ui` primitives.
  **`Graph` / `Activity` / `Search` are NOT in the registry**: the app passes
  `{ Graph: GraphView, Activity: ActivityFeed, Search: SearchWidget }`.
- Tests: `packages/a2ui/test/core.spec.ts` (engine, functions, validation,
  compiler), `test/imports.spec.ts` (core self-reference + exports map, the
  thing depcruise cannot check).

Wiring already done: root `.dependency-cruiser.cjs` excludes `packages/a2ui`
(like `packages/ui`), `@knowledge/a2ui: workspace:*` in `apps/web/package.json`,
`bun.lock`. Read `packages/a2ui/README.md` for the usage sketch.

**Gates run green**: package `typecheck` / `lint` / `depcruise` / `vitest` (17),
`bun run depcruise:packages`, `@knowledge/web typecheck`, `lint-conditionals`.
`node` loading `@knowledge/a2ui` from source works (type stripping).

## Decisions taken (and why)

1. **No official SDKs.** `@a2ui/web_core` is ~11 MB unpacked, pulls `lit`,
   `@preact/signals-core` and **zod 3** (repo is zod 4), and there is no
   official Vue renderer; `@a2ui/agent` adds `antlr4ng`. We ship the v1.0 wire
   subset in-repo: types + engine + validator + a direct-JSON inference format
   (model writes `<a2ui>…</a2ui>` JSON, not the Express DSL). If the DSL is
   wanted later, that is a new inference format in `skill/` + `compile/`.
2. **Catalog lives in the package, not `packages/contracts`** — the user asked
   for one encapsulated `a2ui` package; the rule "a closed catalogue lives in
   `packages/contracts`" is satisfied in spirit (one value read from both
   sides), revisit only if `contracts` must re-export it.
3. **Domain components are app-supplied** — a package may not import an app
   (`packages-import-no-app`), so the catalog declares `Graph`/`Activity`/`Search`
   and the web passes their Vue components into `A2uiSurface`'s `components`.
4. **`A2UI_CONTAINER_PROPS` / `weight`** — `weight` was dropped from v1 (the
   renderer does not implement flex weights and the catalog must not promise
   what nothing draws). `Tabs` is in the catalog and drawn by the package;
   `Modal` is not (not implemented).
5. **`Action.functionCall`** — only `openUrl` runs locally (`A2uiNode` calls
   `window.open(..., 'noopener')`); everything else goes through
   `action.event` → the next turn.

## Phase 2 — the wiring (what to do next)

### A. API (`apps/api`)

1. Add `"@knowledge/a2ui": "workspace:*"` to `apps/api/package.json`
   (`bun install` — watch the `typescript` lockfile flip; see Gotchas).
2. **Prompt**: append `catalogInstructions(knowledgeCatalog, { surfaceId })` to
   the assistant's system prompt where the pane-only tools are described
   (`apps/api/src/assistant/assistant.service.ts`; `render_component` lives in
   `assistant.tools.ts:91` `PANE_ONLY_TOOLS`). `surfaceId` = `thread.id` so a
   follow-up turn updates the same surface.
3. **Compile**: on the final answer, run `compileAgentTurn(answer, { surfaceId: thread.id })`.
   On `A2uiCompileError`, either retry the model once with `err.issues` or emit
   the prose and a `{ type: 'status' }`/log — decide and document. Note
   `assistant.service.ts` persists the final message content; the A2UI blocks
   must be stripped from `content` (that is `turn.prose`).
4. **Stream frame** (`packages/contracts/src/ai/index.ts:587`): add
   `| { type: 'a2ui'; messages: A2uiMessage[] }` — but contracts cannot import
   a2ui types yet (see Decision 2), so either (a) add `@knowledge/a2ui` as a
   dependency of `apps/web` + `packages/contracts` is avoided by typing the
   frame's payload as `unknown[]`/a small structural type, or (b) re-export
   the A2ui types from `packages/contracts/src/ai/index.ts` (type-only import
   is a workspace-package edge packages may have — check depcruise: contracts
   has `core`/`contracts-has-no-runtime-deps` only for npm deps, a
   `@knowledge/*` type import might trip `packages-import-no-app`? no; verify
   with `bun run depcruise:packages`). Regenerate `make api-client` +
   `make docs-reference` after DTO changes.
5. **Persistence**: `assistant_messages.ui_blocks` is `Json` — store A2UI as
   blocks in it to avoid a Prisma migration: extend `AssistantUiBlock` with a
   surface variant carrying the wire messages (e.g.
   `{ component: 'surface', props: { surfaceId, catalogId, messages } }`) or a
   new `a2ui Json @default("[]")` column (**migration → ask first**). The
   existing `GenerativeUiBlock.vue` already switches on `component`.
6. **Action turn**: a click must become the next turn. Add
   `a2uiAction?: A2uiActionMessage` to `PostAssistantMessageRequest`
   (`packages/contracts/src/ai/index.ts`) or a `POST /v1/assistant/threads/:id/actions`;
   the server appends the action (name + resolved context) as the user-visible
   turn and re-prompts on the same `surfaceId`. Reuse the existing
   `@Access('viewer', 'assistant-thread')` and thread ownership checks
   (`AccessService.requireOwnThread`).
7. **Retire `render_component`?** Keep it for now — `Graph`/`Activity`/`Search`
   are in the A2UI catalog, so the model has two ways to ask for the same
   view. Plan: once A2UI is on in production, drop the tool (and its
   `MAX_UI_BLOCKS` cap in `assistant.service.ts:125,1402`).

### B. Web (`apps/web`)

1. `apps/web/src/entities/assistant/components/ChatMessage.vue` — render
   `A2uiSurface` wherever a surface block sits in `blocks`; pass
   `:locale="locale"` (from vue-i18n) and
   `:components="{ Graph: GraphView, Activity: ActivityFeed, Search: SearchWidget }"`.
   Load it lazily via `lazy.ts` (`LazyGenerativeUiBlock` is the precedent) so the
   renderer does not enter the chat's initial chunk; mind the web bundle budget
   (`make check`).
2. `@action` handler in the store (`apps/web/src/entities/assistant/model/assistant.store.ts`)
   → the action turn endpoint from A.6.
3. The `ui-block` stream frame handling in `assistant.store.ts` must also
   accept the new frame (`{ type: 'a2ui' }`) and hold the in-flight messages
   for the streaming turn (`streamingBlocks` in `ChatMessage.vue`).
4. No i18n strings are needed — everything a surface shows comes from the
   agent's data model. The package has no message catalogue; if one is added
   later, follow `packages/ui/src/messages` and merge it in
   `apps/web/src/shared/i18n/catalog.{en,ru}.ts`.

### C. Docker (needs the user's OK — CLAUDE.md "ask first")

Add two COPY lines to each image:

- `Dockerfile.api`: `COPY packages/a2ui/package.json packages/a2ui/` in the
  manifest stage, and `COPY packages/a2ui/ packages/a2ui/` in the build-closure
  stage (it joins `contracts`, `editor-schema`, `observability`, `workflow`).
- `Dockerfile.web`: the same two additions.

Nothing breaks at typecheck without them; the image fails. Verify with
`docker compose build api web` or at least a build of each Dockerfile.

### D. Tests / docs for the PR

- API: vitest for the prompt block presence, the compile-on-answer path, the
  error retry, persistence round-trip, and the action turn (owned-thread 404
  included).
- Web: Playwright in `apps/web/e2e/` — one streamed surface with a bound input
  and a button whose action posts the next turn.
- Feature doc `docs/features/<NN>-a2ui-surfaces.md` + `features.md` row +
  `docs/architecture/feature-map.md` row + `CHANGELOG.md` `[Unreleased]` entry.
- Open the GitHub issue first (`gh issue create`, label the type) and rename
  the branch to `<type>/<N>-a2ui-surfaces` — the current branch name carries no
  issue number because the work started before the issue existed.

## Gotchas hit in phase 1 (save the next agent the hour)

- **`bun install` flipped the `typescript` resolution** when a new workspace
  joined: `"typescript": "~6.0.2"` resolved to the `@typescript/typescript6`
  alias and `vue-tsc` died with `Failed to locate tsc module path from shim`.
  Fix: pin the Vue-side devDep as `"typescript": "npm:typescript@~6.0.2"`
  (real 6.0.3). After any `bun install`, check
  `git diff bun.lock | grep typescript` — the diff should only add your
  workspace, never rewrite the global `typescript` entry.
- **depcruise's `dependencyTypes: ['local']`** marks self-references as local.
  A "no relative imports in the core" forbidden rule therefore cannot be
  written in dependency-cruiser; it is `test/imports.spec.ts` instead. Also
  `to.module`/`moduleNot` and a top-level `module` are not valid rule keys in
  v18, and `allowed` entries accept only `{ from, to }` (no name/severity).
- **A `no-circular` in components**: `injection.ts` type-importing the
  registry type made a reported cycle (depcruise's `via` filter did not
  exempt it). The registry type now lives in `injection.ts`.
- **`functionQuality`** (repo eslint plugin) forbids conditional spreads
  (`...(x ? {x} : {})`) and `return cond ? obj : null` — build message objects
  imperatively; max complexity 20.
- **Vitest resolves `@knowledge/a2ui/*` through the workspace symlink**, not
  through tsconfig `paths` — `bun install` must have run after adding the
  package. Tests live in `test/` (not `src/`) so the core import rule does not
  apply to them.
- The package has no `vitest.config.ts`; defaults pick up `test/*.spec.ts`
  (node environment).

## Open questions for the user

1. Persist A2UI in `ui_blocks` (no migration) or a dedicated `a2ui` JSON
   column (migration)?
2. Action turn: extend `POST …/messages/stream` with `a2uiAction`, or a
   separate `POST …/actions`?
3. When to drop `render_component` in favour of the catalog's `Graph` /
   `Activity` / `Search` components?
4. Does the API also need an A2UI surface over MCP (`a2ui.org/guides/a2ui-over-mcp`)?
   Out of scope so far.
