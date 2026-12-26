import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CAPABILITY_CATALOGUE as catalogue,
  CAPABILITY_FAMILIES,
  CAPABILITY_IDS,
  WORKSPACE_FEATURES,
  capabilitiesInFamily,
  featureOfToolset,
  isCapabilityId,
  type CapabilityId,
} from '@knowledge/contracts';

describe('onboarding capability catalogue (#2027)', () => {
  it('covers the twelve families and finds one repository import through either family', () => {
    expect(CAPABILITY_FAMILIES).toEqual([
      'writing-and-organization', 'knowledge-discovery', 'research-and-decisions', 'software-engineering',
      'api-development', 'collaboration', 'quality-and-governance', 'ai-and-automation',
      'personal-productivity', 'integrations', 'publishing-and-distribution', 'analytics',
    ]);
    for (const family of CAPABILITY_FAMILIES) expect(capabilitiesInFamily(family).length).toBeGreaterThan(0);
    const engineering = capabilitiesInFamily('software-engineering').filter((id) => id === 'repository-import');
    const integrations = capabilitiesInFamily('integrations').filter((id) => id === 'repository-import');
    expect(engineering).toEqual(['repository-import']);
    expect(integrations).toEqual(engineering);
    expect(catalogue[engineering[0]]).toBe(catalogue[integrations[0]]);
  });

  it('recognizes stable keys independently of workspace switches and prototype properties', () => {
    // Existing choices must survive additions and reordering.
    expect(CAPABILITY_IDS).toEqual(expect.arrayContaining([
      'page-writing', 'page-templates', 'project-blueprints', 'file-import', 'web-sources',
      'search', 'knowledge-graph', 'assisted-research', 'decision-capture', 'git-remote',
      'repository-import', 'architecture-diagrams', 'api-reference', 'api-testing', 'test-fixtures',
      'page-comments', 'merge-review', 'knowledge-health', 'conflict-resolution', 'ai-chat',
      'connected-clients', 'agent-runs', 'agent-memory', 'workflows', 'personal-notes',
      'workspace-recordings', 'share-links', 'published-sites', 'export', 'usage-analytics', 'search-gaps',
    ]));
    expect(CAPABILITY_IDS.every(isCapabilityId)).toBe(true);
    for (const key of ['git', 'qa', 'constructor', '__proto__', null, ['search']]) expect(isCapabilityId(key)).toBe(false);
    const features = CAPABILITY_IDS.map((id) => catalogue[id].feature).filter((feature) => feature !== null);
    expect(new Set(features)).toEqual(new Set(WORKSPACE_FEATURES));
  });

  it('keeps related capabilities separate from required capabilities and dependencies acyclic', () => {
    function visit(id: CapabilityId, path: CapabilityId[]) {
      expect(path).not.toContain(id);
      const { dependencies, related } = catalogue[id];
      const links = [...dependencies, ...related];
      expect(new Set(links).size).toBe(links.length);
      expect(links.every(isCapabilityId)).toBe(true);
      expect(related).not.toContain(id);
      for (const dependency of dependencies) visit(dependency, [...path, id]);
    }
    for (const id of CAPABILITY_IDS) visit(id, []);
    expect(catalogue['api-testing'].dependencies).toEqual(['api-reference']);
    expect(catalogue['api-reference'].dependencies).toEqual([]);
    expect(catalogue['repository-import'].dependencies).not.toContain('git-remote');
  });

  it('links to shipped learning material and gives each choice a setup and outcome', () => {
    const root = join(import.meta.dirname, '../../..');
    const links = new Set([
      ...readdirSync(join(root, 'apps/web/src/modules/help/docs/content')).map((file) =>
        '/settings/docs/' + file.replace(/^\d+-/, '').replace(/\.md$/, '')),
      ...readdirSync(join(root, 'docs/features')).map((file) =>
        'https://github.com/hrustalq/knowledge/blob/main/docs/features/' + file),
    ]);
    for (const id of CAPABILITY_IDS) {
      const { families, goals, learn, setup, evidence } = catalogue[id];
      expect(links.has(learn), id).toBe(true);
      expect(goals.length, id).toBeGreaterThan(0);
      expect(families.length, id).toBeGreaterThan(0);
      expect(new Set(families).size, id).toBe(families.length);
      expect(setup.length, id).toBeGreaterThan(0);
      expect(setup, id).not.toContain(evidence);
      expect(evidence, id).toBeTruthy();
    }
  });

  it('separates project tools from their related imports and private notes from recordings', () => {
    expect(catalogue['git-remote']).toMatchObject({ feature: 'git', evidence: 'git-fetch-succeeded' });
    expect(catalogue['repository-import']).toMatchObject({ feature: null, evidence: 'repository-sync-succeeded' });
    expect(catalogue['web-sources'].feature).toBe('sources');
    expect(catalogue['file-import']).toMatchObject({ scope: 'project', feature: null, evidence: 'submitted-import-with-document' });
    expect(catalogue['personal-notes']).toMatchObject({ scope: 'person', feature: null, prerequisites: ['notes-enabled'], dependencies: [] });
    expect(catalogue['workspace-recordings']).toMatchObject({ scope: 'project', feature: 'memos' });
  });

  it('names service and publishing requirements separately from workspace section switches', () => {
    expect(catalogue['git-remote'].prerequisites).toContain('git-service');
    expect(catalogue['repository-import'].prerequisites).not.toContain('git-service');
    expect(catalogue['workspace-recordings'].prerequisites).toContain('transcription');
    expect(catalogue['personal-notes'].prerequisites).not.toContain('transcription');
    expect(catalogue['share-links'].prerequisites).toEqual(['public-sharing', 'page']);
    expect(catalogue['published-sites'].prerequisites).toEqual(['site-publishing', 'page']);
  });

  it('keeps reference outside QA and gives fixtures and testing distinct work under the same switch', () => {
    expect(catalogue['api-reference'].feature).toBe(featureOfToolset('api-reference'));
    expect(catalogue['api-reference'].feature).toBeNull();
    const testing = catalogue['api-testing'];
    const fixtures = catalogue['test-fixtures'];
    expect(testing.prerequisites).toEqual(['http-operation', 'ai-provider']);
    expect(fixtures.setup).toContain('check-fixture-in-library');
    expect(fixtures.evidence).toBe('saved-fixture-checked-against-specs');
    expect(testing.feature).toBe('qa');
    expect(testing.feature).toBe(featureOfToolset('qa'));
    expect(fixtures.feature).toBe(testing.feature);
    expect(fixtures.setup).not.toEqual(testing.setup);
    expect(fixtures.evidence).not.toBe(testing.evidence);
  });

  it('keeps workspace templates and model-free background runs available independently of chat', () => {
    expect(catalogue['page-templates'].scope).toBe('workspace');
    // Curator can report orphaned pages without a provider. Researcher runs in an interactive thread.
    expect(catalogue['agent-runs'].prerequisites).not.toContain('ai-provider');
    expect(catalogue['assisted-research']).toMatchObject({
      feature: 'assistant', dependencies: ['ai-chat'], setup: ['ask-research-question-in-thread', 'review-citations'],
    });
  });

  it('separates chat, client operations, agent runs and memory, with no implicit chat dependency', () => {
    expect(catalogue['ai-chat'].feature).toBe('assistant');
    expect(catalogue['connected-clients']).toMatchObject({ feature: null, evidence: 'client-tool-call-succeeded' });
    expect(catalogue['agent-runs']).toMatchObject({ feature: null, evidence: 'agent-run-succeeded' });
    expect(catalogue['agent-memory'].feature).toBe('memory');
    for (const id of ['connected-clients', 'agent-runs', 'agent-memory'] as const) {
      expect(catalogue[id].dependencies).not.toContain('ai-chat');
    }
  });

  it('distinguishes completing setup, authoring content and confirming a useful result', () => {
    expect(catalogue['project-blueprints'].evidence).toBe('project-created-from-blueprint');
    expect(catalogue['page-writing'].evidence).toBe('substantive-authored-revision');
    expect(catalogue.search.evidence).toBe('useful-search-result-confirmed');
    expect(catalogue['published-sites'].evidence).toBe('live-site-with-content');
  });
});
