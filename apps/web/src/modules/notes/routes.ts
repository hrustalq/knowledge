import type { RouteRecordRaw } from 'vue-router'

/**
 * The person's notes (#1452, #1453, docs/features/88 § Auth): one note's
 * reading page and the old settings redirect.
 *
 * `/notes` itself is `app/router`'s record (#1596): the merged page draws this
 * module's library beside the recordings one, and only `app/` composes modules
 * (docs/architecture/11), so the route lives there while the page and the
 * library stay here.
 *
 * Neither route carries `meta.feature`: notes is not a `WorkspaceFeature`, and
 * the rail has no selected workspace to read a switch from. Availability is
 * the person's own row reported on `/me` (`notesEnabled`) — with it off every
 * `/v1/notes` route answers 404, and the merged page draws the switch-off
 * state rather than letting the query fail.
 */
export const routes: RouteRecordRaw[] = [
  { path: '/notes/:id', meta: { personal: true }, component: () => import('./pages/NoteDetailPage.vue') },
]

export const settingsRoutes: RouteRecordRaw[] = [
  // The page held only the person's switch and the Zoom/Slack cards; the switch
  // moved to /settings/features (#1594) and the cards into the Connections tab
  // (#1595). An old bookmark lands on the page the switch lives on.
  { path: 'notes', redirect: '/settings/features' },
]
