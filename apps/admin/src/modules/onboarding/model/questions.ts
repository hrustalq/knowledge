import {
  DRAFT_MAPPINGS, SUPPORTED_LOCALES, draftOptionValues, matchesOnboardingCondition,
  type DraftQuestion, type Locale,
} from '@knowledge/contracts'

export function newQuestion(): DraftQuestion {
  return {
    id: 'q-' + crypto.randomUUID(), type: 'text', prompt: { en: '', ru: '' },
    audience: 'personal', required: false, key: '', options: [], whenAny: [],
  }
}

export function changeMapping(question: DraftQuestion, type: DraftQuestion['type'], key = DRAFT_MAPPINGS[type][0]!) {
  const previous = draftOptionValues(question)
  question.type = type
  question.key = key
  if (type === 'text') question.required = false
  const values = draftOptionValues(question)
  // Changing the capability or experience domain keeps compatible copy and omitted choices.
  if (values.length === previous.length && values.every((value, i) => previous[i] === value)) return
  question.options = values.map(value => ({ value, label: { en: '', ru: '' } }))
}

export function missingLanguages(q: DraftQuestion): Locale[] {
  return SUPPORTED_LOCALES.filter(lang => !q.prompt[lang].trim() || q.options.some(option => !option.label[lang].trim()))
}

export function visibleQuestions(questions: DraftQuestion[], answers: Record<string, string | string[]>) {
  const active = new Map<string, string | string[]>()
  return questions.filter(q => {
    if (q.whenAny.length && !q.whenAny.some(c => matchesOnboardingCondition(c, active.get(c.questionId)))) return false
    const answer = answers[q.id]
    if (answer) active.set(q.id, answer)
    return true
  })
}
