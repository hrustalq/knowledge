---
title: Review and recover skill packages
section: Administration
summary: Resolve a held review, restore a trusted version and stop access to a suspect package.
---

Open [Manage packages in the Skill library](/settings/ai/skills?tab=library) to check the exact
installation, target, version and digest. Workspace admins manage workspace
packages. Project management requires project access and management rights.
Only a personal owner can open their candidate. Built-ins are release-managed.

## A review has stopped

Check the worker, budget and workspace Reviewer agent. Use an enabled
JSON-capable model pinned to that agent or routed for review. Confirm the
original stager still has access. Review may send text to the provider.
It cannot guarantee safety.

- **Pending or reviewing** — refresh status before submitting again.
- **Inconclusive** — check coverage and model availability. Retry only when
  offered. A transient failure allows up to three runs including the first.
- **Blocked** — correct the source and stage a new version. There is no override.
- **Passed** — inspect the findings and files. Activation needs a separate
  confirmation. A changed script requires a new review too.

## A version looks unsafe

Stop using it. Disable the installation and revoke script access. For a
workspace-wide stop choose **Disable and clear access** in workspace script
settings. Preserve the digest, source revision, affected users and restricted
audit records before uninstalling. Investigate downstream copies and any
exposed credentials with the operator.

Compare a trusted source with the last known good version. **Roll back**
may request a new review under current policy. Check status and confirm
again after a pass. Verify fresh reads and refusals for old selections.
**Uninstall** deletes version history. Audit records remain.

## Script access

Keep scripts disabled. This build has no configured execution peer.
Compatibility with Python 3, Node.js or POSIX sh provides no assurance
of isolation. Never run a downloaded script on the host.

A grant is specific to one activation, path, agent or MCP connection and
audience. Revoke that grant to remove one permission. Disabling an entry
clears all its grants. Recheck after any change to purposes or version.
Returning to identical bytes never restores an old grant.

See [Install and reuse Agent Skills](/settings/docs/skill-packages) for a
practice import and chat instructions.
