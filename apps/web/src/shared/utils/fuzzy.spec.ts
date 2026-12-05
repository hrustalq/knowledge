import { describe, expect, it } from 'vitest'
import { fuzzyMatch, fuzzySegments } from './fuzzy'

/**
 * The matcher's contract (#1602), table-driven rather than example-by-example:
 * order is required, case and diacritics are not, both alphabets fold, a
 * prefix and a word start outrank a loose subsequence, and `ranges` point into
 * the original string so the row can paint the hits.
 */
describe('fuzzyMatch', () => {
  it('requires every letter in order', () => {
    expect(fuzzyMatch('istn', 'Installing the stack')).not.toBeNull()
    // Same letters, out of order: not a match.
    expect(fuzzyMatch('ba', 'ab')).toBeNull()
    expect(fuzzyMatch('cba', 'abc')).toBeNull()
    expect(fuzzyMatch('stacking', 'Installing the stack')).toBeNull()
  })

  it('folds case and diacritics', () => {
    expect(fuzzyMatch('cafe', 'Café guide')).not.toBeNull()
    expect(fuzzyMatch('CAFÉ', 'cafe guide')).not.toBeNull()
    expect(fuzzyMatch('erd', 'ERD')).not.toBeNull()
  })

  it('folds Cyrillic the same way', () => {
    const match = fuzzyMatch('устн', 'Установка окружения')
    expect(match).not.toBeNull()
    expect(fuzzyMatch('устн', 'Остановка установки')).not.toBeNull()
    expect(fuzzyMatch('пмн', 'Установка окружения')).toBeNull()
  })

  it('reports ranges in the original string, with the original case', () => {
    const match = fuzzyMatch('inst', 'Installing the stack')!
    expect(match.ranges).toEqual([[0, 4]])
    expect(fuzzySegments('Installing the stack', match.ranges)).toEqual([
      { text: 'Inst', hit: true },
      { text: 'alling the stack', hit: false },
    ])
    // «Установка» keeps its capital and its й in the highlight.
    const cyrillic = fuzzyMatch('уст', 'Установка')!
    expect(fuzzySegments('Установка', cyrillic.ranges)[0]).toEqual({ text: 'Уст', hit: true })
  })

  it('survives an astral character before the match', () => {
    // A title is allowed an emoji, and an emoji is two UTF-16 code units:
    // the folded index map must advance by unit, not by code point.
    const match = fuzzyMatch('notes', '🚀 Release notes')
    expect(match).not.toBeNull()
    expect(match!.ranges).toEqual([[11, 16]])
    expect(fuzzySegments('🚀 Release notes', match!.ranges)).toEqual([
      { text: '🚀 Release ', hit: false },
      { text: 'notes', hit: true },
    ])
    // The emoji itself is matchable too, and stays one range on the whole glyph.
    expect(fuzzyMatch('🚀', '🚀 Release notes')!.ranges).toEqual([[0, 2]])
    // A variation selector rides along, so the mark keeps the emoji presentation.
    expect(fuzzyMatch('❤', '❤️ Done')!.ranges).toEqual([[0, 2]])
    expect(fuzzySegments('❤️ Done', [[0, 2]])[0]).toEqual({ text: '❤️', hit: true })
  })

  it('scores a prefix above a word start above a loose subsequence', () => {
    const prefix = fuzzyMatch('stack', 'Stack')!.score
    const wordStart = fuzzyMatch('stack', 'Installing the stack')!.score
    const loose = fuzzyMatch('stack', 'Basalt crackers')!.score
    expect(prefix).toBeGreaterThan(wordStart)
    expect(wordStart).toBeGreaterThan(loose)
  })

  it('scores a contiguous run above scattered letters', () => {
    const contiguous = fuzzyMatch('depl', 'Deployment')!.score
    const scattered = fuzzyMatch('depl', 'Design principles')!.score
    expect(contiguous).toBeGreaterThan(scattered)
  })

  it('answers null for an empty or whitespace-only query', () => {
    expect(fuzzyMatch('', 'Anything')).toBeNull()
    expect(fuzzyMatch('   ', 'Anything')).toBeNull()
  })
})

describe('fuzzySegments', () => {
  it('leaves unmatched text as one plain run', () => {
    expect(fuzzySegments('Plain', [])).toEqual([{ text: 'Plain', hit: false }])
  })

  it('keeps a merged multi-range highlight in order', () => {
    expect(fuzzySegments('abcdef', [[0, 2], [4, 5]])).toEqual([
      { text: 'ab', hit: true },
      { text: 'cd', hit: false },
      { text: 'e', hit: true },
      { text: 'f', hit: false },
    ])
  })
})
