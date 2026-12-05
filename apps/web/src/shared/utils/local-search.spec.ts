import { describe, expect, it } from 'vitest'
import {
  createLocalSearch,
  fuzzySegments,
  LOCAL_SEARCH_TEXT_KEY,
  LOCAL_SEARCH_THRESHOLD,
  type LocalSearchHit,
} from './local-search'

/**
 * The shared local-search wrapper (#1604), table-driven rather than
 * example-by-example: Fuse 7.5.0's inclusive indices become half-open ranges,
 * an empty query is the wrapper's `[]` rather than Fuse's every-row, the
 * house threshold admits a real typo and rejects an anagram, and both
 * alphabets fold. The one deliberate divergence from #1603 is pinned here too:
 * `istn` needs 0.5, and 0.5 also admits `ba` → "ab".
 */

const titles = (items: string[]) => createLocalSearch(items, { text: (title) => title })
const found = (hits: LocalSearchHit<string>[]) => hits.map((hit) => hit.item)

interface MatchCase {
  name: string
  query: string
  text: string
  /** Half-open ranges in `text`, merged and sorted. */
  ranges: [number, number][]
}

const matches: MatchCase[] = [
  {
    name: 'folds Cyrillic and matches letters in order, not adjacent',
    query: 'устн',
    text: 'Установка окружения',
    ranges: [
      [0, 3],
      [4, 5],
    ],
  },
  { name: 'folds a Latin accent', query: 'cafe', text: 'Café guide', ranges: [[0, 4]] },
  { name: 'folds a capital Latin accent the other way', query: 'CAFÉ', text: 'cafe guide', ranges: [[0, 4]] },
  { name: 'folds ё to е', query: 'еж', text: 'Ёжик', ranges: [[0, 2]] },
  { name: 'accepts a transposition inside the threshold', query: 'stakc', text: 'Stack', ranges: [[0, 5]] },
  { name: 'accepts a dropped letter inside the threshold', query: 'instaling', text: 'Installing the stack', ranges: [[0, 10]] },
  { name: 'reports every run of a repeated word', query: 'de', text: 'deployment guide', ranges: [[0, 2], [14, 16]] },
  { name: 'keeps an astral character in the original coordinates', query: 'notes', text: '🚀 Release notes', ranges: [[11, 16]] },
  { name: 'matches the astral character itself as one glyph', query: '🚀', text: '🚀 Release notes', ranges: [[0, 2]] },
]

describe('createLocalSearch', () => {
  it.each(matches)('$name', ({ query, text, ranges }) => {
    const hits = titles([text])(query)
    expect(hits).toHaveLength(1)
    expect(hits[0]!.ranges[LOCAL_SEARCH_TEXT_KEY]).toEqual(ranges)
    expect(fuzzySegments(text, hits[0]!.ranges[LOCAL_SEARCH_TEXT_KEY]!).filter((segment) => segment.hit).map((s) => s.text).join('')).toBe(
      ranges.map(([start, end]) => text.slice(start, end)).join(''),
    )
  })

  it('answers [] for an empty or whitespace-only query, never every row', () => {
    const search = titles(['Stack', 'Deployment guide'])
    expect(search('')).toEqual([])
    expect(search('   ')).toEqual([])
  })

  it('rejects letters out of order', () => {
    expect(titles(['ab'])('ba')).toEqual([])
    expect(titles(['abc'])('cba')).toEqual([])
  })

  it('is calibrated on behaviour, not on the returned score', () => {
    // Fuse's `threshold` is not the hit's score: this 0.45 hit survives 0.4,
    // which is why `ba` → "ab" is the rejection the threshold is pinned on.
    const hits = titles(['Installing the stack'])('stacking')
    expect(hits).toHaveLength(1)
    expect(hits[0]!.score).toBeGreaterThan(LOCAL_SEARCH_THRESHOLD)
  })

  it('keeps a different letter out even when folding is on', () => {
    // `ignoreDiacritics` folds ё→е, not й→и.
    expect(titles(['Йож'])('иж')).toEqual([])
  })

  it('orders exact over word-start over loose, scores ascending', () => {
    const hits = titles(['Basalt crackers', 'Installing the stack', 'Stack'])('stack')
    expect(found(hits)).toEqual(['Stack', 'Installing the stack', 'Basalt crackers'])
    expect(hits.map((hit) => hit.score)).toEqual([...hits.map((hit) => hit.score)].sort((a, b) => a - b))
    expect(hits[0]!.score).toBeLessThan(hits[1]!.score)
    expect(hits[1]!.score).toBeLessThan(hits[2]!.score)
  })

  it('keys ranges by the searched field when a row has several', () => {
    const rows = [{ label: 'Gemini 2.5 Pro', hint: 'Google' }]
    const search = createLocalSearch(rows, {
      keys: [
        { name: 'label', weight: 2 },
        { name: 'hint', weight: 1 },
      ],
    })
    expect(search('gemini')[0]!.ranges).toEqual({ label: [[0, 6]] })
    expect(search('google')[0]!.ranges).toEqual({ hint: [[0, 6]] })
    expect(search('model')).toEqual([])
  })

  it('reports both fields when the query matches in each', () => {
    const search = createLocalSearch([{ name: 'model', description: 'Pick the model for this conversation' }], {
      keys: [
        { name: 'name', weight: 2 },
        { name: 'description', weight: 1 },
      ],
    })
    expect(search('model')[0]!.ranges).toEqual({ name: [[0, 5]], description: [[9, 14]] })
  })

  it('collapses overlapping ranges for one field instead of painting twice', () => {
    // Fuse collapses a contiguous run inside one match, so the reachable
    // overlap is two entries for the same field (a key listed twice). The
    // wrapper merges them rather than handing the highlighter one run twice;
    // the same `start <= end` comparison closes the adjacent case.
    const search = createLocalSearch([{ t: 'abc' }], { keys: [{ name: 't' }, { name: 't' }] })
    expect(search('ab')[0]!.ranges).toEqual({ t: [[0, 2]] })
  })

  it('keeps `istn` out at the house threshold — the #1603 example this issue re-pins', () => {
    expect(titles(['Installing the stack'])('istn')).toEqual([])
  })

  it('honours a caller threshold, and shows why 0.5 is not the house default', () => {
    // 0.5 rescues the old Latin example but also admits the anagram `ba` → "ab".
    const loose = createLocalSearch(['Installing the stack', 'ab'], { text: (title) => title, threshold: 0.5 })
    expect(found(loose('istn'))).toEqual(['Installing the stack'])
    expect(found(loose('ba'))).toEqual(['ab', 'Installing the stack'])
  })

  it('needs keys or a text accessor', () => {
    expect(() => createLocalSearch([{ title: 'Stack' }], { keys: [] })).toThrow(/keys or a text accessor/)
  })

  it('allWords requires every word, where a whole-phrase search is looser', () => {
    const names = ['Alpha workflow', 'Beta workflow']
    const phrase = createLocalSearch(names, { text: (title) => title })
    const words = createLocalSearch(names, { text: (title) => title, allWords: true })
    // The whole-phrase search lets the leading word fuzzily cover the other
    // row's; a list filter cannot widen an exact name into its neighbours.
    expect(found(phrase('Alpha workflow'))).toHaveLength(2)
    expect(found(words('Alpha workflow'))).toEqual(['Alpha workflow'])
    // Every word must match, each within its own typo tolerance.
    expect(found(words('Alphaa workflo'))).toEqual(['Alpha workflow'])
    expect(found(words('workflow'))).toEqual(['Alpha workflow', 'Beta workflow'])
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

  it('paints the original case and the whole emoji glyph', () => {
    expect(fuzzySegments('Установка', [[0, 3]])[0]).toEqual({ text: 'Уст', hit: true })
    expect(fuzzySegments('❤️ Done', [[0, 2]])[0]).toEqual({ text: '❤️', hit: true })
  })
})
