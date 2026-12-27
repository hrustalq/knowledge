# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
with two additions this project needs — **Breaking** and **Operations** — and this
project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html) as
narrowed in [docs/versioning.md](docs/versioning.md).

`[Unreleased]` is work merged to `dev` that is **built, tested and not serving
traffic**. A release promotes it to `main`; production moves only when a `vX.Y.Z`
tag is pushed. Entries are written
in the pull request that introduces them — see
[docs/templates/changelog-entry.md](docs/templates/changelog-entry.md).

## [Unreleased]

### Breaking

- `config` Registration and workspace creation now use Registration & Access
  in the console. The API ignores `AUTH_SIGNUP_ENABLED`. (#2064)
  **Migration:** Before replacing an environment-controlled API,
  [export its effective settings and import them once](docs/architecture/06-auth-acl.md#access-policy-migration-and-rollback-2015)
  after database migration. An uninitialized upgrade will refuse startup.

### Added

- Platform admins can edit and save presets, capability groups, priorities
  and methodology suggestions with the onboarding questionnaire. Preview
  how personal choices, permissions and prerequisites affect recommendations
  without changing member journeys. (#2053)

- Optional AI can suggest a goal or a workspace tool in the setup
  questionnaire. Review the provider, model and data before sending.
  **Add to my draft** rechecks access and saves just that answer.
  Workspace requests use the workspace’s own AI policy and budget.
  You can finish manually if help is unavailable. (#2058)

- Platform admins can require approval independently for registration and
  workspace creation. Registration & Access previews automatic enrollment
  as Viewer, Editor or workspace Admin and lets admins turn it off.
  Applicants and reviewers can see current memberships after approval. (#2026)

- Platform admins can edit and preview bilingual questionnaires under
  **Onboarding**. Save incomplete translations, conditions, mappings and
  answer audiences, then resume in either language. Drafts leave new and
  ongoing journeys unchanged. (#2052)
- Workspace admins can draft a bilingual welcome, resources, tasks and
  optional private questions under **Workspace settings → Onboarding**.
  Compare local additions with the published questionnaire and review
  competing edits before saving. Live journeys stay unchanged. (#2054)
- Platform administrators can configure a separate provider, model and
  spending and rate limits in Onboarding → AI. Assistance starts off.
  The personal questionnaire can suggest a goal after a one-time review
  of exactly what will be sent. Declining leaves the form usable. (#2057)
- Applicants can track requests, read reasons and withdraw from their
  personal landing page. Platform and workspace administrators have
  separate review queues. In-app and email updates omit private answers.
  (#2025)

- The API accepts registration and workspace creation applications under
  approval-required policy. Applicants can check status and withdraw.
  Platform admins must give a reason for each decision. Registration
  approval unlocks the existing session. After withdrawal, rejection or
  expiry, the mailbox owner can reapply with a fresh reset link or accept
  a verified invitation without another approval. Earlier decisions stay
  in the history. Workspace approval creates one workspace and makes the
  applicant its founding admin. (#2021)
- Approving an eligible registration now grants the default workspace and
  role configured at decision time. Existing and managed roles take
  precedence. Signing in again never restores a removed grant. (#2024)
- Platform administrators can review Registration & Access on first setup,
  then save registration, email verification and workspace creation separately.
  The console previews inherited membership grants and flags workspace Admin
  access. Conflicting saves require a reload. (#2018)
- Workspace admins can opt into discovery by verified accounts or limit it
  to verified workspace domains. People can search from setup or their
  profile, request membership or a higher role, and check the decision.
  Only a local workspace admin can approve the requested role. (#2022)
- Workspace admins can invite someone by email as Viewer, Editor or Admin
  and choose a project or page to open after acceptance. The recipient can
  switch accounts, complete SSO and review the fixed grant before joining.
  Invitation signup skips default membership. (#2023)
- Onboarding integrations can identify tools across twelve families through
  `@knowledge/contracts/capabilities`. API testing and test fixtures have
  separate IDs and setup steps even though they share the QA switch.
- Signed-in users can check which tools they can set up and what they need
  next through `/v1/me/personalization/capabilities` and its workspace
  counterpart. A private choice to hide a tool leaves access unchanged. (#2028)
- Signed-in users can save private experience, goals and tool preferences
  through `/v1/me/personalization` before joining a workspace. They can also
  set their own interests per workspace. Member profiles and admin lists
  keep these answers private. (#2029)
- Signed-in users can inspect or erase individual personalization answers
  and grant or withdraw consent across devices. Workspace and platform reuse
  require an explicit choice. Provider disclosure has a separate opt-in.
  Replacing a profile or its workspace overrides, including a reset with
  `{}`, clears sharing for that scope. Send the scope’s latest `ETag` in
  `If-Match` on replacement. If missing (428) or stale (412), reload and
  review edits before retrying to avoid restoring erased answers. (#2030)
- Onboarding integrations can validate versioned English and Russian
  questionnaires and map active answers to private profile keys with
  `@knowledge/contracts/onboarding`. Audience labels grant no sharing
  permissions. (#2031)
- Signed-in users can save and resume private questionnaire attempts across
  devices through the API. Attempts retain the original questions and
  hidden edits, recheck access and reject stale saves. Erasing a profile
  answer clears its draft copies in that scope. (#2032)
- Web integrations can embed an English or Russian questionnaire with
  Quick and Guided paths, keyboard navigation and editable review. People
  can retry a save, compare competing edits or leave through Explore
  without applying changes. (#2033)
- Open **Personal setup questionnaire** in profile settings or on the
  workspace setup screen. Quick covers goals and tool preferences. Guided
  adds questions based on your answers. Save a private draft for review or
  choose Explore to return without changing settings or creating resources.
  Existing drafts keep their original questions. (#2034)
- Signed-in users can read ranked setup suggestions and reasons at
  `/v1/me/personalization/recommendations` and its workspace counterpart.
  The API explains blocked requests and keeps deferred or rejected tools
  out of suggestions, even when a methodology recommends them. (#2035)
- In New project, choose **Help me choose a methodology** to compare
  Discovery, Construction and team blueprints before creating shared pages.
  Freeform opens the editor, Import opens the file importer, Blank creates
  an empty project on confirmation and Skip creates nothing. (#2036)
- Quick and Guided setup now preview personal changes, shared resources,
  project contents and external connections together. Edit or reject
  suggestions and check each audience separately. Closing keeps the private
  answers and discards the preview without applying changes. (#2037)
- Apply confirmed setup changes from the review. Reopen permitted results
  after an interruption and retry or skip unfinished actions. Connections
  still require separate authorization. (#2038)
- After you accept an invitation or follow a link to Profile or personal
  Notes, you can continue straight to your destination, resume private
  setup on another device or choose **Don’t ask again** without losing
  your draft. **Explore on my own** skips only the current attempt. (#2039)

### Changed

- Login and signup now check whether registration is open for your address.
  Without a workspace, you can open your profile and enabled personal notes,
  find out how to join, check access again or sign out. (#2019)
- Workspace sign-in buttons require a valid invitation or an active member
  session. Platform-wide buttons and sign-in by email domain remain available
  to everyone. (#2022)
- The API enforces stored registration, email verification and workspace
  creation policies independently. Login options report signup availability.
  When verification is required, eligible direct signups receive the selected
  default membership only after proving their email. (#2017)

### Fixed

- OIDC back-channel logout now ends the session kept after invitation
  acceptance even when the provider sends only a subject. It also cancels
  matching sign-ins waiting for userinfo or code exchange. A provider
  rename or JIT change during verification no longer loses the logout. (#2021)

### Operations

- Apply `20271227170000_admin_questionnaire_rules` before upgrading the API.
  Existing drafts inherit the built-in rules. Keep the nullable column
  on rollback so older editors preserve saved rules. (#2053)

- Apply `20271227140000_confirmed_actions` before upgrading. Keep the
  nullable column on rollback and follow the [recovery steps](docs/architecture/06-auth-acl.md#confirmed-actions-2038)
  for pending attempts. (#2038)
- Apply `20271227170000_personal_setup_offer` before the API upgrade.
  Keep the [private preference table](docs/architecture/06-auth-acl.md#personal-setup-offer-2039)
  on rollback. Earlier versions ignore it. (#2039)

- Apply `20271227120000_admin_questionnaire_draft` before upgrading the API.
  Keep the [draft table](docs/features/83-admin-console.md#onboarding-questionnaire-drafts-2052)
  on rollback. Older versions ignore it. (#2052)
- Apply `20271227160000_workspace_onboarding` before upgrading the API.
  Leave the draft table in place on rollback. Earlier releases ignore it.
  (#2054)
- Apply `20271227110000_onboarding_ai` before upgrading. Configure a dedicated
  key and a conservative per-call reservation before enabling assistance.
  Disable it before rollback and retain the additive tables. See the
  [operator steps](docs/features/83-admin-console.md#onboarding--ai-2057). (#2057)
- Apply `20271227130000_request_notifications` and upgrade mail workers
  before the API. For rollback, stop the producer and drain new jobs
  before downgrading workers. Keep the additive table and trigger.
  See [request mail](docs/features/41-mail.md#access-request-updates-2025). (#2025)

- Apply `20271226110000_admin_setup_links` before deploying the API and
  console. A trusted operator can [set up or recover the first administrator](docs/architecture/06-auth-acl.md#first-administrator-and-recovery-2016)
  without SMTP using a single-use link valid for 15 minutes. Changes that
  remove the last working administrator login are refused. For rollback,
  stop issuing links, let outstanding links expire, keep the additive table
  and confirm password access with the old image. (#2016)

- Apply `20271226140000_workspace_invitations` and upgrade mail workers before
  enabling invitation creation. On rollback keep the table, drain new mail jobs
  and pause workspace deletion. See [invitation rollout](docs/architecture/06-auth-acl.md#workspace-invitations-2023).
- Apply `20271226100000_platform_access_policy` over a direct PostgreSQL
  connection. Resolve ambiguous installation history before startup.
  Skip import for fresh installations and positive revisions. Drain older
  APIs before console edits. Keep the saved revision and
  [check rollback settings](docs/architecture/06-auth-acl.md#rollback-without-broadening-access)
  before restoring traffic. (#2015, #2064)
- Migration `20271226110000_private_personalization` adds two empty tables.
  [Pause workspace deletion before rollback](docs/architecture/06-auth-acl.md#personalization-rollback)
  to avoid leaving private overrides behind. (#2029)
- Apply `20271226120000_answer_consent` before upgrading the API. Keep its
  triggers on rollback so older writers invalidate consent. Older APIs can
  still restore erased answers from stale drafts. Keep personalization PUTs
  off those instances. [Pause workspace deletion during mixed deployments and rollback](docs/architecture/06-auth-acl.md#answer-consent-migration-and-rollback).
  (#2030)
- Migration `20271226130000_pending_signup_enrollment` adds two nullable
  verification fields and a trigger to cancel pending grants. Leave them in
  place on rollback. Older APIs cannot complete deferred grants. Review
  affected accounts before assigning access manually. (#2017)
- Migration `20271226140000_onboarding_requests` adds two empty tables for
  applications and their decision history. Approval controls remain staged.
  Leave both tables in place on rollback. If they contain requests,
  [pause workspace deletion on older APIs](docs/architecture/06-auth-acl.md#onboarding-request-migration-and-rollback).
  (#2020)
- Before accepting registration applications, drain older versions on every
  authentication path. [Keep them out of service while unapproved accounts exist](docs/architecture/06-auth-acl.md#onboarding-request-migration-and-rollback).
  Older versions would admit these accounts, including those with rejected,
  expired or withdrawn applications. (#2021)
- Apply `20271226150000_oidc_logout_subject` before the API upgrade. Leave
  its nullable columns and indexes in place on rollback. [Drain older OIDC
  handlers and account for unlinked sessions](docs/architecture/06-auth-acl.md#oidc-logout-migration-and-rollback).
  (#2021)
- Apply `20271226150000_workspace_discovery` before upgrading the API.
  Existing and new workspaces default to private. Leave the column in place
  on rollback. Older APIs ignore it. (#2022)
- Apply `20271227100000_questionnaire_attempts` before the API upgrade.
  [Keep erasure and workspace teardown on upgraded instances](docs/architecture/06-auth-acl.md#questionnaire-migration-and-rollback)
  during mixed deployments and rollback. (#2032)

## [0.85.0] — 2026-12-26

### Added

- Find projects by name or paste a member URL in the Knowledge CLI and MCP.
  Page search resolves the workspace and project before searching. Ambiguous
  names require a more specific path.
- Review configured MCP servers across local projects from `knowledge init`.
  Check releases, update managed Knowledge entries, adopt older setups and
  restore a previous run.

### Operations

- Upgrade the CLI on PATH before migrating installations with memory hooks.
  The first managed update or adoption writes config v2. Older CLIs need the
  [pre-migration files restored](mcp-configuration.md#migrate-or-restore-an-older-setup)
  before they can read the configuration again.

## [0.84.1] — 2026-12-26

### Fixed

- Opening a project in Settings moves only the detail pane. Back and Forward
  keep their direction on repeat visits, and switching chats keeps the frame
  still. The selected settings section stays visible on narrow screens. (#2185)

## [0.84.0] — 2026-12-25

### Breaking

- The default assistant tool call limit rises from 64 to 256 per turn, which
  can increase usage. Explicit settings still apply. `config` (#2181)
  **Migration:** Set `ASSISTANT_MAX_TOOL_CALLS=64` to keep the previous limit.
- With workspace AI and a real embedding provider enabled, eligible private
  chat excerpts go to that provider by default, even when automatic lookup
  is off. `config` (#2156, #2158)
  **Migration:** Set `ASSISTANT_HISTORY_EMBEDDINGS_ENABLED=false` on workers
  and readers before rollout to keep excerpts out of the embedding provider.

### Added

- Turn on automatic lookup in private assistant chats to see a dated link
  when a past message helps answer a question. Your setting syncs across
  devices for each workspace and starts off. (#2158)
- Session search can find earlier conversations by meaning. Exact message
  matches come first, with newer discussions first among close matches. (#2156)
- Ask a private assistant or named agent to find and cite earlier discussions.
  Once it reads private results, the destination chat and its forks stay
  private and cannot be shared. (#2153, #2155)
- Open a cited assistant message in context, including in archived chats.
  Jump to the latest exchange without restoring the chat. (#2154)
- Explicitly authorize an MCP connection to read excerpts of your private
  assistant history. Existing connections gain no access. (#2157)
- Chat owners can exclude individual chats from future agent searches
  and include them again. Archiving keeps the setting, and forks inherit it.
  You can still find excluded chats in your own search. (#2152)

### Changed

- Member links include workspace, project and page names. Each tab follows its
  own URL. Renaming a workspace, project or page preserves its link. Older
  page links with a UUID still open the page. (#2181)
- Workspace chats open without a pinned project. Choose project skills in the
  composer for the current conversation. Reloading clears that choice. (#2181)
- Model registration saves provider limits for use when discovery is unavailable.
  Long assistant investigations can continue past 64 calls. Repeated identical
  reads end research, and a closing question can still use a form when the
  provider permits one. (#2181)

### Fixed

- When the assistant runs out of tools, it now receives instructions to ask
  in plain text. Previously it was told to offer a form it could no longer create. (#2181)

### Operations

- Apply `20271225140000_member_url_slugs` before updating the API and web app.
  The migration backfills all three tables and creates unique indexes. Allow
  time for the table locks on large installations. Insert triggers keep the
  previous API and worker compatible on rollback.
- Apply `20271225130000_ai_model_provider_limits` before updating the API and
  worker. Older versions ignore the nullable column on rollback. Existing
  models continue to use live discovery.
- The new `ASSISTANT_TURN_TIME_MS` and
  `ASSISTANT_TURN_TOKENS` defaults stop further tool rounds after 10 minutes
  or 10 million cumulative tokens. The final answer can exceed these thresholds.
- Apply `20271225120000_assistant_recall_preferences` before the API.
  An empty table keeps automatic lookup off. The previous API ignores
  this table on rollback. (#2158)
- Disabling history embeddings also disables semantic history search.
  Keyword search stays available and the worker removes old vectors over
  subsequent passes. The separate ArcadeDB type is additive. (#2156, #2158)
- Apply `20271225110000_assistant_agent_search_exclusion` before rolling out
  the API. The new boolean defaults to false, so existing chats remain
  included. The previous API ignores the column on rollback. (#2152)
- To use an authorized named key over stdio, set `MCP_STDIO_API_KEY` only
  in the stdio process environment with `AUTH_MODE=api-key`. It defaults
  to empty. No change is required for HTTP. (#2157)

## [0.83.0] — 2026-12-25

### Added

- Flag an assistant reply to describe what went wrong. Workspace admins can
  filter **Feedback** by **Reply report** to see the explanation, question,
  reply excerpt and both the message and thread IDs. **Copy Markdown** now
  appears as an icon beside the other reply actions.
- Open **Artifacts** beside **Sources** to find merge requests the assistant
  opened in a chat. Each link shows the title, number and current status.
  On smaller screens, open **Sources and artifacts** from the chat header.

### Fixed

- Assistant replies keep the explanation when a model echoes a skipped-tool
  label. Earlier merge requests no longer appear as bracketed history notes.

## [0.82.0] — 2026-12-24

### Added

- Assistant chats and agent mentions can use your recent requests in the
  same conversation to choose one relevant skill. Send a unique trigger
  alone or followed by a colon to apply it directly. Mentions can use
  workspace instructions only. (#2161)
- Agents mentioned on documents and merge requests can use permitted
  read tools to check supporting pages within the discussion’s audience.
  The requester gets an inbox notification when the reply is ready.
  Document notifications open the relevant thread. (#2162)
- Choose **Discuss a fix in chat** on an agent’s reply to a document
  passage to open a private draft with the original wording and feedback.
  Review suggested replacements before sending. Opening the draft sends
  nothing and leaves the page untouched. (#2162)

### Changed

- The default glossarist reads English and Russian definition tables and
  entity definitions directly. Custom instructions and pages without
  recognized definitions still use the model. You review each proposed
  term before adding it. (#2159)
- Skill matching skips conflicting triggers, quoted examples, code, links
  and common English and Russian negations. Leave instruction triggers
  empty for manual use or pin the skill to an agent. (#2161)

### Fixed

- A busy page could fill all 20 glossary suggestions and hide other sources.
  Workspace scans now prioritize glossary and entity pages, share slots
  across sources and resume unfinished tables on the next run. Selecting a
  page explicitly starts from the beginning. (#2159)
- Private chats keep your reasoning effort through pauses, agent handoffs
  and refreshed replies. If a reply needs the model default, the composer
  warns you and keeps your choice for the next turn. Hover over a level in
  the picker for time and cost guidance. Changing the model yourself still
  clears the selection. (#2160)
- Agent replies could show raw tool calls in document and merge request
  discussions. New and older replies now show the readable answer or
  invite you to retry. Human comments stay unchanged. (#2162)
- Pending document replies refresh automatically if a live update is
  missed. A fast reply can reach your inbox even before your subscription
  is recorded, subject to access and mute settings. (#2162)

### Operations

- Checking intent can add one billed model call per turn, with a three-second
  timeout and no retry. Direct commands skip that call. If the check fails,
  the turn continues without the automatic choice. (#2161)

## [0.81.0] — 2026-12-24

### Added

- Review merge requests in unified or split view with syntax highlighting,
  highlighted word changes and arrows to reveal surrounding lines. (#2147)

## [0.80.0] — 2026-12-24

### Breaking

- CLI memory commands require a workspace-pinned REST key and verify access
  to the selected project before sending content. Imports are owner-only. (#2006)
  **Migration:** Run `knowledge init --knowledge workspace` for an unpinned
  profile. Remove `--bank` from import commands.

### Added

- Use `knowledge bind set` to verify and save a directory target without
  changing the active profile. Preview replacements with `--dry-run` and
  remove stale roots offline with `knowledge bind remove`. (#2009)
- Inspect directory targets offline with `knowledge bind show [path]` and
  `knowledge bind list`. Both support `--json`. `doctor` checks project access
  and installed files for the selected profile. `version` uses the same server. (#2005)

### Changed

- CLI setup and skill locks verify the directory target before installing.
  Bound installs update the file ledger without changing the active profile
  or defaults in other directories. Profile edits and uninstall still use
  the active or explicitly selected profile. (#2008)
- Automatic memory hooks follow the event directory and verify access before
  each recall or private save. An invalid directory or revoked project skips
  the event without interrupting the session. (#2007)
- Memory commands follow directory bindings. Retain stays private by default.
  Bank names and row IDs are checked against the selected workspace and project. (#2006)
- The CLI preserves private directory bindings across config edits and keeps
  the config file after the last uninstall when bindings remain. (#2001)

### Fixed

- The skill library can preview GitHub repositories with more than 20 skill
  folders. Paste a repository URL after choosing a purpose to load the folder
  list automatically. Search by path and select a package to verify it. (#2142)

### Operations

- Check automation that runs CLI memory commands with `knowledge doctor`
  from its working directory. Use a pinned REST key with read access for
  recall, capture access for saves and imports, or write access for bank
  administration. (#2006)

## [0.79.0] — 2026-12-24

### Changed

- Find the skill library under **Settings → AI → Skills → Skill library**.
  Existing `/skills` links open that tab.
- The assistant toolbar now groups skills, purpose and handoff recipient under
  **Apply skills**. Skill library entries open in a fullscreen dialog with a
  folder tree and a read-only source viewer.

### Fixed

- The assistant keeps the caret beside streaming text and shows progress
  when a reply pauses to think or run a tool.
- Sending a message keeps the current chat's purpose and handoff recipient
  for follow-up messages. Explicit skill picks still apply to one message.

## [0.78.0] — 2026-12-24

### Breaking

- Skill installation confirmation now checks the activation timestamp. Manual
  replacements must identify the installation they update. (#1917)
  **Migration:** Send `expectedActivatedAt` from the library alongside
  `expectedActiveVersionId`. Send both as null for a first install. Pass
  `updateInstallationId` when finalizing changed files for a live installation.

### Added

- Choose a purpose beside the skills in Assistant Chat. For an implementation
  handoff, choose Backend, Frontend or UI, review the reply and copy its
  Markdown. The next message starts in ordinary chat. (#1942)

- Request a backend, frontend or UI implementation brief in Assistant Chat.
  The reply includes constraints, open questions and verification steps.
  Preparing it cannot edit a page, contact a tracker or run scripts. (#1941)

- The Skill library includes read-only backend, frontend and UI handoff
  templates. Each pairs a review checklist with a worked Markdown brief
  for the same project status filter request. (#1940)

- Review script sources in Skills. Admins can set the workspace limit and
  managers can grant or revoke access for one active script, recipient and
  audience. Private chat replies can show masked results for the current
  session. (#1936)

- Choose active packages by scope, version and purpose in chat. Admins can
  pin the same workspace installation to several agents. (#1935)

- Skill managers can resume reviews, compare files and activate a reviewed
  version in the Skill library. They can also change purposes, roll back,
  disable, re-enable or uninstall a package. (#1934)

- The Skill library can preview packages from GitHub, skills.sh, Skills Hub
  or a manual upload. Choose purposes and send a pinned version for
  workspace review without activating it. (#1933)

- Members can browse active packages in the Skill library, filter them by
  project, scope and purpose, and inspect pinned files as plain text. (#1932)

- External agents using a write key or OAuth grant with the agents toolset
  can request a granted skill script on Knowledge. They must repeat the
  authorized load and reuse the request ID on retry. Local execution remains
  forbidden and the runner remains disconnected. (#1931)

- Assistant turns and manual agent runs accept one explicit request for a
  granted script on a loaded package. When execution is unavailable, package
  reads still work. The runner remains disconnected. (#1930)

- The internal skill script broker checks the loaded role and consent before
  dispatch and again before returning masked output. It limits work across
  runs and prevents a lost reply from causing a second attempt. (#1929)

- Workspace and platform admins can opt a workspace into skill scripts under
  the operator ceiling. Managers can enable a reviewed path and grant it to
  one agent or their own MCP connection for one audience. Disabling a path
  or changing the installation clears consent. No script runs yet. (#1928)

- A standalone runner accepts one authenticated Python 3, Node.js or POSIX
  sh job and checks the package and gVisor sandbox before starting it.
  The runner remains disconnected. (#1927)

- The Agent Skills contract defines which reviewed Python 3, Node.js and
  POSIX sh files qualify for isolated execution. Authorized readers can
  still inspect unsupported files. (#1926)

- MCP clients can browse installed skill metadata, load a matching version
  for a task role and read its files on demand. Personal skills require
  explicit opt-in. Existing learned skill IDs and versions still work. (#1925)

- Assistants and background agents with tools can load relevant skills and
  follow references to files in the selected version. File reads share a
  budget across the turn or run. Scripts remain inert. (#1924)

- The package runtime can read individual references, templates and assets
  from a loaded skill. Each read checks the current role, access and activation.
  The runtime limits each read to 256 KiB and each turn to 1 MiB or 32 reads.
  Script files are data only. (#1923)

- Background runs can apply shared skill packages when you supply a matching
  `taskRole`. Only the run note can trigger a package. Workspace readers never
  receive personal or restricted project instructions. (#1922)

- Admins can pin the same workspace or built-in installation on multiple
  agents. Assistant messages accept a per-turn `taskRole` and use the current
  eligible version of each selected package. Personal packages keep the
  conversation private. (#1920, #1921)

- Members can browse active and bundled skills by project or task role,
  preview bundled files and select an exact version by installation ID.
  Refresh the library after a role change, upgrade or rollback. (#1919)

- The API and worker now include a read-only `release-notes` skill for
  documentation, with a checklist and Markdown template shared across
  workspaces. Workspace imports with the same name still require review
  and confirmation. (#1918)

- Skill managers and personal owners can compare files across versions,
  roll back a reviewed version, disable, re-enable or remove an installation,
  and confirm role changes without uploading files again. Upgrades and
  rollbacks preserve the current roles. (#1917)

- Skill managers and personal owners can inspect staged files and confirm a
  reviewed version with explicit task roles. The skill library shows consumers
  only enabled versions that pass the current review policy. (#1916)

- Staging a skill install or update queues a review of that exact version.
  Managers and personal owners can inspect findings and coverage and request
  a retry after a transient failure. Review never enables a skill. (#1915)

- Imported skill packages can now be checked with a workspace reviewer pin or
  review route that supports JSON. Incomplete reviews cannot pass. Usage appears
  under `skill-package-review` for the actor who staged the attempt. (#1914)

- Skill managers can preview GitHub, skills.sh, Skills Hub and manual packages,
  inspect files, scripts and compatibility warnings, then stage the selected
  digest and task roles for review. Staging leaves the live version unchanged.
  (#1912)

- Define the portable Agent Skills package contract — installation targets,
  provenance, file descriptors, review statuses, task roles and error codes —
  with a shared release-notes fixture. (#1901)

### Fixed

- Manual skill imports now enforce the declared upload size, content type and
  expiry. Retrying a failed import preserves shared versions, and cleanup
  removes late uploads even when other staging prefixes fail. (#1908)

- Skills Hub imports check files named in commands and embedded HTML, skip
  generated output files and enforce the same deadline after automatic or
  manual folder selection. (#1911, #1962)

- Agent Skills preflight now follows JavaScript request options across scopes
  and reassignments and detects missing Python inputs in chained assignments,
  parameter defaults, inline blocks and grouped paths. (#1913)

### Operations

- Script previews and access changes require no runner. Keep
  `SKILL_SCRIPTS_ENABLED=false` and `SKILL_RUNNER_REAL` unset. (#1936)

- Package selection and agent pins need no runner. Keep `SKILL_SCRIPTS_ENABLED=false`
  and leave `SKILL_RUNNER_REAL` unset. (#1935)

- Apply `20271223170000_skill_script_invocations` before updating the API.
  It adds an empty table for invocation IDs and budget reservations. Older
  binaries ignore it. Retain the table through rollbacks to preserve claims.
  Keep `SKILL_SCRIPTS_ENABLED=false` and `SKILL_RUNNER_REAL` unset. The API
  ships without a configured runner. Real confinement remains unverified. (#1929)

- Apply `20271223150000_skill_script_consent` before updating the API.
  Existing workspaces start off with no grants. Older code ignores the three
  new tables, so a code rollback needs no database rollback. Keep
  `SKILL_SCRIPTS_ENABLED=false` pending real confinement tests. (#1928)

- Keep script dispatch disabled. The [runner setup notes](docs/architecture/20-skill-script-runner.md)
  describe a separate Linux host, pinned gVisor binaries and runtime images,
  a private broker key and a persistent replay ledger. Real confinement
  testing is outstanding. No API or ingestion worker changes are needed. (#1927)

- Leave `SKILL_SCRIPTS_ENABLED=false` (the default). This operator ceiling
  is independent of connector plugins. Enabling it alone grants no access
  and starts no runner. No deployment changes are required. (#1926)

- Apply the additive assistant package migration before restarting the API
  and worker. Older versions without invocation metadata require a pick or
  pin. Previous images can run with both columns in place, but cannot
  enforce the sharing guard on conversations that used private packages.
  Keep sharing disabled for those conversations during rollback. (#1921)

- Apply the additive skill review migration before restarting the API and
  worker. Existing staged packages enter review only when linked imports
  identify one actor. Ambiguous packages remain unavailable. Each review
  allows three runs in total, with 30-second and two-minute retry delays.
  Previous images can run with these columns in place. (#1915)

- Apply the additive skill import preview migration before restarting the API
  and worker. The worker picks up queued fetches from PostgreSQL after a Redis
  outage. Previous images can run with the new nullable columns in place. (#1912)

- Apply the five additive skill package, manual import and staging migrations
  before the preview and review migrations. Leave the tables, columns and indexes
  in place on rollback. Earlier images ignore them. (#1902, #1908, #1912)

## [0.77.1] — 2026-12-23

### Changed

- Private assistant chats keep their reasoning effort across follow-ups
  and thread switches in the current tab. The effort dial and agent picker
  use black-and-white icons.

### Fixed

- The assistant keeps the selected agent visible when a new chat gets its
  first reply. Accepting a handoff keeps the chosen agent for follow-ups.
- Choosing a page or skill in assistant chat inserts its name at the cursor
  and preserves the surrounding text. Sent messages keep their page links
  and skill labels after reload, including selections made from the toolbar.

## [0.77.0] — 2026-12-23

### Breaking

- Workspace settings now accept only `null` (automatic) or `0` (disable
  work tools) for `maxToolCalls`. Existing positive panel values no longer
  limit runs. Provider, agent and workflow restrictions can still narrow them.
  **Migration:** Omit `maxToolCalls` from `PATCH /v1/ai/settings` or send
  `null` to restore automatic limits. Use `0` to disable work tools.

### Added

- Choose reasoning effort for a private chat reply, save a background agent’s
  default and override it for one manual run on supported models.
- Move and reorder pages in Agent mode and through the MCP authoring toolset.

### Changed

- Chat and background agents share the remaining context across tool results
  and follow the selected model’s published limits. The settings panel no
  longer asks for a call count.

### Fixed

- Reserve DeepSeek’s short chat-title budget for the title itself.
- Align built-in agent tool lists with their capabilities and enforce saved
  restrictions in background tool loops.

### Operations

- `ASSISTANT_MAX_TOOL_CALLS` now sets a server ceiling. The default rises
  from 24 to 64 and can increase spend on long turns. Explicit deployment
  settings stay in effect.
- Apply the additive `20271223100000_agent_effort` migration before upgrading
  the API and worker. Existing agents inherit provider defaults. The nullable
  column can stay in place if the application is rolled back.

## [0.76.0] — 2026-12-22

### Breaking

- `POST /v1/ai/agents/{key}/run` rejects empty page selections and selections
  that include archived, unlisted or restricted pages. (#1860)
  **Migration:** Omit `documentIds` for a workspace run. For a page run, send
  one to twenty IDs from `GET /v1/ai/agents/{key}/targets`.

- Agent run responses omit raw inputs, summaries, model names, exceptions,
  warning text and step arguments, output and sources. Only visible page and
  merge request subjects can be linked. (#1880)
  **Migration:** Regenerate API clients. Read `status`, `warningCount` and the
  timed steps. Request `findings=true` to read findings and use each finding’s
  `runIndex` for actions. Only model and tool outcomes have a non-null `ok`.

### Added

- In **Settings → AI → Configuration**, switch tabs without losing edits
  and save changes across tabs. The default provider can fetch searchable
  models and their prices. Missing rates can be entered manually. (#2085)

- Ask the assistant to rename one or more pages in a merge request, with
  or without body edits. Review the old and proposed names in **Changes**. (#2078)

- In the OpenAPI reader, jump to operation search with the keyboard and
  return with Shift+Tab from a request heading. Back and Forward focus the
  restored request. If a revision drops it, focus moves to the notice. (#1999)

- Open **Operations** in a drawer on smaller screens or when the page rail
  is hidden. The OpenAPI reader keeps your search, tag choices and selected
  request when you resize the window or rotate your phone. (#1998)

- Choose an OpenAPI response status and media type to compare its schema
  with the example from the spec. The reader now says when an example is
  missing or the response has no body. (#1996)

- OpenAPI operations group request parameters by location and show which
  authentication options apply, including when a request needs no credentials.
  Choose a body format to inspect its schema and declared examples. (#1995)

- Share the selected OpenAPI operation by copying the page URL. Reload,
  Back and Forward restore your selection. If another revision omits the
  operation, the reader offers one available in that revision. (#1993)

- Search OpenAPI operations by method, path, tag or summary. Collapse tag
  groups or narrow the results while keeping the selected operation in view.
  Clearing the search restores your previous groups and scroll position. (#1992)

- Pin generated platform skills with `knowledge skills lock --harness codex`.
  Preview and apply the reviewed files with `knowledge install --lock skill-lock.json --skills project`.
  The CLI checks the live server and leaves hooks and MCP settings alone. (#1865)

- Workspace admins can open **Settings → AI → Health** to find blocked model
  calls, fallback models and unavailable plugin tools. Follow the links to
  repair the settings and return to check the result. (#1862)

- Open active agent runs beside the notification bell to see what’s running
  or waiting across the workspace. Select a run to follow its progress. (#1861)

- Operators can replay a scripted chat offline with
  `make backtest ARGS="--conversation retention-resume.json"`. Compare saved
  results to find the first changed call, lost context, wrong answer or
  unsupported citation after a reload. (#1856)

- Editors can search the command palette for “find conflicts”, «найти
  конфликты» or an agent name. Review the workspace and target, add an
  optional note and choose **Run** to follow the activity. (#1860)

- Open a run from its launch confirmation or the Runs list. Follow attempts,
  recoveries and incomplete calls, and choose **Show latest** for long histories.
  Backtest reports count failed tools even when the run succeeds. Operators can
  check reviewed search cases offline with `--agent-case`. (#1880)

- The Documents graph groups connected pages and shows arrows for direct links.
  Turn on shared entities to see how each page relates to the same subject.
  Hover or tap a line, or choose a page from Connections, to inspect it. (#1867)

### Changed

- OpenAPI Try it clears credentials, drafts and responses when you switch
  operations or revisions. Credentials stay out of browser storage and copied
  samples. Enter credentials separately when running a test suite. (#1997)

- OpenAPI documents show one operation at a time below the overview. Only
  the selected operation loads linked pages. If those links fail to load,
  you can retry without leaving the operation. (#1994)

- Agent notifications now show the current subject, outcome and any warning
  indicator. Open the exact run from the inbox or bell. If access is lost,
  the row stays in the inbox without details or a link. (#1864)

- New assistant chats start with a short, sanitized opening line and can
  get a suggested name after the first meaningful exchange. Follow-ups keep
  that name. Rename during a reply or clear the name to restore the opening
  line. Other open tabs update too. (#1871)

### Fixed

- A stuck member page render can no longer block the entire web server.
  After ten seconds without a heartbeat, pending member renders fail and
  the next request starts a fresh renderer. (#2074)

- The first AI setting edit enables Save. Leaving the page warns about
  unsaved changes. Editing a model on the same connection keeps the
  default provider’s API key. (#2085)

- Assistant-authored Markdown no longer repeats the page title as its
  opening heading. Sections start at H2 and nested headings no longer skip levels. (#2078)

- People who sign up without a workspace can now create one, set their
  preferences and start a first project. Those joining an existing team
  can check access after a platform admin adds them. (#2011)

- Assistant chat now distinguishes the current call’s estimate from the last
  completed call. The meter keeps the estimate label when the provider omits
  usage and shows the saved count again as soon as you press Stop. (#1873)

- Production rollouts now preserve ArcadeDB’s 3.5 GiB heap limit. At 3 GiB,
  ArcadeDB ran out of heap and blocked deployment before migrations. (#1827)

### Operations

- Apply the additive `20271220140000_merge_request_page_titles` migration
  before deploying. Upgrade all API and Git instances before opening title
  proposals. The previous image can run against the new schema, but it
  ignores proposed titles. Pause merges of these requests during rollback. (#2078)

- Apply the additive agent step migration before starting new workers. Old
  images can still write rows without attempt and call IDs. Rollback needs
  no database changes. Keep `LOG_DIR` private and shared with the worker
  for the 30-day agent diagnostics sweep. See the [replay procedure](docs/features/20-agents.md#offline-search-cases)
  for separate fixture permissions, approval and expiry. (#1880)

- The additive chat title migration is compatible with the previous image.
  Existing chats keep their names. Each eligible new chat can use one
  additional budgeted provider call, reported as `chat-title`. (#1871)

- After rollout, verify ArcadeDB’s 3,584 MiB JVM maximum, `/api/v1/ready`
  and a read-only SQL query from the API. During indexing and vector graph
  rebuilds, record peak heap, available VM memory and swap. Watch for heap
  errors, restarts and pressure on other services.

## [0.75.0] — 2026-12-19

### Added

- Built-in agents have distinct icons in settings, runs and assistant chat.
  Each new reply identifies the agent that answered, including after a handoff.
  The picker and `#` menu only offer agents that can chat in the selected mode.
  The built-in methodology agents now have English and Russian labels.

- In private assistant chat, choose **Reason more for this reply** on direct
  OpenAI GPT-5.4 and GPT-5.4 mini connections. Expand the provider’s summary
  separately from tool activity when one is available. The option resets
  after sending and the summary stays out of saved history. Extra reasoning
  can increase response time and token costs. (#1884)

### Fixed

- Assistant chat now shows waiting, writing and tool progress in the selected
  language, including screen reader announcements and saved tool labels. (#1868)

- Long document titles and pasted text now wrap in assistant conversations.
  The composer keeps Send beside the mode controls as the pane narrows.
  Arrow keys switch modes, and oversized messages explain how to enable Send.
  The context meter shows token counts without an approximation prefix. (#1881)

- The assistant’s **Sources** panel now explains why a source can stay
  listed even when the model no longer sees its text. (#1872)

- **Apply documents** finds symbol-only titles such as `🔭` and `---`.
  The `$` shortcut accepts titles like `2026 Roadmap` and leaves prices like
  `$42` as text. Chat pickers and search tools show the project and readable
  parent path for duplicate titles. Assistant and MCP search limits now count
  pages, so repeated passages cannot crowd out another exact match. (#1858)

- Assistant web search filters known adult sites and off-topic results before
  showing them in chat. **Found in search** now distinguishes a search hit
  from a page the assistant read. **Cited** marks sources used in the answer.
  A failed fetch or blocked redirect no longer counts as a read. (#1854)

- Assistant replies now hide the writing indicator and last tool chip as soon
  as answer text appears. You can still expand the steps while reading. (#1852)

### Operations

- After deployment, [verify the running search image](docs/features/25-web-research.md#verify-the-search-image-after-deployment)
  against the pinned SearXNG digest. (#1854)

## [0.74.0] — 2026-12-18

### Breaking

- CLI and MCP session memory now defaults to the authenticated user's private
  agent bank. Automatic hooks can recall project decisions and save only
  private digests. Sharing a reviewed decision requires explicit approval
  and a project audience check. (#1830)
  **Migration:** Update the CLI, rerun `knowledge install` without `--bank`
  and check `knowledge doctor`. Existing memories keep their original audience.
  Use `--bank <name>` or MCP `bankId` to reach them, including `default`.
  Use `--share-with-project` or MCP `shareWithProject` for a project decision.

### Added

- Open **History** in Settings → AI → Skills to compare usage, outcomes and
  corrections by version. Review inactive, regressing and similar skills,
  pin a procedure or archive and reactivate it across chat and MCP.
  Automatic archive requires personal opt-in for each eligible version. (#1837)

- Workspace admins can opt agents into background skill review with
  `memoryPolicy.skillLearning`. Reviews track applied skills, corrections
  and observed outcomes. External sessions require separate CLI consent.
  Review is off by default. (#1831)
- Opted-in reviews can now draft a reusable procedure or a correction to a
  specific skill. The memory operation shows the evidence and the base
  revision for a correction. Reviews use the reflector route and share its
  rate limit. AI usage lists these calls as `skill-review`. (#1832)
- Review, edit and decide generated skill proposals through the API. Owners
  can opt into automatic personal updates. Shared changes require admin
  approval. Stale proposals cannot overwrite newer instructions, and rollback
  restores an earlier version as a new revision. (#1833)
- In Settings → AI → Skills, review proposed instructions and their audience,
  see automatic updates and restore earlier versions. Admins can set learning
  per agent without changing memory capture. (#1834)
- Background agents can use approved project skills and match triggers in
  the run note. Assistant turns and runs pick up skill changes immediately.
  Personal skills stay in the owner’s private chats. (#1835)
- Claude Code and Codex can discover and load approved procedures over MCP.
  Each load checks the current version and access. Use `--propose-skill`
  with `--share-with-project` to request admin review of a standalone
  procedure. CLI setup and uninstall preserve edited playbooks. (#1836)

### Fixed

- Assistant chats keep the selected agent, mode and skill project across
  turns and restore earlier sources on resume. Page pickers search the
  workspace, and assistant and MCP searches prioritize exact page titles. (#1848)

- MCP no longer offers memory banks to an unpinned key. Connect and
  `knowledge doctor` explain which actions the key allows. Automatic saves
  require a pinned capture or write key with REST access. Run `knowledge install` to refresh older guidance and hooks. (#1829)
- Codex now receives memory reminders or recalled context on startup, resume
  and after compaction. Automatic saves retain conversation text and leave
  earlier decisions intact when a transcript has no usable messages. (#1828)

### Operations

- Apply `20271218150000_skill_curation` before updating the API, worker and
  MCP server. The additive columns and indexes support older images, but
  older readers ignore archive state. Before rolling back, pause clients
  that must keep archived instructions hidden. Resume after upgrading all
  readers and checking the active roster. (#1837)

- Apply the MCP skill usage migration before updating the API. It adds
  two nullable analytics columns that older images can ignore. Run
  `knowledge install` and `knowledge doctor` to refresh client guidance.
  Back up and move aside older playbooks marked `unverified-skill` before
  reinstalling. (#1836)

- Apply the skill proposal migration before updating the API and worker.
  It adds three tables and allows generated skills alongside manual and
  repository skills. Older images can run against the expanded schema.
  They ignore personal skills and proposals. Previously approved shared
  instructions remain active after an image rollback. (#1833)
- After updating the CLI, rerun `knowledge install` in each Codex project.
  Trust the `SessionStart` and `Stop` memory hooks in `/hooks`, then run
  `knowledge doctor`.

## [0.73.0] — 2026-12-18

### Breaking

- **HTTP** — Chat reads and rewinds return the newest page of messages.
  **Migration:** Pass each `nextCursor` as `cursor` to
  `GET /v1/assistant/threads/:id` and prepend each older page until the
  cursor is null. The default page size is 12.

### Added

- Share an assistant chat with selected workspace members. **Read-only**
  shows the conversation as it grows. **Cowork** also lets a member send
  messages under their own name. The owner can change or revoke access.
- Archive chats and restore them from **Archived chats**. Fork a whole
  conversation from its menu or start a separate chat from a reply.

### Fixed

- Switching chats selects the new conversation immediately. Replies keep
  streaming in their own chat. Scroll up to load earlier messages in place.

- **Assistant chat stays steadier while replies stream.** The caret follows
  the text, and the compact context popup shows whole token counts.
- **Decision forms preserve the original proposal** through project, page
  and reviewer selection. Follow-ups keep recent page excerpts, longer
  replies and MR numbers when space permits. Stopping a reply preserves
  completed writes and forms. Context checks now count tool definitions
  and arguments.

### Operations

- Apply `20271218120000_assistant_thread_sharing` before updating the API.
  The grants table and nullable message author column need no backfill.
  Older versions ignore grants and only the owner can open a shared chat.
- Apply `20271217150000_assistant_thread_archive` before updating the API.
  The nullable column needs no backfill. Older versions ignore it and show
  archived chats in the regular list.

## [0.72.0] — 2026-12-18

### Changed

- **Arrange Home for yourself.** Resize, swap or hide widgets and star pages
  for quick access. Preferences stay in this browser for each workspace.
  Home now opens with reviews, unread notifications and recent pages.
  Activity rows adapt to the width of the feed.
- **Resolve merge conflicts one at a time.** Compare highlighted changes,
  keep either version or both, and edit the result in context. Jump to the
  next unresolved conflict or open the full Markdown page before updating
  the branch.
- **Review merge requests in a compact chat row.** Lookups stay in the tool
  log. When the assistant offers a review, hover over the row or open it to
  see changes, approve or merge.
- **Search agents in a scrollable picker.** Narrow chat panes show icons for
  agent selection, mode and context usage. Token counts use `k` throughout
  the context display. The microphone sits beside Send.

### Fixed

- **CLI setup respects explicit answers.** `knowledge init` skips questions
  you already answered with flags and passes the workspace to browser sign-in.
  Invalid flags fail before setup contacts the server. A dry run no longer
  creates a workspace key. (#1814)
- **Connect AI keeps your setup choices.** You can change your mind about
  capture hooks and switch sign-in methods without copying a stale key.
  Browser sign-in opens the CLI key form directly. The installed clients
  use the sign-in method shown in the wizard. (#1815)

## [0.71.0] — 2026-12-17

### Added

- **Review merge requests in Assistant Chat.** Type `!42` to refer to a request.
  Agent mode can resolve conflicts on its source branch. Inspect changes and
  approve or merge the full proposal in the chat card. The list shows the
  author's avatar and name, plus a labelled branch status.

- **Find skills and commands together in Assistant Chat.** Type `/` to browse
  recent choices, `@` or `$` to attach a page, and `#` to choose an agent.
  Open `/help` for keyboard shortcuts. Admins can limit a new skill to the
  active project.

- **Search chat models by code or provider.** The model picker keeps search in
  view as you scroll and supports keyboard selection across providers.

- **Assistant Chat shows which sources use the most context.** The composer
  updates while the model responds. Open Context to see the remaining window
  and a ranked breakdown of tokens and percentages. Input shares are estimates.

### Fixed

- **Assistant Chat keeps forms out of the text stream.** Partial form markup and
  JSON no longer flash in the answer and make the conversation jump. Fast bursts
  of text appear gradually unless reduced motion is enabled.
- **Assistant Chat can propose related edits in one merge request.** In Agent mode,
  the author can group up to 20 existing pages from the same project and default
  branch. If any page fails validation or cannot be edited, the entire proposal fails.
- **Releases now reach production.** A `vX.Y.Z` tag used to update the retained homelab k3s manifests and
  verify only that the public host answered 200, while live traffic was served by the Mac mini Compose
  stack; production stayed on the previous version. `deploy.yml` now renders the production environment
  to the Mac mini, syncs the Compose config, pulls/tags the release images, runs the roles script and
  `prisma migrate deploy` as the owner, rolls out `TAG=vX.Y.Z`, and fails unless `/api/docs-json`
  reports that version. (#1806)
- **Cyclic parent links no longer wedge the published-site reader.** A `parentId` cycle or a self-parent
  row made the reader's ancestor walk spin without yielding, hanging every page and the health check on
  the web tier until the container was restarted. The walk now stops at a repeated id and the API's
  reading order terminates on cyclic snapshot rows instead of overflowing the stack. No env var, no
  migration, no manual step. (#1807)

### Operations

- Apply `20271217140000_merge_request_numbers` before updating the API. It
  locks the MR table during the backfill and assigns numbers in creation order.
  UUID links and keys remain valid. The sequence supplies numbers to older
  API versions after a code rollback.

- Apply the additive migration `20271217130000_assistant_message_context_usage`
  before starting the updated API. It adds a nullable JSONB column to assistant
  messages. Previous replies keep their recorded totals without a backfill.

- **Production deploy joins the tailnet and SSHes to the Mac mini.** The GitHub `production` environment
  needs `DEPLOY_TAILSCALE_OAUTH_CLIENT_ID`, `DEPLOY_TAILSCALE_OAUTH_SECRET` and `DEPLOY_MACMINI_SSH_KEY`
  (the matching public key in the box's `~/.ssh/authorized_keys`). The box's `.env` now carries the
  release's `TAG`, so a bare `docker compose up -d` no longer resolves to `:latest`; that `.env` and
  `docker-compose.prod.yml` are rewritten from the repo on every release. Remove any stale
  `~/Projects/knowledge` checkout from the production host — it joins the `knowledge` Compose project
  and merges the dev overlay. ArcadeDB's committed heap is now 3 GiB with a 256 MB HTTP body cap after
  the 2 GiB heap OOM. (#1806)

## [0.70.1] — 2026-12-17

### Fixed

- **The api and web images build with the new `@knowledge/setup` workspace.** `packages/setup` became a
  dependency of `apps/api` and `apps/web` (#1780) after the last release, and no Dockerfile copied its
  manifest, so every filtered `bun install` refused the checkout (`listed in bun.lock but not on disk`) and
  the v0.70.0 deploy failed at the images before reaching production. All three Dockerfiles now copy every
  workspace manifest in `bun.lock` (including `packages/cli`), and the API image ships the `packages/setup`
  source its `mcp/*` modules import at runtime, asserted in the type-stripping import check. No env var, no
  migration, no manual step. (#1802)

## [0.70.0] — 2026-12-17

### Breaking

- **`POST /v1/ai/models` takes `models` instead of `codes`.** Each item is `{ code, pricePromptPerMTok?, priceCompletionPerMTok?, priceCachedPerMTok? }`, so
  the price discovery reported is stored on the row it creates. `HTTP` **Migration:** send
  `models: [{ code: '…' }]` where you sent `codes: ['…']` (#1789).

### Added

- **The Connect AI wizard builds one `knowledge init` command for several tools, your OS and each component's scope.**
  It detects your OS (editable) and lets you pick several tools at once — Claude Code, Codex and Antigravity first,
  the rest of the table under "More clients" — each with its capability notes. It asks how far the key reaches (all
  workspaces, one workspace, or a workspace plus a default project), where each of MCP config, hooks and skills goes
  (global or project), and how to install: skill format, capture kit and memory hooks (`nudge` default, `auto` or
  `off`) with the memory bank. A scope the chosen tools refuse is disabled and names the reason; memory hooks stay off
  and say why until a workspace-pinned read & write key is there. The output leads with
  `npx`/`pnpm dlx`/`yarn dlx`/`bunx` `@hrustalq/knowledge-cli init …` and the OS's own environment line, so the API key is
  never in the arguments; the existing curl script stays as the no-Node fallback and each tool's config is shown
  below it. `knowledge init` also accepts `--bank <id>` and stores it in the profile for memory hooks and memory
  commands. Both English and Russian copy, and a browser e2e for the new answers. (#1782)
- **Memory banks are now reachable from the CLI, with harness hooks that recall and retain for you.**
  `knowledge memory …` covers the whole `/v1/memory` API (banks, profile, settings, retain, recall, reflect,
  consolidate, memories, observations, mental models, directives, operations, stats) and adds two local
  workflows: `knowledge memory import <path>` turns an existing `memory.jsonl`, a `memories/` or
  `memory-bank/` folder, or a bounded `CLAUDE.md`/`AGENTS.md` extract into a loop of retains (≤100 items per
  request; `--dry-run` sends nothing), and `knowledge memory revoke --query|--before` lists the matches, asks
  for confirmation, then deletes them. `knowledge install --memory auto|nudge|off` (interactive `init` asks;
  default `nudge`) installs harness hook entries for Claude Code, Antigravity and Codex (project only) that
  call `knowledge hook <event>`: `auto` recalls and injects memories at session start and retains a bounded
  session digest at session end or before compaction, `nudge` only reminds the agent, `off` installs none;
  memory hooks are refused with the reason when the API key is unpinned or limited to MCP toolsets, or the
  server offers no memory toolset. `knowledge doctor` reports installed memory hooks against the profile's
  mode. The generated MCP skill now covers hooks, choosing a bank, the forget/revoke rule and promoting a
  memory to a page. Every plain TypeScript package now carries an `oxlint` lint script against a shared
  root config. (#1783)
- **The chat shows how full the model's context window is, and refuses a turn that would not fit.** A
  small ring beside the model picker rises with the thread's use of the window, and its hover/focus popup
  gives used, window, remaining tokens and the model; it turns amber from 80% and red at 100%. The window
  comes from the provider's model list (stored on the model), an admin's number, or a fallback table for
  well-known codes, and a model with no known window shows no ring. A message whose prompt would overflow
  the window is refused before the call with the numbers in the message instead of the provider's raw
  error. `GET /v1/assistant/threads/:id` (and the stream's `done` frame) carry the thread's context use;
  `ai_models` gains a nullable `context_limit` (`PATCH /v1/ai/models/:id` accepts it, and
  `POST /v1/ai/models` items may carry it from discovery). (#1790)
- **`@hrustalq/knowledge-cli` — a re-runnable installer and checker for every AI client.** `npx @hrustalq/knowledge-cli init`
  (or the interactive wizard) connects a deployment to Claude Code, Codex, Antigravity, Gemini CLI, Qwen Code,
  Kimi Code, DeepSeek Harness, pi, Oh My Pi, Hermes, Cursor, VS Code, Claude Desktop, Windsurf, opencode and Zed
  on macOS, Linux and Windows, writing the same files the API's curl installers render — or a key-free project
  config in the repository. `knowledge install` is idempotent and prints what it added, replaced, left unchanged
  or skipped (with the harness's reason); `knowledge doctor` checks the config, server, key scope, MCP entry,
  skill stamp and capture kit version and exits non-zero for CI; `knowledge uninstall` removes only what the CLI
  wrote; `knowledge config` / `profile` manages named server profiles in `~/.config/knowledge/config.json`
  (mode 0600); `knowledge hook <event>` is the runtime harness hook entries call; `--dry-run` writes nothing and
  `--json` is one stable document. Browser sign-in hands the key back through a loopback callback on the
  deployment's Connect page. (#1781)
- **Connect AI supports Google Antigravity (2.0).** The wizard and installers know its global
  `~/.gemini/config/mcp_config.json` and project `.agents/mcp_config.json` MCP config, the
  `~/.agents/skills` / `.agents/skills` skill stack, its workspace and global `hooks.json`, and its `/mcp`
  browser sign-in. Antigravity does not document header environment-variable expansion, so its config
  holds a key inline (or signs in) and a project config is refused with that reason; Codex hooks are
  offered only at project scope. The connect/install logic moves into the shared `@knowledge/setup`
  package with OS-aware plans and POSIX/PowerShell emitters. (#1780)

### Fixed

- **Relation extraction and image import no longer fail on an OpenCode Go workspace.** Every model
  call they make now carries the provider's session header, so indexing a document extracts its
  relations and importing an image transcribes it instead of the endpoint refusing the request as
  unroutable; OpenCode also receives a client User-Agent instead of the SDK's. (#1788)
- **Models added from a provider's fetched list keep the price it published.** Ticking a priced model
  in **Fetch models** now stores its prompt, completion and cached price (USD) on the model row, so
  the list shows the price and turns are costed without editing each model by hand. (#1789)

### Operations

- **One additive migration: `ai_models.context_limit` (nullable).** The previous image ignores the
  column and the code table fills the window when it is null, so a rollback needs no database step. (#1790)
- **`@hrustalq/knowledge-cli` is published to public npm on every `v*` tag** by the new `publish-cli` job in
  `deploy.yml` (npm trusted publishing via OIDC, `--provenance`, no stored token). Before the first release
  that carries it, the package must be published once by hand and its trusted publisher configured on
  npmjs.com for `hrustalq/knowledge` + workflow `deploy.yml` — the one-time bootstrap, and the 2-day expiry
  of a freshly added publisher, are in
  [CONTRIBUTING.md](CONTRIBUTING.md#publishing-hrustalqknowledge-cli-to-npm). The release PR also bumps
  `packages/cli/package.json` beside `PRODUCT_VERSION`. (#1781)

## [0.69.0] — 2026-12-16

### Breaking

- **`POST /v1/ai/models/discover` answers `models` instead of `codes`.** Each entry is
  an `AiDiscoveredModel`: the `code`, plus the display name, limits and list price an
  aggregator sent. `HTTP` **Migration:** read `models[].code` where you read `codes[]`.
  (#1760)
- **A memory bank's graph entities and memory-tool files are no longer served by the
  web routes.** `GET /v1/memory/banks/:id/entities`,
  `DELETE …/entities/:entityId`, `DELETE …/relations/:relationId`,
  `GET /v1/memory/banks/:id/files`, `GET …/files/:fileId` and
  `DELETE …/files/:fileId` are gone, with their response types. `HTTP`
  **Migration:** read a bank through `GET /v1/memory/banks/:id/memories` — an item
  that is a chunk of a memory-tool file still names its file — and create, delete
  or reflect through the rest of `/v1/memory/banks/:id/…` or the MCP `memory`
  toolset. (#1765)
- **The legacy wire-shaped memory API is gone; `/v1/memory` and the platform MCP
  `memory` toolset are the only memory surfaces.** Removed routes:
  `/v1/default/banks…`, `/version`, `/health` (the `/healthz` liveness probe
  stays), `/v1/bank-template-schema`, `/v1/default/chunks…`,
  `/v1/default/files/download…`, `/mcp/{bank}/{profile}` and its `graph`/`files`
  profiles. `HTTP` **Migration:** move clients to `/v1/memory/banks/:id/…` or
  `POST /v1/mcp` with the `memory` toolset, and drop any client configured for
  `/v1/default` or `/mcp/…`. (#1766)
- **Memory responses drop entity and file fields, and operations use the stored
  statuses.** `MemoryBankSummary` drops `entities`/`files`;
  `MemoryUnitSummary` drops `entities`/`file`; `MemoryUnitDetail` and
  `MemoryRecallResult` drop `entities`; retain no longer accepts `entities`; an
  operation's status is `queued` or `running` (formerly `pending`/`processing`).
  `HTTP` **Migration:** stop reading those fields and map `pending` to `queued`
  and `processing` to `running`. (#1766)

### Removed

- **The compatibility wire, graph/files stores and management API were deleted**
  with `@vectorize-io/hindsight-client`, `MEMORY_GRAPH_READ_MAX_ENTITIES`, their
  i18n keys and compatibility specs. Memory keeps facts, observations,
  directives, mental models, operations, `/v1/memory` and the MCP `memory`
  toolset. (#1766)

### Changed

- **The memory pages read only the native API, and doc 80 describes the native
  memory.** Settings → Memory banks no longer mentions a compatible client or a
  memory-tool handler: it shows the memory API base URL, the platform MCP server
  (`POST /v1/mcp`, the `memory` toolset) and the `mcp-remote` config for
  stdio-only clients. A bank's page has four tabs over `/v1/memory` — memories,
  directives, mental models and settings (profile, resolved settings, recent
  operations) — and no entities or files tab; a chunk of a memory-tool file shows
  its file and is deleted with it. No env var, no migration, no manual step.
  (#1765)

### Added

- **AI provider settings support OpenCode API and OpenCode Go as provider kinds.**
  Both are OpenAI-compatible chat endpoints in `PROVIDER_DEFAULTS` (base URL and a
  default model), selectable in the add-provider dialog with the base URL and model
  prefilled, and listed by model discovery with prices where they are sent. Choosing
  OpenCode Go sends the `x-opencode-session` header its inference calls require.
  (#1761)
- **Fetch a provider's models and prices before saving the provider.** The add-provider
  dialog's **Fetch models** asks the connection as typed — kind, base URL and API key —
  and lists what it serves; picking a model from the searchable list fills the code.
  `POST /v1/ai/models/discover` now takes `provider`, `baseUrl` and `apiKey` in place of
  `providerId` for an unsaved connection: it dials that one request through the same URL
  guard and `safeFetch` a save does and stores nothing, so the typed key is never
  returned or logged. Where an aggregator lists a price (`cost.text` — opencode,
  models.dev), the dialog shows it and prefills the prompt, completion and cached price
  inputs, and adding the provider saves its first model with that price in the same
  action; a server that lists none leaves the fields to type. The post-save fetch
  dialog shows the same name and price per row, and a provider with no model list still
  reports the upstream message verbatim and accepts a typed code. (#1760)
- **Everything a memory bank keeps is reachable over this platform's own API.**
  `/v1/memory/banks/:id/…` now covers retain (sync, or queued as an operation with
  `async`), recall, reflect, consolidation, observations (list, scopes, clear),
  mental models (create, read, refresh, clear, history, delete), directives (create,
  read, update, activate/deactivate, delete), memories (read, delete, observation
  history), operations (list, status, cancel), bank stats, bank profile and settings
  (mission, disposition, observation caps and tag-scoped strategies), and creating a
  bank. Each route is in the OpenAPI document and the generated typed client, answers
  in camelCase with the platform error shape, checks access with `@Access` and
  `@Feature('memory')`, and audits every write. The Hindsight-shaped routes are
  unchanged while they still exist. (#1763)
- **An MCP agent gets memory from the platform's own MCP server, with no second
  server.** The `memory` toolset adds `knowledge_retain_memory`,
  `knowledge_recall_memory`, `knowledge_reflect_memory`, `knowledge_list_memories`
  and `knowledge_forget_memory` to `POST /v1/mcp` and the stdio server, carrying the
  memory capabilities — tags, `documentId`, `async` retain, recall budgets and score
  floors, reflect directives, mental models and structured output — in the native
  camelCase shapes. Each delegates to the service the `/v1/memory` route calls and
  runs the same access rules: the `memory` section (and `MEMORY_ENABLED`) switches
  the toolset off, a key limited to other toolsets is not offered it, a `read` key
  recalls, reflects and lists, an editor's key (or a `capture` key, for the retain)
  writes, and only an editor's key forgets. No env var, no migration, no manual step.
  (#1764)

### Fixed

- **Adding the first AI provider no longer leaves the page saying the assistant is
  off.** In a workspace with no provider and no `ASSISTANT_*` environment, the
  add-provider dialog arrives with **Use for all work** ticked, and once every purpose
  is routed the Default row reads as idle instead of "None — assistant disabled".
  Unticking the box keeps the previous behaviour. (#1773)

### Operations

- **One migration drops `memory_bank_aliases`, `memory_transfer_archives`,
  `memory_files`, `memory_entities`, `memory_relations` and
  `memory_unit_entities`.** Existing banks, memories, observations, directives,
  mental models and operations are kept; aliases and files are discarded with no
  export. Code rolls back by retagging, but the database does not: the previous
  image expects those tables for its graph/file/alias routes, so restore a
  backup if the dropped rows are needed. Remove `MEMORY_GRAPH_READ_MAX_ENTITIES`
  from deployment config if it was set. (#1766)

## [0.68.2] — 2026-12-15

### Fixed

- **The admin image builds again with `@knowledge/a2ui`.** The workspace package added in #1730 is in `bun.lock` and was copied by `Dockerfile.api` and `Dockerfile.web`, but `Dockerfile.admin`'s install list omitted its manifest, so `bun install --filter @knowledge/admin` refused the workspace (`listed in bun.lock but not on disk`). All three Dockerfiles now cover every workspace in `bun.lock`. This blocked the v0.68.1 deploy before any image was pushed; production stayed on 0.67.0. No env var, no migration, no manual step. (#1756)

## [0.68.1] — 2026-12-15

### Fixed

- **The images build again with `@knowledge/utils`.** The workspace package added in #1682 was listed in `bun.lock` but not copied by `Dockerfile.api`, `Dockerfile.web` or `Dockerfile.admin`, so `bun install` refused every image build (`workspace @knowledge/api depends on workspace @knowledge/utils (packages/utils), which is listed in bun.lock but not on disk`). The manifests and sources are copied now. This blocked the v0.68.0 deploy before any image was pushed; production stayed on 0.67.0. No env var, no migration, no manual step. (#1752)

## [0.68.0] — 2026-12-15

### Added

- **The repository pipeline file, the pipeline editor and the scope template are
  phase-gate verified** through the real worker path: one fixture repository carrying
  `.knowledge/pipeline.yml`, `.knowledge/wiki.yml` and a plugin package runs through
  `ConnectorSyncService` → `CodebaseAdapter` → `PipelineHost` →
  `ComponentsService.rebuildConnector` over its database rows, and every row of the #1668
  acceptance table has a named assertion: a file that disables `knowledge.changelog`
  stages no release unit and leaves the rest byte-identical, a parser the connector did
  not select is refused with a warning, an invalid or oversized file warns while the
  connector's pipeline stages, editing the file re-derives only the units it changed, a
  disabled parser's existing links and pages stay untouched, an unapproved repository
  plugin warns and does not run until an admin publishes it, and the scope template
  reaches a new child while an edited child keeps its own pipeline. A deterministic
  re-run produces byte-identical unit versions and a second sync stages nothing. (#1739)
  **Operations:** the `connectors.pipeline_source` / `pipeline_inherited` migration is
  additive — the previous image never reads either column and keeps syncing unchanged
  connectors, so a code rollback by retag is safe and needs no database change. No env
  var, no manual step.
- A repository scope's card and edit form now carry its pipeline template: the same parser
  and builder editor as a connector's Pipeline tab (a scope has no repository of its own, so
  no effective view or plugin candidates), saved through `PUT /v1/scopes/:id/pipeline`, plus
  the scope's **Plugin source** setting (`connector` or `repo`). The card summarises the
  template's parsers and builders with versions and adds **Apply to children without an
  override**, which confirms before skipping children that chose their own pipeline and
  reports how many were updated and skipped. (#1738)
- A codebase connector's admin page now has a **Pipeline** tab: it edits the
  parsers and builders the next pull runs against the catalogue (catalogue
  version, `required`, settings), can pin an approved repository plugin as
  `id@version` and points out a newer approved version, shows the pipeline the
  repository file actually leaves in force — including what it disabled or
  refused and every warning code — and lists the plugin packages a repository
  ships for review and one-step **Publish**. A scoped child shows **Inherited
  from `<scope>`** and stays read-only until **Override** saves the document
  that runs today as this connector's own pipeline. (#1737)
- A connector now exposes the pipeline its next pull will actually run: `GET
  /v1/connectors/:id/pipeline/effective` answers the stored (or legacy) selection narrowed by
  `.knowledge/pipeline.yml` — what the file disabled, refused or failed on, and the required
  parser it may not drop — with stable warning codes the editor localizes, and a named
  `archive-unavailable` error instead of an empty view when the repository cannot be read. A
  connector's plugin source is now a column (`pipelineSource: 'connector' | 'repo'`), not a
  config key, and a scoped child records whether it still inherits its scope's pipeline
  template; editing a child's pipeline marks it as its own override. Repository pipeline
  plugins can be reviewed before publishing through `POST
  /v1/connectors/:id/pipeline/plugin-candidates`, which returns each package's manifest,
  checksum, commit and approval state without running a byte (404 while
  `CONNECTOR_PLUGIN_SCRIPTS` is off). A repository scope carries a pipeline template
  (`PUT /v1/scopes/:id/pipeline`) that new children copy with `pipelineInherited: true`, and
  `POST /v1/scopes/:id/pipeline/apply` copies it explicitly to every inheriting child,
  reporting `{ updated, skipped }` and never touching a child that chose its own pipeline.
  `pipelineSource` is an ordinary inherited scope setting copied at creation. (#1736)
  **Operations:** the migration only adds two columns with defaults (`pipeline_source`,
  `pipeline_inherited`) to `connectors`; the previous image ignores both and keeps syncing
  every connector, so a code rollback by retag is safe and needs no database change. No env
  var, no manual step.
- A repository can now actually narrow its own sync with `.knowledge/pipeline.yml`: the file
  is read from the repository root on every codebase pull, the parsers it leaves out stage
  nothing and the connector's own selection, config and versions otherwise apply unchanged.
  Editing the file re-derives only the pages whose parser selection it changed (the unit
  carries a `pipeline:<digest>` salt), a bad, oversized or refused file is a run warning and
  never a failed pull, and the graph rebuild between pulls applies the same builder narrowing.
  A file may name an approved pipeline plugin only when the connector sets
  `pipelineSource: 'repo'`; a versionless plugin id runs the newest approved version, an
  unapproved one warns and runs nothing. (#1735)
- A repository can narrow its own pipeline through `.knowledge/pipeline.yml`: the file may
  disable an optional built-in, set a parser's or builder's config, and — only when the
  connector's `pipelineSource` is `repo` — name an approved plugin, and it can never add a
  selection the connector did not make, bump a version or override the connector's config.
  The contracts module holds the file shape and one pure narrowing function
  (`applyRepoPipeline`), and the API loader reads the file with the `.knowledge/wiki.yml`
  treatment (64 KB cap before parsing, `JSON_SCHEMA` with an alias cap, zod field by field,
  16-hex byte hash) and reports a bad file instead of failing the sync. Nothing reads the
  file yet, so the legacy pipeline and its golden snapshot are unchanged. (#1734)
- **Pipeline plugins are phase-gate verified** through the real worker path: the whole
  escape/limit corpus (network, process and import probes, an infinite loop, a memory hog,
  oversized units, edges, logs and markdown, malformed emissions) runs from an approved
  `connector_plugins` row through `PluginResolverModule`, `ConnectorsService.contextFor`,
  the codebase adapter's pipeline host and the component writer; every case is a run
  warning naming `id@version` with no unit or edge staged and the worker alive. A
  deterministic plugin re-runs byte-identically, and a new approved version moves only its
  own unit. (#1732)
  **Operations:** the `connector_plugins` migration is purely additive — the previous image
  never reads or writes the table and keeps syncing unchanged connectors, so a code rollback
  by retag is safe and needs no database change. No env var, no manual step.
- The assistant can draw an **interactive surface** in the chat pane (A2UI v1.0): the model
  writes declarative JSON in an `<a2ui>` block, the API validates every component against one
  closed catalog (the A2UI basic subset plus the **Graph**, **Activity** and **Search** views)
  and the pane draws it with the product's own components. A bound input writes to the surface's
  data model, and a button's `action.event` posts the next turn with the action's name and
  resolved context — the answer updates the same surface instead of opening a second one. The
  surface is stored in the existing `assistant_messages.ui_blocks` JSON, so there is no
  migration; a block the catalog refuses costs the view, not the turn (the answer is kept with
  the block stripped and the issues logged). `@knowledge/a2ui` is a new buildless package; both
  images now copy it. (#1730)
  **Operations:** `Dockerfile.api` and `Dockerfile.web` gained `packages/a2ui` copies — the API
  image also imports it at runtime, so a build from an older Dockerfile fails its type-strip
  check rather than at request time. No env var, no data migration, no manual step.
- A connector can carry its own **pipeline**: an ordered, versioned selection of parsers
  (`knowledge.repo-map`, `wiki`, `changelog`, `api-specs`, `imports`) stored on the binding and
  edited through `PUT /v1/connectors/:id/pipeline`; `null` keeps today's derivation from the
  connector settings, and only a `codebase` connector may carry one. The adapter now runs the
  selected parsers in order and merges their pages, so a pipeline narrows what a sync derives
  without changing what a `null` pipeline produces. (#1694, #1696)
- The merge-request **Knowledge impact** tab names each changed tag and typed relation,
  then links the visible pages outside the request that backlink to it or reference a
  changed API operation. It appears only when there is impact to show, works from the
  recorded page set after merge, and no longer reports an unhelpful embedding-shift score. (#1640)
- A codebase binding can claim the files and exported symbols its declaring pages name: two
  opt-in relation builders, `knowledge.path-mentions` and `knowledge.symbol-mentions`, write
  `RELATED_TO file:<path>` / `symbol:<name>` edges at confidence 0.6 from a page's head text,
  and the imports parser now records each file's exported names so a symbol mention can match
  one. Neither builder feeds **Used by** — a mention writes no declaration, import or link
  row. `make code-edges-rebuild` replaces the edges written before `connectorId` existed and
  rebuilds every connector's set. (#1708)
- **Pipeline plugins** have a registry. The additive `connector_plugins` table stores one
  immutable row per approved `id@version` — the validated manifest, the entry bytes, their
  SHA-256, and the repository and commit they came from — and the manifest contract with its
  hand-written validator ships in `@knowledge/contracts` (`connectors/plugins`). The table had
  no reader when this landed; the approval API (#1713) is its first reader in this release, and
  no plugin code is executed in this release.
  The migration is additive and needs no backfill, so a code rollback needs no database change.
  (#1710)
- The registry's **approval API** lands: `POST /v1/connector-plugins` reads a plugin's manifest
  and entry file out of a connector's repository at an exact commit, verifies the manifest
  against the contracts' validator and the entry against the SHA-256 the request carries, and
  stores one immutable row — the table's first reader. `GET` lists a workspace's approved and
  disabled rows newest-first without the bytes, and `PATCH` moves a row from `approved` to
  `disabled`, a move that is final. All three admin routes sit behind
  `CONNECTOR_PLUGIN_SCRIPTS` and answer 404 while it is off; nothing executes a plugin byte in
  this release — the sandbox is next. (#1713)
  **Operations:** `CONNECTOR_PLUGIN_SCRIPTS` (default `false`) gates the three
  `/v1/connector-plugins` routes deployment-wide.
- **Pipeline plugins get a sandbox.** `plugin-host.ts` runs one approved plugin byte in a
  fresh QuickJS-in-WASM context per run: exactly six host functions (`repo`, `listFiles`,
  `readText`, `emitUnit`, `emitEdge`, `log`), each present only when the manifest claims it,
  and no `fetch`, `require`, `process` or timers anywhere. `Date.now` is frozen to the run and
  `Math.random` seeded from `id@version`, so a re-run of the same plugin over the same inputs
  is byte-identical; the artifact's SHA-256 is recomputed and refused before evaluation. Every
  emitted unit and edge is validated field-by-field against the `ExternalRef` and edge shapes
  and refused on any unknown field, and each cap — 500 units, 256 KB markdown per unit,
  50 000 edges, 20 KB log, 128 MB memory, a per-plugin interrupt — stops the run with the cap
  named and nothing partial surviving. The host is a pure module that imports no Nest; no route
  executes a plugin byte in this release, and 6.3 wires the worker to it. (#1716)
  **Operations:** `CONNECTOR_PLUGIN_TIMEOUT_MS` (default `5000`) is the sandbox's per-plugin
  wall budget. No caller yet; 6.3 wires it.
- A stored pipeline can now name a **pipeline plugin**: a parser or builder selection may carry
  a plugin ref — a dotted, non-`knowledge.` id with a strict `major.minor.patch` version —
  beside the built-in ids, and the plan hash moves with the ref. `PUT /v1/connectors/:id/pipeline`
  refuses such a pipeline while `CONNECTOR_PLUGIN_SCRIPTS` is off (stable reason
  `pipeline-plugin-scripts-off`) and stores it when on. Nothing resolves or runs a plugin yet —
  resolution and the sandbox run are the next 6.3 sessions. (#1718)
- A codebase pull now **discovers the plugins the repository ships**: every
  `.knowledge/plugins/<id>/` package is scanned, its manifest validated against the contracts'
  validator under the 64 KB cap, its entry hashed with the approval service's own SHA-256 idiom,
  and the run reports `N plugin(s) found` — id, version, kind, entry sha256, installed or not —
  without evaluating a single byte. A defect (an invalid manifest, a missing entry, an entry the
  loader skipped for size) is a warning naming the package, never a failed run, and the built-in
  units stage as if the scan had not happened. Gated by `CONNECTOR_PLUGIN_SCRIPTS`, off by
  default: with it off the scan never runs and no warning is raised. (#1719)
- A stored pipeline's **plugin parser selection now runs**. The pipeline host resolves a selection
  whose id is a plugin ref to the workspace's approved `id@version` row, executes it in the 6.2
  QuickJS sandbox with the run's archive and `CONNECTOR_PLUGIN_TIMEOUT_MS` as its budget — the
  env's first caller — and stages its units like any built-in parser's, with the plugin's
  `id@version` mixed into their hashes, so a new version re-derives exactly that plugin's output
  and nothing else. Every refusal — scripts disabled, nothing approved, a kind the slot does not
  take, a sandbox failure — is a run warning naming `id@version` and the reason, and the run
  continues with the other parsers. The approval check behind the run now carries the resolved
  row, not a boolean. (#1720)
- A stored pipeline's **plugin builder selection now runs** — the builder half of the plugin
  host. The component writer resolves a selection whose id is a plugin ref to the workspace's
  approved `id@version` row, executes it in the 6.2 QuickJS sandbox, and persists the edges it
  emits as `code` edges, each anchored to the declaring page or connector link its `source`
  resolves to. An edge whose source anchors to no page refuses that plugin's whole edge set, and
  the built-ins still run and still write: one broken binding never costs its workspace the rest
  of its graph. The sandbox reads the repository through the pull's context when one is threaded,
  else through a bounded cache of the archive at the connector's indexed head, so a rebuild
  between pulls downloads nothing. Every refusal — scripts disabled, nothing approved, a kind the
  slot does not take, a sandbox failure — is a `builderFailed` warning naming the plugin and the
  reason. Gated by `CONNECTOR_PLUGIN_SCRIPTS`. (#1721)

### Fixed

- A repository's `.knowledge/pipeline.yml` that named a plugin the connector itself had
  pinned silently switched that plugin off on the next pull: when the connector's
  `pipelineSource` was `connector`, the file's restatement of the id was refused as if it
  were asking for a new capability, and the connector's own selection was dropped. Restating
  a selected plugin now keeps it with the connector's version and config; a plugin the
  connector never selected is still refused with `plugin-not-allowed`. (#1742)
- After a deployment changed `EMBEDDINGS_DIM`, every ingestion job failed: the worker had
  silently dropped the store's vector indexes and rebuilt them at the new width, and vectors
  of the old width could no longer be written. A mismatch now fails the worker's boot with
  both dimensions named and leaves the indexes untouched; readers keep their fallback, and
  `ARCADE_VECTOR_REBUILD=1` is the only opt-in that drops and rebuilds. (#1704)
- A workspace's section switches, sign-in policy and editing policy now reach every API,
  worker, MCP and git process at once instead of after up to 30 seconds: each admin write
  publishes `access.policy_changed`, and every process drops the named cache from the frame.
  A missed event still waits out the 30 s TTL, which is unchanged. (#1653)
- Merged merge requests retain their reviewed pages, line diffs, inline comment anchors
  and API changes for both merge-commit and squash. Older requests recover the opening
  page comparison from the merge revision's parents. (#1639)

### Operations

- Apply the additive `code_files.exports` migration before starting the new API. It needs no
  backfill — each connector's next pull fills it — and the previous image ignores the column,
  so a code rollback needs no database change. A binding whose pipeline selects a mention
  builder reads its declaring pages' head text at rebuild time; nothing is copied onto the
  declaration. Run `make code-edges-rebuild ARGS="--workspace <id>"` (or with no argument for
  every workspace) once after the deploy: it sweeps the code edges written before
  `connectorId` existed and rebuilds each connector's set. `--dry-run` prints the per-workspace
  connector and declaration counts and writes nothing.
- Apply the additive nullable `connectors.pipeline` migration before starting the new API. It
  needs no backfill: NULL means the pipeline derived from the connector's settings, which is what
  every existing row does, and the previous image ignores the column, so a code rollback needs no
  database change.
- Apply the additive nullable `merge_requests.merged_pages` migration before starting
  the new API. It needs no backfill and remains compatible with the previous image
  on code rollback; historical multi-page requests recover only their opening page.
- `ACCESS_CACHE_TTL_MS` (default `5000`, `0` disables) bounds how long an API, worker, MCP
  or git process trusts a cached membership row and `AccessScope`. A grant or role change
  drops it at once — locally at the write and in every other process from the existing
  ACL events — so expect no migration and no visible change; the knob is the ceiling for a
  missed event, and `0` restores a PostgreSQL read per check. A platform-admin flag change
  drops the person in the writing process; other processes wait out that TTL, because the
  frame it sends names a workspace membership. The subscriber this needs now rides every
  ACL-checking graph and no longer holds a process's boot while Redis is unreachable, so
  the stdio MCP entrypoint starts without Redis as documented.

## [0.67.0] — 2026-12-07

### Added

- **The ⌘P quick navigator gains sections, scope tabs and runnable commands (#1620).** Each
  result group is separated by a hairline and the strip under the field narrows the list to
  *All · Pages · Actions · Destinations* without clearing the query. Six commands run from
  the palette — new page, new page from template, import, new project, merge requests and
  content search — matched by their label and by synonyms in either script (`create` finds
  *New page*, «создать» finds «Новая страница»), gated exactly like the buttons they stand
  for, and an action that opens another surface hands focus to it instead of back to the
  topbar trigger.

- **Your active-session lists gain a search field once they hold more than ten sessions (#1601).**
  The profile's “Where you are signed in” card and the admin console's user page filter the rows by
  device, sign-in method, provider and IP as you type, case-insensitively; ten or fewer sessions
  render exactly as before, a no-match line offers Clear, and the headings keep the total.

- **The API-key list gains a search field once it holds more than eight keys (#1600).**
  `/settings/ai/connect` filters the “Your keys” rows by key name, prefix, workspace and pinned
  project as you type, is case-insensitive and tolerant of a slip; the heading keeps the total,
  and a no-match line offers Clear. Eight or fewer keys render exactly as before, and revoking a
  filtered key keeps the filter and the remaining matches.

- **⌘P opens a quick navigator over pages and destinations (#1602).** One chord — and the
  topbar's *Go to…* button, for platforms that reserve it — opens a title index of every page
  the caller may open in the active workspace, across all projects, with the project and parent
  trail on each row and fuzzy matching in Latin or Cyrillic (`устн` finds «Установка
  окружения»). Recent pages lead an empty field. `GET /v1/documents/nav` answers the index
  under the tree's own visibility rule, is fetched once per workspace per session and is
  invalidated by document events, never per keystroke.

### Changed

- **Dense knowledge graphs keep physics, drawing, camera and hit testing in one dedicated worker.**
  Graphs with at least 500 projected nodes use OffscreenCanvas when available; smaller graphs retain the direct
  Canvas2D path. Pointer input is coalesced, node positions stay off the message channel, previews and keyboard
  links remain in Vue, stale replies are rejected, and a failed worker recovers through a fresh main-thread canvas.

- **A page's Связи block renders every relation as a chip (#1599).** Each chip carries an icon for
  the target's kind, the target's name and the edge type, and a provenance card on hover, focus or
  tap with the extractor, its confidence and the snippet an inferred relation came from. A relation
  to another page opens it; an entity target (a component, a concept) keeps the same card but does
  not navigate and does not read as a link. Long names truncate inside the chip and stay readable in
  the card, the chips wrap at phone widths with no horizontal scroll, and the twelve-relation
  preview with its “and N more” control is unchanged.

- **Every local list filter now tolerates a typo and folds accents (#1605).** The composer's
  document picker, the model discovery dialog, the owner picker, the page picker, the template
  gallery, the workflow rail, the connector page picker and the documentation search all run
  through the same Fuse.js wrapper as the ⌘P palette: `cafe` finds "Café", `ё`/`е` fold alike,
  and a one-letter slip still finds the row. Each list keeps its own fields, cap and empty
  state; the template gallery's blank tile and the API reference's exact method query keep
  their branches. The help articles are now ranked by match quality instead of by how many
  times the word occurs.

- **The Zoom and Slack notes providers live in the Connections tab (#1595).**
  `/settings/connectors?tab=connections` now carries a *Personal connections* group with the two recording apps:
  Connect / Reconnect, Test (the provider's own account name on success, the API's sentence on a refused grant),
  Disconnect behind its confirmation, and the one-line hint on a deployment with neither app. The rows are the
  person's, not the workspace's, so they are not admin-gated; they appear while the person's notes switch is on,
  exactly as the old card did. A connect returns to that tab and the row re-reads on focus, with no manual reload.
  `/settings/notes` is gone — it redirects to `/settings/features`, its settings-nav row is removed, and
  `docs/features/88-notes.md` names the new home. The copy is the same in English and Russian.

- **Local-scoped searches run on Fuse.js (#1604).** The ⌘P palette and the assistant's `/` menu
  share one wrapper over `fuse.js@7.5.0`. The menu tolerates a typo (`/modle` finds `/model`,
  `/agnt` finds `/agent`), finds a command by a word from its own description, and finds a model
  by its provider (`/model gemini`); the palette's Latin and Cyrillic matching and its highlight
  are unchanged. One behaviour moved: `istn` no longer finds "Installing the stack" — the house
  threshold is 0.4, which keeps `устн`, `stakc` and `instaling` matching and still rejects `ba`
  → "ab", while the 0.5 that `istn` needs would admit it. `fuse.js` loads with the palette and
  the assistant route, not in the initial bundle.

  **Operations:** `fuse.js` added to `@knowledge/web`.

### Fixed

- **`make dev`, `make setup` and every infra-mutating target (`infra-up*`, `infra-down`,
  `infra-restart`, `infra-nuke`) refuse to run on the host that serves
  production (#1626).** Compose derives the project name from the checkout directory, so on the Mac
  mini a `make dev` joins the `knowledge` project the production compose file owns and tries to
  reconcile it — recreating MinIO with the dev root user, which breaks the API's S3 access. A new
  `check-dev-safe` preflight reads the project's containers and exits 2, before any `docker compose`
  command, when one was created from the production file or when a running datastore's config hash
  differs from `docker-compose.yml` while production app containers are present. A dev-only host
  keeps working. Fixture tests: `scripts/check-dev-compose.test.sh`.

- **An answer's expanded tool list names what each call touched instead of printing the model's raw
  JSON (#1598).** A page read shows the page's title, a search its query, a web fetch the host and
  path, a repository call its file path; the raw arguments stay behind an *Arguments* disclosure for
  debugging. Inline chips carry the same summary in their tooltip instead of the JSON, a thread
  recorded before the change shows the call's verb alone rather than a block of JSON, and the failure
  tone and cross are unchanged.

## [0.66.0] — 2026-12-05

### Added

- **A voice-matching run is audited as counts (#1577).** `AUDIT_ACTIONS` gains `voice.matched`: one row per run
  that compared at least one label, carrying `{ labels, matched, auto }` — the labels compared, the machine rows
  written and the rows that cleared both `SPEAKER_AUTO_*` lines at the time of the run (zero while both are
  `1.0`). The row never carries an embedding, a vector, a sample, a file name or a label text. Profile retention
  stays as shipped: there is no inactivity window, no sweeper, no migration and no env key.

- **A note detail shows the same call-participant panel as a memo, read-only (#1573).** `GET /v1/notes/:id` —
  and every detail-shaped answer — gains `speakers` and `matches`: one row per transcript label, resolved by the
  one `resolveSpeakers` ladder from `notes.speaker_matches`, and the stored machine answers filtered to current
  members of the note's workspace, which is the confidence a chip prints. A note has no choices column and no
  write route, so the panel offers no Select, no Confirm / Not them and no enrollment link, and `confirmed` and
  `remembered` cannot occur there. The memo panel now wraps at phone widths — the Select takes its own line below
  `sm`, and the name is never squeezed to zero — and the shared speaker/participant vocabulary moved to a root
  `speakers.*` namespace, with the confidence's visible number hidden from a screen reader and its sentence read
  in its place.

- **The speaker rail answers its own questions: Confirm, "Not them", and an enrollment link (#1571).** Every
  `auto` match and every suggestion now carries two buttons that write the choice through `PUT
  /v1/memos/:id/speakers` — Confirm names the person, Not them stores a `null` choice that silences that label's
  machine match — and the rail then shows the resolver's answer rather than a local copy of it. A label the
  uploader rejected reads `not them`, never `unknown`, with a line saying the voice match is off for it. A viewer
  who appears in the transcript, whose own profile answers not enrolled, and whose workspace has recognition on
  gets "Enroll voice", a link to their consent screen in Settings → Profile; a guest, another member's row and a
  reader whose profile could not be read get nothing, because per-person enrollment is unreadable by design and
  the uploader cannot enroll anyone but themselves.

- **A memo's rail names who was in the room, and how each speaker's name was decided (#1569).** `GET
  /v1/memos/:id` gains `matches` — the stored `SpeakerMatch[]` behind `speakers`, read once with the same
  membership map and filtered to the workspace's current members, so a row naming someone who has left never
  reaches the page; a memo with no transcript answers `[]`. The speakers section, now titled "Call
  participants", also lists the recording's roster under "Named in the recording" with its source
  (`manual`/`metadata`) and a `member`/`guest` badge, and gives every speaker label a chip: the resolved name
  and its source badge (`auto`, `confirmed`, `remembered`, `metadata`, `suggested`, `unknown`), the cosine to two
  decimals on `auto` and on a below-threshold suggestion, `?` after a suggested name, and the bare label when
  nobody is known. Exact rungs show no number even beside a stored voice row, and the transcript's own labels
  are unchanged.

- **Voice matching now appears in the AI usage log (#1565).** A run that compares a memo's or a note's diarized
  voices with the workspace's voice profiles writes one `speaker-match` row, carrying the seconds of audio the
  local embedding model actually processed and zero tokens or cost — the model runs on the server, so the row
  records work done, not money spent. A run that failed after embedding still writes its row with `ok: false`,
  because that audio was already processed; a run that embedded nothing writes none. Cross-workspace isolation is
  unchanged and now pinned: another workspace's profile, a revoked or deleted one, or a leftover vector whose
  profile row is gone never produces a match.

- **A memo's detail read names who was in the room (#1413).** `memos.participants` stores the roster the recording
  says attended — `{ name, email?, userId?, source, trackKey? }` — and `GET /v1/memos/:id` returns it with
  `external` derived on every read as "not a member of this workspace", so a guest who joins or a member who leaves
  needs no rewrite of the row. The list route omits it, and a memo that named nobody reads `[]`. The roster is set
  through `PUT /v1/memos/:id/participants` (#1414).

- **The uploader sets a memo's participant list (#1414).** `PUT /v1/memos/:id/participants` replaces the whole
  roster — up to 100 people, and `[]` clears it — and answers with what the detail read then returns. An address
  that is a **verified** `users.email` of a member of the memo's workspace becomes `userId`; a guest, an unknown or
  an unverified address stays `external`, a deleted member loses the link on the next read, and a duplicate address
  or folded name collapses to its first entry. A malformed address is refused, never dropped.

- **A memo can arrive as one track per speaker, and its transcript names them (#1415).** `POST /v1/memos` accepts a
  `tracks` manifest — up to 50 entries of `{ key, participantExternalId, filename, sizeBytes }` — as an
  alternative to the single file, never both, and answers with one presigned PUT per track beside the existing
  `upload`. The server derives every object key under the memo's own prefix (`track-<i><ext>`), stores the manifest
  in `memos.tracks` so a retry resumes, and the worker transcribes each track on its own before merging them into
  one chronological transcript whose segments carry the participant's name or, when nobody matches the track's id,
  the track's key. A tracks memo has no single stream: `audioAvailable` is false and `GET /v1/memos/:id/audio`
  answers 410. A mixed recording keeps today's diarization path, and delete and retention purge every track object.

- **A named transcript resolves its speakers into `speaker_matches` (#1416).** `memos.speaker_matches` and
  `notes.speaker_matches` (JSONB, `[]` = no machine answer) store `SpeakerMatch[]` — `{ label, userId, confidence,
  margin, model, evidence, decidedAt }` — beside `memos.speakers`, which stays the uploader's own statement. A Plaud
  import, a roster write and the tracks worker resolve the two exact rungs: a label the track manifest produced is
  `evidence: 'track'`, any other named label is `'metadata'`, and only an exact folded full name matching exactly one
  member becomes a row. An ambiguous name, a name nobody has, a numbered voice and a guest's name produce no row —
  a suggestion at most — and `confidence`/`margin`/`model` are null for both exact rungs. A roster write re-runs the
  rung, replacing the rows it owns while a phase-3 `voice` row survives; `memos.speakers` is never written by a
  machine and the notes column has no writer until phase 3's voice rung.

- **A note's owner sets its participant list, and every detail reads it back checked (#1551).** `PUT
  /v1/notes/:id/participants` replaces the whole roster — up to 40 people, and `[]` clears it — and answers with the
  note's detail. An address that is a **verified** `users.email` of a member of the note's workspace becomes
  `userId`; an unfiled note maps nobody, a guest, an unknown or an unverified address stays external, a duplicate
  address or folded name collapses to its first entry, and a malformed address is refused, never dropped. Every
  detail answer re-checks each stored link against `workspace_members`, so a member who leaves loses `userId` on the
  next read while the stored row keeps it, and `external` is derived, never stored. `NoteParticipant` gains `email`,
  `userId`, `external`, `source` and `trackKey` additively; an old `{ name }` row reads as one external person whose
  `source` is the note's own. The write touches no `speaker_matches`, transcript or `source` — phase 3 owns the note's
  voice rung.

- **A member's voice profile has its table and its vertex, dark (#1553).** `voice_profiles` holds one row per
  (workspace, user) — the pinned `model`/`dimension` pair (`speechbrain/spkrec-ecapa-voxceleb`, 192), the
  `sample_count` of the opt-in, its `consent_version` and `consented_at`, and the `revoked_at` a withdrawal sets —
  and deliberately no `embedding`: the vector is the `VoiceProfile` vertex in ArcadeDB, one per row, whose
  `LSM_VECTOR` index is built at 192 beside the text types' `EMBEDDINGS_DIM` and rebuilt only when that 192 changes.
  Nothing writes or reads either yet: enrollment, the embedding and the purge are phase 2.2 (#1554). The row is
  filed to go with its workspace (`WORKSPACE_TEARDOWN` `workspace`, and its vertices with the workspace graph) and
  with its person (`USER_TEARDOWN` `delete`), and the trusted-operator query cannot name the type — an embedding is
  biometric and an operator SQL read must not expose it. **Operations:** `VOICE_PROFILES_ENABLED` (default `false`)
  is the platform ceiling for voice profiles; nothing reads it until phase 2.2 mounts the enrollment route, so leave
  it off.

- **A member enrolls a voice profile, and the row is the consent record (#1554).** `GET | POST | DELETE
  /v1/me/voice-profile` is the person's own surface in one workspace — no id in the path, so no request can name
  somebody else. `POST` takes one `file` part (30–60 s of speech, 25 MiB cap) and the consent version it echoes;
  duration and signal level are checked before anything is written, and a bad sample is refused with a stable reason
  (`sample-too-short`, `sample-too-long`, `sample-silent`, `sample-clipped`, `sample-unreadable`), as are a stale
  consent version (`409 consent-version`) and a missing file (`400 sample-missing`). A good one upserts the
  `voice_profiles` row on `(workspace, user)` — the pinned model and dimension, the consent version, `consented_at`
  and `sample_count: 1` — stores the sample under `workspaces/{ws}/voice/{user}/{profile}.{ext}` and enqueues
  `{ profileId }` on a `voice` queue; if the object write or the job fails the row is removed again, because a
  profile nobody will embed must not read as enrolled. `DELETE ?mode=withdraw` keeps the revoked row as the record
  and the bare form deletes it; both purge the `VoiceProfile` vector and every version of the sample first. Leaving a
  workspace takes that workspace's profile with it, and both acts are audited (`voice.consent`, `voice.revoked`)
  with never the embedding, the sample or the consent text. Three gates are read on execution —
  `VOICE_PROFILES_ENABLED`, `workspace_settings.voice_profiles` (`'allow'`; it has no writer until 2.3) and the
  person's own opt-in — and either of the first two closes all three routes with a 404. The embedding, the vector
  write and the sample purge after embedding are #1557, and the feature stays off by default.

- **The worker turns an enrollment into a voice signature, and the recording is gone (#1557).** The `voice` queue's
  job decodes the stored sample to 16 kHz mono PCM, splits it in half and compares the two halves' embeddings — a
  sample whose halves disagree is refused (`multiple-voices`) and its row and sample are deleted — then embeds the
  whole sample with the pinned `speechbrain/spkrec-ecapa-voxceleb` graph through `onnxruntime-node`, writes the one
  192-d L2-normalised `VoiceProfile` vertex (delete then create, so a re-enroll replaces and never doubles), purges
  every version of the sample object, and records `voice.enrolled` with the consent version and nothing biometric.
  The graph is built by `Dockerfile.api`'s `voice-model` stage from an export script pinned to the probe's versions —
  never committed, never fetched at runtime — and `POST /v1/me/voice-profile` answers `503 model-unavailable`,
  writing nothing, when the artifact is absent. The job re-reads both workspace gates on execution: a workspace that
  switched recognition off between the POST and the job deletes the row and the sample, while a failed job (a storage
  hiccup, a model that cannot load) leaves both for its retry. **Operations:** `VOICE_MODEL_DIR` (optional, default
  `apps/api/models`) points at the exported graph; `onnxruntime-node` (1.31.1) is a new runtime dependency and the
  image grows by about 84 MB; the new build stage downloads torch, speechbrain and the pinned weights, so an image
  build now needs network access to `download.pytorch.org` and `huggingface.co` — the runtime needs neither.

- **A member's consent screen and the workspace's voice switch (#1555).** Settings → Profile gains the voice card: the
  versioned consent text (`VOICE_CONSENT_VERSION = 'v1'`, en and ru), one 30–60 s recording or upload, the enrolled
  date and sample count, and withdraw-or-delete — re-enrolling shows the text again and asks for a fresh checkbox,
  and a refused sample renders its reason inline. Recording stops every track in its cleanup path and keeps no copy;
  the sample is one multipart request. Settings → Features gains the admin's switch and the enrolled **count**
  (active consents, never who), saved on change, with the notice naming `VOICE_PROFILES_ENABLED` when the server's
  ceiling is off. The pair behind it is admin-only, `GET | PUT /v1/workspaces/:id/voice-settings`: the read answers
  with the ceiling off so the screen can say why the switch is unavailable, and the write refuses `409 ceiling-off`,
  auditing `workspace.voice_profiles_updated` only when the value moved.

- **A diarized label becomes one voice vector, dark (#1561).** The first half of matching: `planSpeakerSamples`
  groups a transcript's segments by label, leaves out the labels with less than `SPEAKER_MIN_SECONDS` of voiced
  audio (the sum of their speech, never the span from first word to last), and plans each surviving label's longest
  turns up to 20 s of audio and eight cuts — trimmed at the cap, returned in time order, overlapping turns clipped
  so one label never yields two cuts over one second. `SpeakerSamplingService.sample(file, segments)` then cuts only
  those ranges to 16 kHz mono PCM with `ffmpeg` — never decoding a whole recording — joins them, and asks
  `VoiceEmbeddingService` for one 192-d L2-normalised vector per label, returned with the planned `voicedSeconds`
  a usage row will bill. A cut that fails, or comes back shorter than the transcript claimed, skips that label
  alone and it stays unknown; a missing artifact or a failing graph throws, because a zero vector would count as a
  match. There is no comparison in #1561 itself and no route: 3.2 (#1563) adds the matcher and the
  `speaker_matches` write. **Operations:** `SPEAKER_MIN_SECONDS` (optional, default `3`) is the least voiced audio a
  label needs before it may be compared at all; it is not the auto-match line (`SPEAKER_AUTO_*` is, 3.2/phase 5).

- **A diarized voice is matched against enrolled members, dark (#1563).** The second half of matching: after a mixed
  memo or an audio note is transcribed, `SpeakerMatchService` samples each unresolved label with
  `SpeakerSamplingService`, compares its 192-d vector against the workspace's consenting profiles through the
  `VoiceProfile` index, and stores one `SpeakerMatch` per label — `{ label, userId, confidence, margin, model,
  evidence: 'voice', decidedAt }` — in `memos.speaker_matches` / `notes.speaker_matches`, in the same write as the
  transcript. The exact rungs run first and a label they resolved is never sampled; a tracks memo never runs it,
  because its labels are exact and its audio is N files. Profiles are read from PG first (current consent, pinned
  model and dimension, owner still a member); the graph query carries the workspace and the profile allow-list
  inside and outside the HNSW walk, and its answer is re-filtered against PG, so another workspace's profile, a
  revoked one or an orphan vector is never served. `margin` is the lead over the next distinct person and `null`
  with one candidate; a below-threshold candidate is still stored, and 3.3's read classifies `auto` vs `suggested`.
  Matching is best-effort — a sampler or graph failure is logged and never costs a transcription that already
  succeeded — and `memos.speakers` is never written.

- **A memo's detail read resolves its stored machine answers in one precedence (#1564).** `MemoSpeaker.source` gains
  `metadata` — a track manifest or a named roster resolved the label — and `auto` — a voice row above both
  `SPEAKER_AUTO_*` lines — read after the uploader's own `confirmed` and `remembered` answers and before a
  suggestion. A `null` choice is still "not them" and silences every machine row for that label; a machine row naming
  a member who has left is dropped on read exactly as a chosen one; and a voice row below either line, or with no
  margin, only fills `suggestedUserId` and never a `userId`. The two lines keep their `1.0`/`1.0` defaults, so auto
  stays off until phase 5's labelled corpus sets them, and an old `confirmed`/`remembered` answer reads as before.

### Changed

- **Notes no longer declare an `artifact` reference kind (#1521).** `NOTE_REFERENCE_KINDS` is `page | url | file`,
  and the feature doc, the read-path comments, the teardown inventory, the schema comments and both web catalogues
  no longer promise a fourth kind. Nothing ever wrote one — the extractor produces `url`, `file` and `page` — so no
  stored row, response or client request changes; `kind` stays a `String` column, with no migration.

- **The MCP memo read answers the participant roster and the speaker confidence the page shows (#1578).**
  `knowledge_get_memo` now describes and returns the detail read whole: the participant roster with each
  person's member-or-guest state and how they got on the list, and one row per speaker label with how its name
  was decided (`confirmed`, `remembered`, `metadata`, `auto` or a suggestion) and the machine match's
  `confidence` and `margin`. The memos doc states the shipped ladder and the two read-time guardrails. No new
  surface and no threshold change: `SPEAKER_AUTO_*` stay `1.0`/`1.0` and auto stays off.

- **Voice matching no longer auto-labels a guest, and stops auto-labelling a recording whose labels clearly
  outnumber its roster (#1576).** A label the participant roster names as a guest — a row with no workspace member
  behind it — is never `auto` and carries no suggestion, because the roster already says who it is; a recording
  whose distinct diarized labels exceed the named roster by more than one suppresses `auto` for every label while
  its suggestions stay. A silent or clipped sample is not compared at all: the enrollment gate's own level lines
  now run on the sampled PCM before the embedding, so such a label stays unknown instead of costing a comparison.
  `SPEAKER_AUTO_*` remain `1.0`/`1.0` — auto stays off, the measured corpus cannot prove the 1% budget — and
  `confirmed`, `remembered`, `metadata` and every other machine answer are unchanged.

### Fixed

- **The editor assistant's truncated chat name can be read in full (#1537).** The panel header's second line still
  truncates, but hovering or tabbing to it opens a tooltip with the whole chat title, so a long name — Russian ones
  especially — no longer leaves its tail unreachable. The tooltip appears only when the line is actually cut off,
  follows the panel as it resizes, closes on pointer leave, blur and Escape, and stays clear of the panel's own
  buttons; a title that fits adds no tab stop.

- **The editor assistant's chat list stays inside its panel.** The list in the `Ctrl/⌘ J` panel now fills the
  panel's width instead of sitting in a fixed 16rem column with a divider beside it; long titles truncate, the list
  cannot be panned sideways, and the row's rename/delete menu stays inside the panel. The `/assistant` page's own
  rail is unchanged. (#1535)

- **The assistant's Источники rail no longer pans sideways, and a source's provenance card opens beside it
  instead of over the list (#1536).** A long page title or web host used to widen a row past the rail's
  column, giving the whole pane a horizontal scrollbar; titles and hosts now truncate inside the row, which
  keeps its two-line shape. Hovering or focusing a row opens the card to the left of the rail — flipping to
  the right only when there is no room, never above or below — so the rows you are reading stay visible. The
  inline source footer is unchanged.

- **A long agent turn's tool list stays on one row (#1534).** The first two calls are drawn inline and the rest wait
  behind a `+N` control: hovering, pressing or reaching it from the keyboard opens every call in execution order —
  its icon, its done-or-failed label, and the arguments the chip used to expose only as a tooltip. A failed call is
  never hidden: it either stays inline or turns the count destructive with a cross, and the panel names it. Zero,
  one and two calls look unchanged.

### Operations

- **#1563 voice matching thresholds.** `SPEAKER_AUTO_THRESHOLD` (default `1.0`) and `SPEAKER_AUTO_MARGIN`
  (default `1.0`) are documented in `.env.example` and `.env.production.example` and group under `memos` in
  the env report with the rest of `SPEAKER_*`. Both `1.0` mean auto off: a match is stored either way, and the
  read that compares `confidence`/`margin` with them is 3.3's, so nothing changes on a running deployment until
  phase 5's labelled corpus sets real values. No migration, no backfill and nothing to roll back.

## [0.65.0] — 2026-12-02

### Added

- **The admin's notes read (#1506, phase 8.3 of voice notes).** `GET /v1/admin/notes` answers how the feature is
  behaving over a window of `hours` (1–720, default 24, echoed back), platform-admin only and never cached: notes
  by `NOTE_STATUSES`, `note-auditor` runs with the empty-audit rate and the nearest-rank p95 duration, failed
  `note_jobs` plus the stage each failed note stopped at, and `note-audit` spend as one `{ micros, currency }` per
  currency — never one sum across them. It reads the tables the feature already writes and carries no note id,
  title, transcript or quote: an aggregate that could identify a note would be the admin bypass *The rule* forbids.

- **Per-person note quotas (#1504, phase 8.1 of voice notes).** Notes now carry three budgets per owner —
  `50` notes per rolling day, `600` recorded minutes per rolling 30 days and `300` `note-auditor` runs per
  rolling day by default — and a call over one is answered `429` with `{ reason, limit, retryAfterSec }` in
  English and Russian *before* anything happens: a refused create writes no note, reserves no recording and
  queues no job, and a refused re-audit queues no pass. A limit belongs to the person, never to a workspace,
  so filing a note neither spends nor refunds someone else's budget. A note's automatic audit is never
  refused by the runs budget — the pass reads the workspaces that fit and records the rest on the note, so a
  partial audit says it is partial. `0` turns a bucket off.

- **The provider card, its test, and the phase's token-leak sweep (#1494, phase 7.5 of voice notes).**
  `/settings/notes` now shows one row per provider the deployment can connect — Zoom and Slack — with a
  connected/disconnected pill, Connect (or Reconnect), Test and Disconnect, in English and Russian, stacked at
  phone width and reachable by keyboard. Connect opens the provider's authorization page in a tab and re-reads
  the status when that tab returns; Disconnect asks first, deletes the grant and flips the row without a reload,
  touching no note; Test calls the two new session routes, `POST /v1/zoom/check` and `POST /v1/slack/check`,
  which read the account back through the stored grant and answer `{ ok, accountLabel, message }` — a refused or
  lapsed token is `ok: false` with one sentence, never a 5XX — so a person can prove the grant still works
  without leaving the app. The card is the only user of the two grants' routes and renders no token, ciphertext,
  account id or file URL. A new spec sweeps both adapters' doors — the answer, the stored note, the queued job
  payload, every log line, the note detail and the check answers — for an `xoxp-`/`xoxb-`/`xoxa-` token, a Zoom
  bearer, the `gcm2$` envelope, a `download_token`, a `url_private_download`, a `permalink` and a vendor file URL.

- **The Slack app and a transcript delivery (#1493, phase 7.4 of voice notes).** A person can now
  connect their own Slack account — a per-person OAuth v2 grant held as a sealed `credentials` row
  (`provider: 'slack'`, `method: 'oauth'`, the account being Slack's `team:user` pair) with
  `GET /v1/slack`, `GET /v1/slack/authorize`, `DELETE /v1/slack` and the public
  `GET /v1/slack/callback` — and their transcripts arrive as notes through one app-level door,
  `POST /v1/slack/events`. That route is `@Public` and absent from the OpenAPI document, and the
  app's Signing Secret is its whole authentication: `X-Slack-Signature: v0=<hex>` over
  `v0:<timestamp>:<raw body>`, constant-time, with a stamp more than 300 s off refused, checked over
  the Events API's JSON *and* a slash command's urlencoded body (the same raw-body hook covers both
  parsers). `url_verification` echoes `{ challenge }` and stores nothing.

  A shared `.vtt` (through the WebVTT reader Zoom already uses, now `notes/notes-vtt.ts`) or a
  `.txt`/`.md` file becomes one note with `source: 'slack'` as the sharer's principal and the file's
  id as `externalId`, so Slack's retry and a re-share answer the first note with no second row, no
  second fetch and no second audit claim. A `/note` command answers Slack's empty 200 within its
  three seconds and creates the note after the acknowledgement; its text over 3 000 characters is
  refused in the reply with the validation message and writes nothing, never truncated. A command has
  no source record — `externalId: null`, deduped only by `X-Slack-Retry-Num` for a retry — so the
  same text sent twice is two notes. The download is `files.info` → `url_private_download` with the
  person's token, bounded by `FETCH_MAX_BYTES` and in memory only: no token, private URL or permalink
  reaches a note, a job payload, a response or a log line. Anyone with no grant, a disabled account
  or notes switched off is answered 200 with nothing, and a shared `mp4`/`pdf`/image is accepted and
  ignored — Slack exposes no audio for a file share, so this path writes transcript notes only.

  **Operations:** three new env vars, all default empty: `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`
  (the app's OAuth credentials — an empty client id leaves connecting an account unoffered) and
  `SLACK_SIGNING_SECRET` (the app's *Signing Secret*, which refuses every delivery, the handshake
  included, while empty). Register `${API_PUBLIC_URL}/v1/slack/callback` as the redirect URL, the
  user scopes `files:read` and `users:read`, `${API_PUBLIC_URL}/v1/slack/events` as the Event
  Subscriptions Request URL (`file_shared`), and the same URL as the `/note` slash command's.
  Without them nothing changes: no route is offered and no delivery is accepted.

- **A Zoom recording with no transcript arrives as audio (#1492, phase 7.3 of voice notes).** A
  `recording.completed` whose files carry no `TRANSCRIPT` file no longer stops at an accepted-and-empty delivery:
  the adapter fetches the recording's `M4A` and runs it through the same `audio` create a person's upload uses —
  the row is reserved, the bytes are PUT to the presigned URL and `finalizeAudio` re-reads the size from the
  bucket, moves the note to `transcribing` and queues its one `transcribe` job, so `NotesProcessor` transcribes
  it exactly as it does an upload. The download is bounded by `MEMO_MAX_BYTES` and read over the response body
  rather than trusted from `Content-Length`, uses the payload's `download_token` when Zoom sent one and the
  grant's access token otherwise with one refresh on a 401, and all of it lives in memory only. The
  owner-scoped `(owner, source, externalId)` read runs before any HTTP, so a repeated delivery answers the first
  note's id, downloads nothing and queues nothing; a recording with neither a transcript nor an `M4A`, a file over
  the cap, an empty body and a download Zoom refuses are accepted with a 202 and one warning, and a failed PUT or
  finalize leaves a `draft` the shipped `POST /v1/notes/:id/audio` and `/:id/audio/finalize` can finish. A
  passcode-protected recording and a video-only (`MP4`) recording are left alone: neither password handling nor
  transcoding is something this repo does.

- **The Zoom event door and a transcript note (#1491, phase 7.2 of voice notes).** Zoom's app-level
  subscription reaches `POST /v1/zoom/webhook` — outside `/v1/notes`, `@Public` and absent from the
  OpenAPI document, with the app Secret Token's signature as the whole authentication:
  `x-zm-signature: v0=<hex>` over `v0:<x-zm-request-timestamp>:<raw body>`, HMAC-SHA256 under
  `ZOOM_EVENT_SECRET`, constant-time, and a stamp more than 300 s off refused. Every failure of the
  credential — an empty secret, a missing header, a bad signature, a stale stamp — is the same 401
  with the same message. `endpoint.url_validation` is answered with `{ plainToken, encryptedToken }`
  and stores nothing. `recording.completed` finds the person by the event's `host_id` against their
  sealed Zoom `credentials` row and writes one note through the same `NotesService.create` the signed
  ingest route calls, as that owner: `source: 'zoom'`, `externalId` the meeting instance's UUID (a
  recurring meeting's second instance is a second note), the topic cut to the contract's 300
  characters as the title, `start_time` as `occurredAt`, the host as the one participant (Zoom names
  no attendee roster in the event), and the VTT of the `TRANSCRIPT` recording file parsed into the
  note's segments with its `<v Name>` speakers intact. The download uses the payload's
  `download_token` when Zoom sends one and the grant's access token otherwise, in memory only:
  nothing secret reaches the note, a job payload, a response or a log line. A replay answers the
  first note's id without a second row or audit claim. A host nobody connected, a disabled or
  switched-off owner and a recording without a transcript are accepted with a 202 and write nothing —
  the audio half is 7.3's. No ingest key is minted for the adapter: the doc's sentence promising one
  is corrected in this release, because a key's secret is shown once and can never re-sign a later
  delivery.

  **Operations:** one new env var, `ZOOM_EVENT_SECRET` (default empty). It is the Zoom Marketplace
  app's *Secret Token*, not the OAuth client secret; the event route refuses every delivery while it
  is empty, the `endpoint.url_validation` handshake included. Register
  `${API_PUBLIC_URL}/v1/zoom/webhook` as the app's Event Subscriptions URL for `recording.completed`.

- **The Zoom grant (#1490, phase 7.1 of voice notes).** A person can connect their own Zoom account to their notes:
  `GET /v1/zoom/authorize` mints a signed state and answers Zoom's authorization URL, the public callback
  (`GET /v1/zoom/callback`) exchanges the code and stores one sealed `credentials` row — `provider: 'zoom'`,
  `method: 'oauth'`, `site: null` — and `GET /v1/zoom` reports whether connecting is offered, whether this person has,
  the account's name and when the access token lapses. `DELETE /v1/zoom` forgets it, idempotently, and never touches a
  note. The grant is per person and never a workspace connection: a note has no workspace, so a shared token would hand
  a personal note to a workspace, and the row stays out of *Connected accounts* exactly as Plaud's sign-in does. Zoom is
  a confidential client, so the token call authenticates with HTTP Basic and there is no PKCE; the state is the CSRF
  guard, bound to the browser that started the flow, and the scopes (`recording:read`, `user:read`) are read from the
  Marketplace app — the authorize URL carries no `scope`. Refresh is single-flight: `tokenFor` hands out a token with
  more than five minutes of life and otherwise takes a 30-second lease, refreshes once and rotates the refresh token.
  `OauthState.workspaceId` in the shared state codec now admits `null` for a flow with no workspace, and `verifyState`
  requires the field to be present rather than truthy; GitHub, Figma and Plaud narrow it back to `string`, so their
  flows are unchanged. No webhook, no recording fetch and no note are part of this: 7.2, 7.3 and 7.5 own those.

- **The specialist handoff (#1478, part of #1461).** An interactive agent that cannot write pages no longer
  dead-ends in prose: `request_agent_mode` gains an optional `agent` — the matrix's handoff target (`author` today) —
  and the chat offers the switch as a button naming that agent. Accepting posts an ordinary Agent turn with
  `agentKey` and the offering message's `handoffFrom`, validated in the thread before the user message is stored (a
  stale or mismatched offer is a 400 `error.assistant.handoffStale`, reason `handoff-stale`). The accepted turn
  carries what the previous agent gathered — the pages it cited, re-read under the caller's current ACL, and its
  tool trace, filtered and capped — wrapped as untrusted DATA in the user turn, never as citations of this turn and
  never in the system prompt. No write tool is added anywhere: the source agent keeps its allowlist, and the
  target's own editor check still runs on its own turn. A write-less agent is offered the switch in Agent mode only;
  the author is never offered a switch to itself. English and Russian copy name the target. No migration.

- **The ingest payload, the participants and the one audit (#1474, phase 6.2 of voice notes).** `POST /v1/notes/ingest`
  now carries the full body: `participants` (`{ name }[]`, each trimmed to 1–200 characters, at most 40; an empty list
  stores none), `projectId` (a project the key's owner can read — the note is filed to its workspace, and a missing or
  unreadable one is the same 400 `error.project.notFound` before any row) and `auditScope` (absent reads as `all`,
  `projects` is normalized exactly as `PATCH /v1/notes/:id` stores it, and `none` is kept so a later re-audit answers
  the shipped 409 `error.note.auditDisabled`). A transcript-only delivery claims exactly one audit in the request that
  created it — the lease and the job row committed together, the enqueue after — while an `audioUrl` delivery is left
  to its transcription settle and a replay claims nothing; a failed enqueue is not swallowed, the outbox relay re-sends
  the queued row. The detail returns `participants`; the library and search hits do not. Because the signed route hands
  its DTO to the shared create, `POST /v1/notes` accepts `participants` and `auditScope` as well, and the note page's
  meta line names the people the source sent, printing nothing when it named none. The migration is one additive
  nullable column and reverses by dropping it.

- **The editor's Markdown view (#1462).** A **Markdown** button in the editor bar swaps the rich editor for the page
  as the Markdown a revision stores — on a new page and on an existing one alike — and switching back re-reads the
  text through `@knowledge/editor-schema`, so a page round-trips through the schema it is written with. Save from
  either view takes the same revision path, unsaved text survives the switch both ways, and the held title heading
  is untouched. Labels and help text in English and Russian. No second dialect, no second storage.
- **Signed external ingestion for notes (#1473, phase 6.1 of voice notes).** `POST /v1/notes/ingest` is the one
  notes route outside the bearer model: a caller signs the raw body with a per-owner, per-source key and the API
  verifies `X-Knowledge-Signature: sha256=<hex>` over `<X-Knowledge-Timestamp>.<body>` within ±300 s, then creates
  the note through the same service path the REST route uses. A `zoom` key cannot write `slack` notes, a body over
  `NOTE_INGEST_MAX_BYTES` is a 413 before any read, and over `NOTE_INGEST_RATE_PER_MIN` deliveries a minute is a 429
  with `Retry-After`. `(owner, source, externalId)` is the idempotency key: a replay answers the same `202` and the
  same `Location: /v1/notes/:id`, writes no second row and queues nothing, while the REST create answers the same
  duplicate with a 409. Keys are minted, rotated and revoked under `/v1/me/notes/ingest-keys` (session only); the
  secret is 32 random bytes shown once and sealed with `SETTINGS_ENCRYPTION_KEY`, and the list carries prefixes and
  last use. `POST /v1/notes` gains the optional `source`/`externalId` its doc row already promised — the shipped
  contract omitted them. The migration is one additive table and reverses by dropping it.

  **Operations:** two new env vars, both with defaults: `NOTE_INGEST_MAX_BYTES` (1048576) and
  `NOTE_INGEST_RATE_PER_MIN` (60). The routes exist only while `NOTES_ENABLED` and the person's own notes switch are
  on; minting needs `SETTINGS_ENCRYPTION_KEY` and fails loudly without it.

- **Notes become writable: create, file, re-audit, retry and delete (#1454, phase 5.3 of voice notes).** `/notes`
  creates a note from a pasted transcript — one segment per non-empty trimmed line, untimed, because a paste has no
  recording to seek — or from an uploaded recording, which runs the memo's reserve → presigned PUT with real
  progress → finalize shape and then lands on the new note, whose page polls while it transcribes. One dialog holds
  both doors, with the title, the optional date and the filing shared between them, and exactly one source reaches
  the API: the body builder refuses both and neither. The detail's actions re-run the audit (disabled only while a
  pass holds its lease; the route's `notAuditable`, `auditDisabled` and `auditRunning` come back as its own
  message), retry a transcription that failed at `transcribing`, file or unfile the note through one workspace →
  project picker shared with the create dialog, and delete it after a confirmation that names it. A filing writes
  `projectId` alone for a project, `workspaceId` + `projectId: null` for a workspace without one, `projectId: null`
  to clear it, and `workspaceId: null` to unfile. `readDurationSeconds` moved to `shared/utils/audio-duration.ts`
  and the memo uploader imports it from there, so both uploaders read a file's length through one implementation.
  No new endpoint, no migration, no env var.

- **The note's own page (#1453, phase 5.2 of voice notes).** `/notes/:id` is the reading surface of one note: the
  transcript on the left with a player while the recording is stored, and a rail of Summary, Audit, Error analysis and
  References beside it from `xl`. A transcript line's time chip seeks the player and the line under the playhead is
  marked; `NoteInfo.audioAvailable` (computed on the read — a key set, not purged, not a `draft`) decides whether the
  player and its chips exist at all, so a pasted note shows no invented timestamps and a purged recording says the
  bytes are gone while the transcript stays readable. The audit block is honest about its four states — no pass has
  read it, a pass is running, the last one failed, or `auditedAt` names the last read — and names the workspaces a
  capped pass skipped. Findings are grouped by workspace (a workspace the reader has left is named as that, never
  invented), each is a claim about one line and links to its page in a new tab, and a `withheld` finding shows only
  its kind and state: the API strips its title, quote and link, and the audit block never fills them in. The stored
  analysis renders its three fields, and each citation jumps to the finding row it rests on; a note with no analysis
  says so instead of drawing an empty card. References render all four kinds with the note's own label, linked only
  when a URL was sent. `segmentAt` and a `useTranscriptPlayback` composable moved to `shared/` and the memo detail
  adopts them, so both pages seek a transcript through one implementation without notes importing the memo module.
  No new endpoint, no migration, no env var.
- **The personal notes library, and the switch that turns it on (#1452, phase 5.1 of voice notes).** `/notes` is a
  top-level route in the shell, outside the workspace tree: it lists every note the caller owns across all filings,
  cursor-paged, with a state filter, an `unfiled` chip (`GET /v1/notes` gains `unfiled`; naming a workspace or a
  project with it is a 400) and search over the owner's own words. A row carries its source, its status — a `failed`
  note names its stage, a `draft` says the upload never finished — and its project's name when the reader can still
  open it, or a neutral “Filed” chip when the name is withheld. The rail row and the pages are the person's, not a
  workspace section: neither route carries `meta.feature`, the rail draws the row only when `GET /v1/me` reports
  `notesEnabled`, and `/settings/notes` writes the per-person `PATCH /v1/me/notes` that decides it. A library that is
  off for this person says so and links to the switch rather than showing a refusal.
- **A note's audit stores its error analysis, and the notes surface is re-runnable over MCP (#1448, phase 4.3 of
  voice notes).** The `note-auditor` now answers `{ wentWrong, cause, fix, segmentIndices }` for a note that reports
  a failure, and the write turns its cited note lines into `{ wentWrong, cause, fix, findingIds }` — the ids of that
  pass's own `note_findings` rows — so an analysis that cites a finding the pass did not store is dropped rather than
  invented, and one left with no citation is absent. Findings stay per workspace; only the analysis is note-level,
  written by the pass in the note's filed workspace (the same one that supplies the summary, else the first pass in
  plan order), and a later pass that answers none clears it. `GET /v1/notes/:id` and `knowledge_get_note` return it,
  re-authorized like a finding: a citation withheld from the reader drops out, and an analysis left with none reads
  `null`. `knowledge_reaudit_note` queues the auditor again for a write key and never for a pinned one (a pass reads
  every workspace its owner can open), and the generated skill names all five note tools. The re-audit route also
  refuses a note whose audit scope is `none` instead of queueing a pass that reads nothing. The migration is one
  additive nullable jsonb column and reverses by dropping it.
- **A note is found by its own words (#1447, phase 4.2 of voice notes).** `GET /v1/notes/search` and
  `knowledge_search_notes` search the owner's notes over the transcript alone — PostgreSQL full-text with the
  `simple` configuration (a note may switch language mid-recording) and `NoteChunk` vectors in the graph, fused with
  RRF — and every hit cites a `segmentIndex` the transcript has plus a snippet of that line: a match made only by the
  transcript's JSON keys, or a vertex naming a line an edit removed, is dropped rather than cited. The pin narrows a
  search exactly as it narrows the list, and `ready` is the only state a reader searches. A transcript create and a
  transcription settle now write the note's chunks (`indexing` in between, never blocking the note on the vector
  store) and a delete removes them. `knowledge_create_note` adds the write door over MCP — from a transcript or an
  `https` recording link, never an `audio` reservation — and the notes guard learns `read`/`write`, so a `read` or
  `capture` key is refused a note the same way `AclGuard` refuses it over REST. Page search and `search_queries`
  still never see a note. The migration is one additive GIN index on `notes.transcript` and reverses by dropping it.
- **A note's mentions become references (#1446, phase 4.1 of voice notes).** A stored transcript is read by code —
  never a model call — for the URLs it says and the file and repo paths it names, and those become `note_references`
  rows: a path is promoted to a page only when exactly one page its owner can open carries it today, so a path two
  readable workspaces both hold stays a `file` and no page is guessed; a link is the note's own text. Mentions are
  deduped by kind and label, capped at 50, and replaced — never appended — inside the note's own create or settle
  transaction, so a retried transcription rewrites its set. A disabled owner does not fail a transcription: the note
  settles and its mentions are written unresolved. `GET /v1/notes/:id` re-checks every page reference against a
  fresh scope on each read — a page the owner can no longer open reads `withheld` with the label kept and no id,
  revision or link — while URL, file and artifact rows read as stored. No env var, migration or contract change.
- **A filed note's audit proposes the pages it disagrees with (#1440, phase 3.5 of voice notes).** A settled
  `note-auditor` pass on a note filed to a workspace and a project opens one merge request per page finding that
  claims the page's text is wrong — a contradiction or a stale reference, and nothing else: `relevant` is agreement,
  a `resource` is a link and a `gap` has no page to rewrite. The request names the kind and quotes the page, never a
  line of the note, because a merge request is readable by everyone who may view the page; the note's own line reaches
  only the model that drafts the rewrite. It opens once per settled set — the latest succeeded pass in each
  workspace, claimed on the run the way a memo's publish is — so a re-audit opens nothing twice, an unfiled note
  opens nothing at all, and a failed re-audit does not shadow the set the last succeeded pass left. A page its owner
  can no longer edit is refused before the drafter is paid for, and a refused proposal leaves the run's Propose
  button usable.

- **A note’s audit becomes something its owner reads (#1439, phase 3.4 of voice notes).** A settled audit cycle now
  writes what its passes found: each workspace’s set is replaced in one transaction — so a re-audit never doubles a
  finding, and a workspace the owner has left loses its set on the next pass — and the note’s recap, `audited_at`
  and the workspaces a capped pass skipped are stamped together, guarded on the lease. `GET /v1/notes/:id` returns
  the references as stored, the findings grouped by workspace and an audit block whose status is derived on every
  read (`none | running | ready | failed`). Every finding is re-authorized against a fresh scope: a page the owner can
  no longer open reads `withheld` with no id, title, quote or link, a page that moved reads `outdated`, and an
  archived one keeps its link. A failed pass writes nothing and the previous set survives; the pass’s model calls
  bill as their own `note-audit` operation, one row per upstream round on the workspace whose budget gated it. A
  `note:` run is owner-or-dev only — a platform admin is refused a note’s audit history, as they are refused the note.

- **A note is audited against its owner’s workspaces (#1438, phase 3.3 of voice notes).** A new read-only built-in
  agent, `note-auditor`, runs one pass per workspace its owner can read — one `agent_runs` row per workspace, each
  under that workspace’s own scope, so no prompt carries text from two of them — and answers findings that code
  validates: a page the pass did not read cannot be cited, a quote must be that page’s text modulo whitespace, and a
  note line outside the query cannot be cited at all; a refused finding is dropped with its reason. The agent is never
  offered as a runnable agent. `POST /v1/notes/:id/re-audit` runs it again — refused for a workspace-pinned API key,
  which would otherwise read another workspace’s pages through the job, and a 409 while a pass is live — and a note
  that finishes transcribing is audited once, automatically. Findings stay on the run for now: persistence, the note’s
  summary and the audit on the read path are phase 3.4 (#1439).

- **A note's recording can fail and age out (#1427, phase 2.4 of voice notes).** `POST /v1/notes/:id/retry` re-runs a
  note that failed at `transcribing` (any other state is a 409, and the old transcript is never touched);
  `POST /v1/notes` takes an `https` `audioUrl` that the worker fetches once through the guarded fetcher into the note's
  own object, under the same byte ceiling and with the link held only by the job that used it; `DELETE` now removes the
  note's jobs and every audio version; and `NoteRetentionSweeper` purges a settled note's audio after
  `NOTE_AUDIO_RETENTION_DAYS` (90 by default, `0` keeps it), leaving the transcript, and drops a reservation that was
  never finalized after a day.

- **A recording becomes a note (#1426, phase 2.3 of voice notes).** A finalized note is transcribed in the worker: one
  guarded claim of the `NoteJob` and the note, one transaction writing the masked transcript, its language and length
  with `ready`, and one `transcription` usage row per attempt that reached the speech server's input — billed to the
  note's owner and, for a filed note, to its workspace. A lost enqueue is relayed by the note outbox; a failure leaves
  the note `failed` at `transcribing` with the server's message and no partial transcript.

  **Operations:** the additive `note_usage` migration makes `ai_usage.workspace_id` nullable — a note with no workspace
  records its spend with no workspace, so it appears in no workspace's usage report. No backfill; survives a rollback.

- **A note can be a recording (#1425, phase 2.2 of voice notes).** `POST /v1/notes` takes an `audio` object instead of
  a `transcript` and answers the `draft` note with a presigned upload URL; `POST /v1/notes/:id/audio` reserves again
  for a note still in draft (a corrected file may even change the format, and the old object is dropped),
  `POST /v1/notes/:id/audio/finalize` confirms the bytes and the note becomes `transcribing`, and
  `GET /v1/notes/:id/audio` redirects to a short-lived read URL — or answers 410 once the audio is purged. The stored
  size is re-read from the bucket, the stored content type is the format's own and never the client's claim, and the
  audio lives under `users/{ownerId}/notes/{id}/`, outside every workspace prefix. A finalize writes the note's
  `NoteJob` row in the same transaction as its status move and enqueues it after the commit; the transcription that
  reads it lands in phase 2.3, so a finalized note stays `transcribing` until then. A body carrying both a transcript
  and an `audio` is refused. Audio over the memo ceiling is deleted and the note stays `draft`, so a smaller file can
  be reserved.

  **Operations:** `NOTE_AUDIO_RETENTION_DAYS` (default 90; `0` keeps audio) is the note's own retention, read by the
  sweeper in phase 2.4. The release adds the additive `note_audio` migration — five nullable/defaulted columns on
  `notes` and the new `note_jobs` table, no backfill — and it survives a rollback.

- **A person's notes are readable over MCP (#1410, phase 1.4 of voice notes).** The `notes` toolset adds
  `knowledge_list_notes` (the owner's library, newest first, cursor-paged) and `knowledge_get_note` (one note with its
  masked transcript as timed segments, wrapped untrusted). Both are reads, offered to a read key too, and offered only
  when `NOTES_ENABLED` and the person's own switch are on: the toolset has no workspace section, so a new `offToolsets`
  filter withholds it and the connection page explains the absence as `person-off`. `knowledge_whoami` now reports the
  toolsets a connection is offered, and the generated skill has a "Your notes" section and a `knowledge-notes` stack skill.

- **A note can be filed to a project and its audit narrowed (#1409, phase 1.3 of voice notes).**
  `PATCH /v1/notes/:id` renames a note, files it to a workspace or to a project the owner can read right now, unfiles
  it (`workspaceId: null`) or clears the project alone (`projectId: null`), and stores its `auditScope` — every
  membership (`all`, which a null scope reads as), only the listed projects, or none. Filing a project files the note
  where the project lives; moving or removing the workspace drops a project that no longer belongs, so the two refs
  never disagree, and a create that names a project applies the same check and files the note there too. A project that
  is missing or restricted away answers one 400 that never confirms it exists; one outside the key's pin or outside the
  owner's memberships is refused with the same 403 any workspace route gives. `auditScope` is stored and read back, and
  used by nobody until the auditor lands in phase 3.

- **A person can keep notes of their own, and nobody else can read them (#1408, phase 1.2 of voice notes).**
  `POST /v1/notes` creates a note from a transcript, `GET /v1/notes` lists the owner's library newest-first with
  cursor paging, `GET /v1/notes/:id` returns one with its transcript, and `DELETE /v1/notes/:id` removes it. The
  transcript is masked before the single write — a spoken password, an email or a phone number is stored as a
  placeholder, and one value said twice keeps one placeholder — so the row and the response never carry raw text.
  A note belongs to its owner: another person's id, an unknown id and a platform admin all get the same bare 404,
  and an API key pinned to a workspace sees only the notes filed there.

  The second opt-in is the person's: `PATCH /v1/me/notes` turns their own notes on or off, and `GET /v1/me` now
  reports `notesEnabled` as the effective answer — the server's `NOTES_ENABLED` **and** their switch. A client reads
  it before offering a notes entry point.

  **Operations:** the release adds the additive `note_settings` migration (one new table, no backfill; it survives a
  rollback). `NOTES_ENABLED` still defaults to off, and every person's switch starts off, so both must be turned on
  for a notes route to exist — with either off, every `/v1/notes` route answers 404.

- **The note row exists — the first slice of voice notes (#1407).** A `notes` table that belongs to a person, not to
  a workspace: `owner_id` is the access rule, and the optional `workspace_id`/`project_id` are filing hints that
  grant nothing, so deleting a workspace or leaving it will not take a note with it. Alongside it, the shared
  `@knowledge/contracts/notes` types the API and MCP phases will speak. Nothing is mounted yet: no route, no service,
  no tool, and `NOTES_ENABLED` defaults to off, so there is nothing to open.

- **A `plantuml` fence draws UML and C4 diagrams (#1388).** Use case, component, class, sequence and the rest of
  PlantUML, plus C4-PlantUML (`!include <C4/C4_Context>`), now render in the read view, the editor, share links and
  both export formats instead of showing as a code block. The official `@plantuml/core` engine (PlantUML compiled to
  JavaScript, MIT since 1.2026.6) is vendored under `apps/web/public/plantuml/` and loaded only by a page that has
  such a fence, so nothing changes for a page without one: no Java, no render server, no request to another origin.
  Creole links in a label stay links, and a diagram with a syntax error leaves its source in place, flagged, as a
  broken mermaid block does. A page torn between mermaid and PlantUML is fine: both draw, and an export waits for
  both before printing.

  Two things an author may notice: the engine is ~3 MB, fetched once per browser on the first diagram (cached
  afterwards like any other asset), and a diagram that needs a bundled library fetches that bundle from this
  deployment — `c4.min.js` is the bundled one, while a sprite library (AWS, Kubernetes…) or a `!theme` outside the
  shipped catalogue draws an error.

- **Gemini CLI and Qwen Code get a committed project file (#1364).** The Connect wizard's `scope=project` now
  writes `.gemini/settings.json` or `.qwen/settings.json` with the key read from `$KNOWLEDGE_API_KEY`, never
  stored. Gemini reads the file only in a trusted folder; Qwen skips MCP in an untrusted one and asks for
  `qwen mcp approve knowledge` once, binding the approval to that config — changing the key returns it to
  Pending. Neither vendor documents header expansion, so the client table cites the loader that resolves it.

### Changed

- **The speech steps behind memos moved into one shared service (#1424).** Cutting, transcribing and stitching a local
  file now live behind `SpeechService`, which the notes phase will call too, so the two features cannot drift apart.
  Internal refactor, no behaviour change: memo transcripts, statuses, error messages and recorded spend stay as they
  were.

### Fixed

- **Deploying the edge Worker no longer hard-codes its origin (#1383).** `deploy/edge/worker.js` carried one `ORIGIN`
  constant, so moving the Worker between the Mac mini Funnel and the retained k3s route took a code edit, and the
  one constant could not describe both. The Worker now reads an `EDGE_ORIGIN` plain-text binding (an `https://` URL
  with trailing slashes trimmed; anything malformed falls back) and `deploy.sh` uploads and validates it, with the
  Mac mini Funnel as the default. New `docs/edge-worker.md` documents both paths. Refs #1383 / #1459.

- **A chat call on gen-api's default model no longer fails (#1384).** gen-api retired `gpt-4-1`, so a provider left
  on the shipped default failed before answering. The default is now `gpt-6-2-sol`, priced against gen-api's own
  billing (636/2282 ₽ per 1M prompt/completion tokens), and the capability rule and tests follow it. Refs #1384.

- **Deploying the edge Worker no longer points production at a dead origin (#1459).** `deploy/edge/worker.js`
  named the retired k3s edge (`edge.tail92dbf3.ts.net`, which no longer resolves), so a deploy from this tree
  would have replaced the working Worker and taken `knowledge.hrustalq.dev` back to Cloudflare Error 1016. It now
  targets `eldars-mac-mini.tail92dbf3.ts.net`, the Mac mini Funnel → Caddy `127.0.0.1:8088` path the deployed
  Worker already uses; the infrastructure doc states that path and marks the k3s shape as retained design.

- **The admin's notes read now honours the feature's off switch (#1517).** With `NOTES_ENABLED`
  off, `GET /v1/admin/notes` answers the same bare 404 every notes route gives instead of a `200`
  full of zeros; with it on, a platform admin whose own notes are switched off still reads the
  aggregate — the report is about the feature's health, not about the caller's library.

- **Deleting a project no longer leaves notes and findings pointing at it (#1505).** A note filed to a project
  carries `project_id` and `workspace_id` as filing hints, and a finding keeps a copy of where its page lived
  when the audit found it; deleting the project left both naming an id that no longer resolves, and moving it
  left them on the old project. A delete now unfiles the notes it held, a move re-files them under the
  destination, and a cascade deletes the findings that quoted the pages it destroyed. A deleted note now
  deletes its own references and findings in the same transaction as the row, instead of leaving them — and
  their quotes — behind for good.

- **A sources panel dismissed with Escape stays dismissed (#1501).** Closing the `+N` sources panel removes the layer
  that covered its control, and the browser reports the pointer as entering that control again at the very point it
  was already at — so a hover re-opened, a quarter second later, the panel Escape had just closed. A hover open is now
  ignored at the point the panel was dismissed from, and re-armed by a pointer that moves.

- **A private draft whose body never reached storage no longer strands its author (#1462).** `POST /v1/documents`
  creates the page before its body is uploaded, so a refused upload left a page that read 200 while its content
  answered 404 — to its own author, because no revision on the default branch was finalized — and there was no way
  back to the text. The editor now takes that page over instead of leaving it behind: the empty revision is claimed,
  the address becomes the page's edit route, and the next **Save** finalizes the same revision with the text still on
  screen.

- **A research-heavy answer's source footer stays on one row (#1460).** The first three citations are drawn inline
  and the rest wait behind a `+N` control: hovering, pressing or reaching it from the keyboard opens the full list in
  a popover that keeps every title, link, citation number and provenance card, and hovering a row highlights its
  marker in the answer. The sources rail is unchanged and still lists everything a thread cited.

- **A memo or note recording longer than 19 minutes transcribes on the speaker path (#1433, phase 2.4/2.5 of voice
  notes).** gen-api's speaker-aware network refuses a request over 1200 s, so pieces are now cut at 1140 s — under the
  limit with the 30 s reach-back counted — and a recording of any length reaches `ready` with speaker labels across its
  seams. Each seam's 30 s overlap is transcribed, and billed, twice, so it lands in the spend: `ai_usage.audio_seconds`
  still records the recording's own length, and the doubled seconds are inside `cost`.

- **The Oh My Pi setup note no longer prescribes a new session (#1365).** Upstream now waits for configured MCP
  servers before headless turns; the workaround applied to 16.3.0 and earlier. Doc 33 links each remaining vendor
  warning to its upstream report.

### Operations

- **#1504 note quotas.** `NOTE_QUOTA_NOTES_PER_DAY` (default `50`), `NOTE_QUOTA_AUDIO_MINUTES_PER_MONTH`
  (default `600`) and `NOTE_QUOTA_AUDIT_RUNS_PER_DAY` (default `300`) are defaulted in
  `apps/api/src/config/env.ts` and grouped under `notes` in the env report; `0` disables a bucket. No
  migration and no settings surface — the windows are counts over `notes` and `agent_runs`, so there is
  nothing to backfill and nothing to roll back.

- **#1490 Zoom grant.** Two env keys, both empty by default and documented in `.env.example`: `ZOOM_OAUTH_CLIENT_ID`
  and `ZOOM_OAUTH_CLIENT_SECRET`. With either unset the feature is off — `GET /v1/zoom` answers `available: false` and
  no authorization URL is minted. Register `${API_PUBLIC_URL}/v1/zoom/callback` on the Zoom Marketplace app and grant
  it `recording:read` and `user:read`; `SETTINGS_ENCRYPTION_KEY` is required too, because the grant is sealed. No
  migration and no table: the grant is a `credentials` row. The env report groups both keys under `notes`.

- **#1407 notes scaffold.** One migration (`20270212100000_notes`): one new table, additive and expand-only — no
  backfill and no foreign keys, so it survives a rollback and the previous release never reads it. `NOTES_ENABLED`
  (default `false`) is the notes ceiling and is documented in `.env.example`; no `/v1/notes` route is mounted yet, so
  turning it on changes nothing.

- **#1437 note audit caps.** `NOTE_AUDIT_MAX_WORKSPACES` (default `10`; `0` audits no workspace), `NOTE_AUDIT_MAX_PAGES`
  (default `60`) and `NOTE_AUDIT_MAX_FINDINGS` (default `20`) are documented in `.env.example` and group under `notes`
  in the env report. Nothing calls the audit planner yet — it arrives with phase 3.3 — and the two cost caps are not
  read at all until then, so the defaults ship off the traffic path.

## [0.64.0] — 2026-11-21

### Added

- **Every AI client that can sign in through the browser now can, from the Connect wizard (#1371).** With
  `MCP_OAUTH_ENABLED=true`, the wizard's key step asks how the client will sign in. *In the browser* is the default
  for Claude Code, Codex, Gemini CLI, Qwen Code, Kimi Code, pi, Oh My Pi, Hermes Agent, Cursor, VS Code, Windsurf,
  opencode, Zed and Claude Desktop. It gives a config with no credential, the client's own sign-in step
  (`codex mcp login knowledge`, `/mcp`, …) and a note for that client. *With an API key* is unchanged. DeepSeek
  Harness and the generic HTTP entry stay key-only: their docs describe no MCP OAuth. The skill step's one setup
  command runs with a **setup key** the wizard mints: it fetches only the skill and capture-kit installers, stops
  working after an hour, and is refused everywhere else, MCP calls included. The check step waits for the client to
  sign in, not for the installer to run. `GET /v1/mcp/setup/install` takes `signIn=oauth` for the same setup by hand.

### Fixed

- **Claude Desktop's OAuth entry in the Connect wizard (#1371).** Its setup command carried no credential, so it
  failed with a 401, and its check step showed the text meant for a server with no sign-in at all.

### Operations

- **#1371 setup keys.** One migration (`20270211100000_install_keys`): a nullable `api_keys.purpose`. It is
  expand-only and survives a rollback; the previous release never reads it. Nothing changes while
  `MCP_OAUTH_ENABLED` is off.

## [0.63.0] — 2026-11-20

### Added

- **AI clients can sign in with OAuth instead of a key (#1352).** With `MCP_OAUTH_ENABLED=true`, a client that speaks
  the MCP authorization flow connects to `/v1/mcp` by opening your browser: Claude Desktop and claude.ai as a native
  custom connector with no `mcp-remote`, or any other client that implements the flow. A consent screen
  (`/oauth/authorize`) lets you narrow the client exactly as a key form does: read-only, read & propose or read & write,
  one workspace or all, chosen toolsets, and an expiry (90 days by default). Each grant is listed beside your keys on
  Connect AI, marked "via OAuth", and is revoked with the same button. The next call after revocation fails.
  Under enforced SSO, a grant counts as the sign-in that approved it: one made through a password or another IdP is
  refused even where keys are allowed, and the session age cap counts from consent. API keys are unchanged.

- **opencode gets a project file (#1351).** The setup command's `scope=project` now writes the server into the
  repository's `opencode.json` (key read through `{env:KNOWLEDGE_API_KEY}`, never written) instead of refusing
  opencode. The snippet keeps opencode's V1 `mcp.<name>` shape, the only one both opencode 1.x and 2.x accept.

### Changed

- **AI clients without the capture kit's hook are told to start a ticket with `knowledge_context` (#1362).** Most
  clients read a skill's description and the server instructions, never the skill body, so Codex without the kit, pi,
  Gemini CLI and Qwen Code skipped the "Starting a ticket" step or called `knowledge_context` without `repo`. The
  `knowledge-core` description now covers starting work on a ticket, and the server instructions name
  `knowledge_context` with `repo` from `git remote get-url origin`. Both appear only where the tool is offered. The skill
  now tells a model whose client loads tools on demand (Hermes, pi) to search for the knowledge tools before it
  calls the server not connected. pi's config snippet keeps `knowledge_whoami` and `knowledge_context` out of its
  tool search (`toolExposure: "direct"`). Installed skills read as stale until reinstalled.

- **The Connect wizard's client notes say what the client checks found (#1351).** Every headless client was run
  against production with the wizard's own output: Claude Code, Codex, Gemini CLI, Qwen Code, opencode, pi, Oh My Pi,
  Hermes Agent and DeepSeek Harness. The notes now name the step each one needs that the config cannot carry, such as
  trusting the folder (Gemini CLI, pi), trusting Codex's hooks per checkout, Hermes' `mcp` extra, or a new session in
  Oh My Pi. Results per client are in doc 33 §Client checks.

### Fixed

- **pi and DeepSeek Harness dropped the `knowledge-qa` skill (#1351).** Its description held ": " unquoted, which a
  strict YAML parser rejects, so those clients loaded 11 of the 12 stack skills. Stack skill descriptions are now
  quoted. Re-run the setup or skill install command to pick it up: the skill's stamp hashes the single SKILL.md,
  which did not change, so an installed stack is not reported as out of date.
- **The setup command for DeepSeek Harness stopped before printing anything (#1351)** with `DSH_HOME: unbound
  variable` when `DSH_HOME` was not set, which is dsh's default (it then uses `~/.dsh`). It now prints the path as
  text, and installs the skill stack into `~/.agents/skills`, which dsh reads, instead of saying it reads no skills.

### Operations

- **#1352 OAuth for MCP clients.** One migration (`20270210100000_mcp_oauth`). It is expand-only and survives a
  rollback: it adds three tables and three nullable `api_keys` columns, and drops `NOT NULL` from `api_keys.key_hash`.
  Off by default. To turn it on:
  1. Set `MCP_OAUTH_ENABLED=true` (needs `AUTH_MODE=api-key`).
  2. Route `/.well-known/oauth-*` to the API **unstripped**. The repo's `Caddyfile` has the line; the homelab ingress
     needs the same, or discovery answers with the SPA's HTML.
  3. Allow Anthropic's egress range (160.79.104.0/21) to reach `/.well-known/*` and `/api/oauth/*` if a WAF sits in
     front.

## [0.62.0] — 2026-11-20

### Added

- **Codex gets the capture kit (#1350).** Until now only Claude Code and Cursor had one. A Codex session depended
  entirely on the skill text to remember to propose what it learned and to call `knowledge_context` when a ticket
  started. `GET /v1/mcp/capture-kit/install?client=codex` (and the setup command and Connect wizard for Codex) now
  installs `.agents/skills/knowledge-capture/SKILL.md`, a hook script and entries merged into `.codex/hooks.json`:
  one capture reminder per session after a file edit, and one `knowledge_context` nudge per ticket read through the
  shell, a tracker MCP tool or the prompt. As with the other kits, the script holds no key and makes no network call.
  **Codex runs a new hook only once you trust it**, so after installing, open `/hooks` in Codex and trust the four
  `knowledge-capture.sh` hooks (the installer says so). The kit is now v5. Claude Code and Cursor kits are unchanged
  apart from the version line, so re-running their installers is optional.

- **An agent says when its installed knowledge skill is out of date (#1349).** The skill is generated per person and
  installed as files, so it went stale silently when the person joined a workspace, a section was switched off, a key
  was narrowed or a release rewrote a playbook. Every skill now carries a short content stamp (the single SKILL.md in a
  new "Keeping this skill current" section, each stack skill in its marker line), `knowledge_whoami` returns
  `skill: { stamp, kitVersion }` for what the server would generate now, and the skill tells the agent to compare the two,
  tell the person once and name the command that refreshes it. A skill installed before this release carries no stamp
  and reads as stale on its first `knowledge_whoami`, which is the point: re-run the setup or skill command once.
  **Settings → AI → Connect AI** shows the current stamp under the setup command. The server version is not part of the
  stamp, so a release that changes no playbook or tool description leaves installed skills current.

- **A repository can carry its own MCP setup (#1348).** Each teammate had to register the server by hand, so a clone
  of a repository that uses the knowledge base was not connected to it. `GET /v1/mcp/setup/install?client=<id>&scope=project`,
  run inside a git repository, writes that client's project-level config (`.mcp.json` for Claude Code,
  `.cursor/mcp.json`, `.kimi-code/mcp.json`, `.pi/mcp.json`, `.omp/mcp.json`) with the key as a reference to
  `KNOWLEDGE_API_KEY`, never the key itself, plus the capture hook, and prints the files to commit. An existing config
  keeps its other servers (merged with `jq`; printed to merge by hand without it). A teammate who clones the repository,
  exports their own key and approves the server is connected. The skill is still installed per person, because it is
  generated for each key. Any other client is refused with the reason (no documented project config, or no way to read
  the key from the environment in one) rather than given the per-user setup. The setup wizard's install step and
  **Settings → AI → Connect AI** offer "For this repository" for the clients that have one. Not yet checked live with
  each client: Claude Code and Kimi ask to approve or trust a repository's server first.
- **One command sets up a coding agent (#1347).** Connecting a client took up to three pastes: the command that
  registers the MCP server, the skill installer and the capture hook installer, repeated on every machine.
  `GET /v1/mcp/setup/install?client=<id>` now returns one script that does all three: it registers the server (it runs
  `claude mcp add` for Claude Code when the server is not already there, and prints the command or config for every
  other client), installs the skill stack or single `SKILL.md`, and installs the capture hook when you run it inside a
  git repository and your key may capture. It reads the key from `KNOWLEDGE_API_KEY`, refuses to start without it,
  never prints it, and running it again reports each step as unchanged. The setup wizard's skill step and **Settings →
  AI → Connect AI** lead with this command; the separate commands are under "Separate commands". The skill and capture
  hook installers now also report `unchanged` for a file that did not change, and a `.claude/settings.json` that `jq`
  cannot parse gets the entries printed instead of a silent skip.
- **Skill commands on the Connect AI page (#1343).** The commands that install the agent skill were shown only at the
  end of the guided setup, so refreshing the skill after joining a workspace, or installing it on a second machine,
  meant walking the setup again. **Settings → AI → Connect AI** now has a "Set up a client again" section; under
  "Separate commands" choose where your client reads skills from (`~/.claude/skills`, `~/.agents/skills`,
  `~/.qwen/skills`, `~/.hermes/skills`, each listing its clients) and copy the single `SKILL.md` command, the skill
  stack installer where there is one, and the capture hook installer for Claude Code or Cursor. The commands read the
  key from `KNOWLEDGE_API_KEY`; the page does not show or create a key.

### Changed

- **Recent pages show each page's state (#1293).** On the workspace home and the project page, a recently updated
  page used to show only a generic page icon and a time, which repeated what the Activity widget beside it already
  said. Each row now has the same marks as a row in the page tree: the lifecycle dot (green when indexed, a pulsing
  amber dot while indexing, red when indexing failed) and, when a page needs a look (outdated, flagged, expired,
  edited since it was verified, or asked to be checked), the verification diamond. `HomeRecentPage` and `ProjectOverviewResponse.recentPages`
  gain `headRevisionStatus` and `verification`.
- **The assistant opens with its conversation already on screen (#1331).** Opening `/assistant` used to paint a
  loading skeleton and show the chat only after the app's scripts had downloaded and hydrated and two requests had
  run in a row: 5.9 s on a slow phone in the lab profile. The server now opens the latest chat (or the `?thread=`
  one) itself and sends its newest messages, markdown, citation chips included, in the page, or the intro when that
  chat is empty. The browser reuses that state instead of asking again. Lab LCP: 1.6 s on mobile (390 px, 4× CPU,
  1.6 Mbps) for both a chat with messages and an empty one, and 156–356 ms on desktop (was 336 ms). Before scripts
  load, the transcript shows its last six messages scrolled to the newest; the rail, composer, streaming, switching
  chats and the mobile chat list behave as before.
- **A member page asks for its own code as soon as the HTML arrives (#1332).** The browser used to learn about a
  route's scripts and the language catalogue only after the app's entry script had downloaded and run, so they
  came in a second, serial wave (from ~3.0 s on a slow phone in the lab profile). The server now lists exactly the
  files its render used as preloads in the page, and they start with the entry (0.2 s). Nothing new is downloaded:
  every preloaded file is one the page fetched anyway. In the lab, desktop hydration is 10–35 ms sooner; on the
  throttled mobile profile, bandwidth is the limit and load times are unchanged. Share links and published sites
  are left as they were: there, the preloads delayed the first paint on a slow phone.

### Fixed

- **The ticket nudge names every ticket a command reads (#1340).** When an agent read two tickets in one shell
  command (`gh issue view 128; gh issue view 131`), the capture hook took only the first. If that ticket had already
  been nudged, it stayed silent, and the agent was never asked to call `knowledge_context` for the second one. The
  hook now reads every `gh|glab|jira issue view` in the command, split at `;`, `&`, `|` and newlines. Each new ticket
  gets its once-per-session nudge, and two new tickets share one nudge that names both. The capture kit is now v4:
  re-run the hook installer (Settings → AI → Connect AI) to update a repository's hook in place.

## [0.61.0] — 2026-11-19

### Changed

- **Search answers faster in large workspaces (#1288).** The semantic half of a search no longer makes ArcadeDB
  collect every chunk of the workspace before it looks for the nearest ones, a cost that grew with the workspace. It
  now reads eight times as many nearest neighbours from the whole index and keeps the ones the reader may see; only
  when too few of them qualify (a small workspace sharing the store, a narrow page allow-list, an old as-of date) does
  it fall back to the filtered walk, which is cheap in exactly those cases. On the dev store's 6,689-chunk workspace,
  over 120 title queries, the vector leg's database time fell from 142 to 11 ms at the median (969 → 24 ms p95), and a
  whole search from 261 to 60 ms (1,301 → 113 ms p95). Results are unchanged: recall@1 43.3% and recall@10 77.5%
  before and after, and the workspace, live/as-of and page-permission predicates apply exactly as before.
- **Indexing a page spends less time in graph bookkeeping (#1289).** After a page's chunks are written, marking the
  new revision live and stamping its valid-time interval used to make ArcadeDB read every chunk in the workspace,
  embeddings included, once per update, so the cost grew with the workspace rather than the page. A page's chunks are
  now found through an index, and only rows whose live flag actually changes are rewritten. On the dev store's
  6,993-chunk workspace, over the audit's ten 4 KB pages, the two steps fell from 541 to 118 ms at the median (2,012
  → 178 ms max) and the whole pipeline from 999 to 716 ms. The same rows end up live and the same intervals are
  stamped (doc 57).
- **Opening the assistant downloads about 185 KiB less script (#1285).** The graph, search and activity views a
  reply can embed now load only when a reply actually contains one, and a C4 diagram's renderer loads only when a
  reply or page has a C4 block. In the lab's 390 px profile a cold `/assistant` load falls from 1,597 to 1,412 KiB of
  script, and the time until its content appears falls from 7.1 s to 5.9 s. Most of what is left is the conversation
  itself: it is still drawn in the browser after the app's code and two requests have finished, not on the server.
  Chats, the composer, citations, feedback, rename and delete work as before.
- **A share link no longer downloads published-site code (#1281).** The public reader now loads only the page for
  what it is showing: a share link gets the share page, a published site gets the site with its search, Ask and tree,
  and the Ask widget gets only Ask. A share's Download dialog loads only on links that offer downloads. Together with
  dropping unused shared definitions from every bundle, a share link's start-up script falls from 534 to 363 KiB
  (20 files instead of 35), a published site's from 534 to 459 KiB, and the member app's from 795 to 768 KiB.
  Shares, sites, the password gate and the widget look and behave as before. `make bundle-budget` now checks the
  reader per view (share 400 KiB, site 505 KiB) instead of the shell alone.
- **Reading a page no longer downloads the editor (#1280).** The page view and a merge request's review canvas draw
  the body with a read-only view built from the same blocks as the editor, so headings, the outline, links, diagrams,
  comment highlights, glossary links and passage links look and behave as before. The toolbar, slash and `@` menus,
  drag handle, uploads and AI suggestions now load only on the edit page, and a comment box's editor loads when one is
  opened. On a 160 KiB test page a read downloads about 132 KiB less script, and the body's interactive view is built
  once the browser is idle instead of during start-up (mobile hydration 491 → 313 ms in the lab). Editing is unchanged.
- **Pages in tree or list view no longer download the graph (#1279).** The graph canvas loads the first time the
  Graph view is shown, behind the same skeleton it already used. A cold tree or list load is about 237 KiB of
  script lighter. The graph view itself is unchanged.
- **The agent picker no longer resolves a provider and model for every agent.** Listing agent names now reads the
  workspace's override rows once even on a cold cache; the offered and complete lists are unchanged. (#1290)
- **One workflow canvas for building, reading and watching (#1246).** The detail page, a run and the wizard's
  preview now draw a workflow with the builder's own canvas, so they show the arrangement the builder saved. Before
  this, every read-only view re-laid the graph out and could look different from the builder. In the builder, the
  step palette, undo/redo and export/import float on the canvas. A step is renamed on its card (double-click or F2),
  and its kind, output, category and next steps are edited in a popover on the step. The drawer keeps only the long
  fields: prompt, template, relation and cap. Adding a step while another is selected places it to the right and
  connects it. A run's canvas shows progress on each step and along the edge into it: a flowing line into a step
  that is working, a dotted warning line into one waiting for review, a solid line once the hand-off is done.

### Added

- **The audit log now covers administration, filters properly and exports (#1251).** Adding, removing or
  changing a member (with old and new role), creating a workspace, switching sections or saving its purpose,
  changing publishing switches, creating or revoking an API key, and changes to AI providers, agents, triggers,
  plugins, skills, styleguides, connectors, workflows, templates and the glossary each leave an audit row with
  who did it, to what, and what moved. Secrets are stripped before a row is stored. Under Security → Audit log,
  an admin filters by category, action, actor, subject, date range and outcome, opens a row to read its
  parameters, and downloads the filtered set as CSV or JSON (up to 10,000 entries). The download is recorded
  too. Page edits stay in the activity feed, as before.

- **Search performance attribution.** `search.executed` and `make backtest ARGS="--report"` now attribute post-join
  time to fusion, community scoring, methodology levels and re-ranking, page grouping and snippets, placement and
  validity, and analytics enqueueing. Timings are collected through reusable method decorators, isolated between
  concurrent searches. (#1291)
- **The configurator links methodologies and copies agents from blueprints (#1314).** A goal such as "set Payments
  up for discovery work" now proposes linking the project to the Discovery methodology. Applying it links the
  methodology exactly as the project settings screen does, including the sections the project lacks on a first
  link, which the proposal lists. A goal that needs an agent a methodology declares can copy that agent into the
  workspace, with its instructions exactly as the blueprint writes them; the configurator never writes an agent's
  instructions itself. The project's maintainer applies a link, and a workspace admin applies an agent. If the
  blueprint or the project changed after the proposal was written, the change is shown as stale and nothing is
  written.
- **The configurator proposes project settings (#1313).** A goal such as "review Payments pages monthly and block
  breaking API changes there" now yields project-setting changes: a project's freshness thresholds, tracker handoff
  rules, breaking-API gate or style lint gate. Each row shows the project's own value today and after, and beside
  each what actually applies and where it comes from (this project, the workspace or the default). A value the
  server's ceiling holds back (`STYLE_LINT_POLICY`, `WORK_ITEM_AUTOCREATE_MAX_PER_TICK`) or a switched-off style
  linter is named, never applied silently. The project's maintainer applies thresholds and handoff rules; the two
  merge gates stay a workspace admin's. An editor without the project's manage grant is refused, and nothing is
  written. The capture parent and the methodology are not proposed.
- **The configurator drafts workflows and page templates (#1312).** A goal such as "when a use-case page is merged,
  draft its test cases" now yields a workflow, compiled before it is offered, and a goal that needs a new page
  template yields one. Applying creates the workflow switched off, so it shows in Workflows waiting for someone to
  turn it on, and creates the template ready to use. An editor may apply a template for one project; a workspace
  admin applies workflows and workspace-wide templates. Both are unavailable while the workspace has Workflows
  switched off, and a name already taken is shown as unavailable rather than failing on apply. A goal whose every
  proposed change is refused no longer leaves an empty proposal in the history.
- **The configurator: describe what should happen and get the setup proposed (#1311).** Settings → AI →
  Configurator takes a goal such as "every Monday at 09:00 digest what changed, review every page merged in
  Payments, check pull requests in the api repository for drift". It proposes the agent schedules, agent triggers
  and repository drift checks that would do it, each shown against what is configured today. Editors can draft a
  proposal. A workspace admin applies all, some or none of its changes, and each goes through the same settings it
  would be made in by hand. Schedules and triggers are created switched off, and whoever turns one on owns its
  runs. A change that is already configured, or that this server switches off, is shown as unavailable with the
  reason.
- **Undo and redo in the workflow builder.** Ctrl/Cmd-Z and Ctrl-Y / Shift-Cmd-Z (or the canvas toolbar) step
  through every change to the graph made in the session: moves, connections, added and removed steps, popover and
  drawer edits, imports and architect proposals. Typing a prompt or nudging a step with the arrow keys counts as one
  edit.
- **Workflow graphs as JSON.** Export a workflow's graph from the builder or the detail page (any member), and import
  one in the builder. An import that is not a graph is refused. One that is a graph but has problems loads as an
  unsaved edit with the problems listed, and Save stays blocked until they are fixed.

### Fixed

- **A long page's outline no longer pushes the rail down as it loads (#1284).** The "On this page" list used to
  appear only after the page body had been drawn, so the verification, overview and other rail cards jumped down
  under it (layout shift 0.21 on desktop), and below `xl` the folded outline pushed the body down (0.035 at 390 px).
  The server now renders the outline from the page's markdown, so it is in place from the first paint. The lab
  measures 0.0001 on desktop and 0 at 390 px on the 160 KiB test page. The outline's entries and where they jump
  to are unchanged.
- **Pages opens straight into your remembered view (#1282).** A reader who left Pages on Tree or List used to see the
  graph's frame first, then a jump to their view once the page loaded (layout shift 0.21 on desktop). The choice is
  now also kept in a `kn_docs_view` cookie, so the server renders that view. Cold loads in the lab show no shift on
  desktop or at 390 px. With no saved choice, or on an `?asOf=` link, Pages still opens on the graph. A choice saved
  before this release carries over and moves into the cookie on the first visit.

### Operations

- `AUDIT_RETENTION_DAYS` (default `0`) sets how many days audit rows are kept. Left unset, nothing is ever
  deleted and existing installs behave as before. When set, the API deletes older rows once an hour, and that
  cannot be undone, so export first if you need the history. No migration.
- Migration `20270209100000_configuration_proposals` adds the `configuration_proposals` table. It is additive and
  safe under a rollback: the previous image ignores the table. Proposals on a server with
  `AGENT_SCHEDULE_ENABLED` or `AGENT_TRIGGERS_ENABLED` off mark schedule or trigger changes as unavailable, so
  turn those on where the configurator should set them up. The configurator uses the `review` route and records
  usage as the `configurator` operation.
- The worker adds a `Chunk (workspaceId, documentId, revisionId)` index to ArcadeDB on boot (#1289). It is built
  once over the existing chunks (60 ms for 7,400 locally) and is safe under a rollback: the previous image ignores
  it. If the boot log shows `DDL skipped` for it, indexing still works, only without the speed-up.

## [0.60.0] — 2026-11-19

### Added

- **What may I do here: `GET /v1/me/permissions?workspaceId=`.** One boolean per action of the new permission
  catalogue (`@knowledge/contracts/permissions`): `platform:admin`, `workspace:create`, `workspace:view`,
  `workspace:contribute`, `workspace:admin`, `workspace:history`, `workspace:publish-direct`,
  `api-test-suites:generate` and `api-test-suites:run`. Each answer comes from the check that enforces the action,
  so API-key narrowing, enforced SSO and the publish mode count exactly as they do on a write. A guest gets an
  answer (mostly `false`) rather than a 403, and a read-only key gets `false` for every write. The web now reads its
  workspace-level edit, comment, admin and capability checks from this answer; nothing it shows changes. (#1296)
- **C4 architecture diagrams.** Write a C4 model in Structurizr DSL inside a ```` ```structurizr ```` fence, or
  insert one with **C4 diagram** from the slash menu or the toolbar. It holds people, software systems,
  containers and components, their relationships, and system context, container and component views. Each block has
  **Diagram** and **Source** tabs. The drawing shows the first view; an element with a view of its own is outlined,
  and clicking it (or Enter) zooms into its containers or components, while the trail above leads back out. Pan and
  zoom work in place with Ctrl and the wheel, a pinch, or the − / + buttons.

  The full-screen button opens the model for exploring on a page and as a **builder** in the editor:
  - drag people, systems, containers and components in from a palette, move them, and drag the dot on an element's
    edge onto another to connect them;
  - edit names, descriptions and technology in an inspector, and open or create the level below;
  - the keyboard does the same (arrow keys, Delete, Enter, ⌘Z).

  Every change is written into the Structurizr text, never regenerated, so comments and styles survive. Positions are
  kept as a `// @layout` comment, which Structurizr's own tools ignore. The full-screen view lives in the URL
  (`?c4=…`), so Back closes it. The public reader explores models the same way. PDF and HTML exports print every
  view under its title, and DOCX keeps the source. Element names and descriptions are searchable like the rest of
  the page. (#1244)
- A workspace **home** at `/`, which used to redirect to the page browser (`/documents` is unchanged). It shows the
  key numbers: pages, verified share, pages needing attention, open merge requests, and, for admins while
  analytics is on, unanswered searches. Each number links to the list behind it. Below them are quick actions (new
  page, import, ask, start a workflow), **Needs you** (merge requests you review and your unread notifications),
  recent pages, the activity feed and running agents. Every number and list covers only pages the reader may open.
  Guests see pages, activity and their own inbox, but not merge requests, agents, health or analytics. A section
  switched off in **Features** drops what it backs. A workspace admin presses **Customize** to hide widgets and
  reorder them for everyone, or to reset to the default layout. The page renders server-side and works without
  JavaScript. Home, the brand mark, sign-in, a workspace switch and a refused section now land on `/`. New routes:
  `GET /v1/workspaces/:id/home` and the admin-only `PUT /v1/workspaces/:id/home/layout`.
  `GET /v1/knowledge-health/summary` adds a `verified` count. (#1243)
- The admin console's **Errors** section lists the errors the platform logged, grouped so a repeat shows once with
  how many times it happened, when it was first and last seen, and which processes and how many workspaces it hit.
  Two errors are the same when they come from the same place and differ only in ids, numbers or quoted values; a
  catch-all like "Unhandled exception" is split by the underlying error's own message, which the row also shows.
  Filter by period (last hour to last 30 days), process, workspace, and message text or a trace id. Opening an error
  shows its trace id (with a copy button), process, route, workspace, user, stack and every field that was logged,
  plus the group's 20 most recent occurrences. Platform admins only, through `GET /v1/admin/errors` and
  `GET /v1/admin/errors/:id`. Errors written before this release show no process. (#1240)
- The admin console's **Users** section lists every account with its status, platform-admin flag, last sign-in and
  the workspaces it belongs to (with roles), filterable by status, role, workspace and name or email. Each account
  has its own page where a platform admin renames it, sets its password, makes or revokes platform admin, disables
  or enables it, and sees and signs out its sessions; its workspace memberships are listed read-only. Every one of
  those writes now leaves an audit row: `user.created`, `user.renamed`, `user.admin_granted`, `user.admin_revoked`,
  `user.disabled`, `user.enabled` and `user.password_set` (never the password itself). `GET /v1/users` adds
  `lastSignInAt` to each user and `workspaceName` to each membership, and leaves out memberships of deleted
  workspaces. The **Accounts** tab is gone from **Settings → Access**; platform admins get an **Accounts** link to
  the console there instead, and `/settings/users` opens the members list. (#1239)
- The admin console's **Monitoring** section shows whether the platform is healthy, refreshing every 10 s while
  open. **Stores** lists PostgreSQL, Redis, MinIO and ArcadeDB, plus OpenSearch and SearXNG when configured, each
  probed with a 2 s timeout, with its latency and why it is down. **Processes** shows how many API, worker,
  learner and git-remote processes are live and which version each runs. The learner and git remote count as
  missing only while their env flag is on. **Queues** shows waiting, active, delayed and failed counts for every
  BullMQ queue; waiting includes a paused queue's jobs. **Background tasks** shows each sweeper's last pass, how
  long it took, and whether it failed or is late (no pass in three intervals). The counts come from
  `GET /v1/admin/health`, platform admins only. A new `GET /healthz` answers `{"status":"ok"}` without touching any
  store, for liveness probes. (#1238)
- The admin console's **Configuration** section lists every environment setting the running API resolved, grouped
  (core, storage, sign-in, AI, …), with its effective value and whether it came from the environment or the
  default. Search covers keys and values, and a filter shows only what the environment sets. Secrets (credentials,
  tokens, private keys, DSNs) show only "set" or "not set": `GET /v1/admin/config` never returns their value, and
  strips the user and password from every other URL. It covers the API process; workers, the learner and the git
  remote resolve their own. Platform admins only. (#1237)
- A platform admin console at `/admin`, a separate app with its own bundle and image (`knowledge-admin`). It uses
  the member app's session, so there is no second sign-in, and anyone signed out is sent to `/login` and brought
  back. Its sections are configuration, monitoring, users and errors, and each one says it is not built yet until
  its own release fills it. Anyone who is not a platform admin, workspace admins included, gets a "Platform admins
  only" page, and the console calls no API but `GET /v1/me` before it decides. Locally, `make dev` serves it on :5174;
  open it at `localhost:5173/admin`, where `/login` works. The old `/admin/users` bookmark now opens the console
  rather than the Accounts tab. (#1236)
- The Pages list sorts by created date, last activity or title, either way round. The sort menu sits beside
  **Filters**, and the order is labelled by column ("Newest first", "A → Z"). The choice is remembered per browser,
  and the page loads already in that order. The date on each row is the one the list is sorted by. The filters
  rail gains **Created by: Anyone / Me / Others**, where the creator is the author of the page's first revision.
  `GET /v1/documents` takes `sort` (`createdAt|lastActivityAt|title`), `order` (`asc|desc`) and `author`
  (`me|others`). Paging stays stable within any sort, and list rows carry `createdBy`. (#1256)
- Every agent run has its own page at `/agents/runs/:id`: the agent, its status, trigger and subject, the model,
  timing, and the tokens and cost billed to it. The run's findings appear there with the same actions as the runs
  list, followed by a step log of each model call, each tool call (its arguments, the pages it returned and the start
  of what it handed the model) and each warning. While a run is going, steps appear as they happen and nothing is
  polled. Steps are kept after the run ends. An editor can **Cancel run** from the page: a pending run never starts,
  and a running one stops before its next step. Agent-run notifications and the runs list now link to the page.
  `GET /v1/ai/agents/runs/:id/steps` (cursor) and `POST /v1/ai/agents/runs/:id/cancel` are new, `agent.run.step`
  and `agent.run.cancelled` join the live events, and run summaries carry `model`. A run that is private to its
  owner (a memo's analysis, a restricted project's check) stays a 404 for everyone else, steps included. (#1247)
- `make backtest ARGS="--report"` lists every API route with its request count, p50 and p95, and, when the API ran
  with `OPS_QUERY_COUNT_ENABLED=true`, how many database operations each request made and the routes making the
  most. Each `http.request` event then carries `queries` and `queryMs`. Search events also record the query-embedding
  time (`embedMs`) and the PostgreSQL permission and trust join (`joinMs`), and the report prints both. The report
  now reads `LOG_DIR` when it is set, as the writers do, rather than always `<repo>/logs`.
  `apps/api/scripts/measure-api.mjs` is a repeatable API session to run before reading the report. The first
  baseline is `docs/performance/2026-11-18-api.md`. (#1242)
- **`/` commands in the chat composer.** Typing `/` at the start of the assistant's message box opens a menu:
  `/new`, `/ask`, `/agent` (editors), `/model`, `/agent-key`, `/skill` and `/page` (each opens its list after a
  space), `/capture` (save the latest reply to the knowledge base, editors) and `/help`. Arrow keys choose, Enter or
  Tab apply, Esc closes. A command sets what the toolbar pickers set and is never sent to the model; a message that
  matches no command is sent as typed. Command descriptions now come from one catalogue shared with Telegram's `/`
  menu, so the wording of `/ask` and `/capture` there changed slightly. (#1249)

### Operations

- Migration `20270208100000_home_widgets` adds a nullable `home_widgets` JSONB column to `workspace_settings`;
  null is the built-in home layout. It is additive and survives a rollback by retag. (#1243)

- New env var `OPS_QUERY_COUNT_ENABLED` (default `false`). Leave it off in production: it wraps every database
  operation to count it. Turn it on for a profiling session together with `OPS_JSONL_ENABLED`. (#1242)

- Migration `20270207100000_ops_events_process` adds a nullable `process` column and a `created_at` index to
  `ops_events`. It is additive and survives a rollback by retag: the previous image neither reads nor writes the
  column. New env var `OPS_EVENTS_RETENTION_DAYS` (default 30): the worker now deletes `ops_events` rows older than
  that once an hour, in batches. Nothing deleted them before, so the first passes after deploy clear the backlog
  over a few hours. Set it in the GitHub production environment only to keep a different window. (#1240)
- Every long-running process (API, worker, learner, git remote) now writes a heartbeat to Redis every 15 s, and
  every sweeper pass, into two hashes: `ops:processes` and `ops:ticks`. The learner did not use Redis before. Where
  a NetworkPolicy limits its egress, allow learner → redis:6379, or the console reports it as not live. The k3s
  liveness and readiness probes can point at `GET /healthz` (homelab repo, tracked on #1274). No migration and no
  new env var; rolling back by retag leaves the two hashes behind, harmless and pruned by nothing. (#1238)
- New image `ghcr.io/hrustalq/knowledge-admin` (static files served by Caddy on :8080, `/healthz` for probes) and a
  `/admin` route in `Caddyfile` to `admin:8080`. Until the homelab manifests gain an `admin` Deployment, Service,
  NetworkPolicy and `knowledge-admin` image entry, `/admin` answers 404 in production and nothing else changes.
  Rolling back by retag drops the console with no state to undo. (#1236)
- Migration `20270206100000_agent_run_steps` creates `agent_run_steps` (cascading from `agent_runs`) and indexes
  `ai_usage(agent_run_id)`. It only adds; the previous image never reads the table, so rolling back by retag is safe
  (runs on the old image simply log no steps). (#1247)
- Migration `20270205100000_document_created_by` adds the nullable `documents.created_by` column, fills it from
  each page's earliest revision, and indexes `(workspace_id, created_by)` and `(workspace_id, title)`. It only
  adds, and the previous image never reads the column, so rolling back by retag is safe. (#1256)

### Changed

- **Page, project and review controls follow the page's own permissions.** An editor on a page restricted to view
  no longer sees Edit, Share, the drift check, verification actions or the branch edit link, and the page-tree row
  shows no menu and cannot be dragged or dropped into; a guest granted edit on a page sees its Edit button, and a
  guest granted view gets the comment box, as the API already allowed. With `history_audience: editors` the history
  widget follows the caller's level on the page. Project name, description, delete and settings, and a merge
  request's approve, merge, update-branch and check-override controls, are decided the same way. The answers come
  from the server: `GET /v1/documents/:id/permissions` (a sibling of the page detail, never cached), a
  `permissions` map on `GET /v1/projects/:id` and `GET /v1/merge-requests/:id`, and an `accessLevel` on every row of
  `GET /v1/documents/tree` and `GET /v1/documents`. Nobody may do anything they could not do before. (#1298)
- **Admin-only settings pages refuse at the door.** Opening Settings → Chat bots, Security, Features or Editing, or
  Analytics, without the workspace admin role now lands on the "no access" page. Before, the page opened with every
  control disabled. Every other control in the web app now reads what the API answered rather than the workspace
  role, so what it shows matches what the API allows everywhere. That includes Settings → Access for a workspace
  other than the active one, which is now judged against that workspace. `GET /v1/projects/:id/settings/access` is
  removed: the project page reads the `permissions` map on `GET /v1/projects/:id` instead, and nothing else called
  it. (#1299)

- **Open tabs follow a role change without a reload.** When an admin changes someone's role, operator flag or
  capabilities, adds or removes them, or flips their platform-admin flag, and when an SSO sign-in or SCIM sync moves
  their membership, that person's open tabs re-read what they may do within a second or two. Controls they lost
  disappear and new ones appear. A tab whose workspace they were removed from starts over at home. The API already
  enforced the new role on the next request; only the UI lagged. The new live event `permissions.changed` reaches
  only the person it names and carries nothing else. (#1297)
- Clicking a page in a graph (the Pages graph, a page's graph widget and its full-screen view) opens the page in a
  side sheet beside the graph instead of navigating away: title, breadcrumbs, verification and the rendered page,
  with **Open page** and **Center graph here**. Clicking another page swaps the sheet; Esc or a click on empty canvas
  closes it. Ctrl/⌘-click and middle-click open the page in a new tab. On a phone the sheet rises from the bottom.
  The knowledge-health preview is the same sheet and now shows the page's breadcrumbs from its ancestors. (#1254)
- Two agent runs no longer work the same page at once. When a sentinel and a cartographer are both started on one
  page, by a trigger or by hand, the second waits as **pending** and starts as soon as the first finishes. It is not
  refused. The runs list shows what it is waiting for ("Waiting for Sentinel to finish working on the same item"), and
  `AgentRunSummary` carries `queuedBehind`. Runs on different pages, and workspace-wide runs such as the curator,
  atlas and digest, still run side by side. A manual run on a single page no longer waits behind a workspace-wide run
  of the same agent, and a scheduled run no longer skips its slot because a trigger is running that agent on some page.
  (#1248)
- A page holds at most one open merge request opened from an agent finding. Proposing a second finding on that page
  answers 409 `agent-merge-request-open` with the open merge request's id, and the finding keeps its draft until that
  one is merged or closed. Before, every finding opened its own merge request, and they collided only at merge. The
  drift, scribe, memo, report and source-change sweepers skip a held finding and log it. It stays proposable by hand.
  (#1248)

## [0.59.0] — 2026-11-17

### Added

- A page whose template puts it at a level of its project's methodology shows that level ("L0 Intent") beside its
  template chip, and so does its search result. (#1266)
- **Settings → Blueprints** shows what a methodology declares: its levels in order, with the templates each covers,
  the agent each brings and the model tier that agent needs, plus the chat guidance for each level (expandable), its
  agents and its workflows. (#1266)
- `GET /v1/projects/:id/levels` returns `agent` per level: the key of the agent a turn at that level runs (the
  methodology's own agent under its stored key, or a built-in agent's key). `agentKey` still carries the declared
  key. (#1266)

### Changed

- In the chat composer, each level in the level picker names its agent. Once a level is picked, the agent chip shows
  that agent instead of "Default". Picking an agent yourself still wins. (#1266)
- Switching a project to another methodology starts with no sections ticked. A first link still starts with all of
  them ticked. The dialog now says that the project's templates, workflows, styleguide, glossary and agents
  change with the switch, shows how many pages sit at a level before and after, names how many sections the button
  will add, and keeps its buttons in view on small screens. (#1266)

### Fixed

- In **Settings → Blueprints**, the page outline no longer drops the title of a section whose children are numbered
  (KDC's "L2 Rules", "Decisions" and "L6 Units" read as missing at desktop widths), and the detail no longer squeezes
  the outline into a narrow column beside the conventions. (#1266)
- The level and agent pickers announce which option is selected to screen readers. (#1266)

## [0.58.0] — 2026-11-17

### Added

- A project can follow a **methodology**: a saved blueprint (or a built-in) linked live from **Project settings →
  Policies → Methodology**. The methodology's templates, workflows, styleguide and glossary terms appear in the
  project without being copied into it, so editing the methodology changes every project that follows it. A
  project's own template, styleguide or glossary term with the same name still wins, and the workspace's apply
  where neither defines one. Before linking or switching, a preview lists the sections of the methodology's page
  tree the project is missing (by title, top level and one level down) and how many pages each of its levels
  would count. Only the sections you tick are created. No page is ever deleted, moved or edited, and unlinking
  returns the project to exactly what it had. Changing the methodology needs a workspace admin or the project's
  maintainer. (#1121)
- Scaffolding a project from a methodology (a blueprint that declares levels, workflows or agents) links the new
  project to it instead of copying its conventions. (#1125)
- Pages in a project that follows a methodology carry their **level**: the level whose templates include the one
  the page was made from. It is derived on read and never stored, so switching the project's methodology re-levels
  its pages without touching them. The level appears on the page (`GET /v1/documents/:id`) and on search results.
  `GET /v1/projects/:id/levels` lists the project's levels in order with the pages at each. A search may name a
  `level` to rank pages at that level higher; nothing is filtered out. (#1126)
- Models can be given a **tier** (small, medium or large) in **Settings → AI → Models**. A methodology's agent may
  ask for a minimum tier. With no model pinned, it runs on the purpose's routed model when that is strong enough,
  otherwise on the cheapest available model that is. If none qualifies it falls back to the usual model, and the
  run records a warning. Agents that ask for no tier resolve exactly as before. (#1127)
- A methodology can bring its own agents. They are listed in **Settings → AI → Agents** marked *Methodology*, under
  keys that never collide with a workspace agent. Their name, instructions and tools come from the methodology, and
  saving it updates them on the next turn. An admin can switch one off or pin a model, but cannot edit or delete
  it. (#1127)
- In a chat about a page whose project follows a methodology with levels, the composer shows a **Level** picker.
  Picking a level makes that level's agent the default for the turn (picking an agent yourself still wins) and adds
  the level's guidance to the instructions. The turn's searches also rank pages at that level higher. The Ask/Agent
  toggle still decides what the turn may do: a level's agent that has write tools is not used in Ask mode. The
  level is remembered by the chat from the next message on. Without a grounding page, or in a project with no
  levels, there is no picker, and the API refuses a `level` with a 400 (`level-unavailable`). Chats without a level
  send the same instructions as before. (#1128)
- Two built-in methodologies. **Knowledge-Driven Construction** works top-down through eight levels, from L0 Intent
  to L7 Code. It brings a section per level, a glossary page, a styleguide, five glossary terms, an agent per level
  group (a large-tier modeller and system designer, a medium-tier contract writer, a small-tier unit writer) and a
  workflow that drafts rule pages from an entity page. **Discovery-first** now has levels too (question, options,
  findings, decision) and a discovery researcher agent; its page tree is unchanged. Research-question pages sit at
  the question level. Projects already scaffolded from Discovery-first are not linked to it. The scaffold wizard
  shows how many levels a methodology has. (#1129)
- Four built-in page templates, in English and Russian: **Intent** (problem, measurable goals, scope, constraints),
  **Business rule** (one invariant with a stable id and Given/When/Then examples), **Quality scenario** (stimulus,
  response, measure, threshold) and **Unit of work** (objective, invariants, contracts, acceptance checks,
  obligations, out of scope). (#1129)
- Methodologies are documented in `docs/features/82-methodologies.md`: how a project's templates, workflows,
  styleguide, glossary and agents resolve through its methodology, how levels are derived, model tiers, the chat
  level picker and the two built-ins. Docs 63, 73 and 76 and the glossary now describe linked blueprints. (#1130)

### Changed

- A blueprint that a project follows can no longer be deleted. The delete is refused with the number of projects
  using it; switch it off (archive) instead, which hides it from pickers while the projects that follow it keep
  reading it. (#1125)
- Workspace rename and delete now live under **Settings → General**, first in the settings navigation, instead of at the foot of **Access → Members**. Existing member-tab links still open Members, and only workspace and platform admins see the controls. (#1257)

### Fixed

- A new AI provider can create its first model and make it the chat, review and extraction default in one save.
  Existing models have a **Make default** action, so getting a provider to do the work no longer requires three
  separate setup steps. (#1258)

### Operations

- Two migrations, `20270203100000_methodology_scope` and `20270203110000_methodology_conventions`, add nullable
  `blueprint_id` columns to `projects`, `page_templates`, `workflow_definitions`, `ai_skills` and `glossary_terms`,
  and re-create the `ai_skills_one_styleguide_per_scope` unique index to include `blueprint_id`. The new index
  accepts exactly the rows the old one did. `20270203120000_methodology_agents` adds nullable `ai_models.tier`,
  `ai_agents.blueprint_id` and `ai_agents.min_tier`. The previous release runs against the migrated schema, so
  code rolls back by retag. (#1121)
- Migration `20270204100000_assistant_thread_level` adds a nullable `assistant_threads.level` column. The previous
  release runs against it, so code rolls back by retag. (#1128)

## [0.57.0] — 2026-11-17

### Added

- The Telegram bot now shows its commands: typing `/` (or tapping the menu button) lists them with a one-line
  description, in Russian or English to match the person's Telegram app, otherwise in the bot's language. A private
  chat lists `/new`, `/unlink`, `/capture`, `/forget` and `/help`; a group lists `/ask`, `/new`, `/capture`, `/forget`
  and `/help`, and group admins also see `/bind` and `/unbind`. Before, the commands were only discoverable through
  `/help`. (#1223)
- Connecting an AI client is now a full-screen guided setup at `/setup/connect` (**Settings → AI → Connect AI →
  Connect a client**). It asks what you do, which tool connects (Claude Code, Codex, Gemini CLI, Cursor, VS Code,
  Claude Desktop, Windsurf, opencode, Zed, and now Qwen Code, Kimi Code, DeepSeek Harness, pi, Oh My Pi and Hermes
  Agent, or any MCP client) and what the agent will do, then suggests the narrowest key
  that covers it. The tool's exact command and config file stay on screen and update as you answer, with the new key
  already in them. The setup installs the skill (and the capture hook for Claude Code and Cursor) and ends by waiting
  for the client's first call, showing **Connected** when it arrives. If no call arrives, it gives a terminal check
  and explains what each reply means (no reply, 401, 403, 404, 405). Every step has a "Something not working?" panel
  with fixes for that step and for the chosen tool, in English and Russian. (#1225)

### Changed

- **Settings → AI → Connect AI** is now where you manage keys: the endpoint, your keys (revoke, last used), what a
  connected client is offered and the llms.txt URLs. Creating a key and copying client configs moved into the guided
  setup. Links that open the page with `?client=<tool>`, including those in a `SKILL.md` already installed, now open
  the setup on that tool. (#1225)
- `knowledge_context` (and `POST /v1/context`) now answers within a larger token budget: 1200 by default, clamped to
  600–4000 (was 600, 200–2000). At the old minimum no page fit at all, and the old default dropped memories or terms
  that had passed every relevance floor; the new minimum always fits all four pages and the default fits a full answer
  of 4 pages, 3 memories and 3 terms. An agent's answer can be up to twice as long as before. (#1211)
- A glossary term now matches its inflected forms, so it is linked in Russian prose without listing every case form
  as an alias: `заморозка выкладок` links `заморозкой выкладок` and `заморозки выкладок`, `Вега` links `Веги` and
  `Вегой` (but never `Вегас`), English words take plural and possessive endings (`deploy freezes`, `Orion's`), and the
  words of a term may be split by spaces or hyphens (`code freeze` = `code-freeze`). The same rule decides what a
  reader sees linked, which AI-suggested terms count as grounded, and which terms `knowledge_context` offers for a
  ticket. Code-like and case-sensitive terms (`.env`, `C++`, `@Access`, `customer_id`) still match exactly as written.
  Pages may show more glossary links than before. (#1210)

### Fixed

- An agent mentioned in a page or merge-request comment answered without project memory: nothing was recalled before
  the reply and nothing was retained after it, in restricted and unrestricted projects alike, and its skills were
  matched against an empty question. The reply read its own still-empty placeholder as the question. It now uses the
  comment that mentioned the agent, so a mention reply recalls from and retains into the page's project bank under the
  rules of doc 80. (#1208)
- On a phone or tablet the page tree's ⋯ menu (New child page, Move to…, Export…, Access…) was hidden until hover, so a
  page could not be moved from the tree by touch. It is now always shown where there is no hover, with a 44px touch
  target, in both the navigation drawer and the Pages tree view; a swipe that starts on a row now scrolls the tree
  instead of starting (and cancelling) a drag. Desktop is unchanged. (#1031)
- On a phone or tablet the "+" that starts a comment on a line of a merge request's Changes diff was invisible (it
  appeared only on hover) and 20×16px. It is now always shown where there is no hover, 24px square on touch, and
  screen readers announce which line it comments on. Desktop is unchanged. (#1032)
- On a phone the activity feed (Settings → Activity, and the activity widgets on pages and projects) drew a row's page
  title over the next row when its action was long, most often in Russian. The action now shortens with an ellipsis
  beside the time, so every row keeps to two lines. Desktop is unchanged. (#1033)
- In the editor on a phone or tablet, the panel colour switcher and the two/three-column switcher were hidden until
  hover, so touch users could not change them. They are now always shown there with 24px targets; the panel swatches
  sit on their own row at the panel's foot. Desktop is unchanged. (#1034)
- The editor's slash (/) and @-mention menu could open past the right edge of a phone, or behind the on-screen
  keyboard. It now stays inside the visible screen and scrolls when the room is short. (#1035)
- Import → Review: on a phone the action row no longer cuts Discard off the right edge; the buttons wrap. (#1036)
- Side sheets (page preview in Knowledge health, search, connector runs and others) can be closed by touch: the
  close button has a 44px touch target. Desktop is unchanged. (#1037)
- A long URL or unbroken token in a comment wraps inside its thread card instead of being cut off at the edge.
  (#1038)
- Pages → Tree view on a phone: titles from the third level down no longer shrink to nothing; the creation date and
  the draft badge's word give up their room below 640px. (#1039)
- A profile's activity list no longer pushes the page sideways on a phone: each row is two lines, the action beside
  the time and the page title under it. (#1042)
- Knowledge health on a phone: the page title column stays pinned while the table scrolls sideways, so each state
  can be matched to its page. (#1043)
- A page mention with a long title in an assistant answer wraps on a phone instead of pushing the conversation
  sideways. (#1044)
- Settings on a phone: the section strip scrolls the current section into view instead of always starting at
  Profile. (#1045)
- Notifications: the header buttons wrap on a phone instead of scrolling the page sideways (most visible in
  Russian). (#1050)
- On a phone, "Open in a larger view" on a page's rail widget opens full screen, rail widgets no longer squeeze
  their content into a short inner scroll, and the revision list hides its hash, message and parents columns. (#1054)
- API reference on a phone: an operation's entity key truncates inside its card instead of overflowing it and hiding
  the copy button. (#1055)
- Editor on a phone: the formatting bubble over a selection fits the screen; its status colours move to the
  toolbar's More menu below 416px. (#1056)
- A long URL or token inside a panel wraps instead of pushing the whole page sideways (editor and read view).
  (#1057)
- Editor on a phone: the toolbar fades at the edge that has more buttons, so More and Insert can be found by
  scrolling the row. (#1059)
- New page from template on a phone: the dialog no longer bleeds past its edge, and a chosen template's form gets
  the whole pane, with Back to the list. (#1060)
- Knowledge health below 1280px: the bulk action bar stays at the top of the screen while rows further down are
  selected. (#1064)
- AI → Web access on a phone: the "Try a URL" field takes a full row at a readable size, like the Add domain field
  (#1081). (#1068)
- AI → Usage on a phone: the range and group-by buttons wrap instead of pushing the page sideways (Russian). (#1069)
- A long project name wraps on the project page on a phone instead of being cut to one line. (#1072)
- The import stepper and the new-project Structure step fit a phone screen instead of being a few pixels wider than
  it. (#1073)
- The navigation drawer on a phone uses most of the screen width instead of the desktop rail's 256px, so deep page
  titles have room. (#1074)
- At tablet widths the breadcrumb keeps the current page's name visible instead of collapsing it to nothing. (#1075)
- Analytics lists and merge request cards show titles on up to two lines on a phone instead of cutting them to a few
  words. (#1077)
- A page's "On this page" contents list never appeared, and a link to one of its sections (#heading) did not jump
  there: headings were read before the page body had drawn. The list now shows whenever a page has more than one
  heading, a #section link lands on its heading, and on a phone or tablet the list is offered as a folded "On this
  page" block above the text instead of under it. (#1053)
- On a phone or tablet, focusing a search box, filter, comment composer, the editor body or a settings field no
  longer makes iOS Safari zoom the page and leave it scrolled sideways: every text field is 16px on a touch screen.
  Desktop sizes are unchanged. (#1048)
- Small buttons and checkboxes are easier to hit on a phone or tablet: comment Reply / Edit / Delete (now spaced
  apart), checkboxes, dialog close, the merge request sidebar pencils, filter clears, Copy, search Filters, the page
  tree and revision pickers, activity-heatmap days (24px; the year scrolls), and the editor toolbar, selection bubble,
  resize handles and task checkboxes. The workflow builder shows its disconnect control without hover. Desktop is
  unchanged. (#1049)
- Opening an address that does not exist shows a "Nothing lives at this address" page with a link back to the pages,
  instead of an empty screen. (#1051)
- Knowledge health on a phone: the preset filters are one scrolling row and the owner and sort pickers share a line,
  so the page list is on screen when the page opens instead of below the fold. (#1065)
- Assistant on a phone or tablet: each chat in the list shows its ⋯ menu (rename, delete), opening the chat list no
  longer pops the keyboard up over it, and tapping a numbered source under an answer opens its card (with an Open page
  link) instead of leaving the chat. A chat opened from a link now loads the chat list too, which stayed on
  placeholders before. (#1066)
- Assistant on a phone (keyboard open, or in landscape): the breadcrumb row that only repeated "Assistant" is gone
  below 1024px, giving the conversation that height back. (#1067)
- The Pages graph on a phone: the controls start as one Filters button and the graph uses the whole canvas, instead
  of most of it sitting under the controls panel. (#1052)
- Editing on a phone or tablet: the page can no longer slide sideways under the closed assistant panel, which cut
  off the toolbar, title and text on the left with no way to swipe back. (#1058)
- Settings pages with a list and a detail (projects, docs, templates, blueprints, workflows) on a phone: the list
  takes at most 40% of the screen, and picking an item scrolls its details into view instead of changing nothing
  visible. (#1071)
- The navigation drawer in phone landscape (or at large text sizes) scrolls, and the project and page list keeps a
  usable height instead of a one-row window. (#1041)
- Choosing another project in the phone navigation drawer keeps the drawer open on that project's pages, instead of
  closing it. (#1076)
- Settings at 1024–1279px wide (a tablet in landscape, a small laptop): the AI sections, projects, docs, templates,
  blueprints and workflows lists sit above the content instead of squeezing it into a narrow column beside three
  navigation columns. (#1046)
- Reading a page, a merge request or a project at 1024–1279px wide: the side panel moves under the content instead
  of leaving the text a column narrower than on a phone, and the editor's assistant opens over the page there rather
  than squeezing the text. (#1047)
- Wide settings tables on a phone (members, accounts, AI feedback) keep the person's name (or the time) in view
  while you scroll to the row's actions, so Disable or Revoke admin is never tapped on an unnamed row. (#1070)
- Editing in phone landscape (or with the keyboard up): the top bar and breadcrumb row step aside, leaving the
  editor's own bar and the formatting toolbar, so about 100px more of the page is on screen. (#1062)
- Language and theme moved from the top bar to Profile settings, and both follow your device unless you choose:
  Language has Automatic (your browser's language), Theme has System, Light and Dark, and System switches with the
  device. The top bar keeps every control on screen at large text sizes. (#1040)
- Editing on a phone or tablet: the toolbar's ⋯ menu has Move block up, Move block down, Duplicate block and Delete
  block for the block you are typing in. The block handle that showed up off-screen on touch is gone. (#1063)
- Workflow builder on a phone or tablet: while editing, the workflow list steps aside and the canvas fills the
  screen, so the page no longer scrolls under a canvas that swallows the swipe. The breadcrumb leads back to the list.
  (#1061)
- Revisions on a phone: each revision is a compact two-line row that fits the panel, and a person's working branch
  shows as "Draft" with their avatar instead of a long draft/… identifier (also in the desktop table). (#1054)

### Security

- Share links and published sites no longer load a page's external images straight from their hosts, so an anonymous
  reader is no longer a tracking-pixel target. Each external image now loads through the API, by a URL the API signed
  when it served the page (`GET /v1/public/images`). An unsigned or altered URL is refused, so the route is not an
  open relay. Public pages now send `img-src 'self' data: blob:` plus the storage origins in their
  Content-Security-Policy. An image that was never written into the page does not load at all. (#1146)

### Operations

- Signed image URLs use a key derived from `SETTINGS_ENCRYPTION_KEY`. Without that key, each API process signs with
  its own random key: after a restart, or across several API replicas, a cached published-site render shows broken
  external images until the page is re-rendered. No new env var, no migration. (#1146)
- Press **Test** on each Telegram bot in Settings → Chat after deploying, so a bot saved before this release
  registers its command menu. Bots saved or re-enabled later register it on their own. (#1223)

## [0.56.0] — 2026-11-16

### Added

- `knowledge_context` (MCP, core toolset) and `POST /v1/context`: what the workspace already knows about a ticket, as
  pointers inside a token budget (600 by default, `budget` held to 200–2000). Up to four pages (title, trust status,
  one excerpt of at most 200 characters; outdated and expired pages flagged and ranked below verified ones), up to
  three glossary terms the query names, and up to three memories from the project banks of the projects the repo's git
  remote (`repo`) resolves to through codebase / markdown-git connectors, each marked unverified. Items that do not fit
  are dropped whole; when nothing clears a relevance floor the answer is one line, `empty: true`. `exclude` skips ids an
  earlier call showed. No model call. (#1194)
- Usage analytics → Agents shows ticket context: injections per day, median answer size in tokens, how often nothing
  relevant was found, and the share of handed-over pages the same key opened within two hours. (#1195)
- The capture kit (v3) also nudges the agent to call `knowledge_context` once per ticket: in Claude Code when it reads a
  ticket (`gh|glab|jira issue view`, a Jira/Linear/GitHub issue MCP tool) or is given a ticket key or URL in a prompt,
  and in Cursor when it reads one through a tool. The hook still holds no key and makes no network call. Re-run the
  installer to update an installed kit; it keeps your own hook entries. (#1196)
- The generated skill has a "Starting a ticket" step, so Codex, Kimi and any other MCP client call `knowledge_context`
  first on a ticket; Connect AI shows it beside the capture kit. A credential not offered the tool gets the skill
  unchanged. Feature doc [81](docs/features/81-ticket-context.md). (#1197)

### Changed

- The Search tab of usage analytics, and `knowledge_list_search_gaps`, no longer count ticket-context calls as
  searches; they have their own numbers under Agents. (#1195)

### Operations

- Migration `20270202100000_search_query_result_tokens` adds a nullable `search_queries.result_tokens` column. Additive:
  the previous release runs against it, and a rollback needs nothing. (#1195)

## [0.55.2] — 2026-11-16

### Fixed

- In Ask mode, an answer written alongside the Agent-mode switch or a form question is no longer dropped. v0.55.1's prompt
  change was not enough: models (especially in Russian) wrote the answer in the same step as offering the switch, and only
  the closing "the button is above" sentence reached the reply. (#1186)

## [0.55.1] — 2026-11-16

### Fixed

- Touch text selection now offers Comment and Copy link on page and merge-request review canvases, so phone and tablet readers can start anchored threads without mouse events. (#1030)
- Tall dialogs and confirmation alerts now stay within a phone's dynamic viewport and scroll internally, keeping their titles, close controls and actions reachable. (#1181)
- The new workflow wizard opens again instead of failing during page rendering. (#1182)
- Model replies now come in the language the request names (`?lang=`, the `kn_lang` cookie or `Accept-Language`), the
  same language as API errors. They used to follow only the account's saved language, so a client asking in English got
  English errors but Russian answers from the assistant, agent runs, memory reflect and mental models. A request that
  names no language still gets the saved one; the web app is unchanged. (#1185)
- In Ask mode, a message that asks a question and also asks for a change now gets the answer as well as the Agent-mode
  button; the reply used to describe only the button. (#1186)
- Assistant turns now write to project memory for people who already have personal agent memory. Any personal memory
  used to count as recalled, so every turn of theirs stayed personal-only; now only a memory relevant to the question
  does. Agents are also no longer handed unrelated memories as context. (#1187)

### Operations

- New optional env `MEMORY_RUNTIME_MIN_SEMANTIC` (default `0.4`, measured on bge-m3): the cosine a memory needs before
  an assistant turn or agent run is handed it. Deployments on another embedding model may need their own value; `0`
  restores the previous behaviour. No migration. (#1187)

## [0.55.0] — 2026-11-16

### Added

- Agents can now retain all successful outcomes, only durable knowledge, or nothing, with independent personal and
  project memory policies. Recall remains available when retention is off. (#1156)
- Memory banks now support shared, per-tag, combined and custom observation scopes, targeted consolidation, document
  scope updates, and ordered per-scope consolidation strategies through the unmodified Hindsight client. (#1157)
- Memory recall can now rerank fused candidates with an optional cross-encoder, return normalized reranker/final scores,
  and filter them inclusively with `min_scores`; deployments without a reranker keep the existing RRF behavior. (#1158)
- Memory banks now support named global or tag-scoped reflect directives through the unmodified Hindsight client. Editors
  can manage and activate them; reflections report exactly which rules were applied without exposing personal or restricted
  project banks. (#1159)
- Memory banks now store refreshable mental models: curated, evidence-backed answers with official-client CRUD, history,
  structured output, full/delta refresh, scoped schedules, and reflection provenance. Failed refreshes preserve the last
  good answer, and models never become Knowledge pages automatically. (#1160)
- The official Hindsight client can now manage documents, chunks, tags, observation lifecycle, aliases, bank templates,
  asynchronous file retain, transfer archives and bank audit logs. Unsupported routes have explicit documented 404
  behavior, and all new paths retain personal-owner, project-ACL and workspace isolation. (#1161)
- Agent memory keeps to its audience: background runs no longer recall or retain personal memory, an assistant answer
  is copied to a project's memory only when every reader of that project could have seen what it drew on, and the bank
  ids the runtime uses (`agent:…:user:…`, `project:…`) can no longer be created or aliased through the memory API.
  Uploaded files are masked before they are stored, and memory uploads are refused before the body is read unless the
  caller may write. (#1155)
- Every write to a memory bank is now on the audit trail — retain, settings, aliases, documents, observations,
  mental models, directives, templates, transfers, file uploads, memory-tool and graph edits, and the bank page's
  deletes and promotions — by REST and MCP alike, so the Hindsight `/version` reports `audit_log: true`. Each row names
  the bank, the actor and the ids involved, never memory text. Recall, reflect and the agents' own per-turn retention are
  not audited. (#1168)
- Mental-model ids are unique per bank instead of across the whole installation. (#1155)
- Every background agent now draws on project memory, including the ones that call the model directly (linter,
  atlas, auditor, arbiter, reviewer, archaeologist, tester and the sentinel's code reading). A run with no note recalls
  on the titles of the pages it is about instead of not recalling. Agent replies to an @mention in a discussion recall
  the page's project memory, and are remembered there when the page is restricted by nothing but its project.
  Workflows and the glossarist deliberately stay without memory. (#1167)

### Fixed

- Memory review findings (#1166): tag-scoped reflect directives now match as the Hindsight server matches them (for
  `all`, a directive must carry every requested tag; an untagged reflect gets only untagged directives); deleting a
  memory marks the bank's mental models stale; a retain with a very large tag set no longer fails on the scope index;
  a document update that changes nothing writes nothing; a filtered document listing reports whole documents, as the
  document read does; a `min_scores.final` floor no longer lets unreranked rows through; and restoring or cloning a
  project bank needs manage rights on that project, as binding one does.
- Memory file uploads and transfer archives no longer pass through the database: the bytes go to object storage, the
  operation keeps only their key, and an upload is deleted as soon as its operation settles or is cancelled. Archive
  downloads redirect to a short-lived storage URL. A transfer that runs longer than `MEMORY_OPERATION_TIMEOUT_MS` is
  no longer started a second time while it is still running, and a restore or clone retried after a lost worker
  replaces its own half-built bank instead of failing. (#1165)
- Once an assistant turn draws on the asker's personal memory, a draft or an attachment, later turns in the same thread
  are no longer copied to the project's memory: an answer can repeat what an earlier one was told. Agents on the
  `durable` memory policy now keep only the durable facts of an outcome, dropping status updates and chatter that came
  with them. (#1169)
- Background agent runs recalled and retained no memory at all: the memory service was never injected into the
  agent worker, with no error. Runs now use it as documented. (#1167)
- Chat harvests now keep glossary terms in the thread’s spelling when decisions and answers are written in the
  asker’s language, instead of dropping the terms as ungrounded. (#1163)

### Operations

- The memory review migration adds a nullable column, swaps the observation-scope unique constraint for an index on a
  hash of the tag set (one immutable SQL function, `memory_tag_set_key`) and drops an unused index; it is safe for a
  code rollback. (#1166)
- The memory archive migration moves export archives to object storage: it drops existing archive rows (exports a client
  can run again) and fails any queued file or import operation whose bytes were still inline. Restoring the previous
  image needs no database step. (#1165)
- The assistant-thread migration adds one nullable column and marks every existing thread as carrying private input,
  so continuing a thread started before this release retains to personal memory only. It is expand-only and safe for
  a code rollback. (#1169)
- `MEMORY_RERANKER_SCORE` (`logit` default, or `normalized` for endpoints that already return 0–1 scores) is new and
  optional. The mental-model key migration is a primary-key swap on a small table; a code rollback past it needs the
  previous key restored by hand. A bank created through the memory API under a reserved runtime id before this release
  is ignored by the runtime until it is deleted. (#1155)
- The management-API migration adds alias/archive tables and nullable operation results only; it is expand-only and safe
  for a code rollback. Transfer downloads use the existing memory worker and database, with no new service or env var. (#1161)
- The mental-model migration is expand-only and safe for a code rollback. Automatic refreshes of one model are at least
  `MEMORY_MENTAL_MODEL_MIN_REFRESH_INTERVAL_SECONDS` apart (300 by default; a model's `min_refresh_interval_seconds`
  overrides it) and spend the bank creator's AI budget. (#1160, #1166)
- Optional memory reranking is configured with `MEMORY_RERANKER_PROVIDER=openai-compatible`, `MEMORY_RERANKER_BASE_URL`,
  `MEMORY_RERANKER_MODEL` and optionally `MEMORY_RERANKER_API_KEY`; timeout and candidate caps default to 5000 ms and 50.
  The base URL includes `/v1`, and the API appends `/rerank`. No reranker is required by default. (#1158)

## [0.54.1] — 2026-11-14

### Fixed

- The API image builds again. v0.54.0's failed at its build-time import check, which ran under the production
  `AUTH_MODE` refusal from #1131 with no `AUTH_MODE` set, so v0.54.0 never deployed. (#1151)

## [0.54.0] — 2026-11-14

### Breaking

- `POST /v1/chat/link` no longer links the messenger account. It returns the account, the bot and a six-digit
  `proof`; the account is linked when that number is sent to the bot from the private chat the link came from.
  `HTTP` **Migration:** show `proof` to the person and tell them to send it to the bot themselves; read the link
  from `GET /v1/me/chat-identities` afterwards. (#1104)
- MCP tools that return page text (`knowledge_search`, `knowledge_get_document_content`, `knowledge_get_document`,
  `knowledge_get_draft`, merge-request reads and diffs, graph and relation reads, template reads and more; the full
  list is in `test/mcp-page-text.spec.ts`) now answer with one line of plain JSON — ids, cite labels, trust status,
  counts, dates — followed by the titles, snippets, markdown and diffs inside one `<documents>` block that marks
  them as data. `MCP` **Migration:** parse the first line as JSON for ids; read page text from the block, or merge the
  two as `readPageText` in `apps/api/src/common/page-text.ts` does. A result with no page text is the JSON line
  alone. (#1136)
- Creating or editing a connector whose URL carries a login (`https://user:token@host/…`) is refused with 400
  `error.connector.urlCredentials`: connector settings are shown to every member who can see the connector, so a
  token there was readable by all of them. `HTTP` **Migration:** remove the login from the URL and paste the token
  as the connector's credential. Connectors saved that way before keep running until they are next edited. (#1114)
- The MCP resources `knowledge://documents/{id}.md` and the workspace and project `llms.txt` now return their text
  inside one `<documents>` block that marks it as data, as the page-text tools already do. `MCP` **Migration:** read
  the text from inside the block, or use `readPageText` in `apps/api/src/common/page-text.ts`. (#1141)

### Changed

- The address a request is counted and recorded as is now the right-most `X-Forwarded-For` entry that is not a
  private address, rather than the first one, so a client can no longer choose its own address for rate limits
  and audit rows by sending the header itself. An inbound `X-Request-Id` is kept only when it is 8–64 letters,
  digits, `-` or `_` (a UUID fits); anything else gets a fresh id. (#1112)
- A custom agent with no tool list no longer gets MCP plugin tools; an empty list now means the built-in tools only.
  To keep a plugin's tools, name them (`mcp__<slug>__<tool>`) in the agent's tool list. (#1141)
- "New workspace" is offered only when the API would allow it (signup open, or a platform admin), and `GET /v1/me`
  carries `canCreateWorkspace`. (#1140)

### Fixed

- A share link's token no longer appears in logs: the API's and the web app's request logs, error records and the
  Caddy access log now mask the token in `/v1/public/shares/<token>/…` and `/s/<token>/…`. A malformed cookie no
  longer fails the request with a server error. (#1112)
- API and git remote responses no longer say they run on Express, and every API response tells the browser not to
  guess its content type. (#1114)
- A page can no longer give instructions to the coding agent reading it over MCP: page text in MCP tool results now
  arrives marked as data, as it already did for the assistant. Results are about the same size as before. (#1136)
- Over git, a clone or fetch now follows the workspace's history setting: when history is kept to editors, a viewer
  (or a read-only key) can no longer clone. Pushing a new top-level page now needs edit on the project, as creating
  it in the app does. A pushed file larger than a page may be is refused before it is read. Merging a merge request
  by pushing a merge commit now lands only what merging it in the app would; a merge commit that changes the
  reviewed text, or leaves it out, is refused, and a conflict resolved locally is pushed to the merge request's
  branch first. (#1107)
- A key that may only capture memories can no longer overwrite or delete them: a retain under a `graph:` or `file:`
  document id is refused, and writing a file over an existing one needs an editor. (#1108)
- One editor, connected repository or remote host can no longer exhaust the server's memory with a single large
  file: uploaded page bodies, slide decks, Word documents, repository archives, Drive files, web-source pages, design
  renders and search bodies now stop at a size limit instead of being read whole first. A bad page size or tree depth
  on the documents list is no longer an error, a code search with a runaway pattern stops after two seconds, and an
  avatar upload id must be the one the upload step returned. (#1109)
- The outbound address filter now also refuses multicast, reserved, benchmarking and protocol-assignment ranges and
  IPv6 forms that carry an IPv4 address (6to4, Teredo). Slack and Teams replies no longer follow a redirect. (#1110)

- Linking a Telegram, Mattermost or Time account can no longer be done for you by someone who sends you their link.
  Confirming on the web now shows a six-digit number that you send to the bot from your own private chat with it;
  five wrong numbers spend the link. You get a notification whenever an account is linked to you. Buttons on
  Mattermost and Time messages now work only in the channel they were posted in and for 30 days; buttons posted
  before this release stop working. (#1104)
- Page text, titles, comments, attached files and plugin results can no longer pass themselves off as instructions
  to the assistant or the agents by closing the block that marks them as data. The current page, applied pages and
  attachments now reach the model beside your question rather than among its instructions. (#1102)
- A QA server run no longer stores, shows or sends to another host a value captured from a request a stored secret
  was filled into, whatever the capture is called. (#1103)
- With open web access, the assistant fetches a web address with its query only when you typed it or a web search
  returned it; any other address loses its query and must be short. An agent with a tool list no longer gets MCP
  plugin tools it does not name, and chat bots are never offered them. (#1105)
- A signed agent webhook resent with a new delivery id no longer starts a second run. Stored credentials are now
  bound to the row they were saved in, so one copied elsewhere does not decrypt there; existing credentials keep
  working and are re-sealed the next time they are saved. An AI key that no longer decrypts is shown as such on the
  provider and calls go without it, instead of quietly switching to the server's key. (#1106)
- Text a model wrote no longer loads anything from another site by itself. In assistant answers, agent replies in
  threads, workflow drafts, merge requests an agent opened and a published site's Ask answers, an external image
  now shows as a link you can choose to open, other media is dropped, and a diagram cannot fetch remote styles.
  Images attached to pages still show. The member app now sends a first Content-Security-Policy: forms may only
  post to the app, the page base cannot be changed, embedded objects load only from the app (and its file storage),
  and the app cannot be framed. (#1099)
- Setting up a connector no longer keeps the pasted token or webhook secret in the browser's storage. A setup you
  resume asks for the token again. Signing out now also removes an unfinished connector setup and every page edit
  not yet published from this browser. (#1101)
- A page title containing `` $` ``, `$'` or `$&` no longer breaks the app for everyone who can see it in the sidebar.
  The server used to expand those patterns when it built the page, which duplicated the document and stopped the app
  from loading its state. (#1100)
- Comments, merge-request descriptions, assistant answers and shared pages can no longer carry a stylesheet, a form,
  form controls or inline styles. These used to survive the sanitizer, so one comment could restyle or hide parts of
  the app, or place an invisible button that posted to another site. A diagram keeps the width set for it. (#1098)
- Live updates stop when access does. An open live connection is checked again every 30 seconds, so signing out,
  revoking a key, a disabled account or removal from the workspace ends it within one check. The live socket no
  longer accepts an API key or session token in its address; it takes the single-use ticket the web already uses, or
  a header. (#1097)
- A workspace's directory sync (SCIM) can no longer sign someone out everywhere. Without a domain the workspace has
  verified, deactivating a person ends only the sessions that workspace's own single sign-on opened. (#1096)
- Connecting GitHub, Figma or Plaud now finishes only in the browser that started it, signed in as the same person,
  so an authorization link forwarded to a colleague cannot store their account as yours. A single sign-on link
  likewise completes only in the browser that began the sign-in. (#1095)
- When single sign-on or directory sync first links an account whose address was never confirmed, whoever registered
  that address first loses their password, sessions, API keys and linked chat accounts, and the address counts as
  confirmed. Directory sync can move an address only to another domain the workspace verified. (#1094)
- The API no longer starts with `NODE_ENV=production` and `AUTH_MODE=none` unless `AUTH_ALLOW_NONE_IN_PRODUCTION=true`.
  Password-reset and confirmation tokens are returned in the response only with the new `AUTH_ECHO_TOKENS=true`
  (development only; refused in production), no longer whenever `NODE_ENV` is unset. (#1093)
- Forgot-password, reset-password, email confirmation, signup and change-password now have rate limits.
  Change-password, signing out one of your sessions, editing or removing a connected account and linking a chat
  account now need a signed-in session, not an API key, and a key limited to one workspace cannot create another.
  Sign-in takes the same time whether or not an address is registered. (#1092)
- A profile is visible only to people who share a workspace with that person, and whether they are a platform admin,
  have a password or have an API key only to themselves and platform admins. The add-member picker finds an account
  only by its full email address, except for platform admins, and with signup turned off only a platform admin can
  create a workspace. (#1091)
- Several smaller surfaces now check the page they act on. Acting on an agent's finding re-checks the page it cites
  (or where its draft would land) at the moment you act. Editing or revoking a share link needs edit on its page, an
  ingestion job is readable only by people who can read its page and branch, and a profile's open-work counts leave
  out pages the reader cannot open. "Save to knowledge base" on an assistant reply now follows the captures switch,
  and an MCP tool that names a memo, page or run in another workspace is refused. (#1090)
- A memo's analysis is now as private as the memo. Other members no longer see its summary or drafted pages in the
  agent runs list or the run page, cannot act on its findings, and a memo's draft can no longer be published
  directly as a page; it opens as a merge request. (#1089)
- Moving a page under another page, or into another project, now needs the same access as creating a page there. An
  editor can no longer move a page into a restricted area they cannot open, which used to hide it from everyone,
  themselves included. (#1087)
- A restricted project no longer shows its name, description or release tags to members without access, in the
  activity feed, live updates, the release tag list, the graph timeline or over MCP. After a page or project is
  deleted, its activity is shown only to workspace admins, so a deleted restricted project leaves nothing readable
  behind. (#1088)
- A workflow run follows its source page's permissions. Starting one needs edit on the page, and a run on a page you
  cannot open no longer shows in the run list, opens, or takes review actions, in the app or over MCP. (#1085)
- An import in progress belongs to whoever uploaded it. Other members can no longer open its staged text, submit it or
  discard it (a workspace admin still can), and the "parsed" and "failed" notices go only to the uploader. Importing
  into a project or under a page you could not create a page in is now refused, as creating the page directly is.
  A file named `parsed.md` no longer has its upload overwritten by its own parse. (#1086)

### Security

- Production dependencies updated to releases without known high or critical advisories on paths the app uses:
  the MCP SDK, undici, zod, Nest and its Express adapter (multer), the web server's express, compression and
  axios, DOMPurify and vue-i18n, plus their transitive packages. (#1111)
- Members denied a restricted project no longer see its connectors' names in the activity feed or in live run
  frames, nor `capture.approved` frames about it. A memo's or a restricted project's agent run is announced only to
  the person who started it. (#1140)
- A learning can no longer cite a finding of an agent run its author may not read, and a learning's evidence from
  such a run is counted, never named. (#1140)
- Adding, changing or removing a project's glossary term now takes edit on that project, from the glossary routes
  and from a finding's "Add to glossary". Workflow pages, and the draft pages the component, ticket and memo
  sweepers propose, are checked against where they land when they are written, not only when the run started. (#1140)
- SCIM no longer links an existing account whose address was never confirmed unless the workspace has verified that
  domain (409, no membership). The email-first sign-in page no longer offers a provider for a domain its workspace
  never proved. (#1140)
- `POST /v1/auth/resend-verification` answers 429 past 3 a minute per account or 10 per address. Signing in to a
  disabled account now takes as long as a wrong password. Live update streams close when their credential cannot be
  re-checked (database unreachable) or when the person lost platform-admin rights; the web client reconnects. (#1143)
- A replayed GitHub or repository webhook delivery is ignored for 90 days, so it can no longer restart agent runs,
  overwrite newer ticket state or queue a drift check of an old commit. (#1143)
- Relation extraction, the assistant's review and suggest, `global_overview` and the curator, cartographer, digest
  and arbiter agents now pass page text and titles to the model as untrusted data. A page can no longer close its
  untrusted block with a zero-width or fullwidth spelling of the closing tag. (#1141)
- The five-attempt cap on the chat account-linking number now holds when several wrong numbers arrive at once. (#1141)
- Share links and published site pages send `X-Content-Type-Options: nosniff` and a Content-Security-Policy
  (`base-uri 'none'`, `form-action 'self'`, a narrow `object-src`, `frame-ancestors 'none'` except the Ask widget's
  own embed list). Glossary definitions and the source-recipe preview render as untrusted, so a remote image in them
  shows as a link. Signing out also clears try-it values (third-party API tokens and passwords) and project and
  workflow wizard drafts. (#1142)
- `GET /v1/connectors` no longer returns a login embedded in a connector URL saved before such URLs were refused.
  (#1142)
- An external image in a page, comment or glossary card no longer loads from its own host in the reader's browser:
  the member app fetches it through the API (`GET /v1/image-proxy`, signed-in readers only), so whoever wrote the
  markdown cannot log who read it. The proxy refuses private addresses and anything that is not an image, sends the
  host no cookie or referrer, and serves SVG inert. The member app's Content-Security-Policy now carries `img-src`
  (the app, attachments, and the third-party avatars and Figma thumbnails its own screens show). Share links and
  published sites still load page images directly. (#1133)

### Operations

- Migration `20270124100000_chat_link_proof` adds four columns to `chat_link_codes` (nullable, or with a default);
  rolling back leaves them unused. No new env vars. Link codes confirmed before the upgrade but not yet used need
  confirming again. (#1104)
- New env vars, all with defaults and none required in production: `REVISION_MAX_BYTES` (52428800: the largest page
  body finalize or a git push accepts), `ARCHIVE_MAX_INFLATED_BYTES` (536870912: what a slide deck, Word document or
  repository archive may inflate to, and what a repository download may weigh) and `FETCH_MAX_BYTES` (10485760: the
  largest embed render read from Figma). No migration. (#1107, #1109)
- The deploy workflow refuses a tag that is not `vX.Y.Z`, runs every action from a pinned commit and checks
  kubeseal against its published sha256. A changed `deploy.yml` can be held by GitHub until approved on the run.
  Dependabot now opens weekly grouped update PRs into `dev` (npm, GitHub Actions, compose images). Repository
  settings this repo cannot set: enable Dependabot alerts, add a tag ruleset restricting who may create `v*`, and
  give the `production` environment a required reviewer. `scripts/env-to-github.mjs` now files any URL carrying a
  login as a secret. (#1111, #1113)
- `docker-compose.yml` (development) publishes its datastores on `127.0.0.1` only; reach them from another
  machine through an SSH tunnel. `docker-compose.prod.yml` and the Dockerfiles pin their base images by digest.
  The Caddyfile's access-log filter changed (synced to the cluster with the release). No new env vars, no
  migration. (#1112, #1114)
- `AUTH_REQUIRE_VERIFIED_EMAIL` now defaults to `true` when `NODE_ENV=production` and the line is missing (an
  explicit `false` still wins). Production sets it explicitly, so nothing changes as deployed. (#1143)
- On first boot the API re-seals every legacy `gcm$` secret envelope to its row (`gcm2$`) and logs
  `Legacy secret envelopes: N re-sealed, M unreadable under this key`; a non-zero `unreadable` means rows sealed
  under another key, already unusable. Redis now keeps one small `kn:wh:*` key per webhook delivery for 90 days, so
  GitHub's "Redeliver" on a delivery that already succeeded does nothing. No new env vars, no migration. (#1141,
  #1143)
- A connector still holding `https://user:token@…` keeps syncing, but its edit form now shows the URL without the
  login and saving drops it: move the token into the connector credential and rotate it, since every viewer of the
  connector list could read it until this release. Dev compose pins `mailpit` and `keycloak` by digest. (#1142)
- New env vars, both optional with defaults: `IMAGE_PROXY_ALLOW_PRIVATE_URLS` (API, `false`; set `true` on a
  self-hosted deployment whose pages hotlink intranet images, which otherwise stop loading) and `CSP_IMAGE_ORIGINS`
  (web, empty; space-separated origins the app's own screens show pictures from, such as a self-hosted GitLab's or
  Jira's account avatars, which otherwise appear broken). No migration. (#1133)

## [0.53.2] — 2026-11-13

### Changed

- A workspace AI provider (or the workspace's own AI settings) that sets a base URL now needs its own API key. Without
  one it dials with no key instead of borrowing the server's `ASSISTANT_API_KEY`, which is now sent only to the
  server's own endpoint. Changing a provider's base URL or provider type clears its stored key unless a new key is
  saved with it. A base URL on a private network, or over http, is refused unless the server allows it (see
  Operations). (GHSA-7hf4-5chc-29gr)
- Single sign-on links or creates an account only for an address on a domain the provider's workspace has verified
  under Security → Domains. A domain already on a provider's list that is not verified stays there but signs nobody
  in, and the provider list marks it as needing DNS proof. Only a platform admin can change the domains of a
  platform-wide provider. SSO no longer links a platform administrator's account by address; they sign in with
  their password. (GHSA-xj6f-x636-xrx8)
- Connecting a GitHub App installation, or pointing a connector at one, needs your own GitHub account to reach that
  installation. Coming back from GitHub's install page without a connected GitHub account now goes on to connect
  it first; the installation then appears under "available" in the repository picker. (GHSA-52pw-fwcw-7mmf)

### Fixed

- The Add domain field in AI web access stays full-width and readable on narrow screens instead of collapsing to a sliver. (#1081)

### Security

- Four advisories are fixed: a workspace admin could have the server's model API key sent to an address of their
  choosing (GHSA-7hf4-5chc-29gr), could sign in as an existing account through an SSO provider they configured
  (GHSA-xj6f-x636-xrx8, when SSO is on), and could bind another organisation's GitHub App installation
  (GHSA-52pw-fwcw-7mmf); and the assistant could run a tool it had not offered, including write tools in Ask mode
  (GHSA-q976-7233-2h43). Upgrade, then check the AI providers and SSO providers your workspaces use (see Changed).

### Operations

- `AI_PROVIDERS_ALLOW_PRIVATE_URLS` (default `false`) lets a workspace's AI provider base URL point at a private or
  loopback address, or use http: a self-hosted Ollama or LiteLLM configured in AI settings. `ASSISTANT_BASE_URL` is
  always allowed and needs no flag. Set it to `true` only if a workspace provider dials such an address. No
  migration.

## [0.53.1] — 2026-11-13

### Fixed

- AI usage no longer lists system work, such as memory consolidation, under "dev (AUTH_MODE=none)" on a server
  where people sign in. Those calls now show as "system". (#1023)
- A memory bank no longer translates what an agent retains. Facts were written in the language of the person
  whose key retained them, and observations were always written in English. Both now keep the language of the
  text they come from; reflect still answers in the caller's language. Facts already stored stay as they
  are. (#1022)

### Changed

- A page whose frontmatter fence names a language other than YAML (`---js`, `---coffee`) now shows that block as
  part of its body instead of reading it as frontmatter. A template saved that way is refused.
  (GHSA-qw3q-w6h2-9f7v)
- An attachment block keeps its link only when it points at one of the page's attachments, and an embed item links
  out only over http or https. A raw `<object>` written into a page is no longer rendered. A drawing element whose
  colour, size or shape is not one the editor writes is drawn with the default style or left out.
  (GHSA-gvrv-7g78-f9p6, GHSA-qmpf-jh26-7cfm)

### Security

- Five advisories are fixed: page frontmatter could run code in the API and worker (GHSA-qw3q-w6h2-9f7v), a drawing
  block (GHSA-qmpf-jh26-7cfm) and attachment or embed links (GHSA-gvrv-7g78-f9p6) could run script for a reader, a
  git push could pass options to git (GHSA-4xqc-5p3w-3v95), and `knowledge_get_embed` returned the embeds of a
  revision of another page (GHSA-4m3x-rcfg-892m). Upgrade; nothing else to do.

## [0.53.0] — 2026-11-13

### Added

- **Memory banks.** An agent can keep what it learns between sessions in a memory bank and read it back at once,
  without a merge request: a memory is a row the agent wrote for itself, readable only through its bank, never a
  page and never in page search. The API speaks [Hindsight](https://github.com/vectorize-io/hindsight)'s wire
  (OpenAPI v1.2.1) for banks, `retain` (sync and async, with operations), `recall` and `reflect`, so the official
  Hindsight clients connect with `https://<host>/api` as their base URL and an API key pinned to one workspace.
  Every other Hindsight route answers 404. Off by default; see Operations. (#986)
- An MCP endpoint per memory bank, `https://<host>/api/mcp/{bank_id}/` (or `/api/mcp` with an `X-Bank-Id` header),
  with the tools `retain`, `sync_retain`, `recall` and `reflect`. A read-only key is offered only the last two.
  The platform's own endpoint `/api/v1/mcp` and its tools are unchanged. The same tools also answer at
  `/api/mcp/{bank_id}/hindsight`; any other name there is a 404. (#992, #1007)
- `https://<host>/api/mcp/{bank_id}/graph` serves the nine tools of the MCP reference memory server
  (`@modelcontextprotocol/server-memory` 2.1.1) over a bank, with the same names, schemas and answers, so a client
  set up for that server can point at a bank instead of a local file. Entities and relations are rows of the bank;
  each observation is stored as a memory, masked like any retain, so `recall` finds it. A read-only key gets only
  `read_graph`, `search_nodes` and `open_nodes`. `read_graph` and `search_nodes` return at most
  `MEMORY_GRAPH_READ_MAX_ENTITIES` (500) entities and say when they cut. (#1008)
- Storage for Anthropic's memory tool (`memory_20250818`): `POST https://<host>/api/v1/default/banks/{bank_id}/memory-tool`
  takes the raw `tool_use.input` and returns `{content, is_error}`, so an SDK memory handler is one HTTP call. The
  same six commands (`view`, `create`, `str_replace`, `insert`, `delete`, `rename`) answer as one MCP tool named
  `memory` at `/api/mcp/{bank_id}/files`. The answers are the SDK's own strings. Files live in the bank, masked on
  write and held to `MEMORY_RETAIN_MAX_CHARS`. `recall` finds what they say, and their text is never consolidated.
  Every path must stay under `/memories`. A read-only key can `view` and nothing else. (#1009) If the search index
  for a file cannot be written (for example, no embedding provider yet), a background sweep writes it later. A
  renamed file is re-indexed the same way, and a Hindsight clear leaves the files searchable. On a bank's page, a
  memory that is part of a file opens that file instead of offering delete. (#1018)
- A `memory` section under **Settings → Features**, and two built-in agents: `memorist`, which splits what an
  agent retains into facts when a model is routed at extraction (otherwise the text is stored as written), and
  `reflector`, which answers a reflect. (#987, #988, #991)
- **Memory observations.** A bank folds the facts it holds into observations in the background: one statement, the
  facts that support it, a quote from each and a proof count. A later fact refines an observation and the earlier
  wording is kept; deleting a fact removes it from the evidence, and an observation left with none is deleted.
  `recall` returns observations with `source_fact_ids`, honours `prefer_observations` and `include.source_facts`,
  and `GET`/`PATCH …/banks/{bank_id}/config` (`enable_observations`, `reflect_mission`, the disposition traits) and
  `POST …/consolidate` answer as Hindsight's do. Runs only while a model is routed to the new `consolidator` agent
  (purpose extraction), within a daily cap per bank; see Operations. (#993)
- **Settings → Memory banks.** Admins switch the `memory` section on or off there, everyone sees the banks they may
  read with their size and last write, and how to point a Hindsight or MCP client at them. A bank's page lists its
  facts and observations; an editor can delete one, delete the bank after typing its id, bind it to a project
  (which then decides who can read it, and needs the right to manage that project), and **promote** a memory to a
  page: it becomes a capture, so a merge request someone reviews, whose origin names the bank. The memory stays in
  the bank. The section is not shown while the server has memory off. (#994)
- A memory bank's page has two more tabs: **Entities**, the knowledge graph an MCP client wrote through
  `/mcp/{bank_id}/graph`, with each entity's observations and relations; and **Files**, what Claude's memory tool
  wrote, by path, each opening to its text. Both are read-only, with delete for editors, and show everything as
  plain text. **Settings → Memory banks** now lists every way into a bank: the Hindsight base URL, the three MCP
  endpoints, the memory tool endpoint with a handler to paste in TypeScript or Python, and the `mcp-remote` config
  for clients that start only local servers. (#1010)

### Fixed

- An agent run or a workflow step whose worker died could not be picked up again, and **Retry** on a failed
  workflow step did nothing: the retry was refused when it was queued, and the run stayed "queued" with nothing
  working on it. Both are queued again. (#997)
- A release, even a hotfix, made the cluster download most of each image again (about 330 MB for the api image),
  so a fix took 45 minutes to roll out. Image builds now reuse the previous release's layers, and ffmpeg and git
  are installed below the application code, so a code-only release ships only its own changes. (#995)

### Operations

- `MEMORY_ENABLED` (default `false`) switches memory banks on for the server. Off, every memory route answers 404
  and no memory table is written; a workspace can also switch its `memory` section off. Seven more values tune it,
  each with a default: `MEMORY_RETAIN_MAX_ITEMS`, `MEMORY_RETAIN_MAX_CHARS`, the per-key rates
  `MEMORY_RETAIN_RATE_PER_MIN`, `MEMORY_RECALL_RATE_PER_MIN` and `MEMORY_REFLECT_RATE_PER_MIN` (a request over
  the rate is a 429), `MEMORY_OPERATION_TIMEOUT_MS` and `MEMORY_OPERATION_RETENTION_DAYS`.
- Three migrations add `memory_banks`, `memory_units`, `memory_unit_entities` and `memory_operations`. They only
  create tables, so the previous release runs against the migrated database and a rollback needs no step.
- The worker creates the `MemoryUnit` vector type and its index in ArcadeDB when it starts. Until a worker of
  this release has started once, a retain answers 503 and says the index is missing.
- `MEMORY_CONSOLIDATION_DAILY_CALLS` (default `20`) caps the model calls one memory bank may spend a UTC day on
  observations; `0` turns them off for the server. Consolidation calls nothing until a model is routed to the
  `consolidator` (the extraction route, or a pin on the agent), and is billed as `memory-consolidate` in AI usage
  to no person. When a decision model is routed, it screens each fact–observation pair first
  (`memory-consolidate-screen`, a new *Memory consolidation* threshold under AI settings → Decisions).
- A fourth memory migration adds `memory_observation_evidence`, `memory_observation_history` and nullable columns
  on `memory_banks`, `memory_units` and `ai_settings`. Additive: the previous release runs against it.
- Three more memory migrations add `memory_entities`, `memory_relations` (the graph wire), `memory_files` (the
  memory tool wire) and a nullable `memory_files.indexed_at`. They only create tables and a column, so the previous
  release runs against the migrated database and a rollback needs no step.
- Retained text is masked before it is stored, but extraction and reflect send it to the model routed for the
  workspace, as the assistant does with pages. Neither runs with no model routed.
- Image builds keep their layer cache in GHCR as `knowledge-api:buildcache` and `knowledge-web:buildcache`. Those
  tags are cache manifests, not runnable images: never point a deployment at them. The first release built this
  way is still a full download (the cache starts empty); the release after it is the first small one.
- `knowledge-api` now carries git as well (about 31 MB compressed), so it and `knowledge-api-git` share every layer
  and a node that has pulled one pulls only metadata for the other. Rolling back to an older tag works as before.

## [0.52.1] — 2026-11-12

### Fixed

- In v0.52.0 the ingestion worker and the git remote did not start: new and changed pages were not indexed, and
  `git clone` / `git push` were unavailable. Both start again. The API and the web app were not affected. (#983)

## [0.52.0] — 2026-11-12

### Breaking

- In a workspace that has set no publish mode (the default, `review`), an editor who is not a workspace admin can
  no longer add a revision to the default branch of a published page directly. `POST /v1/documents/:id/revisions`
  and `POST /v1/documents/:id/uploads` with no `branch`, the MCP tools `knowledge_create_revision`,
  `knowledge_patch_document` and `knowledge_start_upload` with no `branch`, and a `git push` to the default branch
  answer 409 with `reason: review-required`. Workspace admins, merges, connector syncs, new pages and private
  drafts are unaffected. `HTTP` `MCP` `git`
  **Migration:** write to a branch and open a merge request (the editor already does), or have a workspace admin
  set **Settings → Editing → Publish mode** to **Direct**, which keeps the old behaviour for every editor.

### Added

- **Publish mode.** A workspace admin chooses under **Settings → Editing** how a person's edit reaches a published
  page. **Review** (the default) sends it through a merge request. **Direct** makes an editor's save live at once,
  in the editor and over MCP, with no working branch and no merge request. What a person did not write (agent
  findings, captures, connector proposals) stays a merge request in both modes, and in a direct workspace those
  are listed under **Proposals**, which replaces Merge requests in the navigation. (#958)
- **Required approvals per workspace.** The number of approvals a merge needs is set per workspace on the same
  page; `MR_REQUIRED_APPROVALS` is now only the default for a workspace that set nothing. The merge widget shows
  how many are required. (#960)
- **Page history can be kept to editors.** With **Page history → Editors only**, viewers and guests read the
  current page and are refused its revision list, comparisons, older revisions, as-of reads, the facts timeline
  and the branch list, over the API and MCP alike (403 `history-restricted`). A merge request's diff stays
  readable to whoever can read the merge request. (#964)
- An agent connected over MCP is told the right way to change a page for the workspaces it reaches:
  `knowledge_whoami` reports each workspace's `publishMode`, and the server instructions and the skill follow it.
  (#962)

### Changed

- The API spec and test fixture editors save through your working branch and publish it when the workspace
  reviews changes and you are not an admin; a gate that holds the change opens its merge request. (#965)

### Fixed

- The assistant's web search found nothing for any query: the two search engines it asked both refused the
  server. It now asks engines that answer, and picks them by the kind of question (the web in general, code,
  scientific papers or news). (#978)

- The workspace purpose interview asked its questions in the language saved on your account even when the page was
  shown in another one; it now uses the page's language. It also no longer asks a question again after you skip it:
  a skipped question counts as answered, and a repeat ends the interview with the uses picked so far. (#972)

- Usage showed Jev decision calls (citation checks, the contradiction pre-filter, harvest screening) in US dollars
  at about 1/250 of what GenAPI charged. They are now recorded in rubles at the model's configured price, like every
  other GenAPI call, so they count toward the ruble total. (#932)

- In **Settings → AI → Configuration**, turning a provider off or on now updates the routing selects at once: a
  select that points at one of its models reads `… (provider off)` or drops the suffix without a reload. The
  decision route and an agent's model select do the same. At narrow widths every routing row now stacks its select
  under its label at full width, so the rows line up. (#930)

- Opening the assistant showed an empty **New chat** for a moment and then switched to the most recent chat, even
  if you had already clicked **New chat** or started typing: a message could land in an old, unrelated chat. Your
  choice now stands, and the page shows a chat loading until it knows which one to open. **New chat** no longer
  creates an empty "Untitled chat" in the list; the chat appears with its first message. (#931)

- The connect dialog's **Sign in** step offered "Sign in with …" and the token field about a second before it
  listed **Your accounts**, so it was easy to start a second sign-in for an account you could have reused. The list
  is now loaded when the dialog opens, and until it arrives the step shows a placeholder and holds the sign-in and
  connect buttons. (#933)

### Operations

- **Publish mode (#958).** One additive migration, `20270117100000_editing_policy`: three nullable columns on
  `workspace_settings`, no backfill, safe under the previous image. No new environment variable.
  `MR_REQUIRED_APPROVALS` keeps its meaning for every workspace that sets no number of its own. Rolling back the
  code past this release makes every workspace behave as `review` with history open to everyone again, and the
  server stops refusing direct writes; the stored settings are kept and apply again on the next upgrade.
  **Before upgrading**, check for automation that writes to published pages with a non-admin API key and no
  branch (see Breaking): give it an admin's key, a branch and merge request, or set the workspace to Direct.

- One migration rewrites the existing Jev usage rows in place: cost becomes input tokens × 10.5 ₽ per 1M, currency
  `RUB`. It is not reversed by a rollback and does not need to be: the previous release reads the corrected rows as
  they are.

- `searxng/settings.yml` has a new engine list, shipped by the deploy as before. The list holds only engines that
  answered from the production network on 2026-11-12; an instance on another network should check its own with
  `/search?q=test&format=json&engines=<name>` and read `unresponsive_engines`. The file now sets
  `general.contact_url`, which the Wikipedia engine requires; `SEARXNG_CONTACT_URL` overrides it.

## [0.51.0] — 2026-11-12

### Breaking

- `GlossaryTerm.projectId` may now be `null`: a glossary term can belong to the whole workspace. `HTTP`
  **Migration:** treat a term with `projectId: null` as a workspace term. A client that filters the roster by
  `projectId === <page's project>` should also keep the workspace terms that project does not define itself;
  `GET /v1/glossary?projectId=` now returns both. (#926)

### Added

- **Workspace purpose.** A workspace can record what it is used for: team wiki, engineering docs, API product docs,
  meeting notes, support knowledge base, public docs. The uses suggest which sections are on: one that no chosen use
  needs is suggested off, and the admin sees every change before it is saved. The admin of a **new** workspace is
  asked once, on their first visit, by a short interview (at most three rounds) that picks the uses and explains
  each; without an AI provider the same page is a checklist, and Skip leaves every section on. **Settings →
  Features** shows the purpose above the section list, previews what a change would switch, and keeps a section you
  set by hand. Workspaces that already exist are not asked and nothing in them is switched. New routes, all
  workspace-admin: `GET` / `PUT /v1/workspaces/:id/purpose` and `POST /v1/workspaces/:id/purpose/interview`;
  `GET /v1/workspaces/:id/features` also returns `uses` and `purposeAsked`. (#934)

- **Project policies.** A project can override workspace settings for its own pages: the review interval, reminder
  window, inactivity threshold and empty-page size; the breaking-API merge gate; the tracker handoff rules; and the
  page captured pages land under. Each is empty until someone sets it, and an empty value follows the workspace. The
  new page **Settings → Projects → a project → Policies** shows, for every setting, what applies, which level
  decided it and what the project would otherwise follow. Routes: `GET/PATCH /v1/projects/:id/settings/verification`,
  `/breaking-changes`, `/work-items`, `/capture-parent`. (#921, #922, #923, #924, #928)
- **Project maintainers.** An editor who holds a *Manage* grant on a project can change that project's policies,
  except the two merge gates (style lint, breaking API), which stay with workspace admins. Until now every project
  setting needed a workspace admin. (#920)
- **Workspace glossary terms.** A workspace admin can write a term for the whole workspace, or promote a project's
  term (`POST /v1/glossary/:id/promote`). It links on the pages of every project; a project that defines the same
  word keeps its own entry on its own pages. The glossary shows whose each term is and where one replaces another.
  (#926)
- **Test environments for one project.** A QA test environment can be bound to a project
  (`projectId` on `POST/PATCH /v1/workspaces/:id/test-environments`); only suites of that project's API pages can
  run with it, over REST and MCP alike. Existing environments stay shared. (#925)
- **AI usage by project.** Settings → AI → Usage can break usage down by project
  (`GET /v1/ai/usage?groupBy=project`). Calls made for no single project are shown as their own line, never spread
  over the others. Past usage is attributed where its agent run or assistant thread names a page. (#927)
- Each workspace settings screen for a setting a project can override now names the projects that do.
  `GET /v1/projects/setting-overrides` is the list behind it. (#928)

- **API keys limited to toolsets.** `POST /v1/me/api-keys` takes `toolsets`, a list of MCP toolset keys (`core` is
  always added; an unknown one is a 400). Such a key is offered only those toolsets over MCP, and it is **MCP-only**:
  REST routes, the git remote, the live socket and the plain-markdown URLs answer 403 `apiKeyMcpOnly`. A key without
  a list, which is every existing key, behaves as before. The Connect AI page has the picker and marks an MCP-only
  key. (#953, #954)
- **The skill as a stack.** `GET /v1/mcp/skills` returns the generated skill as several skills, a core one plus one
  per offered toolset that has a playbook, so a client loads a playbook only when the task matches its description.
  `GET /v1/mcp/skills/install?dir=claude|agents` is the installer: run it again to update, and it removes a skill the
  caller is no longer offered and never touches a folder it did not write. Each is also the MCP resource
  `knowledge://skills/<name>`. The one-file `GET /v1/mcp/skill` is unchanged and stays the default. (#955)
- `GET /v1/mcp/connection` returns a `toolset` on every tool and `notOffered`, the toolsets the caller is offered
  nothing of, each with the reason. Connect AI lists tools by toolset and says why one is missing. (#948, #954)

### Changed

- A tracker handoff rule can be switched off for one project while it is on for the workspace, and on for one
  project while the workspace has none. (#923)
- Sharing a project's test environment with every project, or moving it to another project, clears its saved
  secrets unless the same request sets them, as adding a new destination host already does. (#925)
- A term captured from an agent session is treated as a duplicate when the workspace already defines it, not only
  when its project does. (#926)

- **A switched-off section's MCP tools are no longer listed.** `tools/list`, the generated skill and the server
  instructions leave out the tools of a section (QA, Memos, Captures, Analytics, Conflicts, Workflows) that is off in
  every workspace the connection reaches. On in one reachable workspace still lists them, and a call naming a
  workspace where the section is off is the same 404 as before. A client may keep its old tool list until it
  reconnects. `MCP` (#949)
- **The skill and the server instructions describe only what is offered.** A read-only key is no longer told to rate
  answers, edit through a merge request or record captures, and a caller without the QA, embed, chat, repository or
  graph tools no longer reads their playbooks. A caller offered everything gets the same `SKILL.md` and the same
  instructions as before. `MCP` (#950, #951)

### Operations

- Migration `20270116170000_workspace_purpose` adds three columns to `workspace_settings` and marks every existing
  workspace as already asked about its purpose. It is additive and defaulted, so a rollback to the previous image
  runs against it unchanged. After such a rollback and a later roll forward, a workspace created in between is
  asked on its admin's next visit. The purpose interview makes model calls (at most four per run) on the
  `scaffolder` agent's model, recorded as `purpose-interview`; it has no env var of its own. (#934)

- Seven migrations, all additive: nullable columns on `projects`, `api_test_environments`, `agent_runs` and
  `ai_usage`, and `glossary_terms.project_id` made nullable. The last one fills `agent_runs.project_id` and
  `ai_usage.project_id` for existing rows in single statements, one pass over each table at deploy.
- Rolling back the code after this release has been used: the previous image ignores every project policy (the
  workspace value applies again), lets any project use a test environment that was bound to one project, and shows
  a workspace glossary term without a project. No data is lost, and re-deploying restores the behaviour.

- Migration `20270115100000_api_key_toolsets` adds the nullable column `api_keys.toolsets`. It is additive and the
  previous image runs against it. **After a rollback to an older image, a key created with a toolset list stops
  being limited**: that image does not read the column, so the key works as an ordinary key of its scope on every
  route. Revoke such keys before rolling back past this release. (#953)

## [0.50.1] — 2026-11-11

### Operations

- **Migration `20270112100000_drop_legacy_credentials` deletes data and cannot be undone. From this release on, a
  rollback can go no further back than v0.50.0.** It drops the pre-credentials copies of connector and sign-in
  secrets that v0.50.0 stopped reading and writing: `connectors.credential` / `credential_hint`,
  `connections.credential` / `credential_hint`, and the tables `github_user_tokens` and `figma_oauth_grants`. Every
  secret already lives in `credentials`, so no connector loses its token. The drop also stops an image from
  v0.47.0–v0.49.x from recreating a disconnected GitHub or Figma sign-in out of those stale rows. An image older
  than v0.50.0 still declares these fields and fails against the migrated database. Chat bot tokens
  (`chat_integrations.credential`) are untouched. After deploying, run **Test connection** on one token connector
  and on the Figma OAuth connector. (#908)
- **Migration `20270113100000_drop_retired_provider_columns` deletes data and cannot be undone. It holds the same
  rollback floor, v0.50.0.** It drops the provider columns that v0.46.0 replaced with per-provider models and that
  v0.50.0 stopped declaring: `ai_settings.chat_provider_id` / `review_provider_id` / `extraction_provider_id` /
  `decision_provider_id`, `ai_agents.provider_id`, `assistant_threads.provider_id`, and `ai_providers.model`,
  `price_prompt_per_mtok`, `price_completion_per_mtok`, `price_cached_per_mtok`, `price_currency` and
  `capabilities`. Routes, agent and thread pins, prices and capabilities already live in `ai_models`, so nothing
  changes for a reader. Attribution columns (`provider_id` on `ai_usage`, `agent_runs`, `answer_feedback`) stay.
  (#803)

## [0.50.0] — 2026-11-11

### Changed

- A memo recording longer than an hour, transcribed with speakers (`TRANSCRIPTION_SPEAKERS=true`), keeps one
  speaker number per person across the whole recording. Before, a person who spoke in both hours of a two-hour
  recording was "Speaker 1" in the first hour and "Speaker 3" in the second. Each later hourly piece now
  re-sends the 30 seconds before its cut, and the voices are matched by who speaks at the same moment there.
  No word from those 30 seconds appears twice. Those seconds are billed twice: about 30 s for each hour after
  the first. A person who is silent for that whole stretch still gets a new number. Recordings under an hour are
  transcribed as before. (#893)

### Fixed

- The MCP tools table on the in-app docs page lists every tool again, including the capture tools
  (`knowledge_capture_*`, `knowledge_propose_*`, `knowledge_find_similar`, `knowledge_list_captures`) and the draft
  tools (`knowledge_get_draft`, `knowledge_suggest_draft_edit`). The reference generator had stopped finding any
  tool once their registration moved into per-section files, so `make api-client` failed at its last step and the
  table was not refreshed. (#861)
- On a memo with no recording (a Plaud import, or one past audio retention), the time chips under a proposal no
  longer tell a screen reader they play the recording. They are announced as showing the passage at that time,
  which is what they do. (#900)
- Deleting a project no longer strands its memos. Before, they stayed filed under a project that no longer
  existed, so `/memos` showed "No memos yet" in every project. The delete dialog now counts memos with the rest
  of the project's contents: **Move** takes them to the destination project, and **Delete everything** deletes
  them and their audio. The Plaud auto-import destination, a recording picked for a project, and a memo type's
  target project follow the move, or are cleared on a delete (auto-import off, the recording goes to the link's
  project, the memo stays where it arrived). (#901)

### Operations

- **Migration `20270111100000_memo_orphans` deletes data and cannot be undone.** It deletes every memo whose
  project no longer exists, transcript included. These are memos stranded by an earlier project delete, which no
  screen could list. It also clears `project_id` on `plaud_links`, `plaud_imports` and `memo_types` rows that name
  a missing project. It changes no schema, so rollback by retag still works, but the deleted memos do not come
  back. The migration cannot reach object storage, so any audio those memos still had stays in the bucket,
  unreferenced, under `workspaces/{ws}/memos/{memoId}/`. To see what it will remove, run this before deploying:
  `SELECT id, workspace_id, project_id, title, audio_key FROM memos m WHERE NOT EXISTS (SELECT 1 FROM projects p
  WHERE p.id = m.project_id);` (#901)
- **The provider columns that #798 retired are no longer in the Prisma schema, and no migration touches them.**
  Those are `ai_settings.*_provider_id`, `ai_agents.provider_id`, `assistant_threads.provider_id`, and
  `ai_providers.model`, its prices and capabilities. They stay in the database, unread. Rollback by retag still
  works to any earlier release. The next release drops the columns, and from then on a rollback can go no further
  back than this one. (#803)
- **Connector secrets now live only in `credentials`, and no migration touches the old copies.** The copies kept for
  rollbacks since v0.47.0 are no longer written or read, and leave the Prisma schema: `connectors.credential` /
  `credential_hint`, `connections.credential` / `credential_hint`, `github_user_tokens` and `figma_oauth_grants`.
  The API no longer runs its boot backfill (no more `moved N sign-in(s) into credentials` or `bound N connector(s)`
  lines). **Before tagging**, confirm on production that every connector and connection reaches a credential: a
  connector with an inline secret and no connection, or a token connection with no `credential_id`, would dial
  with nothing after this deploy. The read-only query is on #857. Rollback by retag is safe back to v0.47.0. Two
  things to know if you do roll back: a GitHub or Figma account disconnected under this release comes back from
  the stale old row on the older image's first boot, and has to be disconnected again; and before v0.47.0, a
  connector created or re-keyed under this release has no secret. The release after this one drops the columns
  and tables. (#857)

## [0.49.2] — 2026-11-11

### Security

- **The app no longer connects to Postgres as a superuser.** API, worker and git log in as a role that can only
  read and write rows: it cannot create, alter or drop a table, truncate one, read the migration history, read
  server files or run a program through `COPY … FROM PROGRAM`. Migrations run as a separate owner role, and the
  superuser's password is no longer in any app pod's environment. (#790)

### Operations

- **Two production keys must be set before tagging this release, or the deploy fails before anything reaches the
  cluster.** In the
  GitHub `production` environment: add the secret `DATABASE_OWNER_URL` (`postgresql://knowledge_owner:<openssl rand
  -hex 24>@postgres:5432/knowledge?schema=public`), and change `DATABASE_URL` to log in as `knowledge_app` with its
  own `openssl rand -hex 24` password. Use three different role names (the superuser stays `POSTGRES_USER`), with
  hex passwords. Nothing has to be created by hand: before every `prisma migrate deploy`, the migrate Job's role
  step (`deploy/postgres-roles.sh`) creates both roles, hands the database and every existing table, sequence, type
  and function to the owner, grants the app row access, and sets default privileges so a table added by a later
  migration needs no grant. It re-runs on every deploy, so rotating a password means changing the URL and
  redeploying. The deploy now seals `POSTGRES_PASSWORD` and `DATABASE_OWNER_URL` into a second secret,
  `knowledge-db-admin`, read only by postgres and the migrate Job. The homelab manifests that read it land first
  and do nothing until this release fills it. Rollback by retag stays safe: an older release's image runs fine
  as `knowledge_app`, and the roles and ownership stay as they are. A future migration that needs superuser rights
  (`CREATE EXTENSION`) fails as the owner and has to be run by hand as the superuser. (#790)

## [0.49.1] — 2026-11-11

### Fixed

- **A memo type can be named in any language.** "Add this type" on a memo waiting for your confirm failed with
  "Use a name with Latin letters" whenever the proposed type was named in Russian, and Memo types refused such a
  name for a new type. Both now save it. "Add this type" also no longer replaces an existing type when the
  proposed name matches that type's key: it is added as a new one. (#896)

- **`/memos` stays in place when you change a filter.** Choosing a type or a tag replaced the whole page, the
  upload box and the Plaud panel included, with a loading placeholder, and the Plaud panel forgot which recordings
  were ticked and which projects were picked. Now only the list's rows change. (#896)

## [0.49.0] — 2026-11-11

### Added

- **A memo can be renamed and deleted from its row on `/memos`, and a waiting Plaud recording's actions sit in one
  menu.** Each memo row has a ⋮ menu with Rename and Delete; the memo's own page has the same menu in place of its
  Delete button. A Plaud memo no longer has to stay `Plaud · <start time>`. `PATCH /v1/memos/:id { title }` (editor)
  renames over the API: the title is trimmed, must not be empty and takes up to 300 characters; anyone but the
  uploader gets the same 404 as on a read. The name Plaud gave the recording stays as the memo's `filename`. On a
  recording waiting for Plaud's transcript, "Transcribe here", "Import when ready" and "Skip" moved from three
  buttons into a ⋮ menu. (#875)

- **A memo's page says what is happening to it while it is being processed.** In place of one line of status, the
  page lists the steps (upload, transcription, reading against the knowledge base, merge requests) with the ones
  behind ticked, what the current one is doing and since when. It tells "waiting for the agent" from "the agent is
  reading" and from "the agent has finished, its proposals are being opened", and says so when nothing has picked
  a step up for five minutes. A Plaud memo, which arrives with its transcript, starts at the reading step.
  `GET /v1/memos/:id` returns it as `progress: { step, state, since }`, null once the memo is done or failed. (#876)

- **A memo can be listened to from its row on `/memos`.** A row whose audio is still kept has a small player under
  its title: play or pause, a strip that shows how far playback is and takes a click or the arrow keys to seek, and
  the time. Starting another memo stops the one playing. Nothing is downloaded until play is pressed. The strip's
  bars identify the memo and show progress; they are not the recording's loudness. A memo with no audio here, such
  as one built from Plaud's transcript or one past audio retention, has no player. (#884)

- **Each Plaud recording can go to its own project.** A recording waiting for your yes on `/memos` has a project
  select that starts at the project from your rules, and "Project for all" sets it for the ticked recordings or
  for all of them. A recording you say yes to ahead of Plaud's transcript keeps the project you chose, even if you
  change the default later. `POST /v1/plaud/imports/confirm` and `/transcribe` take an optional `projectId`, and
  each entry of `GET /v1/plaud/imports` carries `projectId` (null = the default). A project from another workspace
  is refused with 400; whether you may file into the project is checked when the import runs. Automatic import
  still uses the project from your rules. (#877)

- **A recording this server transcribes can come back with its speakers told apart.** With
  `TRANSCRIPTION_SPEAKERS=true` on a gen-api server, an uploaded memo and a Plaud recording transcribed here both
  show who is speaking as numbered voices (Speaker 1, Speaker 2), each line carries its real start time, and the
  secretary reads the voices like it reads the names in a Plaud transcript. The voices are numbers, not names.
  In a recording longer than an hour the numbering starts again for each hour, so one person can appear under
  two numbers. `GET /v1/plaud/settings` returns `transcribe.speakers`, and the "Transcribe here" dialog says
  which kind of transcript you will get. (#878)

- **You can say who a memo's speakers are.** A memo's page lists its speakers, each with a choice of workspace
  members or "Nobody here". A matched speaker is shown by name in the transcript. A speaker name seen before in
  the same project starts matched, from your earlier memo; a name that fits exactly one member is offered as a
  guess with a Confirm button and counts for nothing until you press it. A numbered voice (Speaker 1) can be
  matched on its own memo but is never carried to the next one. `PUT /v1/memos/:id/speakers { label, userId }`
  (editor, the uploader only) writes a match and `GET /v1/memos/:id` returns `speakers`. Being matched gives that
  person no access to the memo and sends them nothing. (#880)

- **A memo can have a type, and the agent treats each type its own way.** Four types are built in: Daily,
  Retrospective, Sprint planning and Task planning. Set a memo's type on its page; the memo list shows it and can
  be filtered by it. Each type carries guidance for the agent that reads the recording: a daily keeps only what was
  decided or newly blocked, a retrospective becomes one page with the agreed actions. A workspace admin can rename
  a built-in type, rewrite its guidance, hide it, or add types of the workspace's own, under "Memo types" on
  `/memos`. `GET /v1/memos/types`, `PUT` and `DELETE /v1/memos/types/:key` (admin), `PATCH /v1/memos/:id { type }`
  and `GET /v1/memos?type=` do the same over the API. The type is set by hand for now; a memo already analysed is
  not read again when its type changes. (#879)

- **A memo can be sorted before the agent reads it.** With `MEMO_TRIAGE_ENABLED=true`, a memo that has a
  transcript is first shown to a model that suggests its type, the project it is about and up to five topic tags.
  The memo then waits as "Needs your confirm": its page shows the suggestion, you change anything you like and
  press Confirm, and the agent reads it in the project you chose. A workspace admin can instead mark a type to be
  analysed right away and give it a project its memos go to, under "Memo types"; a memo detected as such a type
  skips the wait. The suggestion only ever names a project you may file into. If sorting cannot run (no model,
  no budget, an error), the memo is analysed unsorted rather than left waiting. A memo's tags show on its page.
  `POST /v1/memos/:id/confirm { type, projectId, tags }`, `PATCH /v1/memos/:id { tags }`, and `projectId` and
  `auto` on `PUT /v1/memos/types/:key` do the same over the API; `GET /v1/memos/:id` returns `triage`. (#879)

- **Tags on the memo list, and three smaller things around sorting.** Each memo row on `/memos` shows its type
  and its tags, and the list can be filtered by a tag (`GET /v1/memos?tag=`). "Edit tags" under a memo's ⋮ menu
  changes them. When sorting finds no fitting type and proposes a new one, a workspace admin sees what it would
  tell the agent and can add it with one button on the confirm panel. The uploader is notified when their memo
  starts waiting for a confirm. And sorting may now suggest who a speaker is from what is said in the recording,
  when the conversation makes it clear and exactly one member has that name: it appears as a guess with
  Confirm on the memo's Speakers list, numbered voices included, and counts for nothing until confirmed.
  (#879, #880)

### Changed

- **The agent that reads a memo may now name people.** It is told who the speakers you matched are, and may say
  whose decision or action something is in the pages it proposes. It still names nobody you have not matched.
  Only matches that exist when it starts reading count, so for a first recording with new speaker names its
  proposals stay unattributed. Until now it was told never to name who said what. (#880)

### Fixed

- **A Plaud recording you have just transcribed in the Plaud app no longer sits under "waiting" on `/memos`.** The
  server looked at each person's Plaud account once in ten minutes and the page never looked again on its own, so a
  recording could read as untranscribed long after Plaud had finished. The page now checks Plaud when you open it or
  come back to its tab with recordings still waiting, and the waiting list has a "Check now" button.
  `POST /v1/plaud/imports/refresh { workspaceId }` (editor) does the same over the API and answers the current list;
  asked twice within 30 seconds it makes no second call to Plaud. A check never imports past the daily cap in auto
  mode, never starts speech-to-text here and sends no notification. (#873)

- **The memo list and a memo's page have their trail under the top bar again, and a transcript is easier to read.**
  Both pages were missing from the breadcrumb strip, so they began right under the top bar while every other page
  began under a trail, and the memo page carried its own "All memos" arrow to make up for it. `/memos` now shows
  `Memos`, a memo shows `Memos › <its title>`, the arrow is gone, and the browser tab is named after the memo. A
  transcript line now runs the full width of its column at body text size; it was held to 65 characters. (#874)

### Operations

- New optional variable `MEMO_TRIAGE_ENABLED` (default `false`). On, every memo costs one extra model call on the
  secretary's model before analysis, recorded as `memo-triage` usage, and memos wait for their owner's confirm
  unless their type is set to auto. Both the API and the worker read it, so set it for both.
- Migration `20270110100000_memo_triage` adds `memos.tags` (default `[]`), nullable `memos.triage` and
  `memos.triaged_at`, and `memo_types.project_id` and `memo_types.auto` (default `false`). Nullable columns and
  columns with a default, so it survives a rollback to the previous release.

- Migration `20270109100000_memo_types` adds the `memo_types` table and the nullable column `memos.type`. A new
  table and a nullable column, so it survives a rollback to the previous release.

- Migration `20270108100000_memo_speakers` adds the nullable column `memos.speakers`. It is additive and survives a
  rollback to the previous release.

- New optional variable `TRANSCRIPTION_SPEAKERS` (default `false`). It is read only with
  `TRANSCRIPTION_PROVIDER=gen-api`, where it switches transcription from gen-api's `gen-stt` to its
  `speech-to-text` network. **That network costs several times more per minute**: gen-api lists about 2 ₽
  against 0.45 ₽, and a 17-second test call was billed 2. Recordings then go to gen-api whole, up to an hour a
  request, instead of in one-minute pieces. Turning it off again changes nothing for memos already transcribed.

- Migration `20270107100000_plaud_import_project` adds the nullable column `plaud_imports.project_id`. It is
  additive and survives a rollback to the previous release.

## [0.48.0] — 2026-11-10

### Added

- **A person can link their Plaud account.** `GET /v1/plaud/authorize?workspaceId=` (editor) returns the Plaud
  sign-in URL, and the callback stores the sign-in as that person's own credential, sealed like every other.
  `GET /v1/plaud/link?workspaceId=` says whether linking is offered on this server, whether the caller is linked,
  the account's name and whether the sign-in lapsed (Plaud keeps one seven days without use).
  `DELETE /v1/plaud/link?workspaceId=` forgets it. A Plaud sign-in belongs to one person, is never a workspace
  connection and is not listed under `GET /v1/me/credentials`. This is the first step of importing Plaud recordings
  as memos (#864): nothing is imported yet and the web app has no control for it. (#864)

- **A Plaud recording can be imported as a memo, from the transcript Plaud already made.** `POST /v1/memos/plaud
  { workspaceId, projectId, fileId }` (editor) reads the recording as the caller, from their linked Plaud account, and
  creates a memo that goes straight to analysis. Our speech-to-text never runs for it, so this works with
  `TRANSCRIPTION_PROVIDER=none` and writes no `transcription` usage. Segments carry the speaker names set in Plaud, and
  the secretary reads them. The transcript is masked before it is stored, like any memo's. Importing the same recording
  again returns the same memo. A recording Plaud has not transcribed yet answers 409 `plaud-not-transcribed`: generate
  its transcript in the Plaud app first. With no usable Plaud sign-in the answer is 409 `plaud-not-linked`. Such a memo
  has no audio (`audioAvailable: false`), its `source` is `plaud`, and its title is `Plaud · <start time>`; the name
  Plaud gave the recording is kept as its `filename`. (#864)

- **Plaud recordings can be picked up automatically, by rules, with a yes or no on each.**
  `PUT /v1/plaud/settings { workspaceId, projectId, rules }` (editor) saves where a person's picked recordings go and
  which ones are picked: `since` (defaults to the day the settings were first saved, so linking imports no backlog),
  `minSeconds` (default 120), `nameIncludes`, `nameExcludes`, `serial`, and `confirm`: `ask` (default) or `auto`. A
  null `projectId` switches auto-import off and keeps the rules. `GET /v1/plaud/settings` returns them with what
  applies once defaults are filled in. About every ten minutes the API lists each person's recent recordings as that
  person and records the ones their rules pick; `GET /v1/plaud/imports` lists them. A picked recording is `waiting`
  until Plaud has transcribed it, which the person starts in the Plaud app. Then, under `ask`, it becomes `pending`
  and its owner gets one notification with a count and no recording name; under `auto` it is imported.
  `POST /v1/plaud/imports/confirm { workspaceId, ids }` imports now, or as soon as Plaud has a transcript.
  `POST /v1/plaud/imports/skip` is final: a skipped recording is never offered again. Nothing of a recording's speech
  is read or stored before it becomes a memo. The sweep only looks 14 days back. Whether the person is still an
  editor is checked on every pass, and a lapsed Plaud sign-in is reported to them once. (#864)

- **A Plaud recording that is still waiting for Plaud's transcript can be transcribed here instead, when its owner
  asks.** `POST /v1/plaud/imports/transcribe { workspaceId, id }` (editor) queues our own speech-to-text for one
  waiting recording; the worker reads the audio from Plaud as that person and keeps no copy. It is never done
  automatically: neither `auto` mode nor the sweep spends on it. It is refused with 503 while this server cannot
  transcribe, with 413 over `MEMO_MAX_MINUTES`, over the workspace's model budget, and with 409
  `plaud-transcribe-allowance` (carrying `remainingSeconds`) once the person's allowance would be passed. Such a memo
  has no speaker names. `GET /v1/plaud/settings` now returns `transcribe: { enabled, limitSeconds, remainingSeconds }`
  so a client can say what is left before asking. (#864)

- **Plaud in the web app.** `/memos` has a Plaud panel between Upload and the memo list, on servers where Plaud is
  set up. It links your Plaud account in a new tab and says when the sign-in lapsed. Once a project is chosen it
  lists the recordings waiting for your yes, with Import and Skip for one, for the ticked ones or for all; imports
  that were refused, with the reason and Try again; and, folded away, the recordings waiting for Plaud's transcript,
  where "Import when ready" says yes ahead of time. Rules opens the pick rules and the choice between asking and
  importing automatically, and holds Unlink. "Transcribe here" on a waiting recording states its length, the minutes
  left in your allowance and that speaker names will be missing before it spends anything. A memo's transcript shows
  who is speaking when the source names them, and a Plaud memo says its audio stays in Plaud. Plaud notifications
  lead to `/memos`. English and Russian. (#864)

### Operations

- New optional variable `PLAUD_OAUTH_CLIENT_ID`, empty by default, which leaves every Plaud route answering "not set
  up". To turn linking on, register a public client once with `POST https://mcp.plaud.ai/register` (redirect URI
  `$API_PUBLIC_URL/v1/plaud/callback`, `token_endpoint_auth_method` `none`; the exact request is in `.env.example`)
  and set the `client_id` it returns as a GitHub `production` variable. There is no secret. It needs
  `SETTINGS_ENCRYPTION_KEY`, as Figma sign-in does.
- Migration `20270105100000_memo_source` adds `memos.source` (default `upload`), nullable `memos.external_id` and a
  unique index over them. It is additive and survives a rollback to the previous release.
- New optional variable `PLAUD_AUTO_IMPORT_MAX_PER_DAY` (default 10): auto mode imports nothing more for a person once
  that many of their Plaud recordings were imported in a day. A recording they confirm still goes through.
- New optional variable `PLAUD_TRANSCRIBE_MINUTES_PER_MONTH` (default 120, 0 = off): the most speech, in minutes, that
  may be transcribed for one person in a workspace over 30 days before "Transcribe here" is refused. Uploaded memos
  count toward it; it never stops an upload.
- Migration `20270106100000_plaud_queue` adds the `plaud_links` and `plaud_imports` tables. New tables only, so it
  survives a rollback. Unlinking a Plaud account or deleting a workspace removes their rows.

## [0.47.0] — 2026-11-10

### Added

- **A token you paste or an account you sign in to is now kept as yours and can be reused in your other
  workspaces.** Pasting a token in the connect dialog, or signing in to GitHub or Figma, now stores the secret as one
  of your credentials, and the workspace connection dials with it. `POST /v1/connections { workspaceId, provider,
  credentialId }` connects another workspace with no second paste and no OAuth round trip. Only the credential's
  owner may do that; anyone else gets 403. An Atlassian token is one credential for every Atlassian site it reaches;
  GitLab, Confluence Server, Zendesk, Intercom, git and web tokens stay tied to their host. Pasting the same token
  again reuses the credential. A different token for the same account is a separate credential, because two
  fine-grained tokens can reach different repositories. `GET /v1/me/credentials` lists your credentials and where
  each is used. `PATCH /v1/me/credentials/:id` rotates one in every workspace at once (same account only).
  `DELETE /v1/me/credentials/:id` disconnects one, and answers 409 naming the workspaces and connectors while any
  still use it. Connections now report `ownerId` and `ownerLeft`: a connection whose owner is no longer a member
  keeps syncing, and `PATCH /v1/connections/:id` with your own token or `credentialId` moves it onto your account.
  No route returns a secret. (#857)
- **The connect dialog offers your accounts from other workspaces, and Settings → Profile lists every account you
  have connected.** In the sign-in step, **Your accounts** lists the tokens and sign-ins you already connected
  elsewhere, and **Use** adds one to this workspace with nothing to paste or sign in again (an Atlassian account first
  asks for this workspace's site). **Connected accounts** on your profile shows where each account is used, and
  offers **Replace token**, which updates every workspace at once, and **Disconnect**, which is disabled while a
  workspace still uses the account. On the Connections tab each row names who signed it in. When that person has left
  the workspace, the row says so and **Reconnect** moves it onto your own token. (#857)

### Changed

- **A second person can no longer sign in to a Figma account someone else already connected.** Figma allows one
  token per app per Figma user, so two sign-ins would keep revoking each other's tokens. The second sign-in now lands
  on "Someone else has already connected this Figma account" and nothing is saved; a personal access token still
  works. (#857)

### Fixed

- **A second workspace can now add a GitHub account the App is already installed on.** After connecting a repository
  through the GitHub App in one workspace, the connect dialog in any other workspace offered only **Install**, and
  GitHub's install page for an App that is already installed never sends you back, so the flow dead-ended. The GitHub
  step now lists the accounts your GitHub sign-in reaches that this workspace has not added yet, and **Add** connects
  one with no trip to GitHub. An account your own GitHub sign-in cannot see is refused. `POST
  /v1/connectors/github/installations` (admin). (#855)

### Operations

- **Migration `20270104100000_credentials` adds the `credentials` table and `connections.credential_id`.** It only
  adds a table and a nullable column, so the previous release's image keeps running against a migrated database and a
  rollback by retag is safe. The migration copies GitHub and Figma sign-ins into `credentials`; at boot the API copies
  pasted connection tokens, logging `moved N sign-in(s) into credentials`. Every write also updates the old
  `credential` columns, so v0.46.2 still dials after a retag. Running the copy again is safe: a later rotation of an
  old column, including one made by a rolled-back image, is copied over on the next boot. (#857)

## [0.46.2] — 2026-11-09

### Changed

- **A change to which model a purpose is routed to now reaches other processes within 30 seconds.** The chat,
  review, extraction and decision routes are read with the rest of a workspace's AI settings, which every process
  caches for 30 seconds and the process that saved them drops at once. Before, the route was re-read from Postgres on
  every model call, about four times per chat turn. (#825)
- **Each API, worker and MCP process opens one Redis connection for commands instead of up to eight.** Event
  publishing, URL tickets, the read cache, the public site counters and sessions, and chat inbox claims now share
  one client with the same timeouts as before. The live-event subscriber keeps its own connection. (#825)
- **The maintenance scripts now refuse a flag they do not know.** `make backtest`, `make tune`,
  `make graph-live-backfill`, `make page-links-backfill` and `make auth-bootstrap` used to ignore an unknown or
  misspelt flag, so `ARGS="--worksapce <id>"` quietly ran against the demo workspace (or every workspace). They now
  stop with an "unknown option" error before doing anything. Every documented flag works as before. (#824)
- **Repo-wiki pages print file sizes the same way as the rest of the app.** The overview's Modules table and each
  module page's Files line now read `512 B`, `5.3 KB` or `38 MB`, where they read `1 KB`, `5 KB` or `38.0 MB`.
  (#825)

### Removed

- **`IMPORT_OCR_MAX_PAGES`.** It was documented as the cap on what one scanned PDF could spend on OCR, but nothing
  read it, and there was nothing to cap: an image import sends exactly one image to the vision model, and a scanned
  PDF is never sent to a model at all (it imports with a "this looks scanned" warning). A deployment that still sets
  it starts normally and the value is ignored. (#824)

### Security

- **A page you cannot open no longer reaches the assistant through the composer's "Apply documents" list.** Its
  content went into the prompt with only a workspace check, so a member who knew the id of a restricted page could
  get answers drawn from it. Such a page is now dropped unread. The assistant is told only that some applied pages are
  unavailable, never which ones. (#813)
- **A finalized revision can no longer be changed through its upload link.** The presigned upload URL stays valid for
  15 minutes, and anyone holding it could overwrite the revision's stored file after it was finalized, even after it
  had been reviewed and merged. The page then showed bytes nobody reviewed, which disagreed with its content hash and
  its search index. Every read of a finalized revision (the page view, indexing, compare, merge, export, llms.txt,
  the git remote, connectors) now fetches the exact object version finalize hashed. Finalize also hashes and records
  one read, so the recorded version is the one that was hashed. Revisions finalized before this release already carry
  their version and are protected too. (#818)

### Fixed

- **Decision-model calls now appear in the AI measurement stream.** Every other model call wrote an `ai.call`
  event to the backtest JSONL beside its `ai_usage` row; decision calls (the Jev pre-filters) wrote only the row, so
  backtests and `make tune` could not see them. (#825)
- **A page with broken frontmatter is read the same way every time it is read.** gray-matter remembers a source it
  failed to parse and, on the next read of the same text, quietly returns it unparsed. #775 fixed that for most
  reads; the git remote's push, indexing, the markdown-git connector, structural diffs, the plain-text importer and
  the conflict check still read through the cache, and now do not. (#825)
- **An embed snapshot no longer queues a second reindex of a page that already has one queued or running.** (#825)
- **Return paths after sign-in and connector setup refuse a backslash, whitespace or control character anywhere.**
  The SSO, GitHub and Figma callbacks only refused one right after the leading `/`, while the published-site sign-in
  refused any; they now share the stricter rule and fall back to their default page. (#825)
- **A local MCP server (`make dev-mcp`, or an agent client's stdio connection) no longer runs API background work.**
  Each stdio MCP process loaded the API's document, project, search and workflow modules whole, so it built their
  HTTP controllers and ran the agent mention reply sweeper, racing the API for the same pending replies. It now loads
  only what its tools use. The tools, their descriptions and what each kind of key is offered are unchanged. (#822)
- **A database blip during the Figma change check no longer takes the API down.** That background check had no error
  handler of its own. A failed query in it, such as Postgres restarting mid-tick, became an unhandled rejection and
  ended the API process. It is now logged and retried on the next tick, like every other background sweep. All
  background sweeps now share one timer helper, with the same intervals as before and still never two passes at
  once. (#820)
- **An AI answer wrapped in a sentence or a code fence is no longer thrown away by some agents.** Models asked for
  JSON often add "Here is the result:" or a ```` ```json ```` fence. Most AI features already looked past that, but the
  workflow builder, workflow steps, the learner's coach, the glossary suggestions, blueprint generation, chat harvest,
  source-recipe drafting and the repo wiki's release notes and diagrams each read the reply their own stricter way. A
  reply those features dropped as unreadable, so a run that ended with nothing, now goes through. They all read
  replies the same way now. (#819)
- **A graph store hiccup during indexing now fails the job and retries, rather than leaving duplicate or stale
  relations.** When ArcadeDB failed briefly while a page was being re-indexed, the indexer read that as "no relations
  yet" and wrote a second copy of each one, and a failure while moving a page's live version still marked the job
  done with search serving the old version's relations. The only error still ignored is a relation type the graph
  has not created yet. A failed write of the model-inferred relations now retries the same way; a model that fails
  still leaves the job alone and the previous inferred relations in place. Re-indexing a page also replaces its
  chunks in one transaction, so search no longer loses the page for the moment between dropping the old chunks and
  writing the new ones, and a write that fails keeps the old chunks instead of a partial set. (#817)
- **A failure halfway through an action no longer leaves half of it behind.** Inviting someone without a password could
  create an account with no invite link, which nobody could sign into and which a second invite refused as taken; the
  account and its link are now written together. "Link a source" with a new credential left a stray saved connection
  when the URL could not be read. Rotating your key through the old `POST /v1/me/api-key` route could revoke every key
  and mint none. A page report could start a paid check that its report never pointed to. Turning a chat's listening
  or search off deleted what was kept even when the switch then failed to save. Deleting an attachment could remove
  the file and keep its entry, leaving a broken link. Each of these now either completes in full or leaves nothing.
  (#816)
- **Handing the same object off to a tracker twice at once opens one ticket.** Two handoffs arriving together (a
  person and a handoff rule, or a double click) both opened a ticket, and the second one was left orphaned in the
  tracker behind an error. The second now waits and returns the first one's ticket. A ticket whose page was deleted
  no longer gets the same "deleted" comment on every sync tick while the tracker refuses to close it. (#816)
- **The activity feed, live updates and the audit log no longer report work that was rolled back.** An action that
  failed after recording itself could still show up in the feed, push a live update or notification, or leave an audit
  row, and a failed audit write could abort the action it was recording. Both now wait for the action to commit.
  (#816)
- **A double click or a burst of events no longer starts the same work twice.** Each of these was meant to allow
  only one at a time, but two requests arriving together could both get through, and most of them start a paid model
  run: Run on an agent (including a scheduled run that started at the same moment, or one started by each of two API
  replicas), a spec's drift check, a component draft, a workflow run on a page (started by hand or by several page
  events at once), the same agent-memory capture sent twice, and a connector sync (two Sync clicks, or two webhooks
  that should have been folded into one run). The same applied to opening a second merge request for the same
  branches, two custom templates with one name, a site's version and custom-domain limits, and deleting the last two
  projects of a workspace at once, which left it with none. The second request now gets the usual "already running",
  "already open" or "limit reached" answer, or joins the run the first one started. (#815)
- **Imports, memos, exports, workflow runs and connectors keep the caller's language when they start outside an HTTP
  request.** Started from a chat-bot turn, an @mention reply, a git push or a worker run that carries Russian, they
  recorded English, so the parse, transcript, export or workflow they kicked off wrote English text. The assistant's
  interactive turn and the AI settings suggestion had the same gap. (#814)
- **An operator graph query over MCP now stops at the row limit the server is set to.** `knowledge_query_graph`
  passed its own `limit` (up to 1000) straight to the graph store, so it skipped the `GRAPH_QUERY_MAX_ROWS` ceiling
  that `POST /v1/graph/query` applies, and the audit log recorded the limit asked for, not the one used. Both
  surfaces now run the same clamp and audit. A connector sync started with `knowledge_sync_connector` now records
  who started it; before, the run showed no actor. (#812)
- **Work a crashed worker leaves behind is now recovered instead of stuck forever, and finished work is never redone.**
  An agent run, workflow step, indexing job or connector sync that was still marked running after its worker died is
  retried, and one that keeps dying is marked failed with an error saying so. Before, an agent run that crashed on its
  last attempt stayed "running" for good and blocked that agent's schedule and triggers, and a connector sync held its
  connector's only sync slot until someone cancelled it. A connector sync that resumes after a crash also finishes the
  pages it was in the middle of, where it used to report success with those pages missing. A run that finished just
  as recovery picked it up is no longer reset and paid for a second time. A memo stuck on "analysing", or a page
  report stuck on "checking", after a crash is picked up again within ten minutes. A report check that fails to
  publish now goes back to open at once. (#809)
- **Two actions that land at the same moment no longer undo each other.** Pausing or cancelling a connector sync while
  it was working through a batch could be ignored: the sync set itself back to queued and carried on, after the run
  had already announced it was paused. Approving and rejecting the same workflow step at once could publish a page
  for a step that was rejected, or for a run that was cancelled. The second action now gets a "changed while you were
  acting on it" error. Two people approving a merge request at once could leave only one approval counted, so the
  approval gate stayed shut. Closing a merge request as it merged, or cancelling a sync as it finished, now leaves
  whichever happened first. A page's "please check" or "outdated" flag no longer lands over a Verify or Clear made a
  moment earlier. A sync's counters and warnings are no longer lost when a scoped fill or apply writes alongside it.
  An import that was retried after you submitted it no longer offers Submit again, so it can no longer create a
  second page. An export is built once. A worker restart used to start a second build, which could delete the
  finished file. An export whose worker died now ends as failed (ask for it again) instead of being retried. (#810)
- **A change that fails halfway no longer leaves part of itself behind.** When the assistant's "propose an update"
  could not open its merge request, the page kept a stray `assistant/…` branch with a finished revision on it. Now
  nothing is written. "Create page" on an agent finding could create the page and then fail to record it on the
  finding. Pressing it again then created a second copy. Now the page and the record are saved together. Restoring an
  earlier version of a source-backed page could pause the source and then fail, leaving nothing restored. Re-reading a
  source through a new recipe could save the page without its version marker, so the next sync took the recipe's
  output for a new upstream version. Any write whose content was refused, such as an invalid spec sent over MCP, no
  longer leaves an empty draft revision on the page. (#811)
- **An agent writing over MCP from an out-of-date revision now gets the same conflict as the REST API.**
  `knowledge_create_revision` and `knowledge_patch_document` used to return a plain error. They now return a 409 with
  `currentHeadRevisionId` and a `comparisonUrl` to compare against before retrying. (#811)

### Operations

- **Migration `20270103100000_connector_run_attempt`** adds `connector_runs.attempt` (integer, default 0). It is
  additive, so rolling back to the previous image is safe; that image ignores the column. (#809)
- **No mass wiki re-render from the new size format.** Wiki pages are re-rendered only when their source inputs
  change, so a codebase connector does not regenerate its whole wiki after this release. Each overview and module page
  picks up the new format the next time it is regenerated anyway, and that one revision (or merge request, under
  review sync) carries the size line's change beside the real one. Nothing to do. (#825)

## [0.46.1] — 2026-11-08

### Security

- **Password-reset and invite links are stricter.** A link works once, and setting a password ends every earlier
  link sent to that person. Upgrade promptly.
- **Connector webhooks do less work for unverified deliveries.** Upgrade promptly.

### Fixed

- **A repeated finalize no longer indexes a revision twice, and a stale save no longer overwrites a newer one.** A
  double-click, a client retry or an MCP retry on `POST /v1/documents/:id/revisions/:revisionId/finalize` wrote a second
  project commit and a second indexing job, and could set an already indexed revision back to `finalized`. It now
  reports the revision's current state and writes nothing. A draft finalized after another revision landed on its
  branch (another save, a merge) silently moved the head past that revision. It now answers `409` with
  `currentHeadRevisionId` and `comparisonUrl`, the same shape as the `If-Match` conflict, and the head stays where it
  is. The API spec and test fixture editors start a fresh draft on the next save after that `409` (#806).

- **Concurrent tree moves no longer corrupt the page tree or a child's restrictions.** Two pages moved under each other
  at the same moment (by drag, `POST /v1/documents/:id/move` or `PATCH` with `parentId`) could both succeed and form a
  parent cycle, and both pages then disappeared from `GET /v1/documents/tree`. Now one move lands and the other gets
  the existing `400`. A page created under a parent that was being moved into a restricted page at the same time kept
  the parent's old place, so it stayed readable outside that page's grants. It now follows its parent. Concurrent
  drops into one sibling list, and concurrent creates under one parent, no longer collide on a position. Two saves
  on one page at the same moment no longer fail with a `500`. A move or rename of a page that moved to another
  project during the call returns `409` and asks the caller to reload (#807).

- **Two admins demoting or removing each other at the same moment no longer leave a workspace with no admin.** Each
  request saw the other person as an admin and both went through, and only a platform admin could recover the
  workspace. Now one lands and the other gets the existing last-admin `400`. IdP role sync and SCIM follow the same
  rule. Removing a member now drops their groups and page grants in the same commit, so a failure partway no longer
  leaves those for someone who is no longer a member. A member edit that changes the role together with other fields
  (trusted operator, capabilities, taking the row over from an IdP) now writes all of them or none (#808).

## [0.46.0] — 2026-11-07

### Breaking

- **Usage responses report cost per currency.** `HTTP` `GET /v1/ai/usage` and `GET /v1/ai/usage/me` replace
  `costUsdMicros` with `costs: [{ micros, currency }]` on totals, buckets and series, and `GET /v1/ai/usage/logs` replaces it
  with `costMicros` and `costCurrency` (#793).
  **Migration:** read `costs`, with one entry per currency and an empty list when nothing was priced. Do not add entries
  of different currencies together.

- **A route, an agent and a thread now pin a model, not a provider.** `HTTP` `PATCH /v1/ai/settings` takes
  `chatModelId`, `reviewModelId`, `extractionModelId` and `decisionModelId` in place of the `*ProviderId` fields,
  `routing` holds model ids, and `PATCH /v1/assistant/threads/:id` and the agent routes take `modelId`. Providers no
  longer take or return `model`, prices or `capabilities`, and `GET /v1/ai/providers/choices` is now
  `GET /v1/ai/models/choices` (#798).
  **Migration:** read model ids from `GET /v1/ai/models`. Every existing provider got one model with the same id, so an
  id you stored for a provider still works as that model's id. Set prices and capabilities with `PATCH /v1/ai/models/:id`.

### Added

- **A provider now lists the models it serves** (#798). Settings → AI → Configuration shows them under each provider,
  including the default. **Fetch models** asks the provider what it has and adds the ones you tick; for a server with no
  model list, type the code name. Price and capabilities belong to the model.
- **Providers switch on and off from their row** (#798). While one is off, its models leave every picker and calls pinned
  to them fall through to the next choice. Turning it back on restores those pins.
- **Each agent can run on its own model** (#798), and **the chat picker lists models rather than providers**: every model
  marked **In chat** on an enabled provider, grouped by provider. An agent can still use a model that is not in chat, and a
  thread pinned to one that is switched off goes back to the workspace default on its next turn.

### Changed

- **Settings → AI → Configuration lists every provider in one place** (#792). "Default provider" and "Providers" are one
  list: the default is the first row, added providers follow it, and **Add provider** is the last row. Each row shows
  the work it serves, its model and endpoint, where its key comes from and its price, and **Test** checks that row.
  The default now saves from its own dialog rather than the page's Save button, and **Routing** has its own section once
  there is a provider to route to. Removing a provider now asks first.
- **Each provider has its own price** (#792). The old "Cost estimate" prices only ever applied to the default, so a
  routed provider on a model without a list price could not be priced from this page. A model with no price now says so
  on its row.

- **A pin that cannot run now tries the next choice** (#798). A thread pinned to a disabled provider used to skip the
  agent's pin and the workspace route and land on the default config. It now tries each in turn.

### Fixed

- **AI settings no longer squeeze their controls beside the settings rails** (#792). In a 1360px window the controls got
  about 200px and the Behavior fields overlapped. Sections now lay out by the width they actually have.
- **Saving a provider or a route keeps your unsaved AI settings edits** (#792). The refetch used to reset the whole form.
- **Four requests no longer reach another workspace's rows by id** (#789). A vote can no longer cite another workspace's
  page, and the feedback list no longer shows such a page's title. An API spec diff answers only for revisions of the page
  in the URL, cached or not. A provider's Test result is written only to that workspace's own provider. A connector's sync
  link can be removed only through that connector, and any other id now returns 404.
- **A raw graph query can no longer read another workspace's records** (#788). `POST /v1/graph/query` and
  `knowledge_query_graph` now accept only a listed set of functions and methods, so anything else gets a 400 that names it
  and shows the list, and a function a later ArcadeDB adds is refused by default. A returned row holding another
  workspace's id at any depth is dropped. A string value with a word before a parenthesis, such as `'billing (prod)'`, is
  also refused, because strings are not parsed. Use a `LIKE` pattern with `%` before the parenthesis instead.
- **Transcription costs on Usage are no longer rubles shown as dollars** (#793). 1 ₽ of speech-to-text read as $1. gen-stt
  reports rubles, so those rows now say ₽, and rows already stored are relabelled by the migration.
- **Usage never adds rubles and dollars together** (#793). Totals and each row show one figure per currency, side by side.
- **GenAPI chat costs are what GenAPI charged** (#793). Its proxy reports a cost in rubles on each call and Usage now stores
  it, where it used to estimate from USD list prices. A call that reports none is estimated from GenAPI's ruble price list.
  Older GenAPI rows keep their USD estimate.
- **Cached prompt tokens cost less on Usage** (#793). They were charged at the full rate, which overstated the cost whenever
  a provider's cache was hit. Token counts and budgets are unchanged.
- **A provider's price can be in rubles, and can have a cached rate** (#793). The provider dialog has a currency and a cached
  prompt price, and an existing price stays in USD.
- **List prices were re-checked on 2026-11-07, and `deepseek-chat` and `deepseek-reasoner` were removed** (#793). DeepSeek no
  longer lists them, so a provider on either shows no cost until it has its own price. `gpt-4-1` and Jev are now priced in
  rubles, as GenAPI lists them.

### Operations

- **`20270102100000_ai_models` survives a rollback** (#798). It only adds: the `ai_models` table, `model_id` columns, and
  a default on `ai_providers.model`. Each profile is copied to one model with the same id, and pins are copied across. The
  previous image still runs against it, but it reads the old columns, so a rollback loses models added and pins set since.
  The retired `*_provider_id`, `model`, price and capability columns go in a later release.

- **Migration `20270101100000_usage_cost_currency` is additive and survives a rollback** (#793). It adds columns with safe
  defaults and relabels stored gen-stt rows to RUB, and `cost_usd_micros` keeps its name. The previous image ignores the new
  columns, so it keeps working after the migration. A transcription it writes in that window is labelled USD, and stays so.

## [0.45.2] — 2026-11-05

### Fixed

- **`llms.txt` and `llms-full.txt` leave out archived pages** (#761). An archived page kept its title in the index and
  its full body in the dump, where agents read it as current. Its `.md` still reads by id.
- **A template with invalid frontmatter is refused every time** (#775). Pressing Save again after the error stored the
  broken source as a new version. A version already stored that way now reads with its source as the body, so someone
  can correct it.
- **An API spec whose YAML opens with `---` keeps its text** (#763). Such a page exported blank in every format, had an
  empty body in `llms-full.txt` and was missing from a published site's search.
- **A share link's zip keeps a page's text exact** (#762). A page containing `$$` or `$&`, as shell and regex examples
  do, came out altered in the archive.
- **A webhook honours a connector's review mode** (#764). A connector set to `review` or `step` wrote pages without
  review whenever a webhook fired. Webhook runs now stage their items and wait, like a manual run.
- **A webhook naming one page syncs only that page** (#765). On a connector with a page tree it also listed the whole
  source, staged every other page and warned about orphans that did not exist.
- **A web source's retry stops when its page is archived or gone** (#766). A retry left pending after that queued a new
  run with no delay after every run, forever, which could make Sync now answer 409.
- **A staged sync item no longer shows a restricted page to someone who cannot open it** (#767). A viewer of the
  connector's project could read the page's text, staged and current, by opening the run item. Such an item now refuses
  like the page does, and a run's tree lists it as "Restricted page". A new page whose source restricts it is readable
  only by those who can approve it.
- **A memo whose worker died no longer spins forever** (#776). A deploy during transcription stranded it, and the only
  way out was deleting it. After 30 minutes without progress it now fails and can be retried.
- **Watching a restricted page no longer reveals its title** (#773). A member refused on a page could read its title by
  subscribing to it, and someone who watched it before it was restricted kept seeing its renames. Watching now takes the
  page's own refusal, and the subscription list leaves out the title of anything the caller cannot open. Muting still works.
- **A guest with a page grant can read their notifications** (#777). They were notified but got 403 from the inbox, so
  they could never read, count or clear what was sent to them.
- **Entity reads accept any spelling of a key** (#756). `Service:Billing`, or a declared alias such as `сервис:биллинг`,
  answered not found although `service:billing` exists, over REST and MCP alike. Neighbours, impact analysis and trace
  now fold and resolve the key as a write does, and answer with the canonical one.
- **The activity feed names who created a branch, curated a relation, changed an attachment or submitted an import**
  (#755). Those rows credited nobody, under any `AUTH_MODE`, and the person who acted could be notified of their own
  act. Rows already written stay as they are.
- **A vote on a low-confidence answer stays** (#754). The thumb vanished on reload and pressing it again removed
  nothing, on the answers people most often downvote. Such votes already cast now read as votes, and can be retracted.
- **A conflict found again shows each page's own passage** (#757). When a page's edit reopened a conflict from the other
  side, one side could show the wrong page's quote, the other page's passage was lost, and the next edit to either page
  closed it as superseded even if the passage had not changed.
- **Reports on a restricted page stay with those who can open it** (#758). Any workspace member could list them, with
  their detail and quotes, report on such a page to learn its title, or close its reports, and a workspace editor could
  open a merge request on a page they cannot edit. These routes now refuse the way the page does.
- **A second report on a page keeps what its reporter wrote** (#759). A report on a page and kind that already had an
  open issue lost its description and corrected body without saying so. The description is now kept on the issue. A
  corrected body from someone who can edit the page opens a merge request if the issue has none, and otherwise the
  reporter is told it was not used.
- **Rendering a template no longer reveals a restricted page's title** (#774). A viewer refused on a page could read its
  title, or a restricted project's name, by rendering a template with `{{parent}}` or a page placeholder pointing at it.
  Such a value now renders as if it had not been given.
- **Assistant chat threads are private to the person who asked** (#772). Any workspace viewer could list and search
  everyone's threads, read them, rename them, rewind them or delete them, including answers quoting pages only the asker
  may open. A thread is now visible only to its asker, and to anyone else it reads as not found.
- **A push that adds a page and then edits it lands** (#768). Adding a page and fixing it in a later commit before
  pushing failed with a 404 and nothing landed.
- **A page behind a closed merge request appears once a later one lands it** (#771). It stayed out of every list, search
  and tree for good, with its content on the default branch. A page whose only merge request was closed stays hidden.
- **A merge by push cannot carry other pages past their checks** (#769). Pushing a merge together with a commit to a
  protected page, or a new page, landed them with no admin and no merge request. Such a push is now refused and nothing
  lands.
- **A merge by push needs edit on the merge request's own page** (#770). Someone who could only view that page could
  merge the request, and if they could not see it at all, the request read as merged while its change on that page was
  dropped.
- **Restricting a published page takes it off its sites** (#760). Restricting a page or project changed nothing already
  published, so anonymous readers kept getting the page, its markdown, search hits and Ask answers until the next build,
  and frozen versions kept it for good. Within 30 seconds such a page and its children now leave every version of every
  site, whichever way the restriction arrived. Lifting it brings them back.
- **A push from a shallow clone lands** (#779). `git push` after `git clone --depth 1` failed with a 500.
- **A parent archived alone no longer blocks pushes** (#780). Archiving a page without its children made every later
  push to the project fail, whatever it touched.
- **A push no longer names a merge request on a page the pusher cannot open** (#781). The remote printed its title and
  link. It now says only that the merge request was updated.
- **A run's warnings no longer name a page the reader cannot open** (#767). They carried the item's title and error on the
  run, its connector and the MCP tool. Such a warning is now left out for that reader.
- **Published sites leave out empty scaffold pages** (#782). A scaffolded project's skeletons reached anonymous readers,
  and their placeholder text reached site search. One with a real page under it stays in the nav, with no search text. A
  live version changes at its next build, and a frozen one keeps what it was built with.
- **An editor can no longer act on a staged item for a page they cannot open** (#783). Approving, retrying, editing or
  cleaning one up is now refused like reading it, and so is Approve all while a run holds such an item. Someone with
  access to the page, or an admin, approves it.

### Security

- **Outbound requests are checked more strictly, and a credential stays on its origin.** Upgrade promptly.
- **Avatar uploads are held to the allowed image types.** Upgrade promptly. The reverse proxy's `Caddyfile` changed too, so it
  has to be deployed with this release.

### Operations

- `Caddyfile` changed. A deploy installs the new file but does not restart Caddy, so run
  `docker compose -f docker-compose.prod.yml up -d --force-recreate caddy` on the box after it finishes.
- Migration `20261231120000_answer_signal_no_message` (#754) splits each answer signal holding a vote into a signal and a
  vote, and clears the message id on every signal. It survives a code rollback: the previous image reads these rows as it
  always did, with no schema change.
- Migration `20261231130000_unhide_pages_landed_past_closed_mr` (#771) lists pages stuck behind a closed merge request
  that have a default-branch head. It runs against the previous image, which reads the column the same way. A rollback
  does not hide them again.

## [0.45.1] — 2026-11-04

### Changed

- **`knowledge_list_branches` and `knowledge_list_captures` fit a tool result** (#743). Merged branches are never
  deleted, so 80 of them came to 65k characters, and 30 captures with their full text to 111k, past what a client hands
  its model. `knowledge_list_branches` now takes `name` and `openOnly` and returns 25 at a time with `nextCursor`
  (`limit` up to 100). `knowledge_list_captures` leaves out each capture's text unless `includePayload` is true. An
  agent that read the whole list now has to follow `nextCursor`. The REST routes are unchanged.

### Fixed

- **A search asking what a term is finds the page defining it** (#742). A glossary entry tied for the strongest match
  could rank 11th of 12, under pages that only mention the word. The chunk defining the term asked about now counts
  double, in English and Russian. A verified page's boost now only breaks near-ties: it no longer lifts a page over a
  clearly stronger match, which also stops keeping a page up to date from costing it its place.
- **Pages whose head came from a merge name who merged them** (#738). Search hits and citations reported the nil user
  and no name for those pages. Existing pages are corrected by a migration, from the commit that wrote them.
- **A push that reaches no merge request says so** (#737). Commits pushed just after a branch merged were accepted in
  silence and stranded there. The remote now says no merge request carries them and how to open one, naming the merged
  one if there is one.
- **Captured sections are headed in the page's language, not the writer's** (#739). A writer with a Russian UI capturing
  into English docs committed Russian headings into the page, and synced repositories inherited the mix. The merge
  request's title and description still use the writer's language, and so does its commit message.
- **A captured section no longer links to the page it sits on** (#740).
- **A page written on a branch keeps no empty draft on its default branch** (#741). A git push, a capture or a proposed
  page left a never-finalized first revision in the page's history. Existing ones stay until someone decides to remove
  them; they do no harm.

### Operations

- **Migration `20261231110000_merge_revision_authors`** (#738) sets `author_id` on nil-author revisions from the author
  of the project commit that wrote them. It survives a code rollback: it changes only nil-author rows, and the previous
  image reads the column the same way.

## [0.45.0] — 2026-11-03

### Added

- **Describe it interviews you before it drafts** (#731). After the description, the assistant asks short rounds of
  questions about what the description leaves open: who reads the project, what recurs, what a word means. Each
  question arrives with a suggested answer already picked, so Enter accepts a whole round, and every question also
  takes an answer in your own words. It looks up what the workspace already holds instead of asking you, and stops
  when nothing is left open, after five rounds at most. The side pane shows the outline and the terms taking shape
  as you answer. **Draft now** ends the interview at any point; pressed before the first round, it drafts from the
  description alone, as before. **Change** on an answered round reopens it and drops the rounds after it. A reload
  reopens the same round, and Back from Shape shows the finished interview. Terms the interview settled arrive in
  Conventions ready to keep.
- **`POST /v1/blueprints/generate` can interview before it drafts** (#731). Send `rounds` (the interview so far,
  `[]` to start) and the reply is either `status: "asking"`, with the next round of up to four questions (each with
  a recommended option), the outline so far (titles only) and glossary terms read off the person's words, or
  `status: "done"` with the blueprint. `draft: true`, a fifth answered round, or the scaffolder running out of
  questions ends the interview with a draft. Each asking round is billed as `blueprint-interview`. Without `rounds`
  the route drafts at once as before; its reply now also carries `status: "done"` and a `glossary` of terms the
  brief defines.

## [0.44.1] — 2026-11-03

### Changed

- **The new-project wizard uses a wide screen, and the browser's Back and Forward move between its steps** (#727).
  On Start, from 1024 px up, the blueprints are listed on the left and the selected one is previewed beside them:
  its full description, what it sets up, and its sections laid out across the width with their notes and pages.
  *Use this blueprint* or a double-click takes it; on a phone a tap still takes it at once. Create shows what it
  will make, with the full outline, beside the form. Conventions puts the styleguide and the glossary side by side.
  Every step has its own URL, so Back returns to the previous step instead of leaving the wizard, a reload keeps
  the step, and Cancel returns to the page you opened the wizard from.

## [0.44.0] — 2026-11-03

### Added

- **Excel workbooks (.xlsx) can be imported** (#707). Each visible sheet becomes a `##` section holding a table of
  its displayed values: formula results, dates as `YYYY-MM-DD`, hyperlinks as links. Empty sheets are skipped;
  hidden sheets, formulas with no saved result, and the charts, images, pivot tables and comments that do not
  carry over are listed in the import's warnings. Each sheet keeps its first 2000 rows, as a CSV does. `.xls`,
  `.xlsm` and `.ods` are still refused.
- **Link to a paragraph, list item, table or code block, not just a page** (#708). Hover a block and use the
  link control beside the comment one, or select text and choose *Copy link*. The link names lines of the page at
  the revision you were reading (`?revision=…#L40-L52`). Opening it scrolls to and highlights the passage. If the
  page has changed since, the passage is found again where it now sits, or the page says it is gone and links to
  the version that was linked. Agents get the same: `knowledge_get_document_content` and
  `GET /v1/documents/:id/content` take `lines` and return just those lines with a `reference` to cite.
- **A project can be created whole from a blueprint** (#716, phase 1 of 7: API only, the wizard comes next).
  `POST /v1/projects/scaffold` creates the project, its page tree and its conventions (a project styleguide,
  project templates, glossary terms) in one go: if any part fails, nothing is created. Three built-ins ship in
  English and Russian: *Discovery-first* (numbered research chapters and a decision summary), *Code product*
  (product, domain, discovery sessions, architecture, numbered ADRs, gotchas) and *Service documentation*
  (overview, information model, API, processes, UI/UX, integrations, testing, role model, FAQ); *Blank* creates an
  empty project. Scaffolded pages are visible to the workspace from the start. Until someone edits a page, it stays
  out of search, Ask, `llms.txt` and the knowledge-health counts, so empty skeletons never answer a question. The
  tree still shows them. A blueprint carrying a styleguide needs a workspace admin, as editing a styleguide does.
- **New projects start in a wizard at `/projects/new`** (#716, phase 2 of 7). *New project* in the sidebar
  and the projects roster opens a full-page flow: pick a start (*Blank*, *Discovery-first*, *Code product*,
  *Service documentation*), edit the page outline (rename, add, remove, reorder by drag or Alt+arrows, nest, turn a
  page into a numbered collection with its own template), seed a styleguide (workspace admins) and glossary
  terms, then name the project, choose the skeleton language (English or Russian), an emoji and whether it is
  restricted. *Create* makes the project and every page in one go, then opens it. The edits survive a reload. A
  restricted project is restricted before its first page is written, so its pages are never visible
  workspace-wide. `GET /v1/blueprints` lists the built-ins for any workspace member, and
  `POST /v1/projects/scaffold` takes `restricted`, `avatarEmoji` and `avatarColor`.
- **Any page can be a numbered collection** (#716, phase 3 of 7). Under *Page settings → Collection*, pick the
  template new child pages start from and a title pattern (`ADR {{n:4}}: `, `{{n:2}} — `, `{{date}} session`);
  the field previews the next title. *New page* on that page's row in the tree then opens with the next number
  already typed (`ADR 0020: `) and the template laid in. Its placeholders stay as `{{name}}` for you to fill, as
  in a scaffolded page, instead of the template asking for them first. Numbers count archived children too, so one
  is never handed out twice; gaps are kept. Collections from a blueprint work this way from the start. The rule is
  saved on its own, not with Publish. `PATCH /v1/documents/:id` takes `childTemplateRef` and `childTitlePattern`
  (a template that does not resolve in the workspace is a 404), and `POST /v1/templates/render` takes
  `skeleton: true`.
- **Blueprints can be saved, customised and read off an existing project** (#716, phase 4a of 7: API only, the
  wizard and settings tab come next). `POST /v1/blueprints/derive` turns a project you can see, in any of your
  workspaces, into a blueprint: its tree three levels deep, its pages' headings as their skeletons, numbered pages
  (`ADR 0007: …`, `01 — …`) or three or more same-shaped pages folded into a collection rule instead of copied, and
  its templates. Page text never leaves the source, and a page you cannot open contributes nothing, not even its
  title. Glossary terms are offered only when the project is in the same workspace. When the workspace runs the
  assistant, the new *Scaffolder* agent drafts a styleguide and a line of guidance per page; otherwise, or if that
  call fails, the result is the rules alone (`drafted: false`). Workspace admins can save blueprints, customise or
  hide a built-in, and reset or delete them (`POST`, `PATCH`, `DELETE /v1/blueprints`); `GET /v1/blueprints` lists
  saved ones after the built-ins, and `POST /v1/projects/scaffold` takes a saved blueprint's id as `blueprintKey`.
- **Start a project from one you already have, and keep blueprints for the workspace** (#716, phase 4b of 7).
  In the wizard, *From a project* lists the projects you can open in every workspace you belong to. Picking one
  copies its structure into the outline: page titles, section headings, numbered collections and templates, never
  page text. Shape then says where the outline came from and whether the assistant drafted the styleguide and
  guidance or the outline is rules only. Glossary terms from a same-workspace project arrive in Conventions as an
  unticked checklist. With no project anywhere, the picker shows what the built-ins look like instead. Workspace
  admins get *Save as blueprint* in the Shape step and *Save structure as blueprint* in a project's settings. A
  blueprint opened from a saved one can be updated in place, and one opened from a built-in can replace that
  built-in for the workspace. The new *Settings → Blueprints* page lists built-in and saved blueprints with their
  page tree and conventions. There, *Open in wizard* starts a project from one, a built-in can be hidden or reset,
  and a saved blueprint can be switched off or deleted. Saved blueprints appear under *Start* for every editor.
- **Describe a project and let the assistant draft its outline** (#716, phase 5 of 7). *Describe it* on the
  wizard's Start step is live. Say what the project is for, and optionally pick a built-in or saved blueprint to
  start from; the *Scaffolder* drafts a page tree with numbered collections, a line of guidance per page and a
  styleguide, which then open in Shape marked as drafted from your description. While drafting it may look at how
  the workspace's pages are organised and search what they cover, only as far as you can see them. It uses only
  templates the workspace offers, drops pages it got wrong instead of failing the draft, and nothing is created until
  *Create*. The card is hidden, and `POST /v1/blueprints/generate` answers 404, when the workspace has the assistant
  switched off. The model call is billed to the workspace as `blueprint-generate`.
- ***From a project* previews before it copies** (#716). Picking a project now shows the outline it gives (pages,
  collections, styleguide rules, glossary terms on offer) beside the list; *Use this outline* takes it to Shape.
  Both start panels use the full width of the wizard.
- **Agents can start a project from a blueprint** (#716, phase 6 of 7). Two MCP tools:
  `knowledge_list_blueprints` lists the built-in and saved blueprints with their page trees and conventions, and
  `knowledge_scaffold_project` creates the project from a blueprint key or inline blueprint JSON. It produces the
  same project the wizard's *Create* does. It needs an editor, or an admin when the blueprint carries a styleguide,
  and it is not offered to read-only keys. The generated `SKILL.md` describes the flow. Deriving a blueprint from a
  project and drafting one from a description remain wizard-only.
- **A *Research question* page template** (`builtin:research-question`): Question, Options, Criteria, Findings,
  Decision, Open questions.

### Changed

- **Creating a project no longer offers an "invite people" step**, and the quick create dialog makes only
  workspaces now. After a new workspace, its first project can still be a quick blank one, or *Start from a
  blueprint instead* switches into the new workspace and opens the wizard.
- **Google Sheets synced through the Google Drive connector arrive with every tab** (#707). They were exported as
  CSV, which kept only the first sheet; they are now exported as `.xlsx` and imported one section per tab. The
  "only the first sheet was imported" warning is gone. Existing Sheet pages change on their next sync.

### Fixed

- **The glossary no longer names pages a reader may not open** (#712). Settings → Glossary and
  `GET /v1/glossary` showed the title of a term's defining page to every workspace viewer, including people the
  page is restricted from. That title now reads as empty for them. Choosing a defining page, or suggesting terms
  from a page, now requires being able to open that page, and a refusal gives no title. Terms and definitions
  themselves are unchanged.
- **Table column labels are no longer glossary links** (#703). A header cell such as "Category" or "Status" was
  drawn as a link to the glossary entry of the same spelling. Header cells are now skipped like headings; the
  same word in a body cell still links.
- **Pages are decorated only with their own project's glossary** (#702). A page opened from search, a link or a
  merge request in another project was decorated with the terms of whichever project the switcher showed, or of
  every project when none was active. A page now links only terms defined in its own project.
- **Page links on share links and published sites stay on the share or site** (#705). A link written as a full
  app URL (`https://…/documents/<id>`) sent readers into the app, behind its login, even when the target was part
  of the same share or site; a link with `?branch=` lost its target; and title references (`[text](Page Title)`)
  showed as brackets or as a relative link that 404'd. Every spelling now opens the page's public URL when the
  reader may see it there, and keeps only its text otherwise. No link in a public page leads into the app.

### Operations

- Migration `20261231100000_project_blueprints` adds two new tables (`project_blueprints`,
  `project_blueprint_versions`). The previous image never reads them, so a code rollback is safe.
- Migration `20261230100000_scaffold_origin` adds three nullable columns (`document_revisions.origin`,
  `documents.child_template_ref`, `documents.child_title_pattern`), with no backfill. The previous image runs
  against it unchanged, so a code rollback is safe.
- The public reader reads `WEB_BASE_URL` (already set for the web container) to unlink any other link on the
  app's own origin. Without it, page links still resolve; other absolute app URLs are left as written.

## [0.43.0] — 2026-11-01

### Added

- **Hide a page's info rail** (#698). The rail beside a document (Overview, Verification, Revisions, Graph,
  Comments and the table of contents) can now be hidden from ⋯ → View → **Page details**, the same switch in
  the phone menu, or a panel button at the end of the title row; the page then reads at full width. The choice applies
  to every page and is remembered across sessions. Until someone chooses, viewers and guests get the rail
  hidden and editors and admins get it shown, as before. A link to a rail widget (`?tab=revisions`) still
  opens it, showing the rail for that visit only.
- **Pages that follow an external source** (#674, phase 1). "Add page → **Link a source**" takes a markdown file
  or an HTML page by URL and makes a page whose body belongs to that source: it reads the source at once (an
  unreadable URL is refused there, with the HTTP status), then again on its check interval (15 min to daily, or
  only when asked), on **Sync now**, or on a signed webhook (`X-Hub-Signature-256`, secret shown once). A fetch
  is conditional on the last ETag / Last-Modified, so an unchanged source writes nothing. A new version lands
  directly as a revision, never as a merge request, and the person who linked it is told. The page is
  read-only: the editor, REST revisions and uploads, MCP `knowledge_create_revision`, git push, merges and
  co-editing publishes are all refused with 409 `source-backed`, and the page shows "Follows its source"
  instead of Edit. A **Source** widget in the rail says where it reads from, when it last checked, and
  whether it is following, paused (with how many versions the source is ahead) or failing; it pauses,
  resumes and syncs. **Restore** on an earlier History row writes that revision back and pauses the source.
  A host that refuses without credentials asks for a token or a `Header-Name: value` header once and saves
  it as a connection for that host. Timeouts, 5xx and 429 retry at 1, 5 and 25 minutes (`Retry-After` can
  only lengthen one). After three failed syncs in a row, three 404/410s in a row (the page is then archived
  and the pages linking to it are marked outdated, "source removed"), or a restore, the owner gets an
  **alert**: a new `Sources` inbox category, and email like a mention. A `web` connector kind exists for
  the same sources set up from Settings → Connectors. Off unless `WEB_SOURCES_ENABLED` is on, and a
  workspace admin can switch it off as the `sources` feature; either way the routes 404 and the entry
  points are hidden.
- **A linked web page is read with an extraction recipe, and a layout change no longer reaches the page**
  (#674, phase 2). Each version of an HTML source is now checked before it is written. It must have content,
  keep at least 40% of the last good version's words, and keep most of its top headings (or match every
  landmark its recipe names). A version that fails is **held**: the page stays on its last good version, the
  Source widget says "Held for recipe review", and the owner gets a `held` alert (inbox and email). The
  interpreter agent drafts a recipe for review if one is configured. A new **Extraction recipe** page (from the
  Source widget, `/documents/<id>/source/recipe`) shows the recipe beside a live before/after preview with a
  pass/fail line per check and a match count per selector. The recipe has content and removal CSS selectors,
  landmarks, a heading-level map, and normalization rules: drop a section, rename a heading, rewrite a link
  prefix. Rules also apply to markdown sources. **Save** (or **Approve and publish** for a draft) is refused
  while any check fails. Saving re-reads the last fetched version through the recipe and writes the result
  as a new revision when it differs, so dropping a section removes it at once. A source whose layout changed
  but still passes shows "Layout changed" with a **Draft recipe** button, and no model is called until
  someone presses it. A body that is neither markdown nor HTML is now held rather than counted as a failed
  sync. New routes: `PUT /v1/documents/:id/source/recipe`, and `POST …/recipe/preview`, `…/recipe/draft`,
  `…/recipe/dismiss`.
- **A linked source can sync every page under its URL** (#674, phase 3). "Link a source" has **Also sync every page
  under this URL**, and a `web` connector has **Pages → This URL and every page under it**. The crawl follows every
  link on each page (navigation included) and the site's `sitemap.xml`, keeps to the URL's origin and path (`/docs`
  holds `/docs/x`, never `/docs-old`), drops query strings and fragments, and skips images and other files. Pages
  nest by URL path under the root page, so `/docs/a/b` sits under `/docs/a`, or under the root when there is no
  `/docs/a`. It asks one host one request at a time, a second apart. A first crawl creating more than 50 pages,
  or a later one adding plus dropping more than 20, waits as a reviewed run; the root page's Source widget says
  so and links to it. No crawl reads more than 200 pages. A page missing from three complete crawls in a row is
  archived and its linking pages marked outdated, as for a 404. A crawl stopped at the cap, or whose root failed,
  never counts a page as missing. Admins can lower the three limits under Settings → Connectors.
- **A crawled tree has one recipe for all its pages** (#674, phase 3b). The root page's Source widget links to a
  **Tree recipe** page (`/settings/connectors/<id>/recipe`). It is the same workbench as a page's recipe, with a
  **Preview on** picker that previews the recipe on the root page or any crawled page you can open. Every page
  without its own recipe reads with the tree recipe, and a page's own recipe still replaces it. **Save** is
  refused while the previewed page fails a check. Saving queues a sync that refetches each of those pages and
  reads it through the new recipe. A page that then fails is held on its own while the rest are updated, and a
  recipe change does not flag pages as "Layout changed". The interpreter agent can draft a tree recipe from the
  previewed page, with the same Approve / Reject review. A newly crawled page now goes through the tree recipe
  on its first version too, and its first version is kept as the baseline for the next. A new page that fails the
  recipe is not created: the run lists it as failed, saying which checks failed, and the next crawl tries again.
  A page's Source widget names "Tree recipe v*n*" when that is what it reads with. Editors can change a tree
  recipe, as they can a page's. New routes: `GET`/`PUT /v1/connectors/:id/source/recipe`, and
  `POST …/preview`, `…/draft`, `…/dismiss`.
- **A linked source can be an OpenAPI or AsyncAPI spec** (#674, phase 4). "Link a source" on a URL serving a spec
  (JSON or YAML with a top-level `openapi`, `swagger` or `asyncapi` key, such as `/openapi.json` or
  `/v3/api-docs`) creates an API reference page, stored as written. Each new version replaces it directly, with no
  merge request, whatever the workspace's breaking-change policy. Specs from repositories still go through merge
  requests. When a version breaks clients, the connector's owner gets a **breaking** alert (in-app and email).
  The pages that relied on a removed operation are asked for a check (see the next entry). A version that no
  longer parses is held: the page stays on its last good version, the Source
  widget shows the parser's message, the owner is alerted once, and the next version that parses lands normally.
  A spec split across files (a `$ref` to another file) is refused with "bundle the spec into one file", and a
  spec cannot be crawled. Recipes do not apply to a spec, so its Source widget says it is stored as written
  instead of linking to one.
- **Pages that rely on a source hear when it drops what they cite** (#674, phase 5a). Once a new version of a
  source-backed page is indexed, a page is asked for a check (`requested`, its owner notified) when it links a
  section the new version removed or renamed, or names an entity the new version no longer describes: a removed
  API operation, or a `relations:` entry gone from the source's frontmatter. No model is involved. The note says
  what went, for example "Its source “Vendor guide” changed: #limits removed; #auth is now #authentication". On a
  spec page the sections are its operations, so only the pages citing a removed operation are asked, not every
  page linking the spec. A page already flagged, archived, or itself following a source is left alone. Facts a
  model extracted are not compared, since its reading of the same text can differ between versions.
- **A source-backed page's trust follows its sync** (#674, phase 5a). It reads as **verified** while its source is
  healthy (not paused, not held for recipe review, no failed sync, and checked within two intervals; a manual-only
  source has no deadline) and **expired** otherwise. Its trust row reads "Synced from \<host\> · \<time\>" and has
  no Verify action, since nobody stamps a page its source writes (`POST /v1/documents/:id/verify` answers 409
  `source_backed`). A person's flag and an open report still outrank it. Search ranking, citations, the page tree
  and Knowledge health all read the same state. `DocumentDetailResponse.document.sourceSync` carries the host and
  last check.
- **The sentinel checks pages that link a changed source, and can propose the fix** (#674, phase 5b). When a
  source-backed page gets a new version, the pages linking it that the deterministic check did not already flag
  are judged against only what changed: the sections whose text differs, or a spec's changed operations. A page
  that links only sections that did not change is skipped, and a page linking a section sees only that section.
  A page the sentinel finds wrong is asked for a check (`requested`, its owner notified) with what is wrong in the
  note. At most 20 pages are judged per version; the rest, and pages not every member may open, are asked for a
  check with "not checked" in the note instead. A new **When a change may break a page linking this** setting on
  the page's Source widget (and **When a change may break a page** on a `web` connector) chooses between **Ask
  its owner to check it** (the default) and **Ask its owner and propose a fix**, which also opens the sentinel's
  corrected page as a merge request from the connector's owner. In that mode the pages the deterministic check
  flagged (a cited section removed or renamed) are judged too, for their fix, and keep the check's note. `PATCH /v1/documents/:id/source` takes
  `misalignment` (`flag` | `propose`), and both fields are now optional. A version arriving while the previous
  check still waits replaces it rather than queueing a second one. No check runs when the sentinel is switched
  off or has no model, or when the source has no owner; the deterministic flags still apply.
- **A page knows which pages link to it** (#673). Every internal link on a page's published version is now
  recorded with the heading it points at: the `/documents/<id>#heading` form the editor writes, and the same
  address pasted in full from this deployment's own web address (`WEB_BASE_URL`); links to anywhere else are
  not. A **Linked from** widget in the page rail lists those pages with the headings they cite, and appears
  only when there are any. `GET /v1/documents/:id/backlinks` returns the same list (`?anchor=` narrows it to
  one heading), and MCP `knowledge_get_document` now carries it as `backlinks`. A page the reader may not
  open is left out entirely, never counted, and pages still awaiting a merge request or archived are not
  listed. A link removed from a page drops off once its new version is indexed, and a deleted page takes
  its links with it. A draft branch links nothing until it is merged.
- **On a phone, a page's actions open as a side panel** (#685). Below 640 px the breadcrumb row used to split in two,
  the trail on one line and six small icons on the next. The row is one line again: the breadcrumbs, then a
  single button that slides the actions in from the right, each with its name (Watch, Share, Access, Copy page,
  Edit, Export, Save as template and the view options), so nothing hides behind ⋯ any more and Export keeps its
  formats in one menu. The panel holds focus while open, closes on ×, the backdrop or Escape, and hands focus
  back to the button. Wider screens are unchanged.

### Changed

- **Reviewing a sync run no longer covers page titles** (#674). The hover actions on a run's page list used to
  be laid over the row with no background, so the verbs were painted across the title and its status. The row
  now shows its likeliest action in words plus a **⋯** menu with the rest, in place of nothing on other rows,
  and its status wraps beneath. On a phone the page list opens full width.
- **A workspace with one project opens the rail on its pages** (#671). The left rail used to start on the
  project roster whenever it had not been left on Pages: after a first visit, a workspace switch, or a reload
  after going back. With a single project that meant clicking its only row before any page was reachable. Now a
  one-project workspace always loads straight into the page tree, server-rendered with no slide-in, on the
  desktop rail and the phone drawer alike. The project's name at the top still goes back to the roster and its
  **+ New project** button, and that stays put for the rest of the visit. Workspaces with no projects or with
  several behave as before.

### Operations

- **Source-backed pages are off until `WEB_SOURCES_ENABLED=true`** (#674, default `false`).
  `WEB_SOURCE_ALLOW_PRIVATE` (default `false`) lets a source fetch private or loopback addresses; it is
  separate from `CONNECTOR_ALLOW_PRIVATE_URLS` because any editor can link a source. Email alerts need
  `MAIL_NOTIFICATIONS_ENABLED` like every other notification mail. The migration only adds nullable or
  defaulted columns to `connectors` and `connector_links`, which the previous release never reads, so a
  rollback by retag needs nothing.
- **Each new version of a source-backed page can now cost up to 20 model calls** (#674, phase 5b), one per
  linking page judged, billed to the source's owner as the new `source-judge` AI usage operation. Only pages
  linking a changed section or the whole page are judged. Switching the `sentinel` agent off per workspace
  stops it, and the deterministic flags still run. No migration.
- **Spec sources (#674, phase 4) add one nullable column, `connector_links.held_detail`**, which the previous
  release never reads, so a rollback by retag needs nothing.
- **Crawled sources (#674, phase 3) add three nullable columns to `workspace_settings`** and three env ceilings:
  `WEB_SOURCE_CRAWL_MAX_PAGES` (200), `WEB_SOURCE_CRAWL_CONFIRM_FIRST` (50) and `WEB_SOURCE_CRAWL_CONFIRM_CHANGE`
  (20). A workspace value may only lower its ceiling. The migration is additive, so a rollback by retag needs
  nothing undone.
- **Extraction recipes (#674, phase 2) add a migration that only creates `source_recipes` and adds nullable
  columns to `connector_links`**, which the previous release never reads, so a rollback by retag needs
  nothing. Each `web` source now keeps its last fetched body (at most 5 MB) in the bucket under
  `workspaces/<ws>/sources/`. Recipe drafts are billed as the new `source-recipe` AI usage operation, and
  only run when a version is held or someone presses Draft recipe. The `interpreter` agent can be switched
  off per workspace like any built-in agent.
- **Run `make page-links-backfill` once after deploying #673** (in production, `node
  dist/scripts/page-links-backfill.main.js` in the API container). Pages indexed earlier have no recorded
  links until their next edit; the script reads each page's indexed published version and records them.
  Idempotent and safe beside a running worker; `--dry-run` only counts, `--workspace <id>` limits it to one
  workspace. The migration only adds the `page_links` table, which the previous release never reads, so a
  rollback by retag needs nothing.

### Fixed

- **Share links, published sites and exports showed a page's title twice** (#692). A page whose body opens with
  `# <its title>` (most imported, captured and agent-written pages) got the surface's own title, then the same
  heading again, and on a published site the title was also the first entry of "On this page". Share links,
  site pages and PDF, HTML and DOCX exports now drop that leading heading with the same rule the editor and the
  in-app reader use (#646). A first heading that says something else still shows. Stored markdown and the `.md`
  / `llms.txt` outputs are unchanged.
- **Clicking another page in a sync run's review did nothing** (#674). Switching pages rebuilds the editor
  pane, and the table controls' teardown read the already-destroyed editor and threw. That aborted the page
  update, so the first page stayed selected however many times another was clicked.
- **A source page's version in a sync run read as raw JSON** (#674). "Source version" in a run's page panel showed
  `{"lastModified":"Sun, 01 Nov 2026 01:42:48 GMT"}`. It now shows that date in the reader's language, or a
  short ETag when the source sends no date. A crawl waiting for confirmation also now says why above
  **Approve all** ("This crawl would add 60 pages…"). Before, that reason was stored but never shown.
- **A long word could push a dialog's title out of the window** on a small screen (#685). An unbroken name, address
  or id in a confirmation (or any dialog) widened the box past the screen edge, taking the buttons with it,
  and a dialog title that wrapped drew its lines on top of each other. Titles and descriptions now break long
  words onto the next line and the dialog stays inside the screen.
- **Every browser tab was titled "Knowledge"** (#644). The member app now names the route in the tab, in
  history and to a screen reader, from the same trail as the breadcrumb: `‹page› · ‹project› · Knowledge`,
  `Merge requests · Knowledge`, `AI · Settings · Knowledge`, in the UI's language, both in the server render
  and after each navigation. A page the reader may not open is never named. A page from another project now
  also gets its own breadcrumb, under its own project, instead of only "Pages".
- **In Russian at phone width the top bar pushed the account menu off-screen** (#647). The search trigger kept
  the full width of its longer placeholder, so at 390 px the bar was 421 px wide and Log out sat under a 7 px
  sliver. The trigger now gives way and truncates; the bar fits from 360 px up in both languages.
- **On a phone you could not publish an edit** (#681). The editor's action bar was wider than the screen in both
  languages (about 500 px of controls on a 360 px phone in Russian), so Save draft and Publish sat off the
  right edge, and the bar does not scroll. On a narrow bar, Assistant, Settings, Share and Cancel now move
  into the ⋯ menu, under the same names, and Save draft folds to an icon like its neighbours. Publish keeps
  its word. The bar fits from 360 px up in both languages. Wide screens are unchanged, except that Save draft
  now has an icon beside its label.
- **Three keyboard and screen-reader gaps** (#649). The page body in the editor is now announced as a labelled
  multi-line text field ("Page body"; a comment, a glossary definition and a template body each carry their
  own name) instead of an unnamed editable region. A closed side rail, such as the Filters rail on Merge
  requests, no longer leaves its invisible buttons in the tab order. Opening the notifications bell puts focus
  on the panel rather than on "Mark all as read", so the Enter that opened it can no longer clear every
  unread notification.

### Security

- **A failure partway through a security change could leave sessions signed in for good** (#656). Deleting an
  identity provider, a back-channel logout, a password reset or change, an admin disabling an account or
  overriding its password, and every SCIM change that removes access (deactivating, deleting or creating an
  inactive user, removing someone from a group, deleting a group, deleting a SCIM group mapping) used to commit
  the change first and end the sessions or access second. A crash or dropped connection between the two kept the
  change but not the revoke, and the retry was refused (the token spent, the provider gone, the IdP's logout
  token "replayed"), so nothing ever repaired it. Each now commits as one unit: both happen or neither does, and
  the retry works. A replayed logout token is still refused. The audit row and the "password changed" mail now
  go out only once the change has committed.

## [0.42.0] — 2026-10-31

### Breaking

- **Sign-in responses no longer carry the session token** (#650). `POST /v1/auth/login`, `/signup`,
  `/sso/exchange` and `/ldap/{providerId}/login` set it as an HttpOnly `kn_token` cookie instead, and their
  bodies hold only `expiresAt` and `me`. A write authenticated by that cookie must also send an
  `X-Requested-With` header, or it is refused with 403. `HTTP`
  **Migration:** a script or integration should use an API key (`Authorization: Bearer kn_…`), which is
  unchanged. A script that must sign in with a password reads the `ks_` token from the `Set-Cookie` header and
  sends it as `Authorization: Bearer`.

### Changed

- **A page opened directly (a reload, a shared link, a new tab) shows its text at once** (#643). The server
  used to send skeletons, and the title and body arrived only after the scripts loaded and made about twenty
  requests. The title, the revision line and the body are now in the first response, and the browser no
  longer asks again for the page or its content.
- **The rail no longer jumps when a page loads** (#643). The workspace switcher and the unread-notification
  badge now arrive with the page, instead of appearing afterwards and pushing the navigation down.
- **The rest of a page's rail loads after the page has drawn** (#643). History, changes, reports and the other
  previews used to be requested in one burst with the page's own data. Page views are now read once per visit.
- **The knowledge-base graph shows its time strip while the graph loads** (#643), instead of a grey box until
  the graph arrives.

### Fixed

- **A memo's update merge request says "update", not "gap"** (#551). The description now names what the
  meeting decided to do to the page.
- **Transcription rows in AI usage name the real speech provider and carry its cost** (#551). They used to
  say `openai-compatible` even on gen-api, and counted as unpriced. With gen-api the cost gen-stt reports is
  recorded; the usage log also shows each row's recording length (`audioSeconds`).
- **A captured page waiting for review no longer shows up as a page before its merge request merges** (#642).
  The knowledge-base graph drew it as a node, and clicking it opened a page that said "indexed" but could
  not load. A page's own graph could also reach it as a neighbour. The project page counts in the rail, on the
  projects list and on the project page counted it too, so they disagreed with the page list. A publicly shared
  subtree listed its title. All of these now leave it out until the merge request merges. Its reviewer still
  opens it from the merge request.
- **The editor no longer shows a page's title twice** (#646). A page whose text opens with its own title
  as `# Title` (most imported, captured and agent-written pages do) showed it in the title field and again as
  a heading at the top of the body, though readers saw it once. The editor now shows it only in the title
  field, and saving keeps the heading in the stored text exactly as it was. Renaming the page renames that
  heading too. A first heading that differs from the title stays in the body, as before. Shared drafts
  (`COLLAB_ENABLED`) created from now on leave it out the same way; a draft that already holds the heading
  keeps it and is not given a second one.
- **A failure part-way through an action no longer leaves it half done** (#658). Seventeen flows wrote one
  change as separate commits, so an error or crash in between left state nothing repaired. They now commit
  whole or not at all. Before this fix:
  - A merge request could open over a branch its readers still could not see.
  - A cancelled workflow run kept nodes that could still be approved.
  - An approved workflow step could open no next steps.
  - A synced or reverted connector page could raise a false conflict on the next pull.
  - A connector conflict could lose the upstream change silently, or be marked failed while its merge request
    was open.
  - A chat link code could be spent with no account linked.
  - A verification link could be spent with the address left unverified.
  - A signup could leave an account with no workspace, which the retry then refused as taken.
- **Changing a page's owner together with its parent or project now applies both** (#658). The owner change
  used to commit first and end the request, so the move was silently dropped. A PATCH that is refused for
  any reason now changes nothing, owner included.
- **A webhook or push that arrives as a sync run starts is no longer lost** (#658). It used to join a run that
  had already fixed its list of items. It now gets a run of its own.
- **Deleting a workflow while a run of it is starting is refused with the usual "runs in flight" error** (#658).
  It used to delete that run's history and keep the workflow.
- **Agent runs, connector syncs, imports and memos no longer get stuck when their job is lost** (#657). Each
  one is saved first and handed to the worker second, and if Redis was down or the process restarted in
  between, it waited forever: a scheduled agent never fired again, a connector refused every new sync until
  someone cancelled the stuck one, an import stayed "Queued" even after pressing Start again, and a memo sat
  "Uploaded". The worker now hands such a row over again after 10–15 minutes, and Start on a queued import
  hands it over at once.
- **An agent run whose worker died mid-run is retried on a default install** (#657). The recovery used to run
  only with `AGENT_SCHEDULE_ENABLED=true`, so with schedules off (the default) a crashed manual, trigger, lint,
  drift or memo run stayed "Running" forever. It now runs whatever that flag says, and so does the connector
  recovery whatever `CONNECTOR_SCHEDULE_ENABLED` says; the flags still decide whether scheduled runs start.
- **Merge-request and revision status badges are translated** (#648). The merge request header, the page
  header, the page's Overview rail and the History table printed the raw value (`open`, `indexed`,
  `finalized`), in English even in the Russian interface. They now read "Open" / «Открыт» and "Indexed" /
  «Проиндексирована», the same words the lists use, and a status the interface does not know yet still shows
  as itself.
- **The sign-in page no longer logs an error on every visit** (#645). With single sign-on off, its check for
  SSO buttons got a 404, which the browser printed in the console. `GET /v1/auth/sso/providers` now answers
  200 with `enabled: false` and no providers; every other SSO route still answers 404 while SSO is off.
- **The project crumb above a page opens the project** (#645), not the project list in settings.
- **On a phone the breadcrumb trail is readable again** (#645). A page's actions shared the trail's row and
  squeezed it to a few letters. Below 640 px the trail now has a row of its own with the actions under it, a
  short crumb such as "Pages" is never cut, and every crumb is a 24 px tap target.
- **The graph's time slider announces "Now" or a date to screen readers** (#645), not the drag hint.
- **Search results show plain text** (#645). An excerpt could show markdown as typed, such as backticks around
  `webhook-dispatcher` or `**` around bold text. Code inside a fenced block still shows, and names with
  underscores (`snake_case`) keep them.
- **The web server no longer sends `X-Powered-By: Express`** (#645), and app pages now state
  `Referrer-Policy: strict-origin-when-cross-origin` (the browsers' default) beside the other security headers.
- **Search results can be reached from the keyboard** (#651). In the search sheet and on `/search`, ↓ and ↑ now
  move through the results while you stay in the query field, Enter opens the marked one, and screen readers
  hear which result is marked. The bare relevance number beside each result (such as `0.0325`) is gone. It
  was a rank-fusion value, not a percentage, and read as a weak match.
- **A merge request's breadcrumb shows its title** (#651), not the first eight characters of its id.
- **The assistant's example prompts can be clicked, and come from your own pages** (#651). Clicking one puts it
  in the message box, ready to send or reword. The examples name the project's pages instead of topics that
  may not exist in your workspace. A chat with no title or messages yet is called "Untitled chat" (translated),
  not "New chat", so it no longer reads as a second New chat button.
- **The first visit to the knowledge-base graph reads it once** (#651). Right after signing in, the page read
  the whole workspace's graph, release tags and timeline, then read them again for the project. It now waits
  for the project and reads each once.
- **A wrong password is reported on the form** (#651), not only in a passing notification. The message appears
  under the fields and is read out by screen readers, the password field is marked invalid, and the cursor
  goes back to it.

### Security

- **Passwords, keys, emails and phone numbers said aloud in a memo are masked** (#551). Speech-to-text never
  writes them in a form the masker recognised, so a password read out in a meeting (`пароль от стейджа …`)
  reached the stored transcript and the model. The masker now masks the value after a word like `пароль`,
  `ключ`, `токен`, `password`, `api key` or `телефон`, an address read aloud (`… собака … точка ру`) and a bare
  `+` number. Chat harvest and chat search use the same masker, so a typed `пароль: hunter2` is masked there
  too. Short numbers after `token` or `ключ` may now be masked as well (`token limit [SECRET_1]`). Transcripts
  already stored are unchanged; delete a memo to remove one.

- **Scripts on the page can no longer read your session** (#650). The session used to sit in browser storage
  and in a cookie that scripts could read, so a script slipped into rendered content could copy a 30-day
  session and use it from anywhere. It is now a cookie only the server sees (HttpOnly, and Secure over HTTPS).
  Writes made with it must come from the app itself. Live updates, co-editing, images and signed-in pages work
  as before, and API keys and MCP clients are unaffected. Sessions that were open before the update move to
  the new cookie on their next page load, so nobody is signed out.

### Operations

- **The session cookie's `Secure` flag follows `WEB_BASE_URL`** (#650): set when it starts with `https:`.
  Production already sets it to the public https origin; no new variable. A rollback to an earlier image signs
  every browser out once (the earlier web looked for the token in browser storage, which this release
  empties); people sign in again, and no data is lost.

## [0.41.1] — 2026-10-31

### Fixed

- **The v0.41.0 deploy failed with the git remote on** (#662). The deploy's check for the `git` compose profile
  could not read the quoted values the deploy writes to `.env`, so it never built the git remote's image, and
  starting the stack failed on pulling it. Production stayed on v0.40.0 with the #636 migrations applied.

### Operations

- No new migrations. This release carries v0.41.0's migrations and its git remote; their Operations notes
  apply. Pages written while production ran v0.40.0 on the new schema have no commit in the history the
  git remote serves.

## [0.41.0] — 2026-10-31

### Added

- **A project can be cloned and fetched with git** (#636). `git clone https://<host>/git/<workspace id>/<project
  id>.git` with any username and a `kn_` API key as the password gives the project's pages as files: a page is
  `<slug>.md`, its children sit in `<slug>/`, and an API spec is `<slug>.yaml` or `.json`. Each file's first
  frontmatter line is `knowledge-id: <page id>`. The history is the page history: one commit per save, merge
  requests as merge commits, every branch, and release tags as tags. Commit authors are noreply addresses,
  never anyone's email. A clone holds only what the key's owner may open. A restricted page, and another
  person's private draft, are in neither their files nor their history. That means people with different
  access get different commit SHAs for the same history, and gaining or losing access to a page rewrites your
  history on the next fetch. Edits made in the web or over MCP arrive on the next `git fetch`. A capture key and a guest are refused.
  It is off unless the operator enables it (see Operations), and a workspace admin can switch it off under
  Settings → Features.
- **Pushing to a project works like pushing to GitLab** (#636). `git push origin HEAD:fix-terms` with a write
  key writes one revision per changed page, attributed to the key's owner; the commit keeps its SHA, so the
  next fetch fast-forwards. `-o merge_request.create` opens a merge request across every page the branch
  changed (`.target=`, `.title=`, `.description=` and `.draft` work as on GitLab), the remote prints its URL,
  and a later push to the branch reports the open one as updated. A new file on a branch becomes a new page
  behind its merge request, and a push that adds one with no merge request open opens a draft. `git mv`
  moves or renames a page and `git rm` archives it, both when the branch merges into the default branch.
  Merging a branch, in the web as well, now carries its moves, renames and archives. Pushing straight to the
  default branch works where you may edit every page it touches and none of them is protected. Pushing a
  local merge commit whose second parent is an open merge request's branch merges that merge request if every
  gate passes, and otherwise is refused with the gate's reason. A read key, a stale or force push, a deleted
  branch, a non-page or binary file, a changed `knowledge-id` and a directory without its page are refused
  with a `remote:` line saying why, in English or Russian. Pushed author lines are kept as your git config
  wrote them; the knowledge base always attributes a push to the key's owner.
- **Merge requests merge when the target moved, as long as the edits do not overlap** (#636). Two people
  editing different paragraphs of one page can now both merge: each page is merged 3-way against the point
  its branch started from, the way `git merge` does. Edits to the same or adjacent lines still refuse the
  merge. The refusal now says `conflict` and names the pages and line ranges, where it used to say
  `diverged` for any change on the target. The merge request's checklist gains a **Branch** row. It says
  whether the target moved and whether the branch still merges cleanly, and it offers **Update branch**.
  On a conflict it offers **Resolve conflicts**: a view that shows each page with git's conflict markers,
  where you keep what should stay and delete the markers. Update branch then merges the target into the
  branch as a new revision; nothing is rebased or rewritten.
- **Publishing a draft no longer stops for every change made to the page since you started** (#636). A
  published change to other lines is merged in. The editor asks you to review only when the same lines
  changed, and **Publish over it** still lets your version win there.
- API: `GET /v1/merge-requests/:id/conflicts` (pages behind the target, and each conflicting page with its
  hunks and marker text) and `POST /v1/merge-requests/:id/update-branch` (`resolutions`: one resolved body per
  conflicting page, pinned to the target head it was resolved against). Merge and publish refuse an overlap
  with 409 `conflict` and `details.conflicts`. `diverged` now means only that a target moved while the merge
  was landing, so retry. MCP: `knowledge_update_merge_request_branch`, and `includeConflicts` on
  `knowledge_get_merge_request`.
- **Agents can find and open merge requests by project branch** (#636). The new MCP tool
  `knowledge_list_branches` lists a project's branches. For each it shows the pages the branch changed that
  you can open, who wrote it last and when, and its open merge request. The default branch is not listed, and
  neither is anyone else's private draft. `knowledge_create_merge_request` accepts `projectId` and
  `sourceBranch` in place of a page. `knowledge_list_merge_requests` filters by `projectId`. The generated
  SKILL.md explains branches that span pages and, where the git remote is enabled, gains a **Git** section:
  the clone URL, a credential helper that reads `KNOWLEDGE_API_KEY` so the key never sits in a URL or
  `.git/config`, and how push options, `git mv` / `git rm` and refusals behave. A push now appears in the
  project's activity as one `git.pushed` entry per branch pushed, beside the revisions it wrote. The feed
  reads it as "pushed 3 commits to `fix-terms`".
- API: `GET /v1/projects/:id/branches` (viewer) returns the same list as `knowledge_list_branches`.
  Merge request rows carry `pageCount`, the number of pages their branch wrote. `GET /v1/merge-requests`
  takes `projectId`.
- **Clone a project from its page** (#636). Where the git remote is enabled and the workspace has git on, the
  project page's header has a **Clone** button. Its panel holds the clone URL, makes an API key for this
  workspace on the spot (read-only, or read and write for an editor; shown once), and gives the commands that
  clone with it through the credential helper SKILL.md uses. A new **Branches** widget on the project page
  lists every branch but the default one: its pages, its open merge request, and who wrote it last. Merge
  request cards say how many pages a change spans when it is more than one.
- API: `GET /v1/projects/:id/git` (viewer) returns the clone URL, or `url: null` while the git remote is off.
  It answers 404 with the workspace's `git` feature off.

### Changed

- **A merge request now covers every page its branch changed** (#636). A branch name belongs to the project:
  create `fix-terms` on two pages, edit both, and a merge request opened from either page lists both on its
  Changes tab, under an index of the pages with their line counts. Merging lands every page together or none
  of them. Each gate (draft, approvals, protected branch, style lint, breaking API changes) applies to every
  page, and merging needs edit access to all of them. Opening a second merge request from another page of the
  same branch is refused as a duplicate, and a `diverged` refusal now names the page whose target moved
  (`details.documentId`). Changed pages you cannot open are counted on the Changes tab, never named, and
  review threads on them are hidden from you. Existing merge requests keep the single page they had.
- **A page's merge requests include those opened from another page of the same branch** (#636). The page's
  Changes list, `GET /v1/documents/:id/merge-requests` and the `documentId` filter of `GET /v1/merge-requests`
  and `knowledge_list_merge_requests` now return every merge request whose branch changed the page, not only
  the ones opened from it. A merge request opened from a page you cannot open stays out of the page's list,
  as it already did in the workspace list.
- **Style lint and breaking-API acknowledgements follow the pages** (#636). Each changed page of a merge
  request gets its own lint check, so a new edit re-lints only the page it touched, and lint threads are
  reconciled per page. An admin's acknowledgement of breaking API changes covers the whole branch until the
  next edit to any of its pages, which needs a new acknowledgement as before.
- API: `GET /v1/merge-requests/:id/diff` adds `pages` (every changed page the caller may open, each with its
  own comparison) and `hiddenPages`. `compare` still describes the merge request's own page. Review threads
  carry `documentId`, the page a line or text anchor sits on. The MCP `knowledge_get_merge_request` tool returns
  the same `pages` with `includeDiff`.
- **A new private draft is numbered across the whole project** (#636). Starting a draft of a page used to
  name it `draft/<you>`, then `draft/<you>-2` and so on, counted per page. The number is now the first one free
  in the page's project, so a draft never shares a name with a draft you have on another page. Nothing else
  about drafts changes yet.
- **Your edits in a project now share one draft, and Publish publishes them together** (#636). Editing a
  second page while a draft is open adds that page to the same private draft instead of starting a new one,
  and the editor's button reads **Publish N pages** when the draft carries more than one. Publishing from any
  of those pages opens or reuses one merge request and merges every page at once, behind the same gates. If
  another page of the draft was published since you started, the editor says so, lets you review that page's
  changes, and publishes over each head you reviewed. Drafts you started before this release stay with their
  page until you publish or close them. A page you join to a draft that is already in review is readable by
  the page's readers straight away, as the rest of that merge request is.
- API: `POST /v1/documents/:id/branches/mine` returns `pages`, the ids of the pages the draft has revisions
  on. `POST …/branches/:branchId/publish` takes `onTopOf` as a **list** of reviewed default-branch heads, one
  per page (it was a single id). A `diverged` refusal adds `sourceHeadRevisionId`.

### Fixed

- **Reverting a page to an earlier version now saves it** (#636). Saving text a branch had held before (undoing
  an edit, say) used to report success while leaving the page as it was, because a save that matched any
  earlier version on the branch was treated as a duplicate. Now only a save identical to the current version
  is skipped.

### Operations

- Migration `20261221100000_project_commits` adds `project_commits`, `project_commit_parents`,
  `project_commit_changes` and a nullable `documents.slug`. It backfills one commit per finalized revision,
  plus one per archived page, at today's page paths. It also replaces the unique index on
  `document_revisions (document_id, branch_id, content_hash)` with a plain one. It survives a rollback: the
  previous image never reads the new tables and never relied on the unique index. Commits for writes made
  while it runs are missing from the history the git remote serves. On the laptop's dev copy (202 pages, 258 revisions) the backfill wrote 398 commits.
- Migration `20261222100000_project_branches` adds `project_branches` and a nullable
  `document_branches.project_branch_id`, and backfills one project branch per (project, branch name). Where a
  merge request came from a branch name that several pages in one project share, those pages' branches are
  split and every one but the earliest is renamed `<name>-<first 8 characters of the page id>`. Each keeps its
  merge request, and a `?branch=` link to a renamed branch stops resolving. A page's default branch is never
  renamed. The dev copy (202 pages, 214 branches) got 55 project branches and two renames. It survives a
  rollback: the previous image never reads the new column, and branches it creates meanwhile are filled in on
  the next cross-project move or by the release that makes the column NOT NULL. Multi-page merge requests and
  the shared draft read them.
- Migration `20261223100000_breaking_ack_commit` adds a nullable `merge_requests.breaking_ack_commit_id` and
  fills it for every open merge request whose breaking-API acknowledgement is current, so none needs to be
  given again. It survives a rollback: the previous image never reads the column, and this release keeps
  writing `breaking_ack_revision_id` for it. An acknowledgement given while rolled back is not current after
  upgrading again and has to be given once more.
- Migration `20261224100000_revision_id_line` adds a nullable `document_revisions.id_line`, the id line a
  pushed file carried, so the remote serves it back byte for byte. No backfill. It survives a rollback: the
  previous image never reads it, and a pushed revision it serves gets the canonical id line, which changes
  that file's SHA for anyone who fetches from the rolled-back remote.
- With the git remote on, the `git` service now writes: revisions, pages, branches and merge requests, through
  the same code the API uses, so it needs the same Postgres, MinIO and Redis access it already has from
  `.env`. Pushes count against `PUBLIC_RATE_LIMIT_PER_MIN` per IP, as fetches do. A push is read into memory
  whole and capped at 256 MB.
- New env var `GIT_NOREPLY_DOMAIN` (default `knowledge`): commit emails are
  `<userId>@users.noreply.<domain>`, never a person's address. Each commit keeps the domain it was written
  with, so a change applies to new commits only. Set it before this release if the domain should differ.
- The git remote is a sixth process of the api image and is **off by default** twice. To turn it on: add
  `git` to `COMPOSE_PROFILES` and set `GIT_REMOTE_ENABLED=true` in the GitHub `production` environment, then
  deploy. With the profile on, the deploy also builds `knowledge-api-git` (the `git-runtime` stage of
  `Dockerfile.api`: the api image plus the `git` binary, about 96 MB more), and compose starts the `git`
  service with a new `gitcache` volume. The Caddyfile now routes `/git/*` to it and answers 404 there while
  it is not running, so leaving it off changes nothing. New env vars, with defaults: `GIT_REMOTE_ENABLED`
  (`false`), `GIT_PORT` (`3002`), `GIT_CACHE_DIR` (the OS temp dir; `/var/cache/knowledge-git` in the image).
  The volume is a cache: deleting it costs one rebuild per project and access set from Postgres and MinIO,
  and nothing else. Fetches go through the Cloudflare Worker, which gives up after about 100 s, so the first
  clone of a very large project can time out; the repository keeps building, and a retry finishes it. Rolling
  back is safe: nothing writes to the database, and the previous image has no `git` service.
- `Dockerfile.api` now ends with the `git-runtime` stage, so an untargeted `docker build -f Dockerfile.api`
  builds the git image. The deploy and the dev compose file name `--target runtime` for the api image; any
  other script that builds it must too.

## [0.40.0] — 2026-10-30

### Added

- **The first click on a page no longer sits there on a cold cache** (#627): once the app has loaded and
  gone idle, the browser fetches the code for the five places you open most — kept per person, in your own
  browser, as route shapes only (`/documents/:id`, never a page id or a search) — or, in a new browser, for a
  page and the sidebar's destinations. Hovering or focusing a link starts its code too. On a throttled cold
  load a sidebar link went from about 0.8 s to 0.1 s and a page in the tree from 2.7 s to 0.1 s. Nothing is
  fetched for a section the workspace switched off, or on a Save-Data or 2G connection.
- **A slow navigation now says so** (#627): when a page takes longer than a moment to arrive, a thin bar runs
  along the top of the content and the link you clicked shows a spinner. A page whose code was removed by a
  deploy while the tab was open now loads by a full reload instead of doing nothing.
- **A page opened from the tree draws at once instead of showing a placeholder** (#628): resting the pointer
  or focus on a link to a page for a tenth of a second reads that page ahead of the click, and going back to a
  page you just read shows it immediately while it checks for changes. A pointer sweeping down the tree reads
  nothing, at most two pages are read ahead at a time, and nothing is read ahead on a Save-Data or 2G
  connection. A page you cannot open is refused on the click exactly as before; reading ahead shows nothing.

### Changed

- **Workflows and Memos moved under Knowledge base** in the sidebar, and the Knowledge base group now sits
  right below Home (#627).

### Fixed

- **Opening a page, the editor, the assistant or a project page directly no longer fails with a server
  error** (#630): since 0.39.0, reloading or following a link straight to one of these pages could answer 500
  while clicking to it inside the app worked. The server bundle now keeps its modules' execution order, and
  the build fails if any of its chunks cannot load on its own.
- **A collapsed comment thread shows who started it again**: the one-line summary of a folded thread, on a
  page and in a merge request, had lost the opener's avatar and left an empty gap before the text.

## [0.39.0] — 2026-10-29

### Added

- **Agents can change a few lines of a page without resending it** (#603): the new MCP tool
  `knowledge_patch_document` takes a `baseRevisionId` and a list of line-range edits
  (`startLine`..`endLine`, 1-based and inclusive, replaced by `content`; an empty `content` deletes the range,
  `endLine = startLine - 1` inserts, and `startLine` one past the last line appends). It writes a new revision
  just as `knowledge_create_revision` does, and the page keeps its frontmatter. Lines are numbered
  in the `markdown` that `knowledge_get_document_content` returned for that revision. The call is refused when the
  branch head has moved past `baseRevisionId`, when edits overlap, or when a line lies outside the page. It is a write tool, so
  read-only keys do not see it.
- **Agents can write a page from a file instead of pasting it** (#602): the new MCP tool `knowledge_start_upload`
  opens a draft revision and returns a presigned PUT URL, valid for 15 minutes, with a ready-to-run
  `curl --upload-file` command. Once the agent has uploaded the file from its own machine,
  `knowledge_finalize_upload` makes it the branch head and indexes it. The API still never streams a file
  body: this is the REST upload flow (`POST :id/uploads` → PUT → finalize) exposed as two tools, and it works
  over stdio and HTTP alike. For a new page, `knowledge_create_document` takes `upload: true` in place of
  `content`. A markdown file without a frontmatter block keeps the page's current tags and relations, as a pasted
  body does. `baseRevisionId` refuses the upload when the branch head has moved, and a spec or fixture that fails
  validation is refused at finalize, with the draft kept for a corrected upload.
- **A workspace admin can switch sections off** (#604): Settings → Features lists Workflows, Knowledge
  health, QA, Analytics, Captures, Memos, Contradictions and the Assistant. A section that is switched off
  disappears for everyone in the workspace: its nav entry, its pages (a link to one lands on Home), its rail
  widgets on a page, its API routes (404 with `details.feature`) and its MCP tools. Switching it off deletes
  nothing, and switching it back on brings everything back. Work behind it, such as the arbiter, the
  harvester and analytics recording, keeps running under its own settings.
  `GET /v1/workspaces/:id/features` returns the list to any member, and `PUT` (workspace admin) replaces it. See
  [docs/features/70](docs/features/70-feature-toggles.md).

### Changed

- **Knowledge health, Analytics, Captures and Contradictions sit under one "Knowledge base" node in
  the sidebar** (#605). The node opens like a page-tree node, opens on its own when you land on one of
  its pages, and stays as you left it for the rest of the session. While it is closed, the node is
  highlighted if the current page is inside it. Analytics is still listed for workspace admins only.

### Fixed

- **Trusted-operator graph queries return what they ask for** (#589): `POST /v1/graph/query` and the
  `knowledge_query_graph` tool returned no rows for `count(*)`, `GROUP BY` or any query that projected
  away `workspaceId`, and `SELECT FROM Entity LIMIT 3` could come back empty when the first three
  entities in the store belonged to another workspace. The workspace scope now narrows each type the
  query reads, so aggregates, grouping, limits and subqueries behave as written. The tool description
  lists the queryable types and their key fields (`Entity.entityKey` holds `op:*`, `component:*` and the
  like). A query naming anything else after `FROM`, such as `V`, `schema:types` or a record id, is
  refused with a 400 that lists the allowed types. So is a comment, a `#`, `MATCH`, or a function that
  reads an index by name (`vector.neighbors`, `search_index`, `eval`), which could reach another
  workspace's rows past the scope. A query ArcadeDB
  rejects (a syntax error, an unknown property) is now a 400 carrying ArcadeDB's reason, not a 500.
- **The project roster no longer logs a failed request** (#619): opening Settings → Projects with no
  project selected asked the API for a project with an empty id and got a 400 on every visit.

### Operations

- Migration `20261220100000_workspace_feature_toggles` adds `workspace_settings.disabled_features`
  (`text[] NOT NULL DEFAULT '{}'`). It is additive and survives a rollback: the previous image never reads the
  column, so every section is on again until the release is redeployed.

## [0.38.0] — 2026-10-28

### Added

- **Memos** (#551): `POST /v1/memos` reserves an audio recording (mp3, m4a, wav, ogg, webm)
  in a project and hands back a presigned upload, `POST /v1/memos/:id/finalize` confirms it, and
  `GET /v1/memos`, `GET /v1/memos/:id` and `GET /v1/memos/:id/audio` read it back. A memo is visible
  only to the person who uploaded it; anyone else gets a 404. Reserving is refused, with the variable
  to set, until a speech-to-text endpoint is configured. Once uploaded, the worker transcribes the
  recording through that endpoint in ten-minute pieces and stores one transcript with timestamps, in the
  language spoken, with emails, phone numbers, card and identity numbers and credentials masked before
  it is written. Each transcription is a `transcription` row on the AI usage page, with the audio's
  length. The new **Secretary** agent then reads the transcript against the knowledge base, searching as
  the uploader, and proposes at most `MEMO_MAX_PROPOSALS` pages to create or update. Each opens as an
  ordinary merge request in the uploader's name, linking back to the moments of the recording it rests on
  (by time only, never the memo's title or words). A new page stays out of the tree and search until it
  merges. A proposal citing a moment the recording does not have, or rewriting a page the agent never
  read or the uploader cannot open, is dropped and listed as dropped. The uploader gets one notification
  when the proposals are open; a memo that settles nothing ends with none.
- **Memos** in the sidebar (#551): upload a recording (pick or drop it; an over-long or oversized file
  is refused before it uploads), then follow it from Transcribing to Done. A memo's page shows the
  transcript beside a player, the summary, each proposal with its merge request, and the proposals that
  were dropped and why. Clicking a line plays from it, and a proposal's timestamps play the moments it
  rests on and mark them in the transcript; the links in its merge request open the same place. When the
  server has no speech endpoint, the page says which setting to add instead of offering an upload.
- A failed memo can be **retried** from the step it failed in (`POST /v1/memos/:id/retry`), and any memo
  **deleted** (`DELETE /v1/memos/:id`) with its audio and transcript; merge requests it opened stay. Audio
  is purged after `MEMO_AUDIO_RETENTION_DAYS`; the transcript and proposals are kept and the page says the
  recording was removed. Agents can read their own memos over MCP with `knowledge_list_memos` and
  `knowledge_get_memo` (the transcript comes wrapped as untrusted data).
- Memos can be transcribed by **gen-api** (#584): `TRANSCRIPTION_PROVIDER=gen-api` with
  `TRANSCRIPTION_API_KEY` sends each piece of a recording to gen-api's `gen-stt` (0.45 ₽ a minute, built for
  Russian) without a base URL. `gen-stt` returns text without timestamps, so for gen-api a recording is cut
  at pauses into pieces of at most a minute, and a proposal's timestamps still point at the right minute.
  The Memos page names `TRANSCRIPTION_API_KEY` when the key is missing.

### Fixed

- Merge request pages load again (#576). Since v0.30.1 opening one failed in the browser with
  `ReferenceError: Cannot access '…' before initialization`.

### Operations

- Migration `20261219100000_memos` adds the `memos` table and a nullable `ai_usage.audio_seconds`
  column. Both survive a rollback; the previous image never reads them.
- New env, all defaulted and off: `TRANSCRIPTION_PROVIDER` (`none`), `TRANSCRIPTION_BASE_URL`,
  `TRANSCRIPTION_MODEL` (`whisper-1`), `TRANSCRIPTION_API_KEY`, `MEMO_MAX_BYTES` (200 MB),
  `MEMO_MAX_MINUTES` (120), `MEMO_MAX_PROPOSALS` (3), `MEMO_AUDIO_RETENTION_DAYS` (30; 0 keeps audio). See
  docs/features/68.
- The `api` image now carries `ffmpeg`/`ffprobe` (Debian package). The memo worker shells out to them.
- To turn memos on, set `TRANSCRIPTION_PROVIDER=openai-compatible` and `TRANSCRIPTION_BASE_URL` (plus
  `TRANSCRIPTION_API_KEY` for a hosted server) in the GitHub `production` environment before tagging.
  Left unset, memos stay off and the page says so. Or set `TRANSCRIPTION_PROVIDER=gen-api` and
  `TRANSCRIPTION_API_KEY` (a gen-api key) alone (#584).

## [0.37.0] — 2026-10-27

### Added

- **Connectors → Connections** (#564): a tab listing the accounts connectors sign in with — provider,
  account, how it authenticates, and which connectors use it — with **Add connection**, **Replace token**
  and Delete (refused, with the reason, while connectors still use it). Adding one is a short flow:
  pick the service, then paste a token (the service says whose it is) or install the GitHub App / sign in
  with Figma in another tab; the dialog moves on by itself when that tab finishes, without needing focus.
  An account already connected is offered first, and once you have signed in through OAuth or the App
  you are not asked for a token. The connectors list tab is now called **Connectors**.
- **Add connector** now connects an account and then links what it reaches to projects in one pass
  (#564): repositories (GitHub, GitLab) with a branch and an optional folder, Confluence spaces, Jira
  projects and Notion databases are picked from a searchable list; other kinds keep their typed fields.
  Each resource can go to several projects, and each pair becomes its own connector — one repository
  into two projects from two folders, or several spaces into one project. Pairs already linked are shown
  rather than duplicated, and the result lists every connector created with a link to finish its
  settings. Editing a connector picks which connection it signs in with instead of re-pasting a token.
- `/v1/connections` (#564): a workspace's connections — one account's access to GitHub, GitLab, an
  Atlassian site, Notion, Google Drive, Linear, Zendesk, Intercom or Figma — shared by every compatible
  connector. Saving a token asks the provider whose it is and shows the login; saving the same account
  again rotates the token for every connector on it, and a token for another account is refused on
  rotate. A connection still used by connectors cannot be deleted (the 409 names them).
  `GET :id/resources` lists what a connection reaches (GitHub and GitLab repositories, Confluence spaces,
  Jira projects, Notion databases) and `POST :id/links` turns resource↔project pairs into one connector
  each, reporting pairs that are already linked instead of duplicating them. `GET /v1/connections/wait`
  is a long poll that answers when the workspace's connections change.

### Changed

- Finishing a GitHub authorisation, installing the GitHub App or connecting Figma now ends in the tab the
  provider opened on one page that says what happened (#564), and closes that tab itself where the
  browser allows. A failure stays open with the reason and a way back to the page the flow started from.
  An expired or forged link says so there instead of landing on the connectors list with no message.
  An App installation and a Figma grant each become a connection in the workspace, so they can be
  reused by any connector of a matching kind.

### Operations

- Migration `20261218100000_connections` adds the `connections` table and `connectors.connection_id`
  (#564). It is additive: `connectors.credential` stays populated and is still read when a connector has
  no connection, so rolling back to the previous image keeps every connector syncing. Existing
  connectors are bound to connections by the API on boot (logged as `bound N connector(s) to a
  connection`), and connectors that hold the same token, App installation or Figma grant share one;
  every recorded GitHub App installation also becomes a connection. Nothing to run by hand. The
  inline `connectors.credential` is dropped in a later release, after which a rollback past this one
  would need the column restored — see [docs/features/69](docs/features/69-connections.md).

## [0.36.0] — 2026-10-27

### Added

- A Figma connector can **Connect with Figma** instead of taking a pasted personal access token (#557).
  The admin approves read access on figma.com and lands back in the setup; the connection renews itself,
  so there is no token to rotate or expiry date to type in. The connector page's *Figma access* card
  shows which Figma account it acts as, with Reconnect and Disconnect, and an existing token connector
  can switch from there. Without the OAuth app configured, the setup and the connector page are exactly
  as before.
- A project's page lists the connectors that feed it (#553), with each repository's URL and branch, and
  a workspace admin can **Connect repository** from there: the setup wizard opens with the project
  already chosen as the destination.
- `POST /v1/ai/agents/archaeologist/run` takes `projectId` (#553). Without a `connectorId` it reads that
  project's only repository, and refuses a project with none or several, naming them.

### Changed

- A connected repository now belongs to its project for the assistant (#553). The *Connected
  repositories* list names each repository's project and puts the current page's project first. In a
  workspace with no restricted projects, the same repositories are listed as before.

### Security

- A repository connected to a restricted project could be listed and read through the assistant's code
  tools (`code_tree`, `code_search`, `code_outline`, `code_read`) and its work-item tools by any member,
  including people who cannot open a page of that project (#553). It is now left out of the list, and
  calling a tool with its connector id answers *not found*. This is checked on every call. Background
  agent runs (archaeologist, component drafts, the PR drift sentinel) write findings the whole workspace
  reads, so they no longer read a restricted project's repository at all. Starting one against such a
  repository is refused when you press Run.
- Any member could see the connectors of a restricted project, with their names, repository URLs and
  run errors, in *Settings → Connectors*, through `GET /v1/connectors` and `knowledge_list_connectors`,
  and by opening the connector or its runs by id (#555). Those connectors are now left out of the list
  for anyone who cannot open the project, and their connector and run routes and MCP tools answer
  *not found*. A member granted the project, and a workspace admin, see them as before.

### Fixed

- With `AUTH_MODE=none`, pages in the default workspace never finished indexing (#544): they stayed
  *finalized*, and their ingestion jobs failed with "workspace deleted" whenever `make auth-bootstrap`
  had not created that workspace's row. Since 0.33.0 the worker had read a missing row as a deleted
  workspace. Only a deleted workspace (#479) now stops indexing, the same rule the API applies. A job
  refused for a deleted workspace is no longer retried by the stale sweeper on every tick, where it
  could crowd out the retry of genuinely failed jobs.
- The Figma connector's **Test connection** failed with "the token needs the `projects:read` scope"
  for a token created with the scopes Figma offers today (#549). Figma has renamed projects to folders, and a
  token issued with the new `folders:read` scope cannot call the old project endpoints. The allowlist is
  now listed through Figma's folder endpoints, which also reach files in nested subfolders that were
  previously reported as outside the allowlist. When Figma refuses an entry, the message now includes
  Figma's own reason. The form asks for `folders:read`, and the allowlist accepts `folder:<id>` and
  `…/files/folder/<id>` links beside the existing `project:` ones.
- A git connector's repository step fell back to the Repository URL and token fields with no explanation
  when the GitHub App was only partly configured, so it looked like a deliberate PAT-only setup (#552).
  An admin now sees which keys are missing (the App's ID, private key and slug, or OAuth's client ID,
  secret and `SETTINGS_ENCRYPTION_KEY`) above those fields, and the API logs the same at boot. With
  every `GITHUB_APP_*` key empty the step looks as it did before: PAT fields, no hint.

### Operations

- Connect with Figma (#557) needs a **private** Figma OAuth app (a draft app works only for its developer
  and plan admins) with the redirect URL `$API_PUBLIC_URL/v1/connectors/figma/callback` and the scopes
  `folders:read file_content:read file_metadata:read current_user:read`. Set `FIGMA_OAUTH_CLIENT_ID` as a
  GH `production` variable and `FIGMA_OAUTH_CLIENT_SECRET` as a secret; both default to empty, which
  keeps the feature off. It also needs `SETTINGS_ENCRYPTION_KEY`. Migration
  `20261217100000_figma_oauth_grants` only adds a table, so it survives a rollback; a rolled-back image
  cannot read the grants, and an OAuth-connected connector then fails Test connection until it is rolled
  forward or given a token.
- Production now carries the GitHub App keys (#552): `GH_APP_ID`, `GH_APP_SLUG`, `GH_APP_CLIENT_ID`,
  `GH_APP_CLIENT_SECRET` and `GH_APP_PRIVATE_KEY` (base64 of the `.pem` on one line) in the GitHub
  `production` environment. The App must allow installation on **Any account**, or no organisation can
  install it. Existing token-based connectors are unaffected.

## [0.35.0] — 2026-10-26

### Added

- A Redis read cache for answers that are the same for every caller (#472): a revision's raw bytes, a
  search query's embedding and a workspace's knowledge-health settings. Off by default
  (`READ_CACHE_ENABLED`); with it on, an unchanged page's content skips object storage, a repeated
  search skips the embedding call, and every page view and search skips the settings read. Nothing
  filtered by page permissions is ever cached, a settings change reaches every process on the next
  request, and with Redis down every read still answers from its source.
- The web app can be installed on desktop and mobile (#472): a web manifest, icons, and a service worker
  that keeps the app's code on the device, so a cold start downloads only the page itself. After a
  deploy an open tab offers **Reload** and keeps working until you take it. While the network is gone
  the app says so, and opening a page offline shows an offline notice instead of the browser's error
  page. The worker never stores a page, an API response or a rendered member page, and signing out
  removes it together with everything it cached.

### Changed

- The web app makes every API call through one typed client and one cache (#472). Project, workspace,
  glossary, workflow and template rosters, the AI pickers and the settings pages are reused for five
  minutes instead of being fetched again on every mount, and a page's content at a named revision for
  the whole session; everything else keeps the 30-second window. The sidebar, glossary links, page
  references and the template gallery read the same cache their pages do, so an edit announced on the
  live feed — a glossary term or template changed in another tab included — reaches them without a
  reload. Signing out empties the cache.
- The OpenAPI document (`/docs`, `apps/api/openapi.json`) now declares the response body of 316 JSON
  routes, generated from the `@knowledge/contracts` types they return (#472). A client generated from
  it gets typed responses where it used to get untyped ones. `HTTP` `GET /docs-json`
- Every API response now says how it may be cached (#472). Authenticated reads are `private, no-cache`
  with `Vary: Authorization, Cookie, Accept-Language`, so the browser keeps them and revalidates and no
  shared cache stores them; writes, and every sign-in, session, API-key, SSO and SCIM-token response, are
  `no-store`. A page's detail and its content answer **304 Not Modified** when nothing changed, without
  reading the graph or object storage; content at a named revision is cached for a year. Public routes
  that set their own headers keep them.
- Optional request fields with a server-side default (`limit`, `mode`, `branch`, `category`, …) are no
  longer marked required in the OpenAPI document; the default is stated in their description (#472).

### Fixed

- The second line of a toast was barely readable in dark mode: it kept the toast library's light-theme
  grey (#472).
- The page picker in a workflow's **Start** dialog listed no pages (#472).
- Opening a page's editor in two tabs at the same moment could fail one of them with **Internal server
  error**: both asked for the author's working branch and the second insert collided (#472).
- A Figma token with the scopes the connector form asked for failed **Test connection** with a 403
  (#545). The test looked up the token's owner, which needs a scope embedding never uses; it now leaves
  the owner out instead. When Figma refuses a team or project, the result names that entry and the
  `projects:read` scope rather than a bare 403, and the form lists the exact scope names.

### Operations

- Two env vars, both defaulted (#472): `READ_CACHE_ENABLED` (`false`) and `READ_CACHE_DEFAULT_TTL_MS`
  (`3600000`). Set them in the GitHub `production` environment before the release that ships them —
  `deploy.yml` refuses a variable the environment lacks. Leave the cache off until it has been measured.
- The first app visit after a release fills the service worker in the background with the app's code,
  about 8.5 MiB before compression (#472). Later releases fetch only the files that changed. Nothing
  to configure: `sw.js` and the manifest are served with `max-age=0, must-revalidate`, like the HTML
  shells.

## [0.34.0] — 2026-10-26

### Breaking

- A page created over REST or MCP is now a **private draft** that only its author can open, until they
  publish it (#474). `HTTP` `POST /v1/documents`, `MCP` `knowledge_create_document`. Search, the graph,
  the assistant, notifications, the activity feed, share links, sites, `llms.txt` and export leave it out
  for everyone else; workspace admins still open it, and each open is audited as before. Pages that
  imports, connector pulls, workflows, the repo wiki, agents and captures create are unchanged.
  **Migration:** a client that should create a page the workspace sees at once sends
  `"visibility": "workspace"` (MCP: `visibility: "workspace"`).

### Added

- Private drafts (#474). A new page shows as **Draft · private** in the tree, the page list and its
  header, where **Publish** opens it to everyone who can open its parent and project, and the same chip
  opens the Access dialog to share it with people or groups at view, edit or manage. Publishing
  (`POST /v1/documents/:id/publish`, which needs manage on the page) tells the page's and the project's
  watchers once, adds a **published** row to the activity feed, and drops the draft's share list. A child
  page created under a draft stays hidden until the draft is published, and a private child stays private
  after it. The Access dialog no longer offers to turn a draft's restriction off (409
  `access.draftPublishFirst` over the API): publish is the one way out. The editor's button on a draft
  reads **Save draft**.
- Private branches, API side (#474, phase 2a). `POST /v1/documents/:id/branches` and MCP
  `knowledge_create_branch` take `visibility: "private"`: only the person who started the branch, the
  people they share it with (`GET`/`PUT /v1/documents/:id/branches/:branchId/access`, at view or edit)
  and workspace admins can read it or its revisions. That holds on every REST route that names a branch
  or revision, on the MCP tools, and for joining the branch's co-editing draft. Branch, revision and
  draft lists leave it out, and revisions on it make no activity row, live event, watcher notification
  or workflow trigger. Export and published sites never read a private branch. Opening a merge request
  from it makes it readable to everyone who can read the page.
- Editing a published page happens on your own private draft (#474, phase 2b,
  [docs/features/66](docs/features/66-drafts-publishing.md)). The editor reads **Your draft · private**:
  **Save draft** keeps the edit where only you and the people you **Share** it with (at view or edit)
  can read it, and nothing about it reaches the feed, notifications or search. **Publish** puts it on the
  page through a merge request that merges at once, or stays open for review when a gate holds it — the
  page's branch is protected, approvals are required, the style lint blocks or the API breaks. If the
  page was published since your draft began, the editor shows what changed and offers **Publish over
  it**. A person you shared the draft with gets a notification that opens it on the page view
  (`/documents/:id?branch=…`), with a way into the editor when they may edit. `HTTP`
  `POST /v1/documents/:id/branches/mine` returns your working branch for a page, and
  `POST /v1/documents/:id/branches/:branchId/publish` publishes one; it refuses an empty publish and a
  page that moved on before it opens anything.
- A **Decisions** route in AI settings (#530, [docs/features/67](docs/features/67-decision-model-evaluation.md)).
  An admin routes a GenAPI profile to it, so TypeSafe Jev can answer the yes/no questions that will
  pre-filter the arbiter, chat harvest and citation support. Each of those has a threshold, set in the
  same place; a field left empty uses the measured default (arbiter 0.2, the other two 0.5, tuned on
  `jev-1-13`). The row says that gen-api keeps request content and forwards it to TypeSafe in the US. A
  profile whose model is not a Jev release asks `jev-1-13` with that profile's key, and **Test** on a Jev
  profile asks it one question instead of a chat completion. Unrouted, it is off, and nothing changes.
  `HTTP` `PATCH /v1/ai/settings` takes `decisionProviderId` (a GenAPI profile of the workspace, else 400)
  and `decisionArbiterThreshold` / `decisionCitationThreshold` / `decisionHarvestThreshold`. Usage
  gains a **Citation check** operation.
- With a Decisions route, the arbiter checks **every** candidate page pair instead of the closest 20
  (#530). Jev screens each pair first, and only those it puts at or above the arbiter threshold go on
  to the judge, still at most `CONTRADICTION_MAX_PAIRS_PER_RUN` per run; a pair Jev sets aside never
  becomes a conflict. A question that fails lets its pair through, and a refused account stops the
  screening for the rest of the run. The run summary says how many pairs were screened and set aside.
  Without a route, the arbiter runs exactly as before.
- With a Decisions route, harvesting a chat thread asks Jev first whether the thread settled anything
  (#530). Below the harvest threshold, the reply is the one an empty harvest gives, with no harvester
  call and no page search; only the masked thread is sent. A failed question harvests as before. The
  decision's usage row is not counted against `HARVEST_RATE_PER_HOUR`.
- With a Decisions route, every cited sentence of an assistant answer is checked against the passages
  its `[S#]` labels were handed out with (#530): the page read, the search snippet, the attached or
  current page. One that Jev finds unsupported gets a dashed caution ring on its marker, with "The cited
  page may not support this sentence" on hover and for screen readers, and the answer's receipts say how
  many sentences may not be supported. The check runs after the answer is shown, about 2.5 s later, and
  never changes the answer's text or labels. It covers the assistant pane, the editor assistant, chat-bot
  answers (in the stored thread) and `/ask`, where it runs before the response; a published site's Ask
  returns the marks with its answer too. `HTTP` `AnswerCitation.support` (`supported` | `unsupported`,
  absent when not checked) on messages, `/v1/assistant/ask` and the site Ask response's new `citations`.
  Each question writes a **Citation check** usage row.

### Changed

- Publishing an edit from the web editor now leaves a merged merge request on the page instead of a
  bare revision, and goes through the same merge gates as any merge request (#474). The page's title,
  category and place in the tree still change at Publish and are not part of the review.
- Keyword search, and the keyword half of hybrid search, now matches a page's title and the headings
  above each section (#528). Before, it matched only section bodies, so a page whose text never
  repeated its title could not be found by keyword at all. Words split between the title and the body
  count together, and a heading match ranks above the same word in a body.

### Fixed

- Search no longer drops a good match because a better one was a page the reader cannot open, an
  archived page, or one outside the search's filters (#526). The relevance floors are now measured
  against the best hit the search can actually return. Before, a project-filtered search could come
  back short or empty when another project held a closer match.

### Operations

- Migration `20261213100000_document_draft_owner` adds a nullable `documents.draft_owner_id`. Additive:
  every existing page stays published, and the previous image runs against it.
- Migration `20261214100000_branch_owner` adds `document_branches.owner_id` (nullable) and
  `restricted` (default false). Additive: every existing branch stays as readable as its page.
- With `MR_REQUIRED_APPROVALS` at 1 or more (the default), a non-admin's Publish from the editor now
  waits for a reviewer's approval, where it used to land at once (#474). Set `MR_REQUIRED_APPROVALS=0`
  to keep editor publishing direct; production already runs with 0.
- Migration `20261215100000_fulltext_heading` marks every indexed revision for the fulltext re-mirror
  (data only, safe under the previous image). With `FULLTEXT_PROVIDER=opensearch`, the worker's stale
  sweeper rewrites 25 revisions per 5-minute tick from the graph, default-branch heads first, with
  nothing re-embedded. Until a page's rows are rewritten, keyword search does not match its title, as
  before. Check progress with
  `SELECT count(*) FROM document_revisions WHERE fulltext_stale_at IS NOT NULL` (0 = done). Renaming a
  page re-marks its revisions the same way.
- New env var `DECISION_PROVIDER` (`none` | `gen-api`, default `none`) is the ceiling for the decision
  route (#530): at `none`, no workspace's route is honoured, and the settings row says so. It has a
  default, so the deploy's environment check asks for nothing; to turn decisions on in production, set
  `DECISION_PROVIDER=gen-api` in the GitHub `production` environment. Migration
  `20261216100000_decision_route` adds nullable `ai_settings.decision_*` columns. Additive: the previous
  image ignores them.

## [0.33.1] — 2026-10-24

### Fixed

- An API spec can now say what owns it, so graph layers give its operations a parent (#519). Spec
  documents have no frontmatter, so the membership rule for spec pages never found an owner: none of the
  141 operations of the OMS API spec had a component or system above it, and layered search never walked
  from an operation up to its service. Add an `x-knowledge-relations` list at the spec's root (or under
  `info`), shaped like frontmatter `relations:` (`- { type: DESCRIBES, target: service:oms }`). Every
  operation and channel the spec declares then belongs to the `component:` it names, or failing that its
  `service:`. Unknown relation types are dropped as in frontmatter, a spec without the list behaves as
  before, and an edit that only touches the list is not an API change in the spec diff.

### Operations

- Existing specs gain an owner only once someone adds `x-knowledge-relations` and publishes a new
  revision; nothing is backfilled. For RTech OMS, add `service:oms` to «OMS API (OpenAPI)» after the
  release.

## [0.33.0] — 2026-10-24

### Added

- Workspace admins can rename a workspace (#478). **Settings → Access** has a **Workspace name** field
  above **Delete this workspace**; the switcher shows the new name at once, without a reload. The name
  follows the create rule: trimmed, not empty, at most 120 characters. Each rename writes a
  `workspace.renamed` audit entry with who did it and the old and new name. Creating a workspace whose
  name is only spaces is now refused too, rather than making one with an empty name. API:
  `PATCH /v1/workspaces/:id` with `{ "name": "…" }`, workspace admin only.
- Workspace admins can delete a workspace and everything in it (#479). **Settings → Access** ends with
  **Delete this workspace**. It lists what the workspace holds (projects, pages, revisions, stored files,
  connectors, chat bindings, API keys, published sites) and asks for the workspace's name to be typed back.
  The workspace disappears for everyone the moment you confirm: every route answers 404, it leaves the
  workspace list and switcher, its share links, published sites and public embeds stop resolving, keys
  narrowed to it and its SCIM tokens are revoked, and its sign-in providers, connectors, chat bots,
  triggers and agent schedules are switched off. Its contents (every table, every object under
  `workspaces/{id}/` in the bucket, project avatars, graph vertices and BM25 rows) are removed in the
  background within a minute, and an interrupted removal resumes on the next tick. Only the
  `workspace.deleted` audit entry stays, with who deleted it and what it held. A browser still pointing
  at a deleted workspace opens another one you can see. API: `GET /v1/workspaces/:id/deletion-preview`,
  `DELETE /v1/workspaces/:id?confirm=<name>`. There is no undo.
- Embedded designs say when Figma moved on (#470, phase 8). Every `EMBED_CHECK_INTERVAL_HOURS` (6 by
  default) each enabled Figma connector checks the frames that pages' current versions pin, against the
  file's current version. A frame counts as changed only when its own subtree changed; edits elsewhere in
  the file do not count. A changed frame shows "Design changed in Figma since this was pinned" in the
  reader and the editor, and editors get **Update**, which pins it to the current design as an ordinary
  edit (the revision diff shows only the version). Update also pins an item that was never pinned.
  **Knowledge health** gains a **Changed designs** filter. Nothing flags a page and nothing opens a merge
  request on its own. A frame deleted in Figma reads as changed.
- Figma embeds survive connectors and imports (#470, phase 7). On pull, a Notion **Embed** block with a
  Figma link, a Confluence smart link shown as an embed, a Confluence macro wrapping a Figma link, a Figma
  `<iframe>` in an imported HTML page, and a Figma link alone on its line in a git repository all arrive
  as an embed group. A connector pull pins each frame to its file's current version and takes its name as
  the caption; a frame outside the allowlist stays an unpinned link. A Confluence macro carried over this
  way is no longer listed as lost. On push, each frame goes back as Notion's own embed block or a Confluence
  smart link shown as an embed, with the group caption as a paragraph; the strip or grid layout has no
  equivalent there and is lost. Figma's embed URLs (`figma.com/embed?url=…`, `embed.figma.com/…`) are now
  read as the frame they show.
- Embedded designs on public pages and in exports (#470, phase 6). A new switch, **Settings → Publishing
  → Show embedded designs publicly** (off by default), lets share links and published sites show the
  snapshots of embedded Figma frames. Off, they show the captions and "Mockup not available publicly".
  On or off, no public page carries a Figma link, since a link reveals the file: the page's markup sent to
  the reader, a published site's `.md` and `llms-full.txt`, and a share link's download all replace each
  group with its captions. With the switch on, each visible frame carries an opaque id that a public route
  turns into its snapshot, after the link's or the site's own checks and the Figma allowlist. A member's
  export (HTML, PDF, Word) always shows the snapshots; a share link's export follows the switch. The Live
  frame is never offered publicly.
- Agents and search can see into embedded designs (#470, phase 5). A pinned Figma frame's name and
  text layers are indexed as their own chunks after the page's text, so a search for words that appear
  only in a frame finds the page. They are read from the snapshot cache, and once a frame renders its
  pages are reindexed. A frame whose project leaves the allowlist drops out of the index at the page's
  next reindex. Two read-only MCP tools: `knowledge_get_embed` returns one group of a page (canonical
  node URLs, captions, frame names, the text marked untrusted, and up to 8 snapshot images) for an agent
  to hand to Figma's Dev Mode MCP. `knowledge_find_embeds` returns the pages whose current version
  embeds a Figma file or frame, only those the caller may open. `GET /v1/embeds/usages` is its REST twin.
  Published-site search matches captions and never the Figma links.
- Authors can embed Figma frames from the editor (#470, phase 4). `/figma` (also `/макет`) opens a
  picker: choose an allowlisted file, tick frames from its pages, or paste a "Copy link to selection"
  link for a deeper layer; then reorder (drag, or the arrow buttons), caption each frame and the group,
  and pick Strip or Grid. Up to 24 frames per group, each pinned to the file's current version. The
  pencil on a group reopens it. A Figma link pasted alone on an empty line becomes a group straight
  away, pinned and captioned with the frame's name; **Keep as link** in the toast, or undo, turns it
  back. The picker loads only when opened, and every Figma call goes through the API, which holds the
  token. Without a Figma connector the picker says so and links to connectors.
- Embedded Figma frames show their snapshots (#470, phase 3). When a page is indexed, the worker
  records each item it embeds and renders every pinned one through the Figma connector: a PNG of
  that node at its pinned version, 2× and at most 4096 px on the long side. The snapshot is stored once
  and shared by every page and revision that pins the same node and version. The reader and the editor
  show the snapshots, with a shimmer while one renders. **Open live** mounts Figma's own embed of the
  frame on demand. A snapshot is served only to a reader of a page whose revision references it,
  and only while the file's project or team is on an enabled Figma connector's allowlist. Removing
  the project hides it everywhere, old revisions included, and adding it back restores it. Editors
  see why an item is only a link: not pinned, not in the allowlist, not yet published, or the render
  failed (retried by the worker every 15 minutes, whether or not anyone opens the page). Recording happens before embedding, so a page's snapshots never
  wait on the embedder, and indexing never calls Figma.
- A **Figma** connector (#470, phase 2). An admin adds it under **Settings → Connectors** with a
  Figma personal access token and an allowlist of Figma team and project links (or `team:<id>`,
  `project:<id>`); only files in those teams and projects will be embeddable. It syncs no pages.
  **Test** names the token's owner and how many projects and files the allowlist reaches. Figma
  does not report a token's expiry, so the admin can type it in, and the connector card warns from
  14 days before that date and once it has passed. Figma's `429` answers are retried after
  `Retry-After`, up to three attempts.
- Pages can hold an embed group (#470, phase 1): one block of Figma frames, written in markdown as
  `<figure data-kn-embed="strip|grid">` with one link per frame (its canonical Figma URL and a pinned
  `data-kn-version`) and an optional `<figcaption>`. The reader and the editor show the group as
  captioned tiles in a strip or a grid; an item no provider claims, or one with no pinned version,
  is kept and shown as a plain link. Figma links are canonicalized, so two links to one node read
  the same. Share links and published sites show the captions and "Mockup not available publicly",
  never the Figma links, since a link reveals the file key. Inserting from the editor, snapshots and
  the Figma connector arrive in later phases. Feature doc 64 has the plan.
- Agents see where a search hit sits (#475, phase 6). Ask's `search_knowledge` and MCP
  `knowledge_search` return each result's `layer` and `communityPath`. Ask's `global_overview`
  and MCP `knowledge_global_overview` take an optional `level` (0, the finest, by default; 1 and 2
  for broader areas). The atlas agent's instructions now cover summarising a group of
  already-summarised areas. The MCP skill explains entity prefixes as layers. Feature doc 63
  describes all of #475.
- Search can use the community tree and entity layers (#475, phase 4), both off until an admin
  turns them on in **Knowledge health → Settings → Search ranking**:
  - **Community boost** raises the pages of the community whose summary best matches the
    question, starting at the broadest matching level and going down to its closest sub-group.
    A page deeper in that path gains more. It only boosts and never hides a page. It needs the
    Atlas agent to have built communities. **Community match threshold** sets how close a match
    must be. `make tune` now proposes both.
  - **Expand related pages by layer** changes what hybrid search's related pages follow: a page
    about one API operation reaches its component, its code and its spec, but no longer every
    page that merely names the same service. An operation also reaches the component its spec
    page names.
  - Every search result now says where it sits: `layer` (the level most of its entities are on)
    and `communityPath` (the titles of its communities, broadest first). A community holding any
    page the reader cannot open boosts nothing and appears in no path, at any level. A search
    `asOf` a past date never uses the community boost.

  With the settings empty, search ranks exactly as before.
- Every entity in the workspace and page graphs (`GET /v1/documents/graph`, `GET /v1/documents/:id/graph`)
  now carries a `layer` (#475, phase 3): `system` (services, domains, integrations), `component`
  (components, databases, tables, queues), `interface` (API operations, channels, specs), `code`
  (modules, files, functions), or `concept` for anything else (tags, teams, unknown prefixes). The
  layer comes from the key's prefix (`op:` → `interface`) and is never stored, so existing graphs
  have it at once, with no reindex.
- Communities now form a tree (#475, phase 2). The atlas agent groups related pages as before, then
  groups those groups into broader areas, up to three levels. Each area above the finest is
  summarised from the summaries of the groups it contains. `GET /v1/graph/communities` takes
  `level` (0 = finest, the default and today's answer), and every community it returns carries its
  `level` and `parentId`. A reader still sees a community only if they may open every page beneath
  it, at every level. The first atlas run after the deploy rebuilds once, even on an unchanged
  graph. One `COMMUNITY_MAX_PER_RUN` budget covers all levels, finest first.
- Run a QA suite on the server (#483, phase 5). Where the deployment allows it and an admin turns
  it on in **Settings → API**, the run panel gains a **Server** route: pick a **test environment**
  and the worker runs setup, every case and teardown, then the panel shows the results in the
  same table, with the suite's recent runs below. Test environments (a server, inputs and
  secrets) live on a new **Environments** tab of the QA page, where editors manage them. Secrets
  are encrypted at rest and never shown again once saved. A run sends exactly as the try-it proxy
  does: the workspace's proxy mode and source policies, private addresses refused, only servers a
  spec declares, and each request audited under the person who started the run. The environment's
  server is used for steps whose spec lists it. The last 20 runs per suite are kept, readable by
  anyone who can open the spec, and captured values named like secrets are never stored. The QA
  page shows each suite's last server run. Agents get `knowledge_run_test_suite` (hidden from
  read-only keys) and `knowledge_get_test_run`.
- A **QA** page (#483, phase 4), in the sidebar after Knowledge health. **Operations** lists every
  HTTP operation in the active project's OpenAPI specs, worst first, with its suite's state: **Needs
  review** (a bound fixture is archived or calls an operation that no longer exists), **No suite**,
  **Outdated** (the operation, its fixtures or the tester changed since the suite was generated),
  **Unbound setup** (the spec says it needs a value another operation produces and no fixture is
  bound), or **Ready**. A strip at the top counts each state and filters by it. Each row shows the
  case count, the setup and how many fixtures call the operation, and links to the operation in its
  spec. **Fixtures** is the fixture library, which can be narrowed to one spec or one operation, with
  broken calls marked. The page reads what already exists, so the state always matches the
  operation's own suite panel. Agents get `knowledge_qa_overview`.
- Run a QA test suite against a real server (#483, phase 3). **Run suite** in an operation's **Test
  requests** section runs the suite's setup once, every case (negative ones first, each with its own
  setup and teardown), then teardown, which also runs after a failure or **Stop**. Requests go from
  your browser or, where the workspace allows it, through the try-it proxy, to the server picked in
  Try it (the run form can switch the suite's own). The form asks for the secrets and inputs the
  suite needs; credentials start from what Try it holds, and nothing typed is stored. Each step and
  case shows the expected and actual status, the time, and what it captured, with secret values
  hidden. A failed setup step marks the cases as not run. When the proxy's rate limit is reached, the
  run waits and carries on. Running needs a new permission, **Run API tests**, granted per member on
  Access control (admins have it), next to the renamed **Generate API tests**. Agents get
  `knowledge_get_test_run_plan`: the same ordered requests with placeholders, to send with their own
  HTTP client. It never contains a credential.
- Test fixtures set up QA test suites (#483, phase 2). An operation's **Test requests** section now
  opens with **Setup**: the fixtures bound to the suite, run once before its cases, and fixtures the
  spec suggests. A suggestion is a fixture that calls an operation producing a value this one needs:
  one the spec's response `links` point here from first, then one whose response carries the path
  parameter (`POST /invoices` returning `id` for `GET /invoices/{id}`). **Ask tester** has the tester
  agent order the suggestions and explain each; nothing is bound until you press **Bind**. Any fixture
  can also be bound from the list, to the whole suite or, inside a case, to that case only (its
  captures replace the suite's for that case). Generate then writes cases that use what setup
  captures, such as `/invoices/{{invoiceId}}`. Binding, unbinding or editing a bound fixture means the
  suite has to be generated again. **Download script** (replacing Copy cURL) gives a bash script that
  checks every secret is exported, runs setup, every case, and teardown on exit even after a failure,
  and exits non-zero when anything failed. It needs curl and jq. The Postman collection gains Setup
  and Teardown folders that pass captured values between requests. Neither file contains a secret
  value. Binding needs the same permission as generating. Agents get `knowledge_get_test_suite` (JSON,
  script or collection), `knowledge_generate_test_suite`, `knowledge_suggest_test_fixtures` and
  `knowledge_set_test_fixtures`; the generate and set tools are hidden from read-only keys.
- QA test fixtures (#483, phase 1). A new document kind, **Test fixture**, holds what a test needs
  before it can run: calls to any operation in any spec (log in, create the invoice), values captured
  from their responses (`$.id`, `$.items[0].id`, `header:Location`) and reused later as `{{invoiceId}}`,
  manual notes for data no API can create, and teardown calls. Create one from **New → Test fixture**
  in the sidebar. The editor has a **Steps** view (operations are picked from your specs, with rows
  for path, query, headers and captures and a JSON body) and a **YAML**/**JSON** view of the same
  body. Saving checks it against the specs you can open and refuses with the step named: a call to an
  operation no spec defines, a variable used before any step captures it, or a literal in an
  Authorization, Cookie or API-key slot (credentials are always `{{secret.name}}`). A fixture's page
  lists its steps, the inputs and secrets a run asks for, and any issue against today's specs.
  Impact analysis on an operation lists the fixtures calling it. When a spec change removes a called
  operation, the fixture shows under **Broken fixtures** in knowledge health. Agents read the library
  with `knowledge_list_test_fixtures` ("what do I call before I can test this operation") and one
  fixture with `knowledge_get_test_fixture`, and create or edit one through `knowledge_create_document`
  (now with `kind` and `syntax`) and `knowledge_create_revision`. Running fixtures and binding them
  to test suites come in later phases.
- QA page templates (#482). The template gallery, in English and Russian, and agents through
  `knowledge_list_templates` / `knowledge_get_template`, now offer **Test plan**, **Test case**,
  **Test data** and **Bug report**. Each asks for the operation under test (`op:` key) and links the
  new page to it, so the operation's linked pages and impact analysis show its test plan and bug
  reports. A bug report also records the suite case that found it (`<entityKey>#<caseId>`). None of
  them has a credential field, and their AI instructions keep secrets out of the page. Workspaces
  can customise, hide or reset them like any other built-in.
- Diagrams open full-screen (#476). Clicking, tapping or pressing Enter on a rendered mermaid
  diagram of any type, or on a whiteboard drawing, opens it scaled to the screen. This works in a
  page, a comment, a merge request, an assistant answer, a share link and a published site. The
  preview keeps the page's theme and follows a theme switch. It shows the SVG the page already drew,
  so it sends no request, and stays sharp at any zoom. **+** / **−** (keyboard or header buttons),
  Ctrl/⌘ + wheel and pinch zoom to at least 400%. **0** or the percentage fits it again. Zoomed, the
  diagram is grabbed: a drag or the wheel moves it. ←/→ and the side buttons step through the page's
  diagrams ("2 / 5"), separately from its images. Escape, ✕ or a click beside the diagram returns
  focus and scroll position. A block that failed to parse opens nothing, and edit mode is unchanged.
- Mermaid diagrams and drawings can be resized and set beside the text (#476). In the editor, side
  grips drag a diagram's width, and three buttons in its action bar place it left or right with the
  text wrapping around it, or centred on a line of its own (the default). A wrapped diagram takes
  half the column unless resized and never more than 70%. Headings and centred diagrams start below
  it, and under 40rem it falls back to full width. The layout is stored in the fence's info string
  (```` ```mermaid width=480 wrap=right ````), so the diagram source is unchanged and an unsized,
  centred diagram is written exactly as before. Pages, comments, share links, published sites and
  HTML/PDF exports all lay it out the same way. Word export ignores it.
- The mermaid source editor numbers its lines and marks the one the parser failed on (#476). The
  status under the source says what the parser expected there, or which diagram type parsed. The
  source box now grows with the diagram source instead of scrolling inside a fixed 12-line box.

- Every table row and column has its own handle in the editor (#471). A grip on the table's left
  border acts on a row, and one on its top border acts on a column. They show for the row and column
  under the pointer or the caret, and its menu inserts beside it or deletes it, whichever cell the caret is in.
  The target is outlined before anything happens. Deleting a row or column whose cells are all empty
  happens at once. If any cell holds text, an image or a mention, a confirmation first says how many
  such cells will be lost. Keyboard: Escape in a cell focuses the row handle, Tab reaches the column
  handle. The icon-only delete-row/column buttons on the table bar are gone, and Toggle header row
  and Delete table stay.
- API operations can generate their QA test requests (#468). On an HTTP operation of an OpenAPI
  spec, the flask menu beside the lock offers **Generate test requests**: one positive case per
  documented success, and a negative case for every required parameter or body field left out,
  every type violation, every value outside an enum, both sides of every minimum, maximum, length
  and pattern, missing credentials and every documented error status. The cases come from the spec;
  the new `tester` agent only fills in realistic values and names. Copy the suite as cURL commands or
  download it as a Postman collection; credentials are always placeholders (`$TOKEN`, `{{token}}`).
  A suite is cached until the operation, the tester's settings or the case rules change, so opening
  it again costs no model call; **Regenerate** replaces it. Reading and exporting a suite needs only
  viewer on the spec. Generating needs the new member permission **Allow generating API test
  suites**, which an admin grants when adding a member or on Access control. It is independent of
  role, and admins always have it. `GET`/`POST /v1/api-specs/:id/test-suite`.

- Images open in a full-screen preview (#467). Click, tap or press Enter on an image in a page, a
  comment, a merge request, a share link or a published site. The preview shows the image's alt text
  as a caption. Clicking the image toggles between fit and actual size at the clicked point. A drag
  pans, a pinch zooms on touch, and ←/→ or the side buttons move between the page's images. Escape,
  ✕ or a click beside the image returns you to the same place on the page. An image inside a link
  still follows the link, and edit mode is unchanged.

- Microsoft Teams is a chat-bot platform (#381). Connect an Azure Bot (single tenant) with its app ID,
  tenant ID and a client secret under Settings → Chat bots, set the address shown on the bot's card as
  its messaging endpoint, and install it in Teams with an app package that grants
  `ChannelMessage.Read.Group` (the manifest is in the chat bots docs). The bot answers a mention in a
  channel, in the post's thread, and a message in a chat, as the linked person, with citations, 👍/👎
  and Save. A channel can keep its messages for capture, as Telegram groups can. Then `capture` said
  in a thread proposes what the thread settled, and without kept messages the bot says there is
  nothing to read. Every activity's Bot Framework token is checked, and a forged one is refused.

- Closed Intercom conversations can be harvested into reviewed captures (#384). Add an Intercom
  connector with your Intercom app's access token, its data region and a harvest tag (default
  `knowledge`), paste the app's client secret as the webhook secret, and subscribe the app's webhook
  to `conversation.admin.closed` at the connector's address. When a linked editor closes a tagged
  conversation, its opening message, replies and admin notes are masked and proposed as captures in
  their name. Nothing is written back to Intercom.

- Solved Zendesk tickets can be harvested into reviewed captures (#383). Add a Zendesk connector with
  your Zendesk address, an agent's `email:api-token` and a harvest tag (default `knowledge`), then
  create a Zendesk webhook pointed at the connector's address and a trigger, *Ticket status changed to
  Solved* with the tag, whose *Notify webhook* body is the JSON the setup dialog shows. When a linked
  editor solves a tagged ticket, its public replies and internal notes are masked and proposed as
  captures in their name. Nothing is written back to Zendesk.

- Linear issues can be harvested into reviewed captures (#382). Add a Linear connector under
  Settings → Connectors with a personal API key and a harvest label (default `knowledge`), then add a
  webhook on Issues in Linear pointed at the connector's address and paste its signing secret. When a
  linked editor completes an issue that carries the label, its description and comments are masked
  and proposed as captures in their name, and they get one notification with the counts. An issue
  completed by someone who is not mapped to a member, or is not an editor, is not harvested. Each
  issue is harvested at most once, and nothing is written back to Linear.

- Slack is a chat-bot platform (#380). A workspace admin connects an internal Slack app with its bot
  token and signing secret under Settings → Chat bots, then pastes the address shown on the bot's card
  as the app's Request URL for Event Subscriptions and Interactivity. The bot answers a mention in a
  channel (in the message's thread) and a direct message, as the linked person, with citations, 👍/👎
  and Save, as it does on Time and Mattermost. `capture` said in a thread, or 📌 on any of its
  messages, harvests the thread into reviewed captures. The chat reply gives counts and an inbox
  link. Every request Slack sends is checked against the signing secret, and an unsigned, forged or
  more than five-minute-old request is refused.

- A chat search result from a Time or Mattermost channel now links to its thread, as Telegram supergroup
  results already did (#407). On the Chat tab of search and in an assistant answer's chat citation, the
  result opens the thread's first post on the chat server in a new tab. Direct chats still have no link.
  A channel that was made searchable before this release gets its link after the next message posted in
  it.

### Operations

- Migration `20261212100000_workspace_deleted_at` adds one nullable column, `workspaces.deleted_at`, with
  no backfill (#479). The previous image never reads it, so a code rollback works, with one caveat: a
  workspace deleted less than a minute before the rollback, and not yet removed, reappears half-emptied
  and stays that way. Workspace removal runs in the API process (`WorkspaceTeardownSweeper`, 60 s tick),
  not the worker. No new env var.
- Migration `20261211100000_embed_node_heads` adds one table, `embed_node_heads`, with no backfill; a
  rollback leaves it unread. New env var `EMBED_CHECK_INTERVAL_HOURS` (default 6) (#470).
- Migration `20261210100000_public_embeds` adds one nullable column, `publishing_settings.allow_public_embeds`;
  a rollback to the previous image leaves it unread (#470).
- Migration `20261209100000_embeds` adds three tables (`embed_files`, `embed_nodes`,
  `revision_embeds`) with no backfill; a rollback to the previous image leaves them unused. New env
  vars, all with defaults: `EMBED_MAX_ITEMS` (24), `EMBED_SNAPSHOT_SCALE` (2), `EMBED_SNAPSHOT_MAX_PX`
  (4096), `EMBED_TEXT_MAX_BYTES` (2048). Snapshots are stored under
  `workspaces/{ws}/embeds/figma/` in the bucket (#470).
- Migration `20261208100000_community_prior_knobs` adds three nullable columns to
  `knowledge_health_settings` (#475). The previous image never reads them, so a code rollback is
  safe.
- **QA server runner (#483):** new env var `API_TEST_RUNNER_MODE` (`off` | `on`, default `off`), a
  ceiling a workspace still has to opt into. Set it in the GitHub `production` environment before
  tagging (`gh variable set API_TEST_RUNNER_MODE --env production --body off`), or the deploy
  refuses the release. Secrets in test environments need `SETTINGS_ENCRYPTION_KEY`. Migration
  `20261207100000_api_test_runs` adds `api_test_environments`, `api_test_runs` and a nullable
  `workspace_settings.api_test_runner`. It survives a rollback: earlier releases read none of them.

- Migration `20261206100000_api_test_bindings` (#483) adds the `api_test_bindings` table and
  `api_test_suites.fixtures_hash` (text, default `''`), and replaces the suite cache's unique index
  with one that includes it. v0.32.0 reads neither table, so a rollback is safe. The case catalogue
  moves to version 2, so every suite generated before this release is generated again on next use.
- Migration `20261205100000_api_fixture_calls` (#483) adds the `api_fixture_calls` table, one row
  per call step of an indexed fixture revision. It is a new table the previous release never reads,
  so a rollback keeps working for everything else. A fixture created on this release does not render
  on the previous one: that release reads any non-page kind as a spec and shows an error. No new env
  var: a fixture body is capped by `API_SPEC_MAX_BYTES`.
- Migration `20261204100000_api_test_suites` adds `workspace_members.capabilities` (JSONB, default `[]`)
  and the `api_test_suites` table. Both are additive and the previous release reads neither, so a
  rollback keeps working; a permission granted on this release is simply not checked by the previous
  one, which has no Generate. Existing members start without the permission; grant it on Access
  control. No new env var. Each generation is billed to the person as `test-suite` in AI usage.
- Migration `20261203100000_connector_harvests` adds the `connector_harvests` table, one row per
  harvested issue. It is a new table the previous release never reads, so a rollback keeps working; a
  Linear connector saved on this release is unknown to the previous one and shows as an unknown kind.
- Migration `20261202100000_chat_signing_secret` adds a nullable `chat_integrations.signing_secret`
  (the Slack app's signing secret, encrypted with `SETTINGS_ENCRYPTION_KEY`). It is additive, so a
  rollback keeps working; a Slack bot saved on this release stops answering on the previous one,
  which has no Slack adapter. No new env var: `CHAT_ENABLED` covers Slack too.
- Migration `20261201100000_chat_binding_team` adds a nullable `chat_channel_bindings.team_name`. It is
  additive, and the previous release ignores it, so a rollback keeps working. The bot fills it once per
  searchable Time/Mattermost channel, at the first message it keeps there, with two calls to the chat
  server. A team renamed after that keeps the old name in the column. Set the column to `NULL` and the
  next message resolves the new name.

### Fixed

- Deleting a project with **Delete everything** no longer fails when one of its pages had a merge
  request with a lint or breaking-change check (#479). Those checks blocked the merge request's
  deletion, so the whole delete was refused.
- Adding a Linear, Zendesk, Intercom or Figma connector no longer asks for a **Destination** (#512).
  These kinds create no pages, so the project and parent they asked for were never used. The wizard now
  goes from the connection check straight to **What it does**, which shows what the check reached, and
  Back from there returns to the connector's last question. The connector is still saved under the
  current project. Kinds that sync pages keep the step.
- Leaving **New workflow** no longer brings its old conversation back next time (#473). The wizard
  kept every step in the browser so a reload could resume it, and only Create or Cancel cleared that.
  Now going anywhere else in the app clears it too, and the next visit starts at the first step. A
  reload or a reopened tab still picks up where you were. The architect chat, in the wizard and in the
  workflow editor, gains **New conversation**: it clears the messages and keeps the chain on the
  canvas, and the next message is sent with that chain. In the wizard the chat now fills its column,
  with the message box at the bottom.
- On a phone, the page editor no longer leaves a wide blank margin on each side of the text
  (#499). It reserved 28 px for drag handles that never appear on a touch screen. It now uses the
  app's 16 px gutter there; desktop keeps its margin.
- Generating test requests on a spec opened from another workspace's link no longer spins forever
  (#483). The panel watched the tester run in the workspace selected in the sidebar instead of the
  spec's own.
- Two mermaid diagrams on one page no longer draw into each other (#476). When two blocks rendered in
  the same millisecond they got the same id: one came out empty and the other held both diagrams'
  shapes. A mermaid block that fails to parse no longer leaves a "Syntax error in text" bomb pinned
  to the bottom of the page.

## [0.32.1] — 2026-10-22

### Fixed

- A page's actions no longer take a second strip under the breadcrumbs (#455). They now sit at the right
  end of the breadcrumb row: Watch, Share and Access as icons, then Copy page, Edit and ⋯, all the same
  height on one line. History and Graph left the bar because the rail beside the page already holds them,
  and Export and the glossary switch are still in ⋯ (Export ▸, View ▸). On a narrow window Copy page and
  Edit show only their icons. The editor's bar is unchanged.

## [0.32.0] — 2026-10-22

### Added

- A ticket in a connected tracker can now ask the knowledge base for documentation (#433). Give an
  "A tracker ticket opens or changes" agent trigger a **Ticket labels** filter (for example `docs`), or
  apply the new **Docs from tickets** recipe, and turn it on. A matching ticket on GitHub, GitLab or Jira
  then starts the new **Scribe** agent once. The Scribe reads the ticket, searches the pages its owner can
  open, and proposes up to three new or rewritten pages. Each proposal is a merge request that links back
  to the ticket, and the ticket gets one comment listing them. Nothing is published until someone merges
  it. The trigger starts nothing for a ticket attached to a page its owner cannot open, or for a ticket
  labelled before the trigger existed. Jira tickets carrying only the trigger's label are now picked up as
  well, not just those with the connector's handoff label.
- Security → Audit now records each change to a chat group's three switches (#408): making it searchable
  or turning search off, keeping messages for /capture or stopping, and turning the automatic thread
  harvest on or off. Each row names the admin, the group binding and the workspace. Turning one on also
  records the retention or quiet period that applied at that moment. A switch that is refused, for
  example because the bot could not post its notice in the group, records nothing. Until now the binding
  showed only who last turned a switch on, so once a switch went off and on again the earlier history
  was lost.

### Changed

- Agent triggers on tracker tickets (`work-item.updated`, now labelled "A tracker ticket opens or
  changes") also fire when a ticket is first seen, and when a poll sees a Jira or GitLab ticket's labels
  change. Before, they fired only when a ticket was
  closed or reopened, or (on GitHub) relabelled (#433).
- An agent trigger now starts nothing when its owner cannot open the page the event is about. Before,
  it started a run that then skipped the page (#433).
- A page's actions now sit in a bar directly under the breadcrumbs, as in Confluence, instead of sharing
  a row with the title (#441). The bar stays in place while the page scrolls. It shows labels when it is
  wide and icons when it is narrow (an open sidebar narrows it too), and every button keeps its name for
  screen readers and as a tooltip. New quick buttons for History, Graph and Export open the same views as
  the rail widgets and the menu. The ⋯ menu now groups items into submenus: Export ▸ opens the export
  dialog on the format you pick, and View ▸ holds Full width and Glossary links.
- The editor (`/documents/:id/edit`, `/create`) now shows the breadcrumb trail. Its actions use the same
  bar, so Edit and Publish stay in the same place when you switch between reading and writing. The
  formatting toolbar sits directly beneath. The project name that used to head the editor is gone; the
  trail names it. The editor's ⋯ menu has Changes ▸ (review or discard unpublished edits, with a
  confirmation) and Template ▸ (insert a template at the cursor, or save the page as one). On a phone,
  Settings and Cancel are now icons in the bar instead of items in the menu.
- Submenus in every dropdown open beside their item, flip to the other side near the screen edge, and
  animate like the menu they come from. They are no longer clipped by the menu that contains them.

### Fixed

- Search in the app (the search sheet and `/search`) listed a page once for every section that matched,
  so one long page could take several rows and push other pages past the limit (#443). Each page now
  appears once, showing its best-matching section, and the limit counts pages: 20 matching pages still
  give 20 rows. The row's snippet now opens around the first matching word instead of at the section's
  first 300 characters, and the matched words are highlighted, including other forms of the word
  (`сервис` marks `сервиса`). A page found only by meaning shows a plain snippet with nothing marked.
  API callers opt in with `groupBy: "page"` on `POST /v1/search`, which adds `snippetParts` to each
  result; without it the response is unchanged, and so are MCP `knowledge_search` and the assistant's
  `search_knowledge`.
- The activity ledger on a profile page drew the year at a fixed small size, so on a desktop screen it
  filled under half its card and its days were hard to hover or click (#440). The year now stretches to
  the card's width, with days between 12 and 24px. On a narrow screen it still scrolls, opening on the
  current week. The Mon / Wed / Fri labels were one row too low (Mon sat beside Tuesday) and now line
  up with their rows.
- Mermaid flowcharts showed their boxes and arrows with no text: every node name and edge label was
  missing on the page view, in the editor, in the assistant and docs, and on share links and published
  sites (#438). Labels are now drawn as SVG text, so they survive sanitizing. An
  `%%{init: {"flowchart": {"htmlLabels": false}}}%%` line is no longer needed but does no harm.
- Sequence diagrams drew every participant twice, again under the lifelines, which read as duplicate
  entities (#438). Each participant now appears once, at the top, on every render site including export.
  Add `%%{init: {"sequence": {"mirrorActors": true}}}%%` to a diagram to bring the bottom row back.
- Commenting on a list or a table from the margin control looked like it failed: the comment was saved
  but appeared nowhere (#439). The control now targets one list item or one table row and highlights
  the comment on exactly that text. Comments with no place on the text, posted on the page as a whole
  or on a passage that has since been edited away, are listed in a new **Comments** widget in the page
  rail, where they can be replied to and resolved. Comments already saved this way show up there too.
- After pressing Comment, typing went nowhere until the box was clicked (#439). The composer now has
  focus when it opens.

## [0.31.0] — 2026-10-21

### Added

- A reported issue, a knowledge conflict, a page's verification flag or a page can be handed off to a
  GitHub repository connector as an issue (#424): `POST /v1/work-items/handoff` creates the issue, or
  attaches an existing one (`#45`, `org/repo#45` or its URL). The issue carries the object's title, a link
  back and a `knowledge-ref:` footer, but no page content. A restricted page is named by its id. Status
  then moves both ways. Closing the issue resolves the report or conflict, or dismisses it if closed as
  not planned. Resolving, dismissing or verifying here closes the issue. A conflict raised again, or a page
  flagged again, reopens the same issue. A failed transition is retried five times, then shows its error
  until someone retries it (`POST /v1/connectors/:id/work-items/:workItemId/retry`). Only a GitHub account
  mapped to an editor can clear a page's flag from the tracker. No tracker action ever verifies a page.
- `GET /v1/work-items?workspaceId&sourceKind&sourceId` lists the issues handed off for one object.
- Handoff rules (#424) under **Knowledge health → Settings** (admins). Reported issues (high priority,
  medium and high, or all), open conflicts, or flagged pages (outdated, or with a check requested too) are
  handed off automatically into each project's tracker route. A project without a route gets no tickets. All
  rules are off by default. `GET|PUT /v1/work-items/rules` reads and sets them.
- MCP `knowledge_handoff_work_item` (editor) hands an object off or attaches an existing ticket. It is a write
  tool, so read-only keys do not see it (#424).
- Agent triggers can fire on **A handed-off ticket changes** (`work-item.updated`): closed, reopened or
  relabelled in its tracker (#424).
- A page's owner is notified when the ticket for their page, report or conflict is closed in the tracker
  (#424). This is in the verification category, so muting verification mutes it too.
- **Send to tracker** in the web app (#424), on every open report, every open conflict, and the verification
  bar of a flagged page. It creates a ticket or attaches an existing one. A chip then shows the ticket's key
  and status (`BILL-123 · In progress`) and links to the tracker. A transition that kept failing shows
  the tracker's error with a Retry button. `/knowledge-health` gains a **Handed off** filter, the ticket under
  each page's state, and a bulk **Send to tracker**. A tracker connector gains a **Tracker** tab, where an
  admin can:
  - route projects to it, with the Jira project and issue type or a GitHub board;
  - override the status map, with the defaults shown;
  - map the tracker accounts it has seen to members. They are mapped for attribution only; nobody is
    assigned anything.
- Jira Cloud connectors are trackers too (#424). A handoff creates a ticket in the tracker route's Jira project,
  or in the connector's new **Default project key**, with the route's issue type (default `Task`). An existing
  ticket can be attached by `BILL-123` or its browse URL. Status moves through Jira's own workflow
  transitions. The connector's JQL is now optional: leave it empty to use Jira only as a tracker. A signed
  Jira webhook on `/v1/connectors/:id/webhook` updates a handed-off ticket within seconds. Without one,
  polling picks the change up.
- GitLab repository connectors (`markdown-git`, `codebase`) are trackers too (#424), on gitlab.com or a
  self-hosted instance whose host name contains `gitlab`, and with nested groups. Handoff opens a GitLab issue,
  and done or won't do closes it. An existing issue can be attached by `#45`, `group/repo#45` or its URL.
  An `Issue Hook` on the connector's webhook, checked against its secret token, updates a handed-off
  issue at once. The Work items tab and the assistant's `task_*` tools work on GitLab connectors too.
- A knowledge project can be routed to one tracker connector (#424): `GET|PUT|DELETE
  /v1/projects/:id/tracker-route` sets the connector, the Jira project key and issue type, and optionally a
  GitHub **organization** board URL. A project's handoffs go there, and a project without a route has the
  connector picked by hand. With a board, a handed-off issue's card is added to it, and its Status column
  follows the ticket (Todo, In Progress, Done). That write is best effort; the issue's own state is the
  status. A user-owned board is refused, because the GitHub App cannot reach it. Moving a card on the board
  refreshes the issue's board names in the projection.
- The assistant can record a decision (`capture_decision`) and mark a page outdated (`mark_outdated`) in
  Agent mode (#425). When something wide-reaching is left open, it asks instead of guessing, one question per
  turn. For a decision that is the project, the related page and a reviewer (only when a page is linked). For
  the outdated flag it is whether to include the subpages, which to leave alone, and why. The options come
  from the workspace (projects, pages and members you can see), never from the model. A suggested option is
  marked and pre-selected. A decision becomes a merge request through the same path as an MCP capture, and
  the picked reviewer is assigned to it. Typing a message instead of answering leaves the flow, and nothing
  is written.
- `POST /v1/assistant/threads/:id/messages` (and its streaming twin) accepts `answer: { flow, questionId,
  value }` beside the readable `content`. It is stored on the message and returned as `answer`. An answer to
  anything but the open question, or the one answered last, is refused with 409 `flow-answer-stale` (#425).
- `ask_user` options take `recommended`, at most one per field, and the tool now asks for one question per
  form (#425).
- In the assistant pane, a question from one of these flows shows "Question 2 of 3", and its suggested option
  is pre-selected and focused, so accepting every suggestion is a run of Enter presses (#425). An answered
  question collapses to one line, and the answer is drawn as an answer, not as a chat message. While the
  next question is open, the one answered just before it has a **Change** action. A changed answer, and a
  question it made unnecessary, stay in the transcript struck through, never silently replaced. Turns that
  ask, and the turn reporting what the flow did, show no confidence badge, rating or reply actions. The tool
  line reads "Asked about the decision" while it is asking, and says so when the write fails instead of
  claiming it happened. A form answered late from another tab reloads the thread to the open question.
- MCP `knowledge_capture_decision` no longer needs `projectId` (#425). Without it, the person is asked which
  project, which related page and which reviewer, with the same options and the same suggested choice as in
  the assistant pane. Over HTTP the tool returns `status: "needs_input"` with the question and
  `answersSoFar`; the agent asks the person and calls again with `answers`. Keys it could not apply come back
  under `ignored`. A stdio client with its own form (Claude Code, Cursor) is asked directly, and declining
  returns `status: "cancelled"` with nothing written. The SKILL.md gains a **Questions for the person**
  playbook.

### Changed

- Work-item lists (the connector's Work items tab, MCP `knowledge_list_work_items`, the assistant's `task_*`
  tools) leave out an item attached to a page the caller cannot open (#424).
- The Jira connector reads issues through `/rest/api/3/search/jql`. The `/rest/api/3/search` endpoint it
  used before is deprecated on Jira Cloud. Test connection now shows Jira's approximate match count (#424).
- Linking a work item (`POST /v1/connectors/:id/work-items/:workItemId/link`) also accepts an anchor
  (`sourceKind` + `sourceId`), and unlinking drops it. Unlinking never closes the issue (#424).
- An error frame on the assistant's streaming endpoint carries `details`, the same as the error body of every
  other route (a 409's `reason`, for one). Before, the extras were dropped (#425).
- MCP `knowledge_flag_document` with `state: "outdated"` now asks first when the page has subpages (this
  page, or the subtree minus the pages to leave alone) or when no `note` was given, the same way (#425). A
  page with no subpages and a `note` is flagged at once, as before. The reply lists `marked` and `failed`
  pages instead of `verification` and `ownerId`. The flag's workspace is the page's own, whatever
  `workspaceId` says. `state: "requested"` is unchanged.

- Page text fills the content column again, on every page, the public share links and published sites
  included (#422). In 0.30.1 paragraphs and lists stopped at about 65 characters, which left a wide screen
  half empty beside the headings. If you prefer the narrow reading width, uncheck **Full width** in a page's
  `⋯` menu. The choice applies to every page in the app and is remembered in this browser.

### Operations

- Migration `20261127100000_tracker_handoff` prepares tracker handoff (#424): new nullable columns on
  `connector_work_items`, `connectors` and `workspace_settings`, and a new `project_tracker_routes` table.
  It is expand-only and the previous image runs against it unchanged, so a code rollback is safe. It
  also anchors each GitHub issue already attached to a page to that page (the most recently updated
  one per connector and page). The page's other attached issues stay on its rail, as before.
- Migration `20261128100000_work_item_actor` adds a nullable `connector_work_items.external_actor_id`, expand-only
  (#424).
- Migration `20261129100000_tracker_route_board_url` adds a nullable `project_tracker_routes.board_url`,
  expand-only (#424).
- Migration `20261130100000_assistant_message_answer` adds a nullable `assistant_messages.answer`, expand-only
  with no backfill. The previous image ignores it, so a code rollback is safe (#425).
- The GitHub App now asks for **Organization projects: write**, up from read, and the **Projects v2 item**
  webhook event (#424). Change both on the App's settings page, then have each organization accept the new
  permission. Until then board writes fail quietly and everything else works.
- `WORK_ITEM_AUTOCREATE_MAX_PER_TICK` (default `20`) caps the tickets that handoff rules create per sync tick,
  across all workspaces. `0` turns rule-driven handoff off. It has a default, so no deploy change is
  needed (#424).
- Tracker handoff release checklist (#424; details in `docs/features/32-connector-work-items.md` → Setup):
  1. Set `GH_APP_WEBHOOK_SECRET` in the GitHub `production` environment. It has been empty in prod, so the
     App webhook refused every delivery.
  2. On the GitHub App: turn **Webhook Active** on, with URL
     `https://knowledge.hrustalq.dev/api/v1/connectors/github/webhook` and the same secret. Raise
     **Organization projects** to Read and write, and subscribe to **Projects v2 item**.
  3. Have each installation accept the new permissions.
  4. From the laptop, check that one delivery returns 202 in the App's "Recent deliveries".
  Polling keeps everything in sync if any of this is late; the webhook only makes it faster.
- Status sync runs in the API process every `WORK_ITEM_SYNC_TICK_MS` (default `15000`). Set
  `WORK_ITEM_SYNC_ENABLED=false` to stop it; handoff still works. Both variables have defaults, so no
  deploy change is needed. Sync works by polling. The GitHub App webhook only makes it faster.

## [0.30.1] — 2026-10-21

### Changed

- Pages fill the content column. This covers the public site and share pages, `/conflicts` and several
  settings pages, which used to sit in a narrow centred box (#418). Running text keeps a readable line
  length of about 65 characters. Headings, tables, code and diagrams use the full width.
- Scrollbars are thin, and they are fainter inside dialogs, popovers, rails and code panels. Tab rows and
  breadcrumbs hide the bar and fade at the edge where there is more to scroll (#418).
- The web app downloads only the active language's text, so the first page load is about half the size.
  Switching language fetches the other one (#418). The graph, revision history and API reference on a page
  load when they are opened.
- Confirmations use the app's own dialog instead of the browser's `confirm()` box. Tabs behave the same on
  every page, and the arrow keys move between them (#418).
- Sidebar, settings rail, filter rail and editor AI panel slide without easing the page width; the page
  content moves once (#418).
- MCP `knowledge_search` returns at most 8 hits when the caller sets no
  `limit` (it was 20), and lists each page once, with its best-matching
  passage (#416). An agent that relied on 20 hits per call passes
  `limit: 20` explicitly. Even then, a page matched in several passages
  appears once, so it may get fewer entries than it asked for.

### Fixed

- Notifications read as sentences ("edited this page") instead of raw event types like
  `revision.finalized`. The activity feed labels 47 actions it used to print as codes, such as
  `document.archived` (#418).
- On a phone, every page load no longer hydrates with a mismatch. The assistant page and user chips no
  longer mismatch at desktop width either (#418).
- A list that fails to load shows an error with a Retry button instead of "nothing here yet". This covers
  notifications, merge requests, workflows, projects and connectors (#418).
- Accessibility (#418):
  - Error text is readable in dark mode (it was about 1.9:1).
  - Focus rings meet 3:1.
  - The mobile menu traps focus and closes on Escape.
  - There is a skip link, and every page, public ones included, has a main landmark.
  - Unlabelled buttons, selects, checkboxes and inputs are named.
  - Muted timestamps and inline links meet contrast.
  - Status dots carry a text label.
  - Code blocks and wide tables can be scrolled from the keyboard.
  - Buttons get a 44 px hit area on touch screens.
- Verification state no longer uses the indexing dot's colours. It shows as a small diamond, so "outdated"
  can't be mistaken for "indexing" (#418).
- Headings h2–h4 render at their intended weights. Only 600 and 700 were being loaded, so they all looked
  like h1 (#418).
- The assistant and MCP agents no longer read unrelated pages with every
  search (#416). In production, each assistant search added 26–29 pages that
  only shared an entity with a hit, about the whole workspace and
  roughly 9 KB of a 14 KB result, none of them citable. A page also appeared
  once per matching passage, and a page that shared just two common words
  with the question could still reach the top 5 («Навигация и вкладки» for
  «Где в системе определяются права и роли пользователей?»).
  - The assistant's search no longer attaches graph-related pages. It still
    walks the graph when it chooses to, through its relation tools.
  - Each page appears once per search, in both the assistant and MCP.
  - A keyword match far below the best keyword match no longer counts. This
    applies to every hybrid and keyword search, the web search page included.

## [0.30.0] — 2026-10-21

### Added

- A workspace admin can make a bound Telegram, Time or Mattermost group
  **searchable** (#339, phase 1 of the chat search milestone). This is the
  `searchable` switch on `PATCH /v1/chat/bindings/:id`, and it is separate
  from *Keep messages for /capture*.
  - **Turning it on:** the bot first tells the group what it keeps, for how
    long, and that `/forget` works. If the bot cannot post that notice,
    nothing is switched on.
  - **What is kept:** from then on, people's messages are kept with emails,
    phone numbers, card numbers, ID numbers and secrets masked before
    anything is written. Edits are followed on every platform, and deletions
    on Time and Mattermost (Telegram never tells bots about deletions).
  - **Turning it off:** what was kept is deleted at once. Unbinding the group
    does the same, and `/forget` deletes the asker's own messages too.
  - **Retention:** messages are kept for at most `CHAT_SEARCH_RETENTION_DAYS`.
    A workspace can shorten that through `GET`/`PATCH
    /v1/chat/search-settings`.
  - **Indexing:** the worker packs each thread into windows of at most
    `CHAT_SEARCH_WINDOW_MESSAGES` messages, split at
    `CHAT_SEARCH_WINDOW_GAP_MIN` minutes of silence. It indexes a window
    once the thread has been quiet for `CHAT_SEARCH_SETTLE_MIN` minutes, or
    once the window is full, and embeds it into its own vector index (phase
    2). A window names no one, only `author-1`, `author-2`, and so on. An
    edit, a delete or `/forget` re-indexes the window that held the message.
  - **Search:** `POST /v1/chat/search` (phase 3) returns matching windows
    with the group's title, platform, time span and masked snippet. It ranks
    meaning and words together and links to the first message where the
    platform has links (Telegram supergroups). It returns only groups the
    caller may read:
    - a group bound to a project: whoever can see that project, so a
      restricted project's chat needs a grant on it;
    - a group bound to no project: workspace members, never guests.

    Chat results are kept apart from page results. Filters by project, group
    and time span only narrow what the caller may already read.
  - **Agents and bots** (phase 4) can search the same chats through
    `knowledge_search_chat` (MCP) and `search_chat` (the assistant).
    - **Offered only while the workspace has a searchable group**, and only
      to the Researcher and Author agents, which also answer in chat bots.
      Background agents never get it.
    - **Masked, cited and labelled.** Results are masked and wrapped as
      untrusted, and an answer cites a chat window as its own kind of
      source. The window opens in the messenger where the platform has
      links, and shows the group and time span in the sources panel.
    - **Group answers stay inside the group's audience.** A bot answering
      in a group searches only the chats of the group's project, and never
      a restricted project's chat.
  - **In the web app** (phase 5):
    - **Search has a Pages | Chat tab strip.** The Chat tab lists matching
      windows with the group, platform, time span, message count and masked
      snippet, and opens the message in Telegram where there is a link. It
      appears only for someone who may read a searchable group; that check
      is `GET /v1/chat/search`, under the same rules as the search itself.
      Page results are unchanged.
    - **Settings → Chat bots** gains a **Make searchable** switch on every
      group, on all three platforms. It names the retention period, the
      audience and who switched it on and when. On Telegram it also says
      privacy mode must be off and that deletions are not followed. The page
      also gets a **Searchable chat** retention setting that shows what the
      workspace asked for, the deployment's ceiling and what applies.
    - The *Keep messages for /capture* hint no longer says "never
      searchable". It now says kept messages serve only `/capture`, and that
      searching is the separate switch.

### Fixed

- Keyword search (`FULLTEXT_PROVIDER=opensearch`) no longer ranks pages on
  stopwords (#400). A Russian question such as «От какой ветки базироваться
  при разработке фичи?» matched any chunk containing «от», «при» or «какой»,
  and an English rewrite matched an env-var table on the single word `Base`.
  Chunk text is now indexed with Russian and English stemming and stopwords,
  so «ветки» finds «ветка». A query of more than two words must share 60% of
  its meaningful words (rounded down) with a chunk before the keyword leg
  returns it.
- Search no longer pads its results with pages that have nothing to do with
  the question (#401). Every search used to return its full limit, so the
  assistant cited, as sources, pages that only loosely resembled the
  question. A page also ranked high just because both semantic and keyword
  search listed it somewhere low, which put it above the page that actually
  answered.
  - A semantic match now counts only if it is close to the best one: at
    least 0.9 of the top similarity by default.
  - Where `SEARCH_MIN_COSINE` is set, a match must also clear that absolute
    similarity. A question nothing in the workspace answers then comes back
    empty.
  - A search may now return fewer results than its limit, or none.
  - Admins can override both values per workspace under **Knowledge health →
    Settings → Search ranking**, and `make tune` proposes them.

  On a replay of production searches, the right page came first for 97% of
  page titles, up from 55%, and off-topic questions returned nothing instead
  of 10 pages.
- The assistant no longer translates or pads your question before searching
  (#402). Asked «От какой ветки базироваться при разработке фичи?», it
  searched `feature development which branch base from base branch develop
  main branching strategy`, and the English words matched code and table
  headers instead of the Russian page that answered. The search tools in the
  app and over MCP (`knowledge_search`, `knowledge_search_chat`) now tell the
  model to search with the user's own words and language, and to reword only
  to resolve "it" or "that page" from earlier in the conversation.
- Assistant answers are no longer marked **low** confidence just because
  keyword search is on (#403). With `FULLTEXT_PROVIDER=opensearch`, every
  answer carried a "weak retrieval" reason worth −0.2, because the check read
  the combined ranking score (at most about 0.03) against a semantic
  similarity threshold of 0.35. It now reads the semantic similarity of the
  best page the answer was given, whichever search legs ran. A page only
  keyword search found does not count either way. Search results gain an
  optional `vectorScore`, that similarity. Confidence already stored on past
  answers is not recomputed.
- **Knowledge health → Settings** no longer goes blank when you type a number
  into any field (#401). Typing into a number box handed the form a number
  where it expected text, so the form crashed on the first keystroke and
  nothing could be saved from it.

### Operations

- **New env vars:**
  - `CHAT_SEARCH_ENABLED` (default `true`)
  - `CHAT_SEARCH_RETENTION_DAYS` (default `90`)
  - `CHAT_SEARCH_WINDOW_MESSAGES` (default `20`)
  - `CHAT_SEARCH_WINDOW_GAP_MIN` (default `30`)
  - `CHAT_SEARCH_SETTLE_MIN` (default `10`)
  - `CHAT_SEARCH_TICK_SEC` (default `60`)

  Nothing is kept until an admin turns a group on.
- **ArcadeDB:** the worker creates a `ChatChunk` vertex type and a second
  `LSM_VECTOR` index (`ChatChunk[embedding]`) at boot. It is empty until a
  group is made searchable. A change of `EMBEDDINGS_DIM` rebuilds it as it
  does the page index, but chat windows are not re-embedded, so their
  vectors drop out of the index until a later edit re-packs them.
- **Migration:** `20261125100000_chat_search` adds `chat_messages`,
  `chat_chunks` (with a generated `tsvector` column and a GIN index), two
  nullable columns on `chat_channel_bindings` and one on
  `workspace_settings`. It is additive, so a rollback needs no down
  migration.
- **Telegram:** a bot reports edits only after its webhook is set again.
  Press **Test** on each Telegram bot after deploying.
- **Retention sweep:** the chat sweeper's one-minute tick now also purges
  kept chat (the harvest buffer and searchable groups) while
  `CHAT_ENABLED=false`, because a retention is a promise about rows already
  written.
- **Search relevance floor (#401):**
  - **New env var:** `SEARCH_MIN_COSINE` (default `0`, off). Production
    embeds with bge-m3 and should run `0.4`, which `.env.production.example`
    now gives. Run `gh variable set SEARCH_MIN_COSINE --env production --body
    0.4` before tagging, or the deploy refuses the missing key. If embeddings
    roll back to the stub, set it back to `0`, or every search comes back
    empty.
  - **Migration:** `20261126100000_search_floor` adds two nullable columns to
    `knowledge_health_settings`. It is additive and survives a code rollback.
  - The `search.executed` backtest line gains `vectorFloored`: how many
    vector hits the floor dropped.
- **Keyword search backfill (#400):** on its first search after the deploy,
  the API (or the worker) adds the ru/en fields to the OpenSearch index and
  starts a background `_update_by_query` over the rows that lack them. Nothing
  is re-embedded. Until it finishes, typically seconds to a few minutes, the
  keyword leg misses older pages, and vector search still finds them. The
  log line is `Re-analyzing <n> row(s) of <index>`. Rolling back is safe: the
  previous image ignores the new fields.

## [0.29.1] — 2026-10-20

### Fixed

- The API image builds again (#392). The v0.29.0 tag never reached
  production: the deploy stopped at **Build api image**. The new build-time
  check that the learner's modules resolve imported them with no environment
  set, so env validation refused the import. The check now gets placeholder
  values for that one command. v0.29.0's changes ship unchanged in the next
  version.

## [0.29.0] — 2026-10-20

### Added

- Agents can now learn from findings people keep dismissing (#305). A new
  learner process finds dismissed findings of one agent in one project that
  are the same mistake: three or more within 30 days, dismissed by at least
  two people. The new `coach` agent then drafts one correction from them,
  which lands under **Settings → AI → Learnings** as a *proposed* learning
  with a **Derived** badge and its evidence. Each finding in the evidence is
  shown only to someone who can open every page it cites; the others appear
  as "+N not visible to you". A later similar dismissal is added to the same
  learning instead of creating another. Findings that cite a restricted page,
  or a page under one, are never used. A derived learning reaches no prompt
  until an admin approves it, and derived learnings never take more than
  half of an agent's learning budget or push out a hand-written one. When an
  active learning has 20 runs on each side of its approval and dismissals
  did not drop, it is flagged as proposed for archiving with the before and
  after counts. The admin archives it or presses **Keep active**
  (`PATCH /v1/ai/agents/learnings/:id` with `keepActive: true`). The learner
  never activates or archives anything itself. `make backtest
  ARGS="--learner"` measures the clustering threshold for the configured
  embedding model.
- Coding agents connected over MCP (Claude Code, Cursor and others) now get
  the team's guidance (#305). A learning can teach **Agents over MCP**. Once
  an admin approves it, it appears in the instructions the MCP server sends
  when a client connects, and in `knowledge://skill` under **Team guidance**.
  A key narrowed to projects sees only those projects' learnings, plus the
  workspace-wide ones. Learnings for every agent are not sent to MCP clients.
  The learner also drafts MCP learnings from repeated failures: captures a
  person rejected, captured merge requests closed unmerged, and answers built
  from `knowledge_search` that were downvoted. A capture dropped as a
  duplicate does not count. The key `mcp` is now reserved and cannot be used
  for a custom agent.
- Search ranking can be tuned per workspace, and `make tune` proposes how
  (#305). **Knowledge health → Settings** has a new **Search ranking** group:
  the fusion constant (RRF k, default 60) and a weight for each page state
  that trust-aware ranking multiplies scores by. Each shows what is asked for
  and what applies; a weight left empty keeps its default, and each weight is
  held between 0.1 and 1.25. `make tune ARGS="--workspace <id>"` replays the
  workspace's votes (or `--feedback <file>`) and its pages' titles through
  search once, then tries other values in memory. It proposes a change only
  when it raises MRR on the votes, costs known-item recall@5 at most one
  point, and also holds on a 30% holdout. It does the same for the capture
  dedupe and amend thresholds, never accepting more dropped new facts or more
  wrong-page amends than today. It prints the report and the `PATCH` bodies
  to apply, appends the report to `logs/tune-<date>.jsonl`, and writes no
  setting. With no override, search ranks exactly as before.

- The in-app docs (**Settings → Docs**) have a **Learning loop** article
  under Administration. It covers what the Agents tab counts, how a derived
  learning is drafted and approved, guidance for MCP agents, the search knobs
  and `make tune`, and how to turn the learner on (#305).

### Changed

- Vector search now asks ArcadeDB for the nearest chunks through an HNSW index
  (`LSM_VECTOR`) instead of downloading up to 5,000 chunk vectors and ranking
  them in the API (#304). The workspace, the live projection and page
  restrictions are applied inside the nearest-neighbour search, so another
  workspace, an old revision or a hidden page can no longer take a result
  slot, and a workspace past 5,000 chunks is no longer ranked on an arbitrary
  subset. This covers workspace search, the assistant's and agents'
  retrieval, capture dedupe and a published site's Ask. On a copy of the
  local demo corpus (5,936 chunks), one read went from 71 MB and ~1.5 s p95
  to ~18 KB and ~32 ms p95, at recall@10 0.988 against the exact ranking.
  The capture calibration backtest and the doc-quality duplicate check now
  read every chunk instead of stopping at 5,000.

### Operations

- ArcadeDB is pinned to the `26.10.2` release by tag and digest in both
  compose files (#304), replacing `latest`. Production runs a
  `26.11.1-SNAPSHOT` nightly, so this moves it back one minor version, to the
  newest release. A volume written by `26.11.1-SNAPSHOT` (build of
  2026-10-19) and one written by `26.9.1-SNAPSHOT` both opened on `26.10.2`
  in a test, with their data and indexes intact; back up the `arcadedata`
  volume before deploying anyway. The deploy recreates the `arcadedb`
  container. Locally, `make infra-up` pulls the pinned image: the old
  `26.9.1-SNAPSHOT` rejects the filtered vector query, and search then falls
  back to the scan.
- The worker builds the chunk vector index on its first boot after the deploy
  (`ensureSchema`; 6,266 vectors took 1.8 s). Until then, and whenever no
  index of the configured dimension exists, vector search falls back to the
  old scan. Run `make graph-live-backfill` once afterwards, so that chunks
  written before the live flag existed stop counting as live: the local demo
  workspace had 1,745 of them. Whether production has any is not yet known.
- Changing `EMBEDDINGS_DIM` now drops and rebuilds the index on the worker's
  next boot. Vectors of the old length stay stored but are never ranked, and
  the stale sweeper re-embeds their pages as before. A wrong `EMBEDDINGS_DIM`
  now fails every indexing job with "Vector dimension does not match index
  dimension" instead of indexing chunks that search never finds.
- **Rollback:** the previous app version still works on `26.10.2` and ignores
  the index, which ArcadeDB keeps up to date. Rolling the app back **and**
  changing `EMBEDDINGS_DIM` at once is the exception: the old worker does not
  rebuild the index, so every chunk write fails until you run
  ``DROP INDEX `Chunk[embedding]` `` in ArcadeDB. Rolling the image back to a
  snapshot also works: `26.11.1-SNAPSHOT` serves the index, and
  `26.9.1-SNAPSHOT` opens it but rejects the filtered query, so search scans.
- New process `learner` (#305): a fifth entrypoint of the API image,
  `node dist/learner.main`, added to `docker-compose.prod.yml` under the
  compose profile `learner`. It starts only when `COMPOSE_PROFILES` names
  `learner`, and it works only with `LEARNER_ENABLED=true`. Otherwise it boots
  and idles. Locally run it with `make dev-learner`. It reads Postgres, embeds
  through `EMBEDDINGS_*` and calls the `coach` agent through the workspace's
  provider, billed as `coach` usage. It needs no Redis, listens on no port and
  consumes no queue.
- New env vars, all with defaults, so nothing needs to be set to deploy:
  - `LEARNER_ENABLED` (`false`)
  - `LEARNER_TICK_MS` (`900000`): each workspace gets one pass a day at most
  - `LEARNER_WINDOW_DAYS` (`30`)
  - `LEARNER_CLUSTER_THRESHOLD` (`0.7`, calibrated on bge-m3; re-run the
    calibration if the embedding model changes)
  - `LEARNER_MIN_DISMISSALS` (`3`)
  - `LEARNER_MIN_PEOPLE` (`2`)
  - `LEARNER_MIN_RUNS` (`20`)

  They are commented out in `.env.production.example`, so the deploy's
  environment check asks for nothing new. Turning the learner on means
  setting `LEARNER_ENABLED=true` and adding `learner` to `COMPOSE_PROFILES` in
  the GitHub `production` environment.
- Migration `20261123100000_derived_learnings` adds three nullable columns to
  `agent_learnings`: `evidence`, `archive_proposed_at` and `archive_check`.
  It also widens the `source_kind` CHECK to allow `derived`. It is additive
  with no backfill and survives a code rollback, since the previous release
  ignores the columns and never writes `derived`. After a rollback, derived learnings
  still show as proposed learnings and an admin can archive them. (#305)
- Migration `20261124100000_search_knobs` adds two nullable columns to
  `knowledge_health_settings`: `rrf_k` and `trust_weights`. It is additive
  with no backfill, and null means the code default. It survives a code
  rollback: the previous release ignores the columns and ranks with its
  constants, so a saved override stops applying until the release returns.
  No new env vars. (#305)

## [0.28.0] — 2026-10-20

### Breaking

- `HTTP`: a session token (`ks_…`) in `?token=` is now refused with 401, as an
  API key already was. `?token=` takes only a single-use `kt_` ticket, and only
  on `GET /v1/events`. The attachment, import-image and avatar redirects no
  longer read `?token=` at all. (#102)
  **Migration:** send `Authorization: Bearer <token>`. For the event stream,
  trade the token for a ticket first with `POST /v1/auth/url-ticket`.

### Security

- The app's own pages now send `Strict-Transport-Security`,
  `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` and
  `Cross-Origin-Opener-Policy: same-origin` (#277). Share links and published
  sites keep the headers their renders set, so a site's Ask widget stays
  embeddable where its `frame-ancestors` allows.
- Access logs and every log line written while a request is handled now show
  `?code=` and `?state=` as `[REDACTED]`, as they already did `?token=`. The
  SSO and GitHub App callbacks no longer put the identity provider's
  authorization code and state in a log, and neither do share-site and chat
  link codes. (#297)
- Attachment, import-image and avatar URLs in the web app no longer carry your
  session token. Those `<img>` and `<object>` requests now authenticate with the
  app's own session cookie, so the token can no longer end up in a proxy log,
  browser history or a pasted image link. (#102)

### Added

- Chat harvests now mask Russian identity numbers before any model reads a
  thread, as they already masked emails, phones and cards. An INN (10 or 12
  digits) and a SNILS (`112-233-445 95` or eleven digits) are masked as
  `[INN_n]` and `[SNILS_n]` only when their check digits pass, so an order
  id or a date is left alone. A passport, which has no checksum, is masked as
  `[PASSPORT_n]` after `паспорт`, `серия` or `passport` in any common
  spacing, or with no such word only in its printed `45 09 123456` form.
  Buffered Telegram messages are masked the same way on write. (#342)
- A platform admin can see and sign out anyone's sessions from **Access →
  Accounts → Sessions**: each live sign-in with its method and identity
  provider, IP, browser and last use, one at a time or all at once. API keys
  are untouched. The new `DELETE /v1/users/:id/sessions/:sessionId` revokes
  one session (404 for a session id that is not that person's) and is audited
  as `auth.session_revoked` by `admin`; session lists now carry
  `providerName`. (#292)
- MCP agents can work in a page's shared draft (#316). Over the HTTP MCP
  server (`/v1/mcp`), with co-editing on, `knowledge_get_draft` reads the
  draft people are writing in the editor: the body as publishing it would
  write it, the page fields, whether it differs from the published page or
  the page was published another way since, who has it open, and the
  suggestions waiting for a decision. `knowledge_suggest_draft_edit` leaves
  an edit in it, in the editor assistant's shape (`replace`, `insert_after`,
  `insert_before`, `append` or `rewrite` against a quoted anchor), as a
  shared suggestion: everyone with the page open sees it at once, credited to
  the API key for its person, and any editor keeps or discards it. Reading
  never creates a draft; suggesting into a branch without one starts it from
  the head. Viewer and editor on the page respectively, checked on every
  call; a read-only key is not offered the suggestion tool. The stdio MCP
  server does not offer either tool.
- Word (`.docx`) export (#162). A page, a page and its subpages, or a project
  can now be exported as one Word document from the export dialog, through
  `POST /v1/documents/:id/exports` and `POST /v1/projects/:id/exports` with
  `format: "docx"`, and from MCP `knowledge_export`. It needs no Gotenberg, so
  `GET /v1/exports/capabilities` always offers it. Headings are Word heading
  styles, so the navigation pane works. Lists, tables, code, links and the
  export's own images are kept, and images from the web stay links. Callouts
  and expands become shaded blocks. Each page starts on a new sheet, and an
  export of more than one page opens with a title page and contents. Mermaid
  diagrams stay as their source in a code block.
- The server side of real-time co-editing (#80, phase 1), off by default. With
  `COLLAB_ENABLED=true`, a `/v1/collab` WebSocket serves one shared Yjs draft
  per document branch. The draft is seeded once from the branch head, stored in
  PG, and kept in sync across API instances through Redis. A page you may view
  joins read-only, and a page you may edit joins as a writer. No editor connects
  to it yet; that is phase 3. The editor's node specs now live in the new
  buildless package `@knowledge/editor-schema`, so the API builds the same
  schema the editor does.
- A share link can let its readers download what it shows (#161). Tick
  **Let readers download it** when creating the link, or flip **Downloads**
  on an existing one in the page's Share menu; it is off by default and on no
  existing link. The reader then gets a **Download** button that exports the
  link's page, or the page and its subpages when the link includes them, as
  ZIP, HTML or PDF (PDF only where Gotenberg is set up), without signing in.
  The file contains exactly the pages the reader can open through the link,
  never a restricted page and never more than the link's scope. A
  password-protected link asks for its password first. Revoking the link or
  switching downloads off stops even a finished file from downloading at
  once. The job belongs to the link, not to a person: nobody gets an
  inbox notification for it, and it is not in its creator's export history
  (an admin's list on Exports still shows it). The new public routes are
  `POST /v1/public/shares/:token/exports`, `GET …/exports/:id` and
  `GET …/exports/:id/download`. `knowledge_share_page` takes
  `allowDownload`.
- Who may co-edit a draft, checked for as long as they stay (#80, phase 2).
  Joining `/v1/collab` now takes a single-use `kt_` ticket from
  `POST /v1/auth/url-ticket`; a session token or API key is refused there. An
  open connection is re-judged when a page's access changes and every
  `COLLAB_REAUTH_INTERVAL_SECONDS`: a revoked key, an ended session or a
  disabled account is closed, a page restricted away is closed, and an editor
  demoted to viewer (or the reverse) is closed with `access-changed` so the
  client rejoins in its new scope. Every caret's name and avatar is now set by
  the server from the signed-in person, whatever the client sends.
  `GET /v1/collab/capabilities` says whether co-editing is on and which editor
  schema version a peer must match.
- A Google Drive connector. Point it at a folder or a shared drive with a
  service account's JSON key (stored encrypted and write-only, like every
  connector credential); "Act as user" turns on domain-wide delegation. It
  walks the folder as a tree, so with "Keep the external page tree" folders
  become pages and files nest under them, and new connectors are offered
  review mode. Google Docs, Slides and Sheets are exported to DOCX, PPTX and
  CSV and converted by the same parsers as the upload wizard, and so are PDF,
  Word, PowerPoint, HTML, CSV, JSON/YAML and Markdown files. Anything else
  (images, archives, files over 20 MB) is skipped and named on the run, once
  per folder. Images inside a document are not carried over yet, and the page
  says so. With access mirroring on, Drive sharing becomes page restrictions:
  link or whole-domain sharing stays open, and people and groups are matched
  by email. Scheduled syncs read Drive's change feed and fetch only what
  changed. A manual Sync still compares the whole tree. A linked file that was
  trashed, deleted, unshared or moved out of the folder is listed on the run
  with its page kept. Pull only. (#338)
- Several people can now edit one page at once (#80, phase 3), when the server
  runs with `COLLAB_ENABLED=true`. Opening an existing page's editor joins its
  shared draft on the default branch. Typing, the title, tags, category, parent,
  project, relations and the revision message reach everyone on the page as
  they change. Other people show as faces in the header and as named carets in
  their avatar colour. A status dot says whether you are live, offline (edits
  are kept on this device and sync on reconnect), read-only, or stopped and why.
  An "Unpublished changes" chip opens the diff against the published page, and
  publishing works as before. In a shared draft the per-browser working copy is
  off. A copy saved before the page went live is offered once, and applied to
  the draft only on a click. With the flag off, or if the draft cannot be
  joined within 10 s, the editor works on its own exactly as before. Known
  limits until later phases: an assistant suggestion reaches other people as
  plain text (phase 5), and a publish by someone else is not yet shown in the
  draft, so your next publish gets the usual "published since you started"
  error (phase 4).
- Publishing a shared draft now rebases it (#80, phase 4). Publish writes an
  ordinary revision as before, and the draft then counts as published up to
  the moment you pressed it: edits other people make after that stay
  "unpublished" instead of vanishing or being claimed. The revision records
  everyone who wrote in the draft since the last publish, shown as co-author
  faces in the revision history. Opening a page no longer counts as a change.
  When someone publishes the same page another way (MCP, a merge, a connector),
  the editor says so as it happens, the review compares the draft with what
  they published, and you choose **Publish on top** or **Discard draft**.
  Discard resets the draft to the published page for everyone in it, on every
  API instance, and clears each browser's offline copy. The document page and
  an open merge request now show who is editing a branch's draft and whose
  changes are unpublished; on a merge request this is a warning only, never a
  merge gate. `/documents/:id/edit?branch=<name>` edits that branch and its
  draft instead of the default one. New routes: `GET /v1/documents/:id/drafts`
  and `DELETE /v1/documents/:id/drafts/:branchId`. `POST /:id/revisions` takes
  optional `collabDraftId` and `draftSnapshot`. Revisions in API responses now
  carry `coAuthorIds`, an empty list unless they came from a shared draft.
- Knowledge health has an **Agents** tab for workspace admins, showing what
  became of each agent's output (#305). A finding counts as accepted when the
  merge request it was proposed as merged, or when nobody dismissed it within
  14 days. It counts as dismissed when a person dismissed it or closed that
  merge request. An upvoted answer counts as accepted and a downvoted one as
  downvoted. Everything else is pending. Each row can be split by prompt hash
  or by model. With fewer than 20 runs a cell shows a count ("4 of 9") rather
  than a percentage. The same figures are at `GET /v1/agent-outcomes`
  (admin). To make the split possible, every new agent run now records its
  provider, model, a hash of its trusted prompt (instructions, skills,
  styleguide and learnings, never page content) and the learnings it was
  given. Every model call made during a run records the run, and every answer
  vote records the model that wrote the answer, where the server knows it.
  Nothing else changes: outcomes are computed when read and never stored.
- The editor assistant's suggestions are shared in a co-edited page (#80,
  phase 5). Everyone in the draft sees a suggestion as it is written, credited
  to the agent and to the person who asked ("Reviewer · for Ada"), and anyone
  who may edit can keep or discard it. A viewer sees it without the buttons.
  Your undo never walks someone else's suggestion; keeping one makes it your
  edit, which your undo takes back. Publishing is refused while anyone's
  suggestion is undecided. The header says "Reviewer is writing for Ada…"
  while another person's turn streams, and a suggestion whose writer closed
  the tab mid-stream becomes decidable for everyone else. `draft-edit` stream
  frames now carry the turn's `agent` (`key`, `name`).
- A browser that was offline when someone discarded a shared draft no longer
  brings the old page back (#80, phase 6). Each draft now has a generation
  that changes on every reset, and each browser keeps it beside its offline
  copy. A copy from an older generation is refused before it syncs, and the
  editor clears it and reopens the reset page. This holds whether the page is
  reopened later or was open the whole time. Offline edits on a current copy
  still merge in, once. The `/v1/collab` token may now carry that generation
  after the ticket (`collabToken`), and a peer receives it in a stateless
  message after joining. Every draft store now writes a `collab.store` event
  to the ops JSONL stream: duration, draft size, peers, and whether it was
  stored or refused. `make backtest ARGS=--report` summarizes these events,
  and `make collab-load` load-tests running API instances. Real-time co-editing
  is documented in `docs/features/56-realtime-coediting.md`, numbers included.
  It stays off by default (`COLLAB_ENABLED=false`) and is on in the hosted
  deployment, after a dogfood pass on the dev stack.
- Mattermost bots (#343). **Settings → Chat bots → Connect a bot** now offers
  Mattermost beside Telegram and Time: paste a bot account's access token and
  your Mattermost server's address. The bot does everything a Time bot does:
  it answers mentions and direct messages in the question's thread, takes
  👍/👎 and Save, posts a bound channel's notifications, and harvests a thread
  on `capture` (also `remember` or `запомни`) or 📌 (`pushpin`). Commands are
  plain words, because Mattermost's client keeps a leading `/` for its own
  slash commands. Time and Mattermost share one adapter, so a fix to one is a
  fix to both. Buttons need the Mattermost server to reach `API_PUBLIC_URL`,
  and on a private network its `AllowedUntrustedInternalConnections` must list
  that host.
- The graph records when each fact was true (#81, phase 1). Every chunk and
  every frontmatter, inferred and spec relation of a page revision now carries
  the interval its revision was the page's content: from the revision's
  finalize time until the next default-branch revision's. Branch revisions are
  marked as such and never valid. Nothing reads these intervals yet; the "as
  of" queries in the next phases do.
- Read the graph as it stood at a point in time (#81, phase 2). `asOf` takes
  an ISO date, `rev:<revisionId>` (that revision's finalize time) or
  `tag:<name>` on `GET /v1/documents/graph`, `GET /v1/documents/:id/graph`,
  `GET /v1/documents/:id/content` (the revision that was the page's content
  then), the `/v1/entities` list, neighbours and trace routes, and impact
  analysis. A fact a page has since dropped shows as of before the change;
  one added later does not. `knownAt` (an ISO date) answers with what was
  believed then, so a relation retracted since still shows. Each response
  echoes `resolvedAsOf`. A malformed value is a 400, an unknown tag or another
  workspace's revision a 404. Page permissions apply exactly as they do now.
- A Telegram group that keeps its messages can be harvested automatically
  (#340). A workspace admin turns on *Harvest quiet threads automatically* on
  the group in Settings → Chat bots, and the bot tells the group first; if it
  cannot, the switch stays off. From then on, a thread (the group, or one
  forum topic) is harvested once it has `HARVEST_AUTO_MIN_MESSAGES` new kept
  messages and nothing new for `HARVEST_AUTO_QUIET_MINUTES`, and again only
  after something new is said in it. Nothing said before the switch went on
  is read. The captures are proposed in the name of the admin who turned it
  on, whose admin role is checked again on every harvest. Nothing is posted
  in the group: that admin gets an inbox notification with the counts, and
  the captures wait in the Captures inbox. Each harvest is one `harvest`
  model call, counted against that admin's `HARVEST_RATE_PER_HOUR`, and at
  most `HARVEST_AUTO_MAX_PER_TICK` run per group per minute. Turning keeping
  off turns this off too. Off by default on every group.
- Release tags (#81): named instants such as `v2.3` that `asOf=tag:<name>`
  resolves to. `GET /v1/release-tags` (viewer), `POST /v1/release-tags`
  (editor; a duplicate name is a 409) and `DELETE /v1/release-tags/:id`
  (admin). A tag can belong to one project or the whole workspace.
  `GET /v1/graph/timeline` returns the tags and per-day counts of facts that
  started and stopped being true in a window, for the time slider to come.
- MCP: `knowledge_get_workspace_graph`, `knowledge_find_relations`,
  `knowledge_impact_analysis` and `knowledge_trace_relation` take `asOf` and
  `knownAt`. `knowledge_get_historical_context` takes `asOf` instead of
  `atRevisionId` for the workspace's view of an entity then. New tools:
  `knowledge_list_release_tags` and `knowledge_create_release_tag` (a write,
  hidden from read-only keys).
- Search as of a point in time (#81, phase 3). `POST /v1/search` and MCP
  `knowledge_search` take `asOf` (and `knownAt`, for the graph expansion):
  the vector leg, the BM25 leg, the tag filter and the graph expansion all
  answer from the text and relations each page held then, so a search as of
  release `v1` finds the paragraph v1 said and a search of now finds only
  today's. Each result of an `asOf` search carries `validFrom` and `validTo`;
  a `validTo` means that text has since been superseded. Filters, page
  permissions and the trust re-rank work as they do now.
- Time in the app (#81, phase 4):
  - **Graph timeline.** The pages graph and the maximized page graph have a
    timeline along their bottom edge. Drag it, use the arrow keys (a day),
    Page Up/Down (a week) or Home/End, or click a release tag's tick, and the
    graph redraws as the knowledge base stood then. Faint bars over the
    timeline show how much changed when.
  - **Changes since.** In the graph panel's new **Time** section, "Show changes
    since" overlays the difference against now: relations that have since
    ended draw as a dotted trace, and relations added since draw in green.
  - **Links.** `?asOf=` on `/documents` opens the graph at that point.
  - **Search.** The search filters have an **As of** section (a date or a
    release tag). A result whose text has since been replaced carries a dated
    "Superseded" badge and opens the page as it read then.
  - **Pages.** A page opened with `?asOf=` is read-only, with a note naming
    the date, the tag and the revision.
  - **Releases.** Settings → Releases lists the release tags. Editors add one
    for now or any instant, for the whole workspace or one project; admins
    delete them.
- Contradictions between pages (#81, phase 5, API and MCP). A new
  background agent, the **arbiter**, compares passages from different pages
  that are close in meaning (pages that share an entity are held to a lower
  bar), asks the model whether they disagree, and keeps the answer only when
  both quoted sentences really are in the passages. Each one becomes a
  conflict: `GET /v1/conflicts` and `GET /v1/conflicts/:id` (viewer; only
  conflicts whose pages you may both open), `POST …/resolve` and
  `POST …/dismiss` (editor, with an optional note), and `POST …/propose`
  (editor), which opens one merge request fixing the first page — a second
  press is a 409 `already-proposed`. A dismissed conflict stays dismissed when
  found again; when one side's page changes, its open conflicts become
  `superseded`, and reopen if the new text still disagrees. Run the arbiter
  from Settings → AI, on a schedule, or on `page.indexed` to check every page
  as it is indexed; nothing runs until one of these is set up. Each judgement
  is one model call, recorded as `contradiction` in AI usage. MCP:
  `knowledge_list_conflicts` and `knowledge_resolve_conflict` (a write,
  hidden from read-only keys).
- Contradictions in the app (#81, phase 5). A page with an open
  contradiction gets a **Contradictions** section in its side rail: what this
  page says, what the other page says, why they disagree, and, for editors,
  **Propose fix** (opens a merge request), **Resolve** and **Not a
  contradiction**. **Contradictions** in the sidebar lists them all by status,
  each with the two passages side by side; with none open, it says how to run
  the arbiter.
- Pages a pull request makes wrong are contradictions too (#81, phase 6).
  When the drift check (feature 35) finds a page the change makes untrue, it
  records a page-vs-code conflict: the page's sentence, beside the pull
  request, the commit it judged and the files it touches. Every push to the
  same pull request updates that one conflict rather than adding another.
  Both kinds of conflict now close themselves: merging the merge request a
  fix was proposed as, from the conflict, the agent runs panel or the drift
  check's own proposal, marks it resolved.
- Broad questions across the whole knowledge base (#81, phase 7), off by
  default. With `COMMUNITY_SUMMARIES_ENABLED=true`, a new background agent,
  the **atlas**, groups pages that name the same things into communities and
  summarises what each one covers. Run it from Settings → AI or on a
  schedule; a run where the graph has not changed rebuilds nothing. The
  Ask assistant gains a `global_overview` tool that finds the communities
  closest to a broad question ("what are our main risks?") and cites their
  pages; MCP gains `knowledge_global_overview`, and
  `GET /v1/graph/communities` lists them. A community with a page you may
  not open is withheld whole. The pages graph can colour pages by community
  (**Colour pages by community** in its Filters). Each summary is one model
  call, recorded as `community` in AI usage.
- Usage analytics starts recording (#79, phase 1). Every search, MCP tool
  call, and page read by an API key, MCP, the in-app assistant, a chat bot
  or an agent now leaves a row in PostgreSQL (`search_queries`,
  `mcp_tool_calls`, `page_views`). Each row is filed under the channel it
  came from, so later phases can split human, assisted and agent traffic.
  `POST /v1/search` and MCP `knowledge_search` return a `searchId`. A
  person reading in the browser is not counted yet; that is phase 2's page
  beacon. Readers are never stored by name: each one is an HMAC that is
  per workspace, so readers can be counted but not identified. A request
  sent with `DNT: 1` or `Sec-GPC: 1` is counted with no reader at all. A
  failed analytics write never fails the request it describes. There is
  no dashboard yet (phases 3–4), and nothing is backfilled, because no
  earlier source recorded reads or who searched.
- Page reads in the browser are counted (#79, phase 2). Opening a page in the
  app records one view, and the time spent actually reading it is added to
  that view: the time only grows while the tab is visible and the reader
  has scrolled, typed or moved the pointer in the last 30 seconds. It is
  reported every 15 seconds and once more when the tab is hidden or closed,
  and capped at 30 minutes per view. Opening a search result records which
  search it came from and its rank, which lets later phases measure
  click-through; the `sid`/`rank` parameters leave the address bar once the
  page loads. A browser that sends Do Not Track or Global Privacy Control is
  counted with no reader. Only a page the reader may open is counted. The
  beacon is a same-origin request using the app's own credential: no
  cookie, nothing third-party. New routes: `POST /v1/documents/:id/views`
  and `POST /v1/analytics/views/:viewId/heartbeat`, both `204`.
- See how pages are read (#79, phase 3). A page's rail has an **Insights**
  widget: views over the last 30 days split into people, the assistant
  (in-app or a chat bot) and agents (API keys, MCP, background runs), plus
  unique readers, median read time and when someone last opened it in the
  app. Anyone who may open the page sees it; it shows counts, never who.
  For editors, a project's overview page gains a **Reading** section: the
  same numbers over 7, 30 or 90 days, the most read pages, pages nobody has
  opened in the app, and dead pages, meaning pages older than 90 days that
  nobody opened and no search returned in that time. Knowledge health gains
  a **Last read** column and two filters, **Unread** and **Dead**, which list
  the same pages. Neither filter lists anything until reads have been
  counted for the whole 90 days, so a fresh install does not call every page
  dead. Every count is limited to pages the viewer may open. New routes:
  `GET /v1/documents/:id/insights` (viewer) and
  `GET /v1/projects/:id/analytics?days=&traffic=` (editor).
- A workspace **Analytics** page for admins (#79, phase 4), at `/analytics`
  beside Knowledge health. **Overview** shows views, readers, median read
  time, searches, the share that found nothing, click-through, assistant
  questions and MCP calls, plus views per day split into people, assistant
  and agents. **Pages** lists the most read, never opened and dead pages
  across the workspace. **Search** lists top queries, queries that found
  nothing, and searches whose results nobody opened. **Agents** lists MCP
  calls by tool, what each API key did (by name and prefix only), the
  assistant's questions per day and model calls by purpose. Every view takes
  a range (7, 30 or 90 days), and every tab except Agents also takes a
  traffic filter (all, people, assistant, agents). A reader who repeats one
  query within 10 seconds, such as by toggling a filter, counts as one
  search. Click-through counts only searches in the app that found
  something. Every list has **Export CSV**: the whole table, up to 5,000
  rows, in RFC 4180 CSV. A cell that starts with `=`, `+`, `-` or `@` gets a
  leading `'` so a spreadsheet cannot run it as a formula. Each export is
  written to the audit log as `analytics.export`. The **Settings** tab turns
  recording off for the workspace or shortens how long rows are kept. It
  shows each value as requested, the deployment ceiling, and the value that
  applies. New admin routes: `GET /v1/analytics/overview`, `/pages`,
  `/search`, `/agents`, `/export.csv?report=`, and `GET`/`PUT
  /v1/analytics/settings`.
- Analytics rows are now deleted when they age out (#79, phase 4). The worker
  sweeps every hour and deletes page views, searches and MCP calls older than
  the workspace's retention (default 180 days). After 90 days a search loses
  its text but keeps its hash, so it still groups with the same query.
- Two MCP tools for usage analytics (#79, phase 5).
  `knowledge_get_page_insights` returns how often a page was read over the
  last 30 days, split into people, assistant and agents. Anyone who may open
  the page can call it. `knowledge_list_search_gaps` returns the searches
  that found nothing and the app searches whose results nobody opened: the
  pages worth writing next. It is for workspace admins, so a read-only key
  sees it listed but is refused, as on `GET /v1/analytics/search`. The query
  text in its answer is what readers typed, so it comes back wrapped as
  untrusted data. The feature is documented in
  `docs/features/58-usage-analytics.md`.
- Ask a Time bot to remember a thread (#82, phase 2). An editor of the
  workspace with a linked account sends `capture` (or `remember`, or
  `запомни`) as a reply inside a thread, mentioning the bot in a channel. The
  bot reads the thread up to that message, masks emails, phone numbers, card
  numbers and credential-shaped tokens, and has the new `harvester` agent
  propose what the thread settled: decisions, gotchas, conventions, how-tos,
  glossary terms and answered questions. Each proposal becomes a capture in
  the asker's name, with the usual dedupe and review, and shows where it came
  from with a link to the thread. A glossary term is kept only if the thread
  contains it word for word, and an answer only if it cites a page found by
  searching the knowledge base as the asker. The bot replies with counts and
  a link to the Captures inbox, never a title. A viewer or an unlinked person
  is refused before the thread is read. Each harvest is booked as AI usage
  `harvest` against the asker, and one person may start
  `HARVEST_RATE_PER_HOUR` of them an hour.
- Ask a Telegram bot to remember a thread (#82, phase 3). In a group, an
  editor with a linked account sends `/capture` as a reply to the first
  message of the thread. In a private chat, they forward the bot the
  messages and then send `/capture`; the bot holds forwards for a couple of
  minutes instead of answering them. A workspace admin can let a group keep
  its messages for harvesting (*Keep messages for /capture* on the group in
  Settings → Chat bots). The bot first posts a notice in the group, and
  keeps nothing if it cannot. Kept messages are masked before they are
  stored, are never searchable, and are deleted after `CHAT_LISTEN_TTL_DAYS`,
  when keeping is turned off or the group unbound, and per person on
  `/forget`. Without keeping, `/capture` reads only the message it replies
  to, and the reply says so; it also says when that message is older than
  what is kept. `/capture` and `/forget` are in the Telegram `/help`.
- React to a message to have the bot remember its thread (#82, phase 4).
  In Time, 📌 on any message of a thread harvests the whole thread. In
  Telegram, which has no 📌 reaction, ✍ on a kept message works like
  `/capture` sent as a reply to it. Telegram delivers reactions only to a bot
  that is a group admin, and the reaction does not include the message, so ✍
  needs keeping turned on. Only a linked editor's reaction does anything;
  the bot says nothing to anyone else, so a busy channel's ordinary 📌 never
  gets a reply. The bot answers under the message with counts and an inbox
  link, the same as for `capture`.

### Changed

- 💾 Save on a chat bot answer now goes through agent memory (#82). *As a
  page draft* saves the answer as an `answer` capture citing the pages the
  answer cited, the same as "Save to knowledge base" in the assistant pane.
  It no longer has a model rewrite the conversation into a page. *As a
  glossary term* proposes the term into the Captures inbox instead of creating
  it switched off. Both get the usual capture dedupe, rate limits and secret
  scan. An answer that cites no page can no longer be saved, and the bot says
  so. A second press reports the duplicate instead of "already saved". The
  Captures inbox and a merge request's provenance strip show where a chat
  capture came from: the platform, the chat and the time span. A new page's
  frontmatter records it under `sources:`. Captures written over MCP or REST
  may now report `session.client: 'chat'`.
- The pages landing loads faster on a cold visit. The server now renders
  the rail's project roster, the active project's name and the first level of
  the page tree, so they no longer wait for the app's JavaScript.
  `/v1/projects`, `/v1/workspaces` and `/v1/documents/tree` are requested once
  per page load instead of once per component that wanted them. The shell
  preloads 50 scripts instead of 103: the search sheet, the create dialog and
  the page row's Move, Export and Access dialogs load when first opened. The
  heading fonts no longer block the first paint, and the graph spreads its
  opening layout over frames instead of one long task. (#279)
- Deleting a relation, re-posting an explicit one or curating over an inferred
  one no longer erases the old edge (#81). It is retracted: gone from every
  current view as before, but listed in `GET /v1/documents/:id/facts/timeline`
  with `status: 'retracted'`, `retractedAt` and `retractedBy` (`user:<id>`). A
  re-index of the same revision that no longer infers a fact retracts it the
  same way, with `retractedBy: 'extractor'`. Deleting a page still erases its
  graph.

### Fixed

- An SSO sign-in link that is reused, expired or unknown now shows up in
  Settings → Security → Audit as a failed sign-in, like every other refused
  SSO attempt, and the browser lands on the sign-in page with the localized
  reason instead of a bare "back to login" card. (#291)
- Initials on generated avatars and on project and workspace monograms are
  readable on every colour (#355). Yellow, green and cyan tiles put white
  letters at as little as 2.3:1 contrast, below the 4.5:1 WCAG asks for. Those
  tiles are now a deeper shade of the same hue, so a person, project or
  workspace keeps its colour; tiles that were already dark enough, such as blues
  and purples, are unchanged.
- BM25 search and indexing recover by themselves once OpenSearch is reachable
  again (#330). A worker or API that first reached OpenSearch while it was
  down or still starting (connection refused, DNS, a dropped connection) kept
  failing every BM25 call with `fetch failed` until it was restarted: the
  worker wrote nothing to the keyword index and the stale sweep's backlog only
  grew, and search stayed `degraded: ['fulltext']`. The next call now retries
  the setup, so after an OpenSearch restart the sweep re-mirrors the stale
  revisions and search logs its recovery.
- On a phone, screen readers now name the buttons that show only an icon
  (#354). Below the `sm` width, the Graph / Tree / List tabs, Upload, New page,
  Show archived and Filters on `/documents` hid their label from assistive
  technology along with the screen, so they were announced as "tab, selected"
  or "link". The same applied to New chat in the assistant, the editor's AI
  button, Ask on a published site, the filter rail toggle on merge requests,
  and Ask the architect and Configure in the workflow builder. The label is
  still hidden on screen but is now read aloud. Nothing looks different.
- The editor no longer opens a page it failed to load (#314). If any request
  for an existing page failed (the connection dropped mid-load, a 5xx, a
  timeout), the editor used to open with an empty title and body and Publish
  enabled, and publishing finalized an empty revision over the page; text
  typed into it was kept as a working copy. It now shows the error with a
  Retry button and a link to the page, Publish stays unavailable and nothing
  is stored on the device until the page loads. Retry joins the shared draft
  when co-editing is on.
- Changing the role of a member whose membership source is missing or not one
  of `manual`, `jit`, `group`, `scim` no longer fails with 409 "managed by
  single sign-on (manual)" (#295). The members list already shows such a row
  as manual, and editing it now treats it as manual too. Every row the
  current release writes has a known source, so this only affects data
  written some other way.
- Returning to the app no longer re-downloads its scripts and styles (#277).
  The content-hashed files under `/assets/` were sent with no `Cache-Control`,
  so the edge's 4-hour default applied; they are now cached for a year as
  `immutable`. The HTML shells and the favicon are revalidated on every use,
  and a member's rendered page is `private, no-cache`.
- An MCP tool call refused with structured reasons now carries them (#300).
  Under enforced SSO, an agent's tool error said only "requires single
  sign-on": it never got `reason: 'ssoRequired'` or the providers to sign in
  through, which REST puts in `details`. A refused tool call now returns the
  message as before, followed by a second text block
  `{ statusCode, message, details }` with the same `details` REST sends. This
  applies to every refusal that carries extras, such as a page permission's
  `canRequestAccess`; errors without extras are unchanged.
- `/robots.txt` on the app's own host returned the app's HTML page (#277). It
  is now plain text that keeps crawlers out of the member app and lets them
  into path-mode published sites under `/pub/`. A site's own `robots.txt` is
  unchanged.
- The app no longer throws away its server-rendered page on load (#278). Two
  things made the first client render differ from the server's, so the browser
  logged a hydration mismatch and rebuilt the page: a visitor who never picked a
  language got the page in their browser's language (Russian, say) and the app
  then started in English; and with the page tree open in the sidebar,
  `/documents` drew a loading skeleton on the server but the tree in the
  browser. The app now starts in the language the server rendered, renews the
  language cookie from your saved choice, and shows the sidebar tree one frame
  after load.
- Voice control can now operate the workspace switcher, the sidebar's back
  button, the account menu and the notification bell by what they show (#280).
  Each one announced a generic name ("Workspaces", "Account menu",
  "Notifications") instead of the workspace, project or person on screen, or
  the unread count, so saying "click RTech OMS" did nothing. Screen readers now
  hear the visible text first, then what the control is for. The "more ways to
  start a page" chevron next to `+` in the sidebar is now 24 px wide instead of
  14 px, so it is easier to hit.
- Asking AI to clean up or merge a staged connector page while the `drafter`
  agent is turned off now says so, in English or Russian (#294). The refusal
  used to show the raw key `error.ai.disabled`. CI now fails when an API
  message exists in only one language, when its `{placeholders}` differ
  between them, or when the code names a message key neither one has.
- A page's Insights widget now counts the visit you are making (#336). It was
  read before the page recorded your view and never read again, so it showed
  one view fewer than the API held, and the same was true of unique readers
  and the last time a person opened the page. The widget is now read again
  once your view is recorded. Read time still catches up on the next load.

### Operations

- After deploying #277, purge the Cloudflare cache once: asset URLs already
  cached at the edge keep the 4-hour lifetime they were stored with until then.

- The web app's images and file previews now depend on the browser calling the
  API on the web's own origin under `/api`, which the bundled Caddy config and
  the Vite dev proxy both do. A deployment that points `VITE_API_URL` at a
  different origin will see every attachment and avatar fail with 401, because
  the browser does not send the `kn_token` cookie there. (#102)
- Migration `20261119100000_share_link_download` adds
  `share_links.allow_download` (default `false`) and a nullable
  `export_jobs.share_link_id` with an index. It is additive and reversible
  under expand/contract: the previous release ignores both columns, so after
  a rollback a reader's files show up in the link creator's Exports until
  the export sweeper removes them. Two env vars, both with defaults:
  `PUBLIC_EXPORTS_PER_HOUR_PER_IP` (`5` per address and link) and
  `PUBLIC_EXPORTS_PER_HOUR_PER_LINK` (`30` per link). Both limits fail
  closed: with Redis down, no reader can start an export. (#161)
- Migration `20261118100000_chat_listening_buffer` adds
  `chat_channel_bindings.listening` (default `false`) and the
  `chat_buffered_messages` table. It is additive and survives a code
  rollback; after a final rollback, drop `chat_buffered_messages` by hand,
  since nothing else deletes its rows. Two env vars, both with defaults:
  `HARVEST_FORWARD_WINDOW_SEC` (`120`) and `CHAT_LISTEN_TTL_DAYS` (`7`).
  Keeping messages needs the bot's privacy mode off in @BotFather
  (`/setprivacy`), or the bot made a group admin.
- Telegram bots receive ✍ only after their webhook is registered again,
  now that it also asks for `message_reaction`. After deploying, press
  **Test** on each Telegram bot in Settings → Chat bots, which registers the
  webhook again. Time needs nothing. No migration, no new env var.
- Harvest adds three env vars, each with a default, so nothing needs setting:
  `HARVEST_ENABLED` (`true`; `false` answers `capture` with a notice),
  `HARVEST_MAX_MESSAGES` (`200`: the root and the newest replies) and
  `HARVEST_RATE_PER_HOUR` (`10` per person). The `harvester` agent appears
  under Settings → AI agents and can be switched off there. No migration.
- Migration `20261120100000_chat_auto_harvest` adds the nullable
  `chat_channel_bindings.auto_harvest_by` and `auto_harvest_at` columns and
  the `chat_harvest_marks` table (#340). It is additive and survives a code
  rollback; after a final rollback, drop the table and the two columns by
  hand. Four env vars, each with a default, so nothing needs setting:
  `HARVEST_AUTO_ENABLED` (`true`; `false` stops every automatic harvest
  whatever a group's switch says, and the settings page says so),
  `HARVEST_AUTO_MIN_MESSAGES` (`8`), `HARVEST_AUTO_QUIET_MINUTES` (`60`) and
  `HARVEST_AUTO_MAX_PER_TICK` (`1` harvest per group per minute; `0` stops
  the sweeper). The sweeper runs in the API, beside the chat answer sweeper,
  only while `CHAT_ENABLED` and `HARVEST_ENABLED` are on.
- Migration `20261117100000_chat_captures_into_agent_memory` adds a nullable
  `knowledge_captures.origin` column. It copies every `chat_captures` row into
  `knowledge_captures` under the same id, with its status, and then **drops
  `chat_captures`**. A row that has no project anywhere (page and term both
  deleted, saved in a DM, workspace without projects) is not copied. **Not
  reversible:** after a rollback to v0.27.x, 💾 Save in a chat fails until
  this release is rolled forward again. Everything else in the previous
  release still runs. `CHAT_CAPTURE_TIMEOUT_SECONDS` is no longer read, and
  can be removed from the `production` environment.
- Migration `20261122100000_connector_change_cursor` adds the nullable
  `connectors.change_cursor` and `connector_runs.change_cursor` (the Google
  Drive change feed's bookmark). It is additive and survives a code rollback.
  The Drive connector needs outbound HTTPS to `oauth2.googleapis.com`,
  `www.googleapis.com` and, for group mirroring, `admin.googleapis.com`. (#338)
- Migration `20261116100000_usage_analytics` adds the `page_views`,
  `search_queries` and `mcp_tool_calls` tables and two nullable
  `workspace_settings` columns (`analytics_enabled`,
  `analytics_retention_days`). It is additive and survives a code
  rollback. New env vars, both with defaults: `ANALYTICS_ENABLED` (`true`;
  `false` records nothing) and `ANALYTICS_READER_SECRET` (empty). When the
  secret is empty, the reader key is derived from `SETTINGS_ENCRYPTION_KEY`,
  which production sets. No retention runs yet (phase 4), so the tables grow
  until then.
- Migration `20261121100000_learning_ledger` adds nullable attribution
  columns: `agent_runs.provider_id`, `model`, `prompt_hash` and
  `learning_ids`; `ai_usage.agent_key` and `agent_run_id`;
  `answer_feedback.provider_id` and `model`. There is no backfill, so rows
  from before it read as unattributed. It is additive, so rolling back to the
  previous image is safe. No new env vars. (#305)
- New env var with a default: `ANALYTICS_READ_TIME_CAP_MS` (`1800000`), the
  most active read time one web view can record. No migration in #79
  phase 2.
- New env var with a default: `ANALYTICS_DEAD_PAGE_DAYS` (`90`), the window
  behind the unread and dead page lists. No migration in #79 phase 3.
- New env vars with defaults (#79 phase 4): `ANALYTICS_RETENTION_DAYS`
  (`180`), a ceiling on how long analytics rows are kept, which a workspace
  may only shorten; and `ANALYTICS_QUERY_TEXT_DAYS` (`90`), after which a
  recorded search keeps its hash and loses its text. No migration. The
  worker's first sweep runs at boot, so the first deploy deletes any
  analytics rows already older than 180 days. Nothing that old exists yet,
  because recording began in phase 1.
- New env vars for community summaries, both with defaults:
  `COMMUNITY_SUMMARIES_ENABLED` (`false`) and `COMMUNITY_MAX_PER_RUN`
  (`30`). Summaries are stored in ArcadeDB as `Community` vertices (created
  on worker boot); no migration.
- Migration `20261115100000_knowledge_conflicts` adds the
  `knowledge_conflicts` table and nothing else; it survives a code rollback.
  New env vars, all with defaults: `CONTRADICTION_MIN_SIMILARITY` (`0.82`),
  `CONTRADICTION_MIN_CONFIDENCE` (`0.7`) and `CONTRADICTION_MAX_PAIRS_PER_RUN`
  (`20`). The arbiter does not run on `EMBEDDINGS_PROVIDER=stub`.
- With OpenSearch (`FULLTEXT_PROVIDER=opensearch`), the index gains
  `validFrom`, `validTo` and `lineage` fields on its first write after the
  deploy; no reindex is needed. `make graph-live-backfill` now stamps the
  BM25 mirror as well as the graph, so run it after #81 phase 3 if it was
  already run for phase 1. Until it runs, an `asOf` search's BM25 leg finds
  no history for older pages (the vector leg is unaffected once the graph is
  stamped).
- Migration `20261114100000_release_tags` adds the `release_tags` table and
  nothing else. It survives a code rollback, because the previous image never
  reads it.
- Run `make graph-live-backfill` once after deploying #81 phase 1. It now also
  stamps valid time on the chunks and relations written before this release;
  without it, the "as of" reads of later phases find no history for those
  pages. It is idempotent and safe beside a running worker, and current views
  do not depend on it. Note the target runs `nest build` first, so on a dev
  machine it restarts a running `make dev`. No migration.
- Migration `20261112100000_collab_drafts` adds the `collab_drafts` table and
  nothing else. It survives a code rollback, because the previous image never
  reads it. New env vars, all with defaults and none required:
  `COLLAB_ENABLED` (`false`), `COLLAB_STORE_DEBOUNCE_MS` (`2000`),
  `COLLAB_STORE_MAX_DEBOUNCE_MS` (`10000`), `COLLAB_MAX_DOC_BYTES` (8 MiB) and
  `COLLAB_REAUTH_INTERVAL_SECONDS` (`300`). With the flag off, no Hocuspocus
  instance or Redis connection is created, and the socket closes with 4503.
- Migration `20261113100000_collab_publish` renames
  `collab_drafts.published_state_vector` to `published_snapshot` (the column
  was never written), adds `collab_drafts.snapshot`, and adds three nullable
  columns to `document_revisions`: `collab_draft_id`, `collab_snapshot` and
  `co_author_ids`. There is no backfill. It survives a rollback to v0.27.0,
  which reads none of these. New env vars, all with defaults:
  `COLLAB_CHECKPOINT_INTERVAL_MINUTES` (`15`), `COLLAB_CHECKPOINT_KEEP` (`20`)
  and `COLLAB_DRAFT_RETENTION_DAYS` (`30`). With the flag on, a draft edited
  since its last checkpoint is copied to MinIO at
  `workspaces/{ws}/documents/{doc}/drafts/{branch}/checkpoint.ydoc` at most
  every interval, and the newest `KEEP` versions are kept. A draft with
  nothing unpublished and untouched for the retention period is dropped and
  reseeds the next time it is opened.
- The hosted deployment turns co-editing on: `.env.production.example` now
  lists `COLLAB_ENABLED=true`, so the deploy refuses to run until the GitHub
  `production` environment carries it
  (`gh variable set COLLAB_ENABLED --env production --body true`). The socket
  is `/api/v1/collab` on the existing `/api` route, so Caddy and the edge
  Worker need no change. To turn it off again, set the variable to `false` and
  redeploy: open editors fall back to single-user, and drafts stay in
  `collab_drafts` until they are reopened or expire.

- Production embeds with bge-m3 (1024-d) served by Ollama.app on the host,
  not the hash stub (#257). The `production` environment carries
  `EMBEDDINGS_PROVIDER=openai-compatible`,
  `EMBEDDINGS_BASE_URL=http://host.docker.internal:11434/v1`,
  `EMBEDDINGS_MODEL=bge-m3` and `EMBEDDINGS_DIM=1024`. These are applied
  already (a rerun of the v0.27.0 deploy on 2026-10-18), and every branch head
  is reindexed. `.env.production.example` now requires the two new keys, so
  a deploy fails early if they are missing from the environment. The host needs
  `bge-m3` pulled and the `dev.hrustalq.ollama-keepalive` LaunchAgent, which
  keeps the model loaded. **Rollback:** set `EMBEDDINGS_PROVIDER=stub` and
  `EMBEDDINGS_DIM=768` and redeploy. The sweeper's drift check then reindexes
  every head back, with no code change. Until a page is reindexed, its chunks
  drop out of the vector leg, though BM25 still finds it.

## [0.27.0] — 2026-10-18

### Added

- A document can now be an OpenAPI or AsyncAPI spec rather than a markdown
  page. Pass `kind: 'openapi' | 'asyncapi'` to `POST /v1/documents` with
  `content.format` `yaml` or `json`. OpenAPI 3.0, 3.1 and Swagger 2.0
  (upgraded on read) are accepted, and so are AsyncAPI 2.x and 3.x. A spec
  that does not validate is refused with a 422 (`code: UNPROCESSABLE`, the
  validator's messages in `details.issues`), at create or at finalize. A
  remote `$ref` is refused, never fetched. Once indexed, a spec is
  searchable by its operations, summaries, parameters and schemas. The graph
  holds one `DESCRIBES` edge per operation (`op:<slug>:<METHOD> <path>`) or
  channel (`channel:<slug>:<address>`). Path parameters are folded, so
  `/users/{id}` and `/users/{userId}` are one operation. A page that names
  the same key in its frontmatter `relations:` links to the same entity. The
  slug is fixed when the spec first indexes, so renaming `info.title` does
  not break those links; only `x-knowledge-key` changes it. This is the
  first phase of the API reference: the reader, try-it, the merge-request
  diff and repo sync come in later releases. (#78)
- Reading API specs over the API and MCP. `GET /v1/api-specs` lists the spec
  documents you can open, with each head's operation count.
  `GET /v1/api-specs/:id` returns one revision parsed (OpenAPI upgraded to
  3.1, internal `$ref`s kept), and `GET /v1/api-specs/:id/operations`
  returns its operations. `GET /v1/api-operations?q=` searches operations
  across every spec, by method and path, summary or operationId. Agents get
  `knowledge_list_api_operations` and `knowledge_get_api_operation`. The
  latter returns an operation's parameters, body and responses as markdown,
  plus the pages that link to it, such as a use case that `IMPLEMENTS` it.
  Both work with read-only keys. `knowledge_create_revision` now writes a
  spec document's whole YAML or JSON body; name it with `syntax`. The
  document detail response gains `kind`. (#78)
- A spec document now reads as an API reference rather than a page. Every
  operation or channel gets its own card, grouped under its tag. A card shows
  the parameters, request body, responses or messages, with schemas as a
  collapsible field tree that marks a recursive type instead of looping. It
  also shows examples, deprecation, and the pages that link the operation,
  each with its fact class. When no page links it yet, the card shows the
  frontmatter that would. An **Operations** card in the page rail lists them
  all. Clicking a row scrolls to that operation, and the row being read stays
  highlighted as you scroll. `?op=<entityKey>` lands on that operation.
  Specs are written in a text editor: "API spec" in the new-page menu, or
  Edit on a spec. The editor loads a `.yaml` / `.json` file, publishes a
  revision, and lists the validator's messages when the spec is refused.
  `GET /v1/api-specs/:id` now reports the spec version as written (`3.0.3`)
  rather than the upgraded one. (#78)
- Code samples and a try-it console on every HTTP operation of a spec. Each
  operation shows its request as cURL, JavaScript `fetch`, Python `requests`
  and Go `net/http`. Where the spec has `x-codeSamples` for a language, the
  author's sample is shown instead and labelled as theirs. Credentials appear
  as environment variables (`$TOKEN`, `process.env.TOKEN`…), never as values.
  "Try it" opens a console with the server, parameters, credentials and body,
  prefilled from the spec's examples, and the sample follows what you type.
  Requests go from your browser by default; when the API refuses CORS, the
  console says so. Credentials stay in the browser tab's `sessionStorage`.
  The same samples are available from
  `GET /v1/api-specs/:id/samples?entityKey=&lang=` and from
  `knowledge_get_api_operation` with `lang`. (#78)
- A try-it proxy for APIs that refuse browser requests, at
  `POST /v1/api-specs/:id/try`. It is off unless the deployment allows it, and
  workspace admins set the mode under Settings → API reference
  (`GET`/`PATCH /v1/workspaces/:id/api-settings`). The page shows both the
  mode asked for and the mode in force. The proxy sends only to a server named
  by the spec revision being read, and only for an operation that revision
  defines. `allowlist` reaches only hosts the workspace's source policies
  allow, `open` any public host they do not block. Private addresses are
  refused, including a name that resolves to one at connect time. Redirects
  are returned, not followed. `Set-Cookie` never comes back, and `Cookie` /
  `Host` are never forwarded. Each request needs the editor role and counts
  against a per-person rate limit. The audit log records method, host and
  path template, never headers or bodies. It is not an MCP tool. (#78)
- Pages can now link to the operations of an API spec. In page settings,
  **Link API operation** searches every spec you can open and adds the
  operation as an `IMPLEMENTS` relation, and the row shows which endpoint
  and spec the key resolves to. An API block can be linked to a spec
  operation with **Link to spec**. A linked block takes its method and path
  from the spec, keeps only your summary, and shows the parameters, body and
  responses live from the spec's head. If the operation leaves the spec, the
  block says so instead of going stale. The page then `IMPLEMENTS` the
  operation, so it appears in the operation's linked pages.
  `GET /v1/api-operations` takes `entityKey` to resolve one key in any
  spelling. In the graph, operations and channels are drawn as squares and
  open their card in the spec. In workflows, a fan-out step whose source
  page links operations (or which runs against a spec) can tag each item
  with one of them. The endpoint draft under that item gets the spec's text
  for the operation and declares `DESCRIBES` on it. (#78)

- Merge requests on an API spec now say what the change does to the API.
  An **API changes** tab lists every changed operation, grouped by endpoint,
  breaking changes first. Breaking means a client of the old spec can fail
  against the new one: an operation or channel removed, a required parameter
  or request field added, a parameter's type changed, an allowed value or a
  response status or field removed, or authentication now required. Each
  operation lists the pages that link it, so the docs a breaking change makes
  wrong are one click away. Operations are matched by method and path, so
  reordering parameters or renaming a path parameter is no change. The same
  classified diff is in the revision compare, in `GET /v1/documents/:id/compare`
  (as `api`), at `GET /v1/api-specs/:id/diff?from=&to=`, and for agents as
  `knowledge_diff_api_spec`. Workspace admins choose what a breaking change
  does under Settings → API reference: `warn` (the default) names it in the
  merge widget, `block` refuses the merge with a 409 (`reason: breaking-api`,
  `breakingCount`) until an admin acknowledges it, and `off` does neither. An
  acknowledgement covers the branch as it was: a later push needs a new one.
  `GET /v1/merge-requests/:id/api-changes` returns the diff, the linked pages
  and whether a merge would be refused. (#78)
- Markdown / Git and Codebase connectors can sync API spec files. List them
  under **API specs**, comma-separated globs matched from the repository root
  (`openapi.yaml, specs/**/*.json`); a file under them that declares
  `openapi`, `swagger` or `asyncapi` becomes a spec document, and one that
  does not (a schema fragment) is skipped. A spec split across files is
  bundled into one document: relative `$ref`s to files in the same snapshot
  are inlined, and a remote `$ref` is reported on the run and never fetched.
  The first sync creates the spec page; after that, **a changed spec always
  arrives as a merge request**, in every sync mode, so the API changes tab and
  the breaking-change gate see it before readers do. A newer change to the
  same file replaces the open merge request. The connection test lists the
  spec files it finds, and the setup dialog offers to add them. Specs are
  never pushed back to the repository, and the AI clean-up and merge assists
  are not offered on them. Connectors that name no specs sync exactly what
  they did. (#78)
- The drift check now compares a synced OpenAPI spec with the routes its
  repository declares. It reads NestJS controllers (`@ApiExcludeEndpoint`
  routes are left out), Express, Fastify, Hono and Koa routers, FastAPI
  decorators, and Go `net/http`, chi, gin, echo and gorilla routes. Tests,
  fixtures, examples and vendored code are not read. A route whose path is
  not a literal is counted, not guessed. A path matches whatever
  its parameters are named (`:id`, `{id}`, `{userId}`), and one uniform
  prefix such as `/v1` is allowed between the two sides. The check reports
  three things: an operation the spec documents that no route serves (missing
  in code), a route no spec documents (missing in spec), and a path whose
  methods differ. A pull request that edits a spec or a file declaring a route
  gets a finding on the spec page for each disagreement it introduces.
  Disagreements that predate the change are not reported. The one drift
  comment gains an **API specs** section with the spec's own diff (breaking /
  non-breaking) when the pull request edits it. A pull request that touches
  neither leaves the spec out. A repository with no supported framework is
  reported as not compared, never as every operation missing. On a spec page,
  editors can press **Check against the code** in the connector card to
  compare the default branch as it stands
  (`POST /v1/api-specs/:id/drift-check`, which queues a sentinel run). Neither
  path needs a model, and spec pages are never given an AI-written correction:
  the fix belongs in the repository's file. (#78)
- A styleguide: the rules your team agreed on for writing docs, in plain
  words, each with a severity (error, warning or suggestion). Admins write it
  under **Settings → AI → Styleguide**, for the whole workspace or for one
  project. A project's own styleguide replaces the workspace one there rather
  than adding to it, so a project can relax a rule. Every member can read the
  rules (`GET /v1/ai/styleguides`); admins write them with
  `PUT /v1/ai/styleguides` and delete them with
  `DELETE /v1/ai/styleguides/:id`. `POST /v1/assistant/lint` checks text
  against the styleguide of its project with the new `linter` agent. The
  panel's **Try it** box uses the same check. Each violation names the rule
  it breaks and quotes the passage. A violation that cites no rule of the
  styleguide, or quotes text that is not there, is dropped and counted in
  `dropped` rather than shown. The severity always comes from the rule. With
  no styleguide, the check makes no model call. Styleguides never appear
  among skills and never join a chat turn. (#74)
- Merge requests are checked against the styleguide. When a page's lint
  policy is `warn`, every push to an open, ready merge request is linted
  within about a minute, as its author. Only the lines the merge request adds
  are checked, so a violation already on the target branch is not reported.
  Each violation becomes a resolvable AI thread on the merge request,
  anchored to the quoted passage, naming the rule it breaks. A later push
  resolves the threads whose violation is gone and keeps the ones that still
  stand; a thread somebody resolved is never reopened, and threads people
  wrote are never touched. The merge widget and the AI pane show the check
  of the current head: waiting, running, passed, the number of violations,
  or why it did not run (no styleguide, a newer push, a page not open to
  every member, an author who cannot act, a spent AI budget, a failed run).
  **Check again** lints the head again. A `warn` check never holds a merge.
  The policy is set per workspace,
  and per project, under **Settings → AI → Styleguide** (`GET`/`PUT
  /v1/lint-policy`), where the panel shows both the setting and what
  applies. `GET /v1/merge-requests/:id/checks` lists a merge request's
  checks, `POST /v1/merge-requests/:id/checks/lint` re-runs one, and review
  threads gain `checkId` and `ruleId`. A page restricted to some members is
  not linted, because agent runs and their findings are listed to every
  member. (#74)
- A `block` lint policy holds a merge request until its style is fixed.
  Under it, `POST /v1/merge-requests/:id/merge` answers 409 with
  `details.reason: 'lint'` while the check of the source head is still to
  come, or while it has error-severity violations nobody has resolved
  (`details.checkStatus`, `details.blockingCount`, `details.checkId`).
  Resolving those threads lets the merge through; warnings and suggestions
  never hold it. A workspace admin can instead override the check of the
  current head with a required reason (**Override** in the merge widget,
  `POST /v1/merge-requests/:id/checks/:checkId/override`); the override is
  written to the audit log and shown in the merge request's activity, and
  it covers that revision only, so the next push is checked again. A check
  that could not run — a provider failure or a spent budget — does not hold
  a merge, and neither does a disabled `linter` agent. As with approvals,
  the gate is not enforced for the `AUTH_MODE=none` dev principal or an MCP
  client with no principal. `GET /v1/merge-requests/:id/checks` gains
  `gate` (what holds the merge now, for the caller) and each check its
  `override`. (#74)
- A new background agent, the **quality auditor**, scores every page from 0
  to 100. It measures six things: clarity and completeness (judged by the
  model), style against the page's styleguide, broken internal links (a
  `/documents/<id>` that no longer exists, or a title reference that matches
  no single page, by the same rule the reader renders with), whether the page
  has an owner, and near-duplicates (pages whose content is almost the same).
  A dimension it cannot measure, such as style with no styleguide or clarity
  with no model, is left out of the score, not counted as zero. Run it from
  the agents panel or on a schedule; it is off until then. Its findings are
  the pairs of likely duplicates and the pages below the quality threshold or
  with broken links. Each audit is kept, so later releases can show the
  history. A page is scored again only when it changed, the styleguide
  changed, or the score is older than the audit interval (7 days). Even then,
  an unchanged page keeps its earlier judgement and makes no model call, so
  re-running over an unchanged workspace costs nothing. Model calls appear in
  AI usage as `audit`. (#74)
- Quality scores are now visible. Knowledge health has a **Quality** tab:
  the average for the workspace or the active project, how many pages are
  scored, the average over time (one point per audit day, counting each
  page's newest score as of that day), the mean of each of the six
  dimensions, how the pages spread across score bands, the lowest-scoring
  pages and the styleguide rules broken most often. A page with a score gets
  a **Quality** widget in its side rail with the score, the six dimensions,
  what cost it points (the quoted passage, the rule, the broken link) and its
  near-duplicates; a project page gets the same summary in small. Scores
  below the auditor's threshold are marked. Every figure counts only pages
  you can open, and a near-duplicate you cannot open is not named. Over the
  API: `GET /v1/quality/summary`, `GET /v1/quality/documents` and
  `GET /v1/documents/:id/quality`. AI settings gains the audit interval
  (`qualityAuditDays`, how long an unchanged page keeps its score). (#74)
- Two MCP tools for agents: `knowledge_lint_draft` checks markdown against
  the styleguide of its project before the agent writes it (the same result
  as `POST /v1/assistant/lint`), and `knowledge_get_page_quality` returns a
  page's newest score, issues and history. Both are read-only and offered to
  read-only keys. (#74)
- The glossarist's proposals can now go straight into the glossary. Each
  proposed term in the agents panel has **Add to glossary**, which opens the
  term, aliases and definition the agent drafted so you can correct them,
  then adds the entry to the glossary of the project the term was found in,
  marked as suggested by AI. It makes no model call, and a term can be added
  from a finding only once; afterwards the finding links to the entry. Over
  the API: `POST /v1/ai/agents/runs/:id/findings/:index/add-term` (editor).
  The glossarist also no longer rereads the same 15 newest pages on every
  run: it skips any page it has already read at its current version, so
  repeated runs work through the whole workspace, most recently active pages
  first. A page you name on the run is always read. (#74)

- Settings → Profile now lists where you are signed in: each live session
  with how it was opened, its IP address, the browser and when it was last
  used. Sign any other session out from there and its token stops working on
  its next request. Over the API: `GET /v1/me/sessions` and
  `DELETE /v1/me/sessions/:sessionId`. A platform admin can list and sign out
  anyone's sessions without disabling the account:
  `GET /v1/users/:id/sessions` and `POST /v1/users/:id/revoke-sessions`.
  `GET /v1/me` now says how the current session was opened (`authMethod`),
  and each membership says who manages it (`source`, `manual` for every
  membership today). (#75)
- Settings → Security (workspace admins) shows the workspace's audit log for
  the first time: graph queries, page-access changes and admin bypasses,
  access requests, and the other recorded actions, newest first, filterable
  by action. Sign-ins, failed sign-ins, sign-outs and revoked sessions are
  now recorded too, with the client's IP. They belong to no workspace, so a
  platform admin sees them by switching the view to the whole platform, or at
  `GET /v1/admin/audit-logs`. `GET /v1/audit-logs` gains `action` and
  `cursor` filters and returns `nextCursor`; each entry now carries `ip` and
  `target`, and `workspaceId` can be null. This is the first phase of single
  sign-on and SCIM. (#75)
- Single sign-on with OpenID Connect. A workspace admin adds an identity
  provider under Settings → Security → Providers, from a preset for
  Keycloak, Microsoft Entra ID, Google Workspace, Yandex ID, or any OpenID
  Connect provider. The client secret is write-only: the API returns
  `hasSecret` and never the secret. The login page becomes email-first: the
  address decides whether the next step is a password or the organization's
  provider, and the workspace's providers appear as "Continue with …"
  buttons. Sign-in uses the authorization code flow with PKCE, a nonce and a
  single-use login transaction. A forged, replayed or expired attempt sends
  the browser back to `/login` with a reason and records a failed sign-in.
  The session token never appears in a URL: the browser trades a 60-second
  single-use code for it at `POST /v1/auth/sso/exchange`. A provider may
  create accounts on first sign-in (JIT) with a default role. It links to or
  creates an account only for an address the provider has verified, on a
  domain in the provider's allowed domains, so an unverified email claim can
  never take over an existing account. `GET /v1/me` reports
  `authMethod: 'oidc'` for these sessions, and SSO sign-ins appear in that
  workspace's audit log. A platform admin can make a provider platform-wide,
  so it is offered on every workspace's login page. Deleting a provider
  signs out the sessions it opened. (#75)
- Workspace roles from identity provider groups. Under Settings → Security
  → Group mapping, an admin maps a group from the provider's groups claim to
  a workspace role, and optionally to trusted operator. A workspace may map
  its own providers or any platform-wide one. Each SSO sign-in applies the
  mappings: the highest mapped role wins, and with no match the provider's
  role for new members applies in its own workspace. A provider's group sync
  is either **additive** (sign-in only raises a role) or **authoritative**
  (each sign-in sets the role from the groups, and removes the membership
  when no group maps). Mappings take effect at each person's next sign-in.
  Roles set by hand are never changed. Sign-in will not demote or remove a
  workspace's last admin: it skips the change and records it in the audit
  log. If Entra ID sends too many groups to list, sign-in takes nothing
  away. On Access → Members, a member managed by single sign-on shows where
  the role comes from. Editing that member's role answers 409
  `managedByIdp` until an admin chooses **Manage manually**
  (`PATCH …/members/:userId` with `convertToManual: true`). From then on,
  sign-ins leave that member alone. (#75)
- Enforced single sign-on. Under Settings → Security → Policy a workspace
  admin can require that every session reaching the workspace was opened
  through one of its identity providers (or a platform-wide one). The rule
  is checked on every request, for the web app, the API, MCP clients and
  live updates alike. A session that fails it gets 403 with
  `details.reason: 'ssoRequired'` and the providers to sign in through, and
  the web app sends the person to `/login` to sign in again that way. Keys
  keep working under enforced SSO unless the admin turns them off
  (`apiKeysBlocked`). A session age cap (`reauthRequired`) works with or
  without SSO. Platform admins pass the policy as break-glass, and each
  crossing is recorded in the audit log as `auth.sso_bypassed`. Saving a
  policy that would lock out the admin saving it (enforcing SSO from a
  password session, say) answers 409 `policyLocksYouOut`
  (`GET`/`PUT /v1/workspaces/:id/auth-policy`). Under Settings → Security
  → Domains an admin claims an email domain and proves it with a DNS TXT
  record at `_knowledge-challenge.<domain>`. The record is checked on demand
  and every 15 minutes for a week, and a platform admin may mark a domain
  verified by hand. Once a domain is verified, it can be enforced: password
  sign-in, signup and password reset are refused for its addresses (403
  `ssoRequiredForDomain`), and the login page sends them to the domain's
  provider. Addresses in `AUTH_BREAK_GLASS_EMAILS` still get in, and a
  workspace may let platform admins keep their password. A domain belongs
  to one workspace; a pending claim stops holding it after a week. (#75)
- SCIM 2.0 provisioning. An identity provider such as Microsoft Entra ID,
  Okta or Keycloak (with a SCIM plugin) can create, update, deactivate and
  delete a workspace's people and groups at `<API_PUBLIC_URL>/v1/scim/v2`.
  An admin creates a bearer token under Settings → Security →
  Provisioning; the token is shown once and only its hash is stored. A token
  provisions its own workspace only and opens no other route. Users and
  Groups support create, read, `PUT`, `PATCH` and delete. Lookups support
  `userName`, `externalId` and work-email `eq` filters for users, and
  `displayName` and `externalId` for groups, with paging. Entra's `"False"`
  strings and capitalised ops are accepted, as is Okta's member removal by
  filter. Errors are `application/scim+json` in the RFC 7644 shape. A new
  user gets an SSO-only account; an existing account with the same address
  is linked instead. A provisioned person gets the workspace's SCIM default
  role (`viewer` unless changed, or `none`). On the Group mapping tab, an
  admin can map a SCIM group to a role, and that applies to the group's
  members at once. Deactivating or deleting someone removes the membership
  provisioning manages and signs them out everywhere. Only when the
  address's domain is one this workspace has verified does it also disable
  the account and update the account's name and email; otherwise one
  workspace's directory could lock someone out of another. Memberships set
  by hand are never changed. Every provisioning change is in the audit log.
  (`GET`/`PUT /v1/workspaces/:id/scim`, `POST`/`DELETE
  /v1/workspaces/:id/scim-tokens`.) (#75)
- SAML 2.0 sign-in. Under Settings → Security → Providers, an admin picks
  **SAML 2.0** and enters the IdP's entity ID, single sign-on URL and signing
  certificate (paste two during a key rollover). Our service-provider key
  pair is generated when the provider is created; only its certificate
  leaves the API, in the SP metadata at
  `<API_PUBLIC_URL>/v1/auth/saml/:providerId/metadata`, which is also our
  entity ID. The ACS URL is `…/acs`. Both are shown for copying, and an IdP
  can import the metadata by URL. AuthnRequests are signed (RSA-SHA256). A
  response is accepted only if the Response or the Assertion is signed by
  the pinned certificate, the audience is our entity ID, the issuer is the
  configured one, and it is no older than `AUTH_SSO_STATE_TTL_SEC` (60 s
  clock skew). It must also answer the AuthnRequest that sign-in sent.
  Unsigned, wrongly signed, signature-wrapped, foreign or replayed responses
  send the browser to `/login` with a reason and are audited. Sign-ins
  started from the IdP's app portal are refused unless the provider allows
  them, and each assertion is accepted once. The **Attribute map** names
  the email, name and groups attributes. Left empty, the usual Keycloak,
  Okta, Entra and ADFS names are tried, then an email-format NameID; groups
  are read only from a named attribute. A transient NameID is refused. JIT,
  allowed domains, group mapping and enforced SSO work as for OpenID
  Connect. Sessions report `authMethod: 'saml'`. (#75)
- Sign in with an LDAP or Active Directory account. Where the instance
  allows it, a workspace admin can add a provider of kind **LDAP / Active
  Directory** under Settings → Security → Providers, with the directory URL,
  the base DN, an optional service account (its password is write-only, like
  a client secret) and an optional user filter. Its button on `/login` opens
  a username and password form instead of redirecting; the API also takes
  `POST /v1/auth/ldap/:providerId/login` with `{ username, password }`. The
  API binds as the service account, finds exactly one entry whose `uid`,
  `mail`, `sAMAccountName` or `userPrincipalName` is what was typed (the
  value is escaped, so filter syntax cannot widen the search), then binds as
  that entry with the typed password. A wrong username, a wrong password, an
  empty password, two matching entries and a disabled account all get the
  same 401, `Invalid username or password`, and the audit row records which
  it was. An unreachable directory is a 503. The account is identified by
  `entryUUID` or AD's `objectGUID`, never the DN, so renaming or moving
  someone keeps their account. Email, name and groups come from `mail`,
  `displayName` (or `cn`) and `memberOf` unless the attribute map names
  others; group mappings match the full group DN. JIT, allowed domains,
  group mapping and enforced SSO work as for the other kinds. Sessions
  report `authMethod: 'ldap'`. Sign-in attempts are rate-limited per IP and
  per username. (#75)
- OpenID Connect back-channel logout. When a person signs out at the
  identity provider, or an admin ends their session there, the provider can
  now tell us: register
  `<API_PUBLIC_URL>/v1/auth/oidc/<provider id>/backchannel-logout` (shown in
  the Providers tab) as the client's back-channel logout URL. The logout
  token must be signed by a key in the provider's JWKS, be issued by it for
  our client, be under 10 minutes old, carry the logout event and no
  `nonce`, and each token is accepted once. A token with a `sid` ends the
  sessions that IdP session opened; one with only a `sub` ends every session
  that person opened through that provider. Each logout is recorded as
  `auth.session_revoked`, and so is each refused token. The Yandex preset
  has no back-channel logout. (#75)
- The in-app manual (**Settings → Docs**) has a **Single sign-on & SCIM**
  article: what the operator must turn on, and how to set up Keycloak,
  Microsoft Entra ID, Google Workspace, Yandex ID, SAML, LDAP and SCIM
  provisioning, then require SSO without locking yourself out. (#75)

### Changed

- API blocks (the endpoint widget in the editor) and the operations of a
  spec now look like Swagger UI. Each endpoint is a card tinted by its
  method — GET blue, POST green, PUT amber, PATCH violet, DELETE red — with
  the method as a solid badge, so a page of endpoints reads at a glance in
  light and dark themes. Text inside the cards is larger and higher-contrast,
  and required parameters are marked as Swagger marks them.
  - An API block's sections (parameters, body, responses, headers) are rows
    with a count that open and close with a short animation. Find-in-page
    still reaches text inside a closed section and opens it. When reading, a
    section's table is drawn as name → type · location · required rows, with
    section names and column meanings in the reader's language; the values
    are never translated, and stored markdown is unchanged.
  - On a spec, each operation is one line (method, path, summary, a lock when
    it needs credentials) that opens in place. Specs with more than three
    operations start closed; **Expand all** opens every card. Parameters and
    responses are Name | Description and Code | Description tables, and every
    body has **Example** and **Schema** tabs. An example the spec does not
    give is built from the schema and labelled as such. The schema is a
    field tree: a closed field says what it holds ("3 fields", "array of 2
    fields", "one of 2 variants"), levels open with a short animation, and
    **Expand all** opens the whole schema. A type that refers to itself
    opens one more level per click instead of stopping, up to six levels.
    Examples and responses carry an always-visible **Copy JSON** button,
    ready to paste into Postman or `curl --data`.
  - "Try it" is laid out like Postman: one request bar with the method, the
    URL as it will be sent (filled path parameters highlighted, empty ones
    flagged) and Send; then **Params**, **Headers**, **Body** and **Auth**
    tabs with key/value tables; then the response with its status, time and
    size, and **Body** / **Headers** tabs. Code samples and JSON responses are
    syntax-highlighted. Pressing Send with a required field empty jumps to
    that field instead of doing nothing. (#78)

- Password sign-in is now rate limited to 30 attempts a minute per IP
  address and 10 a minute per email address. Past that it answers 429 with
  `Retry-After`. While Redis is down, password sign-in is refused rather
  than left unlimited. Settings → Security now opens on a Providers tab, with
  the audit log on its own tab. (#75)

### Fixed

- The web server no longer exits when a page's background request is
  refused during server rendering. A request the page did not wait for,
  answered with a 4xx, used to be an unhandled rejection, which stopped the
  process and every render in flight. It is now logged; any other unhandled
  rejection still stops the process. Enforced SSO made this common: every
  page a password session opened in an enforcing workspace hit it. (#75)
- Live updates no longer ignore a subscription sent the moment the socket
  opens. A client that subscribed from `onopen` got no reply and no error,
  because the server started listening only after it had checked the token.
  Messages that arrive during that check are now answered once it finishes,
  in the order they came. (#75)

### Operations

- Migration `20261103100000_api_reference_kind` adds `documents.kind`
  (default `'page'`), `documents.spec_slug` and the `api_operations` table.
  It is additive, so rolling back to the previous image is safe.
- New env vars, both with defaults: `API_SPEC_MAX_BYTES` (5000000) and
  `API_SPEC_MAX_OPERATIONS` (2000). A spec above either limit is refused.
- Migration `20261104100000_workspace_settings` adds the sparse
  `workspace_settings` table (one row per workspace, `null` inherits). It is a
  new table, so rolling back to the previous image is safe: that image never
  reads it.
- New env vars, all with defaults: `API_TRY_PROXY_MODE` (`off`; a ceiling the
  workspace can only narrow: `off` | `allowlist` | `open`),
  `API_TRY_ALLOW_PRIVATE_URLS` (`false`), `API_TRY_TIMEOUT_MS` (15000),
  `API_TRY_MAX_RESPONSE_BYTES` (1000000) and `API_TRY_RATE_PER_MINUTE` (30).
  With the defaults the proxy refuses every request, so nothing changes until
  an operator raises the ceiling. The rate limit uses Redis and fails closed.
- Migration `20261105100000_api_breaking_changes` adds the nullable
  `workspace_settings.api_breaking_change_policy` and
  `merge_requests.breaking_ack_by` / `breaking_ack_at` /
  `breaking_ack_revision_id`. No backfill: an empty policy is `warn`, which
  never refuses a merge. The previous image never reads them, so a rollback is
  safe.
- Migration `20261106100000_styleguide` adds `ai_skills.kind` (NOT NULL,
  default `'skill'`, so no backfill), `ai_skills.project_id`,
  `ai_skills.rules` and a partial unique index allowing one styleguide per
  workspace or project. The previous image does not know about `kind`, so
  after a rollback it would list a styleguide as an empty skill. Delete
  styleguides before rolling back:
  `DELETE FROM ai_skills WHERE kind = 'styleguide'`.
- New env vars, both with defaults: `STYLEGUIDE_MAX_RULES` (50) and
  `LINT_MAX_FINDINGS` (15).
- Migration `20261107100000_merge_request_checks` adds the
  `merge_request_checks` table, `merge_request_threads.check_id` /
  `rule_id`, `workspace_settings.lint_policy` and `projects.lint_policy`. All
  additive and nullable, and the previous image reads none of them, so a
  rollback is safe.
- New env vars, both with defaults: `STYLE_LINT_POLICY` (`off`) is the
  ceiling, and the policy of every workspace that sets none, for merge
  request lint (`off` | `warn` | `block`). With the default nothing is linted anywhere
  and the trigger does not even query. `LINT_MAX_PENDING_PER_WORKSPACE` (20)
  bounds the checks one workspace may have waiting. Each check is one model
  call per push, billed to the merge request's author. Raising the ceiling
  to `block` makes `block` the policy of every workspace and project that
  sets none, so merges there wait for their style check.
- Migration `20261108100000_document_quality_scores` adds the
  `document_quality_scores` table and the nullable
  `ai_settings.quality_audit_days`. Both are additive and the previous image
  reads neither, so a rollback is safe.
- New env vars, all with defaults: `QUALITY_AUDIT_MAX_PAGES` (200, pages one
  auditor run scores, one model call each at most), `QUALITY_AUDIT_DAYS` (7),
  `QUALITY_DUPLICATE_THRESHOLD` (0.92, the mean-embedding similarity two pages
  must reach to be called near-duplicates) and `QUALITY_FINDING_THRESHOLD`
  (50). Nothing runs until someone runs or schedules the `auditor`. On
  `EMBEDDINGS_PROVIDER=stub` the near-duplicate check is skipped and the run
  says so, because the stub's similarity measures shared words rather than
  shared meaning.

- Migration `20261109100000_enterprise_auth` prepares single sign-on and
  SCIM (#75). It adds session metadata columns to `sessions` (`auth_method`
  defaults to `'password'`), `workspace_members.source` (defaults to
  `'manual'`), `audit_logs.ip` and `audit_logs.target`, four nullable sign-in
  policy columns on `workspace_settings`, and the tables `identity_providers`,
  `user_identities`, `sso_domains`, `idp_group_mappings`, `scim_tokens`,
  `scim_users`, `scim_groups`, `scim_group_members` and `sso_auth_requests`,
  which stay empty until later phases. `audit_logs.workspace_id` becomes
  nullable. Every change is additive, nothing is backfilled, and the previous
  image only reads audit rows filtered by workspace, so rolling back is safe.
- Single sign-on is off unless `AUTH_SSO_ENABLED=true`. Turning it on needs
  `AUTH_MODE=api-key`, and `SETTINGS_ENCRYPTION_KEY` to store a provider's
  client secret. Register `<API_PUBLIC_URL>/v1/auth/oidc/<provider id>/callback`
  as the redirect URI at the provider; the Providers tab shows the exact
  value. New variables, all defaulted so an existing deployment behaves as
  before: `AUTH_SSO_ENABLED` (`false`), `AUTH_SSO_ALLOW_PRIVATE_URLS`
  (`false`; set it for an on-premises Keycloak on a private address),
  `AUTH_SSO_STATE_TTL_SEC` (`600`), `AUTH_PASSWORD_LOGIN_ENABLED` (`true`;
  `false` makes login, signup and forgot-password refuse every address
  except those in `AUTH_BREAK_GLASS_EMAILS`) and `AUTH_BREAK_GLASS_EMAILS`
  (empty). Migration `20261110100000_sso_request_idp_session` adds one
  nullable column, `sso_auth_requests.idp_session_id`, which the previous
  image never reads, so rolling back is safe. `make infra-up-keycloak`
  starts a local Keycloak with a test realm for trying SSO out. (#75)
- Enforced SSO adds no migration and no environment variable; the policy
  columns and `sso_domains` came with `20261109100000_enterprise_auth`. With
  `AUTH_SSO_ENABLED` off, no SSO policy or domain is enforced, whatever a
  workspace saved, and the Policy tab shows the setting as not applied. When
  SSO is on, the API checks pending domains every 15 minutes and so needs
  outbound DNS. The same pass deletes expired login transactions and
  expired sessions. (#75)
- SCIM provisioning is off unless `AUTH_SCIM_ENABLED=true`, which needs
  `AUTH_MODE=api-key` and is independent of `AUTH_SSO_ENABLED`. While off,
  `/v1/scim/v2` and the Provisioning settings answer 404. New variables:
  `AUTH_SCIM_ENABLED` (`false`) and `AUTH_SCIM_MAX_PAGE` (`200`, the largest
  list page a client may ask for). Bodies sent as `application/scim+json`
  are now parsed as JSON. Migration `20261111100000_scim_provisioning` adds
  `workspace_settings.scim_default_role` and `scim_users.user_name` with a
  unique index per workspace. Both are nullable, nothing wrote to
  `scim_users` before, and the previous image reads neither, so rolling back
  is safe. (#75)
- SAML sign-in adds no migration and no environment variable. It uses the
  columns `20261109100000_enterprise_auth` added, and it is on with the
  rest of SSO (`AUTH_SSO_ENABLED`). Creating a SAML provider needs
  `SETTINGS_ENCRYPTION_KEY`, which encrypts the generated SP private key;
  rotating that key leaves existing SAML providers unable to sign in until
  they are recreated, and their **Test** says so. The SSO URL must be
  `https` unless `AUTH_SSO_ALLOW_PRIVATE_URLS` is set. The API never fetches
  it, so SAML needs no outbound network. Rolling back to an image without
  SAML leaves SAML providers in place but unusable. (#75)
- LDAP sign-in is off unless both `AUTH_SSO_ENABLED=true` and
  `AUTH_LDAP_ENABLED=true`. Turning `AUTH_LDAP_ENABLED` off again takes LDAP
  providers off the login page and refuses their sign-ins at once, and
  workspaces that enforce SSO stop counting them. A directory must be reached
  over `ldaps://`, or `ldap://` with StartTLS; plain `ldap://` is refused,
  when the provider is saved and at every sign-in, unless
  `AUTH_LDAP_ALLOW_INSECURE=true`, which sends passwords in clear text and
  is meant for a lab. A directory on a private address, which is the usual
  case, needs `AUTH_SSO_ALLOW_PRIVATE_URLS=true`. The directory's TLS
  certificate is checked against the system CAs; for an internal CA, point
  `NODE_EXTRA_CA_CERTS` at it in the API container. Storing a service
  account password needs `SETTINGS_ENCRYPTION_KEY`. New variables:
  `AUTH_LDAP_ENABLED` (`false`) and `AUTH_LDAP_ALLOW_INSECURE` (`false`).
  New dependency: `ldapts`. No migration. (#75)
- Back-channel logout needs the API to reach the provider's JWKS URL, as
  sign-in already does. It adds no migration and no variable. Rolling back
  to an image without it makes the IdP's logout calls fail (404), and those
  sessions then run to their normal expiry. (#75)

## [0.26.0] — 2026-10-16

### Added

- The captures inbox can be narrowed to one API key, and an editor can turn
  down everything that key proposed and is still pending in one step: its
  staged captures are rejected and the open merge requests they opened are
  closed. Each capture still gets its own entry in the activity log, merged
  captures are left alone, and the confirmation shows the counts before
  anything changes. Every row now shows the key that wrote it (name and
  prefix), and Connect AI links each key to its captures, including from the
  toast after revoking one. Over the API: `GET /v1/captures?apiKeyId=` (another
  person's key needs an editor) and `POST /v1/captures/bulk-reject`
  `{ workspaceId, apiKeyId, reason?, dryRun? }`, which a capture key cannot
  call. (#235)
- `make backtest ARGS="--captures --workspace <id>"` measures the capture
  dedupe and amend thresholds on a workspace's own pages: each case class's
  score percentiles and, for every threshold from 0.50 to 0.98, how often it
  would scatter a subject, amend the wrong page, miss a restatement or drop
  new knowledge. `--reembed` measures whatever embedding model the env
  names against the same pages without reindexing them, such as the stub, or
  a model you are thinking of switching to. Read-only. On bge-m3 the 0.92 / 0.80 defaults came out within
  noise of the best values, so they are unchanged. On the hash stub, which
  production runs, no amend threshold works; a dedupe override of 0.78 is
  suggested there. (#234)

### Fixed

- `knowledge_find_similar` could tell an agent a capture would amend a page
  (or was a duplicate) and the capture then did something else, because the
  probe scored the bare body while the capture scored its title and body. Pass
  the `title` and `kind` you will capture with and the probe now scores the
  same text and returns `decision` (`duplicate`, `amend` or `new-page`) as the
  capture will decide it. A call with `text` alone behaves as before. The
  capture playbook and the capture kit's hook reminder say so; the kit is now
  v2, so re-fetch it to pick up the new reminder. (#233)

## [0.25.0] — 2026-10-16

### Added

- Every pull of a codebase connector now records which files import which,
  and which names they take, for the commit it read. It covers relative
  imports, `tsconfig` path aliases (`@/…`), workspace packages
  (`@knowledge/contracts/core`), `.vue` / `.svelte` script blocks, lazy
  `import()`s, and imports that reach a file through a barrel `index.ts`.
  Python resolves relative imports only; other languages resolve none yet.
  Nothing reads the index yet. It is the base for component pages and
  "Used by" in the next phases. (#236)
- A page can declare the code it documents with a `component:` frontmatter
  block (`repository`, `paths`, `symbols`), and a new built-in **Component**
  template writes one. After each codebase pull, a page documenting a file
  that imports a declared component gains a `DEPENDS_ON component:<name>`
  edge, derived from code and never editable. So `knowledge_impact_analysis`
  on the component lists the pages documenting its users. A page "documents"
  a file when its own `component.paths` cover it, or else the wiki module
  page for the file's directory does. When a declaration matches no
  connector (none in the workspace, an unknown or ambiguous `repository`, or
  no paths), the page shows a warning and gets no edges. (#236)
- A component page has a **Used by** panel in its right rail. It lists every
  file that imports the declared code at the connector's indexed head, what
  each one imports, and the pages documenting each file. With `symbols`
  declared, a file that imports the module but none of those names is left
  out. Every path is shown. A documenting page the reader cannot open shows
  as a count, never a title. The same answer is available by page or by path
  through `GET /v1/documents/:id/component/usages`, `GET /v1/code-usages`
  and the new read-only MCP tool `knowledge_code_usages`, so an agent can ask
  "what uses this file, and which docs move?" before editing it. (#236)
- The pull request drift check now follows component declarations. A page
  whose `component.paths` cover a changed file is checked first. Next come
  the pages documenting the files that use the changed component, under the
  same per-check page limit. Importers the pull request itself adds or
  removes are counted, because the changed files are read again at the
  head of the pull request. The check's comment gains an **Affected usages**
  section: the usage files grouped by the page that documents them, with
  pages past the limit marked "not checked", restricted pages counted and
  undocumented usage files listed. A pull request that touches a component
  now gets this comment even when no page drifted. (#236)
- When a pull request removes or moves a file a component page declares,
  the check reports it without a model. In `propose` mode it opens a merge
  request that rewrites the page's `component.paths`, together with the
  corrected text when the page also drifted. Propose on that finding in the
  runs panel does the same, and it never calls the drafter. If nothing in
  the declaration would be left, the finding says the component is gone and
  proposes nothing. (#236)
- **Document this component**: in a component page's Used by panel, an
  editor can press **Document** on a usage file that no page documents.
  The archaeologist reads the file from the codebase connector, fills the
  Component template's sections from the code, and the page opens as a
  merge request by the person who pressed it. The page stays hidden from
  lists and search until the merge request merges. Its `component:` block
  names exactly the files that were read. The panel shows the draft's
  progress and then links to the merge request. The same action is
  available as `POST /v1/components/drafts` (one to ten files, an optional
  name, symbols and placement) and as the MCP write tool
  `knowledge_document_component`, which read-only keys are not offered.
  A request is refused when a page you can open already declares one of
  the files, or when a draft of the same files is still running or
  waiting in an open merge request. It is also refused when the
  archaeologist has no model. Model spend shows as **Component draft** on
  the usage page. (#236)
- The knowledge-health dashboard has a **Missing code** filter: component
  pages that declare a path no file matches at the connector's indexed
  head, such as a file that was deleted or moved, a directory that was
  emptied, or a glob that matches nothing. Each row shows how many paths
  are missing and names them on hover, and the page itself says which
  declared paths are gone. Fixing `component.paths` clears the page right
  away. A file the index skips for size or for being binary still counts
  as present. The feature is documented in
  [docs/features/51](docs/features/51-component-pages.md). (#236)

### Changed

- The repo wiki's Architecture page now counts `export … from` re-exports as
  dependencies between modules. If that adds an arrow, the page is
  regenerated once on the next pull. (#236)

### Operations

- Migration `20261030100000_code_imports` adds the `code_imports` table. The
  change is additive, so rolling back to the previous image is safe. The
  table starts empty and fills on each codebase connector's next pull. A
  failure to write it shows as a run warning and never fails the pull.
  (#236)
- Migration `20261031100000_component_declarations` adds the
  `component_declarations` table. It is additive, so rolling back is safe.
  It fills as pages with a `component:` block are next indexed. Existing
  pages need an edit or a reindex to be picked up. (#236)
- Migration `20261101100000_agent_run_details` adds the nullable
  `agent_runs.details` column, where a drift check keeps its affected
  usages for the comment. It is additive, so rolling back is safe; the
  previous image ignores the column. Each component-touching check now
  downloads the connector's repository snapshot (once per process per
  `CODE_SNAPSHOT_TTL_MS`, the cache the code tools already use) and makes
  one host request per changed source file, at most 60 per check. A check
  that touches no component page does neither. (#236)
- Migration `20261102100000_component_missing_paths` adds the `code_files`
  table (every file at a codebase connector's indexed head) and the
  `component_declarations.missing_paths` column, which defaults to empty.
  It is additive, so rolling back is safe. Both fill on each codebase
  connector's next pull; until then the Missing code filter is empty.
  (#236)

## [0.24.0] — 2026-10-16

### Added

- API keys have a third scope, **capture** ("Read & propose" on the Connect AI
  page), for coding agents that will propose what they learned in a session
  as merge requests. A capture key reads like a read-only key and can never
  write a page, merge, approve, sync or ingest. Only the agent-memory tools
  may lift it to editor. `POST /v1/me/api-keys` takes `projectIds` to pin a
  capture key to up to 20 projects; any other scope with a pin is refused.
  (#73)
- The workspace AI settings carry the capture switch, the per-key hourly and
  per-workspace daily limits, the two dedupe thresholds and a default parent
  page (`PATCH /v1/ai/settings`; `capture` in the response shows asked against
  applied for each). (#73)
- Coding agents connected over MCP can now hand back what they learned in a
  session: `knowledge_capture_decision`, `knowledge_capture_note` (gotcha,
  convention, how-to), `knowledge_propose_relation` and
  `knowledge_propose_answer` (cited pages required) each open a merge request
  for a person to review, and change nothing until it is merged. A capture
  close to an existing page becomes a section on that page; one the knowledge
  base already says, or the same capture sent twice, comes back as
  `duplicate` and opens nothing. `knowledge_propose_glossary_term` holds a
  term for an editor's approval. `knowledge_find_similar` lets an agent check
  first, and `knowledge_list_captures` shows where captures went. Captures
  carrying something that looks like a credential are refused without being
  stored; over the per-key or per-workspace limit they get a 429 with
  `retryAfterSec`; a capture key pinned to projects cannot write outside
  them. (#73)
- Merge requests say who opened them: `provenance` is `manual`, `agent` (an
  agent finding or an assistant proposal) or `captured` (an agent session or
  a chat save), with `captureId` for a capture's. `GET /v1/merge-requests`
  filters on `provenance`. (#73)
- Captures over REST: `POST /v1/captures` takes the same captures as the MCP
  tools (one body, discriminated by `kind`), `GET /v1/captures` and
  `GET /v1/captures/:id` list and read them. `POST /v1/captures/:id/approve`
  turns a term waiting in the inbox into a glossary entry with source
  `captured`; `POST /v1/captures/:id/reject` turns down anything still
  staged. A page or relation capture is already a merge request, so both
  answer 409 for it and point at the merge request. A capture key can create
  captures but never approve or reject them. (#73)
- `POST /v1/assistant/messages/:id/capture` saves an assistant reply to the
  knowledge base as a merge request: the question before it, the answer
  without its `[S#]` labels, and its cited pages. A reply that cites no page
  is refused. (#73)
- A capture interrupted by an API restart between staging and proposing is
  now finished by a sweeper within `CAPTURE_STALE_MS`, as the person who
  wrote it, instead of staying staged. (#73)
- A **Captures** page in the sidebar ("Предложения агентов" in Russian) lists
  what agents proposed, by Staged, Proposed, Duplicates, Rejected and Failed,
  filterable by kind, project and "only mine". Each row shows which agent sent
  it, from which repository, branch and commit, what dedupe made of it and the
  pages it was compared with. Glossary terms are approved or rejected there;
  page and relation captures link to their merge request. The list updates
  live as captures arrive and their merge requests merge or close. `GET
  /v1/captures` rows now carry the capture's `payload`. (#73)
- Merge requests opened by an agent carry an **Agent** or **Captured** badge in
  the list, the search bar offers "Captured from agent sessions" and an
  "Opened by" filter, and a captured merge request's page shows the agent,
  repository, branch and session it came from. (#73)
- Assistant replies that cite a page have a **Save to knowledge base** action,
  which proposes the answer as a merge request and links to it. (#73)
- **Settings → AI → Agent memory** sets whether agents may propose, the two
  rate limits (with the deployment's cap shown beside them), the duplicate and
  amend thresholds, and the parent page for new captured pages. The Connect AI
  key form can pin a Read & propose key to projects, and the key list shows the
  pin. Glossary terms approved from captures are badged and filterable. (#73)
- A **capture kit** for Claude Code and Cursor: a skill (or rule) that says
  what is worth capturing, and a hook that, once per session and only after
  the agent edited a file, reminds it to propose what it learned. The hook
  holds no key and calls nothing. Step 4 of the Connect AI page installs it
  with one command run inside the repository; an existing
  `.claude/settings.json` or `.cursor/hooks.json` is merged into with `jq`
  (re-running updates, never duplicates) or left alone with the entries
  printed. Over HTTP: `GET /v1/mcp/capture-kit?client=claude-code|cursor`
  returns the files, `/v1/mcp/capture-kit/install` the installer script; a
  read-only key gets 403. The generated `SKILL.md` gains a "Capture memory"
  section when the key is offered the capture tools, and `knowledge_whoami`
  reports a capture key's project pin. (#73)

### Changed

- A page saved from a chat, and a page a capture proposes, no longer appears
  in the page tree, page lists, knowledge health, exports, published sites or
  `llms.txt` while its merge request is open. It joins them when the merge
  request merges, and stays readable by its link meanwhile. Closing the merge
  request leaves the empty page hidden. (#73)

### Fixed

- Opening the diff of a merge request that gives a page its first content
  (a page saved from a chat) failed with 400 "has no revisions to diff
  against". It now shows every line as added; `compare.from` is `null` in
  that case. (#73)

### Operations

- New env vars, all with defaults: `CAPTURE_ENABLED` (true),
  `CAPTURE_PER_KEY_PER_HOUR` (30), `CAPTURE_PER_WORKSPACE_PER_DAY` (500),
  `CAPTURE_DEDUPE_THRESHOLD` (0.92), `CAPTURE_AMEND_THRESHOLD` (0.8),
  `CAPTURE_MAX_CHARS` (8000), `CAPTURE_SWEEP_INTERVAL_MS` (60000) and
  `CAPTURE_STALE_MS` (300000). The switch and the two limits cap the
  workspace settings. (#73)
- Migration `20261028100000_agent_captures` adds the `knowledge_captures`
  table, `merge_requests.provenance` (default `manual`) and `capture_id`,
  `api_keys.project_ids`, and six nullable `ai_settings` columns. It is purely
  additive and survives a rollback: the previous release ignores all of it.
  (#73)
- Migration `20261029100000_capture_pending_pages` adds
  `documents.pending_merge_request_id`, hides the chat-saved pages whose merge
  request has not merged, and marks existing merge requests opened from agent
  findings `agent` and from chat saves `captured`. Additive; a rollback shows
  those empty chat-saved pages in the tree again, as before. (#73)

## [0.23.0] — 2026-10-16

### Added

- Search on a published site can be narrowed by **category** and **tag**.
  The filter rail offers only the categories and tags of pages the reader can
  see in the version they are on, with page counts, and results show each
  page's tags. A frozen version filters by the categories and tags it was
  built with. Search on a site still never offers a workspace, project or
  mode, and the public search route now refuses those parameters (400)
  instead of ignoring them. (#205)

### Changed

- A published site's search is now drawn by the app's own search sheet,
  result list and filter fields, so the two look and behave the same. On a
  phone the search field and its button no longer get pushed off-screen by a
  long result, in the app's search sheet too. (#205)

- A published site's page list now looks and behaves like the app's sidebar
  tree. Pages expand and collapse with a chevron, and opening a branch loads
  only that level, with a spinner on the row while it loads. Before, a site
  sent every page title on every page load, which slowed down large sites.
  Without JavaScript, the top level and the path to the current page still
  render as plain links. (#204)
- The site reader now uses the full window width. The page list is pinned to
  the left edge and scrolls to the current page; the content fills the rest,
  and prose keeps a readable line length. On narrow screens the page list is
  a drawer behind the header's menu button. It also opens without
  JavaScript. (#204)

### Fixed

- The **⋯** menu on a page in the sidebar tree opened in the top-left corner
  of the window instead of beside the row. It now opens next to the row and
  stays there when the pointer leaves it. (#203)
- Search no longer fails when OpenSearch is down, restarting or slow.
  `/v1/search`, the search widget, MCP `knowledge_search` and the assistant's
  search tools now answer from vector results alone and report
  `degraded: ["fulltext"]`. Before, any OpenSearch error failed the whole
  request. A keyword search falls back to the vector index instead of
  returning nothing. (#173)
- Pages indexed or re-pointed while OpenSearch was down no longer drop out of
  keyword search, and superseded text no longer stays ranked there. The
  worker's stale sweeper repairs them from the graph within a few sweeps of
  OpenSearch coming back, with no reindex and no re-embedding. (#173)
- Per-IP limits on public routes count each visitor again. In production
  every request reached the API with Cloudflare's address, so all visitors
  behind one Cloudflare location shared a single allowance: one person's
  share-link password guesses or published-site questions used up everyone
  else's. The web server's site-host check also saw the Funnel name instead of
  the visitor's host, which would have served a published site's domain as the
  member app once base or custom domains are turned on. (#174)

### Operations

- Migration `20261027100000_site_search_facets` adds `category` (backfilled
  from each page's current category) and a nullable `tags` column to
  `site_version_pages`. It survives a rollback: the previous release neither
  reads nor writes them. On first boot the worker reads the frontmatter of
  every published revision once to fill `tags`; until it finishes, site
  search returns those pages untagged and a tag filter does not match them. (#205)
- New env var `FULLTEXT_TIMEOUT_MS` (default `1500`): how long a search waits
  for OpenSearch before answering without it. Only read when
  `FULLTEXT_PROVIDER=opensearch`.
- Migration `20261026100000_fulltext_stale_at` adds a nullable
  `document_revisions.fulltext_stale_at` column and its index. It survives a
  rollback: the previous release neither reads nor writes it. Revisions that
  drifted before this release are not stamped; run `POST /v1/ingestion/reindex`
  once if keyword search has been missing pages.
- New **required** secret `EDGE_SECRET` (#174), for Caddy, and the same value
  as the edge Worker's binding. Set it in the GitHub `production` environment
  as a **secret** (`openssl rand -hex 32`, hex only) before tagging: without it
  the deploy stops at "Render .env". Then deploy the Worker, which now lives in
  `deploy/edge/`: `EDGE_SECRET=<value> deploy/edge/deploy.sh`. The order does
  not matter; until both hold the same value, requests are counted against
  Cloudflare's address as before. To rotate: new value → Worker → environment
  → redeploy (`gh workflow run deploy.yml --ref vX.Y.Z`).

## [0.22.0] — 2026-10-15

### Added

- **User groups** in **Settings → Access → Groups**: named sets of workspace
  members that page and project restrictions will be granted to. Workspace
  admins create, rename and delete groups and add or remove members. Everyone
  else in the workspace can see them. Groups mirrored from a connector or
  provisioned by SCIM are shown read-only, and the API answers 409 to an edit.
  Removing someone from the workspace also removes them from its groups. The
  routes are `/v1/groups` and `/v1/groups/:id/members`. (#76)
- A **guest** workspace role, below viewer. A guest can open only pages and
  projects shared with them or one of their groups, and sees just those in the
  page tree, the page list, the project list and search results. Every other
  page answers 404. A guest's activity feed shows only rows about those pages,
  and they are notified only about those pages. Other workspace-level routes,
  such as the member roster and settings, still refuse a guest. A guest
  cannot be made a reviewer, a page owner or a member of a members-only
  site. MCP `knowledge_whoami` reports the role. (#76)
- **Page and project restrictions.** Anyone who can edit a page can restrict it
  from **Access** in the page header or the tree menu, granting view, edit or
  manage to people or groups; workspace admins can restrict a whole project.
  A restricted page is hidden, with everything under it, from everyone it does
  not name: it leaves the tree, page lists, project counts and overviews,
  merge-request lists, the knowledge-health dashboard, profiles, the graph
  views and entity lookups, and its ancestors' breadcrumbs for a guest. A child
  can narrow its parent's restriction but never reopen it, and a page moved
  under a restricted parent is restricted at once. The workspace role stays
  the ceiling (a viewer with an edit grant still only reads), and workspace
  admins still see everything; each time they open a restricted page they were
  not granted, it is recorded in the audit log. Opening a restricted page
  without access answers 403 with `details.canRequestAccess` and no title, and
  **Access → Who can see this** lists everyone who can, with their level. A
  restricted page cannot be shared by public link, an existing link to it stops
  working, and published sites, `llms.txt` and exports leave it out for anyone
  who may not open it. MCP's page, merge-request and project tools and its
  tree, graph and project listings apply the same rules. Routes:
  `GET|PUT /v1/documents/:id/access`, `GET /v1/documents/:id/access/effective`,
  and the same under `/v1/projects/:id`. (#76)
- **Search respects page restrictions.** `POST /v1/search`, the assistant's
  `search_knowledge` tool, **Related pages** in the editor and MCP
  `knowledge_search` return only pages the caller can open, in semantic,
  keyword and hybrid mode. Graph expansion neither walks through a hidden page
  nor lists an entity that only hidden pages mention, and the same holds for
  the graph view and entity lists. A change to a restriction applies to the
  next search. A search still fills its `limit` when enough visible pages
  match. (#76)
- **The assistant, agents, workflows and chat bots respect page
  restrictions.** Every assistant tool reads only pages the person asking can
  open, checked again on each tool call, so access removed during an answer
  holds from the next step. A page they cannot open is "not found" to the
  model. Proposing an update or a relation change needs edit on the page.
  Output that more people read than the person it acts for is held to what
  those readers could open: agent runs (whose findings every member sees, and
  whose pull-request comments leave the workspace) and bot answers in a group
  chat use only pages open to the whole workspace. Chat digests list only
  those pages, and a workflow's search step uses only pages at least as open as
  the page the workflow runs on. MCP guests can now use `knowledge_search`,
  `knowledge_list_documents` and `knowledge_list_projects`, scoped to their
  grants, and the new read tool `knowledge_get_page_access` tells an agent why
  a page is or is not open to it. (#76)

- **Access requests.** Someone refused a page or project can ask for view or
  edit right on the refusal screen, with a note. The people who manage it and
  the workspace admins are notified. They approve (choosing the level) or
  decline (optionally saying why) under **Settings → Access → Requests**, and
  the requester is notified of the answer. A pending request expires after 30
  days. Approving grants the level on every restricted page or project that
  kept the requester out, since a grant under a closed parent would admit no
  one. Asking twice answers 409, and a guest asking about a page they cannot
  open gets a 404, so a request is never a way to learn that a page exists.
  New notification category **Access**. MCP gains `knowledge_request_access`,
  a write tool hidden from read-only keys. Routes: `POST|GET
  /v1/access-requests` and `POST /v1/access-requests/:id/approve|deny|cancel`.
  (#76)
- **Notifications, the activity feed and live updates respect page
  restrictions.** A notification about a page reaches only people who can open
  it, however they came to watch it. Naming someone in a comment who cannot
  open the page does not notify them; the comment response lists them in
  `mentionedWithoutAccess`, and the page warns the author and offers
  **Access…**. The activity feed and the profile calendar leave out rows about
  pages the reader cannot open, and its cursors still page correctly. SSE and
  WebSocket clients receive no events about pages they cannot open, and every
  client gets an `acl.changed` event (naming no page) when a restriction, a
  grant or a group's membership changes, so open trees and lists refresh. A
  person granted access directly from the Access dialog is notified. (#76)

- **Connectors can mirror source permissions.** A connector's new **Access**
  tab (workspace admins) switches on access mirroring. A Confluence page with a
  read restriction, on itself or an ancestor, is imported restricted to the
  same people and groups, and a page from a private GitHub repository to its
  collaborators and teams; a public repository's pages stay open. Upstream
  groups appear as read-only groups. People are matched by a linked GitHub
  account or a verified email, and anyone unmatched is listed on the tab, where
  an admin can map them by hand. **Mirror, fail closed** also admits the
  connector's owner wherever someone is unmatched. Notion and Jira pages can be
  restricted to one chosen group. Permissions are re-read on their own
  interval without fetching content, so a restriction lifted at the source is
  lifted here on the next access sync; **Sync access now** queues one at once.
  Grants added by hand on a mirrored page are kept, and the page's Access
  dialog shows the mirrored ones read-only. The GitHub access card lists
  `members: read` for this. Routes: `GET|PUT /v1/connectors/:id/acl`,
  `PUT /v1/connectors/:id/acl/identities/:identityId` and
  `POST /v1/connectors/:id/acl/sync`. (#76)
- `make backtest ARGS="--generate --as <userId>"` measures known-item search
  recall as one person sees it, through their page restrictions. Pages they
  cannot open are left out of the question set, not counted as misses. Page
  permissions are written up in `docs/features/48-page-permissions.md`. (#76)
- Agent schedules can now run at a time of day: **Daily** at HH:MM, or
  **Weekly** on chosen weekdays (Mon–Fri at 09:00, say), in an IANA timezone
  that defaults to the browser's. The editor in **Settings → AI → Agents**
  shows the next run, and so does `nextRunAt` on `GET /v1/ai/agents`. A run
  starts within five minutes of its slot. If the worker was down across
  several slots, the schedule runs once when it comes back, not once per missed
  slot. Changing a schedule never fires a slot the change moved into the past.
  Interval schedules work as before. `PATCH /v1/ai/agents/:key` takes
  `scheduleKind`, `scheduleTime`, `scheduleWeekdays` and `scheduleTimezone`.
  (#70)
- `POST /v1/ai/agents/:key/run` takes `documentIds` (up to 20), which limits
  a curator, reviewer or glossarist run to those pages instead of the most
  recent ones. Pages the caller cannot open are skipped. Any other agent
  answers 400. (#70)
- **Agent triggers** start a background run when something happens in the
  workspace: a page is merged, a page is updated (a new revision indexed on its
  default branch, or a named branch), a merge request or a connected
  repository's pull request is opened, or a connector finishes a sync. Add
  them in **Settings → AI → Agents**, in an agent's dialog, optionally narrowed
  to a project, page categories, connectors or a branch. A trigger is off until
  an admin enables it, and its runs execute and bill as whoever enabled it. A
  page-reading agent's run reads just the page the event is about. The same
  page, merge request or connector starts at most one run per cooldown (60
  minutes unless set), never while a run of that agent for it is still going,
  and a re-index of a revision that already fired starts nothing. Runs show
  what started them in **Runs**. Routes: `GET /v1/ai/agents/triggers`,
  `POST /v1/ai/agents/:key/triggers`, `PATCH|DELETE /v1/ai/agents/triggers/:id`
  (admin). (#70)
- **Webhook triggers** let any system that can sign a request start an agent
  run. Add a "A signed webhook arrives" trigger to an agent, press **Create
  secret**, and give the sender the URL and the secret, which is shown only
  once. The sender POSTs JSON to `/v1/ai/agents/triggers/:id/webhook` with
  `X-Knowledge-Signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<body>">`,
  `X-Knowledge-Timestamp` (Unix seconds, within 5 minutes of the server) and
  `X-Knowledge-Delivery` (a unique id). The answer is 202 with the run id, or
  with the reason nothing started. A wrong signature or a stale timestamp
  answers 401, a body over 64 KB answers 413, and a delivery id seen before
  starts nothing, however long after. The body reaches the model only as
  untrusted context. Rotating the secret stops the old one at once:
  `POST /v1/ai/agents/triggers/:id/rotate-secret` (admin). (#70)
- **Mention triggers.** Give a curator, reviewer or glossarist a "The agent is
  mentioned in a comment" trigger, and mentioning it in a page or merge-request
  discussion starts its background pass over that page instead of a chat
  reply. The run belongs to, and bills, the person who mentioned the agent. The
  agent's comment says it is working and, when the run ends, fills in with the
  run's summary, its first findings and a link to the run. If the run cannot
  start (one is already going over the page, the workspace is at its limit, the
  budget is spent), the comment says so. Only editors start runs this way;
  viewers, and every mention of an agent without such a trigger, get the
  ordinary reply as before. (#70)
- A **Digest** agent summarises what changed since its last successful run,
  or over the last 7 days if it has none (31 days at most). The summary
  covers new pages, pages whose default branch changed, merged changes and how
  many findings other agents reported. It lists only pages the whole workspace
  can open. The run proposes the digest as a page. **Create page** on its first
  finding publishes it as you, in the workspace's first project. Every link in
  that page points to a page that exists. The model writes only the summary and
  the highlights, and any link it invents is removed. Without a model
  configured, the digest still lists the changes. (#70)
- **Recipes** in **Settings → AI → Agents** set an agent up in one step:
  **Weekly digest** runs the digest on Mondays at 09:00. **Freshness sweep**
  runs the curator, told to look for stale pages, on Mondays at 08:00 and after
  every connector sync. **Glossary suggester** runs the glossarist on each
  merged page. Schedules use your browser's timezone. A recipe adds its schedule
  and triggers switched off, then opens the agent so you can turn them on. Its
  runs execute and bill as whoever turns them on. Applying a recipe again
  changes nothing: an agent that already has a schedule, or a trigger for the
  same event, keeps it. Route: `POST /v1/ai/agents/recipes/:recipe/apply`
  (admin). (#70)
- **Learnings**: teach an agent a correction and it is told it on later
  turns. **Teach agent** on an agent's reply in a page comment or review
  thread, **Dismiss → Remember why** on a finding, or **Settings → AI →
  Learnings** writes one, for one agent or every agent and optionally only in
  one project. What an editor writes is *proposed* and reaches no prompt; a
  workspace admin approves, rewords or archives it under **Learnings**. Active
  learnings are added to the agent's chat turns, its @mention replies and its
  background runs, newest first, up to `AGENT_LEARNINGS_MAX` per prompt.
  Routes: `GET /v1/ai/agents/learnings` (viewer), `POST /v1/ai/agents/learnings`
  (editor; `status: "active"` needs an admin), `PATCH
  /v1/ai/agents/learnings/:id` (admin). MCP gains
  `knowledge_list_agent_learnings` (active by default, open to read-only keys)
  and `knowledge_propose_agent_learning` (editor, proposes only). (#70)
- **Dismiss** a finding in **Settings → AI → Runs** when it is wrong or not
  worth acting on. It is hidden from the run (a switch shows dismissed ones),
  and the agent's next runs are given the titles of findings dismissed on its
  last ten runs and told not to report them again. Dismissing twice changes
  nothing and proposes at most one learning. Route:
  `POST /v1/ai/agents/runs/:id/findings/:index/dismiss` (editor). (#70)
- **Repository guidance files become skills.** After each successful sync of a
  codebase or Markdown/Git connector, its `AGENTS.md`, `CLAUDE.md`,
  `.cursorrules`, `.github/copilot-instructions.md` and `.cursor/rules/*.mdc`
  (at the repository root and at the connector's subdirectory) are imported
  into **Settings → AI → Skills** as **disabled** skills with no trigger words,
  marked with the connector and path. Nothing reaches a prompt until an admin
  enables one. A file over 64 KB is skipped, at most 20 are read, and one
  longer than a skill's 8 000-character budget is cut at a line break, which
  its description says. While a skill is disabled it follows the repository;
  once enabled, a commit never changes its text — the new version shows as
  **Upstream changed**, with a diff and **Accept upstream**. A file deleted
  upstream disables its skill and marks it **Removed upstream**. The connector
  page has an **Agent guidance** card with **Import now**. Routes:
  `POST /v1/connectors/:id/guidance/import` and
  `POST /v1/ai/skills/:id/accept-upstream` (both admin). (#70)
- `GET /v1/ai/agents/choices` takes `scope=all`, which names every agent in the
  workspace (still names and descriptions only, still open to viewers). The
  default is unchanged, so the composer and chat-bot pickers offer the same
  agents as before. With it, a learning for the curator or the digest, and a
  mention reply from a background agent, show the agent's name rather than its
  key, and **Teach agent** offers every agent. Triggers, recipes, learnings and
  repository guidance are written up in `docs/features/49-agent-triggers.md`.
  (#70)

### Changed

- Deleting a connector, or switching its access mirroring off, now turns the
  access it mirrored into ordinary grants and groups that admins can edit.
  Pages it restricted stay restricted. (#76)
- Assigning a merge-request reviewer who cannot open the page now answers 409
  with `details.reason = access.usersWithoutView` and the user ids. (#76)
- Creating a page under a parent now needs edit on that parent, or on the
  project for a top-level page, from `POST /v1/documents`, MCP
  `knowledge_create_document` and the assistant. In a workspace without
  restrictions every editor still has it. (#76)
- In a workspace with restricted pages, agents (curator, reviewer, glossarist,
  cartographer, archaeologist, surveyor, sentinel) no longer read them, even
  when an admin owns the run. A report on a restricted page is not judged by
  the sentinel: its run fails and the report returns to `open` for a person
  with access. (#76)

- Deleting a custom agent or a skill now asks for confirmation first. For a
  skill imported from a repository, the confirmation says it comes back,
  disabled, on the next sync. (#70)

### Fixed

- The **Direction** row on a connector's page showed a raw message key
  (`connectors.directionPull in`) instead of the direction. (#70)
- Search no longer returns hits from pages that were deleted. Their chunks
  could stay behind in ArcadeDB or OpenSearch and came back titled
  "(unknown)", often ranked above the page actually asked for; on the demo
  workspace, a page's own title found it first 0 times in 30. Only readers who
  had a restricted page hidden from them were spared, so results also differed
  by who was asking. Those hits are now dropped for everyone, in graph
  expansion too, and the same 30 titles find their page first 19 times. (#76)

### Operations

- Migration `20261025100000_ai_skill_repo_source` adds nullable provenance
  columns to `ai_skills` (plus `source`, defaulting to `manual`) and a unique
  index on (workspace, connector, path); the previous image runs against it
  unchanged. If the code is rolled back, imported skills stay as ordinary
  skills and stop following their repository. The import runs in the **API**
  after it hears a sync finish on the Redis bus, which does not redeliver:
  a sync that finishes while the API is down is read on the next sync or by
  **Import now**. Each import downloads the repository archive once more. One
  more optional setting, `REPO_GUIDANCE_IMPORT_ENABLED` (true), turns the
  after-sync import off; **Import now** still works.
- Migration `20261024100000_agent_learnings` only adds the `agent_learnings`
  table, so the previous image runs against it unchanged. A dismissal is
  written into the existing `agent_runs.findings` JSON. If the code is rolled
  back, learnings stop reaching prompts and dismissed findings show again, and
  both return when the release is restored. One more optional setting,
  `AGENT_LEARNINGS_MAX` (20): active learnings one prompt takes; `0` turns them
  off.
- Agent triggers are off server-wide until `AGENT_TRIGGERS_ENABLED=true` is set
  **for both the API and the worker**: the worker hears bus events, the API
  serves the webhook route (404 while off) and starts mention runs (mentions
  get the ordinary reply while off). The trigger editor says when it is off.
  A webhook secret is stored encrypted, so creating one needs
  `SETTINGS_ENCRYPTION_KEY`; without it the button answers 409. Two more
  optional settings: `AGENT_WEBHOOK_MAX_BYTES` (65536), the largest delivery
  accepted, and `AGENT_WEBHOOK_TOLERANCE_SECONDS` (300), how far a delivery's
  timestamp may be from the server clock. Two more optional
  settings: `AGENT_TRIGGER_MAX_ACTIVE` (5), the triggered runs one workspace
  may have in flight before further events are skipped, and
  `AGENT_TRIGGER_COOLDOWN_MINUTES` (60), the cooldown a new trigger starts
  with. Triggers hear the Redis event bus, which does not redeliver: an event
  published while the worker is down starts no run.
- Migration `20261023100000_agent_trigger_webhooks` adds a nullable
  `agent_triggers.webhook_secret`, widens the `agent_triggers_event_check`
  constraint to the two new events, and adds a nullable, indexed
  `agent_run_id` to `document_comments` and `merge_request_comments`. Nothing
  is backfilled. If the code is rolled back, webhook and mention triggers stop
  firing (the previous image ignores rows it does not know), and an agent reply
  still waiting on a run when that happens is timed out by the old 10-minute
  sweep.
- Migration `20261022100000_agent_triggers` adds the `agent_triggers` table,
  two nullable columns on `agent_runs` (`trigger_id`, `subject_key`) and two
  indexes. Nothing is backfilled and the previous image ignores all of it. If
  the code is rolled back, triggers stop firing; runs they started stay
  listed, with a trigger label the old web shows as a raw key.
- Migration `20261021100000_agent_schedule_time_of_day` adds five nullable
  columns to `ai_agents` (`schedule_kind`, `schedule_time`,
  `schedule_weekdays`, `schedule_timezone`, `schedule_changed_at`) and two
  CHECK constraints. Nothing is backfilled: a null kind reads as an interval.
  The previous image ignores the columns. If the code is rolled back, daily
  and weekly schedules stop firing, and interval schedules keep running.
- One more optional setting, `CONNECTOR_ACL_SYNC_DEFAULT_MIN` (60): minutes
  between access syncs for a connector that mirrors permissions and sets no
  interval of its own. Access syncs run from the worker's existing connector
  schedule tick, so `CONNECTOR_SCHEDULE_ENABLED=false` stops them too.
- Migration `20261020100000_connector_acl` adds four columns to `connectors`
  (`acl_mode` defaults to `off`), two to `connector_links`, one to
  `connector_run_items`, an index on `access_grants.connector_id` and the
  `external_identities` table. All are additive; the previous image ignores
  them. Rolling the code back leaves mirrored restrictions in place but stops
  refreshing them, and the rolled-back Access dialog would save mirrored grants
  back as manual ones.
- Two more optional settings: `ACL_CACHE_TTL_MS` (5000), how long a live
  connection trusts the page visibility it computed before reading it again
  (an `acl.changed` event clears it at once), and `ACCESS_REQUEST_TTL_DAYS`
  (30). The API runs a five-minute tick that expires pending requests and
  tells each requester.
- Migration `20261019100000_access_requests` only adds the `access_requests`
  table, with a partial unique index allowing one pending request per person
  and page. The previous image never reads it and runs against it unchanged.
  Rolling the code back leaves pending requests unanswered until the release
  is restored.
- Five new settings, all optional: `ACL_DENY_LIST_MAX` (5000),
  `SEARCH_ACL_OVERFETCH` (5), `SEARCH_ACL_MAX_FETCH` (500),
  `ACL_RESTAMP_TICK_MS` (30000) and `ACL_RESTAMP_BATCH` (200). The worker now
  runs a re-stamp tick that copies each page's restrictions onto its chunks in
  ArcadeDB and OpenSearch, without re-embedding anything. With
  `FULLTEXT_PROVIDER=opensearch`, the first search or indexing after the
  deploy adds two fields (`aclNodes`, `aclRestricted`) to the existing index
  mapping. That change is additive, needs no reindex, and the previous image
  ignores the fields. Search always decides visibility from Postgres, so a
  stamp that lags only costs recall, and only past `ACL_DENY_LIST_MAX` hidden
  pages.
- Migration `20261018100000_page_restrictions` adds the `access_grants` table
  and new columns with defaults on `documents` (`restricted`, `restricted_by`,
  `acl_version`, `acl_stamped_version`) and `projects` (`restricted`), plus a
  GIN index on `documents.restricted_by`. Nothing is restricted when it runs,
  so no backfill is needed and the previous image runs against it unchanged.
  **Rolling the code back does not roll restrictions back with it:** the
  previous image ignores these columns, so every restricted page becomes
  readable by every member (and guests are refused everywhere) until the
  release is restored.
- Migration `20261017100000_user_groups` only adds two tables
  (`user_groups`, `user_group_members`), so the previous image runs against it
  unchanged. `workspace_members.role` now also accepts `guest`. That column has
  no constraint, so no DDL is needed for it. Rolling the code back leaves any
  guest members refused everywhere, which is the same as what they can open now.

## [0.21.1] — 2026-10-14

### Changed

- **Connect AI** now lives inside **Settings → AI**, and the AI settings tabs
  have become a section rail beside the page: Connect AI (yours, open to every
  role), then the assistant's configuration, quality and activity sections. Each
  section has its own address, `/settings/ai/<section>`, so a link can open one
  directly. Bare `/settings/ai` opens Connect AI. Old links keep working:
  `/settings/connect` (printed in every agent skill already handed out) and
  `/settings/ai?tab=<x>` redirect to the matching section. On a phone the rail
  becomes one scrollable row above the section. (#182)

## [0.21.0] — 2026-10-14

### Added

- A workspace can answer questions in Telegram. An admin connects a bot under
  **Settings → Chat bots** by pasting its BotFather token; the token is checked
  with Telegram, stored encrypted and never shown again, and the bot's webhook
  is set to this server. Anyone who messages the bot privately gets a one-time
  link that ties their Telegram account to their account here; after that every
  answer runs as them, with exactly their access, cites the pages it used as
  links, and is kept as a conversation in their **Assistant** history. A bot
  answers in a group only once a workspace admin binds it (`/bind` in the group,
  or by chat id in settings), and there only when mentioned unless the group is
  set otherwise; each group can be scoped to one project, use its own agent and
  reply in its own language. Linked accounts are listed under **Settings →
  Profile** with unlink. (#71)
- Chat-bot answers can be rated. Every answer in Telegram carries 👍 and 👎;
  a 👎 then offers the same reasons as the web app (wrong, out of date, wrong
  pages cited…). Votes are recorded as the person who pressed, so anyone in a
  group can rate an answer once they have linked their account, and they show
  up in the admin **Feedback** tab as the *chat bot* surface. (#71)
- An editor can save a chat-bot conversation. **💾 Save…** under an answer
  turns the questions and answers posted in that chat into a page draft — an
  empty page plus a merge request, so nothing is published until it is merged
  — or into a glossary term that stays switched off until an editor turns it
  on in **Settings → Glossary**. The draft is written as the person who
  pressed Save, links the pages the answers cited, and lands in the group's
  project (the workspace's first project from a private chat). (#71)
- A bound chat group can be told what changed. Under each group in
  **Settings → Chat bots → Notifications**, an admin picks what to report —
  new pages, page updates, merge requests opened or merged — in one project or
  the whole workspace, optionally only for pages with certain tags, and whether
  to post right away or as an hourly, 4-hourly or daily digest. Only titles and
  links are posted, never page content, and the links still ask readers to
  sign in. Edits on review branches are not reported until they merge, and
  each change is posted once, even across restarts. (#71)
- Chat bots also work in **Time**, T-Bank's corporate messenger. In
  **Settings → Chat bots → Connect a bot**, pick Time, give your Time server's
  address and the token of a bot created under Integrations → Bot accounts.
  Everything the Telegram bot does works there: cited answers as the linked
  person, account linking, 👍/👎, saving a conversation and channel
  notifications. In a channel the bot answers in the question's thread, and
  anything said in that thread afterwards is a follow-up. Commands are plain
  words (`help`, `new`, `bind`…) because Time keeps `/` for its own commands.
  Built against Time's documented API, not yet tried on a live Time server.
  (#71)

### Operations

- New env vars, all with defaults: `CHAT_ENABLED` (default `false` — chat bots
  answer nothing and the webhook returns 404 until it is `true`),
  `CHAT_ANSWER_TIMEOUT_SECONDS` (120), `CHAT_MAX_SOURCES` (5),
  `CHAT_LINK_CODE_TTL_MINUTES` (15), `CHAT_RATE_LIMIT_PER_USER_PER_MINUTE` (10)
  and `TELEGRAM_API_BASE_URL` (`https://api.telegram.org`; point it at a
  self-hosted Bot API server or proxy when this host cannot reach Telegram).
  Telegram delivers to `${API_PUBLIC_URL}/v1/chat/<id>/webhook`, which must be
  public HTTPS; bot tokens need `SETTINGS_ENCRYPTION_KEY`. (#71)
- Migration `20261014170000_chat_bots_core` only creates the six `chat_*`
  tables. The previous release ignores them, so a code rollback is safe. (#71)
- New env var `CHAT_CAPTURE_TIMEOUT_SECONDS` (default 300): a saved chat
  conversation still drafting after this long is failed and its "Drafting…"
  message says so. Migration `20261014190000_chat_captures` only creates the
  `chat_captures` table; a code rollback is safe. (#71)
- New env var `CHAT_DIGEST_TICK_MS` (default 60000, minimum 5000): how often
  chat notification rules are checked, so "right away" means within one tick.
  Migration `20261015100000_chat_subscriptions` only creates the
  `chat_subscriptions` table; a code rollback is safe. (#71)
- Time bots are heard over a websocket the API opens to each Time server, not
  a webhook: the API must be able to reach the Time server, and the Time server
  must reach `API_PUBLIC_URL` for the answer buttons to work. A message sent
  while that connection is down is not answered. Every API replica opens its
  own connection; Redis keeps them from replying twice. New env vars:
  `CHAT_ALLOW_PRIVATE_URLS` (default `false` — set it to `true` to allow a
  Time server on a private network, the usual in-house setup) and
  `CHAT_SOCKET_SYNC_MS` (15000: how soon a saved or switched-off Time bot is
  picked up). Migration `20261016100000_chat_time` adds
  `chat_integrations.server_url` (default `''`), widens the bot-account unique
  to include it, and adds `chat_answers.thread_id`; the previous release
  ignores both columns and the unique behaves the same for Telegram, so a code
  rollback is safe. (#71)
- On knowledge.hrustalq.dev, chat bots ship switched off (`CHAT_ENABLED=false`
  in the `production` environment). `api.telegram.org` cannot be reached from
  that host. Before turning Telegram on there, point `TELEGRAM_API_BASE_URL`
  at a Bot API server or proxy the host can reach. `.env.production.example`
  now has a chat section that says so, and `.env.example` sets
  `API_PUBLIC_URL`, the base of every webhook URL. (#189)

## [0.20.0] — 2026-10-14

### Added

- A codebase connector can produce a repo wiki. Set **Repo wiki** to on, and
  the overview gains Architecture and Data flow pages, plus an optional Public
  API page, beside the module pages. A `.knowledge/wiki.yml` file in the
  repository chooses which sections exist, which paths are read
  (`include`/`exclude`), module titles, the flows to trace and the effort. At
  effort `low` the wiki makes no AI calls. An invalid file never fails a sync:
  the defaults apply and the run warns, naming what was wrong. Each page is
  re-derived only when its own inputs change, so a function body edited in one
  module re-derives that module's page and nothing else. (#72)
- Repo wiki pages carry Mermaid diagrams:
  - Architecture draws how the modules import each other.
  - Each module page draws its exported types with inheritance.
  - Data flow draws each flow as a sequence diagram (effort `medium` and up).
  At effort `high`, each page is written after the model reads the code with
  the code tools. Diagrams are built by the server from parsed facts. The model
  never writes diagram syntax. A diagram that fails the safety check is left
  out with a warning, and the page still syncs. (#72)
- A repo wiki can regenerate on push. With **Regenerate on push** on, a push
  to the connector's branch, or a published release, queues one sync after a
  short wait. Pushes during that wait fold into the same sync. Only the pages
  whose inputs changed are re-derived. With **Wiki delivery** set to
  merge request, a regenerated page arrives as a merge request by the
  connector's owner instead of changing the page, and a newer regeneration
  closes the older merge request. (#72)
- A codebase connector can write release notes. Turn on **Release notes** to
  get a Releases page, an Unreleased page, and one page per recent version
  tag, built from commits and merged pull or merge requests. Breaking changes
  are confirmed by a conventional commit (`feat!:`, `BREAKING CHANGE:`), by a
  label on the request, or by an exported function or type that was removed
  or changed shape. Each confirmed change names its source. At effort `medium`
  and up, a summary opens each page, and changes the model only suspects are
  listed apart as "Possibly breaking". A published release's page is never
  regenerated. (#72)
- The connector page has a **Wiki** tab and a **Releases** tab.
  - The Wiki tab lists the wiki's pages, marks which are stale or waiting in a
    merge request, and shows how `.knowledge/wiki.yml` is steering the wiki:
    validation errors, and the effort asked beside the effort the server
    allows. Editors can regenerate one section or the whole wiki, and can force
    a full rewrite.
  - The Releases tab lists each release with its confirmed and suspected
    breaking counts.
  New API routes `GET /v1/connectors/:id/wiki`,
  `POST /v1/connectors/:id/wiki/regenerate` and `GET /v1/connectors/:id/releases`.
  New MCP tools `knowledge_repo_wiki` (read) and `knowledge_regenerate_wiki`
  (write, not offered to read-only keys). (#72)
- The archaeologist no longer treats a repo wiki's file listings as
  documentation. It still proposes undocumented logic files below the wiki's
  module pages. (#72)

### Fixed

- A codebase connector no longer reports every updated page as a conflict.
  Pages that carry frontmatter, which is every page this connector writes,
  were always read as edited here, so with the default conflict policy each
  update opened a merge request instead of updating the page. (#72)

### Operations

- Every `codebase` connector re-derives all of its pages once, on its first sync
  after this release. The generator version moved to 2, so this happens with
  the wiki off too. Expect one narration call per page for each such connector.
  Connectors with no owner, or with no AI configured, make no calls.
- New env vars, both with defaults: `WIKI_MAX_EFFORT` (`medium`), the most
  effort any repository or connector may ask for, and `WIKI_DIAGRAM_MAX_NODES`
  (`40`). Both are ceilings. A repository can ask for less, never more.
  `WIKI_HIGH_EFFORT_MAX_TOOL_CALLS` (`24`) caps the code-tool calls one wiki
  page may make at effort `high`. The new usage operation `wiki` shows the
  wiki's extra spend separately from `codebase`. `WIKI_PUSH_DEBOUNCE_MS`
  (`120000`) is how long a push-triggered sync waits for more pushes.
  `CHANGELOG_MAX_RELEASES` (`20`) is how many tags a first sync generates
  release notes for, and `CHANGELOG_MAX_COMMITS_PER_RELEASE` (`500`) caps the
  commits read per release. A new usage operation, `changelog`, records
  release-note spend.
- Migration `20261014150000_repo_wiki_conflict_reason` adds
  `connector_conflicts.reason` (`NOT NULL DEFAULT 'conflict'`) and an index.
  It is additive, and the previous release ignores the column, so it survives
  a rollback by retag.
- Push regeneration through the GitHub App needs **Contents: read** and the
  **push** event on the App. The connector's GitHub access card lists both
  under "repo wiki on push" while the setting is on. Release notes need
  **Pull requests: read** and the **release** event, listed under "release
  notes". Each release also downloads the previous tag's archive once to
  compare the exported API.

## [0.19.1] — 2026-10-14

### Changed

- Search in production ranks by content. Keyword matches (BM25 over
  OpenSearch) are now fused with the vector results. The vector leg runs on
  the stub embedder there, so until now nothing ranked by what a page says.
  PDF export is offered in production as well. (#169)

### Fixed

- Downloads from object storage work again in production: export files
  (PDF, ZIP, HTML), page attachments and avatars. Each one failed with
  `403 SignatureDoesNotMatch`, because Tailscale Funnel replaces the
  `X-Forwarded-Host` that Caddy used to rebuild the host the URL was signed
  for. Caddy now sets that host from configuration. (#167)

### Operations

- `docker-compose.prod.yml` gains an opt-in `opensearch` service (single node,
  no published port, 512 MB heap in a 1.5 GB container, volume `osdata`).
  `.env.production.example` now requires `COMPOSE_PROFILES=gotenberg,opensearch`,
  `GOTENBERG_URL`, `FULLTEXT_PROVIDER=opensearch` and `OPENSEARCH_URL`. All four
  are already set in the `production` environment, and the deploy refuses an
  environment without them. While OpenSearch is down, search fails, because
  its leg is awaited. Pages indexed before it was turned on need
  `POST /v1/ingestion/reindex`. On a rollback the extra service keeps running
  and the previous release ignores it. To turn it off, set
  `FULLTEXT_PROVIDER=none` and drop `opensearch` from `COMPOSE_PROFILES`. (#169)
- The `caddy` service takes a new optional variable, `S3_PUBLIC_HOST`. It must
  be `S3_PUBLIC_ENDPOINT`'s host; `docker-compose.prod.yml` defaults it to
  `knowledge.hrustalq.dev`, so production needs no change. Set it in the
  `production` environment only if `S3_PUBLIC_ENDPOINT` moves. (#167)

## [0.19.0] — 2026-10-14

### Added

- Published sites can answer on their own hostnames. An admin adds a domain on
  the site's new **Domains** tab, which shows the CNAME and TXT records to
  create; the domain is served once the TXT record proves control, checked on
  demand and automatically for a week. The first verified domain becomes the
  site's canonical address in links, the sitemap and llms.txt. (#77, #156)
- Published sites serve `sitemap.xml` (the default version, absolute canonical
  URLs), `robots.txt` (everything disallowed when the site is not indexable),
  `llms.txt` and `llms-full.txt` per version, and every page as markdown at
  `<page>.md`, all built from the published snapshot only. Pages link their
  copies in other versions with `<link rel="alternate">`, and the version
  switcher goes straight to them. (#77, #156)
- A site build whose job was lost (a Redis flush, a worker that died between
  jobs) is requeued after 15 minutes instead of saying "building" until the
  next restart. (#77, #156)
- Published sites have search. A search button in the site header (or `/`,
  ⌘K / Ctrl+K) opens the same side sheet the app uses, and results come only
  from the pages of the version being read, at the revisions it shows: a
  draft, an unpublished page or another version's page is never returned.
  English and Russian words match across word forms (`install` finds
  "Installing", `установк` finds «Установка»). (#77, #157)
- Published site pages render once and are then served from a cache in the web
  process for as long as the API confirms nothing they show has changed.
  Unpublishing still ends a site on the very next request. A large page went
  from about 105 ms to about 21 ms on the dev stack. (#77, #157)
- **Export.** A page, a page with its subpages, or a whole project can be
  exported from the page's ⋯ menu or the project page by anyone who can read
  it, and from the page tree's row menu by editors. Three formats: **Markdown (ZIP)**, the
  sources with their frontmatter, attachments and a `manifest.json` describing
  the tree; an **HTML site (ZIP)** that opens offline, with a contents page,
  breadcrumbs, subpages and previous/next, and images included; and **PDF**,
  one document with a page break per page and diagrams drawn, where the
  deployment has Gotenberg (images hosted elsewhere are left out of a PDF). Exports run in the background: the exports page
  (Settings → Exports) shows progress, the inbox says when one is ready, and
  the file can be downloaded for 72 hours. An export of more than 500 pages is
  refused before it starts. DOCX is not offered: Gotenberg converts only to
  PDF. MCP gains `knowledge_export` and `knowledge_get_export`, both open to
  read-only keys. (#77, #158)
- **Site audiences.** An admin can keep parts of a published site from the
  public on the site's new **Audience** tab. A rule on a page covers it and
  everything below it: **Members** pages are for workspace members, who sign
  in to the site through the app; **Visitors** pages are also open to people
  your own backend signs in, by sending them to any site page with
  `?jwt_token=` holding an HS256 JWT signed with the site's secret, optionally
  only when its claims match (`plan=pro`). Rules apply to every version at once,
  frozen ones included, with no rebuild. A reader who may not see a page gets
  no sign it exists: it is missing from the nav and search, and its address,
  attachments and `.md` answer 404. `sitemap.xml` and `llms.txt` list public
  pages only. Replacing the visitor secret signs every visitor out. (#77, #159)
- **Ask on published sites.** An admin can let a site answer questions from
  its own pages on the site's new **Ask** tab. Readers get an Ask button beside
  search, and other sites can embed a widget with
  `<script src="<site>/widget.js" async></script>`, but only on the origins
  the admin lists (anywhere else, the browser refuses it). Answers are drawn
  only from the published pages the reader may see, at the revisions the
  version shows; every sentence links to the page it rests on. Each site has
  a daily budget of answers; past it, visitors are told to come back tomorrow.
  Usage shows in AI usage as **Site Ask**, labelled with the site. (#77, #160)

### Fixed

- The web server no longer exits when the first page it renders after a
  start is a share link or a published-site page. Until it had rendered a
  page of the app itself, any reader opening a share or site page brought the
  whole web container down for the time it took to restart, app included.
  (#77, #163)

### Operations

- Migration `20261013180000_site_domains` adds the `site_domains` table and
  `site_versions.updated_at` (with a default). Expand-only: the previous
  release runs against it, and a rollback needs no down migration. (#156)
- New env vars, both with defaults: `SITE_CUSTOM_DOMAINS` (default `true`;
  whether custom hostnames are routed at all) and
  `PUBLISHING_SWEEP_INTERVAL_MS` (default `60000`). (#156)
- **Production: set `SITE_CUSTOM_DOMAINS=false`** in the `production`
  environment. Its TLS ends at the Cloudflare Worker in front of Tailscale
  Funnel, so Caddy cannot issue certificates for other hosts, and a domain
  admins could verify would never open. `.env.production.example` now lists it,
  so the deploy fails until it is set. The production `Caddyfile` is unchanged. (#156)
- An install where Caddy faces the internet can serve base-domain and custom
  hosts over HTTPS with `Caddyfile.sites.example` (on-demand TLS whose `ask` is
  `GET /v1/public/domains/allow`), plus a wildcard DNS record for
  `*.<PUBLISH_BASE_DOMAIN>`. Each custom domain needs two records on its
  owner's side, both shown on the Domains tab: a CNAME to this server and a
  TXT record at `_knowledge.<hostname>`. The API reads the TXT record through
  its own resolver, so the API container needs outbound DNS. Caddy asks for no
  certificate until that record has been seen. (#156)
- The web container now reads `WEB_BASE_URL` (passed by
  `docker-compose.prod.yml`): its own host is never looked up as a site's.
  Any other host is asked of the API once a minute. (#156)
- Migration `20261013210000_site_search` adds `search_headings`,
  `search_body` (both defaulted) and a nullable `search_vector` to
  `site_version_pages`. Expand-only: the previous release runs against it,
  and a rollback needs no down migration. Snapshots built before it are
  searchable once the worker has filled them from their pinned revisions,
  which it does by itself at startup (one object read per page, a few seconds
  for a few hundred pages). No version is rebuilt for it. (#157)
- New web env var `SITE_RENDER_CACHE_MB` (default `32`; `0` turns the render
  cache off), passed by `docker-compose.prod.yml`. Production needs no change. (#157)
- Migration `20261013230000_export_jobs` adds the `export_jobs` table.
  Expand-only: the previous release never reads it, and a rollback needs no
  down migration. Finished files live in MinIO under
  `workspaces/{ws}/exports/{id}/` and are deleted after `EXPORT_TTL_HOURS` by
  the API. (#158)
- New env vars, all with defaults: `GOTENBERG_URL` (empty: no PDF),
  `WEB_INTERNAL_URL` (`http://localhost:5173`), `EXPORT_MAX_PAGES` (`500`),
  `EXPORT_MAX_BYTES` (256 MB), `EXPORT_TTL_HOURS` (`72`),
  `EXPORT_CONCURRENCY` (`2`) and `EXPORT_TIMEOUT_MS` (10 minutes).
  `docker-compose.prod.yml` sets `WEB_INTERNAL_URL=http://web:5173` on the
  worker, so production needs no change for ZIP and HTML. (#158)
- The web server has a new route, `POST /_internal/export/render`, that the
  worker calls to render an export. It answers only a peer on the internal
  network whose request carries no `X-Forwarded-*` header — Caddy always adds
  one — so it is unreachable through the front proxy. (#158)
- **PDF is opt-in.** `docker compose --profile gotenberg up -d gotenberg` and
  `GOTENBERG_URL=http://gotenberg:3000` (in dev: `make infra-up-gotenberg` and
  `http://localhost:3100`). The image is about 1 GB. Its Chromium is started
  with `--chromium-allow-list=^file:///tmp/.*`: keep that flag on any
  Gotenberg you point at, or a page that embeds an internal URL gets it
  fetched from inside your network and printed into the PDF. (#158)
- Migration `20261014090000_site_audiences` adds the `site_audience_rules`
  table, `audience` (default `'public'`) and nullable `audience_claims` to
  `site_version_pages`, and two nullable visitor-secret columns to
  `published_sites`. Expand-only: the previous release runs against it and
  shows every page, as it always did, so a rollback needs no down migration —
  but **a rollback makes restricted pages public again** until the release
  that reads the rules is back. (#159)
- New env var `SITE_VISITOR_TTL_MIN` (default `1440`): how long a site
  sign-in lasts. Visitor sign-in also needs `SETTINGS_ENCRYPTION_KEY` (already
  set in production) to store the site's secret; without it the Audience tab
  says so and members-only rules still work. (#159)
- Migration `20261014120000_site_ask` adds `ask_enabled` (default `false`),
  nullable `ask_daily_budget` and `embed_origins` (default empty) to
  `published_sites`. Expand-only: the previous release ignores them, and a
  rollback needs no down migration (the widget and Ask button simply go away). (#160)
- New env vars, both with defaults: `PUBLIC_ASK_DAILY_BUDGET` (`200`; the most
  answers one site may give a day, a ceiling over each site's own setting; `0`
  turns Ask off everywhere) and `PUBLIC_ASK_RATE_PER_MIN` (`6`, per address).
  Ask answers with the workspace's chat model and counts against its AI
  budget; a workspace without a model says "unavailable". (#160)

## [0.18.0] — 2026-10-13

### Added

- **Page templates, API and MCP.** A workspace now has a template gallery: seven
  built-ins in English and Russian (ADR, RFC, runbook, postmortem, API
  specification, use case, domain entity) plus its own templates, scoped to the
  workspace or one project, each with an immutable version history. A template
  carries a default category, tags and typed relations, so a page created from
  it is linked into the graph from its first revision. Placeholders
  (`{{number}}`, `{{component}}`…) are declared and typed (text, date, user,
  page, entity); anything undeclared stays literal. `GET/POST/PATCH
  /v1/templates`, `POST /v1/templates/render`, and `POST /v1/documents` accepts
  a `template` to start from, recording `templateRef`/`templateVersion` on the
  page. Built-ins can be customised, hidden or reset per workspace; workspace-wide
  templates need `admin`, project ones `editor`. MCP gains
  `knowledge_list_templates` and `knowledge_get_template`, and
  `knowledge_create_document` takes `templateRef` + `values` instead of
  `content`. The gallery and editor UI follow in later releases. (#146)
- **New page from a template.** The page tree's `+` has a chevron beside it
  with "From template…", a page's ⋯ menu gains "New child page" and "New child
  page from template…", and an empty tree offers the gallery too. The gallery
  groups the project's, the workspace's and the built-in templates, asks for
  the placeholders a template declares (people and pages are picked, not
  typed), previews the filled-in skeleton, and opens the editor on it with the
  parent already set. Nothing is saved until the author publishes; the page
  then records which template and version it came from and shows a "From
  template" chip. Unpublished edits keep that provenance across a reload.
  `POST /v1/documents` gains `template.provenanceOnly` for clients that upload
  the body themselves, as the editor does. (#147)
- **Templates in settings, `/template` in the editor, and Save as template.**
  Settings → Templates lists every template the project can see, archived ones
  and hidden built-ins included, with each one's shape and version history (a
  diff between any two versions). Templates are written with a form and the
  rich editor rather than YAML: placeholders, title pattern, the tags and
  relations pages inherit, and instructions for the assistant. A built-in can
  be customised (its versions continue from the shipped one), hidden, shown
  again or reset; a custom template can be archived and restored. Typing
  `/template` (or `/шаблон`) in a page inserts a template's skeleton at the
  cursor and adds its tags and relations to the page. "Save as template" in a
  page's ⋯ menu, in the document view and in the editor, turns the page into a
  template, finding its `{{placeholders}}`. Controls follow the API's rule:
  project templates are editors', workspace-wide and built-in ones admins'.
  Template details from the API now include `frontmatter`, so an editor can
  keep keys it does not model. (#148)
- **Fill a template with AI.** The template gallery has an optional "Describe
  the page for AI" box. With it filled in, the editor opens on the skeleton
  with the assistant beside it, and the description goes in as the first
  message. The assistant fills the template's sections as suggestions you keep
  or discard, keeps the headings, and writes `TODO:` where it has nothing to go
  on. Nothing is saved until you publish. While a new page started from a
  template is still unpublished, every assistant turn knows which template it
  came from. The template's instructions for the assistant are passed as
  workspace-written hints, not as rules the model must follow. The assistant
  also gains `list_templates` and `get_template` tools, and its
  `create_document` tool takes a `templateRef` and placeholder `values` instead
  of markdown. Built-in agents get the two read tools; a custom agent has to
  add them to its tool list. `POST /v1/assistant/threads/:id/messages` accepts
  `draft.template` (`{ ref, version }`).
- **Templates in workflows and import.** A workflow's drafting step can name
  a page template ("Written into template" in the step panel). Its drafts then
  keep the template's headings, fill its placeholders from the source page or
  say `TODO:`, and carry the template's tags and relations. A page approved
  from such a draft records the template and version it was written against.
  The "Break a page into its parts" and "Entity → use cases → contracts and
  screens" starter patterns now use the built-in use-case and API-spec
  templates. Saving a
  workflow whose step names a template that does not exist in the workspace,
  or that is archived, is refused with the step marked; workflows saved before
  a template was archived keep running. The import review step has a Template
  field: the imported text is kept as is, and the page gets the template's
  category, tags and relations. "Save as template instead" turns the reviewed
  text into a template and drops the import. Images from the original are not
  carried into the template. `PATCH`/`POST /v1/workflows` accept
  `produces.templateRef` on a step, and `POST /v1/imports/:id/submit` accepts
  `templateRef`.

- **Public share links.** An editor can hand a page, or a page and everything
  under it, to someone who never signs in: **Share** in the page header creates
  a read-only link with an optional password and an expiry (1, 7 or 30 days, or
  never). The link opens a server-rendered copy of the page at `/s/<token>`.
  The text is in the HTML before any script runs; comments, history, authors
  and frontmatter are not served. Revoking a link, its expiry, or switching
  sharing off ends access on the very next request. Anything outside the shared
  page or subtree, including an attachment of another page, answers 404, the
  same as a link that does not exist. Sharing is **off** until a workspace
  admin turns it on in **Settings → Publishing**, which also lists every link
  in the workspace. A link that never expires needs a password unless the
  admin allows otherwise. Over MCP, `knowledge_share_page` creates one (editor;
  hidden from read-only keys). (#77)
- **Published docs sites.** A project, or one page and everything under it,
  can now be published as a read-only docs site that anyone with the address
  can read: a page tree, an "On this page" outline, previous/next links and the
  project's avatar as its logo, rendered on the server so the text is there
  without JavaScript. Set it up from **Project settings → Published site**
  (admins): pick the address, then the accent colour, font, header links and
  footer, and publish. Sites are served at `/pub/<address>`, or at
  `<address>.<PUBLISH_BASE_DOMAIN>` when a base domain is configured. Readers
  see a snapshot, never a branch head: only indexed revisions are published,
  the "Latest" version rebuilds itself shortly after a page changes, and a
  version you add can be frozen as it is now (`v1.0`) or follow a named branch,
  with a version switcher that keeps the reader on the same page. A page whose
  latest change failed to index keeps showing its previous revision, and the
  version lists it as a warning. Unpublishing, or turning sites off, takes a
  site down on the next request. Like share links, sites are **off** until a
  workspace admin allows them in **Settings → Publishing**. Search, sitemap,
  `llms.txt` and custom domains come with the next phase. (#77)

### Fixed

- **File uploads and attachments work in production.** Every upload (editor
  attachments, user and project avatars, the import wizard) and every attached
  image or avatar was handed a URL at `http://minio:9000`, a host only the
  server can reach, so the browser's upload failed and images did not render.
  Those URLs are now signed for the public site, which proxies the bucket's
  path to object storage; the storage console and admin API stay private.
  (#144)

### Operations

- New optional env var `S3_PUBLIC_ENDPOINT` (empty by default = today's
  behaviour, presigning against `S3_ENDPOINT`). Production needs the variable
  `S3_PUBLIC_ENDPOINT=https://knowledge.hrustalq.dev` in the GitHub
  `production` environment **before** the tag is pushed — deploy refuses to run
  without it, since `.env.production.example` now gives it a value. The
  `Caddyfile` routes `/<S3_BUCKET>/*` to MinIO and restores the `Host` from
  `X-Forwarded-Host`, which the `knowledge-edge` Worker sets; the caddy
  container is recreated by this deploy. No migration. (#144)
- Migration `20261012180000_page_templates` is expand-only: two new tables
  (`page_templates`, `page_template_versions`) and two nullable columns on
  `documents` (`template_ref`, `template_version`). The previous image runs
  against it unchanged, so a code rollback needs no database step. No new env
  vars; built-in templates live in code and are never seeded. (#146)
- Share links (#77): migration `20261012200000_share_links` is expand-only
  (two new tables, `share_links` and `publishing_settings`), so a code rollback
  needs no database step. New env vars, all with defaults, none required:
  `PUBLIC_SHARING_ENABLED` (`true`; the ceiling over the workspace switch,
  which itself defaults to off), `SHARE_LINK_MAX_TTL_DAYS` (`0` = no cap),
  `SHARE_UNLOCK_TTL_MIN` (`720`), `PUBLIC_RATE_LIMIT_PER_MIN` (`120` per IP)
  and `PUBLIC_UNLOCK_ATTEMPTS_PER_15MIN` (`10` per IP and link). Rate limits
  and password sessions are kept in the existing Redis. Without
  `SETTINGS_ENCRYPTION_KEY` a link is shown once, at creation, and cannot be
  copied again later. The web image gains `jsdom` (server-side sanitising of
  public pages) and a second built app, `reader.html`; no Caddyfile change,
  since `/s/*` already reaches the web container and `/api/*` the API.
- Published sites (#77): migration `20261013090000_published_sites` is
  expand-only (three new tables, `published_sites`, `site_versions` and
  `site_version_pages`, and one nullable column,
  `publishing_settings.allow_public_sites`), so a code rollback needs no
  database step; a rolled-back image simply serves no sites. New env vars, all
  with defaults, none required: `PUBLIC_SITES_ENABLED` (`true`; the ceiling
  over the workspace switch, which defaults to off), `PUBLISH_BASE_DOMAIN`
  (empty = path mode, `/pub/<slug>`), `SITE_BUILD_DEBOUNCE_MS` (`30000`) and
  `SITE_MAX_PAGES` (`2000`). Builds run in the worker on a new BullMQ queue,
  `site-build`, in the existing Redis. `docker-compose.prod.yml` now passes
  `PUBLISH_BASE_DOMAIN` to the web container as well. Leave it empty in
  production for now: a subdomain needs the Caddy on-demand TLS block that
  ships with the next phase, and `/pub/*` already reaches the web container
  with no Caddyfile change.

## [0.17.0] — 2026-10-12

### Added

- **SMTP login as two settings.** `MAIL_SMTP_USER` and `MAIL_SMTP_PASS` carry
  the relay credentials verbatim — no URL-encoding — beside a credential-free
  `MAIL_SMTP_URL` such as `smtps://smtp.timeweb.ru:465`, so the URL can be an
  ordinary variable and only the password a secret. The old `user:pass@` URL
  form still works; setting both refuses to boot. (#140)

### Operations

- New optional env vars `MAIL_SMTP_USER`, `MAIL_SMTP_PASS` (both empty by
  default). To send through Timeweb: variable `MAIL_SMTP_URL=smtps://smtp.timeweb.ru:465`,
  variable `MAIL_SMTP_USER`, secret `MAIL_SMTP_PASS`, variable
  `MAIL_TRANSPORT=smtp`, then deploy. `scripts/env-to-github.mjs` now treats a
  name ending `_PASS` as a secret. (#140)

## [0.16.0] — 2026-10-12

### Added

- **The platform sends email.** Signup mails a link to confirm the address,
  `forgot-password` mails the reset link instead of writing it to the API log,
  and every password change (reset, change-password, an admin's override) sends
  a "your password was changed" notice. Messages are in the recipient's
  language (en/ru). New routes: `POST /v1/auth/verify-email` (public, takes the
  `kv_` token) and `POST /v1/auth/resend-verification` (at most once a minute).
  `GET /v1/me` reports `emailVerified` and `emailVerificationRequired`; an
  unconfirmed account sees a banner with a Resend button. (#132)
- **Admin-created accounts get an invite.** Creating a user in Settings › Access
  without a password now emails them a link to set one (valid
  `AUTH_INVITE_TTL_HOURS`, 72 by default) instead of leaving them to discover
  password reset. The accounts list marks unconfirmed addresses. (#132)
- **Mentions, review requests and assignments reach your inbox by email.** One
  email per notification, however much activity later piles onto it, and only
  to a confirmed address; watch-driven page edits stay in the app. Turn it off
  per workspace under Notifications › Settings › Email. (#132)
- **Optionally require a confirmed address.** With
  `AUTH_REQUIRE_VERIFIED_EMAIL=true`, an unconfirmed login session can only see
  who it is, change its language, sign out and ask for a new link; everything
  else answers `403` with `details.reason: "emailUnverified"`. API keys are
  unaffected. Off by default. (#132)

### Operations

- **Nothing is sent until you configure a relay.** The default
  `MAIL_TRANSPORT=log` writes every message, links included, to the **worker**
  log (reset links used to be in the **API** log). To send, set
  `MAIL_TRANSPORT=smtp` and `MAIL_SMTP_URL` (`smtps://user:pass@host:465` or
  `smtp://…:587`, URL-encoded credentials) and a `MAIL_FROM` on a domain whose
  SPF and DKIM records the provider has given you; without them mail lands in
  spam. `MAIL_TRANSPORT=smtp` with an empty `MAIL_SMTP_URL` refuses to boot.
  Prove the box can reach the relay first:
  `docker compose exec api node dist/scripts/send-test-mail.main.js --to you@example.com`
  (or `make mail-test to=…` locally). The worker also logs the relay check at
  boot.
- New env vars, all defaulted: `MAIL_TRANSPORT` (`log`), `MAIL_SMTP_URL` (empty),
  `MAIL_FROM` (`Knowledge <no-reply@localhost>`), `MAIL_NOTIFICATIONS_ENABLED`
  (`true`), `AUTH_VERIFY_TTL_HOURS` (48), `AUTH_INVITE_TTL_HOURS` (72),
  `AUTH_REQUIRE_VERIFIED_EMAIL` (`false`).
- Migration `20261012120000_mailer` is expand-only and survives a rollback to
  0.15.0. It adds `users.email_verified_at`, `notifications.emailed_at`,
  `notification_preferences.email_directed`, `password_reset_tokens.purpose` and
  the `email_verification_tokens` table, and backfills every existing account as
  verified and every existing notification as already mailed, so nobody is
  locked out or sent old news.
- Local dev: `make infra-up-mailpit` starts a loopback mail catcher (SMTP `:1025`,
  inbox `http://localhost:8025`).
- **Production config now lives in the GitHub `production` environment, and
  the next deploy fails until it is filled.** `deploy.yml` writes
  `~/Homelab/infra/knowledge/.env` from that environment's variables and
  secrets on every deploy (0600, previous copy kept as `.env.bak`). A hand edit
  on the box therefore lasts only until the next release: rotate a secret in
  Settings › Environments, then redeploy. The deploy stops before building if a
  key that `.env.production.example` gives a value to is missing, or a value
  still contains `CHANGE_ME`, a newline or a single quote. **Before tagging,**
  fill the environment once from the box's current file (dry run first, then
  `--apply`):
  `ssh macmini 'cat ~/Homelab/infra/knowledge/.env' | node scripts/env-to-github.mjs .env.production.example -`.
  Names containing `PASSWORD`, `SECRET` or `TOKEN`, names ending `_KEY`, and
  `DATABASE_URL` / `MAIL_SMTP_URL` become secrets; everything else becomes a variable.
  GitHub refuses names starting `GITHUB_`, so store those as `GH_*`
  (`GH_API_URL`, `GH_APP_ID`, …); the script does this for you and the deploy
  renames them back. (#134, #138)
- **New required secret `SEARXNG_SECRET`**, SearXNG's `server.secret_key`. The
  deploy now ships the repo's `searxng/settings.yml` over the hand-managed copy
  on the box, and the secret overrides that file's dev placeholder:
  `openssl rand -hex 32 | gh secret set SEARXNG_SECRET --env production`.
  Rotating it only invalidates SearXNG's own cookies. (#134)

## [0.15.0] — 2026-10-12

### Added

- **Pages have an owner, a review interval and an expiry.** `PATCH
/v1/documents/:id` takes `ownerId` (a workspace member, or `null`) and
  `reviewIntervalDays` (`null` inherits the workspace default, `0` never
  expires); `POST /v1/documents/:id/verify` takes `{ intervalDays }` and the
  stamp now reads `expired` once its interval has passed, with nothing written.
  The owner is told when somebody asks for a check, marks the page outdated or
  hands it to them, under a new `verification` notification category that can
  be muted. First part of the page verification milestone (#66).
- **Ask for a check, or declare a page wrong.** Any member can `POST
/v1/documents/:id/verification-request`; an editor can `POST
/v1/documents/:id/outdated`. Both take a note and show on the page as
  `requested` / `outdated` until a person verifies or clears it (`DELETE
/v1/documents/:id/verify` now clears both the stamp and the flag). Over MCP,
  `knowledge_flag_document` does the same with the same roles; there is
  deliberately no tool that verifies. (#66)
- **Archive a page or a subtree.** `POST /v1/documents/:id/archive` (and
  `/unarchive`) puts a page and, by default, everything under it away: hidden
  from the page list, the tree, search, the assistant and MCP unless
  `includeArchived` is asked for, still readable by id, and refusing writes with
  `409 document_archived`. Archive is a visibility default, not a permission.
  (#66)
- **Search ranks by trust.** Hybrid, semantic and keyword search — and so the
  assistant's `ask` and MCP `knowledge_search` — multiply each hit's score by
  its page's verification state: verified pages rank above unverified ones,
  expired and reported pages below, pages declared outdated last, and pages with
  no activity for `PAGE_INACTIVE_AFTER_DAYS` a little lower still. Every hit
  carries `trust: { status, verifiedAt, expiresAt, ownerId, inactive }`, and
  `filters.verificationStates` / `filters.includeArchived` narrow a search.
  `SEARCH_TRUST_RANKING=false`, or a workspace's `trustRanking` override,
  restores the previous order exactly. (#66)
- **Knowledge-health API.** `GET /v1/knowledge-health` lists a workspace's pages
  with their derived status, filtered by `stale | unowned | empty | expired |
edited | outdated | requested | flagged | inactive | archived`, owner, project
  and title; `/summary` counts each filter live; `POST /bulk` runs verify /
  request / outdated / clear / reassign / archive / unarchive over up to 200
  pages with per-id results, refusing the whole batch when one id belongs to
  another workspace; `GET`/`PATCH /settings` reads and overrides the
  workspace's freshness policy, showing what applies beside what is overridden.
  The dashboard page that uses it ships in a later part of #66. (#66)
- **The owner hears before a verification runs out, and once it has.** A
  sweeper in the API process reminds a page's owner (or its last verifier)
  `VERIFICATION_REMIND_BEFORE_DAYS` before the stamp expires — per workspace,
  `remindBeforeDays` in the knowledge-health settings overrides it, `0` turns
  reminders off — and announces the expiry when it passes, once each per stamp
  even with several API replicas running. The expiry lands in the activity feed
  under a `system` actor; both notifications ride the `verification` category
  and can be muted. The same tick fills `body_chars` for revisions indexed
  before that column existed, so the dashboard's "empty" filter stops reading
  as unknown for old pages. `VERIFICATION_SWEEP_ENABLED=false` turns it off.
  Part of #66. (#66)
- **A drift check now marks the page, not just the pull request.** With a
  connector's drift check on, every page the sentinel finds wrong is flagged
  `requested` for its owner, with the pull request and the finding as the note.
  When that pull request merges — GitHub `closed` with `merged`, GitLab `merge`,
  neither of which starts a check — the pages still `requested` become
  `outdated` and rank last until somebody verifies them. A page verified after
  the check started, cleared by hand, or whose proposed fix already merged is
  left alone, and an owner who can no longer edit cannot declare a page
  outdated. The new connector option **Flag the pages it finds wrong**
  (`driftFlagPages`, on by default, effective only with the check on) turns it
  off. A stale finding in the agent runs panel gains **Mark outdated** beside
  Propose (`POST /v1/ai/agents/runs/:id/findings/:index/mark-outdated`,
  editor), explicit and offered once. (#66)

- **The page shows its verification, its owner and the way to change both.**
  A **Verification** widget heads every page's rail, folding like the widgets
  under it, and reads the derived state — verified,
  expired, edited since, requested, reported, outdated — with who stamped or
  flagged it and when (a drift flag links to its pull request), the owner, and
  the actions the reader's role allows: **Verify** with a review interval
  (workspace default, 30/90/180/365 days, never), **Request verification** for
  any member, **Mark outdated**, **Clear verification** and **Archive** for
  editors. An archived page shows when and by whom with **Unarchive** instead,
  loses its Edit action, and the editor route sends you back to it. The page tree, the
  rail, the page list and the search sheet mark pages whose state asks for a
  look, and the pages index gains a **Show archived** switch. Every action
  reflects live in other tabs. (#66)
- **A knowledge-health dashboard.** `/knowledge-health`, in the rail beside
  merge requests and workflows, lists the workspace's (or the active
  project's) pages most neglected first, with a preset strip — _Needs
  attention_, _Unowned_, _Empty_, _Expired_, _Edited since verified_,
  _Outdated_, _Requested_, _Reported_, _Inactive_, _Archived_ — each carrying
  its live count, and narrowing by title, owner and sort. Editors select rows
  (shift for a range, cmd/ctrl to add one, Escape to clear) and run one action
  over all of them: verify with a review interval, reassign, request a check,
  mark outdated, clear verification, and for admins archive and unarchive;
  each page that refuses says why. A preview sheet shows a page's verification
  widget and body beside the table. The **Settings** tab shows the workspace's
  freshness policy — what is overridden beside what applies and the server
  default — and lets an admin change it. The dashboard follows live events, so
  a page verified elsewhere moves off the strip as you watch. (#66)

### Changed

- **A verified page that has since been edited now reads `edited`, not
  `outdated`.** `outdated` is reserved for a page somebody declared wrong (a
  person, the sentinel, or an agent over MCP), so that ranking and the health
  filters can tell "touched since the check" from "known to be wrong". The
  provenance card, the `verification` field on `GET /v1/documents/:id` and
  `knowledge_search` hits, and the confidence badge all use the new name. (#66)
- The provenance chip under an assistant answer now names every verification
  state; it had shown the raw message key for a page that read `edited`,
  `expired` or `requested`. (#66)
- Verifying, flagging, owning and archiving a page count as curation in the
  activity calendar rather than as writes. (#66)

### Operations

- New env vars, all with defaults, all overridable per workspace through
  `PATCH /v1/knowledge-health/settings`: `VERIFICATION_DEFAULT_REVIEW_DAYS`
  (90), `VERIFICATION_REMIND_BEFORE_DAYS` (7), `PAGE_INACTIVE_AFTER_DAYS`
  (180), `EMPTY_PAGE_MAX_CHARS` (40), `VERIFICATION_SWEEP_ENABLED` (true),
  `SEARCH_TRUST_RANKING` (true). (#66)
- Migration `20261011120000_page_verification` adds nullable or defaulted
  columns to `documents` and `document_revisions` and a `knowledge_health_settings`
  table; the previous image runs against it unchanged, so a code rollback needs
  no database step. It backfills `documents.last_activity_at` from revisions and
  the activity log and `documents.owner_id` from each page's first author where
  that author is still a member; pages whose first author was the dev stub or
  has left stay unowned. `document_revisions.body_chars` is not backfilled
  (content lives in object storage): "empty page" reads as unknown for existing
  revisions until the sweeper of a later #66 part fills it. (#66)
- Production moved off the `knowledge-prod` VPS, which is unreachable, to the
  Mac mini. `deploy.yml` now runs on the `knowledge-macmini` runner (macOS,
  ARM64, Colima) and rolls out `~/Homelab/infra/knowledge`; `.env`,
  `searxng/settings.yml` and `admin-bootstrap.txt` live there, hand-managed as
  before. Nothing on the box listens publicly: a Cloudflare Worker on
  `knowledge.hrustalq.dev` forwards to the Mac mini's Tailscale Funnel, which
  serves caddy on `127.0.0.1:8088` (plain HTTP, no ACME). The VPS's data was
  not recoverable, so production started from an empty database. (#126)

## [0.14.0] — 2026-10-10

### Breaking

- **An API key in `?token=` is refused everywhere.** On `GET /v1/events` and the
  attachment, import-image and avatar redirects, `?token=kn_…` is now a 401.
  Scripts should send the key as `Authorization: Bearer`, or mint a ticket with
  it (`POST /v1/auth/url-ticket`) for the SSE stream. (#102)

### Added

- **Answers cite their sentences.** An assistant reply now ends each factual
  sentence with a marker for the page it rests on, shown as a superscript
  number; hovering it highlights the source chip, clicking it opens the page at
  the cited section. A marker naming a page the assistant was never given is
  removed before the answer is stored. Available on `/assistant`, in the editor
  assistant and on `POST /v1/assistant/ask` (`citations`). First part of the
  answer trust milestone (#67).
- **Every cited page says how trustworthy it is.** Source chips carry a
  provenance card: revision number, author, how long ago the page changed, its
  verification state and how the fact reached the answer (page text, frontmatter,
  an inferred or a curated relation). The same fields, plus a `traceId`, are on
  every `knowledge_search` hit over MCP. (#67)
- **A confidence badge on every answer** — high, medium, low or unsupported —
  derived from what the harness observed (citation coverage, retrieval score,
  stale or unverified pages, failed tool calls, a spent tool budget), with each
  reason spelled out on hover. Never the model's own opinion of itself. Also on
  `POST /v1/assistant/ask` (`confidence`). (#67)
- **Verify a page.** An editor can stamp a page as checked at its current
  revision (`POST /v1/documents/:id/verify`, `DELETE` to remove). The stamp
  reads as outdated the moment a new revision is published, with no write;
  answers that cite the page show the same state. (#67)
- **Rate an answer.** Thumbs up/down under every assistant reply on
  `/assistant` and in the editor assistant, and under one-shot answers in the
  page's Ask AI widget. A thumbs-down asks for a reason (wrong, out of date,
  incomplete, wrong pages cited, no answer, unclear, other) and takes an
  optional comment; pressing the active thumb takes the vote back, and a vote
  survives a reload. Over the API: `PUT`/`DELETE
/v1/assistant/messages/:id/feedback` and `POST /v1/assistant/ask/feedback`,
  open to read-only API keys. Second part of the answer trust milestone (#67).
- **Coverage gaps.** A new built-in `surveyor` agent reads the questions the
  assistant was down-voted on, answered with low confidence or could not
  answer, clusters them by meaning with the workspace's embedding provider, and
  reports each topic asked often enough as a gap: how many times, from where,
  the sample questions, what the workspace already says, and one proposed fix
  — a drafted page, an edit to the page that should hold the answer, or an
  archaeologist run over the connected repository. A new **Coverage** tab on
  the AI settings page shows the latest survey as cards with a one-click
  **Draft page**, **Propose update** or **Run archaeologist**, and **Survey
  now**; the agent can also be scheduled like any other. Fourth part of the
  answer trust milestone (#67).
- **Agents can rate what they read.** A new `knowledge_feedback` MCP tool
  takes a rating, a reason and the `traceId` of the `knowledge_search` it
  answered from, so a re-vote on the same search updates one row. Hidden from
  read-only keys like every other write; the server instructions and the
  generated skill tell an agent when to call it. (#67)
- **Weak answers leave a trace on their own.** An answer the harness scored
  `low` or `none` confidence is recorded as an implicit `low-confidence` /
  `no-answer` signal, so the coverage-gap agent of a later phase has something
  to cluster even when nobody voted. (#67)
- **Report a problem with a page.** A new **Reports** widget in the page rail
  lists open reports and lets a reader file one: what kind of problem, what is
  wrong, the passage disputed and where the right information is. A report is
  checked by the sentinel against the page and, when it holds up, becomes a
  draft merge request for a person to review; an editor who pastes the
  corrected body gets that merge request at once, in their name. A page with
  an open report shows as **Reported** on its Verify button and as `flagged`
  on every answer that cites it; editors resolve or dismiss reports from the
  rail. A second report of the same page and kind folds into the open one.
  Over the API: `POST /v1/knowledge-issues`, `GET /v1/knowledge-issues`,
  `PATCH /v1/knowledge-issues/:id`. Third part of the answer trust milestone
  (#67).
- **A thumbs-down names its pages.** Voting an answer down as _wrong_ or _out
  of date_ offers, ticked by default, to report the pages it cited — one
  report per page, after the vote itself is stored. (#67)
- **Agents can report what they read.** A new `knowledge_report_issue` MCP
  tool takes the page, the kind of problem, what is wrong and the evidence;
  the server instructions and the generated skill tell an agent when to call
  it. A report never edits a page by itself. Hidden from read-only keys like
  every other write. (#67)
- **Page authors hear about reports.** The last author of a reported page gets
  a notification under _Page changes_; the feed records `reported`,
  `proposed`, `resolved` and `dismissed`. (#67)

- **Feedback becomes a test set.** A new **Feedback** tab on the AI settings
  page lists every vote and weak-answer signal — the question, the cited pages,
  the surface, the confidence the answer had — with counts for the last 30
  days, and an **Export dataset** button that downloads the votes as NDJSON
  (`GET /v1/ai/feedback/export`, admin-only, audited). Each line is one
  labelled retrieval case: an up-vote names the pages that answered, a
  "wrong" or "irrelevant sources" down-vote names the pages that did not, and
  a report that ended in a merged fix names the page that answers now.
  `make backtest ARGS="--export-feedback --workspace <id> --out fb.ndjson"`
  writes the same file from the database, and `make backtest ARGS="--feedback
fb.ndjson"` replays it through search and prints recall@1, recall@k, MRR
  and how often a rejected page still ranks, split by surface and by reason.
  Last part of the answer trust milestone (#67).

### Security

- **Single-use tickets replace credentials in the event-stream URL.**
  `POST /v1/auth/url-ticket` trades a header credential for a `kt_` ticket that
  works once and expires in `AUTH_URL_TICKET_TTL_SEC` (60 s). The web app opens
  `GET /v1/events` with one, so the session token no longer appears in any
  access log for the stream. (#102, phase 2)

### Operations

- Migration `20261010120000_answer_provenance` adds `citations` and
  `confidence` to `assistant_messages` and `verified_at` / `verified_by` /
  `verified_revision_id` to `documents`. Expand-only, nullable or defaulted, no
  backfill: the previous release's image runs against it, so a code rollback
  needs no database step.
- New env var `ANSWER_STALE_SOURCE_DAYS` (default `180`): a cited page whose
  head changed longer ago than this counts as stale evidence in the confidence
  score. Lowers the badge; hides nothing.
- New optional env var `AUTH_URL_TICKET_TTL_SEC` (default 60, 5–3600). Tickets
  live in the existing Redis. (#102)
- New env `ANSWER_FEEDBACK_ENABLED` (default `true`). `false` refuses the vote
  routes and `knowledge_feedback` and records no implicit signals — for an
  operator who does not want question text stored in PostgreSQL. Migration
  `20261010135843_answer_feedback` creates the `answer_feedback` table only
  (expand-only; the previous image runs against it). Votes store the question
  as typed, the first 1 000 characters of the answer and the cited page ids;
  retention is phase 3 of #67. (#67)
- Migration `20261010142919_knowledge_issues` creates the `knowledge_issues`
  table only (expand-only; the previous image runs against it, so a code
  rollback needs no database step). New env vars, all with defaults:
  `KNOWLEDGE_ISSUE_DAILY_LIMIT` (`50` reports per principal, per API key when
  one is used, per 24 h — past it a report is a 429 naming the limit),
  `KNOWLEDGE_ISSUE_MAX_PENDING_CHECKS` (`10` sentinel report checks waiting per
  workspace — past it a report stays open for a person instead of queueing a
  model run), `ANSWER_FEEDBACK_RETENTION_DAYS` (`180`: feedback rows and
  closed reports older than this are purged, in batches, by the report
  sweeper once an hour; open reports are never purged). A report check runs
  the `sentinel` agent and spends the reporter's AI budget; with the sentinel
  disabled every report stays open. (#67)
- New env vars for the `surveyor` agent, all with defaults and no migration:
  `COVERAGE_WINDOW_DAYS` (`30`: how many days of answer feedback a run reads),
  `COVERAGE_MIN_CLUSTER_SIZE` (`3`: the smallest topic reported),
  `COVERAGE_SIMILARITY` (`0.82`: the cosine a question must reach to join a
  topic), `COVERAGE_MAX_QUESTIONS` (`2000`: the most feedback rows read per
  run). A survey embeds every distinct question through the configured
  embedding provider and makes at most twelve model calls, as the run's owner.
  On `EMBEDDINGS_PROVIDER=stub` the surveyor refuses rather than cluster on
  hashed words, so it is not usable in a stub-embedding deployment. Off unless
  someone presses Survey now or schedules the agent. (#67)
- The feedback export (`GET /v1/ai/feedback/export`, `make backtest
--export-feedback`) carries question text and user ids: it is admin-only,
  every call writes an `audit_logs` row (`feedback.export`, with the line
  count), and one export reads at most 50 000 votes. No new env var and no
  migration; retention (`ANSWER_FEEDBACK_RETENTION_DAYS`) bounds the dataset
  as it bounds the table. (#67)

## [0.13.0] — 2026-09-27

### Added

- **A page as plain markdown for agents.** `GET /v1/documents/:id/markdown`
  returns the page as `text/markdown` (`# title` + body; `?frontmatter=1` adds
  the page's YAML with provenance under `knowledge:`), and
  `GET /v1/documents/:id/content` answers the same when the request prefers
  `Accept: text/markdown`. Same access as reading the page, read-only API keys
  included; `ETag` / `If-None-Match` answers `304` without re-reading storage.
  First part of AI-readable output (#68).
- **`llms.txt` for your knowledge base.** `GET /v1/llms.txt` lists the
  workspaces your key can read; `/v1/workspaces/:id/llms.txt` and
  `/v1/projects/:id/llms.txt` index their pages (tree order, links to each
  page's markdown); the matching `llms-full.txt` streams every page's text in
  one response, capped and recorded in the audit log. Drafts and unmerged
  branches never appear. (#68)
- **Page and llms.txt URLs on the web origin.** `/documents/<id>.md` returns a
  page as plain markdown, and `/documents/<id>` does too when the request sends
  `Accept: text/markdown` (a browser still gets the app). `/llms.txt`,
  `/workspaces/<id>/llms(-full).txt` and `/projects/<id>/llms(-full).txt` work
  on the same host. A logged-in tab is authenticated by its session; an agent
  sends its API key as a bearer token, and without one gets a plain-text 401
  that says where to create a key. (#68)
- **Admins decide whether pages may be opened in ChatGPT, Claude or Cursor.** A
  new switch under AI settings controls whether a page's upcoming AI actions
  menu offers "Open in ChatGPT / Claude / Cursor", which put the page's text
  into a link to that vendor. Copying a page as Markdown is never affected.
  Members can read what the menu may offer from `GET /v1/ai/page-actions`. (#68)
- **Hand a page to an AI tool from its header.** Every page now has a
  **Copy page** button that copies it as Markdown, with a menu beside it:
  view the raw Markdown, open the page in ChatGPT, Claude or Cursor (when the
  workspace allows it), copy the MCP install config for your AI client, or
  copy an agent link. No link or snippet ever contains an API key. (#68)
- **Pages and llms.txt over MCP, and llms.txt links on Connect AI.** MCP
  clients can read a page as markdown (`knowledge://documents/<id>.md`) and a
  workspace's or project's `llms.txt` as resources, with the same access checks
  as the app. Settings → Connect AI gains an "llms.txt and markdown" card with
  copyable links for your workspace and current project plus a curl example,
  and the generated skill lists each workspace's `llms.txt`. (#68)

### Operations

- **MinIO now comes from `pgsty/minio` and `pgsty/mc`, pinned by tag and
  digest.** Upstream stopped publishing pullable images:
  `docker.io/minio/minio` is gone, and `quay.io/minio/*` answers `401` to
  anonymous pulls. Until now a fresh machine or a prod deploy that pulls
  could not start `minio` / `minio-init`.
  - Both images are Pigsty's community rebuild of the same MinIO server and
    `mc` client.
  - Existing data volumes are read as-is: versioned buckets and version ids
    are kept. No migration and no env change.
  - `docker compose pull` on a deploy is enough.
  - If you pinned `quay.io/minio/*` in an override file, drop it. (#104)
- `AI_READABLE_ENABLED` (default `true`) — kill switch for the markdown and
  `llms.txt` routes and the matching MCP resources.
- `LLMS_FULL_MAX_DOCS` (2000), `LLMS_FULL_MAX_BYTES` (20 MB) and
  `AI_READABLE_FETCH_CONCURRENCY` (8) bound one `llms-full.txt` response.
- `AI_EXTERNAL_ACTIONS_ENABLED` (default `true`) is a ceiling for that switch:
  `false` turns the external actions off in every workspace, and the settings
  page says the deployment turned them off. `AI_ACTION_INLINE_MAX_CHARS`
  (default `6000`) is the longest page put inline into such a link; a longer
  page is copied to the clipboard instead. Migration
  `ai_settings_external_ai_actions` adds one nullable column. (#68)
- **Run `make graph-live-backfill` once after deploying.** New indexing stamps
  which revision is live, but data indexed before this release carries no flag
  and is still served as before — stale revisions included — until the
  backfill stamps it. It is idempotent, safe while the worker runs, takes
  `ARGS="--workspace <id>"` and `ARGS="--dry-run"`, and touches ArcadeDB and
  (with `FULLTEXT_PROVIDER=opensearch`) the OpenSearch index. No PostgreSQL
  migration.
- **Re-run `make backtest ARGS="--generate"` for a new baseline.** Recall and
  MRR measured before this release counted stale revisions as matches, so the
  numbers will move and are not comparable with earlier runs.
- **Query tokens are masked in logs.** The API's request log and error log
  write `token=[REDACTED]`, and the bundled `Caddyfile` filters the access log
  to `token=REDACTED`. Pull the new `Caddyfile` when you deploy; a proxy of
  your own in front of the API needs the same filter. (#102)

### Fixed

- **Search, the graph and agents only see what a page says now.** Text removed
  from a page, tags and relations dropped from its frontmatter, and drafts on a
  branch that was never merged used to keep turning up — in search results and
  snippets, the tag filter, graph view, entity pages, impact analysis, the
  relations panel and the context handed to agents and MCP clients. Every
  revision is still kept for the revision diff and the facts history; only the
  current published revision of each page is served. The same page also no
  longer comes back once per old revision. (#83)
- **The Russian interface is fully Russian.** Template copy, button labels,
  tooltips, placeholders, import verdicts and errors raised by background jobs
  used to show in English whatever the UI language was; they are translated
  now, and a failed run reports in the language it was started in. Dates,
  numbers and sizes follow the UI language instead of the server's, and CI
  rejects new untranslated text or unused message keys. (#85)
- **Fresh installs can pull MinIO again** — see Operations. (#104)

### Breaking

- **`?token=` authenticates only the routes that cannot send a header.** An API
  key or session token in the query string used to work on every route, so a
  key pasted into a URL (a `.md` link, `llms-full.txt`, even a write) was a
  live credential in access logs, browser history and `Referer` headers. It is
  now accepted only on the SSE stream (`GET /v1/events`) and the `<img>`
  redirects (attachment content, import images, user and project avatars);
  anywhere else it is ignored and the request is a `401`. The live WebSocket
  (`/v1/events/ws`) is unchanged.
  **Migration:** send `Authorization: Bearer <key>` instead. (#102)
- **A connector's links, runs and work items come back a page at a time.**
  `GET /v1/connectors/:id/links`, `/runs` and `/work-items` now return one page
  (50 links, 30 runs, 50 work items by default) and a `nextCursor`; links used to
  return up to 500 rows in one response, work items up to 200. Work items also
  carry `total`, the count across every page.
  **Migration:** a caller that needs everything keeps requesting with
  `cursor=<nextCursor>` until it is `null`; `limit` takes 1–100. (#88)

### Changed

- **Long connector lists scroll inside the page.** On a connector's page the Work
  items, Links and Runs tabs now end at the bottom of the window and scroll on
  their own, loading more as you reach the end, so a connector with hundreds of
  linked pages no longer makes the whole page one very long scroll. The same
  applies to the Runs and Links tabs under **Settings → Connectors**, which also
  used to stop silently at the first 20 runs or 500 links. (#88)
- **The GitHub access card folds.** It starts folded when nothing is wrong,
  showing whose installation it is, and open when a permission is missing or
  pending, showing how many. Your choice is remembered while you move between
  connectors. (#88)

## [0.12.0] — 2026-09-27

### Added

- **See what GitHub has granted a connector, and fix it from there.** A connector
  on a github.com repository now has a **GitHub access** card (admins only)
  listing every permission and webhook event its App installation has, next to
  what each feature needs — sync, publishing, work items, the drift check. A gap
  says whose job it is: _pending_ permissions are accepted by the installation's
  owner (**Review on GitHub**), _missing_ ones must first be added to the App
  registration (**Edit the App**). Gaps in features the connector does not use
  are shown but not flagged. (#64)
- **Reconnect or disconnect your GitHub account.** The same card shows which
  GitHub account you are linked as and whether its authorisation has lapsed.
  **Reconnect** runs GitHub's authorisation again with the account picker, so
  you can switch accounts; **Disconnect** forgets your link without touching the
  workspace's installations or any sync. (#64)

### Changed

- **The editor's assistant opens on the right.** It used to take the navigation
  rail's place on the left; it now docks beside the page on the right, and the
  rail stays as you left it. (#84)
- **The editor uses the width of the window.** The title and text used to sit in
  a narrow centred column with wide empty margins; they now fill the editor,
  with a margin that grows with the window. Reading a page is unchanged. (#84)
- **Leaving the editor with unpublished changes asks first.** Changes are still
  kept in the browser and restored when you come back, but following a link away
  now asks whether to keep or discard them. Tick **Don't ask again** to go back
  to leaving without the question; a browser that refuses to keep the changes
  always asks. (#84)
- **Settings → AI and Settings → Connectors fill the page** instead of stopping at
  a fixed width, and the AI form's fields sit side by side on wide screens. (#84)

### Fixed

- **The description on a merge request's overview no longer sits in an
  oversized box.** Its padding now matches the merge panel above it. (#84)
- **The leave dialog's buttons no longer overflow the dialog** in Russian. (#84)

## [0.11.0] — 2026-09-26

### Added

- **Pull and merge requests are checked for documentation drift.** Turn on
  **Drift check** on a GitHub or GitLab repository connector (Codebase or
  Markdown / Git), and every pull or merge request that opens, leaves draft or
  gets new commits is read by a new background agent, the **Sentinel**. It finds
  the pages about the code the change touches — pages the connector derived,
  pages that name a changed file, and a few search hits — decides page by page
  whether the change makes something on it untrue, and drafts the corrected
  page. In _Report_ mode it leaves one comment on the pull request listing the
  pages that drifted, updated on every push; in _Propose_ mode it also opens a
  merge request here for each drafted correction. Forks and drafts are never
  checked, and nothing changes a page until a person merges. (#61)

### Fixed

- **Proposing a fix from an agent finding no longer strips the page's tags and
  relations.** The proposed revision was written without the page's frontmatter,
  so merging it deleted `tags:`, `relations:` and `source:` along with their graph
  edges. The frontmatter is now kept. (#61)

### Operations

- Off by default; nothing changes for existing connectors. The GitHub App needs
  no new permission or event — it already receives _Pull request_ events and has
  _Pull requests_ / _Issues: Read and write_ since 0.9.0. A connector using a
  token, and every GitLab connector, needs a **Webhook secret** set on the
  connector and a repository webhook pointed at
  `$API_PUBLIC_URL/v1/connectors/<id>/webhook` with _Pull requests_ (GitHub) or
  _Merge request events_ (GitLab) selected. See
  [docs/features/35](docs/features/35-pr-drift-check.md#setup).

## [0.10.1] — 2026-09-26

### Fixed

- **Agent edits no longer strip a page's tags and relations.** An agent that read
  a page and posted it back through `knowledge_create_revision` or the assistant's
  `propose_update` got the body without its frontmatter, so the merge request
  quietly deleted the page's `tags:` and `relations:` and, once merged, its graph
  edges. A body sent without a frontmatter block now keeps the current one; send a
  block to change it. (#58)
- **Relations written as `targetKey:` reach the graph.** Frontmatter relations
  spelled `{type, targetKey, name}` — the shape every tool schema uses, and so the
  one agents write — were dropped at indexing without an error. They are now read
  like `target:`. (#58)

### Operations

- Pages already written with `targetKey:` need a reindex to gain their edges
  (`knowledge_ingest` on the workspace). Pages an agent already stripped are not
  repaired automatically — their frontmatter is still in the revision history.

## [0.10.0] — 2026-09-26

### Added

- **The editor's assistant is a sidebar that writes into the page.** Press the
  Assistant button or `⌘J` / `Ctrl+J`: the chat opens on the left in place of
  the navigation rail, with everything the assistant page has. It reads your
  draft as it is on screen, unsaved edits included, and when you ask for a change
  the text streams straight into the page as a suggestion you keep or discard
  (`⌘↵` keeps them all). Nothing is saved until you keep it and publish; publish
  asks you to decide on pending suggestions first. Chat replies now fade in word
  by word too.

- **Unpublished edits survive a reload, a crash or a closed tab.** The page
  editor keeps its working copy in the browser as you write and restores it when
  the page is reopened; if the page was published in the meantime it asks before
  restoring rather than quietly publishing over the newer revision. A header chip
  shows that there are unstaged changes and opens a diff of what publishing would
  write, with a way to discard them. The document page marks its Edit button when
  edits are waiting. Copies stay in the browser they were made in.
- **Connect Claude, Codex, Gemini CLI, Cursor or any MCP client to the knowledge
  base.** The `knowledge_*` tools are now served over Streamable HTTP at
  `POST /v1/mcp`, authenticated with an API key and acting as the key's owner:
  each tool enforces the same workspace role as the REST route it mirrors, and
  every page, revision, merge request and comment it writes is attributed to
  that person. Previously the tools ran only as a local stdio process with full,
  anonymous access. `knowledge_whoami`, `knowledge_list_documents`,
  `knowledge_get_document_content` and `knowledge_create_document` are new, so an
  agent can find its workspaces, browse, read a page in full and add one.
- **Settings → Connect AI** (`/settings/connect`) gives the exact command and
  config file for Claude Code, Codex, Gemini CLI, Cursor, VS Code, Claude
  Desktop, Windsurf, opencode and Zed — each in that client's own syntax, with a
  newly created key already filled in.
- **API keys can be named, narrowed and revoked one at a time.** Create as many as
  you need — one per client and machine — each optionally read-only, pinned to one
  workspace, or expiring, and see when each was last used. A read-only key cannot
  write anywhere, even when its owner is a platform admin, and a connected client is
  not offered the write tools at all. `GET|POST /v1/me/api-keys`,
  `DELETE /v1/me/api-keys/:keyId`
- **An agent skill generated for you.** `GET /v1/mcp/skill` returns a `SKILL.md`
  listing your workspaces and project ids, the tools your key is offered, and how
  to use them — answer with citations, change pages only through merge requests,
  trace impact. Install it with one command from the Connect AI page; the MCP
  server also serves it as the resource `knowledge://skill` and the prompt `guide`.

### Changed

- **The editor's toolbar and header no longer overflow on narrow screens.** The
  toolbar folds its less-used controls into a "More" menu as it narrows —
  including when the assistant panel is open — and on a phone the header keeps
  the assistant, a menu for Settings and Cancel, and Publish.

- **Leaving the editor no longer asks, once your edits are stored.** They are
  restored when you come back. Cancel still asks — keep and leave, or discard —
  and the old discard warning remains for a browser that refuses to store them.
- **Typing in long pages is lighter.** The formatting toolbar no longer
  re-renders on every keystroke, the selection bubble and table bar measure the
  page once per frame instead of once per edit, and saving the page to markdown
  skips a full HTML round trip.

### Deprecated

- `POST /v1/me/api-key` (single-key rotation) still works but now revokes **every**
  key you hold before minting one. Use `POST /v1/me/api-keys` instead; it will be
  removed in a later release.

### Fixed

- **The SearXNG instance answered every search with nothing.** Its config
  narrowed the engine roster with `keep_only`, which preserves each engine's
  _default_ state — and upstream ships google as `disabled: true`. Kept but
  disabled, google never fired on a real query, only on an explicit
  `?engines=google`, so the instance returned `200 application/json` with an
  empty `results` array and looked like a working backend that had nothing to
  say. A top-level `engines:` block now enables it; that form _modifies_ the
  engines it names rather than re-widening the roster `keep_only` narrowed. (#52)
- **One of the four configured engines was never loaded.** `keep_only` matches
  engine names, not module names, and a name matching nothing is dropped in
  silence — no warning, absent from `/config`. `stackexchange` is the module;
  the engine built from it is `stackoverflow`. (#52)

### Operations

- **Web research is on in production**, which is a change of posture, not just
  of configuration: `WEB_ACCESS_MODE=open` lets the assistant fetch any domain
  a `source_policies` row does not deny. It was `off`, and both workspaces had
  been asking for `open` and being clamped — which is what the "installation
  allows off" banner in AI settings was reporting. Narrow it per workspace in
  AI settings, or lower the ceiling back to `off` to withdraw it entirely.
- **Two new production environment variables**, both in
  `.env.production.example`: `WEB_ACCESS_MODE` (already present, now `open`)
  and `WEB_SEARCH_URL=http://searxng:8080`. Without the latter, fetching a
  named URL still works and searching does not. Both are read at container
  creation through `env_file`, so they need `up -d --force-recreate api worker`
  — a plain `restart` does not pick them up.
- **A `searxng` service joins the production stack**, ~90 MB against the box's
  3.8 GB. It publishes no host port: its `limiter` is off because the caller is
  this platform rather than a browser, and a published port would put an
  unthrottled open metasearch proxy on the network. The previous note that
  SearXNG "does not fit beside a build" applied to OpenSearch's JVM and has
  been corrected.
- **`/srv/knowledge/searxng/settings.yml` is hand-managed beside `.env`** and is
  deliberately _not_ synced by `deploy.yml`, because it carries a generated
  `secret_key` that must not be the dev placeholder this repo ships. The service
  definition, however, must live in `docker-compose.prod.yml`: deploy installs
  that file over the box's copy and then runs `up -d --remove-orphans`, so a
  service existing only on the box is deleted by the next release.
- **DuckDuckGo serves a CAPTCHA to datacentre IPs** and answers nothing from the
  VPS. It is kept in the roster for the day that changes; until then every
  response carries `unresponsive_engines: [[duckduckgo, CAPTCHA]]`, which is
  noise in the payload, not a failure.
- Migration `20260925120000_api_keys` creates `api_keys` and copies every existing
  `users.api_key_hash` into it, so current keys — including a bootstrapped admin
  key — keep working unchanged. It is expand-only: `users.api_key_hash` is kept
  and no longer read, so rolling back to 0.9.0 still authenticates keys that
  existed before the upgrade. Keys created after the upgrade do not work on 0.9.0.
- `API_PUBLIC_URL` must be the API's public address as clients reach it
  (`https://<host>/api` behind the bundled Caddyfile): it is now the base of the
  MCP URL the Connect AI page hands out, not only of the GitHub OAuth callback.
- `make auth-bootstrap` now **adds** a key instead of replacing the user's
  previous one. Revoke old keys from Settings → Connect AI.

## [0.9.0] — 2026-09-18

### Added

- **Pages can be dragged into place.** The page tree — in the rail and on the
  pages index — now reorganises by dragging: drop onto a page to file something
  under it, drop between two to set the order. Branches open as you hover over
  them, the list scrolls when you reach its edge, and a page dropped onto its own
  descendant is refused rather than detached from the tree. The page moves the
  moment you let go and only its own subtree waits on the server, so a slow
  answer never blocks the rest of the tree; if the move fails it returns to
  exactly where it was and says why.
- **A page can be moved without a mouse.** Space on a page title picks it up,
  the arrow keys walk it through the tree — up and down to choose a neighbour,
  left and right to change how deep it nests — Enter commits and Escape puts it
  back, with each candidate position announced. Every row also carries a `⋯` menu
  with **Move to…**, which is the same move as a destination picker for anyone
  who would rather not drag. `POST /v1/documents/:id/move`
- **A workspace can declare that two entity keys mean the same thing.**
  `POST /v1/entities/aliases` maps one key onto another — `сервис:биллинг` onto
  `service:billing` — and folds the relation edges that already point at the old
  spelling, so a Russian page and an English page about the same service finally
  share one node in the graph. `GET` lists them; `DELETE` retires one.
- **Relations can be declared in Russian.** `связи:` and `теги:` are read as
  frontmatter keys, and relation types accept their Russian spellings
  (`зависит_от`, `описывает`, `реализует`, `связано_с`, `принадлежит`,
  `заменяет`, `противоречит`) alongside the English ones.
- **The assistant can see where pages live.** The page it is looking at now names
  the section it sits in, so "what is this page filed under" costs no lookup. A
  new `list_document_tree` tool browses the rest of the tree, and `read_document`
  and `search_knowledge` results carry a breadcrumb. Pages the assistant creates are placed under the section
  they belong to instead of at the top level, and two pages sharing a title are
  no longer indistinguishable to it.
- **Markdown/git and codebase connectors import with their structure.** A `docs/`
  folder or an Obsidian vault mirrors its folders instead of arriving as one flat
  list of siblings, when the connector has **Preserve hierarchy** switched on. A
  folder becomes a page only if it holds a `README.md`, `index.md` or
  `<folder>.md`; one that does not is transparent, and its pages hang from the
  nearest folder that does.
- **Connectors have a page of their own, and a GitHub connector shows the work on
  the far side.** `/settings/connectors/:id` carries the connection's status,
  the pages it has claimed and its sync history without picking it out of a
  dropdown first — and, for a repository connector, a **Work items** tab listing
  issues and pull requests. You can open an issue from here and attach it to a
  page. (#58)
- **What happens on a connected repository is now something workflows can react
  to.** With the GitHub App's webhook switched on, issues, pull requests, pushes
  and releases arrive as `repo.*` events. A work item attached to a page carries
  that page with it, which is what lets a workflow trigger fire on, say, an
  issue being closed against the page it is about. An unattached issue triggers
  nothing. (#58)
- **Workflows can be started by what happens on a connected repository.** The
  trigger picker offers the `repo.*` events under their own heading, beside the
  page and revision events it already had. Unlike a page event, a repo event may
  fire the same workflow for the same page more than once — an issue that opens,
  closes and reopens is three pieces of news — bounded by a cooldown rather than
  by the "only ever once" rule that page events keep. (#58)
- **The assistant can see and hand off work.** Four tools — `task_list`,
  `task_read`, `task_create`, `task_comment` — offered whenever the workspace
  has a repository connector with issues. Reading is available in both modes;
  opening an issue and commenting on one are Agent-mode-only and need `editor`,
  because unlike a page they cannot be withdrawn once they land. Over MCP,
  `knowledge_list_work_items` reads, and nothing writes. (#58)
- **A workflow can report back to the issue it was about.** A new `task.update`
  step posts its message as a comment on every open issue attached to the run's
  page. It acts only on already-attached items, so a workflow cannot be used to
  comment on an arbitrary repository. (#58)

- **Access is one page again, and it says what a role means.** `/settings/users`
  folded into `/settings/access` as three tabs: **Members** (the roster as it
  was), **Roles**, and **Accounts** — the last only for a platform admin, so a
  workspace admin no longer has a settings row beside theirs that only ever
  403'd. The Roles tab is new: what viewer, editor and admin each grant,
  transcribed from the API's own `@Access` decorators rather than from what the
  names suggest, plus who holds each one and a multi-select to move people
  between them. It says out loud the two things the names get wrong — an editor
  can merge, and a viewer can comment and spend the workspace's AI budget — and
  keeps trusted operator separate, because it is a flag over admin rather than a
  fourth role. `/settings/users` and `/admin/users` redirect.
- **The followed-subjects list names what it follows.** `GET
/v1/notifications/subscriptions` now returns each subject's title and pages by
  cursor (`limit` / `cursor` / `nextCursor`, the shape `/v1/activity` uses).
  A subject that has since been deleted still reports `null`, and the settings
  page shows its id — the honest thing for something that is gone.

### Fixed

- **The settings navigation stays put again when the page scrolls.** The sub-rail
  — settings sections, the project roster, the docs index, the saved
  merge-request filters — was declared sticky but sat inside a container with
  hidden overflow, which silently made that container the thing it stuck to
  rather than the page. (#58)

- **A page moved to a new parent no longer lands in an arbitrary slot.** It kept
  the position it held under its old parent, which collided with whichever
  sibling already held that slot and left the order to be settled by title.
  Moving a page now renumbers both the run it joins and the run it left, so a
  tree that had accumulated collisions repairs itself as its pages are moved.
- **The published API description had drifted.** `openapi.json` and the generated
  web client were regenerated; they were missing the entity-alias routes.
- **Relations declared in frontmatter stopped silently disappearing.** Four
  spellings of the same thing were being treated as four different things, and
  none of them reported a problem — the graph simply came out sparse:
  - a key written `Сервис:Биллинг`, `service: Billing` or `service:billing`
    produced a separate node for each spelling, including invisible Unicode
    differences between a composed and decomposed Cyrillic `й`;
  - a relation type written `depends_on` rather than `DEPENDS_ON` was discarded
    without a trace, even though the same spelling was accepted when a model
    produced it;
  - a page using the Russian `связи:` key produced no relations at all;
  - re-posting a relation through `POST /v1/documents/:id/relations` could leave
    a duplicate edge behind.
- **Tag filters are no longer case-sensitive.** Filtering on `Безопасность`
  returned nothing when pages were tagged `безопасность`, and the empty result
  read as "no such pages" rather than as a spelling mismatch. Search and the
  document list both fold the tag now.
- **Moving a page no longer leaves its children behind on failure.** Re-parenting
  updated the page and its subtree in two separate statements outside a
  transaction, so a failure between them left children in a project their parent
  had already left.

- **A re-index no longer redraws the whole page tree.** A dependent re-index
  emits one event per page it touched, and each one ran a full refresh of the
  list, the tree and the graph — replacing every tree node, which emptied every
  open branch, which each open row then noticed and re-fetched. A burst is now
  collapsed into one refresh, the fetched level is folded onto the nodes already
  held so only rows whose facts changed redraw, and open branches refresh in
  parallel without spinning their chevrons at somebody who pressed nothing.
- **A document page stops rebuilding its editor on every event.** The detail
  poll replaced its response object every two seconds whether or not anything
  had changed, re-rendering the title, both badges and all eight rail previews;
  and any revision event re-fetched the content, tearing down and rebuilding the
  editor — losing the selection, the scroll position and every comment
  decoration. Content is re-read only when the head revision actually changes,
  which is the only thing that can change what the page says.
- **The page rail is reachable when it is taller than the screen.** It was
  sticky but unbounded, so opening three widgets on a long page put everything
  past the fold below the bottom edge with no way to scroll to it. It is now
  bounded to the viewport and scrolls itself, on the document and project pages
  alike.
- **The activity widget keeps its own scroll.** In the document rail its
  scrollport was taller than the card holding it, so the rail scrolled the card
  while the card scrolled the feed — two scrollbars for one list, with the
  paging sentinel on whichever one you were not using.
- **The followed-subjects list is bounded.** Watching is cumulative and nothing
  prunes it, so the card grew to whatever length somebody's watch list happened
  to be and pushed the preference switches above it out of reach. It is now a
  fixed scrollport, virtualized, that pages in as you approach the end.
- **`/settings/ai` fills its column.** It capped at 64rem to stop the right-hand
  edge moving between a form-shaped tab and a table-shaped one, which forced the
  eight-column call log into a horizontal scroller and left the section visibly
  narrower than Profile or Notifications in the same shell. The measure moved
  onto the one panel that is a form.

### Changed

- Pages within a level are ordered by an explicit position, seeded from the
  current alphabetical order — so nothing moves on screen, but ordering is no
  longer permanently tied to the title.
- Building a page's ancestors, its descendants, and the cycle check that guards a
  move are now single indexed queries rather than walks. A deep tree stops
  costing one query per level.

### Operations

- **Two migrations, both additive and both safe to roll back.**
  `20260918083751_entity_aliases` adds a table.
  `20260918084445_documents_materialized_path` adds `path`, `depth` and
  `position` to `documents` and backfills them from the existing `parent_id`
  tree; it is written for the no-FK case, so pages whose parent has been deleted
  are re-rooted rather than skipped.
- `20260918090000_documents_path_rollback_safe` exists specifically so the
  **previous release's image can still write to this schema**, per the
  expand/contract rule. Without it a rollback to v0.8.0 would have failed every
  page creation on a not-null violation. Pages created while rolled back carry a
  `/pending/` placeholder path; they behave as top-level pages and are inert in
  subtree queries. After rolling forward again, repair them with the recursive
  CTE from `20260918084445_documents_materialized_path`, or by touching each
  page's parent. To find them:
  `SELECT id, title FROM documents WHERE path = '/pending/';`
- **No re-indexing or re-embedding is required.** `EMBED_RECIPE` is unchanged.
  Entity keys written before this release converge on their canonical spelling
  as pages are next indexed; to converge a whole workspace at once, run
  `POST /v1/ingestion/reindex`. Declaring an alias folds existing edges
  immediately and does not wait for a reindex.
- **One new environment variable, `GITHUB_APP_WEBHOOK_SECRET`, and it is
  optional.** Empty is the off switch, matching `GITHUB_APP_ID`: with no secret
  the new `POST /v1/connectors/github/webhook` endpoint refuses every delivery
  rather than trusting an unsigned one, and everything else — connectors on a
  personal access token, connectors on an App installation, the existing
  per-connector webhook — is unchanged.
- **Turning the feature on means changing the GitHub App registration**, not
  just the environment. On `https://github.com/settings/apps/<your-app>`: set
  Repository permissions → Issues and Pull requests to **Read and write**,
  Organization permissions → Projects to **Read and write**, switch the Webhook
  to **Active** with URL `$API_PUBLIC_URL/v1/connectors/github/webhook` and the
  secret above, and subscribe to Issues, Issue comment, Pull request, Pull
  request review, Push, Release and Project v2 item. An installed App picks up
  new permissions only once an org owner approves them. See
  [docs/features/32](docs/features/32-connector-work-items.md).
- **A second optional environment variable,
  `WORKFLOW_REPO_RETRIGGER_COOLDOWN_MINUTES`** (default 60). It bounds how often
  one workflow can be re-triggered for one page by repository events. Page
  events are unaffected and keep their absolute "only ever once" guard, so no
  existing workflow changes behaviour.
- **One migration, additive and reversible.**
  `20260918122949_connector_work_items` adds a table and nothing else, so the
  previous release's image runs against this schema unchanged and a rollback
  drops no data anything else reads.

- Ships a migration that replaces `notification_subscriptions`'
  `(workspace_id, user_id)` index with `(workspace_id, user_id, created_at)`, so
  the newly paged list's keyset scan stays index-only. Index only — no data
  moves, and the previous release runs against it unchanged, so it is safe under
  a rollback by retag.

## [0.8.0] — 2026-09-17

### Added

- **The assistant can read a connected repository.** Four tools — `code_tree`,
  `code_search`, `code_outline`, `code_read` — are offered in chat and to the
  `researcher` and `author` agents whenever the workspace has an enabled
  codebase or markdown/git connector. Answers cite files by path and line, and
  the sources rail links to the file on its host. Repository contents are
  wrapped as untrusted data, like web pages. (docs/features/31)
- **The archaeologist reverse-documents a repository.** A new background agent,
  scoped to one codebase or markdown/git connector: it reads what the
  repository's documents and the workspace's pages already declare, ranks the
  source files by how much they decide, reads the ones nothing mentions, and
  proposes a complete page per finding, citing the lines it rests on. **Create
  page** in the Runs tab publishes a draft under the connector's destination;
  a second run treats that page as declared. (docs/features/31)

### Fixed

- **Two concurrent parses no longer share a grammar.** The tree-sitter parser
  set its language in one async step and parsed in another; a second caller
  could switch the language in between. Harmless while only the sequential sync
  pipeline parsed; not harmless once the API does.
- **The repository picker no longer blames the query for an empty roster.** A
  loader that legitimately returned nothing fell through to "no match for X",
  so an installation with zero granted repositories read as a failed search —
  in hardcoded English. Autocomplete now holds queries shorter than its minimum
  and says how many characters it wants; the picker names the zero-grant case
  and links to where it is fixed. (#36)

### Operations

- New env vars, both with defaults: `CODE_SNAPSHOT_TTL_MS` (600000) and
  `CODE_SNAPSHOT_MAX_BYTES` (268435456) bound how long a downloaded repository
  is held in memory for the code tools and how much a process may hold.

## [0.7.1] — 2026-09-17

### Fixed

- **Switching GitHub account in the repository picker reloads the list.** The
  search control refetches only when its query changes, and the account was read
  through a closure it could not see change — so picking a different account
  left the previous one's repositories on screen. With the list scoped to one
  account and no refresh on switching, searching for a repository held by the
  other account looked like search being broken. The picker now also says which
  account it is searching. (#33)

## [0.7.0] — 2026-09-17

### Added

- **A GitHub repository picker for the codebase and Markdown/Git connectors.**
  Instead of pasting a repository URL, a branch and a personal access token, a
  workspace installs a GitHub App once and then picks: an account and
  organisation switcher, a searchable repository list, and a branch dropdown
  that opens on the repository's real default branch. Browsing authenticates as
  the person, so the switcher shows only the organisations they can reach;
  syncing authenticates as the installation, so a scheduled sync survives their
  authorisation expiring. Repositories reached this way store no credential at
  all — the token is minted per run and expires within the hour. (#29)

### Fixed

- **A repository that cannot be downloaded now says which of the three reasons
  it was.** GitHub answers 404 for "no such repository", "you cannot see this
  repository" and "no such branch" alike, and the failure was reported as the
  bare status. It now names the credential or names the branch alongside the
  repository's actual default. The extra request happens only when a download
  has already failed. (#28)
- **An empty Branch field follows the repository's default branch.** It meant
  the literal string `main`, so a repository whose default is `dev` or `master`
  failed on a configuration that looked complete in the form. A connector left
  on the default also now survives that branch being renamed. (#28)

### Operations

- **New optional environment block: `GITHUB_APP_*` and `API_PUBLIC_URL`.**
  Leaving `GITHUB_APP_ID` empty keeps the picker hidden and every existing
  token-based connector working unchanged — no migration, no action required.
  Deployments that want the picker register a GitHub App and fill the block;
  see `docs/features/30-github-repo-picker.md`. Note `GITHUB_APP_PRIVATE_KEY`
  must be base64 of the PEM, because Compose's `env_file` cannot hold a
  multi-line value.
- **Two new tables**, `github_installations` and `github_user_tokens`. Both are
  created empty; there is no backfill and nothing to run beyond the migration.

## [0.6.1] — 2026-09-17

### Fixed

- **Russian headings have stable anchors again.** Every Cyrillic heading used to
  slugify to nothing, so a Russian page's section links were `section`, `-1`,
  `-2` — and retargeted whenever a heading was inserted above. Anchors are now
  built from the heading text in any script. Existing deep links into Russian
  sections change once.
- **Russian PDFs no longer keep hyphenation breaks.** A word split across lines
  in a justified Russian PDF («информа-ция») was imported as two fragments and
  was unfindable; it is now rejoined the way Latin text already was.
- **AI skill triggers written in Russian match whole words.** A trigger like
  «релиз» fired inside «релизный»; the boundary test is now Unicode-aware.
- **Auto-started workflow runs and scheduled agent runs are written in the
  owner's language.** Both defaulted to English regardless of the workspace,
  so an auto-triggered chain in a Russian workspace generated English pages and
  the nightly curator reported in English. Manually started runs were unaffected.
- **Glossary suggestions on a page in another language are no longer dropped.**
  The glossarist was told to write in the page's language and, a line later, in
  the reader's; when it translated the term, the verbatim-occurrence check
  discarded every suggestion in silence. Terms are now always copied from the
  page verbatim; the definition follows the reader's language.
- **Reviewer and glossarist run summaries, warnings and the "assistant
  disabled" reply are translated.** They were hardcoded English, and the
  disabled reply was persisted into the chat thread that way.
- **Russian counts above 100 are declined correctly.** 111 and 212 read as
  «111 страница» / «212 страницы»; the plural rule now looks at the last two
  digits.
- **Review severity badges show a translated label** instead of the raw
  `error` / `warning` / `suggestion` value.

### Added

- `docs/architecture/` — nine per-layer implementation documents for the machinery
  that belongs to no single feature: entrypoints and module boundaries, persistence
  and revisions, ingestion, search and graph, merge and review, auth and ACLs, the
  generated client and error contract, events and live updates, and the web
  frontend. Where the code has diverged from `plan.md` they say so, rather than
  letting the design document quietly stop being true.
- `docs/features/27-comment-editing.md`, documenting comment editing and the
  Comment vs. Start thread split, which had shipped undocumented — its only record
  was a bullet in `CLAUDE.md`.

### Changed

- **`CLAUDE.md` carries conventions and gotchas only**, as `CONTRIBUTING.md`
  already said it did. The 27 per-feature implementation narratives moved into
  `docs/features/` and the new `docs/architecture/` layer, leaving a pointer table;
  the cross-cutting rules that were buried inside them are collected under a new
  **Conventions** section. Several claims were corrected against the code on the
  way out: the glossary word boundary, a `MarkdownView` glossary prop that no
  longer exists, comment reply nesting, the connector table count, and the
  built-in agent roster.
- `docs/README.md` indexes all 27 feature docs and the architecture set; it
  previously stopped at 17 and listed feature 16 as undocumented although its doc
  was sitting next to it.

## [0.6.0] — 2026-09-16

### Added

- **A background agent run says what it is doing while it does it.** A running
  agent now shows the step it is on and how far in it is, and lists anything that
  degraded without failing the run — a page it could not read, a graph store that
  was down — instead of showing nothing until it finished. The list refreshes on
  its own while work is in flight.
- **A finding can cite a page on the web.** Until now a finding that named no
  page in the workspace was discarded, so anything grounded off-platform was
  thrown away in silence. Web citations render as the same chips the assistant
  cites with, and carry through to the draft when you propose a fix.

### Fixed

- **A long agent run is no longer run twice.** Any run still going after half an
  hour was presumed dead and started again, paying for a second set of model
  calls — and whichever copy finished last overwrote the other's result. Runs now
  report as they go, so a slow one is not mistaken for a dead one, and a run that
  has been superseded discards its own result rather than overwriting the run
  that replaced it.
- **The published API description declares the right version** (it said `0.2.0`),
  along with a tool-budget limit that had moved without the description being
  regenerated.

### Changed

- **The assistant fetches several sources at once.** When a turn asks for several
  searches or web pages in one round, they are retrieved together rather than one
  after another, which is where turns that read a lot of the web spent most of
  their time. Actions that change something still run one at a time, so Stop
  continues to stop before anything is created.

### Operations

- One migration (`20260916103000_agent_run_progress`) adds three nullable columns
  to `agent_runs`. Additive only, and runnable by the previous release's image —
  no expand/contract sequencing needed.

## [0.5.0] — 2026-09-16

### Added

- **A shared page layout.** Every screen except the sign-in cards is now one of
  four shapes — something you read, a list, a subject with a rail of facts
  beside it, or a surface that owns the window — so the title, the controls and
  the state of a page sit in the same place on all of them. (#17)
- **Tab strips answer to the keyboard.** Arrow keys move between tabs, `Home`
  and `End` jump to the ends, the strip takes one tab stop instead of one per
  tab, and each tab names the panel it controls for a screen reader. Five pages
  had hand-written strips and none of them did any of this. (#17)
- **A page's rail remembers what you keep open.** Opening History or Changes on
  one page leaves it open on the next for the rest of the session, rather than
  collapsing back to Overview every time you open a page. (#17)
- **The assistant can read PDFs it finds on the web.** A link to a standard, a
  whitepaper or a spec used to be refused outright — the one format a research
  question lands on most. Headings are reconstructed from font size, the same
  way an imported PDF's are, and a scanned PDF now says it is scanned rather
  than arriving as a document that appears to say nothing. (#18)
- **Web citations carry an author and a publication date** where the page
  declares them, so an answer can say how old a source is instead of only where
  it lives. (#18)

### Changed

- **A column that fills the window now measures the header above it instead of
  assuming it.** Side rails subtracted a fixed topbar-plus-breadcrumb height,
  but the breadcrumb strip only appears on screens that have a trail. Every
  screen using it happened to have one, so nothing looked wrong — the next one
  would have run 36px past the bottom of the window with nothing in the code to
  explain why. (#17)
- **Page titles are one size.** Workflows and the pages index showed their
  titles smaller than a settings subpage; sixteen heading styles are now one. (#17)
- **Empty, loading, failed and no-access states share one anatomy** instead of
  eight hand-built variants, and being unable to edit something now reads as a
  statement about your role rather than as an error. (#17)
- **A fetched web page is now scored for its article rather than stripped by tag
  name.** Sidebars, related-article rails, comment sections and cookie-notice
  remnants reached the assistant as though they were the page, because none of
  them sits inside `nav`, `header`, `footer` or `aside`. A page that yields
  almost nothing now says so, instead of being answered from confidently. (#18)

## [0.4.0] — 2026-09-16

### Added

- **The background agents can now read while they work.** The four read-only
  tools — `search_knowledge`, `read_document`, `explore_document_graph` and the
  new `list_relations` — moved into a service the worker can load, so the curator
  opens pages before judging them. It used to decide whether two pages duplicated
  or contradicted each other from a listing of ids, titles and dates, which
  cannot answer that question: "Deploys" and "Release process" are either the
  same page written twice or two different pages, and only their contents say
  which. A model without tool support still runs the previous single-shot pass
  rather than being skipped entirely.
- `list_relations`, a fourth read-only tool, listing a page's relations.

### Changed

- **The assistant's tool budget now defaults to 24 calls per question, up from
  6**, and its ceiling rises from 16 to 64. Six was spent by a single real
  question on search → read ×2 → explore → `list_relations`, after which the
  model had to answer from half the evidence it had asked for. **This increases
  model spend per question**; set `ASSISTANT_MAX_TOOL_CALLS=6` to keep the
  previous behaviour.

### Fixed

- Pasting a long page, writing a long comment or submitting a large import no
  longer fails with an untranslated 500. Request bodies were silently capped at
  Express's 100 kB default; the cap is now configurable, starts at 2 MB, and an
  oversize body comes back as a translated error instead of a crash inside the
  body parser.

### Operations

- New env var **`HTTP_BODY_LIMIT`** (default `2mb`) caps JSON and urlencoded
  request bodies. It has a default, so no action is required to deploy — set it
  only to raise or lower the cap. It counts **bytes, not characters** (Cyrillic
  is two bytes each), so keep it comfortably above the per-field length limits.
- `ASSISTANT_MAX_TOOL_CALLS` changes default from 6 to 24. An install that never
  set it explicitly will spend more per assistant question after this release.

## [0.3.0] — 2026-09-16

### Added

- **Documentation can be derived from a codebase.** A new `codebase` connector
  points at a GitHub or GitLab repository and produces an overview page plus one
  page per module, read from the source rather than mirrored from prose that
  already exists. Module structure comes from the repository's manifests, and
  each page's API surface — exported symbols and their signatures — is extracted
  with tree-sitter. The written summary that opens a page comes from the
  workspace's `author` agent and is optional: with no AI provider configured, no
  owner to bill or no budget left, the pages still arrive with the extracted
  facts and a warning saying which. Re-syncing a repository whose source has not
  changed makes no AI calls at all.

### Fixed

- Connectors, AI plugins and web research could reach no external host at all on
  Node 24 and Node 25, reporting `could not reach <url>` for every request. The
  guarded HTTP client drove a dispatcher from this repository's `undici` with the
  `fetch` built into Node, and those two only interoperate when the running Node
  happens to bundle a matching `undici` generation.

## [0.2.0] — 2026-09-15

### Breaking

- `PATCH /v1/workflows/runs/:id/nodes/:nodeId` now validates `draft.relations`
  element by element: each entry needs a `type` from the relation allowlist and a
  `target.key`. `HTTP`
  **Migration:** send each entry as
  `{ "type": "IMPLEMENTS", "target": { "type": "service", "key": "service:identity" } }`,
  or omit `relations` entirely. The field previously accepted any array and was
  ignored by every executor, so a client that never sent it is unaffected.

### Added

- **The assistant can maintain a page's relations.** Ask it to connect or
  disconnect two pages and it edits the page's own frontmatter and opens a merge
  request — it never changes a live page. Only `relations:` and `tags:` are
  touched; every other frontmatter key is carried through untouched.
- **Cartographer**, a background agent that proposes the relations a page should
  declare. It reports connections a model inferred from a page's text that the
  page itself never declared — the lowest-trust class there is, replaced on every
  re-index — alongside gaps the pages support but nothing has recorded.
- Findings about missing relations can now be acted on at all. An orphan finding
  could previously only be read: "propose a fix" refused it, because the fix is a
  relation rather than page text. Such findings now carry the relations they
  propose, and **Apply relations** turns one into a merge request.
- Workflow steps propose relations and tags for the pages they draft, and the
  review panel shows them — so a generated page's connections are read before
  they are approved rather than discovered afterwards.

### Fixed

- **Editing a page no longer destroys its frontmatter.** Saving in the rich
  editor rebuilt the block from `relations:` and `tags:` alone and silently
  discarded every other key — including `source:`, written by every connector
  adapter, and `glossary: false`, which turns term linking off for a page. This
  affected both creating and editing a page.
- Workflow-generated pages no longer lose the frontmatter their step produced.
  If the drafted body already began with `---`, the whole block was dropped.
- The workflow canvas offers every relation type the graph accepts. It listed
  five of eight, and a chain naming one of the other three was silently rewritten
  to `IMPLEMENTS`. An unrecognised type is now refused in the editor, where it can
  still be corrected, instead of failing when the page is finally published.

### Changed

- A relation change shows some incidental reformatting of neighbouring
  frontmatter keys in its merge-request diff — rewriting the block re-serializes
  all of it. Keys and values are unchanged; comments and quoting style are not
  preserved. The merge request says so.

## [0.1.0] — 2026-09-15

### Added

- Versioning policy, changelog, contribution rules and a tag-triggered release
  flow (`docs/versioning.md`, `CONTRIBUTING.md`, this file).
- Conventional Commits enforced on every commit by a `commit-msg` hook.

### Changed

- **`main` no longer deploys.** `deploy.yml` triggers on `v*.*.*` tags instead of
  on push, so merging integrates and tagging releases.
- Images are now tagged with the release version alongside the commit SHA, making
  a rollback `docker tag knowledge-api:vX.Y.Z knowledge-api:latest` + `compose up -d`.

### Fixed

- **Merge requests no longer deadlock.** Every `POST /v1/merge-requests/:id/merge`
  hung until its connection died, and each retry wedged another pair of connections
  until the pool starved and the API had to be replaced. A raw `$transaction` inside
  an open `withTransaction` boundary does not join it — it opens a second
  transaction on a second pooled connection — so creating the merge revision (whose
  foreign key needs a `KEY SHARE` lock) and advancing the branch head both waited on
  a `document_branches` row the outer connection held `FOR UPDATE`. Postgres saw the
  outer session as `idle in transaction` rather than blocked, so its deadlock
  detector never fired. The same change stops document import and connector staging
  from committing inner work when their outer boundary rolls back. (#7)
- Documents no longer fail to index on a newly deployed instance. Every upload
  stayed unsearchable: the graph store rejected the schema the worker creates at
  startup, and each ingestion job then failed with `Type with name 'Chunk' was not
found`. A worker that cannot create its graph schema now refuses to start
  instead of accepting work it will fail indefinitely. (#4)

### Operations

- The `production` GitHub environment needs a **tag** deployment policy for `v*`:
  a branch-only policy does not match a tag ref, so every tag deploy fails closed
  at the environment gate. Already added on the current deployment; any new
  environment needs it before its first release.
- **Databases created before this release need a one-time ArcadeDB repair.** The
  corrected `defaultDatabases` grant only takes effect when the database is first
  created, so an existing one keeps the broken grant and keeps refusing schema
  changes. With the container stopped, set that database's entry for the ArcadeDB
  user to `["admin"]` in `server-users.jsonl` (in the server's `config` volume),
  start it, restart the worker so the schema is created, then re-queue the failed
  documents with `POST /v1/ingestion/reindex`. A fresh deployment needs none of
  this.
- The "main protection" ruleset still allows `merge` and `rebase` alongside
  `squash`. Narrowing `allowed_merge_methods` to `["squash"]` makes the
  squash-only rule enforced rather than conventional.

### Platform baseline

Everything in this subsection was already serving traffic at
`knowledge.hrustalq.dev` before tagging began; `v0.1.0` is the first tag to name
it.

- **Platform core (plan.md phases 0–5)** — three-store separation across
  PostgreSQL (transactional truth), MinIO (raw bytes) and ArcadeDB (graph +
  vectors); the `Workspace > Project > Document` containment model; the
  outbox-driven ingestion pipeline and its BullMQ worker; an immutable revision
  DAG with branches, compare and merge requests; deterministic and LLM-inferred
  relation extraction; hybrid vector + BM25 search with graph expansion; and
  Phase 5 governance — auth, ACLs, audited operator graph queries, stale-document
  detection and historical fact queries.
- **Product features 01–26** — document view, search, editor, live dependent
  reindex, revision viewer, graph view, categorisation, nesting, AI assistant,
  activity feed, projects, per-workspace AI settings, review mode, glossary, page
  comments, import, dynamic workflows, internationalisation (en/ru), connectors,
  agents, agent mentions, notifications, identity and avatars, the project page,
  web research, and connector staging. Each is documented in
  [`docs/features/`](docs/features/).
- **Four entrypoints** — the HTTP API, the ingestion worker, an MCP server over
  stdio serving `knowledge_*` tools, and the OpenAPI schema generator.
- **Production deployment** — self-hosted runner, Docker Compose stack behind
  Caddy, `prisma migrate deploy` on rollout, health gating on loopback and on the
  public endpoint.

[unreleased]: https://github.com/hrustalq/knowledge/compare/v0.85.0...HEAD
[0.85.0]: https://github.com/hrustalq/knowledge/compare/v0.84.1...v0.85.0
[0.84.1]: https://github.com/hrustalq/knowledge/compare/v0.84.0...v0.84.1
[0.84.0]: https://github.com/hrustalq/knowledge/compare/v0.83.0...v0.84.0
[0.83.0]: https://github.com/hrustalq/knowledge/compare/v0.82.0...v0.83.0
[0.82.0]: https://github.com/hrustalq/knowledge/compare/v0.81.0...v0.82.0
[0.81.0]: https://github.com/hrustalq/knowledge/compare/v0.80.0...v0.81.0
[0.80.0]: https://github.com/hrustalq/knowledge/compare/v0.79.0...v0.80.0
[0.79.0]: https://github.com/hrustalq/knowledge/compare/v0.78.0...v0.79.0
[0.78.0]: https://github.com/hrustalq/knowledge/compare/v0.77.1...v0.78.0
[0.77.1]: https://github.com/hrustalq/knowledge/compare/v0.77.0...v0.77.1
[0.77.0]: https://github.com/hrustalq/knowledge/compare/v0.76.0...v0.77.0
[0.76.0]: https://github.com/hrustalq/knowledge/compare/v0.75.0...v0.76.0
[0.75.0]: https://github.com/hrustalq/knowledge/compare/v0.74.0...v0.75.0
[0.74.0]: https://github.com/hrustalq/knowledge/compare/v0.73.0...v0.74.0
[0.73.0]: https://github.com/hrustalq/knowledge/compare/v0.72.0...v0.73.0
[0.72.0]: https://github.com/hrustalq/knowledge/compare/v0.71.0...v0.72.0
[0.71.0]: https://github.com/hrustalq/knowledge/compare/v0.70.1...v0.71.0
[0.70.1]: https://github.com/hrustalq/knowledge/compare/v0.70.0...v0.70.1
[0.70.0]: https://github.com/hrustalq/knowledge/compare/v0.69.0...v0.70.0
[0.69.0]: https://github.com/hrustalq/knowledge/compare/v0.68.2...v0.69.0
[0.68.2]: https://github.com/hrustalq/knowledge/compare/v0.68.1...v0.68.2
[0.68.1]: https://github.com/hrustalq/knowledge/compare/v0.68.0...v0.68.1
[0.68.0]: https://github.com/hrustalq/knowledge/compare/v0.67.0...v0.68.0
[0.67.0]: https://github.com/hrustalq/knowledge/compare/v0.66.0...v0.67.0
[0.66.0]: https://github.com/hrustalq/knowledge/compare/v0.65.0...v0.66.0
[0.65.0]: https://github.com/hrustalq/knowledge/compare/v0.64.0...v0.65.0
[0.64.0]: https://github.com/hrustalq/knowledge/compare/v0.63.0...v0.64.0
[0.63.0]: https://github.com/hrustalq/knowledge/compare/v0.62.0...v0.63.0
[0.62.0]: https://github.com/hrustalq/knowledge/compare/v0.61.0...v0.62.0
[0.61.0]: https://github.com/hrustalq/knowledge/compare/v0.60.0...v0.61.0
[0.60.0]: https://github.com/hrustalq/knowledge/compare/v0.59.0...v0.60.0
[0.59.0]: https://github.com/hrustalq/knowledge/compare/v0.58.0...v0.59.0
[0.58.0]: https://github.com/hrustalq/knowledge/compare/v0.57.0...v0.58.0
[0.57.0]: https://github.com/hrustalq/knowledge/compare/v0.56.0...v0.57.0
[0.56.0]: https://github.com/hrustalq/knowledge/compare/v0.55.2...v0.56.0
[0.55.2]: https://github.com/hrustalq/knowledge/compare/v0.55.1...v0.55.2
[0.55.1]: https://github.com/hrustalq/knowledge/compare/v0.55.0...v0.55.1
[0.55.0]: https://github.com/hrustalq/knowledge/compare/v0.54.1...v0.55.0
[0.54.1]: https://github.com/hrustalq/knowledge/compare/v0.54.0...v0.54.1
[0.54.0]: https://github.com/hrustalq/knowledge/compare/v0.53.2...v0.54.0
[0.53.2]: https://github.com/hrustalq/knowledge/compare/v0.53.1...v0.53.2
[0.53.1]: https://github.com/hrustalq/knowledge/compare/v0.53.0...v0.53.1
[0.53.0]: https://github.com/hrustalq/knowledge/compare/v0.52.1...v0.53.0
[0.52.1]: https://github.com/hrustalq/knowledge/compare/v0.52.0...v0.52.1
[0.52.0]: https://github.com/hrustalq/knowledge/compare/v0.51.0...v0.52.0
[0.51.0]: https://github.com/hrustalq/knowledge/compare/v0.50.1...v0.51.0
[0.50.1]: https://github.com/hrustalq/knowledge/compare/v0.50.0...v0.50.1
[0.50.0]: https://github.com/hrustalq/knowledge/compare/v0.49.2...v0.50.0
[0.49.2]: https://github.com/hrustalq/knowledge/compare/v0.49.1...v0.49.2
[0.49.1]: https://github.com/hrustalq/knowledge/compare/v0.49.0...v0.49.1
[0.49.0]: https://github.com/hrustalq/knowledge/compare/v0.48.0...v0.49.0
[0.48.0]: https://github.com/hrustalq/knowledge/compare/v0.47.0...v0.48.0
[0.47.0]: https://github.com/hrustalq/knowledge/compare/v0.46.2...v0.47.0
[0.46.2]: https://github.com/hrustalq/knowledge/compare/v0.46.1...v0.46.2
[0.46.1]: https://github.com/hrustalq/knowledge/compare/v0.46.0...v0.46.1
[0.46.0]: https://github.com/hrustalq/knowledge/compare/v0.45.2...v0.46.0
[0.45.2]: https://github.com/hrustalq/knowledge/compare/v0.45.1...v0.45.2
[0.45.1]: https://github.com/hrustalq/knowledge/compare/v0.45.0...v0.45.1
[0.45.0]: https://github.com/hrustalq/knowledge/compare/v0.44.1...v0.45.0
[0.44.1]: https://github.com/hrustalq/knowledge/compare/v0.44.0...v0.44.1
[0.44.0]: https://github.com/hrustalq/knowledge/compare/v0.43.0...v0.44.0
[0.43.0]: https://github.com/hrustalq/knowledge/compare/v0.42.0...v0.43.0
[0.42.0]: https://github.com/hrustalq/knowledge/compare/v0.41.1...v0.42.0
[0.41.1]: https://github.com/hrustalq/knowledge/compare/v0.41.0...v0.41.1
[0.41.0]: https://github.com/hrustalq/knowledge/compare/v0.40.0...v0.41.0
[0.40.0]: https://github.com/hrustalq/knowledge/compare/v0.39.0...v0.40.0
[0.39.0]: https://github.com/hrustalq/knowledge/compare/v0.38.0...v0.39.0
[0.38.0]: https://github.com/hrustalq/knowledge/compare/v0.37.0...v0.38.0
[0.37.0]: https://github.com/hrustalq/knowledge/compare/v0.36.0...v0.37.0
[0.36.0]: https://github.com/hrustalq/knowledge/compare/v0.35.0...v0.36.0
[0.35.0]: https://github.com/hrustalq/knowledge/compare/v0.34.0...v0.35.0
[0.34.0]: https://github.com/hrustalq/knowledge/compare/v0.33.1...v0.34.0
[0.33.1]: https://github.com/hrustalq/knowledge/compare/v0.33.0...v0.33.1
[0.33.0]: https://github.com/hrustalq/knowledge/compare/v0.32.1...v0.33.0
[0.32.1]: https://github.com/hrustalq/knowledge/compare/v0.32.0...v0.32.1
[0.32.0]: https://github.com/hrustalq/knowledge/compare/v0.31.0...v0.32.0
[0.31.0]: https://github.com/hrustalq/knowledge/compare/v0.30.1...v0.31.0
[0.30.1]: https://github.com/hrustalq/knowledge/compare/v0.30.0...v0.30.1
[0.30.0]: https://github.com/hrustalq/knowledge/compare/v0.29.1...v0.30.0
[0.29.1]: https://github.com/hrustalq/knowledge/compare/v0.29.0...v0.29.1
[0.29.0]: https://github.com/hrustalq/knowledge/compare/v0.28.0...v0.29.0
[0.28.0]: https://github.com/hrustalq/knowledge/compare/v0.27.0...v0.28.0
[0.27.0]: https://github.com/hrustalq/knowledge/compare/v0.26.0...v0.27.0
[0.26.0]: https://github.com/hrustalq/knowledge/compare/v0.25.0...v0.26.0
[0.25.0]: https://github.com/hrustalq/knowledge/compare/v0.24.0...v0.25.0
[0.24.0]: https://github.com/hrustalq/knowledge/compare/v0.23.0...v0.24.0
[0.23.0]: https://github.com/hrustalq/knowledge/compare/v0.22.0...v0.23.0
[0.22.0]: https://github.com/hrustalq/knowledge/compare/v0.21.1...v0.22.0
[0.21.1]: https://github.com/hrustalq/knowledge/compare/v0.21.0...v0.21.1
[0.21.0]: https://github.com/hrustalq/knowledge/compare/v0.20.0...v0.21.0
[0.20.0]: https://github.com/hrustalq/knowledge/compare/v0.19.1...v0.20.0
[0.19.1]: https://github.com/hrustalq/knowledge/compare/v0.19.0...v0.19.1
[0.19.0]: https://github.com/hrustalq/knowledge/compare/v0.18.0...v0.19.0
[0.18.0]: https://github.com/hrustalq/knowledge/compare/v0.17.0...v0.18.0
[0.17.0]: https://github.com/hrustalq/knowledge/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/hrustalq/knowledge/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/hrustalq/knowledge/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/hrustalq/knowledge/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/hrustalq/knowledge/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/hrustalq/knowledge/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/hrustalq/knowledge/compare/v0.10.1...v0.11.0
[0.10.1]: https://github.com/hrustalq/knowledge/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/hrustalq/knowledge/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/hrustalq/knowledge/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/hrustalq/knowledge/compare/v0.7.1...v0.8.0
[0.7.1]: https://github.com/hrustalq/knowledge/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/hrustalq/knowledge/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/hrustalq/knowledge/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/hrustalq/knowledge/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/hrustalq/knowledge/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/hrustalq/knowledge/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/hrustalq/knowledge/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/hrustalq/knowledge/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/hrustalq/knowledge/releases/tag/v0.1.0
