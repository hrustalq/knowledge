# Conventions and gotchas

The full code-level rules and gotchas for this repository. Read the section for the area you are about to change
before you change it; [`CLAUDE.md`](../../CLAUDE.md) carries only the always-on subset and links here for the rest.
These sections were moved verbatim from `CLAUDE.md` — every rule, file name and issue number is the same. A rule
added here is added once, here, and summarised there only if it must hold in every change.

## Contents

- [Modules & processes](#modules--processes)
- [Data & migrations](#data--migrations)
- [API & errors](#api--errors)
- [AI & providers](#ai--providers)
- [Page permissions (feature 48)](#page-permissions-feature-48)
- [Entity keys & hierarchy](#entity-keys--hierarchy)
- [Vocabulary](#vocabulary)
- [Web](#web)
- [Gotchas](#gotchas)

## Conventions

### Modules & processes

- The house split is `*CoreModule` (services, controller-free, both processes) / `*QueueModule` (producer, both) / `*Module` (controllers, API-only) / `*WorkerModule` (processors, worker-only).
- Controllers pull `AccessService` and therefore the global `AuthModule`; **a controller-bearing module must never load in the worker.** When the worker needs a service, extract a `*CoreModule` and re-export it from the existing module so no call site changes.
- **The worker generates, the API publishes.** Anything that creates a page, opens a merge request or attributes an act to a person happens API-side, where a principal exists. The worker stages it and an API-side sweeper finishes it — which doubles as crash recovery.
- Any service injected into `McpService` must be **exported** by its module.
- **Every new MCP tool is filed in one toolset of `MCP_TOOLSETS`** (`@knowledge/contracts`, doc 78): the spec fails for a registered tool in none, and an unfiled tool is not offered. A toolset that names a `WorkspaceFeature` is that section's tools (`FEATURE_TOOLS` is derived), so there is no second list to join. A new playbook is a section in `mcp/skill-sections.ts` filed under its toolset, never a block in the core template of `skill.ts`; a step naming a tool renders only when `c.has(tool)`.
- Every MCP tool handler starts with its `guard.*(…, role)` call — the per-tool twin of `@Access`, same role as the REST route it mirrors. A new write tool also joins `WRITE_TOOLS` (`mcp-tools.ts`), which drives `readOnlyHint` and hides it from read-only keys; the spec fails if that list names a missing tool. An agent-memory write joins `CAPTURE_TOOLS` instead (disjoint from `WRITE_TOOLS`) and guards with `guard.captureWs` / `guard.captureDoc` — the only calls that lift a `capture` key to editor. `test/mcp-tool-acl.spec.ts` scans every registrar and fails a handler whose first `svc.*` call has no `guard.*` before it (bound, or passed as that call's argument), and fails an allowlist entry that no longer matches a real violation.
- **Every caller that creates a revision passes a `WriteAuthority`** (feature 79): `{ person: principal }` for a person's edit, which is held to the workspace's publish mode, or `internalWrite(reason)` for a merge, a connector sync or a proposal. Never pass `internalWrite` for something a person asked for directly. A route or MCP tool that reads a revision other than the current head, compares revisions or answers `asOf` is history: REST is covered when it names the revision through a `BRANCH_REFS` key or is marked `@History()`, an MCP tool calls `guard.history(…)`, and `history-audience.spec.ts` fails otherwise.
- An API key only narrows (`principal.apiKey`, enforced in `requireRole`). A non-GET route without `@Access` refuses read-only keys unless marked `@ReadKeyOk()`.
- A provider registered in a module that imports you is invisible — pass it as a call argument, not a DI token.
- Lift a shared helper into a leaf module rather than closing an import cycle.

### Data & migrations

- **No FK on `workspace_id`, `user_id` or assignee-style columns.** House policy: it is what lets the `AUTH_MODE=none` dev principal, which has no `users` row, own data.
- A **NOT NULL column on a populated table** needs a backfill, which `make db-migrate-new` cannot express. Use `prisma migrate dev --create-only`, hand-edit to nullable → `UPDATE` → `SET NOT NULL`. `20260907160044_projects_layer` is the worked example.
- Denormalize at write time **and backfill in the migration** — a feed that starts empty on the day its column shipped is not a feed.
- Resolve a denormalized column centrally (in the recorder) rather than at every call site, so a new call site cannot forget it.
- A classifier is **derived, never stored** (`notificationCategoryFor`, `activityKindFor`), with an inverse so filtering stays in SQL.
- No stored aggregate tables — a `Promise.all` of counts over rows that already exist. A cached copy is a second answer to the same question.
- A **partial unique index** (`WHERE read_at IS NULL`) is not expressible in Prisma: use `updateMany`-then-insert. A race duplicates a row at worst, and it self-corrects on read.
- Idempotency is a **single guarded statement** — `updateMany({where:{status}})`, `jsonb_set`, or `INSERT … SELECT … WHERE NOT EXISTS`.
- **A project-scoped listing resolves project → methodology → workspace** (feature 82). `projects.blueprint_id` is read only by `projectScope` (`projects/methodology-scope.ts`); a new listing of `page_templates`, `workflow_definitions`, `ai_skills` or `glossary_terms` filters with `scopeWhere(scope)` and drops shadowed names with `shadowByScope`, never its own `OR`. A methodology's rows are materialized once per workspace (`MethodologyMaterializerService`), never copied into a project. A page's level is `levelOf` at read time (`projectLevels` once per request), never a column.
- Content dedupe is **per-branch** (`@@unique([documentId, branchId, contentHash])`): a merge revision legitimately repeats the source head's content on the target branch.

### API & errors

- New routes need `@Access(role, source)` or they are authenticated-only with no workspace check. A new `WorkspaceSource` resolves `:id` → owning workspace **in PG before the handler runs**, so a cross-tenant id 403s.
- A route with no single workspace to resolve cannot use `@Access` — write an explicit assertion instead (`assertCanSeeUser`).
- Custom 4xx bodies use the **flat-extras pattern**: `ConflictException({statusCode, message, ...extras})`. `ApiExceptionFilter` hoists extras into `details`. **Never nest `details` manually.**
- Literal route segments must be declared **before** `@Get(':id')` — Nest matches in declaration order.
- A new JSON route carries **`@Returns('<contracts type>')`**: it type-checks the handler and gives the web client a typed response. `make api-schema` picks up a new name ([07](07-api-client-errors.md)).
- The web app calls the API only through the generated client (`api.*`, `fetchApi`, `apiQueryOptions`). A raw `fetch(` fails lint outside the allowlist in `apps/web/eslint.config.js`.
- Every new env var needs a **default**: `generate-openapi.main.ts` runs zod validation with no infrastructure.
- `AiUsageOperation` must gain a value for every new model call site.

### AI & providers

- Provider resolution is always `resolveFor(workspaceId, purpose, ...modelPins)`, **first usable hit wins**: thread pin → agent pin → purpose route → inline config → env. A pin names an `ai_models` row, never a provider; a provider is a connection, and off hides its models without touching a pin.
- Settings rows are a **sparse override of a code default**; `null` means inherit. An empty table must reproduce the previous behaviour exactly.
- A tool allowlist **intersects, never unions** — a settings row must not widen what a model can reach.
- Env is a **ceiling, not a default** where it clamps a workspace setting, and the UI must show both what is asked for and what applies. A silent clamp lies about the configuration.
- Check permission **on execution, not on offer** — a turn outlives a settings change.
- Enforce at the point of action, never in the prompt: a rule that cannot be enforced is a rule that lies.
- Operator-authored legacy skills are trusted text. **Package metadata and instructions, document content, fetched bytes and plugin output are always wrapped untrusted.**
- A citation rule is a prompt; the enforcement is `finalizeCitations` at the end of the turn. **Never trust a `[S#]` the model wrote** — a label the turn did not hand out is stripped and counted, and the stored text keeps the `[S#]` form (a bare `[2]` collides with prose and reference links). `assessAnswer` reads only what the harness observed; no model self-grading. Provenance is resolved **once per answer** by `ProvenanceService`, never per tool call.
- One SSRF filter (`common/safe-url.ts`) and one credential store (`ai/secret-box.ts`, AES-256-GCM, write-only over the API) — one implementation is the only safe number.
- There is **no cron** in this repo: no `@nestjs/schedule`, no BullMQ repeatables. Scheduled work is a due check inside a fixed tick, with back-pressure (never a second run while one is in flight). Every sweeper gets both from `Ticker` (`common/ticker.ts`): `every` in `onModuleInit`, `stop` in `onModuleDestroy`, and the public `sweep()` body wrapped in `exclusive`, never its own `setInterval` or `running` flag.

### Page permissions (feature 48)

- **Every method that returns pages takes a required `AccessScope`**, and every store read (`GraphService`, the fulltext provider) a required `DocumentAclFilter`. A system job passes `systemScope(workspaceId)`, which is greppable on purpose. The PG post-filter (`visibilityWhere`) is authoritative; the `aclNodes` stamps on the stores are only a prefilter.
- The visibility rule has three spellings in `permissions/access-scope.ts` (`canSee`, `visibilityWhere`, `visibilitySql`) pinned against each other in `permissions.spec.ts`. Change all three or none.
- A workspace-level route a guest may call opts in with `@Access(…, { guests: true })`, which promises the handler filters by scope.
- Output posted where others read it (a thread, an agent run, a group chat) is retrieved under `PermissionService.audienceScope`, never the author's scope alone.
- A refused page is a 403 `{ canRequestAccess, resourceType, resourceId }` for a member and a 404 for a guest. **Never put a title in either.**
- **A conditional or row-dependent route check is a named `@Policy`, never a `require*` call in a handler.** `@Policy` needs `@Access` on the same handler, the policy lives in `permissions/access-policies.service.ts` (or, when it needs a domain resolver, in the module that owns it) and delegates to the same `require*` method the handler used, so the refusal is unchanged. `test/controller-inline-acl.spec.ts` fails on a new inline call; its only exceptions are the free-text bank id and the llms-txt role probe.

### Entity keys & hierarchy

- An entity key is **canonical or it is a fork**. `normalizeEntityKey` (contracts) folds NFC, case and inner whitespace; `GraphService` folds again at the recorder and `assertCanonicalKey` throws at the edge writer. Fold **at the top of a write method**, never inside `createRelationEdge` — the guarded DELETEs read `targetKey` first, so folding later duplicates an edge per re-post.
- Folding cannot know `сервис:биллинг` and `service:billing` are one service. That is `EntityAlias`, resolved at **write** time so the graph holds one vertex and every walk is unchanged. Resolution is **one hop** — the guarded insert refuses anything that would chain.
- A relation type is normalized before the guard, never inside it: `normalizeRelationType` accepts `depends_on`, `Depends On` and `зависит_от`; `isAuthorableRelationType` stays exact-case.
- `documents.path` is `/rootId/…/selfId/`, **delimited at both ends** — that is what makes the cycle check `parent.path.includes('/' + id + '/')` and stops `/a/ab/` matching `/a/abc/`. Maintained app-side in `DocumentsService` only (every other writer routes through `createDocument`); a move shifts the subtree in **one** statement inside the same transaction.
- Hierarchy still does not enter the graph. Features 08/11 stand: it reaches the model through `list_document_tree` and breadcrumbs on tool results, not through a `PART_OF` edge, and `EMBED_RECIPE` is untouched so nothing re-embeds.
- A page created head-less behind a merge request (a capture, a chat save) carries `documents.pending_merge_request_id` until the merge. **Every new surface that enumerates pages applies `LISTED_PAGE` / `listedSql`** (`common/listed-page.ts`). It is not part of `visibilityWhere`: that decides who may open a page, and the page stays readable by id for its reviewer.

### Vocabulary

- A closed catalogue lives in `packages/contracts` when a form, a guard and a worker registry must agree — three consumers of one constant cannot drift.
- A closed vocabulary must not promise a value the code never emits.
- A declaration is not a fact: if a guard, a sweeper and the UI disagree about what is runnable, they must all read the same predicate.
- Longest pattern / longest term wins, wherever precedence is needed.

### Lint & typing

- Every workspace with source carries a real linter. Plain TypeScript packages (`packages/*`) run `oxlint -c ../../oxlint.json src/` (plus `test/` where a test directory exists) against the shared root config; web, admin and ui run ESLint and api runs its own `oxlint.json`. `@typescript-eslint/no-explicit-any` is an error in the shared config — type the response from `@knowledge/contracts` or a local interface instead of casting to `any`.

### Web

- Add custom ESLint rules in `packages/eslint-plugin/rules/` and register each rule in `packages/eslint-plugin/index.mjs`. Enable it as `knowledge/<rule-name>` in the ESLint config for the workspace that needs it.
- Use guard clauses for object-or-null returns, explicit object construction for conditional field groups, and plain `undefined` values for sparse Prisma patches. A short scalar ternary is fine; nested ternaries and `knowledge/no-complex-conditional` violations fail the root lint when their per-file/per-rule count grows beyond `scripts/conditional-style-baseline.json`. `no-unneeded-ternary` is an immediate error everywhere. After removing a legacy violation, run `make lint-conditionals-baseline`; the shrink-only target never admits a new one.

- In web, admin and UI production TypeScript and Vue scripts, keep modified cyclomatic complexity at 20 or below, control-flow nesting at four levels or fewer, and callback nesting at three or fewer. Prefer a guard clause when an exceptional case can return early. Extract a helper when you can name the distinct operation it performs. The shared ESLint settings live in `packages/eslint-plugin/function-quality.mjs`.

- `apps/web/src` is layered `app → widgets → modules → entities → stores → shared → core` ([11](11-web-modules.md) says where a new page, component, composable, store or API call goes). **A module never imports another module**: what two share is an entity (it has a domain) or `shared/` (it has none), and a UI primitive or page chrome with no domain is `@knowledge/ui` (`packages/ui`: the kit one export per folder, the chrome at `./layout`), and an entity is imported only through its `index.ts`. A widget is a block `app/` mounts and never imports a module. An index holds named re-exports only (the build marks it side-effect free). `make deps` fails a module-to-module import, a deep entity import, an entity cycle or an upward import.
- **A `@knowledge/ui` component never imports an app** (nor another `@knowledge/*` package, a store or the API client): what an app must supply reaches it by prop, slot or inject (`RAIL_MEMORY`, `ERROR_TEXT` in `packages/ui/src/layout/page-chrome.ts`). It owns its strings: `ui.*` in `packages/ui/src/messages/{en,ru}.json`, merged into each app's vue-i18n instance, and it reads no other key. Vite is its only consumer, so it alone among the packages uses relative imports ([01](01-entrypoints-modules.md)).
- **A control asks the API, never the role** (#1245): `usePermission('<resource>:<action>')` from `stores/permissions.ts` (a resource action takes its id; a workspace action may take another workspace's id), or `usePermissionsStore().allows()` outside a component. An admin-only route declares `meta.permission: 'workspace:admin'` and `refusal()` sends anyone else to /403. Comparing `.role`/`.myRole` with a role literal fails lint (`knowledge/no-role-literal` in `apps/web/eslint.config.js`); a role shown as a label goes in its `ROLE_LABELS`. A new action joins `PERMISSION_ACTIONS` (`@knowledge/contracts/permissions`) **and** gets a route row in the drift spec `apps/api/test/permission-actions.spec.ts`, whose `ROUTES`/`RESOURCE_ROUTES` records fail the typecheck without it ([06](06-auth-acl.md#permission-actions-1245)).
- Tab strips are hand-rolled (no tab library is installed), and `?tab=` is an **opening instruction, not two-way state**.
- **Never call `editor.isActive()`/`editor.can()` in a template.** `@tiptap/vue-3` makes editor state reactive, so it re-renders the component on every transaction. `knowledge/no-editor-is-active-in-template` enforces the `isActive()` restriction in web templates. Editor chrome renders from `editorStreams(editor).format$`, and anything that reads layout listens to `frame$` (once per animation frame).
- Project-scoped Pinia stores expose `rescope()`, called from `projects.switchProject()`.
- Search filters are applied post-ranking against PG under the existing 5× over-fetch.
- `createI18nFor(locale)` is called **inside `createApp()`**, never at module scope, or concurrent SSR renders share a locale.
- Use the `shared/utils/format.ts` Intl wrappers — a locale-less `toLocale*` follows the host, which during SSR is the server: a hydration mismatch.
- A preference the SSR pass must read before any JS runs is mirrored into a cookie (`kn_lang`, `kn_filterrail`). Workspace and project selection comes from the route (`useRouteScope()`).
- The client's first render must use what the **server rendered with**, not what the client would pick: the locale comes from `<html lang>` (the server falls back to `Accept-Language`, which storage cannot see), and a component that renders *before* a later `onServerPrefetch` fills the store it reads (the rail's tree vs. a page's prefetch) waits for `onMounted` — the serialized state is the end of the render, not the moment it drew (#278). Data the shell needs is loaded *before* the render instead (`prefetchShell` in `entry-server.ts`, #279).
- A map converted to hold message keys is only half the change — the render site must resolve them. A value from a known set still needs a fallback when the column is free text (`labelFor`).
- `<img>` cannot send an `Authorization` header: authorize, then 302 to a signed URL. Cache-bust reused object keys with `?v=<updatedAt>`.
- No favicons for third-party sites — never make a reader's browser request one.
- `ResponsivePopover`: `HoverCard` under `(hover: hover)`, `Popover` otherwise. A link nested inside a `<button>` is invalid markup.
- A store's in-flight dedupe keys its WeakMap by `toRaw(this)`: in dev, Pinia's devtools call every options-store action on a fresh Proxy, so `this` never matches (#279).
- Fire-and-forget recorders (`ActivityService.record`, `AiUsageService.record`) never throw into a user request.
- xstate wizards: invoke a child machine at the **root**, not inside a step (a step re-creates it on every entry), give it **no final state** if you may step back into it, and report both ends upward.

## Gotchas

- `apps/api` is **ESM** (`"type": "module"`, NodeNext): relative imports need the `.js` suffix (`./app.module.js`), including from `.ts` sources. There is no `__dirname` — use `import.meta.dirname`.
- An `@Optional()` constructor dependency Nest cannot resolve is injected as `undefined`, silently — an `import type` of its class emits `Object` and does exactly that (#1164 shipped background runs with no memory). `test/optional-deps.spec.ts` resolves every entrypoint's module graph in `preview` and fails on an unresolved class-typed one; a symbol-token seam needs a `??` fallback.
- class-validator `@IsUUID()` rejects nil-style UUIDs (the version digit must be 1–5). The demo workspace is `11111111-1111-4111-8111-111111111111` (`DEMO_WORKSPACE_ID` in `apps/web/src/shared/api/api.ts`).
- `openapi-typescript` promotes any property declaring a `default:` in its Swagger decorator to **required** in the generated client. Describe the default in `description:` instead.
- A nullable DTO field needs an explicit `type:` in its Swagger decorator — `@ApiPropertyOptional({ nullable: true })` alone emits a typeless schema that becomes `Record<string, never>` and silently breaks the web typecheck at every call site.
- A **buildless workspace package consumed from source may not use relative cross-file imports, and may not use TS-only runtime syntax** (the **buildless package constraints**). Node will not resolve `./x.js` into a sibling `.ts`; an explicit `./x.ts` is rejected by any consumer that emits (TS5097); strip-only mode rejects parameter properties and enums. The escape is **package self-reference** (`@knowledge/contracts/core`). This fails **only at runtime** — `make check` passes clean either way, which is why `Dockerfile.api` ends with a real `import()` of every package entry.
- `bunx` installs a package it cannot find locally, so a bare `bunx prisma` from the root fetched Prisma 8 — use `bunx --no-install` for the repo's own CLIs, and `bunx --no-install --cwd apps/api <bin>` to run one with `apps/api` as its working directory. `bunx shadcn-vue add <component>` from `packages/ui` can hang on an interactive prompt in a non-TTY run. It writes into `packages/ui/src/<component>/`, but (2.8.2) spells the helper `import { cn } from "cn"` and adds a bogus `cn` npm dependency: point the import at `../cn` and drop `cn` from `packages/ui/package.json` (and from `bun.lock`, with `bun install` — keep a real dependency it added, such as a new `reka-ui` range).
- The package manager is declared only by the `packageManager` field; nothing here runs `bun test`, `bun build` or the app on Bun.
- Reindexing is idempotent by design: `GraphService.upsertRevisionChunks` deletes the revision's chunks and vertex before recreating them, and the processor skips jobs already `completed`.
- **Relation edges are never deleted on reindex or by a person** (#81): a fact a re-extraction drops is expired, one a person removes is retracted (`retractedBy: user:<id>`), and the old revision's rows are closed by their `validTo`. Only `deleteDocumentGraph` hard-deletes. A new edge writer must go through `createRelationEdge` (it stamps `ingestedAt`) and must never revive an expired row.
- Relation edge type names are **SQL-interpolated**, so every type is validated against `RELATION_EDGE_TYPES` in `GraphService`. **Never widen that list without keeping the allowlist check.**
- A new `AUDIT_ACTIONS` value needs en/ru labels (`security.audit.actions.<action with . → _>`) **and** a literal `action: '<value>'` somewhere in `src` — `audit.service.spec.ts` fails otherwise, and a ternary does not count.
- With the default `AUTH_MODE=none` every request passes as the dev principal, whose userId **is** the zeros `AUTHOR_ID_STUB`. Test ACLs and merge gates with a bootstrapped key, not in dev mode — and `make auth-bootstrap` makes a **platform admin**, who bypasses every page restriction. `test/page-permissions.e2e-spec.ts` creates its own non-admin people.
- **`typescript` in `apps/api` and the five plain packages is the `@typescript/typescript6` package, and `tsc` comes from the `typescript7` alias (7.0).** TypeScript 7.0 ships the compiler only — `require('typescript')` returns a version string and `lib/` has no `tsserverlibrary` — while typescript-eslint (it throws on `versionMajor >= 7`), vue-tsc and the Nest CLI all load the 6 API. Do not "tidy" the alias back into a plain `typescript` range: `tsc` drops to 6 and the typecheck loses its speedup. `web`/`admin`/`ui` stay on real TypeScript 6 until vue-tsc can load 7; the alias is named `typescript7`, not `@typescript/native`, because typescript-eslint resolves that name for its own 7.1 tsgo backend.
