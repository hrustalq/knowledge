import { isDeepStrictEqual } from 'node:util';
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { SkillInstallation, SkillReviewAttempt } from '@prisma/client';
import {
  SKILL_REVIEW_STATUSES, SKILL_SOURCE_KINDS, validateSkillTargetInput,
  type ConfirmSkillInstallationRequest, type SkillFileDescriptor, type SkillFilePreview,
  type SkillInstallationDetail, type SkillInstallationSummary, type SkillLibraryResponse,
  type SkillProvenance, type SkillTarget,
} from '@knowledge/contracts/ai/skills';
import { escapeHtml } from '@knowledge/editor-schema/nodes';
import { newAccessContext, runInAccessContext } from '../auth/access-context.js';
import { TokenAuthService } from '../auth/token-auth.service.js';
import { AuditService } from '../auth/audit.service.js';
import type { Principal } from '../auth/principal.js';
import { withSubjectLock } from '../common/subject-lock.js';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { SkillLibraryQueryDto } from './skill-imports.dto.js';
import { canonicalPrincipal, invalidRequest, invalidTaskRoles, manageRequired, serverTarget, skillDisplayLabel } from './skill-imports.service.js';
import { installationNotFound, SkillPolicyService, targetOfInstallation } from './skill-policy.service.js';
import {
  detectRasterMagic, hasBinaryTextControls, SKILL_PREFLIGHT_POLICY_VERSION as policyVersion,
} from './skill-preflight.js';
import { hasPassingReview, MAX_REQUESTS, planSkillReview } from './skill-review.js';
import { normalizeSkillTaskRoles } from './skill-roles.js';
import { readSkillManifest } from './skill-storage.js';
import { SkillStorageService } from './skill-storage.service.js';

const reviewAttempts = { where: { policyVersion } };
const changed = () => new ConflictException(t('error.skill.import.installationChanged'));
const reviewRequired = () => new ConflictException({
  statusCode: 409, message: t('error.skill.import.reviewRequired'), reason: 'review-not-passed',
});
const PREVIEW_LIMIT = 8192;

function rolesOf(value: unknown) {
  const roles = normalizeSkillTaskRoles(value);
  if (!roles.ok) throw invalidTaskRoles(roles.reason);
  return roles.taskRoles;
}

function summary(row: SkillInstallation, target: SkillTarget, activeDigest: string | null): SkillInstallationSummary {
  return {
    installationId: row.id, name: row.name, target, taskRoles: rolesOf(row.taskRoles),
    enabled: row.enabled, activeVersionId: row.activeVersionId, activeDigest,
    activatedAt: row.activatedAt?.toISOString() ?? null,
  };
}

function currentAttempt(version: { digest: string; reviewAttempts: SkillReviewAttempt[] }) {
  return version.reviewAttempts.find(attempt => attempt.digest === version.digest);
}

function displayFile(file: SkillFileDescriptor): SkillFileDescriptor {
  return { ...file, path: skillDisplayLabel(file.path), mediaType: skillDisplayLabel(file.mediaType) };
}

function provenanceOf(value: unknown): SkillProvenance {
  const data = value as SkillProvenance;
  const source = SKILL_SOURCE_KINDS.find(kind => kind === data.source);
  if (!source) throw changed();
  const field = (text: unknown) => typeof text === 'string' ? skillDisplayLabel(text) : null;
  return {
    source, locator: field(data.locator), revision: field(data.revision), root: field(data.root), fetchedAt: field(data.fetchedAt),
  };
}

@Injectable()
export class SkillLibraryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly policy: SkillPolicyService,
    private readonly tokens: TokenAuthService,
    private readonly audit: AuditService,
    private readonly storage: SkillStorageService,
  ) {}

  async confirm(principal: Principal, id: string, input: ConfirmSkillInstallationRequest): Promise<SkillInstallationSummary> {
    const installationId = id.toLowerCase();
    const workspaceId = input.workspaceId.toLowerCase();
    const choice = validateSkillTargetInput(input.target);
    if (!choice.ok) throw invalidRequest(choice.reason);
    const taskRoles = rolesOf(input.taskRoles);
    const expected = input.expectedActiveVersionId === null ? null : input.expectedActiveVersionId.toLowerCase();

    // Reconstruct the exact UTF-16 boundaries from pinned, verified bytes outside
    // the transaction. Only the immutable selection is reusable after the wait.
    const actor = canonicalPrincipal(principal);
    const selected = await this.policy.requireVersion(actor, 'manage', input.versionId, { workspaceId });
    if (selected.installationId !== installationId) throw installationNotFound();
    if (selected.digest !== input.digest) throw changed();
    const { id: versionId, digest } = selected;
    const where = { versionId_digest_policyVersion: { versionId, digest, policyVersion } };
    if (!hasPassingReview(selected, await this.prisma.skillReviewAttempt.findUnique({ where }))) throw reviewRequired();
    const coverage = await this.expectedCoverage(installationId, versionId, readSkillManifest(selected.manifest));

    // Staging uses the same lock. Discard both the guard's memo and any warm process
    // cache after waiting, preserving the original session and key restrictions.
    return withSubjectLock(this.prisma, `skill-installation:${installationId}`, () =>
      runInAccessContext({ ...newAccessContext(), fresh: true }, async () => {
        if (!(await this.tokens.isCurrent(actor))) throw manageRequired();
        const version = await this.policy.requireVersion(actor, 'manage', versionId, { workspaceId });
        if (version.installationId !== installationId) throw installationNotFound();
        const row = await this.prisma.skillInstallation.findUnique({ where: { id: installationId } });
        if (!row) throw installationNotFound();
        const target = targetOfInstallation(row);
        if (!target || !isDeepStrictEqual(target, serverTarget(choice.target, workspaceId, actor)) ||
            version.digest !== input.digest || row.activeVersionId !== expected || expected === version.id) throw changed();

        const attempt = await this.prisma.skillReviewAttempt.findUnique({ where });
        if (!hasPassingReview(version, attempt) || !isDeepStrictEqual(attempt?.coverage, coverage)) throw reviewRequired();

        const activatedAt = new Date(Math.max(Date.now(), (row.activatedAt?.getTime() ?? 0) + 1));
        const transition = { enabled: true, activeVersionId: versionId, activatedAt, taskRoles };
        const updated = await this.prisma.skillInstallation.updateMany({
          where: {
            id: installationId, activeVersionId: expected, activatedAt: row.activatedAt,
            // A historical version needs rollback (#1917), never a replay of an old confirmation.
            activationEvents: { none: { versionId } },
          },
          data: transition,
        });
        if (updated.count !== 1) throw changed();
        await this.prisma.skillActivationEvent.create({
          data: { installationId, versionId, actorId: actor.userId, action: 'activated', taskRoles, createdAt: activatedAt },
        });
        const audit = {
          workspaceId, actor: actor.userId, target: installationId, ok: true,
          params: { target, versionId, digest, decision: 'activated', taskRoles },
        };
        if (expected === null) {
          await this.audit.recordRequired({ ...audit, action: 'ai.skill.install.confirmed' });
        } else {
          await this.audit.recordRequired({ ...audit, action: 'ai.skill.update.confirmed' });
        }
        return summary({ ...row, ...transition }, target, digest);
      }),
    );
  }

  async list(principal: Principal, query: SkillLibraryQueryDto): Promise<SkillLibraryResponse> {
    const caller = canonicalPrincipal(principal);
    const workspaceId = query.workspaceId.toLowerCase();
    const management = query.view === 'management';
    const rows = await this.prisma.skillInstallation.findMany({
      where: {
        workspaceId, OR: [{ ownerId: null }, { ownerId: caller.userId }],
        ...(!management && { enabled: true, activeVersionId: { not: null } }),
      },
      include: { activeVersion: { select: { id: true, digest: true, manifest: true, reviewAttempts } } },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    const installations: SkillInstallationSummary[] = [];
    const decisions = new Map<string, boolean>();
    for (const row of rows) {
      const target = targetOfInstallation(row);
      if (!target) continue;
      const key = row.projectId ?? row.targetKind;
      if (!decisions.has(key)) {
        const action = management ? 'inspect-candidate' : 'discover';
        decisions.set(key, (await this.policy.decide(caller, action, target, { workspaceId })).allowed);
      }
      if (!decisions.get(key)) continue;
      const live = row.activeVersion;
      if (!management && (!live || !hasPassingReview(live, currentAttempt(live)))) continue;
      installations.push(summary(row, target, live?.digest ?? null));
    }
    return { installations };
  }

  async detail(principal: Principal, id: string, query: SkillLibraryQueryDto): Promise<SkillInstallationDetail> {
    const management = query.view === 'management';
    const row = await this.policy.requireInstallation(canonicalPrincipal(principal),
      management ? 'inspect-candidate' : 'discover', id, { workspaceId: query.workspaceId.toLowerCase() });
    const target = targetOfInstallation(row);
    if (!target || target.kind === 'built-in') throw installationNotFound();
    if (!management && (!row.enabled || !row.activeVersionId)) throw installationNotFound();
    const versions = await this.prisma.skillPackageVersion.findMany({
      where: { installationId: row.id, ...(!management && { id: row.activeVersionId! }) },
      select: { id: true, digest: true, createdAt: true, manifest: true, provenance: true, reviewAttempts },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    const live = versions.find(v => v.id === row.activeVersionId);
    const result = summary(row, target, live?.digest ?? null);
    if (!management) {
      if (!live || !hasPassingReview(live, currentAttempt(live))) throw installationNotFound();
      return result;
    }
    const events = await this.prisma.skillActivationEvent.findMany({
      where: { installationId: row.id }, orderBy: { createdAt: 'desc' },
    });
    return {
      ...result,
      versions: versions.map(version => {
        const review = currentAttempt(version);
        return {
          versionId: version.id, digest: version.digest, createdAt: version.createdAt.toISOString(),
          provenance: provenanceOf(version.provenance), files: readSkillManifest(version.manifest).map(displayFile),
          reviewStatus: SKILL_REVIEW_STATUSES.find(status => status === review?.status) ?? null,
          reviewPassed: hasPassingReview(version, review),
        };
      }),
      history: events.map(({ actorId, action, versionId, createdAt, taskRoles }) => ({
        actorId, action, versionId, createdAt: createdAt.toISOString(), taskRoles: rolesOf(taskRoles),
      })),
    };
  }

  async preview(principal: Principal, workspaceId: string, versionId: string, index: number): Promise<SkillFilePreview> {
    const version = await this.policy.requireVersion(canonicalPrincipal(principal), 'inspect-candidate', versionId, {
      workspaceId: workspaceId.toLowerCase(),
    });
    const descriptor = readSkillManifest(version.manifest)[index];
    if (!descriptor) throw new NotFoundException(t('error.skill.import.fileUnavailable'));
    const bytes = await this.readFile(version.installationId, version.id, descriptor.path);
    const file = displayFile(descriptor);
    const binary = { file, text: null, truncated: false };
    if (detectRasterMagic(bytes)) return binary;
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return binary;
    }
    if (hasBinaryTextControls(text)) return binary;
    const escaped = escapeHtml(text.slice(0, PREVIEW_LIMIT));
    return {
      file, text: escaped.slice(0, PREVIEW_LIMIT).replace(/[\ud800-\udbff]$/, ''),
      truncated: text.length > PREVIEW_LIMIT || escaped.length > PREVIEW_LIMIT,
    };
  }

  private async expectedCoverage(installationId: string, versionId: string, files: SkillFileDescriptor[]) {
    const bytes = [];
    for (const file of files) bytes.push(await this.readFile(installationId, versionId, file.path));
    let plan;
    try {
      plan = planSkillReview(bytes);
    } catch {
      throw reviewRequired();
    }
    if (plan.batches.length > MAX_REQUESTS) throw reviewRequired();
    return { complete: true, passiveImages: plan.passiveImages, planned: plan.planned, reviewed: plan.planned };
  }

  private readFile(installationId: string, versionId: string, path: string) {
    return this.storage.readFile(installationId, versionId, path).catch(() => {
      throw new ConflictException(t('error.skill.import.fileUnavailable'));
    });
  }
}
