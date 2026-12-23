// ---------------------------------------------------------------------------
// Skill scope policy service (#1905, milestone 17 "Install and reuse Agent
// Skills across Knowledge agents", Phase 1 "Package format and access").
//
// Resolves the storage facts the pure rule in `skill-policy.ts` cannot read
// (the workspace gate, `scopeFor`, the project row and `requireProjectManage`)
// and turns ID operations into target-decided ones: an installation or version
// ID is read from storage, its real target is derived from the row — never
// from the caller — and the policy answers. No caching, no writes, no routes:
// the skill API (#1932+) provides this service and calls it.
// ---------------------------------------------------------------------------

import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { SkillInstallation, SkillPackageVersion } from '@prisma/client';
import type { SkillTarget } from '@knowledge/contracts/ai/skills';
import { AccessService } from '../auth/access.service.js';
import type { Principal } from '../auth/principal.js';
import { t } from '../i18n/t.js';
import type { AccessScope } from '../permissions/access-scope.js';
import { PermissionService } from '../permissions/permission.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  decideSkillPolicy,
  type SkillPolicyAction,
  type SkillPolicyContext,
  type SkillPolicyDecision,
  type SkillPolicyFacts,
} from './skill-policy.js';

/** A miss on an installation, and a row the caller may not discover, answer with this same error. */
export const installationNotFound = (): NotFoundException => new NotFoundException(t('error.skill.import.installationNotFound'));
/** A miss on a version, and a version the caller may not discover, answer with this same error. */
export const versionNotFound = (): NotFoundException => new NotFoundException(t('error.skill.import.versionNotFound'));
/** A stored row whose scope ids do not match its target kind, or a built-in with no context workspace. */
const invalidTarget = (): ForbiddenException =>
  new ForbiddenException({ statusCode: 403, message: 'invalid-target', reason: 'invalid-target' });

/**
 * The `SkillTarget` an installation row names, or null when its ids do not
 * match its kind. The row is the only source of the target: a caller names an
 * installation/version id, never a scope.
 */
export function targetOfInstallation(
  row: Pick<SkillInstallation, 'targetKind' | 'workspaceId' | 'projectId' | 'ownerId'>,
): SkillTarget | null {
  const id = (value: string | null): value is string => typeof value === 'string' && value.trim().length > 0;
  switch (row.targetKind) {
    case 'built-in':
      if (row.workspaceId === null && row.projectId === null && row.ownerId === null) return { kind: 'built-in' };
      return null;
    case 'workspace':
      if (id(row.workspaceId) && row.projectId === null && row.ownerId === null) {
        return { kind: 'workspace', workspaceId: row.workspaceId };
      }
      return null;
    case 'project':
      if (id(row.workspaceId) && id(row.projectId) && row.ownerId === null) {
        return { kind: 'project', workspaceId: row.workspaceId, projectId: row.projectId };
      }
      return null;
    case 'personal':
      if (id(row.workspaceId) && id(row.ownerId) && row.projectId === null) {
        return { kind: 'personal', workspaceId: row.workspaceId, ownerId: row.ownerId };
      }
      return null;
    default:
      return null;
  }
}

/**
 * The single server-side answer for skill scope actions. `decide` takes a
 * caller-named target; `requireInstallation` / `requireVersion` take ids and
 * derive the target from the stored row. A plain denial never throws from
 * `decide`; an ID operation answers a hidden or missing row with the same
 * `NotFoundException`, and a visible row refusing the action with a 403
 * carrying the policy's stable `reason`.
 */
@Injectable()
export class SkillPolicyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly permissions: PermissionService,
    private readonly access: AccessService,
  ) {}

  /** Decide an action on a target a caller named. Never throws for a plain denial. */
  async decide(
    principal: Principal,
    action: SkillPolicyAction,
    target: SkillTarget,
    context: SkillPolicyContext,
  ): Promise<SkillPolicyDecision> {
    const loaded = await this.loadFacts(principal, target, context);
    return this.evaluate(principal, action, target, context, loaded);
  }

  /**
   * ID operation on an installation: load `skill_installations`, derive the
   * real target from the stored row, decide. Missing and hidden rows throw the
   * same `NotFoundException`; a visible row denying the action throws a 403
   * with the policy's `reason`.
   */
  async requireInstallation(
    principal: Principal,
    action: SkillPolicyAction,
    installationId: string,
    options: { shared?: boolean; workspaceId?: string } = {},
  ): Promise<SkillInstallation> {
    const row = await this.prisma.skillInstallation.findUnique({ where: { id: installationId } });
    if (!row) throw installationNotFound();
    await this.authorize(principal, action, row, options, installationNotFound());
    return row;
  }

  /** ID operation on a version: load `skill_package_versions` → its installation → decide. */
  async requireVersion(
    principal: Principal,
    action: SkillPolicyAction,
    versionId: string,
    options: { shared?: boolean; workspaceId?: string } = {},
  ): Promise<SkillPackageVersion> {
    const version = await this.prisma.skillPackageVersion.findUnique({ where: { id: versionId } });
    if (!version) throw versionNotFound();
    const row = await this.prisma.skillInstallation.findUnique({ where: { id: version.installationId } });
    if (!row) throw versionNotFound();
    await this.authorize(principal, action, row, options, versionNotFound(), version.id);
    return version;
  }

  /** Resolve the stored row's target and decide; discover first, so hidden rows and missing ids look alike. */
  private async authorize(
    principal: Principal,
    action: SkillPolicyAction,
    row: SkillInstallation,
    options: { shared?: boolean; workspaceId?: string },
    hidden: NotFoundException,
    versionId?: string,
  ): Promise<void> {
    const target = targetOfInstallation(row);
    if (!target) throw invalidTarget();
    let context: SkillPolicyContext;
    if (target.kind === 'built-in') {
      // A built-in carries no workspace; the caller must name the workspace it is acting in.
      if (!options.workspaceId) throw invalidTarget();
      context = { workspaceId: options.workspaceId, shared: options.shared };
    } else {
      if (options.workspaceId !== undefined && options.workspaceId !== target.workspaceId) throw hidden;
      context = { workspaceId: target.workspaceId, shared: options.shared };
    }

    const loaded = await this.loadFacts(principal, target, context);
    const discover = await this.evaluate(principal, 'discover', target, context, loaded);
    if (!discover.allowed) throw hidden;
    if (action === 'discover') return;
    if (target.kind !== 'built-in' && (action === 'load' || action === 'read-file' || action === 'execute')) {
      if (!row.enabled || !row.activeVersionId || (versionId && versionId !== row.activeVersionId)) throw hidden;
    }

    const decision = await this.evaluate(principal, action, target, context, loaded);
    if (!decision.allowed) {
      const message = action === 'manage' || action === 'inspect-candidate'
        ? t('error.skill.import.manageRequired') : decision.reason;
      throw new ForbiddenException({ statusCode: 403, message, reason: decision.reason });
    }
  }

  async memberScope(principal: Principal, workspaceId: string): Promise<AccessScope | null> {
    try {
      await this.access.requireRole(principal, workspaceId, 'viewer', false, { allowGuest: true });
      return await this.permissions.scopeFor(principal, workspaceId);
    } catch (error) {
      if (error instanceof ForbiddenException || error instanceof NotFoundException) return null;
      throw error;
    }
  }

  /**
   * The storage facts behind a decision: the workspace gate first (viewer with
   * guest support, so key pins, the tombstone, sign-in policy and membership
   * still apply while a guest reaches the target's own rule), then the caller's
   * scope in the context workspace. A gate or `scopeFor` refusal reads as
   * `scope: null` (the pure rule then denies — `not-member` unless an earlier
   * target or key rule wins — and an ID operation maps that to its hidden-id
   * response), and the project row for a project target.
   */
  private async loadFacts(
    principal: Principal,
    target: SkillTarget,
    context: SkillPolicyContext,
  ): Promise<Pick<SkillPolicyFacts, 'scope' | 'project'>> {
    const scope = await this.memberScope(principal, context.workspaceId);
    let project: SkillPolicyFacts['project'] = null;
    if (target.kind === 'project') {
      project = await this.prisma.project.findUnique({
        where: { id: target.projectId },
        select: { id: true, workspaceId: true, restricted: true },
      });
    }
    return { scope, project };
  }

  async executionFacts(principal: Principal, target: SkillTarget, context: SkillPolicyContext): Promise<SkillPolicyFacts> {
    const loaded = await this.loadFacts(principal, target, context);
    const projectManage = target.kind === 'project' && await this.canManageProject(principal, target.projectId, 'execute');
    return { ...loaded, projectManage };
  }

  /**
   * Run the pure rule. `requireProjectManage` is asked only for a project
   * target the earlier rules let through to the manage/execute branch (the
   * pure rule reported `not-manager`), so a read, a foreign workspace or a key
   * refusal costs no extra read. Inspection asks for the manager entitlement
   * without the write-key ceiling (the pure rule already keeps management and
   * execution write-only), while retaining the key's pins and workspace policy.
   */
  private async evaluate(
    principal: Principal,
    action: SkillPolicyAction,
    target: SkillTarget,
    context: SkillPolicyContext,
    loaded: Pick<SkillPolicyFacts, 'scope' | 'project'>,
  ): Promise<SkillPolicyDecision> {
    const facts: SkillPolicyFacts = { ...loaded, projectManage: false };
    const first = decideSkillPolicy(principal, action, target, context, facts);
    if (first.reason !== 'not-manager' || target.kind !== 'project') return first;
    const projectManage = await this.canManageProject(principal, target.projectId, action);
    if (!projectManage) return first;
    return decideSkillPolicy(principal, action, target, context, { ...facts, projectManage: true });
  }

  /** `requireProjectManage` as a boolean: only its `ForbiddenException` is a no. */
  private async canManageProject(principal: Principal, projectId: string, action: SkillPolicyAction): Promise<boolean> {
    try {
      if (action === 'inspect-candidate') {
        await this.permissions.requireProjectManage(principal, projectId, { requireWriteKey: false });
      } else {
        await this.permissions.requireProjectManage(principal, projectId);
      }
      return true;
    } catch (error) {
      if (error instanceof ForbiddenException) return false;
      throw error;
    }
  }
}
