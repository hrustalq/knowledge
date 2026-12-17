import type { MergeRequestConflictPage } from '@knowledge/contracts'

export type Choice = 'target' | 'source' | 'both' | 'custom'

export interface Conflict {
  before: string
  marked: string
  target: string
  source: string
  choice?: Choice
  custom?: string
}

export interface PageDraft {
  page: MergeRequestConflictPage
  conflicts: Conflict[]
  tail: string
  manual?: string
}

/**
 * threeWay writes target first and terminates both sides before their markers.
 * Consume the advertised line counts: a literal ======= is valid Markdown on
 * either side. If the payload doesn't match, offer the intact page for editing.
 */
export function createDraft(page: MergeRequestConflictPage, target: string, source: string): PageDraft {
  const lines = page.text.split(/(?<=\n)/)
  const conflicts: Conflict[] = []
  const fallback = { page, conflicts: [], tail: page.text }
  let cursor = 0
  for (const hunk of page.hunks) {
    const start = lines.indexOf(`<<<<<<< ${target}\n`, cursor)
    const middle = start + 1 + hunk.target.count
    const end = middle + 1 + hunk.source.count
    if (start < 0 || lines[middle] !== '=======\n' || lines[end] !== `>>>>>>> ${source}\n`) {
      return fallback
    }
    const before = lines.slice(cursor, start).join('')
    if (hasMarkers(before)) return fallback
    conflicts.push({
      before,
      marked: lines.slice(start, end + 1).join(''),
      target: lines.slice(start + 1, middle).join(''),
      source: lines.slice(middle + 1, end).join(''),
    })
    cursor = end + 1
  }
  const tail = lines.slice(cursor).join('')
  if (hasMarkers(tail)) return fallback
  return { page, conflicts, tail }
}

export function result(conflict: Conflict): string {
  switch (conflict.choice) {
    case 'target': return conflict.target
    case 'source': return conflict.source
    case 'both': return conflict.target + conflict.source
    case 'custom': return conflict.custom ?? ''
    default: return conflict.marked
  }
}

export function assembled(draft: PageDraft): string {
  return draft.conflicts.map((c, i) => {
    const text = result(c)
    // Keep the following line separate when a custom edit omits its terminator.
    const followed = i + 1 < draft.conflicts.length || draft.tail !== ''
    const newline = followed && text && !text.endsWith('\n') ? '\n' : ''
    return c.before + text + newline
  }).join('') + draft.tail
}

export function content(draft: PageDraft): string {
  return draft.manual ?? assembled(draft)
}

export function hasMarkers(text: string): boolean {
  return /^(?:<{7}|>{7})(?:[ \t]|$)/m.test(text)
}

export function unresolved(c: Conflict): boolean {
  return !c.choice || hasMarkers(result(c))
}

export function remaining(draft: PageDraft): number {
  if (draft.manual !== undefined || !draft.conflicts.length) {
    const text = content(draft)
    const openings = text.match(/^<{7}(?:[ \t]|$)/gm)?.length ?? 0
    const closings = text.match(/^>{7}(?:[ \t]|$)/gm)?.length ?? 0
    const minimum = draft.manual === undefined ? 1 : 0
    return Math.max(openings, closings, minimum)
  }
  return draft.conflicts.filter(unresolved).length
}

/** Highlight the changed span of a prose line without splitting words or surrogate pairs. */
export function changedSpan(text: string, other: string) {
  const words = text.split(/(\s+)/)
  const peer = other.split(/(\s+)/)
  const length = Math.min(words.length, peer.length)
  let start = 0
  let end = 0
  while (start < length && words[start] === peer[start]) start++
  while (end < length - start && words.at(-1 - end) === peer.at(-1 - end)) end++
  return {
    before: words.slice(0, start).join(''),
    change: words.slice(start, words.length - end).join(''),
    after: words.slice(words.length - end).join(''),
  }
}
