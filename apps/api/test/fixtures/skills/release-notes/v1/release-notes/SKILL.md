---
name: release-notes
description: Draft a clear, grouped release note for one version from the changes that landed since the previous release.
license: MIT
compatibility: knowledge-agent-skills-1
metadata:
  owner: knowledge-platform
  category: documentation
allowed-tools: Read Write
---

# Release notes

Write a release note for one version from the changes that landed since the
previous release. Keep it short and concrete: a reader should be able to tell
what changed and whether it affects them without opening a diff.

## Process

1. Read `references/release-checklist.md` before looking at any change. It
   lists the questions every note answers and the order of the groups.
2. Collect the merged changes for the version from the project's history.
3. Place each change under Breaking, Added, Changed, Fixed or Removed. Write
   one bullet per change, describing the capability or the symptom rather than
   the patch.
4. Fill `templates/release-note.md` in that order, omitting a group that has
   no entry instead of leaving an empty heading behind.
5. Run `scripts/format.py` over the finished note and fix anything it reports.

## Rules

- Never invent a change: every bullet names a change present in the version's
  history.
- A breaking change says what the reader must do instead in one sentence.
- Write for the person operating the product, not for the author of the patch.
- Keep the note in the present tense and name user-visible behaviour only.
