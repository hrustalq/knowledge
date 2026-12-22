import { isDeepStrictEqual } from 'node:util';
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { SkillInstallation, SkillReviewAttempt } from '@prisma/client';
import {
  SKILL_REVIEW_STATUSES, SKILL_SOURCE_KINDS, validateSkillTargetInput,
  type ConfirmSkillInstallationRequest, type SkillFileDescriptor, type SkillFilePreview,
  type SkillInstallationDetail, type SkillInstallationSummary, type SkillLibraryResponse,
  type SkillProvenance, type SkillTarget, type SkillTaskRole, type SkillInstallationGuard,
  type ChangeSkillRolesRequest, type SkillVersionSelection, type SkillVersionDiff,
} from '@knowledge/contracts/ai/skills';
import { escapeHtml } from '@knowledge/editor-schema/nodes';
import { newAccessContext, runInAccessContext } from '../auth/access-context.js';
import { TokenAuthService } from '../auth/token-auth.service.js';
import { AuditService } from '../auth/audit.service.js';
import type { Principal } from '../auth/principal.js';
import { withSubjectLock } from '../common/subject-lock.js';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { SkillDiffQueryDto, SkillLibraryQueryDto } from './skill-imports.dto.js';
import { canonicalPrincipal, invalidRequest, invalidTaskRoles, manageRequired, serverTarget, skillDisplayLabel } from './skill-imports.service.js';
import { installationNotFound, SkillPolicyService, targetOfInstallation } from './skill-policy.service.js';
import {
  detectRasterMagic, hasBinaryTextControls, SKILL_PREFLIGHT_POLICY_VERSION as policyVersion,
} from './skill-preflight.js';
import { hasPassingReview, MAX_REQUESTS, MAX_REVIEW_RUNS, originalReviewActor, outstandingReview, planSkillReview } from './skill-review.js';
import { normalizeSkillTaskRoles } from './skill-roles.js';
import { SKILL_STAGING_CLEANUP_PENDING } from './skill-staging.sweeper.js';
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

interface LockedInstallation {
  actor: Principal;
  workspaceId: string;
  row: SkillInstallation;
  target: SkillTarget;
}

function snapshot({ id, activeVersionId, activatedAt, enabled }: SkillInstallation) {
  return { id, activeVersionId, activatedAt, enabled };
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

  private guarded<T>(
    principal: Principal, id: string, input: SkillInstallationGuard, apply: (context: LockedInstallation) => Promise<T>,
  ): Promise<T> {
    const installationId = id.toLowerCase();
    const workspaceId = input.workspaceId.toLowerCase();
    const actor = canonicalPrincipal(principal);
    const choice = validateSkillTargetInput(input.target);
    if (!choice.ok) throw invalidRequest(choice.reason);
    const expected = input.expectedActiveVersionId === null ? null : input.expectedActiveVersionId.toLowerCase();
    // Staging shares this lock. Re-read the caller's rights after waiting, including
    // session and key restrictions. The client stamp also detects A → B → A.
    return withSubjectLock(this.prisma, `skill-installation:${installationId}`, () =>
      runInAccessContext({ ...newAccessContext(), fresh: true }, async () => {
        if (!(await this.tokens.isCurrent(actor))) throw manageRequired();
        const row = await this.policy.requireInstallation(actor, 'manage', installationId, { workspaceId });
        const target = targetOfInstallation(row);
        if (!target || !isDeepStrictEqual(target, serverTarget(choice.target, workspaceId, actor)) ||
            row.activeVersionId !== expected || (row.activatedAt?.toISOString() ?? null) !== input.expectedActivatedAt) {
          throw changed();
        }
        return apply({ actor, workspaceId, row, target });
      }),
    );
  }

  confirm(principal: Principal, id: string, input: ConfirmSkillInstallationRequest) {
    return this.activate(principal, id, input, 'confirm', rolesOf(input.taskRoles));
  }

  async activate(
    principal: Principal, id: string, input: SkillVersionSelection,
    operation: 'confirm' | 'rollback' | 'enable', initialRoles?: SkillTaskRole[],
  ): Promise<SkillInstallationSummary> {
    // Only the immutable coverage plan survives the wait. No storage I/O under the lock.
    const selected = await this.policy.requireVersion(canonicalPrincipal(principal), 'manage', input.versionId, {
      workspaceId: input.workspaceId.toLowerCase(),
    });
    if (selected.installationId !== id.toLowerCase()) throw installationNotFound();
    if (selected.digest !== input.digest) throw changed();
    const { id: versionId, digest } = selected;
    const where = { versionId_digest_policyVersion: { versionId, digest, policyVersion } };
    const prior = await this.prisma.skillReviewAttempt.findUnique({ where });
    const coverage = hasPassingReview(selected, prior)
      ? await this.expectedCoverage(selected.installationId, versionId, readSkillManifest(selected.manifest))
      : null;

    const result = await this.guarded(principal, id, input, async context => {
      const { actor, workspaceId, row } = context;
      const version = await this.policy.requireVersion(actor, 'manage', versionId, { workspaceId });
      if (version.installationId !== row.id || version.digest !== digest) throw changed();
      if (operation === 'enable') {
        if (row.enabled || row.activeVersionId !== versionId) throw changed();
      } else {
        if (row.activeVersionId === versionId) throw changed();
        const historical = await this.prisma.skillActivationEvent.findFirst({
          where: { installationId: row.id, versionId, action: 'activated' }, select: { id: true },
        });
        if (operation === 'rollback' && (!historical || !row.activeVersionId)) throw changed();
        if (operation === 'confirm' && historical) throw changed();
      }

      const attempt = await this.prisma.skillReviewAttempt.findUnique({ where });
      if (operation !== 'confirm' && (!attempt || attempt.failureCode === 'superseded')) {
        await this.requestReview(context, versionId, digest, attempt);
        return null;
      }
      if (!coverage || !hasPassingReview(version, attempt) || !isDeepStrictEqual(attempt?.coverage, coverage)) {
        throw reviewRequired();
      }
      const taskRoles = row.activeVersionId ? rolesOf(row.taskRoles) : rolesOf(initialRoles);
      return this.write(context, operation, versionId, digest, taskRoles);
    });
    // Commit the review outbox row before returning the conflict. A pass never activates by itself.
    if (!result) throw reviewRequired();
    return result;
  }

  private async requestReview(
    { actor, workspaceId, row, target }: LockedInstallation, versionId: string, digest: string, attempt: SkillReviewAttempt | null,
  ) {
    if (attempt) {
      const resumed = await this.prisma.skillReviewAttempt.updateMany({
        where: {
          id: attempt.id, status: 'inconclusive', failureCode: 'superseded', actorId: { not: null },
          dueAt: { not: null }, runCount: { lt: MAX_REVIEW_RUNS },
        },
        data: { status: 'pending', failureCode: null },
      });
      if (!resumed.count) throw reviewRequired();
    } else {
      const actorId = await originalReviewActor(this.prisma, versionId, digest);
      if (!actorId) throw reviewRequired();
      await this.prisma.skillReviewAttempt.create({
        data: { versionId, digest, policyVersion, actorId, status: 'pending' },
      });
    }
    await this.audit.recordRequired({
      workspaceId, actor: actor.userId, target: row.id, ok: true, action: 'ai.skill.install.review_requested',
      params: { target, versionId, digest, policyVersion },
    });
  }

  disable(principal: Principal, id: string, input: SkillInstallationGuard) {
    return this.guarded(principal, id, input, async context => {
      const { row } = context;
      if (!row.enabled || !row.activeVersionId) throw changed();
      await this.prisma.skillReviewAttempt.updateMany({
        where: { ...outstandingReview, version: { installationId: row.id } },
        data: { status: 'inconclusive', failureCode: 'superseded' },
      });
      const version = await this.prisma.skillPackageVersion.findUniqueOrThrow({ where: { id: row.activeVersionId } });
      return this.write(context, 'disable', version.id, version.digest, rolesOf(row.taskRoles));
    });
  }

  roles(principal: Principal, id: string, input: ChangeSkillRolesRequest) {
    if (input.confirmed !== true) throw invalidRequest('confirmation-required');
    const taskRoles = rolesOf(input.taskRoles);
    return this.guarded(principal, id, input, async context => {
      const { row } = context;
      if (!row.activeVersionId || isDeepStrictEqual(rolesOf(row.taskRoles), taskRoles)) throw changed();
      const version = await this.prisma.skillPackageVersion.findUniqueOrThrow({ where: { id: row.activeVersionId } });
      return this.write(context, 'roles', version.id, version.digest, taskRoles);
    });
  }

  remove(principal: Principal, id: string, input: SkillInstallationGuard) {
    return this.guarded(principal, id, input, async ({ row, actor, workspaceId, target }) => {
      // Preserve the cleanup obligation before the FK unlinks jobs and cascades history.
      await this.prisma.skillImportJob.updateMany({
        where: { installationId: row.id, status: 'staged' },
        data: { status: 'cancelled', errorCode: SKILL_STAGING_CLEANUP_PENDING },
      });
      const deleted = await this.prisma.skillInstallation.deleteMany({ where: snapshot(row) });
      if (!deleted.count) throw changed();
      await this.audit.recordRequired({
        workspaceId, actor: actor.userId, target: row.id, ok: true, action: 'ai.skill.install.removed',
        params: { target, versionId: row.activeVersionId, activatedAt: row.activatedAt?.toISOString() ?? null, taskRoles: rolesOf(row.taskRoles) },
      });
      this.prisma.onCommit(() => this.storage.discardRemovedVersions(workspaceId, row.id));
      return { installationId: row.id };
    });
  }

  private async write(
    { row, actor, workspaceId, target }: LockedInstallation,
    operation: 'confirm' | 'rollback' | 'enable' | 'disable' | 'roles',
    versionId: string, digest: string, taskRoles: SkillTaskRole[],
  ) {
    const activatedAt = new Date(Math.max(Date.now(), (row.activatedAt?.getTime() ?? 0) + 1));
    // A manager can replace unsafe bytes while disabled. Only explicit enable restores use.
    const enabled = operation !== 'disable' && (row.enabled || !row.activeVersionId || operation === 'enable');
    const transition = { enabled, activeVersionId: versionId, activatedAt, taskRoles };
    const updated = await this.prisma.skillInstallation.updateMany({ where: snapshot(row), data: transition });
    if (updated.count !== 1) throw changed();
    const actions = {
      update: { action: 'ai.skill.update.confirmed', decision: 'activated' },
      confirm: { action: 'ai.skill.install.confirmed', decision: 'activated' },
      enable: { action: 'ai.skill.install.enabled', decision: 'activated' },
      rollback: { action: 'ai.skill.install.rolled_back', decision: 'rolled-back' },
      disable: { action: 'ai.skill.install.disabled', decision: 'disabled' },
      roles: { action: 'ai.skill.install.roles_changed', decision: 'roles-changed' },
    } as const;
    const { action, decision } = actions[operation === 'confirm' && row.activeVersionId ? 'update' : operation];
    await this.prisma.skillActivationEvent.create({
      data: { installationId: row.id, versionId, actorId: actor.userId, action: decision, taskRoles, createdAt: activatedAt },
    });
    await this.audit.recordRequired({
      workspaceId, actor: actor.userId, target: row.id, ok: true, action,
      params: {
        target, versionId, digest, decision, taskRoles,
        ...(operation === 'roles' && { previousTaskRoles: rolesOf(row.taskRoles) }),
      },
    });
    return summary({ ...row, ...transition }, target, digest);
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

  async diff(principal: Principal, id: string, query: SkillDiffQueryDto): Promise<SkillVersionDiff> {
    const actor = canonicalPrincipal(principal);
    const installationId = id.toLowerCase();
    const load = async (versionId: string) => {
      const version = await this.policy.requireVersion(actor, 'inspect-candidate', versionId, {
        workspaceId: query.workspaceId.toLowerCase(),
      });
      if (version.installationId !== installationId) throw installationNotFound();
      return new Map(readSkillManifest(version.manifest).map(file => [file.path, file]));
    };
    const fromVersionId = query.fromVersionId.toLowerCase();
    const toVersionId = query.toVersionId.toLowerCase();
    const from = await load(fromVersionId);
    const to = await load(toVersionId);
    // Display labels can collide after redaction. Join and order only by the original paths.
    const paths = [...new Set([...from.keys(), ...to.keys()])].filter(path => {
      const a = from.get(path);
      const b = to.get(path);
      return !a || !b || a.sha256 !== b.sha256 || a.executable !== b.executable;
    }).sort();
    const offset = Number(query.offset ?? 0);
    const end = offset + 20;
    const changes: SkillVersionDiff['changes'] = [];
    for (const path of paths.slice(offset, end)) {
      const a = from.get(path);
      const b = to.get(path);
      let status: 'added' | 'removed' | 'changed' = 'changed';
      if (!a) status = 'added';
      if (!b) status = 'removed';
      changes.push({
        path: skillDisplayLabel(path), status,
        before: a ? await this.filePreview(installationId, fromVersionId, a) : null,
        after: b ? await this.filePreview(installationId, toVersionId, b) : null,
      });
    }
    return { fromVersionId, toVersionId, changes, nextOffset: end < paths.length ? end : null };
  }

  async preview(principal: Principal, workspaceId: string, versionId: string, index: number): Promise<SkillFilePreview> {
    const version = await this.policy.requireVersion(canonicalPrincipal(principal), 'inspect-candidate', versionId, {
      workspaceId: workspaceId.toLowerCase(),
    });
    const descriptor = readSkillManifest(version.manifest)[index];
    if (!descriptor) throw new NotFoundException(t('error.skill.import.fileUnavailable'));
    return this.filePreview(version.installationId, version.id, descriptor);
  }

  private async filePreview(installationId: string, versionId: string, descriptor: SkillFileDescriptor): Promise<SkillFilePreview> {
    const bytes = await this.readFile(installationId, versionId, descriptor.path);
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
