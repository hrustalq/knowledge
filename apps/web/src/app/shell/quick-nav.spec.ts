import { describe, expect, it } from 'vitest'
import {
  buildQuickNav,
  createQuickNavIndex,
  QUICK_NAV_ACTION_LIMIT,
  QUICK_NAV_LIMIT,
  type AgentCommand,
  type NavPage,
  type QuickNavAction,
  type QuickNavDestination,
  type QuickNavScope,
} from './quick-nav'

/**
 * The palette's ranking, grouping and scoping (#1602, matcher swapped in
 * #1604, commands and scope tabs in #1620). The wrapper has its own spec; this
 * one pins the order an operator would notice: recents lead an empty field, a
 * word-start match outranks a loose one, a recent page wins an equal score, a
 * command match leads a query, and the whole list stays under fifty with the
 * actions allocated first.
 *
 * The Latin proof is `stakc` → "Installing the stack": `istn` needs threshold
 * 0.5, and 0.5 also admits the out-of-order `ba` → "ab" this spec rejects.
 */

const page = (over: Partial<NavPage> & { documentId: string; title: string }): NavPage => ({
  slug: over.documentId,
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

const action = (over: Partial<QuickNavAction> & { key: string; label: string }): QuickNavAction => ({
  icon: {} as QuickNavAction['icon'],
  keywords: '',
  ...over,
})

const pages: NavPage[] = [
  page({ documentId: 'p-setup', title: 'Установка окружения', projectId: 'proj-oms' }),
  page({ documentId: 'p-install', title: 'Installing the stack', projectId: 'proj-oms' }),
  page({ documentId: 'p-deploy', slug: 'deployment-guide', title: 'Deployment guide', projectId: 'proj-infra', parentId: 'p-install' }),
  page({ documentId: 'p-design', title: 'Design principles' }),
  page({ documentId: 'p-audit', title: 'Audit checklist' }),
]

const projects = new Map([
  ['proj-oms', 'OMS'],
  ['proj-infra', 'Infrastructure'],
])

const destinations = [destination('Home', '/'), destination('Merge requests', '/merge-requests'), destination('Settings', '/settings')]

/** Stands in for the catalogue: two authoring starts, the review queue and content search. */
const actions = [
  action({ key: 'new-page', label: 'New page', keywords: 'create document, создать документ' }),
  action({ key: 'new-project', label: 'New project', keywords: 'create project, создать проект' }),
  action({ key: 'merge-requests', label: 'Merge requests', keywords: 'review, ревью', to: '/merge-requests' }),
  action({ key: 'search-content', label: 'Search content', keywords: 'search, поиск' }),
]

interface Overrides {
  agents?: AgentCommand[]
  pages?: NavPage[]
  actions?: QuickNavAction[]
  destinations?: QuickNavDestination[]
  recentIds?: string[]
  scope?: QuickNavScope
  limit?: number
}

/** Build the palette once per case; the index is what the component computes over the data. */
const build = (query: string, over: Overrides = {}) =>
  buildQuickNav({
    query,
    agents: over.agents,
    locale: 'en',
    index: createQuickNavIndex(over.pages ?? pages, over.actions ?? actions, over.destinations ?? destinations),
    scope: over.scope ?? 'all',
    recentIds: over.recentIds ?? [],
    projects,
    ...(over.limit === undefined ? {} : { limit: over.limit }),
  })

const titles = (sections: ReturnType<typeof buildQuickNav>) => sections.flatMap((section) => section.rows.map((row) => row.title))
const rows = (sections: ReturnType<typeof buildQuickNav>) => sections.flatMap((section) => section.rows)

describe('buildQuickNav', () => {
  it('leads an empty query with recents, then commands, then destinations', () => {
    const sections = build('', { recentIds: ['p-deploy', 'p-setup'] })
    expect(sections.map((s) => s.key)).toEqual(['recents', 'actions', 'destinations'])
    expect(sections[0]!.rows.map((r) => r.to)).toEqual(['/documents/deployment-guide', '/documents/p-setup'])
    expect(sections[1]!.rows.map((r) => r.key)).toEqual([
      'action:new-page',
      'action:new-project',
      'action:merge-requests',
      'action:search-content',
    ])
    // Merge requests appears once: the command supersedes the destination it opens.
    expect(sections[2]!.rows.map((r) => r.title)).toEqual(['Home', 'Settings'])
  })

  it('never leads with a blank panel when the index has not loaded', () => {
    const sections = build('', { pages: [], recentIds: ['p-setup'] })
    expect(sections.map((s) => s.key)).toEqual(['actions', 'destinations'])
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
    const sections = build('ba', { pages: [page({ documentId: 'p', title: 'ab' })], actions: [], destinations: [] })
    expect(sections).toEqual([])
  })

  it('puts an exact and a word-start match above a loose subsequence', () => {
    const stacked = [
      page({ documentId: 'p-loose', title: 'Basalt crackers' }),
      page({ documentId: 'p-word', title: 'Installing the stack' }),
      page({ documentId: 'p-exact', title: 'Stack' }),
    ]
    const sections = build('stack', { pages: stacked, actions: [], destinations: [] })
    expect(titles(sections)).toEqual(['Stack', 'Installing the stack', 'Basalt crackers'])
  })

  it('puts a recently opened page above an equally scored one', () => {
    const twins = [page({ documentId: 'old', title: 'Release notes' }), page({ documentId: 'new', title: 'Release notes' })]
    const sections = build('release', { pages: twins, actions: [], destinations: [], recentIds: ['new'] })
    expect(sections[0]!.rows.map((r) => r.to)).toEqual(['/documents/new', '/documents/old'])
  })

  it('carries the project and the full parent trail on a page row', () => {
    const sections = build('deploy', { actions: [] })
    const row = sections[0]!.rows[0]!
    expect(row.meta).toBe('Infrastructure · Installing the stack')
  })

  it('caps the palette at fifty rows, pages before destinations', () => {
    const manyPages = Array.from({ length: 60 }, (_, i) => page({ documentId: `p-${i}`, title: `Page ${String(i).padStart(2, '0')}` }))
    // The destinations match the same word, so "pages first" is what keeps them
    // off the list — with a query that skips them the case would prove nothing.
    const manyDestinations = Array.from({ length: 10 }, (_, i) => destination(`Page ${i} link`, `/page-${i}`))
    const sections = build('page', { pages: manyPages, actions: [], destinations: manyDestinations })
    expect(rows(sections)).toHaveLength(QUICK_NAV_LIMIT)
    expect(rows(sections).every((row) => row.kind === 'page')).toBe(true)
  })

  it('caps an empty field too, recents first', () => {
    const manyPages = Array.from({ length: 30 }, (_, i) => page({ documentId: `p-${i}`, title: `Page ${i}` }))
    const manyDestinations = Array.from({ length: 60 }, (_, i) => destination(`Dest ${i}`))
    const sections = build('', {
      pages: manyPages,
      actions: [],
      destinations: manyDestinations,
      recentIds: manyPages.map((p) => p.documentId),
    })
    expect(sections[0]!.rows).toHaveLength(8)
    expect(rows(sections)).toHaveLength(QUICK_NAV_LIMIT)
  })

  it('matches destinations by label and reports their half-open ranges', () => {
    const sections = build('merge', { actions: [] })
    const last = sections.at(-1)!
    expect(last.key).toBe('destinations')
    expect(last.rows[0]!.title).toBe('Merge requests')
    expect(last.rows[0]!.ranges).toEqual([[0, 5]])
  })
})

describe('buildQuickNav scopes', () => {
  it('narrows an empty field: Pages is recents, Actions is the whole catalogue, Destinations is every destination', () => {
    const pagesScope = build('', { scope: 'pages', recentIds: ['p-deploy'] })
    expect(pagesScope.map((s) => s.key)).toEqual(['recents'])

    const actionsScope = build('', { scope: 'actions' })
    expect(actionsScope.map((s) => s.key)).toEqual(['actions'])
    expect(actionsScope[0]!.rows.map((r) => r.key)).toEqual(actions.map((a) => `action:${a.key}`))
    // An action row carries no route: the component's runner map owns the effect.
    expect(actionsScope[0]!.rows.every((row) => row.to === undefined)).toBe(true)

    const destinationsScope = build('', { scope: 'destinations' })
    expect(destinationsScope.map((s) => s.key)).toEqual(['destinations'])
    // The complete index: the command that opens it does not hide the row here.
    expect(destinationsScope[0]!.rows.map((r) => r.to)).toEqual(['/', '/merge-requests', '/settings'])
  })

  it('answers an empty scope with nothing rather than the other scopes', () => {
    expect(build('zzzzzzzz', { scope: 'actions' })).toEqual([])
    expect(build('zzzzzzzz', { scope: 'pages' })).toEqual([])
    expect(build('zzzzzzzz', { scope: 'destinations' })).toEqual([])
    expect(build('zzzzzzzz', { scope: 'all' })).toEqual([])
  })

  it('filters a query by the scope it was given', () => {
    expect(build('page', { scope: 'actions' }).map((s) => s.key)).toEqual(['actions'])
    expect(build('page', { scope: 'pages' }).map((s) => s.key)).toEqual([])
    expect(build('install', { scope: 'pages' }).map((s) => s.key)).toEqual(['pages'])
    expect(build('merge', { scope: 'destinations' }).map((s) => s.key)).toEqual(['destinations'])
  })

  it('orders a query Actions, then Pages, then Destinations', () => {
    const pagesWithMatch = [page({ documentId: 'p-merge', title: 'Merge queue' })]
    const sections = build('merge', { pages: pagesWithMatch, destinations: [destination('Merge reviews', '/merge-reviews')] })
    expect(sections.map((s) => s.key)).toEqual(['actions', 'pages', 'destinations'])
    expect(sections[0]!.rows[0]!.key).toBe('action:merge-requests')
  })

  it('dedupes only in All: one Merge requests row there, the full index under Destinations', () => {
    const all = build('merge')
    const mergeRows = rows(all).filter((row) => row.title === 'Merge requests')
    expect(mergeRows.map((row) => row.kind)).toEqual(['action'])
    expect(all.map((s) => s.key)).toEqual(['actions'])

    const complete = build('merge', { scope: 'destinations' })
    expect(complete[0]!.rows.map((r) => r.to)).toContain('/merge-requests')
  })
})

describe('buildQuickNav actions', () => {
  it('finds a command by a keyword in either script', () => {
    expect(titles(build('create', { scope: 'actions' }))).toContain('New page')
    expect(titles(build('создать', { scope: 'actions' }))).toContain('New page')
    expect(titles(build('review', { scope: 'actions' }))).toEqual(['Merge requests'])
  })

  it('puts a label match above a keyword-only match', () => {
    const catalogue = [
      action({ key: 'export', label: 'Export', keywords: 'release note' }),
      action({ key: 'release-page', label: 'Release page', keywords: 'shipping' }),
    ]
    // `relese` is the same slip in both: it is the name of one, a synonym of the other.
    expect(titles(build('relese', { actions: catalogue, scope: 'actions' }))).toEqual(['Release page', 'Export'])
  })

  it('orders keyword-only matches by title, so create answers New page before New project', () => {
    const catalogue = [
      action({ key: 'new-project', label: 'New project', keywords: 'create project' }),
      action({ key: 'new-page', label: 'New page', keywords: 'create document' }),
    ]
    expect(titles(build('create', { actions: catalogue, scope: 'actions' }))).toEqual(['New page', 'New project'])
  })

  it('reports the label ranges a query painted, and none for a keyword-only match', () => {
    const labelHit = build('merge', { scope: 'actions', actions: [action({ key: 'merge-requests', label: 'Merge requests' })] })
    expect(labelHit[0]!.rows[0]!.ranges).toEqual([[0, 5]])
    const keywordHit = build('neon', { scope: 'actions', actions: [action({ key: 'import', label: 'Import', keywords: 'neon' })] })
    expect(keywordHit[0]!.rows[0]!.ranges).toEqual([])
  })

  it('caps the actions at six and allocates them before pages', () => {
    const manyActions = Array.from({ length: 9 }, (_, i) => action({ key: `do-${i}`, label: `Do ${i}`, keywords: 'run' }))
    const manyPages = Array.from({ length: 60 }, (_, i) => page({ documentId: `p-${i}`, title: `Run ${String(i).padStart(2, '0')}` }))
    const sections = build('run', { actions: manyActions, pages: manyPages, destinations: [] })
    expect(sections[0]!.key).toBe('actions')
    expect(sections[0]!.rows).toHaveLength(QUICK_NAV_ACTION_LIMIT)
    const flat = rows(sections)
    expect(flat).toHaveLength(QUICK_NAV_LIMIT)
    expect(flat.slice(0, QUICK_NAV_ACTION_LIMIT).every((row) => row.kind === 'action')).toBe(true)
    expect(flat[QUICK_NAV_ACTION_LIMIT]!.kind).toBe('page')
  })

  it('pins the two bounds the issue fixed to the values the code uses', () => {
    // The cases below assert against these constants, so this one is what stops
    // the cap and the total from drifting away from 6 commands and 50 rows.
    expect(QUICK_NAV_ACTION_LIMIT).toBe(6)
    expect(QUICK_NAV_LIMIT).toBe(50)
  })

  it('answers a query that only matches commands with just those commands', () => {
    const sections = build('create', { scope: 'actions' })
    expect(sections.map((s) => s.key)).toEqual(['actions'])
    expect(sections[0]!.rows.map((row) => row.key)).toEqual(['action:new-page', 'action:new-project'])
  })
})

describe('agent commands', () => {
  const agent = (key: string, name: string) => ({ key, name, label: `Run ${name}` })
  const agents = [agent('reviewer', 'Reviewer'), agent('auditor', 'Quality auditor'), agent('arbiter', 'Арбитр')]
  const keys = (query: string, roster = agents) =>
    rows(build(query, { agents: roster, scope: 'actions' })).flatMap((row) => row.agent ? [row.agent.key] : [])

  it('matches either language, the localized name and the stable key, only in action scopes', () => {
    for (const query of [' Find Conflicts ', 'найти конфликты', 'АРБИТР', 'arbiter']) expect(keys(query)).toEqual(['arbiter'])
    expect(keys('')).toEqual([])
    expect(keys('arbiter', [])).toEqual([])
    expect(build('arbiter', { agents, scope: 'pages' })).toEqual([])
  })

  it('orders exact name/key, exact shared alias, prefix and substring, then localized name and key', () => {
    const roster = [...agents, agent('digest', 'Check quality'), agent('atlas', 'Check quality again'), agent('curator', 'Also check quality')]
    expect(keys('check quality', roster)).toEqual(['digest', 'auditor', 'reviewer', 'atlas', 'curator'])
    expect(keys('проверить качество')).toEqual(['auditor', 'reviewer'])
    expect(keys('reviewer', [...agents, agent('atlas', 'Another reviewer')])).toEqual(['reviewer', 'atlas'])
    expect(keys('check quality', [agent('reviewer', 'Same'), agent('auditor', 'Same')])).toEqual(['auditor', 'reviewer'])
  })
})
