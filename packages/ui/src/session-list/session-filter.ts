/**
 * The active-session list's local filter (#1601): the profile card and the
 * admin console's user page grow a search field once the list holds more than
 * {@link SESSION_SEARCH_THRESHOLD} sessions, and typing narrows the rows by the
 * words each row already shows — the device sentence, the sign-in method, the
 * provider name and the IP.
 *
 * Plain TypeScript with no vue-i18n: the device and method labels are
 * localised, so the component hands them in as {@link SessionLabelResolver}
 * and the filter matches the exact words a reader can see. It deliberately does
 * not reuse the web app's `createLocalSearch` (Fuse): the kit imports no app
 * code, and a session list is a bounded, exact-word list where a lowercase
 * substring test is enough — one fuzzy engine is not worth a dependency here.
 *
 * A blank query answers every row in the order it was given, because the field
 * is an overflow affordance, not a replacement list.
 */
import type { SessionRow } from './types'

/** A list renders its search field only when it holds more sessions than this. */
export const SESSION_SEARCH_THRESHOLD = 10

/** The localised words a row renders, handed in so this module stays plain. */
export interface SessionLabelResolver {
  /** The device cell: `describeUserAgent` spelled by the caller, or its "unknown" label. */
  device: (session: SessionRow) => string
  /** The sign-in method cell; anything unrecognised reads as a password session. */
  method: (session: SessionRow) => string
}

/**
 * The words a session row displays, joined for the filter: the device
 * sentence, the sign-in method, the provider name and the IP. A row with no
 * provider or no IP contributes no text for it — the row renders nothing
 * there, so a query can never keep or lose a row by something invisible.
 */
export function sessionSearchText(session: SessionRow, labels: SessionLabelResolver): string {
  return [labels.device(session), labels.method(session), session.providerName ?? '', session.ip ?? ''].join(' ')
}

/**
 * Narrow `sessions` to the rows whose visible words contain every word of
 * `query`, case-insensitively. Words are split on whitespace, so
 * `firefox macos` keeps a Firefox-on-macOS row and a single word still finds
 * it anywhere in the row. A blank or whitespace-only query answers every row,
 * unchanged and in the given order.
 */
export function filterSessions(
  sessions: readonly SessionRow[],
  query: string,
  labels: SessionLabelResolver,
): SessionRow[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return [...sessions]
  return sessions.filter((session) => {
    const text = sessionSearchText(session, labels).toLowerCase()
    return words.every((word) => text.includes(word))
  })
}

/** Whether the list is long enough to render the search field: strictly above the threshold. */
export function needsSessionSearch(count: number, threshold = SESSION_SEARCH_THRESHOLD): boolean {
  return count > threshold
}
