import {
  CAPABILITY_CATALOGUE, evaluateQuestionnaire, isCapabilityId,
  type Locale, type OnboardingQuestion, type QuestionnaireAttemptResponse,
} from '@knowledge/contracts'

export type Attempt = QuestionnaireAttemptResponse
export type Draft = Attempt['draft']
export type Section = OnboardingQuestion[]

export function projection(attempt: Attempt) {
  const result = evaluateQuestionnaire(attempt.form, attempt.draft, attempt)
  if (!result.ok) throw new Error('Invalid questionnaire draft')
  const active = attempt.form.questions.filter(q => result.active.includes(q.id))
  const sections: Section[] = []
  for (const question of active) {
    const previous = sections.at(-1)
    if (question.type === 'choice' && previous?.[0]?.type === 'choice') previous.push(question)
    else sections.push([question])
  }
  return { active, sections, missing: result.missing }
}

// Rank only the tools offered on this branch. Required and previously answered
// tools stay visible even if the goals change.
export function suggestedTools(section: Section, goals: string[], draft: Draft) {
  const rank = (question: OnboardingQuestion) => {
    const id = question.key.slice('interests.'.length)
    if (!isCapabilityId(id)) return Infinity
    const index = goals.findIndex(goal => CAPABILITY_CATALOGUE[id].goals.some(g => g === goal))
    return index < 0 ? Infinity : index
  }
  const relevant = section.filter(q => Number.isFinite(rank(q))).sort((a, b) => rank(a) - rank(b))
  const top = (relevant.length ? relevant : section).slice(0, 3)
  return section.filter(q => q.required || draft[q.id] !== undefined || top.includes(q))
}

export function answerLabel(question: OnboardingQuestion, value: Draft[string] | undefined, locale: Locale) {
  if (!value) return ''
  if (question.type === 'text') return String(value)
  return (Array.isArray(value) ? value : [value])
    .map(v => question.options.find(o => o.value === v)?.label[locale])
    .join(' · ')
}

export function differences(before: Attempt, after: Attempt) {
  const changes: Record<string, Draft[string] | null> = {}
  for (const { id } of before.form.questions) {
    if (JSON.stringify(before.draft[id]) !== JSON.stringify(after.draft[id])) {
      changes[id] = after.draft[id] ?? null
    }
  }
  return changes
}
