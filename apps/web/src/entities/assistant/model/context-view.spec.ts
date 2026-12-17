import { describe, expect, it } from 'vitest'
import { contextResources, contextView } from './context-view'

const ctx = (usedTokens: number, limitTokens: number | null) => ({
  usedTokens,
  limitTokens,
  model: 'deepseek-v4.1-flash',
  estimated: false,
})

describe('contextView', () => {
  it('omits the fraction when the window is unknown', () => {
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

describe('contextResources', () => {
  it('orders nonzero counts by size and sizes bars relative to the largest resource', () => {
    const rows = contextResources({
      chat: 500, system: 1000, web: 0, tools: 2000, documents: 0, attachments: 0, skills: 0, memory: 0, output: 100,
    })
    expect(rows.map(({ key, width }) => [key, width])).toEqual([
      ['tools', 100], ['system', 50], ['chat', 25], ['output', 5],
    ])
    expect(contextResources()).toEqual([])
  })

  it('does not round nearly full up to 100% and keeps small fractions visible', () => {
    expect(contextView(ctx(999_999, 1_000_000))?.percent).toBe(99.9)
    expect(contextView(ctx(2_000, 1_000_000))?.percent).toBe(0.2)
  })
})
