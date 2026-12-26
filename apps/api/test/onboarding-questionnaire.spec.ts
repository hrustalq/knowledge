import { describe, expect, it } from 'vitest';
import { ANSWER_AUDIENCES, CAPABILITY_INTERESTS, EXPERIENCE_LEVELS, PROFILE_GOALS } from '@knowledge/contracts';
import {
  BUILTIN_QUESTIONNAIRE_V1 as form, evaluateQuestionnaire, parseQuestionnaire,
} from '@knowledge/contracts/onboarding';
import { listedAnswers } from '../src/auth/personalization-answers.js';
import { personalProfile, workspaceOverrides } from '../src/auth/personalization.dto.js';

const [goals, interest, scale, text] = form.questions;
const draft = {
  intentions: ['research', 'software-development'], 'git-interest': 'essential', 'git-level': 'advanced',
  responsibilities: '  Редактор  ',
};

describe('onboarding question contracts (#2031)', () => {
  it('round trips a localized version and maps all four controls to the API’s private answer keys', () => {
    const parsed = parseQuestionnaire(JSON.parse(JSON.stringify(form)));
    expect(parsed).toEqual(form);
    expect(parsed?.version).toBe(1);
    expect(form.questions.every(q => q.audience === 'personal')).toBe(true);
    for (const [q, values] of [[goals, PROFILE_GOALS], [interest, CAPABILITY_INTERESTS], [scale, EXPERIENCE_LEVELS]] as const) {
      if (q.type === 'text') throw new Error('Expected options');
      expect(q.options.map(option => option.value)).toEqual(values);
      expect(q.prompt.en).not.toBe(q.prompt.ru);
      expect(q.options.every(option => option.label.en !== option.label.ru)).toBe(true);
    }
    const profile = personalProfile.parse({
      goals: draft.intentions, interests: [{ capabilityId: 'git-remote', interest: draft['git-interest'] }],
      experience: [{ domain: 'git', level: draft['git-level'] }], responsibilities: draft.responsibilities,
    });
    const result = evaluateQuestionnaire(parsed!, draft);
    expect(result).toEqual(evaluateQuestionnaire(form, draft));
    expect(result).toEqual({
      ok: true, active: form.questions.map(q => q.id), missing: [],
      answers: expect.arrayContaining(listedAnswers(profile)),
    });
    if (result.ok) expect(result.answers).toHaveLength(4);
  });

  it('ignores hidden answers transitively and only reports active missing requirements', () => {
    const required = parseQuestionnaire({ ...form, questions: [goals, { ...interest, required: true }, scale] })!;
    const stale = { intentions: ['research'], 'git-interest': 'essential', 'git-level': 'invalid' };
    expect(evaluateQuestionnaire(required, stale)).toEqual({
      ok: true, active: ['intentions'], missing: [], answers: [{ key: 'goals', value: ['research'] }],
    });
    expect(evaluateQuestionnaire(required, { intentions: draft.intentions })).toMatchObject({
      active: ['intentions', 'git-interest'], missing: ['git-interest'],
    });
    expect(evaluateQuestionnaire(required, { intentions: [] })).toEqual({
      ok: true, active: ['intentions'], missing: [], answers: [],
    });
    expect(stale['git-interest']).toBe('essential');
  });

  it('requires a multiselect only while the chosen scale level activates it', () => {
    const parsed = parseQuestionnaire({ ...form, questions: [
      { ...scale, when: undefined },
      { ...goals, required: true, when: { questionId: scale.id, op: 'equals', value: 'advanced' } },
    ] })!;
    const evaluate = (level: string, intentions: string[]) =>
      evaluateQuestionnaire(parsed, { 'git-level': level, intentions });
    expect(evaluate('advanced', [])).toMatchObject({ active: [scale.id, goals.id], missing: [goals.id] });
    expect(evaluate('advanced', ['research'])).toMatchObject({
      missing: [], answers: [{ key: scale.key, value: 'advanced' }, { key: goals.key, value: ['research'] }],
    });
    expect(evaluate('new', ['research'])).toEqual({
      ok: true, active: [scale.id], missing: [], answers: [{ key: scale.key, value: 'new' }],
    });
  });

  it('keeps audience separate from scope, consent, identity and authority', () => {
    for (const audience of ANSWER_AUDIENCES) {
      const local = parseQuestionnaire({
        ...form, scope: 'person-in-workspace', questions: [{ ...interest, when: undefined, audience }],
      })!;
      expect(local.questions[0].audience).toBe(audience);
      const saved = workspaceOverrides.parse({ interests: [{ capabilityId: 'git-remote', interest: 'later' }] });
      expect(evaluateQuestionnaire(local, { 'git-interest': 'later' })).toEqual({
        ok: true, active: ['git-interest'], missing: [], answers: listedAnswers(saved),
      });
    }
    expect(parseQuestionnaire({ ...form, scope: 'person-in-workspace' })).toBeNull();
    for (const extra of ['userId', 'role', 'workspaceId', 'audience', 'targetWorkspaceId', 'providerAllowed', 'decided', '__proto__']) {
      expect(evaluateQuestionnaire(form, { ...draft, [extra]: true })).toEqual({ ok: false, reason: 'unknown-question' });
      expect(parseQuestionnaire({ ...form, [extra]: true })).toBeNull();
    }
    expect(evaluateQuestionnaire(form, { responsibilities: 'admin' })).toMatchObject({
      answers: [{ key: 'responsibilities', value: 'admin' }],
    });
  });

  it('matches API text normalization, JSONB limits and both text mappings', () => {
    for (const [key, limit] of [['responsibilities', 500], ['preferredMethodology', 120]] as const) {
      const parsed = parseQuestionnaire({ ...form, questions: [{ ...text, key }] })!;
      for (const value of ['  Данные  ', 'a'.repeat(limit), 'a'.repeat(limit + 1), ' ', '\0', '\ud800', null, {}]) {
        const server = personalProfile.safeParse({ [key]: value });
        const result = evaluateQuestionnaire(parsed, { responsibilities: value });
        expect(result.ok).toBe(server.success);
        if (server.success && result.ok) expect(result.answers).toEqual(listedAnswers(server.data));
      }
    }
  });

  it('rejects wrong shapes, duplicate selections, translated labels and out-of-range values', () => {
    for (const invalid of [
      { intentions: 'research' }, { intentions: ['unknown'] }, { intentions: ['research', 'research'] },
      { 'git-interest': ['essential'] }, { 'git-interest': 'Не нужен' }, { 'git-level': 4 },
      { 'git-level': 'administrator' }, { responsibilities: { value: 'admin', audience: 'platform' } },
    ]) {
      expect(evaluateQuestionnaire(form, { ...draft, ...invalid })).toEqual({ ok: false, reason: 'invalid-answer' });
    }
    for (const input of [null, [], Object.create({ intentions: draft.intentions })]) {
      expect(evaluateQuestionnaire(form, input)).toEqual({ ok: false, reason: 'invalid-input' });
    }
  });

  it('rejects missing sources or options, self references, cycles and executable conditions', () => {
    const branch = interest.when!;
    for (const when of [
      { ...branch, questionId: 'missing' }, { ...branch, value: 'unknown' }, { ...branch, op: 'equals' },
      { ...branch, op: 'eval' }, { ...branch, expression: 'run()' }, 'answers.intentions.includes("research")',
      () => true, { questionId: interest.id, op: 'equals', value: 'essential' },
      { questionId: text.id, op: 'equals', value: 'admin' },
    ]) {
      expect(parseQuestionnaire({ ...form, questions: [goals, text, { ...interest, when }] })).toBeNull();
    }
    const cycle = { ...interest, when: { questionId: scale.id, op: 'equals', value: 'advanced' } };
    expect(parseQuestionnaire({ ...form, questions: [cycle, scale] })).toBeNull();
  });

  it('refuses incomplete translations, ambiguous mappings, unsafe fields and malformed versions', () => {
    if (goals.type !== 'multiselect' || scale.type !== 'scale') throw new Error('Expected options');
    const option = goals.options[0];
    for (const version of [0, -1, 1.5, '1', null, Number.MAX_SAFE_INTEGER + 1]) {
      expect(parseQuestionnaire({ ...form, version })).toBeNull();
    }
    for (const questions of [
      [], [goals, { ...text, id: goals.id }], [text, { ...text, id: 'repeat' }],
      [{ ...goals, prompt: { en: 'Only English' } }], [{ ...goals, options: [{ ...option, label: { en: 'a', ru: ' ' } }] }],
      [{ ...goals, options: [option, option] }], [{ ...goals, options: [{ ...option, script: 'run()' }] }],
      [{ ...goals, options: [{ ...option, value: 'admin' }] }], [{ ...goals, audience: 'provider' }],
      [{ ...text, key: 'role' }], [{ ...text, type: 'script' }], [{ ...text, required: true }],
      [{ ...text, providerAllowed: true }], [{ ...text, id: '__proto__' }], [{ ...text, options: [] }],
      [goals, { ...interest, key: 'interests.missing' }], [goals, interest, { ...scale, key: 'experience.admin' }],
      [goals, interest, { ...scale, options: [...scale.options].reverse() }],
    ]) {
      expect(parseQuestionnaire({ ...form, questions })).toBeNull();
    }
  });
});

describe('attempt paths (#2032)', () => {
  it('uses the pinned Quick selection and current exclusions before evaluating branches and requirements', () => {
    const parsed = parseQuestionnaire({ ...form, questions: [goals, { ...interest, required: true }, scale, text] })!;
    const quick = { depth: 'quick' as const, quick: [goals.id, scale.id], unavailable: [] };
    const onlyGoals = { ok: true, active: [goals.id], missing: [], answers: [{ key: 'goals', value: draft.intentions }] };
    expect(evaluateQuestionnaire(parsed, draft, quick)).toEqual(onlyGoals);
    expect(evaluateQuestionnaire(parsed, { intentions: draft.intentions }, quick)).toEqual(onlyGoals);
    expect(evaluateQuestionnaire(parsed, draft, {
      depth: 'guided', quick: [], unavailable: [interest.id, text.id],
    })).toEqual(onlyGoals);
    expect(evaluateQuestionnaire(parsed, draft, { ...quick, depth: 'explore' }))
      .toEqual({ ok: true, active: [], missing: [], answers: [] });
    expect(evaluateQuestionnaire(parsed, draft, { ...quick, depth: 'guided' }))
      .toMatchObject({ active: parsed.questions.map(q => q.id), missing: [] });
  });
});
