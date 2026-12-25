import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { visibleAiActions } from '@knowledge/contracts/content';
import { DECISION_DEFAULT_MODEL, DECISION_SITES, DECISION_THRESHOLDS } from '@knowledge/contracts';
import type {
  AiConnectionTestResponse,
  AiPageActionsResponse,
  DiscoverAiModelsResponse,
  AiProvider,
  AiSettingsResponse,
  CostCurrency,
  WebAccessMode,
} from '@knowledge/contracts';
import { errorText } from '@knowledge/utils/error-text';
import type { Env } from '../config/env.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AssistantClient } from '../assistant/assistant.client.js';
import { DecisionClient, isJevModel } from '../assistant/decision.client.js';
import { DECISION_THRESHOLD_COLUMN } from './decision-settings.js';
import { AiConfigService, type ResolvedAiConfig } from './ai-config.service.js';
import { AiModelsService, type ModelLimits, type ProviderLimits } from './ai-models.service.js';
import { SourcePolicyService } from './source-policy.service.js';
import { assertSafeBaseUrl, movesEndpoint } from './provider-endpoint.js';
import { encryptSecret, maskSecret, MissingEncryptionKeyError } from './secret-box.js';
import { slots } from './secret-slots.js';
import { currentLocale, t } from '../i18n/t.js';

/** Which connection a discovery asks: a saved provider, the default config, or one an admin is typing (#1760). */
export interface DiscoverTarget {
  providerId?: string;
  provider?: string | null;
  baseUrl?: string | null;
  apiKey?: string | null;
}

export interface UpdateAiSettingsInput {
  /** Per-purpose routing; null clears a route back to the inline config. */
  chatModelId?: string | null;
  reviewModelId?: string | null;
  extractionModelId?: string | null;
  /** #530 — null turns the decision pre-filters off. Must name a model of a gen-api provider of this workspace. */
  decisionModelId?: string | null;
  /** #530 — each null clears the override back to DECISION_THRESHOLDS. */
  decisionArbiterThreshold?: number | null;
  decisionCitationThreshold?: number | null;
  decisionHarvestThreshold?: number | null;
  decisionMemoryThreshold?: number | null;
  provider?: AiProvider | null;
  baseUrl?: string | null;
  model?: string | null;
  /** Plaintext, write-only: `undefined` keeps the stored key, `null`/`''` clears it. */
  apiKey?: string | null;
  temperature?: number | null;
  maxToolCalls?: number | null;
  timeoutMs?: number | null;
  /** Relation-extraction tuning; null clears the override back to EXTRACTOR_*. */
  extractionMinConfidence?: number | null;
  extractionMaxChunks?: number | null;
  agentModeEnabled?: boolean;
  /** docs/features/25 — null clears the override and inherits the env ceiling. */
  webAccessMode?: WebAccessMode | null;
  /** Issue #68 — null clears the override and inherits AI_EXTERNAL_ACTIONS_ENABLED. */
  externalAiActions?: boolean | null;
  /** Issue #73 — each null clears the override and inherits its CAPTURE_* env value. */
  captureEnabled?: boolean | null;
  capturePerKeyPerHour?: number | null;
  capturePerWorkspacePerDay?: number | null;
  captureDedupeThreshold?: number | null;
  captureAmendThreshold?: number | null;
  captureParentDocumentId?: string | null;
  /** Issue #74 — null clears the override and inherits QUALITY_AUDIT_DAYS. */
  qualityAuditDays?: number | null;
  pricePromptPerMTok?: number | null;
  priceCompletionPerMTok?: number | null;
  priceCachedPerMTok?: number | null;
  priceCurrency?: CostCurrency | null;
  workspaceMonthlyTokenBudget?: number | null;
  defaultUserMonthlyTokenBudget?: number | null;
  enforceBudget?: boolean;
}

/**
 * Read/write side of the per-workspace assistant configuration
 * (docs/features/12). AiConfigService is the read path used at request time;
 * this is the admin surface, and the only place that writes credentials.
 *
 * The provider credential is write-only by construction: it goes in as
 * plaintext, comes back as `hasApiKey` plus a last-4 hint, and is never
 * returned in full by any endpoint.
 */
@Injectable()
export class AiSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly aiConfig: AiConfigService,
    private readonly models: AiModelsService,
    private readonly sourcePolicies: SourcePolicyService,
    private readonly client: AssistantClient,
    private readonly config: ConfigService<Env, true>,
    private readonly decision: DecisionClient,
  ) {}

  /**
   * The page AI actions menu, for any reader (issue #68). Reads the same
   * resolved config the admin page shows, so the menu and the toggle cannot
   * disagree about whether the external actions are on.
   */
  async pageActions(workspaceId: string): Promise<AiPageActionsResponse> {
    const { externalAiActions } = await this.aiConfig.resolve(workspaceId);
    return {
      externalAiActions: externalAiActions.effective,
      actions: visibleAiActions(externalAiActions.effective),
      inlineMaxChars: this.config.get('AI_ACTION_INLINE_MAX_CHARS', { infer: true }),
    };
  }

  async get(workspaceId: string): Promise<AiSettingsResponse> {
    const [row, effective, capture, decision] = await Promise.all([
      this.prisma.aiSettings.findUnique({ where: { workspaceId } }),
      this.aiConfig.resolve(workspaceId),
      this.aiConfig.captureSettings(workspaceId),
      this.aiConfig.decisionSettings(workspaceId),
    ]);
    return {
      workspaceId,
      provider: effective.provider as AiProvider,
      baseUrl: effective.baseUrl,
      model: effective.model,
      hasApiKey: effective.apiKey !== '',
      apiKeyHint: effective.sources.apiKey === 'db' ? maskSecret(effective.apiKey) : null,
      apiKeyUnreadable: effective.apiKeyUnreadable === true,
      temperature: effective.temperature,
      maxToolCalls: effective.maxToolCalls,
      timeoutMs: effective.timeoutMs,
      extractionMinConfidence: effective.extractionMinConfidence,
      extractionMaxChunks: effective.extractionMaxChunks,
      agentModeEnabled: effective.agentModeEnabled,
      webAccess: effective.webAccess,
      externalAiActions: effective.externalAiActions,
      capture,
      qualityAudit: {
        days: row?.qualityAuditDays ?? this.config.get('QUALITY_AUDIT_DAYS', { infer: true }),
        source: row?.qualityAuditDays != null ? 'db' : 'env',
        defaultDays: this.config.get('QUALITY_AUDIT_DAYS', { infer: true }),
      },
      pricePromptPerMTok: effective.pricePromptPerMTok,
      priceCompletionPerMTok: effective.priceCompletionPerMTok,
      priceCachedPerMTok: effective.priceCachedPerMTok,
      priceCurrency: effective.priceCurrency,
      workspaceMonthlyTokenBudget:
        row?.workspaceMonthlyTokenBudget == null ? null : Number(row.workspaceMonthlyTokenBudget),
      defaultUserMonthlyTokenBudget:
        row?.defaultUserMonthlyTokenBudget == null ? null : Number(row.defaultUserMonthlyTokenBudget),
      enforceBudget: row?.enforceBudget ?? false,
      sources: effective.sources,
      routing: {
        chat: row?.chatModelId ?? null,
        review: row?.reviewModelId ?? null,
        extraction: row?.extractionModelId ?? null,
        decision: row?.decisionModelId ?? null,
      },
      decision,
      canStoreSecrets: this.aiConfig.canStoreSecrets,
      updatedAt: row?.updatedAt.toISOString() ?? null,
      updatedBy: row?.updatedBy ?? null,
    };
  }

  async update(workspaceId: string, input: UpdateAiSettingsInput, actorId?: string): Promise<AiSettingsResponse> {
    // `allowlist` with nothing on the list is a web search that silently
    // returns nothing, which reads as broken rather than as configured — so it
    // is refused at the save, the shape of the agent scheduler refusing to
    // enable without an owner and an interval.
    if (input.webAccessMode !== undefined) {
      await this.sourcePolicies.assertModeSavable(workspaceId, input.webAccessMode);
    }
    await this.assertCaptureSavable(workspaceId, input);
    await this.models.assertInWorkspace(
      workspaceId,
      [input.chatModelId, input.reviewModelId, input.extractionModelId, input.decisionModelId].filter((id) => id != null),
    );
    const tunedModel = await this.decisionTunedModel(workspaceId, input);
    // GHSA-7hf4-5chc-29gr: a base URL a workspace types is checked like any
    // other admin-typed URL, and the key stored for the old endpoint is not
    // carried to a new one unless the same request sends a key.
    if (input.baseUrl !== undefined) {
      await assertSafeBaseUrl(input.baseUrl, this.config.get('AI_PROVIDERS_ALLOW_PRIVATE_URLS', { infer: true }));
    }
    const moves =
      input.apiKey === undefined &&
      (input.baseUrl !== undefined || input.provider !== undefined) &&
      movesEndpoint(await this.prisma.aiSettings.findUnique({ where: { workspaceId }, select: { provider: true, baseUrl: true } }), input);
    const data = {
      ...pick(input, 'provider'),
      ...pick(input, 'baseUrl'),
      ...pick(input, 'model'),
      ...pick(input, 'temperature'),
      ...pick(input, 'maxToolCalls'),
      ...pick(input, 'timeoutMs'),
      ...pick(input, 'extractionMinConfidence'),
      ...pick(input, 'extractionMaxChunks'),
      ...pick(input, 'qualityAuditDays'),
      ...pick(input, 'pricePromptPerMTok'),
      ...pick(input, 'priceCompletionPerMTok'),
      ...pick(input, 'priceCachedPerMTok'),
      ...pick(input, 'priceCurrency'),
      ...pick(input, 'workspaceMonthlyTokenBudget'),
      ...pick(input, 'defaultUserMonthlyTokenBudget'),
      ...pick(input, 'chatModelId'),
      ...pick(input, 'reviewModelId'),
      ...pick(input, 'extractionModelId'),
      ...pick(input, 'decisionModelId'),
      ...pick(input, 'decisionArbiterThreshold'),
      ...pick(input, 'decisionCitationThreshold'),
      ...pick(input, 'decisionHarvestThreshold'),
      ...pick(input, 'decisionMemoryThreshold'),
      ...(tunedModel === undefined ? {} : { decisionTunedModel: tunedModel }),
      ...(input.agentModeEnabled === undefined ? {} : { agentModeEnabled: input.agentModeEnabled }),
      ...pick(input, 'webAccessMode'),
      ...pick(input, 'externalAiActions'),
      ...pick(input, 'captureEnabled'),
      ...pick(input, 'capturePerKeyPerHour'),
      ...pick(input, 'capturePerWorkspacePerDay'),
      ...pick(input, 'captureDedupeThreshold'),
      ...pick(input, 'captureAmendThreshold'),
      ...pick(input, 'captureParentDocumentId'),
      ...(input.enforceBudget === undefined ? {} : { enforceBudget: input.enforceBudget }),
      ...(input.apiKey === undefined ? (moves ? { apiKeyCipher: null } : {}) : { apiKeyCipher: this.encryptKey(input.apiKey, workspaceId) }),
      updatedBy: actorId ?? null,
    };

    await this.prisma.aiSettings.upsert({ where: { workspaceId }, create: { workspaceId, ...data }, update: data });
    // The next request must see the change, not a cached config up to a TTL old.
    this.aiConfig.invalidate(workspaceId);
    return this.get(workspaceId);
  }

  /**
   * One tiny completion against the effective config. This is the button that
   * turns "I typed a key" into "the key works", so it reports the upstream
   * message rather than the generic 503 the assistant paths raise.
   */
  async test(
    workspaceId: string,
    principalId: string,
    providerId?: string,
    useDefault = false,
  ): Promise<AiConnectionTestResponse> {
    // With no target, test whatever chat would actually use, routing included.
    // `useDefault` is the Default row's own button: that config, even while chat
    // is routed elsewhere, or its green tick would describe another provider.
    const config = useDefault
      ? await this.aiConfig.resolve(workspaceId)
      : providerId
        ? ((await this.aiConfig.connection(workspaceId, providerId)) ?? (await this.aiConfig.resolve(workspaceId)))
        : await this.aiConfig.resolveFor(workspaceId, 'chat');
    if (!config.enabled) {
      return { ok: false, model: '', latencyMs: 0, error: t('error.ai.providerNone') };
    }
    if (!config.model) {
      return { ok: false, model: '', latencyMs: 0, error: t('error.ai.providerNoModels') };
    }
    const startedAt = Date.now();
    // A Jev profile (#530) cannot answer a chat completion; ask it one noul.
    if (isJevModel(config.model)) {
      try {
        await this.decision.noul(
          { route: { config, thresholds: { ...DECISION_THRESHOLDS } }, userId: principalId, operation: 'suggest' },
          { statement: 'ok' },
          { instructions: 'Does the statement say ok?', criteria: { true: 'It says ok.', false: 'It says something else.' } },
        );
        return { ok: true, model: config.model, latencyMs: Date.now() - startedAt };
      } catch (err) {
        return { ok: false, model: config.model, latencyMs: Date.now() - startedAt, error: errorText(err) };
      }
    }
    try {
      await this.client.chat({ config, userId: principalId, operation: 'suggest', locale: currentLocale() }, [
        { role: 'user', content: 'Reply with the single word: ok' },
      ]);
      return { ok: true, model: config.model, latencyMs: Date.now() - startedAt };
    } catch (err) {
      return {
        ok: false,
        model: config.model,
        latencyMs: Date.now() - startedAt,
        error: errorText(err),
      };
    }
  }

  /**
   * Asks a provider what it serves. A saved provider (`providerId`) or the
   * default config when nothing else is given; a connection the admin is typing
   * (`provider`, `baseUrl`, `apiKey`, #1760) is dialled from the request and never
   * stored. The upstream message comes back verbatim, like Test's: many
   * OpenAI-compatible servers have no model list, and the page offers typing a
   * code name instead.
   */
  async discoverModels(workspaceId: string, where: DiscoverTarget): Promise<DiscoverAiModelsResponse> {
    const config = await this.discoverTarget(workspaceId, where);
    if (!config?.enabled) return { ok: false, models: [], error: t('error.ai.providerNone') };
    try {
      return { ok: true, models: await this.client.listModels(config) };
    } catch (err) {
      return { ok: false, models: [], error: errorText(err) };
    }
  }

  /** Reuse the picker lookup, including for the first model of a new connection.
   * For typed codes, try the same short, best-effort lookup used by chat. */
  async modelLimits(workspaceId: string, where: DiscoverTarget): Promise<Map<string, ModelLimits>> {
    const config = await this.discoverTarget(workspaceId, where);
    const limits = new Map<string, ModelLimits>();
    if (!config?.enabled) return limits;
    for (const model of await this.client.cachedModels(config)) {
      const providerLimits: ProviderLimits = {};
      for (const key of ['inputLimit', 'outputLimit', 'toolResultLimit', 'maxToolCalls'] as const) {
        if (model[key] !== undefined) providerLimits[key] = model[key];
      }
      const row: ModelLimits = {};
      if (model.contextLimit) row.contextLimit = model.contextLimit;
      if (Object.keys(providerLimits).length) row.providerLimits = providerLimits;
      limits.set(model.code, row);
    }
    return limits;
  }

  private discoverTarget(workspaceId: string, where: DiscoverTarget): Promise<ResolvedAiConfig | null> {
    if (where.providerId) return this.aiConfig.connection(workspaceId, where.providerId);
    if (where.provider) {
      return this.aiConfig.unsavedConnection(workspaceId, { provider: where.provider, baseUrl: where.baseUrl, apiKey: where.apiKey });
    }
    return this.aiConfig.resolve(workspaceId);
  }

  /**
   * The capture parent must be a page of this workspace, and the amend
   * threshold may not sit above the dedupe one once both are resolved — a
   * page close enough to be a duplicate must be close enough to amend.
   */
  private async assertCaptureSavable(workspaceId: string, input: UpdateAiSettingsInput): Promise<void> {
    if (input.captureParentDocumentId) {
      const doc = await this.prisma.document.findUnique({
        where: { id: input.captureParentDocumentId },
        select: { workspaceId: true },
      });
      if (doc?.workspaceId !== workspaceId) {
        throw new BadRequestException(t('error.ai.captureParentNotInWorkspace', { id: input.captureParentDocumentId }));
      }
    }
    if (input.captureDedupeThreshold === undefined && input.captureAmendThreshold === undefined) return;
    const current = await this.aiConfig.captureSettings(workspaceId);
    const resolve = (asked: number | null | undefined, kept: number | null, fallback: number) =>
      asked === undefined ? (kept ?? fallback) : (asked ?? fallback);
    const dedupe = resolve(
      input.captureDedupeThreshold,
      current.dedupeThreshold.requested,
      this.config.get('CAPTURE_DEDUPE_THRESHOLD', { infer: true }),
    );
    const amend = resolve(
      input.captureAmendThreshold,
      current.amendThreshold.requested,
      this.config.get('CAPTURE_AMEND_THRESHOLD', { infer: true }),
    );
    if (amend > dedupe) {
      throw new BadRequestException(t('error.ai.captureThresholdOrder', { amend, dedupe }));
    }
  }

  /**
   * The decision route must name an enabled gen-api profile of this workspace
   * (#530): Jev is reached only through gen-api, and a route the client would
   * ignore is a setting that lies. Returns what `decision_tuned_model` becomes:
   * the routed model when a threshold override is saved, null once none is
   * left, undefined when the thresholds are untouched.
   */
  private async decisionTunedModel(workspaceId: string, input: UpdateAiSettingsInput): Promise<string | null | undefined> {
    let routed: string | undefined;
    if (input.decisionModelId) {
      const config = await this.aiConfig.resolveFor(workspaceId, 'decision', input.decisionModelId);
      if (config.modelId !== input.decisionModelId || config.provider !== 'gen-api') {
        throw new BadRequestException(t('error.ai.decisionNeedsGenApi'));
      }
      routed = isJevModel(config.model) ? config.model : DECISION_DEFAULT_MODEL;
    }
    const touched = DECISION_SITES.filter((site) => input[DECISION_THRESHOLD_COLUMN[site]] !== undefined);
    if (touched.length === 0) return undefined;
    const row = await this.prisma.aiSettings.findUnique({ where: { workspaceId } });
    const kept = DECISION_SITES.some((site) => {
      const asked = input[DECISION_THRESHOLD_COLUMN[site]];
      return asked === undefined ? row?.[DECISION_THRESHOLD_COLUMN[site]] != null : asked !== null;
    });
    if (!kept) return null;
    return routed ?? (await this.decision.routeFor(workspaceId))?.config.model ?? DECISION_DEFAULT_MODEL;
  }

  private encryptKey(apiKey: string | null, workspaceId: string): string | null {
    if (apiKey === null || apiKey === '') return null; // explicit clear
    try {
      return encryptSecret(apiKey, this.aiConfig.encryptionKey, slots.aiSettingsKey(workspaceId));
    } catch (err) {
      if (err instanceof MissingEncryptionKeyError) {
        throw new BadRequestException(
          t('error.ai.encryptionKeyMissing'),
        );
      }
      throw err;
    }
  }
}

/**
 * Copies a field only when the caller sent it. `undefined` means "leave alone"
 * and `null` means "clear the override, inherit env again" — a distinction the
 * whole settings model depends on, so it is never collapsed.
 */
function pick<K extends keyof UpdateAiSettingsInput>(
  input: UpdateAiSettingsInput,
  key: K,
): Partial<Record<K, UpdateAiSettingsInput[K]>> {
  return input[key] === undefined ? {} : ({ [key]: input[key] } as Partial<Record<K, UpdateAiSettingsInput[K]>>);
}
