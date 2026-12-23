# Isolated skill scripts

Issue #1926 defines a decision and a data contract. **No script runs here.**
The [standalone runner](20-skill-script-runner.md) has its own job boundary.
Knowledge has consent routes and a broker with no configured peer. Package reads and
connector QuickJS plugins keep their own policies. Even setting
`SKILL_SCRIPTS_ENABLED=true` only raises the operator ceiling.

## Inspection and results

The active file preview and `POST /v1/skills/installations/{installationId}/scripts/inspect/{index}`
use the same manifest position. The latter requires management rights and
rechecks the activation after reading the bytes. Use its literal path for
consent. Display labels can collide. An interpreter match checks source
compatibility only. The runner configuration flag says nothing about live
health or installed runtimes. Neither read contacts a runner.

Consent ends with its activation or revocation. There is no separate grant
timer. Use the current revision for each decision and reload on conflict.
Only a session can list its own eligible MCP connections.

A private chat owner can receive one masked `scriptOutcome` on the live
reply after the broker reauthorizes disclosure. The browser keeps only
the most recent result in that view and renders streams as plain text.
History, shared chats, agent steps and audit logs omit the streams.

## Who may ask

[decideSkillScript](../../apps/api/src/skill-packages/skill-script-policy.ts)
is pure. The broker (#1929) collects fresh server facts immediately
before each dispatch. A missing or stale fact means denial. Never deserialize
`SkillScriptFacts` from a tool request.

| Source | Required facts |
| --- | --- |
| Validated environment and workspace configuration (#1928) | The default-off operator switch and an explicit workspace or platform admin opt-in for this tenant. Neither enables an entrypoint. |
| Auth and permissions | Current principal, workspace, turn project, membership scope for that principal, project row and management decision. Apply the existing `execute` policy including key pins and write scope. Workspace and built-in execution require bypass, project execution requires visibility and management, and personal execution requires the non-guest owner in private. |
| Turn or MCP server | A deliberate invocation for this call, real agent ID or verified MCP connection/key ID and authenticated user ID, and actual destination (private, workspace or exact document). For MCP, use the key or OAuth grant row ID and check the agents toolset. Refuse unverifiable connections. A client name, model suggestion, install, discovery, import, approval, metadata, package load or MCP read ID cannot request execution. |
| Loaded selection and `SkillPackageResolver.verify` | Retain installation, version, activation and role from the authorized load. Resolve again with fresh token, project and audience checks, including personal opt-in. Only a successful check for this destination supplies `audienceAllowed`. Match the trusted task role to both the load and current assignment. A role selects work and grants no rights. |
| Installation and review services | Enabled installation, current raw manifest, digest, role assignment and matching review attempt. `hasPassingReview` checks the current policy and complete evidence. For built-ins supply the release catalog's installation, version and digest instead. Only release entries have a null activation. Today's `release-notes` contains no scripts. |
| Grant service (#1928) | Supply enabled paths for this activation and a live grant from a target manager. Bind workspace even for built-ins, exact target including project or owner, installation, active version, canonical activation timestamp, digest, literal path, discriminated grantee and exact audience. Return null on revocation. Invalidate grants on disable and every activation, including A → B → A with identical bytes. |
| Storage or release catalog | Obtain the complete immutable tree for that version using verified file reads. Never use display paths, wrapped model text, an upload URL or a read budget as evidence. |

## Workspace consent (#1928)

`GET /v1/skills/scripts/policy?workspaceId=…` returns both ceilings, their
effective value, a safe denial reason and an opaque revision. An absent row
means off with a null revision. The workspace or platform admin can PUT
`workspaceId`, `enabled` and `expectedRevision` to the same path. Keep the
operator switch off until confinement is verified. Disabling the workspace
removes all paths and grants, including built-ins and personal packages.

Under `/v1/skills/installations/{installationId}/scripts`, identify the
selection with `workspaceId`, `projectId` for a project installation,
`activeVersionId`, `activatedAt`, `activeDigest` and a literal `path`.
Use the exact activation from the library, including null for a release.
Every PUT also takes `enabled` and the last `expectedRevision`. Use the
returned revision for the next edit. On conflict refresh both the library
and consent state before deciding again.

- PUT `entry` enables a single compatible file after a fresh review and
  immutable tree check. Disabling removes its grants.
- PUT `grant` requires an enabled entry. Supply a `grantee` of
  `{kind: "agent", agentId}` or `{kind: "mcp", connectionId}`. The latter
  names the caller's stored API key or OAuth grant. Never send a bearer
  or user ID. Supply an `audience` of `{kind: "private"}`,
  `{kind: "workspace"}` or `{kind: "document", documentId}`.
  Personal consent requires the owner and a private audience.
- POST `status` checks that exact selection, grantee and audience without
  editing or invoking anything. Its response contains no grant or file data.

[SkillScriptService](../../apps/api/src/skill-packages/skill-script.service.ts)
serializes edits by workspace, then takes the library installation lock.
It reads bytes outside the transaction and rechecks identity, authorization,
review and activation after waiting. Every library activation and removal
deletes the entry rows in its transaction. Grants cascade with the entries.
The broker uses `consent` with its authenticated caller and real audience,
then passes its current paths and nullable grant to `decideSkillScript`.
Neither a status response nor a prior lookup authorizes dispatch.

Release entries have no installation timestamp. Assign a fresh catalog
version UUID to every changed or republished built-in, even when restoring
identical bytes. Never reuse a historical publication pin. Before rolling
back a binary containing scripted built-ins, disable workspace policies
to clear their grants. The current release has no scripted built-in.

## Broker and reservations (#1929)

[SkillScriptBroker](../../apps/api/src/skill-packages/skill-script-broker.service.ts)
is a controller-free service. The agent and MCP adapters (#1930 and #1931)
must pass an authenticated server context separately from the untrusted
input. Use the actual turn destination, the role assigned to the task, the
selection retained at load, and explicit personal opt-in. The server resolves
the agent key to an enabled workspace row or checks the principal's own
live agents key or OAuth grant. A read ID cannot identify a connection.

Assign a stable server UUID to each run and another to each deliberate
invocation before the first attempt. Preserve both across reconnects and
retries. Never create a new invocation for a missing response. Do not call
the broker inside a transaction. Pass the caller's disconnect or cancellation
signal and suppress tool inputs and results in generic step logs and traces.

| Scope | Attempts | Requested wall time | Requested bytes per stream |
| --- | ---: | ---: | ---: |
| One call | 1 | 5,000 ms | 16,384 |
| One run, across packages | 4 | 15,000 ms | 49,152 |
| One workspace, rolling 60 seconds | 8 | 30,000 ms | 98,304 |

These ceilings allow three default calls per run, or four smaller ones.
The workspace can admit two full run budgets in a minute. The broker accepts
only reductions to the per-call defaults. The larger runner bounds below
remain independent safety limits.

After checking the selection and exact grant, the broker takes a PostgreSQL
workspace advisory lock. Using database time after the wait, it checks both
budgets and inserts one unique invocation claim in the same transaction.
A committed claim charges the full requested limits even if storage,
authorization, transport or cleanup subsequently fails. The time window
expires for workspace accounting only. The claim stays until workspace
deletion. The additive migration starts empty and grants no permissions.
Keep the rows through code rollback.

Verified reads happen outside locks. After the TLS handshake the broker
rechecks authorization and validates the complete tree under the consent
locks. It queues the single authenticated frame before releasing those locks
and waits for the reply outside the transaction. A separate deadline allows
25 seconds beyond the requested guest time for reservation, storage, TLS,
framing and teardown. Cancellation closes the channel and discards output.
Only a valid runner timeout can carry partial streams. A lost or invalid
reply yields `unknown`. Duplicates check access and return no cached data.
Results require a successful outcome audit and fresh authorization. The
audit contains IDs, the authorized path, duration and outcome. Claims never
store payloads. Both streams are masked and wrapped as untrusted data.

## Assistant and background requests (#1930)

Send `skillScript` with `taskRole` on an assistant message or a manual
agent run. Supply `installationId`, a literal `path` and a fresh UUID
`requestId` for one deliberate request. Reuse it on every reconnect and
retry. The server derives the claim ID from the authenticated user,
workspace and request ID. Changing model calls, steps or worker attempts
cannot create another claim. A new request requires a new deliberate act.

The package must load through normal selection. Personal scripts require
an explicit `skillIds` pick on the owner's private thread. Private script
results seal the thread. Background runs always use the workspace audience.
A matching tool allowlist, model capability, configured peer and exact grant
are required to offer `run_skill_script`. The broker checks again on use.
The tool accepts only the selected path and optional arguments, input and
reduced limits. It consumes a normal tool call and never schedules a write.
Keep `SKILL_SCRIPTS_ENABLED=false` and `SKILL_RUNNER_REAL` unset.

## MCP requests (#1931)

Use `knowledge_run_skill_script` only for a deliberate invocation. A write
key or OAuth grant with the agents toolset identifies the external caller.
The unbound development stdio server cannot execute. Never install,
interpolate or run downloaded package code locally.

Repeat the workspace, project, personal opt-in, installation, version,
activation, role and `readId` from `knowledge_load_skill`. The server checks
the exact Redis binding within its original 15 minutes. It never extends
the load or spends a file read. Each load has a server-derived run budget.
Choose one `requestId` UUID per explicit invocation and retain it even across
reloads and reconnects. The server binds it to the user, key and workspace.
Send a literal path and only the optional inputs below. A refused or
disconnected call gives no permission to retry with a new ID.
The private response preserves the broker's untrusted stream wrappers.
Keep the operator ceiling off and the runner disconnected.

## Request

The broker accepts only a raw manifest path, optional string array `argv`,
UTF-8 string `stdin` and optional lower budgets `timeoutMs` and `outputBytes`.
Reject unknown fields. Tools (#1930 and #1931) may expose a narrower subset.
Use literal NFC paths below `scripts/`, with no glob, traversal, link
resolution, normalization or case folding for lookup.

[prepareSkillScript](../../apps/api/src/skill-packages/skill-script-contract.ts)
checks compatibility independently of permission. It copies each resource
once, reconstructs the manifest with `validateSkillTree`, checks all six
descriptor fields and compares the versioned SHA-256 tree digest. The only
accepted source types are Python 3 (`.py`), Node.js (`.js`, `.mjs`, `.cjs`)
and POSIX sh (`.sh`), using canonical package media types. The executable bit
is part of the digest and never a grant. Require nonblank UTF-8 text and
reject binary controls and known executable, archive and image signatures.
A shebang is optional. If present, allow only `#!/bin/NAME`,
`#!/usr/bin/NAME` or `#!/usr/bin/env NAME` matching the selected interpreter
without flags. A Bash shebang fails even when review recognized shell code.
These checks cannot prove syntax, portability or safety.

The [shared contract](../../packages/contracts/src/ai/skills.ts) carries
decoded byte arrays. The authenticated transport must preserve bytes exactly.
This example uses UTF-8 literals for the three small files, without final
newlines. The digest covers all three. Only a successful **policy** decision
may authorize this request.

```ts
const bytes = (s: string) => new TextEncoder().encode(s)
const entry = {
  path: 'scripts/example.py', kind: 'script', mediaType: 'text/x-python',
  executable: false, size: 8,
  sha256: 'd287bb7f9d15abdc5b6e98536263815744b6ef21c8f3c839fc434ca70d8efe99'
} as const
const request: SkillScriptRequest = {
  interpreter: 'python3', entry,
  digest: 'f459889e3878f5cb96c204a11a26be231f6fd7b2674240a6a790be04ecbd1103',
  argv: ['one argument'], stdin: '', timeoutMs: 5000, outputBytes: 16384,
  resources: [
    { file: { path: 'SKILL.md', kind: 'skill-md', mediaType: 'text/markdown',
      executable: false, size: 7,
      sha256: 'd029f87e3d80f8fd9b1be67c7426b4cc1ff47b4a9d0a8461c826a59d8c5eb6cd'
    }, bytes: bytes('Example') },
    { file: entry, bytes: bytes('print(1)') },
    { file: { path: 'templates/demo.md', kind: 'template', mediaType: 'text/markdown',
      executable: false, size: 5,
      sha256: '185f8db32271fe25f561a6fc938b2e264306ec304eda518007d1764826381969'
    }, bytes: bytes('Hello') }
  ]
}
```

## Limits and results

All bounds are inclusive integers. Apply defaults only to omitted inputs.
Reject invalid or oversized inputs before dispatch, without clipping them.
The broker may impose smaller budgets. The runner must independently refuse
missing or invalid resolved limits.

| Field | Default | Hard bound and behavior |
| --- | --- | --- |
| `argv` | `[]` | 0–32 strings, 4,096 UTF-8 bytes each, 16,384 bytes total excluding separators. Reject NUL and unpaired surrogates. |
| `stdin` | Empty | 0–65,536 UTF-8 bytes, no unpaired surrogates. Write exactly once and close input. |
| `resources` | Required | Current tree limits of 1,000 files, 2,097,152 bytes each and 16,777,216 bytes total. Reject omitted, duplicate, extra or conflicting files. |
| `timeoutMs` | 5,000 | 1–30,000 wall milliseconds. At the deadline terminate the entire sandbox and report timeout with bounded partial output. |
| `outputBytes` | 16,384 | 1–65,536 bytes **per stream**. Retain the prefix, mark that stream truncated on the first excess byte and discard further bytes while draining under deadline. Exactly full output has no marker unless more bytes arrived. |

Examples below show decoded replies for a four-byte stream limit. The
truncation flag is separate from bytes and can accompany any exit or timeout.

```ts
const empty = { bytes: bytes(''), truncated: false }
const full = { bytes: bytes('abcd'), truncated: true }
const replies: SkillScriptResult[] = [
  { status: 'exit', exitCode: 0, stdout: { bytes: bytes('1\n'), truncated: false }, stderr: empty },
  { status: 'exit', exitCode: 1, stdout: empty, stderr: full },
  { status: 'timeout', stdout: full, stderr: empty },
  { status: 'denied', reason: 'incompatible-shebang' },
  { status: 'unavailable', reason: 'runtime-unavailable' },
  { status: 'unavailable', reason: 'isolation-unavailable' }
]
```

Exit codes range from 0 (success) through 255. `unsupported-source` covers
data, binary and unsupported formats. `incompatible-shebang` identifies an
unsupported or conflicting interpreter declaration. Preserve existing
authorized inspection in either case. `runtime-unavailable` means a supported
interpreter is missing. Never suggest local execution. Reject malformed
replies via `parseSkillScriptResult` and expose only a generic failure.

## Threat model and enforcement

Assume hostile package authors, model input, connected clients and guest
output, even after review. The broker owns authorization. The runner (#1927)
owns confinement. A matching hash alone cannot establish either.

- **Substitution and cross-tenant access.** Authenticate the service channel.
  Bind a unique invocation ID to one immutable request. Reject replays and
  stale grants, including during concurrent changes. Recompute the tree,
  paths, file hashes, exact entry, interpreter and limits before materializing
  any file. Accept regular files only, with no symlinks, host paths or
  caller-selected mounts. Keep the verified tree read-only.
- **Argument injection.** Select a pinned image and absolute interpreter
  from a fixed runner table. Pass a fixed absolute guest entry path followed
  by individual argv elements. Never interpolate, evaluate a command string,
  honor shebang options or let arguments precede the entry.
- **Secrets and isolation failure.** Use a fresh non-root gVisor sandbox on
  a separate host, private scratch space, no inherited environment, Knowledge
  credentials, storage access, runtime sockets, network, package installs or
  privilege escalation. Fail closed if isolation cannot be verified. Never
  fall back to a host process or the connector host.
- **Exhaustion.** Bound the incoming frame before decoding, CPU, memory,
  processes, disk, wall time and both streams. Destroy the sandbox on every
  exit, failure, deadline, disconnect or cancellation. The broker must also
  enforce per-run and workspace budgets and deduplicate retries.
- **Disclosure and output injection.** Reauthorize before returning results.
  Treat both streams as untrusted bytes, handle split UTF-8 sequences, mask
  secrets and wrap model text with `wrapUntrusted`. Allow no automatic writes.
  Audit only authorized identifiers, version, path, duration and outcome.
  Keep source, stdin, argv, streams, credentials and raw exceptions out of
  errors and traces.
