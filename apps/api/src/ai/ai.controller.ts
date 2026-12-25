import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ParseUuidPipe as ParseUUIDPipe } from '../common/validation.js';
import { ApiOperation, ApiParam, ApiQuery, ApiTags } from '@nestjs/swagger';
import { AGENT_LEARNING_STATUSES, AGENT_RECIPE_KEYS, UUID_RE } from '@knowledge/contracts';
import type {
  ActiveAgentRunsResponse,
  AgentLearningStatus,
  AgentLearningSummary,
  DismissAgentFindingResponse,
  AddFindingTermResponse,
  ListAgentLearningsResponse,
  RotateAgentTriggerSecretResponse,
  ApplyAgentRecipeResponse,
  AgentRouteDecision,
  AgentRunSummary,
  AgentTriggerSummary,
  ListAgentTriggersResponse,
  AiAgentSummary,
  ListAgentRunStepsResponse,
  ListAgentRunsResponse,
  ListAiAgentChoicesResponse,
  ListRunnableAgentsResponse,
  AgentRunTargetsResponse,
  ListAiAgentsResponse,
  AiConnectionTestResponse,
  AiPluginSummary,
  AiPluginTestResponse,
  AiProviderSummary,
  AiPageActionsResponse,
  AiSettingsResponse,
  AiHealthResponse,
  AiSkillSummary,
  GetStyleguideResponse,
  StyleguideSummary,
  ListAiPluginsResponse,
  DiscoverAiModelsResponse,
  ListAiModelChoicesResponse,
  ListAiModelsResponse,
  AiModelSummary,
  ListAiProvidersResponse,
  CheckSourcePolicyResponse,
  ListAiSkillsResponse,
  ListSourcePoliciesResponse,
  CreatePageFromFindingResponse,
  ProposeAgentFindingResponse,
  FlagFindingOutdatedResponse,
  ProposeRelationsResponse,
  SourcePolicy,
} from '@knowledge/contracts';
import { Access, CurrentPrincipal, Policy } from '../auth/access.decorator.js';
import { t } from '../i18n/t.js';
import type { Principal } from '../auth/principal.js';
import { ActivityService } from '../activity/activity.service.js';
import { AiPluginsService } from './ai-plugins.service.js';
import { AiProvidersService } from './ai-providers.service.js';
import { AiModelsService, toModelSummary } from './ai-models.service.js';
import { effortLevels, supportsReasoning } from './provider-endpoint.js';
import { AiConfigService } from './ai-config.service.js';
import { AiSettingsService } from './ai-settings.service.js';
import { AiSkillsService } from './ai-skills.service.js';
import { SourcePolicyService } from './source-policy.service.js';
import { AiAgentsService, AgentRunsService } from './ai-agents.service.js';
import { AgentTriggersService } from './agent-triggers.service.js';
import { AgentRecipesService } from './agent-recipes.service.js';
import { AgentFindingsService } from './agent-findings.service.js';
import { AgentLearningsService } from './agent-learnings.service.js';
import { PermissionService } from '../permissions/permission.service.js';
import { AgentRouterService } from '../agents/agent-router.service.js';
import { AgentTiebreakService } from './agent-tiebreak.service.js';
import {
  CreateAiAgentDto,
  CreateAiPluginDto,
  CheckSourcePolicyDto,
  CreateSourcePolicyDto,
  UpdateSourcePolicyDto,
  AddAiModelsDto,
  CreateAiProviderDto,
  DiscoverAiModelsDto,
  UpdateAiModelDto,
  CreateAiSkillDto,
  TestAiConnectionDto,
  UpdateAiPluginDto,
  UpdateAiProviderDto,
  UpdateAiSettingsDto,
  RouteAgentDto,
  StartAgentRunDto,
  CreateAgentTriggerDto,
  UpdateAgentTriggerDto,
  CreateAgentLearningDto,
  UpdateAgentLearningDto,
  DismissAgentFindingDto,
  AddFindingTermDto,
  ApplyAgentRecipeDto,
  UpdateAiAgentDto,
  UpdateAiSkillDto,
  UpsertStyleguideDto,
} from './ai.dto.js';
import { Returns } from '../common/returns.decorator.js';


/**
 * AI settings surface (docs/features/12): provider configuration, skills and
 * MCP plugins. Admin configuration stays separate from member-safe pickers,
 * editor launches and run activity.
 */
@ApiTags('ai')
@Controller('v1/ai')
export class AiController {
  constructor(
    private readonly settings: AiSettingsService,
    private readonly skills: AiSkillsService,
    private readonly agents: AiAgentsService,
    private readonly runs: AgentRunsService,
    private readonly triggers: AgentTriggersService,
    private readonly recipes: AgentRecipesService,
    private readonly findings: AgentFindingsService,
    private readonly learnings: AgentLearningsService,
    private readonly router: AgentRouterService,
    private readonly tiebreak: AgentTiebreakService,
    private readonly plugins: AiPluginsService,
    private readonly providers: AiProvidersService,
    private readonly models: AiModelsService,
    private readonly aiConfig: AiConfigService,
    private readonly sourcePolicies: SourcePolicyService,
    private readonly activity: ActivityService,
    private readonly permissions: PermissionService,
  ) {}

  // ---- Settings ------------------------------------------------------------

  @Get('settings')
  @Returns('AiSettingsResponse')
  @Access('admin', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiOperation({ summary: 'Effective assistant configuration (DB overrides ∪ env). Never returns the API key.' })
  getSettings(@Query('workspaceId', ParseUUIDPipe) workspaceId: string): Promise<AiSettingsResponse> {
    return this.settings.get(workspaceId);
  }

  @Get('health')
  @Returns('AiHealthResponse')
  @Access('admin', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiOperation({ summary: 'Check enabled agents against effective model and plugin settings without contacting providers' })
  health(@Query('workspaceId', ParseUUIDPipe) workspaceId: string): Promise<AiHealthResponse> {
    return this.agents.health(workspaceId);
  }

  @Get('page-actions')
  @Returns('AiPageActionsResponse')
  @Access('viewer', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiOperation({
    summary:
      'What the page AI actions menu may offer (issue #68): the external "Open in…" switch, clamped by ' +
      'AI_EXTERNAL_ACTIONS_ENABLED, and the inline-prompt size limit. Readable by every member.',
  })
  getPageActions(@Query('workspaceId', ParseUUIDPipe) workspaceId: string): Promise<AiPageActionsResponse> {
    return this.settings.pageActions(workspaceId);
  }

  @Patch('settings')
  @Returns('AiSettingsResponse')
  @Access('admin', 'body')
  @ApiOperation({ summary: 'Update the workspace assistant config. Omitted fields keep, null clears (inherit env).' })
  async updateSettings(
    @Body() dto: UpdateAiSettingsDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<AiSettingsResponse> {
    const { workspaceId, ...input } = dto;
    const updated = await this.settings.update(workspaceId, input, principal?.userId);
    await this.activity.record({
      workspaceId,
      actor: principal?.userId,
      action: 'ai.settings.updated',
      // Never log the key itself — only which knobs moved.
      metadata: { fields: Object.keys(input).filter((k) => k !== 'apiKey') },
    });
    return updated;
  }

  @Post('settings/test')
  @Returns('AiConnectionTestResponse')
  @Access('admin', 'body')
  @ApiOperation({ summary: 'One tiny completion against the effective config — reports the upstream error verbatim' })
  async testConnection(
    @Body() dto: TestAiConnectionDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<AiConnectionTestResponse> {
    const result = await this.settings.test(dto.workspaceId, principal?.userId, dto.providerId, dto.useDefault);
    // A profile's row carries its own health, so the list can show it later.
    if (dto.providerId && !dto.useDefault) await this.providers.recordCheck(dto.workspaceId, dto.providerId, result.ok, result.error);
    return result;
  }

  // ---- Provider profiles ---------------------------------------------------

  @Get('providers')
  @Returns('ListAiProvidersResponse')
  @Access('admin', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiOperation({ summary: 'Provider profiles (admin — rows carry endpoints and credential metadata)' })
  async listProviders(@Query('workspaceId', ParseUUIDPipe) workspaceId: string): Promise<ListAiProvidersResponse> {
    return { providers: await this.providers.list(workspaceId) };
  }

  @Post('providers')
  @Returns('AiProviderSummary')
  @Access('admin', 'body')
  @ApiOperation({ summary: 'Add a provider profile' })
  async createProvider(
    @Body() dto: CreateAiProviderDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<AiProviderSummary> {
    const { workspaceId, pricePromptPerMTok, priceCompletionPerMTok, priceCachedPerMTok, priceCurrency, ...input } = dto;
    const price = { pricePromptPerMTok, priceCompletionPerMTok, priceCachedPerMTok, priceCurrency };
    const code = input.model?.trim();
    const limits = code && input.enabled !== false
      ? (await this.settings.modelLimits(workspaceId, input)).get(code)
      : undefined;
    const provider = await this.providers.create(workspaceId, { ...input, price, limits }, principal?.userId);
    if (dto.makeDefault) this.aiConfig.invalidate(workspaceId);
    await this.activity.record({
      workspaceId,
      actor: principal?.userId,
      action: 'ai.provider.created',
      subjectId: provider.id,
      metadata: { name: provider.name },
    });
    return provider;
  }

  @Patch('providers/:id')
  @Returns('AiProviderSummary')
  @Access('admin', 'ai-provider')
  @ApiOperation({ summary: 'Update a profile. Omit apiKey to keep the stored credential; null clears it.' })
  async updateProvider(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAiProviderDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<AiProviderSummary> {
    const provider = await this.providers.update(id, dto);
    await this.activity.record({
      workspaceId: provider.workspaceId,
      actor: principal?.userId,
      action: 'ai.provider.updated',
      subjectId: provider.id,
      metadata: { name: provider.name },
    });
    return provider;
  }

  @Delete('providers/:id')
  @Access('admin', 'ai-provider')
  @ApiOperation({ summary: 'Delete a provider and its models, clearing every route, agent and thread pinned to them' })
  async deleteProvider(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<{ ok: true }> {
    const provider = await this.providers.get(id);
    await this.providers.remove(id);
    await this.activity.record({
      workspaceId: provider.workspaceId,
      actor: principal?.userId,
      action: 'ai.provider.deleted',
      subjectId: id,
      metadata: { name: provider.name },
    });
    return { ok: true };
  }

  // ---- Models ---------------------------------------------------------------

  @Get('models')
  @Returns('ListAiModelsResponse')
  @Access('admin', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiOperation({ summary: 'Every model of every provider, including those of a provider that is off' })
  async listModels(@Query('workspaceId', ParseUUIDPipe) workspaceId: string): Promise<ListAiModelsResponse> {
    const base = await this.aiConfig.resolve(workspaceId);
    return { models: (await this.models.roster(workspaceId)).map((row) => toModelSummary(row, base)) };
  }

  @Get('models/choices')
  @Returns('ListAiModelChoicesResponse')
  @Access('viewer', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiOperation({ summary: 'The models a member may pick for their chat thread: code and provider name, no endpoints or credentials' })
  async listModelChoices(@Query('workspaceId', ParseUUIDPipe) workspaceId: string): Promise<ListAiModelChoicesResponse> {
    const [rows, chat, base] = await Promise.all([
      this.aiConfig.availableModels(workspaceId),
      this.aiConfig.resolveFor(workspaceId, 'chat'),
      this.aiConfig.resolve(workspaceId),
    ]);
    return {
      models: rows.filter((row) => row.inChat).map((row) => ({
        id: row.id, code: row.code, providerName: row.provider?.name ?? null,
        effortLevels: effortLevels(row.provider ?? base, row.code),
        reasoning: supportsReasoning(row.provider ?? base, row.code),
      })),
      defaultEffortLevels: chat.enabled ? effortLevels(chat, chat.model) : [],
      defaultReasoning: chat.enabled && supportsReasoning(chat, chat.model),
      defaultModel: chat.enabled ? chat.model : null,
    };
  }

  @Post('models/discover')
  @Returns('DiscoverAiModelsResponse')
  @Access('admin', 'body')
  @ApiOperation({ summary: 'Ask a provider what it serves. Adds nothing, and reports the upstream error verbatim.' })
  discoverModels(@Body() dto: DiscoverAiModelsDto): Promise<DiscoverAiModelsResponse> {
    return this.settings.discoverModels(dto.workspaceId, dto);
  }

  @Post('models')
  @Returns('ListAiModelsResponse')
  @Access('admin', 'body')
  @ApiOperation({ summary: 'Add models to a provider by code name, with the price discovery reported. One it already has is skipped.' })
  async addModels(@Body() dto: AddAiModelsDto, @CurrentPrincipal() principal: Principal): Promise<ListAiModelsResponse> {
    const providerId = dto.providerId ?? null;
    const limits = await this.settings.modelLimits(dto.workspaceId, { providerId: providerId ?? undefined });
    const items = dto.models.map(item => ({ ...item, ...limits.get(item.code.trim()) }));
    await this.models.add(dto.workspaceId, providerId, items, dto.source, principal?.userId);
    await this.activity.record({
      workspaceId: dto.workspaceId,
      actor: principal?.userId,
      action: 'ai.provider.updated',
      subjectId: providerId ?? undefined,
      metadata: { modelsAdded: dto.models.length },
    });
    return this.listModels(dto.workspaceId);
  }

  @Patch('models/:id')
  @Returns('AiModelSummary')
  @Access('admin', 'ai-model')
  @ApiOperation({ summary: 'Update a model: whether it is offered in chat, its prices, its capabilities' })
  async updateModel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAiModelDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<AiModelSummary> {
    const row = await this.models.update(id, dto);
    const base = await this.aiConfig.resolve(row.workspaceId);
    await this.activity.record({
      workspaceId: row.workspaceId,
      actor: principal?.userId,
      action: 'ai.provider.updated',
      subjectId: row.providerId ?? undefined,
      metadata: { model: row.code, fields: Object.keys(dto) },
    });
    return toModelSummary(row, base);
  }

  @Delete('models/:id')
  @Access('admin', 'ai-model')
  @ApiOperation({ summary: 'Remove a model, clearing every route, agent and thread pinned to it' })
  async deleteModel(@Param('id', ParseUUIDPipe) id: string, @CurrentPrincipal() principal: Principal): Promise<{ ok: true }> {
    const removed = await this.models.remove(id);
    await this.activity.record({
      workspaceId: removed.workspaceId,
      actor: principal?.userId,
      action: 'ai.provider.updated',
      subjectId: removed.providerId ?? undefined,
      metadata: { modelRemoved: removed.code },
    });
    return { ok: true };
  }

  // ---- Skills --------------------------------------------------------------

  @Get('skills')
  @Returns('ListAiSkillsResponse')
  @Access('viewer', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiOperation({ summary: 'Skills in the workspace (viewer — the chat composer offers them)' })
  async listSkills(
    @Query('workspaceId', ParseUUIDPipe) workspaceId: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<ListAiSkillsResponse> {
    return { skills: await this.skills.list(await this.permissions.scopeFor(principal, workspaceId)) };
  }

  @Post('skills')
  @Returns('AiSkillSummary')
  @Access('admin', 'body')
  @ApiOperation({ summary: 'Create a skill' })
  async createSkill(
    @Body() dto: CreateAiSkillDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<AiSkillSummary> {
    const { workspaceId, ...input } = dto;
    const skill = await this.skills.create(workspaceId, input, principal?.userId);
    await this.activity.record({
      workspaceId,
      actor: principal?.userId,
      action: 'ai.skill.created',
      subjectId: skill.id,
      metadata: { name: skill.name },
    });
    return skill;
  }

  @Get('skills/:id')
  @Returns('AiSkillSummary')
  @Access('viewer', 'ai-skill')
  @ApiOperation({ summary: 'One skill' })
  async getSkill(@Param('id', ParseUUIDPipe) id: string, @CurrentPrincipal() principal: Principal): Promise<AiSkillSummary> {
    const skill = await this.skills.get(id, principal.userId);
    if (skill.projectId) {
      const scope = await this.permissions.scopeFor(principal, skill.workspaceId);
      const visible = await this.skills.visibleProjects(scope, [skill.projectId]);
      if (!visible.size) throw new NotFoundException(t('error.ai.skillNotFound', { id }));
    }
    return skill;
  }

  @Patch('skills/:id')
  @Returns('AiSkillSummary')
  @Access('admin', 'ai-skill')
  @ApiOperation({ summary: 'Update a skill' })
  async updateSkill(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAiSkillDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<AiSkillSummary> {
    const skill = await this.skills.update(id, dto);
    await this.activity.record({
      workspaceId: skill.workspaceId,
      actor: principal?.userId,
      action: 'ai.skill.updated',
      subjectId: skill.id,
      metadata: { name: skill.name },
    });
    return skill;
  }

  @Post('skills/:id/accept-upstream')
  @Returns('AiSkillSummary')
  @Access('admin', 'ai-skill')
  @ApiOperation({ summary: "Make an imported skill's pending upstream text its instructions (#70)" })
  async acceptSkillUpstream(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<AiSkillSummary> {
    const skill = await this.skills.acceptUpstream(id);
    await this.activity.record({
      workspaceId: skill.workspaceId,
      actor: principal?.userId,
      action: 'ai.skill.updated',
      subjectId: skill.id,
      metadata: { name: skill.name, upstream: skill.sourceSha },
    });
    return skill;
  }

  @Delete('skills/:id')
  @Access('admin', 'ai-skill')
  @ApiOperation({ summary: 'Delete a skill' })
  async deleteSkill(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<{ ok: true }> {
    const skill = await this.skills.get(id);
    await this.skills.remove(id);
    await this.activity.record({
      workspaceId: skill.workspaceId,
      actor: principal?.userId,
      action: 'ai.skill.deleted',
      subjectId: id,
      metadata: { name: skill.name },
    });
    return { ok: true };
  }

  // ---- Styleguides (#74) ---------------------------------------------------

  @Get('styleguides')
  @Returns('GetStyleguideResponse')
  @Access('viewer', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiQuery({ name: 'projectId', required: false })
  @ApiOperation({
    summary:
      'The styleguide that applies to pages of a project — its own, else the workspace one — and which it was. ' +
      'Viewer: members read the rules they are held to.',
  })
  getStyleguide(
    @Query('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Query('projectId') projectId?: string,
  ): Promise<GetStyleguideResponse> {
    if (projectId && !UUID_RE.test(projectId)) {
      throw new BadRequestException(t('error.invalidUuid', { subject: t('subject.project') }));
    }
    return this.skills.getStyleguide(workspaceId, projectId || null);
  }

  @Put('styleguides')
  @Returns('StyleguideSummary')
  @Access('admin', 'body')
  @ApiOperation({ summary: 'Create or replace the styleguide of the workspace, or of one project' })
  async upsertStyleguide(
    @Body() dto: UpsertStyleguideDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<StyleguideSummary> {
    const { workspaceId, ...input } = dto;
    const styleguide = await this.skills.upsertStyleguide(
      workspaceId,
      { ...input, projectId: input.projectId ?? null },
      principal?.userId,
    );
    await this.activity.record({
      workspaceId,
      actor: principal?.userId,
      action: 'ai.styleguide.updated',
      subjectId: styleguide.id,
      metadata: { name: styleguide.name, projectId: styleguide.projectId, rules: styleguide.rules.length },
    });
    return styleguide;
  }

  @Delete('styleguides/:id')
  @Access('admin', 'ai-skill')
  @ApiOperation({ summary: "Delete a styleguide; a project's falls back to the workspace one" })
  async deleteStyleguide(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<{ ok: true }> {
    const styleguide = await this.skills.getStyleguideById(id);
    await this.skills.removeStyleguide(id);
    await this.activity.record({
      workspaceId: styleguide.workspaceId,
      actor: principal?.userId,
      action: 'ai.styleguide.deleted',
      subjectId: id,
      metadata: { name: styleguide.name, projectId: styleguide.projectId },
    });
    return { ok: true };
  }

  // ---- Agents (docs/features/20) -------------------------------------------

  @Get('agents')
  @Returns('ListAiAgentsResponse')
  @Access('admin', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiOperation({ summary: 'Effective agent roster: built-in defaults ∪ this workspace overrides' })
  async listAgents(@Query('workspaceId', ParseUUIDPipe) workspaceId: string, @CurrentPrincipal() principal: Principal): Promise<ListAiAgentsResponse> {
    return { agents: await this.agents.list(workspaceId, principal) };
  }

  // Declared before ':key' or the router would match "choices" as an agent key.
  @Get('agents/choices')
  @Returns('ListAiAgentChoicesResponse')
  @Access('viewer', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiQuery({
    name: 'scope',
    required: false,
    enum: ['offered', 'all', 'ask', 'agent'],
    description: 'Use ask or agent for chat, offered (default) for interactive mentions, or all for display names.',
  })
  @ApiOperation({ summary: 'Agents offerable in the composer (viewer — names only, no prompts)' })
  async listAgentChoices(
    @Query('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Query('scope') scope?: string,
  ): Promise<ListAiAgentChoicesResponse> {
    return { agents: await this.agents.choices(workspaceId, scope === 'all' || scope === 'ask' || scope === 'agent' ? scope : 'offered') };
  }

  @Get('agents/runnable')
  @Returns('ListRunnableAgentsResponse')
  @Access('editor', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiOperation({ summary: 'Names and keys of enabled agents available for manual runs' })
  async runnableAgents(@Query('workspaceId', ParseUUIDPipe) workspaceId: string): Promise<ListRunnableAgentsResponse> {
    return { agents: await this.runs.runnable(workspaceId) };
  }

  // Runs (background execution). Declared before ':key' so "runs" is not read
  // as an agent key.
  @Get('agents/runs')
  @Returns('ListAgentRunsResponse')
  @Access('viewer', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiQuery({ name: 'agentKey', required: false })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiQuery({ name: 'findings', required: false, type: Boolean })
  @ApiOperation({ summary: 'Background agent runs, newest first' })
  listAgentRuns(
    @Query('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Query('agentKey') agentKey?: string,
    @Query('status') status?: string,
    @Query('cursor') cursor?: string,
    @CurrentPrincipal() principal?: Principal,
    @Query('findings') findings?: string,
  ): Promise<ListAgentRunsResponse> {
    return this.runs.list(workspaceId, { agentKey, status, cursor, findings: findings === 'true' }, principal!);
  }

  @Get('agents/runs/active')
  @Returns('ActiveAgentRunsResponse')
  @Access('viewer', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiQuery({ name: 'offset', required: false, type: Number })
  @ApiOperation({ summary: 'Visible active runs across the workspace. Omit offset for just the count.' })
  activeAgentRuns(
    @Query('workspaceId', ParseUUIDPipe) workspaceId: string,
    @CurrentPrincipal() principal: Principal,
    @Query('offset', new ParseIntPipe({ optional: true })) offset?: number,
  ): Promise<ActiveAgentRunsResponse> {
    return this.runs.active(workspaceId, principal, offset);
  }

  @Get('agents/runs/:id')
  @Returns('AgentRunSummary')
  @Access('viewer', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiQuery({ name: 'findings', required: false, type: Boolean })
  @ApiOperation({ summary: 'One run, optionally with visible findings' })
  getAgentRun(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('workspaceId', ParseUUIDPipe) workspaceId: string,
    @CurrentPrincipal() principal: Principal,
    @Query('findings') findings?: string,
  ): Promise<AgentRunSummary> {
    return this.runs.get(workspaceId, id, principal, findings === 'true');
  }

  // The run page's step log (#1247), live over `agent.run.step`.
  @Get('agents/runs/:id/steps')
  @Returns('ListAgentRunStepsResponse')
  @Access('viewer', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiOperation({ summary: 'One run\'s step log, oldest first, with its model spend' })
  listAgentRunSteps(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('workspaceId', ParseUUIDPipe) workspaceId: string,
    @CurrentPrincipal() principal: Principal,
    @Query('cursor') cursor?: string,
  ): Promise<ListAgentRunStepsResponse> {
    return this.runs.steps(workspaceId, id, principal, cursor);
  }

  /** `editor`, the role that starts a run: a pending run never starts, a running one stops before its next step (#1247). */
  @Post('agents/runs/:id/cancel')
  @Returns('AgentRunSummary')
  @Access('editor', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiOperation({ summary: 'Cancel a pending or running run' })
  cancelAgentRun(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('workspaceId', ParseUUIDPipe) workspaceId: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<AgentRunSummary> {
    return this.runs.cancel(workspaceId, id, principal);
  }

  // Triggers (#70). Declared before ':key' so "triggers" is not read as an
  // agent key by PATCH and DELETE.
  @Get('agents/triggers')
  @Returns('ListAgentTriggersResponse')
  @Access('admin', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiOperation({ summary: "Every agent trigger in the workspace, grouped by agent" })
  async listAgentTriggers(
    @Query('workspaceId', ParseUUIDPipe) workspaceId: string,
  ): Promise<ListAgentTriggersResponse> {
    return { triggers: await this.triggers.list(workspaceId), listening: this.triggers.listening };
  }

  @Patch('agents/triggers/:id')
  @Returns('AgentTriggerSummary')
  @Access('admin', 'agent-trigger')
  @ApiOperation({
    summary: 'Change a trigger. Enabling it makes the caller the owner its runs execute as; null clears a filter.',
  })
  async updateAgentTrigger(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAgentTriggerDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<AgentTriggerSummary> {
    const trigger = await this.triggers.update(id, dto, principal.userId);
    await this.activity.record({
      workspaceId: trigger.workspaceId,
      actor: principal?.userId,
      action: 'ai.agent.trigger.updated',
      subjectId: trigger.id,
      metadata: { key: trigger.agentKey, event: trigger.event, enabled: trigger.enabled },
    });
    return trigger;
  }

  @Post('agents/triggers/:id/rotate-secret')
  @Returns('RotateAgentTriggerSecretResponse')
  @Access('admin', 'agent-trigger')
  @ApiOperation({
    summary: "Give a webhook trigger a new signing secret. Returned once; the previous one stops verifying at once.",
  })
  async rotateAgentTriggerSecret(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<RotateAgentTriggerSecretResponse> {
    const { trigger, response } = await this.triggers.rotateSecret(id);
    await this.activity.record({
      workspaceId: trigger.workspaceId,
      actor: principal?.userId,
      action: 'ai.agent.trigger.updated',
      subjectId: trigger.id,
      metadata: { key: trigger.agentKey, event: trigger.event, secretRotated: true },
    });
    return response;
  }

  @Delete('agents/triggers/:id')
  @Access('admin', 'agent-trigger')
  @ApiOperation({ summary: 'Delete a trigger. The runs it started stay.' })
  async deleteAgentTrigger(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<void> {
    const trigger = await this.triggers.remove(id);
    await this.activity.record({
      workspaceId: trigger.workspaceId,
      actor: principal?.userId,
      action: 'ai.agent.trigger.deleted',
      subjectId: trigger.id,
      metadata: { key: trigger.agentKey, event: trigger.event },
    });
  }

  // Learnings (#70). Literal segments, declared before ':key' with the rest.
  @Get('agents/learnings')
  @Returns('ListAgentLearningsResponse')
  @Access('viewer', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiQuery({ name: 'agentKey', required: false, description: "This agent's learnings and those for every agent" })
  @ApiQuery({ name: 'status', required: false, enum: AGENT_LEARNING_STATUSES })
  @ApiOperation({ summary: 'Learnings — corrections taught to agents — newest first' })
  async listAgentLearnings(
    @Query('workspaceId', ParseUUIDPipe) workspaceId: string,
    @CurrentPrincipal() principal: Principal,
    @Query('agentKey') agentKey?: string,
    @Query('status') status?: string,
  ): Promise<ListAgentLearningsResponse> {
    const known = (AGENT_LEARNING_STATUSES as readonly string[]).includes(status ?? '');
    // A derived learning's evidence names findings, and a finding names pages:
    // each is titled only for a viewer who may open what it cites (#305).
    const scope = await this.permissions.scopeFor(principal, workspaceId);
    return {
      learnings: await this.learnings.listForViewer(
        workspaceId,
        {
          ...(agentKey ? { agentKey } : {}),
          ...(known ? { status: status as AgentLearningStatus } : {}),
        },
        (ids) => this.permissions.visibleDocumentIds(scope, ids),
        scope.denied,
        principal,
      ),
      promptLimit: this.learnings.promptLimit,
    };
  }

  @Post('agents/learnings')
  @Returns('AgentLearningSummary')
  @Access('editor', 'body')
  @Policy('ai-learning-activation-admin')
  @ApiOperation({
    summary: 'Teach an agent something. Proposed unless an admin creates it active; only active learnings reach a prompt.',
  })
  async createAgentLearning(
    @Body() dto: CreateAgentLearningDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<AgentLearningSummary> {
    // Active text reaches a prompt at once; `ai-learning-activation-admin`
    // makes creating it so the admin's act here exactly as it is on PATCH.
    const learning = await this.learnings.create(dto, principal);
    await this.activity.record({
      workspaceId: learning.workspaceId,
      actor: principal?.userId,
      action: 'ai.agent.learning.created',
      subjectId: learning.id,
      metadata: { key: learning.agentKey, status: learning.status, source: learning.sourceKind },
    });
    return learning;
  }

  @Patch('agents/learnings/:id')
  @Returns('AgentLearningSummary')
  @Access('admin', 'agent-learning')
  @ApiOperation({
    summary:
      'Approve, edit, archive or keep a learning. Approving or rewording an active one records the caller. Only an admin activates or archives — never the learner.',
  })
  async updateAgentLearning(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAgentLearningDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<AgentLearningSummary> {
    const learning = await this.learnings.update(id, dto, principal.userId);
    await this.activity.record({
      workspaceId: learning.workspaceId,
      actor: principal?.userId,
      action: 'ai.agent.learning.updated',
      subjectId: learning.id,
      metadata: { key: learning.agentKey, status: learning.status },
    });
    return learning;
  }

  // Recipes (#70). A literal segment, so declared before ':key' with the rest.
  @Post('agents/recipes/:recipe/apply')
  @Returns('ApplyAgentRecipeResponse')
  @Access('admin', 'body')
  @ApiParam({ name: 'recipe', enum: AGENT_RECIPE_KEYS })
  @ApiOperation({
    summary:
      "Apply a recipe: the schedule and triggers it names, all disabled. What the agent already has is kept, not overwritten.",
  })
  async applyAgentRecipe(
    @Param('recipe') recipe: string,
    @Body() dto: ApplyAgentRecipeDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<ApplyAgentRecipeResponse> {
    const applied = await this.recipes.apply(recipe, dto, principal);
    await this.activity.record({
      workspaceId: dto.workspaceId,
      actor: principal?.userId,
      action: 'ai.agent.recipe.applied',
      subjectId: applied.agent.id ?? undefined,
      metadata: { recipe: applied.recipe, key: applied.agent.key, created: applied.created },
    });
    return applied;
  }

  @Post('agents/:key/triggers')
  @Returns('AgentTriggerSummary')
  @Access('admin', 'body')
  @ApiOperation({
    summary: 'Add a trigger to an agent. Off unless enabled is sent; enabling makes the caller its owner.',
  })
  async createAgentTrigger(
    @Param('key') key: string,
    @Body() dto: CreateAgentTriggerDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<AgentTriggerSummary> {
    const trigger = await this.triggers.create(key, dto, principal.userId);
    await this.activity.record({
      workspaceId: trigger.workspaceId,
      actor: principal?.userId,
      action: 'ai.agent.trigger.created',
      subjectId: trigger.id,
      metadata: { key: trigger.agentKey, event: trigger.event, enabled: trigger.enabled },
    });
    return trigger;
  }

  @Get('agents/:key/targets')
  @Returns('AgentRunTargetsResponse')
  @Access('editor', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiOperation({ summary: 'Eligible pages or repositories for a manual agent run' })
  runTargets(
    @Param('key') key: string,
    @Query('workspaceId', ParseUUIDPipe) workspaceId: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<AgentRunTargetsResponse> {
    return this.runs.targets(workspaceId, key, principal);
  }

  @Post('agents/:key/run')
  @Returns('AgentRunSummary')
  @Access('editor', 'body')
  @ApiOperation({
    summary: 'Start a background run. It executes as the caller and is capped by the caller\'s role.',
  })
  startAgentRun(
    @Param('key') key: string,
    @Body() dto: StartAgentRunDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<AgentRunSummary> {
    return this.runs.start(dto.workspaceId, key, principal, {
      effort: dto.effort,
      taskRole: dto.taskRole,
      skillScript: dto.skillScript,
      note: dto.note,
      connectorId: dto.connectorId,
      projectId: dto.projectId,
      documentIds: dto.documentIds,
    });
  }

  /**
   * Create the page one finding drafted (docs/features/31).
   *
   * The counterpart to `propose` for findings that cite source files rather
   * than pages: there is nothing to rewrite, so the draft becomes a new page
   * under the connector's destination. No model call — the run wrote the
   * draft; this is the person publishing it, attributed to them.
   */
  @Post('agents/runs/:id/findings/:index/create-page')
  @Returns('CreatePageFromFindingResponse')
  @Access('editor', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiParam({ name: 'index', type: Number, description: 'Position in the run\'s findings array' })
  @ApiOperation({ summary: 'Create the page a finding drafted, under the connector\'s destination' })
  createPageFromFinding(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('index', ParseIntPipe) index: number,
    @Query('workspaceId', ParseUUIDPipe) workspaceId: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<CreatePageFromFindingResponse> {
    return this.findings.createPage(workspaceId, id, index, principal);
  }

  /**
   * Turn one finding into a merge request (docs/features/20).
   *
   * `editor`, not `viewer`: this writes a branch, a revision and a merge
   * request. It is attributed to the caller rather than to the run's owner —
   * the agent proposed, this person is the one asking for the change.
   */
  @Post('agents/runs/:id/findings/:index/propose')
  @Returns('ProposeAgentFindingResponse')
  @Access('editor', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiParam({ name: 'index', type: Number, description: 'Position in the run\'s findings array' })
  @ApiOperation({ summary: 'Open a merge request that addresses one finding' })
  proposeFinding(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('index', ParseIntPipe) index: number,
    @Query('workspaceId', ParseUUIDPipe) workspaceId: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<ProposeAgentFindingResponse> {
    return this.findings.propose(workspaceId, id, index, principal);
  }

  /**
   * Mark the page a stale finding cites outdated (docs/features/39, #66).
   *
   * `editor`, the role `POST /v1/documents/:id/outdated` asks for: it is the
   * same declaration, made from the finding that prompted it and attributed
   * to the person pressing the button, never to the run.
   */
  @Post('agents/runs/:id/findings/:index/mark-outdated')
  @Returns('FlagFindingOutdatedResponse')
  @Access('editor', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiParam({ name: 'index', type: Number, description: 'Position in the run\'s findings array' })
  @ApiOperation({ summary: 'Declare the page a stale finding cites outdated, as the caller' })
  markFindingOutdated(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('index', ParseIntPipe) index: number,
    @Query('workspaceId', ParseUUIDPipe) workspaceId: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<FlagFindingOutdatedResponse> {
    return this.findings.markOutdated(workspaceId, id, index, principal);
  }

  /**
   * Add the term a glossarist finding proposes to the glossary (#74).
   * `editor`, the role `POST /v1/glossary` asks for: it is the same write,
   * made from the finding and attributed to the caller.
   */
  @Post('agents/runs/:id/findings/:index/add-term')
  @Returns('AddFindingTermResponse')
  @Access('editor', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiParam({ name: 'index', type: Number, description: 'Position in the run\'s findings array' })
  @ApiOperation({ summary: 'Add the glossary term a finding proposes, optionally edited, as the caller' })
  addFindingTerm(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('index', ParseIntPipe) index: number,
    @Query('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Body() dto: AddFindingTermDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<AddFindingTermResponse> {
    return this.findings.addTerm(workspaceId, id, index, principal, dto);
  }

  /**
   * Dismiss a finding (#70). `editor`, the role every other finding verb asks
   * for. Set once: a repeat press changes nothing and writes no second
   * learning. The agent's later runs are told not to report it again.
   */
  @Post('agents/runs/:id/findings/:index/dismiss')
  @Returns('DismissAgentFindingResponse')
  @Access('editor', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiParam({ name: 'index', type: Number, description: 'Position in the run\'s findings array' })
  @ApiOperation({ summary: 'Dismiss a finding; optionally propose a learning saying why' })
  dismissFinding(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('index', ParseIntPipe) index: number,
    @Query('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Body() dto: DismissAgentFindingDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<DismissAgentFindingResponse> {
    return this.findings.dismiss(workspaceId, id, index, principal, {
      text: dto.learning ?? '',
      allAgents: dto.allAgents === true,
    });
  }

  /**
   * Declare the relations a finding proposes (docs/features/28).
   *
   * The counterpart to `propose` for findings whose fix is an edge rather than
   * prose — the case that endpoint has always refused. Same authority and same
   * attribution: it writes a branch, a revision and a merge request as the
   * caller, not as the run's owner.
   */
  @Post('agents/runs/:id/findings/:index/apply-relations')
  @Returns('ProposeRelationsResponse')
  @Access('editor', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiParam({ name: 'index', type: Number, description: 'Position in the run\'s findings array' })
  @ApiOperation({ summary: 'Open a merge request declaring the relations one finding proposes' })
  applyFindingRelations(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('index', ParseIntPipe) index: number,
    @Query('workspaceId', ParseUUIDPipe) workspaceId: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<ProposeRelationsResponse> {
    return this.findings.applyRelations(workspaceId, id, index, principal);
  }

  @Post('agents/route')
  @Returns('AgentRouteDecision')
  @Access('viewer', 'body')
  @ApiOperation({
    summary: 'Ask the router which agent and model would handle a request, without running it',
  })
  async routeAgent(
    @Body() dto: RouteAgentDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<AgentRouteDecision> {
    return this.router.route(
      {
        workspaceId: dto.workspaceId,
        request: dto.request,
        surface: dto.surface,
        agentKey: dto.agentKey,
        locale: principal?.locale,
        userId: principal?.userId,
      },
      this.tiebreak,
    );
  }

  @Post('agents')
  @Returns('AiAgentSummary')
  @Access('admin', 'body')
  @ApiOperation({ summary: "Create an agent of the workspace's own, alongside the built-in roster" })
  async createAgent(
    @Body() dto: CreateAiAgentDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<AiAgentSummary> {
    const agent = await this.agents.create(dto.workspaceId, dto, principal);
    await this.activity.record({
      workspaceId: dto.workspaceId,
      actor: principal?.userId,
      action: 'ai.agent.created',
      subjectId: agent.id ?? undefined,
      metadata: { key: agent.key, name: agent.name },
    });
    return agent;
  }

  @Patch('agents/:key')
  @Returns('AiAgentSummary')
  @Access('admin', 'body')
  @ApiOperation({ summary: 'Override an agent. Sending null for a field restores its shipped default.' })
  async updateAgent(
    @Param('key') key: string,
    @Body() dto: UpdateAiAgentDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<AiAgentSummary> {
    const agent = await this.agents.update(dto.workspaceId, key, dto, principal);
    await this.activity.record({
      workspaceId: dto.workspaceId,
      actor: principal?.userId,
      action: 'ai.agent.updated',
      subjectId: agent.id ?? undefined,
      metadata: { key: agent.key },
    });
    return agent;
  }

  @Delete('agents/:key/override')
  @Returns('AiAgentSummary')
  @Access('admin', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiOperation({ summary: 'Reset a built-in agent: drop the override row so every field inherits again' })
  async resetAgent(
    @Param('key') key: string,
    @Query('workspaceId', ParseUUIDPipe) workspaceId: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<AiAgentSummary> {
    const agent = await this.agents.reset(workspaceId, key, principal);
    await this.activity.record({
      workspaceId,
      actor: principal?.userId,
      action: 'ai.agent.reset',
      metadata: { key },
    });
    return agent;
  }

  @Delete('agents/:key')
  @Access('admin', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiOperation({ summary: "Delete one of the workspace's own agents. Built-ins are reset or disabled, never deleted." })
  async deleteAgent(
    @Param('key') key: string,
    @Query('workspaceId', ParseUUIDPipe) workspaceId: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<void> {
    await this.agents.remove(workspaceId, key);
    await this.activity.record({
      workspaceId,
      actor: principal?.userId,
      action: 'ai.agent.deleted',
      metadata: { key },
    });
  }

  // ---- Plugins (MCP servers) ----------------------------------------------

  @Get('plugins')
  @Returns('ListAiPluginsResponse')
  @Access('admin', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiOperation({ summary: 'MCP plugins in the workspace (admin — rows carry endpoints and credential metadata)' })
  async listPlugins(@Query('workspaceId', ParseUUIDPipe) workspaceId: string): Promise<ListAiPluginsResponse> {
    return { plugins: await this.plugins.list(workspaceId) };
  }

  @Post('plugins')
  @Returns('AiPluginSummary')
  @Access('admin', 'body')
  @ApiOperation({ summary: 'Register an MCP server and discover its tools' })
  async createPlugin(
    @Body() dto: CreateAiPluginDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<AiPluginSummary> {
    const { workspaceId, ...input } = dto;
    const plugin = await this.plugins.create(workspaceId, input, principal?.userId);
    await this.activity.record({
      workspaceId,
      actor: principal?.userId,
      action: 'ai.plugin.created',
      subjectId: plugin.id,
      metadata: { name: plugin.name, url: plugin.url },
    });
    return plugin;
  }

  @Patch('plugins/:id')
  @Returns('AiPluginSummary')
  @Access('admin', 'ai-plugin')
  @ApiOperation({ summary: 'Update a plugin. Omit authValue to keep the stored credential; null clears it.' })
  async updatePlugin(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAiPluginDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<AiPluginSummary> {
    const plugin = await this.plugins.update(id, dto);
    await this.activity.record({
      workspaceId: plugin.workspaceId,
      actor: principal?.userId,
      action: 'ai.plugin.updated',
      subjectId: plugin.id,
      metadata: { name: plugin.name },
    });
    return plugin;
  }

  @Delete('plugins/:id')
  @Access('admin', 'ai-plugin')
  @ApiOperation({ summary: 'Delete a plugin' })
  async deletePlugin(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<{ ok: true }> {
    const plugin = await this.plugins.get(id);
    await this.plugins.remove(id);
    await this.activity.record({
      workspaceId: plugin.workspaceId,
      actor: principal?.userId,
      action: 'ai.plugin.deleted',
      subjectId: id,
      metadata: { name: plugin.name },
    });
    return { ok: true };
  }

  @Post('plugins/:id/test')
  @Returns('AiPluginTestResponse')
  @Access('admin', 'ai-plugin')
  @ApiOperation({ summary: 'Reconnect and re-discover the plugin tool list' })
  testPlugin(@Param('id', ParseUUIDPipe) id: string): Promise<AiPluginTestResponse> {
    return this.plugins.test(id);
  }

  // ---- Source policies (docs/features/25) ----------------------------------
  //
  // Reading the list is 'viewer': the roster is not a secret, and a member
  // whose fetch was refused should be able to see the rule that refused it
  // rather than only being told an admin exists. Writing is 'admin', like every
  // other reach the model has.

  @Get('source-policies')
  @Returns('ListSourcePoliciesResponse')
  @Access('viewer', 'query')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiOperation({ summary: 'Domains this workspace may or may not fetch, and the access mode they are read under' })
  async listSourcePolicies(
    @Query('workspaceId', ParseUUIDPipe) workspaceId: string,
  ): Promise<ListSourcePoliciesResponse> {
    const [policies, config] = await Promise.all([
      this.sourcePolicies.list(workspaceId),
      this.aiConfig.resolve(workspaceId),
    ]);
    // The mode travels with the list because the list means nothing without
    // it: the same rows are an allowlist under one mode and a blocklist under
    // the other.
    return { policies, webAccess: config.webAccess };
  }

  // Declared before the :id routes, and 'viewer' for the same reason the list
  // is: whoever hit a refusal should be able to find out which rule refused
  // them without asking an admin to read the table for them.
  @Post('source-policies/check')
  @Returns('CheckSourcePolicyResponse')
  @Access('viewer', 'body')
  @ApiOperation({ summary: 'Dry-run one URL against this workspace’s source policy' })
  checkSourcePolicy(@Body() dto: CheckSourcePolicyDto): Promise<CheckSourcePolicyResponse> {
    return this.sourcePolicies.check(dto.workspaceId, dto.url);
  }

  @Post('source-policies')
  @Returns('SourcePolicy')
  @Access('admin', 'body')
  @ApiOperation({ summary: 'Add a domain exception' })
  async createSourcePolicy(
    @Body() dto: CreateSourcePolicyDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<SourcePolicy> {
    const policy = await this.sourcePolicies.create(dto, principal?.userId);
    this.aiConfig.invalidate(dto.workspaceId);
    await this.activity.record({
      workspaceId: dto.workspaceId,
      actor: principal?.userId,
      action: 'ai.sourcePolicy.created',
      subjectId: policy.id,
      metadata: { pattern: policy.pattern, allow: policy.allow },
    });
    return policy;
  }

  @Patch('source-policies/:id')
  @Returns('SourcePolicy')
  @Access('admin', 'source-policy')
  @ApiOperation({ summary: 'Edit a domain exception' })
  async updateSourcePolicy(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSourcePolicyDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<SourcePolicy> {
    const policy = await this.sourcePolicies.update(id, dto);
    this.aiConfig.invalidate(policy.workspaceId);
    await this.activity.record({
      workspaceId: policy.workspaceId,
      actor: principal?.userId,
      action: 'ai.sourcePolicy.updated',
      subjectId: policy.id,
      metadata: { pattern: policy.pattern, allow: policy.allow },
    });
    return policy;
  }

  @Delete('source-policies/:id')
  @Access('admin', 'source-policy')
  @ApiOperation({ summary: 'Remove a domain exception' })
  async deleteSourcePolicy(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<{ ok: true }> {
    const policy = await this.sourcePolicies.get(id);
    await this.sourcePolicies.remove(id);
    this.aiConfig.invalidate(policy.workspaceId);
    await this.activity.record({
      workspaceId: policy.workspaceId,
      actor: principal?.userId,
      action: 'ai.sourcePolicy.deleted',
      subjectId: id,
      metadata: { pattern: policy.pattern },
    });
    return { ok: true };
  }
}
