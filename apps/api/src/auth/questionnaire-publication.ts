import { BadRequestException, Injectable } from '@nestjs/common';
import { parseQuestionnaire, type OnboardingQuestionnaire } from '@knowledge/contracts/onboarding';
import { BUILTIN_QUESTIONNAIRE_V2 } from '@knowledge/contracts/onboarding/builtin';
import { CAPABILITY_CATALOGUE, isCapabilityId } from '@knowledge/contracts';
import { z } from 'zod';
import { t } from '../i18n/t.js';
import { newAccessContext, runInAccessContext } from './access-context.js';
import type { FeaturesService } from './features.service.js';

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

// Both pinned attempts and the current preview apply live feature switches.
// A person can express interest even if a shared task cannot offer setup.
export async function unavailableQuestions(form: OnboardingQuestionnaire, workspaceId: string, features: FeaturesService) {
  const local = await runInAccessContext({ ...newAccessContext(), fresh: true }, () => features.disabled(workspaceId));
  const disabled = new Set([...features.unavailable(), ...local]);
  const unavailable: string[] = [];
  for (const q of form.questions) {
    if (q.type !== 'choice') continue;
    const id = q.key.slice('interests.'.length);
    if (!isCapabilityId(id)) throw new BadRequestException(t('error.validationFailed'));
    const feature = CAPABILITY_CATALOGUE[id].feature;
    if (feature && disabled.has(feature)) unavailable.push(q.id);
  }
  return unavailable;
}
