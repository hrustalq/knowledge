import { describe, expect, it } from 'vitest'
import type { CompareResponse, DiffHunk, DiffLine, MergeRequestThread } from '@knowledge/contracts'
import { addContext, contextGap, contextRange } from './diff-context'
import { diffRows } from './diff-rows'
import { diffSyntax, languages } from './diff-syntax'
import { matchAnchoredThreads } from './thread-anchors'

const deleted = (text: string): DiffLine => ({ kind: 'deleted', old: 1, text })
const added = (text: string): DiffLine => ({ kind: 'added', new: 1, text })

describe('diff rows', () => {
  it('preserves punctuation and whitespace between multiple edits in both views', () => {
    const lines = [deleted('  Порт: 80 → host.old 🧪'), added('  Порт: 443 → host.new 🧪')]
    for (const split of [true, false]) {
      const cells = diffRows(lines, split).flatMap(row => row.cells)
      expect(cells.map(c => c?.parts?.map(p => p.text).join(''))).toEqual(lines.map(l => l.text))
      expect(cells.map(c => c?.parts?.filter(p => p.changed).map(p => p.text))).toEqual([['80', 'old'], ['443', 'new']])
    }
  })

  it('pairs replacements and pads additions and deletions without moving context', () => {
    const context: DiffLine = { kind: 'context', old: 2, new: 3, text: '' }
    const lines = [deleted('a'), added('b'), { ...added('c'), new: 2 }, context, { ...deleted('d'), old: 3 }]
    const rows = diffRows(lines, true)
    expect(rows.map(r => r.cells.map(c => c?.line.text))).toEqual([
      ['a', 'b'], [undefined, 'c'], ['', ''], ['d', undefined],
    ])
    expect(rows.map(r => r.newLine)).toEqual([1, 2, 3, undefined])
    expect(diffRows(lines, false).map(r => r.cells[0]?.line)).toEqual(lines)
  })

  it('colors fenced code and keeps the inline edit inside a syntax token', () => {
    const lines: DiffLine[] = [
      { kind: 'context', text: '~~~python', old: 1, new: 1 },
      deleted('print("old value")'), added('print("new value")'), added('~~~'),
    ]
    const colors = diffSyntax(lines, 'Example.md', '')
    const row = diffRows(lines, true, colors)[1]!
    expect(row.cells[1]?.parts?.find(p => p.changed)).toMatchObject({ text: 'new', classes: 'hljs-string' })
    expect(row.cells[0]?.parts?.find(p => p.changed)).toMatchObject({ text: 'old', classes: 'hljs-string' })
    expect(languages).toEqual(expect.arrayContaining(['typescript', 'javascript', 'python', 'bash', 'rust', 'java', 'go', 'sql']))
  })

  it('supports file extensions and language overrides, with a plain fallback for large files', () => {
    const line = added('const text = "<script>"')
    expect(diffSyntax([line], 'demo.ts', '').get(line)?.[0]?.classes).toBe('hljs-keyword')
    expect(diffSyntax([line], 'demo.md', 'javascript').get(line)?.map(t => t.text).join('')).toBe(line.text)
    expect(diffSyntax([line], 'demo.ts', 'plaintext').size).toBe(0)
    expect(diffSyntax([added('x'.repeat(100_001))], 'demo.ts', '').size).toBe(0)
  })
})

describe('context expansion', () => {
  const hunks: DiffHunk[] = [
    { oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [added('first')] },
    { oldStart: 50, oldLines: 1, newStart: 51, newLines: 1, trailingContext: 3,
      lines: [{ kind: 'context', text: 'last', old: 50, new: 51 }] },
  ]
  it('expands from either edge, merges the last gap and retains trailing context', () => {
    const gap = contextGap(hunks, 1)!
    expect(contextGap(hunks, 0)).toBeNull()
    expect(gap.directions).toEqual(['down', 'up'])
    expect(contextRange(gap, 'up')).toEqual({ start: 31, end: 50 })
    const up = addContext(hunks, gap, 'up', Array(20).fill('above'))
    expect(up[1]?.lines[0]).toMatchObject({ old: 30, new: 31 })
    const down = addContext(up, contextGap(up, 1)!, 'down', Array(20).fill('below'))
    const middle = contextGap(down, 1)!
    expect(middle).toMatchObject({ start: 22, count: 9, directions: ['both'] })
    const joined = addContext(down, middle, 'both', Array(9).fill('mid'))
    expect(joined).toHaveLength(1)
    expect(joined[0]?.lines.map(l => l.new)).toEqual(Array.from({ length: 51 }, (_, i) => i + 1))
    expect(contextGap(joined, 1)).toMatchObject({ start: 52, count: 3, directions: ['down'] })
    expect(hunks[1]?.lines).toHaveLength(1)
  })

  it('keeps a pinned comment in folded context off a duplicate visible line', () => {
    const compare = { to: { revisionId: 'r' }, hunks } as CompareResponse
    const thread = { threadId: 'test', anchor: { type: 'line', revisionId: 'r', line: 52, excerpt: 'last' } } as MergeRequestThread
    const matched = matchAnchoredThreads(compare, [thread])
    expect(matched.inline.get(52)).toEqual([thread])
    expect(matched.outdatedIds.size).toBe(0)
  })
})
