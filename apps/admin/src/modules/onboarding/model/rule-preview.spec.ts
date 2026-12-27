import { describe, expect, it } from 'vitest'
import { initialRecommendationRules } from '@knowledge/contracts/onboarding/recommendations'
import { changeMapping, newQuestion, visibleQuestions } from './questions'
import { simulateRules, type Scenario } from './rule-preview'

describe('synthetic preview', () => {
  it('honours a written methodology preference without inferring from unrelated text', () => {
    const rules = initialRecommendationRules()
    rules.presets[0]!.methodology = 'discovery'
    const scenario: Scenario = { methods: ['discovery'], interests: {}, limits: {} }
    const q = newQuestion()
    changeMapping(q, 'text', 'responsibilities')
    const preview = () => simulateRules(rules, scenario, [q], { [q.id]: 'other' })
    expect(preview().methodology).toBe('discovery')
    changeMapping(q, 'text', 'preferredMethodology')
    expect(preview().methodology).toBeNull()
  })

  it('uses only visible mapped answers and keeps simulation choices out of the draft', () => {
    const draft = initialRecommendationRules()
    const original = structuredClone(draft)
    const goals = newQuestion()
    const git = newQuestion()
    changeMapping(goals, 'multiselect')
    changeMapping(git, 'choice', 'interests.git-remote')
    git.whenAny = [{ questionId: goals.id, op: 'includes', value: 'research' }]
    const scenario: Scenario = {
      goal: 'software-development', methods: [], interests: { 'git-remote': 'essential' },
      limits: { 'repository-import': 'workspace-policy' }, group: 'software-engineering',
    }
    const preview = (value: string[]) => {
      const answers = { [goals.id]: value, [git.id]: 'not-relevant' }
      return simulateRules(draft, scenario, visibleQuestions([goals, git], answers), answers)
    }
    expect(preview([]).suggestions[0]).toMatchObject({ capabilityId: 'git-remote', source: 'essential' })
    const result = preview(['research'])
    expect(result.suggestions[0]).toMatchObject({ capabilityId: 'search', source: 'primary' })
    expect(result.excluded).toMatchObject([
      { capabilityId: 'git-remote', reason: 'not-relevant' },
      { capabilityId: 'repository-import', reason: 'workspace-policy' },
    ])
    expect(draft).toEqual(original)
  })
})
