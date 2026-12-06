import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RECENT_PAGES_KEY } from './signed-in-storage'
import { RECENT_PAGES_MAX, recentPageIds, recordRecentPage } from './recent-pages'

/**
 * The palette's device-local recents (#1602): newest first, one id once, a cap
 * of twenty, and a malformed value reading as an empty list rather than
 * throwing on the device it was kept on.
 */
const cells = new Map<string, string>()

beforeEach(() => {
  cells.clear()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => cells.get(key) ?? null,
    setItem: (key: string, value: string) => cells.set(key, value),
    removeItem: (key: string) => cells.delete(key),
  })
})

describe('recent pages', () => {
  it('starts empty and records newest first', () => {
    expect(recentPageIds()).toEqual([])
    recordRecentPage('a')
    recordRecentPage('b')
    expect(recentPageIds()).toEqual(['b', 'a'])
    expect(JSON.parse(cells.get(RECENT_PAGES_KEY)!)).toEqual(['b', 'a'])
  })

  it('moves a page that is opened again to the front without duplicating it', () => {
    recordRecentPage('a')
    recordRecentPage('b')
    recordRecentPage('a')
    expect(recentPageIds()).toEqual(['a', 'b'])
  })

  it('keeps at most twenty ids', () => {
    for (let i = 0; i < RECENT_PAGES_MAX + 5; i++) recordRecentPage(`p${i}`)
    const ids = recentPageIds()
    expect(ids).toHaveLength(RECENT_PAGES_MAX)
    expect(ids[0]).toBe(`p${RECENT_PAGES_MAX + 4}`)
    expect(ids).not.toContain('p0')
  })

  it('reads a malformed or foreign value as empty', () => {
    cells.set(RECENT_PAGES_KEY, '{"not":"a list"}')
    expect(recentPageIds()).toEqual([])
    cells.set(RECENT_PAGES_KEY, '[null, 7, "ok"]')
    expect(recentPageIds()).toEqual(['ok'])
  })
})
