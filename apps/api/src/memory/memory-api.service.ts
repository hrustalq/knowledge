import { Injectable, NotFoundException } from '@nestjs/common';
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
  MemoryUnitDetail,
  MemoryUnitListResponse,
} from '@knowledge/contracts';
import type { Principal } from '../auth/principal.js';
import { t } from '../i18n/t.js';
import { PermissionService } from '../permissions/permission.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  bankProfile,
  bankSettings,
  bankStats,
  cleared,
  consolidation,
  createDirectiveDto,
  createModelDto,
  directive,
  directiveList,
  listDirectivesQuery,
  listModelsQuery,
  mentalModel,
  mentalModelCreated,
  mentalModelHistory,
  mentalModelList,
  mentalModelRefresh,
  observationHistory,
  operationCancelled,
  operationList,
  operationStatusResponse,
  recallQuery,
  recallResponse,
  reflectQuery,
  reflectResponse,
  refreshModelDto,
  retainRequest,
  retainResponse,
  settingsUpdates,
  unitDetail,
  updateDirectiveDto,
  updateModelDto,
} from './memory-api.map.js';
import type {
  CreateMemoryBankDto,
  CreateMemoryDirectiveDto,
  CreateMemoryModelDto,
  ListMemoryDirectivesQueryDto,
  ListMemoryModelsQueryDto,
  ListMemoryOperationsQueryDto,
  MemoryObservationsQueryDto,
  MemoryBankProfileDto,
  MemoryConsolidateDto,
  MemoryModelQueryDto,
  MemoryObservationScopesQueryDto,
  MemoryRecallDto,
  MemoryReflectDto,
  MemoryRetainDto,
  RefreshMemoryModelDto,
  UpdateMemoryBankDto,
  UpdateMemoryBankSettingsDto,
  UpdateMemoryDirectiveDto,
  UpdateMemoryModelDto,
} from './memory-api.dto.js';
import { MemoryBanksService } from './memory-banks.service.js';
import { MemoryDirectivesService } from './memory-directives.service.js';
import { MemoryIntakeService } from './memory-intake.service.js';
import { MemoryMentalModelsService } from './memory-mental-models.service.js';
import { MemoryOperationsService } from './memory-operations.service.js';
import { MemoryRateService } from './memory-rate.service.js';
import { MemoryRecallService } from './memory-recall.service.js';
import { MemoryReflectService } from './memory-reflect.service.js';
import { MemoryUnitsService } from './memory-units.service.js';
import { MemoryWebService } from './memory-web.service.js';

/**
 * The native memory API (#1763): `/v1/memory/banks/:id/…` in this platform's
 * own shapes, delegating to the services the Hindsight wire also calls —
 * `MemoryIntakeService`, `MemoryRecallService`, `MemoryReflectService`, the
 * directives, mental-model and operations services, `MemoryUnitsService` and
 * `MemoryBanksService`. It adds no rule of its own: `@Access` already resolved
 * the bank row's workspace, `MemoryWebService.bankFor` applies the bank's
 * visibility rule (a project-bound bank hidden from the caller is a 404), and
 * each service keeps its own contracts; this layer names and maps.
 */
@Injectable()
export class MemoryApiService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly permissions: PermissionService,
    private readonly web: MemoryWebService,
    private readonly banks: MemoryBanksService,
    private readonly units: MemoryUnitsService,
    private readonly intake: MemoryIntakeService,
    private readonly recaller: MemoryRecallService,
    private readonly reflector: MemoryReflectService,
    private readonly directivesService: MemoryDirectivesService,
    private readonly models: MemoryMentalModelsService,
    private readonly operations: MemoryOperationsService,
    private readonly rate: MemoryRateService,
  ) {}

  // ---------------------------------------------------------------- banks

  async createBank(principal: Principal, dto: CreateMemoryBankDto): Promise<MemoryBankSummary> {
    const caller = await this.web.callerFor(principal, dto.workspaceId);
    const projectId = dto.projectId ?? null;
    if (projectId) {
      const project = await this.prisma.project.findFirst({
        where: { id: projectId, workspaceId: dto.workspaceId },
        select: { id: true },
      });
      if (!project) throw new NotFoundException(t('error.project.notFound', { id: projectId }));
      await this.permissions.requireProjectManage(principal, projectId);
    }
    const defaults: Parameters<MemoryBanksService['createBank']>[2] = { projectId };
    if (dto.name !== undefined) defaults.name = dto.name;
    if (dto.mission !== undefined) defaults.mission = dto.mission;
    const bank = await this.banks.createBank(caller, dto.bankId, defaults);
    return (await this.web.summaries([bank]))[0]!;
  }

  async bank(principal: Principal, id: string): Promise<MemoryBankSummary> {
    const { bank } = await this.web.bankFor(principal, id);
    return (await this.web.summaries([bank]))[0]!;
  }

  updateBank(principal: Principal, id: string, dto: UpdateMemoryBankDto): Promise<MemoryBankSummary> {
    return this.web.updateBank(principal, id, dto);
  }

  async profile(principal: Principal, id: string): Promise<MemoryBankProfile> {
    const { bank, caller } = await this.web.bankFor(principal, id);
    return bankProfile(await this.banks.profile(caller, bank.bankId));
  }

  /** `PUT …/profile`: the bank's mission and disposition, through the bank's own patch. */
  async setProfile(principal: Principal, id: string, dto: MemoryBankProfileDto): Promise<MemoryBankProfile> {
    const { bank, caller } = await this.web.bankFor(principal, id);
    const body: Parameters<MemoryBanksService['patch']>[2] = {};
    if (dto.mission !== undefined) body.mission = dto.mission ?? '';
    if (dto.disposition !== undefined) body.disposition = dto.disposition;
    return bankProfile(await this.banks.patch(caller, bank.bankId, body));
  }

  async settings(principal: Principal, id: string): Promise<MemoryBankSettings> {
    const { bank, caller } = await this.web.bankFor(principal, id);
    return bankSettings(await this.banks.config(caller, bank.bankId));
  }

  async updateSettings(principal: Principal, id: string, dto: UpdateMemoryBankSettingsDto): Promise<MemoryBankSettings> {
    const { bank, caller } = await this.web.bankFor(principal, id);
    return bankSettings(await this.banks.updateConfig(caller, bank.bankId, settingsUpdates(dto)));
  }

  async resetSettings(principal: Principal, id: string): Promise<MemoryBankSettings> {
    const { bank, caller } = await this.web.bankFor(principal, id);
    return bankSettings(await this.banks.resetConfig(caller, bank.bankId));
  }

  // ---------------------------------------------------------------- retain, recall, reflect

  async retain(principal: Principal, id: string, dto: MemoryRetainDto): Promise<MemoryRetainResponse> {
    const { bank, caller } = await this.web.bankFor(principal, id);
    return retainResponse(await this.intake.retain(caller, bank.bankId, retainRequest(dto)));
  }

  async recall(principal: Principal, id: string, dto: MemoryRecallDto): Promise<MemoryRecallResponse> {
    const { bank } = await this.web.bankFor(principal, id);
    await this.rate.check('recall', principal);
    return recallResponse(await this.recaller.recall(bank, recallQuery(dto, principal.userId)));
  }

  async reflect(principal: Principal, id: string, dto: MemoryReflectDto): Promise<MemoryReflectResponse> {
    const { bank } = await this.web.bankFor(principal, id);
    await this.rate.check('reflect', principal);
    return reflectResponse(await this.reflector.reflect(bank, reflectQuery(dto, principal)));
  }

  // ---------------------------------------------------------------- memories and observations

  async memory(principal: Principal, id: string, memoryId: string): Promise<MemoryUnitDetail> {
    const { bank } = await this.web.bankFor(principal, id);
    return unitDetail(await this.units.get(bank, memoryId));
  }

  async observationHistory(principal: Principal, id: string, memoryId: string): Promise<MemoryObservationHistoryResponse> {
    const { bank } = await this.web.bankFor(principal, id);
    return observationHistory(await this.units.observationHistory(bank, memoryId));
  }

  /** The observations of a bank, as the memories route lists them under the observation kind. */
  observations(principal: Principal, id: string, query: MemoryObservationsQueryDto): Promise<MemoryUnitListResponse> {
    return this.web.memories(principal, id, { ...query, type: 'observation' });
  }

  async observationScopes(principal: Principal, id: string, query: MemoryObservationScopesQueryDto): Promise<MemoryObservationScopeListResponse> {
    const { bank } = await this.web.bankFor(principal, id);
    return this.units.observationScopes(bank, query);
  }

  async clearObservations(principal: Principal, id: string): Promise<MemoryClearedResponse> {
    const { bank } = await this.web.bankFor(principal, id);
    return cleared((await this.units.clearObservations(bank)).deleted_count);
  }

  async clearMemoryObservations(principal: Principal, id: string, memoryId: string): Promise<MemoryClearedResponse> {
    const { bank } = await this.web.bankFor(principal, id);
    return cleared((await this.units.clearObservations(bank, memoryId)).deleted_count);
  }

  async consolidate(principal: Principal, id: string, dto: MemoryConsolidateDto): Promise<MemoryConsolidationResponse> {
    const { bank } = await this.web.bankFor(principal, id);
    return consolidation(
      await this.operations.consolidate(bank, { userId: principal.userId, observationScopes: dto.observationScopes }),
    );
  }

  // ---------------------------------------------------------------- mental models

  async listModels(principal: Principal, id: string, query: ListMemoryModelsQueryDto): Promise<MemoryMentalModelListResponse> {
    const { bank } = await this.web.bankFor(principal, id);
    return mentalModelList(await this.models.list(bank, listModelsQuery(query)));
  }

  async createModel(principal: Principal, id: string, dto: CreateMemoryModelDto): Promise<MemoryMentalModelCreatedResponse> {
    const { bank } = await this.web.bankFor(principal, id);
    return mentalModelCreated(await this.models.create(bank, createModelDto(dto), principal.userId, principal.locale));
  }

  async model(principal: Principal, id: string, modelId: string, query: MemoryModelQueryDto): Promise<MemoryMentalModel> {
    const { bank } = await this.web.bankFor(principal, id);
    return mentalModel(await this.models.get(bank, modelId, query.detail ?? 'full'));
  }

  async updateModel(principal: Principal, id: string, modelId: string, dto: UpdateMemoryModelDto): Promise<MemoryMentalModel> {
    const { bank } = await this.web.bankFor(principal, id);
    return mentalModel(await this.models.update(bank, modelId, updateModelDto(dto)));
  }

  async deleteModel(principal: Principal, id: string, modelId: string): Promise<void> {
    const { bank } = await this.web.bankFor(principal, id);
    await this.models.delete(bank, modelId);
  }

  async refreshModel(principal: Principal, id: string, modelId: string, dto: RefreshMemoryModelDto): Promise<MemoryMentalModelRefreshResponse> {
    const { bank } = await this.web.bankFor(principal, id);
    return mentalModelRefresh(await this.models.refresh(bank, modelId, refreshModelDto(dto), principal.userId, principal.locale));
  }

  async clearModel(principal: Principal, id: string, modelId: string): Promise<MemoryMentalModel> {
    const { bank } = await this.web.bankFor(principal, id);
    return mentalModel(await this.models.clear(bank, modelId));
  }

  async modelHistory(principal: Principal, id: string, modelId: string): Promise<MemoryMentalModelHistoryResponse> {
    const { bank } = await this.web.bankFor(principal, id);
    return mentalModelHistory(await this.models.historyList(bank, modelId));
  }

  // ---------------------------------------------------------------- directives

  async listDirectives(principal: Principal, id: string, query: ListMemoryDirectivesQueryDto): Promise<MemoryDirectiveListResponse> {
    const { bank } = await this.web.bankFor(principal, id);
    return directiveList(await this.directivesService.list(bank, listDirectivesQuery(query)));
  }

  async createDirective(principal: Principal, id: string, dto: CreateMemoryDirectiveDto): Promise<MemoryDirective> {
    const { bank } = await this.web.bankFor(principal, id);
    return directive(await this.directivesService.create(bank, createDirectiveDto(dto)));
  }

  async directive(principal: Principal, id: string, directiveId: string): Promise<MemoryDirective> {
    const { bank } = await this.web.bankFor(principal, id);
    return directive(await this.directivesService.get(bank, directiveId));
  }

  async updateDirective(principal: Principal, id: string, directiveId: string, dto: UpdateMemoryDirectiveDto): Promise<MemoryDirective> {
    const { bank } = await this.web.bankFor(principal, id);
    return directive(await this.directivesService.update(bank, directiveId, updateDirectiveDto(dto)));
  }

  async deleteDirective(principal: Principal, id: string, directiveId: string): Promise<void> {
    const { bank } = await this.web.bankFor(principal, id);
    await this.directivesService.delete(bank, directiveId);
  }

  async setDirectiveActive(principal: Principal, id: string, directiveId: string, active: boolean): Promise<MemoryDirective> {
    const { bank } = await this.web.bankFor(principal, id);
    return directive(await this.directivesService.update(bank, directiveId, { is_active: active }));
  }

  // ---------------------------------------------------------------- operations and stats

  async listOperations(principal: Principal, id: string, query: ListMemoryOperationsQueryDto): Promise<MemoryOperationListResponse> {
    const { bank } = await this.web.bankFor(principal, id);
    return operationList(await this.operations.list(bank, query));
  }

  async operation(principal: Principal, id: string, operationId: string): Promise<MemoryOperationStatusResponse> {
    const { bank } = await this.web.bankFor(principal, id);
    return operationStatusResponse(await this.operations.status(bank, operationId));
  }

  async cancelOperation(principal: Principal, id: string, operationId: string): Promise<MemoryOperationStatusResponse> {
    const { bank } = await this.web.bankFor(principal, id);
    return operationCancelled(await this.operations.cancel(bank, operationId));
  }

  async stats(principal: Principal, id: string): Promise<MemoryBankStats> {
    const { bank } = await this.web.bankFor(principal, id);
    const [stats, counts] = await Promise.all([this.units.stats(bank), this.operations.counts(bank.id)]);
    return bankStats({ ...stats, pending_operations: counts.pending, failed_operations: counts.failed });
  }
}
