import { expect, it } from 'vitest'
import { mergeRequestPreview } from './merge-request-preview'

it('distinguishes loading, empty, open and finished merge requests in the rail', () => {
  const t = (key: string, { n }: { n: number }) => [key, n].join(' ')
  expect(mergeRequestPreview(undefined, t)).toBeNull()
  expect(mergeRequestPreview([], t)).toBe('count.noMergeRequests 0')
  expect(mergeRequestPreview([{ status: 'open' }, { status: 'merged' }], t)).toBe('count.openMergeRequests 1')
  expect(mergeRequestPreview([{ status: 'closed' }, { status: 'merged' }], t)).toBe('count.closedMergeRequests 2')
})
