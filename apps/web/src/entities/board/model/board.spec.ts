import { describe, expect, it } from 'vitest'
import { openItems, taskProposal } from './board'

describe('board drafts', () => {
  it('collects open checks in order, skipping completed work and fenced examples', () => {
    expect(openItems('- [ ] First\r\n- [X] Done\r\n~~~md\n- [ ] Example\n~~~\n  1. [ ] Last')).toEqual(['First', 'Last'])
  })
  it('separates a proposed goal and acceptance criteria from proposed children', () => {
    expect(taskProposal('# Ship search\n\nVerify results.\n- [ ] Index\n- [ ] Filter')).toEqual({
      title: 'Ship search', description: 'Verify results.', children: ['Index', 'Filter'],
    })
    expect(taskProposal('I need more details.')).toBeUndefined()
  })
})
