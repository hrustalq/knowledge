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

**Status: phases 1–8 shipped.** The discovery API, repository scopes and their reconciler,
the scope UI, the pipeline host and built-in parsers, the relation builders, the plugin
registry and QuickJS sandbox, the repository pipeline file with its editor and scope
templates, and this record are all merged. The session issues are listed in
[Phases](#phases).

## Shared code indexes

In **Settings → Connectors → Connections**, choose **Manage code** on a
GitHub or GitLab account. Select repositories and a branch or follow the
default. Choose workspace, project or document access for each folder.
Leave the folder empty for the whole repository. Add rows to connect multiple
folders or overlapping scopes. A workspace link works before the first project
exists. Select **Publish pages to a project** to create a publishing connector
with its own wiki, pipeline, schedule and project. Existing publishing
connectors and group discovery retain their settings.

The admin endpoints under `/v1/connections/{id}` are `GET` and `POST /code-links`,
`DELETE /code-links/{bindingId}` and `POST /code-indexes/{repositoryId}/refresh`.
A code-only link indexes imports without writing pages or graph edges. Each
connection, normalized repository URL and case-sensitive branch has one
`code_repositories` row. A blank branch follows the default. Repeated links to
the same scope and folder reuse a `code_bindings` row. The worker runs on first
link and manual refresh. With connector scheduling enabled, every five minutes
it claims up to 20 checkouts due for an hourly head check, oldest first. A
healthy unchanged checkout skips the archive. A lost job can be reclaimed
after an hour. Publication remains a separate pull, with branch and folder
case preserved for direct links. The worker atomically replaces
`code_repository_files` and `code_repository_imports` only
for the current refresh. Failure retains the previous index. Removing a link
keeps the index while another link uses it. An account in use cannot be deleted.

The shared worker pins the parent before downloading its archive. The
publishing imports parser reuses the archive from its pull. Both read
`.gitmodules` and resolve child commits from the parent's Git tree. The
checkout mounts children at their declared paths before resolving imports.
Relative and SSH-style remotes resolve to HTTPS. A child on another origin
can only use public GitHub or GitLab access. Account credentials stay on the
original origin. Missing pins, inaccessible children, cycles and limits are
reported in source coverage. A missing pin never falls back to a moving branch.
The walk allows four nested levels and 32 children within the archive budget.

Apply migration `20271230100000_shared_code_indexes` before updating the API,
worker and MCP server. Existing publishing connectors pick up submodules on
their next indexed pull. [Code usages](51-component-pages.md) describes
lookup context, visibility and deduplication.

## The problem

A repository connector is one repository↔project binding, and everything around it was flat:

- **GitLab was listed flat.** `listResources` called `/api/v4/projects?membership=true&simple=true`.
  There was no call for a group or subgroup and no `include_subgroups` path, so a nested group
  could not be browsed and could not be linked as a set. A project added to the group next week
  was invisible until somebody linked it by hand.
- **GitHub was listed flat too.** `/user/repos?affiliation=owner,collaborator,organization_member`
  mixed the caller's own repositories with every org they could reach; an org existed only as a
  string on a row. The App flow had an account switcher (`GithubBrowseService.installations`,
  [30](30-github-repo-picker.md)), but it listed one installation without an org level, and a
  token connection had no org step at all. The web's namespace control was a client-side filter
  over the flat array.
- **The derivation was hardcoded.** `codebase.adapter.ts` always derived the same units — the
  overview, modules, optional wiki sections, changelog and API specs — and the only knobs were
  the config fields in `packages/contracts/src/connectors/index.ts`. There was no parser
  identity, no parser version, and no way to run a different set for one binding. `plan(ctx)`
  memoised a `RepoPlan` by the config object, so the cache key had no place for a pipeline, a
  parser version or a head SHA.
- **`code` edges were workspace-wide.** `ComponentsService.rebuild` read every declaration in
  the workspace and `GraphService.replaceCodeFacts` deleted every `DEPENDS_ON` edge with
  `extractor = 'code'` before writing the new set. One binding could not own its edges.
- **Two bindings of one repository were ambiguous.** `resolveDeclaration` matched a page's
  `component.repository` by URL suffix. With the same repository linked to two projects it
  answered `ambiguous-repository`.
- **A repository could not ship logic.** The only repository-provided steering was
  `.knowledge/wiki.yml` ([46](46-repo-wiki.md)), and it steered only the wiki and changelog.

The flat listing also made a scope unsafe to add later: nothing recorded that a set of
connectors came from one namespace, so no reconciler could tell a repository removed upstream
from one a person deliberately unlinked.

## The rule

> **A repository scope discovers and reconciles; a connector is still the binding; a pipeline on the binding decides what is parsed and which document↔code edges it asserts. Discovery never deletes knowledge, and a failed listing never pauses anything.**

Four consequences:

- The relation stays one row. `codebase` and `markdown-git` connectors remain one per
  repository↔project, so branch, folder, ACL mirroring, schedule, run, conflict policy and
  `connector_links` identity keep their current meaning. A scope is a parent row, not a second
  binding entity.
- Whatever a scope does is reversible by deleting the scope: its children become ordinary
  connectors again, with every page and link intact.
- A pipeline is data on the binding. A null pipeline means the derivation the connector has
  always had, which is what makes the whole feature additive and a rollback a no-op.
- Relation builders are evidence, never authority. Nothing a builder emits can turn a page into
  a **Used by** row; that panel keeps its declaration + import + module inputs.

## A repository scope is not a connector

`connector_scopes` is a namespace bound to a project:

| field | meaning |
| --- | --- |
| `connection_id` | the account the scope reads through; the children inherit it |
| `kind` | `codebase` or `markdown-git` |
| `project_id`, `parent_id`, `category` | where the children land, exactly as a connector's own destination fields |
| `provider`, `scope_type`, `external_id` | `github` + `org`/`user` + login, or `gitlab` + `group` + full path |
| `recursive` | walk subgroups (GitLab); a no-op for a GitHub org (default `true`) |
| `include[]`, `exclude[]` | globs over the full repository path (`acme/platform/**`, `**/archive/**`) |
| `include_archived`, `include_forks` | filter the listing, default `false` / `true` |
| `pipeline` | the template copied into new children (#1736) |
| `settings` | sync mode, conflict policy, interval, ACL mode, subdir template, `pipelineSource` |
| `enabled`, `sync_interval_minutes` | the scope's own switch and schedule (`null` = manual) |
| `locked_at`, `last_reconciled_at` | the lease and the last run |

`connectors.scope_id` (nullable, `ON DELETE SET NULL`) is provenance; `connectors.scope_paused`
is what lets the reconciler resume only what it paused.

### Why one connector per repository, not one per group

A group connector would put forty repositories behind one schedule, one run status, one ACL
mirror, one conflict policy and one error budget. One repository failing to download would
surface as a partial run over all forty, and a person could not pause one repository without
pausing the group. The identity map is per connector (`connector_links` is unique on
`(connector_id, external_id)`), so a group connector would also need a new namespacing
convention for units that already have one (`module:`, `wiki:`, `overview`). The scope pays
for the extra rows with a single reconcile job and a card that reports the set.

### Reconciliation

Reconciliation is a queued job (`scope.reconcile`), leased with `locked_at` like
`ConnectorHarvest` (15-minute lease; a queued run older than 15 minutes is re-enqueued under
its own id). It:

1. lists every repository under the namespace through the recursive listing, paged;
   `SCOPE_MAX_RESOURCES` (500) is a **refusal**, not a truncation — a scope over the cap must
   narrow with include/exclude first;
2. applies `include`, `exclude`, `include_archived`, `include_forks` over the full path;
3. creates a connector for each repository that has none, copying `settings` and `pipeline`,
   with `lastSyncedAt = null`;
4. **adopts** an existing connector for the same `(project, repoUrl, subdir)` instead of creating
   a duplicate, setting `scope_id` and leaving its own settings alone;
5. pauses a child whose repository is gone upstream or left the filter, setting
   `scope_paused = true`; it never deletes and never touches a child a person disabled;
6. resumes a child it paused when the repository returns;
7. writes one `connector_scope_runs` row with `added`, `resumed`, `paused`, `unchanged`,
   per-repository `errors` (at most 50 kept), and the listing's own failure when there was one.

**A failed listing is not an empty namespace.** On 401/403/5xx the run fails, every child keeps
its `enabled` and `scope_paused`, and the upstream error is recorded.

New children are created **enabled but never synced**. The card shows "N never synced" and
offers **Sync now**, which enqueues them through the connector queue one at a time. A scope's
own schedule is the automatic path, and it is off by default like a connector's.

Deleting a scope sets `scope_id = null` on its children and leaves them ordinary connectors. It
never deletes a connector, a page or a link. A moved scope is out of scope: recreate it.

## Discovery

Discovery is a read, reconciliation is a write, and the picker never creates anything.

### GitLab

- Roots: `GET /groups?top_level_only=true&min_access_level=10&per_page=100`.
- Children: `GET /groups/:id/subgroups?per_page=100`. A group with no visible subgroups answers
  `hasChildren: false` — the UI never draws an expander on a guess.
- Repositories: `GET /groups/:id/projects?include_subgroups=…&archived=false&with_shared=false&simple=true&order_by=last_activity_at`.
  `recursive=false` omits `include_subgroups`.
- Pagination by `X-Next-Page` / `X-Total-Pages`. The tree is capped at `MAX_NAMESPACE_DEPTH` (6)
  and `MAX_PAGES` (10) × `PER_PAGE` (100); hitting the cap sets `truncated: true` rather than
  hanging.

### GitHub

- Token connections: `GET /user/orgs` for the orgs, the caller's own login as a `user` node, then
  `GET /orgs/:org/repos?type=all&sort=pushed` (or `/users/:login/repos`). A token without
  `read:org` is answered with the namespaces derivable from `/user/repos` plus an `error` naming
  the missing scope; it is never a 500.
- App connections: the account switcher is `GithubBrowseService.installations()` — the caller's
  `/user/installations`, intersected with the workspace's recorded installations. Repositories
  come from `/user/installations/:id/repositories`, filtered by owner. `/app/installations` is
  still never used.
- Archived, fork, private and disabled flags ride on the resource; the scope filters use them.
  GitHub orgs are flat, so `hasChildren` is always false for an org.

## The binding pipeline

A connector carries `pipeline` (Json, nullable). The stored shape (`CONNECTOR_PIPELINE_VERSION`
= 1):

```json
{
  "version": 1,
  "parsers": [
    { "id": "knowledge.repo-map", "version": 1, "config": {} },
    { "id": "knowledge.wiki", "version": 1, "config": {} },
    { "id": "knowledge.api-specs", "version": 1, "config": { "globs": ["openapi.yaml"] } }
  ],
  "builders": [
    { "id": "knowledge.component-usage", "version": 1, "config": {} },
    { "id": "knowledge.path-mentions", "version": 1, "config": { "ignore": ["**/generated/**"] } }
  ]
}
```

`pipeline = null` means **the built-in pipeline derived from the connector's config**: `wiki`,
`wikiEffort`, `changelog`, `apiSpecs`, `maxModules`, and the component-usage builder. That is
the compatibility rule for every existing connector and the rollback story for the column. A
new connector gets an explicit pipeline; nothing migrates on its own.

### Parsers

A parser turns the repository archive into units and code facts. The built-in catalogue
(`CONNECTOR_PARSERS`) is the old derivation split at seams that already exist:

| id | units / facts | replaces |
| --- | --- | --- |
| `knowledge.repo-map` (required) | `overview`, `module:<path>` | `buildRepoMap` in `repo-map.ts` |
| `knowledge.wiki` | `wiki:architecture`, `wiki:data-flow`, `wiki:api` | the wiki sections of [46](46-repo-wiki.md) |
| `knowledge.changelog` | `changelog:unreleased`, `changelog:<tag>` | `changelog.ts` |
| `knowledge.api-specs` | `spec:<path>` | `repo-specs.ts` |
| `knowledge.imports` | `code_imports` + `code_files` facts | the import index of [51](51-component-pages.md) |

Each parser has its own `version` and its own generator salt in the unit hash. Bumping
`knowledge.wiki` re-derives the wiki units and leaves every module alone. The parser contract is:

```
parse({ archive, ctx, config }) -> { units: ExternalRef[], codeIndex?: CodeImportIndex, warnings: string[] }
```

- A required parser (`knowledge.repo-map`) that throws fails the run. An optional parser's
  failure is a warning and its units are absent; nothing is staged half-built.
- Two parsers that emit the same `externalId` are a run warning, first one wins.
- The plan cache is keyed by `connectorId + headSha + pipelineHash`, not `ctx.config`.
- The adapter stays the host: it downloads the archive, runs the parsers in order, and returns
  `ExternalRef`s/`ExternalDocument`s to the same staging pipeline. The rule of
  [27](27-codebase-connector.md) still holds — **the adapter derives, the pipeline stages, the
  API applies** — and nothing in a parser writes a page.

The catalogue lives in `packages/contracts/src/connectors/pipeline.ts`, the way `CONNECTOR_KINDS`
lives in the connectors catalogue: the settings form, the DTO guard and the adapter read one
list.

### Relation builders

A builder turns code facts + declaring pages into graph edges:

```
build({ connector, code, documents, config }) -> { edges: RelationEdge[], warnings: string[] }
```

**The candidate documents are every workspace page that declares this repository**, not only the
pages in the bound project. The declaration index already exists
(`component_declarations.connector_id`), so a builder does not scan the corpus and a mere mention
never becomes input.

**The page's project wins.** `resolveDeclaration` has a project preference: among connectors
whose `repoUrl` matches a page's `component.repository`, the page's own project's connector is
chosen; only when none matches does the unique workspace connector win, and only two-or-more
remain `ambiguous-repository`.

**Edges carry the connector.** A `code` edge gains a `connectorId` property;
`replaceCodeFacts({ workspaceId, connectorId, edges })` deletes and rewrites only that
connector's edges. Rebuilding A leaves B's edges intact even when both point at the same
repository.

Built-in builders:

| id | edge | class |
| --- | --- | --- |
| `knowledge.component-usage` | `DEPENDS_ON component:<key>` from pages documenting a usage site | `code` (unchanged) |
| `knowledge.path-mentions` | `RELATED_TO file:<path>` when a declaring page names a path at the head | inferred |
| `knowledge.symbol-mentions` | `RELATED_TO symbol:<name>` / `component:<key>` when a declaring page names an exported symbol | inferred |

The last two are deliberately weaker: a mention is a claim about the text, not about the code
(`component-match.ts` says so), so they never feed **Used by**, `documentingPages` or
`knowledge_code_usages`, and their confidence is below 1.

### Scope inheritance and the repository file

Precedence is **built-in default ← `.knowledge/pipeline.yml` ← connector pipeline (admin) ←
scope template (new children only)**. A connector's plugin source is a column
(`pipelineSource: 'connector' | 'repo'`, default `'connector'`), copied into a new child from
its scope. A scoped child records whether it still inherits its scope's pipeline template
(`pipelineInherited`); editing a child's pipeline marks it as its own override. A scope's
**Apply to children without an override** (`POST /v1/scopes/:id/pipeline/apply`) reports
`{ updated, skipped }` and never touches a child that chose its own.

`.knowledge/pipeline.yml` is read from the archive at the repository root, independent of
`subdir`, and is capped at `PIPELINE_CONFIG_MAX_BYTES` (64 KB), parsed under `JSON_SCHEMA` with
an alias cap and zod-validated field by field; a bad or oversized file is a run warning naming
the path and field, never a failed pull. It may disable an optional built-in, set config for a
selected parser/builder, and — only when `pipelineSource` is `'repo'` — choose among approved
plugins. It cannot add a parser the connector did not select, bump a built-in version, override
the connector's config, or widen a capability; a refused entry is reported with a stable warning
code (`unknown-id`, `not-selected`, `plugin-not-allowed`, `built-in-version`, `plugin-version`,
`plugin-version-locked`, `duplicate`). Its 16-hex byte hash is mixed into the affected parser's
unit salt (`pipeline:<digest>`), so editing the file re-derives only the units whose parser
selection it changed; a disabled parser stages nothing and its existing links and pages stay
untouched.

## Plugins

A repository may ship a parser or a relation-builder script. That is remote code execution for
anyone with push access unless the platform says otherwise, so the model is **approval first,
sandbox second**.

### The package

```
.knowledge/plugins/acme.terraform-docs/
  plugin.json     # id, version, kind, apiVersion, entry, config fields, capabilities
  index.js        # one entry file, no imports
```

A pull discovers the manifest and reports `N plugin(s) found, not installed` with the id,
version and sha256. It never evaluates the code. An admin opens the connector's plugin card,
reads the manifest and the source hash, and **Publishes** the exact version. `connector_plugins`
stores the entry bytes, the checksum, the source repository and the commit; an approved row is
immutable, and a change is a new version. Caps: manifest 64 KB, artifact 1 MB, 32 config fields.

The pipeline selects `id@version`. Only an approved version resolves; anything else fails the
run with a warning naming the id and version, never a silent fallback. A plugin's version is
its generator salt: a new version re-derives only that plugin's units or edges.

### The sandbox

`quickjs-emscripten` (QuickJS in WASM, no native build) in the worker, a fresh context per plugin
per run:

- host functions only: `host.repo()`, `host.listFiles()`, `host.readText(path)` (1 MB cap),
  `host.emitUnit`, `host.emitEdge`, `host.log`;
- no `fetch`, `require`, `import`, `process` or timers; `Date.now` frozen to the run start and
  `Math.random` seeded, so a re-run is reproducible;
- `setMemoryLimit(128 MB)`, a 1 MB stack, an interrupt handler at
  `CONNECTOR_PLUGIN_TIMEOUT_MS` (default 5 s per plugin) and a 30 s run wall, plus output caps
  (500 units, 256 KB per unit, 50 000 edges, 20 KB log, 32 nesting levels, 10 000 entries) — a
  breach refuses the run, never truncates;
- every emitted object validated against the phase 4/5 shape; an unknown field, type or prefix
  is refused, and a failure emits no partial unit or edge;
- no secrets. The connection token is never reachable from the context; the archive is the only
  input.

`CONNECTOR_PLUGIN_SCRIPTS` gates the whole feature and is off by default: the routes 404 and the
section is hidden. The admin approval is the primary trust boundary; the sandbox is what makes
a mistake in that boundary survivable. A remote marketplace, signing and non-JavaScript plugins
are deferred.

The name `plugin` is already taken by AI plugins (external MCP servers); the new rows are
`connector_plugins` and the UI says **Pipeline plugins**.

## Surface

```
GET  /v1/connections/:id/namespaces?kind=&parent=&q=           admin  one level of the tree
GET  /v1/connections/:id/resources?kind=&namespace=&recursive=&q=&page=  admin  repositories under a node
POST /v1/connections/:id/scopes/preview                         admin  list + counts, no writes
POST /v1/connections/:id/scopes                                 admin  create a scope
GET  /v1/connections/:id/scopes                                 admin
GET|PATCH|DELETE /v1/scopes/:id                                 admin
POST /v1/scopes/:id/reconcile                                   admin  enqueue a run
GET  /v1/scopes/:id/runs                                        admin
PUT  /v1/scopes/:id/pipeline                                    admin  set the template (null clears it)
POST /v1/scopes/:id/pipeline/apply                              admin  copy to children without an override
PUT  /v1/connectors/:id/pipeline                                admin  replace the pipeline (null = legacy)
GET  /v1/connectors/:id/pipeline/effective                      admin  the narrowed pipeline and its warnings
POST /v1/connectors/:id/pipeline/plugin-candidates              admin  discover plugins without running a byte
GET  /v1/connector-plugins?workspaceId=                         admin  approved and disabled plugins
POST /v1/connector-plugins                                      admin  approve one exact id@version
PATCH /v1/connector-plugins/:id                                 admin  disable an approved version
```

`ConnectionResourcesResponse` gains `page`, `hasMore`, `truncated`; `ConnectionResource` gains
`archived?` and `fork?`. All additive.

### Why no group or org webhook

GitLab group hooks and GitHub org hooks exist, but a push event names a repository, not a
namespace. The scope needs to know that a repository was **added** or **removed** from a
group/org, which those webhooks do not carry reliably; a scheduled reconcile covers it with one
listing and no new signature surface.

## Data and rollback

| change | kind | migration |
| --- | --- | --- |
| `connector_scopes`, `connector_scope_runs`, `connectors.scope_id`, `connectors.scope_paused` | new tables + nullable FK + boolean | `20270223120000_connector_scopes` |
| `connectors.pipeline` | Json, nullable; null = legacy | `20270223130000_connector_pipeline` |
| `code_file_exports` | new table (symbol-mention inputs) | `20270223140000_code_file_exports` |
| `connector_plugins` | new table, entry bytes capped at 1 MB | `20270223150000_connector_plugins` |
| `connectors.pipeline_source`, `connectors.pipeline_inherited` | text default `'connector'`, boolean default true | `20270223160000_pipeline_steering` |

Every migration is additive. The previous image ignores the new tables and columns and keeps
syncing every connector because `pipeline = null` means what it always did; that is the
expand/contract rule in practice. The graph change is a property on derived edges, not a
migration: edges are rebuilt, never restored, so a rollback re-derives the old shape on the
next pull.

Feature gates and env: `CONNECTOR_PLUGIN_SCRIPTS` (off by default) gates script plugins;
`CONNECTOR_PLUGIN_TIMEOUT_MS` (default 5000) is the per-plugin budget. Scopes and built-in
pipelines need no gate — they are admin-only configuration and every behaviour is additive.

Shipped constants and defaults:

| constant | value |
| --- | --- |
| `MAX_NAMESPACE_DEPTH` | 6 |
| `MAX_PAGES` × `PER_PAGE` | 10 × 100 |
| `SCOPE_MAX_RESOURCES` | 500 (refusal) |
| `SCOPE_MAX_GLOBS` / `SCOPE_MAX_GLOB_LENGTH` | 50 / 200 |
| `SCOPE_MAX_RUN_ERRORS` | 50 |
| `SCOPE_RUN_LEASE_MS` / `SCOPE_QUEUED_STALE_MS` | 15 min / 15 min |
| `SCOPE_PAGE_TIMEOUT_MS` | 20 s |
| scope sync interval default | null (manual), like a connector |
| `CONNECTOR_PLUGIN_TIMEOUT_MS` default | 5 s |
| `PLUGIN_RUN_WALL_MS` | 30 s |
| `PLUGIN_MEMORY_LIMIT_BYTES` / `PLUGIN_STACK_SIZE_BYTES` | 128 MB / 1 MB |
| `PLUGIN_MAX_UNITS` · `PLUGIN_MAX_UNIT_BYTES` · `PLUGIN_MAX_EDGES` · `PLUGIN_MAX_LOG_BYTES` | 500 · 256 KB · 50 000 · 20 KB |
| `PLUGIN_MAX_READ_BYTES` · `PLUGIN_MAX_DEPTH` · `PLUGIN_MAX_ENTRIES` | 1 MB · 32 · 10 000 |
| `MAX_PLUGIN_BYTES` / `MAX_PLUGIN_MANIFEST_BYTES` / `MAX_PLUGIN_CONFIG_FIELDS` | 1 MB / 64 KB / 32 |
| `PIPELINE_CONFIG_MAX_BYTES` | 64 KB |
| `MAX_API_SPEC_GLOBS` | 20 |

## What a person sees

- **Connect flow.** A lazy tree on the left (orgs, groups, subgroups), the node's repositories on
  the right, search within the node. **Link this group/org** opens a scope form with a preview
  count; hand-picked repositories still create plain connectors.
- **Connections tab.** A **Repository scopes** section: namespace → project,
  `active / paused / never synced`, last reconcile with counts, **Reconcile now**, **Sync now**,
  edit, delete (with the "connectors stay" sentence).
- **Connector page.** A scope badge, **Inherited from `<scope>`** for settings and pipeline,
  **Override**, and a **Pipeline** tab: parsers and builders with versions, config from the
  catalogue, an effective view with warning codes, an "update available" hint, and a plugin
  candidate card with the checksum and **Publish**.
- **Repository.** `.knowledge/pipeline.yml` for narrowing, `.knowledge/plugins/<id>/` for a
  package, and the existing `.knowledge/wiki.yml` unchanged.

## Verification

- **Discovery:** fake GitLab and GitHub servers with a nested group, a 250-repository org and a
  token without `read:org`; assert one-level results, honest `hasChildren`, recursive
  flattening, the page cap and `truncated`.
- **Reconciliation:** create/pause/resume/adopt, a failed listing changes nothing, a manual
  pause survives, deleting a scope keeps the children, the resource cap refuses rather than
  truncates.
- **Legacy pipeline:** a JSON snapshot of the fixture repository's `ExternalRef`s and unit
  hashes, captured before phase 4, asserted again after.
- **Edges:** two connectors for one repository, rebuild A leaves B; project-first resolution; a
  mention builder does not move **Used by**; an unknown edge type is refused.
- **Sandbox:** a fixture plugin that tries `fetch`, `require`, `process`, dynamic `import`,
  `Function` and a prototype walk; an infinite loop; a memory hog; an oversized output; a
  deterministic re-run. Each is a refusal, not a crashed worker.
- **Repo file:** narrows but never adds; an unapproved plugin is reported and not run; a bad
  file is a warning; the file hash moves only the units it affects.
- **Phase gate:** `apps/api/test/pipeline-steering-gate.spec.ts` drives the fixture repository
  through `ConnectorSyncService` → `CodebaseAdapter` → `PipelineHost` →
  `ComponentsService.rebuildConnector` over real database rows, with one named case per
  acceptance row of [#1668](https://github.com/hrustalq/knowledge/issues/1668), a deterministic
  re-run and the additive-migration check.
- **Web:** the tree (expand, honest leaves, search), the scope form (preview gates Create), the
  card (run states), the pipeline editor (round-trip, effective view, inherited/override), in
  en and ru.
- `make verify` runs in CI for every merge.

## Deliberately deferred

- GitLab/GitHub group or org webhooks; the schedule is the first cut.
- Automatic deletion or archival of a scoped connector. A removal is a pause, and deleting a
  connector stays the connector's own delete.
- Moving a scope or its children to another project; and a scope spanning several projects in
  one row (one scope per project is the model).
- Per-scope credentials, service accounts, and a second connection per scope.
- A remote plugin marketplace, plugin signing, publisher identity and a Docker-based runner.
- Non-JavaScript plugins; WASM components are the hardening path.
- Plugins that call a model (`capabilities.model` is refused).
- A parser for markdown files in the repository; `markdown-git` stays a separate kind.
- Code research (`code_*`) over a whole scope; the tools keep operating per connector.
- Per-project graph reads; the graph stays workspace-wide and visibility stays on read.

## Phases

| phase | issues | ships |
| --- | --- | --- |
| 1 — discovery API | [#1662](https://github.com/hrustalq/knowledge/issues/1662) · [#1671](https://github.com/hrustalq/knowledge/issues/1671) | `namespaces` + `resources?namespace=` for GitLab groups/subgroups and GitHub orgs/users, with page/depth caps; no schema |
| 2 — repository scopes | [#1663](https://github.com/hrustalq/knowledge/issues/1663) · [#1676](https://github.com/hrustalq/knowledge/issues/1676) · [#1683](https://github.com/hrustalq/knowledge/issues/1683) | `connector_scopes`, `scope_id`, `scope_paused`, the reconciler, preview, runs, pause/resume rules |
| 3 — scope UI | [#1664](https://github.com/hrustalq/knowledge/issues/1664) · [#1687](https://github.com/hrustalq/knowledge/issues/1687) · [#1690](https://github.com/hrustalq/knowledge/issues/1690) · [#1692](https://github.com/hrustalq/knowledge/issues/1692) | the tree in the connect flow, the scope card, preview, the connector badge, the browser gate |
| 4 — pipeline host | [#1665](https://github.com/hrustalq/knowledge/issues/1665) · [#1694](https://github.com/hrustalq/knowledge/issues/1694) · [#1696](https://github.com/hrustalq/knowledge/issues/1696) · [#1700](https://github.com/hrustalq/knowledge/issues/1700) | `connectors.pipeline`, the parser catalogue, the built-in parsers, the legacy-identical golden test and the phase gate |
| 5 — relation builders | [#1666](https://github.com/hrustalq/knowledge/issues/1666) · [#1701](https://github.com/hrustalq/knowledge/issues/1701) · [#1703](https://github.com/hrustalq/knowledge/issues/1703) · [#1708](https://github.com/hrustalq/knowledge/issues/1708) | builder catalogue, connector-scoped `code` edges, project-first resolution, mention builders and the edge rebuild |
| 6 — plugin registry and sandbox | [#1667](https://github.com/hrustalq/knowledge/issues/1667) · [#1710](https://github.com/hrustalq/knowledge/issues/1710) · [#1713](https://github.com/hrustalq/knowledge/issues/1713) · [#1716](https://github.com/hrustalq/knowledge/issues/1716) · [#1718](https://github.com/hrustalq/knowledge/issues/1718) · [#1719](https://github.com/hrustalq/knowledge/issues/1719) · [#1720](https://github.com/hrustalq/knowledge/issues/1720) · [#1721](https://github.com/hrustalq/knowledge/issues/1721) · [#1732](https://github.com/hrustalq/knowledge/issues/1732) | `connector_plugins`, approval, plugin refs, QuickJS host, limits, discovery, parser/builder resolution and the phase gate |
| 7 — repo plugins and editor | [#1668](https://github.com/hrustalq/knowledge/issues/1668) · [#1734](https://github.com/hrustalq/knowledge/issues/1734) · [#1735](https://github.com/hrustalq/knowledge/issues/1735) · [#1736](https://github.com/hrustalq/knowledge/issues/1736) · [#1737](https://github.com/hrustalq/knowledge/issues/1737) · [#1738](https://github.com/hrustalq/knowledge/issues/1738) · [#1739](https://github.com/hrustalq/knowledge/issues/1739) | `.knowledge/pipeline.yml`, the effective view, repo plugin discovery/publish, the pipeline editor, scope inheritance/override and the phase gate |
| 8 — docs | [#1669](https://github.com/hrustalq/knowledge/issues/1669) | this record finalised, docs 27/30/46/51/69, the index rows and the changelog |

All phases 1–8 are closed and merged to `dev`; the milestone is
[Repository scopes and pipelines](https://github.com/hrustalq/knowledge/milestone/14).
