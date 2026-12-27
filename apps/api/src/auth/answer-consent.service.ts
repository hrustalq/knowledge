import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import type { AnswerConsent, Prisma } from '@prisma/client';
import type { PersonalizationAnswersResponse, ReusableAnswersResponse } from '@knowledge/contracts';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { newAccessContext, runInAccessContext } from './access-context.js';
import { AccessService } from './access.service.js';
import { eraseListedAnswer, listedAnswers } from './personalization-answers.js';
import { answerConsent, answerReuse, answers, eraseAnswer, personalProfile, workspaceOverrides } from './personalization.dto.js';
import { eraseDraftAnswers } from './questionnaire-erasure.js';
import type { Principal } from './principal.js';

type Scope = { userId: string; workspaceId?: string };

function source({ workspaceId }: Scope) {
  if (workspaceId) return { scope: 'person-in-workspace', workspaceId } as const;
  return { scope: 'person' } as const;
}

async function readAnswers(tx: Prisma.TransactionClient, { userId, workspaceId }: Scope) {
  if (workspaceId) {
    const row = await tx.workspacePersonalization.findUnique({ where: { userId_workspaceId: { userId, workspaceId } } });
    return { revision: row?.revision ?? null, profile: workspaceOverrides.parse(row?.overrides ?? {}) };
  }
  const row = await tx.personalProfile.findUnique({ where: { userId } });
  return { revision: row?.revision ?? null, profile: personalProfile.parse(row?.answers ?? {}) };
}

function stale(): never {
  throw new ConflictException(t('error.answerConsentStale'));
}

export async function updateAnswers(
  tx: Prisma.TransactionClient, { userId, workspaceId }: Scope, revision: string,
  profile: Awaited<ReturnType<typeof readAnswers>>['profile'], changedKeys: string[],
  decision?: Pick<AnswerConsent, 'audience' | 'workspaceId' | 'providerAllowed'>,
) {
  // A replacement (including one by a #2029 API) rotates the revision
  // and removes the old decisions. Carry only untouched ones across this
  // checked edit. A stale edit loses the revision check and returns 409.
  const retained = await tx.answerConsent.findMany({ where: { userId, revision, answerKey: { notIn: changedKeys } } });
  // Do not restore a destination being swept by workspace teardown.
  // Lock live destinations until commit so a tombstone cannot slip
  // between this check and the insert of the retained decisions.
  const ids = retained.map(row => row.workspaceId).filter(id => id !== null);
  if (decision?.workspaceId) ids.push(decision.workspaceId);
  const live = ids.length ? await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM workspaces WHERE id = ANY(${ids}::uuid[]) AND deleted_at IS NULL FOR SHARE
  ` : [];
  const active = new Set(live.map(row => row.id));
  if (decision?.workspaceId && !active.has(decision.workspaceId)) stale();

  const [saved] = workspaceId
    ? await tx.workspacePersonalization.updateManyAndReturn({
      where: { userId, workspaceId, revision }, data: { overrides: profile }, select: { revision: true },
    })
    : await tx.personalProfile.updateManyAndReturn({
      where: { userId, revision }, data: { answers: profile }, select: { revision: true },
    });
  if (!saved) stale();
  const data = retained
    .filter(row => !row.workspaceId || active.has(row.workspaceId))
    .map(row => ({ ...row, revision: saved.revision }));
  if (decision) data.push({ ...decision, userId, revision: saved.revision, answerKey: changedKeys[0]! });
  if (data.length) await tx.answerConsent.createMany({ data });
  return saved.revision;
}

@Injectable()
export class AnswerConsentService {
  constructor(private readonly prisma: PrismaService, private readonly access: AccessService) {}

  private async scope(principal: Principal, workspaceId?: string, targetWorkspaceId?: string): Promise<Scope> {
    if (principal.mode === 'api-key') throw new ForbiddenException(t('error.auth.sessionRequired'));
    const local = workspaceId?.toLowerCase();
    const target = targetWorkspaceId?.toLowerCase();
    if (local && target && local !== target) throw new BadRequestException(t('error.validationFailed'));
    // A personal answer may name a workspace outside the route. Recheck at
    // execution even when reuse is called directly by another service.
    const workspace = local ?? target;
    if (workspace) {
      await runInAccessContext({ ...newAccessContext(), fresh: true }, () =>
        this.access.requireRole(principal, workspace, 'viewer'));
    }
    return { userId: principal.userId, workspaceId: local };
  }

  async inspect(principal: Principal, workspaceId?: string): Promise<PersonalizationAnswersResponse> {
    const scope = await this.scope(principal, workspaceId);
    return this.prisma.$transaction(tx => this.snapshot(tx, scope), { isolationLevel: 'RepeatableRead' });
  }

  private async snapshot(tx: Prisma.TransactionClient, scope: Scope): Promise<PersonalizationAnswersResponse> {
    const { profile, revision } = await readAnswers(tx, scope);
    const rows = revision ? await tx.answerConsent.findMany({ where: { userId: scope.userId, revision } }) : [];
    const decisions = new Map(rows.map(row => [row.answerKey, row]));
    return {
      ...source(scope), revision,
      answers: listedAnswers(profile).map(answer => {
        const row = decisions.get(answer.key);
        const audience = row?.audience === 'workspace' || row?.audience === 'platform' ? row.audience : 'personal';
        const inspected: PersonalizationAnswersResponse['answers'][number] = {
          ...answer, audience, decided: !!row, providerAllowed: row?.providerAllowed ?? false,
        };
        if (audience === 'workspace' && row?.workspaceId) inspected.targetWorkspaceId = row.workspaceId;
        return inspected;
      }),
    };
  }

  /** The caller holds the corresponding profile lock through reservation. Include
   * the revision so even withdrawal followed by a new grant voids a review. */
  async providerSelection(tx: Prisma.TransactionClient, principal: Principal, workspaceId?: string) {
    const { answers, revision } = await this.snapshot(tx, await this.scope(principal, workspaceId));
    return { revision, answers: answers.filter(a => a.providerAllowed).map(({ key, value }) => ({ key, value })) };
  }

  async decide(principal: Principal, body: unknown, workspaceId?: string) {
    const decision = answers(answerConsent, body);
    const scope = await this.scope(principal, workspaceId, decision.targetWorkspaceId);
    return this.edit(scope, decision.revision, decision.key, {
      audience: decision.audience,
      workspaceId: decision.targetWorkspaceId?.toLowerCase() ?? scope.workspaceId ?? null,
      providerAllowed: decision.providerAllowed,
    });
  }

  async erase(principal: Principal, body: unknown, workspaceId?: string) {
    const { revision, key } = answers(eraseAnswer, body);
    return this.edit(await this.scope(principal, workspaceId), revision, key);
  }

  private edit(
    scope: Scope, revision: string, key: string,
    decision?: Pick<AnswerConsent, 'audience' | 'workspaceId' | 'providerAllowed'>,
  ): Promise<PersonalizationAnswersResponse> {
    const { userId, workspaceId } = scope;
    return this.prisma.$transaction(async tx => {
      const current = await readAnswers(tx, scope);
      if (current.revision !== revision) stale();
      const { profile } = current;
      if (!listedAnswers(profile).some(answer => answer.key === key)) throw new BadRequestException(t('error.validationFailed'));
      if (!decision) eraseListedAnswer(profile, key);

      await updateAnswers(tx, scope, revision, profile, [key], decision);
      if (!decision) await eraseDraftAnswers(tx, userId, workspaceId ?? null, [key]);
      return this.snapshot(tx, scope);
    });
  }

  /** Read only the projection permitted now, never trust previously inspected values or flags. */
  async reuse(principal: Principal, body: unknown, workspaceId?: string): Promise<ReusableAnswersResponse> {
    const { destination, targetWorkspaceId } = answers(answerReuse, body);
    const scope = await this.scope(principal, workspaceId, targetWorkspaceId);
    const target = targetWorkspaceId?.toLowerCase();
    return this.prisma.$transaction(async tx => {
      const { profile, revision } = await readAnswers(tx, scope);
      const result: ReusableAnswersResponse = { ...source(scope), destination, answers: [] };
      if (target) result.targetWorkspaceId = target;
      if (!revision) return result;

      const where: Prisma.AnswerConsentWhereInput = {
        userId: scope.userId, revision, workspaceId: target ?? scope.workspaceId,
      };
      if (destination === 'provider') where.providerAllowed = true;
      else where.audience = destination;
      const allowed = await tx.answerConsent.findMany({ where, select: { answerKey: true } });
      const keys = new Set(allowed.map(row => row.answerKey));
      result.answers = listedAnswers(profile).filter(answer => keys.has(answer.key));
      return result;
    }, { isolationLevel: 'RepeatableRead' });
  }
}
