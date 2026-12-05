/**
 * Subsequence matching for the quick navigator (#1602): every query character
 * must appear in the title in order, case- and diacritic-insensitively, and the
 * answer says which characters to paint.
 *
 * Deliberately not `fuzzysort` (the only copy in the lockfile is shadcn-vue's
 * transitive dev tool): the rules are small enough to own, and `ranges` in the
 * original string's coordinates is what the row highlight needs. Latin and
 * Cyrillic fold through NFD + stripped combining marks, so `устн` finds
 * «Установка окружения» and `cafe` finds «Café»; letters out of order do not
 * match at all — this is a quick open, not an anagram search.
 */

export interface FuzzyMatch {
  /** Higher is better. Comparable only between matches of the same query. */
  score: number
  /** Half-open `[start, end)` ranges in the **original** string, ordered and merged. */
  ranges: [number, number][]
}

const CHAR_SCORE = 1
const PREFIX_BONUS = 14
const WORD_START_BONUS = 8
const CONSECUTIVE_BONUS = 6

/** What counts as the start of a word for the bonus: whitespace and punctuation, plus camelCase below. */
const SEPARATOR = /[\s\-_/\\.,:;!?()[\]{}'"«»„“”…|+*#@&]/

interface Folded {
  /** Case- and diacritic-folded text. */
  value: string
  /** For each folded code unit, the index of the original code unit it came from. */
  at: number[]
}

/**
 * Fold one code point at a time and keep the map back to the original, so a
 * range can point at «У» rather than at its position in a rebuilt string.
 * `normalize('NFD')` + `\p{M}` strips the mark that makes `й`, `ё` and `é`
 * distinct; `toLowerCase` then folds case (Cyrillic included).
 */
function fold(text: string): Folded {
  let value = ''
  const at: number[] = []
  let offset = 0
  for (const char of text) {
    const folded = char.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase()
    for (const part of folded) {
      value += part
      // `at` is indexed by *code unit* of `value`, while the loop above walks
      // code points: an astral character (an emoji in a title) is two units
      // and must map both of them to its source, or every later range shifts.
      for (let unit = 0; unit < part.length; unit++) at.push(offset)
    }
    offset += char.length
  }
  return { value, at }
}

/**
 * Match `query` against `text` as an ordered subsequence.
 *
 * Returns `null` when the query is empty or any of its characters is missing
 * from the text in order. Otherwise the score rewards a hit on the first
 * character, a hit at a word start (whitespace/punctuation or a camelCase
 * hump) and a run of adjacent characters, so a prefix or a word-start word
 * outranks a loose scatter of the same letters.
 */
export function fuzzyMatch(query: string, text: string): FuzzyMatch | null {
  const needle = fold(query).value.trim()
  if (!needle) return null
  const hay = fold(text)

  let qi = 0
  let score = 0
  let previous = -2
  const ranges: [number, number][] = []

  for (let i = 0; i < hay.value.length && qi < needle.length; i++) {
    if (hay.value[i] !== needle[qi]) continue

    const start = hay.at[i]!
    const original = text[start]!
    // The range covers the whole grapheme a person sees: an astral character is
    // two code units, and a variation selector (`❤️`, U+FE0F) rides along so
    // the mark doesn't paint the base glyph in its text presentation.
    let width = (text.codePointAt(start) ?? 0) > 0xffff ? 2 : 1
    while (width < 4) {
      const next = text.codePointAt(start + width)
      if (next !== 0xfe0e && next !== 0xfe0f) break
      width += 1
    }
    let bonus = CHAR_SCORE
    if (i === 0) bonus += PREFIX_BONUS
    if (i === 0 || SEPARATOR.test(hay.value[i - 1]!)) bonus += WORD_START_BONUS
    else if (original !== original.toLowerCase() && text[hay.at[i - 1]!] === text[hay.at[i - 1]!]!.toLowerCase()) {
      // camelCase: the folded pair is equal either way, so the original must
      // supply the hump — `installStack` starts a word at `S`.
      bonus += WORD_START_BONUS
    }
    if (i === previous + 1) bonus += CONSECUTIVE_BONUS
    score += bonus

    // A folded character can come from more than one original code unit
    // (`İ` lowercases to `i` + a combining dot); merge rather than overlap.
    const end = start + width
    const tail = ranges[ranges.length - 1]
    if (tail && start <= tail[1]) tail[1] = Math.max(tail[1], end)
    else ranges.push([start, end])

    previous = i
    qi++
  }

  return qi === needle.length ? { score, ranges } : null
}

export interface FuzzySegment {
  text: string
  hit: boolean
}

/** Split `text` into plain and matched runs for the row's highlight. */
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
