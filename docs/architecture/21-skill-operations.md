# Operate and recover Agent Skills

**Keep scripts off.** The API has no configured runner peer. The
[offline journey](../../apps/api/test/skill-imports.e2e-spec.ts) checked
review, file access, refusal before dispatch, two allowed requests to a test
double and loss of grants after rollback. The December 24, 2026 checks did
not run a guest. Live confinement and broker connectivity remain unverified.
Members can still [install and read packages](../features/94-agent-skills.md).

## Review a candidate

1. Check the [target and audience](../features/94-agent-skills.md#scope-and-purpose). Use a scoped member account when diagnosing access. The local development principal can bypass checks. An admin cannot inspect another person's private candidate.
2. Confirm that the API, ingestion worker, PostgreSQL, Redis and versioned object storage are available. Preview resolves a source and pins its bytes. Staging queues review. Keep storage private and never paste upload URLs, keys or raw package data into support logs.
3. Enable the workspace **Reviewer** agent with a usable model pinned to that agent or selected by the workspace **review** route. It needs confirmed JSON support and budget. An environment fallback alone cannot approve. The original staging actor must retain authority. Usage is charged under `skill-package-review`.
4. Open **Skill library → Manage packages**. Match the candidate's installation, version, source revision, tree digest and purposes. Check preflight, findings and coverage. Inspect every relevant file, especially scripts, configuration, links and dependencies. Only a complete pass for that version, digest and current policy allows **Activate version**. Have the authorized manager confirm the change.

The [reviewer](../../apps/api/src/skill-packages/skill-package-reviewer.service.ts)
runs deterministic preflight first. A block or incomplete preflight stops review.
For eligible packages, paths, metadata and text ranges can reach the configured
workspace model provider, even for personal installs. Keep secrets out before
staging. The [review plan](../../apps/api/src/skill-packages/skill-review.ts)
allows up to 16 requests, each with up to 16 ranges and 12,000 UTF-16 code units.
Passive images are accounted for separately. The model cannot certify their
meaning. It can miss malicious instructions, especially across batches, and
can flag benign text. A pass proves neither code safety nor runtime compatibility.

### When review stops

- **Pending or reviewing** — refresh status. Check the worker, queue and original actor before staging more copies.
- **Inconclusive** — check routing, JSON capability, budget, input size and exact coverage. Only a transient failure with a scheduled retry is retryable. The backoffs are 30 seconds and 120 seconds, with three runs total. **Retry review** respects the due time. A permanent failure or exhausted attempt cannot be forced through by restaging identical bytes.
- **Blocked** — read the findings and reject the candidate. There is no override. Correct the source, verify the new digest and stage a new version. Existing active bytes remain selected while a replacement is pending or fails.

## Update, disable or remove

Choose **Check for update or replace** on the existing installation. Compare the
active and proposed manifests, including mode bits. A change only to
`scripts/format.py` in the [fixture](../../apps/api/test/fixtures/skills/release-notes/expected.json)
still changes the digest. Review the complete replacement and confirm it
separately. Even after a retry passes, verify that the active pointer changes
only after confirmation.

- **Disable** stops use and cancels outstanding reviews while keeping versions for investigation. Re-enable only after checking the selected version and current review.
- **Roll back** selects a previously activated version. A policy change can queue a fresh review on restore. Wait for a pass and repeat the decision. Verify whether the installation is still disabled. Updates and rollback preserve the current purposes.
- **Change purposes** explicitly when the assignment needs to change. Each activation, including a purpose change, issues a new timestamp. Disable, replacement, rollback and reactivation retire script entries and grants. The same digest can return without reviving an old selection. Reload agent choices and [MCP reads](../features/94-agent-skills.md#read-the-same-version-over-mcp).
- **Uninstall** removes the installation and its version history. Export necessary evidence first. Reinstalling produces a different identity. Revisit agent pins and outstanding work. Uninstall cannot recall material already copied or sent to a provider.

## Script compatibility

Only literal manifest paths under `scripts/` can qualify. Source must be nonblank
UTF-8 text. An optional shebang must name the matching interpreter via
`/bin/NAME`, `/usr/bin/NAME` or `/usr/bin/env NAME` without flags.

| Source | Interpreter | Fixed guest program |
| --- | --- | --- |
| `.py` | Python 3 (`python3`) | `/usr/bin/python3` |
| `.js`, `.mjs`, `.cjs` | Node.js (`node`) | `/usr/bin/node` |
| `.sh` | POSIX shell (`sh`) | `/bin/sh` |

A Bash shebang, binary or unsupported extension fails the source check. An
executable bit, metadata declaration or compatible preview conveys no
permission. There is no package installation step inside the guest. Never use
a host interpreter, plain Docker or connector QuickJS as a fallback.

### Provision and prove isolation

Follow the [isolated host checklist](20-skill-script-runner.md#isolated-test-host-prerequisites)
on a separately approved, dedicated Linux worker without production data,
credentials or Knowledge services. Review the checkout before privileged use.
Require cgroup v2 enforcement, verified runsc and running Sentry identities,
read-only EROFS images for the target architecture and independent SHA-256 pins
for all five objects. Protect the broker key, private staging tmpfs and persistent
replay ledger. Drain before replacing pins or images.

Use the [opt-in proof procedure](20-skill-script-runner.md#real-proof-still-required)
only there. Record the host and runtime versions, pins, exact command and
results. Verify each interpreter, nested reads, literal arguments, stdin,
read-only package, private scratch, host and secret exclusion, blocked network,
resource limits, timeout, exit, bounded streams and cleanup. Quarantine an
unclean worker. A standalone pass still requires separate proof of a live
authenticated broker connection and end-to-end authorization before rollout.

### Consent and emergency stops

Keep `SKILL_SCRIPTS_ENABLED=false` in every participating process and leave
`SKILL_RUNNER_REAL` unset outside that test. The operator flag only allows
workspace opt-in. It cannot configure a peer or make an entry runnable.

For a future verified connection, the [consent contract](19-skill-script-contract.md#workspace-consent-1928)
requires all of the following.

1. A workspace or platform admin explicitly opts in under **Workspace script settings**. Inspect the active file in **Script access**. Use the literal path from inspection. Refresh the installation and consent revision after any conflict.
2. A manager enables exactly one entry for this workspace, target, installation, version, digest and activation. Grant access separately to one enabled agent ID or the caller's exact MCP connection and user, for a private, workspace or specific document audience. Personal consent is owner-only and private. Granting access never elevates the caller's own scope.
3. Require a deliberate request and current role, audience and permissions. Built-in and workspace execution require admin authority, project execution requires visibility and management, personal execution requires the private owner. API keys need write access. MCP also needs the agents toolset and a live read ID. A matching purpose, a script mention and a file read cannot trigger a run.
4. The broker rechecks consent before sending. A call can request at most five seconds and 16,384 bytes per stream. Treat output as untrusted. A lost reply can mean an attempt was consumed. Preserve the original request ID and investigate before taking further action.

Use **Revoke access** on the exact grant to cut off one recipient and audience. Disable the
entry to clear all its grants. For tenant-wide containment, use **Disable and
clear access** to remove enabled entries and grants across that workspace.
For a platform stop, set the operator ceiling to false across processes and
verify effective policy via `GET /v1/skills/scripts/policy?workspaceId=…`.
The ceiling alone does not clear stored consent. Stop new requests and check
for in-flight work separately.

## Audit and storage

Workspace admins can filter `GET /v1/audit-logs` by workspace, actor, action,
target and time. Platform admins can use `/v1/admin/audit-logs` across tenants.
The corresponding `/export` routes produce capped, audited CSV or JSON exports.
Look for `ai.skill.install.*`, `ai.skill.update.confirmed` and `ai.skill.script.*`.
Record identifiers, timestamps and outcomes. Grant edits record recipient and
audience kinds. Invocation audits can include the authorized path. These events
do not grant file access or contain script streams. Early refusals may occur
before a claim. Do not infer that a missing event proves no exposure.

- Manual upload reservations last 15 minutes. The API [staging sweeper](../../apps/api/src/skill-packages/skill-staging.sweeper.ts) checks every minute, retries failed purges and revisits prefixes for late uploads. It does not reclaim active version trees.
- On uninstall, staged jobs receive a cleanup marker. The [version purge](../../apps/api/src/skill-packages/skill-storage.service.ts) runs after commit and is best effort. Check versioned objects under the exact removed installation prefix if storage is unavailable. Reconcile leftovers under the approved storage policy. Workspace teardown can also reclaim them. Never purge a whole workspace to clean one package.
- Audit records survive uninstall. Invocation claims persist until workspace deletion. Private results can appear in the live owner reply after reauthorization. History, shared chats, generic steps and audit records omit the streams.

## Troubleshooting

Messages follow the [English](../../apps/api/src/i18n/en/error.json) and
[Russian](../../apps/api/src/i18n/ru/error.json) catalogs. The table uses
response reasons where available and catalog keys for localized messages.

| Reason or message key | What to do |
| --- | --- |
| `skill.import.manageRequired`, `skill.import.installationNotFound` | Confirm tenant, owner, key pins, project visibility and manage grant. A hidden item can look missing. |
| `missing-skill-md`, `ambiguous-root` | Upload one root with exact case. Exclude neighboring folders and archive metadata. |
| `skill.import.expired`, `skill.import.sizeMismatch` | Reserve again with the final file sizes. Do not reuse an expired PUT URL. |
| `skill.import.previewConflict` | Reload the import status. Match the digest, update target and retry key before resubmitting. |
| `review-not-passed`, `skill.import.reviewNotRetryable` | Check policy, original actor, coverage and retry eligibility. Never bypass a block. |
| `role-mismatch`, `skill.import.roleMismatch` | Select a purpose shared by all picks or remove an incompatible pick. |
| `skill.import.installationChanged`, `stale-selection` | Reload the current version, activation and revision. Repeat the decision deliberately. |
| `skill.import.fileUnavailable` | Reload, check case and relative path, read budget and object integrity. Stop using damaged bytes. |
| `operator-disabled`, `workspace-disabled` | Check policy. Keep execution off until isolation and the connection are verified. |
| `entry-disabled`, `grant-required`, `scope-denied` | Check the exact activation, path, caller and audience. Use a new approval only after investigation. |
| `unsupported-source`, `incompatible-shebang` | Inspect the source and interpreter. Replace the file through review. |

## If a package may be compromised

1. Stop using it. Disable the installation, revoke grants and isolate affected connections. For a personal package involve the owner. If the owner is unavailable or a built-in is suspect, contain affected agents and keys, use the workspace stop and escalate to the operator.
2. Before uninstalling, preserve restricted audit exports, affected IDs, digests, source revisions, activation history and time window. Avoid copying private instructions or outputs into tickets.
3. Trace who could read or receive the material, including model providers and downstream copies. Review pending actions and rotate potentially exposed credentials through the incident process.
4. Compare against independently trusted source bytes. Roll back to a verified release or stage a corrected replacement. Require current review, inspect the diff and confirm explicitly. Check fresh reads with an authorized member and a denied audience. Verify old reads and grants fail before resuming use.
