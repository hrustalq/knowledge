import { describe, expect, it } from 'vitest';
import { WORKSPACE_ONBOARDING_LIMITS as limits } from '@knowledge/contracts';
import { editWorkspaceOnboarding } from '../src/auth/workspace-onboarding.service.js';

const label = { en: 'Read the handbook', ru: '' };
const resource = { label, url: 'https://example.test/handbook' };
const task = { label, capabilityId: 'search' };
const content = { welcome: label, questions: [{ label }], resources: [resource], tasks: [task] };
const accepts = (changes: object) => editWorkspaceOnboarding.safeParse({ revision: null, content: { ...content, ...changes } }).success;

describe('workspace onboarding additions (#2054)', () => {
  it('permits an unfinished translation but bounds both locales and every list', () => {
    expect(accepts({})).toBe(true);
    for (const key of ['resources', 'tasks', 'questions'] as const) {
      expect(accepts({ [key]: Array(limits[key] + 1).fill(content[key][0]) })).toBe(false);
    }
    for (const ru of ['\0', '\ud800', 'a'.repeat(limits.welcome + 1)]) {
      expect(accepts({ welcome: { ...label, ru } })).toBe(false);
    }
    for (const en of ['  ', 'a'.repeat(limits.label + 1)]) {
      expect(accepts({ questions: [{ label: { en, ru: '' } }] })).toBe(false);
    }
    expect(accepts({ tasks: [{ ...task, capabilityId: 'superuser' }] })).toBe(false);
  });

  it('only accepts absolute HTTPS references without credentials', () => {
    for (const url of ['javascript:alert(1)', 'data:text/html,test', '/admin', '//host', 'http://example.test',
      'https://me:password@example.test', 'https://example.test/\n', 'https://', 'https://example.test/' + 'x'.repeat(limits.url)]) {
      expect(accepts({ resources: [{ ...resource, url }] }), url).toBe(false);
    }
  });

  it('keeps all fields closed to policy, consent, answer and mapping injection', () => {
    for (const key of ['workspaceId', 'questionsById', 'inherited', 'rules', 'answers', 'providerAllowed', 'disabledFeatures']) {
      expect(accepts({ [key]: {} })).toBe(false);
    }
    for (const extra of [{ audience: 'workspace' }, { key: 'goals' }, { required: true }, { id: 'git-interest' },
      { whenAny: [] }, { script: 'run()' }, { answer: 'private' }]) {
      expect(accepts({ questions: [{ label, ...extra }] })).toBe(false);
    }
  });
});
