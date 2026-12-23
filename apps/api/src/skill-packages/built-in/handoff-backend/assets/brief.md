# Backend handoff — Add a project status filter

## Goal

Let a caller narrow the projects they can see to a selected status.

## Constraints

Preserve the unfiltered response for existing clients. Apply authorization
and the filter before counting or paginating. A count must never reveal a
project the caller cannot see.

## Verified sources

The request “Add a project status filter” establishes the goal. The endpoint,
status schema and validation error format are unknown.

## Dependencies

Confirm the source of valid statuses and the existing query and error
conventions with the API owner before specifying a wire format.

## Open questions

Can callers request multiple statuses? How should projects without a
status behave? What error should an unsupported value produce?

## Acceptance criteria

- Omitting the filter preserves the current response shape and ordering.
- Every returned project matches the selection and is visible to the caller.
- Invalid input produces the agreed validation error.

## Verification

Add server tests with matching and nonmatching projects, a hidden match
and a match in another tenant. Compare rows and totals across pages.
Check an omitted filter, an unsupported value and an empty result.
