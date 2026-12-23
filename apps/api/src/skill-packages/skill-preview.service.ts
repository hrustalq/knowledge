import { HttpException, Injectable } from '@nestjs/common';
import type { Prisma, SkillImportJob } from '@prisma/client';
import {
  SKILL_MANUAL_IMPORT_TTL_SECONDS,
  validateSkillTargetInput,
  type SkillImportStatusResponse,
  type SkillSourceKind,
  type SkillTarget,
} from '@knowledge/contracts/ai/skills';
import type { Principal } from '../auth/principal.js';
import { lockSubject } from '../common/subject-lock.js';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';
import type {
  FinalizeSkillImportDto,
  PreviewSkillImportDto,
  SelectSkillImportDto,
  StageSkillImportDto,
} from './skill-imports.dto.js';
import {
  canonicalPrincipal,
  importNotFound,
  invalidRequest,
  invalidTaskRoles,
  isUniqueConflict,
  manageRequired,
  previewConflict,
  reservationExpired,
  serverTarget,
  SkillImportsService,
} from './skill-imports.service.js';
import { SkillPolicyService, targetOfInstallation } from './skill-policy.service.js';
import { remoteSource, summarize, type PreviewData } from './skill-preview.js';
import { normalizeSkillTaskRoles } from './skill-roles.js';
import { sha256Hex, skillObjectKey, skillStagingPrefix } from './skill-storage.js';

function roles(input: unknown) {
  const result = normalizeSkillTaskRoles(input);
  if (!result.ok) throw invalidTaskRoles(result.reason);
  return result.taskRoles;
}

export function asJson(data: PreviewData): Prisma.InputJsonValue {
  return data as unknown as Prisma.InputJsonValue;
}

@Injectable()
export class SkillPreviewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly policy: SkillPolicyService,
    private readonly imports: SkillImportsService,
    private readonly storage: StorageService,
  ) {}

  async authorize(principal: Principal, target: SkillTarget | null) {
    if (!target || target.kind === 'built-in') throw importNotFound();
    const context = { workspaceId: target.workspaceId };
    const caller = canonicalPrincipal(principal);
    if (!(await this.policy.decide(caller, 'manage', target, context)).allowed) {
      if (!(await this.policy.decide(caller, 'discover', target, context)).allowed) throw importNotFound();
      throw manageRequired();
    }
    return target;
  }

  async reserve(principal: Principal, dto: PreviewSkillImportDto) {
    const caller = canonicalPrincipal(principal);
    const input = validateSkillTargetInput(dto.target);
    if (!input.ok) throw invalidRequest(input.reason);
    const workspaceId = dto.workspaceId.toLowerCase();
    const target = await this.authorize(caller, serverTarget(input.target, workspaceId, caller));
    const remote = remoteSource(dto);
    if (!remote) throw invalidRequest('invalid-source');
    const data: PreviewData = {
      remote,
      taskRoles: roles(dto.taskRoles),
      keyId: caller.apiKey?.id,
      sessionId: caller.sessionId,
    };
    const createdBy = caller.userId;
    const job = await this.prisma.$transaction(async (tx) => {
      await lockSubject(tx, `skill-previews:${workspaceId}:${createdBy}`);
      const count = await tx.skillImportJob.count({
        where: {
          workspaceId,
          createdBy,
          status: 'pending-upload',
          previewState: { not: null },
          expiresAt: { gt: new Date() },
        },
      });
      if (count >= 8) throw new HttpException(t('error.skill.import.previewQuota'), 429);
      return tx.skillImportJob.create({
        data: {
          workspaceId,
          createdBy,
          targetKind: target.kind,
          projectId: target.kind === 'project' ? target.projectId : null,
          ownerId: target.kind === 'personal' ? target.ownerId : null,
          sourceKind: remote.source,
          sourceLocator: remote.locator,
          status: 'pending-upload',
          expiresAt: new Date(Date.now() + SKILL_MANUAL_IMPORT_TTL_SECONDS * 1000),
          previewState: 'queued',
          preview: asJson(data),
        },
      });
    });
    return this.response(job);
  }

  private async load(principal: Principal, id: string, dto: FinalizeSkillImportDto) {
    const job = await this.prisma.skillImportJob.findFirst({
      where: { id, workspaceId: dto.workspaceId, createdBy: principal.userId },
    });
    if (!job) throw importNotFound();
    const target = await this.authorize(principal, targetOfInstallation(job));
    if (!job.expiresAt || job.expiresAt.getTime() <= Date.now()) throw reservationExpired();
    if (job.status !== 'pending-upload' && job.status !== 'staged') throw previewConflict();
    return { job, target, expiresAt: job.expiresAt, data: job.preview as unknown as PreviewData | null };
  }

  async manual(principal: Principal, id: string, dto: FinalizeSkillImportDto) {
    const { job } = await this.load(principal, id, dto);
    if (job.sourceKind !== 'manual') throw importNotFound();
    if (job.previewState) return this.response(job);
    if (job.status !== 'pending-upload') throw previewConflict();
    const pkg = await this.imports.readManualPackage(job);
    const summary = summarize(pkg.skill, pkg.manifest, {
      source: 'manual',
      locator: null,
      revision: null,
      root: null,
      fetchedAt: new Date().toISOString(),
    });
    await this.prisma.skillImportJob.updateMany({
      where: { id, previewState: null, status: 'pending-upload', expiresAt: { gt: new Date() } },
      data: { previewState: 'ready', preview: asJson({ summary, taskRoles: pkg.taskRoles }) },
    });
    return this.status(principal, id, dto);
  }

  async select(principal: Principal, id: string, dto: SelectSkillImportDto) {
    const { job, data } = await this.load(principal, id, dto);
    if (job.previewState !== 'choices' || !data?.selection?.choices.some((choice) => choice.root === dto.root)) {
      throw previewConflict();
    }
    data.selection.root = dto.root;
    const changed = await this.prisma.skillImportJob.updateMany({
      where: { id, previewState: 'choices', status: 'pending-upload', expiresAt: { gt: new Date() } },
      data: { previewState: 'selected', preview: asJson(data) },
    });
    if (!changed.count) throw previewConflict();
    return this.status(principal, id, dto);
  }

  async status(principal: Principal, id: string, dto: FinalizeSkillImportDto) {
    return this.response((await this.load(principal, id, dto)).job);
  }

  private response(job: SkillImportJob): SkillImportStatusResponse {
    const data = job.preview as unknown as PreviewData | null;
    if (!data || !job.previewState || !job.expiresAt) throw importNotFound();
    return {
      importId: job.id,
      source: job.sourceKind as SkillSourceKind,
      locator: job.sourceLocator,
      status: job.status === 'staged' ? 'staged' : (job.previewState as SkillImportStatusResponse['status']),
      taskRoles: data.taskRoles,
      expiresAt: job.expiresAt.toISOString(),
      choices: job.previewState === 'choices' ? (data.selection?.choices ?? []) : [],
      preview: data.summary ?? null,
      errorCode: job.errorCode,
      installationId: job.installationId,
      versionId: job.stagedVersionId,
    };
  }

  async stage(principal: Principal, id: string, dto: StageSkillImportDto) {
    const { job, target, data, expiresAt } = await this.load(principal, id, dto);
    const summary = data?.summary;
    if (!data || !summary || job.previewState !== 'ready' || summary.digest !== dto.digest) throw previewConflict();
    const key = dto.idempotencyKey.toLowerCase();
    const updateInstallationId = dto.updateInstallationId?.toLowerCase() ?? null;
    const taskRoles = roles(dto.taskRoles);
    if (job.status !== 'staged') {
      let bytesByPath: Map<string, Uint8Array>;
      if (job.sourceKind === 'manual') {
        const pkg = await this.imports.readManualPackage(job);
        if (pkg.manifest.digest !== summary.digest) throw previewConflict();
        bytesByPath = pkg.bytesByPath;
      } else {
        bytesByPath = new Map();
        const prefix = skillStagingPrefix(target.workspaceId, job.id);
        for (const [index, file] of summary.files.entries()) {
          const version = data.versions?.[index];
          if (!version || version === 'null') throw previewConflict();
          const content = await this.storage.getObjectBytes(skillObjectKey(prefix, file.path), version);
          if (content.length !== file.size || sha256Hex(content) !== file.sha256) throw previewConflict();
          bytesByPath.set(file.path, content);
        }
      }
      await this.authorize(principal, target);
      try {
        await this.imports.persist(
          canonicalPrincipal(principal),
          target,
          job.id,
          expiresAt,
          { taskRoles, name: summary.name, files: summary.files, bytesByPath },
          {
            key,
            updateInstallationId,
            provenance: summary.provenance,
            preview: asJson({ summary, taskRoles, updateInstallationId }),
          },
        );
      } catch (error) {
        if (isUniqueConflict(error)) throw previewConflict();
        throw error;
      }
    }
    // A racing caller can have won the claim. Only the exact request may replay its result.
    const result = await this.load(principal, id, dto);
    if (
      result.job.stageKey !== key ||
      result.data?.updateInstallationId !== updateInstallationId ||
      result.data.taskRoles.join() !== taskRoles.join()
    )
      throw previewConflict();
    return this.response(result.job);
  }
}
