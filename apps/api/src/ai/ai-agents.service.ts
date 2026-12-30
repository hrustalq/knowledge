import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type AgentRun, type AgentRunStep as StoredStep, type AiAgent } from '@prisma/client';
import {
  ACTIVE_RUNS_PAGE,
  UUID_RE,
  isMaintenanceAgent, MAINTENANCE_ACTIONS,
  AGENT_RUN_STAGES,
  AGENT_RUN_STEP_KINDS,
  ASSISTANT_TOOL_NAMES,
  BUILT_IN_AGENT_KEYS,
  LEARNING_TARGETS,
  isConnectorScopedAgent,
  isPageScopedAgent,
  isValidTimezone,
  resolveAgentMemoryPolicy,
  type ActiveAgentRun,
  type ActiveAgentRunsResponse,
  type AgentFinding,
  type AgentRunInput,
  type AgentRunStatus,
  type AgentRunStep,
  type AgentRunSummary,
  type AgentRunTargetsResponse,
  type AgentRunTrigger,
  type CostCurrency,
  type AiAgentChoice,
  type AiAgentSummary,
  type AiHealthResponse,
  type ListAgentRunStepsResponse,
  type ListAgentRunsResponse,
  type ModelTier,
  RUNNABLE_AGENTS,
} from '@knowledge/contracts';
import { BUILT_IN_AGENT_DEFAULTS } from '../agents/built-in-agents.js';
import { effortLevels } from './provider-endpoint.js';
import { definedProperties } from '@knowledge/utils/defined-properties';
import { AiSkillsService } from './ai-skills.service.js';
import { SkillPackageResolver } from '../skill-packages/skill-package-resolver.service.js';
import { PermissionService } from '../permissions/permission.service.js';
import { LISTED_PAGE } from '../common/listed-page.js';
import { visibilityWhere, WORKSPACE_AUDIENCE } from '../permissions/access-scope.js';
import { publicOperation, transitionRun } from '../agents/run-activity.js';
import { runTitles } from './run-titles.js';
import { RESTRICTED_RUN_PREFIX, mayReadRun, privateRunWhere, runFrameAddress } from './run-privacy.js';
import { EventsPublisher } from '../events/events.publisher.js';
import { currentLocale, t } from '../i18n/t.js';
import { methodologyScopes } from '../projects/methodology-scope.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AgentRegistryService, type AgentChoiceScope, type ResolvedAgent } from '../agents/agent-registry.service.js';
import { AiPluginsService } from './ai-plugins.service.js';
import { AiModelsService } from './ai-models.service.js';
import { AiUsageService } from './ai-usage.service.js';
import { AgentProducer } from '../agents/agent.producer.js';
import { agentRunLockKey } from '../agents/agent.constants.js';
import { withSubjectLock } from '../common/subject-lock.js';
import { nextRunOf, scheduleKindOf, weekdaysOf } from '../agents/agent-schedule.js';
import type { Principal } from '../auth/principal.js';
import type { CreateAiAgentDto, UpdateAiAgentDto } from './ai.dto.js';

/** The fields whose change restarts a time-of-day schedule's slot count. */
const SCHEDULE_SHAPE = [
  'scheduleProjectId',
  'scheduleAction',
  'scheduleEnabled',
  'scheduleKind',
  'scheduleMinutes',
  'scheduleTime',
  'scheduleWeekdays',
  'scheduleTimezone',
] as const;

/** Columns an admin can override. Order drives the "overridden" badges in the UI. */
const OVERRIDABLE = [
  'name',
  'description',
  'instructions',
  'tools',
  'skillIds',
  'memoryPolicy',
  'modelId',
  'effort',
  'temperature',
  'maxToolCalls',
  'timeoutMs',
] as const;

/**
 * The admin write surface for agents (docs/features/20).
 *
 * Deliberately separate from AgentRegistryService: resolving an agent happens
 * on background paths that run in the worker, while editing one is an
 * authenticated request that needs the plugin roster to validate a tool list.
 * That is the same Core/API split AiCoreModule has under AiModule, and it is
 * what keeps AgentCoreModule free of anything the worker cannot load.
 */
@Injectable()
export class AiAgentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: AgentRegistryService,
    private readonly plugins: AiPluginsService,
    private readonly models: AiModelsService,
    private readonly packages: SkillPackageResolver,
    private readonly skills: AiSkillsService,
    private readonly permissions: PermissionService,
  ) {}

  async list(workspaceId: string, principal: Principal): Promise<AiAgentSummary[]> {
    const [resolved, rows] = await Promise.all([
      this.registry.list(workspaceId),
      this.prisma.aiAgent.findMany({ where: { workspaceId } }),
    ]);
    const byKey = new Map(rows.map((row) => [row.key, row]));
    const visible = await this.pins(workspaceId, resolved.flatMap(agent => agent.skillIds), principal);
    return resolved.map(agent => toSummary(agent, byKey.get(agent.key) ?? null, visible));
  }

  /** Use execution's resolved roster and local plugin selection. No probes or test runs. */
  async health(workspaceId: string): Promise<AiHealthResponse> {
    const [roster, tools] = await Promise.all([this.registry.list(workspaceId), this.plugins.toolsFor(workspaceId)]);
    const enabled = roster.filter(agent => agent.enabled);
    const available = new Set(tools.map(tool => tool.function.name));
    const ids = new Set(enabled.flatMap(agent => agent.blueprintId ? [agent.blueprintId] : []));
    const scopes = await methodologyScopes(this.prisma, workspaceId, [...ids], currentLocale());
    const findings: AiHealthResponse['findings'] = [];
    for (const agent of enabled) {
      const scope = agent.blueprintId ? scopes.get(agent.blueprintId) : null;
      const target = {
        agentKey: agent.key,
        agentName: agent.name,
        methodology: scope?.name ?? agent.blueprintId,
        projects: scope?.projects ?? [],
      };
      if (!agent.config.enabled) {
        findings.push({ ...target, check: 'noProvider', evidence: [] });
      } else if (agent.pinnedModelId && agent.config.modelId !== agent.pinnedModelId) {
        findings.push({ ...target, check: 'fallback', evidence: [agent.config.model] });
      }
      const missing = agent.tools.filter(name => this.plugins.isPluginTool(name) && !available.has(name));
      if (missing.length) findings.push({ ...target, check: 'missingTools', evidence: [...new Set(missing)] });
    }
    return { checkedAt: new Date().toISOString(), checkedAgents: enabled.length, findings };
  }

  /**
   * Viewer-safe: names only. No prompts, no tool lists, no provider endpoints.
   *
   * `all` names every agent rather than the ones offered in the composer. A
   * thread, a learning or a run can carry any agent's key — a background agent
   * answering a mention (#70), a learning taught to the curator — and a key
   * nobody can name renders as itself.
   */
  async choices(workspaceId: string, scope: AgentChoiceScope = 'offered'): Promise<AiAgentChoice[]> {
    return this.registry.choices(workspaceId, scope);
  }

  /**
   * Upsert the sparse override row. A built-in has no row until this is first
   * called, which is what keeps an untouched workspace inheriting every future
   * improvement to a shipped prompt.
   */
  async update(workspaceId: string, key: string, dto: UpdateAiAgentDto, principal: Principal): Promise<AiAgentSummary> {
    const userId = principal?.userId;
    const isBuiltIn = (BUILT_IN_AGENT_KEYS as readonly string[]).includes(key);
    const existing = await this.prisma.aiAgent.findUnique({ where: { workspaceId_key: { workspaceId, key } } });
    if (!isBuiltIn && !existing) throw new NotFoundException(t('error.ai.agentNotFound', { key }));
    // A methodology's agent (#1127) is its methodology's text: here, only the
    // switch and the model pin, the overrides an admin keeps on top of it.
    if (existing?.blueprintId && Object.keys(dto).some((field) => !METHODOLOGY_AGENT_FIELDS.has(field))) {
      throw new BadRequestException(t('error.ai.agentFromMethodology', { key }));
    }

    const skillIds = await this.validate(workspaceId, principal, dto.tools ?? undefined, dto.skillIds ?? undefined, dto.modelId ?? undefined);

    // Turning a schedule on names its owner: unattended runs execute as this
    // person and are capped by their role. There is no ambient identity to fall
    // back on, so enabling without one is refused rather than quietly running as
    // nobody.
    let scheduleOwner: string | null | undefined;
    if (dto.scheduleEnabled) scheduleOwner = userId ?? existing?.scheduleOwner ?? null;

    if (isMaintenanceAgent(key)) {
      const projectId = dto.scheduleProjectId === undefined ? existing?.scheduleProjectId : dto.scheduleProjectId;
      const mode = dto.scheduleAction ?? existing?.scheduleAction ?? 'report';
      if ((mode !== 'report' && mode !== (key === 'board-groomer' ? 'apply' : 'propose')) ||
          ((dto.scheduleEnabled ?? existing?.scheduleEnabled) && !projectId) ||
          (projectId && (!await this.prisma.project.findFirst({ where: { id: projectId, workspaceId, restricted: false } }) ||
            (principal.apiKey?.projectIds && !principal.apiKey.projectIds.includes(projectId))))) {
        throw new BadRequestException(t('agent.maintenanceScope'));
      }
      if (dto.scheduleAction || dto.scheduleProjectId !== undefined) scheduleOwner = userId;
      // Choosing a different project never carries a previous opt-in along.
      if (dto.scheduleProjectId !== undefined && dto.scheduleProjectId !== existing?.scheduleProjectId) {
        dto.scheduleAction ??= 'report';
      }
    } else if (dto.scheduleProjectId != null || dto.scheduleAction) {
      throw new BadRequestException(t('agent.maintenanceScope'));
    }
    const data = {
      scheduleProjectId: dto.scheduleProjectId,
      scheduleAction: dto.scheduleAction,
      name: dto.name,
      description: dto.description,
      instructions: dto.instructions,
      tools: dto.tools ?? undefined,
      skillIds: dto.skillIds === null ? Prisma.DbNull : skillIds,
      memoryPolicy: memoryPolicyInput(dto.memoryPolicy, existing?.memoryPolicy),
      modelId: dto.modelId,
      effort: dto.effort,
      temperature: dto.temperature,
      maxToolCalls: dto.maxToolCalls,
      timeoutMs: dto.timeoutMs,
      enabled: dto.enabled,
      scheduleMinutes: dto.scheduleMinutes,
      scheduleKind: dto.scheduleKind,
      scheduleTime: dto.scheduleTime,
      scheduleWeekdays: scheduleWeekdaysInput(dto.scheduleWeekdays),
      scheduleTimezone: dto.scheduleTimezone,
      scheduleNote: dto.scheduleNote,
      scheduleEnabled: dto.scheduleEnabled,
      scheduleOwner,
    };

    if (data.scheduleEnabled && !data.scheduleOwner && !existing?.scheduleOwner) {
      throw new BadRequestException(t('error.ai.agentScheduleNeedsOwner'));
    }
    this.validateSchedule(dto, existing);

    // A changed shape restarts the slot count (#70): moving 09:00 to 08:00 at
    // ten o'clock must not fire "the missed 08:00" the moment it is saved.
    const reshaped = SCHEDULE_SHAPE.some((field) => dto[field] !== undefined);
    let scheduleChangedAt: Date | undefined;
    if (reshaped) scheduleChangedAt = new Date();

    const written = definedProperties({ ...data, scheduleChangedAt });
    await this.prisma.aiAgent.upsert({
      where: { workspaceId_key: { workspaceId, key } },
      create: { workspaceId, key, builtIn: isBuiltIn, createdBy: userId ?? null, ...written },
      update: written,
    });
    this.registry.invalidate(workspaceId);
    return this.get(workspaceId, key, principal);
  }

  /**
   * Drop the override row entirely, so every field falls back to the code
   * default. For a custom agent there is no default to fall back to, so this
   * would delete it outright — use remove() for that, deliberately.
   */
  async reset(workspaceId: string, key: string, principal: Principal): Promise<AiAgentSummary> {
    if (!(BUILT_IN_AGENT_KEYS as readonly string[]).includes(key)) {
      throw new BadRequestException(t('error.ai.agentNotBuiltIn', { key }));
    }
    await this.prisma.aiAgent.deleteMany({ where: { workspaceId, key } });
    this.registry.invalidate(workspaceId);
    return this.get(workspaceId, key, principal);
  }

  /** `minTier` is not on the route's DTO: only a copy of a methodology's agent carries one (#1314). */
  async create(workspaceId: string, dto: CreateAiAgentDto & { minTier?: ModelTier | null }, principal: Principal): Promise<AiAgentSummary> {
    const userId = principal?.userId;
    const key = dto.key.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{1,59}$/.test(key)) {
      throw new BadRequestException(t('error.ai.agentKeyInvalid'));
    }
    // A custom agent shadowing a built-in would make `resolve` ambiguous and
    // silently take over a call site, so the namespace is closed at the front.
    // `mcp` is the learning target for external agents (#305): a custom agent
    // under it would be handed their learnings.
    if ((LEARNING_TARGETS as readonly string[]).includes(key)) {
      throw new BadRequestException(t('error.ai.agentIsBuiltInCreate', { key }));
    }
    const clash = await this.prisma.aiAgent.findUnique({ where: { workspaceId_key: { workspaceId, key } } });
    if (clash) throw new BadRequestException(t('error.ai.agentNameTaken', { key }));

    const skillIds = await this.validate(workspaceId, principal, dto.tools, dto.skillIds, dto.modelId ?? undefined);
    await this.prisma.aiAgent.create({
      data: {
        workspaceId,
        key,
        builtIn: false,
        name: dto.name,
        description: dto.description,
        instructions: dto.instructions,
        tools: dto.tools ?? [],
        skillIds: skillIds ?? [],
        memoryPolicy: dto.memoryPolicy ? resolveAgentMemoryPolicy(dto.memoryPolicy) as unknown as Prisma.InputJsonValue : undefined,
        modelId: dto.modelId ?? null,
        minTier: dto.minTier ?? null,
        createdBy: userId ?? null,
      },
    });
    this.registry.invalidate(workspaceId);
    return this.get(workspaceId, key, principal);
  }

  async remove(workspaceId: string, key: string): Promise<void> {
    if ((BUILT_IN_AGENT_KEYS as readonly string[]).includes(key)) {
      throw new BadRequestException(t('error.ai.agentIsBuiltInDelete', { key }));
    }
    // A methodology's agent goes when the methodology stops declaring it (switched off), never here.
    if (await this.prisma.aiAgent.count({ where: { workspaceId, key, blueprintId: { not: null } } })) {
      throw new BadRequestException(t('error.ai.agentFromMethodology', { key }));
    }
    const deleted = await this.prisma.aiAgent.deleteMany({ where: { workspaceId, key } });
    if (deleted.count === 0) throw new NotFoundException(t('error.ai.agentNotFound', { key }));
    this.registry.invalidate(workspaceId);
  }

  async get(workspaceId: string, key: string, principal: Principal): Promise<AiAgentSummary> {
    const [agent, row] = await Promise.all([
      this.registry.resolve(workspaceId, key),
      this.prisma.aiAgent.findUnique({ where: { workspaceId_key: { workspaceId, key } } }),
    ]);
    return toSummary(agent, row, await this.pins(workspaceId, agent.skillIds ?? [], principal));
  }

  /**
   * An enabled schedule must be able to fire, judged on the row as it will be
   * after this write: the field from the request where it names one (null
   * included), the stored one otherwise. Checked whenever the result is
   * enabled, not only on the request that enables it — switching an enabled
   * schedule to weekly without weekdays would otherwise save a schedule that
   * silently never runs.
   */
  private validateSchedule(dto: UpdateAiAgentDto, existing: AiAgent | null): void {
    if (dto.scheduleTimezone && !isValidTimezone(dto.scheduleTimezone)) {
      throw new BadRequestException(t('error.ai.agentScheduleBadTimezone', { zone: dto.scheduleTimezone }));
    }
    const enabled = dto.scheduleEnabled ?? existing?.scheduleEnabled ?? false;
    if (!enabled) return;
    const pick = <K extends (typeof SCHEDULE_SHAPE)[number]>(field: K) =>
      dto[field] !== undefined ? dto[field] : existing?.[field];
    const kind = scheduleKindOf(pick('scheduleKind') ?? null);
    if (kind === 'interval') {
      if (!pick('scheduleMinutes')) throw new BadRequestException(t('error.ai.agentScheduleNeedsInterval'));
      return;
    }
    if (!pick('scheduleTime')) throw new BadRequestException(t('error.ai.agentScheduleNeedsTime'));
    if (kind === 'weekly' && !weekdaysOf(pick('scheduleWeekdays'))?.length) {
      throw new BadRequestException(t('error.ai.agentScheduleNeedsWeekdays'));
    }
  }

  /**
   * Cross-tenant ids and unknown tool names are rejected on write rather than
   * at call time: a turn that quietly drops half its tools because a plugin was
   * renamed is far harder to diagnose than a 400 at the moment of saving.
   */
  private async validate(
    workspaceId: string,
    principal: Principal,
    tools?: string[],
    skillIds?: string[],
    modelId?: string | null,
  ) {
    if (tools?.length) {
      const pluginTools = await this.plugins.toolsFor(workspaceId);
      const known = new Set<string>([
        ...ASSISTANT_TOOL_NAMES,
        ...pluginTools.map((tool) => tool.function.name),
      ]);
      const unknown = tools.filter((name) => !known.has(name));
      if (unknown.length) throw new BadRequestException(t('error.ai.agentUnknownTools', { tools: unknown.join(', ') }));
    }
    if (modelId) await this.models.assertInWorkspace(workspaceId, [modelId]);
    if (!skillIds) return undefined;
    const ids = [...new Set(skillIds.map(id => id.toLowerCase()))];
    const visible = await this.pins(workspaceId, ids, principal);
    if (visible.size !== ids.length) throw new BadRequestException(t('error.ai.agentUnknownSkill'));
    return ids;
  }

  // Configuration is workspace-wide. Recheck cached IDs against the reader on every response.
  private async pins(workspaceId: string, raw: string[], principal: Principal) {
    const visible = new Map<string, PackagePin | null>();
    const ids = [...new Set(raw.map(id => id.toLowerCase()).filter(id => UUID_RE.test(id)))];
    if (!ids.length) return visible;
    const legacy = await this.prisma.aiSkill.findMany({
      where: { workspaceId, kind: 'skill', id: { in: ids }, enabled: true, curation: { not: 'archived' } },
      select: { id: true, projectId: true },
    });
    const keyProjects = principal.apiKey?.projectIds;
    const projects = legacy.flatMap(row => row.projectId ? [row.projectId] : []);
    const allowed = projects.length ? await this.skills.visibleProjects(await this.permissions.scopeFor(principal, workspaceId), projects) : null;
    for (const { id, projectId } of legacy) {
      if (projectId && (!allowed?.has(projectId) || (keyProjects?.length && !keyProjects.includes(projectId)))) continue;
      visible.set(id, null);
    }
    const context = { principal, workspaceId, audience: WORKSPACE_AUDIENCE };
    for (const id of ids) {
      if (visible.has(id)) continue;
      const entry = await this.packages.find(context, id);
      if (entry && (entry.target.kind === 'built-in' || entry.target.kind === 'workspace')) {
        visible.set(id, { installationId: id, taskRoles: entry.taskRoles });
      }
    }
    return visible;
  }
}

function memoryPolicyInput(value: UpdateAiAgentDto['memoryPolicy'], current: unknown) {
  if (value === undefined) return undefined;
  if (value === null) return Prisma.DbNull;
  // A learning-only PATCH must never turn retention back on (or vice versa).
  const previous = resolveAgentMemoryPolicy(current);
  const retention = value.mode === undefined && value.personal === undefined && value.project === undefined ? previous : value;
  return resolveAgentMemoryPolicy({ ...retention, skillLearning: value.skillLearning ?? previous.skillLearning }) as unknown as Prisma.InputJsonValue;
}

function scheduleWeekdaysInput(value: UpdateAiAgentDto['scheduleWeekdays']) {
  if (value === undefined) return undefined;
  if (value === null) return Prisma.DbNull;
  return [...new Set(value)].sort((a, b) => a - b);
}

/** What an admin may change on a methodology's agent: its switch and its model pin. */
const METHODOLOGY_AGENT_FIELDS = new Set(['enabled', 'modelId']);

type PackagePin = NonNullable<AiAgentSummary['packagePins']>[number];

function toSummary(agent: ResolvedAgent, row: AiAgent | null, visible: Map<string, PackagePin | null>): AiAgentSummary {
  const skillIds = [...new Set((agent.skillIds ?? []).map(id => id.toLowerCase()))].filter(id => visible.has(id));
  return {
    id: row?.id ?? null,
    key: agent.key,
    builtIn: agent.builtIn,
    blueprintId: agent.blueprintId,
    minTier: agent.minTier,
    name: agent.name,
    description: agent.description,
    instructions: agent.instructions,
    availableTools: agent.builtIn && Object.hasOwn(BUILT_IN_AGENT_DEFAULTS, agent.key)
      ? BUILT_IN_AGENT_DEFAULTS[agent.key as keyof typeof BUILT_IN_AGENT_DEFAULTS].tools
      : [...ASSISTANT_TOOL_NAMES],
    tools: agent.tools,
    skillIds,
    packagePins: skillIds.flatMap(id => visible.get(id) ?? []),
    memoryPolicy: agent.memoryPolicy,
    modelId: row?.modelId ?? null,
    effort: agent.effort,
    effortLevels: effortLevels(agent.config, agent.config.model),
    model: agent.config.model,
    providerName: agent.config.providerName,
    temperature: agent.config.temperature,
    maxToolCalls: agent.config.maxToolCalls,
    timeoutMs: agent.config.timeoutMs,
    surfaces: agent.surfaces,
    runnable: RUNNABLE_AGENTS.has(agent.key),
    requires: agent.requires,
    missing: agent.missing,
    purpose: agent.purpose,
    enabled: agent.enabled,
    overridden: row ? OVERRIDABLE.filter((field) => row[field] !== null) : [],
    scheduleEnabled: row?.scheduleEnabled ?? false,
    scheduleKind: scheduleKindOf(row?.scheduleKind ?? null),
    scheduleMinutes: row?.scheduleMinutes ?? null,
    scheduleTime: row?.scheduleTime ?? null,
    scheduleWeekdays: weekdaysOf(row?.scheduleWeekdays),
    scheduleTimezone: row?.scheduleTimezone ?? null,
    scheduleNote: row?.scheduleNote ?? null,
    scheduleProjectId: row?.scheduleProjectId ?? null,
    scheduleAction: MAINTENANCE_ACTIONS.find(a => a === row?.scheduleAction) ?? 'report',
    scheduleOwner: row?.scheduleOwner ?? null,
    lastRunAt: row?.lastRunAt?.toISOString() ?? null,
    // Only a schedule that can actually start has a next run: an owner is
    // what the sweeper requires, and the agent must have an executor.
    nextRunAt:
      row?.scheduleOwner && agent.enabled && RUNNABLE_AGENTS.has(agent.key)
        ? (nextRunOf(row)?.toISOString() ?? null)
        : null,
    updatedAt: row?.updatedAt.toISOString() ?? null,
  };
}

/** Page size for the run list — the merge-request list's cursor convention. */
const RUNS_PAGE = 25;
/** Steps per page of a run's log (#1247). */
const STEPS_PAGE = 200;

/**
 * Starting and reading background runs (docs/features/20).
 *
 * `createdBy` comes from the authenticated caller and is never optional: a run
 * with nobody to bill or authorise as is the defect this feature exists not to
 * repeat (auto-triggered workflow runs bill a non-UUID and their spend is
 * silently dropped).
 */
@Injectable()
export class AgentRunsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: AgentRegistryService,
    private readonly usage: AiUsageService,
    private readonly producer: AgentProducer,
    private readonly events: EventsPublisher,
    private readonly permissions: PermissionService,
  ) {}

  runnable(workspaceId: string) {
    return this.registry.runnable(workspaceId);
  }

  private repositories(workspaceId: string, projectId?: string) {
    return {
      workspaceId,
      enabled: true,
      kind: { in: ['codebase', 'markdown-git'] },
      project: { restricted: false },
      ...(projectId ? { projectId } : {}),
    };
  }

  /** Findings are shared with the workspace. Apply the worker's audience at both selection and submission. */
  private async pageFilter(workspaceId: string, principal: Principal): Promise<Prisma.DocumentWhereInput> {
    const scope = await this.permissions.toolScope({ workspaceId, principal, audience: WORKSPACE_AUDIENCE });
    return { workspaceId, archivedAt: null, ...LISTED_PAGE, AND: [visibilityWhere(scope)] };
  }

  async targets(workspaceId: string, key: string, principal: Principal): Promise<AgentRunTargetsResponse> {
    if (!(await this.runnable(workspaceId)).some((agent) => agent.key === key)) {
      throw new BadRequestException(t('error.ai.agentNotBackground', { key }));
    }
    const agent = await this.registry.resolve(workspaceId, key);
    const result: AgentRunTargetsResponse = {
      pages: [], repositories: [], effort: agent.effort, effortLevels: effortLevels(agent.config, agent.config.model),
    };
    if (isPageScopedAgent(key)) {
      result.pages = await this.prisma.document.findMany({
        where: await this.pageFilter(workspaceId, principal),
        select: { id: true, title: true, projectId: true },
        orderBy: [{ title: 'asc' }, { id: 'asc' }],
      });
    } else if (isConnectorScopedAgent(key)) {
      result.repositories = await this.prisma.connector.findMany({
        where: this.repositories(workspaceId),
        select: { id: true, name: true },
        orderBy: { name: 'asc' },
      });
    }
    return result;
  }

  async start(
    workspaceId: string,
    agentKey: string,
    principal: Principal,
    // `projectId` only narrows which repository is chosen; the run stores the connector.
    input: AgentRunInput & { projectId?: string } = {},
  ): Promise<AgentRunSummary> {
    const agent = await this.registry.resolve(workspaceId, agentKey);
    if (!agent.enabled) throw new BadRequestException(t('error.ai.agentDisabled', { key: agentKey }));
    if (!RUNNABLE_AGENTS.has(agentKey)) {
      throw new BadRequestException(t('error.ai.agentNotBackground', { key: agentKey }));
    }
    // A connector-scoped agent (docs/features/31) reads one repository. The
    // scope is settled here, where the person who pressed Run can be told what
    // is wrong, rather than in the worker where the run would simply fail:
    // a named connector must be an enabled repository in this workspace, and
    // an unnamed one is fine only when there is exactly one to choose — in
    // the named project, when there is one (#553).
    const connectorId = await this.resolveScope(workspaceId, agentKey, input.connectorId, input.projectId);
    // Pages only mean something to an executor that reads pages; anything else
    // would ignore them and run workspace-wide, which is not what was asked.
    const documentIds = input.documentIds === undefined ? null : [...new Set(input.documentIds)];
    if (documentIds && !isPageScopedAgent(agentKey)) {
      throw new BadRequestException(t('error.ai.agentNotPageScoped', { key: agentKey }));
    }
    if (documentIds) {
      const where = await this.pageFilter(workspaceId, principal);
      const eligible = await this.prisma.document.count({ where: { ...where, id: { in: documentIds } } });
      if (!eligible || eligible !== documentIds.length) {
        throw new BadRequestException(t('error.ai.agentPagesInvalid'));
      }
    }
    // Checked at enqueue and again in the processor: a queued run can wait long
    // enough for the month's quota to be spent by something else.
    await this.usage.assertWithinBudget(workspaceId, principal.userId);

    // A run about one page carries that page as its subject (#1248), the key
    // the trigger guard already reads, so the processor runs it after any other
    // agent's run on the same page instead of beside it.
    // ponytail: a multi-page run stays unscoped (per-agent lock only); give it one subject row per page if overlapping page sets collide in practice.
    const projectId = isMaintenanceAgent(agentKey)
      ? input.projectId ?? (await this.prisma.aiAgent.findUnique({ where: { workspaceId_key: { workspaceId, key: agentKey } } }))?.scheduleProjectId
      : null;
    const pageKey = documentIds?.length === 1 ? `doc:${documentIds[0]}` : null;
    const subjectKey = projectId ? RESTRICTED_RUN_PREFIX + projectId : pageKey;

    // Back-pressure, the ConnectorScheduleSweeper rule: one run per agent at a
    // time, so an impatient second click queues nothing. Count and insert under
    // one lock (#815), or two clicks both count zero. A page run counts only
    // this agent's runs on that page, and an unscoped run only unscoped ones:
    // a workspace-wide pass never blocks a page run, nor the reverse (#1248).
    const run = await withSubjectLock(this.prisma, agentRunLockKey(workspaceId, agentKey), async () => {
      const inFlight = await this.prisma.agentRun.count({
        where: { workspaceId, agentKey, subjectKey, status: { in: ['pending', 'running'] } },
      });
      if (inFlight > 0) {
        throw new ConflictException({
          statusCode: 409,
          message: t('error.ai.agentRunInFlight', { key: agentKey }),
          reason: 'in-flight',
        });
      }

      const row = await this.prisma.aiAgent.findUnique({ where: { workspaceId_key: { workspaceId, key: agentKey } } });
      if (row?.enabled === false) throw new BadRequestException(t('error.ai.agentDisabled', { key: agentKey }));
      if (isMaintenanceAgent(agentKey) && (!projectId || (principal.apiKey?.projectIds && !principal.apiKey.projectIds.includes(projectId)) ||
          !await this.prisma.project.findFirst({ where: { id: projectId, workspaceId, restricted: false } }))) {
        throw new BadRequestException(t('agent.maintenanceScope'));
      }
      const runInput: Record<string, Prisma.InputJsonValue> = {};
      if (input.taskRole) {
        runInput.taskRole = input.taskRole;
        if (input.skillScript) runInput.skillScript = input.skillScript;
      }
      if (principal.apiKey) runInput.apiKeyId = principal.apiKey.id;
      if (input.effort) runInput.effort = input.effort;
      if (input.note) runInput.note = input.note;
      if (connectorId) runInput.connectorId = connectorId;
      if (documentIds) runInput.documentIds = documentIds;
      return this.prisma.agentRun.create({
        data: {
          workspaceId,
          agentKey,
          agentId: row?.id ?? null,
          trigger: 'manual',
          ...(projectId && { projectId }),
          subjectKey,
          createdBy: principal.userId,
          locale: principal.locale,
          input: Object.keys(runInput).length ? runInput : undefined,
        },
      });
    });
    await this.producer.enqueue(run.id);
    const behind = await this.blockers(workspaceId, [run], principal);
    return toRunSummary(run, agent.name, behind);
  }

  /**
   * The repository a connector-scoped run reads, or null for an agent that
   * takes no scope. Read through prisma rather than ConnectorsService — this
   * module has no edge to the connectors layer and needs only four columns.
   *
   * A restricted project's repository is never eligible: the run reads as its
   * owner clamped to the workspace (its findings are read by everyone), so
   * the worker would refuse it as not found (#553). Leaving it out here also
   * keeps its name out of the error that lists a project's candidates.
   */
  private async resolveScope(
    workspaceId: string,
    agentKey: string,
    requested?: string,
    projectId?: string,
  ): Promise<string | null> {
    if (!isConnectorScopedAgent(agentKey)) return null;
    const eligible = this.repositories(workspaceId, projectId);
    if (requested) {
      const row = await this.prisma.connector.findFirst({ where: { id: requested, ...eligible }, select: { id: true } });
      if (!row) throw new BadRequestException(t('error.ai.agentConnectorInvalid', { id: requested }));
      return row.id;
    }
    const rows = await this.prisma.connector.findMany({
      where: eligible,
      select: { id: true, name: true },
      orderBy: { createdAt: 'asc' },
      take: projectId ? 10 : 2,
    });
    if (rows.length === 1) return rows[0].id;
    if (!projectId) throw new BadRequestException(t('error.ai.agentNeedsConnector', { key: agentKey }));
    throw new BadRequestException(
      rows.length === 0
        ? t('error.ai.agentProjectNoRepository', { key: agentKey })
        : t('error.ai.agentProjectManyRepositories', { key: agentKey, names: rows.map((r) => r.name).join(', ') }),
    );
  }

  /** The closed topbar pays only for a count. Keep the open page and
   * its total in the same snapshot as claims, retries and completions. */
  async active(workspaceId: string, principal: Principal, offset?: number): Promise<ActiveAgentRunsResponse> {
    const where = { workspaceId, status: { in: ['pending', 'running'] }, ...privateRunWhere(principal) };
    const count = () => this.prisma.agentRun.count({ where });
    if (offset === undefined) return { total: await count(), offset: 0, runs: [] };
    return this.prisma.withTransaction(async () => {
      const total = await count();
      if (!total) return { total, offset: 0, runs: [] };
      const last = Math.floor((total - 1) / ACTIVE_RUNS_PAGE) * ACTIVE_RUNS_PAGE;
      const skip = Math.min(last, Math.max(0, offset));
      const page = await this.prisma.agentRun.findMany({
        where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip, take: ACTIVE_RUNS_PAGE,
        select: {
          id: true, subjectKey: true, input: true, agentKey: true, status: true, startedAt: true, createdAt: true,
          stage: true, model: true, promptHash: true,
        },
      });
      const scope = await this.permissions.scopeFor(principal, workspaceId);
      const titles = await runTitles(this.prisma, scope, principal, page);
      const behind = await this.blockers(workspaceId, page, principal);
      const actions = await this.latestActions(workspaceId, page);
      const runs = page.map<ActiveAgentRun>((row) => {
        const status = row.status === 'running' ? 'running' : 'pending';
        const blocker = status === 'pending' && row.subjectKey && behind.get(row.subjectKey);
        return {
          id: row.id, ...titles.get(row.id)!.title, status,
          queuedBehind: blocker ? { agentName: blocker.agentName } : null,
          // A final ledger stamp is attribution, not an active call.
          model: status === 'running' && !row.promptHash ? row.model : null,
          stage: status === 'running' ? publicStage(row.stage) : null,
          action: actions.get(row.id) ?? null,
        };
      });
      return { total, offset: skip, runs };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  /** One indexed reverse lookup per active attempt in a single round trip.
   * Neither the first 200 steps nor unbounded evidence enter the API process. */
  private async latestActions(workspaceId: string, page: Pick<AgentRun, 'id' | 'status'>[]): Promise<Map<string, ActiveAgentRun['action']>> {
    const ids = page.filter((r) => r.status === 'running').map((r) => r.id);
    if (!ids.length) return new Map();
    const rows = await this.prisma.$queryRaw<Pick<StoredStep, 'runId' | 'kind' | 'name' | 'ok'>[]>`
      SELECT r.id AS "runId", s.kind, s.name, s.ok
      FROM agent_runs r
      CROSS JOIN LATERAL (
        SELECT kind, name, ok FROM agent_run_steps
        WHERE run_id = r.id AND workspace_id = r.workspace_id AND attempt = r.attempt
          AND kind IN ('tool-start', 'tool', 'model-start', 'model', 'warning', 'truncated')
        ORDER BY id DESC LIMIT 1
      ) s
      WHERE r.workspace_id = ${workspaceId}::uuid AND r.id = ANY(${ids}::uuid[])`;
    return new Map(rows.map(row => [row.runId, publicAction(row)]));
  }

  /** `principal`: a memo's analysis is listed for its uploader only (#1089, `privateRunWhere`). */
  async list(
    workspaceId: string,
    opts: { agentKey?: string; status?: string; cursor?: string; findings?: boolean },
    principal: Principal,
  ): Promise<ListAgentRunsResponse> {
    const where = {
      workspaceId,
      ...(opts.agentKey ? { agentKey: opts.agentKey } : {}),
      ...(opts.status ? { status: opts.status } : {}),
      ...privateRunWhere(principal),
    };
    const rows = await this.prisma.agentRun.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: RUNS_PAGE + 1,
      ...(opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, RUNS_PAGE);

    // Counts come from a groupBy over the same scope minus the status filter,
    // so the tab badges reflect every status under the current search — the
    // merge-request list's `counts` reasoning.
    const { status: _ignored, ...baseWhere } = where as Record<string, unknown>;
    const grouped = await this.prisma.agentRun.groupBy({
      by: ['status'],
      where: baseWhere,
      _count: { _all: true },
    });
    const counts = { pending: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0 } as Record<
      AgentRunStatus,
      number
    >;
    for (const g of grouped) {
      if (g.status in counts) counts[g.status as AgentRunStatus] = g._count._all;
    }

    const names = new Map((await this.registry.list(workspaceId)).map((a) => [a.key, a.name]));
    const behind = await this.blockers(workspaceId, page, principal, names);
    const summaries = page.map((run) => toRunSummary(run, names.get(run.agentKey) ?? run.agentKey, behind));
    await this.restrictCitations(workspaceId, principal, page, summaries, opts.findings);
    return {
      runs: summaries,
      nextCursor: rows.length > RUNS_PAGE ? page[page.length - 1].id : null,
      counts,
    };
  }

  async get(workspaceId: string, id: string, principal: Principal, findings = false): Promise<AgentRunSummary> {
    const run = await this.readable(workspaceId, id, principal);
    const agent = await this.registry.resolve(workspaceId, run.agentKey).catch(() => null);
    const summary = toRunSummary(run, agent?.name ?? run.agentKey, await this.blockers(workspaceId, [run], principal));
    await this.restrictCitations(workspaceId, principal, [run], [summary], findings);
    return summary;
  }

  /** A finding can paraphrase a page. Hide the whole finding if any citation is inaccessible.
   * Keep the original index so an action never targets its newly adjacent neighbour. */
  private async restrictCitations(
    workspaceId: string, principal: Principal, runs: AgentRun[], summaries: AgentRunSummary[], include = false,
  ) {
    const findings = runs.map((r) => include && Array.isArray(r.findings) ? r.findings as unknown as AgentFinding[] : []);
    const ids = new Set(findings.flat().flatMap((f) => f.documentIds));
    const requests = summaries.flatMap(r => r.subjectKey?.startsWith('mr:') ? [r.subjectKey.slice(3)] : []);
    for (const r of summaries) if (r.subjectKey?.startsWith('doc:')) ids.add(r.subjectKey.slice(4));
    const visible = new Set<string>();
    const visibleRequests = new Set<string>();
    if (ids.size || requests.length) {
      const scope = await this.permissions.scopeFor(principal, workspaceId);
      const document = { workspaceId, AND: [visibilityWhere(scope)] };
      if (ids.size) {
        const pages = await this.prisma.document.findMany({
          where: { ...document, id: { in: [...ids] } }, select: { id: true },
        });
        for (const page of pages) visible.add(page.id);
      }
      if (requests.length) {
        const rows = await this.prisma.mergeRequest.findMany({
          where: { id: { in: requests }, document }, select: { id: true },
        });
        for (const row of rows) visibleRequests.add(row.id);
      }
    }
    for (const [i, summary] of summaries.entries()) {
      if (summary.subjectKey?.startsWith('doc:') && !visible.has(summary.subjectKey.slice(4))) summary.subjectKey = null;
      if (summary.subjectKey?.startsWith('mr:') && !visibleRequests.has(summary.subjectKey.slice(3))) summary.subjectKey = null;
      if (!include) continue;
      summary.findings = findings[i].flatMap((f, runIndex) =>
        f.documentIds.every((id) => visible.has(id)) ? [{ ...f, runIndex }] : []);
      summary.findingCount = summary.findings.length;
    }
  }

  /**
   * A run's step log (#1247), oldest first from `cursor` (the last step id
   * read), with what its model calls cost so far. Read under the run's own
   * rule: a private run's steps are as missing as the run.
   */
  async steps(workspaceId: string, id: string, principal: Principal, cursor?: string): Promise<ListAgentRunStepsResponse> {
    await this.readable(workspaceId, id, principal);
    const after = cursor && /^\d{1,18}$/.test(cursor) ? BigInt(cursor) : null;
    const [rows, billed] = await Promise.all([
      this.prisma.agentRunStep.findMany({
        where: { runId: id, ...(after === null ? {} : { id: { gt: after } }) },
        orderBy: { id: 'asc' },
        take: STEPS_PAGE + 1,
      }),
      this.prisma.aiUsage.groupBy({
        by: ['costCurrency', 'estimated'],
        where: { workspaceId, agentRunId: id },
        _count: { _all: true },
        _sum: { totalTokens: true, costMicros: true },
      }),
    ]);
    const page = rows.slice(0, STEPS_PAGE);
    const costs = new Map<CostCurrency, number>();
    for (const g of billed) {
      const currency = g.costCurrency as CostCurrency;
      if (g._sum.costMicros !== null) costs.set(currency, (costs.get(currency) ?? 0) + g._sum.costMicros);
    }
    return {
      steps: page.map(toStep),
      nextCursor: rows.length > STEPS_PAGE ? page[page.length - 1].id.toString() : null,
      usage: {
        calls: billed.reduce((n, g) => n + g._count._all, 0),
        totalTokens: billed.reduce((n, g) => n + (g._sum.totalTokens ?? 0), 0),
        estimated: billed.some((g) => g.estimated),
        costs: [...costs].map(([currency, micros]) => ({ currency, micros })),
      },
    };
  }

  /**
   * Cancel a pending or running run (#1247): one guarded write to `cancelled`.
   * A pending run never starts — the claim takes only `pending` — and a
   * running one stops before its next step, when the worker's next guarded
   * write lands nothing. 409 for a run that has already settled.
   */
  async cancel(workspaceId: string, id: string, principal: Principal): Promise<AgentRunSummary> {
    const run = await this.readable(workspaceId, id, principal);
    const cancelled = await transitionRun(this.prisma, run, 'cancelled', {
      where: { id, status: { in: ['pending', 'running'] } },
      data: { status: 'cancelled', stage: null, finishedAt: new Date() },
    });
    if (cancelled.count === 0) {
      throw new ConflictException({
        statusCode: 409,
        message: t('error.ai.agentRunNotCancellable', { id }),
        reason: 'settled',
      });
    }
    await this.events.publish({ type: 'agent.run.cancelled', workspaceId, subjectId: id, ...runFrameAddress(run) });
    return this.get(workspaceId, id, principal);
  }

  /** The run, when this person may read it; a run of another workspace or a private one is a 404. */
  private async readable(workspaceId: string, id: string, principal: Principal): Promise<AgentRun> {
    const run = await this.prisma.agentRun.findUnique({ where: { id } });
    if (!run || run.workspaceId !== workspaceId || !mayReadRun(run, principal)) {
      throw new NotFoundException(t('error.ai.agentRunNotFound', { id }));
    }
    return run;
  }

  /**
   * Why a pending run is waiting (#1248): the run `running` on its subject,
   * keyed by subject. Derived on read, never stored — the processor's claim
   * reads the same rows. A blocker the reader may not see (a memo's analysis,
   * a restricted project's check) is left out, so the run reads as plainly queued.
   */
  private async blockers(
    workspaceId: string,
    runs: Pick<AgentRun, 'status' | 'subjectKey'>[],
    principal: Principal,
    names?: Map<string, string>,
  ): Promise<Map<string, AgentRunSummary['queuedBehind']>> {
    const subjects = [...new Set(runs.flatMap((r) => (r.status === 'pending' && r.subjectKey ? [r.subjectKey] : [])))];
    if (subjects.length === 0) return new Map();
    const running = await this.prisma.agentRun.findMany({
      where: { workspaceId, status: 'running', subjectKey: { in: subjects }, ...privateRunWhere(principal) },
      select: { id: true, agentKey: true, subjectKey: true },
    });
    if (!running.length) return new Map();
    const named = names ?? new Map((await this.registry.choices(workspaceId, 'all')).map((a) => [a.key, a.name]));
    return new Map(running.map((r) => [r.subjectKey!, { runId: r.id, agentName: named.get(r.agentKey) ?? r.agentKey }]));
  }
}

function publicStage(value: string | null) {
  return AGENT_RUN_STAGES.find((stage) => stage === value) ?? null;
}

function publicAction(row: Pick<StoredStep, 'kind' | 'name' | 'ok'>) {
  const kind = AGENT_RUN_STEP_KINDS.find((k) => k === row.kind) ?? 'warning';
  return {
    kind,
    name: publicOperation(kind, row.name),
    ok: kind === 'model' || kind === 'tool' ? row.ok : null,
  };
}

function toStep(row: StoredStep): AgentRunStep {
  return {
    id: row.id.toString(),
    ...publicAction(row),
    attempt: row.attempt,
    callId: row.callId,
    tokens: row.tokens,
    durationMs: row.durationMs,
    createdAt: row.createdAt.toISOString(),
  };
}

function toRunSummary(
  run: AgentRun,
  agentName: string,
  behind: Map<string, AgentRunSummary['queuedBehind']> = new Map(),
): AgentRunSummary {
  const input = run.input as AgentRunInput | null;
  return {
    id: run.id,
    workspaceId: run.workspaceId,
    agentKey: run.agentKey,
    agentName,
    ...(isMaintenanceAgent(run.agentKey) && run.subjectKey?.startsWith(RESTRICTED_RUN_PREFIX) && run.summary
      ? { maintenanceSummary: run.summary } : {}),
    trigger: run.trigger as AgentRunTrigger,
    triggerId: run.triggerId,
    subjectKey: run.subjectKey && /^(doc|mr):/.test(run.subjectKey) ? run.subjectKey : null,
    status: run.status as AgentRunStatus,
    createdBy: run.createdBy,
    attempt: run.attempt,
    componentDraft: !!input?.component,
    published: !!input?.publishedAt,
    findings: [],
    findingCount: Array.isArray(run.findings) ? run.findings.length : 0,
    queuedBehind: (run.status === 'pending' && run.subjectKey && behind.get(run.subjectKey)) || null,
    stage: publicStage(run.stage),
    progress: run.progress,
    warningCount: Array.isArray(run.warnings) ? run.warnings.length : 0,
    startedAt: run.startedAt?.toISOString() ?? null,
    finishedAt: run.finishedAt?.toISOString() ?? null,
    createdAt: run.createdAt.toISOString(),
  };
}
