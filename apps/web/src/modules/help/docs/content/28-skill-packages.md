---
title: Install and reuse Agent Skills
section: Using the app
summary: Review one package, use it with two agents and read its files over MCP.
route: /settings/ai/skills?tab=library
---

Open the [Skill library](/settings/ai/skills?tab=library) for installed packages. Each package
contains a `SKILL.md` procedure and can include checklists, templates and
assets. Open a package to see its overview and folder tree in a fullscreen
dialog. Select a file to read its source. A preview never runs a script.

## Try a personal import

1. Choose **Import skill → Personal → Write documentation**. Choose
   **Manual import → Paste SKILL.md** and paste the complete example below.
2. Choose **Preview package** and check the name and files. **Stage for
   review** sends the contents to your workspace reviewer, even for a
   personal skill. Remove sensitive material first.
3. In **Manage packages**, check **Workspace review**. Inspect the instructions
   yourself. After a pass, choose **Activate version** and **Confirm change**.
4. Open a private [assistant chat](/assistant). Type `/skill filter-help`,
   pick the personal entry and choose **Write documentation**. Ask it to
   explain a filter that selects active projects and a Clear button that
   restores all visible projects. Check whether it flags the missing empty state.

```markdown
---
name: filter-help
description: Draft help for a project filter from confirmed behavior.
---
Explain how to select and clear a filter. Ask what appears when
there are no matches if the request leaves that open.
```

Only you can use your personal package. A conversation that uses it stays
private. To share the procedure, review its contents for the wider audience
and ask an admin to install a separate workspace copy.

## Use one installation with two agents

A workspace admin can import a workspace package from GitHub, skills.sh,
Skills Hub or a manual upload. Use a folder or ZIP to keep companion files
together. Text and single-file imports include only the instructions.
Check the pinned source, file list and digest before staging. A declaration
of tools cannot grant access.

In [AI agents](/settings/ai/agents), edit each agent and select the same
workspace entry under **Pinned packages**. Save both. In separate chats in the
same project, pick that installation with `/skill` and choose a matching
purpose. Pins follow updates. Some packages require an explicit pick.
Agents can read a checklist and follow a link to a template when needed.

## Choose a purpose

In the assistant toolbar, open **Apply skills**. The purpose and recipient
carry over to follow-up messages in the open chat. Individual skill picks
apply to one message.

For “Add a project status filter”, choose **Write documentation** to explain
how to use it. For a coding brief choose **Prepare implementation handoff**
and select a **Recipient**.

- **Backend** covers accepted values and access checks.
- **Frontend** covers request state and stale responses.
- **UI** covers the control, keyboard focus and empty state.

A package can serve multiple purposes. All picks must support the current
one. Include the complete objective and supporting pages in the message.
Without a matching pin or pick, a brief can use the built-in for that
recipient. Check the Markdown before copying it. Copying creates no ticket
and runs no code. **Ordinary chat** uses no installed package.

## Read from an MCP client

List packages with `knowledge_list_skills` in the current workspace and
project. Use `documentation`, `handoff-backend`, `handoff-frontend` or
`handoff-ui` as the task role. An unfiltered list can show all permitted
roles. Use the installation ID, active version ID, activation timestamp
and one matching role with `knowledge_load_skill`. Repeat that selection
and scope with its fresh read ID and a file path in `knowledge_read_skill_file`.
For your personal package opt in with `includePersonal` throughout.
Reload after 15 minutes or any change. Discard stale instructions on refusal.

For [manual and learned procedures](/settings/ai/skills), use AI settings.
The CLI lock pins local generated instructions. For a blocked import or a
suspect version, see [Review and recover skill packages](/settings/docs/skill-operations).
