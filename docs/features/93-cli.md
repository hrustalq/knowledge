# 93 — `@hrustalq/knowledge-cli` setup, directory bindings and memory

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
run by `bin.knowledge`). Runtime dependencies include `smol-toml`, `yaml` and `jsonc-parser` for client files,
`semver` for release comparisons and `@clack/prompts` for the wizard.
`@knowledge/setup` and `@knowledge/contracts` are bundled from source. Installable
with `npx @hrustalq/knowledge-cli`, `pnpm dlx`, `yarn dlx`, `bunx`.

### Project discovery and MCP upgrades

[Command examples and recovery](../../packages/cli/README.md#find-a-project-or-paste-a-link)
cover the interactive wizard and scripts. The CLI and MCP use the same
[member path parser](../../packages/contracts/src/member-path/index.ts) and
reserved workspace and project names as the web router. `knowledge projects`
and `knowledge_list_projects` accept partial names. `knowledge resolve`,
`knowledge search`, and `knowledge_search` require a unique match for each
project. A pasted URL supplies a scope and remaining route. Only accessible
projects from the configured deployment can match.

`mcp list` walks known locations offline. `mcp check` verifies the configured
origin and expected generated fields. `mcp update` and `migrate` share one
review and apply path. Migration preserves older v1 profiles and directory
bindings. On the first managed change, v2 records the server fingerprint,
sign-in mode and origin, plus the original changed fields for adopted entries.
`migrate restore` can restore the original config and files if no intervening
edits exist. Newer schemas are refused. Unrelated MCPs stay outside the ledger.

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

`--url`, `--api-base`, `--profile`, `--harness` (multi: repeatable, comma-separated),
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
The selected profile supplies the REST base and credentials. The CLI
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

`~/.config/knowledge/config.json`, mode 0600, in a 0700 directory. This example shows the original v1 format. Managed updates and adoptions add v2 ownership data.

```jsonc
{
  "version": 1,
  "activeProfile": "default",
  "bindings": [],
  "profiles": {
    "default": {
      "url": "https://knowledge.hrustalq.dev/api",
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

### Migrate an existing v1 config to directory bindings

Keep your existing config and credentials. Until you add a binding, the CLI
continues to use your active profile and any explicit overrides. Bindings let
you switch repositories without running `knowledge config use`.

Start with `knowledge config list` and note the active profile. This example
uses existing profiles `work` and `docs`. Replace W1, P1, W2 and P2 with
workspace and project IDs from the corresponding servers. If you need a new
profile, run `knowledge init --profile docs --knowledge workspace --workspace W2`
outside bound directories and restore the previous active profile with
`knowledge config use <name>`. Clear any shell-wide `KNOWLEDGE_PROFILE`
override before testing directory selection. Check that URL and key overrides
are appropriate for each server.

```sh
knowledge bind set ~/src/shop --profile work --workspace W1 --project P1
knowledge bind set ~/src/shop/docs --profile docs --workspace W2 --project P2
knowledge bind show ~/src/shop/src
knowledge bind show ~/src/shop/docs/api
(cd ~/src/shop/docs/api && knowledge doctor)
```

The two inspections should show W1/P1 and W2/P2 respectively. `bind show`
explains local selection offline. Run `doctor` from the chosen directory to
check live access. The CLI writes no binding file to either repository.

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

### Selection and repair

| Priority | How the CLI chooses a target |
| --- | --- |
| 1 | `--profile`, then `KNOWLEDGE_PROFILE`. Either replaces the entire binding, including its workspace and project. `bind show` still reports the matched root. |
| 2 | The deepest matching canonical directory. A nested Git repository inherits the parent until it gets its own binding. |
| 3 | The active profile. With no project pin, session memory can use the Git origin to infer a project. |

This order applies to `bind show`, `doctor`, `version`, `memory` and `hook`.
Hooks use the event's `cwd` when present. A path such as `shop-old` or a
linked worktree outside `shop` needs its own binding to select the same target.
Symlinks to a live directory follow its physical path.

Explicit `--workspace` and `--project` options override the selected IDs.
Changing workspace with a project pin requires an explicit project too.
The CLI checks `--url` and `--api-key` first, then `KNOWLEDGE_URL` and
`KNOWLEDGE_API_KEY`, then the stored connection. A binding requires its profile's server. The CLI
refuses to forward a stored key to another REST base, including a different
prefix on the same host. `--api-base` selects an explicit mount. `--url` can
also carry a member link or the reserved `/api` base. A member link must
match the web origin and leaves the configured REST base intact.

If a target stops working, check `knowledge bind list` for stale roots and
missing profiles. A missing, inaccessible or redirected root blocks lookup
through that path. Restore the directory or remove the exact stored root
offline, then bind the new location. Restore a missing profile or replace
the target with `bind set`. For revoked project access, check the key's
workspace pin and project permissions with `doctor`. A failed check stops
the command. Automatic hooks exit quietly without trying a parent.

```sh
knowledge bind remove ~/src/shop/docs --dry-run
knowledge bind remove ~/src/shop/docs
knowledge bind show ~/src/shop/docs/api
```

If the directory still exists, this last command now shows W1/P1.
Removing an unbound descendant leaves its ancestor intact.

### Command scope and memory sharing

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
A project binding alone grants no sharing permission. Manual recall and
retain default to personal memory. Imports and automatic session saves stay
owner-only. Automatic startup recall can include both personal and accessible
project memory. To read project memory manually, supply `--project <id>`.
An explicit bank name or row UUID must be visible in the selected workspace
and match the bound project.

To share a reviewed, standalone decision, run the following from the intended
directory. Keep private drafts, files and transcript context out of the decision.

```sh
knowledge bind show
knowledge memory retain "Use UTC for order timestamps" --share-with-project
```

Binding edits never save environment overrides. The **ledger** (`installs`) records
the path, action, ownership marker, skill stamp and kit and CLI versions for
each installed file. `doctor` uses it to name drift and `uninstall` uses it to
identify files the CLI owns.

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
`<web-origin>/setup/connect?cli_callback=http://127.0.0.1:<port>/callback`, and waits:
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
| `mcp:<harness>:<scope>` | the expected server map has our entry and the verified MCP URL. With known sign-in mode, compare the generated fields too |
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
  profile, `--version`, `hook`. The #1857 regression starts with a v1 config,
  binds two repositories against separate HTTP servers and checks both
  request logs during revocation, recovery, override and removal.
- `directory-bindings.spec.ts` and `target.spec.ts` cover canonical roots,
  stale paths, override precedence, key restrictions and server validation.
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
