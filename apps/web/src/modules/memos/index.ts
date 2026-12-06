/**
 * What `app/` mounts from the memos module (#1596): the recordings library the
 * merged `/notes` page draws as its second tab. The module keeps its own
 * routes — `/memos` redirects to that tab, `/memos/:id` is unchanged.
 */
export { default as MemoLibrary } from './components/MemoLibrary.vue'
