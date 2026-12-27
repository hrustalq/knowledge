import { describe, expect, it } from 'vitest';
import {
  CAPABILITY_IDS, CAPABILITY_INTERESTS, EXPERIENCE_DOMAINS, EXPERIENCE_LEVELS,
  PROFILE_GOALS, evaluateQuestionnaire, parseQuestionnaire, type OnboardingQuestion,
} from '@knowledge/contracts';
import { BUILTIN_QUESTIONNAIRE_V2 as form } from '@knowledge/contracts/onboarding/builtin';
import { QuestionnairePublications } from '../src/auth/questionnaire-publication.js';
import { recommendationsV1 } from '@knowledge/contracts/onboarding/recommendations';

const publications = new QuestionnairePublications();
const { quick } = publications.current('person');
const evaluate = (draft: object, depth: 'quick' | 'guided' | 'explore' = 'guided') => {
  const result = evaluateQuestionnaire(form, draft, { quick, depth, unavailable: [] });
  if (!result.ok) throw new Error(result.reason);
  return result;
};

describe('built-in questionnaire release (#2034)', () => {
  it('publishes all tools at both depths, private in both scopes, with seven five-level scales in Guided', () => {
    expect(publications.current('person').form).toEqual(form);
    expect(parseQuestionnaire(JSON.parse(JSON.stringify(form)))).toEqual(form);
    expect(form.version).toBe(2);
    const tools = form.questions.filter(q => q.type === 'choice');
    const scales = form.questions.filter(q => q.type === 'scale');
    expect(tools.map(q => q.key)).toEqual(CAPABILITY_IDS.map(id => 'interests.' + id));
    expect(scales.map(q => q.key)).toEqual(EXPERIENCE_DOMAINS.map(id => 'experience.' + id));
    expect(quick).toEqual(['intentions', ...tools.map(q => q.id)]);
    expect(publications.current('person-in-workspace').form.questions).toEqual(tools);
    expect(evaluate({ intentions: PROFILE_GOALS }).active).toEqual(form.questions.map(q => q.id));
    expect(evaluate({}, 'explore')).toEqual({ ok: true, answers: [], active: [], missing: [] });
    for (const question of form.questions) {
      expect(question.audience).toBe('personal');
      expect(question.prompt.en).not.toBe(question.prompt.ru);
      if (question.type === 'text') continue;
      const values = question.options.map(o => o.value);
      if (question.type === 'choice') expect(values).toEqual(CAPABILITY_INTERESTS);
      if (question.type === 'scale') expect(values).toEqual(EXPERIENCE_LEVELS);
      if (question.key === 'goals') expect(values).toEqual(PROFILE_GOALS);
      for (const option of question.options) expect(option.label.en).not.toBe(option.label.ru);
    }
  });

  it('keeps hidden edits inert and restores the same draft for the software team', () => {
    const writer = {
      intentions: ['publication', 'personal-knowledge'], collaborators: 'solo', 'publishing-level': 'comfortable',
      'git-level': 'advanced', 'collaboration-level': 'expert', collaboration: 'publish',
      theme: 'dark', density: 'compact', guidance: 'hints', ecosystem: ['files'], style: 'import',
    };
    const personal = evaluate(writer);
    expect(personal.active.filter(id => id.endsWith('-level'))).toEqual(['writing-level', 'publishing-level']);
    expect(personal.active).not.toContain('collaboration');
    expect(personal.answers).toEqual([
      { key: 'goals', value: writer.intentions }, { key: 'experience.publishing', value: 'comfortable' },
      { key: 'preferredMethodology', value: 'import' },
    ]);
    expect(evaluate({ ...writer, collaborators: 'team' }).active).toContain('collaboration');
    expect(evaluate({ ...writer, 'git-level': 'invalid', collaboration: 'invalid' })).toEqual(personal);
    const team = { ...writer, intentions: ['software-development', 'team-knowledge'], collaborators: 'team' };
    const guided = evaluate(team);
    expect(guided.active.filter(id => id.endsWith('-level'))).toEqual([
      'writing-level', 'development-level', 'git-level', 'apis-level', 'collaboration-level',
    ]);
    expect(guided.active).toContain('collaboration');
    expect(guided.answers).toContainEqual({ key: 'experience.git', value: 'advanced' });
    expect(evaluate(team, 'quick').answers).toEqual([{ key: 'goals', value: team.intentions }]);
    expect(evaluate(team)).toEqual(guided);
  });

  it('keeps ranked goals, methodology and explicit exclusions in the existing recommendation order', () => {
    const { answers } = evaluate({
      intentions: ['software-development', 'publication'], style: 'construction', 'git-level': 'expert',
      'git-interest': 'not-relevant', 'search-interest': 'later', 'file-import-interest': 'essential',
      'api-testing-interest': 'interested', ecosystem: ['repositories'],
    });
    const result = recommendationsV1({
      workspaceId: null, projectId: null,
      capabilities: CAPABILITY_IDS.map(capabilityId => ({
        capabilityId, status: 'enabled', hidden: false, blockedBy: null, reason: null, actions: ['setup'],
      })),
    }, answers);
    expect(result.rejected).toEqual(['git-remote']);
    expect(result.deferred).toEqual(['search']);
    expect(result.conflicts).toContainEqual(expect.objectContaining({ methodology: 'construction', omitted: 'git-remote' }));
    expect(result.suggestions.slice(0, 3).map(s => s.capabilityId)).toEqual(['file-import', 'api-testing', 'project-blueprints']);
    expect(result.suggestions.map(s => s.capabilityId)).not.toContain('git-remote');
    expect(result.suggestions.map(s => s.reason)).toContainEqual({ source: 'secondary-goal', goal: 'publication' });
  });

  it('rejects unsupported values, cross-scope fields and unsafe or ambiguous conditions', () => {
    const field = (id: string): OnboardingQuestion => form.questions.find(q => q.id === id)!;
    const goals = field('intentions');
    const theme = field('theme');
    const source = { questionId: 'intentions', op: 'includes', value: 'publication' };
    for (const question of [
      { ...theme, key: 'role' }, { ...theme, key: 'constructor' }, { ...theme, key: 'density' },
      { ...theme, whenAny: [] }, { ...theme, when: source, whenAny: [source] },
      { ...theme, whenAny: [source, { ...source, questionId: 'theme' }] },
      { ...theme, whenAny: [{ ...source, expression: 'true' }] },
    ]) expect(parseQuestionnaire({ ...form, questions: [goals, question] })).toBeNull();
    for (const question of [theme, field('ecosystem'), field('style')]) {
      expect(parseQuestionnaire({ ...form, scope: 'person-in-workspace', questions: [question] })).toBeNull();
    }
    for (const draft of [{ ecosystem: ['files', 'files'] }, { ecosystem: ['secret'] }, { theme: 'invalid' }, { style: 'admin' }]) {
      expect(evaluateQuestionnaire(form, draft)).toEqual({ ok: false, reason: 'invalid-answer' });
    }
  });
});
