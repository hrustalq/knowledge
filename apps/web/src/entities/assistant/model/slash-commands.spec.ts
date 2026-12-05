import { describe, expect, it } from 'vitest'
import {
  commandCandidates,
  COMPOSER_COMMANDS,
  createArgRanking,
  createCommandRanking,
  slashState,
} from './slash-commands'

/**
 * The `/` menu's two behaviours (#1249 grammar, #1604 ranking). The parser
 * still decides what is a command at all — only an exact catalogue name with
 * its argument — so `/new some text` stays text and a fuzzy name is never
 * sent. The ranked list is presentation: `/modle` puts `/model` first, a word
 * from a command's description finds it, and the argument step ranks a label
 * above its hint.
 */

const all = COMPOSER_COMMANDS
const viewer = all.filter((c) => c !== 'agent')
const rank = createCommandRanking(commandCandidates(all, 'en'))

describe('slashState', () => {
  it('reports the typed term for a command step, exact or misspelt', () => {
    expect(slashState('/mo', all)).toEqual({ step: 'command', query: 'mo' })
    expect(slashState('/modle', all)).toEqual({ step: 'command', query: 'modle' })
    expect(slashState('/', all)).toEqual({ step: 'command', query: '' })
  })

  it('a space after a command that takes a value opens its list', () => {
    expect(slashState('/model ', all)).toEqual({ step: 'arg', command: 'model', query: '' })
    expect(slashState('/page Run book', all)).toEqual({ step: 'arg', command: 'page', query: 'Run book' })
  })

  it('offers an argument list only for a command the caller may run', () => {
    expect(slashState('/agent ', viewer)).toBeNull()
    expect(slashState('/agent-key ', viewer)).toEqual({ step: 'arg', command: 'agent-key', query: '' })
  })

  it('anything that is not a command is sent as typed', () => {
    for (const text of ['/etc/hosts is broken', '/usr bin', '/ask why', '/new some text', '/model\nnext line', 'hello /model', '/Model']) {
      expect(slashState(text, all), text).toBeNull()
    }
  })

  it('every web command is in the shared catalogue', () => {
    expect(all).toEqual(['new', 'ask', 'agent', 'model', 'agent-key', 'skill', 'page', 'capture', 'help'])
  })
})

describe('createCommandRanking', () => {
  it('puts an exact name first, then its prefix sibling', () => {
    expect(rank('agent').slice(0, 2)).toEqual(['agent', 'agent-key'])
    expect(rank('model')[0]).toBe('model')
  })

  it('finds a command through a typo', () => {
    expect(rank('modle')[0]).toBe('model')
    expect(rank('agnt')).toContain('agent')
  })

  it('finds a command through a word from its description', () => {
    // Both `/agent` and `/capture` offer themselves to editors; the command
    // whose description says so first wins.
    expect(rank('editors')[0]).toBe('agent')
    expect(rank('conversation')).toContain('new')
  })

  it('answers every offered command in catalogue order for an empty term', () => {
    expect(rank('')).toEqual([...all])
  })

  it('answers nothing for a term nothing resembles', () => {
    expect(rank('zzz')).toEqual([])
  })

  it('ranks English and Russian descriptions alike', () => {
    const ru = createCommandRanking(commandCandidates(all, 'ru'))
    expect(ru('предложить')).toContain('capture')
  })
})

describe('createArgRanking', () => {
  const rows = [
    { key: 'a', label: 'Gemini 2.5 Pro', hint: 'Google' },
    { key: 'b', label: 'Claude Sonnet', hint: 'Anthropic' },
    { key: 'c', label: 'Default', hint: null },
  ]
  const rankArg = createArgRanking(rows)

  it('finds a row by its label', () => {
    expect(rankArg('claude').map((row) => row.key)).toEqual(['b'])
  })

  it('finds a row by its hint when the label does not match', () => {
    expect(rankArg('google').map((row) => row.key)).toEqual(['a'])
  })

  it('answers every row in list order for an empty term', () => {
    expect(rankArg('   ').map((row) => row.key)).toEqual(['a', 'b', 'c'])
  })

  it('ranks a label match above the same match in a hint', () => {
    // Same text in different fields, so only the 2-vs-1 weight decides.
    const byField = [
      { key: 'label', label: 'Gemini 2.5 Pro', hint: 'x' },
      { key: 'hint', label: 'x', hint: 'Gemini 2.5 Pro' },
    ]
    expect(createArgRanking(byField)('gemini').map((row) => row.key)).toEqual(['label', 'hint'])
  })

  it('keeps a typo inside the threshold', () => {
    expect(rankArg('gemnii').map((row) => row.key)).toContain('a')
  })
})
