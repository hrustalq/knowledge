import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type OnboardingRequest } from '@prisma/client';
import { UUID_RE } from '@knowledge/contracts/ids';
import {
  DEFAULT_MEMBERSHIP_ROLES,
  type OnboardingRequestKind,
  type OnboardingRequestStatus,
} from '@knowledge/contracts/identity';
import { blankToNull } from '@knowledge/utils/blank-to-null';
import { z } from 'zod';
import { PrismaService } from '../prisma/prisma.service.js';
import { newAccessContext, runInAccessContext } from './access-context.js';
import { AuthPolicyService } from './auth-policy.service.js';
import { requestInbox, type InboxScope } from './request-inbox.js';
import type { Principal } from './principal.js';

const workspaceGrant = {
  workspaceId: z.string().regex(UUID_RE),
  requestedRole: z.enum(DEFAULT_MEMBERSHIP_ROLES),
};
const targetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('registration') }),
  z.strictObject({ kind: z.literal('workspace-creation'), workspaceName: z.string().trim().min(1).max(120) }),
  z.strictObject({ kind: z.literal('membership'), ...workspaceGrant }),
  z.strictObject({ kind: z.literal('elevation'), ...workspaceGrant }),
]);
type Target = z.infer<typeof targetSchema>;
type Grant = (tx: Prisma.TransactionClient, request: Readonly<OnboardingRequest>) => Promise<void>;
type Transition =
  | { status: 'approved'; actor: Principal; reason?: string; kind: OnboardingRequestKind; grant: Grant }
  | { status: 'rejected' | 'withdrawn'; actor: Principal; reason?: string }
  | { status: 'expired' };

type Deadline = Pick<OnboardingRequest, 'id' | 'status' | 'expiresAt'>;

async function recordTransition(db: Prisma.TransactionClient, id: string, action: Transition) {
  // The guarded UPDATE arbitrates every race, including withdrawal and
  // expiry. An overdue decision becomes a system expiry, never a grant.
  const [claimed] = await db.$queryRaw<{ status: Exclude<OnboardingRequestStatus, 'pending'> }[]>`
    UPDATE onboarding_requests
       SET status = CASE WHEN expires_at <= clock_timestamp() THEN 'expired' ELSE ${action.status} END
     WHERE id = ${id}::uuid AND status = 'pending'
       AND (${action.status} <> 'expired' OR expires_at <= clock_timestamp())
    RETURNING status
  `;
  if (!claimed) return null;
  const { status } = claimed;
  const human = status !== 'expired' && action.status !== 'expired' ? action : null;
  return db.onboardingRequestEvent.create({
    data: { requestId: id, status, actorId: human?.actor.userId, reason: blankToNull(human?.reason) },
  });
}

/** Also used by credential resolution, which has no reviewer or policy service.
 * A competing decision or a deadline still in the future changes nothing. */
export async function expireRequestIfDue(db: PrismaService, request: Deadline | null) {
  if (request?.status !== 'pending' || request.expiresAt > new Date()) return;
  await db.withTransaction(() => recordTransition(db, request.id, { status: 'expired' }));
}

function requireSession(actor: Principal): void {
  if (actor.mode !== 'session' || !actor.sessionId || actor.apiKey) throw new ForbiddenException();
}

/**
 * Admission only (#2020). Page and project requests have their own authorities.
 * The calling workflow supplies eligibility checks, the deadline and the grant.
 * A grant must write through the transaction and throw on failure. Defer any
 * external effects with PrismaService.onCommit.
 */
@Injectable()
export class OnboardingRequestsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly policy: AuthPolicyService,
  ) {}

  async submit(owner: Principal, target: Target, expiresAt: Date, justification?: string) {
    requireSession(owner);
    const parsed = targetSchema.safeParse(target);
    if (!parsed.success || !(expiresAt.getTime() > Date.now())) throw new BadRequestException();
    const ownerId = owner.userId;
    try {
      return await this.prisma.withTransaction(async () => {
        await this.lockUser(owner);
        if ('workspaceId' in parsed.data) {
          const [workspace] = await this.prisma.$queryRaw<{ id: string }[]>`
            SELECT id FROM workspaces WHERE id = ${parsed.data.workspaceId}::uuid AND deleted_at IS NULL FOR SHARE
          `;
          if (!workspace) throw new NotFoundException();
        }
        await this.lockSession(owner);
        return this.prisma.onboardingRequest.create({
          data: {
            ...parsed.data, expiresAt, ownerId,
            events: { create: { status: 'pending', actorId: ownerId, reason: blankToNull(justification) } },
          },
        });
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new ConflictException();
      throw error;
    }
  }

  inbox(actor: Principal, scope: InboxScope) {
    requireSession(actor);
    return this.prisma.withTransaction(async () => {
      if (scope.type === 'workspace') await this.lockWorkspaceAdmin(actor, scope.workspaceId);
      else {
        const user = await this.lockUser(actor);
        if (scope.type === 'platform' && !user.isAdmin) throw new ForbiddenException();
      }
      await this.lockSession(actor);
      return requestInbox(this.prisma, scope, actor.userId);
    });
  }

  async history(actor: Principal, id: string) {
    requireSession(actor);
    return this.prisma.withTransaction(async () => {
      // Hold the status stable across the authority and history reads.
      const request = await this.lockRequest(id, 'read');
      if (actor.userId.toLowerCase() === request.ownerId) await this.lockUser(actor);
      else await this.requireReviewer(actor, request);
      await this.lockSession(actor);
      const events = await this.prisma.onboardingRequestEvent.findMany({
        where: { requestId: id }, orderBy: { occurredAt: 'asc' },
      });
      return { ...request, events };
    });
  }

  approve(actor: Principal, id: string, kind: OnboardingRequestKind, grant: Grant, reason?: string) {
    return this.finish(id, { status: 'approved', actor, kind, grant, reason });
  }

  reject(actor: Principal, id: string, reason?: string) {
    return this.finish(id, { status: 'rejected', actor, reason });
  }

  withdraw(actor: Principal, id: string, reason?: string) {
    return this.finish(id, { status: 'withdrawn', actor, reason });
  }

  /** Recovery cannot depend on the original claimant coming back to check status. */
  expireIfDue(request: Deadline | null) {
    return expireRequestIfDue(this.prisma, request);
  }

  /** Trusted system action. The database decides when a request is due. */
  expire(id: string) {
    return this.finish(id, { status: 'expired' });
  }

  /** Lock before reading account eligibility inside a decision transaction. */
  async lockRequest(id: string, mode: 'read' | 'write') {
    const lock = mode === 'write' ? Prisma.sql`FOR UPDATE` : Prisma.sql`FOR SHARE`;
    const [row] = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM onboarding_requests WHERE id = ${id}::uuid ${lock}
    `;
    if (!row) throw new NotFoundException();
    return this.prisma.onboardingRequest.findUniqueOrThrow({ where: { id } });
  }

  private async finish(id: string, action: Transition) {
    if (action.status !== 'expired') requireSession(action.actor);
    return this.prisma.withTransaction(async () => {
      // Check authority and the deadline after waiting for any previous
      // writer, even one that eventually rolls back its attempted grant.
      const request = await this.lockRequest(id, 'write');
      if (action.status === 'withdrawn') {
        if (action.actor.userId.toLowerCase() !== request.ownerId) throw new ForbiddenException();
        await this.lockUser(action.actor);
      } else if (action.status !== 'expired') {
        await this.requireReviewer(action.actor, request);
        // Never dispatch a grant for a different kind supplied by a caller.
        if (action.status === 'approved' && request.kind !== action.kind) throw new ConflictException();
      }

      if (action.status !== 'expired') await this.lockSession(action.actor);

      const event = await recordTransition(this.prisma, id, action);
      if (!event) throw new ConflictException();
      if (event.status === 'approved' && action.status === 'approved') await action.grant(this.prisma, request);
      return event;
    });
  }

  private async lockUser(actor: Principal) {
    const [user] = await this.prisma.$queryRaw<{ isAdmin: boolean }[]>`
      SELECT is_admin AS "isAdmin" FROM users
       WHERE id = ${actor.userId}::uuid AND disabled_at IS NULL FOR SHARE
    `;
    if (!user) throw new ForbiddenException();
    return user;
  }

  // A session resolved by the guard can be revoked while a decision waits.
  // Lock it after the request and authority rows, then check the database clock.
  async lockSession(actor: Principal) {
    requireSession(actor);
    const [session] = await this.prisma.$queryRaw<{ id: string }[]>`
      WITH locked AS MATERIALIZED (
        SELECT id, revoked_at, expires_at FROM sessions
         WHERE id = ${actor.sessionId}::uuid AND user_id = ${actor.userId}::uuid FOR SHARE
      )
      SELECT id FROM locked WHERE revoked_at IS NULL AND expires_at > clock_timestamp()
    `;
    if (!session) throw new ForbiddenException();
  }

  private async requireReviewer(actor: Principal, request: OnboardingRequest): Promise<void> {
    if (actor.userId.toLowerCase() === request.ownerId) throw new ForbiddenException();
    // Hold current authority through commit. Neither a cached membership nor
    // implicit platform access to a workspace authorizes a local decision.
    const { workspaceId } = request;
    if (!workspaceId) {
      const user = await this.lockUser(actor);
      if (!user.isAdmin) throw new ForbiddenException();
      return;
    }
    await this.lockWorkspaceAdmin(actor, workspaceId);
  }

  /** Also protects discovery settings. Call inside the writing transaction. */
  async lockWorkspaceAdmin(actor: Principal, workspaceId: string, mode: 'read' | 'write' = 'read') {
    requireSession(actor);
    const user = await this.lockUser(actor);
    // Lock the account first as in submit(). Writers take an exclusive
    // workspace lock immediately so parallel edits never upgrade shared locks.
    const lock = mode === 'write' ? Prisma.sql`FOR UPDATE OF w FOR SHARE OF m` : Prisma.sql`FOR SHARE`;
    const [member] = await this.prisma.$queryRaw<{ discovery: string }[]>`
      SELECT w.discovery FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
       WHERE m.user_id = ${actor.userId}::uuid AND m.workspace_id = ${workspaceId}::uuid
         AND m.role = 'admin' AND w.deleted_at IS NULL ${lock}
    `;
    if (!member) throw new ForbiddenException();
    await runInAccessContext({ ...newAccessContext(), fresh: true }, () =>
      this.policy.enforce({ ...actor, isAdmin: user.isAdmin }, workspaceId),
    );
    return member;
  }
}
