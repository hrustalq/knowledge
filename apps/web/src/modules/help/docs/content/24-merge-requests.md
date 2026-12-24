---
title: Merge requests and review
section: Using the app
summary: Branch, diff three ways, discuss on the rendered page, and the gates that stand between an MR and its merge.
route: /merge-requests
---

## The list

Search for `!42` to locate a request by number. Its link is
`/merge-requests/42`. Existing UUID links still work. **Mergeable** means
the branches combine without conflicts. Required approvals and checks may
still hold the merge.

In Assistant Chat, type “Review !42” to inspect the proposed changes, or
ask Agent mode to resolve conflicts on the source branch. Lookups appear
in the tool log. When the assistant offers a review, hover over the request
row, tap it or press Enter to open it. Expand a page to see the diff.
Approval covers all commits in the
request. Only the separate **Merge** action updates the target.

Every MR in the workspace, filterable by status, author, reviewer and title text. The
status tabs carry counts computed under the *same* filter scope, so "Open 3" means three
open ones matching what you are looking at, not three overall.

The **Filters** rail on the left saves a whole narrowing — status tab, search text and
every chip — under a name, addressable as `?view=7`. Saved filters are **private to
their owner**: someone else's returns 404 rather than 403, because a private view should
not confirm it exists. An applied filter shows an *edited* marker as soon as you change
anything, so it can never silently claim to be showing what it was saved as.

## The detail view

Four tabs: **Overview**, **Changes**, **Structure**, **Impact** — plus **Review**.

- **Changes** — choose **Unified** to read edits in sequence or **Split** to see the
  previous and proposed text side by side. Stronger shading marks the edited words.
  If the colors look wrong, open **Auto-detect** and select the language. The arrows in
  the gutter reveal up to 20 unchanged lines above or below. A double arrow opens
  a short gap in full. Use **+** on the proposed side to comment on a line.
- **Structure** — the path-level diff: which frontmatter fields or JSON paths changed.
- **Impact** — the semantic diff: which relation edges this change asserts or drops, and
  how far the page's meaning moved.
- **Review** — the page rendered *at the source head*, annotated the way you would
  annotate a PDF. Select a passage, comment, resolve. Same anchoring as page comments, and
  deliberately the same UI.

The sidebar holds assignee, reviewers (advisory — they are not a gate), approval ticks, and
an optional **AI check** that runs the review agent over the source head.

## The merge gates

Merge is refused, with a reason, when:

| Reason | Fix |
| --- | --- |
| `draft` | it is marked draft — untick it |
| `approvals` | fewer approvals than the workspace requires (**Settings → Editing**; the server default is `MR_REQUIRED_APPROVALS`); the author's own approval never counts |
| protected branch | the target is protected and you are not a workspace admin |
| `conflict` | the target changed the same lines the branch did — **Resolve conflicts** |

When the target moved on since the branch began, each page is merged **3-way**, the way git
does it: changes to different lines of a page both land, and only changes to the same (or
adjacent) lines conflict. The **Branch** row of the checklist says which. A clean branch can
merge as it is, or take **Update branch** first.

### Resolve conflicts

Open **Resolve conflicts** in the checklist. Each comparison shows the two branch names,
the affected lines and the differences highlighted in the text.

1. Choose **Use target** or **Use source** for this conflict. **Keep both** puts the
   target lines first, followed by the source lines.
2. Check **Result** in context. You can edit it directly or write a replacement from
   scratch. **Reset** reopens the conflict. **Restore edit** brings back your custom text
   if you tried a different choice.
3. Use **Next unresolved** to move through conflicts across pages. The page selector
   shows how many are left on each page.
4. Open **Full page** to review or edit the complete Markdown. Unresolved sections
   still have Git markers. If you edit the full page, finish resolving those sections
   there. Going back to guided choices asks before discarding full-page edits.
5. Once all conflicts are resolved, **Update branch** merges the target into the source
   branch. The merge request stays open for review. If a revision changed, check the
   refreshed conflicts before trying again.

If some conflicting pages are inaccessible, someone with access to all the affected
pages must complete the update.

Merging then writes either a **merge commit** (two parents: target head, source head) or a
**squash** (one parent) carrying the merged text, and runs the normal finalize → index
pipeline.

In `AUTH_MODE=none` the approval gate is skipped, because the dev principal is also the
stub author and self-approval exclusion would deadlock every merge.

## Discussions

Threads anchor to a line, a section or an entity. Line anchors pin a revision, a line and
an excerpt, and are best-effort: when a diff moves past them, the thread falls back to the
Discussion tab rather than pointing at the wrong line. Threads can be plain comments or
resolvable threads; only the latter count as unresolved.
