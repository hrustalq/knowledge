/**
 * The API-key list's local search (#1600): `/settings/ai/connect` grows a field
 * once the list holds more than {@link KEY_SEARCH_THRESHOLD} keys, and typing
 * narrows the rows by the words each row already shows — key name, prefix,
 * workspace name and every pinned project name.
 *
 * Names are resolved by the page (its stores know them) and handed in as
 * {@link KeyNameResolver}, so this module stays plain TypeScript with no Pinia.
 * Fields the row does not render (scope, toolsets, dates) stay out of the index:
 * a query must never keep or lose a row by something the reader cannot see.
 *
 * `createKeySearch` builds the Fuse index once per data set — call the returned
 * function per keystroke ([`local-search.ts`](../../../shared/utils/local-search.ts)).
 * A blank query answers every key in the order it was given, because the field
 * is an overflow affordance, not a replacement list.
 */
import type { ApiKeyInfo } from '@knowledge/contracts'
import { createLocalSearch } from '@/shared/utils/local-search'

/** A list renders its search field only when it holds more keys than this. */
export const KEY_SEARCH_THRESHOLD = 8

/** The row-visible names a key's workspace and pinned projects resolve to. */
export interface KeyNameResolver {
  /** The workspace badge's name for a key pinned to one (`workspaceId !== null`). */
  workspaceName: (id: string) => string
  /** The project badge's name for one of the key's pinned project ids. */
  projectName: (id: string) => string
}

/**
 * The words a key row displays, joined for the search index: its name and
 * prefix, the workspace name when the row carries that badge, and every pinned
 * project name. A key pinned to no workspace contributes no workspace text —
 * the row renders no badge for it, so “all my workspaces” is never a field.
 */
export function keySearchText(key: ApiKeyInfo, names: KeyNameResolver): string {
  return [
    key.name,
    key.prefix,
    ...(key.workspaceId ? [names.workspaceName(key.workspaceId)] : []),
    ...(key.projectIds ?? []).map((id) => names.projectName(id)),
  ].join(' ')
}

/**
 * Build the searcher for one key list: fuzzy and diacritics-folding like every
 * other local filter, case-insensitive, and requiring every typed word (so
 * `deploy atlas` cannot widen to every key that shares one of them).
 *
 * Rebuild it when the keys or the resolved names change, never per keystroke;
 * a query that is empty or only whitespace returns the full list unchanged.
 */
export function createKeySearch(keys: readonly ApiKeyInfo[], names: KeyNameResolver): (query: string) => ApiKeyInfo[] {
  const search = createLocalSearch(keys, { text: (key) => keySearchText(key, names), allWords: true })
  return (query) => {
    const needle = query.trim()
    return needle ? search(needle).map((hit) => hit.item) : [...keys]
  }
}

/** Whether the list is long enough to render the search field: strictly above the threshold. */
export function needsKeySearch(count: number): boolean {
  return count > KEY_SEARCH_THRESHOLD
}
