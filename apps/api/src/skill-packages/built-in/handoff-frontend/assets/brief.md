# Frontend handoff — Add a project status filter

## Goal

Keep the selected status and the displayed projects in sync as the user
filters the list, clears the selection or navigates back.

## Constraints

Use the confirmed client contract. Preserve unrelated search and sort
choices. A late response for an earlier selection must never replace the
current results.

## Verified sources

The request “Add a project status filter” establishes the goal. The client
types, state owner and navigation conventions are unknown.

## Dependencies

Confirm the supported values, how to omit the filter and how pagination
works with the API owner. Agree on the reset behavior with design.

## Open questions

Should the URL preserve a selection across reloads? Does changing status
reset the current page? Which selection should Back restore?

## Acceptance criteria

- Selecting a status requests matching projects. Clearing it restores the unfiltered list.
- Loading, empty results and errors are distinguishable. Retry uses the current selection.
- Navigation restores the agreed state without showing stale projects.

## Verification

Write integration tests that select two statuses and resolve their requests
in reverse order. Check the final list and selected value. Exercise an empty
response, a failed request followed by retry, clear, and Back and Forward.
