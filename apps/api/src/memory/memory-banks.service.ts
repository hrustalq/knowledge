import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { Prisma, type MemoryBank } from '@prisma/client';
import type { AuditAction } from '@knowledge/contracts';
import { AuditService } from '../auth/audit.service.js';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';
import {
  MemoryAccessService,
  type MemoryCaller,
} from './memory-access.service.js';
import { isReservedBankId } from './memory-reserved.js';
import { MemoryUnitsService } from './memory-units.service.js';
import type { BankBodyDto, DispositionDto } from './memory.dto.js';
import {
  DEFAULT_DISPOSITION,
  type BankConfigResponse,
  type BankListResponse,
  type BankProfileResponse,
  type DeleteResponse,
  type Disposition,
} from './memory-wire.js';

const dispositionOf = (row: Pick<MemoryBank, 'disposition'>): Disposition => ({
  ...DEFAULT_DISPOSITION,
  ...(row.disposition as Partial<Disposition>),
});

export function bankProfile(row: MemoryBank): BankProfileResponse {
  return {
    bank_id: row.bankId,
    name: row.name,
    disposition: dispositionOf(row),
    mission: row.mission,
    background: null,
  };
}

/** The Hindsight bank config keys this server keeps per bank (#993, #1157); any other is a 400 that names these. */
export const BANK_CONFIG_KEYS = [
  'enable_observations',
  'reflect_mission',
  'observations_mission',
  'max_observations_per_scope',
  'consolidation_source_facts_max_tokens',
  'consolidation_source_facts_max_tokens_per_observation',
  'consolidation_strategies',
  'disposition_skepticism',
  'disposition_literalism',
  'disposition_empathy',
] as const;
type BankConfigKey = (typeof BANK_CONFIG_KEYS)[number];
const TRAIT_OF = {
  disposition_skepticism: 'skepticism',
  disposition_literalism: 'literalism',
  disposition_empathy: 'empathy',
} as const;
const BUDGET_OF = {
  max_observations_per_scope: 'maxObservationsPerScope',
  consolidation_source_facts_max_tokens: 'consolidationSourceFactsMaxTokens',
  consolidation_source_facts_max_tokens_per_observation: 'consolidationSourceFactsMaxTokensPerObservation',
} as const;

export function bankConfig(row: MemoryBank): BankConfigResponse {
  const d = dispositionOf(row);
  const traits = Object.fromEntries(Object.entries(TRAIT_OF).map(([key, trait]) => [key, d[trait]]));
  const observationConfig = {
    observations_mission: row.observationsMission ?? row.mission,
    max_observations_per_scope: row.maxObservationsPerScope ?? -1,
    consolidation_source_facts_max_tokens: row.consolidationSourceFactsMaxTokens ?? -1,
    consolidation_source_facts_max_tokens_per_observation: row.consolidationSourceFactsMaxTokensPerObservation ?? -1,
    consolidation_strategies: row.consolidationStrategies ?? [],
  };
  return {
    bank_id: row.bankId,
    config: { enable_observations: row.enableObservations ?? true, reflect_mission: row.mission, ...observationConfig, ...traits },
    overrides: {
      ...(row.enableObservations !== null ? { enable_observations: row.enableObservations } : {}),
      ...(row.mission ? { reflect_mission: row.mission } : {}),
      ...Object.fromEntries(Object.entries(observationConfig).filter(([key]) => {
        const field = { observations_mission: 'observationsMission', ...BUDGET_OF, consolidation_strategies: 'consolidationStrategies' }[key] as keyof MemoryBank;
        return row[field] !== null;
      })),
      ...Object.fromEntries(Object.entries(traits).filter(([key, v]) => v !== DEFAULT_DISPOSITION[TRAIT_OF[key as keyof typeof TRAIT_OF]])),
    },
  };
}

/** Caps on `consolidation_strategies`: every retain matches its tags against each pattern, so the list is bounded. */
const MAX_STRATEGIES = 20;
const MAX_SCOPE_RULES = 20;
const MAX_RULE_TAGS = 20;
const MAX_TAG_PATTERN = 100;

function readStrategies(value: unknown): Prisma.InputJsonValue {
  const invalid = () => new BadRequestException(t('error.memory.configValueInvalid', { key: 'consolidation_strategies', type: `an array of at most ${MAX_STRATEGIES} valid strategy objects (each at most ${MAX_SCOPE_RULES} scopes of at most ${MAX_RULE_TAGS} tags of at most ${MAX_TAG_PATTERN} characters) or null` }));
  if (!Array.isArray(value) || value.length > MAX_STRATEGIES) throw invalid();
  const strategyKeys = new Set(['scopes', 'observations_mission', ...Object.keys(BUDGET_OF)]);
  const ruleKeys = new Set(['tags', 'tags_match']);
  for (const strategy of value) {
    if (!strategy || typeof strategy !== 'object' || Array.isArray(strategy) || Object.keys(strategy).some((key) => !strategyKeys.has(key))) throw invalid();
    const row = strategy as Record<string, unknown>;
    if (row.observations_mission != null && (typeof row.observations_mission !== 'string' || row.observations_mission.length > 4000)) throw invalid();
    for (const key of Object.keys(BUDGET_OF)) if (row[key] != null && (typeof row[key] !== 'number' || !Number.isInteger(row[key]) || (row[key] as number) < -1 || row[key] === 0)) throw invalid();
    if (row.scopes != null && (!Array.isArray(row.scopes) || row.scopes.length > MAX_SCOPE_RULES || row.scopes.some((rule) => {
      if (!rule || typeof rule !== 'object' || Array.isArray(rule) || Object.keys(rule).some((key) => !ruleKeys.has(key))) return true;
      const r = rule as Record<string, unknown>;
      return (r.tags != null && (!Array.isArray(r.tags) || r.tags.length > MAX_RULE_TAGS || r.tags.some((tag) => typeof tag !== 'string' || tag.length > MAX_TAG_PATTERN))) || (r.tags_match != null && r.tags_match !== 'all' && r.tags_match !== 'exact');
    }))) throw invalid();
  }
  return value as Prisma.InputJsonValue;
}

/** A config PATCH's updates, accepting both Hindsight's field and HINDSIGHT_API_* spellings. */
export function readConfigUpdates(updates: Record<string, unknown>, current: MemoryBank): Prisma.MemoryBankUpdateInput {
  const named = Object.entries(updates).map(([k, v]) => [k.replace(/^HINDSIGHT_API_/i, '').toLowerCase(), v] as const);
  const unknown = named.filter(([k]) => !(BANK_CONFIG_KEYS as readonly string[]).includes(k)).map(([k]) => k);
  if (unknown.length) throw new BadRequestException(t('error.memory.configKeyUnknown', { keys: unknown.join(', '), allowed: BANK_CONFIG_KEYS.join(', ') }));
  const data: Prisma.MemoryBankUpdateInput = {};
  const disposition = dispositionOf(current);
  for (const [key, value] of named as Array<readonly [BankConfigKey, unknown]>) {
    if (key === 'enable_observations') {
      if (value !== null && typeof value !== 'boolean') throw new BadRequestException(t('error.memory.configValueInvalid', { key, type: 'true, false or null' }));
      data.enableObservations = value;
    } else if (key === 'reflect_mission' || key === 'observations_mission') {
      if ((key === 'reflect_mission' && typeof value !== 'string') || (value !== null && (typeof value !== 'string' || value.length > 4000))) {
        throw new BadRequestException(t('error.memory.configValueInvalid', { key, type: 'a string of at most 4000 characters' }));
      }
      if (key === 'reflect_mission') data.mission = value as string;
      else data.observationsMission = value;
    } else if (key === 'consolidation_strategies') {
      data.consolidationStrategies = value === null ? Prisma.DbNull : readStrategies(value);
    } else if (key in BUDGET_OF) {
      if (value !== null && (typeof value !== 'number' || !Number.isInteger(value) || value < -1 || value === 0)) {
        throw new BadRequestException(t('error.memory.configValueInvalid', { key, type: 'a positive integer, -1 or null' }));
      }
      data[BUDGET_OF[key as keyof typeof BUDGET_OF]] = value;
    } else {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 5) {
        throw new BadRequestException(t('error.memory.configValueInvalid', { key, type: 'an integer from 1 to 5' }));
      }
      disposition[TRAIT_OF[key as keyof typeof TRAIT_OF]] = value;
      data.disposition = disposition as unknown as Prisma.InputJsonObject;
    }
  }
  return data;
}

/** What a bank body changes; a field the client left out is absent, so it is left as stored. */
function changesOf(
  dto: BankBodyDto,
  current: Disposition,
): Prisma.MemoryBankUpdateInput {
  const mission = dto.reflect_mission ?? dto.mission ?? dto.background;
  const disposition: Disposition = {
    skepticism:
      dto.disposition_skepticism ??
      dto.disposition?.skepticism ??
      current.skepticism,
    literalism:
      dto.disposition_literalism ??
      dto.disposition?.literalism ??
      current.literalism,
    empathy:
      dto.disposition_empathy ?? dto.disposition?.empathy ?? current.empathy,
  };
  return {
    ...(dto.name != null ? { name: dto.name } : {}),
    ...(mission != null ? { mission } : {}),
    disposition: disposition as unknown as Prisma.InputJsonObject,
  };
}

/** Who a runtime bank belongs to: an agent and a person (personal), or a project. */
export type RuntimeBankIdentity = Pick<MemoryBank, 'projectId' | 'agentKey' | 'ownerId'>;

/** Whether `row` is exactly the runtime bank `target` names: same owner, agent and project, nothing more or less. */
export function holdsRuntimeIdentity(row: RuntimeBankIdentity, target: RuntimeBankIdentity): boolean {
  return row.ownerId === target.ownerId && row.agentKey === target.agentKey && row.projectId === target.projectId;
}

/** Banks (#986 phase 0). Every method takes the caller `MemoryAccessService` resolved. */
@Injectable()
export class MemoryBanksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: MemoryAccessService,
    private readonly audit: AuditService,
    private readonly units: MemoryUnitsService,
    private readonly storage: StorageService,
  ) {}

  /**
   * One audit row for a write to a bank (#1168), under the bank's own id: the `target` its `…/audit-logs` reads.
   * `params` holds the ids the request named and the operation, never memory text. Never throws, never awaited.
   */
  recordWrite(
    workspaceId: string,
    actor: string,
    bankId: string,
    entry: { action: AuditAction; params?: Record<string, unknown> },
  ): void {
    void this.audit.record({ workspaceId, actor, action: entry.action, params: entry.params ?? {}, target: bankId, ok: true });
  }

  async list(
    caller: MemoryCaller,
    query: { q?: string; limit?: number; offset?: number },
  ): Promise<BankListResponse> {
    const q = query.q?.trim();
    const rows = await this.prisma.memoryBank.findMany({
      where: {
        workspaceId: caller.workspaceId,
        ...(q
          ? {
              OR: [
                { bankId: { contains: q, mode: 'insensitive' } },
                { name: { contains: q, mode: 'insensitive' } },
                { aliases: { some: { alias: { contains: q, mode: 'insensitive' } } } },
              ],
            }
          : {}),
      },
      include: { aliases: true },
      orderBy: { createdAt: 'asc' },
    });
    // ponytail: filtered and paged in memory, a workspace holds a handful of banks; page in SQL if one holds thousands.
    const visible = await this.access.visible(caller.scope, rows);
    const limit = query.limit ?? 100;
    const offset = query.offset ?? 0;
    const page = visible.slice(offset, offset + limit);
    const counts = await this.units.counts(page.map((b) => b.id));
    return {
      banks: page.map((b) => ({
        bank_id: b.bankId,
        name: b.name,
        disposition: dispositionOf(b),
        mission: b.mission,
        created_at: b.createdAt.toISOString(),
        updated_at: b.updatedAt.toISOString(),
        fact_count: counts.get(b.id) ?? 0,
        display_alias: b.aliases.find((alias) => alias.primary)?.alias ?? null,
        matched_aliases: q ? b.aliases.filter((alias) => alias.alias.toLowerCase().includes(q.toLowerCase())).map((alias) => alias.alias) : [],
      })),
      total: visible.length,
      limit,
      offset,
    };
  }

  /**
   * The bank, created with defaults when the workspace has none by that id. A race on the unique key resolves to the row that won.
   * A reserved id (`isReservedBankId`) is never created here: only `runtimeBank` makes the runtime's own banks.
   */
  async ensure(caller: MemoryCaller, bankId: string): Promise<MemoryBank> {
    const existing = await this.access.find(caller, bankId);
    if (existing) return existing;
    if (isReservedBankId(bankId)) throw new BadRequestException(t('error.memory.bankIdReserved', { bankId }));
    return this.create(caller, bankId, {});
  }

  /**
   * `POST /v1/memory/banks` (#1763): a new bank of the caller's workspace,
   * created with the profile it names. An id the workspace already holds —
   * reserved or not — is a 409; a reserved id is never created here, only by
   * `runtimeBank`.
   */
  async createBank(
    caller: MemoryCaller,
    bankId: string,
    defaults: Partial<Pick<MemoryBank, 'projectId' | 'name' | 'mission'>>,
  ): Promise<MemoryBank> {
    if (isReservedBankId(bankId)) throw new BadRequestException(t('error.memory.bankIdReserved', { bankId }));
    if (await this.access.find(caller, bankId)) throw new ConflictException(t('error.memory.bankExists', { bankId }));
    return this.create(caller, bankId, defaults);
  }

  /**
   * The runtime's own bank (`agent:<key>:user:<id>`, `project:<id>`), by its id and never an alias,
   * and only while the row still holds the identity the runtime gives it — a row someone else
   * created under that name (before ids were reserved) or rebound since is not it, and reads as null.
   * `create: true` is the one door that creates a reserved id.
   */
  async runtimeBank(
    caller: MemoryCaller,
    target: RuntimeBankIdentity & Pick<MemoryBank, 'bankId' | 'name' | 'mission'>,
    opts: { create: boolean },
  ): Promise<MemoryBank | null> {
    const where = { workspaceId_bankId: { workspaceId: caller.workspaceId, bankId: target.bankId } };
    const row =
      (await this.prisma.memoryBank.findUnique({ where })) ??
      (opts.create
        ? await this.create(caller, target.bankId, {
            projectId: target.projectId,
            agentKey: target.agentKey,
            ownerId: target.ownerId,
            name: target.name,
            mission: target.mission,
          })
        : null);
    return row && holdsRuntimeIdentity(row, target) ? row : null;
  }

  private async create(
    caller: MemoryCaller,
    bankId: string,
    defaults: Partial<Pick<MemoryBank, 'projectId' | 'agentKey' | 'ownerId' | 'name' | 'mission'>>,
  ): Promise<MemoryBank> {
    try {
      const row = await this.prisma.memoryBank.create({
        data: {
          workspaceId: caller.workspaceId,
          bankId,
          ...defaults,
          name: defaults.name ?? bankId,
          createdBy: caller.principal.userId,
        },
      });
      void this.audit.record({
        workspaceId: caller.workspaceId,
        actor: caller.principal.userId,
        action: 'memory.bank_created',
        params: {},
        target: bankId,
        ok: true,
      });
      return row;
    } catch (e) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      )
        return this.access.bank(caller, bankId);
      throw e;
    }
  }

  /** PUT: create or update. */
  async put(
    caller: MemoryCaller,
    bankId: string,
    dto: BankBodyDto,
  ): Promise<BankProfileResponse> {
    const existing = await this.access.find(caller, bankId);
    const out = await this.update(existing ?? (await this.ensure(caller, bankId)), dto);
    // A PUT that made the bank is audited as its creation alone (#1168).
    if (existing) this.recordWrite(caller.workspaceId, caller.principal.userId, existing.bankId, { action: 'memory.bank_updated', params: { op: 'put' } });
    return out;
  }

  /** PATCH: update a bank that exists. */
  async patch(
    caller: MemoryCaller,
    bankId: string,
    dto: BankBodyDto,
  ): Promise<BankProfileResponse> {
    return this.update(await this.access.bank(caller, bankId), dto);
  }

  async profile(
    caller: MemoryCaller,
    bankId: string,
  ): Promise<BankProfileResponse> {
    return bankProfile(await this.access.bank(caller, bankId));
  }

  async setDisposition(
    caller: MemoryCaller,
    bankId: string,
    disposition: DispositionDto,
  ): Promise<BankProfileResponse> {
    return this.update(await this.access.bank(caller, bankId), { disposition });
  }

  async config(
    caller: MemoryCaller,
    bankId: string,
  ): Promise<BankConfigResponse> {
    return bankConfig(await this.access.bank(caller, bankId));
  }

  async updateConfig(
    caller: MemoryCaller,
    bankId: string,
    updates: Record<string, unknown>,
  ): Promise<BankConfigResponse> {
    const bank = await this.access.bank(caller, bankId);
    return bankConfig(
      await this.prisma.memoryBank.update({
        where: { id: bank.id },
        data: readConfigUpdates(updates, bank),
      }),
    );
  }

  async resetConfig(caller: MemoryCaller, bankId: string): Promise<BankConfigResponse> {
    const bank = await this.access.bank(caller, bankId);
    return bankConfig(await this.prisma.memoryBank.update({
      where: { id: bank.id },
      data: {
        mission: '',
        disposition: DEFAULT_DISPOSITION as unknown as Prisma.InputJsonObject,
        enableObservations: null,
        observationsMission: null,
        maxObservationsPerScope: null,
        consolidationSourceFactsMaxTokens: null,
        consolidationSourceFactsMaxTokensPerObservation: null,
        consolidationStrategies: Prisma.DbNull,
      },
    }));
  }

  async delete(caller: MemoryCaller, bankId: string): Promise<DeleteResponse> {
    const bank = await this.access.bank(caller, bankId);
    // Its memories cascade with the row; their vectors are dropped right after.
    const unitIds = (
      await this.prisma.memoryUnit.findMany({
        where: { bankId: bank.id },
        select: { id: true },
      })
    ).map((u) => u.id);
    await this.prisma.memoryBank.delete({ where: { id: bank.id } });
    await this.units.dropVectors(bank.workspaceId, unitIds);
    // Uploads and export archives (#1165); a failure leaves them to workspace teardown's purge.
    await this.storage.purgePrefix(this.storage.memoryBankPrefix(bank.workspaceId, bank.id)).catch(() => undefined);
    void this.audit.record({
      workspaceId: caller.workspaceId,
      actor: caller.principal.userId,
      action: 'memory.bank_deleted',
      params: { name: bank.name, memories: unitIds.length },
      target: bankId,
      ok: true,
    });
    return {
      success: true,
      message: `Bank '${bankId}' deleted`,
      deleted_count: unitIds.length,
    };
  }

  private async update(
    bank: MemoryBank,
    dto: BankBodyDto,
  ): Promise<BankProfileResponse> {
    return bankProfile(
      await this.prisma.memoryBank.update({
        where: { id: bank.id },
        data: changesOf(dto, dispositionOf(bank)),
      }),
    );
  }
}
