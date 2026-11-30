import type { RouteRecordRaw } from 'vue-router'

/**
 * The personal notes library and its switch (#1452, docs/features/88 § Auth).
 *
 * Neither route carries `meta.feature`: notes is not a `WorkspaceFeature`, and
 * the rail has no selected workspace to read a switch from. Availability is the
 * person's own row reported on `/me` (`notesEnabled`), which the rail reads to
 * decide whether to draw its link and the page reads to decide what to show —
 * with it off, every `/v1/notes` route answers 404, so the page draws its
 * switch-off state rather than letting the query fail.
 */
export const routes: RouteRecordRaw[] = [
  { path: '/notes', component: () => import('./pages/NotesPage.vue') },
]

export const settingsRoutes: RouteRecordRaw[] = [
  { path: 'notes', component: () => import('./pages/NotesSettingsPage.vue') },
]
