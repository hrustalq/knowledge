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
import { maskScriptText } from './skill-script-text.js';
import { escapeHtml } from '@knowledge/editor-schema/nodes';
import { newAccessContext, runInAccessContext } from '../auth/access-context.js';
import { AccessService } from '../auth/access.service.js';
import { TokenAuthService } from '../auth/token-auth.service.js';
import { AuditService } from '../auth/audit.service.js';
import type { Principal } from '../auth/principal.js';
import { withSubjectLock } from '../common/subject-lock.js';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SkillBuiltInCatalog } from './skill-built-in-catalog.service.js';
import { SkillPackageResolver, type SkillPackageContext } from './skill-package-resolver.service.js';
import type { AgentPinQueryDto, SelectSkillPackageDto, SkillActivePreviewDto, SkillDiffQueryDto, SkillLibraryDetailQueryDto, SkillLibraryListQueryDto, SkillLibraryQueryDto } from './skill-imports.dto.js';
import { canonicalPrincipal, invalidRequest, invalidTaskRoles, manageRequired, serverTarget, skillDisplayLabel } from './skill-imports.service.js';
import { parseSkillManifest } from './skill-manifest.js';
import { manifestLabel } from './skill-preview.js';
import { installationNotFound, SkillPolicyService, targetOfInstallation } from './skill-policy.service.js';
import {
  detectRasterMagic, hasBinaryTextControls, SKILL_PREFLIGHT_POLICY_VERSION as policyVersion,
} from './skill-preflight.js';
import { hasPassingReview, MAX_REQUESTS, MAX_REVIEW_RUNS, originalReviewActor, outstandingReview, planSkillReview } from './skill-review.js';
import { matchSkillRole, normalizeSkillTaskRoles } from './skill-roles.js';
import { SKILL_STAGING_CLEANUP_PENDING, readSkillManifest } from './skill-storage.js';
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

// Library responses go only to the authenticated reader. Run callers must supply their own audience.
function privateContext(principal: Principal, { workspaceId, projectId }: SkillLibraryQueryDto): SkillPackageContext {
  return { principal, workspaceId, projectId, audience: { kind: 'private' } };
}

@Injectable()
export class SkillLibraryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly policy: SkillPolicyService,
    private readonly tokens: TokenAuthService,
    private readonly audit: AuditService,
    private readonly storage: SkillStorageService,
    private readonly resolver: SkillPackageResolver,
    private readonly catalog: SkillBuiltInCatalog,
    private readonly access: AccessService,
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
      await this.prisma.skillScriptEntry.deleteMany({ where: { workspaceId, installationId: row.id } });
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
    // Every new stamp retires all paths and their grants, including role edits and rollback.
    await this.prisma.skillScriptEntry.deleteMany({ where: { workspaceId, installationId: row.id } });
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

  agentPins(principal: Principal, { workspaceId, offset }: AgentPinQueryDto) {
    return this.resolver.discover({ principal, workspaceId, audience: { kind: 'workspace' } }, {}, Number(offset ?? 0));
  }

  async list(principal: Principal, query: SkillLibraryListQueryDto): Promise<SkillLibraryResponse> {
    if (query.view !== 'management') {
      return this.resolver.discover(privateContext(principal, query), query, Number(query.offset ?? 0));
    }
    const caller = canonicalPrincipal(principal);
    const workspaceId = query.workspaceId.toLowerCase();
    const rows = await this.prisma.skillInstallation.findMany({
      where: {
        workspaceId, OR: [{ ownerId: null }, { ownerId: caller.userId }],
        ...(query.projectId && { AND: [{ OR: [{ projectId: null }, { projectId: query.projectId.toLowerCase() }] }] }),
      },
      include: { activeVersion: { select: { digest: true } } },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    const installations: SkillInstallationSummary[] = [];
    const decisions = new Map<string, boolean>();
    for (const row of rows) {
      const target = targetOfInstallation(row);
      if (!target) continue;
      const key = row.projectId ?? row.targetKind;
      if (!decisions.has(key)) {
        decisions.set(key, (await this.policy.decide(caller, 'inspect-candidate', target, { workspaceId })).allowed);
      }
      if (!decisions.get(key)) continue;
      if (query.taskRole && !matchSkillRole({ assigned: row.taskRoles, taskRole: query.taskRole }).eligible) continue;
      installations.push(summary(row, target, row.activeVersion?.digest ?? null));
    }
    return { installations };
  }

  select(principal: Principal, id: string, input: SelectSkillPackageDto) {
    return this.resolver.load(privateContext(principal, input), id, input);
  }

  async detail(principal: Principal, id: string, query: SkillLibraryDetailQueryDto): Promise<SkillInstallationDetail> {
    if (query.view !== 'management') {
      if (!query.expand) return this.resolver.detail(privateContext(principal, query), id, query);
      const { entry, reader } = await this.activeInventory(principal, id, query);
      const { installationId, activeVersionId, files } = entry;
      const bytes = await this.readFile(installationId, activeVersionId, 'SKILL.md', reader);
      const parsed = parseSkillManifest({ rootName: null, bytes });
      if (!parsed.ok) throw changed();
      const { license, compatibility, allowedTools } = parsed.manifest.metadata;
      const version = entry.provenance ? entry : await this.prisma.skillPackageVersion.findUnique({
        where: { id: activeVersionId, installationId }, select: { provenance: true },
      });
      if (!version?.provenance) throw changed();
      await this.checkActive(principal, id, query, entry);
      return {
        ...entry, files: files.map(displayFile), provenance: provenanceOf(version.provenance),
        license: manifestLabel(license), compatibility: manifestLabel(compatibility), declaresTools: allowedTools !== null,
      };
    }
    const row = await this.policy.requireInstallation(canonicalPrincipal(principal),
      'inspect-candidate', id, { workspaceId: query.workspaceId.toLowerCase() });
    const target = targetOfInstallation(row);
    if (!target || target.kind === 'built-in') throw installationNotFound();
    if (query.projectId && row.projectId && query.projectId.toLowerCase() !== row.projectId) throw installationNotFound();
    if (query.taskRole && !matchSkillRole({ assigned: row.taskRoles, taskRole: query.taskRole }).eligible) throw installationNotFound();
    const versions = await this.prisma.skillPackageVersion.findMany({
      where: { installationId: row.id },
      select: { id: true, digest: true, createdAt: true, manifest: true, provenance: true, reviewAttempts },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    const live = versions.find(v => v.id === row.activeVersionId);
    const result = summary(row, target, live?.digest ?? null);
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

  private async activeInventory(principal: Principal, id: string, query: SkillLibraryQueryDto) {
    const entry = await this.resolver.inventory(privateContext(principal, query), id, query);
    if (!entry.activeVersionId) throw changed();
    const reader = entry.target.kind === 'built-in'
      ? this.catalog.forWorkspace(canonicalPrincipal(principal), { workspaceId: query.workspaceId.toLowerCase(), shared: false })
      : this.storage;
    return { entry: { ...entry, activeVersionId: entry.activeVersionId }, reader };
  }

  // Discard bytes if access, review, role or the active pin changed during the read.
  private async checkActive(principal: Principal, id: string, query: SkillLibraryQueryDto, pin: SkillInstallationSummary) {
    const now = await this.resolver.detail(privateContext(principal, query), id, query);
    if (now.activeVersionId !== pin.activeVersionId || now.activatedAt !== pin.activatedAt) throw changed();
  }

  async activePreview(principal: Principal, id: string, index: number, query: SkillActivePreviewDto) {
    const { entry, reader } = await this.activeInventory(principal, id, query);
    if (entry.activeVersionId !== query.activeVersionId.toLowerCase() || entry.activatedAt !== (query.activatedAt ?? null)) {
      throw changed();
    }
    const file = entry.files[index];
    if (!file) throw new NotFoundException(t('error.skill.import.fileUnavailable'));
    const result = await this.filePreview(entry.installationId, entry.activeVersionId, file, reader);
    await this.checkActive(principal, id, query, entry);
    return result;
  }

  async preview(principal: Principal, workspaceId: string, versionId: string, index: number): Promise<SkillFilePreview> {
    const actor = canonicalPrincipal(principal);
    const context = { workspaceId: workspaceId.toLowerCase(), shared: false };
    const catalog = this.catalog.forWorkspace(actor, context);
    const bundled = (await catalog.list()).find(entry => entry.activeVersionId === versionId.toLowerCase());
    if (bundled) {
      const file = bundled.files[index];
      if (!file) throw new NotFoundException(t('error.skill.import.fileUnavailable'));
      return this.filePreview(bundled.installationId, bundled.activeVersionId, file, catalog);
    }
    // Only bundled previews admit guests. Keep both stored inspection gates.
    await this.access.requireRole(actor, context.workspaceId, 'viewer');
    const version = await this.policy.requireVersion(actor, 'inspect-candidate', versionId, context);
    const descriptor = readSkillManifest(version.manifest)[index];
    if (!descriptor) throw new NotFoundException(t('error.skill.import.fileUnavailable'));
    return this.filePreview(version.installationId, version.id, descriptor);
  }

  private async filePreview(
    installationId: string, versionId: string, descriptor: SkillFileDescriptor, reader: Pick<SkillStorageService, 'readFile'> = this.storage,
  ): Promise<SkillFilePreview> {
    const bytes = await this.readFile(installationId, versionId, descriptor.path, reader);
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
    if (descriptor.kind === 'script') text = maskScriptText(text);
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

  private readFile(installationId: string, versionId: string, path: string, reader: Pick<SkillStorageService, 'readFile'> = this.storage) {
    return reader.readFile(installationId, versionId, path).catch(() => {
      throw new ConflictException(t('error.skill.import.fileUnavailable'));
    });
  }
}
