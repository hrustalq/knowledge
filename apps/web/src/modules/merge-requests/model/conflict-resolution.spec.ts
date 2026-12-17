import { describe, expect, it } from 'vitest'
import type { MergeRequestConflictPage } from '@knowledge/contracts'
import { assembled, changedSpan, content, createDraft, remaining } from './conflict-resolution'

const range = (count: number) => ({ start: 2, count })
const page: MergeRequestConflictPage = {
  documentId: 'guide', title: 'Guide', targetHeadRevisionId: 'a', sourceHeadRevisionId: 'b',
  hunks: [
    { base: range(1), target: range(2), source: range(1) },
    { base: range(1), target: range(0), source: range(1) },
  ],
  text: 'Intro\r\n<<<<<<< main\nHeading\r\n=======\n=======\nTitle\n>>>>>>> topic\n' +
    'Unchanged\n<<<<<<< main\n=======\nMore\n>>>>>>> topic\nEnd',
}

describe('conflict resolutions', () => {
  it('uses hunk lengths even when a heading looks like the separator', () => {
    const draft = createDraft(page, 'main', 'topic')
    expect(remaining(draft)).toBe(2)
    expect(assembled(draft)).toBe(page.text)
    draft.conflicts[0]!.choice = 'target'
    draft.conflicts[1]!.choice = 'target'
    expect(remaining(draft)).toBe(0)
    expect(content(draft)).toBe('Intro\r\nHeading\r\n=======\nUnchanged\nEnd')
    draft.conflicts[0]!.choice = 'both'
    draft.conflicts[1]!.choice = 'source'
    expect(content(draft)).toBe('Intro\r\nHeading\r\n=======\nTitle\nUnchanged\nMore\nEnd')
  })

  it('keeps custom edits separate from following lines and supports explicit deletion', () => {
    const draft = createDraft(page, 'main', 'topic')
    Object.assign(draft.conflicts[0]!, { choice: 'custom', custom: 'A new title' })
    Object.assign(draft.conflicts[1]!, { choice: 'custom', custom: '' })
    expect(content(draft)).toBe('Intro\r\nA new title\nUnchanged\nEnd')
    draft.conflicts[0]!.custom = '>>>>>>> topic'
    expect(remaining(draft)).toBe(1)
    draft.manual = '<<<<<<< main\nText'
    expect(remaining(draft)).toBe(1)
    draft.manual = 'Text\n>>>>>>> topic\n'
    expect(remaining(draft)).toBe(1)
    draft.manual = ''
    expect(content(draft)).toBe('')
    expect(remaining(draft)).toBe(0)
  })

  it('falls back to the original page when the advertised ranges disagree', () => {
    const draft = createDraft({ ...page, hunks: page.hunks.slice(1) }, 'main', 'topic')
    expect(draft.conflicts).toEqual([])
    expect(content(draft)).toBe(page.text)
    expect(remaining(draft)).toBe(2)
  })

  it('highlights changed words and keeps whitespace intact', () => {
    expect(changedSpan('Keep two approvals.\n', 'Keep one approval.\n'))
      .toEqual({ before: 'Keep ', change: 'two approvals.', after: '\n' })
    expect(changedSpan('Ветка\n', '')).toEqual({ before: '', change: 'Ветка\n', after: '' })
  })
})
