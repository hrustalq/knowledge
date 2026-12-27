import { describe, expect, it } from 'vitest';
import {
  BUILTIN_QUESTIONNAIRE_V1, CAPABILITY_CATALOGUE, CAPABILITY_GOALS, CAPABILITY_IDS, evaluateQuestionnaire,
  type CapabilityAvailabilityResponse, type CapabilityId,
} from '@knowledge/contracts';
import { recommendationsV1 } from '@knowledge/contracts/onboarding/recommendations';
import { listedAnswers } from '../src/auth/personalization-answers.js';

function enabled(): CapabilityAvailabilityResponse {
  return {
    workspaceId: 'workspace', projectId: 'project',
    capabilities: CAPABILITY_IDS.map(capabilityId => ({
      capabilityId, status: 'enabled', hidden: false, blockedBy: null, reason: null, actions: ['learn', 'setup'],
    })),
  };
}

describe('private onboarding recommendations V1 (#2035)', () => {
  it('keeps Construction usable without Git even with contradictory usage and stale hidden answers', () => {
    const draft = evaluateQuestionnaire(BUILTIN_QUESTIONNAIRE_V1, {
      intentions: ['software-development'], 'git-interest': 'not-relevant', 'git-level': 'expert',
    });
    if (!draft.ok) throw new Error(draft.reason);
    const answers = [...draft.answers, { key: 'preferredMethodology', value: 'Construction' }];
    const access = enabled();
    const before = structuredClone({ answers, access });
    const expected = recommendationsV1(access, answers);
    expect(expected.version).toBe(BUILTIN_QUESTIONNAIRE_V1.version);
    expect(expected.rejected).toEqual(['git-remote']);
    expect(expected.conflicts).toEqual([{
      kind: 'optional', methodology: 'construction', omitted: 'git-remote', alternative: 'page-writing',
    }]);
    expect(expected.suggestions.map(item => item.capabilityId)).toEqual([
      'project-blueprints', 'merge-review', 'page-writing', 'architecture-diagrams',
    ]);
    expect(recommendationsV1(access, answers, { consented: true, capabilities: ['git-remote'] })).toEqual(expected);
    expect({ answers, access }).toEqual(before);
  });

  it('gives the first matching rule the reason and breaks ties independently of input row order', () => {
    const answers = listedAnswers({
      goals: ['meetings', 'publication'], preferredMethodology: 'discovery',
      interests: [
        { capabilityId: 'search', interest: 'interested' }, { capabilityId: 'export', interest: 'essential' },
        { capabilityId: 'web-sources', interest: 'later' }, { capabilityId: 'workspace-recordings', interest: 'not-relevant' },
      ],
      experience: [{ domain: 'apis', level: 'advanced' }, { domain: 'ai', level: 'new' }],
    });
    const capabilities: CapabilityId[] = ['git-remote', 'search', 'web-sources', 'ai-chat', 'page-writing', 'git-remote'];
    const access = enabled();
    const result = recommendationsV1(access, answers, { consented: true, capabilities });
    expect(result.suggestions.map(({ capabilityId, reason }) => [capabilityId, reason.source])).toEqual([
      ['export', 'preference'], ['search', 'preference'], ['personal-notes', 'primary-goal'],
      ['decision-capture', 'primary-goal'], ['share-links', 'secondary-goal'], ['published-sites', 'secondary-goal'],
      ['ai-chat', 'experience'], ['api-testing', 'experience'], ['page-writing', 'usage'], ['git-remote', 'usage'],
    ]);
    expect(result.suggestions[0]).toEqual({ capabilityId: 'export', action: 'setup', reason: { source: 'preference', interest: 'essential' } });
    expect(result.deferred).toEqual(['web-sources']);
    expect(result.rejected).toEqual(['workspace-recordings']);
    access.capabilities.reverse();
    expect(recommendationsV1(access, answers.reverse(), { consented: true, capabilities: capabilities.reverse() })).toEqual(result);
    expect(recommendationsV1(access, answers, { consented: false, capabilities })).toEqual(recommendationsV1(access, answers));
    expect(recommendationsV1(access, answers).suggestions).toEqual(result.suggestions.slice(0, -2));
  });

  it('keeps methodology ahead of secondary interests without promoting an unspecified primary goal', () => {
    const result = recommendationsV1(enabled(), listedAnswers({
      goals: ['other', 'research', 'exploration'], preferredMethodology: 'discovery',
    }));
    expect(result.suggestions.map(item => item.reason)).toEqual([
      { source: 'methodology', methodology: 'discovery' },
      { source: 'methodology', methodology: 'discovery' },
      { source: 'methodology', methodology: 'discovery' },
      { source: 'secondary-goal', goal: 'exploration' },
    ]);
  });

  it('keeps unknowns unanswered and ignores free text and inactive branches', () => {
    const access = enabled();
    const empty = recommendationsV1(access, []);
    expect(empty).toMatchObject({ suggestions: [], conflicts: [], blocked: [], deferred: [], rejected: [] });
    expect(recommendationsV1(access, listedAnswers({
      goals: ['other'], preferredMethodology: 'custom', responsibilities: 'admin, Git expert',
    }))).toEqual(empty);
    const draft = evaluateQuestionnaire(BUILTIN_QUESTIONNAIRE_V1, { 'git-interest': 'essential' });
    if (!draft.ok) throw new Error(draft.reason);
    expect(recommendationsV1(access, draft.answers)).toEqual(empty);
    for (const goal of CAPABILITY_GOALS) {
      const inferred = recommendationsV1(access, listedAnswers({ goals: [goal] }));
      expect(inferred.suggestions.length).toBeGreaterThan(0);
      for (const { capabilityId, reason } of inferred.suggestions) {
        expect(CAPABILITY_CATALOGUE[capabilityId].goals).toContain(goal);
        expect(reason).toEqual({ source: 'primary-goal', goal });
      }
      expect(inferred).toMatchObject({ deferred: [], rejected: [] });
    }
  });

  it('explains a required dependency, preserves manual hiding and never substitutes a related tool', () => {
    const access = enabled();
    access.capabilities.find(row => row.capabilityId === 'search')!.hidden = true;
    const result = recommendationsV1(access, listedAnswers({
      interests: [
        { capabilityId: 'api-testing', interest: 'essential' }, { capabilityId: 'api-reference', interest: 'later' },
        { capabilityId: 'git-remote', interest: 'not-relevant' }, { capabilityId: 'repository-import', interest: 'interested' },
      ],
    }), { consented: true, capabilities: ['search', 'api-testing'] });
    expect(result.conflicts).toEqual([{ kind: 'dependency', capabilityId: 'api-testing', requires: 'api-reference' }]);
    expect(result.suggestions.map(item => item.capabilityId)).toEqual(['repository-import']);
  });

  it('excludes missing decisions and filters rejected setup steps out of prerequisite advice', () => {
    const access = enabled();
    access.capabilities = [{
      capabilityId: 'page-comments', status: 'missing-prerequisite', hidden: false,
      reason: 'page', blockedBy: null, actions: ['learn', 'write-page'],
    }];
    const result = recommendationsV1(access, listedAnswers({
      interests: [{ capabilityId: 'page-comments', interest: 'essential' }, { capabilityId: 'page-writing', interest: 'not-relevant' }],
      preferredMethodology: 'construction',
    }));
    expect(result.suggestions).toEqual([]);
    expect(result.blocked).toEqual([{ ...access.capabilities[0], actions: ['learn'] }]);
    expect(result.conflicts).toEqual([{ kind: 'optional', methodology: 'construction', omitted: 'page-writing', alternative: null }]);
  });
});
