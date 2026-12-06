import { describe, expect, it } from 'vitest'
import { availableQuickNavActions, QUICK_NAV_ACTIONS } from './quick-nav-actions'

/**
 * The ⌘P command catalogue and its one gate (#1620). The dialog mounts the
 * offer; this spec pins what a role is offered, without a browser: a reader
 * gets the two jumps every role already reaches, an editor gets the authoring
 * starts as well — the same rule the rail and the settings rows apply, where a
 * surface the caller cannot open is absent rather than disabled.
 */
describe('availableQuickNavActions', () => {
  it('offers a reader only the commands every role can reach', () => {
    const offered = availableQuickNavActions({ canContribute: false })
    expect(offered.map((action) => action.id)).toEqual(['merge-requests', 'search-content'])
  })

  it('offers an editor the whole catalogue, in catalogue order', () => {
    const offered = availableQuickNavActions({ canContribute: true })
    expect(offered.map((action) => action.id)).toEqual([
      'new-page',
      'new-page-template',
      'import',
      'new-project',
      'merge-requests',
      'search-content',
    ])
    expect(offered).toHaveLength(QUICK_NAV_ACTIONS.length)
  })

  it('gates exactly the four authoring starts on contribute', () => {
    expect(QUICK_NAV_ACTIONS.filter((action) => action.gate === 'contribute').map((action) => action.id)).toEqual([
      'new-page',
      'new-page-template',
      'import',
      'new-project',
    ])
  })

  it('keeps the review command on the route the rail row opens, so All can dedupe their row', () => {
    const mergeRequests = QUICK_NAV_ACTIONS.find((action) => action.id === 'merge-requests')
    expect(mergeRequests?.to).toBe('/merge-requests')
    // The two commands that open a surface rather than a route have none.
    expect(QUICK_NAV_ACTIONS.find((action) => action.id === 'new-page-template')?.to).toBeUndefined()
    expect(QUICK_NAV_ACTIONS.find((action) => action.id === 'search-content')?.to).toBeUndefined()
  })

  it('gives every command a distinct id, a label key and a keyword line', () => {
    expect(new Set(QUICK_NAV_ACTIONS.map((action) => action.id)).size).toBe(QUICK_NAV_ACTIONS.length)
    for (const action of QUICK_NAV_ACTIONS) {
      expect(action.labelKey).toMatch(/^[a-z][\w.]*$/)
      expect(action.keywordsKey).toMatch(/^[a-z][\w.]*$/)
    }
  })
})
