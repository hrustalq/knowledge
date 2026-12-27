# 70 — Feature toggles

Issue [#604](https://github.com/hrustalq/knowledge/issues/604). Every workspace
used to get every section. A team that never records meetings still saw Memos,
and one without API specs still saw QA. Agents were offered the tools of
sections nobody used.

A workspace admin can now switch a section off. While it is off, the section
is not there for anyone in the workspace: the app does not draw it, its API
routes answer 404, and its MCP tools refuse and are no longer offered
([78 — MCP toolsets](78-mcp-toolsets.md)).

## Decisions

- **Per workspace, admin-owned.** The toggle is a workspace setting, not an env
  var, because sections are a team's choice. `FeaturesService.unavailable()`
  reports `sources` and `memory` when the server disables `WEB_SOURCES_ENABLED`
  or `MEMORY_ENABLED` respectively. The stored choices survive either change.
- **A purpose may suggest the list.** What a workspace is used for proposes
  which sections are on ([77 — Workspace purpose](77-workspace-purpose.md)).
  It is advice: this list stays the only switch.
- **Absent, not forbidden.** A switched-off route is a 404 with
  `details.feature`, the same as a route that does not exist. A 403 would
  invite an access request for something no role can open.
- **Hidden, never deleted.** Switching a section off touches no data, and
  switching it back on brings everything back as it was.
- **Background work is out of scope.** The arbiter, the harvester and analytics
  recording keep running under their own settings (`analyticsEnabled`, chat
  bindings, agent schedules). A toggle hides a section; it does not stop the
  work behind it.

## The catalogue

`WORKSPACE_FEATURES` in `@knowledge/contracts` (identity) is the closed list
that the form, the guard and the MCP gate all read:

| Feature            | Web                                                       | REST (`@Feature`)                                                                  | MCP (its toolset in `MCP_TOOLSETS`)           |
| ------------------ | --------------------------------------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------- |
| `workflows`        | `/workflows*`, Settings → Workflows, the page rail widget | `WorkflowsController`, `DocumentWorkflowsController`                               | list / start / get run                        |
| `knowledge-health` | `/knowledge-health`                                       | `KnowledgeHealthController`                                                        | —                                             |
| `qa`               | `/qa`, the test menu and suite on an API operation        | `v1/api-specs/:id/test-*`, `v1/workspaces/:id/test-environments*`, `v1/test-fixtures`, `v1/qa` | the test-suite, fixture and run tools, `qa_overview` |
| `analytics`        | `/analytics`, the page Insights widget, project analytics | the dashboard routes, `documents/:id/insights`, `projects/:id/analytics` (not the view beacon) | `get_page_insights`, `list_search_gaps`       |
| `captures`         | `/captures`, the capture session on a captured MR         | `CapturesController`                                                               | `CAPTURE_TOOLS` + `list_captures`             |
| `memos`            | `/memos*`                                                 | `MemosController`                                                                  | `list_memos`, `get_memo`                      |
| `conflicts`        | `/conflicts`, the page Contradictions widget              | `ConflictsController`                                                              | `list_conflicts`, `resolve_conflict`          |
| `assistant`        | `/assistant`, the editor's chat panel (⌘J)                | `v1/assistant/threads*`                                                            | —                                             |
| `git`              | The Clone dialog on a project                             | the clone-key route in `ProjectsController`; the git remote itself (`GitAccessService`) | —                                             |
| `sources`          | "Link a source" in the new-page menu, the page Source panel | `WebSourcesController`; also under the `WEB_SOURCES_ENABLED` ceiling             | —                                             |
| `memory`           | `/settings/memory/:id`                                     | `MemoryApiController`, `MemoryWebController`                                          | the memory bank tools                          |

Review, lint, suggest, ask and related (`POST /v1/assistant/{review,lint,…}`)
are not part of `assistant`. They are helpers inside other surfaces, and the
search sheet's Ask goes through them.

## Onboarding capabilities (#2027)

[`CAPABILITY_CATALOGUE`](../../packages/contracts/src/capabilities/index.ts)
in `@knowledge/contracts/capabilities` describes individual tools. Use its
stable keys for personal choices. For example, `capabilitiesInFamily` returns
`repository-import` under both software engineering and integrations. The
`git` switch governs `git-remote` alone. The `qa` switch covers `api-testing`
and `test-fixtures` while `api-reference` remains separate.

Each entry names relevant goals, the context and resources its setup needs,
required capabilities (`dependencies`), optional neighbours (`related`) and
a learning link. For example, generating a test suite needs an HTTP operation from
API reference and a working Tester model. A fixture is optional. The QA
library checks a saved fixture against current specifications. Setup keys
describe the steps in order.
The evidence key names the outcome to verify, such as a client tool call
succeeding. Issuing a key cannot prove that outcome. A blueprint can complete
project setup without proving that a person wrote a page.

Assisted research uses an interactive assistant thread. The requirements
for a background run depend on the selected agent. Curator can identify
orphaned pages even without a model. A template can belong to a whole
workspace or to a specific project.

This inventory collects no events and makes no access decisions. A null
`feature` means no workspace section switch applies. Personal notes still
depend on the person's settings. Recording uploads require transcription,
project access and the workspace's `memos` switch. Cloning requires the Git
service even when the workspace has enabled `git`. Sharing links and publishing
sites each require their own publishing policy.

## Capability availability (#2028)

Use a verified session when account policy requires verification. Both reads
are private to the signed-in person and return `Cache-Control: no-store`.
API keys receive 403. A platform administrator sees their own choices only.

| GET path | Context |
| --- | --- |
| `/v1/me/personalization/capabilities` | Before selecting a workspace. Personal tools keep their own rules. Creation is offered only when the platform permits it. |
| `/v1/me/personalization/workspaces/:id/capabilities?projectId=…` | Requires fresh viewer access. Omit the query to check the workspace alone. A hidden or foreign project returns 404. |

The response contains `workspaceId`, `projectId` (null when absent) and
`capabilities` in catalogue order. Match each `capabilityId` to the catalogue
for the learning link and ordered setup steps. Each row describes the
**setup** in this context. For example, a viewer can read workflows even
though starting a run requires edit access to the root page.

| Status | How to interpret the actions |
| --- | --- |
| `enabled` | `setup` can begin. A hidden entry also offers `restore`. |
| `denied` | A permission is missing. An editor without an editable project root or parent page may request project edit access unless a request is already pending. |
| `unavailable` | The deployment or workspace has switched the capability off. A personal choice cannot turn it on. |
| `missing-prerequisite` | Check `reason` for the first missing requirement. For example, an editor without a project can create one before importing a file. |

Every row includes `learn`. When `reason` is `dependency`, look up the row
named by `blockedBy`. Testing an existing API requires both QA grants, a
visible HTTP operation at the current default-branch head and a usable
Tester. The person can test an existing reference without permission to
author one. Page checks use the caller's visibility and, where needed,
edit level. A workflow needs an editable page in a project where the
definition applies. The preview considers enabled definitions before resolving name clashes, as
the workflow picker does. Git requires history access and permission to use
API keys, even when the current browser session meets SSO requirements.
The preview returns no resource names or content.

`CapabilitiesService` resolves the switches, grants and prerequisites before
applying the owner's [private interests](../architecture/06-auth-acl.md#private-personalization-2029).
A workspace choice overrides the account choice for that tool only.
`later` and `not-relevant` set `hidden`. To restore a link, update the interest
in that scope with the existing versioned personalization PUT. Removing
a local override restores the account choice. The preview writes nothing,
calls no model and shares no answers. Neither `hidden` nor a setup decision
participates in REST, MCP or route guards. Execution still checks the
specific target, current access, budgets and any operation-specific limits.

## Workspace onboarding drafts (#2054)

Sign in with an explicit administrator membership and open **Workspace
settings → Onboarding**. The draft belongs to this workspace. The combined
preview shows your unsaved additions alongside the inherited tool questions
from the current published workspace questionnaire. It uses the same feature
switches as a new attempt. Personal interests such as connected clients and
personal notes can appear here even though they cannot be shared tasks.
Switch the preview language to check English and Russian. Edits to the
[platform draft](83-admin-console.md#onboarding-questionnaire-drafts-2052)
stay in the console. Neither editor changes new or resumed attempts.

- Write a welcome of up to 1,000 characters per language. Clear both
  translations to remove it.
- Add up to ten resources, ten tasks and ten optional text questions.
  Each label or prompt needs at least one translation, up to 200 characters
  per language. The editor flags missing translations for later work.
- Use an absolute HTTPS resource address of up to 1,024 characters without
  a username or password. The preview displays the address as plain text.
- Choose a workspace or project tool for each task. The server checks
  availability on every read and save. A platform administrator’s exemption
  from an API key restriction cannot make Git available as a shared task.
  A tool may still require a project or another prerequisite. If a tool
  becomes unavailable, choose another or remove the task. Saving never
  grants access or runs a task.
- Local prompts describe private, optional answers. The editor has no
  answer inputs, sharing controls, profile mappings or scripts. Administrators
  cannot read members’ answers here.

**Save draft** writes only local additions. If another administrator saved
first, compare both copies in either language. **Use saved draft** drops your
unsaved edits. **Keep my edits** keeps your copy for editing. The next
explicit save replaces the complete stored draft if the revision still matches.

### API and rollback

Session-only `GET /v1/workspaces/:id/onboarding` returns the current revision,
local content, eligible tool IDs and inherited copy. A workspace with no row
starts empty with a null revision. Send only `revision` and `content` to
`PUT` at the same path. Both routes require local admin membership, even
for platform administrators. The settings links and route check
`workspace:local-admin` in `GET /v1/me/permissions`. The write holds that
membership and session through commit. A concurrent first save or stale
replacement returns 409.
The server rejects extra fields, including policy, audience and workspace
overrides. Preview and save never read personal profiles or attempts.

Run `make db-migrate-deploy` for `20271227160000_workspace_onboarding`
before upgrading the API. Workspace teardown removes its row from
`workspace_onboarding_drafts`. Keep the table on rollback. Older releases
ignore it.

## Storage

`workspace_settings.disabled_features text[] NOT NULL DEFAULT '{}'`
(migration `20261220100000_workspace_feature_toggles`). Empty, or no row at all,
means every section is on. A value a later release drops from the catalogue
reads as nothing (`isWorkspaceFeature` filters it).

`FeaturesService` (`auth/features.service.ts`, in `AuthCoreModule` so every
process has it) reads the column through a 30 s per-workspace cache, as
`AuthPolicyService` does. A write drops this process's copy and publishes
`access.policy_changed` (`policy: 'features'`), so every other process drops
theirs from the frame; the 30 s TTL is the backstop when a frame is missed.

## Surfaces

| Surface                                | What it does                                                                                    |
| -------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `GET /v1/workspaces/:id/features`      | `@Access('viewer','workspace',{guests:true})`: `{ workspaceId, disabled, unavailable, uses, purposeAsked }`. The app reads it for every member |
| `PUT /v1/workspaces/:id/features`      | `@Access('admin','workspace')`: replaces the whole list; an unknown value is a 400              |
| Settings → **Features**                | Admin-only: the purpose block ([77](77-workspace-purpose.md)), then one checkbox per section and Save (`FeaturesSettingsPage.vue`) |

## Enforcement

**REST.** `@Feature('<key>')` sits on a controller or a handler beside
`@Access`. `AclGuard` resolves the route's workspace and calls
`FeaturesService.require` **after** the membership check, so the 404 tells only
a member that a section is off. Under `AUTH_MODE=none` the guard resolves the
workspace for a marked route even though it skips every other check, so a
toggle behaves the same in dev. A route without `@Access` has no workspace to
read, so `@Feature` does nothing there. Every marked route has one.

**MCP.** `trackTools` takes a gate that runs before every call. `McpService.featureGate`
finds the workspace from `workspaceId`, else `documentId`, else the run id of
`knowledge_get_workflow_run`. It checks membership (viewer, guests allowed) and
then the toggle. `FEATURE_TOOLS` is derived from `MCP_TOOLSETS`
([78](78-mcp-toolsets.md)): a tool belongs to a section by being filed in that
section's toolset, and the spec fails for a registered tool filed in none.

A switched-off section's tools are also not offered: `tools/list`, the skill
and the server instructions leave them out when the section is off in every
workspace the connection reaches. A connection that reaches another workspace
with the section on is still offered them, and a call naming the workspace
where it is off is the 404 above.

**Web.** `stores/features.ts` holds the list. The router guard loads it before
the first route resolves, on the server too, so the nav, the routes and the
first frame agree. A route record carries `meta.feature`, and a match on any
matched record sends the reader to `/`. Lists built in script filter
with `features.isOn(…)`. A single element takes `v-feature="'<key>'"`, which
renders it `hidden` (SSR-safe; Tailwind's preflight makes `[hidden]` win). A
component that fetches gets `v-if` instead: hidden would still mount it, and
its query would 404. Queries a page owns for a section's widget are
`enabled: features.isOn(…)`.

## Not built

- **Merge requests are not a section.** Switching them off would leave agent
  findings, captures and connector proposals with nowhere to land: those are
  merge requests in every workspace. What a workspace can choose is whether a
  person's own edit goes through one, which is the publish mode
  ([79](79-publish-mode.md)), a policy read at the point of the write, not a
  toggle that hides routes.

- No per-project toggles. A project overrides policy ([76](76-project-settings.md)), not navigation; the workspace is the
  boundary.
- No live push of a change to other open tabs: they pick it up on their next
  load. The API refuses at once either way.
