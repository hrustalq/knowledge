# 93 — `@hrustalq/knowledge-cli`: init, install, doctor, config

Issue [#1781](https://github.com/hrustalq/knowledge/issues/1781) — issue 2 of the
Connect AI milestone ([#1784](https://github.com/hrustalq/knowledge/issues/1784)
shipped the shared engine; [#1782](https://github.com/hrustalq/knowledge/issues/1782)
is the web wizard and [#1783](https://github.com/hrustalq/knowledge/issues/1783)
ships the memory subcommands and hooks — see below).

**Status: shipped.** One published package, `@hrustalq/knowledge-cli`, binary `knowledge`:
a cross-harness, cross-OS, re-runnable way to connect an AI client to a
deployment — detect what is already there, install or update it, check it, and
take it back out again.

## The problem

Connecting a client was only possible through per-client curl scripts rendered
by the API (`GET /v1/mcp/setup/install?client=…`). Those are POSIX shell, write
blind (they cannot tell what is already there), and there is no way to ask "is
my connection still right?" or to remove what they wrote. Windows had no path at
all beyond hand-editing configs.

## What

**`packages/cli`** — ESM, Node ≥ 20, bundled to one file by tsup (`dist/index.js`,
run by `bin.knowledge`). Runtime deps: `smol-toml` (reading a TOML config back
for detection and drift) and `@clack/prompts` (the interactive wizard);
`@knowledge/setup` and `@knowledge/contracts` are bundled from source. Installable
with `npx @hrustalq/knowledge-cli`, `pnpm dlx`, `yarn dlx`, `bunx`.

### Commands

| Command | What it does |
| --- | --- |
| `knowledge init` | Interactive wizard when run bare; every answer is also a flag. Resolves the server, the key, the knowledge scope, the harnesses and the per-component scopes, saves the profile outside bound directories and installs. |
| `knowledge install` | Idempotent re-apply of the saved profile (or the flags given): prints a per-harness diff of `add` / `replace` / `unchanged` / `skipped` with the reason. |
| `knowledge skills lock --harness <id>` | Export a version 1 JSON lock on stdout for the authorized generated stack. |
| `knowledge install --lock <file> --skills project\|global` | Verify the current rendering and apply just the selected files for the locked harness. |
| `knowledge bind set <path> --profile <name> --workspace <id> --project <id>` | Verify and save a directory target. Preview with `--dry-run`. Replacing an existing target requires confirmation or `--yes`. |
| `knowledge bind remove <path>` | Remove just that root offline, even if the directory moved or the profile disappeared. |
| `knowledge bind show [path] [--json]` | Inspect the matched root, effective profile, server, workspace and project offline. Defaults to the current directory. Each value identifies its source. Only the source of the API key is shown. |
| `knowledge bind list [--json]` | List private bindings offline, including stale roots and missing profiles. |
| `knowledge doctor [--json]` | Config file (exists, 0600), server reachability (`/healthz`), auth (`/v1/me`), connection (`/v1/mcp/connection`), the key in use (scope, workspace pin), memory availability, and per harness the installed MCP entry and URL, the skill stamp and the capture kit version. Non-zero exit when any check fails, for CI. |
| `knowledge uninstall [--harness …] [--keep-config]` | Removes exactly what the ledger says the CLI wrote: a marked file, the MCP entry it merged in, the TOML table it upserted, the hook entries that run its script, the `.git/info/exclude` lines. Leaves everything it did not write. |
| `knowledge config` / `profile` | `list`, `use <name>`, `get <key>`, `set <key> <value>`, `path`. Profiles carry `url`, `workspaceId`, `projectId`, `agentKey`, `apiKey` and `defaults.*`. `apiKey` reads back masked. |
| `knowledge memory …` | The whole `/v1/memory` surface (#1783): `banks list\|create\|get\|bind\|delete`, `profile`, `settings`, `retain`, `recall`, `reflect`, `consolidate`, `memories list\|show\|forget\|promote\|history`, `forget <id>`, `observations list\|scopes\|delete`, `mental-models`, `directives`, `operations`, `stats`, plus `import <path>` (a `memory.jsonl`, a `memories/`/`memory-bank/` folder, or a bounded `CLAUDE.md`/`AGENTS.md` extract as a loop of ≤100-item retains) and `revoke --query\|--before` (list → confirm → delete). Owner-only unless an explicit `--bank` or a reviewed `--share-with-project` decision selects another destination. |
| `knowledge hook <event>` | Runtime a harness hook entry calls (`session-start`, `stop`, `session-end`, `pre-compact`): reads the hook's JSON on stdin, resolves the profile and runs the event under the profile's `defaults.memory` mode — `auto` recalls and injects memories at session start and retains a bounded digest (≤ 4000 chars, newest transcript messages) as `session:<harness>:<id>` at stop/session-end/pre-compact; `nudge` prints a one-line reminder; `off` does nothing. Always exits 0 so a broken CLI can never wedge a session. |
| `knowledge version` / `--version` | CLI version (from the package, stamped at build) and the server product version when a profile is configured and reachable. |

### Flags

`--url`, `--profile`, `--harness` (multi: repeatable, comma-separated),
`--os macos|linux|windows` (auto-detected from `process.platform`), `--knowledge
all|workspace|project`, `--workspace <id>`, `--project <id>`, `--mcp global|project`,
`--hooks global|project`, `--skills global|project`, `--skill stack|single`,
`--kit yes|no`, `--memory auto|nudge|off`, `--auth env|flag|prompt|browser`, `--api-key`, `--yes`,
`--dry-run`, `--force`, `--json`, `--keep-config`, `--help`; `memory` adds `--bank`, `--share-with-project`, `--propose-skill`,
`--query`, `--before`, `--file`, `--stdin`, `--tag`, `--type`, `--limit`/`--offset`,
`--document-id`, `--context`, `--name`/`--mission`/`--title`/`--kind`/`--content` and the
resource flags.

`--dry-run` writes nothing at all — not a harness file, not the config, not the
ledger. `--json` prints one JSON document on stdout and moves the human lines to
stderr; `install`, `doctor`, `uninstall`, `config list`, `config get`, `version`
all carry a stable shape.

### Reproduce a reviewed stack (#1865)

Follow the [CLI lock workflow](../../packages/cli/README.md#pin-generated-skills).
The selected profile supplies the deployment origin and credentials. The CLI
checks the lock source before any request and refuses redirects. The stamp
from `/v1/mcp/connection` and each marked `SKILL.md` from `/v1/mcp/skills` must
match. There is no offline replay. Learned procedures stay on the live MCP
path so revocation and rollback still apply.

Preview and apply use the same verified files and ledger checks. Project
installs require a repository with a local Git exclude file under its root.
The CLI rejects symlinks in destination paths, skips unverifiable files and
records only additions and replacements. A repeat leaves ledger timestamps
alone. The lock applies to one invocation and leaves profile defaults intact.

### Config, profiles and the ledger

`~/.config/knowledge/config.json`, mode 0600, in a 0700 directory, schema
version 1:

```jsonc
{
  "version": 1,
  "activeProfile": "default",
  "bindings": [],
  "profiles": {
    "default": {
      "url": "https://knowledge.hrustalq.dev",
      "workspaceId": "…",          // the key is pinned to it, or absent for all workspaces
      "projectId": "…",            // default project for capture and recall
      "agentKey": "external",      // personal memory for this agent and owner
      "apiKey": "kn_…",            // never written when it came from the environment
      "harnesses": ["claude-code", "codex"],
      "defaults": { "os": "macos", "knowledge": "workspace", "mcp": "global", "skills": "global", "hooks": "project", "skill": "stack", "kit": true, "memory": "nudge" }
    }
  },
  "installs": [
    {
      "profile": "default", "harness": "claude-code", "part": "mcp", "scope": "global",
      "path": "~/.claude.json", "repoRoot": null, "action": "merge-json", "marker": "knowledge",
      "skillStamp": null, "kitVersion": null, "cliVersion": "0.69.0", "writtenAt": "…"
    }
  ]
}
```

The optional `bindings` array stores a canonical absolute `root`, `profile` name,
`workspaceId` and `projectId` per directory. Existing v1 files start with no
bindings. The CLI reads them only from the private user config. If an entry
is malformed or two roots coincide, the CLI identifies the entries to fix
and leaves the file untouched. Removing the last install keeps the config
while any bindings remain.

Run `bind set` with an existing profile and a readable directory. The CLI
resolves symlinks and checks the profile's server, workspace-pinned REST key
and project online, including during `--dry-run`. Automatic memory requires
capture access. Other modes require read access. Only the root and three
identifiers go into the binding. The profile and install ledger stay intact.

Repeating the same target leaves the file untouched. For a different target
at the same root, review the old and new values before confirming. Use
`--dry-run --json` for a machine-readable preview and `--yes` to apply it.
Without a terminal or with `--json`, replacement exits nonzero unless you
pass `--yes` or request a dry run. Cancelling leaves the old binding in place.

Use `bind list` to find the exact root for `bind remove`. Removal works
offline and supports `--dry-run`. Removing a child reveals the parent binding.
An unbound subdirectory cannot remove its parent.

The local matcher selects the deepest bound ancestor of the physical directory.
Nested Git repositories inherit a binding. A separate worktree outside the root
does not. A missing, inaccessible or redirected root is stale. A lookup through
that root stops before it can select a parent.

`bind show`, `doctor`, `version`, `memory` and `hook` prefer `--profile`, then `KNOWLEDGE_PROFILE`,
then the directory binding, then the active profile. A profile override replaces
the entire binding. The matched root remains visible in `bind show`. Changing
a workspace with a project pin requires an explicit `--project`. Inspection
leaves the active profile unchanged.

In a bound directory, `init`, `install`, `skills lock` and `install --lock` follow
the same selection rules. They verify the existing key, workspace and project
before fetching skills or changing files. A project binding takes precedence
over a saved `knowledge: all` default. Omit `--knowledge` to keep the pin.
Use an existing workspace-pinned key. Run browser setup from an unbound
directory if you need a new key. Bound setup refuses global MCP configurations
that would store a key inline. Use OAuth where supported or configure those
clients separately.

Bound installs record files under the selected profile in the ledger. They
leave the active profile, saved credentials, harness list and defaults alone,
even with a one-time override. The profile's `defaults.memory` still controls
what the installed hooks do at runtime. Outside bindings, explicit setup can
create and activate profiles as before.

`config` (alias `profile`) and `uninstall` ignore the directory. They select
`--profile`, then `KNOWLEDGE_PROFILE`, then the active profile. For example,
`knowledge config set defaults.memory nudge --profile team` changes the mode
for every directory using `team`. Preview that profile's files across repositories
with `knowledge uninstall --profile team --dry-run`.

Hooks select the profile and memory mode from the event's `cwd`, using the
process directory only when the field is absent. An unusable directory skips
the event. Automatic hooks verify read access before startup recall and capture
access again before each owner-only save. If verification fails the hook exits
quietly without using another target. `nudge` and `off` stay offline.

Memory commands verify the selected server, workspace pin, access level and
project before sending content. A binding takes precedence over Git inference.
An unmatched path can still use the Git origin when the profile has no project.
Use `--project <id>` for project recall and `--share-with-project` to share a
reviewed decision. Retain defaults to personal memory. Imports stay personal.
An explicit bank name or row UUID must be visible in the selected workspace
and match the bound project. Use `--profile` to select a different target.

Environment overrides, never written back: `KNOWLEDGE_URL`, `KNOWLEDGE_API_KEY`,
`KNOWLEDGE_PROFILE`. The **ledger** (`installs`) is what makes `uninstall`
trustworthy and `doctor` able to name what drifted: per file — where it is, its
action (write / merge-json / upsert-toml), the marker proving it is ours, the
skill stamp and kit version it was installed from, and the CLI version that
wrote it.

### Auth

`--auth` picks how the key is obtained; without it the order is `--api-key`,
then `KNOWLEDGE_API_KEY`, then the stored profile key (and a keyless run for an
`AUTH_MODE=none` deployment). `env` refuses an unset variable rather than
falling back. `prompt` is a hidden terminal prompt.

The separate `--sign-in oauth|key` option controls the MCP configuration
written for clients. OAuth-capable tools use their own sign-in when the server
offers it and the user selects OAuth. Other tools keep their key configuration.
The profile remembers this choice for `install`.

**`browser`** binds a loopback listener on `127.0.0.1:<port>`, opens
`<url>/setup/connect?cli_callback=http://127.0.0.1:<port>/callback`, and waits:
the Connect wizard opens the key form with the requested workspace and
suggests the access needed by the selected hooks. After confirmation it POSTs `{ apiKey }` back to that loopback
URL (`apps/web/src/entities/access/model/cli-handshake.ts`; only a loopback
`http://…/callback` is ever accepted, so a query string cannot point a key at
another host). Pasting the key into the terminal does the same thing when the
page cannot reach the loopback — the key stays on screen in the wizard.

### Knowledge scope and pinning

`--knowledge all` leaves the key unpinned. `workspace` and `project` pin the key
to one workspace: an unpinned **write** key mints a new key pinned to that
workspace (`POST /v1/me/api-keys`, named `Knowledge CLI`) and stores it in the
profile; a key pinned elsewhere, a read/capture key, or a key handed over through
`KNOWLEDGE_API_KEY` (which would keep overriding the stored one) is refused with
the fix. `--project` additionally stores the default project for capture and memory
recall.

### What is written where

Paths, formats, env syntax and refusals all come from `@knowledge/setup`'s
harness descriptors and `planFiles` — the same plan the API's curl installers
render. The CLI adds the filesystem side:

- **MCP config** — JSON merged (`@knowledge/setup/merge`), TOML upserted, both
  comparing parsed values so a matching entry is `unchanged` and never rewrites
  a person's formatting; a file that is not JSON/TOML is `skipped
  (unreadable-json|unreadable-toml)`. Project configs stay committable and
  key-free. Outside bindings, global clients that cannot read a key from the
  environment get it inline (`keyInline`).
- **Skills** — the stack (`knowledge-core` plus one skill per offered toolset)
  or a single `SKILL.md`, into the harness's skills directory. A folder whose
  file does not carry our marker is `skipped (exists-not-ours)` unless
  `--force`. The CLI records a SHA-256 hash of each generated playbook.
  Normal reinstall and uninstall preserve local changes, including edits that
  leave the stamp intact. A differing playbook from an older install without
  a recorded hash is skipped as `unverified-skill`. Back up your changes
  and move the old file aside before reinstalling. Review `--dry-run`
  before using `--force`, which can overwrite local files.
- **Learned skills** load on demand over MCP. Setup checks which tools the
  connection offers. It never writes learned procedures to the skills
  directory. See [the Claude Code and Codex walkthrough](80-memory-banks.md#cross-client-skills-1836).
- **Capture kit** (`--kit yes`, default) — the harness hook set the CLI owns
  today: skill/rule, hook script and the hook entries merged into the client's
  settings, for Claude Code, Cursor and Codex. Project scope (the default) writes
  into the repository and is committable; `--hooks global` puts it under the
  harness's home directory and points the hook command at `$HOME` — Claude Code
  only, since Codex and Cursor have no global hooks (`no-global-hooks`).
- **Memory hooks** (`--memory auto|nudge|off`, default `nudge`; `init` always
  asks) — #1783. `knowledge-memory.sh` and `knowledge-memory.ps1` (neither holds
  a URL or a key; they call `knowledge hook <event> --harness <id>`) plus the
  entries merged into the harness settings for Claude Code (global, project),
  Antigravity (global, project) and Codex (project only), registering the form
  for the target OS. All three use `SessionStart` and `Stop`. Claude Code also
  uses `SessionEnd` and `PreCompact`. In Codex, one start hook handles
  `startup`, `resume` and `compact`. To upgrade a Stop-only install, rerun
  `knowledge install` in the project, trust both memory hooks in `/hooks` and
  run `knowledge doctor`. Reinstalling keeps one entry per event alongside
  the capture kit. A pinned key that can recall via MCP can use `nudge`.
  Automatic hooks also require editor access, an unrestricted capture or write
  key. Setup and doctor resolve the owner-only destination and any eligible
  project for recall without saving a test memory. Existing `bankId` and
  `hookBankId` values are ignored. See [migration and explicit project sharing](80-memory-banks.md#external-session-memory-1830).
  If verification fails, automatic setup
  stops before writing the profile or hooks. Ledger part `memory-hooks`.
- **Project-scope per-user files** (the skill stack, future hooks) also get a
  line in `.git/info/exclude` under a `# knowledge CLI — per-user generated files
  (not for commit)` header, so they stay out of `git status` without touching
  `.gitignore`. `uninstall` removes the line when it removes the file.
- Every refusal the descriptor names (`no-project-config`, `no-global-hooks`,
  `no-skills`, `manual-client`, `no-env-in-headers`, `os-unsupported`,
  `no-repo`, …) is printed as `skipped <part> (<scope>): <reason>` and stored in
  the report, never silently dropped.

### Doctor

Checks (`--json` carries the same list as `{ id, status, message, details }`):

| id | what |
| --- | --- |
| `config` | exists (fail when absent), mode must not be group/world readable (fail with the `chmod 600` fix) |
| `profile` | the selected profile has a URL |
| `server` | `GET /healthz` answers |
| `auth` | MCP-only credentials authenticate through the connection response. Other keys use `GET /v1/me` |
| `target` | For a selected workspace, check the key pin and read access with `GET /v1/mcp/connection` and project eligibility with `GET /v1/memory/session`, even when automatic memory is off. Only the effective profile’s ledger is checked. |
| `connection` | `GET /v1/mcp/connection`: server name, MCP URL, auth mode, server version, skill stamp, kit version |
| `key` | scope, pin and MCP-only status from the authenticated connection (warn when unpinned or unknown) |
| `memory` | effective MCP access and eligibility for automatic REST hooks, including selected bank verification for an automatic profile |
| `mcp:<harness>:<scope>` | the installed config has our entry and it points at the server's MCP URL (fail on missing/other URL) |
| `skills:<harness>:<scope>` | checks platform playbooks against the recorded hash and current server stamp |
| `learned-skills` | checks for both live MCP tools, warns if unavailable and skips if the connection cannot be verified |
| `kit:<harness>:<scope>` | the installed hook script's kit version equals `connection.skill.kitVersion` (fail on drift) |
| `memory-hooks:<harness>:<scope>` | the installed memory hook scripts exist and the harness settings carry our entries for every event the harness supports, matching the profile's memory mode (fail on a missing entry or lost access, warn when mode is `off` and hooks are still installed) |

Exit code 1 when any check is `fail`; warnings never fail. A harness named with
`--harness` that has no ledger entries reports `warn: not installed`.

## Release

The CLI's version **tracks the product tag**: `CLI_VERSION` is injected from
`packages/cli/package.json` at build (`tsup` `define`), and the release PR bumps
`packages/cli/package.json` alongside `PRODUCT_VERSION` (the one public-package
exception in [docs/versioning.md](../versioning.md)). Publishing runs on the
`v*` tag in `deploy.yml` (`publish-cli`, after the tag is verified on `main`)
through **npm trusted publishing** (OIDC, no stored token) with `--provenance`.

## Tests

`packages/cli/test/`:

- `integration.spec.ts` — a throwaway `HOME` and a temp git repository against a
  local stand-in for the API: `init` for every harness at global scope, a second
  run changes nothing, project scope (key-free `.mcp.json`, excluded skill,
  committable kit), global kit for Claude Code only, doctor → drift (URL, skill
  stamp, kit version) → reinstall → clean doctor → uninstall removes only what
  was written, `--keep-config`, `--dry-run` writes nothing, workspace pinning
  mints and stores a pinned key, env overrides are never persisted, config /
  profile, `--version`, `hook`.
- `args.spec.ts` — every documented flag, unknown flag, missing value, closed
  sets.
- `fileops.spec.ts` — JSON/TOML merge planning (add / unchanged / replace /
  unreadable) and unmerge.
- `config.spec.ts` — 0600, schema, env overrides, dotted keys, paths.
- `hooks.spec.ts` — the hook runtime's never-throw contract and the memory handlers: nudge / auto / off, injected context capped, the bounded session digest, transcript parsing, retained document id and update modes.
- `hook-install.spec.ts` — the memory hook plan: shell and PowerShell scripts, merged entries beside the capture kit's Stop hook, convergence, per-harness scopes and every refusal reason.
- `memory.spec.ts` — route mapping for every `knowledge memory` subcommand, `import` sources and caps, and `revoke`'s list → confirm → delete.

`apps/web/src/entities/access/model/cli-handshake.spec.ts` — only a loopback
callback is accepted and the POST reports delivery.

## Deliberate deferrals

- **The Connect wizard's multi-harness/OS/scope answers** —
  [#1782](https://github.com/hrustalq/knowledge/issues/1782). This issue adds only
  the `cli_callback` handshake to the existing wizard.
- **`--hooks global` writes the capture kit and the memory hooks**; global hooks
  for the other harnesses are refused by their descriptors.
- **`uninstall` acts for the active profile** (or `--profile`), not every profile
  in the config at once.
