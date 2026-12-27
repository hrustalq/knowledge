import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  CAPABILITY_IDS, type CapabilityAvailability, type CapabilityId, type PersonalizationAnswer,
} from '@knowledge/contracts';
import {
  initialRecommendationRules, previewRecommendationRules, recommendationsV1,
} from '@knowledge/contracts/onboarding/recommendations';
import { editRecommendationRules } from '../src/admin/admin-recommendation-rules.dto.js';

const access: CapabilityAvailability[] = CAPABILITY_IDS.map(capabilityId => ({
  capabilityId, status: 'enabled', reason: null, hidden: false, blockedBy: null, actions: ['setup'],
}));
const answers = [{ key: 'goals', value: ['software-development'] }];

describe('platform recommendation drafts (#2053)', () => {
  it('accepts empty selections and rejects unsupported, duplicate or missing definitions and extra keys', () => {
    const draft = initialRecommendationRules();
    draft.groups[0]!.capabilities = [];
    expect(editRecommendationRules.parse(draft)).toEqual(draft);
    expect(z.toJSONSchema(editRecommendationRules, { target: 'openapi-3.0' })).toMatchObject({ additionalProperties: false });
    const invalid = [
      { groups: draft.groups.slice(1) },
      { presets: [...draft.presets.slice(1), draft.presets[1]] },
      { priorities: [...draft.priorities.slice(1), draft.priorities[1]] },
      { enabled: true },
    ];
    for (const patch of invalid) expect(editRecommendationRules.safeParse({ ...draft, ...patch }).success).toBe(false);
    for (const patch of [
      { methodology: 'custom-script' }, { groups: ['unknown'] }, { groups: ['analytics', 'analytics'] },
      { capabilities: ['unknown'] }, { capabilities: ['search', 'search'] }, { role: 'admin' },
    ]) {
      const presets = [{ ...draft.presets[0], ...patch }, ...draft.presets.slice(1)];
      expect(editRecommendationRules.safeParse({ ...draft, presets }).success).toBe(false);
    }
    const priorities = [{ ...draft.priorities[0], priority: 99 }, ...draft.priorities.slice(1)];
    expect(editRecommendationRules.safeParse({ ...draft, priorities }).success).toBe(false);
  });

  it('describes the null methodology used by every built-in preset in the PUT schema', () => {
    const schema = z.toJSONSchema(editRecommendationRules, { target: 'openapi-3.0' });
    expect(schema.properties?.presets).toMatchObject({
      items: { properties: { methodology: { nullable: true, type: 'string', enum: ['discovery', 'construction', null] } } },
    });
  });

  it('shows a rejected dependency alongside a missing resource for the same essential tool', () => {
    const rows = structuredClone(access);
    Object.assign(rows.find(r => r.capabilityId === 'api-testing')!, {
      status: 'missing-prerequisite', reason: 'http-operation', actions: [],
    });
    const preview = previewRecommendationRules(initialRecommendationRules(), [
      { key: 'interests.api-testing', value: 'essential' },
      { key: 'interests.api-reference', value: 'not-relevant' },
    ], rows, []);
    expect(preview.suggestions).toEqual([]);
    expect(preview.excluded).toEqual([{
      capabilityId: 'api-testing', reason: 'http-operation', requires: 'api-reference', dependencyReason: 'not-relevant',
    }]);
  });

  it('orders within evidence tiers, deduplicates overlaps and leaves live rules and catalogue untouched', () => {
    const live = () => recommendationsV1({ workspaceId: null, projectId: null, capabilities: access }, answers);
    const before = live();
    const draft = initialRecommendationRules();
    const original = initialRecommendationRules();
    const preset = draft.presets.find(p => p.key === 'software-development')!;
    preset.groups.push('analytics', 'collaboration');
    preset.methodology = 'construction';
    draft.groups.find(g => g.family === 'analytics')!.capabilities = ['search', 'git-remote'];
    draft.priorities.find(p => p.capabilityId === 'search')!.priority = 'high';
    draft.presets.find(p => p.key === 'default')!.capabilities.push('export');
    const result = previewRecommendationRules(draft, [
      ...answers, { key: 'interests.file-import', value: 'essential' }, { key: 'interests.page-writing', value: 'interested' },
    ], access, ['construction']);
    const ids = result.suggestions.map(item => item.capabilityId);
    expect(ids.slice(0, 4)).toEqual(['file-import', 'page-writing', 'search', 'project-blueprints']);
    expect(ids.at(-1)).toBe('export');
    expect(ids.filter(id => id === 'git-remote')).toHaveLength(1);
    expect(result).toMatchObject({ methodology: 'construction', methodSource: 'primary' });
    expect(initialRecommendationRules()).toEqual(original);
    expect(live()).toEqual(before);
  });

  it('fails closed for absent access, disabled setup, dependencies, hidden tools and explicit rejections', () => {
    const draft = initialRecommendationRules();
    const ids: CapabilityId[] = ['git-remote', 'merge-review', 'search', 'export', 'architecture-diagrams', 'file-import'];
    draft.presets.find(p => p.key === 'default')!.capabilities = ids;
    const rows = structuredClone(access).filter(row => row.capabilityId !== 'search');
    const row = (id: CapabilityId) => rows.find(r => r.capabilityId === id)!;
    row('file-import').hidden = true;
    row('export').actions = ['learn'];
    Object.assign(row('merge-review'), { status: 'missing-prerequisite', reason: 'merge-request' });
    const result = previewRecommendationRules(draft, [
      { key: 'interests.git-remote', value: 'not-relevant' },
      { key: 'interests.page-writing', value: 'later' },
    ], rows, []);
    expect(result.suggestions).toEqual([]);
    expect(result.excluded.map(item => item.reason)).toEqual([
      'not-relevant', 'merge-request', 'unavailable', 'unavailable', 'dependency', 'hidden',
    ]);
    expect(result.excluded[4]?.requires).toBe('page-writing');
  });

  it('respects blueprint availability and never replaces a personal style with the platform default', () => {
    const draft = initialRecommendationRules();
    draft.presets.find(p => p.key === 'default')!.methodology = 'discovery';
    const run = (choices: PersonalizationAnswer[], rows = access) =>
      previewRecommendationRules(draft, choices, rows, ['discovery', 'construction']);
    expect(run([]).methodology).toBe('discovery');
    expect(run([{ key: 'preferredMethodology', value: 'Construction' }]).methodology).toBe('construction');
    for (const value of ['blank', 'skip', 'freeform', 'custom', 'import']) {
      expect(run([{ key: 'preferredMethodology', value }]).methodology).toBeNull();
    }
    expect(previewRecommendationRules(draft, [], access, [])).toMatchObject({
      methodology: null, unavailableMethod: 'discovery', suggestions: [],
    });
    expect(run([{ key: 'interests.project-blueprints', value: 'not-relevant' }]).methodology).toBeNull();
    for (const reason of ['platform', 'workspace-policy', 'permission']) {
      const rows = structuredClone(access);
      Object.assign(rows.find(r => r.capabilityId === 'project-blueprints')!, { status: 'denied', reason });
      expect(run([], rows)).toMatchObject({
        methodology: null, suggestions: [], excluded: [{ capabilityId: 'project-blueprints', reason }],
      });
    }
  });
});
