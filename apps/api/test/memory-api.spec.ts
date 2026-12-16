import { BadRequestException, NotFoundException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import {
  bankProfile,
  bankSettings,
  bankStats,
  consolidation,
  createDirectiveDto,
  createModelDto,
  directive,
  directiveList,
  listDirectivesQuery,
  mentalModel,
  mentalModelHistory,
  observationHistory,
  operationList,
  operationStatusResponse,
  recallQuery,
  recallResponse,
  reflectQuery,
  reflectResponse,
  retainRequest,
  retainResponse,
  settingsUpdates,
  triggerToNative,
  triggerToWire,
  unitDetail,
  updateModelDto,
} from '../src/memory/memory-api.map.js';
import { MemoryApiService } from '../src/memory/memory-api.service.js';
import type { Principal } from '../src/auth/principal.js';

/**
 * #1763 — the native memory API, `/v1/memory/banks/:id/…`: the mapping of
 * native camelCase requests and answers onto the services the Hindsight wire
 * also calls, and each route's delegation. The store-level behaviour is the
 * services' own and is pinned by their specs and `memory-native.e2e-spec.ts`.
 */

const BANK = { id: 'bank-row', workspaceId: 'ws-1', bankId: 'mine', name: 'mine', mission: '', projectId: null } as never;
const WS = '11111111-1111-4111-8111-111111111111';
const principal = { userId: 'u1', locale: 'en' } as Principal;

describe('native memory API: requests (#1763)', () => {
  it('retain: maps camelCase items to the keys readRetainItems reads, leaving out what was not sent', () => {
    const request = retainRequest({
      items: [
        {
          content: 'Alice owns billing',
          context: 'standup',
          documentId: 'doc-1',
          timestamp: '2026-01-01T00:00:00Z',
          metadata: { source: 'chat' },
          entities: [{ text: 'Alice', type: 'person' }, { text: 'billing' }],
          tags: ['team:core'],
          observationScopes: 'per_tag',
          updateMode: 'append',
        },
        { content: 'just text' },
      ],
      documentTags: ['release'],
      async: true,
      operationId: '22222222-2222-4222-8222-222222222222',
    });
    expect(request).toEqual({
      items: [
        {
          content: 'Alice owns billing',
          context: 'standup',
          document_id: 'doc-1',
          timestamp: '2026-01-01T00:00:00Z',
          metadata: { source: 'chat' },
          entities: [{ text: 'Alice', type: 'person' }, { text: 'billing' }],
          tags: ['team:core'],
          observation_scopes: 'per_tag',
          update_mode: 'append',
        },
        { content: 'just text' },
      ],
      document_tags: ['release'],
      async: true,
      operation_id: '22222222-2222-4222-8222-222222222222',
    });
  });

  it('recall: reads the native body into a RecallQuery, with the source-facts budget defaulted and entities/chunks off', () => {
    const query = recallQuery(
      {
        query: 'What does Alice do?',
        types: ['world', 'observation'],
        tags: ['team:core'],
        tagsMatch: 'all',
        budget: 'high',
        maxTokens: 1024,
        temporalWindow: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' },
        minScores: { semantic: 0.4, reranker: null },
        prune: true,
        preferObservations: true,
      },
      'u1',
    );
    expect(query).toMatchObject({
      query: 'What does Alice do?',
      types: ['world', 'observation'],
      tags: ['team:core'],
      tagsMatch: 'all',
      budget: 'high',
      maxTokens: 1024,
      minScores: { semantic: 0.4 },
      prune: true,
      preferObservations: true,
      entities: false,
      chunks: false,
      userId: 'u1',
    });
    expect(query.window).toEqual({ start: new Date('2026-01-01T00:00:00Z'), end: new Date('2026-02-01T00:00:00Z') });
    expect(query.sourceFacts).toBeNull();

    expect(recallQuery({ query: 'x', sourceFacts: {} }, 'u1').sourceFacts).toEqual({ maxTokens: 4096, perObservation: -1 });
    expect(recallQuery({ query: 'x', sourceFacts: { maxTokens: 100, perObservation: 10 } }, 'u1').sourceFacts).toEqual({
      maxTokens: 100,
      perObservation: 10,
    });
  });

  it('recall: refuses a time window whose start is after its end', () => {
    expect(() =>
      recallQuery({ query: 'x', temporalWindow: { start: '2026-02-01T00:00:00Z', end: '2026-01-01T00:00:00Z' } }, 'u1'),
    ).toThrow(BadRequestException);
  });

  it('reflect: appends context to the query and maps the native options', () => {
    const query = reflectQuery(
      {
        query: 'What does Alice do?',
        context: '  asked in standup ',
        factTypes: ['world'],
        includeFacts: true,
        applyAllDirectives: true,
        responseSchema: { type: 'object', properties: { role: { type: 'string' } } },
        excludeMentalModels: true,
        excludeMentalModelIds: ['m1'],
      },
      principal,
    );
    expect(query).toMatchObject({
      query: 'What does Alice do?\n\nasked in standup',
      types: ['world'],
      facts: true,
      applyAllDirectives: true,
      excludeMentalModels: true,
      excludeMentalModelIds: ['m1'],
      userId: 'u1',
      locale: 'en',
    });
    expect(query.responseSchema).toBeTruthy();
    expect(reflectQuery({ query: 'q' }, principal)).not.toHaveProperty('facts');
  });

  it('mental models: maps the native trigger and body both ways', () => {
    const wire = createModelDto({
      name: 'Billing ownership',
      sourceQuery: 'Who owns billing?',
      tags: ['billing'],
      maxTokens: 2048,
      trigger: { mode: 'delta', refreshCron: '0 3 * * *', minRefreshIntervalSeconds: 600, tagsMatch: 'all', keepTrace: true },
    });
    expect(wire).toEqual({
      name: 'Billing ownership',
      source_query: 'Who owns billing?',
      tags: ['billing'],
      max_tokens: 2048,
      trigger: {
        mode: 'delta',
        refresh_cron: '0 3 * * *',
        min_refresh_interval_seconds: 600,
        tags_match: 'all',
        keep_trace: true,
      },
    });
    expect(updateModelDto({ sourceQuery: 'Who really owns billing?', trigger: null })).toEqual({
      source_query: 'Who really owns billing?',
      trigger: {},
    });
    expect(updateModelDto({})).toEqual({});

    const stored = triggerToNative({
      ...(triggerToWire({ mode: 'full' }) as never),
      mode: 'full',
      refresh_after_consolidation: true,
      refresh_cron: null,
      full_refresh_cron: null,
      min_refresh_interval_seconds: null,
      fact_types: null,
      exclude_mental_models: false,
      exclude_mental_model_ids: null,
      tags_match: null,
      tag_groups: null,
      include_chunks: null,
      recall_max_tokens: null,
      recall_chunks_max_tokens: null,
      reflect_search_observations_max_tokens: null,
      reflect_search_observations_include_entities: null,
      budget: null,
      response_schema: null,
      keep_trace: false,
    } as never);
    expect(stored).toMatchObject({ mode: 'full', refreshAfterConsolidation: true, keepTrace: false, tagsMatch: null });
  });

  it('directives: maps the native body and list query, dropping an inactive flag that was not sent', () => {
    expect(
      createDirectiveDto({ name: 'One sentence', content: 'Answer in one sentence.', priority: 5, tags: ['billing'] }),
    ).toEqual({ name: 'One sentence', content: 'Answer in one sentence.', priority: 5, tags: ['billing'] });
    expect(listDirectivesQuery({ tags: ['billing'], activeOnly: true, limit: 10 })).toEqual({
      tags: ['billing'],
      active_only: true,
      limit: 10,
    });
  });

  it('settings: maps native keys to the stored ones, strategies included, and back', () => {
    const updates = settingsUpdates({
      enableObservations: false,
      reflectMission: 'Remember who does what',
      observationsMission: null,
      maxObservationsPerScope: 12,
      consolidationSourceFactsMaxTokens: -1,
      consolidationStrategies: [
        { scopes: [{ tags: ['team:*'], tagsMatch: 'exact' }], observationsMission: 'Team only', maxObservationsPerScope: 3 },
      ],
      disposition: { skepticism: 5, literalism: 1, empathy: 2 },
    });
    expect(updates).toEqual({
      enable_observations: false,
      reflect_mission: 'Remember who does what',
      observations_mission: null,
      max_observations_per_scope: 12,
      consolidation_source_facts_max_tokens: -1,
      consolidation_strategies: [
        {
          observations_mission: 'Team only',
          max_observations_per_scope: 3,
          scopes: [{ tags: ['team:*'], tags_match: 'exact' }],
        },
      ],
      disposition_skepticism: 5,
      disposition_literalism: 1,
      disposition_empathy: 2,
    });
    // A null reflect mission is stored as '' — the service keeps text, never null.
    expect(settingsUpdates({ reflectMission: null })).toEqual({ reflect_mission: '' });
    expect(settingsUpdates({ consolidationStrategies: null })).toEqual({ consolidation_strategies: null });

    expect(
      bankSettings({
        bank_id: 'mine',
        config: {
          enable_observations: true,
          reflect_mission: 'Remember who does what',
          observations_mission: 'Consolidate only',
          max_observations_per_scope: 12,
          consolidation_source_facts_max_tokens: -1,
          consolidation_source_facts_max_tokens_per_observation: 50,
          consolidation_strategies: [
            { scopes: [{ tags: ['team:*'], tags_match: 'exact' }], observations_mission: 'Team only', max_observations_per_scope: 3 },
          ],
          disposition_skepticism: 5,
          disposition_literalism: 1,
          disposition_empathy: 2,
        },
        overrides: {},
      }),
    ).toEqual({
      bankId: 'mine',
      enableObservations: true,
      reflectMission: 'Remember who does what',
      observationsMission: 'Consolidate only',
      maxObservationsPerScope: 12,
      consolidationSourceFactsMaxTokens: -1,
      consolidationSourceFactsMaxTokensPerObservation: 50,
      consolidationStrategies: [
        { scopes: [{ tags: ['team:*'], tagsMatch: 'exact' }], observationsMission: 'Team only', maxObservationsPerScope: 3 },
      ],
      disposition: { skepticism: 5, literalism: 1, empathy: 2 },
    });
  });
});

describe('native memory API: answers (#1763)', () => {
  it('retain, recall and reflect answer in camelCase, dropping what the milestone dropped', () => {
    expect(retainResponse({ success: true, bank_id: 'mine', items_count: 2, async: true, operation_id: 'op-1' })).toEqual({
      bankId: 'mine',
      itemsCount: 2,
      async: true,
      operationId: 'op-1',
    });
    expect(retainResponse({ success: true, bank_id: 'mine', items_count: 1, async: false })).toMatchObject({ operationId: null });

    const recall = recallResponse({
      results: [
        {
          id: 'u1',
          text: 'Alice owns billing',
          type: 'world',
          entities: ['Alice'],
          context: null,
          occurred_start: null,
          occurred_end: null,
          mentioned_at: null,
          document_id: 'doc',
          metadata: { source: 'chat' },
          chunk_id: null,
          tags: ['team:core'],
          source_fact_ids: [],
          scores: { final: 0.9, semantic: 0.8 },
        },
      ],
      entities: { Alice: { entity_id: 'e1', canonical_name: 'Alice', observations: [] } },
      source_facts_truncated: true,
    });
    expect(recall).toEqual({
      results: [
        {
          id: 'u1',
          text: 'Alice owns billing',
          type: 'world',
          entities: ['Alice'],
          context: null,
          occurredStart: null,
          occurredEnd: null,
          mentionedAt: null,
          documentId: 'doc',
          metadata: { source: 'chat' },
          tags: ['team:core'],
          sourceFactIds: [],
          scores: { final: 0.9, semantic: 0.8 },
        },
      ],
      sourceFactsTruncated: true,
    });
    expect(recall).not.toHaveProperty('entities');

    const reflect = reflectResponse({
      text: 'Alice owns billing.',
      based_on: {
        memories: [
          {
            id: 'u1',
            text: 'Alice owns billing',
            type: 'world',
            context: null,
            occurred_start: null,
            occurred_end: null,
            mentioned_at: null,
            document_id: 'doc',
            metadata: {},
            chunk_id: null,
            tags: [],
          },
        ],
        mental_models: [{ id: 'm1', text: 'Billing model' }],
        directives: [{ id: 'd1', name: 'Tone', content: 'Be brief.' }],
      },
      structured_output: { role: 'owner' },
      usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
    });
    expect(reflect).toEqual({
      text: 'Alice owns billing.',
      basedOn: {
        memories: [
          {
            id: 'u1',
            text: 'Alice owns billing',
            type: 'world',
            context: null,
            occurredStart: null,
            occurredEnd: null,
            mentionedAt: null,
            documentId: 'doc',
            metadata: {},
            tags: [],
          },
        ],
        mentalModels: [{ id: 'm1', text: 'Billing model' }],
        directives: [{ id: 'd1', name: 'Tone', content: 'Be brief.' }],
      },
      structuredOutput: { role: 'owner' },
      usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
    });
  });

  it('maps one memory, its observation history, a mental model, a directive and an operation', () => {
    expect(
      unitDetail({
        id: 'u1',
        type: 'observation',
        text: 'Alice owns billing',
        context: '',
        date: '',
        fact_type: 'world',
        document_id: 'doc',
        mentioned_at: null,
        occurred_start: null,
        occurred_end: null,
        entities: 'Alice, billing',
        chunk_id: null,
        proof_count: 2,
        tags: [],
        metadata: {},
        state: 'valid',
        updated_at: '2026-01-02T00:00:00.000Z',
        source_memory_ids: ['f1', 'f2'],
      }),
    ).toEqual({
      id: 'u1',
      type: 'observation',
      text: 'Alice owns billing',
      context: null,
      documentId: 'doc',
      tags: [],
      entities: ['Alice', 'billing'],
      sourceMemoryIds: ['f1', 'f2'],
      proofCount: 2,
      metadata: {},
      occurredStart: null,
      occurredEnd: null,
      mentionedAt: null,
      updatedAt: '2026-01-02T00:00:00.000Z',
    });

    expect(
      observationHistory([{ text: 'Alice owns billing', created_at: '2026-01-02T00:00:00.000Z', source_facts: [] }]),
    ).toEqual({ items: [{ text: 'Alice owns billing', createdAt: '2026-01-02T00:00:00.000Z', sourceFacts: [] }] });

    expect(
      mentalModel({
        id: 'm1',
        bank_id: 'mine',
        name: 'Billing ownership',
        source_query: 'Who owns billing?',
        content: 'Alice does.',
        tags: ['billing'],
        max_tokens: 4096,
        trigger: triggerToNative({} as never),
        last_refreshed_at: null,
        last_memory_seen_at: null,
        last_refresh_failed_at: null,
        last_full_refreshed_at: null,
        created_at: '2026-01-02T00:00:00.000Z',
        is_page: false,
        is_knowledge_page: false,
        is_stale: true,
      }),
    ).toMatchObject({
      id: 'm1',
      bankId: 'mine',
      sourceQuery: 'Who owns billing?',
      content: 'Alice does.',
      isStale: true,
      reflectResponse: null,
    });

    expect(
      mentalModelHistory([
        { previous_content: 'Before', changed_at: '2026-01-02T00:00:00.000Z', kind: 'refresh', outcome: 'completed' },
      ]),
    ).toEqual({ items: [{ previousContent: 'Before', changedAt: '2026-01-02T00:00:00.000Z', kind: 'refresh', outcome: 'completed' }] });

    expect(
      directive({
        id: 'd1',
        bank_id: 'mine',
        name: 'Tone',
        content: 'Be brief.',
        priority: 3,
        is_active: true,
        tags: [],
        created_at: '2026-01-02T00:00:00.000Z',
        updated_at: '2026-01-02T00:00:00.000Z',
      }),
    ).toMatchObject({ id: 'd1', bankId: 'mine', isActive: true, priority: 3 });
    expect(directiveList({ items: [], total: 0, limit: 100, offset: 0 })).toEqual({ items: [], total: 0, limit: 100, offset: 0 });

    const row = {
      id: 'op-1',
      task_type: 'retain',
      operation_id: 'op-1',
      operation_type: 'retain',
      items_count: 2,
      document_id: null,
      created_at: '2026-01-02T00:00:00.000Z',
      updated_at: '2026-01-02T00:00:00.000Z',
      status: 'completed',
      error_message: null,
      retry_count: 0,
    };
    expect(operationList({ bank_id: 'mine', total: 1, limit: 20, offset: 0, operations: [row as never] })).toEqual({
      bankId: 'mine',
      total: 1,
      limit: 20,
      offset: 0,
      operations: [
        {
          id: 'op-1',
          operationId: 'op-1',
          operationType: 'retain',
          itemsCount: 2,
          status: 'completed',
          errorMessage: null,
          retryCount: 0,
          createdAt: '2026-01-02T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z',
        },
      ],
    });
    expect(operationStatusResponse({ operation_id: 'op-1', status: 'weird' })).toEqual({ operationId: 'op-1', status: 'not_found' });

    expect(bankProfile({ bank_id: 'mine', name: 'mine', mission: 'm', disposition: { skepticism: 3, literalism: 3, empathy: 3 }, background: null })).toEqual({
      bankId: 'mine',
      name: 'mine',
      mission: 'm',
      disposition: { skepticism: 3, literalism: 3, empathy: 3 },
    });
    expect(
      bankStats({
        bank_id: 'mine',
        total_nodes: 5,
        total_links: 0,
        total_documents: 2,
        nodes_by_fact_type: { world: 3, observation: 2 },
        links_by_link_type: {},
        links_by_fact_type: {},
        links_breakdown: {},
        pending_operations: 1,
        failed_operations: 0,
        last_memory_write_at: null,
        pending_consolidation: 3,
        failed_consolidation: 0,
        total_observations: 2,
        paused_mental_models: 1,
      }),
    ).toEqual({
      bankId: 'mine',
      totalNodes: 5,
      totalDocuments: 2,
      nodesByFactType: { world: 3, observation: 2 },
      pendingOperations: 1,
      failedOperations: 0,
      lastMemoryWriteAt: null,
      pendingConsolidation: 3,
      totalObservations: 2,
      pausedMentalModels: 1,
    });
    expect(consolidation({ operation_id: 'op-1', deduplicated: false })).toEqual({ operationId: 'op-1', deduplicated: false });
  });
});

/** `MemoryApiService` with every collaborator stubbed, so a route's delegation can be read. */
function serviceWith(overrides: Record<string, unknown> = {}) {
  const web = {
    bankFor: vi.fn(async () => ({ bank: BANK, caller: { principal, workspaceId: 'ws-1' } })),
    callerFor: vi.fn(async () => ({ principal, workspaceId: 'ws-1', scope: {} })),
    summaries: vi.fn(async () => [{ id: 'bank-row', bankId: 'mine' }]),
    memories: vi.fn(async () => ({ bank: {}, items: [], total: 0 })),
    updateBank: vi.fn(async () => ({ id: 'bank-row' })),
    ...(overrides.web as object | undefined),
  };
  const banks = {
    createBank: vi.fn(async () => BANK),
    profile: vi.fn(async () => ({ bank_id: 'mine', name: 'mine', disposition: { skepticism: 3, literalism: 3, empathy: 3 }, mission: '', background: null })),
    patch: vi.fn(async () => ({ bank_id: 'mine', name: 'mine', disposition: { skepticism: 4, literalism: 3, empathy: 3 }, mission: 'm', background: null })),
    config: vi.fn(async () => ({ bank_id: 'mine', config: {}, overrides: {} })),
    updateConfig: vi.fn(async () => ({ bank_id: 'mine', config: {}, overrides: {} })),
    resetConfig: vi.fn(async () => ({ bank_id: 'mine', config: {}, overrides: {} })),
    ...(overrides.banks as object | undefined),
  };
  const units = {
    get: vi.fn(async () => ({ id: 'u1', type: 'world', text: 't', context: '', document_id: 'doc', tags: [], entities: '', proof_count: 1, metadata: {}, occurred_start: null, occurred_end: null, updated_at: 'now', source_memory_ids: [], fact_type: 'world', date: '', chunk_id: null, state: 'valid' })),
    observationHistory: vi.fn(async () => []),
    observationScopes: vi.fn(async () => ({ scopes: [], total: 0, limit: 100, offset: 0 })),
    clearObservations: vi.fn(async () => ({ deleted_count: 2 })),
    stats: vi.fn(async () => ({ bank_id: 'mine', total_nodes: 0, total_links: 0, total_documents: 0, nodes_by_fact_type: {}, links_by_link_type: {}, links_by_fact_type: {}, links_breakdown: {}, pending_operations: 0, failed_operations: 0, last_memory_write_at: null, pending_consolidation: 0, failed_consolidation: 0, total_observations: 0, paused_mental_models: 0 })),
    ...(overrides.units as object | undefined),
  };
  const intake = { retain: vi.fn(async () => ({ success: true, bank_id: 'mine', items_count: 1, async: false })) };
  const recaller = { recall: vi.fn(async () => ({ results: [] })) };
  const reflector = { reflect: vi.fn(async () => ({ text: 'answer' })) };
  const directivesService = {
    list: vi.fn(async () => ({ items: [], total: 0, limit: 100, offset: 0 })),
    create: vi.fn(async () => directiveRow()),
    get: vi.fn(async () => directiveRow()),
    update: vi.fn(async () => directiveRow()),
    delete: vi.fn(async () => ({ success: true, message: null, deleted_count: 1 })),
  };
  const models = {
    list: vi.fn(async () => ({ items: [], total: 0, limit: 100, offset: 0 })),
    create: vi.fn(async () => ({ mental_model_id: 'm1', operation_id: 'op-1' })),
    get: vi.fn(async () => modelRow()),
    update: vi.fn(async () => modelRow()),
    delete: vi.fn(async () => undefined),
    refresh: vi.fn(async () => ({ operation_id: 'op-1', status: 'pending' })),
    clear: vi.fn(async () => modelRow()),
    historyList: vi.fn(async () => []),
    ...(overrides.models as object | undefined),
  };
  const operations = {
    consolidate: vi.fn(async () => ({ operation_id: 'op-1', deduplicated: false })),
    list: vi.fn(async () => ({ bank_id: 'mine', total: 0, limit: 20, offset: 0, operations: [] })),
    status: vi.fn(async () => ({ operation_id: 'op-1', status: 'pending' })),
    cancel: vi.fn(async () => ({ success: true, message: 'cancelled', operation_id: 'op-1' })),
    counts: vi.fn(async () => ({ pending: 1, failed: 2 })),
    ...(overrides.operations as object | undefined),
  };
  const rate = { check: vi.fn(async () => undefined) };
  const prisma = {
    project: { findFirst: vi.fn(async () => ({ id: 'p1' })) },
    ...(overrides.prisma as object | undefined),
  };
  const permissions = { requireProjectManage: vi.fn(async () => undefined) };
  const service = new MemoryApiService(
    prisma as never,
    permissions as never,
    web as never,
    banks as never,
    units as never,
    intake as never,
    recaller as never,
    reflector as never,
    directivesService as never,
    models as never,
    operations as never,
    rate as never,
  );
  return { service, web, banks, units, intake, recaller, reflector, directivesService, models, operations, rate, prisma, permissions };
}

function directiveRow() {
  return {
    id: 'd1',
    bank_id: 'mine',
    name: 'Tone',
    content: 'Be brief.',
    priority: 0,
    is_active: true,
    tags: [],
    created_at: '2026-01-02T00:00:00.000Z',
    updated_at: '2026-01-02T00:00:00.000Z',
  };
}

function modelRow() {
  return {
    id: 'm1',
    bank_id: 'mine',
    name: 'Billing',
    source_query: 'Who owns billing?',
    content: 'Alice',
    tags: [],
    max_tokens: 4096,
    trigger: triggerToNative({} as never),
    last_refreshed_at: null,
    last_memory_seen_at: null,
    last_refresh_failed_at: null,
    last_full_refreshed_at: null,
    created_at: '2026-01-02T00:00:00.000Z',
    is_page: false,
    is_knowledge_page: false,
    is_stale: false,
  };
}

describe('native memory API: routes delegate to the kept services (#1763)', () => {
  it('retain and recall pass the resolved bank and the mapped request; recall also spends the rate', async () => {
    const { service, intake, recaller, rate } = serviceWith();

    await service.retain(principal, 'bank-row', { items: [{ content: 'Alice owns billing', documentId: 'doc' }] });
    expect(intake.retain).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: 'ws-1' }),
      'mine',
      { items: [{ content: 'Alice owns billing', document_id: 'doc' }] },
    );

    await service.recall(principal, 'bank-row', { query: 'Who owns billing?', maxTokens: 100 });
    expect(rate.check).toHaveBeenCalledWith('recall', principal);
    expect(recaller.recall).toHaveBeenCalledWith(BANK, expect.objectContaining({ query: 'Who owns billing?', maxTokens: 100, userId: 'u1' }));
    expect(rate.check).toHaveBeenCalledWith('recall', principal);
  });

  it('create bank asks for project manage when the bank binds a project, and refuses another workspace\'s project', async () => {
    const { service, banks, permissions, prisma } = serviceWith();
    await service.createBank(principal, { workspaceId: WS, bankId: 'mine', projectId: 'p1' });
    expect(permissions.requireProjectManage).toHaveBeenCalledWith(principal, 'p1');
    expect(banks.createBank).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'ws-1' }), 'mine', { projectId: 'p1' });

    prisma.project.findFirst.mockResolvedValueOnce(null);
    await expect(service.createBank(principal, { workspaceId: WS, bankId: 'mine', projectId: 'p2' })).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(banks.createBank).toHaveBeenCalledTimes(1);
  });

  it('settings read, patch and reset go through the bank config service', async () => {
    const { service, banks } = serviceWith();
    await service.settings(principal, 'bank-row');
    expect(banks.config).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'ws-1' }), 'mine');

    await service.updateSettings(principal, 'bank-row', { enableObservations: false, disposition: { skepticism: 4, literalism: 3, empathy: 3 } });
    expect(banks.updateConfig).toHaveBeenCalledWith(expect.anything(), 'mine', {
      enable_observations: false,
      disposition_skepticism: 4,
      disposition_literalism: 3,
      disposition_empathy: 3,
    });

    await service.resetSettings(principal, 'bank-row');
    expect(banks.resetConfig).toHaveBeenCalledWith(expect.anything(), 'mine');
  });

  it('observations list as the memories route under the observation kind, and clear returns the count', async () => {
    const { service, web, units } = serviceWith();
    await service.observations(principal, 'bank-row', { q: 'billing', limit: 10 });
    expect(web.memories).toHaveBeenCalledWith(principal, 'bank-row', { q: 'billing', limit: 10, type: 'observation' });
    await expect(service.clearObservations(principal, 'bank-row')).resolves.toEqual({ deleted: 2 });
    await expect(service.clearMemoryObservations(principal, 'bank-row', 'u1')).resolves.toEqual({ deleted: 2 });
    expect(units.clearObservations).toHaveBeenLastCalledWith(BANK, 'u1');
  });

  it('mental models default their detail to full and map the created/refresh answers', async () => {
    const { service, models } = serviceWith();
    await service.model(principal, 'bank-row', 'm1', {});
    expect(models.get).toHaveBeenCalledWith(BANK, 'm1', 'full');
    await expect(service.createModel(principal, 'bank-row', { name: 'Billing', sourceQuery: 'Who owns billing?' })).resolves.toEqual({
      mentalModelId: 'm1',
      operationId: 'op-1',
    });
    await expect(service.refreshModel(principal, 'bank-row', 'm1', { mode: 'full' })).resolves.toEqual({
      operationId: 'op-1',
      status: 'pending',
    });
    expect(models.refresh).toHaveBeenCalledWith(BANK, 'm1', { mode: 'full' }, 'u1', 'en');
    await service.clearModel(principal, 'bank-row', 'm1');
    await service.deleteModel(principal, 'bank-row', 'm1');
    expect(models.delete).toHaveBeenCalledWith(BANK, 'm1');
  });

  it('activates and deactivates a directive through its update, and reports the operations and stats', async () => {
    const { service, directivesService, operations } = serviceWith();
    await service.setDirectiveActive(principal, 'bank-row', 'd1', false);
    expect(directivesService.update).toHaveBeenCalledWith(BANK, 'd1', { is_active: false });
    await service.setDirectiveActive(principal, 'bank-row', 'd1', true);
    expect(directivesService.update).toHaveBeenLastCalledWith(BANK, 'd1', { is_active: true });

    await expect(service.cancelOperation(principal, 'bank-row', 'op-1')).resolves.toEqual({ operationId: 'op-1', status: 'cancelled' });
    expect(operations.cancel).toHaveBeenCalledWith(BANK, 'op-1');
    await expect(service.stats(principal, 'bank-row')).resolves.toMatchObject({ pendingOperations: 1, failedOperations: 2 });
  });

  it('consolidate maps the operation id and dedupe flag, and passes the tag scopes through', async () => {
    const { service, operations } = serviceWith();
    await expect(service.consolidate(principal, 'bank-row', { observationScopes: [['team:core']] })).resolves.toEqual({
      operationId: 'op-1',
      deduplicated: false,
    });
    expect(operations.consolidate).toHaveBeenCalledWith(BANK, { userId: 'u1', observationScopes: [['team:core']] });
  });
});
