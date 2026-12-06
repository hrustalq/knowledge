import type { RouteRecordRaw } from 'vue-router'

export const routes: RouteRecordRaw[] = [
  // The list is the merged page's second tab now (#1596). A string redirect
  // would drop the rest of the query, so the function keeps it and writes the
  // tab last: `/memos?tab=notes` still lands on the recordings, as the old
  // page was the recordings. No `meta.feature` — the page decides what a
  // workspace without recordings may see.
  { path: '/memos', redirect: (to) => ({ path: '/notes', query: { ...to.query, tab: 'memos' } }) },
  // Recordings, transcribed and read against the knowledge base (#551).
  { path: '/memos/:id', component: () => import('./pages/MemoDetailPage.vue'), meta: { feature: 'memos' } },
]
