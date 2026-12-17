import { describe, expect, it } from 'vitest'
import { DEFAULT_HOME_WIDGETS, homeLayoutOf, type HomeWidget } from '@knowledge/contracts'
import { layoutDraft, swapWidgets, toggleWidget } from './layout-draft'

describe('personal home grid', () => {
  it('swaps nonadjacent widgets across the former zones without moving their sizes', () => {
    const source: HomeWidget[] = ['recent', 'metrics', 'activity']
    const draft = layoutDraft(source, { recent: 'wide', metrics: 'unknown', activity: 'tall' })
    swapWidgets(draft.order, 'recent', 'activity')
    expect(draft.order).toEqual(['activity', 'metrics', 'recent'])
    expect(draft.sizes).toMatchObject({ recent: 'wide', metrics: 'wide', activity: 'tall' })
    expect(source).toEqual(['recent', 'metrics', 'activity'])
  })

  it('ignores a stale target and restores a hidden widget last', () => {
    const draft = layoutDraft(['starred', 'needs-you'])
    toggleWidget(draft.order, 'starred')
    swapWidgets(draft.order, 'needs-you', 'starred')
    expect(draft.order).toEqual(['needs-you'])
    toggleWidget(draft.order, 'starred')
    expect(draft.order).toEqual(['needs-you', 'starred'])
  })

  it('reads legacy lists and preserves intentionally empty layouts', () => {
    expect(homeLayoutOf(null)).toEqual(DEFAULT_HOME_WIDGETS)
    expect(homeLayoutOf(['agents', 'nope', 'agents', 'metrics'])).toEqual(['agents', 'metrics'])
    expect(homeLayoutOf([])).toEqual([])
  })
})
