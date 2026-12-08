# 90 — Declarative access: route-declared policies and cached permission resolution

Issue [#1649](https://github.com/hrustalq/knowledge/issues/1649), phases 0–4:
[#1650](https://github.com/hrustalq/knowledge/issues/1650),
[#1651](https://github.com/hrustalq/knowledge/issues/1651),
[#1652](https://github.com/hrustalq/knowledge/issues/1652),
[#1653](https://github.com/hrustalq/knowledge/issues/1653),
[#1654](https://github.com/hrustalq/knowledge/issues/1654).

**Status: phases 0–4 shipped** — the request-scoped memo, the `@Policy` registry, the
process-local access cache, the policy caches' cross-process invalidation and the MCP guard
coverage spec. This document is the feature's record: the
problem, the rule every phase keeps, and one section per phase. Each phase extends its own
section and leaves the others alone.

## The problem

ACL enforcement is correct, but the rules live in three places with different guarantees:

- **`@Access` metadata + `AclGuard`** — the route declaration: workspace role, page or project
  level, branch refs, history, `@Feature`, key narrowing, `@PlatformAdmin`, `@SessionOnly`. On the
  epic's inventory roughly 600 declarations across the controllers.
- **Inline checks in controller handlers** — `requireRole`, `requireProjectManage`,
  `requireLevel`, `requireCreateUnder`, called inside a handler because the condition depends on
  the request body or on the row that was just loaded.
- **Hand-placed `guard.*` calls in the MCP tools** — correct by convention (`conventions.md`
  mandates guard-first), not by construction.

Two costs follow, and neither is a refusal that is wrong:

- **Drift.** A rule buried in a handler is not visible on the route, cannot be asserted by the
  guard's specs, and the next route copies the nearest inline check.
- **Duplication.** `scopeFor` is about five PostgreSQL reads — membership, groups, grants,
  restricted pages, restricted projects — and a guarded page request built the same scope twice:
  the guard's `requireResource` and the handler's own call, while the membership row was re-read
  on every request, however many times that request asked. Phase 0 removed the second build — and
  with it the extra membership read that build carried; phase 2 makes the remaining reads cheap.

`FeaturesService`, `AuthPolicyService` and `EditingPolicyService` cache per workspace for 30 s and
delete only the writing process's entry, so a second API or worker process can serve a switched-off
section or an old policy for up to 30 s (phase 3 closes this, below).

## The rule

> **A check that decides a route is declared on the route and enforced by `AclGuard` before the
> handler. A check that must run where no request exists (worker, sweeper, agent tool, socket)
> stays an explicit call at the point of action — a method decorator there would hide enforcement
> from non-HTTP callers. Permission facts may be cached process-locally, invalidated by the events
> the app already publishes; nothing filtered by an `AccessScope` goes into shared Redis.**

Three consequences, each of which a phase implements:

- **Route checks are declared.** A condition known before the handler is metadata; a condition
  that depends on the body or the loaded row becomes a named policy run by `AclGuard` after
  `@Access`. No controller handler calls `access.require*` or `permissions.require*` except a
  documented allowlist (a free-text id with no workspace to resolve, a probe).
- **Non-HTTP checks are explicit.** A service, a sweeper, a processor, an MCP tool or a socket has
  no request to read a declaration from. It gets a principal and enforces at the point of action;
  hiding that behind a decorator would make the check invisible to the caller that has no request.
- **The cache is process-local.** The browser's HTTP cache and the query cache are the only places
  an answer that depends on who asks may live across requests; in the server it is a process-local
  map keyed by person, workspace and API-key identity, invalidated at the write through the events
  the app already publishes, with a short TTL as the backstop. Nothing filtered by an
  `AccessScope` goes into shared Redis, and `workspaceExists` is never cached.

## Phases

| phase | issue | ships | state |
| --- | --- | --- | --- |
| 0 — request-scoped memo | [#1650](https://github.com/hrustalq/knowledge/issues/1650) | One `AccessScope` per request per workspace, shared by the guard and the handler through an `AsyncLocalStorage` memo, and the `requireRole` membership row memoised beside it. No cache and no TTL; the one change is that a request keeps the scope it opened with (§ The visibility contract). | shipped |
| 1 — `@Policy` registry | [#1651](https://github.com/hrustalq/knowledge/issues/1651) | The conditional and row-dependent checks named as policies the guard runs after `@Access`; the inline controller calls removed or allowlisted, with a drift spec. | shipped |
| 2 — process-local access cache | [#1652](https://github.com/hrustalq/knowledge/issues/1652) | An `AccessCache` for the membership row and the scope, keyed `(userId, workspaceId, apiKeyId)`, `ACCESS_CACHE_TTL_MS` (default 5 s, `0` disables), invalidated at every ACL write in this process and from `acl.changed` / `permissions.changed` in every other. | shipped |
| 3 — policy caches across processes | [#1653](https://github.com/hrustalq/knowledge/issues/1653) | `acl.changed` / `permissions.changed` reach every process through `EventsSubscriber.all()`; `access.policy_changed` drops the features, auth-policy and editing-policy caches. | shipped |
| 4 — MCP guard coverage | [#1654](https://github.com/hrustalq/knowledge/issues/1654) | A registry-level spec failing any registered tool whose handler reaches its first `svc.*` call before a `guard.*` one, with a two-entry allowlist carrying a reason each; the scan and the runtime registry hold the same names. | shipped |

Phase 0 is behaviour-invisible groundwork. Phase 1 removes the inline checks, phase 2 makes the
reads cheap, phase 3 closes the 30 s policy window, phase 4 is a test-only guard and can follow
phase 1.

## Phase 0 — the request-scoped memo (#1650)

`apps/api/src/auth/access-context.ts` holds one `AsyncLocalStorage` store. The context is
`{ members, scopes }`: two maps keyed `${userId}:${workspaceId}`, each holding the pending promise
rather than its result, so two callers in one request await the same read instead of racing two.
Two maps because the two reads select different columns — the member row carries
`trusted_operator` and the capabilities, while the scope's own read carries the role alone — and
this phase changes no query shape.

- **Entered by a middleware, not a request-scoped provider.** `accessContextMiddleware` calls
  `store.run(newAccessContext(), next)` on the two HTTP entrypoints, `main.ts` and `git.main.ts`.
  A Nest request-scoped provider would make every consumer request-scoped with it; this way the
  memo is invisible to the container. The git entrypoint authenticates in `GitAccessService`
  rather than through `AuthGuard`, so nothing seeds the context — and nothing needs to.
- **`AccessService.requireRole`** reads the membership row through `memoMember`, after
  `requireKeyAllows`, the dev early return, `workspaceExists` and `AuthPolicyService.enforce`.
  Those stay outside the memo and run on every call: a key, a tombstone and the sign-in policy are
  re-decided each time, and their refusals still land. An admin still returns before the read.
- **`PermissionService.scopeFor`** is `memoScope` over the existing computation. The guard's
  `requireResource` and the handler's own `scopeFor` now share one computation; `scopeForUser` and
  `scopeForDocument` inherit it, keyed by the person they answer for.
- **The guard still reads the membership twice on a page route.** `scopeFor`'s role-only select and
  `requireRole`'s full row are different queries, and this phase changes no query shape; what the
  memo removes is the handler's second scope. Phase 2 is what makes the remaining reads cheap.
- **A failed load is not memoised.** A rejected promise is deleted from its map before the caller
  sees the error, so a transient PostgreSQL failure is retried by the next caller rather than
  poisoning the rest of the request. A refusal thrown by `scopeFor` itself (not a member) is just
  another rejection: dropped, and re-decided by the next call.
- **No request, no memo.** The worker, the learner and the stdio MCP process never enter a
  context, so `memoMember`/`memoScope` call the loader directly and their per-call reads are
  unchanged. A per-tool-call memo for MCP is a later decision.

What it does not change: no controller, decorator, guard metadata, cache TTL, environment
variable or query shape. `test/access-context.spec.ts` pins the read counts, the failure path, the
per-person key and the middleware; `test/live-acl.spec.ts` pins the one caller that must stay
fresh (below).

**Not a cache.** There is no TTL, no environment variable and no reuse across requests — phase 2
adds the process cache on top of this seam, and phase 0 must stay invisible in production.

## Phase 1 — the `@Policy` registry (#1651)

The ~20 checks that depended on the body or on the row a route loads are now **named policies** the
guard runs; no controller handler calls `requireRole`, `requireProjectManage`, `requireLevel` or
`requireCreateUnder` any more. A check that decides a route is visible on the route and tested once,
in `access-policies.spec.ts`, instead of once per handler.

- **`permissions/access-policy.ts`** holds the closed side of it: `POLICY_NAMES` (a tuple),
  `PolicyName` derived from it, `PolicyContext`, `AccessPolicy` and `AccessPolicyRegistry`.
  `@Policy(...names)` in `auth/access.decorator.ts` sets `POLICY_META`, typed on `PolicyName` — a
  typo is a compile error, and `run` throws `access policy <name> is not registered` rather than
  skipping a check the route declared.
- **`AclGuard` runs the declared names** after the role/resource check (and the connector/thread
  visibility checks) and before `@Feature`/history, in declaration order. It reads the metadata
  with `getAllAndOverride`, so a controller-level `@Policy` works later. Under `AUTH_MODE=none` the
  guard returns before the policies, exactly as the inline checks were no-ops there. `@Policy` on a
  handler without `@Access` is refused by a spec: the guard resolves the workspace through
  `@Access`, so such a policy would never run.
- **`PolicyContext` stays domain-free** — `principal`, `req`, the guard's `workspaceId`, the
  optional resolved `resource`, `params`/`body`/`query`, and the same `access`/`permissions`
  services the handler gets. That last pair is what keeps phase 0 load-bearing: a policy's
  `scopeFor` after the guard's `requireResource` reads the request memo, not a second scope.
- **Registration is per module instance.** `AccessPoliciesService` registers the ten policies that
  need only `PrismaService`, `AccessService`, `PermissionService` and `NotificationsService` in
  `onModuleInit` (`PermissionsCoreModule`). The two that need a domain resolver register from the
  module that owns it: `project-scaffold-admin` from a provider in `ProjectScaffoldCoreModule`,
  `web-source-page-view` from one in `ConnectorsModule`. A Nest module class has no lifecycle hook,
  and `PermissionsCoreModule` must not import `Projects*` or `Connectors*` (cycle). `PermissionsCoreModule`
  provides and exports the registry.
- **Nothing about a refusal moved.** Every policy delegates to the `require*` method the handler
  called, so a member's 403 keeps `{ canRequestAccess, resourceType, resourceId }` (or `level`/
  `required` where the level was short), a guest's is the same 404, and a switched-off feature is
  still a 404. The specs assert the body, not just the exception class.
- **A policy may repeat a domain read the handler makes** — scaffold blueprint resolution, the
  web-source tree page. The decision has to happen before the handler, and this phase adds no
  request cache for it.

The twelve names and the routes that declare them:

| policy | routes | rule |
| --- | --- | --- |
| `template-scope-admin` | `POST /v1/templates`, `PATCH /v1/templates/:id`, `…/:id/archive`, `…/:id/unarchive` | admin for a workspace-wide row or a built-in override; a project row stays editor |
| `glossary-workspace-term-admin` | `POST /v1/glossary`, `PATCH /v1/glossary/:id`, `DELETE /v1/glossary/:id` | admin for a workspace term; edit on the project for a project term |
| `glossary-document-view` | `POST /v1/glossary/suggest` | view on `body.documentId`, which the extractor reads |
| `project-scaffold-admin` | `POST /v1/projects/scaffold` | admin when a copied styleguide would be written (no `parentId`, no linked methodology) |
| `knowledge-health-admin-bulk` | `POST /v1/knowledge-health/bulk` | admin for `archive`/`unarchive` |
| `ai-learning-activation-admin` | `POST /v1/ai/agents/learnings` | admin when created `active` |
| `project-manage` | projects methodology preview/set, captures parent, work-item rules, verification thresholds | workspace admin or the project's maintainer |
| `document-create-under` | `POST /v1/documents`, `POST /v1/sources` | edit on the parent node, or on the project for a root page |
| `document-publish-manage` | `POST /v1/documents/:id/publish` | manage on the page |
| `workflow-root-edit` | `POST /v1/workflows/runs` | edit on `body.rootDocumentId` |
| `notification-subject-view` | `PUT /v1/notifications/subscriptions` | view on the subject, only while `state: watching` |
| `web-source-page-view` | the three connector tree-recipe writes | view on the page the recipe reads |

Two handlers keep an explicit call, and `test/controller-inline-acl.spec.ts` fails on a third:
`memory-banks.controller.ts` (a free-text bank id, so no `@Access` source resolves it and the
handler asserts `requireEnabled` itself) and `llms-txt.controller.ts` (a role probe that filters the
hub list, not a route gate). The same spec fails any new call of the four moved names outside those
two files.

Two consequences worth naming rather than discovering:

- **The feature gate runs after the policy.** On the four controllers that carry both `@Feature`
  and a policy (captures settings, knowledge-health bulk, workflow runs, web-source writes) a member
  short of the policy's bar sees the policy's 403 where a switched-off section used to answer 404
  first. The section stays hidden from everyone the policy admits, and the 403 names only the
  caller's own shortfall.
- **No caching yet.** The registry is a map looked up per request; phase 2 owns making the reads
  cheap, and phase 1 adds no TTL, no environment variable and no shared store.

## Phase 2 — the process-local cache (#1652)

`permissions/access-cache.service.ts` holds one `Map` on the process. Two facts live in it, and
nothing else:

- **`member:{workspaceId}:{userId}`** — the `WorkspaceMember` row `requireRole` reads, or `null`.
  "Not a member" is a fact bounded by the same TTL and dropped by the same events, so it is
  cached; a *rejection* is not, so a transient PostgreSQL failure costs one call rather than a TTL.
- **`scope:{workspaceId}:{userId}:{apiKeyId|session}`** — one `AccessScope`. The API key is part
  of the key because `readOnly` comes from the key, not from the person: a read-only key and a
  write key of one person hold different scopes and never answer for each other. A session has no
  key id, so the literal `session` stands in its place.

`get(key, owner, load)` is the whole surface: a hit inside `ACCESS_CACHE_TTL_MS` (default `5000`,
`0` disables the cache) returns the stored value; a miss awaits `load()`, stores it with `owner`
beside it and returns it. A drop matches on `owner`; no key string is ever parsed, and both ids are
canonicalised to lower case, because a UUID reaches a route in any casing while PostgreSQL and the
event frames spell it lower-case. `0` is the off switch — every call loads and nothing is stored,
so the cache is invisible when disabled. Expired entries are swept on every 256th store, so under
sustained traffic the map stays the TTL window instead of growing with every person the process
ever answered for (a burst followed by idle keeps at most the last 255 stores). A load that started
before a drop answers the request that opened it but is not stored — a generation counter rejects a
value that overlapped a drop — so the next request re-reads.

- **The memo stays first.** `memoMember` / `memoScope` are unchanged; the cache sits *inside* the
  loader closure they are given, so a request still asks it at most once per fact. `computeScope`'s
  membership read now goes through the same `memoMember` and `memberCacheKey` as `requireRole`, so
  a guarded request reads the row once even cold and phase 0's "one read per request" holds. The
  worker and the stdio MCP process have no memo and now ask the cache directly; the learner reads
  its scope through `acl-read.ts` and never touches this cache.
- **In-process, before publishing.** `AclEventsService.changed` drops the workspace and
  `permissionsChanged` drops the named people *before* it publishes or defers, so the writer's
  own next read is fresh even when Redis is down or the frame is lost. A platform-admin flag is
  person-wide with no workspace to name: `platformAdminChanged` drops that person in every
  workspace in the writing process, and every other process is bounded there by
  `ACCESS_CACHE_TTL_MS`.
- **Cross-process, from the frame.** `AccessCacheInvalidator` subscribes
  `EventsSubscriber.all()` in `onModuleInit` and unsubscribes in `onModuleDestroy`; it maps
  `acl.changed` → every entry of that workspace, and `permissions.changed` → that person's entries
  in that workspace. Any other frame is skipped; a frame missing what it names is logged and
  skipped. It never throws into the subscriber, because one exception would silence every later
  invalidation in the process. A drop of keys nothing holds is a no-op, so a repeated frame is
  harmless.
- **Placement.** The cache is provided and exported by `AuthCoreModule` — its first reader is
  `AccessService`, and `PermissionsCoreModule` already imports that module, so providing it there
  would invert the edge into a cycle. The invalidator is provided by `PermissionsCoreModule`,
  which imports `EventsSubscriberModule`; riding that module is what puts it in the API's, the
  worker's, the MCP's and the git process's graph, with no `*.main.ts` change. `LearnerModule` is
  the documented exception: it loads no `PermissionsCoreModule` and no Redis.
- **`workspaceExists` is never cached.** A deleted workspace must 404 on the very next request,
  and that read is security-relevant; it runs before the cache on every call.
- **No shared Redis.** Nothing filtered by an `AccessScope` leaves the process, so there is no
  second cache, no per-key TTL and no entry in `ReadCache`.

The ceiling: a revocation lands on the next request when the event fires; if the event is missed
(Redis down, a process that started after the frame), at most `ACCESS_CACHE_TTL_MS` later. A read
already in flight when the drop runs answers the request that opened it but is not stored, so the
next request reloads. A platform-admin change has no cross-process frame, because
`permissions.changed` names a workspace and a membership: the writing process drops the person
everywhere, and every other process is TTL-bound. `test/access-cache.spec.ts` pins the hit / miss /
boundary / expiry / rejection path, the in-flight drop, the `0` switch, key isolation and id
casing, all three drops, the drop-before-publish order, the invalidator's frames, the uncached
tombstone, `scopeFor`'s counts and the four entrypoint graphs.

## Phase 3 — policy caches across processes (#1653)

`FeaturesService`, `AuthPolicyService` and `EditingPolicyService` each kept a
per-workspace answer for 30 s and dropped only the writing process's copy, so a
second API or the worker could serve a switched-off section, an old sign-in
policy or an old editing policy for up to that long. This phase closes the
window with one event.

- **The event.** `access.policy_changed` carries
  `policy: AccessPolicyCache` — `'features' | 'auth' | 'editing'`, the closed
  tuple `ACCESS_POLICY_CACHES` in `packages/contracts` — and nothing else: no
  title, no page, nothing an `AccessScope` filters. It is a workspace
  broadcast, like `acl.changed`, and `notificationCategoryFor` maps it to no
  category on purpose: an admin editing a policy is not news for an inbox.
- **The four publishers**, each after its write and before the handler
  answers: `PUT /v1/workspaces/:id/features` and `…/purpose` publish
  `features`, `…/editing-policy` publishes `editing`, and
  `PUT /v1/workspaces/:id/auth-policy` publishes `auth`.
  `AclEventsService.policyChanged` is the one publisher, and it publishes
  only: the writing process's own entry was already dropped by
  `FeaturesService.set` / `setPurpose`, `AuthPolicyService.put` and
  `EditingPolicyService.set`, so the three services are not its dependencies.
- **The invalidator's mapping.** `AccessCacheInvalidator` applies the frame in
  every process that loads `PermissionsCoreModule` — the API, the worker, MCP
  and git: `features` → `FeaturesService.invalidate`, `auth` →
  `AuthPolicyService.invalidate` (with the id; the no-arg form clears every
  workspace), `editing` → `EditingPolicyService.invalidate`. A frame with no
  workspace, or a `policy` outside the tuple, is logged and skipped, never
  thrown into the subscriber.
- **Each service still drops its own copy**, before it publishes — so the
  writer's own next read is fresh even when Redis is down, and the frame is
  for the other processes only.
- **The 30 s TTL is unchanged.** `FEATURES_TTL_MS` and `POLICY_TTL_MS` stay
  30 000 ms, and are now only the backstop for a missed frame.
- **What is deliberately not cached:** nothing new. No value travels on the
  frame, no key of phase 2 moves, and none of these answers goes to Redis —
  the frame names a local cache to drop, it carries no state.

`test/access-policy-events.spec.ts` pins the vocabulary, the frame, two
service instances over one database (the acceptance case), the
one-cache-only drop, the guard, the TTL backstop, the four publishers and the
writer's own fresh read.

## Phase 4 — MCP guard coverage (#1654)

`apps/api/test/mcp-tool-acl.spec.ts` proves every registered tool's handler reaches a guard
before it reaches a service, so the hand-placed `guard.*` call is checked instead of trusted.

- **The rule.** A handler is guarded when its **first `svc.*` call** runs after a `guard.*` call —
  not necessarily as the literal first token. The shipped idiom binds the guard's result
  (`const workspaceId = await guard.doc(documentId, 'viewer')`) or passes it as an argument
  (`svc.projects.list({ workspaceId }, await guard.pages(workspaceId))`, whose arguments evaluate
  before the call). The issue's literal "the handler body must begin with `await guard.<method>(`"
  fails 25 shipped handlers: most bind the guard's result to a `const` rather than making it the
  bare first statement, some hand it to their first service call as an argument, two open with an
  argument check, two with a local helper, and `knowledge_whoami` has no guard at all. The spec
  enforces the convention, and the PR names the divergence.
- **What it scans.** Every non-spec `.ts` under `apps/api/src/mcp` — 29 files, 99 registrations.
  Wider than `tools/*.ts` on purpose: `capture-tools.ts` and `draft-tools.ts` register from the
  parent directory and account for 7 + 2 of the 99.
- **How.** The TypeScript compiler API, not a regex over handler text — an `inputSchema` block
  carries nested braces, commas and template strings a text scan mis-slices.
  `ts.createSourceFile` per file, then the third argument of every
  `server.registerTool('<name>', …, handler)`. A handler that is not a block-bodied function
  fails closed; a handler with no `guard.*` call at all fails; a handler whose first `svc.*` call
  has neither a `guard.*` before it nor one inside its own arguments fails. The parser and the
  rule are one pure function, `violations(files)`, so the synthetic cases — an unguarded handler,
  `await svc.x(); await guard.y();`, `svc.x(await guard.pages(ws))`, an expression-bodied handler
  — drive the same checker the shipped handlers go through.
- **The allowlist, two entries with a reason each.** `knowledge_whoami` returns the caller's
  identity and reach: no workspace resolves before it, and no scoped service is reached.
  `knowledge_request_access` must resolve the page's workspace through
  `svc.access.workspaceOfDocument` before it can guard that workspace — the resolver returns the
  id alone, `guard.pages(workspaceId)` is the very next line, and the REST twin is the same
  documented probe. Every violation must be allowlisted, and every allowlist entry must still
  match a current violation, so an entry cannot outlive the code that needed it.
- **Source and runtime agree, both ways.** `buildServer` registers through `trackTools`, so the
  spec builds a server for `DEV_PRINCIPAL` — an `Array(80)` of one callable Proxy stands in for
  every service, because `svc.aiReadable.enabled()` is the only dependency read at registration —
  and compares `Object.keys(server._registeredTools)` with the scanned names: 99 = 99, the two
  draft tools included. A source name that never registers, a registered tool the scan does not
  read, and a duplicate registration each fail.
- **Load-bearing.** Deleting `await guard.notes('read')` from `knowledge_list_notes` — whose next
  statement is `svc.notes.list(...)` — turns the real case red; restoring it turns it green.

No production source changed: the registry is enumerable through `buildServer` +
`_registeredTools` today, so the optional test seam in `mcp.service.ts` was not needed. The
declarative `access` field on a tool definition — `defineTool({ access })` — is a later
decision, not this phase.

## The visibility contract

A revocation lands on the **next request** when its event fires; the request is the unit the memo
lives for, and phase 2's cache is dropped before the frame is published. If the event is missed —
Redis down, a process that started after it — at most `ACCESS_CACHE_TTL_MS` passes before the next
request re-reads. A request that outlives the revocation — an assistant turn, a streamed answer —
holds the scope it opened with until it ends; the TTL bounds the next one rather than that one.
The three policy caches follow the same rule with their own event: `access.policy_changed` retires
one of them in every process, and its 30 s TTL bounds only a missed frame.

The one surface that keeps re-judging is the live stream. `LiveVisibility` caches a connection's
scope per person for `ACL_CACHE_TTL_MS` and drops it on `acl.changed`, so the SSE stream and the
WebSocket gateway see a grant change on the next frame; it therefore asks `scopeFor` through
`withoutAccessContext`, because a connection outlives the request that opened it and answering from
that request's memo would freeze the first frame's scope for the life of the stream. That bypasses
the memo but not phase 2's cache, which is safe because the same `acl.changed` frame drops both.
When the frame is missed, the stream's re-read can hit a phase-2 entry up to `ACCESS_CACHE_TTL_MS`
old, so its ceiling is roughly the sum of the two TTLs; when the frame arrives, both drop at once.
That TTL is the stream's own, from [48](48-page-permissions.md) — this phase adds no variable and
only keeps the stream out of the request memo.

## Operations

Phase 0 adds no variable and no migration — nothing for an operator to set, and no changelog entry:
no refusal, response or status changes for a request that ends as it starts. The one difference is
that a request keeps the scope it opened with (§ The visibility contract).

Phase 2 adds one variable and no migration:

| variable | default | what it does |
| --- | --- | --- |
| `ACCESS_CACHE_TTL_MS` | `5000` | How long a process trusts a cached membership row and `AccessScope` before reading PostgreSQL again, in milliseconds. `acl.changed` and `permissions.changed` drop the entry at the write and in every process that hears the frame; this bounds what a missed frame costs. `0` disables the cache. Distinct from `ACL_CACHE_TTL_MS`, which is the live stream's per-connection cache. |
