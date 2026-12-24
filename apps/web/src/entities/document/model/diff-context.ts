import type { DiffHunk, DiffLine } from '@knowledge/contracts'

export const CONTEXT_STEP = 20
export type Direction = 'up' | 'down' | 'both'

/** Gap i sits before hunk i. The last gap sits after the final hunk. */
export function contextGap(hunks: DiffHunk[], i: number) {
  const prev = hunks[i - 1]
  const next = hunks[i]
  const start = prev ? prev.newStart + prev.newLines : 1
  const count = next ? next.newStart - start : prev?.trailingContext ?? 0
  const directions: Direction[] = []
  if (count <= 0) return null
  if (prev && next && count <= CONTEXT_STEP) directions.push('both')
  else {
    if (prev) directions.push('down')
    if (next) directions.push('up')
  }
  return { start, count, directions, index: i }
}

export type Gap = NonNullable<ReturnType<typeof contextGap>>

export function contextRange(gap: Gap, direction: Direction) {
  const count = Math.min(gap.count, CONTEXT_STEP)
  const start = direction === 'up' ? gap.start + gap.count - count : gap.start
  return { start, end: start + count - 1 }
}

/** Both sides advance equally through unchanged lines, even when their line numbers differ. */
export function addContext(hunks: DiffHunk[], gap: Gap, direction: Direction, text: string[]): DiffHunk[] {
  const result = hunks.slice()
  const i = gap.index
  const prev = hunks[i - 1]
  const next = hunks[i]
  const n = text.length
  const { start } = contextRange(gap, direction)
  const old = prev ? prev.oldStart + prev.oldLines + start - gap.start : start
  const lines = text.map<DiffLine>((text, j) => ({ kind: 'context', text, old: old + j, new: start + j }))

  if (prev && next && n === gap.count) {
    result.splice(i - 1, 2, {
      ...prev, oldLines: prev.oldLines + n + next.oldLines, newLines: prev.newLines + n + next.newLines,
      lines: [...prev.lines, ...lines, ...next.lines], trailingContext: next.trailingContext,
    })
  } else if (direction === 'up' && next) {
    result[i] = {
      ...next, oldStart: old, newStart: start, oldLines: next.oldLines + n, newLines: next.newLines + n,
      lines: [...lines, ...next.lines],
    }
  } else if (prev) {
    result[i - 1] = {
      ...prev, oldLines: prev.oldLines + n, newLines: prev.newLines + n,
      lines: [...prev.lines, ...lines], trailingContext: next ? undefined : gap.count - n,
    }
  }
  return result
}
