# UI handoff — Add a project status filter

## Goal

Make the active project status easy to find, change and clear.

## Constraints

Keep the label and selection visible together. Use existing design tokens
for spacing, contrast and focus. Allow the control to wrap on narrow screens
without covering the results or hiding the clear action.

## Verified sources

The request “Add a project status filter” establishes the goal. The current
layout, approved component and token names are unknown.

## Dependencies

Confirm the longest translated status labels and available filter controls.
Agree with the frontend owner on how result changes will be announced.

## Open questions

Where should the control sit among other list actions? Is selection single
or multiple? Should choosing a value apply it immediately?

## Acceptance criteria

- Users can select and clear with a pointer or keyboard. Focus stays visible.
- A screen reader identifies the control, its value and changes to results.
- Text conveys the active state even when color cannot be distinguished.

## Verification

Compare wide and narrow layouts at normal and doubled zoom with long labels.
Check default, selected, loading, empty and error states visually. Tab to
the filter, change and clear it, then check focus and announcements with
a screen reader.
