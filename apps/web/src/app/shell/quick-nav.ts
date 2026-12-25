/**
 * What the ⌘P quick navigator lists (#1602, sections and commands in #1620):
 * recent pages, the commands this caller may run and the app's destinations —
 * ranked, grouped and narrowed to one scope.
 *
 * Store- and router-free so the ranking is a plain function with a spec: the
 * component feeds it an index built once per dataset, the recent ids, the
 * destinations the caller may actually reach and the commands already
 * localized (a switched-off feature, a missing permission or a hidden row is
 * absent from those lists, never disabled here).
 */
import type { Component } from 'vue'
import { Bot } from 'lucide-vue-next'
import { AGENT_ALIASES } from './quick-nav-actions'
import type { DocumentNavItem as NavPage, ListRunnableAgentsResponse } from '@knowledge/contracts'
import { pageTrail } from '@/shared/utils/page-trail'
import { createLocalSearch, type LocalSearchHit } from '@/shared/utils/local-search'

export type { NavPage }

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

/** A command the palette can run, already localized by the component (#1620). */
export interface QuickNavAction {
  /** The catalogue id; the row's key is `action:<key>`. */
  key: string
  label: string
  icon: Component
  /** Localized synonyms in both scripts — a weaker search key than `label`. */
  keywords: string
  /** Where the command lands when it navigates; `All` drops the destination it duplicates. */
  to?: string
}

/** Which kinds of result the strip under the field shows (#1620). */
export type QuickNavScope = 'all' | 'pages' | 'actions' | 'destinations'

export interface QuickNavRow {
  key: string
  kind: 'page' | 'destination' | 'action'
  agent?: AgentCommand
  projectId?: string
  title: string
  /** Absent on an action: the component's runner map owns what the row does. */
  to?: string
  icon?: Component
  /** Pages only: the project and the parent trail, already joined. */
  meta?: string
  /** Characters of `title` to paint, in the title's own coordinates. */
  ranges: [number, number][]
}

export interface QuickNavSection {
  key: 'recents' | 'pages' | 'actions' | 'destinations'
  /** i18n key of the group heading. */
  headingKey: string
  rows: QuickNavRow[]
}

/** The issue's bound on the whole palette, actions before pages before destinations. */
export const QUICK_NAV_LIMIT = 50
/** How many recent pages lead the empty state; the device keeps up to 20. */
export const QUICK_NAV_RECENTS = 8
/**
 * The most commands one list shows. Named apart from the catalogue's
 * `QUICK_NAV_ACTIONS` on purpose: two modules exporting one name resolve to
 * the wrong one eventually, and both are imported by the same component.
 */
export const QUICK_NAV_ACTION_LIMIT = 6

/**
 * The palette's three searchers plus the datasets they were built over. Build
 * it from a `computed` over pages, actions, destinations and locale — never
 * over the query string — so typing only searches and never re-indexes.
 */
export interface QuickNavIndex {
  /** Pages worth listing, in the order the caller supplied them. */
  pages: readonly NavPage[]
  /** Commands this caller may run, already localized. */
  actions: readonly QuickNavAction[]
  destinations: readonly QuickNavDestination[]
  pagesByTitle: (query: string) => LocalSearchHit<NavPage>[]
  /**
   * The label is the command's own name; the synonym line is weighted half so
   * a word in the name outranks the same word among the synonyms.
   */
  actionsByLabel: (query: string) => LocalSearchHit<QuickNavAction>[]
  destinationsByLabel: (query: string) => LocalSearchHit<QuickNavDestination>[]
}

/** Fuse scores are floats; two rows matching a query equally are a tie. */
const SCORE_EPSILON = 1e-6

/**
 * Index the palette's datasets once. A page without an id or a title is
 * dropped here rather than in the render path, so the index, the rows and the
 * recents lookup all see the same set.
 */
export function createQuickNavIndex(
  pages: readonly NavPage[],
  actions: readonly QuickNavAction[],
  destinations: readonly QuickNavDestination[],
): QuickNavIndex {
  const listed = pages.filter((page) => page.documentId && page.title)
  return {
    pages: listed,
    actions,
    destinations,
    pagesByTitle: createLocalSearch(listed, { keys: [{ name: 'title' }] }),
    actionsByLabel: createLocalSearch(actions, {
      keys: [{ name: 'label' }, { name: 'keywords', weight: 0.5 }],
    }),
    destinationsByLabel: createLocalSearch(destinations, { keys: [{ name: 'label' }] }),
  }
}

export type AgentCommand = ListRunnableAgentsResponse['agents'][number] & { label: string }

export interface QuickNavInput {
  agents?: readonly AgentCommand[]
  locale?: string
  query: string
  index: QuickNavIndex
  /** Which group of results the strip under the field asks for. */
  scope: QuickNavScope
  /** Recent page ids, most recent first. */
  recentIds: readonly string[]
  /** projectId → project name, for the page row's meta line. */
  projects: ReadonlyMap<string, string>
  limit?: number
}

interface Ranked {
  row: QuickNavRow
  /** Fuse's score: 0 is best. */
  score: number
  /** Index in the recents list, or `Infinity` when the page is not recent. */
  recent: number
}

interface RankedAction extends Ranked {
  action: QuickNavAction
  /** The query matched the command's own name, not only its synonym line. */
  byLabel: boolean
}

function pageRow(page: NavPage, byId: ReadonlyMap<string, NavPage>, projects: ReadonlyMap<string, string>, ranges: [number, number][]): QuickNavRow {
  const project = page.projectId ? projects.get(page.projectId) : undefined
  const trail = pageTrail(page, byId)
  const meta = [project, trail].filter(Boolean).join(' · ')
  return {
    key: `page:${page.documentId}`,
    kind: 'page',
    title: page.title,
    projectId: page.projectId ?? undefined,
    to: `/documents/${page.projectId ? encodeURIComponent(page.slug) : page.documentId}`,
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

function actionRow(action: QuickNavAction, ranges: [number, number][]): QuickNavRow {
  return {
    key: `action:${action.key}`,
    kind: 'action',
    title: action.label,
    icon: action.icon,
    ranges,
  }
}

/** Score ascending (0 is best), then recency, then title — the issue's ranking order. */
function compareRanked(a: Ranked, b: Ranked): number {
  if (Math.abs(a.score - b.score) > SCORE_EPSILON) return a.score - b.score
  if (a.recent !== b.recent) return a.recent - b.recent
  return a.row.title < b.row.title ? -1 : a.row.title > b.row.title ? 1 : 0
}

/**
 * Order the commands. A label match outranks a keyword-only one: the label is
 * the command's name, the synonym line is what it is also called.
 *
 * Fuse's score orders the label matches, but it cannot order the keyword-only
 * ones: it normalizes a key's score by the field's length, so two rows that
 * both spell the query in their synonym line score differently only because
 * one line is longer (`New project`'s is half of `New page`'s) — and without
 * this rule `create` would answer *New project* first. Among synonyms of the
 * same word the title decides, which is also the order a person sees.
 */
function compareActions(a: RankedAction, b: RankedAction): number {
  if (a.byLabel !== b.byLabel) return a.byLabel ? -1 : 1
  if (a.byLabel && Math.abs(a.score - b.score) > SCORE_EPSILON) return a.score - b.score
  return a.row.title < b.row.title ? -1 : a.row.title > b.row.title ? 1 : 0
}

// Task phrases need literal ordering. Fuse normalizes by field length, which
// would give two agents sharing the same phrase different scores.
function agentMatches(agents: readonly AgentCommand[], query: string, locale?: string) {
  const needle = query.toLowerCase()
  return agents.flatMap((agent) => {
    const names = [agent.name.toLowerCase(), agent.key]
    const aliases = AGENT_ALIASES[agent.key] ?? []
    const terms = [...names, ...aliases]
    let rank: number
    if (names.includes(needle)) rank = 0
    else if (aliases.includes(needle)) rank = 1
    else if (terms.some((term) => term.startsWith(needle))) rank = 2
    else if (terms.some((term) => term.includes(needle))) rank = 3
    else return []
    const row: QuickNavRow = { key: `agent:${agent.key}`, kind: 'action', title: agent.label, icon: Bot, agent, ranges: [] }
    return [{ rank, row, agent }]
  }).sort((a, b) => a.rank - b.rank || a.agent.name.localeCompare(b.agent.name, locale) || a.agent.key.localeCompare(b.agent.key))
}

/** The destinations the shown commands already open; `All` lists each of those once. */
function commandDestinations(actions: readonly QuickNavAction[]): Set<string> {
  return new Set(actions.flatMap((action) => (action.to ? [action.to] : [])))
}

/**
 * Build the palette's groups for one scope.
 *
 * Empty query: recents (up to {@link QUICK_NAV_RECENTS}) lead `All`, the whole
 * catalogue lists under `Actions`, and every destination under `Destinations`.
 * With a query the order is commands, then pages, then destinations — a
 * command match is a stated intent where a title that merely contains the word
 * is often incidental.
 *
 * Either way the total is capped at {@link QUICK_NAV_LIMIT} and the budget is
 * allocated in that order: commands get at most {@link QUICK_NAV_ACTION_LIMIT},
 * pages take the rest before destinations, so a huge workspace can never push
 * a destination out of reach. In `All` a command supersedes the destination it
 * opens; the `Destinations` scope stays the complete index. Empty groups are
 * not rendered.
 */
export function buildQuickNav(input: QuickNavInput): QuickNavSection[] {
  const limit = input.limit ?? QUICK_NAV_LIMIT
  const { index, scope } = input
  const byId = new Map(index.pages.map((page) => [page.documentId, page]))
  const query = input.query.trim()
  const sections: QuickNavSection[] = []
  let left = limit

  const take = (key: QuickNavSection['key'], headingKey: string, rows: QuickNavRow[]) => {
    if (!rows.length) return
    sections.push({ key, headingKey, rows })
    left -= rows.length
  }
  const wantsActions = scope === 'all' || scope === 'actions'
  const wantsPages = scope === 'all' || scope === 'pages'
  const wantsDestinations = scope === 'all' || scope === 'destinations'

  if (!query) {
    const recentRows: QuickNavRow[] = []
    if (wantsPages) {
      for (const id of input.recentIds) {
        if (recentRows.length >= QUICK_NAV_RECENTS || left === 0) break
        const page = byId.get(id)
        if (!page) continue
        recentRows.push(pageRow(page, byId, input.projects, []))
      }
    }
    take('recents', 'nav.quickNav.recent', recentRows)

    const actions = wantsActions ? index.actions.slice(0, Math.min(QUICK_NAV_ACTION_LIMIT, left)) : []
    take('actions', 'nav.quickNav.actions', actions.map((action) => actionRow(action, [])))

    if (wantsDestinations) {
      const superseded = commandDestinations(actions)
      const destinations = index.destinations.filter((destination) => !superseded.has(destination.to))
      take('destinations', 'nav.quickNav.destinations', destinations.slice(0, left).map((destination) => destinationRow(destination, [])))
    }
    return sections
  }

  const recentAt = new Map(input.recentIds.map((id, i) => [id, i]))

  const actionHits: RankedAction[] = (wantsActions ? index.actionsByLabel(query) : []).map((hit) => ({
    row: actionRow(hit.item, hit.ranges.label ?? []),
    action: hit.item,
    score: hit.score,
    recent: Infinity,
    byLabel: (hit.ranges.label ?? []).length > 0,
  }))
  actionHits.sort(compareActions)
  const agents = wantsActions ? agentMatches(input.agents ?? [], query, input.locale) : []
  const shownActions = [
    ...agents.filter(({ rank }) => rank < 2),
    ...actionHits,
    ...agents.filter(({ rank }) => rank >= 2),
  ].slice(0, Math.min(QUICK_NAV_ACTION_LIMIT, left))
  take('actions', 'nav.quickNav.actions', shownActions.map((entry) => entry.row))
  const superseded = commandDestinations(shownActions.flatMap((entry) => 'action' in entry ? [entry.action] : []))

  if (wantsPages && left > 0) {
    const ranked: Ranked[] = index.pagesByTitle(query).map((hit) => ({
      row: pageRow(hit.item, byId, input.projects, hit.ranges.title ?? []),
      score: hit.score,
      recent: recentAt.get(hit.item.documentId) ?? Infinity,
    }))
    ranked.sort(compareRanked)
    take('pages', 'nav.quickNav.pages', ranked.slice(0, left).map((entry) => entry.row))
  }

  if (wantsDestinations && left > 0) {
    const ranked: Ranked[] = index.destinationsByLabel(query)
      .filter((hit) => !superseded.has(hit.item.to))
      .map((hit) => ({
        row: destinationRow(hit.item, hit.ranges.label ?? []),
        score: hit.score,
        recent: Infinity,
      }))
    ranked.sort(compareRanked)
    take('destinations', 'nav.quickNav.destinations', ranked.slice(0, left).map((entry) => entry.row))
  }
  return sections
}
