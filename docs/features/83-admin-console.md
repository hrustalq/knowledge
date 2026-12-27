# 83 — Platform admin console

Milestone [#1235](https://github.com/hrustalq/knowledge/issues/1235). A separate web app for running the
platform, including registration, onboarding, configuration, monitoring, users and errors. Workspace settings keep workspace things.

| Phase | Issue | PR | What landed |
| --- | --- | --- | --- |
| 1 | [#1236] | [#1275] | `apps/admin`, its image and route; the platform-admin gate; `@knowledge/api-client` |
| 2 | [#1237] | [#1276] | The configuration view: `GET /v1/admin/config` |
| 3 | [#1238] | [#1277] | Monitoring: `GET /v1/admin/health`, `GET /healthz`, heartbeats and sweeper ticks |
| 4 | [#1239] | [#1278] | Users: the roster, one account's page, `user.*` audit actions; Accounts leaves `/settings/access` |
| 5 | [#1240] | [#1283] | Errors over `ops_events`: `GET /v1/admin/errors`, a `process` column, `OPS_EVENTS_RETENTION_DAYS` |

[#1236]: https://github.com/hrustalq/knowledge/issues/1236
[#1237]: https://github.com/hrustalq/knowledge/issues/1237
[#1238]: https://github.com/hrustalq/knowledge/issues/1238
[#1239]: https://github.com/hrustalq/knowledge/issues/1239
[#1240]: https://github.com/hrustalq/knowledge/issues/1240
[#1275]: https://github.com/hrustalq/knowledge/pull/1275
[#1276]: https://github.com/hrustalq/knowledge/pull/1276
[#1277]: https://github.com/hrustalq/knowledge/pull/1277
[#1278]: https://github.com/hrustalq/knowledge/pull/1278
[#1283]: https://github.com/hrustalq/knowledge/pull/1283

## The app and its door

`apps/admin` is a client-only Vite SPA built for the `/admin/` base and shipped as its own image
(`Dockerfile.admin`: static files behind Caddy, strict CSP, `/healthz`). The front `Caddyfile` routes
`/admin` and `/admin/*` on the app's own host to it, so the member app's HttpOnly session cookie reaches it.
There is no second sign-in: a signed-out visitor goes to the member app's `/login?redirect=/admin/…`, and
`LoginPage` / the SSO completion follow a return path into the console with a full load (`isOtherApp`),
because the member app's router cannot push there.

Except for the public operator setup link, the router waits until `GET /v1/me` answers. A platform admin (`users.is_admin`) or the dev
principal gets the console. Anyone else, a workspace admin included, gets the 403 page, and the console
calls no other route. A failed check shows a retry. This gate only keeps a non-admin from an empty console:
**the API is the door**, and every `/v1/admin/*` route carries `@PlatformAdmin()`, enforced in `AclGuard`.

The console is laid out in `apps/web`'s layers (`app → modules → entities → stores → shared`,
[architecture 11](../architecture/11-web-modules.md)) with the same dependency-cruiser layer rules. It shares
code with the member app only through packages: `@knowledge/ui`, `@knowledge/contracts` and
`@knowledge/api-client` (the generated schema, the typed request core, the error helpers and the vue-query
builders). `web-imports-no-admin` and `admin-imports-no-other-app` hold the boundary, so nothing of the
console ships in a member's bundle.

Locally, `make dev` serves it on :5174 and `apps/web`'s Vite proxies `/admin` to it. Open
`localhost:5173/admin`, where `/login` works. In production it needs the homelab `admin` Deployment
([#1274](https://github.com/hrustalq/knowledge/issues/1274)); until then `/admin` answers 404.

## Registration & Access (#2018)

The console opens at `/admin/access`. On fresh installations the checklist walks the
first platform administrator through registration, email verification, workspace
creation and automatic membership. Review the combined effect and confirm once, even when keeping every
default. Leaving before confirmation leaves the installation unchanged. Upgrades
open the independent settings with their imported values intact.

Each later Save applies just its own section. Its preview uses the saved values
of the other sections, even if they have unsaved edits. Opening registration
can activate an existing automatic grant for every eligible uninvited signup.
Check the workspace and role before saving. Workspace Admin grants control of
the workspace and its members, without platform administration rights. A missing
workspace receives no grants. Invitations, SSO and SCIM follow their own rules.

Choose **Approval required** separately for registration and workspace
creation. Review both kinds of applications under **Access requests**.
An applicant waiting for registration can verify their email, check status,
withdraw or sign out. A registered person waiting for a workspace retains
access to personal tools. Platform administrators can still create directly.

Under **Automatic membership**, keep enrollment off or select an active
workspace and Viewer, Editor or Workspace Admin. Selecting a new workspace
starts at Viewer. For pending applications, approval uses the workspace and
role in effect when the administrator approves. For example, switching from
Viewer in Design to Editor in Research before approval grants only Editor in
Research. Turning enrollment off leaves the approved account without an
automatic grant. Check the current memberships in the decision history.
The applicant can check status and continue in the same session.

If another console saves first, reload and review the current values before
editing again. A last-login refusal instead requires a working administrator
login under the proposed policy, such as a verified administrator account when
requiring email verification. If another administrator has a working login,
you can require verification before confirming your own address. The console
warns you before saving and directs you to verify your email afterward. See [the access policy](../architecture/06-auth-acl.md#console-policy-edits-2018)
for the API and audit record.

## Onboarding questionnaire drafts (#2052)

Open **Onboarding** at `/admin/onboarding` with a platform administrator
session. The first visit shows the built-in personal questionnaire. All
platform administrators share one working copy. **Save draft** works from
any step, including when a field or translation is blank. Reopen the page
in either console language to continue. The question picker flags missing
languages, and **Show first** goes to the first incomplete translation.
Leaving the editor with unsaved changes prompts you to keep editing or
discard those changes. Preview answers are temporary and never count as edits.

1. In **Questions**, select or add a question and enter both prompts. Choose
   single or multiple choice, capability interest, experience scale or optional
   free text. Edit choice labels in both languages. Scale values stay in order.
2. In **Conditions**, choose answers to earlier questions. Any match shows
   the question. No conditions means it always appears. Remove references
   before changing a source question's type or removing a referenced choice.
3. In **Mappings**, select an answer field. Stable field and choice codes are
   shared across languages. Changing the type or field replaces incompatible
   choices. Each field needs a unique question for publication.
4. In **Audiences**, set the intended audience. New questions default to
   personal. An audience label cannot grant consent to share an answer.
5. In **Presets**, choose Defaults or a goal. Select individual tools,
   whole groups, and a suggested methodology. The primary goal takes
   precedence over the default methodology. Secondary goals add tools.
6. In **Rules**, change a tool’s priority or edit membership of any of
   the twelve groups. Groups start with the catalogue families. A tool can
   belong to several groups and still appears only once.
7. In **Preview**, switch language and try branches. The console keeps these
   trial answers in memory until you leave the step. No member answers are
   loaded and saving the draft excludes the trial answers.

If a colleague saves first, copy any local edits you need before choosing
**Discard my edits and reload**. Reapply them to the latest copy. Drafts
never change the form for a new or resumed journey.

### Edit and preview recommendation rules (#2053)

**Save draft** saves questions, presets, group membership and priorities
together. You can leave groups empty and return to them later. Saving
never changes the catalogue, access permissions or published recommendations.

In **Preview**, expand **Simulate choices and access**. Select a primary
goal, optionally add a capability group, then vary each tool’s availability
and personal preference. This simulation starts with all tools, Discovery
and Construction available. It reads no real workspace or member data.
Answers to visible mapped questions take precedence over simulated defaults.
**Clear preview answers** also clears simulated choices and restrictions.

For example, suggest Construction for Software development and give Git
remote access high priority. Set Git to Not relevant. Git moves to the
conflicts list. Deny permission for writing pages to see why architecture
diagrams are blocked. Disable project blueprints to remove the methodology
suggestion. A blocked method never selects a different one automatically.

Essential and Interested precede goals and methodology, followed by
secondary interests and experience, then defaults. Priority breaks ties
within each level. The preview explains excluded tools, including deferrals,
hidden dependencies and missing resources. No priority grants access or
creates resources.

### Storage and rollback

Apply `20271227120000_admin_questionnaire_draft` and
`20271227170000_admin_questionnaire_rules` with `make db-migrate-deploy`
before upgrading the API. Keep the table and nullable JSONB column on
rollback. Older APIs update questions without overwriting stored rules.

The session-only `GET /v1/admin/onboarding/questionnaire` returns a null
revision until first save. New drafts and rows with a null `rules` column
use the built-in recommendation rules. Send questions, rules and the shared
revision to `PUT` on the same URL. Older editors can omit `rules` to preserve
them. Explicit null, unknown identifiers and duplicate definitions are
invalid. Each save returns the complete draft with a fresh revision.
Concurrent creates and stale updates return HTTP 409.

The API rechecks the administrator session before writing. The draft and
the required `acl.onboarding_draft_saved` audit entry commit together.
The entry records the previous and new revisions, the question count and
whether the request included rules. It omits question text and trial answers.

The API only accepts declarative choices and backward references. The
working copy uses an empty list for unconditional questions and stores
all conditions in `whenAny`. Empty translations, unassigned or duplicate
mappings and empty option lists can be saved for later work. Only
[published definitions](../architecture/06-auth-acl.md#onboarding-questionnaires-2031)
belong in the attempt service. This editor provides no publication action.

Workspace administrators can [draft local additions](70-feature-toggles.md#workspace-onboarding-drafts-2054)
in the member app. The workspace preview uses the published questionnaire
and keeps the platform working copy private.

## Onboarding → AI (#2057)

Choose **Onboarding** → **AI settings** at `/admin/onboarding/ai` with a platform administrator session. Fresh
installations and upgrades start with assistance off. The console never
imports a workspace provider, model, credential or budget.

1. Set the existing `SETTINGS_ENCRYPTION_KEY` consistently on all API
   replicas. Use a dedicated provider account with its own billing limit.
2. Enter the public HTTPS base URL of an OpenAI-compatible Chat Completions
   endpoint, its model ID and a dedicated API key. People see the URL and
   model before sending. Keep secrets out of both. Private hosts, URL
   credentials, query strings and redirects are refused. Changing the URL
   requires a new key. A key the server cannot decrypt makes AI unavailable.
3. Set a monthly cap and the maximum charge per request in whole US cents,
   and a platform-wide limit for any rolling 60 seconds. For example, a cap
   of 100 cents and a reservation of 5 cents allow at most 20 attempts per
   UTC calendar month. Use a provider with a known upper bound on the price
   of a request. The API enforces the configured reservation total. It
   cannot verify a vendor's invoice or protect against a price above the
   configured maximum. Check pricing before changing models.
4. **Save with AI off**, check the saved URL, model, limits and amount
   already reserved, then choose **Enable**. Edits disable the provider
   until you enable it again. Changing settings preserves earlier charges.

The session-only `/v1/admin/onboarding/ai` endpoint reads the summary
with GET, saves configuration with PUT and accepts `enable`, `disable`
or `remove-key` with PATCH. Send the current revision on writes. Reload
on 409. Settings and the credential-free `acl.onboarding_ai_updated` audit
record commit together. Disable blocks new admissions. Removing the key
also disables assistance. Neither action recalls an admitted request.

Apply `20271227110000_onboarding_ai` before upgrading the API. For rollback,
disable assistance, allow in-flight calls to finish and redeploy the previous
images. Leave the additive tables in place. Older images ignore them.
Remove the key and revoke it at the provider if retiring the integration.
A redeploy preserves the last saved state, including its enablement.

See [one-time data review](../architecture/06-auth-acl.md#one-time-onboarding-ai-review-2057)
for the member flow and storage boundaries.

## Configuration

`GET /v1/admin/config` answers `AdminConfigResponse`: every key of `envSchema`, in schema order, as **this
API process** resolved it. Workers, the learner and the git remote resolve their own environment, and the
page says so rather than pretending to speak for them.

Each entry carries:

- **`group`**: derived from the key's name by `envGroupOf` (`config/env-report.ts`), longest prefix wins
  (`AI_READABLE_` is publishing, `AI_` is AI). Never stored. A spec fails when a key lands in `other`, so a
  new prefix joins the table.
- **`source`**: `env` when the environment set the key, `default` otherwise. `validateEnv` records the keys
  it was given (`providedEnvKeys`), because nothing later can tell: `@nestjs/config` writes the validated
  values, defaults included, back into `process.env`. An injected production default
  (`AUTH_REQUIRE_VERIFIED_EMAIL`) reads `default`.
- **`value`**: the effective value, or null. **A secret never has its value returned**, only `set`.
  `SECRET_ENV_KEYS` is the one list, and the DSNs are on it, because a password can sit in a query string.
  `env-report.spec.ts` fails when a key whose name matches `/SECRET|TOKEN|KEY|PASS/` is in neither it nor
  `NOT_SECRET_ENV_KEYS`. Every other URL value has its userinfo stripped on the way out.

The page lists the groups with a search over keys and (non-secret) values and an "only keys the environment
sets" filter. It is read-only: env is owned by the k3s manifests and the GitHub production environment.

## Monitoring

`GET /v1/admin/health` (`AdminHealthService`, `admin/admin-health.service.ts`) answers `AdminHealthResponse`,
read fresh on every call, never cached: a cached "up" is the one answer a monitor must not give. Each part fails
on its own, so a down Redis still shows the stores.

- **Stores.** One probe per dependency, each bounded by a 2 s timeout that also aborts its request: PostgreSQL
  (`SELECT 1`), Redis (`PING`), MinIO (`StorageService.ping`, a HeadBucket), ArcadeDB (`GraphService.ping`, so
  the one graph injection point stays the only caller of `ArcadeClient`), OpenSearch when
  `FULLTEXT_PROVIDER=opensearch` (`/_cluster/health`) and SearXNG when `WEB_SEARCH_URL` is set (`/healthz`). An
  unconfigured one is `off`, not probed. An error's URL credentials are stripped (`scrubCredentials`).
- **Queues.** `MONITORED_QUEUES` names every BullMQ queue; `admin-health.spec.ts` fails when a
  `BullModule.registerQueue({ name })` is missing from it. Counts come from the `Queue` the API already holds as a
  producer (looked up through `ModuleRef`), so a read opens no connection. A queue the API does not register gets
  its own, kept for the process. The shared `SharedRedis` client cannot be handed to BullMQ: the app runs ioredis 6,
  BullMQ ioredis 5. `waiting` folds in BullMQ's `paused` and `prioritized` lists, which an operator reads as waiting.
- **Processes and ticks.** `OpsBeaconModule.forProcess(kind)` (`observability/ops-beacon.ts`) is imported by the
  four long-running entrypoint modules (`AppModule`, `WorkerModule`, `LearnerModule`, `GitModule`), never by
  `BootstrapModule`, which also boots the OpenAPI generator and the MCP stdio process. It writes a heartbeat every
  15 s into the hash `ops:processes`, and installs the one process-wide tick recorder (`reportTicksTo` in
  `common/ticker.ts`). `Ticker.exclusive` reports every finished pass (name = the owner's `Logger` context, its
  interval from `every`, ok, duration) into `ops:ticks`; a busy pass reports nothing. Hashes rather than a key per
  entry, so a read is two `HGETALL`s instead of a keyspace `SCAN`. Fields have no TTL, so `readBeacons` prunes
  on read: a process silent for 5 min, a tick silent for a day. An instance is live within 60 s. A tick is late
  after three intervals plus a minute. The API and the worker are always expected; the learner and the git remote
  only while `LEARNER_ENABLED` / `GIT_REMOTE_ENABLED` are on.

`GET /healthz` (`AppController`, `@Public()`, excluded from the OpenAPI document) answers `{ "status": "ok" }`
and touches no store: it is liveness, so a down dependency never restarts the pod, and it tells a stranger
nothing. Not `/health`: that path belongs to the memory wire ([80](80-memory-banks.md)), which also pins
`/health/live` and `/health/ready` as 404s. Pointing the k3s probes at `/healthz` is a homelab change ([#1274](https://github.com/hrustalq/knowledge/issues/1274)).

The page polls every 10 s while the tab is visible. Status is a 6px dot plus a word in the panel ramp (tip up,
caution down or failed, warning late), never emerald/amber/red, which the indexing dot owns. The ramp moved
from `apps/web`'s `editor.css` into `@knowledge/ui`'s `tokens.css` / `theme.css` for this, so both apps (and
the export renderer, which inlines `tokens.css`) read one declaration. Problems counted in the summary are down
stores, expected processes with nothing live, and failed or late ticks, which sort first. A queue's failed
count is shown in caution ink but not counted, because BullMQ keeps failed jobs and it would never clear.


## Users

The console's Users section replaces the Accounts tab that sat on the member app's `/settings/access`: who has an
account is the platform's question, not a workspace's. `/settings/access` keeps members, roles, groups and
requests, and shows a platform admin an **Accounts** link into the console (a plain link: another app, a full
load). `/settings/users` redirects to `/settings/access`.

- **The roster, `/users`.** `GET /v1/users` (`UsersController`, `@PlatformAdmin()` on the class), one response
  for every account. Each `UserSummary` gains `lastSignInAt`, the newest `sessions.created_at` (one `groupBy` per
  list, derived and never stored; a revoked or expired session still counts as a sign-in), and each membership
  gains `workspaceName`. A deleted workspace's memberships are left out. Filters (status, role, workspace, name
  or email) match client-side, and the workspace filter's options come from the memberships, so the page makes
  one call.
- **One account, `/users/:id`.** Read from the same roster query, so there is no per-user route. Actions are what
  `v1/users` already did: rename, set password (a dialog, not `window.prompt`), make or revoke platform admin,
  disable or enable, and the sessions with **Sign out everywhere**. Making an admin and disabling ask first. On
  your own page the admin and disable buttons are off, because the API refuses both. Memberships are read-only
  here: a role is changed from that workspace's Access page by whoever manages it.
- **Audit.** Every account write records one row per kind of change, `workspaceId` null and `target` the user:
  `user.created` (`invited`, `isAdmin`), `user.renamed` (`from`, `to`), `user.admin_granted`,
  `user.admin_revoked`, `user.disabled`, `user.enabled` and `user.password_set`. `accountChanges`
  (`users.service.ts`) writes a row only for a field whose value changed, and never the password. Session revokes
  stay `auth.session_revoked`.

The session rows (`SessionList`, `describeUserAgent`) moved from `apps/web` into `@knowledge/ui/session-list`, so
the profile page and the console draw a session the same way. The kit keeps Intl out (its lint), so the list
takes a `when` formatter. The Intl formatters both apps need (`formatRelative`, `formatDateTime`,
`formatDuration`, …) are now `@knowledge/contracts/format`, taking an explicit locale. `apps/web`'s
`shared/utils/format.ts` wraps them with the app's locale, and Monitoring dropped its inline copies.

## Errors

`ops_events` has been written since the observability work (`OpsSinkService`: every `error`/`fatal` log, buffered
and flushed every 2 s, while `OPS_SINK_ENABLED` is on) and nothing read it. The Errors section is its reader.

- **The list, `/errors`.** `GET /v1/admin/errors` (`AdminErrorsController`, `@PlatformAdmin()`) returns groups,
  newest last-seen first, 50 a page with a keyset cursor (`last_seen` to the microsecond + fingerprint, so a
  page boundary never repeats or skips a group). Filters run in SQL: a period (`hours` 1, 24, 168 or 720, a pinned
  scope on the bar), process, workspace, and text that matches the message (contains) or a trace id (exact).
  The workspace options are the period's workspaces with errors, returned beside the groups. A group's count and
  first seen cover the period; the error's own page counts everything still kept.
- **The fingerprint is derived, never stored** (`FINGERPRINT_SQL`, `admin-errors.service.ts`, the one spelling):
  md5 of source, the logger context (`fields.ctx`) and the message plus the logged error's own type and message,
  with uuids, quoted values and numbers folded. The error's own text is in it because a catch-all logs one
  sentence for everything (`ApiExceptionFilter`: "Unhandled exception"), which alone made every 500 one group.
  The list shows that text under the message as `detail`. A better rule regroups history on the next read.
- **One error, `/errors/:id`.** `GET /v1/admin/errors/:id`: trace id (with a copy button), process, source,
  logger, route, code, duration, workspace and user, the stack (`fields.err.stack`), every logged field, and the
  group's 20 newest occurrences. The group read filters on source and context before the regex, which the
  fingerprint starts with.
- **Which process.** `ops_events.process` (nullable, migration `20270207100000_ops_events_process`, with a
  `created_at` index) is stamped by the sink from `stampOpsProcess`, which `OpsBeacon` calls in its constructor,
  so only the four long-running entrypoints write one. Rows from before the column, and from the MCP stdio
  process or a script, show "Not recorded". A row written outside any request or job context has source `cli`.
- **Retention.** `OpsRetentionSweeper`, provided by `WorkerModule` so one process sweeps, deletes rows older than
  `OPS_EVENTS_RETENTION_DAYS` (default 30) once an hour, 5,000 at a time, at most 20 batches a pass. None existed
  before. When `OPS_SINK_ENABLED` is off the response says `recording: false` and the page says that an empty
  list proves nothing.

