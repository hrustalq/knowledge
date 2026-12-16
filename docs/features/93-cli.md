# 93 — `@knowledge/cli`: init, install, doctor, config

Issue [#1781](https://github.com/hrustalq/knowledge/issues/1781) — issue 2 of the
Connect AI milestone ([#1784](https://github.com/hrustalq/knowledge/issues/1784)
shipped the shared engine; [#1782](https://github.com/hrustalq/knowledge/issues/1782)
is the web wizard and [#1783](https://github.com/hrustalq/knowledge/issues/1783)
the memory subcommands and hooks).

**Status: shipped.** One published package, `@knowledge/cli`, binary `knowledge`:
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
with `npx @knowledge/cli`, `pnpm dlx`, `yarn dlx`, `bunx`.

### Commands

| Command | What it does |
| --- | --- |
| `knowledge init` | Interactive wizard when run bare; every answer is also a flag. Resolves the server, the key, the knowledge scope, the harnesses and the per-component scopes, saves the profile and installs. |
| `knowledge install` | Idempotent re-apply of the saved profile (or the flags given): prints a per-harness diff of `add` / `replace` / `unchanged` / `skipped` with the reason. |
| `knowledge doctor [--json]` | Config file (exists, 0600), server reachability (`/healthz`), auth (`/v1/me`), connection (`/v1/mcp/connection`), the key in use (scope, workspace pin), memory availability, and per harness the installed MCP entry and URL, the skill stamp and the capture kit version. Non-zero exit when any check fails, for CI. |
| `knowledge uninstall [--harness …] [--keep-config]` | Removes exactly what the ledger says the CLI wrote: a marked file, the MCP entry it merged in, the TOML table it upserted, the hook entries that run its script, the `.git/info/exclude` lines. Leaves everything it did not write. |
| `knowledge config` / `profile` | `list`, `use <name>`, `get <key>`, `set <key> <value>`, `path`. Profiles carry `url`, `workspaceId`, `projectId`, `bankId`, `apiKey` and `defaults.*`. `apiKey` reads back masked. |
| `knowledge hook <event>` | Runtime a harness hook entry calls (`session-start`, `stop`, `session-end`, `pre-compact`): reads the hook's JSON on stdin, resolves the profile and dispatches to a handler. Handlers land with [#1783](https://github.com/hrustalq/knowledge/issues/1783); it always exits 0 and prints nothing when an event has no handler, so a broken CLI can never wedge a session. |
| `knowledge version` / `--version` | CLI version (from the package, stamped at build) and the server product version when a profile is configured and reachable. |

### Flags

`--url`, `--profile`, `--harness` (multi: repeatable, comma-separated),
`--os macos|linux|windows` (auto-detected from `process.platform`), `--knowledge
all|workspace|project`, `--workspace <id>`, `--project <id>`, `--mcp global|project`,
`--hooks global|project`, `--skills global|project`, `--skill stack|single`,
`--kit yes|no`, `--auth env|flag|prompt|browser`, `--api-key`, `--yes`,
`--dry-run`, `--force`, `--json`, `--keep-config`, `--help`.

`--dry-run` writes nothing at all — not a harness file, not the config, not the
ledger. `--json` prints one JSON document on stdout and moves the human lines to
stderr; `install`, `doctor`, `uninstall`, `config list`, `config get`, `version`
all carry a stable shape.

### Config, profiles and the ledger

`~/.config/knowledge/config.json`, mode 0600, in a 0700 directory, schema
version 1:

```jsonc
{
  "version": 1,
  "activeProfile": "default",
  "profiles": {
    "default": {
      "url": "https://knowledge.hrustalq.dev",
      "workspaceId": "…",          // the key is pinned to it, or absent for all workspaces
      "projectId": "…",            // default project for capture/memory filing
      "bankId": "…",               // memory bank (#1783)
      "apiKey": "kn_…",            // never written when it came from the environment
      "harnesses": ["claude-code", "codex"],
      "defaults": { "os": "macos", "knowledge": "workspace", "mcp": "global", "skills": "global", "hooks": "project", "skill": "stack", "kit": true }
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

**`browser`** binds a loopback listener on `127.0.0.1:<port>`, opens
`<url>/setup/connect?cli_callback=http://127.0.0.1:<port>/callback`, and waits:
the Connect wizard mints the key and POSTs `{ apiKey }` back to that loopback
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
the fix. `--project` additionally stores the default project for capture/memory
filing.

### What is written where

Paths, formats, env syntax and refusals all come from `@knowledge/setup`'s
harness descriptors and `planFiles` — the same plan the API's curl installers
render. The CLI adds the filesystem side:

- **MCP config** — JSON merged (`@knowledge/setup/merge`), TOML upserted, both
  comparing parsed values so a matching entry is `unchanged` and never rewrites
  a person's formatting; a file that is not JSON/TOML is `skipped
  (unreadable-json|unreadable-toml)`. Project configs stay committable and
  key-free; clients that cannot read a key from the environment get it inline
  (`keyInline`).
- **Skills** — the stack (`knowledge-core` plus one skill per offered toolset)
  or a single `SKILL.md`, into the harness's skills directory. A folder whose
  file does not carry our marker is `skipped (exists-not-ours)` unless
  `--force`.
- **Capture kit** (`--kit yes`, default) — the harness hook set the CLI owns
  today: skill/rule, hook script and the hook entries merged into the client's
  settings, for Claude Code, Cursor and Codex. Project scope (the default) writes
  into the repository and is committable; `--hooks global` puts it under the
  harness's home directory and points the hook command at `$HOME` — Claude Code
  only, since Codex and Cursor have no global hooks (`no-global-hooks`). Memory
  hooks arrive with [#1783](https://github.com/hrustalq/knowledge/issues/1783).
- **Project-scope per-user files** (the skill stack, future hooks) also get a
  line in `.git/info/exclude` under a `# knowledge CLI — per-user generated files
  (not for commit)` header, so they stay out of `git status` without touching
  `.gitignore`. `uninstall` takes the line back out.
- Every refusal the descriptor names (`no-project-config`, `no-global-hooks`,
  `no-skills`, `manual-client`, `no-env-in-headers`, `os-unsupported`,
  `no-repo`, …) is printed as `skipped <part> (<scope>): <reason>` and stored in
  the report, never silently dropped.

### Doctor

Checks (`--json` carries the same list as `{ id, status, message, details }`):

| id | what |
| --- | --- |
| `config` | exists (fail when absent), mode must not be group/world readable (fail with the `chmod 600` fix) |
| `profile` | the active profile has a url |
| `server` | `GET /healthz` answers |
| `auth` | `GET /v1/me` answers — 401 names the next step |
| `connection` | `GET /v1/mcp/connection`: server name, MCP URL, auth mode, server version, skill stamp, kit version |
| `key` | the key in use, matched by prefix in `GET /v1/me/api-keys`: scope, workspace pin, toolsets (`warn` when unpinned) |
| `memory` | memory tools offered (`MEMORY_ENABLED`, key toolsets, person switch) and whether the key is workspace-pinned the way memory hooks need (`warn`) |
| `mcp:<harness>:<scope>` | the installed config has our entry and it points at the server's MCP URL (fail on missing/other URL) |
| `skills:<harness>:<scope>` | every installed skill file exists and carries the server's current stamp (fail on drift) |
| `kit:<harness>:<scope>` | the installed hook script's kit version equals `connection.skill.kitVersion` (fail on drift) |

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
- `hooks.spec.ts` — the hook runtime's never-throw contract.

`apps/web/src/entities/access/model/cli-handshake.spec.ts` — only a loopback
callback is accepted and the POST reports delivery.

## Deliberate deferrals

- **Memory subcommands and hooks** — `knowledge memory …` and the hook handlers
  are [#1783](https://github.com/hrustalq/knowledge/issues/1783); this issue ships
  the `hook` runtime skeleton and its contract.
- **The Connect wizard's multi-harness/OS/scope answers** —
  [#1782](https://github.com/hrustalq/knowledge/issues/1782). This issue adds only
  the `cli_callback` handshake to the existing wizard.
- **`--hooks global` writes only the capture kit**; global hooks for other
  harnesses are refused by their descriptors and nothing else installs there
  yet.
- **`uninstall` acts for the active profile** (or `--profile`), not every profile
  in the config at once.
