import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { CapabilityAvailabilityResponse, SetupAction } from '@knowledge/contracts';
import { recommendationsV1 } from '@knowledge/contracts/onboarding/recommendations';
import { PermissionService } from '../permissions/permission.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ProjectScaffoldService } from '../projects/project-scaffold.service.js';
import { ProjectsService } from '../projects/projects.service.js';
import { WorkspacesService } from '../workspaces/workspaces.service.js';
import { newAccessContext, runInAccessContext } from './access-context.js';
import { AccessService } from './access.service.js';
import { CapabilitiesService } from './capabilities.service.js';
import { digest, type Application, type Outcome } from './confirmed-plan.js';
import { updateAnswers } from './answer-consent.service.js';
import { personalProfile, workspaceOverrides } from './personalization.dto.js';
import type { Principal } from './principal.js';

function fresh<T>(run: () => Promise<T>) {
  return runInAccessContext({ ...newAccessContext(), fresh: true }, run);
}

function requireSetup(access: CapabilityAvailabilityResponse, id: string) {
  const row = access.capabilities.find(item => item.capabilityId === id);
  if (!row || row.hidden || row.status !== 'enabled' || !row.actions.includes('setup')) throw new ForbiddenException();
}

function destination(plan: Application) {
  return plan.workspaceId ?? plan.actions.find(row => row.action === 'workspace')?.resultId;
}

@Injectable()
export class SetupEffects {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly permissions: PermissionService,
    private readonly capabilities: CapabilitiesService,
    private readonly workspaces: WorkspacesService,
    private readonly projects: ProjectsService,
    private readonly scaffold: ProjectScaffoldService,
  ) {}

  requireWorkspace(principal: Principal, id: string) {
    return fresh(() => this.access.requireRole(principal, id, 'viewer'));
  }

  // One authenticated HTTP request per effect. Never reuse a preview's
  // cached permissions, or substitute another membership on recovery.
  execute(principal: Principal, plan: Application, action: SetupAction, attemptId: string) {
    return fresh(async () => {
      if (action === 'workspace') {
        if (!plan.workspace || plan.workspaceId) throw new ConflictException();
        return (await this.workspaces.create(principal, plan.workspace.name)).workspaceId;
      }
      const workspaceId = destination(plan);
      if (workspaceId) await this.access.requireRole(principal, workspaceId, action === 'project' ? 'editor' : 'viewer');
      const access = await this.capabilities.resolve(principal, workspaceId);
      if (action === 'personal') return this.personal(principal.userId, plan, access, attemptId);
      if (action === 'project') return this.project(principal, plan, access);
      // A connection result is a link to a dedicated setup flow only.
      requireSetup(access, action);
      return action;
    });
  }

  private async project(principal: Principal, plan: Application, access: CapabilityAvailabilityResponse) {
    const { workspaceId, project } = plan;
    if (!project || !workspaceId) throw new ConflictException();
    const { name, contents, start } = project;
    if (!contents) {
      const tool = start === 'import' ? 'file-import' : 'page-writing';
      if (!access.capabilities.some(row => row.capabilityId === tool && row.actions.includes('create-project'))) {
        throw new ForbiddenException();
      }
      return (await this.projects.create({ workspaceId, name }, principal.userId)).project.projectId;
    }
    const choice = access.capabilities.find(row => row.capabilityId === 'project-blueprints');
    if (choice?.status !== 'enabled' || !choice.actions.includes('setup')) throw new ForbiddenException();
    const dto = { workspaceId, name, locale: contents.locale, blueprintKey: contents.key };
    const blueprint = await this.scaffold.resolve(dto);
    if (digest(blueprint) !== contents.hash) throw new ConflictException();
    // The scaffolder repeats the full comparison and checks editor/admin
    // under its blueprint lock. It joins the outcome's transaction.
    const result = await this.scaffold.scaffold({ ...dto, reviewedBlueprint: blueprint }, blueprint, principal);
    return result.project.projectId;
  }

  private async personal(userId: string, plan: Application, access: CapabilityAvailabilityResponse, attemptId: string) {
    const { workspaceId, personal } = plan;
    if (!personal) throw new ConflictException();
    const profile = await this.prisma.personalProfile.findUnique({ where: { userId } });
    const local = workspaceId ? await this.prisma.workspacePersonalization.findUnique({
      where: { userId_workspaceId: { userId, workspaceId } },
    }) : null;
    if ((profile?.revision ?? null) !== personal.profileRevision || (local?.revision ?? null) !== personal.overrideRevision) {
      throw new ConflictException();
    }
    const changes = personal.interests ?? [];
    // Display-only choices live in this receipt, not a fabricated profile revision.
    if (!changes.length) return attemptId;
    const advice = recommendationsV1(access, changes.map(item => ({ key: 'interests.' + item.capabilityId, value: item.interest })));
    for (const { capabilityId, interest } of changes) {
      const row = access.capabilities.find(item => item.capabilityId === capabilityId);
      if (!row || row.hidden) throw new ForbiddenException();
      if (interest === 'later' || interest === 'not-relevant') continue;
      if (!advice.suggestions.some(item => item.capabilityId === capabilityId)) throw new ForbiddenException();
    }
    const before = workspaceId ? workspaceOverrides.parse(local?.overrides ?? {}) : personalProfile.parse(profile?.answers ?? {});
    const merged = new Map((before.interests ?? []).map(item => [item.capabilityId, item]));
    const changedKeys: string[] = [];
    for (const item of changes) {
      if (merged.get(item.capabilityId)?.interest !== item.interest) changedKeys.push('interests.' + item.capabilityId);
      merged.set(item.capabilityId, item);
    }
    const data = { ...before, interests: [...merged.values()] };
    const revision = workspaceId ? local?.revision : profile?.revision;
    if (revision) {
      if (!changedKeys.length) return revision;
      return updateAnswers(this.prisma, { userId, workspaceId: workspaceId ?? undefined }, revision, data, changedKeys);
    }
    // Never upsert: a concurrent first manual edit must win.
    const select = { revision: true };
    const [saved] = workspaceId
      ? await this.prisma.workspacePersonalization.createManyAndReturn({
        data: { userId, workspaceId, overrides: data }, skipDuplicates: true, select,
      })
      : await this.prisma.personalProfile.createManyAndReturn({ data: { userId, answers: data }, skipDuplicates: true, select });
    if (!saved) throw new ConflictException();
    return saved.revision;
  }

  async result(principal: Principal, plan: Application, { action, resultId }: Outcome, attemptId: string) {
    if (!resultId) return;
    const id = resultId;
    // A new workspace does not own a personal profile revision. Display-only
    // choices reference the private attempt even when reviewed in a workspace.
    if (action === 'personal' && (!plan.workspaceId || id === attemptId)) return { id };
    return fresh(async () => {
      try {
        const workspaceId = destination(plan);
        if (workspaceId) await this.access.requireRole(principal, workspaceId, 'viewer');
        if (action !== 'workspace' && action !== 'project' && action !== 'personal') {
          requireSetup(await this.capabilities.resolve(principal, workspaceId), action);
        }
        if (!workspaceId) return { id };
        const workspace = await this.prisma.workspace.findFirst({ where: { id: workspaceId, deletedAt: null }, select: { slug: true } });
        if (!workspace) return;
        const workspaceSlug = workspace.slug;
        if (action !== 'project') return { id, workspaceSlug };
        const project = await this.prisma.project.findFirst({ where: { id, workspaceId }, select: { slug: true } });
        if (!project) return;
        await this.permissions.requireResource(principal, workspaceId, { type: 'project', id }, 'viewer', false);
        return { id, workspaceSlug, projectSlug: project.slug };
      } catch (error) {
        if (!(error instanceof ForbiddenException || error instanceof NotFoundException)) throw error;
        return undefined;
      }
    });
  }
}
