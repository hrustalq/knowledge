import type { RouteRecordRaw } from 'vue-router'

/**
 * The personal notes library, one note's reading page and the switch (#1452,
 * #1453, docs/features/88 § Auth).
 *
 * None of these routes carries `meta.feature`: notes is not a `WorkspaceFeature`,
 * and the rail has no selected workspace to read a switch from. Availability is
 * the person's own row reported on `/me` (`notesEnabled`), which the rail reads
 * to decide whether to draw its link and the pages read to decide what to show —
 * with it off, every `/v1/notes` route answers 404, so the page draws its
 * switch-off state rather than letting the query fail.
 */
export const routes: RouteRecordRaw[] = [
  { path: '/notes', component: () => import('./pages/NotesPage.vue') },
  { path: '/notes/:id', component: () => import('./pages/NoteDetailPage.vue') },
]

export const settingsRoutes: RouteRecordRaw[] = [
  { path: 'notes', component: () => import('./pages/NotesSettingsPage.vue') },
]
