import type { DiffLine } from '@knowledge/contracts'
import type { Token } from '@/shared/utils/highlight-lines'
import { diffSequence } from '@/core/line-diff'

interface Part extends Token { changed: boolean }
interface Cell { line: DiffLine; parts?: Part[] }
interface Row { cells: (Cell | undefined)[]; newLine?: number }

// Preserve punctuation, spaces and non-Latin words. Every token is rendered as text.
function tokens(text: string) {
  return text.match(/[\p{L}\p{M}\p{N}_]+|\s+|./gu) ?? []
}

function parts(script: DiffLine[], skip: 'added' | 'deleted') {
  const result: Part[] = []
  for (const token of script) {
    if (token.kind === skip) continue
    const changed = token.kind !== 'context'
    const last = result.at(-1)
    if (last?.changed === changed) last.text += token.text
    else result.push({ text: token.text, changed })
  }
  return result
}

function highlight(left: Cell, right: Cell) {
  const a = left.line.text
  const b = right.line.text
  // Keep a pathological single-line file from tying up the browser.
  if (a.length + b.length > 32_768) return
  const script = diffSequence(tokens(a), tokens(b), 64_000)
  if (!script.some(token => token.kind === 'context' && token.text.trim())) return
  left.parts = parts(script, 'added')
  right.parts = parts(script, 'deleted')
}

/** Intersect syntax tokens with edit spans. Neither boundary needs to match the other. */
function color(cell: Cell, tokens: Token[]) {
  const spans = cell.parts ?? [{ text: cell.line.text, changed: false }]
  const colored: Part[] = []
  let i = 0
  let offset = 0
  for (const token of tokens) {
    let rest = token.text
    while (rest && i < spans.length) {
      const span = spans[i]!
      const text = rest.slice(0, span.text.length - offset)
      colored.push({ text, classes: token.classes, changed: span.changed })
      rest = rest.slice(text.length)
      offset += text.length
      if (offset === span.text.length) {
        i++
        offset = 0
      }
    }
  }
  if (colored.map(part => part.text).join('') === cell.line.text) cell.parts = colored
}

/** Align replacements within each run, never across a context line. Unified keeps the original order. */
export function diffRows(lines: DiffLine[], split: boolean, syntax?: Map<DiffLine, Token[]>): Row[] {
  const rows: Row[] = []
  const cells: Cell[] = lines.map(line => ({ line }))
  let i = 0
  while (i < cells.length) {
    const cell = cells[i]!
    if (cell.line.kind === 'context') {
      if (split) rows.push({ cells: [cell, cell], newLine: cell.line.new })
      i++
      continue
    }

    const left: Cell[] = []
    const right: Cell[] = []
    while (i < cells.length && cells[i]!.line.kind !== 'context') {
      const change = cells[i++]!
      if (change.line.kind === 'deleted') left.push(change)
      else right.push(change)
    }
    for (let j = 0; j < Math.max(left.length, right.length); j++) {
      const old = left[j]
      const next = right[j]
      if (old && next) highlight(old, next)
      if (split) rows.push({ cells: [old, next], newLine: next?.line.new })
    }
  }
  if (syntax) {
    for (const cell of cells) {
      const tokens = syntax.get(cell.line)
      if (tokens) color(cell, tokens)
    }
  }
  if (!split) return cells.map(cell => ({ cells: [cell], newLine: cell.line.new }))
  return rows
}
