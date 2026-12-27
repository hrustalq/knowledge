# 11 — The web app's layers, modules and entities

## What this is

`apps/web/src` is organized by **layer**. Inside the `modules` layer it is
organized by **feature** (a module owns routes), and inside the `entities`
layer by **domain** (an entity owns the blocks, state and composables several
features share). dependency-cruiser enforces which folder may import which
(#566).

This replaces the by-file-type layout (`components/`, `pages/`, `lib/`,
`stores/`, `api/`, `router/`), where one feature lived in four trees and
nothing stopped features reaching into each other: `components/knowledge`
imported from nine sibling feature folders, and folder-level cycles such as
`knowledge` ↔ `merge-requests` and `assistant` → `merge-requests` → `ai` →
`assistant` went unnoticed because the old rules only knew about file-level
cycles.

> **Status.** As built (#566, PRs #591–#618). Every module has a
> `routes.ts` and `app/router` only spreads them and nests the records that
> cross modules; the shell reads modules through their `index.ts`; what
> modules share lives in `entities/`. Midway the design tightened —
> **modules never import each other**, and widgets sit above the modules —
> and the baseline went from 240 violations of the tightened rules to 4
> justified cycles. The UI kit and the page chrome have since left the app for
> `@knowledge/ui` (#941, [below](#the-ui-package)), which took three of those
> cycles with it (see the baseline below).

## The layers

Left may import right, never the reverse — except that a widget never imports
a module either.

```
app → widgets → modules → entities → stores → shared → core        assets/ from anywhere
```

| Layer       | Holds                                                                                                                                                             | May import                                                         |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `app/`      | `App.vue`, the shell (sidebar, topbar, breadcrumbs, switchers, the settings shell), app-wide composables and providers, `app/router/`                             | everything below; a widget by its `index.ts`, a module by its `index.ts` or `routes.ts` |
| `widgets/`  | composite blocks `app/` mounts, one folder each: its own implementation, entities and `shared/`; module content arrives through slots and props                  | entities (by index), stores, shared, core — **never a module**     |
| `modules/`  | one folder per feature, each owning routes (the map below)                                                                                                        | entities (by index), stores, shared, core — **never another module**, never a widget |
| `entities/` | one folder per domain: the components, stores and composables two or more modules share (the entity test below)                                                  | another entity by its `index.ts`, no cycles; stores, shared, core  |
| `stores/`   | cross-cutting Pinia stores only (the list below)                                                                                                                  | shared, core                                                       |
| `shared/`   | business-agnostic: `api/` (the generated client bound to this app — schema and request core in `@knowledge/api-client` — and query helpers), `composables/`, `constants/`, `types/`, `utils/`, `i18n/` | core                                                               |
| `core/`     | pure TypeScript: no Vue, no Pinia, no DOM, nothing from `src/` outside `core/`                                                                                    | `@knowledge/*` packages only                                       |
| `assets/`   | static assets and global styles (`style.css`, `styles/`)                                                                                                          | —                                                                  |

The entry files stay at the `src/` root, above `app/`: `main.ts`,
`entry-client.ts`, `entry-server.ts`, `public-main.ts`, `entry-public.ts`,
`entry-public-client.ts`, `export-render.ts`, `sw.ts`. `index.html`,
`reader.html`, `server.js` and `vite.config.ts` load them by path. They reach a
module the way `app/` does.

Every layer may also import `@knowledge/ui`, the workspace package that holds
the shadcn-vue kit and the page chrome ([below](#the-ui-package)); `core/` has
no use for it, and `core-is-pure` refuses the Vue it would bring.

`core/` is for logic that has no reason to know about Vue or the browser:
parsers, diffing, matchers, state machines' pure halves. Logic the API needs as
well does not go here; it goes to `@knowledge/contracts`, which both apps
already import.

## A module

```
modules/<name>/
  components/   the module's components
  constants/    its constants
  model/        its composables, Pinia stores, services and api.ts
  pages/        its routed pages
  routes.ts     its routes, each page a lazy import() — read by app/router
  index.ts      what the shell mounts from it, if anything
```

- **Only `app/` and the entry files import a module.** The router reads its
  `routes.ts`; the shell reads its `index.ts` (the topbar's `NotificationBell`,
  the sidebar's project avatar). A module nothing in `app/` mounts has no
  `index.ts`. When two modules need the same thing, it is not exported from one
  of them: it moves down into an entity or a widget.
- **When one module must affect another,** it does not call it. It raises an
  event (`stores/events`' `lastEvent`, watched by the module that reacts),
  registers a callback with a cross-cutting store (`registerProjectScoped`,
  `onKnowledgeEvent`, below), or leaves the wiring to `app/` — the router nests one module's route
  inside another's record (`/settings/projects/:id/site` is `publishing`'s page
  under `projects`' record, and access's Connect AI page is one of the
  `assistant`'s `/settings/ai` sections).
- **`routes.ts`** exports the module's `routes` (top-level records) and, if it
  has pages under the settings shell, `settingsRoutes` (children of
  `/settings`); `app/router` spreads them where the records stood. The router
  imports `routes.ts` directly rather than through `index.ts`: it imports every
  module, and an index would make the entry chunk depend on whatever it
  re-exports (below). `app-via-module-index` allows exactly these two files.
  The public reader has no router, so its `routes.ts` is `readerPage(state)`
  instead: the one lazy page for the view the server resolved (#1281), so a
  share link never downloads a published site's search, Ask or tree.
- **`model/api.ts`** holds the module's query keys, `apiQueryOptions` and
  mutation wrappers over the generated client. No hand-written HTTP: the
  `fetch(` ban and its allowlist in `apps/web/eslint.config.js` still apply.
- A feature store is `model/<name>.store.ts` (`templates.store.ts`), so it
  never collides with the plain helper of the same name (`templates.ts`).
- Folders a module does not need are not created. `help` carries one more,
  `help/docs/`: the articles, globbed by `registry.ts`, and the generated
  reference.

## An entity

```
entities/<domain>/
  components/   blocks other layers render
  model/        stores, composables, pure helpers of that domain
  index.ts      its public surface
```

- **The entity test.** A block, store or composable belongs in an entity when
  two or more modules use it, it owns no route, and it has a domain — it would
  have to change when that domain's rules change: `RichEditor`, the document
  tree row, the verification badge, the members composable, the templates
  store. With no domain it goes to `shared/`, or to `@knowledge/ui` when it
  is a UI primitive or page chrome. With one user it stays in that module.
- **`index.ts` is the only door**, for modules, `app/` and other entities
  alike. Explicit named re-exports; everything not exported is private.
- An entity may import another entity through its index (a document's owner
  is a person), never a module or `app/`, and entities may not form a cycle.
  Two entities that need each other are one entity, or share a piece that
  belongs further down.

## A widget

A widget is a composite block that `app/` mounts — above the modules, never
importing one. It is built from its own implementation, entities and
`shared/`; whatever a module contributes reaches it through slots and props
from `app/`. One folder per widget with an `index.ts`, imported only through it
(`widget-via-index-only`). `widgets/` is empty today: the page chrome that sat
there in phase 1 is domain-less and every module renders it, so it moved down
(to `shared/layout/`, and from there to `@knowledge/ui/layout`), and the person
chip and hover card have a domain, so they are `entities/person`. A shell block
becomes a widget when it is composed from more than one place in `app/`.

## The UI package

`packages/ui` is `@knowledge/ui` (#941): the shadcn-vue kit, one export per
folder (`@knowledge/ui/button`, `@knowledge/ui/dialog`, …), the page chrome
(`@knowledge/ui/layout`: `PageLayout`, `PageHeader`, `PageTabs`, `PageRail`,
`PageSubRail`, `PageState`, `PageScrollList`, `RailSection`), `cn`, the
hydration-safe media query, the palette (`tokens.css`) and the Tailwind theme
(`theme.css`). It exists so that a second app in this monorepo renders the same
buttons, dialogs and page shapes without copying them. The app shell
(`app/shell/`), entities and modules stay in `apps/web`.

The rule: **a component lives in the package when it has no domain. It imports
nothing from an app, and whatever an app must supply reaches it by prop, slot
or inject.** `packages/ui/.dependency-cruiser.cjs` enforces the import half
(nothing under `apps/`, no other `@knowledge/*` package); the package has no
store, no API client and no `@/` alias to reach for.

What an app provides to use it (`apps/web` does each of these, and
`packages/ui/README.md` spells them out for the next consumer):

| The package needs                                                    | `apps/web` supplies it in                                                              |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| its stylesheet, after Tailwind                                       | `assets/style.css`: `@import "@knowledge/ui/theme.css"`                                |
| its strings, `ui.*`, merged into the app's vue-i18n instance         | `shared/i18n/catalog.<locale>.ts` (member app), `public-main.ts` (reader)             |
| `RAIL_MEMORY`: which `PageRail` widgets are open, per surface        | `app/App.vue` provides `stores/layout`                                                 |
| `ERROR_TEXT`: what `PageState` says for a thrown value (optional)    | `app/App.vue` provides `errorMessage` from `shared/api/errors.ts`                      |
| a router; `meta.fill` on the route of every `canvas` page            | `app/router/` (the `RouteMeta.fill` type is declared in the package's `page-chrome.ts`) |
| a formatter where a component shows a date (`DailyBars`' `dayLabel`) | the caller passes one from `shared/utils/format.ts`                                    |

- **Strings.** The kit reads only `ui.*` keys, from
  `packages/ui/src/messages/{en,ru}.json`, and app code reads none of them. The
  package's `messages.spec.ts` fails a kit file that reads any other key, an
  unread key, and a Russian catalogue that differs from the English one in
  keys. A string the app also needs (`common.cancel`) exists twice on purpose.
- **Tailwind.** `theme.css` carries `@source ".."`. Tailwind scans the
  consumer's tree, not its dependencies, so without that line a class used only
  inside the package is missing from the built CSS.
- **Relative imports.** Files in the package import each other relatively,
  which every other workspace package is forbidden to do
  ([01](01-entrypoints-modules.md#buildless-workspace-packages)). It is safe
  only because Vite is the sole consumer: no Node process may import
  `@knowledge/ui`.
- **Indexes.** A kit folder's `index.ts` may declare (`buttonVariants`), so it
  is not covered by the side-effect-free plugin below. The move changed no
  chunk: the production bundles before and after were byte-identical.

## Indexes are side-effect free, and the build is told so

An `index.ts` (module, entity or widget) holds only named re-exports from its own
files: an ESLint rule on `src/{modules,entities,widgets}/*/index.ts` refuses anything
else, `export *` and a declaration of its own included. A Vite plugin in
`vite.config.ts` marks those files `moduleSideEffects: false`, which lets the
bundler bind an importer straight to the files it uses.

Without the plugin, an index costs every importer everything it re-exports:
the bundler assigns chunks by reachability, and a component with a `<style>`
block or a CSS import cannot be tree-shaken out of a re-export. Measured on
this tree: one unused re-export of the workflow graph editor grew the entry
chunk from 765K to 930K JS, and routing three pages through one index grew
their chunks by 7–21K. With the plugin both cost 0. The declaration ban is
what keeps it that way: an index that declares something is included whole by
whoever uses that declaration, eager re-exports and all (a lazily loaded dialog
declared in an index put 57K back into the entry chunk).

A component that loads on demand is declared as
`defineAsyncComponent(() => import('./X.vue'))` in its folder's
`components/lazy.ts`, and the index re-exports that.

## The import rules

| Rule (`.dependency-cruiser.cjs`)                                                                                                         | Fails on                                                                                               |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `modules-import-no-app`, `entities-import-no-module`, `widgets-import-no-module`, `stores-import-only-shared`, `shared-is-business-agnostic` | any import pointing left in the layer line, and a widget importing a module                            |
| `no-module-to-module`                                                                                                                    | `modules/a/**` importing anything in `modules/b/**`, index included                                    |
| `app-via-module-index`                                                                                                                   | `app/` or an entry file importing a module file other than its `index.ts` or `routes.ts`               |
| `entity-via-index-only`, `entity-via-index-only-outside`, `widget-via-index-only`                                                        | anything outside `entities/a/` (`widgets/a/`) importing a file there other than `index.ts`             |
| `no-entity-cycles`                                                                                                                       | entity `a` imports `b` and `b` imports `a` (or a longer ring), at folder level                         |
| `core-is-pure`                                                                                                                           | `core/` (specs aside) importing anything in `src/` outside `core/`, any package with `vue` in its name, or Pinia |

ESLint's `no-restricted-globals` refuses `window`, `document`, `navigator`,
`location`, `localStorage`, `sessionStorage`, `matchMedia` and
`requestAnimationFrame` in `src/core/**`, which covers the DOM half of
`core-is-pure` that an import graph cannot see.

`no-entity-cycles` uses dependency-cruiser's `scope: 'folder'`, so it sees a
ring of entities even when no ring of files exists (`a/x.ts` → `b/index.ts` →
`b/y.ts` → `a/index.ts`). A folder-level edge points at the folder of the
imported file, so it sees entities through their `index.ts`; a deep import into
an entity already fails `entity-via-index-only`.

The known-violations baseline (`make deps-baseline`) is shrink-only. It was
re-recorded in full twice: once by the move (phase 1), and once when the
module ban replaced `module-via-index-only` (renaming a rule re-keys its
entries; the only edges it added were three imports earlier phases had routed
through the `captures` and `notifications` indexes). It only shrinks from
here, and a new violation of an already-baselined rule still fails.

What is left in it is one cycle:

- `shared/api/api.ts` ↔ `shared/utils/format.ts`: `format` reads the
  request's locale from `getLocale()`, and `api` keeps `relativeTime()` as a
  wrapper over `formatRelative` for its ~40 call sites. Both directions are
  calls inside functions, never at module evaluation. Moving those call sites
  to `formatRelative` and deleting the wrapper removes it.

Three more left with the kit (#941) and are tolerated by name in
`packages/ui/.dependency-cruiser.cjs`: in `badge`, `button` and `select` a
component imports its variants (or a sibling part) from its folder's
`index.ts`, which re-exports the component. This is how `shadcn-vue add` writes
them, and a hand edit would be overwritten by the next `add`. The import is
used at render time, never while the module evaluates.

## Cross-cutting stores

`stores/` keeps a store only when several modules **and** the shell read it.
Confirmed against the import graph on 2026-10-29:

| Store                              | Read by                                                                     |
| ---------------------------------- | --------------------------------------------------------------------------- |
| `auth`                             | 55 groups: every module, the router, `App.vue`, `entry-server.ts`           |
| `workspaces`, `projects`           | the shell, `entry-client.ts`, `entry-server.ts`, most modules               |
| `documents`                        | the page tree: shell, editor, import, connectors, merge requests, templates |
| `events`                           | `App.vue` (the WS connection), documents, merge requests                    |
| `layout`, `sidebar`, `sidebar-nav` | the shell, plus the page chrome and the editor                              |

Feature stores live in their module's `model/`, or in an entity's when several
modules read them (the templates store, the assistant's). Two cross-cutting
stores used to call feature stores by name, which `stores-import-only-shared`
forbids. Both now take registrations instead:

- **`projects.switchProject()`** awaits `rescope()` on every project-scoped
  store. `documents` is cross-cutting and stays a direct call; a feature store
  (templates, workflows, glossary) instead calls
  `registerProjectScoped(useXStore)` (from `stores/projects`) once, at the
  bottom of its own file, and `switchProject` rescopes whatever is registered
  alongside. What is registered is the store's definition, not an instance, so
  the set is the same for every request a server renders; a store whose module
  never loaded has no instance and nothing to rescope.
- **`events`** exposes the last event as reactive state (`lastEvent`). A
  reaction that belongs to a component watches it from a component that is
  mounted while the stream is connected: `notification.created` is handled in
  `NotificationBell` (in the shell's topbar, which renders whenever the stream
  does). A reaction that belongs to a store subscribes with
  `onKnowledgeEvent(listener)` at the bottom of its file, because it has to run
  whether or not a component is mounted: the assistant store reconciles
  `assistant.turn.finished` for a thread the tab stopped watching.

## Where a new thing goes

| You are adding…                                         | Put it in                                                    |
| ------------------------------------------------------- | ------------------------------------------------------------ |
| a page                                                  | `modules/<m>/pages/`, routed from `modules/<m>/routes.ts`    |
| a component one module uses                             | `modules/<m>/components/`                                    |
| a component several modules use, with a domain          | `entities/<d>/components/`, exported from its `index.ts`     |
| a component several modules use, without a domain       | `@knowledge/ui` if a second app would render it too (`packages/ui/src/layout/` for page chrome, its own folder for a primitive), else `shared/` |
| a composite block the shell mounts                      | `widgets/<w>/`, exported from its `index.ts`                 |
| a component the shell mounts from a module              | the module, exported from its `index.ts`                     |
| a shadcn-vue primitive                                  | `packages/ui/src/<name>/` (`bunx shadcn-vue add <name>` from `packages/ui` writes there; fix its `cn` import, [`conventions.md` Gotchas](conventions.md#gotchas)) |
| a composable for one feature                            | `modules/<m>/model/`                                         |
| a composable several modules use, with a domain         | `entities/<d>/model/`                                        |
| a composable with no domain (`useCopy`)                 | `shared/composables/`                                        |
| a feature store                                         | `modules/<m>/model/`, or `entities/<d>/model/` if shared     |
| a store the shell and several modules read              | `stores/` (and this doc's list)                              |
| an API call                                             | `modules/<m>/model/api.ts` (or the entity's), over the generated client |
| pure logic for one feature                              | `modules/<m>/model/` (or `constants/` for tables of values)  |
| pure logic with no domain                               | `core/`                                                      |
| logic the API needs too                                 | `@knowledge/contracts`                                       |
| a UI string                                             | `shared/i18n/messages/{en,ru}.json`, both locales            |
| a string a `@knowledge/ui` component shows              | `packages/ui/src/messages/{en,ru}.json` under `ui.`, both locales |

## The entity map

From what modules shared when the ban landed (77 files), checked against the
import graph as each entity was extracted. A row marked **done:** says where
its files went when that differed from the plan; the rest moved as listed.

| Entity           | From                                                                                                                                         |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `document`       | **done:** MarkdownView, DiffView, page-refs, glossary (+ the glossary store and GlossaryCard), embeds, thread-anchors, page-source, the verification badge/bar/ui/tone with WorkItemChips, OwnerPicker, tag-options, ActivityFeed, TreeRow/TreeBranch (the reader's site tree draws with them), the export dialog (also as `LazyExportDialog`) and format picker. DocumentCanvas went to `merge-request`, GenerativeUiBlock and DocumentPickerWidget to `assistant` |
| `search`         | **done:** use-search, app-search-source, SearchWidget with its filters, panel, results and facets, SearchSheetFrame, FacetFields; the reader and the documents search page read them. SearchSheet, ChatSearchWidget and search-ui.store stay in documents |
| `person`         | **done:** UserChip, UserCard, UserAvatar (out of `widgets/`: they read the members composable), use-members and use-agent-names, the actor helpers split out of `mr-ui`, AvatarPicker, [QuestionnaireForm](#questionnaire-form-2033) |
| `project`        | ProjectDestination, ProjectOverridesNote, project starting points and BlueprintTreePreview shared by new projects and the personal setup review |
| `merge-request`  | **done:** MergeRequestList, MergeRequestCard, MergeRequestReview (shared with Assistant Chat), ThreadCard, CommentComposer, mr-ui and DocumentCanvas. ThreadCard uses `agent-learning` for the teaching dialog. |
| `rich-editor`    | **done:** RichEditor with its extensions, nodes, menus and dialogs, CollabDraftBadge, use-collab (behind `loadCollab()`), editor-streams, working-copy, use-embed-status, use-attachments, ImportStepper/ParseProgress; the module keeps EditorPage, ImportPage, the import wizard parts, CollabPresence/CollabStatus, EditorAiPanel and use-working-copy; page-source went to `document` |
| `api-operation`  | **done:** the operation embed/picker/ref/index/endpoint, ApiReferenceView and TestFixtureView (lazy), ApiChangesPanel, ApiDriftCheck, the try console and suite runner they open, api-spec, api-block-rows, schema-tree, use-operation, use-api-reference; the module keeps its pages, the fixture editor rows and QaEnvironments |
| `agent-learning` | TeachAgentDialog, shared by review threads and the assistant settings panel |
| `assistant`      | **done:** ChatPane, ChatRail, ThreadDialogs and the transcript, composer and pickers they render, thread-label, the assistant and feedback stores, AnswerFeedback, SourceChip, citations (the reader loads it through `loadCitations()`), GenerativeUiBlock and DocumentPickerWidget (out of documents); the module keeps the AI settings panels and AssistantPage |
| `template`       | the templates store, SaveAsTemplateDialog                                                                                                    |
| `access`         | access's PageAccessDialog, RequestAccessCard, mention-access + the client table re-exported from `@knowledge/contracts/clients`                                                                   |
| `connector`      | **done:** ConnectorRail, ConnectorList with ConnectDialog/ConnectorSetupDialog and the connection steps and pickers they open, connection-providers, oauth-tab, setup-machines, use-connections-wait. UsedByRail and ComponentDeclarationNotice went to `code` (#609) |
| `insight`        | insights' PageInsightsRail, QualityRail, ProjectAnalyticsSection, QualityDistribution, scoreTone, usePageView                               |
| `notification`   | WatchButton                                                                                                                                  |
| `capture`        | CaptureOriginParts, clientLabel, repoAtCommit                                                                                                |
| `workflow`       | **done:** WorkflowRail, the workflows store, workflow-ui. graph-theme went to `graph`, which since took the graph view too: GraphView (also as `LazyGraphView`), GraphCanvas, KnowledgeGraph, GraphControls, GraphTimeSlider, graph-model, graph-time, use-graph-time |

`DailyBars` and `AiEmptyState` have no domain and moved to `shared/ui`, which
is now `@knowledge/ui`.

### Questionnaire form (#2033)

Import `QuestionnaireForm` from `@/entities/person` and mount it when a signed-in
person opens setup. Omit `context` for a personal attempt or pass
`{ workspaceId, projectId? }` for a scoped one. Mounting calls the
[private attempt API](06-auth-acl.md#private-questionnaire-attempts-2032)
to start or resume the pinned publication. The component emits
`reviewed(id, revision)` after the server accepts a review and `skipped()`
after Explore closes the attempt. Neither event passes answers or applies
settings. The host owns navigation after either event.

The renderer follows publication order and groups adjacent questions
in each section. The first selected goal is the priority until the person picks
another. The short list uses catalogue relevance, retains required and
answered tools, and expands to all tools on the active path. Review and
validation use the shared evaluator. Only the private draft and conflict
comparison include inactive edits. Skip moves past an optional section
without clearing it. A null cursor after the last section reopens review.

Writes are serialized against acknowledged revisions. A stale write reads
the same attempt again and pauses for a choice per difference, including
clears and depth. Choosing the saved version throughout requires no write.
After a lost response, Retry recognizes a committed Explore or a matching
review. Switching context keeps unfinished writes and conflicts in memory
until the form unmounts. Returning checks access to the original attempt
before showing any answers. A missing attempt ends recovery. Drafts stay
out of browser storage and the shared query cache.

Run `bun run --filter @knowledge/web test:e2e questionnaire.spec.ts`.
The Playwright worker serves a production build on an isolated loopback
port, mounts the public entity export and intercepts the attempt and
[optional AI review](06-auth-acl.md#one-time-onboarding-ai-review-2057) APIs.
The goals step offers optional help when a provider is available.
Inside a selected workspace the tools step can also suggest an interest.
`OnboardingAi` uses the route's workspace or the local attempt's workspace.
The panel shows the provider, model and exact selection before each send.
Editing requires a new preview. Declining discards the text and selection.
The text stays out of autosave. **Add to my draft** saves only the
[confirmed proposal](06-auth-acl.md#accepting-a-proposal-2058) and resumes
autosave with the returned revision. The dialog uses the questionnaire's
language even if it differs from the account preference.

### Personal entry (#2039)

A signed-in person following a Profile or enabled personal Notes link can
choose **Continue to destination** or open the questionnaire. The router
checks registration and required verification first. It accepts only
personal routes at `/setup/personal`, preserving the query and fragment.
Continue refreshes the session and runs the normal destination guards.
An invitation uses the same offer after acceptance, with a fresh
[recipient and destination check](06-auth-acl.md#workspace-invitations-2023) on Continue.
Retry repeats that check and keeps setup dismissed. OAuth consent, site
sign-in and ordinary navigation inside the app bypass the offer.

Reading private attempt summaries creates nothing. Continue dismisses
the offer for this visit. Confirming **Don’t ask again** saves a
[private account preference](06-auth-acl.md#personal-setup-offer-2039)
across devices. It leaves the questionnaire untouched. Cancelling writes
nothing. **Explore on my own** closes just that attempt. A later visit can
offer a fresh start or resume a newer draft.

Completed attempts and plans awaiting approval, applying changes or
needing attention suppress automatic offers. The questionnaire stays
available from Profile and workspace setup, including after a decline.
If summaries are unavailable, navigation continues without the offer.

### Built-in setup (#2034)

Choose **Personal setup questionnaire** in Settings → Profile or on the
workspace setup screen, even when workspace creation is unavailable.
`PersonalQuestionnaire` opens the personal form only on request, after the
session and verification guards. The dialog keeps the underlying page,
URL, selected workspace and unsent workspace name intact. Closing returns
focus to the opener. Wait for **Saved** before leaving to resume on another
device. **Save for review** opens the [recommendation preview](#recommendation-review-2037)
and leaves an editable private attempt. **Explore on
my own** closes it as skipped, including when every question is unanswered.
Neither choice changes settings, creates shared content or starts a connection.

| Section | Quick | Guided |
| --- | --- | --- |
| Welcome | Choose the interview language and depth | Recommended, with the same local language switch |
| Intentions | Multiple goals, one priority | Same |
| Context | — | Collaborators and optional responsibilities |
| Experience | — | Relevant domains only, five concrete levels per domain |
| Working style | — | Discovery, Construction, freeform, import or blank |
| Capabilities | Up to three suggestions | Up to five suggestions |
| Ecosystem | — | Existing content and tools, without credentials |
| Collaboration | — | Team and meeting goals or working with others |
| Display and guidance | — | Theme, spacing and help preferences for confirmation |
| Review | Edit active answers | Edit active answers |

Both paths retain answered tools in the short list. **Browse all tools**
includes a name filter. Clearing a preference leaves it unanswered. The
priority goal comes first in the review and in the ordered goals answer.
Switching the interview language leaves the account language untouched.

Run `bun run --filter @knowledge/web test:e2e builtin-questionnaire.spec.ts`
against the production web build. The tests use the real routes and pinned
question data with intercepted session and attempt HTTP. Keyboard checks
include focus, one-column phone choices, editable review, retry, explicit
conflict comparison and returning to the original screen.

**Walkthrough evidence before the recommendation preview, 2026-12-27.** One headless Chromium run per cell
on the production build, measured by Playwright from activating the entry
through focus returning after review. Times include assertions and mock HTTP.
The script selects controls directly by accessible name or question ID and
uses keyboard input. It spends no time reading or deciding.

| Journey | English, 320 px | English, 1280 px | Russian, 320 px | Russian, 1280 px | Human design target |
| --- | ---: | ---: | ---: | ---: | --- |
| Quick, independent writer | 1107 ms | 885 ms | 810 ms | 908 ms | About 1 minute |
| Guided, software team | 1583 ms | 1468 ms | 756 ms | 603 ms | 3–5 minutes |

Quick prioritizes personal notes over publication, requests file import
and rejects Git. Guided prioritizes software development over team knowledge,
rates five domains, chooses Discovery and describes team review. A separate
Guided writer check sees writing and publishing, skips team questions and
restores a rating after switching depths. Explore preserves the unsent
workspace name and returns with an empty draft.

Finding one preference could require scanning up to 31 tools. Search now
narrows that list, and review omits unanswered tools while keeping an edit
button. Switching from Quick tools to Guided could bypass new questions
above the cursor. It now starts at the first newly available section.
No people were timed or interviewed. The human targets and prompt clarity
still need validation with readers in each language.

### Recommendation review (#2037)

After **Save for review**, Quick and Guided use the same page in the dialog.
**Edit answers** returns to the saved answers. Revisiting the preview keeps
manual edits, except when you explicitly change the corresponding answer.
Editing one ecosystem option preserves unrelated connection choices.
Returning to the preview still requires fresh confirmation.
Before applying, **Close preview** or Escape discards preview choices and
confirmations. Only the private questionnaire attempt persists.

- **Personal changes** explains suggested shortcuts and display choices.
  Rejecting a change leaves the existing setting alone. Hiding a shortcut
  keeps it out of recommendations without changing permission or disconnecting
  a service. A manually chosen browser theme takes precedence by default.
- **Shared changes** lets you name or skip a workspace before joining one,
  or a project in the current workspace. Availability and grants control
  which proposal you can confirm. The creator is the first member. Platform
  administrators can access a workspace without joining it.
- **Project contents** shows the permitted starting points and localized
  page tree from [project setup](../features/73-project-scaffolding.md#choosing-a-methodology-2036).
  Choose Blank to omit the contents or skip the shared change to omit the
  project. Confirm starter pages and conventions separately from the shared
  project. Construction works without
  Git remote access. A rejected tool stays out of the suggestions.
- **External consent** explains what a connection could disclose. Each
  available connection starts unchecked. Checking a box and confirming
  the selection previews intent only. No provider receives data or access.

`PersonalQuestionnaire` passes the route scope as the optional preview target
to `QuestionnaireForm`. The attempt stays personal even in a workspace.
`RecommendationReview` reads the accepted revision, personal preferences,
current availability and, for a workspace, local overrides, grants and
permitted blueprints. It uses the shared `recommendationsV1` evaluator with
active answers only. The API routes for saved recommendations continue
to evaluate the saved profile independently. The review reads again on
window focus and before confirming each group. A changed snapshot clears
confirmations. A failed check hides proposals and offers Retry.

### Applying confirmed changes (#2038)

Choose **Apply confirmed changes** after confirming the groups you want.
Until then, confirmations live in the open dialog. The final check compares
the review with the latest access, profile revisions and blueprint. The
[application API](06-auth-acl.md#confirmed-actions-2038) saves only the
selected changes. It creates a workspace or a project in an existing
workspace. A project and its starter pages commit together. Blank,
Freeform and Import create empty projects. Importing files is a later step.

Tool preferences apply to this workspace when one is selected, otherwise
to your personal defaults. Spacing and guidance apply to your personal
questionnaire and its results. A theme applies in the confirming browser
if the device preference is unchanged. When you reopen a saved result,
you can explicitly apply the saved theme on this device. Connection results lead to separate setup and
authorization. They never send your answers or issue credentials.

The review stays open with a status for each change. Follow a result link
to open it, or **Retry** or **Skip** an unfinished action. Reopen the
personal questionnaire to check progress, even after losing workspace
access. Opening or refocusing it checks current results without repeating
work. The latest completed setup opens its results first. Choose **Start a
new questionnaire** to begin again. If confirmation and the first status
check both time out, retry the status check, then retry each pending action
individually. If a choice changed in the meantime,
skip that action and review the new choice in a fresh questionnaire. A
completed action stays complete even if its destination becomes inaccessible.

Run the production walkthroughs above for the English and Russian review,
keyboard focus, changed access and unchanged resources. The HTTP fixtures
supply current capabilities and blueprints and track writes separately from
the private attempt.

## The module map

From the folders before the move (phase 1). `components/X` meant
`src/components/X`, a page `src/pages/<Name>Page.vue`. In each module a
`.vue` file went to `components/`, any other file to `model/`, and a subfolder
(`editor/extensions`, `editor/nodes`) whole under `components/`.

| Module           | From                                                                          | Pages                                                                                         |
| ---------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `documents`      | `knowledge`, `tree`, `graph`, `verification`                                  | DocumentsList, DocumentDetail, Search, Glossary, Conflicts, Activity                          |
| `editor`         | `editor`, `import`                                                            | Editor, Import                                                                                |
| `merge-requests` | `merge-requests`                                                              | MergeRequests, MergeRequestDetail                                                             |
| `assistant`      | `assistant`, `ai`                                                             | Assistant, AiSettings, `pages/ai`                                                             |
| `connectors`     | `connectors`, `code`, `chat-bots`                                             | Connectors, ConnectorDetail, ConnectorRun, ChatSettings, ChatLink, OauthLanding               |
| `api-reference`  | `api-reference`, `qa`                                                         | ApiSpecEditor, TestFixtureEditor, Qa, ApiSettings                                             |
| `workflows`      | `workflows`                                                                   | Workflows, WorkflowDetail, WorkflowRun, WorkflowBuilder, WorkflowWizard, WorkflowSettings     |
| `insights`       | `analytics`, `health`, `quality`                                              | Analytics, KnowledgeHealth                                                                    |
| `access`         | `access`, `security`, `profile`, `connect`, `people` (list and profile parts) | AccessControl, SecuritySettings, Profile, ProfileSettings, ConnectAi                          |
| `auth`           | —                                                                             | Login, Signup, ForgotPassword, ResetPassword, VerifyEmail, SsoComplete, Forbidden, SiteSignIn |
| `publishing`     | —                                                                             | SiteSettings, PublishingSettings, Exports, ReleasesSettings                                   |
| `reader`         | `public`                                                                      | `pages/public` (SharePage, SitePage, SiteWidget)                                              |
| `help`           | `docs`                                                                        | Docs, DocsArticle, `pages/docs`                                                               |
| `notifications`  | `notifications`                                                               | Notifications, NotificationSettings                                                           |
| `projects`       | `projects`                                                                    | Projects, ProjectDetail, ProjectOverview                                                      |
| `templates`      | `templates`                                                                   | TemplatesSettings                                                                             |
| `captures`       | `captures`                                                                    | Captures                                                                                      |
| `memos`          | `memos`                                                                       | Memos, MemoDetail                                                                             |

`reader` is the public reader (features 43–44): a second app with its own
entries (`public-main.ts`, `entry-public.ts`), its own catalogue and a
raw-`fetch` allowlist glob of its own. It started inside `publishing` and was
split out so that its entries import an index the member app never imports.

Added since #566 was filed, or missing from its map: `memos` (shipped in
v0.38.0, feature 68) is its own module; Search → `documents`; OauthLanding →
`connectors` (it lands connection OAuth, feature 69); NotificationSettings,
ProjectDetail/ProjectOverview and TemplatesSettings go with their namesakes.

Outside the modules:

| From                                                              | To                                                                                                        |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `components/layout` (minus `page/`), `SettingsPage`, `App.vue`    | `app/` (the shell; SettingsPage is the settings shell)                                                    |
| `components/layout/page/`, `components/knowledge/RailSection.vue` | `widgets/page/` in phase 1, then `shared/layout/`, now `@knowledge/ui/layout` (#941) — every module renders it |
| `people/UserChip`, `people/UserCard`, `merge-requests/UserAvatar` | `widgets/person/` in phase 1, now `entities/person`                                                        |
| `components/ui/`                                                  | `shared/ui/`, now `@knowledge/ui` (#941)                                                                  |
| `api/`                                                            | `shared/api/`                                                                                             |
| `i18n/`                                                           | `shared/i18n/`                                                                                            |
| `router/index.ts`                                                 | `app/router/`                                                                                             |
| `style.css`, `styles/`, `assets/`                                 | `assets/`                                                                                                 |
| `lib/` pure, no domain                                            | `core/`                                                                                                   |
| `lib/use-*.ts`, `lib/rx-vue.ts`                                   | `shared/composables/`                                                                                     |
| `lib/utils.ts`                                                    | `shared/utils/cn.ts`, now `@knowledge/ui/cn` (the shadcn-vue `utils` alias)                               |
| `lib/` with a domain                                              | that module's `model/`                                                                                    |

The per-file list for `lib/` is in the phase 1 PR description, which carries
the move script.

## Not in scope

- One app catalogue stays (`shared/i18n/messages/en.json`, `ru.json`); it is
  not split per module. The kit's own strings are the one part that left it.
- `core/` logic does not move to `@knowledge/contracts` unless the API needs it.
- No behaviour, design or URL changes ride on any phase of this.
