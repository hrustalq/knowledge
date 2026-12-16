import type { MemoryOperationStatus } from '@knowledge/contracts';
import type { MentalModelTrigger } from './memory-mental-models.js';

/**
 * Service-side shapes of memory (#986): what `MemoryBanksService`,
 * `MemoryUnitsService`, `MemoryRecallService`, `MemoryReflectService`,
 * `MemoryMentalModelsService`, `MemoryOperationsService`,
 * `MemoryDirectivesService` and `MemoryIntakeService` hand each other, and the
 * inputs they read. `memory-api.map.ts` translates them into the native shapes
 * `@knowledge/contracts` publishes.
 */

export interface Disposition {
  skepticism: number;
  literalism: number;
  empathy: number;
}

export const DEFAULT_DISPOSITION: Disposition = {
  skepticism: 3,
  literalism: 3,
  empathy: 3,
};

export interface BankProfileResponse {
  bank_id: string;
  name: string;
  mission: string;
  disposition: Disposition;
}

export interface BankConfigResponse {
  bank_id: string;
  config: Record<string, unknown>;
  overrides: Record<string, unknown>;
}

export interface DeleteResponse {
  success: boolean;
  message: string | null;
  deleted_count: number | null;
}

export interface DirectiveResponse {
  id: string;
  bank_id: string;
  name: string;
  content: string;
  priority: number;
  is_active: boolean;
  tags: string[];
  created_at: string;
  updated_at: string;
}

export interface DirectiveListResponse {
  items: DirectiveResponse[];
  total: number;
  limit: number;
  offset: number;
}

export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
}

export interface RetainResponse {
  success: boolean;
  bank_id: string;
  items_count: number;
  async: boolean;
  operation_id?: string | null;
  usage?: TokenUsage | null;
}

/** `MemoryUnitListItem`, and what `GET …/memories/{id}` answers with (plus `type`). */
export interface MemoryUnitItem {
  id: string;
  text: string;
  context: string;
  document_id: string;
  mentioned_at: string | null;
  occurred_start: string | null;
  occurred_end: string | null;
  proof_count: number;
  tags: string[];
  metadata: Record<string, unknown>;
  updated_at: string;
  source_memory_ids: string[];
}

export interface BankStatsResponse {
  bank_id: string;
  total_nodes: number;
  total_documents: number;
  nodes_by_fact_type: Record<string, number>;
  pending_operations: number;
  failed_operations: number;
  last_memory_write_at: string | null;
  pending_consolidation: number;
  total_observations: number;
  paused_mental_models: number;
}

export interface RecallResult {
  id: string;
  text: string;
  type: string;
  context: string | null;
  occurred_start: string | null;
  occurred_end: string | null;
  mentioned_at: string | null;
  document_id: string;
  metadata: Record<string, string>;
  tags: string[];
  source_fact_ids: string[];
  /** What was computed for this result; a leg that did not surface it is left out. Absent on a source fact. */
  scores?: { final: number; reranker?: number; semantic?: number; keyword?: number };
}

export interface RecallResponse {
  results: RecallResult[];
  /** `include.source_facts`: the facts the returned observations stand on, by id, within their token budget. */
  source_facts?: Record<string, RecallResult>;
  /** True when that budget cut the map short: an id in `source_fact_ids` with no entry here was cut, not lost. */
  source_facts_truncated?: boolean;
}

/** `POST …/consolidate`: the operation that runs the pass. */
export interface ConsolidationResponse {
  operation_id: string;
  /** True when a pass already waiting was returned instead of a new one. */
  deduplicated: boolean;
}

export interface OperationResponse {
  id: string;
  operation_id: string;
  operation_type: string;
  items_count: number;
  status: MemoryOperationStatus;
  created_at: string;
  updated_at: string;
  error_message: string | null;
  retry_count: number;
}

export interface OperationsListResponse {
  bank_id: string;
  total: number;
  limit: number;
  offset: number;
  operations: OperationResponse[];
}

export interface OperationStatusResponse {
  operation_id: string;
  status: MemoryOperationStatus;
  operation_type?: string;
  created_at?: string;
  updated_at?: string;
  completed_at?: string | null;
  error_message?: string | null;
  retry_count?: number;
  result_metadata?: Record<string, unknown> | null;
}

export interface CancelOperationResponse {
  success: boolean;
  message: string;
  operation_id: string;
}

export interface CreateMentalModelResponse {
  mental_model_id: string;
  operation_id: string;
}

export interface MentalModelResponse {
  id: string;
  bank_id: string;
  name: string;
  source_query?: string | null;
  content?: string | null;
  tags: string[];
  max_tokens?: number | null;
  trigger?: Required<MentalModelTrigger> | null;
  last_refreshed_at: string | null;
  last_memory_seen_at: string | null;
  last_refresh_failed_at: string | null;
  last_full_refreshed_at: string | null;
  created_at: string;
  reflect_response?: Record<string, unknown> | null;
  is_stale: boolean;
}

export interface MentalModelListResponse {
  items: MentalModelResponse[];
  total: number;
  limit: number;
  offset: number;
}

export interface MentalModelHistoryResponse {
  previous_content: string | null;
  changed_at: string;
  kind?: string;
  outcome?: string;
  failure_reason?: string;
  error_message?: string;
}

export interface ReflectMentalModel {
  id: string;
  text: string;
  context?: string | null;
}

export interface ReflectResponse {
  /** The answer, as markdown. */
  text: string;
  based_on?: {
    memories: Array<Omit<RecallResult, 'source_fact_ids' | 'scores'>>;
    mental_models: ReflectMentalModel[];
    directives: Array<Pick<DirectiveResponse, 'id' | 'name' | 'content'>>;
  };
  structured_output?: Record<string, unknown> | null;
  structured_output_error?: string | null;
  usage?: TokenUsage;
  /** Additional recall calls the reflector made after the mandatory initial retrieval. */
  trace?: unknown[];
  /** Internal refresh channel: parsed operations against the delta document. */
  delta_operations?: unknown[];
}

// ---------------------------------------------------------------- service inputs

export interface CreateDirectiveDto {
  name: string;
  content: string;
  priority?: number;
  is_active?: boolean;
  tags?: string[];
}

export interface UpdateDirectiveDto {
  name?: string;
  content?: string;
  priority?: number;
  is_active?: boolean;
  tags?: string[];
}

export interface ListDirectivesQueryDto {
  tags?: string[];
  tags_match?: 'any' | 'all' | 'any_strict' | 'all_strict' | 'exact';
  active_only?: boolean;
  limit?: number;
  offset?: number;
}

export interface CreateMentalModelDto {
  id?: string;
  name: string;
  source_query: string;
  tags?: string[];
  max_tokens?: number;
  trigger?: MentalModelTrigger;
}

export interface UpdateMentalModelDto {
  name?: string;
  source_query?: string;
  tags?: string[];
  max_tokens?: number | null;
  trigger?: Partial<MentalModelTrigger> | null;
}

export interface ListMentalModelsQueryDto {
  tags?: string[];
  tags_match?: 'any' | 'all' | 'any_strict' | 'all_strict' | 'exact';
  detail?: 'metadata' | 'content' | 'full';
  limit?: number;
  offset?: number;
}

export interface RefreshMentalModelDto {
  mode?: 'full';
}

export interface BankPatch {
  name?: string | null;
  mission?: string | null;
  disposition?: Partial<Disposition>;
}
