import { Injectable } from '@nestjs/common';
import type { AiAgent } from '@prisma/client';
import {
  isModelTier,
  resolveAgentMemoryPolicy,
  type AgentCapability,
  type AgentMemoryPolicy,
  type AgentSurface,
  type AiAgentChoice,
  type AiPurpose,
  type ModelTier,
} from '@knowledge/contracts';
import { stringArray } from '@knowledge/utils/string-array';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AiConfigService, type ResolvedAiConfig } from '../ai/ai-config.service.js';
import { BUILT_IN_AGENT_DEFAULTS, type BuiltInAgentDefault } from './built-in-agents.js';
import { missingCapabilities } from './model-capabilities.js';
import { ttlCache } from '../common/ttl-cache.js';

/** One agent, fully resolved: code default ⊕ the workspace's override row ⊕ its model. */
export interface ResolvedAgent {
  key: string;
  builtIn: boolean;
  name: string;
  description: string;
  instructions: string;
  tools: string[];
  skillIds: string[];
  memoryPolicy: AgentMemoryPolicy;
  purpose: AiPurpose;
  surfaces: AgentSurface[];
  requires: AgentCapability[];
  /** The agent itself is switched on. Distinct from `config.enabled`, which is the provider. */
  enabled: boolean;
  /** Provider, model + harness budget, with this agent's overrides folded in. */
  config: ResolvedAiConfig;
  /**
   * Capabilities the agent needs that the resolved model does not offer.
   * Empty means it is safe to call. Callers must check this rather than assume:
   * the whole point of the gate is that a blind model asked to read an image
   * answers confidently instead of failing.
   */
  missing: AgentCapability[];
  /** The methodology that owns this agent (#1121); null for every other agent. */
  blueprintId: string | null;
  /** The weakest model class the agent asks for; null = none asked. */
  minTier: ModelTier | null;
  /**
   * True when it asked for a tier and no available model meets it, so it fell
   * back to the ordinary chain. A run records this as a warning.
   */
  tierUnmet: boolean;
}

/** How long the override rows are reused before PG is consulted again. */
const CACHE_TTL_MS = 30_000;

/**
 * Resolves an agent for a workspace (docs/features/20).
 *
 * The fold is one line of policy: a built-in's code default supplies every
 * field, an `ai_agents` row overrides the fields it sets, and null means
 * inherit. An empty table therefore reproduces the behaviour every call site
 * had before agents existed — which is the property the first phase is
 * verified against.
 *
 * Provider resolution DELEGATES to AiConfigService rather than reimplementing
 * it, so the feature-12 chain grows one link at the front and keeps all its
 * existing behaviour: agent pin -> purpose route -> inline config -> env, still
 * first-hit-wins, and a model that is removed or whose provider is off still
 * falls through instead of failing the call.
 *
 * Only the override rows are cached (one query per workspace, like the skills
 * roster). `resolveFor` is deliberately called fresh every time, exactly as the
 * call sites called it before, so this introduces no second staleness window on
 * top of AiConfigService's own.
 */
@Injectable()
export class AgentRegistryService {
  private readonly cache = ttlCache<Map<string, AiAgent>>(CACHE_TTL_MS);

  constructor(
    private readonly prisma: PrismaService,
    private readonly aiConfig: AiConfigService,
  ) {}

  /** Drop the cached override rows for a workspace. Called from every agent write. */
  invalidate(workspaceId: string): void {
    this.cache.delete(workspaceId);
  }

  private async rowsFor(workspaceId: string): Promise<Map<string, AiAgent>> {
    return this.cache.get(workspaceId, async () => {
      const found = await this.prisma.aiAgent.findMany({ where: { workspaceId } });
      return new Map(found.map((row) => [row.key, row]));
    });
  }

  /**
   * Resolve one agent. Throws for an unknown key rather than falling back to a
   * default agent: a caller asking for `reviewer` and silently getting the chat
   * agent would be far harder to notice than an error.
   */
  async resolve(workspaceId: string, key: string, pinnedModelId?: string | null): Promise<ResolvedAgent> {
    const rows = await this.rowsFor(workspaceId);
    const row = rows.get(key) ?? null;
    const base = BUILT_IN_AGENT_DEFAULTS[key as keyof typeof BUILT_IN_AGENT_DEFAULTS] ?? null;
    if (!base && !row) throw new Error(t('error.ai.agentNotFound', { key }));
    return this.merge(workspaceId, key, base, row, pinnedModelId);
  }

  /** Every agent this workspace has: the built-in roster ⊕ overrides, plus custom rows. */
  async list(workspaceId: string): Promise<ResolvedAgent[]> {
    const rows = await this.rowsFor(workspaceId);
    const builtIns = Object.values(BUILT_IN_AGENT_DEFAULTS);
    const custom = [...rows.values()].filter((row) => !(row.key in BUILT_IN_AGENT_DEFAULTS));
    return Promise.all([
      ...builtIns.map((base) => this.merge(workspaceId, base.key, base, rows.get(base.key) ?? null)),
      ...custom.map((row) => this.merge(workspaceId, row.key, null, row)),
    ]);
  }

  /** Picker fields only: resolving a provider for every name costs one config resolution per agent. */
  async choices(workspaceId: string, scope: 'offered' | 'all'): Promise<AiAgentChoice[]> {
    const rows = await this.rowsFor(workspaceId);
    const agents = [
      ...Object.values(BUILT_IN_AGENT_DEFAULTS).map((base) => ({ key: base.key, base, row: rows.get(base.key) ?? null })),
      ...[...rows.values()]
        .filter((row) => !(row.key in BUILT_IN_AGENT_DEFAULTS))
        .map((row) => ({ key: row.key, base: null, row })),
    ];
    return agents
      .filter(
        ({ key, base, row }) =>
          scope === 'all' ||
          ((row?.enabled ?? true) &&
            (base?.surfaces ?? ['interactive']).includes('interactive') &&
            // The router picks an agent; offering it as one to pick is a category error.
            key !== 'router'),
      )
      .map(({ key, base, row }) => ({
        key,
        name: row?.name ?? (base ? t(base.name) : key),
        description: row?.description ?? (base ? t(base.description) : ''),
      }));
  }

  private async merge(
    workspaceId: string,
    key: string,
    base: BuiltInAgentDefault | null,
    row: AiAgent | null,
    /** A thread's own pin, which outranks the agent's — the member chose it for this conversation. */
    pinnedModelId?: string | null,
  ): Promise<ResolvedAgent> {
    const purpose: AiPurpose = base?.purpose ?? 'chat';
    // A minimum tier (#1127) stands in for the purpose route when nothing is
    // pinned: a thread's or the agent's own pin is still a person's choice.
    const minTier = isModelTier(row?.minTier) ? row.minTier : null;
    const tiered = minTier && !pinnedModelId && !row?.modelId ? await this.aiConfig.resolveAtLeast(workspaceId, purpose, minTier) : null;
    const config = tiered ?? (await this.aiConfig.resolveFor(workspaceId, purpose, pinnedModelId, row?.modelId));

    // The agent's harness overrides sit on top of whatever provider served it —
    // an agent that needs a longer leash than the workspace default says so
    // once, rather than every call site remembering to raise the budget.
    const tuned: ResolvedAiConfig = {
      ...config,
      temperature: row?.temperature ?? config.temperature,
      maxToolCalls: row?.maxToolCalls ?? config.maxToolCalls,
      timeoutMs: row?.timeoutMs ?? config.timeoutMs,
    };

    const requires = base?.requires ?? [];
    return {
      key,
      builtIn: base !== null,
      // A row's own text is what an admin typed, so it is used verbatim; the
      // built-in default is a message key and answers in the request's language.
      name: row?.name ?? (base ? t(base.name) : key),
      description: row?.description ?? (base ? t(base.description) : ''),
      instructions: row?.instructions ?? base?.instructions ?? '',
      tools: readStrings(row?.tools) ?? base?.tools ?? [],
      skillIds: readStrings(row?.skillIds) ?? base?.skillIds ?? [],
      memoryPolicy: resolveAgentMemoryPolicy(row?.memoryPolicy),
      purpose,
      surfaces: base?.surfaces ?? ['interactive'],
      requires,
      enabled: row?.enabled ?? true,
      config: tuned,
      missing: tuned.enabled ? missingCapabilities(requires, tuned.model, tuned.capabilities) : [],
      blueprintId: row?.blueprintId ?? null,
      minTier,
      tierUnmet: !!minTier && !tiered && !pinnedModelId && !row?.modelId,
    };
  }
}

/**
 * Json columns are read defensively (the AiSkillsService.readTriggers
 * precedent): the column is `Json?`, so anything could be in there, and a bad
 * value must degrade to "inherit the default" rather than crash a turn.
 */
function readStrings(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const strings = stringArray(value);
  return strings.length === value.length ? strings : null;
}
