import { describe, expect, it } from 'vitest'
import { EXPERIENCE_LEVELS } from '@knowledge/contracts'
import { changeMapping, missingLanguages, newQuestion, visibleQuestions } from './questions'

describe('questionnaire working copy', () => {
  it('defaults to personal and flags missing copy in prompts and choices independently', () => {
    const q = newQuestion()
    expect(q.audience).toBe('personal')
    q.prompt.en = 'Level?'
    expect(missingLanguages(q)).toEqual(['ru'])
    changeMapping(q, 'scale', 'experience.git')
    expect(q.options.map(o => o.value)).toEqual(EXPERIENCE_LEVELS)
    expect(missingLanguages(q)).toEqual(['en', 'ru'])
    for (const option of q.options) option.label.en = option.value
    changeMapping(q, 'scale', 'experience.ai')
    expect(missingLanguages(q)).toEqual(['ru'])
    changeMapping(q, 'choice', 'interests.git-remote')
    q.options.pop()
    changeMapping(q, 'choice', 'interests.page-writing')
    expect(q.options).toHaveLength(3)
    q.required = true
    changeMapping(q, 'text')
    expect(q).toMatchObject({ required: false, options: [] })
  })

  it('ignores hidden preview answers and supports both forms of branching', () => {
    const goals = newQuestion()
    const tool = newQuestion()
    const level = newQuestion()
    changeMapping(goals, 'multiselect')
    changeMapping(tool, 'choice')
    tool.whenAny = [{ questionId: goals.id, op: 'includes', value: 'research' }]
    level.whenAny = [{ questionId: tool.id, op: 'equals', value: 'essential' }]
    const questions = [goals, tool, level]
    const answers = { [goals.id]: ['research'], [tool.id]: 'essential' }
    expect(visibleQuestions(questions, answers)).toEqual(questions)
    expect(visibleQuestions(questions, { ...answers, [goals.id]: ['other'] })).toEqual([goals])
  })
})
