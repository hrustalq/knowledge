import { describe, expect, it } from 'vitest'
import { commandRange, hasMention, userMessageParts, type ChatReference } from './chat-references'

const page: ChatReference = { kind: 'page', id: 'run', label: 'Run book' }
const skill: ChatReference = { kind: 'skill', id: 'style', label: 'Проверка 2' }

describe('assistant references', () => {
  it('finds the query at the caret without consuming the surrounding prose', () => {
    const before = 'Notes\nCheck @Run book with /Пров'
    expect(commandRange(before + ' today', before.length, [page])).toEqual({
      start: before.indexOf('/'), end: before.length, query: '/Пров',
    })
    expect(commandRange('Use @Run book now', 17, [page]).query).toBe('')
    const title = 'See @Billing /Support '
    expect(commandRange(title, title.length, [{ ...page, label: 'Billing /Support' }]).query).toBe('')
    expect(commandRange('Mail me@example.com', 19, []).query).not.toBe('@example.com')
  })

  it('keeps exact, punctuated mentions but drops edited names', () => {
    expect(hasMention('Check @Run book, please', page)).toBe(true)
    expect(hasMention('Use /Проверка 23', skill)).toBe(false)
    expect(hasMention('mail@Run book', page)).toBe(false)
  })

  it('links only selected readable pages, leaves other text plain and keeps merge requests', () => {
    const text = 'See @Private, @Run book and !42 with /Проверка 2.'
    const { parts, attached } = userMessageParts(text, [page, skill])
    expect(parts.map(p => p.text).join('')).toBe(text)
    expect(parts.flatMap(p => p.to ?? [])).toEqual(['/documents/run', '/merge-requests/42'])
    expect(parts.find(p => p.kind === 'skill')?.text).toBe('/Проверка 2')
    expect(attached).toEqual([])
  })

  it('shows toolbar selections separately and keeps identical page names distinct', () => {
    const other = { ...page, id: 'other' }
    const { parts, attached } = userMessageParts('Compare @Run book and @Run book', [page, other, skill])
    expect(parts.flatMap(p => p.to ?? [])).toEqual(['/documents/run', '/documents/other'])
    expect(attached).toEqual([{ text: '/Проверка 2', kind: 'skill' }])
  })
})
