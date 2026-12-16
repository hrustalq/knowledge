import { BadRequestException } from '@nestjs/common';
import type {
  MemoryBankProfile,
  MemoryBankSettings,
  MemoryBankStats,
  MemoryClearedResponse,
  MemoryConsolidationResponse,
  MemoryConsolidationStrategy,
  MemoryDirective,
  MemoryDirectiveListResponse,
  MemoryDisposition,
  MemoryMentalModel,
  MemoryMentalModelCreatedResponse,
  MemoryMentalModelHistoryResponse,
  MemoryMentalModelListResponse,
  MemoryMentalModelRefreshResponse,
  MemoryMentalModelTrigger,
  MemoryModelTriggerMode,
  MemoryObservationHistoryResponse,
  MemoryOperation,
  MemoryOperationListResponse,
  MemoryOperationStatus,
  MemoryOperationStatusResponse,
  MemoryRecallResponse,
  MemoryRecallResult,
  MemoryReflectMemory,
  MemoryReflectResponse,
  MemoryRetainResponse,
  MemoryUnitDetail,
} from '@knowledge/contracts';
import { t } from '../i18n/t.js';
import type { MemoryCaller } from './memory-access.service.js';
import type {
  CreateMemoryDirectiveDto,
  CreateMemoryModelDto,
  ListMemoryDirectivesQueryDto,
  ListMemoryModelsQueryDto,
  MemoryConsolidationScopeRuleDto,
  MemoryConsolidationStrategyDto,
  MemoryRecallDto,
  MemoryReflectDto,
  MemoryRetainDto,
  MemoryRetainItemDto,
  RefreshMemoryModelDto,
  UpdateMemoryBankSettingsDto,
  UpdateMemoryDirectiveDto,
  UpdateMemoryModelDto,
} from './memory-api.dto.js';
import type {
  CreateDirectiveDto,
  CreateMentalModelDto,
  ListDirectivesQueryDto,
  ListMentalModelsQueryDto,
  RefreshMentalModelDto,
  UpdateDirectiveDto,
  UpdateMentalModelDto,
} from './memory.dto.js';
import type { RetainRequest } from './memory-intake.service.js';
import type { MentalModelTrigger } from './memory-mental-models.js';
import type { RecallQuery } from './memory-recall.service.js';
import type { ReflectQuery } from './memory-reflect.service.js';
import type {
  BankConfigResponse,
  BankProfileResponse,
  BankStatsResponse,
  CancelOperationResponse,
  ConsolidationResponse,
  CreateMentalModelResponse,
  DirectiveListResponse,
  DirectiveResponse,
  MemoryUnitItem,
  MentalModelHistoryResponse,
  MentalModelListResponse,
  MentalModelResponse,
  OperationResponse,
  OperationStatusResponse,
  OperationsListResponse,
  RecallResponse,
  RecallResult,
  ReflectResponse,
  RetainResponse,
  TokenUsage,
} from './memory-wire.js';

/**
 * The seam between the native memory API (#1763) and the services the wire
 * routes also call: requests go in as the services read them, answers come
 * back in this platform's camelCase shapes. Nothing here touches the store.
 */

const DEFAULT_SOURCE_FACTS_TOKENS = 4096;

/**
 * Copy the keys of `source` whose value is set onto `target`. The explicit
 * form of an optional spread: a field the request left out stays out of the
 * service's input, so the service keeps what it stored.
 */
function copySet<T extends object>(target: T, source: { [K in keyof T]?: T[K] | undefined | null }): T {
  for (const key of Object.keys(source) as Array<keyof T>) {
    const value = source[key];
    if (value !== undefined) target[key] = value as T[keyof T];
  }
  return target;
}

// ---------------------------------------------------------------- requests

/** One retain item, in the keys `readRetainItems` reads. */
function retainItem(item: MemoryRetainItemDto): Record<string, unknown> {
  const row = copySet<Record<string, unknown>>(
    { content: item.content },
    {
      context: item.context,
      document_id: item.documentId,
      timestamp: item.timestamp,
      metadata: item.metadata,
      tags: item.tags,
      observation_scopes: item.observationScopes,
      update_mode: item.updateMode,
    },
  );
  if (item.entities !== undefined) {
    row.entities = item.entities.map((entity) =>
      copySet<Record<string, unknown>>({ text: entity.text }, { type: entity.type }),
    );
  }
  return row;
}

export function retainRequest(dto: MemoryRetainDto): RetainRequest {
  return copySet<RetainRequest>(
    { items: dto.items.map(retainItem) },
    { document_tags: dto.documentTags, async: dto.async, operation_id: dto.operationId },
  );
}

/** A recall request as `MemoryRecallService` reads it. `include.entities`/`chunks` are dropped by the milestone decision (#1762). */
export function recallQuery(dto: MemoryRecallDto, userId: string): RecallQuery {
  const window = dto.temporalWindow
    ? { start: new Date(dto.temporalWindow.start), end: new Date(dto.temporalWindow.end) }
    : undefined;
  if (window && window.start > window.end) throw new BadRequestException(t('error.memory.windowInvalid'));
  const query = copySet<RecallQuery>(
    { query: dto.query, entities: false, chunks: false, sourceFacts: null, userId },
    {
      types: dto.types,
      tags: dto.tags,
      tagsMatch: dto.tagsMatch,
      budget: dto.budget,
      maxTokens: dto.maxTokens,
      window,
      minScores: dto.minScores ? omitUnset(dto.minScores) : undefined,
      preferObservations: dto.preferObservations === true ? true : undefined,
    },
  );
  if (dto.prune === true) query.prune = true;
  if (dto.sourceFacts !== undefined) {
    query.sourceFacts = {
      maxTokens: dto.sourceFacts.maxTokens ?? DEFAULT_SOURCE_FACTS_TOKENS,
      perObservation: dto.sourceFacts.perObservation ?? -1,
    };
  }
  return query;
}

/** A min-scores object without the traits the request left out (a null trait means "no floor"). */
function omitUnset(scores: { semantic?: number | null; keyword?: number | null; reranker?: number | null; final?: number | null }): RecallQuery['minScores'] {
  return copySet<NonNullable<RecallQuery['minScores']>>(
    {},
    {
      semantic: scores.semantic ?? undefined,
      keyword: scores.keyword ?? undefined,
      reranker: scores.reranker ?? undefined,
      final: scores.final ?? undefined,
    },
  );
}

/** A reflect request as `MemoryReflectService` reads it. */
export function reflectQuery(dto: MemoryReflectDto, principal: Pick<MemoryCaller['principal'], 'userId' | 'locale'>): ReflectQuery {
  const query = copySet<ReflectQuery>(
    {
      query: dto.context?.trim() ? `${dto.query}\n\n${dto.context.trim()}` : dto.query,
      userId: principal.userId,
      locale: principal.locale,
    },
    {
      types: dto.factTypes,
      tags: dto.tags,
      tagsMatch: dto.tagsMatch,
      budget: dto.budget,
      maxTokens: dto.maxTokens,
      facts: dto.includeFacts,
      applyAllDirectives: dto.applyAllDirectives === true ? true : undefined,
      responseSchema: dto.responseSchema,
      excludeMentalModels: dto.excludeMentalModels === true ? true : undefined,
      excludeMentalModelIds: dto.excludeMentalModelIds,
    },
  );
  return query;
}

/** A native trigger patch in the service's own keys; a key left out is left as stored. */
export function triggerToWire(trigger: CreateMemoryModelDto['trigger']): MentalModelTrigger {
  if (!trigger) return {};
  return copySet<MentalModelTrigger>(
    {},
    {
      mode: trigger.mode,
      refresh_after_consolidation: trigger.refreshAfterConsolidation,
      refresh_cron: trigger.refreshCron,
      full_refresh_cron: trigger.fullRefreshCron,
      min_refresh_interval_seconds: trigger.minRefreshIntervalSeconds,
      fact_types: trigger.factTypes,
      exclude_mental_models: trigger.excludeMentalModels,
      exclude_mental_model_ids: trigger.excludeMentalModelIds,
      tags_match: trigger.tagsMatch,
      include_chunks: trigger.includeChunks,
      recall_max_tokens: trigger.recallMaxTokens,
      recall_chunks_max_tokens: trigger.recallChunksMaxTokens,
      reflect_search_observations_max_tokens: trigger.reflectSearchObservationsMaxTokens,
      reflect_search_observations_include_entities: trigger.reflectSearchObservationsIncludeEntities,
      budget: trigger.budget,
      response_schema: trigger.responseSchema,
      keep_trace: trigger.keepTrace,
    },
  );
}

export function createModelDto(dto: CreateMemoryModelDto): CreateMentalModelDto {
  return copySet<CreateMentalModelDto>(
    { name: dto.name, source_query: dto.sourceQuery },
    {
      id: dto.id,
      tags: dto.tags,
      max_tokens: dto.maxTokens,
      trigger: dto.trigger ? triggerToWire(dto.trigger) : undefined,
    },
  );
}

export function updateModelDto(dto: UpdateMemoryModelDto): UpdateMentalModelDto {
  return copySet<UpdateMentalModelDto>(
    {},
    {
      name: dto.name,
      source_query: dto.sourceQuery,
      tags: dto.tags,
      max_tokens: dto.maxTokens,
      trigger: dto.trigger === undefined ? undefined : triggerToWire(dto.trigger ?? {}),
    },
  );
}

export function listModelsQuery(dto: ListMemoryModelsQueryDto): ListMentalModelsQueryDto {
  return copySet<ListMentalModelsQueryDto>(
    {},
    {
      tags: dto.tags,
      tags_match: dto.tagsMatch,
      detail: dto.detail,
      limit: dto.limit,
      offset: dto.offset,
    },
  );
}

export function refreshModelDto(dto: RefreshMemoryModelDto): RefreshMentalModelDto {
  return dto.mode !== undefined ? { mode: dto.mode } : {};
}

export function createDirectiveDto(dto: CreateMemoryDirectiveDto): CreateDirectiveDto {
  return copySet<CreateDirectiveDto>(
    { name: dto.name, content: dto.content },
    { priority: dto.priority, is_active: dto.isActive, tags: dto.tags },
  );
}

export function updateDirectiveDto(dto: UpdateMemoryDirectiveDto): UpdateDirectiveDto {
  return copySet<UpdateDirectiveDto>(
    {},
    {
      name: dto.name,
      content: dto.content,
      priority: dto.priority,
      is_active: dto.isActive,
      tags: dto.tags,
    },
  );
}

export function listDirectivesQuery(dto: ListMemoryDirectivesQueryDto): ListDirectivesQueryDto {
  return copySet<ListDirectivesQueryDto>(
    {},
    {
      tags: dto.tags,
      tags_match: dto.tagsMatch,
      active_only: dto.activeOnly,
      limit: dto.limit,
      offset: dto.offset,
    },
  );
}

function scopeRuleToWire(rule: MemoryConsolidationScopeRuleDto): Record<string, unknown> {
  return copySet<Record<string, unknown>>({}, { tags: rule.tags, tags_match: rule.tagsMatch });
}

/** A native strategy in the stored (snake_case) shape `readStrategies` keeps and consolidation reads. */
function strategyToWire(strategy: MemoryConsolidationStrategyDto): Record<string, unknown> {
  const out = copySet<Record<string, unknown>>(
    {},
    {
      observations_mission: strategy.observationsMission,
      max_observations_per_scope: strategy.maxObservationsPerScope,
      consolidation_source_facts_max_tokens: strategy.consolidationSourceFactsMaxTokens,
      consolidation_source_facts_max_tokens_per_observation: strategy.consolidationSourceFactsMaxTokensPerObservation,
    },
  );
  if (strategy.scopes !== undefined) out.scopes = strategy.scopes.map(scopeRuleToWire);
  return out;
}

/** Native settings updates in the keys `readConfigUpdates` reads; only what the request named. */
export function settingsUpdates(dto: UpdateMemoryBankSettingsDto): Record<string, unknown> {
  const updates = copySet<Record<string, unknown>>(
    {},
    {
      enable_observations: dto.enableObservations,
      // A mission is text, never null: the service keeps '' for "none".
      reflect_mission: dto.reflectMission === undefined ? undefined : (dto.reflectMission ?? ''),
      observations_mission: dto.observationsMission,
      max_observations_per_scope: dto.maxObservationsPerScope,
      consolidation_source_facts_max_tokens: dto.consolidationSourceFactsMaxTokens,
      consolidation_source_facts_max_tokens_per_observation: dto.consolidationSourceFactsMaxTokensPerObservation,
    },
  );
  if (dto.consolidationStrategies !== undefined) {
    updates.consolidation_strategies =
      dto.consolidationStrategies === null
        ? null
        : dto.consolidationStrategies.map(strategyToWire);
  }
  if (dto.disposition !== undefined) {
    updates.disposition_skepticism = dto.disposition.skepticism;
    updates.disposition_literalism = dto.disposition.literalism;
    updates.disposition_empathy = dto.disposition.empathy;
  }
  return updates;
}

// ---------------------------------------------------------------- responses

function dispositionOf(disposition: MemoryDisposition): MemoryDisposition {
  return { skepticism: disposition.skepticism, literalism: disposition.literalism, empathy: disposition.empathy };
}

export function bankProfile(res: BankProfileResponse): MemoryBankProfile {
  return { bankId: res.bank_id, name: res.name, mission: res.mission, disposition: dispositionOf(res.disposition) };
}

/** A stored consolidation strategy in native keys; unset fields stay out so the bank's own apply. */
function strategyToNative(value: unknown): MemoryConsolidationStrategy {
  const s = (value ?? {}) as Record<string, unknown>;
  const out: MemoryConsolidationStrategy = {};
  if (Array.isArray(s.scopes)) {
    out.scopes = (s.scopes as Array<Record<string, unknown>>).map((rule) =>
      copySet<{ tags?: string[]; tagsMatch?: 'all' | 'exact' }>(
        {},
        {
          tags: Array.isArray(rule.tags) ? (rule.tags as string[]) : undefined,
          tagsMatch: rule.tags_match === 'all' || rule.tags_match === 'exact' ? rule.tags_match : undefined,
        },
      ),
    );
  }
  if (typeof s.observations_mission === 'string') out.observationsMission = s.observations_mission;
  if (typeof s.max_observations_per_scope === 'number') out.maxObservationsPerScope = s.max_observations_per_scope;
  if (typeof s.consolidation_source_facts_max_tokens === 'number') {
    out.consolidationSourceFactsMaxTokens = s.consolidation_source_facts_max_tokens;
  }
  if (typeof s.consolidation_source_facts_max_tokens_per_observation === 'number') {
    out.consolidationSourceFactsMaxTokensPerObservation = s.consolidation_source_facts_max_tokens_per_observation;
  }
  return out;
}

export function bankSettings(res: BankConfigResponse): MemoryBankSettings {
  const config = res.config;
  return {
    bankId: res.bank_id,
    enableObservations: config.enable_observations === true,
    reflectMission: typeof config.reflect_mission === 'string' ? config.reflect_mission : '',
    observationsMission: typeof config.observations_mission === 'string' ? config.observations_mission : '',
    maxObservationsPerScope: typeof config.max_observations_per_scope === 'number' ? config.max_observations_per_scope : -1,
    consolidationSourceFactsMaxTokens:
      typeof config.consolidation_source_facts_max_tokens === 'number' ? config.consolidation_source_facts_max_tokens : -1,
    consolidationSourceFactsMaxTokensPerObservation:
      typeof config.consolidation_source_facts_max_tokens_per_observation === 'number'
        ? config.consolidation_source_facts_max_tokens_per_observation
        : -1,
    consolidationStrategies: Array.isArray(config.consolidation_strategies)
      ? config.consolidation_strategies.map(strategyToNative)
      : [],
    disposition: {
      skepticism: Number(config.disposition_skepticism ?? 3),
      literalism: Number(config.disposition_literalism ?? 3),
      empathy: Number(config.disposition_empathy ?? 3),
    },
  };
}

function usageOf(usage: TokenUsage): { inputTokens: number; outputTokens: number; totalTokens: number } {
  return { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, totalTokens: usage.total_tokens };
}

export function retainResponse(res: RetainResponse): MemoryRetainResponse {
  return {
    bankId: res.bank_id,
    itemsCount: res.items_count,
    async: res.async,
    operationId: res.operation_id ?? null,
  };
}

function recallResult(res: RecallResult): MemoryRecallResult {
  return copySet<MemoryRecallResult>(
    {
      id: res.id,
      text: res.text,
      type: res.type,
      entities: res.entities,
      context: res.context,
      occurredStart: res.occurred_start,
      occurredEnd: res.occurred_end,
      mentionedAt: res.mentioned_at,
      documentId: res.document_id,
      metadata: res.metadata,
      tags: res.tags,
      sourceFactIds: res.source_fact_ids,
    },
    { scores: res.scores },
  );
}

export function recallResponse(res: RecallResponse): MemoryRecallResponse {
  const out: MemoryRecallResponse = { results: res.results.map(recallResult) };
  if (res.source_facts) {
    out.sourceFacts = Object.fromEntries(
      Object.entries(res.source_facts).map(([id, fact]) => [id, recallResult(fact)]),
    );
  }
  if (res.source_facts_truncated !== undefined) out.sourceFactsTruncated = res.source_facts_truncated;
  return out;
}

/** The memories a reflect answer was written from, in the native shape (no scores, no entity list). */
function reflectMemory(res: Omit<RecallResult, 'entities' | 'source_fact_ids' | 'scores'>): MemoryReflectMemory {
  return {
    id: res.id,
    text: res.text,
    type: res.type,
    context: res.context,
    occurredStart: res.occurred_start,
    occurredEnd: res.occurred_end,
    mentionedAt: res.mentioned_at,
    documentId: res.document_id,
    metadata: res.metadata,
    tags: res.tags,
  };
}

export function reflectResponse(res: ReflectResponse): MemoryReflectResponse {
  const out: MemoryReflectResponse = { text: res.text };
  if (res.based_on) {
    out.basedOn = {
      memories: res.based_on.memories.map(reflectMemory),
      mentalModels: res.based_on.mental_models,
      directives: res.based_on.directives.map((d) => ({ id: d.id, name: d.name, content: d.content })),
    };
  }
  if (res.structured_output !== undefined) out.structuredOutput = res.structured_output;
  if (res.structured_output_error !== undefined) out.structuredOutputError = res.structured_output_error;
  if (res.usage) out.usage = usageOf(res.usage);
  return out;
}

export function unitDetail(res: MemoryUnitItem & { type: string }): MemoryUnitDetail {
  return {
    id: res.id,
    type: res.type,
    text: res.text,
    context: res.context === '' ? null : res.context,
    documentId: res.document_id,
    tags: res.tags,
    entities: res.entities
      ? res.entities
          .split(',')
          .map((name) => name.trim())
          .filter(Boolean)
      : [],
    sourceMemoryIds: res.source_memory_ids,
    proofCount: res.proof_count,
    metadata: res.metadata,
    occurredStart: res.occurred_start,
    occurredEnd: res.occurred_end,
    mentionedAt: res.mentioned_at,
    updatedAt: res.updated_at,
  };
}

export function observationHistory(
  res: Array<{ text: string; created_at: string; source_facts: Array<{ id: string; text: string; quote: string }> }>,
): MemoryObservationHistoryResponse {
  return {
    items: res.map((entry) => ({ text: entry.text, createdAt: entry.created_at, sourceFacts: entry.source_facts })),
  };
}

export function cleared(deleted: number): MemoryClearedResponse {
  return { deleted };
}

export function consolidation(res: ConsolidationResponse): MemoryConsolidationResponse {
  return { operationId: res.operation_id, deduplicated: res.deduplicated };
}

const TRIGGER_MODES: MemoryModelTriggerMode[] = ['full', 'delta'];

/** A stored trigger, defaults included, in native keys. */
export function triggerToNative(trigger: Required<MentalModelTrigger>): MemoryMentalModelTrigger {
  return {
    mode: TRIGGER_MODES.includes(trigger.mode as MemoryModelTriggerMode) ? (trigger.mode as MemoryModelTriggerMode) : 'full',
    refreshAfterConsolidation: trigger.refresh_after_consolidation === true,
    refreshCron: trigger.refresh_cron ?? null,
    fullRefreshCron: trigger.full_refresh_cron ?? null,
    minRefreshIntervalSeconds: trigger.min_refresh_interval_seconds ?? null,
    factTypes: trigger.fact_types ?? null,
    excludeMentalModels: trigger.exclude_mental_models === true,
    excludeMentalModelIds: trigger.exclude_mental_model_ids ?? null,
    tagsMatch: trigger.tags_match ?? null,
    includeChunks: trigger.include_chunks ?? null,
    recallMaxTokens: trigger.recall_max_tokens ?? null,
    recallChunksMaxTokens: trigger.recall_chunks_max_tokens ?? null,
    reflectSearchObservationsMaxTokens: trigger.reflect_search_observations_max_tokens ?? null,
    reflectSearchObservationsIncludeEntities: trigger.reflect_search_observations_include_entities ?? null,
    budget: trigger.budget ?? null,
    responseSchema: trigger.response_schema ?? null,
    keepTrace: trigger.keep_trace === true,
  };
}

export function mentalModel(res: MentalModelResponse): MemoryMentalModel {
  return {
    id: res.id,
    bankId: res.bank_id,
    name: res.name,
    sourceQuery: res.source_query ?? null,
    content: res.content ?? null,
    tags: res.tags,
    maxTokens: res.max_tokens ?? null,
    trigger: res.trigger ? triggerToNative(res.trigger) : null,
    lastRefreshedAt: res.last_refreshed_at,
    lastMemorySeenAt: res.last_memory_seen_at,
    lastRefreshFailedAt: res.last_refresh_failed_at,
    lastFullRefreshedAt: res.last_full_refreshed_at,
    createdAt: res.created_at,
    isStale: res.is_stale,
    reflectResponse: res.reflect_response ?? null,
  };
}

export function mentalModelList(res: MentalModelListResponse): MemoryMentalModelListResponse {
  return { items: res.items.map(mentalModel), total: res.total, limit: res.limit, offset: res.offset };
}

export function mentalModelCreated(res: CreateMentalModelResponse): MemoryMentalModelCreatedResponse {
  return { mentalModelId: res.mental_model_id, operationId: res.operation_id };
}

export function mentalModelRefresh(res: { operation_id: string; status: string }): MemoryMentalModelRefreshResponse {
  return { operationId: res.operation_id, status: res.status };
}

export function mentalModelHistory(res: MentalModelHistoryResponse[]): MemoryMentalModelHistoryResponse {
  return {
    items: res.map((entry) =>
      copySet<MemoryMentalModelHistoryResponse['items'][number]>(
        { previousContent: entry.previous_content, changedAt: entry.changed_at },
        {
          kind: entry.kind,
          outcome: entry.outcome,
          failureReason: entry.failure_reason,
          errorMessage: entry.error_message,
        },
      ),
    ),
  };
}

export function directive(res: DirectiveResponse): MemoryDirective {
  return {
    id: res.id,
    bankId: res.bank_id,
    name: res.name,
    content: res.content,
    priority: res.priority,
    isActive: res.is_active,
    tags: res.tags,
    createdAt: res.created_at,
    updatedAt: res.updated_at,
  };
}

export function directiveList(res: DirectiveListResponse): MemoryDirectiveListResponse {
  return { items: res.items.map(directive), total: res.total, limit: res.limit, offset: res.offset };
}

const OPERATION_STATUSES: MemoryOperationStatus[] = ['pending', 'processing', 'completed', 'failed', 'cancelled', 'not_found'];

const operationStatus = (status: string): MemoryOperationStatus =>
  OPERATION_STATUSES.includes(status as MemoryOperationStatus) ? (status as MemoryOperationStatus) : 'not_found';

export function operation(res: OperationResponse): MemoryOperation {
  return {
    id: res.id,
    operationId: res.operation_id,
    operationType: res.operation_type,
    itemsCount: res.items_count,
    status: operationStatus(res.status),
    errorMessage: res.error_message,
    retryCount: res.retry_count,
    createdAt: res.created_at,
    updatedAt: res.updated_at,
  };
}

export function operationList(res: OperationsListResponse): MemoryOperationListResponse {
  return {
    bankId: res.bank_id,
    total: res.total,
    limit: res.limit,
    offset: res.offset,
    operations: res.operations.map(operation),
  };
}

export function operationStatusResponse(res: OperationStatusResponse): MemoryOperationStatusResponse {
  return copySet<MemoryOperationStatusResponse>(
    { operationId: res.operation_id, status: operationStatus(res.status) },
    {
      operationType: res.operation_type,
      createdAt: res.created_at,
      updatedAt: res.updated_at,
      completedAt: res.completed_at,
      errorMessage: res.error_message,
      retryCount: res.retry_count,
      resultMetadata: res.result_metadata,
    },
  );
}

export function operationCancelled(res: CancelOperationResponse): MemoryOperationStatusResponse {
  return { operationId: res.operation_id, status: 'cancelled' };
}

export function bankStats(res: BankStatsResponse): MemoryBankStats {
  return {
    bankId: res.bank_id,
    totalNodes: res.total_nodes,
    totalDocuments: res.total_documents,
    nodesByFactType: res.nodes_by_fact_type,
    pendingOperations: res.pending_operations,
    failedOperations: res.failed_operations,
    lastMemoryWriteAt: res.last_memory_write_at,
    pendingConsolidation: res.pending_consolidation,
    totalObservations: res.total_observations,
    pausedMentalModels: res.paused_mental_models,
  };
}
