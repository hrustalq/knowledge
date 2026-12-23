---
name: release-notes
description: Draft release notes from a confirmed set of changes, with upgrade steps and checks for affected readers.
---

# Write release notes

Start with the audience, the release identifier and the last release they have.
Use the supplied change list to establish what shipped between those versions.
If the boundary is unclear, ask which changes to include before calling anything
available.

1. Group changes by the task a reader can now complete. Combine related fixes
   and leave out internal refactors with no observable effect.
2. Lead with required action. For a changed default, state the old behavior,
   the new behavior and how to keep the old behavior when supported.
3. Give each entry a concrete outcome and a source. For example, turn
   “retry export jobs” into “If an export times out, select Retry on that
   export to keep your filters.” Only mention controls the evidence confirms.
4. Draft with the [release template](templates/release-notes.md). Remove
   empty sections and replace every placeholder. Put unresolved questions
   in a separate note to the writer.
5. Run the [publication checklist](references/checklist.md) against the draft.
   Return the draft for review. Leave publication to the writer.
