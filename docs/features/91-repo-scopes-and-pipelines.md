# 91 — Repository scopes, hierarchical discovery, and per-binding pipelines

Issue [#1661](https://github.com/hrustalq/knowledge/issues/1661), phases 1–8:
[#1662](https://github.com/hrustalq/knowledge/issues/1662),
[#1663](https://github.com/hrustalq/knowledge/issues/1663),
[#1664](https://github.com/hrustalq/knowledge/issues/1664),
[#1665](https://github.com/hrustalq/knowledge/issues/1665),
[#1666](https://github.com/hrustalq/knowledge/issues/1666),
[#1667](https://github.com/hrustalq/knowledge/issues/1667),
[#1668](https://github.com/hrustalq/knowledge/issues/1668),
[#1669](https://github.com/hrustalq/knowledge/issues/1669).

**Status: plan.** No phase is merged yet. This document records the model, the decisions and what each phase changes; phase 8 rewrites it into the shipped record with the numbers the code actually has. Every "today" below is the state of `dev` at the time of writing, not a promise.

## The problem

A repository connector is one repository↔project binding, and everything around it is flat.

- **GitLab is listed flat.** `listResources` calls `/api/v4/projects?membership=true&simple=true` (`apps/api/src/connectors/adapters/connection-providers.ts`). There is no call for a group or a subgroup, and no `include_subgroups` path, so a nested group cannot be browsed and cannot be linked as a set. A project added to the group next week is invisible until somebody links it by hand.
- **GitHub is listed flat too.** `/user/repos?affiliation=owner,collaborator,organization_member` mixes the caller's own repositories with every org they can reach; an org exists only as a string on a row. The App flow has an account switcher (`GithubBrowseService.installations`, docs/features/30), but it lists the repositories of one installation without an org level, and a token connection has no org step at all. The web's namespace control is a client-side filter over the flat array (`apps/web/src/entities/connector/components/ConnectionLinkStep.vue`).
- **The derivation is hardcoded.** `codebase.adapter.ts` always derives the same units — the overview, modules, optional wiki sections, changelog and API specs — and the only knobs are the config fields in `packages/contracts/src/connectors/index.ts`. There is no parser identity, no parser version, and no way to run a different set for one binding. `plan(ctx)` memoises a `RepoPlan` by the config object (`codebase.adapter.ts:199`) — one plan per run — so the cache key has no place for a pipeline, a parser version or a head SHA.
- **`code` edges are workspace-wide.** `ComponentsService.rebuild` (`apps/api/src/components/components.service.ts`) reads every declaration in the workspace and `GraphService.replaceCodeFacts` (`apps/api/src/graph/graph.service.ts`) deletes every `DEPENDS_ON` edge with `extractor = 'code'` before writing the new set. One binding cannot own its edges, and one builder serves every binding.
- **Two bindings of one repository are already ambiguous.** `resolveDeclaration` (`apps/api/src/components/component-match.ts`) matches a page's `component.repository` by URL suffix. With the same repository linked to two projects it answers `ambiguous-repository`. Bulk group/org linking makes that the normal case.
- **A repository cannot ship logic.** The only repository-provided steering is `.knowledge/wiki.yml` (`adapters/wiki-steering.ts`), and it steers only the wiki and the changelog. A team that wants its own parser — a Terraform module extractor, a route map for a framework we do not know, a relation builder for its own doc conventions — has nowhere to put it.

The flat listing also makes a scope unsafe to add later: nothing records that a set of connectors came from one namespace, so no reconciler can tell a repository that was removed upstream from one a person deliberately unlinked.

## The rule

> **A repository scope discovers and reconciles; a connector is still the binding; a pipeline on the binding decides what is parsed and which document↔code edges it asserts. Discovery never deletes knowledge, and a failed listing never pauses anything.**

Four consequences:

- The relation stays one row. `codebase` and `markdown-git` connectors remain one per repository↔project, so branch, folder, ACL mirroring, schedule, run, conflict policy and `connector_links` identity keep their current meaning. A scope is a parent row, not a second binding entity.
- Whatever a scope does is reversible by deleting the scope: its children become ordinary connectors again, with every page and link intact.
- A pipeline is data on the binding. A null pipeline means the derivation the connector has today, which is what makes the whole feature additive and a rollback a no-op.
- Relation builders are evidence, never authority. Nothing a builder emits can turn a page into a **Used by** row; that panel keeps its declaration + import + module inputs.

## A repository scope is not a connector

`connector_scopes` is a namespace bound to a project:

| field | meaning |
| --- | --- |
| `connection_id` | the account the scope reads through; the children inherit it |
| `kind` | `codebase` or `markdown-git` |
| `project_id`, `parent_id`, `category` | where the children land, exactly as a connector's own destination fields |
| `provider`, `scope_type`, `external_id` | `github` + `org`/`user` + login, or `gitlab` + `group` + full path |
| `recursive` | walk subgroups (GitLab); a no-op for a GitHub org |
| `include[]`, `exclude[]` | globs over the full repository path (`acme/platform/**`, `**/archive/**`) |
| `include_archived`, `include_forks` | filter the listing, default `false` / `true` |
| `pipeline` | the template copied into new children (phase 4) |
| `settings` | sync mode, conflict policy, interval, ACL mode, subdir template |
| `enabled`, `sync_interval_minutes` | the scope's own switch and schedule |
| `locked_at`, `last_reconciled_at` | the lease and the last run |

`connectors.scope_id` (nullable, `ON DELETE SET NULL`) is provenance; `connectors.scope_paused` is what lets the reconciler resume only what it paused.

### Why one connector per repository, not one per group

A group connector would put forty repositories behind one schedule, one run status, one ACL mirror, one conflict policy and one error budget. One repository failing to download would surface as a partial run over all forty, and a person could not pause one repository without pausing the group. The identity map is per connector (`connector_links` is unique on `(connector_id, external_id)`), so a group connector would also need a new namespacing convention for units that already have one (`module:`, `wiki:`, `overview`). The scope pays for the extra rows with a single reconcile job and a card that reports the set.

### Reconciliation

Reconciliation is a queued job (`scope.reconcile`), leased with `locked_at` like `ConnectorHarvest`, and it:

1. lists every repository under the namespace through phase 1's recursive listing, paged; `SCOPE_MAX_RESOURCES` (proposed 500) is a refusal, not a truncation — a scope over the cap must narrow with include/exclude first;
2. applies `include`, `exclude`, `include_archived`, `include_forks` over the full path;
3. creates a connector for each repository that has none, copying `settings` and `pipeline`, with `lastSyncedAt = null`;
4. **adopts** an existing connector for the same `(project, repoUrl, subdir)` instead of creating a duplicate, setting `scope_id` and leaving its own settings alone. The manual link was a deliberate act; the scope does not overwrite it;
5. pauses a child whose repository is gone upstream or left the filter, setting `scope_paused = true`; it never deletes and never touches a child a person disabled;
6. resumes a child it paused when the repository returns;
7. writes one `connector_scope_runs` row with `added`, `resumed`, `paused`, `unchanged`, per-repository `errors`, and the listing's own failure when there was one.

**A failed listing is not an empty namespace.** On 401/403/5xx the run fails, every child keeps its `enabled` and `scope_paused`, and the upstream error is recorded. A repository that is merely invisible because a token lost scope must not be archived.

New children are created **enabled but never synced**. The card shows "N never synced" and offers **Sync now**, which enqueues them through the existing connector queue one at a time. A single click on a 200-repository group must not start 200 model-calling runs; the scope's schedule is the automatic path, and it is off by default like a connector's.

Deleting a scope sets `scope_id = null` on its children and leaves them as ordinary connectors. It never deletes a connector, a page or a link. A moved scope is out of scope: recreate it; moving connectors between projects is its own feature.

## Discovery

Discovery is a read, reconciliation is a write, and the picker never creates anything.

### GitLab

- Roots: `GET /groups?top_level_only=true&min_access_level=10&per_page=100`. A person sees the groups they are a member of, not every public group.
- Children: `GET /groups/:id/subgroups?per_page=100`. A group with no visible subgroups answers `hasChildren: false` — the UI must never draw an expander on a guess.
- Repositories: `GET /groups/:id/projects?include_subgroups=…&archived=false&with_shared=false&simple=true&order_by=last_activity_at`. `recursive=false` omits `include_subgroups`; `with_shared=false` keeps a project that was shared into the group from being linked twice.
- Pagination by `X-Next-Page` / `X-Total-Pages`. The tree is capped at `MAX_NAMESPACE_DEPTH` (6) and `MAX_PAGES` (10) × `PER_PAGE` (100); hitting the cap sets `truncated: true` rather than hanging.

### GitHub

- Token connections: `GET /user/orgs` for the orgs, the caller's own login as a `user` node, then `GET /orgs/:org/repos?type=all&sort=pushed` (or `/users/:login/repos` for the user node). A token without `read:org` is answered with the namespaces derivable from `/user/repos` plus an `error` naming the missing scope; it is never a 500.
- App connections: the account switcher is already `GithubBrowseService.installations()` — the caller's `/user/installations`, intersected with the workspace's recorded installations (doc 30). Repositories come from `/user/installations/:id/repositories`, filtered by owner. `/app/installations` is still never used: it lists every customer's accounts.
- Archived, fork, private and disabled flags ride on the resource; the scope filters use them. GitHub orgs are flat by construction, so `hasChildren` is always false for an org.

### Surface

```
GET /v1/connections/:id/namespaces?kind=&parent=&q=          admin  one level of the tree
GET /v1/connections/:id/resources?kind=&namespace=&recursive=&q=&page= admin  repositories under a node
POST /v1/connections/:id/scopes/preview                       admin  list + counts, no writes
POST /v1/connections/:id/scopes                               admin  create a scope
GET /v1/connections/:id/scopes                                admin
GET|PATCH|DELETE /v1/scopes/:id                               admin
POST /v1/scopes/:id/reconcile                                 admin  enqueue a run
GET /v1/scopes/:id/runs                                       admin
```

`ConnectionResourcesResponse` gains `page`, `hasMore`, `truncated`; `ConnectionResource` gains `archived?` and `fork?`. All additive. The flat `/resources` behaviour (no `namespace`) is byte-identical for kinds without a tree.

### Why no group or org webhook in the first cut

GitLab group hooks and GitHub org hooks exist, but a push event names a repository, not a namespace. The scope needs to know that a repository was **added** or **removed** from a group/org, which those webhooks do not carry reliably; a scheduled reconcile covers it with one listing and no new signature surface. The webhook path stays open once the reconcile is proven.

## The binding pipeline

A connector carries `pipeline` (Json, nullable):

```json
{
  "version": 1,
  "parsers": [
    { "id": "knowledge.repo-map", "version": 1, "config": {} },
    { "id": "knowledge.wiki", "version": 1, "config": { "sections": ["architecture", "data-flow"] } },
    { "id": "knowledge.api-specs", "version": 1, "config": { "globs": ["openapi.yaml"] } }
  ],
  "builders": [
    { "id": "knowledge.component-usage", "version": 1, "config": {} },
    { "id": "knowledge.path-mentions", "version": 1, "config": { "ignore": ["**/generated/**"] } }
  ]
}
```

`pipeline = null` means **the built-in pipeline derived from today's config**: `wiki`, `wikiEffort`, `changelog`, `apiSpecs`, `maxModules`, and the component-usage builder. That is the compatibility rule for every existing connector and the rollback story for the column. A new connector gets an explicit pipeline; nothing migrates on its own.

### Parsers

A parser turns the repository archive into units and code facts. The built-ins are the current derivation split at seams that already exist:

| id | units / facts | replaces |
| --- | --- | --- |
| `knowledge.repo-map` | `overview`, `module:<path>` | `buildRepoMap` in `repo-map.ts` |
| `knowledge.wiki` | `wiki:architecture`, `wiki:data-flow`, `wiki:api` | the wiki sections of doc 46 |
| `knowledge.changelog` | `changelog:unreleased`, `changelog:<tag>` | `changelog.ts` |
| `knowledge.api-specs` | `spec:<path>` | `repo-specs.ts` |
| `knowledge.imports` | `code_imports` + `code_files` facts | the import index of doc 51 |

Each parser has its own `version` and its own generator salt in the unit hash. Bumping `knowledge.wiki` re-derives the wiki units and leaves every module alone; today one `GENERATOR_VERSION` moves the whole repository. The parser contract is:

```
parse({ archive, ctx, config }) -> { units: ExternalRef[], codeIndex?: CodeImportIndex, warnings: string[] }
```

- A required parser (`knowledge.repo-map`) that throws fails the run. An optional parser's failure is a warning and its units are absent; nothing is staged half-built.
- Two parsers that emit the same `externalId` are a run warning, first one wins. Unit identity is a permanent `connector_links` key; a duplicate is a configuration mistake, not a merge.
- The plan cache is keyed by `connectorId + headSha + pipelineHash`, not `ctx.config`. Two connectors that share a config but not a pipeline must not share a plan.
- The adapter stays the host: it downloads the archive, runs the parsers in order, and returns `ExternalRef`s/`ExternalDocument`s to the same staging pipeline. The rule of doc 27 still holds — **the adapter derives, the pipeline stages, the API applies** — and nothing in a parser writes a page.

The catalogue (`CONNECTOR_PARSERS`, and `CONNECTOR_BUILDERS` below) lives in `packages/contracts/src/connectors/pipeline.ts`, the way `CONNECTOR_KINDS` lives in the connectors catalogue: the settings form, the DTO guard and the adapter read one list, so they cannot disagree about what exists.

### Relation builders

A builder turns code facts + declaring pages into graph edges:

```
build({ connector, code, documents, config }) -> { edges: RelationEdge[], warnings: string[] }
```

**The candidate documents are every workspace page that declares this repository**, not only the pages in the bound project — the chosen rule. The declaration index already exists (`component_declarations.connector_id`), so a builder does not scan the corpus and a mere mention never becomes input.

**The page's project wins.** `resolveDeclaration` gains a project preference: among connectors whose `repoUrl` matches a page's `component.repository`, the page's own project's connector is chosen; only when none matches does the unique workspace connector win, and only two-or-more remain `ambiguous-repository`. This is what keeps the wide candidate set coherent when one repository is linked into several projects, and it is why the resolution change belongs in this feature rather than in a later one.

**Edges carry the connector.** A `code` edge gains a `connectorId` property; `replaceCodeFacts({ workspaceId, connectorId, edges })` deletes and rewrites only that connector's edges. Rebuilding A leaves B's edges intact even when both point at the same repository. The graph stays one workspace graph — visibility is applied on read, as today — but the provenance is per binding, which is what per-binding builders need.

Built-in builders:

| id | edge | class |
| --- | --- | --- |
| `knowledge.component-usage` | `DEPENDS_ON component:<key>` from pages documenting a usage site | `code` (unchanged) |
| `knowledge.path-mentions` | `RELATED_TO file:<path>` when a declaring page names a path at the head | inferred |
| `knowledge.symbol-mentions` | `RELATED_TO symbol:<name>` / `component:<key>` when a declaring page names an exported symbol | inferred |

The last two are deliberately weaker. A mention is a claim about the text, not about the code (`component-match.ts` says so), so it never feeds **Used by**, `documentingPages` or `knowledge_code_usages`, and its confidence is below 1. A team that wants a stronger claim declares a `component:` block; that is what the declaration is for.

### Scope inheritance and the repository file

Precedence is **built-in default ← `.knowledge/pipeline.yml` ← connector pipeline (admin) ← scope template (new children only)**. A child's own pipeline wins over its scope's; a scope edit has an explicit **Apply to children without an override** action and never silently rewrites a child that chose its own.

`.knowledge/pipeline.yml` may disable an optional built-in, set config for a selected parser/builder, and — only when the connector or scope sets `pipelineSource: 'repo'` — choose among approved plugins. It cannot add a parser the connector did not select and cannot widen a capability. It gets the `wiki.yml` treatment: capped at 64 KB, parsed under `JSON_SCHEMA` with an alias cap, zod-validated, never fatal; its hash is mixed into the affected units' versions, so editing it re-derives exactly those units.

## Plugins

The chosen direction is an open registry: a repository may ship a parser or a relation-builder script. That is remote code execution for anyone with push access unless the platform says otherwise, and this platform already treats repository bytes as untrusted. The model is therefore **approval first, sandbox second**.

### The package

```
.knowledge/plugins/acme.terraform-docs/
  plugin.json     # id, version, kind, apiVersion, entry, config fields, capabilities
  index.js        # one entry file, no imports
```

A pull discovers the manifest and reports `N plugin(s) found, not installed` with the id, version and sha256. It never evaluates the code. An admin opens the connector's plugin card, reads the manifest and the source hash, and **Publishes** the exact version. `connector_plugins` stores the entry bytes, the checksum, the source repository and the commit; an approved row is immutable, and a change is a new version.

The pipeline selects `id@version`. Only an approved version resolves; anything else fails the run with a warning naming the id and version, never a silent fallback. A plugin's version is its generator salt: a new version re-derives only that plugin's units or edges.

### The sandbox

`quickjs-emscripten` (QuickJS in WASM, no native build) in the worker, a fresh context per plugin per run:

- host functions only: `host.repo()`, `host.listFiles()`, `host.readText(path)` (archive paths, size-capped), `host.emitUnit`, `host.emitEdge`, `host.log`;
- no `fetch`, `require`, `import`, `process` or timers; `Date.now` frozen to the run start and `Math.random` seeded, so a re-run is reproducible;
- `setMemoryLimit(128 MB)`, `setMaxStackSize`, an interrupt handler at 5 s per plugin per unit / 30 s per run, and output caps (500 units, 256 KB markdown per unit, 50 000 edges, 20 KB log);
- every emitted object validated against the phase 4/5 shape; an unknown field, type or prefix is refused, and a failure emits no partial unit or edge;
- no secrets. The connection token is never reachable from the context; the archive is the only input.

`CONNECTOR_PLUGIN_SCRIPTS` gates the whole feature and is off by default: the routes 404 and the section is hidden. The admin approval is the primary trust boundary; the sandbox is what makes a mistake in that boundary survivable. A remote marketplace, signing and non-JavaScript plugins are deferred; a WASM component is the hardening path, not the first cut.

The name `plugin` is already taken by AI plugins (external MCP servers, doc 12). The new rows are `connector_plugins`; the UI says **Pipeline plugins**.

## Data and rollback

| change | kind |
| --- | --- |
| `connector_scopes` | new table |
| `connector_scope_runs` | new table |
| `connectors.scope_id` | nullable FK, `ON DELETE SET NULL` |
| `connectors.scope_paused` | boolean, default false |
| `connectors.pipeline` | Json, nullable; null = legacy |
| `connector_plugins` | new table, entry bytes capped at 1 MB |

The migration is additive. The previous image ignores the new tables and the new columns and keeps syncing every connector because `pipeline = null` means what it always did; that is the expand/contract rule in practice. The graph change is a property on derived edges, not a migration: edges are rebuilt, never restored, so a rollback re-derives the old shape on the next pull.

Feature gates: `CONNECTOR_PLUGIN_SCRIPTS` (off) for script plugins. Scopes and built-in pipelines need no gate — they are admin-only configuration and every behaviour is additive.

Proposed defaults, to be tuned by the phase that ships them:

| constant | value |
| --- | --- |
| `MAX_NAMESPACE_DEPTH` | 6 |
| `MAX_PAGES` × `PER_PAGE` | 10 × 100 |
| `SCOPE_MAX_RESOURCES` | 500 |
| scope sync interval | null (manual), like a connector |
| plugin timeout | 5 s/unit, 30 s/run |
| plugin memory | 128 MB |
| plugin output | 500 units · 256 KB/unit · 50 000 edges · 20 KB log |
| `.knowledge/pipeline.yml` | 64 KB |

## What a person sees

- **Connect flow.** A lazy tree on the left (orgs, groups, subgroups), the node's repositories on the right, search within the node. **Link this group/org** opens a scope form with a preview count; hand-picked repositories still create plain connectors.
- **Connections tab.** A **Repository scopes** section: namespace → project, `active / paused / never synced`, last reconcile with counts, **Reconcile now**, **Sync now**, edit, delete (with the "connectors stay" sentence).
- **Connector page.** A scope badge, **Inherited from `<scope>`** for settings and pipeline, **Override**, and a **Pipeline** section: parsers and builders with versions, config from the catalogue, an effective view, and a plugin candidate card with the checksum and **Publish**.
- **Repository.** `.knowledge/pipeline.yml` for narrowing, `.knowledge/plugins/<id>/` for a package, and the existing `.knowledge/wiki.yml` unchanged.

## Verification

- **Discovery:** fake GitLab and GitHub servers with a nested group, a 250-repository org and a token without `read:org`; assert one-level results, honest `hasChildren`, recursive flattening, the page cap and `truncated`.
- **Reconciliation:** create/pause/resume/adopt, a failed listing changes nothing, a manual pause survives, deleting a scope keeps the children, the resource cap refuses rather than truncates.
- **Legacy pipeline:** a JSON snapshot of the fixture repository's `ExternalRef`s and unit hashes, captured on `dev` before phase 4, asserted again after; this is the one test that proves the feature is additive.
- **Edges:** two connectors for one repository, rebuild A leaves B; project-first resolution; a mention builder does not move **Used by**; an unknown edge type is refused.
- **Sandbox:** a fixture plugin that tries `fetch`, `require`, `process`, dynamic `import`, `Function` and a prototype walk; an infinite loop; a memory hog; an oversized output; a deterministic re-run. Each is a refusal, not a crashed worker.
- **Repo file:** narrows but never adds; an unapproved plugin is reported and not run; a bad file is a warning; the file hash moves only the units it affects.
- **Web:** the tree (expand, honest leaves, search), the scope form (preview gates Create), the card (run states), the pipeline editor (round-trip, effective view, inherited/override), in en and ru.
- `make verify` after every phase; the previous image syncs against the migrated database.

## Deliberately deferred

- GitLab/GitHub group or org webhooks; the schedule is the first cut.
- Automatic deletion or archival of a scoped connector. A removal is a pause, and deleting a connector stays the connector's own delete.
- Moving a scope or its children to another project; and a scope spanning several projects in one row (one scope per project is the model).
- Per-scope credentials, service accounts, and a second connection per scope.
- A remote plugin marketplace, plugin signing, publisher identity and a Docker-based runner.
- Non-JavaScript plugins; WASM components are the hardening path.
- Plugins that call a model (`capabilities.model` is refused).
- A parser for markdown files in the repository; `markdown-git` stays a separate kind.
- Code research (`code_*`) over a whole scope; the tools keep operating per connector.
- Per-project graph reads; the graph stays workspace-wide and visibility stays on read.

## Phases

| phase | issue | ships |
| --- | --- | --- |
| 1 — discovery API | [#1662](https://github.com/hrustalq/knowledge/issues/1662) | `namespaces` + `resources?namespace=` for GitLab groups/subgroups and GitHub orgs/users, with page/depth caps; no schema |
| 2 — repository scopes | [#1663](https://github.com/hrustalq/knowledge/issues/1663) | `connector_scopes`, `scope_id`, `scope_paused`, the reconciler, preview, runs, pause/resume rules |
| 3 — scope UI | [#1664](https://github.com/hrustalq/knowledge/issues/1664) | the tree in the connect flow, the scope card, preview, the connector badge |
| 4 — pipeline host | [#1665](https://github.com/hrustalq/knowledge/issues/1665) | `connectors.pipeline`, the parser catalogue, the built-in parsers, the legacy-identical golden test |
| 5 — relation builders | [#1666](https://github.com/hrustalq/knowledge/issues/1666) | builder catalogue, connector-scoped `code` edges, project-first resolution, mention builders |
| 6 — plugin registry and sandbox | [#1667](https://github.com/hrustalq/knowledge/issues/1667) | `connector_plugins`, approval, QuickJS host, limits and the escape specs |
| 7 — repo plugins and editor | [#1668](https://github.com/hrustalq/knowledge/issues/1668) | `.knowledge/pipeline.yml`, repo plugin discovery/publish, the pipeline editor, scope inheritance |
| 8 — docs | [#1669](https://github.com/hrustalq/knowledge/issues/1669) | this record finalised, docs 27/30/46/51/69, the index rows and the changelog |
