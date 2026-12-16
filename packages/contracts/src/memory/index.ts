/**
 * Memory banks (#986) as this platform's own web routes show them
 * (`/v1/memory/...`, docs/features/80). The Hindsight-shaped routes keep their
 * own wire types in the API and never reach the generated client.
 */

/** The capture origin a promoted memory carries: `platform` is this, `chatTitle` the bank's name. */
export const MEMORY_ORIGIN_PLATFORM = 'memory';

export interface MemoryBankSummary {
  /** The row id, for this platform's routes. */
  id: string;
  /** The client's name for the bank, as it appears in Hindsight paths and the MCP URL. */
  bankId: string;
  name: string;
  /** The project the bank follows the restriction of; null = the whole workspace. */
  projectId: string | null;
  facts: number;
  observations: number;
  /** Entities written through the graph wire (`/mcp/<bank>/graph`, #1008). */
  entities: number;
  /** Files written through the memory tool (`…/memory-tool`, `/mcp/<bank>/files`, #1009). */
  files: number;
  /** When a memory of this bank was last written; null while it holds none. */
  lastWriteAt: string | null;
  createdAt: string;
}

export interface MemoryBankListResponse {
  banks: MemoryBankSummary[];
  /** What a Hindsight client uses as its base URL, and the MCP endpoints hang off: `API_PUBLIC_URL`. */
  apiUrl: string;
  /** Whether consolidation can run in this workspace: a model is routed to the consolidator. */
  consolidation: boolean;
}

export const MEMORY_UNIT_TYPES = ['world', 'experience', 'observation'] as const;
export type MemoryUnitType = (typeof MEMORY_UNIT_TYPES)[number];

/** One memory as the bank page lists it. Agent-written: render as text, never as trusted markup. */
export interface MemoryUnitSummary {
  id: string;
  type: MemoryUnitType;
  text: string;
  context: string | null;
  tags: string[];
  entities: string[];
  /** An observation's supporting facts; a fact's own count is 1. */
  proofCount: number;
  occurredAt: string | null;
  createdAt: string;
  /**
   * The memory tool's file this memory is a chunk of (#1018), or null. A chunk
   * is an index of the file, so it is not deleted on its own: the delete
   * route refuses it (409) and the file is deleted instead.
   */
  file: { id: string; path: string } | null;
}

export interface MemoryUnitListResponse {
  bank: MemoryBankSummary;
  items: MemoryUnitSummary[];
  total: number;
}

/** One memory in full (`GET …/memories/:memoryId`). Agent-written: render as plain text. */
export interface MemoryUnitDetail {
  id: string;
  type: string;
  text: string;
  context: string | null;
  documentId: string;
  tags: string[];
  entities: string[];
  /** The facts an observation stands on, by id; a fact is its own. */
  sourceMemoryIds: string[];
  proofCount: number;
  metadata: Record<string, unknown>;
  occurredStart: string | null;
  occurredEnd: string | null;
  mentionedAt: string | null;
  updatedAt: string;
}

/** One graph observation (#1008): a fact row, so its id is a memory id and deletes through that route. Agent-written text. */
export interface MemoryGraphObservation {
  id: string;
  text: string;
}

/** One entity of a bank's graph, as the bank page lists it. Agent-written: render as text. */
export interface MemoryEntitySummary {
  id: string;
  name: string;
  entityType: string;
  /** In the order they were added, as the reference server returns them. */
  observations: MemoryGraphObservation[];
  createdAt: string;
}

/** One relation touching a listed entity; `from`/`to` are entity names, `fromId`/`toId` their row ids. */
export interface MemoryRelationSummary {
  id: string;
  fromId: string;
  from: string;
  toId: string;
  to: string;
  relationType: string;
}

export interface MemoryEntityListResponse {
  bank: MemoryBankSummary;
  /** In creation order. */
  entities: MemoryEntitySummary[];
  /** Every relation with a listed entity at either end, in creation order. */
  relations: MemoryRelationSummary[];
  /** Entities matching the query, beyond the page served. */
  total: number;
}

/** One file of a bank's memory tool store (#1009), without its text. */
export interface MemoryFileSummary {
  id: string;
  /** Canonical, under `/memories`. */
  path: string;
  /** In bytes, as the tool's listing counts them. */
  size: number;
  updatedAt: string;
}

export interface MemoryFileListResponse {
  bank: MemoryBankSummary;
  /** By path. */
  files: MemoryFileSummary[];
  total: number;
}

/** A file's text as stored (masked on write). Agent-written: render as plain text, never as markdown. */
export interface MemoryFileContent extends MemoryFileSummary {
  content: string;
}

/** The capture kinds a memory can be promoted as: page-text notes. */
export const MEMORY_PROMOTE_KINDS = ['gotcha', 'convention', 'howto'] as const;
export type MemoryPromoteKind = (typeof MEMORY_PROMOTE_KINDS)[number];

/**
 * The native memory API (#1763): `/v1/memory/banks/:id/…` and its bank routes.
 * Camel case and this platform's shapes — the Hindsight wire keeps its
 * snake_case bodies in the API and never reaches the generated client.
 */

/** How a bank's memory model reads what it is told: 1–5 on each trait. */
export const MEMORY_DISPOSITION_TRAITS = ['skepticism', 'literalism', 'empathy'] as const;
export type MemoryDispositionTrait = (typeof MEMORY_DISPOSITION_TRAITS)[number];
export type MemoryDisposition = Record<MemoryDispositionTrait, number>;

export const MEMORY_TAGS_MATCH = ['any', 'all', 'any_strict', 'all_strict', 'exact'] as const;
export type MemoryTagsMatch = (typeof MEMORY_TAGS_MATCH)[number];

export const MEMORY_FACT_TYPES = ['world', 'experience'] as const;
export type MemoryFactType = (typeof MEMORY_FACT_TYPES)[number];
export const MEMORY_UNIT_KINDS = [...MEMORY_FACT_TYPES, 'observation'] as const;
export type MemoryUnitKind = (typeof MEMORY_UNIT_KINDS)[number];

export const MEMORY_REFERENCE_BUDGETS = ['low', 'mid', 'high'] as const;
export type MemoryReferenceBudget = (typeof MEMORY_REFERENCE_BUDGETS)[number];

/** A bank's own profile: what it is called and how its memory model reads the world. */
export interface MemoryBankProfile {
  bankId: string;
  name: string;
  mission: string;
  disposition: MemoryDisposition;
}

/** One tag-scoped observation strategy (#1157): first match wins whole; an unset field inherits the bank's own. */
export interface MemoryConsolidationStrategy {
  scopes?: Array<{ tags?: string[]; tagsMatch?: 'all' | 'exact' }>;
  observationsMission?: string;
  maxObservationsPerScope?: number;
  consolidationSourceFactsMaxTokens?: number;
  consolidationSourceFactsMaxTokensPerObservation?: number;
}

/** A bank's settings, resolved: what consolidation runs with today (`GET …/settings`). */
export interface MemoryBankSettings {
  bankId: string;
  enableObservations: boolean;
  reflectMission: string;
  observationsMission: string;
  maxObservationsPerScope: number;
  consolidationSourceFactsMaxTokens: number;
  consolidationSourceFactsMaxTokensPerObservation: number;
  consolidationStrategies: MemoryConsolidationStrategy[];
  disposition: MemoryDisposition;
}

/** Tokens one model call spent, when the provider reported them. */
export interface MemoryTokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

/** What a retain stored: sync, or the operation carrying the items for the worker. */
export interface MemoryRetainResponse {
  bankId: string;
  itemsCount: number;
  async: boolean;
  operationId: string | null;
}

export interface MemoryRecallScores {
  final: number;
  reranker?: number;
  semantic?: number;
  keyword?: number;
}

/** One memory a recall returned. Agent-written: render as plain text. */
export interface MemoryRecallResult {
  id: string;
  text: string;
  type: string;
  entities: string[];
  context: string | null;
  occurredStart: string | null;
  occurredEnd: string | null;
  mentionedAt: string | null;
  documentId: string;
  metadata: Record<string, string>;
  tags: string[];
  sourceFactIds: string[];
  /** What was computed for this result; a leg that did not surface it is left out. */
  scores?: MemoryRecallScores;
}

export interface MemoryRecallResponse {
  results: MemoryRecallResult[];
  /** `include.sourceFacts`: the facts the returned observations stand on, by id. */
  sourceFacts?: Record<string, MemoryRecallResult>;
  /** True when that budget cut the map short: an id in `sourceFactIds` with no entry here was cut, not lost. */
  sourceFactsTruncated?: boolean;
}

/** One referencing memory in a reflect answer: the bank's own memories, never an authoritative page. */
export interface MemoryReflectMemory {
  id: string;
  text: string;
  type: string;
  context: string | null;
  occurredStart: string | null;
  occurredEnd: string | null;
  mentionedAt: string | null;
  documentId: string;
  metadata: Record<string, string>;
  tags: string[];
}

export interface MemoryReflectResponse {
  /** The answer, as markdown. */
  text: string;
  basedOn?: {
    memories: MemoryReflectMemory[];
    mentalModels: Array<{ id: string; text: string; context?: string | null }>;
    directives: Array<Pick<MemoryDirective, 'id' | 'name' | 'content'>>;
  };
  structuredOutput?: Record<string, unknown> | null;
  structuredOutputError?: string | null;
  usage?: MemoryTokenUsage;
}

export interface MemoryObservationSourceFact {
  id: string;
  text: string;
  quote: string;
}

/** One wording an observation has had; the first entry is the one it holds now. */
export interface MemoryObservationHistoryEntry {
  text: string;
  createdAt: string;
  sourceFacts: MemoryObservationSourceFact[];
}

export interface MemoryObservationHistoryResponse {
  items: MemoryObservationHistoryEntry[];
}

export interface MemoryObservationScopeListResponse {
  scopes: Array<{ tags: string[]; count: number }>;
  total: number;
  limit: number;
  offset: number;
}

/** How many rows a clear removed. */
export interface MemoryClearedResponse {
  deleted: number;
}

export interface MemoryConsolidationResponse {
  operationId: string;
  /** True when a pass already waiting was returned instead of a new one. */
  deduplicated: boolean;
}

export const MEMORY_MODEL_TRIGGER_MODES = ['full', 'delta'] as const;
export type MemoryModelTriggerMode = (typeof MEMORY_MODEL_TRIGGER_MODES)[number];

/** When a mental model refreshes itself, and what it reads when it does. */
export interface MemoryMentalModelTrigger {
  mode: MemoryModelTriggerMode;
  refreshAfterConsolidation: boolean;
  refreshCron: string | null;
  fullRefreshCron: string | null;
  minRefreshIntervalSeconds: number | null;
  factTypes: MemoryUnitKind[] | null;
  excludeMentalModels: boolean;
  excludeMentalModelIds: string[] | null;
  tagsMatch: MemoryTagsMatch | null;
  includeChunks: boolean | null;
  recallMaxTokens: number | null;
  recallChunksMaxTokens: number | null;
  reflectSearchObservationsMaxTokens: number | null;
  reflectSearchObservationsIncludeEntities: boolean | null;
  budget: MemoryReferenceBudget | null;
  responseSchema: Record<string, unknown> | null;
  keepTrace: boolean;
}

/** A named, bank-local saved reflect answer. Agent-written: render as plain text. */
export interface MemoryMentalModel {
  id: string;
  bankId: string;
  name: string;
  sourceQuery: string | null;
  content: string | null;
  tags: string[];
  maxTokens: number | null;
  trigger: MemoryMentalModelTrigger | null;
  lastRefreshedAt: string | null;
  lastMemorySeenAt: string | null;
  lastRefreshFailedAt: string | null;
  lastFullRefreshedAt: string | null;
  createdAt: string;
  /** Whether a memory in its scope was written since its last completed refresh. */
  isStale: boolean;
  /** The last reflect answer it was built from, in full detail. */
  reflectResponse: Record<string, unknown> | null;
}

export interface MemoryMentalModelListResponse {
  items: MemoryMentalModel[];
  total: number;
  limit: number;
  offset: number;
}

export interface MemoryMentalModelCreatedResponse {
  mentalModelId: string;
  operationId: string;
}

export interface MemoryMentalModelRefreshResponse {
  operationId: string;
  status: string;
}

export interface MemoryMentalModelHistoryEntry {
  previousContent: string | null;
  changedAt: string;
  kind?: string;
  outcome?: string;
  failureReason?: string;
  errorMessage?: string;
}

export interface MemoryMentalModelHistoryResponse {
  items: MemoryMentalModelHistoryEntry[];
}

/** A standing rule a reflect applies: always for an untagged one, by tag scope otherwise. */
export interface MemoryDirective {
  id: string;
  bankId: string;
  name: string;
  content: string;
  priority: number;
  isActive: boolean;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface MemoryDirectiveListResponse {
  items: MemoryDirective[];
  total: number;
  limit: number;
  offset: number;
}

export const MEMORY_OPERATION_STATUSES = ['pending', 'processing', 'completed', 'failed', 'cancelled', 'not_found'] as const;
export type MemoryOperationStatus = (typeof MEMORY_OPERATION_STATUSES)[number];

export interface MemoryOperation {
  id: string;
  operationId: string;
  operationType: string;
  itemsCount: number;
  status: MemoryOperationStatus;
  errorMessage: string | null;
  retryCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryOperationListResponse {
  bankId: string;
  total: number;
  limit: number;
  offset: number;
  operations: MemoryOperation[];
}

export interface MemoryOperationStatusResponse {
  operationId: string;
  status: MemoryOperationStatus;
  operationType?: string;
  createdAt?: string;
  updatedAt?: string;
  completedAt?: string | null;
  errorMessage?: string | null;
  retryCount?: number;
  resultMetadata?: Record<string, unknown> | null;
}

/** A bank's size and what is waiting on it (`GET …/stats`). */
export interface MemoryBankStats {
  bankId: string;
  totalNodes: number;
  totalDocuments: number;
  nodesByFactType: Record<string, number>;
  pendingOperations: number;
  failedOperations: number;
  lastMemoryWriteAt: string | null;
  pendingConsolidation: number;
  totalObservations: number;
  pausedMentalModels: number;
}
