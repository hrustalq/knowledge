import { createHash } from 'node:crypto';
import { apiKeyScopeOf, authMethodOf, resolveAgentMemoryPolicy } from '@knowledge/contracts';
import { HttpException, Injectable } from '@nestjs/common';
import type { MemoryBank, MemoryOperation, SkillProposal } from '@prisma/client';
import { isPrivateRun } from '../ai/run-privacy.js';
import { projectPinOf } from '../auth/api-keys.service.js';
import { AccessService } from '../auth/access.service.js';
import { FeaturesService } from '../auth/features.service.js';
import { withSubjectLock } from '../common/subject-lock.js';
import { WORKSPACE_AUDIENCE } from '../permissions/access-scope.js';
import { PermissionService } from '../permissions/permission.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { MemoryAccessService } from './memory-access.service.js';
import { personalMemoryBankId, projectMemoryBankId } from './memory-reserved.js';
import { MemoryProducer } from './memory.producer.js';
import { SkillDraftService } from './skill-draft.service.js';
import type { ReviewInput } from './session-evidence.js';

type Review = Omit<ReviewInput, 'principal'> & {
  sourceId: string;
  unitIds: string[];
  keyId: string | null;
  sessionId: string | null;
};

type Result = NonNullable<Awaited<ReturnType<SkillReviewService['process']>>>;
export type Candidate = Result & { decision: Exclude<Result['decision'], { action: 'none' }> };

/** A UUIDv8 scoped to the owning bank. Never put a harness's arbitrary session id on the queue. */
function reviewId(bankId: string, documentId: string) {
  const hex = createHash('sha256').update(`skill-review:${bankId}:${documentId}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

@Injectable()
export class SkillReviewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AccessService,
    private readonly features: FeaturesService,
    private readonly permissions: PermissionService,
    private readonly access: MemoryAccessService,
    private readonly producer: MemoryProducer,
    private readonly drafts: SkillDraftService,
  ) {}

  async schedule(input: ReviewInput, bankId: string, workspaceId: string, documentId: string, unitIds: string[]) {
    const { principal, ...source } = input;
    const createdBy = principal.userId;
    const id = reviewId(bankId, documentId);
    const external = input.kind === 'session' || input.kind === 'project-session';
    const payload: Review = {
      ...source, sourceId: external ? id : documentId.slice(input.kind.length + 1), unitIds,
      keyId: principal.apiKey?.id ?? null, sessionId: principal.sessionId ?? null,
    };
    const bank = await this.prisma.memoryBank.findUnique({ where: { id: bankId } });
    if (!bank || bank.workspaceId !== workspaceId) return;
    const grant = await this.authorize(bank, createdBy, payload);
    if (!grant) return;
    payload.mode = grant.mode;
    // Keep references on the authorized reply. Review operations expire independently.
    if (payload.kind === 'assistant-turn' && (payload.signals.skills.length || payload.signals.correctionOf)) {
      await this.prisma.assistantMessage.updateMany({
        where: { id: payload.sourceId, role: 'assistant', thread: { workspaceId, createdBy, privatePackage: false, shares: { none: {} } } },
        data: { skillSignals: payload.signals },
      });
    }
    const created = await withSubjectLock(this.prisma, `memory-bank:${bankId}`, async () => {
      // Retain replaces a document under this lock. A slower Stop must not restore obsolete ids.
      if (!(await this.live(bank, createdBy, payload))) return false;
      const data = { id, workspaceId, bankId, createdBy, type: 'skill_review', payload, itemsCount: unitIds.length };
      const added = await this.prisma.memoryOperation.createMany({ data: [data], skipDuplicates: true });
      if (!added.count) {
        await this.prisma.memoryOperation.updateMany({
          where: { id, bankId, createdBy, type: data.type, status: 'queued' },
          data: { payload, itemsCount: data.itemsCount },
        });
      }
      return added.count === 1;
    });
    // The existing lost-job sweep gives Stop, compact and session-end two quiet minutes
    // to replace the digest. A failed immediate enqueue has the same recovery path.
    if (created && !external) await this.producer.enqueue(id);
  }

  /** A slow model call must not outlive the authority to use its evidence. */
  async process(row: MemoryOperation & { bank: MemoryBank }) {
    const review = row.payload as unknown as Review;
    const { workspaceId, bank, createdBy } = row;
    if (workspaceId !== bank.workspaceId || bank.id !== row.bankId || !review.unitIds.length || review.unitIds.length > 8) return null;
    const grant = await this.check(row, review);
    if (!grant) return null;
    const units = await this.prisma.memoryUnit.findMany({
      where: { workspaceId, bankId: bank.id, createdBy, id: { in: review.unitIds }, factType: { not: 'observation' } },
      select: { id: true, documentId: true, text: true, sourceText: true },
      orderBy: { position: 'asc' },
    });
    if (units.length !== review.unitIds.length || units.some(unit => reviewId(bank.id, unit.documentId) !== row.id)) return null;
    const { keyId: _key, sessionId: _session, ...source } = review;
    const audience = bank.projectId ? { projectId: bank.projectId } : { ownerId: createdBy };
    const outcome = review.kind === 'agent-run' ? 'succeeded' : 'unknown';
    const evidence = { ...source, audience, outcome } as const;
    // In durable mode only the extracted facts qualified. Otherwise the masked original
    // retains the procedure even when the memorist split one item into many facts.
    const material = review.durableOnly
      ? units.map(unit => ({ id: unit.id, text: unit.text.slice(0, 1000) }))
      : [{ id: units[0]!.id, text: units[0]!.sourceText.slice(0, 8000) }];
    const decision = await this.drafts.draft(workspaceId, grant.principal, evidence, material);
    // A project-safe excerpt cannot authorize a workspace-wide correction.
    if (review.kind === 'project-session' && decision.action === 'patch' && decision.targetProjectId !== review.projectId) return null;
    if (decision.action === 'none') return { ...evidence, mode: grant.mode, decision };
    const current = await this.check(row, review);
    if (!current || !(await this.live(bank, createdBy, review))) return null;
    return { ...evidence, mode: current.mode, decision };
  }

  /** Called in the same worker transaction that settled the winning operation. */
  async stage(row: MemoryOperation & { bank: MemoryBank }, result: Result) {
    const { decision, mode } = result;
    if (decision.action === 'none') return;
    const { keyId, sessionId } = row.payload as unknown as Review;
    const ownerId = row.bank.ownerId;
    const personal = decision.action === 'create' || decision.personal;
    const projectId = decision.action === 'patch' ? decision.targetProjectId : row.bank.projectId;
    const instructions = decision.action === 'patch' ? decision.after : [
      decision.applicability, ...decision.steps.map((step, i) => (i + 1) + '. ' + step),
      ...decision.pitfalls.map(text => '⚠ ' + text), '✓ ' + decision.verification,
    ].join('\n');
    await this.prisma.skillProposal.create({ data: {
      operationId: row.id, workspaceId: row.workspaceId, ownerId, projectId: ownerId ? null : projectId,
      name: decision.name, instructions, keyId, sessionId,
      auto: mode === 'auto' && ownerId === row.createdBy && personal,
    } });
  }

  /** Reconstruct the original credential only on the server. Never authorize a
   * personal draft against the reviewer's (possibly wider) scope. */
  async recheck(proposal: SkillProposal, row: MemoryOperation & { bank: MemoryBank }, result: Candidate) {
    const { bank, createdBy, workspaceId } = row;
    if (row.id !== proposal.operationId || workspaceId !== proposal.workspaceId || bank.workspaceId !== workspaceId ||
        row.type !== 'skill_review' || row.status !== 'completed' || bank.ownerId !== proposal.ownerId) return null;
    if (result.kind === 'agent-run' || result.kind === 'project-session') {
      const audience = result.decision.action === 'patch' ? result.decision.targetProjectId : bank.projectId;
      if (proposal.projectId !== audience) return null;
      if (proposal.ownerId || bank.projectId !== result.projectId || !bank.projectId) return null;
    } else if (proposal.ownerId !== createdBy || bank.projectId || proposal.projectId) return null;
    const review = { ...result, keyId: proposal.keyId, sessionId: proposal.sessionId };
    const grant = await this.check(row, review);
    if (!grant || !(await this.live(bank, createdBy, review))) return null;
    return grant.mode;
  }

  private async check(row: MemoryOperation & { bank: MemoryBank }, review: Review) {
    try {
      return await this.authorize(row.bank, row.createdBy, review);
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() < 500) return null;
      throw error;
    }
  }

  private async live(bank: MemoryBank, createdBy: string, review: Review) {
    return review.unitIds.length > 0 && await this.prisma.memoryUnit.count({
      where: { workspaceId: bank.workspaceId, bankId: bank.id, createdBy, id: { in: review.unitIds } },
    }) === review.unitIds.length;
  }

  private async learningPolicy(workspaceId: string, key: string, shared: boolean) {
    const agent = await this.prisma.aiAgent.findUnique({
      where: { workspaceId_key: { workspaceId, key } }, select: { enabled: true, memoryPolicy: true },
    });
    const policy = resolveAgentMemoryPolicy(agent?.memoryPolicy);
    const retention = shared ? policy.project : policy.personal;
    if (!agent?.enabled || policy.skillLearning === 'off' || retention === 'off' ||
        (await this.features.offEverywhere([workspaceId])).includes('memory')) return null;
    return { skillLearning: policy.skillLearning, retention };
  }

  async curationMode(workspaceId: string, key: string, ownerId: string | null) {
    const policy = await this.learningPolicy(workspaceId, key, !ownerId);
    if (!policy) return 'off';
    if (!ownerId) return 'propose';
    try {
      const principal = await this.auth.principalFor(ownerId, 'en');
      await this.auth.requireRole(principal, workspaceId, 'editor');
      return policy.skillLearning;
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() < 500) return 'off';
      throw error;
    }
  }

  /** Re-read policy, grant, source and audience on both sides of the queue. */
  private async authorize(bank: MemoryBank, userId: string, review: Review) {
    const { workspaceId } = bank;
    const { agentKey, kind, projectId, sourceId } = review;
    const shared = kind === 'agent-run' || kind === 'project-session';
    const external = kind === 'session' || kind === 'project-session';
    const policy = await this.learningPolicy(workspaceId, agentKey, shared);
    if (!policy || review.mode === 'off' || (policy.retention === 'durable' && !review.durableOnly)) return null;
    const principal = { ...await this.auth.principalFor(userId, 'en') };
    const now = new Date();
    if (review.keyId) {
      const key = await this.prisma.apiKey.findFirst({
        where: { id: review.keyId, userId, revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
        select: { id: true, scope: true, workspaceId: true, projectIds: true, toolsets: true, purpose: true, oauthClientId: true },
      });
      if (!key || key.purpose || key.toolsets || key.oauthClientId || (external && key.workspaceId !== workspaceId)) return null;
      principal.apiKey = { id: key.id, scope: apiKeyScopeOf(key.scope), workspaceId: key.workspaceId, projectIds: projectPinOf(key.projectIds) };
    } else if (review.sessionId) {
      const session = await this.prisma.session.findFirst({
        where: { id: review.sessionId, userId, revokedAt: null, expiresAt: { gt: now } },
        select: { id: true, authMethod: true, providerId: true, createdAt: true },
      });
      if (!session) return null;
      Object.assign(principal, { mode: 'session', sessionId: session.id, authMethod: authMethodOf(session.authMethod),
        providerId: session.providerId ?? undefined, sessionCreatedAt: session.createdAt.toISOString() });
    } else if (kind !== 'agent-run' && principal.mode !== 'dev') return null;
    await this.auth.requireRole(principal, workspaceId, 'editor', false, { capture: external });
    const scope = await this.permissions.toolScope({ principal, workspaceId, audience: kind === 'agent-run' ? WORKSPACE_AUDIENCE : undefined });
    if (!(await this.access.visible(scope, [bank])).length) return null;
    if (review.signals.skills.some(skill => skill.projectId && skill.projectId !== projectId)) return null;
    if (shared) {
      if (!projectId || bank.bankId !== projectMemoryBankId(projectId) || !(await this.access.withinProjectAudience(scope, projectId))) return null;
      if (kind === 'project-session') {
        if (review.mode !== 'propose' || !await this.access.sessionProject({ principal, scope, workspaceId }, { projectId })) return null;
        return { principal, mode: 'propose' as const };
      }
      const run = await this.prisma.agentRun.findFirst({
        where: { id: sourceId, workspaceId, projectId, createdBy: userId, agentKey, status: 'succeeded' },
        select: { subjectKey: true },
      });
      if (!run || isPrivateRun(run)) return null;
      return { principal, mode: 'propose' as const };
    }
    if (bank.bankId !== personalMemoryBankId(agentKey, userId)) return null;
    if (projectId && !(await this.access.sessionProject({ principal, scope, workspaceId }, { projectId }))) return null;
    if (kind === 'assistant-turn') {
      const reply = await this.prisma.assistantMessage.findFirst({
        where: { id: sourceId, role: 'assistant', thread: { workspaceId, createdBy: userId, privatePackage: false, shares: { none: {} } } },
        select: { id: true },
      });
      if (!reply) return null;
    }
    const mode = review.mode === 'auto' && policy.skillLearning === 'auto' ? 'auto' : 'propose';
    return { principal, mode } as const;
  }
}
