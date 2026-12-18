import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, UseInterceptors } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type {
  MemoryBankProfile,
  MemoryBankSettings,
  MemoryBankStats,
  MemoryBankSummary,
  MemoryClearedResponse,
  MemoryConsolidationResponse,
  MemoryDirective,
  MemoryDirectiveListResponse,
  MemoryMentalModel,
  MemoryMentalModelCreatedResponse,
  MemoryMentalModelHistoryResponse,
  MemoryMentalModelListResponse,
  MemoryMentalModelRefreshResponse,
  MemoryObservationHistoryResponse,
  MemoryObservationScopeListResponse,
  MemoryOperationListResponse,
  MemoryOperationStatusResponse,
  MemoryRecallResponse,
  MemoryReflectResponse,
  MemoryRetainResponse,
  MemorySessionResponse,
  MemoryUnitDetail,
  MemoryUnitListResponse,
} from '@knowledge/contracts';
import { Access, CurrentPrincipal, Feature } from '../auth/access.decorator.js';
import type { Principal } from '../auth/principal.js';
import { Returns } from '../common/returns.decorator.js';
import { ParseUuidPipe as ParseUUIDPipe } from '../common/validation.js';
import { MemoryAudit, MemoryAuditInterceptor } from './memory-audit.js';
import {
  CreateMemoryBankDto,
  CreateMemoryDirectiveDto,
  CreateMemoryModelDto,
  ListMemoryDirectivesQueryDto,
  ListMemoryModelsQueryDto,
  ListMemoryOperationsQueryDto,
  MemoryBankProfileDto,
  MemoryConsolidateDto,
  MemoryModelQueryDto,
  MemoryObservationScopesQueryDto,
  MemoryObservationsQueryDto,
  MemoryRecallDto,
  MemoryReflectDto,
  MemoryRetainDto,
  MemorySessionDto,
  MemorySessionRetainDto,
  RefreshMemoryModelDto,
  UpdateMemoryBankSettingsDto,
  UpdateMemoryDirectiveDto,
  UpdateMemoryModelDto,
} from './memory-api.dto.js';
import { MemoryAccessService } from './memory-access.service.js';
import { MemoryRuntimeService } from './memory-runtime.service.js';
import { MemoryIntakeService } from './memory-intake.service.js';
import { retainRequest, retainResponse } from './memory-api.map.js';
import { MemoryApiService } from './memory-api.service.js';

/**
 * The native memory API (#1763): one API over everything kept of a memory
 * bank, `/v1/memory/banks/:id/…`, in this platform's own shapes. `:id` is the
 * bank's row id, resolved to its workspace in PG first (source `memory-bank`
 * on the bank routes, the body's `workspaceId` on create); a bank bound to a
 * project the caller cannot see is a 404 from `MemoryWebService.bankFor`.
 * Every write is audited (`@MemoryAudit`), and every route is in the OpenAPI
 * document and the generated client.
 *
 * The bank list, a bank's memories, bind, delete and promote stay on
 * `MemoryWebController`: same prefix, same rules.
 */
@ApiTags('memory')
@Feature('memory')
@UseInterceptors(MemoryAuditInterceptor)
@Controller('v1/memory')
export class MemoryApiController {
  constructor(
    private readonly api: MemoryApiService,
    private readonly access: MemoryAccessService,
    private readonly runtime: MemoryRuntimeService,
    private readonly intake: MemoryIntakeService,
  ) {}

  @Get('session')
  @Returns('MemorySessionResponse')
  @Access('viewer', 'query')
  @ApiOperation({ summary: 'Resolve owner-only and eligible project memory without creating banks' })
  async session(@Query() query: MemorySessionDto, @CurrentPrincipal() principal: Principal): Promise<MemorySessionResponse> {
    return this.runtime.session(await this.access.caller(principal, query.workspaceId, 'viewer'), query);
  }

  @Post('session/retain')
  @HttpCode(200)
  @Returns('MemoryRetainResponse')
  @Access('editor', 'body', { capture: true })
  @ApiOperation({ summary: 'Retain privately unless explicitly sharing a reviewed project decision' })
  async retainSession(@Body() dto: MemorySessionRetainDto, @CurrentPrincipal() principal: Principal): Promise<MemoryRetainResponse> {
    const caller = await this.access.caller(principal, dto.workspaceId, 'editor', { capture: true });
    return retainResponse(await this.intake.retain(caller, dto, retainRequest(dto)));
  }

  // ---------------------------------------------------------------- banks

  @Post('banks')
  @Returns('MemoryBankSummary')
  @Access('editor', 'body')
  @ApiOperation({ summary: 'Create a memory bank; an id the workspace already holds is a 409' })
  createBank(@Body() dto: CreateMemoryBankDto, @CurrentPrincipal() principal: Principal): Promise<MemoryBankSummary> {
    return this.api.createBank(principal, dto);
  }

  @Get('banks/:id')
  @Returns('MemoryBankSummary')
  @Access('viewer', 'memory-bank')
  @ApiOperation({ summary: 'One memory bank: its size, project binding and last write' })
  bank(@Param('id', ParseUUIDPipe) id: string, @CurrentPrincipal() principal: Principal): Promise<MemoryBankSummary> {
    return this.api.bank(principal, id);
  }

  @MemoryAudit({ action: 'memory.bank_updated', op: 'profile' })
  @Put('banks/:id/profile')
  @Returns('MemoryBankProfile')
  @Access('editor', 'memory-bank')
  @ApiOperation({ summary: 'Set a bank\'s mission and disposition (how its memory model reads what it is told)' })
  setProfile(@Param('id', ParseUUIDPipe) id: string, @Body() dto: MemoryBankProfileDto, @CurrentPrincipal() principal: Principal): Promise<MemoryBankProfile> {
    return this.api.setProfile(principal, id, dto);
  }

  @Get('banks/:id/profile')
  @Returns('MemoryBankProfile')
  @Access('viewer', 'memory-bank')
  @ApiOperation({ summary: 'A bank\'s name, mission and disposition' })
  profile(@Param('id', ParseUUIDPipe) id: string, @CurrentPrincipal() principal: Principal): Promise<MemoryBankProfile> {
    return this.api.profile(principal, id);
  }

  @Get('banks/:id/settings')
  @Returns('MemoryBankSettings')
  @Access('viewer', 'memory-bank')
  @ApiOperation({ summary: 'A bank\'s settings, resolved: observations on/off, missions, caps, strategies and disposition' })
  settings(@Param('id', ParseUUIDPipe) id: string, @CurrentPrincipal() principal: Principal): Promise<MemoryBankSettings> {
    return this.api.settings(principal, id);
  }

  @MemoryAudit({ action: 'memory.bank_updated', op: 'settings' })
  @Patch('banks/:id/settings')
  @Returns('MemoryBankSettings')
  @Access('editor', 'memory-bank')
  @ApiOperation({ summary: 'Update a bank\'s settings; a field left out is left as it is, null resets it' })
  updateSettings(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateMemoryBankSettingsDto, @CurrentPrincipal() principal: Principal): Promise<MemoryBankSettings> {
    return this.api.updateSettings(principal, id, dto);
  }

  @MemoryAudit({ action: 'memory.bank_updated', op: 'settings_reset' })
  @Delete('banks/:id/settings')
  @Returns('MemoryBankSettings')
  @Access('editor', 'memory-bank')
  @ApiOperation({ summary: 'Reset a bank\'s settings to the platform defaults' })
  resetSettings(@Param('id', ParseUUIDPipe) id: string, @CurrentPrincipal() principal: Principal): Promise<MemoryBankSettings> {
    return this.api.resetSettings(principal, id);
  }

  // ---------------------------------------------------------------- retain, recall, reflect

  @Post('banks/:id/retain')
  @HttpCode(200)
  @Returns('MemoryRetainResponse')
  @Access('editor', 'memory-bank', { capture: true })
  @ApiOperation({ summary: 'Retain items into a bank: masked and stored as written, or queued as an operation with `async`' })
  retain(@Param('id', ParseUUIDPipe) id: string, @Body() dto: MemoryRetainDto, @CurrentPrincipal() principal: Principal): Promise<MemoryRetainResponse> {
    return this.api.retain(principal, id, dto);
  }

  @Post('banks/:id/recall')
  @HttpCode(200)
  @Returns('MemoryRecallResponse')
  @Access('viewer', 'memory-bank')
  @ApiOperation({ summary: 'Recall the memories of a bank that answer a query, fused and ranked' })
  recall(@Param('id', ParseUUIDPipe) id: string, @Body() dto: MemoryRecallDto, @CurrentPrincipal() principal: Principal): Promise<MemoryRecallResponse> {
    return this.api.recall(principal, id, dto);
  }

  @Post('banks/:id/reflect')
  @HttpCode(200)
  @Returns('MemoryReflectResponse')
  @Access('viewer', 'memory-bank')
  @ApiOperation({ summary: 'Answer a question from a bank: recall, then a bounded recall-and-answer loop over its directives' })
  reflect(@Param('id', ParseUUIDPipe) id: string, @Body() dto: MemoryReflectDto, @CurrentPrincipal() principal: Principal): Promise<MemoryReflectResponse> {
    return this.api.reflect(principal, id, dto);
  }

  @MemoryAudit({ action: 'memory.consolidation_requested' })
  @Post('banks/:id/consolidate')
  @HttpCode(200)
  @Returns('MemoryConsolidationResponse')
  @Access('editor', 'memory-bank')
  @ApiOperation({ summary: 'Run one consolidation pass: facts folded into observations with verbatim evidence' })
  consolidate(@Param('id', ParseUUIDPipe) id: string, @Body() dto: MemoryConsolidateDto, @CurrentPrincipal() principal: Principal): Promise<MemoryConsolidationResponse> {
    return this.api.consolidate(principal, id, dto);
  }

  // ---------------------------------------------------------------- memories and observations

  @Get('banks/:id/memories/:memoryId')
  @Returns('MemoryUnitDetail')
  @Access('viewer', 'memory-bank')
  @ApiOperation({ summary: 'One memory of a bank in full' })
  memory(@Param('id', ParseUUIDPipe) id: string, @Param('memoryId', ParseUUIDPipe) memoryId: string, @CurrentPrincipal() principal: Principal): Promise<MemoryUnitDetail> {
    return this.api.memory(principal, id, memoryId);
  }

  @Get('banks/:id/memories/:memoryId/history')
  @Returns('MemoryObservationHistoryResponse')
  @Access('viewer', 'memory-bank')
  @ApiOperation({ summary: 'The wordings an observation has had, the current one first, with the facts it stood on' })
  observationHistory(@Param('id', ParseUUIDPipe) id: string, @Param('memoryId', ParseUUIDPipe) memoryId: string, @CurrentPrincipal() principal: Principal): Promise<MemoryObservationHistoryResponse> {
    return this.api.observationHistory(principal, id, memoryId);
  }

  @MemoryAudit({ action: 'memory.observations_cleared' })
  @Delete('banks/:id/memories/:memoryId/observations')
  @Returns('MemoryClearedResponse')
  @Access('editor', 'memory-bank')
  @ApiOperation({ summary: 'Drop the observations one fact supports; the fact stays' })
  clearMemoryObservations(@Param('id', ParseUUIDPipe) id: string, @Param('memoryId', ParseUUIDPipe) memoryId: string, @CurrentPrincipal() principal: Principal): Promise<MemoryClearedResponse> {
    return this.api.clearMemoryObservations(principal, id, memoryId);
  }

  @Get('banks/:id/observations')
  @Returns('MemoryUnitListResponse')
  @Access('viewer', 'memory-bank')
  @ApiOperation({ summary: 'A bank\'s observations, newest first' })
  observations(@Param('id', ParseUUIDPipe) id: string, @Query() query: MemoryObservationsQueryDto, @CurrentPrincipal() principal: Principal): Promise<MemoryUnitListResponse> {
    return this.api.observations(principal, id, query);
  }

  @Get('banks/:id/observations/scopes')
  @Returns('MemoryObservationScopeListResponse')
  @Access('viewer', 'memory-bank')
  @ApiOperation({ summary: 'The tag scopes a bank\'s observations stand on, biggest first' })
  observationScopes(@Param('id', ParseUUIDPipe) id: string, @Query() query: MemoryObservationScopesQueryDto, @CurrentPrincipal() principal: Principal): Promise<MemoryObservationScopeListResponse> {
    return this.api.observationScopes(principal, id, query);
  }

  @MemoryAudit({ action: 'memory.observations_cleared' })
  @Delete('banks/:id/observations')
  @Returns('MemoryClearedResponse')
  @Access('editor', 'memory-bank')
  @ApiOperation({ summary: 'Drop every observation of a bank; the facts stay and can be consolidated again' })
  clearObservations(@Param('id', ParseUUIDPipe) id: string, @CurrentPrincipal() principal: Principal): Promise<MemoryClearedResponse> {
    return this.api.clearObservations(principal, id);
  }

  // ---------------------------------------------------------------- mental models

  @Get('banks/:id/mental-models')
  @Returns('MemoryMentalModelListResponse')
  @Access('viewer', 'memory-bank')
  @ApiOperation({ summary: 'A bank\'s mental models, oldest first' })
  listModels(@Param('id', ParseUUIDPipe) id: string, @Query() query: ListMemoryModelsQueryDto, @CurrentPrincipal() principal: Principal): Promise<MemoryMentalModelListResponse> {
    return this.api.listModels(principal, id, query);
  }

  @MemoryAudit({ action: 'memory.mental_model_changed', op: 'create' })
  @Post('banks/:id/mental-models')
  @Returns('MemoryMentalModelCreatedResponse')
  @Access('editor', 'memory-bank')
  @ApiOperation({ summary: 'Create a named, bank-local saved reflect answer; the worker builds it under the returned operation id' })
  createModel(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CreateMemoryModelDto, @CurrentPrincipal() principal: Principal): Promise<MemoryMentalModelCreatedResponse> {
    return this.api.createModel(principal, id, dto);
  }

  @Get('banks/:id/mental-models/:mentalModelId')
  @Returns('MemoryMentalModel')
  @Access('viewer', 'memory-bank')
  @ApiOperation({ summary: 'One mental model: metadata, its content, or both with the reflect answer it came from' })
  model(@Param('id', ParseUUIDPipe) id: string, @Param('mentalModelId') modelId: string, @Query() query: MemoryModelQueryDto, @CurrentPrincipal() principal: Principal): Promise<MemoryMentalModel> {
    return this.api.model(principal, id, modelId, query);
  }

  @MemoryAudit({ action: 'memory.mental_model_changed', op: 'update' })
  @Patch('banks/:id/mental-models/:mentalModelId')
  @Returns('MemoryMentalModel')
  @Access('editor', 'memory-bank')
  @ApiOperation({ summary: 'Change a mental model\'s name, query, tags, budget or refresh trigger' })
  updateModel(@Param('id', ParseUUIDPipe) id: string, @Param('mentalModelId') modelId: string, @Body() dto: UpdateMemoryModelDto, @CurrentPrincipal() principal: Principal): Promise<MemoryMentalModel> {
    return this.api.updateModel(principal, id, modelId, dto);
  }

  @MemoryAudit({ action: 'memory.mental_model_changed', op: 'delete' })
  @Delete('banks/:id/mental-models/:mentalModelId')
  @HttpCode(204)
  @Access('editor', 'memory-bank')
  @ApiOperation({ summary: 'Delete a mental model and cancels its queued refresh' })
  async deleteModel(@Param('id', ParseUUIDPipe) id: string, @Param('mentalModelId') modelId: string, @CurrentPrincipal() principal: Principal): Promise<void> {
    await this.api.deleteModel(principal, id, modelId);
  }

  @MemoryAudit({ action: 'memory.mental_model_changed', op: 'refresh' })
  @Post('banks/:id/mental-models/:mentalModelId/refresh')
  @HttpCode(200)
  @Returns('MemoryMentalModelRefreshResponse')
  @Access('editor', 'memory-bank')
  @ApiOperation({ summary: 'Queue a refresh of a mental model: delta by default, or `mode: full` to rebuild it' })
  refreshModel(@Param('id', ParseUUIDPipe) id: string, @Param('mentalModelId') modelId: string, @Body() dto: RefreshMemoryModelDto, @CurrentPrincipal() principal: Principal): Promise<MemoryMentalModelRefreshResponse> {
    return this.api.refreshModel(principal, id, modelId, dto);
  }

  @MemoryAudit({ action: 'memory.mental_model_changed', op: 'clear' })
  @Post('banks/:id/mental-models/:mentalModelId/clear')
  @HttpCode(200)
  @Returns('MemoryMentalModel')
  @Access('editor', 'memory-bank')
  @ApiOperation({ summary: 'Clear a mental model\'s content, keeping its definition; the old content stays in its history' })
  clearModel(@Param('id', ParseUUIDPipe) id: string, @Param('mentalModelId') modelId: string, @CurrentPrincipal() principal: Principal): Promise<MemoryMentalModel> {
    return this.api.clearModel(principal, id, modelId);
  }

  @Get('banks/:id/mental-models/:mentalModelId/history')
  @Returns('MemoryMentalModelHistoryResponse')
  @Access('viewer', 'memory-bank')
  @ApiOperation({ summary: 'What a mental model held before each refresh, newest first' })
  modelHistory(@Param('id', ParseUUIDPipe) id: string, @Param('mentalModelId') modelId: string, @CurrentPrincipal() principal: Principal): Promise<MemoryMentalModelHistoryResponse> {
    return this.api.modelHistory(principal, id, modelId);
  }

  // ---------------------------------------------------------------- directives

  @Get('banks/:id/directives')
  @Returns('MemoryDirectiveListResponse')
  @Access('viewer', 'memory-bank')
  @ApiOperation({ summary: 'A bank\'s directives, highest priority first' })
  listDirectives(@Param('id', ParseUUIDPipe) id: string, @Query() query: ListMemoryDirectivesQueryDto, @CurrentPrincipal() principal: Principal): Promise<MemoryDirectiveListResponse> {
    return this.api.listDirectives(principal, id, query);
  }

  @MemoryAudit({ action: 'memory.directive_changed', op: 'create' })
  @Post('banks/:id/directives')
  @Returns('MemoryDirective')
  @Access('editor', 'memory-bank')
  @ApiOperation({ summary: 'Add a standing rule a reflect applies — always when untagged, by tag scope otherwise' })
  createDirective(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CreateMemoryDirectiveDto, @CurrentPrincipal() principal: Principal): Promise<MemoryDirective> {
    return this.api.createDirective(principal, id, dto);
  }

  @Get('banks/:id/directives/:directiveId')
  @Returns('MemoryDirective')
  @Access('viewer', 'memory-bank')
  @ApiOperation({ summary: 'One directive' })
  directive(@Param('id', ParseUUIDPipe) id: string, @Param('directiveId') directiveId: string, @CurrentPrincipal() principal: Principal): Promise<MemoryDirective> {
    return this.api.directive(principal, id, directiveId);
  }

  @MemoryAudit({ action: 'memory.directive_changed', op: 'update' })
  @Patch('banks/:id/directives/:directiveId')
  @Returns('MemoryDirective')
  @Access('editor', 'memory-bank')
  @ApiOperation({ summary: 'Change a directive\'s name, text, priority, tags or whether it applies' })
  updateDirective(@Param('id', ParseUUIDPipe) id: string, @Param('directiveId') directiveId: string, @Body() dto: UpdateMemoryDirectiveDto, @CurrentPrincipal() principal: Principal): Promise<MemoryDirective> {
    return this.api.updateDirective(principal, id, directiveId, dto);
  }

  @MemoryAudit({ action: 'memory.directive_changed', op: 'delete' })
  @Delete('banks/:id/directives/:directiveId')
  @HttpCode(204)
  @Access('editor', 'memory-bank')
  @ApiOperation({ summary: 'Delete a directive' })
  async deleteDirective(@Param('id', ParseUUIDPipe) id: string, @Param('directiveId') directiveId: string, @CurrentPrincipal() principal: Principal): Promise<void> {
    await this.api.deleteDirective(principal, id, directiveId);
  }

  @MemoryAudit({ action: 'memory.directive_changed', op: 'activate' })
  @Post('banks/:id/directives/:directiveId/activate')
  @HttpCode(200)
  @Returns('MemoryDirective')
  @Access('editor', 'memory-bank')
  @ApiOperation({ summary: 'Let a reflect apply this directive again' })
  activateDirective(@Param('id', ParseUUIDPipe) id: string, @Param('directiveId') directiveId: string, @CurrentPrincipal() principal: Principal): Promise<MemoryDirective> {
    return this.api.setDirectiveActive(principal, id, directiveId, true);
  }

  @MemoryAudit({ action: 'memory.directive_changed', op: 'deactivate' })
  @Post('banks/:id/directives/:directiveId/deactivate')
  @HttpCode(200)
  @Returns('MemoryDirective')
  @Access('editor', 'memory-bank')
  @ApiOperation({ summary: 'Keep a directive stored but stop reflect from applying it' })
  deactivateDirective(@Param('id', ParseUUIDPipe) id: string, @Param('directiveId') directiveId: string, @CurrentPrincipal() principal: Principal): Promise<MemoryDirective> {
    return this.api.setDirectiveActive(principal, id, directiveId, false);
  }

  // ---------------------------------------------------------------- operations and stats

  @Get('banks/:id/operations')
  @Returns('MemoryOperationListResponse')
  @Access('viewer', 'memory-bank')
  @ApiOperation({ summary: 'A bank\'s queued and finished operations, newest first' })
  listOperations(@Param('id', ParseUUIDPipe) id: string, @Query() query: ListMemoryOperationsQueryDto, @CurrentPrincipal() principal: Principal): Promise<MemoryOperationListResponse> {
    return this.api.listOperations(principal, id, query);
  }

  @Get('banks/:id/operations/:operationId')
  @Returns('MemoryOperationStatusResponse')
  @Access('viewer', 'memory-bank')
  @ApiOperation({ summary: 'One operation\'s state; an id the bank does not hold reads `not_found`' })
  operation(@Param('id', ParseUUIDPipe) id: string, @Param('operationId') operationId: string, @CurrentPrincipal() principal: Principal): Promise<MemoryOperationStatusResponse> {
    return this.api.operation(principal, id, operationId);
  }

  @MemoryAudit({ action: 'memory.operation_cancelled', op: 'cancel' })
  @Delete('banks/:id/operations/:operationId')
  @Returns('MemoryOperationStatusResponse')
  @Access('editor', 'memory-bank')
  @ApiOperation({ summary: 'Cancel an operation no worker has claimed' })
  cancelOperation(@Param('id', ParseUUIDPipe) id: string, @Param('operationId') operationId: string, @CurrentPrincipal() principal: Principal): Promise<MemoryOperationStatusResponse> {
    return this.api.cancelOperation(principal, id, operationId);
  }

  @Get('banks/:id/stats')
  @Returns('MemoryBankStats')
  @Access('viewer', 'memory-bank')
  @ApiOperation({ summary: 'A bank\'s size: nodes by fact type, observations, documents, pending operations and consolidation' })
  stats(@Param('id', ParseUUIDPipe) id: string, @CurrentPrincipal() principal: Principal): Promise<MemoryBankStats> {
    return this.api.stats(principal, id);
  }
}
