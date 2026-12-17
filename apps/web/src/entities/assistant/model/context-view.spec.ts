import { describe, expect, it } from 'vitest'
import { contextView } from './context-view'

const ctx = (usedTokens: number, limitTokens: number | null) => ({
  usedTokens,
  limitTokens,
  model: 'deepseek-v4.1-flash',
  estimated: false,
})

describe('contextView', () => {
  it('draws nothing when the window is unknown', () => {
    expect(contextView(ctx(1_000, null))).toBeNull()
    expect(contextView(ctx(1_000, 0))).toBeNull()
  })

  it('reports the rounded fraction and what is left', () => {
    expect(contextView(ctx(250_000, 1_000_000))).toEqual({ percent: 25, remaining: 750_000, tone: 'normal' })
  })

  it('clamps a thread already past its window to 100% and no tokens left', () => {
    expect(contextView(ctx(1_500_000, 1_000_000))).toEqual({ percent: 100, remaining: 0, tone: 'full' })
  })

  it('turns near at 80% and full at 100%', () => {
    expect(contextView(ctx(799_999, 1_000_000))?.tone).toBe('normal')
    expect(contextView(ctx(800_000, 1_000_000))?.tone).toBe('near')
    expect(contextView(ctx(999_999, 1_000_000))?.tone).toBe('near')
    expect(contextView(ctx(1_000_000, 1_000_000))?.tone).toBe('full')
  })
})
