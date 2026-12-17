# 84: Workspace home

Issue [#1243](https://github.com/hrustalq/knowledge/issues/1243). The original shape brief is
[a comment on it](https://github.com/hrustalq/knowledge/issues/1243#issuecomment-6979053208).

## Personal grid

Home (`/`) opens on work waiting for the reader. The [project page](24-project-page.md) remains the per-project view.
The shell supplies the same breadcrumb strip and browser title as other top-level routes.

| Widget | Initial size | Content |
| --- | --- | --- |
| Needs you | Wide | Open merge requests assigned for review and unread notifications, with totals and links to both queues |
| Recent pages | Tall | Latest revisions across projects, including lifecycle and verification marks and a star button |
| Starred pages | Compact | Links saved in this browser and a searchable page picker |
| Quick actions | Compact | Create a page, import, ask the assistant or start a workflow where available |
| Workspace overview | Wide | Page count, verified share, stale pages, open changes and unanswered searches when allowed |
| Activity | Compact | Recent workspace events with a link to the full feed |
| Running agents | Compact, optional | Name, stage and start time for current runs, plus the queued count |

The grid uses up to three columns based on the available **content width**. Compact takes one cell,
Wide takes two columns and Tall takes two rows. On phones the grid becomes one column with height limits
based on size. List bodies scroll within the available space. The saved order is also the keyboard order.

Choose **Customize** to resize, hide or restore a widget. Drag its grip over a second widget or activate
both grips with clicks, taps, Enter or Space. Escape cancels a pick. The widgets exchange places and
keep their sizes. Save applies the draft to this browser for this user and workspace. Cancel discards it.
Reset followed by Save removes the override so the grid follows the workspace default again. Reset leaves stars intact.

## Data and access

- SSR prefetches `GET /v1/workspaces/:id/home` for the workspace default. It remains readable with JavaScript off.
  After hydration, `modules/home/model/preferences.ts` reads the personal layout and stars from separate
  localStorage entries scoped by user and workspace. These preferences do not sync across devices.
- The API reads only the selected widgets. The optional `widgets` query parameter takes a comma-separated
  list of keys. The browser uses it to fetch data for widgets added outside the default. The response's
  `layout` still describes the workspace default. Locally hiding a widget does not change the SSR request.
- Starred pages stores document IDs only. The same ACL-filtered `GET /v1/documents/nav` title index as the
  quick navigator resolves them and supplies the picker. Pages absent from the index are omitted.
- Every server read respects the caller's access. Guests have no reviews, agent runs, health or analytics.
  Disabled sections hide the corresponding actions and metrics. Unanswered searches are admin-only.
- Workspace settings remain compatible with existing admin clients. `workspace_settings.home_widgets` holds
  the default list, with null selecting `DEFAULT_HOME_WIDGETS`. `homeLayoutOf` drops unknown and repeated keys.
  Admin-only `PUT /v1/workspaces/:id/home/layout` still replaces that list. Personal customization never calls it.
- `ActivityFeed` shares `ActivityRow` across Home, project and document widgets and the full activity page.
  Rows reflow according to feed width. Capped lists can grow to fit a long action and virtual lists use fixed-height rows.
