import { Injectable } from '@nestjs/common';
import { parseQuestionnaire, type OnboardingQuestionnaire } from '@knowledge/contracts/onboarding';
import { BUILTIN_QUESTIONNAIRE_V2 } from '@knowledge/contracts/onboarding/builtin';
import { z } from 'zod';

// The admin working copy is never a publication. The local form can only ask about local interests (#2030).
const local = parseQuestionnaire({
  scope: 'person-in-workspace',
  version: BUILTIN_QUESTIONNAIRE_V2.version,
  questions: BUILTIN_QUESTIONNAIRE_V2.questions.filter(q => q.type === 'choice'),
});
if (!local) throw new Error('Invalid workspace questionnaire');
const workspaceForm = local;

// Store the entire release, including the (currently empty) rules and presets.
// Do not resolve the active release again when resuming or validating a draft.
const publication = z.strictObject({
  form: z.unknown().transform(parseQuestionnaire).nonoptional(),
  quick: z.array(z.string()),
  rules: z.tuple([]),
  presets: z.tuple([]),
});

export function readPublication(raw: unknown, scope: OnboardingQuestionnaire['scope']) {
  const { form, quick, rules, presets } = publication.parse(raw);
  if (!form || form.scope !== scope || quick.some(id => !form.questions.some(q => q.id === id))) {
    throw new Error('Invalid questionnaire publication');
  }
  return { form, quick, rules, presets };
}

@Injectable()
export class QuestionnairePublications {
  current(scope: OnboardingQuestionnaire['scope']) {
    const form = scope === 'person' ? BUILTIN_QUESTIONNAIRE_V2 : workspaceForm;
    const quick = form.questions.filter(q => q.key === 'goals' || q.type === 'choice').map(q => q.id);
    return readPublication({ form, quick, rules: [], presets: [] }, scope);
  }
}
