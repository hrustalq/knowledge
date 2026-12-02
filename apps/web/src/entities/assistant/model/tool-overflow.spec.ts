import { describe, expect, it } from 'vitest'
import type { AssistantToolCall } from '@knowledge/contracts'
import { INLINE_TOOL_LIMIT, toolOverflow } from './tool-overflow'

/** One finished call; the arguments are the JSON the chip exposes through `title`. */
function call(tool: string, ok = true, args = `{"tool":"${tool}"}`): AssistantToolCall {
  return { tool, arguments: args, ok }
}

describe('the inline tool-call rule', () => {
  it('draws nothing and hides nothing when the turn called no tools', () => {
    expect(toolOverflow([])).toEqual({ inline: [], overflow: [], hiddenCount: 0, hiddenFailed: false })
  })

  it('draws one call inline with no control', () => {
    const one = toolOverflow([call('search_knowledge')])
    expect(one.inline).toHaveLength(1)
    expect(one.overflow).toEqual([])
    expect(one.hiddenCount).toBe(0)
    expect(one.hiddenFailed).toBe(false)
  })

  it('draws two calls inline and still shows no control', () => {
    const two = toolOverflow([call('search_knowledge'), call('read_document')])
    expect(two.inline).toHaveLength(INLINE_TOOL_LIMIT)
    expect(two.overflow).toEqual([])
    expect(two.hiddenCount).toBe(0)
    expect(two.hiddenFailed).toBe(false)
  })

  it('keeps the first two inline and counts the rest', () => {
    const calls = [
      call('search_knowledge'),
      call('read_document'),
      call('list_document_tree'),
      call('web_search'),
      call('create_document'),
    ]
    const split = toolOverflow(calls)
    expect(split.inline).toEqual(calls.slice(0, 2))
    expect(split.overflow).toEqual(calls.slice(2))
    expect(split.hiddenCount).toBe(3)
    expect(split.hiddenCount).toBe(split.overflow.length)
  })

  it('keeps execution order across the split instead of grouping by tool or outcome', () => {
    const calls = [call('web_search'), call('search_knowledge'), call('read_document'), call('code_read')]
    const split = toolOverflow(calls)
    expect(split.inline.map((c) => c.tool)).toEqual(['web_search', 'search_knowledge'])
    expect(split.overflow.map((c) => c.tool)).toEqual(['read_document', 'code_read'])
  })

  it('carries a failed call that the control hides', () => {
    const split = toolOverflow([
      call('search_knowledge'),
      call('read_document'),
      call('mark_outdated', false),
    ])
    expect(split.hiddenFailed).toBe(true)
    expect(split.overflow).toEqual([call('mark_outdated', false)])
  })

  it('leaves the failure state to the inline chip when the failure is one of the first two', () => {
    const split = toolOverflow([call('search_knowledge'), call('mark_outdated', false), call('read_document')])
    expect(split.inline[1]).toEqual(call('mark_outdated', false))
    // The failed call is visible inline, so the control hidden behind it does
    // not claim a hidden failure.
    expect(split.hiddenFailed).toBe(false)
  })

  it('preserves long arguments untouched for the panel to expose', () => {
    const long = JSON.stringify({ query: 'a'.repeat(500), filters: { project: 'b'.repeat(200) } })
    const split = toolOverflow([call('search_knowledge'), call('read_document'), call('web_fetch', true, long)])
    expect(split.overflow[0]!.arguments).toBe(long)
    expect(split.overflow[0]!.arguments).toHaveLength(long.length)
  })

  it('hides everything at a limit of zero or below', () => {
    const calls = [call('search_knowledge'), call('read_document')]
    expect(toolOverflow(calls, 0)).toEqual({
      inline: [],
      overflow: calls,
      hiddenCount: 2,
      hiddenFailed: false,
    })
    expect(toolOverflow(calls, -1)).toEqual({
      inline: [],
      overflow: calls,
      hiddenCount: 2,
      hiddenFailed: false,
    })
  })
})
