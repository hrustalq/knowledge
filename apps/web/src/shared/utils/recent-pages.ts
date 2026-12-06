/**
 * The pages this device opened recently (#1602), for the quick navigator's
 * empty state.
 *
 * Ids only, newest first, capped — a stored title would go stale on rename and
 * a stored trail on move; the palette resolves both from the nav index. Kept in
 * the signed-in storage family, so signing out forgets it (`LOCAL_KEYS`).
 */
import { RECENT_PAGES_KEY } from './signed-in-storage'
import { storedJson } from './stored-json'

/** The issue's cap: the palette shows the newest eight, and this bounds the archive. */
export const RECENT_PAGES_MAX = 20

const store = storedJson<string[]>(RECENT_PAGES_KEY)

/** Recent page ids, most recent first. Anything malformed reads as an empty list. */
export function recentPageIds(): string[] {
  const stored = store.load()
  if (!Array.isArray(stored)) return []
  return stored.filter((id): id is string => typeof id === 'string' && id.length > 0).slice(0, RECENT_PAGES_MAX)
}

/**
 * Move a page to the front of the recents. Idempotent: opening the same page
 * again only moves it, and the oldest id falls off past the cap.
 */
export function recordRecentPage(documentId: string): void {
  if (!documentId) return
  store.save([documentId, ...recentPageIds().filter((id) => id !== documentId)].slice(0, RECENT_PAGES_MAX))
}
