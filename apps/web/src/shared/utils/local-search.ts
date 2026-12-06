/**
 * Local-scoped search (#1604): the one fuzzy engine for a filter over data the
 * browser already holds — the ⌘P palette, the assistant's `/` menu, and the
 * list filters that follow — so no surface re-invents folding, typo tolerance
 * or ranking.
 *
 * Build one searcher per dataset (`createLocalSearch`), never per keystroke:
 * Fuse compiles a bitap index at construction, and ~5 000 rows cost ~2 ms to
 * build against ~10 ms to search. The searcher owns two traps the surfaces
 * would otherwise each get wrong:
 *
 * - An empty or whitespace-only query answers `[]`. Fuse returns every row
 *   with no score, which a caller would read as a perfect match; every surface
 *   keeps its own "no query → full list" branch instead.
 * - Fuse's match indices have **inclusive** ends; the house convention here is
 *   half-open `[start, end)`. Ranges are converted, merged (adjacent too),
 *   sorted, and keyed by the searched field, so `fuzzySegments` can paint them.
 *
 * `threshold: 0.4` is the house default. It keeps `устн` → «Установка
 * окружения» (0.375) and `stakc` → "Stack" (0.2) and rejects out-of-order
 * `ba` → "ab"; `istn` → "Installing the stack" needs 0.5, which also admits
 * `ba` → "ab", so that example was re-pinned rather than the threshold
 * lowered. A surface may pass its own threshold; none passes 0.5.
 */
import Fuse from 'fuse.js'

/** One hit: the row, Fuse's score and where each searched field matched. */
export interface LocalSearchHit<T> {
  item: T
  /** Fuse's score — **0 is a perfect match**, higher is worse. */
  score: number
  /**
   * Half-open `[start, end)` ranges in the searched text's own coordinates,
   * merged and sorted, keyed by the searched field's name.
   */
  ranges: Record<string, [number, number][]>
}

/** A field the search reads, and how much it counts against the others. */
export interface LocalSearchKey {
  name: string
  weight?: number
}

export interface LocalSearchOptions {
  /** Fields of each item to search, with optional weights. */
  keys: readonly LocalSearchKey[]
  /** Overrides {@link LOCAL_SEARCH_THRESHOLD} for this dataset. */
  threshold?: number
  /**
   * Require every word of the query to match somewhere in the row, instead of
   * the whole query as one fuzzy phrase. A list filter wants this: `alpha
   * workflow` must keep the workflow named that, where a whole-phrase search
   * also admits every other workflow that shares the word “workflow”. The
   * palette and the `/` menu leave it off — they rank fragments.
   */
  allWords?: boolean
}

export interface LocalSearchTextOptions<T> {
  /** Builds the single string to search instead of reading fields off the item. */
  text: (item: T) => string
  /** Overrides {@link LOCAL_SEARCH_THRESHOLD} for this dataset. */
  threshold?: number
  /** Same rule as {@link LocalSearchOptions} — every word must match. */
  allWords?: boolean
}

type Options<T> = LocalSearchOptions | LocalSearchTextOptions<T>

/** The house threshold; see the module comment for what it admits and rejects. */
export const LOCAL_SEARCH_THRESHOLD = 0.4

/**
 * The field name a `text` searcher reports its ranges under. A surface paints
 * `hit.ranges[LOCAL_SEARCH_TEXT_KEY]` exactly as it would a named key.
 */
export const LOCAL_SEARCH_TEXT_KEY = 'text'

type Document = Record<string, unknown>

/** Fuse's `[start, end]` is inclusive; every range in this app is half-open. */
function toHalfOpen([start, end]: readonly [number, number]): [number, number] {
  return [start, end + 1]
}

/** Sort by start, then merge overlapping *and* touching ranges. */
function mergeRanges(ranges: readonly [number, number][]): [number, number][] {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged: [number, number][] = []
  for (const [start, end] of sorted) {
    const tail = merged[merged.length - 1]
    if (tail && start <= tail[1]) tail[1] = Math.max(tail[1], end)
    else merged.push([start, end])
  }
  return merged
}

/**
 * Build a searcher over one dataset. Call it from a `computed` over the data
 * (items, locale, the dataset itself), never over the query string; the
 * returned function is what a keystroke calls.
 *
 * Hits come back best first (score ascending). A query that is empty or only
 * whitespace answers `[]`, not every row.
 */
export function createLocalSearch<T>(items: readonly T[], options: Options<T>): (query: string) => LocalSearchHit<T>[] {
  const text = 'text' in options ? options.text : null
  const keys: readonly LocalSearchKey[] = 'text' in options ? [{ name: LOCAL_SEARCH_TEXT_KEY }] : options.keys
  if (!keys.length) throw new Error('createLocalSearch needs keys or a text accessor')
  const documents: Document[] = text
    ? items.map((item) => ({ [LOCAL_SEARCH_TEXT_KEY]: text(item) }))
    : (items as unknown as Document[])

  const fuse = new Fuse(documents, {
    keys: keys.map((key) => ({ name: key.name, ...(key.weight === undefined ? {} : { weight: key.weight }) })),
    threshold: options.threshold ?? LOCAL_SEARCH_THRESHOLD,
    ignoreDiacritics: true,
    ignoreLocation: true,
    isCaseSensitive: false,
    includeScore: true,
    includeMatches: true,
    findAllMatches: true,
    ...(options.allWords ? { useTokenSearch: true, tokenMatch: 'all' as const } : {}),
  })

  return (query) => {
    const needle = query.trim()
    if (!needle) return []
    const hits: LocalSearchHit<T>[] = []
    for (const result of fuse.search(needle)) {
      const ranges: Record<string, [number, number][]> = {}
      for (const match of result.matches ?? []) {
        const key = match.key ?? LOCAL_SEARCH_TEXT_KEY
        ranges[key] = mergeRanges([...(ranges[key] ?? []), ...match.indices.map(toHalfOpen)])
      }
      hits.push({ item: items[result.refIndex]!, score: result.score ?? 0, ranges })
    }
    return hits.sort((a, b) => a.score - b.score)
  }
}

export interface FuzzySegment {
  text: string
  hit: boolean
}

/**
 * Split `text` into plain and matched runs for a row's highlight. Pure: it
 * trusts the ranges it is given (half-open, merged, sorted) and never
 * re-derives them, so a caller can paint a stored highlight as well as a fresh
 * one.
 */
export function fuzzySegments(text: string, ranges: readonly [number, number][]): FuzzySegment[] {
  if (!ranges.length) return [{ text, hit: false }]
  const segments: FuzzySegment[] = []
  let at = 0
  for (const [start, end] of ranges) {
    if (start > at) segments.push({ text: text.slice(at, start), hit: false })
    segments.push({ text: text.slice(start, end), hit: true })
    at = end
  }
  if (at < text.length) segments.push({ text: text.slice(at), hit: false })
  return segments
}
