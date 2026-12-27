import {
  CAPABILITY_CATALOGUE, CAPABILITY_GOALS, CAPABILITY_IDS,
  type CapabilityAvailabilityResponse, type CapabilityGoal, type CapabilityId,
} from '@knowledge/contracts/capabilities';
import { EXPERIENCE_DOMAINS, EXPERIENCE_LEVELS, type PersonalizationAnswer } from '@knowledge/contracts/identity';
import { BUILTIN_QUESTIONNAIRE_V1, type OnboardingRecommendationsResponse, type RecommendationReason } from '@knowledge/contracts/onboarding';

// Ordered starting points, deliberately narrower than all the catalogue's related tools.
const goals: Record<CapabilityGoal, readonly CapabilityId[]> = {
  'personal-knowledge': ['personal-notes', 'page-writing', 'file-import'],
  'team-knowledge': ['page-writing', 'page-comments', 'search'],
  research: ['search', 'web-sources', 'decision-capture'],
  'software-development': ['project-blueprints', 'git-remote', 'merge-review'],
  'system-documentation': ['page-writing', 'architecture-diagrams', 'api-reference'],
  'api-contracts': ['api-reference', 'api-testing', 'test-fixtures'],
  meetings: ['personal-notes', 'workspace-recordings', 'decision-capture'],
  publication: ['share-links', 'published-sites', 'export'],
  'ai-agents': ['connected-clients', 'agent-runs', 'agent-memory'],
  exploration: ['search', 'knowledge-graph'],
};

const methodologies: Record<'construction' | 'discovery', readonly CapabilityId[]> = {
  construction: ['page-writing', 'architecture-diagrams', 'merge-review', 'git-remote'],
  discovery: ['search', 'web-sources', 'decision-capture'],
};

// One entry point per domain, with a more advanced task for people who customize it.
const experience: Record<typeof EXPERIENCE_DOMAINS[number], readonly [CapabilityId, CapabilityId]> = {
  writing: ['page-writing', 'page-templates'],
  development: ['project-blueprints', 'architecture-diagrams'],
  git: ['git-remote', 'git-remote'],
  ai: ['ai-chat', 'agent-runs'],
  apis: ['api-reference', 'api-testing'],
  publishing: ['share-links', 'published-sites'],
  collaboration: ['page-comments', 'merge-review'],
};

/** Private V1 evaluation over server-resolved access and validated #2031 answer keys.
 * Later entries override earlier ones (person, then workspace). Usage is an
 * internal, opt-in input only. No signal or inference creates a preference. */
export function recommendationsV1(
  { workspaceId, projectId, capabilities }: CapabilityAvailabilityResponse,
  answers: readonly PersonalizationAnswer[],
  usage?: { consented: boolean; capabilities: readonly CapabilityId[] },
): OnboardingRecommendationsResponse {
  const result: OnboardingRecommendationsResponse = {
    version: BUILTIN_QUESTIONNAIRE_V1.version, workspaceId, projectId,
    suggestions: [], blocked: [], deferred: [], rejected: [], conflicts: [],
  };
  const available = new Map(capabilities.map(row => [row.capabilityId, row]));
  const values = new Map(answers.map(({ key, value }) => [key, value]));
  const interest = (id: CapabilityId) => values.get('interests.' + id);
  for (const id of CAPABILITY_IDS) {
    if (interest(id) === 'later') result.deferred.push(id);
    if (interest(id) === 'not-relevant') result.rejected.push(id);
  }
  const suppressed = new Set([...result.deferred, ...result.rejected]);
  const hidden = (id: CapabilityId) => suppressed.has(id) || available.get(id)?.hidden;
  const ranked = new Map<CapabilityId, RecommendationReason>();
  function offer(id: CapabilityId, reason: RecommendationReason) {
    const row = available.get(id);
    if (!row || hidden(id) || ranked.has(id)) return;
    // A missing resource and a conflicting choice can both need attention.
    const requires = CAPABILITY_CATALOGUE[id].dependencies.find(hidden);
    if (requires && reason.source === 'preference') {
      result.conflicts.push({ kind: 'dependency', capabilityId: id, requires });
    }
    if (row.status !== 'enabled' || !row.actions.includes('setup')) {
      if (reason.source !== 'preference') return;
      // A prerequisite can itself be a setup the person chose to omit.
      const actions = row.actions.filter(action => {
        if (action === 'write-page') return !hidden('page-writing');
        if (action === 'add-api-specification') return !hidden('api-reference');
        return action !== 'restore' && action !== 'setup';
      });
      result.blocked.push({ ...row, actions });
      return;
    }
    if (!requires) ranked.set(id, reason);
  }

  for (const choice of ['essential', 'interested'] as const) {
    for (const id of CAPABILITY_IDS) {
      if (interest(id) === choice) offer(id, { source: 'preference', interest: choice });
    }
  }

  const intentions = values.get('goals');
  function offerGoal(value: string, source: 'primary-goal' | 'secondary-goal') {
    const goal = CAPABILITY_GOALS.find(item => item === value);
    if (!goal) return;
    for (const id of goals[goal]) offer(id, { source, goal });
  }
  if (Array.isArray(intentions) && intentions.length) offerGoal(intentions[0], 'primary-goal');
  const preference = values.get('preferredMethodology');
  const methodology = typeof preference === 'string' ? preference.toLowerCase() : undefined;
  if (methodology === 'construction' || methodology === 'discovery') {
    const preset = methodologies[methodology];
    for (const id of preset) offer(id, { source: 'methodology', methodology });
    for (const omitted of preset) {
      if (hidden(omitted)) {
        const alternative = preset.find(id => ranked.has(id)) ?? null;
        result.conflicts.push({ kind: 'optional', methodology, omitted, alternative });
      }
    }
  }
  if (Array.isArray(intentions)) {
    for (const value of intentions.slice(1)) offerGoal(value, 'secondary-goal');
  }
  for (const domain of EXPERIENCE_DOMAINS) {
    const level = EXPERIENCE_LEVELS.find(item => item === values.get('experience.' + domain));
    if (!level) continue;
    const advanced = level === 'advanced' || level === 'expert';
    offer(experience[domain][advanced ? 1 : 0], { source: 'experience', domain, level });
  }
  if (usage?.consented === true) {
    for (const id of CAPABILITY_IDS) {
      if (usage.capabilities.includes(id)) offer(id, { source: 'usage' });
    }
  }
  for (const [capabilityId, reason] of ranked) result.suggestions.push({ capabilityId, action: 'setup', reason });
  return result;
}
