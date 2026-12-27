import {
  CAPABILITY_CATALOGUE, CAPABILITY_FAMILIES, CAPABILITY_GOALS, CAPABILITY_IDS, capabilitiesInFamily,
  type CapabilityAvailability, type CapabilityFamily,
  type CapabilityAvailabilityResponse, type CapabilityGoal, type CapabilityId,
} from '@knowledge/contracts/capabilities';
import { EXPERIENCE_DOMAINS, EXPERIENCE_LEVELS, type PersonalizationAnswer } from '@knowledge/contracts/identity';
import {
  BUILTIN_QUESTIONNAIRE_V1, DRAFT_METHODOLOGIES, DRAFT_PRESET_KEYS, DRAFT_PRIORITIES,
  type DraftRecommendationRules, type OnboardingRecommendationsResponse, type RecommendationReason,
} from '@knowledge/contracts/onboarding';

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

function experienceTool(domain: typeof EXPERIENCE_DOMAINS[number], level: typeof EXPERIENCE_LEVELS[number]) {
  const advanced = level === 'advanced' || level === 'expert';
  return experience[domain][advanced ? 1 : 0];
}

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
    offer(experienceTool(domain, level), { source: 'experience', domain, level });
  }
  if (usage?.consented === true) {
    for (const id of CAPABILITY_IDS) {
      if (usage.capabilities.includes(id)) offer(id, { source: 'usage' });
    }
  }
  for (const [capabilityId, reason] of ranked) result.suggestions.push({ capabilityId, action: 'setup', reason });
  return result;
}

/** Fresh arrays for every editor. Editing a family never mutates the global catalogue. */
export function initialRecommendationRules(): DraftRecommendationRules {
  return {
    groups: CAPABILITY_FAMILIES.map(family => ({ family, capabilities: capabilitiesInFamily(family) })),
    presets: DRAFT_PRESET_KEYS.map(key => ({
      key, groups: [], methodology: null,
      capabilities: key === 'default' || key === 'other' ? [] : [...goals[key]],
    })),
    priorities: CAPABILITY_IDS.map(capabilityId => ({ capabilityId, priority: 'normal' })),
  };
}

type Method = typeof DRAFT_METHODOLOGIES[number];
type Source = 'essential' | 'interested' | 'primary' | 'methodology' | 'secondary' | 'experience' | 'default' | 'group';
type Exclusion = NonNullable<CapabilityAvailability['reason']> | 'later' | 'not-relevant' | 'hidden' | 'unavailable';

export interface RulePreview {
  methodology: Method | null;
  methodSource: 'explicit' | 'primary' | 'default';
  unavailableMethod: Method | null;
  suggestions: { capabilityId: CapabilityId; source: Source }[];
  excluded: { capabilityId: CapabilityId; reason: Exclusion; requires?: CapabilityId; dependencyReason?: Exclusion }[];
}

/** Pure draft evaluation. Access decisions and available blueprints are inputs,
 * never fields in editable rules. A selected group is an extra simulated match. */
export function previewRecommendationRules(
  rules: DraftRecommendationRules,
  answers: readonly PersonalizationAnswer[],
  access: readonly CapabilityAvailability[],
  availableMethods: readonly Method[],
  group?: CapabilityFamily,
): RulePreview {
  const values = new Map(answers.map(({ key, value }) => [key, value]));
  const rows = new Map(access.map(row => [row.capabilityId, row]));
  const interest = (id: CapabilityId) => values.get('interests.' + id);
  function exclusion(id: CapabilityId): Exclusion | undefined {
    const row = rows.get(id);
    if (!row || row.status !== 'enabled' || !row.actions.includes('setup')) return row?.reason ?? 'unavailable';
    if (row.hidden) return 'hidden';
    const choice = interest(id);
    if (choice === 'later' || choice === 'not-relevant') return choice;
    return undefined;
  }

  const presetFor = (key: string | undefined) => rules.presets.find(p => p.key !== 'default' && p.key === key);
  const groups = new Map(rules.groups.map(g => [g.family, g.capabilities]));
  const intentions = values.get('goals');
  const selected = Array.isArray(intentions) ? intentions : [];
  const primary = presetFor(selected[0]);
  const defaults = rules.presets.find(p => p.key === 'default')!;
  const explicit = values.get('preferredMethodology');
  const result: RulePreview = {
    methodology: null, methodSource: 'default', unavailableMethod: null, suggestions: [], excluded: [],
  };
  let method = defaults.methodology;
  if (primary?.methodology) {
    method = primary.methodology;
    result.methodSource = 'primary';
  }
  // Blank, Skip and other explicit styles must not silently select a preset.
  if (typeof explicit === 'string' && explicit.trim()) {
    method = DRAFT_METHODOLOGIES.find(item => item === explicit.trim().toLowerCase()) ?? null;
    result.methodSource = 'explicit';
  }
  if (method) {
    if (availableMethods.includes(method) && !exclusion('project-blueprints')) result.methodology = method;
    else result.unavailableMethod = method;
  }

  const candidates = new Map<CapabilityId, Source>();
  function add(ids: readonly CapabilityId[], source: Source) {
    for (const id of ids) if (!candidates.has(id)) candidates.set(id, source);
  }
  function match(preset: DraftRecommendationRules['presets'][number], source: Source) {
    add(preset.capabilities, source);
    for (const family of preset.groups) add(groups.get(family) ?? [], source);
  }

  for (const choice of ['essential', 'interested'] as const) {
    add(CAPABILITY_IDS.filter(id => interest(id) === choice), choice);
  }
  if (primary) match(primary, 'primary');
  if (group) add(groups.get(group) ?? [], 'group');
  if (result.methodology) add(methodologies[result.methodology], 'methodology');
  for (const key of selected.slice(1)) {
    const preset = presetFor(key);
    if (preset) match(preset, 'secondary');
  }
  for (const domain of EXPERIENCE_DOMAINS) {
    const level = EXPERIENCE_LEVELS.find(item => item === values.get('experience.' + domain));
    if (level) add([experienceTool(domain, level)], 'experience');
  }
  match(defaults, 'default');
  if (method && exclusion('project-blueprints')) add(['project-blueprints'], 'methodology');
  for (const [capabilityId, source] of candidates) {
    const reason = exclusion(capabilityId);
    // A missing resource and an explicit choice about a dependency can
    // both block the same tool. Keep both explanations in a single row.
    const requires = rows.get(capabilityId)?.blockedBy ?? CAPABILITY_CATALOGUE[capabilityId].dependencies.find(exclusion);
    if (requires) {
      result.excluded.push({ capabilityId, reason: reason ?? 'dependency', requires, dependencyReason: exclusion(requires) });
    } else if (reason) result.excluded.push({ capabilityId, reason });
    else result.suggestions.push({ capabilityId, source });
  }
  // Stable ties keep preset order. Priorities cannot raise an inference above a choice.
  const tier = { essential: 0, interested: 1, primary: 2, group: 2, methodology: 2, secondary: 3, experience: 3, default: 4 };
  const priority = new Map(rules.priorities.map(p => [p.capabilityId, DRAFT_PRIORITIES.indexOf(p.priority)]));
  result.suggestions.sort((a, b) => tier[a.source] - tier[b.source]
    || priority.get(a.capabilityId)! - priority.get(b.capabilityId)!);
  return result;
}
