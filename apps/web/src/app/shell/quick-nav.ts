/**
 * What the ⌘P quick navigator lists (#1602): recent pages and destinations for
 * an empty field, fuzzy page matches and fuzzy destination matches for a query.
 *
 * Store- and router-free so the ranking is a plain function with a spec: the
 * component feeds it the nav index, the recent ids and the destinations the
 * caller may actually reach (a switched-off feature or a missing permission is
 * already absent from that list, never disabled here).
 */
import type { Component } from 'vue'
import { fuzzyMatch, type FuzzyMatch } from '@/shared/utils/fuzzy'

/** One row of `GET /v1/documents/nav`. */
export interface NavPage {
  documentId: string
  title: string
  projectId: string | null
  parentId: string | null
}

/** Something worth jumping to that is not a page: a rail section or a project. */
export interface QuickNavDestination {
  /** Stable list key; also what `aria-activedescendant` suffixes. */
  key: string
  to: string
  label: string
  icon: Component
  /** A second, muted line where it explains the row (a settings section, a project). */
  hint?: string
}

export interface QuickNavRow {
  key: string
  kind: 'page' | 'destination'
  title: string
  to: string
  icon?: Component
  /** Pages only: the project and the parent trail, already joined. */
  meta?: string
  /** Characters of `title` to paint, in the title's own coordinates. */
  ranges: [number, number][]
}

export interface QuickNavSection {
  key: 'recents' | 'pages' | 'destinations'
  /** i18n key of the group heading. */
  headingKey: string
  rows: QuickNavRow[]
}

/** The issue's bound on the whole palette, pages before destinations. */
export const QUICK_NAV_LIMIT = 50
/** How many recent pages lead the empty state; the device keeps up to 20. */
export const QUICK_NAV_RECENTS = 8

export interface QuickNavInput {
  query: string
  pages: readonly NavPage[]
  /** Recent page ids, most recent first. */
  recentIds: readonly string[]
  destinations: readonly QuickNavDestination[]
  /** projectId → project name, for the page row's meta line. */
  projects: ReadonlyMap<string, string>
  limit?: number
}

interface Ranked {
  row: QuickNavRow
  match: FuzzyMatch
  /** Index in the recents list, or `Infinity` when the page is not recent. */
  recent: number
}

/** The page's ancestors' titles, root first; below a hidden or missing parent it stops. */
function trailOf(page: NavPage, byId: ReadonlyMap<string, NavPage>): string | null {
  const titles: string[] = []
  const seen = new Set<string>([page.documentId])
  let parentId = page.parentId
  while (parentId && !seen.has(parentId)) {
    const parent = byId.get(parentId)
    if (!parent) break
    seen.add(parentId)
    titles.unshift(parent.title)
    parentId = parent.parentId
  }
  return titles.length ? titles.join(' / ') : null
}

function pageRow(page: NavPage, byId: ReadonlyMap<string, NavPage>, projects: ReadonlyMap<string, string>, ranges: [number, number][]): QuickNavRow {
  const project = page.projectId ? projects.get(page.projectId) : undefined
  const trail = trailOf(page, byId)
  const meta = [project, trail].filter(Boolean).join(' · ')
  return {
    key: `page:${page.documentId}`,
    kind: 'page',
    title: page.title,
    to: `/documents/${page.documentId}`,
    meta: meta || undefined,
    ranges,
  }
}

function destinationRow(destination: QuickNavDestination, ranges: [number, number][]): QuickNavRow {
  return {
    key: destination.key,
    kind: 'destination',
    title: destination.label,
    to: destination.to,
    icon: destination.icon,
    ...(destination.hint ? { meta: destination.hint } : {}),
    ranges,
  }
}

/** Score desc, then recency, then title — the issue's ranking order. */
function compareRanked(a: Ranked, b: Ranked): number {
  if (b.match.score !== a.match.score) return b.match.score - a.match.score
  if (a.recent !== b.recent) return a.recent - b.recent
  return a.row.title < b.row.title ? -1 : a.row.title > b.row.title ? 1 : 0
}

/**
 * Build the palette's groups.
 *
 * Empty query: recent pages (up to {@link QUICK_NAV_RECENTS}) then every
 * destination. Non-empty: page matches then destination matches. Either way
 * the total is capped at {@link QUICK_NAV_LIMIT} with pages first, so a huge
 * workspace can never push destinations out of reach on an empty field.
 */
export function buildQuickNav(input: QuickNavInput): QuickNavSection[] {
  const limit = input.limit ?? QUICK_NAV_LIMIT
  const pages = input.pages.filter((page) => page.documentId && page.title)
  const byId = new Map(pages.map((page) => [page.documentId, page]))
  const sections: QuickNavSection[] = []
  const query = input.query.trim()

  if (!query) {
    let left = limit
    const recentRows: QuickNavRow[] = []
    for (const id of input.recentIds) {
      if (recentRows.length >= QUICK_NAV_RECENTS || left === 0) break
      const page = byId.get(id)
      if (!page) continue
      recentRows.push(pageRow(page, byId, input.projects, []))
      left--
    }
    if (recentRows.length) sections.push({ key: 'recents', headingKey: 'nav.quickNav.recent', rows: recentRows })
    const destinationRows = input.destinations.slice(0, left).map((destination) => destinationRow(destination, []))
    if (destinationRows.length) {
      sections.push({ key: 'destinations', headingKey: 'nav.quickNav.destinations', rows: destinationRows })
    }
    return sections
  }

  const recentAt = new Map(input.recentIds.map((id, index) => [id, index]))
  const ranked: Ranked[] = []
  for (const page of pages) {
    const match = fuzzyMatch(query, page.title)
    if (!match) continue
    ranked.push({ row: pageRow(page, byId, input.projects, match.ranges), match, recent: recentAt.get(page.documentId) ?? Infinity })
  }
  ranked.sort(compareRanked)
  const pageRows = ranked.slice(0, limit).map((entry) => entry.row)
  if (pageRows.length) sections.push({ key: 'pages', headingKey: 'nav.quickNav.pages', rows: pageRows })

  const destinations: Ranked[] = []
  for (const destination of input.destinations) {
    const match = fuzzyMatch(query, destination.label)
    if (!match) continue
    destinations.push({ row: destinationRow(destination, match.ranges), match, recent: Infinity })
  }
  destinations.sort(compareRanked)
  const destinationRows = destinations.slice(0, Math.max(0, limit - pageRows.length)).map((entry) => entry.row)
  if (destinationRows.length) {
    sections.push({ key: 'destinations', headingKey: 'nav.quickNav.destinations', rows: destinationRows })
  }
  return sections
}
