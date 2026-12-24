# Install and reuse Agent Skills

A skill package gives agents a procedure and the files it needs. Install it once
in the **Skill library** on your Knowledge site, then choose it for a task.
Two agents can use the same reviewed version. A third client can read it over MCP.

## Pick the right place

Open **Settings → AI → Skills**.

- **Skill library** (`/settings/ai/skills?tab=library`) holds built-ins and imported packages. Existing `/skills` links open this tab. Use **Manage packages** for candidates, history and changes.
- **Instructions** (`/settings/ai/skills`) holds manual text instructions and learned procedures with their own proposals and history. Pasting a complete `SKILL.md` into the library still creates a package.
- The [CLI lock](../../packages/cli/README.md#pin-generated-skills) describes generated instructions for a local coding harness. It contains the source, harness, stamp, names and hashes. It cannot install an imported package into Knowledge.

## Try a package with two agents

Use [status-filter-guide](../examples/status-filter-guide/SKILL.md). It contains
no scripts or credentials. You can upload the whole folder or make a ZIP from
the repository root. Choose a fresh output path so an old archive cannot add files.

```sh
(cd docs/examples && zip -r ../../status-filter-guide.zip status-filter-guide)
unzip -l status-filter-guide.zip
```

1. As a workspace admin, open **Import skill**. Set **Install for** to **Workspace** and choose **Write documentation**. Choose **Manual import → ZIP archive**. For this example keep the three files together.
2. Choose **Preview package**. Check the source, selected folder, declared name and tree digest. Open the file list. Expect the [instructions](../examples/status-filter-guide/SKILL.md), [checklist](../examples/status-filter-guide/references/checklist.md) and [template](../examples/status-filter-guide/templates/help-entry.md). Stop if you see an unexpected file.
3. Choose **Stage for review** only if the contents may go to the workspace model provider. This applies even to personal packages. Open **Manage packages**, inspect **Workspace review** and refresh while it runs. A pass can miss unsafe instructions. Read the findings and files yourself.
4. Once the exact version passes, check the target and purposes, choose **Activate version** and **Confirm change**. Before confirmation the candidate cannot guide a turn. A failed update leaves the previous activation in place. See [review and recovery](../architecture/21-skill-operations.md#review-a-candidate).
5. In AI agent settings (`/settings/ai/agents`), edit two interactive agents, for example Writer and Editor. Under **Pinned packages** choose the same workspace installation for each and save. To follow the example, use agents allowed to read skill files. A pin follows the installation across updates. It grants no access.
6. In the same project, open a fresh chat with each agent. Choose **Write documentation** under **Purpose** and pick the package explicitly with `/skill status-filter-guide`. Check its scope and version, especially if another package has the same name. Send the sample below to each.

> Add a project status filter. Draft the help entry using the checklist and its template. For this example, selecting Active shows only active projects. Clear shows all projects I can access. The empty state is undecided.

Look for **Show matching projects**, **Show all projects again** and **Open
questions**. The last section should flag the empty state. The instructions
load first. The agent can read supporting files as needed. Ask for the missing
file or check tool availability if the template was skipped. Opening a script
as a file never runs it.

## Choose a source

| Import method | What to supply | What to check |
| --- | --- | --- |
| GitHub | Public repository URL, optional branch, tag or commit and folder path | After you choose a purpose and enter the repository, Knowledge automatically lists up to 500 searchable folder paths at a pinned commit. For larger collections, enter the exact folder containing `SKILL.md`. Knowledge fetches and validates the selected package before showing its declared name. |
| skills.sh | `https://skills.sh/OWNER/REPO/NAME` or `OWNER/REPO` and the declared skill name | Knowledge resolves the name in the pinned GitHub tree. Check for duplicate names. |
| Skills Hub | `https://skills-hub.ai/skills/SLUG` or a slug | Check the linked repository and companions. A standalone listing needs the actual downloadable `SKILL.md` and must work without missing companions. A badge cannot approve it. |
| Manual import | Paste text or upload one `SKILL.md` for a self-contained procedure. Choose a folder or ZIP for companions. | Keep one package root. Folder uploads clear executable bits. A ZIP can preserve them, changing the digest even for identical text. |

Use public locators without credentials. Check provenance separately from the
digest. The [release-notes fixture](../../apps/api/test/fixtures/skills/release-notes/expected.json)
illustrates one manifest across sources. Its checklist and template are separate
files. The formatter changes between v1 and v2, so the full tree needs review again.

## Author a portable folder

Put exactly one root `SKILL.md` in UTF-8 at the top level or inside a single
enclosing folder. Use ordinary files and relative paths. Exclude symbolic links,
absolute paths, traversal and duplicate or case-colliding names before upload.
A Markdown link can climb from a nested file inside the package. Keep each
stored path within 255 UTF-16 units and 12 segments. The tree allows up to
1,000 files, 2 MiB each and 16 MiB total. Review has smaller limits.

| File or directory | Use |
| --- | --- |
| `SKILL.md` | YAML between two `---` lines, then Markdown. Up to 256 KiB including at most 64 KiB of frontmatter. |
| `references/`, `templates/`, `assets/` | Supporting material read on demand. Keep links relative to the Markdown file containing them. |
| `LICENSE`, `agents/openai.yaml` | License and optional agent metadata. Importing agent configuration leaves Knowledge settings unchanged. |
| `scripts/` | Source files to inspect. [Runtime compatibility and consent](../architecture/21-skill-operations.md#script-compatibility) are separate checks. |

Use one YAML mapping. Avoid aliases, anchors, duplicate keys, tags and merges.

- Required `name` uses 1–64 lowercase ASCII letters, digits and single interior hyphens. A folder mismatch warns and the declared name wins. Required `description` is a nonempty string up to 1,024 characters.
- Optional `license` is a string. `compatibility` is a nonempty string up to 500 characters. `metadata` maps strings to strings. Quote values such as numbers and booleans when they are meant as text.
- Boolean `disable-model-invocation: true` requires an explicit pick. A quoted string does not set that restriction. `allowed-tools` is an experimental string and Knowledge ignores its requests. Unknown fields produce warnings. Do not rely on other harnesses' hooks, tool grants or custom extensions.

## Scope and purpose

Scope determines who can use or change an installation. Purpose filters that set
for one task. The examples below are assignments, not limits on assignable roles.

| Scope | Who can read | Who manages | Example assignment |
| --- | --- | --- | --- |
| Built-in | Members including guests | Fixed by the release | The bundled release notes use `documentation`. Each built-in brief has its own recipient. |
| Workspace | Non-guest members | Workspace or platform admin | Share the example across two writers for `documentation`. |
| Project | People who can see the project, within the selected project and audience | Admin or an authorized project manager with manage access. Editor alone is insufficient. | Assign one client checklist to both `handoff-frontend` and `handoff-ui`. |
| Personal | Non-guest owner in private, including a viewer | Owner only, even when an admin asks | Use a private `handoff-backend` checklist. The conversation stays private. |

A shared run must be safe for its audience. Project access, membership and key
restrictions still apply at each read. Personal content cannot enter a shared
turn. Choose one or more explicit purposes when installing. A task uses one
matching role across all its selected packages. There is no wildcard.

### One request, four outcomes

Send **Add a project status filter** in the same project. In chat choose
**Write documentation** or **Prepare implementation handoff** and then
**Recipient**. For MCP use the exact `taskRole` below.

| Purpose or recipient | Role | What to ask for |
| --- | --- | --- |
| Write documentation | `documentation` | Explain how to filter, clear and recover from no matches. Mark unconfirmed behavior. |
| Backend | `handoff-backend` | Define valid status values, permission filtering before pagination and tests for inaccessible projects. |
| Frontend | `handoff-frontend` | Specify query state, page reset and how to ignore an older response after clearing. |
| UI | `handoff-ui` | Specify labels, keyboard focus, a visible reset and a screen reader announcement for no matches. |

**Ordinary chat** supplies no package role. Manual and learned procedures can
still apply. For a brief, include the objective and relevant pages in this
message. Without a matching pick or pin, Knowledge uses the recipient's
built-in when available. A stale or invalid explicit pick fails. Briefs omit
old turns, memory, attachments and unsaved drafts, and offer no model tools.
[Review the Markdown](09-ai-assistant.md#implementation-briefs-1941) before
copying it. Creating a tracker item and executing code each require a separate decision.

## Read the same version over MCP

Use a client with the agents toolset. In this JavaScript example, `call`
invokes a tool on one authenticated connection, rejects tool errors and decodes
the first JSON block. For a text file it also returns the second block as
`text`. Supply the actual workspace, project and installation IDs from the
example above. Use the same scope on every call.

```js
const scope = { workspaceId, projectId, taskRole: 'documentation' }
let offset = 0
let entry
do {
  const page = await call('knowledge_list_skills', { ...scope, offset })
  entry = page.packages?.find(p => p.installationId === installationId)
  offset = page.nextOffset
} while (!entry && offset != null)
if (!entry) throw new Error('Check the project, purpose and access')
const selection = { ...scope, installationId, activeVersionId: entry.activeVersionId,
  activatedAt: entry.activatedAt }
const loaded = await call('knowledge_load_skill', selection)
const read = { ...selection, readId: loaded.readId }
const checklist = await call('knowledge_read_skill_file', {
  ...read, from: 'SKILL.md', path: 'references/checklist.md'
})
const template = await call('knowledge_read_skill_file', {
  ...read, from: 'references/checklist.md', path: '../templates/help-entry.md'
})
```

Check `loaded.instructions`, `checklist.text` and `template.text` against the
three files. Treat them as untrusted input. Browsing without a role can list
all permitted roles. Loading a package requires one. Keep `activatedAt` even
when it is `null` for a built-in. For your own personal package add
`includePersonal: true` to the scope throughout. Never save a read ID. It expires
after 15 minutes and covers at most 32 reads, 256 KiB per file and 1 MiB total.
After expiry, refusal or a change, discard stale instructions and list and
load again. A rollback also requires a fresh load.

## Pin generated skills locally

With the [CLI](93-cli.md) already connected, use a clean project and inspect
the lock and dry run before installing. The lock contains the service URL.
Review it before sharing.

```sh
knowledge skills lock --harness codex > skill-lock.json
knowledge install --lock skill-lock.json --skills project --dry-run
knowledge install --lock skill-lock.json --skills project
knowledge doctor
```

Use `claude-code` for Claude Code. If the stamp or hashes drift, inspect a new
export and repeat the dry run. Preserve local edits. In a disposable profile,
`knowledge uninstall --keep-config` removes tracked installations while keeping
configuration and locally edited files. Review the ledger first because the
command can affect more than skills.
