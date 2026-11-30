import { describe, expect, it } from 'vitest'
import { segmentAt } from './segment-at'

/**
 * The transcript's one reading rule (#1453): the line under the playhead, held
 * through a pause between lines, and the last line past the recording's end.
 * Moved out of `memo-ui.spec.ts` with the function so both players prove it.
 */
describe('segmentAt', () => {
  const segments = [
    { i: 0, start: 0.4, end: 4 },
    { i: 1, start: 7.3, end: 12 },
    { i: 2, start: 61, end: 70 },
  ]

  it('finds the line under the playhead, holding the last one through a pause between lines', () => {
    expect(segmentAt(segments, 0)).toBeNull()
    expect(segmentAt(segments, 0.4)).toBe(0)
    expect(segmentAt(segments, 5)).toBe(0)
    expect(segmentAt(segments, 22)).toBe(1)
    expect(segmentAt(segments, 3600)).toBe(2)
  })

  it('answers null for a transcript with no lines', () => {
    expect(segmentAt([], 8)).toBeNull()
  })
})
