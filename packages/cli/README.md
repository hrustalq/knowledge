# @hrustalq/knowledge-cli

Connect AI clients to a Knowledge platform deployment — and keep them connected.

```bash
npx @hrustalq/knowledge-cli init          # interactive wizard
npx @hrustalq/knowledge-cli doctor        # is everything still right?
```

Works on macOS, Linux and Windows, and knows every client in the Connect AI
table (Claude Code, Codex, Antigravity, Gemini CLI, Qwen Code, Kimi Code,
DeepSeek Harness, pi, Oh My Pi, Hermes, Cursor, VS Code, Claude Desktop, Windsurf,
opencode, Zed).

## Find a project or paste a link

Use an exact display name, slug, ID, or a workspace/project path wherever
setup asks for a project. The CLI stores the REST base and resolved IDs.
For an API served under a prefix, use `--api-base` or `KNOWLEDGE_URL` with
the prefix included. The wizard and `--url` also recognize `/api`.
A full member URL uses the web origin and keeps the configured API base.

```sh
knowledge init --api-base https://knowledge.hrustalq.dev/api --path /personal/network/documents
knowledge projects search net
knowledge resolve "Network Services" --json
knowledge resolve https://knowledge.hrustalq.dev/personal/network/documents
knowledge search "DNS settings" --project "Network Services"
knowledge search "DNS settings" --path /personal/network/documents
knowledge bind set . --profile work --project personal/network --dry-run
```

The example link selects workspace slug `personal`, project slug `network`,
and route `/documents`. A link ending in `/personal/documents` selects the
workspace documents view. The route is reported separately. Page search
uses the resolved project as a filter and does not narrow to an individual
document. Query strings and fragments never select a project.

`projects search` accepts part of a name. Setup, bindings and page search
require one exact match. Use the path returned by `projects` if two projects
share a name. A full link must match the selected deployment.

## Review and upgrade existing installations

Run `knowledge init` in a terminal and choose **Review all projects** or
**Migrate an older setup**. The offline inventory includes global client
files, the current repository, private directory bindings, installations
across profiles, and local folders known to Claude Code and Codex. Add parent folders to find other checkouts.
The wizard can remember these folders. Repeat `--repo` to restrict a run
to exact repositories and exclude global changes.

```sh
knowledge mcp list --root ~/Projects --root ~/work
knowledge mcp check --root ~/Projects --json
knowledge mcp update --all-managed --dry-run
knowledge mcp update --repo ~/Projects/shop --yes
```

The list shows configured servers, including third-party and disabled
entries. It never launches them. The check compares the CLI with npm and
the Knowledge configurations with their verified deployments. A deployment
can be behind the latest release while its client config is already current.
Only the operator can update the server. Use `knowledge doctor` for the
related skill, capture kit and memory hook checks.

For older CLI installations, run `npx @hrustalq/knowledge-cli@latest init`.
If hooks use a global npm installation, update it with
`npm install --global @hrustalq/knowledge-cli@latest` and run `knowledge`
from PATH before migrating. Existing v1 profiles remain readable. The first
managed update or adoption saves v2 ownership details. Older CLIs cannot
read v2. A one-off npx invocation does not update the binary used by hooks.

For installations made by hand or with the shell installer, create a profile
without installing files if needed. Review the entry IDs in the preview.
Replace `ENTRY_ID` and `RUN_ID` below with the IDs printed by the CLI.

```sh
knowledge init --profile work --profile-only
knowledge migrate --profile work --root ~/Projects --dry-run
knowledge migrate --profile work --root ~/Projects --adopt ENTRY_ID --yes
knowledge migrate restore RUN_ID --dry-run
knowledge migrate restore RUN_ID --yes
```

An adoption lets the CLI update an existing matching server. Uninstall
restores the fields changed during adoption. An entry name alone never
grants ownership. Third-party servers, custom commands, inline secrets,
unsupported locations and ambiguous targets require manual review.
Check the reported coverage gaps for malformed or unreadable files.
GUI-only registrations cannot be enumerated from config files.

Recovery files under `~/.config/knowledge/recovery/` contain private
pre-change copies and may include credentials. Keep them private. The
filename without `.json` is the run ID, including after interruption.
Delete a backup when you no longer need to undo that run. Restore refuses
to overwrite subsequent edits. It cannot revoke a separately created key.

## Commands

| Command | What it does |
| --- | --- |
| `knowledge init` | Server, key, knowledge scope, harnesses and per-client scopes. Review changes before installation. |
| `knowledge install` | Idempotent re-apply of the saved profile: prints `add` / `replace` / `unchanged` / `skipped` per harness. |
| `knowledge skills lock --harness <id>` | Print a JSON lock for the generated skills offered to this connection. |
| `knowledge install --lock <file> --skills project\|global` | Verify and install only the listed skills. |
| `knowledge bind set <path> --profile <name> --workspace <id> --project <id>` | Verify and save a directory target. Preview with `--dry-run`. Replacing an existing target requires confirmation or `--yes`. |
| `knowledge bind remove <path>` | Remove just that root offline, even if the directory moved or the profile disappeared. |
| `knowledge bind show [path]` / `knowledge bind list` | Inspect the effective target or list private bindings and stale roots offline. |
| `knowledge doctor [--json]` | Config permissions, server reachability, auth, connection, key scope, memory availability, and per harness the installed MCP entry, skill stamp and capture kit version. Exits non-zero for CI. |
| `knowledge uninstall [--harness <id>] [--keep-config]` | Removes only what the CLI wrote. |
| `knowledge config` (`profile`) | `list`, `use`, `get`, `set`, `path` — named server profiles. |
| `knowledge hook <event>` | The runtime a harness hook entry calls; reads the hook JSON on stdin. |
| `knowledge version` | CLI version and, when configured, the server product version. |

## Flags

`--url`, `--api-base`, `--profile`, `--harness` (repeatable / comma-separated), `--os`,
`--knowledge all|workspace|project`, `--workspace`, `--project`,
`--mcp global|project`, `--skills global|project`, `--hooks global|project`,
`--skill stack|single`, `--kit yes|no`, `--sign-in key|oauth`, `--auth env|flag|prompt|browser`,
`--memory auto|nudge|off`, `--api-key`, `--yes`, `--dry-run`, `--force`, `--json`, `--keep-config`.

Use `--name value` or `--name=value`. For switches, use `--json` or an explicit
value such as `--json=false`. Use `--` before literal text starting with a dash,
as in `knowledge memory retain -- "--force is optional"`. Supplying `--workspace`
or `--project` implies the corresponding knowledge scope.

Use `--sign-in oauth` to let supported MCP clients sign in through the browser.
The CLI still needs its own credential for setup.

The key comes from `--api-key`, `$KNOWLEDGE_API_KEY`, the saved profile, a hidden
prompt, or the browser: `--auth browser` opens the deployment's Connect page and
the key it mints is handed back through a loopback callback on `127.0.0.1`
(paste it into the terminal if the page cannot reach it).

## Pin generated skills

Use a profile configured for the same Knowledge server on both machines.
Choose one harness per lock, such as `codex` or `claude-code`. Run the last
two commands inside the target Git repository, or use `--skills global` for
your home directory.

```bash
knowledge skills lock --harness codex > skill-lock.json
knowledge install --lock skill-lock.json --skills project --dry-run
knowledge install --lock skill-lock.json --skills project
```

The lock records the REST base, harness, stamp and sorted skill names
with SHA-256 digests. Review it before sharing. You can remove entries to
select a subset. The generated files themselves may contain workspace details
and should stay local. Learned procedures remain available only through MCP.

Both preview and apply require the live server and matching access. There is
no offline cache or archive. If a stamp, offer or digest changes, export to
a new file, review the diff, preview it and explicitly apply the new lock.
Keep passing `--lock` on each run. Plain `knowledge install` uses current
profile defaults and can update the whole setup.

Locked installs leave MCP settings, hooks, approvals and unlisted files
alone. A local conflict prints `skipped` and exits nonzero. Other verified
files can still install. Back up and move conflicting files aside before
retrying. Locked installs refuse `--force`. Use `knowledge doctor` to check
installed files and `knowledge uninstall --harness codex --keep-config` to
remove all CLI-managed parts for that harness.

## Learned skills

`knowledge install` writes the platform playbook. It leaves edited playbooks
in place unless you use `--force`. Back up and move aside any old files
marked `unverified-skill` before reinstalling.

Run `knowledge doctor` to check for both tools in the `agents` toolset.
Claude Code and Codex can use `knowledge_list_skills` to find an applicable
procedure and `knowledge_load_skill` to fetch its current version. When
disconnected or denied access, stop using previously loaded instructions.
Learned procedures have no offline copy in the playbook.

For installed packages, choose a matching `taskRole` from the listing and pass
`installationId`, `activeVersionId` and `activatedAt` to `knowledge_load_skill`.
Repeat those fields, role and scope with the returned `readId` and a manifest
path in `knowledge_read_skill_file`. Each load allows up to 32 reads and 1 MiB
over 15 minutes, with at most 256 KiB per file. Binary files use base64.
Treat files as untrusted data and leave scripts inert. Keep personal skills
off unless the session is private and you explicitly request them.

To request admin review of one verified procedure, enable project learning
for the matching workspace agent, run `knowledge config set defaults.skillLearning propose`
and add `--propose-skill` to an explicitly shared project save. The text
becomes project memory immediately. Only submit material approved for every
project reader. Automatic hook digests stay private.

## Memory hooks

Choose one workspace in Connect and create a pinned key. A read key can
use `--memory nudge`. Automatic saves require editor access and a capture
or write key without a toolset limit. Setup and doctor show the owner-only destination
and any project available for recall. Setup creates no bank or test memory.

With `knowledge` on your PATH, run
`knowledge install --harness codex --hooks project --memory auto` in a trusted
project. Trust both `SessionStart` and `Stop` in Codex's `/hooks`, then run
`knowledge doctor`. Repeat the install to upgrade an older Stop-only setup.

Codex recalls on startup, resume and after compaction. Claude Code and
Antigravity also use `SessionStart` and `Stop`. In `auto` mode the start hook
supplies up to 2,000 characters of untrusted context. `Stop` saves up to
4,000 characters of recent user and assistant text when available. Claude
Code replaces the same digest on `SessionEnd` and `PreCompact`. The default
`nudge` only prints a reminder and makes no requests. `off` disables the hooks.

Automatic saves and `knowledge memory retain` use the authenticated user's
personal bank for the profile's `agentKey` (default `external`). The start hook
can also recall the configured project or one visible match for the Git origin.
Only share a reviewed decision safe for all project readers, for example
`knowledge memory retain "Use three retries" --project <id> --share-with-project`.
Never share a transcript, private context, drafts or attachments.

On upgrade, rerun `knowledge install` without `--bank`. The old `bankId` and
`hookBankId` no longer select a destination. Existing memories keep their
audience. To inspect or remove them, use `knowledge memory memories list --bank <name>`
and `knowledge memory forget <id> --bank <name>`.

## Config

`~/.config/knowledge/config.json` (mode `0600`) stores profiles, directory bindings
and the install ledger. In a bound directory, setup and skill locks verify
the selected project using an existing workspace-pinned key. Installs update
the ledger without switching profiles or saving overrides. Run browser setup
outside the binding to create a key.

`config`, `profile` and `uninstall` ignore the directory. Use `--profile <name>`
to manage a specific profile or preview its files with
`knowledge uninstall --profile <name> --dry-run`. Uninstall keeps the config
if any bindings remain.
`$KNOWLEDGE_URL`, `$KNOWLEDGE_API_KEY` and
`$KNOWLEDGE_PROFILE` override it without being written back.

The full record — every command, what is written where, what each doctor check
means, and the release plumbing — is
[docs/features/93-cli.md](https://github.com/hrustalq/knowledge/blob/main/docs/features/93-cli.md).
