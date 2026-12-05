/**
 * What `app/` mounts from the notes module (#1596): the library the merged
 * `/notes` page draws as its first tab. The route record itself lives in
 * `app/router` — the merged page composes two modules, and no module may
 * import another.
 */
export { default as NotesLibrary } from './components/NotesLibrary.vue'
