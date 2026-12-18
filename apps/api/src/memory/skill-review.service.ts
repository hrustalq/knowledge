import { createHash } from 'node:crypto';
import { apiKeyScopeOf, authMethodOf, resolveAgentMemoryPolicy } from '@knowledge/contracts';
import { HttpException, Injectable } from '@nestjs/common';
import type { MemoryBank, MemoryOperation } from '@prisma/client';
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
import type { ReviewInput } from './session-evidence.js';

type Review = Omit<ReviewInput, 'principal'> & {
  sourceId: string;
  unitIds: string[];
  keyId: string | null;
  sessionId: string | null;
};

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
  ) {}

  async schedule(input: ReviewInput, bankId: string, workspaceId: string, documentId: string, unitIds: string[]) {
    const { principal, ...source } = input;
    const createdBy = principal.userId;
    const id = reviewId(bankId, documentId);
    const external = input.kind === 'session';
    const payload: Review = {
      ...source, sourceId: external ? id : documentId.slice(input.kind.length + 1), unitIds,
      keyId: principal.apiKey?.id ?? null, sessionId: principal.sessionId ?? null,
    };
    const bank = await this.prisma.memoryBank.findUnique({ where: { id: bankId } });
    if (!bank || bank.workspaceId !== workspaceId) return;
    const mode = await this.authorize(bank, createdBy, payload);
    if (!mode) return;
    payload.mode = mode;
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

  /** #1832 consumes the checked references here. No model or active skill write in this phase. */
  async process(row: MemoryOperation & { bank: MemoryBank }) {
    const review = row.payload as unknown as Review;
    const { keyId: _key, sessionId: _session, ...evidence } = review;
    try {
      if (row.workspaceId !== row.bank.workspaceId) return null;
      const mode = await this.authorize(row.bank, row.createdBy, review);
      if (!mode || !(await this.live(row.bank, row.createdBy, review))) return null;
      const audience = row.bank.projectId ? { projectId: row.bank.projectId } : { ownerId: row.createdBy };
      // A completed chat is not proof the user's task succeeded. Even a completed
      // run can include failed attempts, so report those independently.
      const outcome = review.kind === 'agent-run' ? 'succeeded' : 'unknown';
      return { ...evidence, mode, audience, outcome };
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

  /** Re-read policy, grant, source and audience on both sides of the queue. */
  private async authorize(bank: MemoryBank, userId: string, review: Review) {
    const { workspaceId } = bank;
    const { agentKey, kind, projectId, sourceId } = review;
    const shared = kind === 'agent-run';
    const agent = await this.prisma.aiAgent.findUnique({
      where: { workspaceId_key: { workspaceId, key: agentKey } }, select: { enabled: true, memoryPolicy: true },
    });
    const policy = resolveAgentMemoryPolicy(agent?.memoryPolicy);
    if (!agent?.enabled || policy.skillLearning === 'off' || review.mode === 'off') return null;
    const retention = shared ? policy.project : policy.personal;
    if (retention === 'off' || (retention === 'durable' && !review.durableOnly)) return null;
    // Read through the workspace switch cache so a different process's revocation wins.
    if ((await this.features.offEverywhere([workspaceId])).includes('memory')) return null;
    const principal = { ...await this.auth.principalFor(userId, 'en') };
    const now = new Date();
    if (review.keyId) {
      const key = await this.prisma.apiKey.findFirst({
        where: { id: review.keyId, userId, revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
        select: { id: true, scope: true, workspaceId: true, projectIds: true, toolsets: true, purpose: true, oauthClientId: true },
      });
      if (!key || key.purpose || key.toolsets || key.oauthClientId || (kind === 'session' && key.workspaceId !== workspaceId)) return null;
      principal.apiKey = { id: key.id, scope: apiKeyScopeOf(key.scope), workspaceId: key.workspaceId, projectIds: projectPinOf(key.projectIds) };
    } else if (review.sessionId) {
      const session = await this.prisma.session.findFirst({
        where: { id: review.sessionId, userId, revokedAt: null, expiresAt: { gt: now } },
        select: { id: true, authMethod: true, providerId: true, createdAt: true },
      });
      if (!session) return null;
      Object.assign(principal, { mode: 'session', sessionId: session.id, authMethod: authMethodOf(session.authMethod),
        providerId: session.providerId ?? undefined, sessionCreatedAt: session.createdAt.toISOString() });
    } else if (!shared && principal.mode !== 'dev') return null;
    await this.auth.requireRole(principal, workspaceId, 'editor', false, { capture: kind === 'session' });
    const scope = await this.permissions.toolScope({ principal, workspaceId, audience: shared ? WORKSPACE_AUDIENCE : undefined });
    if (!(await this.access.visible(scope, [bank])).length) return null;
    if (review.signals.skills.some(skill => skill.projectId && skill.projectId !== projectId)) return null;
    if (shared) {
      if (!projectId || bank.bankId !== projectMemoryBankId(projectId) || !(await this.access.withinProjectAudience(scope, projectId))) return null;
      const run = await this.prisma.agentRun.findFirst({
        where: { id: sourceId, workspaceId, projectId, createdBy: userId, agentKey, status: 'succeeded' },
        select: { subjectKey: true },
      });
      if (!run || isPrivateRun(run)) return null;
      return 'propose' as const;
    }
    if (bank.bankId !== personalMemoryBankId(agentKey, userId)) return null;
    if (projectId && !(await this.access.sessionProject({ principal, scope, workspaceId }, { projectId }))) return null;
    if (kind === 'assistant-turn') {
      const reply = await this.prisma.assistantMessage.findFirst({
        where: { id: sourceId, role: 'assistant', thread: { workspaceId, createdBy: userId, shares: { none: {} } } },
        select: { id: true },
      });
      if (!reply) return null;
    }
    return review.mode === 'auto' && policy.skillLearning === 'auto' ? 'auto' : 'propose';
  }
}
