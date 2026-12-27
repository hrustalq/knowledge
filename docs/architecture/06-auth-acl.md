# 06 — Auth & ACLs

Two guards, resolved in PostgreSQL before a handler runs. Authentication says who
you are; authorization says which workspace you may touch, and it is answered
_before_ any graph or storage query is issued.

## What this is

`AUTH_MODE` switches the whole posture:

| Mode               | Behaviour                                                       |
| ------------------ | --------------------------------------------------------------- |
| `none` _(default)_ | Every request is a synthetic **dev principal** with full access |
| `api-key`          | `Authorization: Bearer` resolved against sessions or API keys   |

`none` is what keeps the demo and local web flows working with no signup. It is
also why **ACLs cannot be tested in dev mode** — bootstrap a key instead
(`make auth-bootstrap email=…`).

The dev principal's userId **is** the zeros `AUTHOR_ID_STUB`. That single fact
propagates into several deliberate accommodations elsewhere: merge approval gates
skip it (self-approval exclusion would otherwise deadlock every dev merge, see
[05](05-merge-review.md)), and notification actor-suppression skips it (every
request is the same principal, so suppressing it would leave the inbox
permanently empty).

## The two guards

`AuthModule` is `@Global()` and registers both as `APP_GUARD`. **Provider order
is execution order**: `AuthGuard` → `AclGuard`.

1. **`AuthGuard`** resolves the principal, or 401. `@Public()` opts a route out
   (signup, login, forgot/reset password). It reads, in order: an
   `Authorization: Bearer` header, a `?token=` ticket on an opted-in route, and
   the browser's session cookie:

   - **`@QueryTokenOk()`**: the SSE stream (`EventSource`) reads `?token=`, and
     it must be a single-use `kt_` URL ticket (`TokenAuthService.resolveTicket`).
     A `kn_` API key or a `ks_` session in a URL is a 401 even here, because
     either outlives the request in access logs, history and `Referer`. A caller
     mints the ticket first with `POST /v1/auth/url-ticket` (`@ReadKeyOk`). Off
     the opted-in routes a query token is ignored as if absent, so the request
     is a 401. `test/query-token.spec.ts` pins the route list, so a new route
     cannot opt in without a reviewed spec change.
   - **The `kn_token` session cookie** (#650), on every route that got neither:
     a `ks_` session only (`resolveSessionCookie`).

   Query values named `token` are masked in the API's request and error logs
   (`redactUrl`) and in the bundled Caddy access log.

### The browser session is an HttpOnly cookie (#650)

The browser never holds its session token where a script can read it. Login,
signup, the SSO exchange and LDAP sign-in answer with `Set-Cookie:
kn_token=ks_…; HttpOnly; SameSite=Lax; Path=/`, expiring with the session, plus
`Secure` whenever `WEB_BASE_URL` is `https:` (the request reaches the API over
plain HTTP behind the proxies, so the configured origin decides, not the
request). Their JSON bodies carry `expiresAt` and `me`, never the token. Logout
revokes the session and clears the cookie. `session-cookie.ts` holds both.

Before this, the token sat in `localStorage` and in a cookie JS wrote itself, so
any XSS in the untrusted text the app renders (page markdown, imported HTML,
connector content, agent output) could send a 30-day bearer token anywhere.
Now an XSS can act as the reader while the tab is open, but cannot carry the
session off.

- **CSRF.** A cookie rides along on every request the browser makes, so an
  unsafe method authenticated by it must also carry `X-Requested-With`
  (`cookieCsrfOk`), else 403 `reason: 'csrf'`. A cross-site form cannot set a
  header, and a cross-site script cannot add one without a CORS preflight,
  which the API never answers: it enables no CORS. The web sends
  `CSRF_HEADER` (`@knowledge/contracts`) on every call. A bearer header or a
  ticket is not ambient and needs no such proof. `SameSite=Lax` also keeps the
  cookie off cross-site subresource requests.
- **SSR.** `server.js` reads the cookie from the page request and the render's
  API calls send it as a bearer, so signed-in pages still arrive rendered.
- **Sockets and streams.** The live WebSocket, the SSE stream and collab each
  get a `kt_` ticket minted over the cookie, per (re)connect. The WebSocket
  gateway never reads the cookie, so a cross-site page cannot open a socket as
  the reader.
- **API keys and MCP** are unchanged: `Authorization: Bearer kn_…`.
- **Migration.** A tab signed in before the change still has the token in
  `localStorage`; on its next load it posts it once as a bearer to
  `POST /v1/auth/session-cookie`, gets the cookie, and deletes its copy. The
  route accepts a live `ks_` session only, never an API key. It is a
  one-release bridge, marked `ponytail:` on both ends.
- **What it does not stop.** An XSS in an open tab can still call the API as
  the reader, including minting an API key. HttpOnly limits the damage to the
  life of the tab, it does not remove it.

`test/session-cookie.spec.ts` pins the cookie attributes, the token-free body,
logout and the migration; `test/query-token.spec.ts` pins the cookie on every
route and the CSRF rule; `test/url-tickets.spec.ts` pins what a ticket may
carry.

2. **`AclGuard`** reads `@Access(role, source)` metadata, resolves the target
   **workspace in PostgreSQL**, and 403s on failure.

**Status codes are a convention worth keeping: 401 is always `AuthGuard`, 403 is
always `AclGuard`/`AccessService`.**

`source` names where the workspace is found — `body`/`query` carry a
`workspaceId` field, while `document`, `merge-request`, `job`, `workspace`,
`project`, `glossary-term`, `connector`, `saved-filter` and the rest resolve a
`:id` param to its owning workspace. A resource id from another tenant therefore
**403s before the handler sees it**.

Each id-param source is one row of `WORKSPACE_SOURCES`
(`apps/api/src/auth/workspace-sources.ts`): the param, the invalid-id subject,
the 404 message and how PostgreSQL finds the owner — its own `workspace_id`
column, or a join through a parent for the few that have none (a merge request
through its page, a site version through its site). `WorkspaceSource` is
derived from the table's keys, the guard looks the row up, and
`AccessService.workspaceOf(source, id)` is the one resolver services call too.
A new resource is a new row; nothing else changes.

Two consequences:

- **A new route without `@Access` is authenticated-only with no workspace
  check.** This is the single easiest security mistake to make in this codebase.
- **A route with no single workspace to resolve cannot use `@Access`.** Write an
  explicit assertion instead — `GET /v1/users/:id/avatar` uses
  `assertCanSeeUser`, which asks in one indexed query whether the caller shares
  _any_ workspace with the subject. "Any authenticated caller" would let one
  tenant enumerate another's people.

Saved filters forced the first non-uuid param parse: `intId()` beside `uuid()`,
because that resource is keyed by an autoincrementing integer
([05](05-merge-review.md)).

### The policy layer beside `@Access` (#1651)

`@Access` answers one question — the minimum workspace role, on a workspace the
guard resolves first. A rule that depends on the request body or on the row the
route loads is declared beside it as `@Policy('name')` and run by the same
`AclGuard`, after the role (and connector/thread) check and before `@Feature`
and history:

```ts
@Patch(':id/settings/workflows')
@Access('editor', 'project')
@Policy('project-manage')
update(...) { ... }
```

The names are a closed tuple in `permissions/access-policy.ts`, so a typo does
not compile; `test/access-policy-registry.spec.ts` proves every name is
registered in the API graph and that an unregistered name throws instead of
skipping the check. `AccessPolicyRegistry` and the ten request-shaped policies
are provided by `PermissionsCoreModule`; the two that need a domain resolver
register from the module that owns it — `project-scaffold-admin` from
`ProjectScaffoldCoreModule`, `web-source-page-view` from `ConnectorsModule` — so
the permissions module imports neither `Projects*` nor `Connectors*`.
A policy receives the principal, the resolved `workspaceId`,
`params`/`body`/`query` and the same `AccessService`/`PermissionService` the
handler gets, so its `scopeFor` shares the request memo
([90](../features/90-declarative-access.md)). It refuses with the very
`require*` call the handler used, which is what keeps a member's 403 and a
guest's 404 byte-identical. Controllers do not call `require*` themselves; the
two exceptions and the drift spec are named in `conventions.md` § Page
permissions.

## Roles

`guest < viewer < editor < admin`, held in `workspace_members`
(`WORKSPACE_ROLES` in contracts), plus a separate **`trusted_operator`** flag
that is not a role — it gates the raw graph query and nothing else.

Beside both sit **member capabilities** (#468), below.

**`guest`** (issue #76) sits below the ladder at `ROLE_ORDER.guest = -1`, so
every `@Access('viewer', …)` route refuses one with no special case. A guest
reads only what is granted to them or their groups (see _Page restrictions_
below): they pass a `'document'`, `'merge-request'` or `'project'` route when the
page level covers it, and a workspace-level route only when it is marked
`@Access(…, { guests: true })`, which promises the handler filters its answer
by the caller's scope (the document list and tree, the project list). Code that
asks "is this person a member" directly rather than through `requireRole` —
mention recipients, page owners, members-only site audiences, the llms.txt hub,
MCP `whoami` — filters with `WORKSPACE_READER` (`auth/principal.ts`).
Notifications follow page visibility instead (below), so a guest is told about
the pages granted to them and nothing else.

**User groups** (`user_groups`, `user_group_members`) are workspace-scoped sets
of members that restrictions grant to. `source` is `manual`, `connector`
(mirrored by ACL sync) or `scim`; the API answers 409 to any edit of a
non-manual group, since the next sync would undo it. Members must already belong
to the workspace. `WorkspacesService.removeMember` deletes a person's group rows
and their page grants with their membership, and deleting a group deletes the
grants to it, so a re-added person or a reused id inherits nothing.

## Page restrictions

Issue #76, phase 2. The workspace is still the tenant boundary; below it a
**project or a page can be restricted**, with `view | edit | manage` grants to
people or groups (`access_grants`, no FK on subject or resource).

- **View is intersective down the chain** project → root → … → page. A reader
  must hold a grant on _every_ restricted node, so restricting a page hides its
  subtree and a child can narrow but never re-open. An empty table reproduces
  the old behaviour exactly: nothing restricted, nobody filtered.
- **The workspace role is the ceiling.** A viewer with an `edit` grant reads.
  Edit is decided by the nearest restricted node carrying any edit/manage grant;
  without one, `editor` edits as before. Manage (change restrictions) belongs to
  whoever edits until the chain names a manager, then only to holders of a
  manage grant — an editor may restrict an open page, and keeps it once they do.
- **Guests** reach only nodes with a grant on their chain, at no more than edit.
- **Workspace and platform admins bypass**, as they control membership anyway.
  A bypass read of something no grant admits them to writes `acl.bypass` into
  `audit_logs` (at most once a minute per admin and page).
- A read-only key caps every level at view.

The rule is one pure function, `levelOn` (`permissions/access-scope.ts`), used
by the guard, the access routes and `whoCanOpen` (reviewers).

**The visibility predicate is denormalized.** `documents.restricted_by` holds
the ids of every restricted node on the page's chain, outermost first.
`PermissionService.scopeFor(principal, workspaceId)` computes an `AccessScope`
once per request — `denied` (restricted nodes the caller holds no grant on) and
`granted` (nodes they hold any grant on) — and a page is visible iff
`restricted_by && denied` is empty (GIN index), plus, for a guest, a granted id
on its chain. The answer may come from the process-local cache described in
[10](10-caching.md#the-process-local-access-cache): an `acl.changed` /
`permissions.changed` frame drops it, a missed frame bounds it at
`ACCESS_CACHE_TTL_MS`, and `workspaceExists` is checked without caching for members
and platform admins on every request. It has three spellings — `canSee` (memory), `visibilityWhere`
(Prisma) and `visibilitySql` (raw) — kept adjacent and pinned against each
other in `test/permissions.spec.ts`. **Every service method that returns pages
takes a required `AccessScope`**, so a new call site cannot forget it.

`restricted_by` is rewritten only by `PermissionService.recomputeRestrictedBy`:
one statement over a subtree (left-anchored `path LIKE`) or a project, run inside
the transaction that created, moved or re-projected a page, flipped a switch or
deleted a project into another. Rows whose value is already right keep their
`acl_version`; changed rows bump it, and the worker's `AclRestampSweeper` copies
the new value onto the search stores' `aclNodes` stamps — see
[04](04-search-graph.md#page-restrictions).

**The guard checks the resource.** For `'document'`, `'merge-request'` (its
page) and `'project'` sources, `AclGuard` keeps the resolved id and calls
`PermissionService.requireResource`, mapping viewer→view, editor→edit,
admin→manage. A page the caller may not open is a **404 for a guest** and a
**403 `{ canRequestAccess, resourceType, resourceId }` for a member — never its
title**. MCP's `guard.doc/mr/project` call the same method.

Restricted pages never leave the workspace's own access model: a share link to
one is refused (409 `share.restricted`) and an existing one 404s; published
sites, llms.txt and the workspace/project listings carry only pages with an
empty `restricted_by`; exports hold what the requester may open, resolved again
in the worker from `requested_by`.

`users.is_admin` is a **platform** admin: it bypasses workspace ACLs entirely and
gates `@PlatformAdmin()` routes (`GET/POST/PATCH /v1/users`). **Self-disable and
self-de-admin are blocked** — the one thing a platform admin may not do is remove
the last way back in. `make auth-bootstrap` marks its user platform admin by
default.

`WorkspacesService` holds the matching invariant for workspaces: **the last admin
cannot be demoted or removed.**

### Who hears about what (#76, phase 5)

The same predicate reaches the per-person surfaces:

- **Notifications.** `NotificationsService.deliver` keeps a recipient only if
  `whoCanOpen` admits them to the event's page, or project. An event about
  neither (a run, an import) still skips guests. `whoCanOpen` and
  `resolveChain` live as plain functions in `permissions/acl-read.ts`, because
  `NotificationsService` may not inject `PermissionService`: the permission
  module publishes through `EventsModule`, which imports notifications. A
  mention of someone who cannot open the page notifies nobody, and the thread
  routes return them in `mentionedWithoutAccess`. The answer to someone's own
  access request is the one row sent with `requireAccess: false`, and it carries
  no title.
- **Activity.** `ActivityService.list` and `calendar` take the caller's
  `AccessScope` and pick rows in SQL: `NOT EXISTS` a hidden page for a member,
  `EXISTS` a visible page for a guest. They page by `(created_at, id)` with the
  same cursor as before. A row about a deleted page stays visible, as it did.
- **Live events.** `LiveVisibility` (`events/live-visibility.ts`) is shared by
  the SSE stream and the WS gateway. It caches each connection's scope for
  `ACL_CACHE_TTL_MS`, reads a page's chain once per frame and only when some
  listener's scope hides anything, and judges frames in order. `acl.changed`,
  published by `AclEventsService` from the access dialog, group membership
  edits and approvals, names no page. It clears the cache and tells clients to
  refetch.
- **Access requests** (`access_requests`, `AccessRequestsService`). Approving
  grants the decided level on every restricted node on the chain that the
  requester lacked a grant on (`grantTargets`), because view is intersective.
  The approver must manage each of those nodes. Managers to notify are the
  holders of manage grants on the chain plus the workspace admins. A partial
  unique index allows one pending request per person and node. Expiry is a
  due check in the API's `AccessRequestSweeper` tick.

## Credentials

Everything is hashed; nothing reversible is stored.

| Secret            | Prefix   | Storage                                                                            |
| ----------------- | -------- | ---------------------------------------------------------------------------------- |
| Password          | —        | **scrypt** via `node:crypto`, no dependencies                                      |
| Session token     | `ks_`    | SHA-256 in `sessions`                                                              |
| API key           | `kn_`    | SHA-256 in `api_keys` (many per user)                                              |
| Reset token       | `kr_`    | SHA-256, single-use, TTL `AUTH_RESET_TTL_MIN` (an invite: `AUTH_INVITE_TTL_HOURS`) |
| Verify token      | `kv_`    | SHA-256 + the address it was sent to, single-use, TTL `AUTH_VERIFY_TTL_HOURS`      |
| URL ticket        | `kt_`    | SHA-256 key in Redis, `GETDEL` on use, TTL `AUTH_URL_TICKET_TTL_SEC` (60 s)        |
| SCIM token        | `kscim_` | SHA-256 in `scim_tokens`, one workspace each, shown once                           |
| SSO exchange code | —        | SHA-256 on its `sso_auth_requests` row, single-use, 60 s, in a URL fragment only   |

The one reversible secret is an identity provider's: an OIDC client secret, a
SAML SP private key or an LDAP bind password, held in
`identity_providers.secret_cipher` under `ai/secret-box.ts` (AES-256-GCM,
`SETTINGS_ENCRYPTION_KEY`) and write-only over the API (`hasSecret`).

API keys are **shown once** — at bootstrap, or on Settings → Connect AI — and
never retrievable. A key may be **read-only**, **pinned to one workspace**, or
**expiring**; that narrowing rides on the principal (`principal.apiKey`) and is
enforced inside `requireRole`, ahead of the platform-admin shortcut, so it can
only ever take rights away. A read-only key is also refused any non-GET route
without `@Access` unless the route is `@ReadKeyOk()` (only `POST /v1/mcp`). Keys
are managed from a session only — never with another key.

A third scope, **`capture`** (#73, [features/50](../features/50-agent-memory.md)),
is read-like everywhere except on calls flagged `{ capture: true }`. On those it
passes up to `editor` and never past it. The flag rides through
`requireRole(…, { capture })`, `PermissionService.requireResource(…, { capture })`,
`@Access(role, source, { capture: true })` and the MCP guards
`guard.captureWs` / `guard.captureDoc`. Only the capture tools,
`POST /v1/captures` and `POST /v1/assistant/messages/:id/capture` set it. Approve,
reject, merge and approving a merge request do not, so what proposes a capture
can never decide it. On a flagged page call, `requireResource` lifts the key's
page level from view-capped to the person's own. A capture key may carry a
project pin (`api_keys.project_ids`). Only capture keys accept one, and it
narrows where the key may capture, not what it reads. `CaptureService`
enforces it. A stored scope is parsed fail-closed by `apiKeyScopeOf`: an
unknown value reads as `read`, never `write`. For the `AclGuard` rule on
unscoped non-GET routes, a capture key counts as read-only. See
[features/33](../features/33-connect-ai.md). Disabled users
401 on both token kinds. Resetting a password, disabling a user, or an admin
overriding a password all **revoke sessions**.

Reset, invite and verify links are **mailed** by the worker
([features/41](../features/41-mail.md)); under the default `MAIL_TRANSPORT=log`
the whole message lands in the worker log instead. Reset and verify tokens are
echoed as `debugToken` only when `AUTH_ECHO_TOKENS=true` (#1093; off by default, set in
`.env.example`, refused under `NODE_ENV=production`). `validateEnv` also refuses
`NODE_ENV=production` with `AUTH_MODE=none` unless `AUTH_ALLOW_NONE_IN_PRODUCTION=true`.
Those refusals hang on `NODE_ENV`, whose schema default is `development`; the
images pin it instead (`ENV NODE_ENV=production` in `Dockerfile.api` and
`Dockerfile.web`), so a deployment whose environment lost the line still runs
as production and still refuses (#1143).
Signup mails a confirmation link. Following it sets `users.email_verified_at`.
When the stored policy requires verification, an unverified **session** reaches
only the `@UnverifiedOk` routes (403 `emailUnverified` elsewhere, WS close 4403).
The HTTP guard, live and collaboration sockets and browser-bound OAuth
callbacks check the same rule. Live credentials are checked again on the
periodic connection check. API keys retain their own scope restrictions.

After any required verification, the web router sends a non-admin session with no
memberships from workspace tools to `/setup/workspace` before reading workspace
permissions or features. A link naming an unavailable workspace goes to
`/404`. OAuth consent and site sign-in perform their own checks without
selecting a demo workspace. The welcome screen shows creation only when
`me.canCreateWorkspace` is true. Otherwise it explains who can grant access
and how to use an invitation. **Check access** refreshes `/v1/me` and the
discovery list. A new membership starts a fresh load at Home with the same
session. A failed check or unconfirmed sign-out can be retried.

Profile and enabled personal Notes are reachable from setup. The router
uses `meta.personal` to render these pages without the workspace rail, tree,
recordings or settings navigation when the session has no memberships.
`me.notesEnabled` must be explicitly true to offer Notes. A verified account
can also discover workspaces. If verification is optional, setup offers
the confirmation page before discovery becomes available. Signup and required
verification preserve validated personal, independent and workspace
bookmarks. [Optional personal setup](11-web-modules.md#personal-entry-2039)
keeps the query and fragment through the handoff. **Check access** on
the verification page lets the original tab resume after a different tab
confirms the address. A membership discovered on Profile takes effect in
the workspace shell only after navigation runs the workspace guards.

A reader of an empty workspace can opt in via `/setup/workspace?create=1`
when creation is open.
The creator can add a first project before switching workspace. The switch
reloads the session and lets the [purpose wizard](../features/77-workspace-purpose.md)
run with the new workspace's permissions.

### Independent platform access policy (#2014)

`auth/platform-access-policy.ts` defines the decisions for a complete platform
policy. `PlatformAccessPolicyService` stores and validates that snapshot.
The API reads the saved policy at execution time (#2017). Use Administration
→ Registration & Access to change it. The environment report no longer
includes a signup switch. Changing the environment cannot rewrite the policy.

| Setting | Fresh production value | Other choices |
| --- | --- | --- |
| Direct registration | Invitation only | Open or approval required |
| Workspace creation | Platform admin only | Self-service or approval required |
| Email verification | Required | Optional |
| Default membership | None | One workspace and a Viewer, Editor or workspace Admin role |

Fresh values apply only to a new installation. An incomplete or unknown
policy denies both decisions. Only `allow` authorizes the action. Verification
and approval outcomes confer no access. A registered person can create under
self-service even when direct signup is closed. Opening signup leaves the
creation rule unchanged. Pending registration blocks creation, and a key
cannot exceed its scope or workspace pin.

The caller establishes eligibility from current identity and provider checks
and validates any invitation or managed grant. A refused grant cannot fall
back to open signup. Eligible invitations, SSO and SCIM keep their own grants
and skip public registration approval and default enrollment. SSO still
requires provider eligibility, verified claims and domain authority for
address linking and JIT. After external authentication, LDAP, OIDC and SAML
recheck the provider version and eligibility under a shared lock through
account resolution and role synchronization.
Exchange also checks that the provider is still enabled.

The login page and a direct visit to `/signup` both check the public options.
With SSO enabled, signup checks the email through discovery before asking
for a name and password. A failed check offers a retry. Invited signup
checks the invitation's own `signupAllowed` with the token held in the tab.
A query parameter alone cannot open that form.

`GET /v1/auth/sso/providers` reports `signupEnabled`, `registrationRequestEnabled` and
`emailVerificationRequired` even with SSO disabled. The first flag describes
public password signup. `POST /v1/auth/sso/discover` checks the password ceiling,
break-glass exceptions and enforced domains for the address, without an account
lookup. An exception for existing admins permits a password prompt without
opening signup. Both endpoints omit the default workspace and role. Treat a
missing flag from a legacy API as unavailable. Under approval-required
registration, direct `POST /v1/auth/signup` stays closed and applicants use
the separate request endpoint below. In creation approval mode only
platform admins can create directly.

Eligible, uninvited applicants receive the default in effect at approval.
For open signup with optional verification the grant commits with signup.
When open signup requires proof,
the initial verification row records the selected workspace and role along
with the account and address. Existing links have no pending grant. A resend
or a password reset can also prove the address. Only the first transition to
verified can claim the original grant under the current policy. A changed
grant, closed registration, invitation or managed identity prevents enrollment.
A database trigger cancels the pending grant when any workspace membership
is added, even if that membership is later revoked. Neither sign-in nor a
replayed link restores removed roles. Verification, reset and intervening
grants lock the account before the pending link to avoid deadlocks. Grants
invalidate cached permissions.
The target must still exist and be active. There is no fallback, and even
workspace Admin grants no trusted operator or platform authority. The
[console](#console-policy-edits-2018) previews the impact of each choice.

Signup, enrollment and workspace creation take a shared lock on the policy
row until their transaction commits. Password session issuance locks the user
row and rechecks the credentials so that a concurrent reset or managed
account claim either prevents that session or revokes it.

### Onboarding request history (#2020)

`OnboardingRequestsService` in the API's auth module owns the internal
application lifecycle. Each workflow scopes its routes to its own request kinds.
Page and project requests still use `AccessRequestsService` and the existing
node managers.

| Request | Stored target | Decision authority |
| --- | --- | --- |
| Registration | Applicant account | Platform admin |
| Workspace creation | Proposed workspace name | Platform admin |
| Membership or elevation | Workspace ID and requested role | Explicit admin member of that live workspace |

An authenticated session supplies the owner or actor. A person can read
their own history and withdraw their pending application. A reviewer can
read and decide another person's request. The service locks each actor's
active account and rechecks that their session is still live after waiting
for the request and authority locks. It holds those rows and, for local
review, the admin membership and workspace through commit. Local review also checks the current workspace sign-in
policy. An implicit platform admin role alone cannot decide local requests.

Submission records a pending event with the applicant's optional
justification. One pending request per owner, kind and target is allowed.
Changing a requested role does not bypass this limit. Withdrawal, rejection,
approval or expiry ends the request. Each event records its timestamp,
actor and optional reason. Expiry has no human actor. The system can call
`expire(id)` when due. A late review or withdrawal also records expiry,
discarding the attempted decision and its reason. History reads report
persisted events and do not schedule or apply expiry.

All terminal actions lock the request before checking the deadline against
the database clock. A guarded update claims the pending row. A competing
decision or retry gets a conflict. The winning transaction appends exactly
one terminal event. Only approval invokes the matching workflow's grant
callback with the stored request. Use its transaction client for writes,
let failures abort the transaction and defer external effects until commit.
The registration, creation and membership workflows supply eligibility
checks and deadlines. They must recheck policy and the applicant's current
eligibility inside the grant.

### Registration and workspace creation requests (#2021)

The API supports applications when the corresponding stored policy is
`approval-required`. The controls for enabling these modes remain staged
for #2026. All authenticated actions below require a real login session.

| Method and path | Caller and effect |
| --- | --- |
| `POST /v1/auth/registration-requests` | Public. Send the signup fields and optional `justification`. To reapply, include a fresh `resetToken` as described below. Uses the signup rate limits and password restrictions. Returns a cookie and `AuthSessionResponse` with `registrationRequestId`. |
| `POST /v1/platform-requests/workspace-creation` | Registered person. Send `name` and optional `justification`. No existing membership needed. |
| `GET /v1/platform-requests/:id` | Applicant. Read status, justification, decision reason and any created workspace ID. |
| `POST /v1/platform-requests/:id/withdraw` | Applicant. End a pending request. |
| `GET /v1/platform-requests/:id/review` | Platform admin. Read the request by ID. |
| `POST /v1/platform-requests/:id/decision` | Platform admin, excluding the applicant. Send `decision` (`approved` or `rejected`) and a nonblank `reason`. |

`PlatformRequestResponse` covers only registration and creation. Keep
membership and elevation (#2022) under workspace authority, including on
rejection. A justification
or reason can contain up to 2,000 characters. Applications last 30 days.
Status reads settle overdue requests through the shared expiry operation.
The database clock decides the outcome of late actions. A duplicate pending
application or repeat decision returns 409. Read status after a lost response.

The applicant account, verification link, first session, request and opening
event commit together. The latest registration restricts the person until admission,
even after rejection, withdrawal, expiry or a change to open signup.
Verification proves the address only. The applicant can sign in again to
check status, withdraw, request another verification email or sign out.
Only those session handlers carry `@ApplicantOk()`. Ordinary protected routes
return 403 with `reason: registrationRequired`, including `/v1/me` and
preference writes. Login suppresses notes, memberships and admin or creation
rights. The same registration check covers keys, OAuth, tickets, sockets,
background principals, account linking and password recovery. Accounts with
no registration request retain their own access rules. A workspace request
leaves personal tools and preferences available.

Approval rechecks the current policy and active accounts within the decision
transaction. Registration also checks password eligibility, enforced domains
and required verification. Approval admits the existing session on its next
request. The same transaction applies the default workspace and role in
force at approval. A managed identity, an invitation grant or an existing
membership takes priority. A later sign-in never replays enrollment.
Creation uses the server-generated request UUID as the new workspace ID.
The founding admin and trusted operator grant goes to the applicant. The
workspace, grant, audit record and decision all commit together. The request
stays platform-scoped even after creation.

#### Recovering a closed registration

A pending application blocks password recovery, SSO linking and invitation
actions. After withdrawal, rejection or expiry, the mailbox owner can use
`POST /v1/auth/forgot-password` without knowing the old password. Password
recovery, password login and SSO sign-in settle overdue applications
through the same expiry operation as status reads. The reset link is single-use and bound to the current
closed request and address. The usual password and domain restrictions apply.

- To reapply while registration requires approval, send the mailed `kr_`
  token as `resetToken` to `POST /v1/auth/registration-requests` with the
  matching email, display name, new password and optional justification.
  The API verifies the address, replaces the credentials, revokes previous
  sessions and links, and opens a new restricted session and pending
  application in one transaction. The previous request and events stay intact.
- To sign in for an invitation, the owner can instead redeem that link at
  `POST /v1/auth/reset-password`. The account stays restricted. For SSO,
  a provider authorized for the verified address can sign the recipient
  in when a live invitation exists. This sign-in skips group and JIT grants.
- Only a verified recipient can review and accept the offer. For a closed
  registration, send the `reviewId` from review alongside the invitation
  token on acceptance. A change of session, invitation or application
  requires another review. The API rechecks the invitation, sender,
  recipient and sign-in requirements under the account and workspace locks.
  Acceptance clears the old password and other credentials, keeps the
  confirming session, and grants only the invited role. Use SSO or reset the
  password for the next sign-in.

Acceptance records the invitation's existing authorization as a completed
registration with the invitation UUID and a single approval event naming
the inviter. It creates no pending request and requires no platform decision.
This record survives workspace deletion. Reapplication and acceptance
serialize on the account so only one path can win. Neither email proof nor
a policy change admits a closed applicant.

#### Onboarding request migration and rollback

Apply `20271226140000_onboarding_requests` with `prisma migrate deploy`.
It creates two empty tables, with no changes to existing accounts or grants.
Leave both tables in place on rollback. Older APIs ignore them. Before
accepting registration applications, drain older instances on all credential
paths. Keep those versions out of service while any unapproved registrations
exist, including rejected, expired or withdrawn applications. They would
treat applicants as ordinary accounts. If requests have been written,
pause workspace deletion on older instances until the
new teardown code is active again. It deletes workspace-scoped applications
and their events together. Platform applications stay with the applicant.

#### OIDC logout migration and rollback

Apply `20271226150000_oidc_logout_subject` with `prisma migrate deploy`
before starting the new API. It adds nullable `idp_subject_hash` columns
and provider-scoped indexes to `sso_auth_requests` and `sessions`. Allow
for writes to pause during index creation. Existing rows stay null. A
current account link cannot prove which subject opened a previous session.

Drain older callback, exchange and logout handlers before enabling
registration requests. Older logout handlers leave no marker for callbacks
still in flight. Pause new OIDC starts and let existing login states and
60-second codes expire during the transition.
Leave the columns and indexes on rollback. Older APIs ignore the binding
and can miss subject-only logout after identity removal. Before restoring
older handlers, pause OIDC sign-in, drain exchanges and revoke affected
unlinked sessions or wait for them to expire. The restrictions above for
unapproved accounts still apply.

### Console policy edits (#2018)

`GET /v1/admin/access-policy` returns the saved snapshot, revision, password
login ceiling and active enrollment target name. Only a platform administrator
session or the development principal can read or change it. A fresh installation
at revision 1 shows the first-run checklist. Its first `PATCH` confirms all
four settings and advances the revision even if the defaults stand. Older
consoles may omit `defaultMembership` when confirming the other three fields.
Upgrades and later edits send exactly one field with the displayed `revision`.

| Field | Accepted values |
| --- | --- |
| `registration` | `invitation-only`, `approval-required`, `open` |
| `requireVerifiedEmail` | `true` or `false` |
| `workspaceCreation` | `admin-only`, `approval-required`, `self-service` |
| `defaultMembership` | `null` to disable, or an object with `workspaceId` and `role` (`viewer`, `editor` or `admin`) |

The console lists active targets from `GET /v1/workspaces`. The server rechecks a
submitted target under the policy lock. A missing or deleted workspace returns
400 with `details.reason = workspaceUnavailable`. Refresh the list and select
another target or disable enrollment. Omitting this section preserves the
stored grant even when its workspace is no longer available.

`AdminAccessService` locks the policy, rechecks the principal and session,
then uses `PlatformAccessPolicyService.replace` for the fleet, revision and
[administrator login checks](#first-administrator-and-recovery-2016).
A stale revision returns 409 and requires an explicit reload. A 409 with
`details.reason = lastAdminLogin` leaves the draft editable. An unavailable
fleet check returns 503. The required platform audit event
`acl.platform_policy_updated` records the actor, IP, first-run flag, new
revision and both policies in the same transaction. A failed audit rolls
back the policy change. To test competing saves, run
`test/admin-access.e2e-spec.ts` with `ADMIN_ACCESS_EMPTY_DB=yes` only on a
freshly migrated disposable database. It commits an administrator, sessions,
the winning policy and its audit record.

### Workspace discovery and role requests (#2022)

Workspaces start private. An explicit workspace admin can change **Settings
→ General → Workspace discovery** using `GET` and `PUT` on
`/v1/workspaces/:id/discovery`. The modes are `private`, `verified` (any
verified account) and `domain`. Domain mode additionally requires an exact
match between the account’s verified email domain and a verified
`sso_domains` row belonging to this workspace. An unverified claim, a
subdomain or a domain held by another workspace grants no visibility.
Verified domains and email domains use the same canonical ASCII spelling
for internationalized names. With no matching proof the workspace stays hidden.

On member routes and MCP tools, an outsider presenting a workspace ID
receives the same 403 for private and unknown IDs. Check membership before
looking up existence or SSO policy. Local admin discovery routes return
404 in both cases. Members and platform admins still receive 404 for a
deleted workspace.

The public `GET /v1/auth/sso/providers` probe returns platform-wide login
buttons. A `workspaceId` adds buttons only for a live `ks_` session with
explicit membership in that active workspace. A bearer header takes
precedence over the session cookie. An API key or platform admin status
alone grants no visibility. Missing and private workspaces give outsiders
the same response. Email-first discovery still uses domain proof.

The reusable `WorkspaceDiscovery` section appears on the no-membership
setup page and in profile settings. `GET /v1/me/workspace-discovery` uses
the live session and verified account. Search filters the returned names
locally. The response includes eligible IDs, names, stable slugs, request kind,
available roles and the caller’s latest request status, role, ID and
decision reason. A workspace that goes private disappears from this list.
The applicant can still check membership via **Check access**.

`POST /v1/me/workspace-discovery/:id/requests` takes `requestedRole` and
optional `justification`. Private, unknown, deleted and domain-ineligible
IDs all return the same 404. The server derives membership or elevation
from the current membership. Only a higher role on a manual membership
can be requested. The deadline is 30 days. A retry returns the existing
request, even after a decision. To apply again after a terminal outcome,
send its ID as `previousRequestId`. A competing role returns 409. A past
deadline appears as expired on read and is recorded in history on the
next expiry sweep, decision or reapplication.

An explicit local admin can send `decision` (`approve` or `reject`) and an
optional `reason` to `POST /v1/workspaces/:id/requests/:requestId/decision`.
The guard checks local membership before resolving workspace existence or
SSO policy. The request service checks the decision authority again under
lock. Approval rechecks the account, visibility and domain proof in the
grant transaction and uses the stored role. An intervening membership,
a lost membership during elevation or an identity-managed role prevents
a conflicting grant. Elevation preserves capabilities and trusted operator
status. The existing sign-in policy continues to govern workspace access.

Apply `20271226150000_workspace_discovery` before upgrading. Its single
column defaults to private for both existing rows and new writes from
older APIs. Leave it in place on rollback. Older versions ignore it.

### Applicant and review inboxes (#2025)

The public registration form uses `registrationRequestEnabled` to offer an
application. An invited signup uses its invitation as before. A restricted
session can reload `/auth/registration` without knowing its request ID.
`GET /v1/platform-requests/registration` finds the latest registration for
the session owner. It also reports verification, decision time and the owner's
current unread notification ID. Earlier decisions stay in history without a
new update after reapplication or admission by invitation. Personal
and admin queues remain unavailable until admission.

On the latest approved registration, the status and authorized inboxes
show `currentMemberships` from live membership rows and active workspaces.
An empty list means the account has no memberships. A later policy edit
cannot change the displayed outcome, but a role change or removal can.
Pending applicants see no workspace details. After approval the browser
checks `/v1/me` again before offering Continue. A validated profile or
enabled notes destination can resume. For a workspace bookmark, the browser
checks the slug against the active workspace list and the current session's
memberships, then verifies the permissions and features required by the route.
Normal route and permission checks
still apply. If the target is unavailable, Home checks verification and
selects a workspace or opens setup. Rechecking a lost workspace request
reply also leaves setup when the account has gained a membership.

Registered people see **My access requests** on the welcome screen, Home
and Profile. A session with `canRequestWorkspace` can submit a proposed
name and optional justification. The form waits for a successful inbox read
and sends `expectedCount`, the number of prior applications for this exact
trimmed name. The server checks it under a per-owner, per-name transaction
lock. A stale retry returns 409 even after approval. The form retains the
original count across ambiguous failures until the submission is reconciled.
The welcome screen's **Check access**
also refreshes memberships. Each inbox includes pending requests, unread
updates and a history of closed requests with reasons. Only a request
with an opening event appears, so an invitation grant creates no review.

| Inbox | Read endpoint | Authority |
| --- | --- | --- |
| Personal | `GET /v1/me/requests` | Session owner. Workspace names follow current discovery. |
| Console → Access requests | `GET /v1/platform-requests` | Platform admin, registration and creation only |
| Settings → Access → Requests | `GET /v1/workspaces/:id/requests` | Current explicit local admin, membership and elevation only |

The two reviewer lists exclude self-review and recheck the live session and
authority in the read transaction. Every grant still uses the original
decision handler and its locked policy checks. A stale or interrupted write
requires refreshing the queue before another decision. The page and project
request controls retain their own access checks.

Owners can use `POST /v1/me/workspace-discovery/requests/:id/withdraw` even
when the workspace has left discovery. Platform applications keep their
existing withdrawal route. `POST /v1/me/request-notifications/:id/read`
dismisses only the signed-in recipient's update. A later change has a new
notification ID. See [mail delivery and retries](../features/41-mail.md#access-request-updates-2025).

### Access policy migration and rollback (#2015)

#### Before replacing an environment-controlled API (#2064)

Keep a database backup and the old image and configuration. **Before removing
any old settings**, capture the four effective values from every old API.
Use the [offline exporter](../../scripts/export-legacy-access.mjs) from the
new checkout with the **old** API's compiled validator and dependencies.
The old process environment wins, then `apps/api/.env`, then the repository
root `.env`. With a checkout, use the same working directory and process
environment as the old API, including `NODE_ENV`. Never export from a new
template. Loading only the API file can silently drop a root-only refusal.

For a built checkout, set `PROMOTED` to the absolute path of the new source
tree and run the following from the old `apps/api` directory. Use a new
private output directory and transfer the result securely.

```sh
umask 077
node "$PROMOTED/scripts/export-legacy-access.mjs" > access-before.json
```

For the production Compose deployment use the running container instead.
Follow the [pre-tag procedure](#production-compose-before-tagging) below.

Check the four values against the running installation. Resolve any differences
between replicas before proceeding. The old validator resolves boolean spellings
and defaults. A lost configuration file could turn a deliberate refusal into the
old open default. If the original settings are unknown, stop and recover them.
The new importer rejects missing fields, string booleans and unknown fields.
Do not feed it the full environment.

| Old API input | Effective policy on direct upgrade |
| --- | --- |
| `AUTH_SIGNUP_ENABLED=false` | Invitation only and admin-only workspace creation |
| `AUTH_SIGNUP_ENABLED=true` or confirmed unset | Open signup and self-service workspace creation |
| `AUTH_REQUIRE_VERIFIED_EMAIL` | Explicit true or false, otherwise true in production and false elsewhere |
| `AUTH_DEFAULT_WORKSPACE_ID`, `AUTH_DEFAULT_ROLE` | Selected active workspace and role, defaulting to demo and Viewer. Empty ID, missing workspace or pending deletion gives no grant. |

Preserve password login, break-glass, SSO and domain restrictions separately.
For example, disabling password login could prevent password signup while
existing members could still create workspaces. Keep the old creation rule
in that case. The import changes no user or membership rows.

#### Decide from the migration marker

Drain old processes and pause automatic restarts and writes. Run
`prisma migrate deploy` as the migration owner over a **direct PostgreSQL
connection**. Migration `20271226100000_platform_access_policy` compares the
initial migration timestamp with the PostgreSQL backend start. A pooled
connection invalidates this check. Inspect the singleton before starting
any process, especially one that could initialize it from an old environment.

```sql
SELECT fresh_install, revision, policy FROM platform_access_policy WHERE id = 1;
```

- **Positive revision**. Skip import, including on redeploy. Check the saved
  snapshot against the policy in force before the upgrade. If a storage-only
  build still enforced different settings, keep traffic off until reconciled
  through the console. Never delete the row or reset its revision.
- **Revision zero, true**. An uninterrupted new install starts the HTTP API
  directly. Production starts invitation-only with admin-only creation,
  required verification and no default membership. Follow
  [first administrator setup](#first-administrator-and-recovery-2016).
  Fresh development and test databases start open with self-service creation
  and use their initial verification and enrollment settings.
- **Revision zero, false**. Existing users or workspaces indicate an upgrade.
  Run the offline import below before starting the API, including in development.
- **Revision zero, NULL**. An empty database with prior history could be an
  interrupted install or an empty upgrade. Both startup and import stop.
  Confirm the history first. For an existing deployment run the guarded
  statement below. For a confirmed new installation substitute `TRUE`.
  Check that exactly one row changed and follow the matching branch above.
- **Missing row or invalid snapshot**. Check the migration ledger and restore
  known-good state from backup. Startup never reconstructs it from defaults.

```sql
UPDATE platform_access_policy SET fresh_install = FALSE
WHERE id = 1 AND revision = 0 AND fresh_install IS NULL;
```

#### Import once for a direct upgrade

From the **new** API image's working directory, with `DATABASE_URL` pointing
to the migrated database, run this command with the saved file on stdin.
In a built checkout run it from `apps/api`.

```sh
node dist/scripts/import-access-policy.main.js < access-before.json
```

Compare the printed revision 1 and all four settings with the file, the SQL
query above and the expected active workspace. The transaction can only
update an upgrade marker at revision zero. If the command fails or its
response is lost, read the row before retrying. A positive revision refuses
another import. Remove the old signup variable from the new deployment.
Start the new API privately and verify Registration & Access, the public
signup options and actual signup and creation decisions before admitting
traffic. Keep the old configuration offline for rollback.

#### Production Compose before tagging

The tag workflow replaces `.env`, migrates and starts Compose without a
pause. For the first upgrade from environment-controlled registration,
complete the import **after promotion to main and before pushing the tag**.
Schedule downtime. Keep the external ingress in maintenance mode through
verification. Use the production host's active Docker context and deployment
directory. Never start the development stack there.

1. Prepare a clean source tree of the exact promoted commit outside the live
   deployment directory. Set `PROMOTED` to its absolute path. From the live
   deployment directory build a temporary migration image and export the
   running old API's settings. The running API and deployment environment
   must refer to the same database. Preserve a restricted backup of the old
   environment separately from the deployment workflow's rotating backup.

```sh
set -eu
umask 077
cd "$HOME/Homelab/infra/knowledge"
snapshot=$(mktemp -d "$HOME/knowledge-upgrade.XXXXXX")
cp .env "$snapshot/previous.env"
chmod 600 "$snapshot/previous.env"
docker buildx build --load --platform linux/amd64 --target runtime \
  -f "$PROMOTED/Dockerfile.api" -t knowledge-api:access-import "$PROMOTED"
docker compose -f docker-compose.prod.yml exec -T api node --input-type=module \
  < "$PROMOTED/scripts/export-legacy-access.mjs" > "$snapshot/access-before.json"
cat "$snapshot/access-before.json"
```

2. Verify the export against the old settings. Drain traffic and all writers.
   Stop the application services, including optional Git and learner instances
   when enabled. Keep the data stores running. Take a restorable backup.
   The commands assume the existing deployment's owner and application roles
   are provisioned and the owner URL is a direct connection. Use the trusted
   deployment file in a subshell and keep shell tracing off.

```sh
docker compose -f docker-compose.prod.yml --profile git --profile learner \
  stop web worker git learner api
(
  set -a
  . ./.env
  set +a
  : "${DATABASE_OWNER_URL:?direct owner connection required}"
  TAG=access-import DATABASE_URL="$DATABASE_OWNER_URL" \
    docker compose -f docker-compose.prod.yml run --rm -T --no-deps \
    -e DATABASE_URL api npx prisma migrate deploy
)
docker compose -f docker-compose.prod.yml exec -T postgres sh -c \
  'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
    -c "SELECT fresh_install, revision, policy FROM platform_access_policy WHERE id = 1"'
```

3. Follow the [marker decision](#decide-from-the-migration-marker). Only for
   **false and revision zero**, run the importer with the application role.

```sh
TAG=access-import docker compose -f docker-compose.prod.yml run --rm -T --no-deps \
  api node dist/scripts/import-access-policy.main.js < "$snapshot/access-before.json"
```

4. Repeat the SQL read and compare the positive revision and policy to the
   expected settings. Resolve any discrepancy with traffic still stopped.
   After preserving the old configuration, remove `AUTH_SIGNUP_ENABLED`
   from GitHub **Settings → Environments → production**. Check both variables
   and secrets, including any repository or organization defaults inherited
   by this deployment. Provisioning and deployment both ignore the retired
   key, even if it remains set as a variable or secret. Neither step deletes
   existing GitHub settings. Keep the restricted rollback file offline. Do not
   upload it as a new production configuration. The release operator can now tag
   that same promoted commit. The workflow's migration step will find the
   migrations applied. Before restoring traffic verify the new API's policy
   and effective access decisions. Allow the deployment's health and version
   probes during maintenance. If rollout fails, follow the rollback steps
   below before restarting any old image.

#### Mixed versions

Each API with the #2017 guards advertises `accessPolicy: enforced-v1`
for itself. The #2015 storage-only build reports `storage-v1` and still reads
the environment on requests. A save checks its own heartbeat
and every API peer in the shared Redis `ops:processes` hash, even if the
product versions match. Missing capability, malformed data, Redis failure
or silence beyond 60 seconds blocks changes. Compatible peers expire after
five minutes. An incompatible API continues to block writes even after it
disappears from the monitoring view. A clean shutdown removes its heartbeat.
After an unclean shutdown, confirm that the instance has stopped and is out
of rotation before removing just its field with
`HDEL ops:processes api:<host>:<pid>`. A revision check prevents stale
overwrites. Heartbeats cannot reveal a replica on another Redis or one that
has never reported. Keep Redis shared. Before admitting traffic compare the
legacy settings with the snapshot and drain replicas that could widen access.
Older APIs can grant membership before verification and cannot honor deferred
enrollment. Finish draining them before changing policy. A heartbeat only
describes its sender and cannot guarantee uniform enforcement across a fleet.

Migration `20271226130000_pending_signup_enrollment` adds two nullable
columns on `email_verification_tokens` and an insert trigger on
`workspace_members`. Leave both in place on rollback. An older API ignores
deferred grants. If it verifies a pending account, review that account
manually before assigning any membership.

#### Rollback without broadening access

Drain the new processes. Leave the table, current revision, deferred grants
and additive migrations intact. Prefer a target that enforces the stored
policy. Compare its decisions with the **latest** console save. Older
environment-controlled builds ignore that save and couple signup to creation.

For such a target, explicitly set the following in the **old image only**.
Removing the switch from that image would reopen signup.

```sh
AUTH_SIGNUP_ENABLED=false
AUTH_REQUIRE_VERIFIED_EMAIL=true
AUTH_DEFAULT_WORKSPACE_ID=
```

Compose reads the service configuration from `env_file: [.env]`. Setting
shell variables or using only `--env-file` does not replace that file.
While traffic and automatic deployments are stopped, prepare a private
copy of the old configuration with current database credentials and
provider restrictions. Set `ROLLBACK_ENV` to its absolute path, `PROMOTED`
to the new source tree and `ROLLBACK_TAG` to the old version.

For the single-line files rendered by this repository's deployment
workflow, run the following in the deployment directory. It keeps a
separate backup for redeployment, replaces the three access settings and
checks the result using the old image before starting any service.

```sh
set -eu
umask 077
: "${ROLLBACK_ENV:?provide the reviewed legacy environment}"
: "${PROMOTED:?provide the new checkout}"
: "${ROLLBACK_TAG:?set the old version}"
backup=$(mktemp -d "$HOME/knowledge-redeploy.XXXXXX")
cp .env "$backup/post-upgrade.env"
chmod 600 "$backup/post-upgrade.env"
restricted=$(mktemp .env.rollback.XXXXXX)
awk '!/^(AUTH_SIGNUP_ENABLED|AUTH_REQUIRE_VERIFIED_EMAIL|AUTH_DEFAULT_WORKSPACE_ID)=/' \
  "$ROLLBACK_ENV" > "$restricted"
printf '%s\n' 'AUTH_SIGNUP_ENABLED=false' 'AUTH_REQUIRE_VERIFIED_EMAIL=true' \
  'AUTH_DEFAULT_WORKSPACE_ID=' >> "$restricted"
chmod 600 "$restricted"
mv "$restricted" .env
TAG="$ROLLBACK_TAG" docker compose -f docker-compose.prod.yml \
  run --rm -T --no-deps api node --input-type=module \
  < "$PROMOTED/scripts/export-legacy-access.mjs"
```

Require `signupEnabled` to be false, `requireVerifiedEmail` to be true and
`workspaceId` to be empty. If any check fails, leave the stack stopped.
Keep `AUTH_MODE=api-key` and existing provider and key restrictions. These
settings can temporarily deny allowed actions. Keep the target offline if
any access would widen, including for unapproved registrations that old
versions treat as admitted. Follow the [request rollback restrictions](#onboarding-request-migration-and-rollback)
and the OIDC and invitation precautions before reopening traffic.

Rehearse on an isolated copy. Start with signup disabled, verification off
and a selected Editor default. Import, check revision 1, then require
verification and disable default enrollment in two console saves. Check
revision 3 and both audit entries. On the rollback target check that direct
signup and workspace creation by an ordinary verified session each return
403, an unverified session cannot use protected routes, and no accounts or
grants were added. On redeploy verify revision 3 and the same decisions.
Do not re-import the pre-upgrade file.

### First administrator and recovery (#2016)

Apply migration `20271226110000_admin_setup_links` and deploy the API and
console together. Use `AUTH_MODE=api-key` and set `WEB_BASE_URL` to the
public HTTPS origin (HTTP is accepted on loopback for local testing). Keep
registration closed and normal verification enabled. SMTP and an existing
browser session are unnecessary. The API still needs its normal PostgreSQL
and Redis connections.

1. Confirm the intended administrator's identity and address out of band.
   Use an address accepted by both the browser email field and the API.
   Quoted or non-ASCII local parts cannot be used for operator links.
   Run this command in a trusted terminal in the API container, with the
   API's environment. In a built checkout at the repository root use
   `node --env-file=apps/api/.env apps/api/dist/scripts/admin-setup.main.js --email operator@example.org`.

   ```sh
   node dist/scripts/admin-setup.main.js --email operator@example.org
   ```

2. Give the printed link only to the intended administrator through a
   private channel. Keep it out of logs and tickets. It expires in **15
   minutes**. Issuing another link replaces every outstanding operator link.
   Opening the page checks the link without spending it. The browser removes
   the fragment, so reopen the original link after a reload.
3. Check the displayed address, confirm the account, enter a new password
   and open the console. Ask the operator to repeat step 1 for an expired,
   used or replaced link. If the response was interrupted after submission,
   try signing in with the new password before requesting another link.
4. Check the platform audit for `auth.admin_link_issued` and
   `auth.admin_link_redeemed` by `server-operator`. Compare the address,
   operation and target user ID. Check a fresh password sign-in.

With no enabled, admitted platform administrator, setup requires an unused
address. A pending or closed registration cannot be recovered or granted
credentials through either server command. An administrator flag on such
an account does not prevent first setup for a different address.
Recovery requires the address of an enabled platform administrator. For
legacy bootstrap addresses it normalizes casing at redemption. If multiple
accounts match, resolve the ambiguity before issuing a link. Recovery
preserves existing roles and keys, revokes sessions and spends pending reset,
invite and verification links. An existing member cannot be promoted this
way. For an SSO-only installation choose a configured break-glass address
that can use a password. Check both the instance ceiling and any enforced
domain. No link overrides these rules.

The operator vouches for the confirmed address only. Redemption records its
verification and opens an ordinary HttpOnly session in the same transaction
as the password, token spend and audit entry. No workspace, membership,
API key or grant is created. The older `make auth-bootstrap` command still
provisions a workspace and key.

The API serializes changes that could remove a console login on the
`platform_access_policy` singleton. A 409 with reason `lastAdminLogin`
means the change would leave no usable administrator. Set up and test a
second sign-in first. The check counts enabled accounts that meet verification
policy and have a permitted password or a linked, enabled provider supported
by the deployment. A linked LDAP directory must have a platform-wide login button or be
discoverable by the administrator's email. Removing the only domain proof
that offers a hidden directory can therefore be blocked. The guard cannot
test availability of an external identity
provider or protect direct SQL and environment changes. Test a break-glass
login before changing deployment settings.

**Rollback** stops link issuance. Let outstanding links expire before
returning traffic to older images, which ignore the additive table and
lack the guard. Keep the table, audit entries and redeemed account changes.
Confirm the prior image can sign in with the administrator password and
follow the access policy rollback checks above.

## Workspace invitations (#2023)

A signed-in workspace admin creates, lists or revokes pending invitations at
`/v1/workspaces/:id/invitations`. Creation checks any project or page in that
tenant, fixes the role and address, binds an existing user ID and replaces
previous pending links for that address in that workspace. Only the mail job
receives the random `ki_` credential. PostgreSQL keeps its SHA-256 digest.
The link expires after `AUTH_INVITE_TTL_HOURS`. The web reads its fragment
after hydration and retains the credential in the current tab through login
and SSO. It posts the credential in the body and removes it on completion.

The public `POST /v1/invitations/entry` checks the unspent credential, live
workspace and current inviter authority before returning sign-in hints.
It includes platform-wide buttons and the invited workspace's buttons.
If only the address's verified domain enforces SSO, its workspace and any
provider pin determine the scoped buttons. A provider hidden from the
login page remains available through email discovery. Login repeats the
POST after a callback error and waits for the current policy before
offering a password. A signed-in recipient uses `POST /v1/invitations/reauth`
to refresh these options. It checks the same identity and grant as review.
If the acceptance response was lost, only the original recipient with the
original membership and role can use the spent link to sign in again.

When password registration is permitted for this invitation, `/signup` under
the same prefix requires the exact address and mailed credential. It can
create a verified account once. Existing accounts must sign in independently.
Neither signup nor review creates membership. A signed-in recipient who
opens the link before proving their address calls
`POST /v1/invitations/prepare-verification`. It checks the credential and
session under the same account lock as email verification, then clears
the pending direct-signup default. It reveals no workspace details and
neither verifies the address nor spends the invitation. Merely receiving
mail leaves an unrelated signup alone.

SSO retains identity linking and domain proof. For a live invitation from
a current admin to that same person and workspace, sign-in skips a new
JIT fallback so the recipient can confirm the offered role. Explicit group
mappings, SCIM and existing memberships keep their usual authority.
[Closed registration recovery](#recovering-a-closed-registration) defers
all sign-in grants until the recipient accepts the offer.

`POST /v1/invitations/review` and `/accept` require a live session for the
verified recipient. Both check policy and workspace eligibility against
current data. The workspace membership lock serializes replacement and
acceptance. A conditional spend and any new manual membership commit together.
The grant carries no operator or platform flag. A matching independent grant
stays intact. A conflicting role or an inactive SCIM record blocks acceptance.
A retry after success checks current access and cannot restore a removed grant.
The destination uses the project's current visibility and the page ACL under
the proposed role. A moved, deleted, archived or hidden page resolves to the
workspace home without disclosing its title. The acceptance response includes
`acceptedUserId` for the signed-in recipient. The web app keeps personal
setup bound to that account even when admission requires a session reload.
Continuing from that offer calls `/review` again
using the tab’s invitation credential. Only the new response determines the
destination. The initial landing skips the optional workspace purpose interview.

**Rollout and rollback.** Apply `20271226140000_workspace_invitations` before
the worker, API and web upgrades. Upgrade all mail workers before allowing
creation so every consumer understands the new job. To roll back, stop new
invitations and drain invitation jobs on a compatible worker. Leave the table
and index installed. Older APIs ignore the table and cannot review or redeem
links. Accounts and granted memberships persist. Keep workspace deletion
paused while any older teardown worker could leave invitation rows behind.
After redeploy, expired links need a new invitation.

## Single sign-on (#75)

The product view, with the routes and every variable, is
[features/54](../features/54-enterprise-auth.md). This section is how the code
holds together. Everything below sits behind `AUTH_MODE=api-key` and a flag:
`SsoEnabledGuard` answers 404 while `AUTH_SSO_ENABLED` is off, `ScimEnabledGuard`
while `AUTH_SCIM_ENABLED` is, and `liveIdpKinds(config)`
(`auth/sso/live-kinds.ts`) is the one list of kinds that can sign anyone in.
It drops `ldap` without `AUTH_LDAP_ENABLED`, and creation, the login page,
discovery and enforcement all read it.

**Sessions say how they were opened.** `sessions.auth_method` (`password`,
`oidc`, `saml`, `ldap`; the column default made every older row `password`),
`provider_id`, `idp_session_id` (OIDC `sid`), `idp_subject_hash` (OIDC logout),
`ip`, `user_agent` and `last_seen_at`. `TokenAuthService` touches the last one
at most once a minute and puts `authMethod`, `providerId` and
`sessionCreatedAt` on the principal. Ordinary sign-in ends in
`AuthFlowService.issueSession`, the same call password login makes, so a
provider's session differs from a password session only in those columns and
in `identity_providers.session_ttl_hours`.

**One login path, three front doors.** `SsoFlowService` owns the transaction.
OIDC (`OidcService`, `openid-client` with code + PKCE and a nonce) and SAML
(`SamlService`, `@node-saml/node-saml`, signed AuthnRequests and a pinned IdP
certificate) are redirect flows. Both write a `sso_auth_requests` row at start,
spend it at the callback or ACS with a guarded `updateMany`, and end in the
private `signIn(provider, identity, rowId, …)`. That call mints the exchange
code and redirects to the web's `/sso/complete#code=…`. LDAP (`LdapService`,
`ldapts`) has no redirect leg: a service bind, an escaped search
(`sizeLimit: 2`), a user bind, then the same tail with no exchange. Each
protocol reduces its answer to an `ExternalIdentity` (`oidc-claims.ts`,
`saml-profile.ts`, `ldap-profile.ts`), and `SsoLoginService.resolve` alone
turns that into a user. It finds the `user_identities` row, or links or creates
one only for a verified address on one of the provider's `allowedDomains`. That
is the rule that keeps an unverified email claim from taking over an account.

Replay protection is two guarded statements. The login transaction and the
exchange code are spent with an `updateMany` that matches only an unspent row,
so a second use changes nothing. A SAML assertion ID and a back-channel `jti`
are spent by inserting a consumed row whose `state_hash` is unique
(`sha256('<kind>:<provider>:<id>')`), so a second use is a P2002, never a
second session. The SP's own outbound fetches
(discovery, JWKS, token, userinfo) go through `common/safe-url.ts`, and
`AUTH_SSO_ALLOW_PRIVATE_URLS` is the one opening for an on-prem IdP.

**OIDC back-channel logout.** The callback hashes the verified subject
with the provider UUID using SHA-256. The exchange copies this value to
the session. Only logout matches it. It grants no sign-in rights and stays
private even when invitation acceptance removes all identity links. Logout
matches the provider and every supplied claim (`sid`, `sub` or both).
For legacy null hashes it falls back to the linked user for `sub`, or to
`sid` alone when the link is missing. An unlinked legacy session requires
a `sid` to match.

Callbacks and exchanges hold a shared provider lock through commit.
Logout verifies the signature outside the transaction, then takes a
conflicting lock. The provider must still be enabled for OIDC with the
same preset, issuer and client ID. A rename or JIT change leaves logout
valid. The transaction spends the optional `jti`, records the logout,
revokes matching sessions and clears the code and owner of matching
grants. An exchange that already spent its code rechecks the owner under
the lock.

While a callback fetches userinfo, its state row has no grant or subject.
Even without a `jti`, logout saves the latest time for its exact scope in
`sso_auth_requests`. A separate prefix in the unique state index identifies
the private hash of the provider, subject and session tuple. A spent grant
can never match that prefix. Before provisioning, the callback checks for
a logout since its state was created, looking up the subject alone and,
when it has a session ID, the session alone and the pair. PostgreSQL
compares both timestamps at full precision. A new sign-in can start
immediately. Markers last for the maximum state lifetime (one hour).
The same query rejects missing or expired state so a slow callback
cannot outlive cleanup and resume provisioning.

**Roles from groups.** `RoleSyncService` is the only writer of a membership
whose `source` is not `manual`. It runs after every SSO sign-in (`apply`,
against the mappings of the provider used) and on every SCIM change
(`applyScim`, against the mappings with no provider). It never touches a
`manual` row, and it skips and audits a change that would leave a workspace
without an admin. The membership guards in `workspaces/membership-guards.ts`
answer 409 `managedByIdp` to a hand edit of a synced row, so a person and a
sync cannot fight over one.

**The enforcement point is `requireRole`.** `AccessService.requireRole` asks
`AuthPolicyService.enforce` after a key's narrowing, so REST, MCP tool guards, the
WS `subscribe` and a background tool call meet one rule. `policyFailure` is a
pure function of the principal and the effective policy, which is why the policy
`PUT` can ask it of its own caller before saving (409 `policyLocksYouOut`). The
effective policy is the sparse `workspace_settings` columns clamped by the
instance: with SSO off nothing is enforced, whatever a row says, because nobody
could satisfy it. It is cached in-process for 30 s as a backstop: a write drops
the writer's copy and publishes `access.policy_changed`, so every other process
drops its own at once. `AuthPolicyService` lives in `AuthCoreModule`, beside
`AccessService`, for that reason. A principal with neither a session nor a key (an agent run
executing as its owner) is not judged. A platform admin passes, audited as
`auth.sso_bypassed` once an hour per credential and workspace.

**Domains** are proven by a TXT record at `_knowledge-challenge.<domain>`.
`SsoDomainsService` checks on demand. The API's `SsoMaintenanceSweeper`
rechecks pending claims on a fixed 15-minute tick (no cron, as everywhere), and
the same pass deletes expired login transactions and expired sessions. A
verified, enforced domain is read by `AuthFlowService` before login, signup and
forgot-password.

**Discovery offers only what sign-in would accept** (#1143): `discover` lists a
provider for an address only when `speaksFor` (`auth/sso/domain-proof.ts`, the
predicate sign-in reads) holds for its domain, or when the provider is the
domain's enforced one. A domain another workspace typed but never proved gets
no button, so the email-first page cannot be used to send a person to a
stranger's IdP.

**SCIM is a separate credential, not a principal.** `/v1/scim/v2` is
`@Public()` to the global guards and behind `ScimTokenGuard`, which turns
`Bearer kscim_…` into the workspace it provisions. No `requireRole` ever sees
it, so the token opens nothing else. Errors are built by
`common/scim-error-body.ts` (common is a dependency-cruiser leaf, so the shape
lives there rather than in `scim/`). Disabling a global account is gated on the
address's domain being verified by the provisioning workspace.

**Rate limits** on the auth routes reuse `PublicRateLimiter` through
`AuthRateLimitGuard` with a per-route bucket: per IP always, per address or
username where the body names one, and per account where the route has one
(`password`, on change-password; `resend`, on resend-verification, #1143, whose
own one-a-minute cooldown reads before it writes). Login, LDAP, exchange,
signup, forgot, reset, verify, resend and change-password fail closed when
Redis is down (#1092). Discovery fails open. Login runs one scrypt whatever the
address or account state (`burnPasswordCheck` for no password; the stored hash
is checked before `disabledAt`, #1143), so timing does not tell a registered
address from an unknown one, or a disabled account from a live one.

**Login backoff** (`auth/login-backoff.ts`) sits on top of the window: from
the 5th consecutive failure for an address *from one IP*, a wait of 2 s
doubling to 15 minutes; from the 50th for the address *from anywhere*, 1
minute doubling to 15 minutes. A login in the wait is a 429 (`reason:
login-backoff`, `Retry-After`) before any lookup. A success or a password
reset clears it. Never a hard lockout: the wait is capped, and the per-IP rung
cannot hold the owner out from another address. Redis down waits nothing (the
window already fails closed).

**Session-only routes** (#1092): `@SessionOnly()` refuses any API key in
`AclGuard`. It sits on change-password, session revoke, `PATCH|DELETE
/v1/me/credentials/:id` and the chat-link routes: a leaked key must not guess
the owner's password, sign them out or link a messenger account that answers as
them. A workspace-pinned key cannot create a workspace.

**Accounts SSO or SCIM did not create** (#1094, #1096): when a provider that
speaks for the domain (or SCIM under a verified domain) first links an account
whose address was never confirmed, `claimUnverifiedAccount` ends the old
password, sessions, API keys, open links and chat identities and marks the
address verified, in the link's transaction. SCIM without domain authority
revokes only the sessions its own workspace's providers opened
(`SessionsService.revokeIssuedBy`), moves an address only to another
verified domain, and does not link an existing account whose address was never
confirmed at all (#1143): it answers 409 `uniqueness`, as for an address it
already provisioned, writes nothing, and so grants a possible squatter none of
the directory's membership. An existing *verified* account still links
without domain authority, as an admin could add it by address.

**Browser binding** (#1095): the GitHub, Figma and Plaud callbacks complete only
in a browser whose session cookie is the user the signed state names
(`startedInThisBrowser`). SSO `start`/`samlStart` set an HttpOnly `kn_sso` flow
cookie whose hash `sso_auth_requests.browser_hash` keeps, and `exchange`
requires it (the SAML ACS is a cross-site POST a Lax cookie never reaches, so
the check sits at the exchange, which both protocols pass through).
Unsolicited SAML rows carry no hash.

**Who can see whom** (#1091): a member profile and an avatar are visible to yourself, a
platform admin, or someone sharing a workspace (`permissions/can-see-user.ts`);
account flags (`isAdmin`, `hasPassword`, `hasApiKey`) only to the subject and a
platform admin. A workspace admin's add-member picker matches one full address;
only a platform admin searches by fragment. The independent creation policy
in `auth/workspace-creation.ts` governs workspace creation, including verification
and key restrictions. Sign-in, `GET/PATCH /v1/me` (`canCreateWorkspace`), the
`workspace:create` permission and the create endpoint use that rule (#1142).

## Private personalization (#2029)

Use a sign-in session and the normal account verification policy. API keys of
every scope receive 403. The owner always comes from the session. Even platform
admins can only read and replace their own answers. All responses carry
`Cache-Control: no-store`. As elsewhere, `AUTH_MODE=none` represents one
synthetic developer account shared by all requests.

| GET or PUT path | Scope and storage | PUT body |
| --- | --- | --- |
| `/v1/me/personalization` | `person`, keyed by user in `personal_profiles`. Available before joining a workspace. | Optional `goals` (primary first), `responsibilities`, `experience` (one level per domain), `preferredMethodology` and `interests`. |
| `/v1/me/personalization/workspaces/:id` | `person-in-workspace`, keyed by user and workspace in `workspace_personalizations`. Requires viewer access. | Optional `interests`, one per [capability](../features/70-feature-toggles.md#onboarding-capabilities-2027). |

Each PUT replaces that scope alone. Send an explicit JSON object `{}` to
clear the answers in that scope. Missing or empty bodies receive 400 and
leave the saved answers unchanged. For example, send
`{"interests":[{"capabilityId":"git-remote","interest":"later"}]}` to the
workspace path to defer Git there. GET returns the saved fields under
`profile` or `overrides`, with `{}` for an unanswered scope. Local reads
return just the overrides. An omitted capability stays unanswered. The API
rejects unknown fields, duplicate choices, and attempts to supply the owner,
workspace, authority or audience in the body.

GET and successful PUT responses use `Cache-Control: no-store, no-transform`
so a proxy preserves the strong `ETag`. Keep the tag with the draft and send it unchanged, including the quotes, in `If-Match` on the next
PUT to the same URL. This applies to an explicit `{}` reset too. Only a
first write may omit the header. Two simultaneous first writes cannot
overwrite each other. A GET before creation also supplies a tag valid only
for creation. An empty profile after reset or erasure still has a revision.

An existing record requires `If-Match` (428 if missing). A stale tag, a weak
tag, a list or `*` receives 412. Neither error changes answers or consent.
Every save, consent change or erasure invalidates older tags in that scope.
On 412 or 428, reload and have the person review their edits against the
current answers. Never retry a saved draft with a fresh tag automatically.
That could restore an answer erased on another device.

Both workspace operations use `@Access('viewer', 'workspace', { fresh: true })`.
This bypasses cached membership and sign-in policy during authorization.
Removing access blocks the next read and write. Workspace teardown removes
its overrides and preserves each person's account profile.

These tables have no relation on `User` or `WorkspaceMember`. Sign-in,
`/v1/me`, member profiles, rosters and admin user lists omit the answers.
Self-described responsibilities and preferences have no effect on roles,
permissions, platform policy, workspace features or project methodology.

### Answer audiences and consent (#2030)

Append these paths to either personalization URL above. They have the same
session, owner, verification, workspace access and `no-store` rules. The
account and workspace scopes have independent revisions.

| Method and suffix | Behavior |
| --- | --- |
| `GET /answers` | Inspect the current revision and each saved answer’s key, value, audience and provider choice. An unanswered scope has an empty list. |
| `PUT /answers/consent` | Submit `revision`, `key`, `audience` and a boolean `providerAllowed`. Include `targetWorkspaceId` exactly when the audience is `workspace`. Returns the updated inspection. |
| `DELETE /answers` | Send a JSON object containing `revision` and `key`. Erases that answer and its decision and returns the remaining answers. |
| `POST /answers/reuse` | Preview just the keys and values permitted for `destination` (`workspace`, `platform` or `provider`). Supply `targetWorkspaceId` only for `workspace`. |

`goals` is one ranked selection. Each experience domain and capability
has its own key, such as `experience.git` or `interests.git-remote`.
`responsibilities` and `preferredMethodology` are separate answers.
Use the key and revision returned together by inspection. If another
device edits the scope, a stale decision or erasure receives 409. Reload
and ask the person to review the current value before submitting again.

Answers start with `audience: "personal"`, `providerAllowed: false` and
`decided: false`. Submitting those audience and provider choices explicitly
declines sharing or withdraws prior permission. It sets `decided` to true.
A new decision replaces the previous one. An affirmative workspace choice
is for one workspace with current viewer access. A local override can name
only its own workspace. A platform choice allows platform reuse within the
source context. Neither choice implies provider disclosure. Provider consent
is independent and limited to the source context (account or that workspace).
The owner can withdraw an account decision after losing access to its target.

Use `AnswerConsentService.reuse` at execution. It checks current workspace
access and reads values and matching decisions in one database snapshot.
An unapproved destination receives no values. The preview is owner-only.
It never publishes answers to other users, calls a provider or changes
shared resources. Any future model call also needs its own provider policy
checks. Never use an earlier preview as authorization.

A full #2029 PUT, including `{}` or an identical resubmission, clears every
decision in the replaced scope. A single-answer edit preserves decisions
for other answers. Each write rotates the revision. Erasing and re-entering
a value always starts private. Workspace teardown also deletes decisions
targeting that workspace while keeping the personal answers.

### One-time onboarding AI review (#2057)

The session-only `/v1/me/onboarding-ai/:attemptId` routes require an
editable attempt owned by the caller. Every response uses
`Cache-Control: no-store`. The choice of endpoint determines who pays.

- Before selection, the [console provider](../features/83-admin-console.md#onboarding--ai-2057)
  is available only for a personal attempt with no live workspace membership.
  It can propose a goal. Admission serializes on the platform row, checks
  the rolling minute and UTC month, and reserves the configured cents before
  HTTP. Only the ID, timestamp and reserved cents enter the ledger. There
  are no workspace usage rows, retries or refunds on ambiguous failures.
- After selection, append `/workspaces/:id` to the base path, including
  for a personal attempt opened in workspace settings. A local attempt
  must match that workspace and retain project access. The API checks
  membership, sign-in policy, the assistant switch, AI chat availability
  and the current chat route. An unavailable routed model disables help.
  Workspace and user token budgets apply through `AiUsageService`. The
  workspace records the call as `suggest` even for a refusal. This path
  never reads the platform provider, reserves its funds or retries there.

GET returns the provider URL, model, revision and eligible answers from
the attempt's own profile scope. POST `/review` with the provider revision
and the last acknowledged draft revision (`attemptRevision`). A stale
draft requires comparison before continuing. Include up to 12 selected
keys, up to 500 characters of text and optionally
`kind: 'tool'` in a workspace. Review returns the exact JSON, provider,
model and nonce without contacting a provider. **Continue without AI**
discards the selection and nonce locally. **Send once** posts the same
selection with the nonce and `sendOnce: true` to `/send`. The provider
receives the reviewed JSON wrapped as untrusted input and a fixed public
vocabulary. The prompt omits drafts, identities and permission decisions.
The provider's retention policy applies to data already sent.

The latest review expires in five minutes. Only a digest and expiry are
stored on the attempt's review row. The digest binds the nonce, session,
owner, attempt revision, profile revision, destination, kind and data.
Admission locks the profile and attempt, rereads consent and consumes
the review before making a single bounded request outside the transaction.
A pending digest prevents replay and keeps a slow reply from replacing a
newer review. Erasing an attempt removes the row.

### Accepting a proposal (#2058)

The provider may return one goal ID or, on the tools step, one capability
ID. Refusals, tool calls, extra fields, unknown IDs, truncated and malformed
replies yield no proposal. The server checks the pinned active question
and the live catalogue when the response arrives and again at acceptance.
A tool must be enabled, visible and unanswered. The server fixes the tool
answer to `interested` and appends a goal after existing choices.

Only **Add to my draft** posts `accept: true`, the nonce and the proposed
ID to `/confirm`. The server checks the proposal digest against current
consent, session, destination and attempt, then consumes it and saves one
draft answer in the same transaction. This grants no permission, shares
no answers and runs no setup action. The ordinary preview and confirmation
still govern application. A changed provider, withdrawn consent, stale
draft or revoked permission requires a fresh review. The manual form stays
available without provider access.

### Onboarding questionnaires (#2031)

Use `parseQuestionnaire` and `evaluateQuestionnaire` from
`@knowledge/contracts/onboarding` in both the renderer and the API.
`BUILTIN_QUESTIONNAIRE_V1` is an immutable English and Russian definition.
Each version is a positive integer. For example, this owner draft activates
both Git questions in version 1.

```ts
evaluateQuestionnaire(BUILTIN_QUESTIONNAIRE_V1, {
  intentions: ['research', 'software-development'],
  'git-interest': 'essential',
  'git-level': 'advanced',
})
```

Parse a definition before use. Invalid JSON shapes return `null`. Question
IDs and mapped keys must each be unique. Render prompts and option labels
as plain text in the selected locale. Conditions use stable option values.
A `when` can only reference an earlier question by `questionId`, using
`includes` for a multiselect or `equals` for a choice, select or scale.
A nonempty `whenAny` list can replace `when`. At least one condition must
match an active answer. Both forms reject forward references, free-text
comparisons and scripts.

| Question type | Private answer key and value |
| --- | --- |
| Multiselect | `goals` in supplied order, primary first. An empty list clears the selection in the draft. |
| Multiselect | `ecosystem` for existing tools and materials. Draft only, with no ranking or credential fields. |
| Select | One of the published values for `preferredMethodology`, or a draft-only choice for `collaborators`, `collaboration`, `theme`, `density` or `guidance`. |
| Choice | `interests.<capabilityId>` with one catalogue interest. Only this mapping is allowed for `person-in-workspace`. |
| Scale | `experience.<domain>` with one of five ordered levels. |
| Optional text | `responsibilities` or `preferredMethodology`, trimmed with the same limits as the profile API. |

Use a trusted definition for the current scope and version. Pass only that
owner’s draft, keyed by question ID. On success, `active` lists applicable
questions and `missing` lists unanswered required ones. Hidden edits stay in
the input draft but cannot trigger branches or appear in `answers`.
Active draft-only fields can control branches and appear in review. The
evaluator omits them from the profile projection in `answers`. Treat
the entire result as private. It is a selection of answers, never a full
profile replacement. The question’s `audience` defaults to `personal` and
describes intended use before entry. [Consent checks](#answer-audiences-and-consent-2030)
still apply to every disclosure, including provider use.

### Private questionnaire attempts (#2032)

Append `/attempts` to either personalization URL above. For a project,
include `?projectId=<uuid>` on **every** request to the workspace path.
The session determines the owner. The API checks current workspace viewer
access, sign-in policy, project ownership by that workspace and project
visibility. Personal attempts work before joining a workspace. An attempt ID
from a different owner or context cannot retrieve, update or erase a draft.

| Method and suffix | Behavior |
| --- | --- |
| `GET /attempts` | List this context’s attempt IDs, revisions, states and update times, newest created first. |
| `POST /attempts` | Send `{}` to resume the open attempt or start a private `not-started` one. Concurrent starts return the same attempt. |
| `GET /attempts/:attemptId` | Recover the pinned form, depth, cursor, owner’s edits, current active and missing question IDs and revision. |
| `PATCH /attempts/:attemptId` | Send `revision` and `action` (`save`, `review` or `skip`). Optionally include `changes`, `depth` or `cursor`. Returns the saved attempt. |
| `DELETE /attempts/:attemptId` | Send `{"revision":"<uuid>"}` to erase that attempt, including hidden edits. Returns 204. |

Each new attempt stores a server-selected publication. The database protects
the owner, context and publication from updates. Since #2034, new personal
attempts use `BUILTIN_QUESTIONNAIRE_V2` from `@knowledge/contracts/onboarding/builtin`.
Workspace and project attempts receive only its catalogue interest questions,
subject to current feature exclusions. The snapshot includes Quick IDs and
empty rules and presets. An open v1 attempt keeps its original questions
and conditions, including the single workspace interest. Only a new attempt
uses the new release. See the [web walkthroughs](11-web-modules.md#built-in-setup-2034).

For an autosave, send the following body with the last acknowledged revision.

```json
{
  "revision": "b2ad772f-7bbd-440d-927b-1b495ea06f76",
  "action": "save",
  "changes": { "intentions": ["research"], "responsibilities": null },
  "depth": "quick",
  "cursor": "intentions"
}
```

An omitted question keeps its edit. A null value clears it. The cursor is
an active question ID or null. When its branch closes, the cursor clears.
`guided` is the initial depth. `quick` narrows the questions and `explore`
has none. Pass `evaluateQuestionnaire(attempt.form, attempt.draft, attempt)`
to the renderer’s validation logic. Only the resulting active answers can
satisfy requirements or affect later branches. The private `draft` also
contains inactive edits so switching back restores them. The API recomputes
workspace feature exclusions on each read and save. No draft action grants
access, changes a profile, creates shared resources or permits disclosure.

Show saved status only after receiving the new revision. On a transport
failure keep local changes and retry with the same revision. A 409 with
`details.reason = "stale"` means the revision changed, including when a
successful response was lost. Fetch the same attempt by ID and compare
the local and saved edits side by side, including removed answers. If they
differ, let the owner resolve them before sending a new patch with the
latest revision. Never replay local edits automatically against a fresh
revision. A 404 after erasure ends recovery for that ID.

A save moves an editable attempt to `in-progress`. Review requires all
active required answers and moves it to `ready-for-review`. Skip closes it
as `skipped`, including an Explore exit with no answers. Only server callers
can record an approval wait (`awaiting-approval`), resume after approval,
begin confirmed execution (`applying`) or record success (`completed`) or
failure (`needs-attention`). A failed attempt without confirmed actions can
be edited and reviewed again. A 409 with reason `state` rejects an invalid transition. Completed
and skipped attempts stay closed. Starting again creates a fresh draft.

Drafts are outside answer reuse and consent. Erasing a profile answer also
removes the mapped edit across the owner's attempts in that scope, including
closed attempts. A replacement removes keys dropped from the profile. A
reset to an empty profile also clears unsaved profile choices held in drafts.
Workspace erasure includes its project drafts. These changes invalidate
outstanding draft revisions in the same transaction. Project deletion
cascades to its attempts. Workspace teardown sweeps its own attempts only.

### Personal setup offer (#2039)

Only the session owner's personal `GET /v1/me/personalization/attempts`
includes `setupOfferDeclined` alongside the summaries. Workspace and
project lists omit it. Both the personal list and the following write
require a session and return `Cache-Control: no-store`.

The personal questionnaire sends the displayed account’s `expectedUserId`
to `POST /v1/me/personalization/attempts` on each start or resume. A
different session owner gets 412 before the server reads or creates a
draft. Older clients may still send `{}`. Workspace attempts keep their
existing request format.

After confirmation, send `PUT /v1/me/personalization/setup-offer` with
`{"expectedUserId":"<uuid>"}` from the account shown when the offer opened.
The server compares it to the authenticated owner and returns 412 on a
mismatch. Repeating the request returns `{"setupOfferDeclined":true}`
without creating or editing a questionnaire or changing profile consent.
The private marker survives attempt erasure, profile reset and workspace
deletion. It is listed for deletion with the account.

Apply `20271227170000_personal_setup_offer` before upgrading the API, then
deploy the web app. The new table starts empty. Existing skips remain
ordinary questionnaire history. On rollback leave the table in place.
Earlier APIs ignore it and cannot save or enforce the preference.

### Confirmed actions (#2038)

A verified session subject to current registration policy owns
`/v1/me/personalization/attempts/:attemptId/actions`. This is the personal
questionnaire, including when reviewed in a workspace. Keys and workspace
or project attempts cannot use this route. All responses are private and
uncached.

1. POST the reviewed `revision`, target `workspaceId` (null before selection)
   and only the confirmed groups. A new workspace takes a name. A project
   takes a name and start. A blueprint start also requires `contents` with
   the exact reviewed blueprint, key and locale. Personal choices carry
   both revisions from the corresponding `/answers` reads (null if absent).
   Connections are catalogue IDs. Unknown fields are rejected. This locks
   the plan, moves the attempt to `applying` and returns its new revision.
   An identical original request returns current results. Different inputs
   conflict, including a different target or original revision.
2. POST `/actions/step` with the returned revision, optional workspace ID, action and
   operation (`run` or `skip`). Each request checks the session again. Each
   run resolves fresh access and calls the existing workspace, project or
   scaffold writer or conditionally merges the private interests. The
   scaffold checks the fingerprint and then compares the server blueprint
   again under lock. No step accepts connection credentials or grants.
3. GET `/actions` to recover current results. Both reads and steps can omit
   the workspace ID. The owner can still check progress or skip a pending
   change after losing membership. Execution always uses the saved target.
   An explicit ID must match the original or newly created workspace.
   Each result rechecks current access and project visibility before
   returning IDs and slugs. A successful display-only change references
   its attempt. Only the original successful step can return `applyTheme`.

POST `/v1/me/personalization/attempts?resumeResults=true` opens the current
draft first. If the latest attempt completed with a receipt, it returns that
attempt before creating a new one. Omit the flag to start again. Personal
setup uses the latest successful spacing and guidance choices per setting.
The completed display choices stay separate from pending interests. They
survive deletion of one answer and loss of workspace membership. A full
personal profile reset clears them. Workspace override results still require
current membership. Each run takes a key-share lock on the user before
locking the attempt, so creating the founding membership follows the same
order as AI admission. Personal interest writes also acquire the destination
profile lock before the attempt, in the same order as erasure. A scoped
advisory lock serializes first writes.

The attempt row lock serializes changes. The existing ambient transaction
commits each effect and its receipt together. After a rollback a second
transaction records a safe failure reason at the same revision. A competing
commit wins. Only unfinished items can run or be skipped. All skipped
closes as `skipped`, otherwise the last resolved action closes as `completed`.
Erasing a profile invalidates pending personal choices. Erasing an attempt
removes the plan and receipts and leaves the created resources intact.

Deploy `20271227140000_confirmed_actions` before the API and web app. It
adds one nullable JSONB column with no backfill. Keep it on rollback.
Pause application and route recovery and privacy edits to a compatible API
until outstanding attempts are resolved. Older images cannot resume these
actions. Exercise replay and revocation with `test/confirmed-actions.e2e-spec.ts`
on isolated PostgreSQL.

### Questionnaire migration and rollback

Apply `20271227100000_questionnaire_attempts` with `make db-migrate-deploy`
before upgrading. It adds an empty table, indexes, a project deletion
cascade and a revision trigger. Existing profiles and consents require
no backfill. Check concurrent starts and stale writes with
`test/questionnaire-attempt.e2e-spec.ts` on isolated PostgreSQL.

Version 2 adds no migration. Keep the API and web readers that understand
`select`, `ecosystem` and `whenAny` together when deploying or rolling back.
A v1-only reader cannot safely open a pinned v2 attempt. Keep those attempts
on compatible instances and retain their original publications.

Leave the migration in place during rollback. Earlier images ignore the
table and cannot resume drafts. As long as drafts exist, route profile and
override replacements, answer erasure and workspace teardown only to
upgraded instances. Pause those operations if none remain. Older writers
cannot scrub drafts or invalidate pending saves, and older teardown workers
can leave orphaned workspace drafts. If an old worker ran, use the
[personalization rollback checks](#personalization-rollback) with
`questionnaire_attempts` and exclude rows with a null `workspace_id`.

### Private setup recommendations (#2035)

Use `GET /v1/me/personalization/recommendations` before selecting a workspace.
In a workspace, use `GET /v1/me/personalization/workspaces/:id/recommendations`
and optionally supply `projectId`. Both routes require a session and return
`Cache-Control: no-store`. They read the owner's saved profile. A workspace
interest replaces the account choice for that capability in that workspace
only. The server resolves [availability](../features/70-feature-toggles.md#capability-availability-2028)
and the owner's choices once per request. No client grant, role, signal or
questionnaire definition participates in this decision.

`recommendationsV1` also accepts the active answer keys from a successful
`evaluateQuestionnaire` for either trusted built-in form. Supply server-resolved
availability for the same owner and context. The returned `version` identifies
the built-in rules. Keep the response private, including its reasons.

Only enabled capabilities offering `setup` can enter `suggestions`. Read
them in array order and use the catalogue entry for the steps. The first
match supplies the structured `reason` and later matches cannot move it.

1. Essential, then Interested, each in catalogue order. Explicit requests
   that cannot start appear in `blocked` with their availability reason
   and permitted next actions.
2. The primary goal's preset, then the selected Construction or Discovery
   preset. Each preset lists its starting tools in priority order.
3. Secondary goals in answer order, then experience in domain order.
   Advanced and Expert ratings can suggest a more advanced setup.
4. Consented usage in catalogue order. This input is internal to the
   evaluator. The routes collect and supply no usage data.

Later appears in `deferred` and Not relevant in `rejected`. Neither can
be suggested. An unanswered interest stays unanswered even when a goal
suggests that capability. Other goals and unrecognized methodology text
add no tools. The read changes no answers, layout, navigation, permissions
or shared resources. Execution must check access again.

For example, Construction with Git remote marked Not relevant produces an
`optional` conflict. The plan omits Git and gives another available starting
point from Construction, such as page writing, or `null` if none is available.
Repository import remains independent. A `dependency` conflict identifies
a requested setup that needs an omitted tool, such as diagrams needing
page writing. This conflict remains visible alongside any independent
availability blocker. Preview checks read the current agent switches, AI
settings and model roster even when a different API instance made the change.

### Answer consent migration and rollback

Apply `20271226120000_answer_consent` before starting the new API. It adds
a generated UUID revision to each existing profile and override and creates
an empty `answer_consents` table. No answer values are copied. Allow for a
table rewrite and exclusive lock while PostgreSQL assigns the UUIDs.

Leave the columns, table and triggers installed on rollback. A #2029 API
can still insert, replace and reset answers. Database triggers invalidate
decisions on replacement or deletion even if the writer knows nothing about
consent. These triggers cannot check the revision a legacy client read.
A PUT handled by an old API can therefore restore erased answers from a
stale draft. Route both personalization PUTs only to upgraded instances,
or block those PUTs during rollback until revision checks are available
again. Old images have no consent or reuse endpoints.

Keep workspace deletion paused as described below during mixed deployments and rollback.
The #2029 teardown cannot remove account decisions targeting a purged
workspace. If it ran, also check for orphaned targets with the query below
using `answer_consents` in place of `workspace_personalizations`. Exclude
rows where `p.workspace_id IS NULL`. Those are account decisions. Apply
the same audit and missing-workspace checks before removing orphaned rows.
Resume deletion only after all API instances include the consent inventory.

### Personalization rollback

Images predating #2029 ignore both tables added by `20271226110000_private_personalization`.
Leave them in place. Before starting any older API instance, block workspace
deletion requests and let the current API finish pending deletions. Its
sweeper retries every minute. Confirm that
`SELECT count(*) FROM workspaces WHERE deleted_at IS NOT NULL` returns zero.
Keep deletion blocked until all API instances support private overrides again.
An older API can purge a workspace without cleaning up its overrides.
If that happened, identify orphaned workspace IDs without reading any answers.

```sql
SELECT DISTINCT p.workspace_id FROM workspace_personalizations p
WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = p.workspace_id);
```

Check each ID against the `workspace.deleted` record in `audit_logs`. For each confirmed permanent purge,
remove only its rows from `workspace_personalizations` in a transaction,
filtering by the confirmed `workspace_id` and repeating the missing-workspace
check above. Verify the row count before committing. Never remove rows for
soft-deleted workspaces or the account's `personal_profiles` record.

## The trusted-operator escape hatch

`POST /v1/graph/query` (and MCP `knowledge_query_graph`) is the one way to ask
the graph an arbitrary question. It is fenced on six sides:

1. **Single `SELECT` only**, enforced by a keyword blocklist.
2. **Row-capped** by `GRAPH_QUERY_MAX_ROWS`.
3. **Every `FROM` is narrowed to the workspace before the query reads it**
   (`scopeOperatorQuery`, #589): `FROM Entity` runs as
   `FROM (SELECT FROM Entity WHERE workspaceId = :workspaceId)`, so `count(*)`,
   `GROUP BY`, an inner `LIMIT` and subqueries mean what they say. Until #589
   the predicate wrapped the _output_ instead, which dropped every aggregate row
   and applied an inner `LIMIT` across all tenants before filtering.
4. **Only workspace-scoped targets** — the vertex types in
   `WORKSPACE_VERTEX_TYPES` and the relation edges in `RELATION_EDGE_TYPES`
   (`OPERATOR_QUERY_TYPES`). Anything else after `FROM` (a RID, `schema:types`,
   `HAS_CHUNK`, which stores no `workspaceId`) is a 400 that lists the allowed
   types. Comments, `#`, backticks and `MATCH` are refused too.
5. **Only calls on an allowlist** (#788): every `(` must open a group or follow
   a name in `OPERATOR_QUERY_FUNCTIONS`, or `OPERATOR_QUERY_METHODS` after a dot.
   A move (`.out()`, `OPERATOR_QUERY_MOVES`) also needs a computed receiver,
   because after a bare name the store looks for a dotted function first. For the
   same reason `text.toLowerCase()` fails on the store, since `text` is one of its
   function namespaces: write `(text).toLowerCase()`.
   This is what stops `.asRecord()` and `.asRID()`, which turn a string built at
   query time into a record of any workspace, and `shortestPath` and its kin,
   which walk from record ids they are handed. An ArcadeDB upgrade that adds a
   reader fails closed; adding a name to a list is a decision to re-run
   `test/operator-query.e2e-spec.ts`, which tries each entry against a real store
   with two workspaces. String literals are not parsed, so a value holding
   `foo (bar)` is refused as well: the fence errs closed. As a second line, a
   returned row holding another tenant's `workspaceId` at any depth is dropped.
   That cannot catch a projected scalar, which is why it is the second line.
6. **Audited** into `audit_logs`, readable at `GET /v1/audit-logs` (admin; see [the audit trail](#the-audit-trail-1251)).
   The row carries `aclBypass: true`: the query reads the stores past every page
   restriction, as only an admin operator may.

## The audit trail (#1251)

`audit_logs` is the security record: who did what to whom, with a redacted
`params` diff. It is admin-only, and it is the one table workspace teardown keeps.

- **Writers.** `AuditService.record` is the only one. Inside a transaction the
  row waits for the commit. Before it stores anything, `redactParams` replaces
  any value whose key names a credential (`password`, `…Secret`, `…Token`,
  `apiKey`, `credential`, `privateKey`), and any string shaped like one
  (`SECRET_PATTERNS`). Booleans like `hasToken` stay. A call site therefore
  cannot leak a secret by passing its DTO.
- **Two ways in.** Administration that records no feed row calls `record`
  directly:
  - members (`member.added` / `updated` / `removed`; `updated` holds a `{ from, to }`
    per field that moved)
  - `workspace.created`, `workspace.features_updated`, `workspace.purpose_updated`
  - `publishing.settings_updated`
  - `api-key.created` / `revoked`, filed under the pinned workspace, else a
    platform event
  - `audit.exported`

  Administration that already records an activity row (AI providers, agents,
  triggers, plugins, skills, styleguides, lint policy, connectors, workflows,
  templates, glossary) is copied by `ActivityService`: an activity whose action
  is in `AUDIT_ACTIONS` is also written to the trail, with the feed metadata as
  `params` and the subject as `target`. The call site writes one `action:` and
  the two logs cannot disagree. Those `params` name what moved, not the values.
  The feed's metadata never carried a secret's value.
- **Content writes are not audited, on purpose.** Page create, edit, move,
  archive, publish and merge are already in `activity_log`, whose rows have no FK
  and outlive the page. The revisions are immutable and record who wrote each
  one. A page is never hard-deleted (it is archived). A second copy in
  `audit_logs` would add no fact the revision DAG and the feed lack. The one
  thing the feed cannot do is survive workspace deletion, and
  `workspace.deleted` records what the workspace held.
- **Reading.** `GET /v1/audit-logs` (workspace admin) and `GET /v1/admin/audit-logs`
  (platform admin) take `action`, `category`, `actor`, `target`, `from`, `to`
  (inclusive ISO instants) and `ok`. The category is derived by
  `auditCategoryOf`, never stored, and filters as `action IN auditActionsIn(c)`.
  An action outside the chosen category matches nothing. `…/export?format=csv|json`
  runs the same `where`, newest first, capped at `AUDIT_EXPORT_MAX_ROWS`
  (10,000). `X-Audit-Truncated` reports the cap, and the JSON body repeats it.
  Each export writes an `audit.exported` row with the filter and row count.
- **Retention.** `AUDIT_RETENTION_DAYS` defaults to 0, which keeps rows forever.
  When set, `AuditRetentionSweeper` (in the API-only `AdminModule`, never MCP or
  the worker) deletes older rows once an hour, in batches.

## Member capabilities

`workspace_members.capabilities` is a JSON array of grained permissions,
checked against the closed `MEMBER_CAPABILITIES` catalogue in
`@knowledge/contracts/identity`: `api-test-suites.generate`
([52](../features/52-api-reference.md#test-suites-468)) and `api-test-suites.run`
([52](../features/52-api-reference.md#running-a-suite-483-phase-3)), one column
each on the access-control page. Like `trusted_operator` it is independent of role — a viewer may hold one and
an editor may not — and unlike it, it comes from a catalogue, so the next one
is a constant, not a column.

- **One predicate.** `hasCapability(member, capability, platformAdmin)`:
  platform admins and workspace admins hold every capability implicitly,
  everyone else what their row lists; a value outside the catalogue is dropped
  on read (`memberCapabilitiesOf`). The guard and a background run read it;
  the web reads the API's answer as `usePermission('api-test-suites:run')`.
- **On a route** it is `@Access(role, source, { capability })`, checked in
  `requireRole` after the role and the operator flag. A guest is always sent
  through `requireRole` when a capability is named, so page grants cannot stand
  in for it. A run that needs one re-checks it when it executes
  (`requireRole(…, { capability })`), so revoking it between the click and the
  run fails the run.
- **Set by hand only.** `POST`/`PATCH /v1/workspaces/:id/members` accept
  `capabilities` (the whole list), and each change writes one
  `member.capabilities_changed` audit row with what was granted and revoked.
  SSO role sync and SCIM never write the column, so editing capabilities alone
  on an IdP-managed row needs no `convertToManual`. Existing members were not
  backfilled.

## Permission actions (#1245)

**The rule.** The API owns every "may I". The web never compares a role, an
operator flag or a capability; it reads named booleans the API computed, one
per `resource:action` key of `PERMISSION_ACTIONS`
(`packages/contracts/src/permissions/index.ts`), through `usePermission` in
`apps/web/src/stores/permissions.ts`. A missing or failed read answers `false`:
a control the API would allow stays hidden until the next load, and the API
enforces either way.

**How an action is answered.** Each catalogue entry states its rule in the
terms the enforcing guard already uses (`PermissionRule`): a workspace role
with the operator flag, guests or a capability; a page or project level; or a
guard with no role behind it (`project-manage`, `platform-admin`,
`workspace-create`). `PermissionsResolver`
(`apps/api/src/permissions/permissions.resolver.ts`) asks that same guard
without throwing, `allowed(guard)` in `permission.service.ts`, which turns a
`ForbiddenException` into `false` and rethrows anything else. A workspace
action goes through `requireRole`, so key narrowing, an enforced SSO policy and
the dev principal answer as they would on a route. A resource action is
`requireResource` asked without throwing or auditing: the workspace half, then
`levelOn` over one scope and one chain, plus `requireHistory`, the branch level
or `requireProjectManage` where the rule names it. Never `requireResource`
itself, which audits an admin's bypass per resource.

The catalogue and the routes are two spellings of one rule, and the drift
spec, `apps/api/test/permission-actions.spec.ts`, keeps them together. It holds
each action to the route that enforces it (`ROUTES` for workspace actions,
`RESOURCE_ROUTES` for resource ones) and fails when a rule changes on one side
alone. The three guards with no route role (`platform:admin`,
`workspace:create`, `project:manage-settings`) get a test of their own. Both
maps are `Record`s keyed by the action type, so **a new action without a row
there fails the typecheck.**

**Where the flags travel.**

| Action kind                     | Where the web reads it                                                                                                                                                                                                                                            |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workspace (`WORKSPACE_ACTIONS`) | `GET /v1/me/permissions?workspaceId=` (`MePermissionsResponse`), loaded by the router guard on the server and the client, so the SSR frame and the hydrated one draw the same controls. Guests get an answer, mostly `false`, rather than a 403.                |
| `document:*`, `branch:*`        | `GET /v1/documents/:id/permissions?branch=`, a sibling of the page detail, `no-store`: the detail's validator is shared by every reader ([10](10-caching.md)), so a per-caller answer cannot ride in that body. `branch:edit` answers for the branch named. |
| `project:*`                     | `permissions` on `GET /v1/projects/:id` (`ProjectDetailResponse`). Express's body ETag differs per caller, so no two callers share a 304.                                                                                                                         |
| `merge-request:*`               | `permissions` on `GET /v1/merge-requests/:id` (`MergeRequestDetailResponse`), answered on the merge request's page.                                                                                                                                              |
| A tree or list row              | `accessLevel` on the row (`levelOn`, stamped per row), read with `levelReaches`. Not `level`, which is the methodology's ([82](../features/82-methodologies.md)).                                                                                                  |

**Derived, never stored.** No column holds an action. SSO, SCIM and a person's
hand edit keep writing what they always wrote (a role, `trusted_operator`,
capabilities, grants), and every answer is computed from those on the read.

**Liveness.** `AclEventsService.permissionsChanged` publishes an addressed
`permissions.changed` frame after the commit, once per person whose role,
operator flag, capabilities or membership moved, including every role-sync
change that was not refused (`role-sync.service.ts:199`). The web re-reads
`/v1/me`, the workspace grants and every per-resource permission read
(`PERMISSION_READS`), and does the same before every reopen of a dropped
stream, which is how a removal and a platform-admin flip reach a tab. The
emitters and the transport are in [08](08-events-live.md).

### What an identity provider can grant

The catalogue raises an obvious question: can a group mapping now grant
`document:edit` or `api-test-suites:run`? It cannot, and it never could.
Every line cited below is in `apps/api/src/auth/sso/role-sync.service.ts`
unless it names another file.

- **A mapping yields a role and the operator flag, nothing else.** A sync
  target is `{ role, trustedOperator, source, matched }` (28–33). `fromHits`
  keeps only mappings whose role is a `WORKSPACE_ROLES` value (44, 63), takes
  the highest and ORs the flag (65–70). The JIT fallback and the SCIM default
  role give the operator flag `false` (181, 163).
- **Capabilities and `is_admin` are never synced.** The service writes only
  `workspace_members`, and only `role`, `trusted_operator` and `source`: the
  insert (214–218), the role through `setRoleGuarded` (244) and the update
  (245–248). It never reads or writes `capabilities`, and it holds no handle
  on `users`, where `is_admin` lives. Nothing under `auth/sso/` or `scim/`
  names `capabilities`. A page grant is not a membership row at all.
- **So a mapping grants exactly the actions its role and flag imply.** The
  resolver reads the same row a route does; a synced editor holds
  `workspace:contribute` for the same reason a hand-made one does. A
  capability-gated action like `api-test-suites:run` still needs a capability
  an admin granted by hand.
- **`additive` only raises.** Off authoritative mode, the role moves only to a
  higher rank and the operator flag is only ever turned on (234–235), and a
  target of nothing removes nothing (225).
- **`authoritative` makes the row follow the IdP, when groups are known.** The
  mode applies only while `groupsKnown` holds (113); then the row takes the
  target's role and flag exactly (234–235) and is removed when the groups say
  nothing (224–229). With groups unknown (an Entra overage), nothing is taken
  away and the no-op is audited (123–127). SCIM is always authoritative (153).
- **The last-admin guard is unchanged.** Demotion and removal go through
  `setRoleGuarded` and `removeMemberGuarded`
  (`apps/api/src/workspaces/membership-guards.ts:34`, `:65`), whose single
  statement refuses to leave a workspace with no admin (50–53, 80–83). A
  refusal is audited as `role_sync.blocked_last_admin` and returned, never
  thrown (257–274), and publishes no frame (199).
- **SCIM still owns `jit`, `group` and `scim` rows; sign-in owns `jit` and
  `group`.** The owned sources are `SIGN_IN_SOURCES` (48) and `SCIM_SOURCES`
  (54), passed as `owned` (112, 153). A row of any other source, a `manual`
  one, is left alone (210), and the guarded writes repeat the source filter
  inside the statement (226, 244, 246), so an admin taking a row over mid-sync
  wins.

Granting a capability or a page grant from an IdP group would be a new
feature with its own issue, not a side effect of the catalogue.

## WebSockets are a separate door

`APP_GUARD`s do not run on a WebSocket upgrade. `TokenAuthService` — extracted
from `AuthGuard` and exported by the global `AuthModule` — resolves the principal
for the gateway, and every `subscribe` runs `AccessService.requireRole('viewer')`
in PostgreSQL **before the subscription exists**. See
[08 — Events & live updates](08-events-live.md).

An open stream (WS or SSE) is re-judged every `LIVE_RECHECK_MS` (#1097,
`events/live-recheck.ts`): `TokenAuthService.isCurrent` re-reads the account,
key and session, and a principal minted while its person was a platform admin
no longer stands once the flag is gone (#1143). A re-check that cannot read
PostgreSQL fails closed (#1143): the socket closes with 1011, which the web
client reconnects on (4401 and 4403 it takes as signed out), and the SSE stream
ends. Either way the reconnect authenticates anew. The collab gateway's own
re-check still keeps a connection through a failed read (a `ponytail:` note in
`collab.gateway.ts`).

Background work authenticates the same way: an agent run rehydrates a real
principal from `users` and calls the same `AccessService.requireRole` an HTTP
request would, which is what `AuthCoreModule` (AccessService without the guards)
exists to make possible in the worker.

### The audience clamp

A run whose output is read by more people than the person it acts for reads
that person's pages **clamped to its audience** (#76):
`PermissionService.audienceScope(scope, audience)` keeps a page D only when
`D.restricted_by ⊆ P.restricted_by`, where P is the destination page, or `{}`
for a workspace-wide audience. Everyone who can read P then passes every
restricted node on D's chain. The rule is expressed as extra `denied` nodes
(`clampToAudience` in `access-scope.ts`), so `canSee`, `visibilityWhere`,
`visibilitySql` and `documentFilterFor` apply it unchanged. A clamped scope
never bypasses: an admin's run is read by people who are not admins.

| Run                        | Acts for          | Audience                                                                                          |
| -------------------------- | ----------------- | ------------------------------------------------------------------------------------------------- |
| Assistant turn in the pane | the asker         | none: the asker's own pages                                                                       |
| Chat bot answer in a DM    | the linked person | none                                                                                              |
| Chat bot answer in a group | the linked person | workspace                                                                                         |
| Chat subscription digest   | nobody            | workspace (`OPEN_TO_WORKSPACE`)                                                                   |
| Agent run (every kind)     | the run's owner   | workspace: findings are listed to every member, and the sentinel's verdict reaches a pull request |
| Workflow `search` step     | the run's owner   | the run's source page                                                                             |

The assistant's read tools take the audience from `AssistantToolContext.audience`
and ask `scopeFor` (then `audienceScope`). The scope is computed **once per
request** ([90](../features/90-declarative-access.md) phase 0), so a grant
revoked mid-turn holds from the next request; `audienceScope` still re-reads the
audience's own restrictions on every call. A page outside the scope is "not
found" to the model. The write tools check the page level (`edit`), and
creating a page needs edit on its parent, or on the project for a root page
(`requireCreateUnder`, the same check REST and MCP make). A sentinel asked to
judge a report on a page the clamp hides fails the run with
`agent.report.restricted`, which sends the report back to `open` for a person.

## Modules

`AuthModule` is `@Global()` and registers both guards. `AuthCoreModule` carries
`AccessService` and `AuditService` for worker-side use, and
`PermissionsCoreModule` carries `GroupsService`, `PermissionService` and
`ResourceAccessService` for every process; `AuthModule` imports it because
`AclGuard` asks it about the page behind a `:id`. It also carries
`PermissionsResolver`, the permission-action answers, which the `/v1/me`,
documents, projects and merge-request controllers inject, and
`AclEventsService`, whose `permissionsChanged` `WorkspacesModule`,
`UsersModule` and `RoleSyncService` call.
`AuthCoreModule` also carries `AuthPolicyService`, because `requireRole`
enforces a workspace's sign-in policy in every process. `SsoModule` (providers,
the login flow, group mappings, policy and domain routes, the maintenance
sweeper) and `ScimModule` (which imports it for `RoleSyncService`) are imported
by `AppModule` alone.
`UsersModule`, `WorkspacesModule` and `PermissionsModule` are **API-only**, for the same reason as `GraphQueryModule`: they carry
controllers, and controllers must not load in the worker
([01](01-entrypoints-modules.md)).

## Routes

```
POST /v1/auth/signup | login | forgot-password | reset-password   @Public()
POST /v1/auth/admin-setup/inspect | redeem                       @Public(), operator link required
POST /v1/auth/verify-email                                        @Public()
POST /v1/auth/logout | resend-verification                        authenticated, @UnverifiedOk() (resend: rate-limited)
POST /v1/auth/change-password                                     authenticated
GET  /v1/me   PATCH /v1/me                                        self
GET|PUT /v1/me/personalization                                    @SessionOnly(), self
GET|PUT /v1/me/personalization/workspaces/:id                     @SessionOnly(), self, @Access(viewer, 'workspace', { fresh: true })
GET|POST /v1/me/personalization[/workspaces/:id]/attempts         session owner, fresh workspace and optional project access
GET|PATCH|DELETE .../attempts/:attemptId                           same context, revision required for edits and deletion
GET  /v1/me/personalization/capabilities                          @SessionOnly(), self
GET  /v1/me/personalization/workspaces/:id/capabilities           @SessionOnly(), self, fresh viewer access, optional visible projectId
GET  /v1/me/personalization/recommendations                       @SessionOnly(), self
GET  /v1/me/personalization/workspaces/:id/recommendations        @SessionOnly(), self, fresh viewer access, optional visible projectId
GET|DELETE /v1/me/personalization[/workspaces/:id]/answers        @SessionOnly(), self, fresh viewer access for workspace scope
PUT  /v1/me/personalization[/workspaces/:id]/answers/consent       as above, fresh viewer access to any target workspace
POST /v1/me/personalization[/workspaces/:id]/answers/reuse         same checks as consent
GET  /v1/me/permissions?workspaceId=                              @Access(viewer, 'query', { guests: true }); workspace actions
GET  /v1/documents/:id/permissions?branch=                        @Access(viewer, 'document'), no-store; document + branch actions
GET  /v1/projects/:id | /v1/merge-requests/:id                    @Access(viewer, 'project'|'merge-request'); body carries permissions
GET/POST/PATCH /v1/users                                          @PlatformAdmin()
GET/POST /v1/workspaces                                           creator → admin+operator
*    /v1/workspaces/:id/members                                   @Access(viewer|admin, 'workspace'); writes audit member.* + capabilities
GET  /v1/groups?workspaceId=   POST /v1/groups                    @Access(viewer, 'query') | (admin, 'body')
PATCH|DELETE /v1/groups/:id   PUT /v1/groups/:id/members          @Access(admin, 'group')
GET  /v1/groups/:id/members                                       @Access(viewer, 'group')
GET|PUT /v1/documents/:id/access   GET …/access/effective         @Access(viewer, 'document') + manage for PUT/effective
GET|PUT /v1/projects/:id/access    GET …/access/effective         @Access(viewer, 'project') + manage for PUT/effective
POST /v1/access-requests   GET /v1/access-requests?workspaceId=   @Access(viewer, 'body'|'query', { guests: true })
POST /v1/access-requests/:id/approve | deny                     @Access(viewer, 'access-request') + manage on every grant target
POST /v1/access-requests/:id/cancel                             @Access(viewer, 'access-request', { guests: true }), requester only
POST /v1/graph/query                                              trusted_operator
GET  /v1/audit-logs   GET /v1/audit-logs/export                   @Access(admin, 'query'); export audited
GET  /v1/admin/audit-logs   GET /v1/admin/audit-logs/export       @PlatformAdmin(); export audited
GET  /v1/me/sessions   DELETE /v1/me/sessions/:sessionId          self
GET  /v1/users/:id/sessions   POST /v1/users/:id/revoke-sessions  @PlatformAdmin()
GET  /v1/auth/sso/providers                                             @Public(), including SSO off
POST /v1/auth/sso/discover | exchange                                    @Public(), SSO on
GET  /v1/auth/oidc/:providerId/start | callback                   @Public(), SSO on
POST /v1/auth/oidc/:providerId/backchannel-logout                 @Public(), signed logout_token
GET  /v1/auth/saml/:providerId/start | metadata   POST …/acs      @Public(), SSO on
POST /v1/auth/ldap/:providerId/login                              @Public(), SSO + LDAP on
*    /v1/workspaces/:id/identity-providers | group-mappings       @Access(admin, 'workspace')
*    /v1/workspaces/:id/auth-policy | sso-domains                 @Access(admin, 'workspace')
*    /v1/workspaces/:id/scim | scim-tokens                        @Access(admin, 'workspace'), SCIM on
*    /v1/scim/v2/Users | Groups | ServiceProviderConfig | …       @Public() + ScimTokenGuard (kscim_)
```

## The public surface

`/v1/public/*` (docs/features/43, 44) is the one place an anonymous request
reads content. Its controllers are `@Public()`, so both guards step aside, and
authorisation is the service's job, re-done on every request with nothing
cached: `PublicSharesService` resolves the `kp_` token and confines every read
to the scope the link names; `PublicSitesService` resolves a live site (status,
workspace switch, env ceiling) and reads only its version's snapshot
(`site_version_pages`), never a branch head. Both answer 404 for anything
outside. A site's files (`sitemap.xml`, `robots.txt`, `llms*.txt`, a page's
`.md`) go through the same `PublicSitesService.find` and read the same
snapshot rows. `GET /v1/public/domains/allow` is Caddy's on-demand TLS check:
200 only for a hostname the platform routes to a site (an existing site's
`<slug>.PUBLISH_BASE_DOMAIN`, or a custom domain proven by its TXT record),
so certificates are never requested for names nobody claimed.
`PublicRateLimitGuard` caps them per IP, counting `X-Forwarded-For` only when
the peer is internal (Caddy, the web SSR). The `share-link`, `site`,
`site-version` and `site-domain` sources resolve their ids to a workspace for
the authenticated management routes, like every other source.

A site may keep pages from the public (issue #77 phase 3, feature 44
"Audiences"). That makes the public surface aware of a reader, but never of
the app's session: a site sign-in is its own httpOnly `kn_site_<siteId>`
cookie on the site's origin, mapped in Redis to a member (re-checked against
`workspace_members` and `users.disabled_at` on every request) or a visitor
(the claims of a customer-signed HS256 JWT, bound to the site's current
secret). A member gets there through one authenticated route,
`POST /v1/sites/:id/sign-in` (`viewer` on `site`), which mints a one-time code
only for a return address that is one of the site's own; the public
`…/session` route spends it. Every failure reads as anonymous, and a hidden
page is a 404, never a 403.

A site may also answer questions ([feature 44](../features/44-docs-portal.md#ask-phase-3)
"Ask"): `POST /v1/public/sites/:siteId/ask` is the one public route that
spends money, so it is the one whose limits **fail closed**. Reads fail open
when Redis is down; Ask's per-address rate (`PUBLIC_ASK_RATE_PER_MIN`) and
the site's daily budget (`askDailyBudget`, never above
`PUBLIC_ASK_DAILY_BUDGET`) refuse instead. It retrieves only from the rows
the reader may see (the same `visibleRows` and site cookie as a page read),
runs with no principal and no tools, and is billed as `public_ask` with
`userId` = the site's id, under the workspace's own AI budget. Embedding the
widget elsewhere is not an API decision at all: the `/_widget` frame is a
page of the site, same-origin with its API (no CORS), and its
`frame-ancestors` header, built from the site's `embed_origins`, is the whole
embed check.

Exports ([feature 45](../features/45-export.md)) are member-only. Asking for
one is `viewer` on the page or project it covers, so the guard resolves the
workspace from that id. The `export` source covers the job itself, and the
service narrows it further to the requester or an admin, since the row says who
exported what. The web's `POST /_internal/export/render` is not an API route
at all: the web server answers it only for an internal peer with no
`X-Forwarded-*` header, which no request through Caddy can be.

## Limits

- Page restrictions cover the REST routes, MCP (per-page guard, tree, graph,
  project and search tools; guests may use the search, tree and project
  tools), search (all three legs and graph expansion), every assistant tool,
  agent and workflow runs and chat bots (through the audience clamp above),
  notifications, the activity feed and live events, and connectors with
  mirroring on carry a source's restrictions onto the pages they write
  ([19](../features/19-connectors.md#access-mirroring-76-phase-6)). With
  mirroring off, the default, imported pages are open to the whole workspace
  unless restricted by hand. The product view is
  [48 — Page permissions](../features/48-page-permissions.md), and
  `test/page-permissions.e2e-spec.ts` exercises it as real users.
- A live connection may receive frames for up to `ACL_CACHE_TTL_MS` after a
  restriction tightens if it misses `acl.changed` (e.g. a Redis blip). Every
  request still reads PG, so this costs at most a few frames of titles, never
  content.
- The audience clamp is conservative: two pages restricted to the same people
  through different nodes still exclude each other. In a workspace whose pages
  are mostly restricted, agent runs and group chat answers see little.
- A `@reviewer` mention reply reads only the page and thread it was asked on,
  so it needs no clamp; it would need one the moment it gains retrieval tools.
- The clamp vouches for the members who can read the destination, not for a
  guest granted only that page: a guest reading a thread could be shown a
  page that is open to every member but not granted to them.
- Existing assistant threads, agent findings and chat messages that quoted a
  page before it was restricted are not redacted.
- Members who cannot open a page get a 403 that confirms it exists (the
  Confluence trade-off, so they can ask for access). There is no "hidden" flag
  that would make it a 404 for them.
- Adding a member by address (`POST /v1/workspaces/:id/members`) answers 404
  `noUserWithEmail` for an address with no account, so a workspace admin learns
  whether an address is registered. Accepted (#1143): the exact-address picker
  a workspace admin already has (#1091) says the same, and an admin is trusted
  with it. A fragment search stays platform-admin only.
- GitHub and repository webhooks sign the body but stamp no time into it (a
  platform limit), so a captured delivery verifies forever. `WebhookReplay`
  (`connectors/webhook-replay.ts`, #1143) acts on each signed body once: a
  Redis `SET NX` of the body's SHA-256 per receiver, claimed before the handler
  and released when it throws (a bad signature included), remembered 90 days.
  `X-GitHub-Delivery` is not signed, so it is not the key. A replay older than
  90 days, or one that lands while Redis is down (deliveries pass then), is
  acted on again.
- Mail is outbound only: no bounce handling, so a dead address stays unverified
  rather than being flagged.
- The sign-in policy is cached in-process for 30 s as a backstop. After an admin
  turns enforcement on, another API instance or the worker drops its copy from
  `access.policy_changed` and enforces at once; only a missed frame lets a
  password session through for up to that long.
- SSO has no SAML single logout and no SP key rotation. LDAP trusts the system
  CAs plus `NODE_EXTRA_CA_CERTS`, with no per-provider CA. See
  [features/54 §Limits](../features/54-enterprise-auth.md#limits).
- The trusted-operator query is read-only by construction but still trusts the
  blocklist; it is an escape hatch, not a query API.
