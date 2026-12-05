import { describe, expect, it } from 'vitest'
import { buildQuickNav, createQuickNavIndex, QUICK_NAV_LIMIT, type NavPage, type QuickNavDestination } from './quick-nav'

/**
 * The palette's ranking and grouping (#1602, matcher swapped in #1604). The
 * wrapper has its own spec; this one pins the order an operator would notice:
 * recents lead an empty field, a word-start match outranks a loose one, a
 * recent page wins an equal score, and the whole list stays under fifty with
 * pages before destinations.
 *
 * The Latin proof is `stakc` → "Installing the stack": `istn` needs threshold
 * 0.5, and 0.5 also admits the out-of-order `ba` → "ab" this spec rejects.
 */

const page = (over: Partial<NavPage> & { documentId: string; title: string }): NavPage => ({
  projectId: null,
  parentId: null,
  ...over,
})

const destination = (label: string, to = `/${label.toLowerCase()}`): QuickNavDestination => ({
  key: `dest:${to}`,
  to,
  label,
  icon: {} as QuickNavDestination['icon'],
})

const pages: NavPage[] = [
  page({ documentId: 'p-setup', title: 'Установка окружения', projectId: 'proj-oms' }),
  page({ documentId: 'p-install', title: 'Installing the stack', projectId: 'proj-oms' }),
  page({ documentId: 'p-deploy', title: 'Deployment guide', projectId: 'proj-infra', parentId: 'p-install' }),
  page({ documentId: 'p-design', title: 'Design principles' }),
  page({ documentId: 'p-audit', title: 'Audit checklist' }),
]

const projects = new Map([
  ['proj-oms', 'OMS'],
  ['proj-infra', 'Infrastructure'],
])

const destinations = [destination('Home', '/'), destination('Merge requests', '/merge-requests'), destination('Settings', '/settings')]

interface Overrides {
  pages?: NavPage[]
  destinations?: QuickNavDestination[]
  recentIds?: string[]
  limit?: number
}

/** Build the palette once per case; the index is what the component computes over the data. */
const build = (query: string, over: Overrides = {}) =>
  buildQuickNav({
    query,
    index: createQuickNavIndex(over.pages ?? pages, over.destinations ?? destinations),
    recentIds: over.recentIds ?? [],
    projects,
    ...(over.limit === undefined ? {} : { limit: over.limit }),
  })

const titles = (sections: ReturnType<typeof buildQuickNav>) => sections.flatMap((section) => section.rows.map((row) => row.title))

describe('buildQuickNav', () => {
  it('leads an empty query with recents, then destinations, and no pages', () => {
    const sections = build('', { recentIds: ['p-deploy', 'p-setup'] })
    expect(sections.map((s) => s.key)).toEqual(['recents', 'destinations'])
    expect(sections[0]!.rows.map((r) => r.to)).toEqual(['/documents/p-deploy', '/documents/p-setup'])
    expect(sections[1]!.rows.map((r) => r.title)).toEqual(['Home', 'Merge requests', 'Settings'])
  })

  it('never leads with a blank panel when the index has not loaded', () => {
    const sections = build('', { pages: [], recentIds: ['p-setup'] })
    expect(sections.map((s) => s.key)).toEqual(['destinations'])
  })

  it('finds a Cyrillic title from a typo that folds diacritics', () => {
    const sections = build('устн')
    expect(titles(sections)).toContain('Установка окружения')
  })

  it('finds a Latin title from a transposition inside the threshold', () => {
    const sections = build('stakc')
    expect(titles(sections)).toContain('Installing the stack')
  })

  it('does not match letters out of order', () => {
    const sections = build('ba', { pages: [page({ documentId: 'p', title: 'ab' })], destinations: [] })
    expect(sections).toEqual([])
  })

  it('puts an exact and a word-start match above a loose subsequence', () => {
    const stacked = [
      page({ documentId: 'p-loose', title: 'Basalt crackers' }),
      page({ documentId: 'p-word', title: 'Installing the stack' }),
      page({ documentId: 'p-exact', title: 'Stack' }),
    ]
    const sections = build('stack', { pages: stacked, destinations: [] })
    expect(titles(sections)).toEqual(['Stack', 'Installing the stack', 'Basalt crackers'])
  })

  it('puts a recently opened page above an equally scored one', () => {
    const twins = [page({ documentId: 'old', title: 'Release notes' }), page({ documentId: 'new', title: 'Release notes' })]
    const sections = build('release', { pages: twins, destinations: [], recentIds: ['new'] })
    expect(sections[0]!.rows.map((r) => r.to)).toEqual(['/documents/new', '/documents/old'])
  })

  it('carries the project and the full parent trail on a page row', () => {
    const sections = build('deploy')
    const row = sections[0]!.rows[0]!
    expect(row.meta).toBe('Infrastructure · Installing the stack')
  })

  it('caps the palette at fifty rows, pages before destinations', () => {
    const manyPages = Array.from({ length: 60 }, (_, i) => page({ documentId: `p-${i}`, title: `Page ${String(i).padStart(2, '0')}` }))
    const manyDestinations = Array.from({ length: 10 }, (_, i) => destination(`Dest ${i}`))
    const sections = build('page', { pages: manyPages, destinations: manyDestinations })
    const rows = sections.flatMap((s) => s.rows)
    expect(rows).toHaveLength(QUICK_NAV_LIMIT)
    expect(rows.every((row) => row.kind === 'page')).toBe(true)
  })

  it('caps an empty field too, recents first', () => {
    const manyPages = Array.from({ length: 30 }, (_, i) => page({ documentId: `p-${i}`, title: `Page ${i}` }))
    const manyDestinations = Array.from({ length: 60 }, (_, i) => destination(`Dest ${i}`))
    const sections = build('', {
      pages: manyPages,
      destinations: manyDestinations,
      recentIds: manyPages.map((p) => p.documentId),
    })
    const rows = sections.flatMap((s) => s.rows)
    expect(sections[0]!.rows).toHaveLength(8)
    expect(rows).toHaveLength(QUICK_NAV_LIMIT)
  })

  it('matches destinations by label and reports their half-open ranges', () => {
    const sections = build('merge')
    const last = sections.at(-1)!
    expect(last.key).toBe('destinations')
    expect(last.rows[0]!.title).toBe('Merge requests')
    expect(last.rows[0]!.ranges).toEqual([[0, 5]])
  })
})
