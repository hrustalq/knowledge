import { describe, expect, it } from 'vitest'
import type { AssistantSource } from '@knowledge/contracts'
import { assistantSourceKey } from '@knowledge/contracts'
import { INLINE_SOURCE_LIMIT, sourceOverflow } from './source-overflow'

/** A page, a web page and a chat window: one of each kind the footer renders. */
function page(id: string, title = `Page ${id}`): AssistantSource {
  return { documentId: id, title, cite: `S${id.replace(/\D/g, '')}` }
}
const web = (url: string, title = url): AssistantSource => ({ kind: 'web', url, site: new URL(url).host, title })
const chat = (chunkId: string, title = chunkId): AssistantSource => ({
  kind: 'chat',
  chunkId,
  bindingId: 'binding-1',
  title,
  url: null,
  firstAt: '2026-11-01T10:00:00.000Z',
  lastAt: '2026-11-01T11:00:00.000Z',
})

describe('the inline source rule', () => {
  it('draws nothing and hides nothing when the answer cited nothing', () => {
    const split = sourceOverflow([])
    expect(split).toEqual({ inline: [], overflow: [], hiddenCount: 0 })
  })

  it('draws every source of a short answer inline', () => {
    const one = sourceOverflow([page('1')])
    expect(one.inline).toHaveLength(1)
    expect(one.overflow).toEqual([])
    expect(one.hiddenCount).toBe(0)

    const three = sourceOverflow([page('1'), web('https://a.test/x'), chat('chunk-1')])
    expect(three.inline).toHaveLength(INLINE_SOURCE_LIMIT)
    expect(three.overflow).toEqual([])
    expect(three.hiddenCount).toBe(0)
  })

  it('keeps the first three inline and counts the rest', () => {
    const sources = [page('1'), web('https://a.test/x'), chat('chunk-1'), page('2'), web('https://b.test/y')]
    const split = sourceOverflow(sources)
    expect(split.inline).toEqual(sources.slice(0, 3))
    expect(split.overflow).toEqual(sources.slice(3))
    expect(split.hiddenCount).toBe(2)
  })

  it('preserves the message order rather than re-sorting by kind or title', () => {
    const sources = [web('https://z.test/last'), page('1', 'Aaa'), chat('chunk-1', 'Mmm'), page('2', 'Bbb')]
    const split = sourceOverflow(sources)
    expect(split.inline.map((s) => s.title)).toEqual(['https://z.test/last', 'Aaa', 'Mmm'])
    expect(split.overflow.map((s) => s.title)).toEqual(['Bbb'])
  })

  it('is identity-keyed: every row still has its own assistantSourceKey across the split', () => {
    const sources = [
      page('1'),
      web('https://a.test/x'),
      web('https://a.test/x?q=2'),
      chat('chunk-1'),
      chat('chunk-2'),
      page('2'),
    ]
    const split = sourceOverflow(sources)
    const keys = [...split.inline, ...split.overflow].map(assistantSourceKey)
    // One key per source, in the same order, and no key repeats — which is what
    // lets the footer use it as the row key across both halves (#1460).
    expect(keys).toEqual(sources.map(assistantSourceKey))
    expect(new Set(keys).size).toBe(sources.length)
    expect(keys[2]).toBe('https://a.test/x?q=2')
    expect(keys[3]).toBe('chat:chunk-1')
  })

  it('hides everything at a limit of zero or below', () => {
    const sources = [page('1'), page('2')]
    expect(sourceOverflow(sources, 0)).toEqual({ inline: [], overflow: sources, hiddenCount: 2 })
    expect(sourceOverflow(sources, -1)).toEqual({ inline: [], overflow: sources, hiddenCount: 2 })
  })
})
