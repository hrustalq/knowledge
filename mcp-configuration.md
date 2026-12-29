# Configure Knowledge MCP

Connect an AI client to an existing Knowledge deployment over the Model Context
Protocol (MCP). You need access to the deployment and Node.js 20 or later for
the CLI. If you are running the platform yourself, start with the
[server setup guide](configuration.md).

- [Set up a client with the wizard](#set-up-a-client-with-the-wizard)
- [Set up Codex with a prefixed API](#set-up-codex-with-a-prefixed-api)
- [Configure a client manually](#configure-a-client-manually)
- [Verify the connection](#verify-the-connection)
- [Find a project and search its pages](#find-a-project-and-search-its-pages)
- [Review and update existing connections](#review-and-update-existing-connections)
- [Migrate or restore an older setup](#migrate-or-restore-an-older-setup)
- [Troubleshoot](#troubleshoot)

## Set up a client with the wizard

Open a terminal in the local repository where you work and run the latest
published CLI.

```sh
npx @hrustalq/knowledge-cli@latest init
```

The examples below use `knowledge`. For a one-off run, replace it with
`npx @hrustalq/knowledge-cli@latest`. To make the command available to
client hooks, install it on your PATH.

```sh
npm install --global @hrustalq/knowledge-cli@latest
```

> **Using this checkout before release?** The expanded wizard, project lookup,
> `mcp` and `migrate` commands are in this branch. If the published CLI lacks
> them, run `bun run --filter @hrustalq/knowledge-cli build` from the repository
> root after installing dependencies. Substitute `node /absolute/path/to/knowledge/packages/cli/dist/index.js`
> for `knowledge` below. Name and path arguments in MCP tools also require a
> server running the updated MCP implementation.

1. **Choose Set up this project.** Pick a profile name for the deployment.
   Enter the REST base, such as `https://knowledge.hrustalq.dev/api`. For a
   root-mounted API, enter the web origin or paste a full member link.
2. **Sign in.** Use the browser or paste a key into the private prompt. For
   search, start with read access. You can also create a key in Knowledge
   under **Settings → AI → Connect**. Supported MCP clients can use browser
   OAuth. The CLI still needs its own credential for setup and checks.
3. **Choose what the connection can reach.** Select all accessible workspaces,
   one workspace, or a project. Type a name or slug to narrow the choices.
   A project link supplies both workspace and project. Review any request to
   create a workspace-pinned key. The selected project is a default for filing
   and search. The key and server permissions control access.
4. **Choose clients and file locations.** Global settings apply across projects.
   Project settings live in the current repository and may be shared through
   Git. Choose supported locations for MCP and skills. Capture and memory hooks
   are optional. Choose memory **off** to skip them or **nudge** for reminders.
5. **Review and confirm.** Check the profile, files and skipped entries before
   applying. If offered, bind the local repository to the selected project so
   later CLI commands pick the same target.

The CLI stores profiles, bindings and installation records in
`~/.config/knowledge/config.json`. Keep this file private. It can contain keys.

## Set up Codex with a prefixed API

If Connect AI shows `https://knowledge.hrustalq.dev/api/v1/mcp`, remove
`/v1/mcp` to get the REST base. Use the full base for `--api-base` or
`KNOWLEDGE_URL`. The wizard and `--url` also recognize the reserved `/api`
path. Use `--api-base` for any other prefix that could be a workspace name.
The CLI never probes alternative paths with your key.

If your saved profile already has the right base, skip `init`. Otherwise,
start in an unbound directory and approve **All workspaces** in the browser.

```sh
knowledge init --profile vpn --profile-only --api-base https://knowledge.hrustalq.dev/api \
  --auth browser --knowledge all --sign-in oauth --memory off --kit no
knowledge doctor --profile vpn
knowledge resolve https://knowledge.hrustalq.dev/vpn/ --profile vpn --json
knowledge install --profile vpn --harness codex --sign-in oauth --memory off --kit no --dry-run
knowledge install --profile vpn --harness codex --sign-in oauth --memory off --kit no
```

**CLI sign-in.** The browser opens `/setup/connect` on the web origin and
returns a CLI API key to a local callback. With all workspaces selected,
`doctor` can warn about an unpinned key and unavailable automatic memory.
The link above selects workspace `vpn` for this lookup. Its `projectId`
is `null` even when only one project is visible. Run `knowledge projects
--profile vpn` to see all accessible projects again.

**Codex sign-in.** Check that `~/.codex/config.toml` contains the full
`/api/v1/mcp` URL. Restart Codex and complete its separate OAuth prompt
(or run `codex mcp login knowledge`). Ask Codex to call `knowledge_whoami`
and check the account and workspaces. Both sign-ins work without copying
a token into a command or the repository.

## Configure a client manually

Use this route if you manage your own client files. The **Connect AI** page
generates settings for your deployment and client. Use the endpoint and server
name it displays. These examples assume a server named `knowledge` and API key
authentication.

| What you are configuring | Example |
| --- | --- |
| Web origin | `https://knowledge.hrustalq.dev` |
| REST base for the CLI | `https://knowledge.hrustalq.dev/api` |
| Member link for selecting a project | `https://knowledge.hrustalq.dev/personal/network/documents` |
| Streamable HTTP endpoint for the MCP client | `https://knowledge.hrustalq.dev/api/v1/mcp` |

Make `KNOWLEDGE_API_KEY` available to the process that launches your client.
A key saved in a CLI profile does not populate the client's environment.
Keep the environment references below literal. Never commit a key to a
repository. Merge the entry into any existing server map and preserve its
other entries.

### Claude Code

Use `.mcp.json` in the project or `~/.claude.json` for your user account.

```json
{
  "mcpServers": {
    "knowledge": {
      "type": "http",
      "url": "https://knowledge.hrustalq.dev/api/v1/mcp",
      "headers": { "Authorization": "Bearer ${KNOWLEDGE_API_KEY}" }
    }
  }
}
```

### Codex

Add this table to `~/.codex/config.toml`. If the table already exists, edit it
in place.

```toml
[mcp_servers.knowledge]
url = "https://knowledge.hrustalq.dev/api/v1/mcp"
bearer_token_env_var = "KNOWLEDGE_API_KEY"
```

### Cursor

Use `.cursor/mcp.json` in the project or `~/.cursor/mcp.json` for your user
account. Cursor uses the `env:` prefix in its header reference.

```json
{
  "mcpServers": {
    "knowledge": {
      "url": "https://knowledge.hrustalq.dev/api/v1/mcp",
      "headers": { "Authorization": "Bearer ${env:KNOWLEDGE_API_KEY}" }
    }
  }
}
```

## Verify the connection

Restart the client, approve the server if prompted, and finish any browser
sign-in. Ask the agent to run `knowledge_whoami` and report the workspaces and
projects it can see. Confirm the expected account and workspace before
requesting a page search.

If you configured a CLI profile, also run the following checks.

```sh
knowledge version
knowledge doctor
knowledge bind show
```

`doctor` checks the selected profile and its recorded installations.
`bind show` explains which profile and project the current directory selects.
The tool call in the client verifies that the client loaded the connection.

## Find a project and search its pages

Use part of a project name to discover candidates, then select one by exact
name, slug, ID or member link.

```sh
knowledge projects search net
knowledge resolve https://knowledge.hrustalq.dev/personal/network/documents --json
knowledge search "DNS settings" --project "Network"
knowledge search "DNS settings" --path /personal/network/documents
```

The link selects workspace `personal`, project `network` and route `/documents`.
The CLI looks up the corresponding IDs using your access. The shorter path
`/personal/documents` opens the workspace-wide documents view. A deeper page
link still scopes search to the project. If several projects match a name,
use the path from `knowledge projects` to select one.

An agent can make the same requests with MCP tools.

| Tool | Example arguments |
| --- | --- |
| `knowledge_list_projects` | `{"search":"net"}` |
| `knowledge_search` | `{"query":"DNS settings","project":"Network"}` |
| `knowledge_search` | `{"query":"DNS settings","path":"https://knowledge.hrustalq.dev/personal/network/documents"}` |

## Review and update existing connections

Run `knowledge init` and choose **Review all projects**, or use the commands
below. Replace `~/Projects` with a parent folder containing your checkouts.

```sh
knowledge mcp list --root ~/Projects
knowledge mcp check --root ~/Projects
knowledge mcp update --repo ~/Projects/shop --dry-run
knowledge mcp update --repo ~/Projects/shop --yes
```

- **List** reads local configuration files offline without launching servers.
  It includes global settings, the current repository, recorded installations,
  directory bindings and local folders known to Claude Code and Codex. Repeat
  `--root` for more folders. Review any unreadable files or scan limits.
  GUI-only registrations may be invisible.
- **Check** compares the CLI with the npm release and checks Knowledge entries
  against their verified deployments. A server can be behind the latest
  release even when its client configuration is current. The deployment
  operator handles server upgrades.
- **Update** changes managed Knowledge entries only. Use `--repo` to exclude
  global settings or `--entry` to select a reported entry ID. Preview broader
  changes with `knowledge mcp update --all-managed --dry-run`. Third-party
  servers remain untouched.

## Migrate or restore an older setup

Choose **Migrate an older setup** in the wizard. Existing v1 CLI profiles are
readable. If a shell installer or a manual edit created the connection, first
select or create a profile for the same deployment. The following example
creates a profile without installing client files. Skip the first command
if you already have a matching profile named `work`.

```sh
knowledge init --profile work --profile-only
knowledge migrate --profile work --root ~/Projects --dry-run
knowledge migrate --profile work --root ~/Projects --adopt ENTRY_ID --yes
```

Replace `ENTRY_ID` with an **adoptable** entry from the preview. Adoption
allows future Knowledge updates to manage that entry. A matching server name
alone is insufficient. Review custom commands and inline credentials manually.
Rotate any key exposed in a shared file.

The first managed update or adoption writes config v2. Older CLIs cannot read
it. If memory hooks call `knowledge`, upgrade the global CLI first and run
migration from that binary. Save the run ID printed after a change.

```sh
knowledge migrate restore RUN_ID --dry-run
knowledge migrate restore RUN_ID --yes
```

Replace `RUN_ID` with the saved ID. Restore refuses to overwrite later edits.
Recovery files in `~/.config/knowledge/recovery/` can contain credentials.
Keep them private. Restoring files cannot revoke a key created on the server.

## Troubleshoot

| Symptom | What to check |
| --- | --- |
| The client has no Knowledge tools | Check the active client file, restart the client and complete its trust or OAuth prompt. |
| The client gets a 401 while `doctor` passes | Check the client's own sign-in and whether its process receives `KNOWLEDGE_API_KEY`. |
| A project is missing | Check `knowledge_whoami`, the workspace pinned to your key and the profile shown by `knowledge bind show`. |
| A link belongs to another deployment | Select a profile for that origin. Use a separate credential for the other deployment. |
| An update reports a conflict | Inspect the named file and profile. Resolve local edits or ambiguous ownership before trying again. |

See the [CLI reference](packages/cli/README.md) for more on skills, memory
hooks, profiles and uninstalling a client.
The [CLI feature record](docs/features/93-cli.md) explains how the CLI tracks
what it installed and selects a profile for each directory.
