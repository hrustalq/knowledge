import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { AI_SKILL_INSTRUCTIONS_MAX, type SkillCuration, type SkillCurationAction, type SkillHistoryResponse, type SkillProposalSummary, type SkillRevisionSummary } from '@knowledge/contracts';
import { DAY, EMPTY_USAGE, flagFor, overlapWith, skillUsage, type LiveSkill as Live } from './skill-curation.js';
import type { Prisma, SkillProposal } from '@prisma/client';
import { AiSkillsService } from '../ai/ai-skills.service.js';
import { AuditService } from '../auth/audit.service.js';
import type { Principal } from '../auth/principal.js';
import { lockSubject } from '../common/subject-lock.js';
import { t } from '../i18n/t.js';
import type { AccessScope } from '../permissions/access-scope.js';
import { PermissionService } from '../permissions/permission.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { MemoryAccessService } from './memory-access.service.js';
import { SkillReviewService, type Candidate } from './skill-review.service.js';

const include = { operation: { include: { bank: true } } } as const;
type Proposal = Prisma.SkillProposalGetPayload<{ include: typeof include }>;
type Decision = 'edit' | 'reject' | 'approve' | 'auto';

function conflict(): never {
  throw new ConflictException(t('error.ai.skillConflict'));
}

function missing(id: string): never {
  throw new NotFoundException(t('error.ai.skillNotFound', { id }));
}

function canWrite(scope: AccessScope, personal: boolean) {
  return !scope.readOnly && (scope.bypass || (personal && scope.role === 'editor'));
}

/** Only the server-generated operation result supplies the target, base and evidence. */
function candidate(row: Proposal) {
  return row.operation.result as unknown as Candidate;
}

/** API-only. The worker can create a proposal but never owns this publisher. */
@Injectable()
export class SkillProposalsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly permissions: PermissionService,
    private readonly access: MemoryAccessService,
    private readonly reviews: SkillReviewService,
    private readonly skills: AiSkillsService,
    private readonly audit: AuditService,
  ) {}

  async list(principal: Principal, workspaceId: string) {
    const scope = await this.permissions.scopeFor(principal, workspaceId);
    const rows = await this.prisma.skillProposal.findMany({
      where: { workspaceId, OR: [{ ownerId: scope.userId }, { ownerId: null }] },
      include, orderBy: { createdAt: 'desc' },
    });
    const banks = await this.access.visible(scope, rows.map(row => row.operation.bank));
    const visible = new Set(banks.map(bank => bank.id));
    const projects = await this.skills.visibleProjects(scope, rows.flatMap(row => candidate(row).projectId ?? []));
    const proposals: SkillProposalSummary[] = [];
    for (const row of rows) {
      if (!visible.has(row.operation.bankId)) continue;
      const result = candidate(row);
      if (result.projectId && !projects.has(result.projectId)) continue;
      proposals.push(await this.summary(row, scope));
    }
    return { proposals };
  }

  private async summary(row: Proposal, scope: AccessScope): Promise<SkillProposalSummary> {
    const result = candidate(row);
    const { decision } = result;
    const patch = decision.action === 'patch' ? decision : null;
    const pending = row.status === 'pending';
    let mode = await this.reviews.recheck(row, row.operation, result);
    if (pending && mode === 'auto' && !row.auto) mode = 'propose';
    const stale = !!patch && pending && !await this.target(row, result);
    const canReview = pending && canWrite(scope, !!row.ownerId);
    return {
      id: row.id, operationId: row.operationId,
      action: patch && (!row.ownerId || patch.personal) ? 'patch' : 'create',
      ownerId: row.ownerId, projectId: row.projectId, name: row.name,
      createdBy: row.operation.createdBy, agentKey: result.agentKey, createdAt: row.createdAt.toISOString(),
      targetId: patch?.targetId ?? null, baseRevision: patch?.baseRevision ?? null, before: patch?.before ?? null,
      instructions: row.instructions, rationale: decision.rationale, bankId: row.operation.bankId,
      evidenceIds: mode ? decision.evidenceIds : [], mode: mode ?? 'off',
      canReview, canApprove: canReview && !!mode && !stale, stale, edit: row.edit, editedBy: row.editedBy,
      status: row.status as SkillProposalSummary['status'], decidedBy: row.decidedBy,
      decidedAt: row.decidedAt?.toISOString() ?? null, skillId: row.skillId,
    };
  }

  /** Re-read via the original audience. A private correction to shared text
   * can become a separate personal instruction only after explicit review. */
  private async target(row: SkillProposal, result: Candidate) {
    const { decision, projectId } = result;
    if (decision.action !== 'patch') return null;
    const where = { curation: { not: 'archived' }, id: decision.targetId, workspaceId: row.workspaceId, updatedAt: new Date(decision.baseRevision) };
    if (decision.personal) {
      if (!row.ownerId) return null;
      return this.prisma.personalSkill.findFirst({ where: { ...where, ownerId: row.ownerId } });
    }
    if (decision.targetProjectId && decision.targetProjectId !== projectId) return null;
    return this.prisma.aiSkill.findFirst({ where: {
      ...where, projectId: decision.targetProjectId, blueprintId: null, enabled: true,
      kind: 'skill', source: { in: ['manual', 'generated'] }, sourceConnectorId: null, pendingInstructions: null,
    } });
  }

  async review(principal: Principal, id: string, action: Exclude<Decision, 'auto'>, edit: number, instructions?: string) {
    const row = await this.prisma.skillProposal.findUnique({ where: { id }, include });
    if (!row || (row.ownerId && row.ownerId !== principal.userId)) missing(id);
    const scope = await this.permissions.scopeFor(principal, row.workspaceId);
    if (!(await this.access.visible(scope, [row.operation.bank])).length) missing(id);
    const { projectId } = candidate(row);
    if (projectId && !(await this.skills.visibleProjects(scope, [projectId])).size) missing(id);
    if (!canWrite(scope, !!row.ownerId)) throw new ForbiddenException();
    const saved = await this.decide(row, action, edit, principal.userId, instructions);
    return this.summary(saved, scope);
  }

  /** One attempt per untouched, explicitly opted-in personal draft. A conflict
   * leaves it for a human instead of retrying against a future base or policy. */
  async sweep() {
    const rows = await this.prisma.skillProposal.findMany({
      where: { auto: true, status: 'pending', ownerId: { not: null }, edit: 0 },
      include, orderBy: { createdAt: 'asc' }, take: 50,
    });
    for (const row of rows) {
      try {
        await this.decide(row, 'auto', 0, row.ownerId!);
      } catch (error) {
        if (!(error instanceof ConflictException)) throw error;
        await this.prisma.skillProposal.updateMany({ where: { id: row.id, status: 'pending' }, data: { auto: false } });
      }
    }
  }

  private async decide(row: Proposal, action: Decision, edit: number, actorId: string, instructions?: string) {
    const { id, workspaceId, operation } = row;
    const result = candidate(row);
    if (action === 'edit' && (!instructions?.trim() || instructions.length > AI_SKILL_INSTRUCTIONS_MAX)) {
      throw new BadRequestException(t('error.ai.skillInvalid'));
    }
    return this.transaction(async () => {
      await lockSubject(this.prisma, 'memory-bank:' + operation.bankId);
      const status = { approve: 'approved', reject: 'rejected', auto: 'auto', edit: 'pending' }[action];
      const data = action === 'edit'
        ? { instructions: instructions!.trim(), edit: { increment: 1 }, editedBy: actorId }
        : { status, decidedBy: actorId, decidedAt: new Date() };
      const claim = await this.prisma.skillProposal.updateMany({
        where: { id, workspaceId, status: 'pending', edit, auto: action === 'auto' ? true : undefined },
        data: { ...data, auto: false },
      });
      if (!claim.count || row.edit !== edit) conflict();
      if (action === 'approve' || action === 'auto') {
        const live = await this.publish(row, result, actorId, action === 'auto');
        const skillId = live.id;
        await this.prisma.skillRevision.create({ data: {
          workspaceId, skillId, revision: live.updatedAt, instructions: live.instructions,
          actorId, action: status, proposalId: id, agentKey: result.agentKey,
        } });
        await this.record(workspaceId, actorId, action, row.ownerId ? null : skillId);
        return this.prisma.skillProposal.update({ where: { id }, data: { skillId }, include });
      }
      await this.record(workspaceId, actorId, action, row.ownerId ? null : id);
      return this.prisma.skillProposal.findUniqueOrThrow({ where: { id }, include });
    });
  }

  private async publish(row: Proposal, result: Candidate, actorId: string, automatic: boolean) {
    const { workspaceId, name, instructions, ownerId } = row;
    const { decision } = result;
    const mode = await this.reviews.recheck(row, row.operation, result);
    if (!mode || !instructions.trim() || instructions.length > AI_SKILL_INSTRUCTIONS_MAX) conflict();
    if (automatic && (mode !== 'auto' || ownerId !== actorId || row.edit !== 0 ||
        (decision.action === 'patch' && !decision.personal))) conflict();
    if (decision.action === 'patch') {
      const target = await this.target(row, result);
      if (!target || (automatic && target.curation === 'pinned')) conflict();
      if (!ownerId || decision.personal) {
        const lines = target.instructions.split(/(\r?\n)/);
        if (lines.filter(line => line.trim() === decision.before).length !== 1) conflict();
        const next = lines.map(line => line.trim() === decision.before ? line.replace(decision.before, () => instructions) : line);
        return this.replace(target, next.join(''));
      }
    }
    if (ownerId) return this.prisma.personalSkill.create({ data: { workspaceId, ownerId, name, instructions } });
    if ((result.kind !== 'agent-run' && result.kind !== 'project-session') || row.projectId !== result.projectId) conflict();
    return this.prisma.aiSkill.create({ data: {
      workspaceId, projectId: row.projectId, name, instructions, source: 'generated',
      description: '', createdBy: actorId, triggers: [name],
    } });
  }

  private async live(principal: Principal, id: string) {
    const skill = await this.prisma.personalSkill.findFirst({ where: { id, ownerId: principal.userId } })
      ?? await this.prisma.aiSkill.findFirst({ where: { id, kind: 'skill', source: { in: ['manual', 'generated'] }, blueprintId: null } });
    if (!skill) missing(id);
    const scope = await this.permissions.scopeFor(principal, skill.workspaceId);
    if ('projectId' in skill && skill.projectId && !(await this.skills.visibleProjects(scope, [skill.projectId])).size) missing(id);
    const canRollback = canWrite(scope, 'ownerId' in skill);
    const canCurate = canRollback && ('ownerId' in skill || (skill.source === 'generated' && skill.enabled && !skill.sourceConnectorId));
    return { skill, canRollback, canCurate };
  }

  async history(principal: Principal, id: string): Promise<SkillHistoryResponse> {
    const { skill, canRollback, canCurate } = await this.live(principal, id);
    const rows = await this.prisma.skillRevision.findMany({
      where: { workspaceId: skill.workspaceId, skillId: id }, orderBy: { revision: 'desc' },
    });
    const usage = await skillUsage(this.prisma, skill, new Date());
    const currentRevision = skill.updatedAt.toISOString();
    const current = rows.find(row => row.revision.toISOString() === currentRevision);
    const eligible = canCurate && 'ownerId' in skill && current?.action === 'auto' && current.agentKey &&
      (skill.autoArchive || await this.reviews.curationMode(skill.workspaceId, current.agentKey, skill.ownerId) === 'auto');
    const overlap = skill.curation === 'overlap' ? await overlapWith(this.prisma, skill) : null;
    return {
      currentRevision, canRollback: canRollback && skill.curation !== 'archived',
      canCurate,
      curation: skill.curation as SkillCuration, overlapWith: overlap,
      autoArchive: eligible && 'ownerId' in skill ? skill.autoArchive : null,
      usage: usage.get(currentRevision) ?? EMPTY_USAGE,
      revisions: rows.map(({ id, revision, instructions, action, actorId, agentKey, proposalId, restoredFrom }) => ({
        usage: usage.get(revision.toISOString()) ?? EMPTY_USAGE,
        id, revision: revision.toISOString(), instructions, action: action as SkillRevisionSummary['action'],
        actorId, agentKey, proposalId, restoredFrom,
      })),
    };
  }

  /** The API's exclusive memory ticker visits a bounded slice per minute.
   * The due time doubles as a claim across replicas. One flag per live skill. */
  async curateDue(now = new Date(), workspaceId?: string) {
    const where = {
      workspaceId, curation: { notIn: ['archived', 'pinned'] },
      OR: [{ reviewAfter: null }, { reviewAfter: { lte: now } }],
    };
    const orderBy = { reviewAfter: { sort: 'asc', nulls: 'first' } } as const;
    const rows: Live[] = [
      ...await this.prisma.personalSkill.findMany({ where, orderBy, take: 10 }),
      ...await this.prisma.aiSkill.findMany({ where: {
        ...where, kind: 'skill', source: 'generated', enabled: true, blueprintId: null, sourceConnectorId: null,
      }, orderBy, take: 10 }),
    ];
    for (const skill of rows) {
      await this.transaction(async () => {
        const { id, workspaceId, updatedAt, curation } = skill;
        const reviewAfter = new Date(now.getTime() + DAY);
        if (!await this.setState(skill, curation, reviewAfter)) return;
        const [current, previous] = await this.prisma.skillRevision.findMany({
          where: { workspaceId, skillId: id }, orderBy: { revision: 'desc' }, take: 2,
        });
        // A manual edit retires the generated base. Never infer consent from its name.
        if (!current?.agentKey || current.revision.getTime() !== updatedAt.getTime()) return;
        const mode = await this.reviews.curationMode(workspaceId, current.agentKey, 'ownerId' in skill ? skill.ownerId : null);
        let flag: SkillCuration = 'active';
        if (mode !== 'off') {
          const usage = await skillUsage(this.prisma, skill, now);
          flag = flagFor(now, updatedAt, usage.get(updatedAt.toISOString()) ?? EMPTY_USAGE,
            previous && usage.get(previous.revision.toISOString())) ??
            (await overlapWith(this.prisma, skill) ? 'overlap' : 'active');
          if (flag === 'stale' && mode === 'auto' && current.action === 'auto' && 'ownerId' in skill && skill.autoArchive) {
            await this.archive(skill, 'auto-archive', skill.ownerId);
            return;
          }
        }
        if (flag !== curation) await this.setState({ ...skill, reviewAfter }, flag, reviewAfter);
      });
    }
  }

  private async setState(skill: Live, curation: string, reviewAfter: Date | null, autoArchive?: boolean) {
    const { id, workspaceId, updatedAt } = skill;
    const where = { id, workspaceId, updatedAt, curation: skill.curation, reviewAfter: skill.reviewAfter };
    // Prisma's @updatedAt names the instruction version. A review is not an edit.
    const data = { updatedAt, curation, reviewAfter };
    const result = 'ownerId' in skill
      ? await this.prisma.personalSkill.updateMany({ where: { ...where, ownerId: skill.ownerId, autoArchive: skill.autoArchive },
        data: { ...data, autoArchive } })
      : await this.prisma.aiSkill.updateMany({ where: { ...where, source: 'generated', projectId: skill.projectId }, data });
    return result.count;
  }

  async curate(principal: Principal, id: string, baseRevision: string, action: SkillCurationAction) {
    await this.transaction(async () => {
      const { skill, canRollback, canCurate } = await this.live(principal, id);
      if (!canRollback) throw new ForbiddenException();
      const personal = 'ownerId' in skill;
      if (!canCurate) conflict();
      if (skill.updatedAt.toISOString() !== baseRevision || (skill.curation === 'archived') !== (action === 'restore')) conflict();
      if ((skill.curation === 'pinned') !== (action === 'unpin')) conflict();
      if (action === 'archive' || action === 'restore') return this.archive(skill, action, principal.userId);
      let autoArchive: boolean | undefined;
      if (action === 'opt-in' || action === 'opt-out') {
        if (!personal) conflict();
        const current = await this.prisma.skillRevision.findFirst({
          where: { skillId: id, workspaceId: skill.workspaceId, revision: skill.updatedAt, action: 'auto' },
        });
        if (!current?.agentKey) conflict();
        autoArchive = action === 'opt-in';
        if (autoArchive && await this.reviews.curationMode(skill.workspaceId, current.agentKey, skill.ownerId) !== 'auto') conflict();
      }
      let state = 'active';
      if (autoArchive !== undefined) state = skill.curation;
      if (action === 'pin') {
        state = 'pinned';
        autoArchive = false;
      }
      const next = action === 'keep' ? new Date(Date.now() + 90 * DAY) : null;
      if (!await this.setState(skill, state, next, autoArchive)) conflict();
      await this.record(skill.workspaceId, principal.userId, action, personal ? null : id);
    });
    return this.history(principal, id);
  }

  private async archive(skill: Live, action: 'archive' | 'auto-archive' | 'restore', actorId: string) {
    const { id, workspaceId, updatedAt, instructions } = skill;
    const { updatedAt: revision } = await this.replace(skill, instructions, action === 'restore' ? 'active' : 'archived');
    const base = await this.prisma.skillRevision.findUniqueOrThrow({ where: { skillId_revision: { skillId: id, revision: updatedAt } } });
    await this.prisma.skillRevision.create({ data: {
      workspaceId, skillId: id, revision, instructions, actorId, action, agentKey: base.agentKey, restoredFrom: base.id,
    } });
    await this.record(workspaceId, actorId, action, 'ownerId' in skill ? null : id);
  }

  async rollback(principal: Principal, id: string, revisionId: string, baseRevision: string) {
    await this.transaction(async () => {
      const { skill, canRollback } = await this.live(principal, id);
      if (!canRollback) throw new ForbiddenException();
      if (skill.curation === 'archived' || skill.updatedAt.toISOString() !== baseRevision) conflict();
      const { workspaceId } = skill;
      const version = await this.prisma.skillRevision.findFirst({ where: { id: revisionId, workspaceId, skillId: id } });
      if (!version) missing(revisionId);
      const live = await this.replace(skill, version.instructions);
      await this.prisma.skillRevision.create({ data: {
        workspaceId, skillId: id, revision: live.updatedAt, instructions: live.instructions,
        actorId: principal.userId, action: 'rollback', restoredFrom: revisionId, agentKey: version.agentKey,
      } });
      await this.record(workspaceId, principal.userId, 'rollback', 'ownerId' in skill ? null : id);
    });
    return this.history(principal, id);
  }

  /** Save a previously unversioned manual base and compare-and-swap the live
   * text in the same transaction. Even rapid consecutive writes get distinct revisions. */
  private async replace(skill: Live, instructions: string, transition?: 'active' | 'archived') {
    const { id, workspaceId, updatedAt } = skill;
    if (!transition && (instructions.length > AI_SKILL_INSTRUCTIONS_MAX || instructions === skill.instructions)) conflict();
    const where = { id, workspaceId, updatedAt, instructions: skill.instructions, curation: skill.curation };
    const data = {
      instructions, curation: transition ?? (skill.curation === 'pinned' ? 'pinned' : 'active'),
      reviewAfter: null, updatedAt: new Date(Math.max(Date.now(), updatedAt.getTime() + 1)),
    };
    const changed = 'ownerId' in skill
      ? await this.prisma.personalSkill.updateMany({ where: { ...where, ownerId: skill.ownerId, autoArchive: skill.autoArchive }, data: { ...data, autoArchive: false } })
      : await this.prisma.aiSkill.updateMany({ where: { ...where, kind: 'skill', source: skill.source, projectId: skill.projectId }, data });
    if (!changed.count) conflict();
    await this.prisma.skillRevision.createMany({ skipDuplicates: true, data: [{
      workspaceId, skillId: id, revision: updatedAt, action: 'base', instructions: skill.instructions,
    }] });
    return { ...skill, ...data };
  }

  private async transaction<T>(fn: () => Promise<T>) {
    try {
      return await this.prisma.withTransaction(fn);
    } catch (error) {
      if ((error as { code?: string }).code === 'P2002') conflict();
      throw error;
    }
  }

  private async record(workspaceId: string, actor: string, decision: string, target: string | null) {
    await this.audit.record({ workspaceId, actor, action: 'ai.skill.updated', target, params: { decision }, ok: true });
  }
}
