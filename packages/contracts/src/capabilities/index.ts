import type { WorkspaceFeature } from '@knowledge/contracts/identity';

export const CAPABILITY_FAMILIES = [
  'writing-and-organization',
  'knowledge-discovery',
  'research-and-decisions',
  'software-engineering',
  'api-development',
  'collaboration',
  'quality-and-governance',
  'ai-and-automation',
  'personal-productivity',
  'integrations',
  'publishing-and-distribution',
  'analytics',
] as const;
export type CapabilityFamily = (typeof CAPABILITY_FAMILIES)[number];

// Prefer the bundled manual. For subjects without an article, link the product record.
const features = 'https://github.com/hrustalq/knowledge/blob/main/docs/features';

// A literal tuple lets the contracts generator publish the IDs without
// traversing computed learning URLs. The catalogue checks exact coverage.
export const CAPABILITY_IDS = [
  'page-writing', 'page-templates', 'project-blueprints', 'file-import', 'web-sources',
  'search', 'knowledge-graph', 'assisted-research', 'decision-capture', 'git-remote',
  'repository-import', 'architecture-diagrams', 'api-reference', 'api-testing', 'test-fixtures',
  'page-comments', 'merge-review', 'knowledge-health', 'conflict-resolution', 'ai-chat',
  'connected-clients', 'agent-runs', 'agent-memory', 'workflows', 'personal-notes',
  'workspace-recordings', 'share-links', 'published-sites', 'export', 'usage-analytics',
  'search-gaps',
] as const;
export type CapabilityId = (typeof CAPABILITY_IDS)[number];

// Keys are durable personal choices (#2027). Family, relevance and workspace
// switch can all change without changing the identity of a capability.
const catalogue = {
  'page-writing': {
    families: ['writing-and-organization'], goals: ['personal-knowledge', 'team-knowledge', 'system-documentation'],
    scope: 'project', feature: null, prerequisites: [], dependencies: [], related: ['file-import', 'page-templates'],
    learn: '/settings/docs/editor', setup: ['write-page', 'save-revision'], evidence: 'substantive-authored-revision',
  },
  'page-templates': {
    families: ['writing-and-organization', 'personal-productivity'], goals: ['team-knowledge', 'system-documentation'],
    scope: 'workspace', feature: null, prerequisites: [], dependencies: [], related: ['page-writing', 'project-blueprints'],
    learn: `${features}/42-page-templates.md`, setup: ['define-template', 'save-template'], evidence: 'template-saved',
  },
  'project-blueprints': {
    families: ['writing-and-organization', 'software-engineering'], goals: ['research', 'software-development', 'team-knowledge'],
    scope: 'workspace', feature: null, prerequisites: [], dependencies: [], related: ['page-templates', 'workflows'],
    learn: `${features}/73-project-scaffolding.md`, setup: ['preview-blueprint', 'create-project'], evidence: 'project-created-from-blueprint',
  },
  'file-import': {
    families: ['writing-and-organization', 'integrations'], goals: ['personal-knowledge', 'team-knowledge'],
    scope: 'project', feature: null, prerequisites: [], dependencies: [], related: ['web-sources', 'repository-import'],
    learn: '/settings/docs/import', setup: ['upload-file', 'review-parsed-content', 'submit-import'], evidence: 'submitted-import-with-document',
  },
  'web-sources': {
    families: ['research-and-decisions', 'integrations'], goals: ['research', 'system-documentation'],
    scope: 'project', feature: 'sources', prerequisites: [], dependencies: [], related: ['file-import', 'api-reference'],
    learn: `${features}/72-source-backed-pages.md`, setup: ['link-source-url', 'sync-source'], evidence: 'source-backed-page-synced',
  },
  search: {
    families: ['knowledge-discovery', 'personal-productivity'], goals: ['exploration', 'research', 'team-knowledge'],
    scope: 'workspace', feature: null, prerequisites: [], dependencies: [], related: ['knowledge-graph', 'ai-chat'],
    learn: '/settings/docs/search', setup: ['search-pages', 'check-result'], evidence: 'useful-search-result-confirmed',
  },
  'knowledge-graph': {
    families: ['knowledge-discovery', 'research-and-decisions'], goals: ['exploration', 'system-documentation'],
    scope: 'workspace', feature: null, prerequisites: ['page'], dependencies: [], related: ['search', 'architecture-diagrams'],
    learn: '/settings/docs/graph-relations', setup: ['select-page', 'trace-relationship'], evidence: 'useful-relationship-confirmed',
  },
  'assisted-research': {
    families: ['research-and-decisions', 'ai-and-automation'], goals: ['research'],
    scope: 'workspace', feature: 'assistant', prerequisites: ['ai-provider'], dependencies: ['ai-chat'], related: ['web-sources', 'decision-capture'],
    learn: '/settings/docs/assistant', setup: ['ask-research-question-in-thread', 'review-citations'], evidence: 'useful-research-finding-confirmed',
  },
  'decision-capture': {
    families: ['research-and-decisions', 'collaboration'], goals: ['research', 'meetings', 'software-development'],
    scope: 'project', feature: 'captures', prerequisites: [], dependencies: [], related: ['merge-review', 'agent-memory'],
    learn: `${features}/50-agent-memory.md`, setup: ['capture-decision', 'submit-for-review'], evidence: 'decision-proposed-in-merge-request',
  },
  'git-remote': {
    families: ['software-engineering', 'integrations'], goals: ['software-development', 'system-documentation'],
    scope: 'project', feature: 'git', prerequisites: ['git-service'], dependencies: [], related: ['repository-import', 'merge-review'],
    learn: `${features}/71-git-remote.md`, setup: ['copy-clone-url', 'clone-project'], evidence: 'git-fetch-succeeded',
  },
  'repository-import': {
    families: ['software-engineering', 'integrations'], goals: ['software-development', 'system-documentation'],
    scope: 'project', feature: null, prerequisites: [], dependencies: [], related: ['git-remote', 'file-import'],
    learn: '/settings/docs/connectors', setup: ['connect-repository', 'sync-repository'], evidence: 'repository-sync-succeeded',
  },
  'architecture-diagrams': {
    families: ['software-engineering', 'writing-and-organization'], goals: ['system-documentation', 'software-development'],
    scope: 'project', feature: null, prerequisites: [], dependencies: ['page-writing'], related: ['knowledge-graph'],
    learn: `${features}/85-c4-diagrams.md`, setup: ['add-c4-model', 'save-revision'], evidence: 'authored-page-with-c4-model',
  },
  'api-reference': {
    families: ['api-development', 'software-engineering'], goals: ['api-contracts', 'system-documentation'],
    scope: 'project', feature: null, prerequisites: [], dependencies: [], related: ['api-testing', 'web-sources'],
    learn: `${features}/52-api-reference.md`, setup: ['add-api-specification', 'validate-operations'], evidence: 'api-specification-indexed',
  },
  'api-testing': {
    families: ['api-development', 'quality-and-governance'], goals: ['api-contracts', 'software-development'],
    scope: 'project', feature: 'qa', prerequisites: ['http-operation', 'ai-provider'], dependencies: ['api-reference'], related: ['test-fixtures'],
    learn: `${features}/62-qa-fixtures-runs.md`, setup: ['choose-operation', 'generate-test-suite', 'run-suite'], evidence: 'suite-run-with-case-results',
  },
  'test-fixtures': {
    families: ['api-development', 'quality-and-governance'], goals: ['api-contracts'],
    scope: 'project', feature: 'qa', prerequisites: [], dependencies: [], related: ['api-testing'],
    learn: `${features}/62-qa-fixtures-runs.md`, setup: ['define-fixture-steps', 'save-test-fixture', 'check-fixture-in-library'], evidence: 'saved-fixture-checked-against-specs',
  },
  'page-comments': {
    families: ['collaboration'], goals: ['team-knowledge', 'research'],
    scope: 'project', feature: null, prerequisites: ['page'], dependencies: [], related: ['merge-review'],
    learn: '/settings/docs/document-page', setup: ['select-passage', 'post-comment'], evidence: 'page-comment-posted',
  },
  'merge-review': {
    families: ['collaboration', 'quality-and-governance'], goals: ['team-knowledge', 'software-development'],
    scope: 'project', feature: null, prerequisites: ['merge-request'], dependencies: [], related: ['page-comments', 'decision-capture'],
    learn: '/settings/docs/merge-requests', setup: ['compare-revisions', 'submit-review'], evidence: 'merge-request-review-submitted',
  },
  'knowledge-health': {
    families: ['quality-and-governance', 'analytics'], goals: ['team-knowledge', 'publication'],
    scope: 'workspace', feature: 'knowledge-health', prerequisites: ['page'], dependencies: [], related: ['conflict-resolution'],
    learn: `${features}/40-knowledge-health.md`, setup: ['find-unowned-pages', 'assign-owner'], evidence: 'page-owner-assigned',
  },
  'conflict-resolution': {
    families: ['quality-and-governance', 'research-and-decisions'], goals: ['team-knowledge', 'research'],
    scope: 'workspace', feature: 'conflicts', prerequisites: ['open-conflict'], dependencies: [], related: ['knowledge-health', 'merge-review'],
    learn: `${features}/57-temporal-graph.md`, setup: ['compare-conflicting-passages', 'resolve-conflict'], evidence: 'conflict-resolved',
  },
  'ai-chat': {
    families: ['ai-and-automation', 'knowledge-discovery'], goals: ['exploration', 'research', 'personal-knowledge'],
    scope: 'workspace', feature: 'assistant', prerequisites: ['ai-provider'], dependencies: [], related: ['connected-clients', 'agent-runs', 'agent-memory'],
    learn: '/settings/docs/assistant', setup: ['ask-in-thread', 'check-reply'], evidence: 'helpful-answer-confirmed',
  },
  'connected-clients': {
    families: ['ai-and-automation', 'integrations'], goals: ['ai-agents', 'software-development'],
    scope: 'person', feature: null, prerequisites: [], dependencies: [], related: ['ai-chat', 'agent-memory', 'decision-capture'],
    learn: '/settings/docs/mcp-server', setup: ['connect-mcp-client', 'call-knowledge-tool'], evidence: 'client-tool-call-succeeded',
  },
  'agent-runs': {
    families: ['ai-and-automation'], goals: ['ai-agents', 'research'],
    scope: 'workspace', feature: null, prerequisites: [], dependencies: [], related: ['agent-memory', 'workflows'],
    learn: '/settings/docs/ai', setup: ['select-background-agent', 'run-agent'], evidence: 'agent-run-succeeded',
  },
  'agent-memory': {
    families: ['ai-and-automation', 'knowledge-discovery'], goals: ['ai-agents'],
    scope: 'workspace', feature: 'memory', prerequisites: [], dependencies: [], related: ['agent-runs', 'connected-clients'],
    learn: `${features}/80-memory-banks.md`, setup: ['retain-memory', 'recall-memory'], evidence: 'retained-memory-recalled',
  },
  workflows: {
    families: ['ai-and-automation', 'collaboration'], goals: ['team-knowledge', 'ai-agents'],
    scope: 'workspace', feature: 'workflows', prerequisites: ['page', 'workflow'], dependencies: [], related: ['agent-runs', 'project-blueprints'],
    learn: '/settings/docs/workflows', setup: ['choose-page', 'choose-workflow', 'start-workflow'], evidence: 'workflow-run-completed',
  },
  'personal-notes': {
    families: ['personal-productivity', 'writing-and-organization'], goals: ['personal-knowledge', 'meetings'],
    scope: 'person', feature: null, prerequisites: ['notes-enabled'], dependencies: [], related: ['workspace-recordings'],
    learn: `${features}/88-notes.md`, setup: ['capture-personal-note', 'save-note'], evidence: 'personal-note-saved',
  },
  'workspace-recordings': {
    families: ['collaboration', 'ai-and-automation'], goals: ['meetings', 'team-knowledge'],
    scope: 'project', feature: 'memos', prerequisites: ['transcription'], dependencies: [], related: ['personal-notes', 'decision-capture'],
    learn: `${features}/68-memos.md`, setup: ['choose-project', 'upload-recording'], evidence: 'project-memo-saved',
  },
  'share-links': {
    families: ['publishing-and-distribution', 'collaboration'], goals: ['publication', 'team-knowledge'],
    scope: 'project', feature: null, prerequisites: ['public-sharing', 'page'], dependencies: [], related: ['published-sites', 'export'],
    learn: `${features}/43-share-links.md`, setup: ['review-link-access', 'create-share-link'], evidence: 'share-link-created',
  },
  'published-sites': {
    families: ['publishing-and-distribution'], goals: ['publication', 'system-documentation'],
    scope: 'project', feature: null, prerequisites: ['site-publishing', 'page'], dependencies: [], related: ['share-links', 'export'],
    learn: `${features}/44-docs-portal.md`, setup: ['choose-site-content', 'review-audience', 'publish-site'], evidence: 'live-site-with-content',
  },
  export: {
    families: ['publishing-and-distribution', 'personal-productivity'], goals: ['publication', 'personal-knowledge'],
    scope: 'project', feature: null, prerequisites: ['page'], dependencies: [], related: ['share-links'],
    learn: `${features}/45-export.md`, setup: ['choose-export-format', 'export-pages'], evidence: 'export-file-ready',
  },
  'usage-analytics': {
    families: ['analytics'], goals: ['publication', 'team-knowledge'],
    scope: 'workspace', feature: 'analytics', prerequisites: [], dependencies: [], related: ['search-gaps'],
    learn: `${features}/58-usage-analytics.md`, setup: ['select-report-period', 'export-page-report'], evidence: 'page-report-exported',
  },
  'search-gaps': {
    families: ['analytics', 'knowledge-discovery'], goals: ['team-knowledge', 'research'],
    scope: 'workspace', feature: 'analytics', prerequisites: [], dependencies: [], related: ['search', 'usage-analytics'],
    learn: `${features}/58-usage-analytics.md`, setup: ['identify-unanswered-queries', 'export-search-report'], evidence: 'search-report-exported',
  },
} as const satisfies Record<CapabilityId, unknown>;

export const CAPABILITY_GOALS = [
  'personal-knowledge',
  'team-knowledge',
  'research',
  'software-development',
  'system-documentation',
  'api-contracts',
  'meetings',
  'publication',
  'ai-agents',
  'exploration',
] as const;
export type CapabilityGoal = (typeof CAPABILITY_GOALS)[number];

export type CapabilityPrerequisite =
  | 'page' | 'ai-provider' | 'http-operation' | 'merge-request' | 'open-conflict' | 'workflow'
  | 'git-service' | 'transcription' | 'notes-enabled' | 'public-sharing' | 'site-publishing';

export interface CapabilityDefinition {
  readonly families: readonly [CapabilityFamily, ...CapabilityFamily[]];
  readonly goals: readonly [CapabilityGoal, ...CapabilityGoal[]];
  /** Minimum context for this setup. A project belongs to a workspace. */
  readonly scope: 'person' | 'workspace' | 'project';
  /** Only the workspace switch. Null makes no assertion about access. */
  readonly feature: WorkspaceFeature | null;
  readonly prerequisites: readonly CapabilityPrerequisite[];
  /** Required capabilities, independent of whether the person has used them. */
  readonly dependencies: readonly CapabilityId[];
  readonly related: readonly CapabilityId[];
  readonly learn: string;
  /** Ordered action keys and the outcome to verify, never a grant or a recorded event. */
  readonly setup: (typeof catalogue)[CapabilityId]['setup'];
  readonly evidence: (typeof catalogue)[CapabilityId]['evidence'];
}

export const CAPABILITY_CATALOGUE: Readonly<Record<CapabilityId, CapabilityDefinition>> = catalogue;

export function isCapabilityId(value: unknown): value is CapabilityId {
  return typeof value === 'string' && Object.hasOwn(catalogue, value);
}

export function capabilitiesInFamily(family: CapabilityFamily): CapabilityId[] {
  return CAPABILITY_IDS.filter((id) => CAPABILITY_CATALOGUE[id].families.includes(family));
}

export type CapabilityAction =
  | 'learn' | 'setup' | 'restore' | 'create-workspace' | 'select-project' | 'create-project'
  | 'request-project-edit' | 'enable-notes' | 'write-page' | 'add-api-specification'
  | 'configure-ai' | 'create-workflow';

/** Readiness for the catalogue setup. Every actual operation still checks access. */
export interface CapabilityAvailability {
  capabilityId: CapabilityId;
  status: 'enabled' | 'denied' | 'unavailable' | 'missing-prerequisite';
  reason: 'platform' | 'workspace-policy' | 'permission' | 'project-edit' | 'dependency' | 'workspace' | 'project' | CapabilityPrerequisite | null;
  /** The required capability to inspect when reason is dependency. */
  blockedBy: CapabilityId | null;
  /** Only the caller's display choice, independent of status. */
  hidden: boolean;
  actions: CapabilityAction[];
}

export interface CapabilityAvailabilityResponse {
  workspaceId: string | null;
  projectId: string | null;
  capabilities: CapabilityAvailability[];
}
