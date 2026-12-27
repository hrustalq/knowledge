import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { OnboardingRequest, Prisma } from '@prisma/client';
import type { PlatformRequestResponse } from '@knowledge/contracts/identity';
import { AclEventsService } from '../permissions/acl-events.service.js';
import { lockSubject } from '../common/subject-lock.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AuditService } from './audit.service.js';
import { AuthPolicyService } from './auth-policy.service.js';
import { eligibleForDefault, enrollDirectSignup } from './default-membership.js';
import { OnboardingRequestsService } from './onboarding-requests.service.js';
import { passwordAllowedFor } from './password-policy.js';
import { PlatformAccessPolicyService } from './platform-access-policy.service.js';
import { registrationDecision, workspaceCreationDecision, type PlatformAccessPolicy } from './platform-access-policy.js';
import type { Principal } from './principal.js';
import { applicationDeadline, attachRegistrationMemberships, latestRegistration, unapprovedRegistration } from './registration.js';
import { createWorkspace } from './workspace-creation.js';

interface Applicant {
  email: string;
  isAdmin: boolean;
  emailVerified: boolean;
}

@Injectable()
export class PlatformRequestsService {
  constructor(
    private readonly db: PrismaService,
    private readonly requests: OnboardingRequestsService,
    private readonly platform: PlatformAccessPolicyService,
    private readonly policy: AuthPolicyService,
    private readonly config: ConfigService,
    private readonly audit: AuditService,
    private readonly aclEvents: AclEventsService,
  ) {}

  async submit(actor: Principal, name: string, justification?: string, expectedCount?: number) {
    return this.db.withTransaction(async () => {
      const policy = await this.platform.readForWrite();
      const owner = await this.account(actor.userId);
      await this.checkCreation(this.db, policy, actor.userId, owner);
      const target = { kind: 'workspace-creation', workspaceName: name.trim() } as const;
      // The pending-only index stops concurrent applications, but a delayed
      // retry could arrive after approval. Check the append-only history under
      // the same lock for every writer, including clients without a baseline.
      await lockSubject(this.db, `workspace-request:${actor.userId}:${target.workspaceName}`);
      if (expectedCount !== undefined) {
        const count = await this.db.onboardingRequest.count({ where: { ownerId: actor.userId, ...target } });
        if (count !== expectedCount) throw new ConflictException();
      }
      // An overdue application must not occupy the pending slot forever.
      const previous = await this.db.onboardingRequest.findFirst({ where: { ownerId: actor.userId, ...target, status: 'pending' } });
      if (previous) await this.requests.expire(previous.id);
      const request = await this.requests.submit(actor, target, applicationDeadline(), justification);
      return this.view(actor, request.id);
    });
  }

  // Scope every operation, including rejection and withdrawal, before
  // dispatching to the shared lifecycle. No local request can be addressed.
  private async find(id: string, ownerId?: string) {
    const request = await this.db.onboardingRequest.findFirst({ where: { id, ownerId, workspaceId: null } });
    return this.platformRequest(request);
  }

  private platformRequest(request: OnboardingRequest | null) {
    if (!request || request.workspaceId || (request.kind !== 'registration' && request.kind !== 'workspace-creation')) {
      throw new NotFoundException();
    }
    return { ...request, kind: request.kind } as const;
  }

  async list(actor: Principal) {
    const { policy } = await this.platform.read();
    const inbox = await this.requests.inbox(actor, { type: 'platform', policy });
    for (const item of inbox.items) {
      if (item.canApprove && item.kind === 'registration') item.canApprove = await this.eligiblePassword(item.applicant!);
    }
    return inbox;
  }

  private async eligiblePassword(email: string) {
    return passwordAllowedFor(email, this.config) &&
      (this.policy.isBreakGlass(email) || !(await this.policy.enforcedDomainFor(email)));
  }

  async registration(actor: Principal) {
    const current = await latestRegistration(this.db, actor.userId);
    if (!current) throw new NotFoundException();
    return this.status(actor, current.id);
  }

  async status(actor: Principal, id: string, review = false) {
    const request = await this.find(id, review ? undefined : actor.userId);
    await this.requests.expireIfDue(request);
    return this.view(actor, id);
  }

  async withdraw(actor: Principal, id: string) {
    await this.find(id, actor.userId);
    await this.requests.withdraw(actor, id);
    return this.view(actor, id);
  }

  async decide(actor: Principal, id: string, decision: 'approved' | 'rejected', reason: string) {
    if (!reason.trim()) throw new BadRequestException();
    return this.db.withTransaction(async () => {
      const policy = await this.platform.readForWrite();
      // Expiry during SSO and withdrawal both lock the request before
      // the account. Hold that same lock through the eligibility check.
      const request = this.platformRequest(await this.requests.lockRequest(id, 'write'));
      const reviewer = await this.account(actor.userId);
      if (!reviewer.isAdmin || (policy.requireVerifiedEmail && !reviewer.emailVerified)) throw new ForbiddenException();
      if (decision === 'rejected') {
        await this.requests.reject(actor, id, reason);
      } else {
        // Lock before the lifecycle checks its deadline. A blocked approval
        // must not outlive either eligibility or the request.
        const owner = await this.account(request.ownerId);
        await this.requests.approve(actor, id, request.kind,
          (tx, row) => this.grant(tx, row, owner, policy, actor.userId), reason);
      }
      return this.view(actor, id);
    });
  }

  private async grant(
    tx: Prisma.TransactionClient, row: Readonly<OnboardingRequest>, owner: Applicant, policy: PlatformAccessPolicy, reviewerId: string,
  ) {
    if (row.kind === 'registration') {
      const eligible = await this.eligiblePassword(owner.email);
      const result = registrationDecision(policy, { via: 'direct', eligible, emailVerified: owner.emailVerified });
      if (result.outcome !== 'approval-required') throw new ForbiddenException();
      // The decision admits a direct signup exactly once. Use the default
      // locked for approval, even if a different one was set at application.
      if (policy.defaultMembership) {
        const eligibleOwner = await tx.user.findUnique({
          where: { id: row.ownerId, ...eligibleForDefault }, select: { id: true },
        });
        if (eligibleOwner) await enrollDirectSignup(tx, row.ownerId, policy.defaultMembership, this.aclEvents);
      }
      return;
    }

    if (row.kind !== 'workspace-creation' || !row.workspaceName) throw new ForbiddenException();
    await this.checkCreation(tx, policy, row.ownerId, owner);
    // The server-generated request UUID gives both sides a stable result
    // ID without repurposing the immutable workspace scope column.
    const workspace = await createWorkspace(tx, row.workspaceName, row.ownerId, row.id);
    await this.audit.recordRequired({
      workspaceId: workspace.id, actor: reviewerId, action: 'workspace.created',
      params: { name: workspace.name, ownerId: row.ownerId, requestId: row.id }, target: workspace.id, ok: true,
    });
  }

  private async checkCreation(tx: Prisma.TransactionClient, policy: PlatformAccessPolicy, ownerId: string, owner: Applicant) {
    const registered = !(await unapprovedRegistration(tx, ownerId));
    const result = workspaceCreationDecision(policy, { mode: 'session', ...owner }, registered);
    if (result !== 'approval-required') throw new ForbiddenException();
  }

  private async account(userId: string) {
    const [user] = await this.db.$queryRaw<Applicant[]>`
      SELECT email, is_admin AS "isAdmin", email_verified_at IS NOT NULL AS "emailVerified"
        FROM users WHERE id = ${userId}::uuid AND disabled_at IS NULL FOR SHARE
    `;
    if (!user) throw new ForbiddenException();
    return user;
  }

  private async view(actor: Principal, requestId: string): Promise<PlatformRequestResponse> {
    // Keep history's request and owner locks through the notification lookup.
    return this.db.withTransaction(async () => {
      const row = await this.requests.history(actor, requestId);
      const { id } = row;
      if (row.kind !== 'registration' && row.kind !== 'workspace-creation') throw new NotFoundException();
      const closed = row.events.find(event => event.status !== 'pending');
      const response: PlatformRequestResponse = {
        id, ownerId: row.ownerId, kind: row.kind, workspaceName: row.workspaceName,
        createdWorkspaceId: row.kind === 'workspace-creation' && row.status === 'approved' ? row.id : null,
        createdAt: row.createdAt.toISOString(), expiresAt: row.expiresAt.toISOString(),
        status: row.status as PlatformRequestResponse['status'],
        closedAt: closed?.occurredAt.toISOString() ?? null,
        justification: row.events.find(event => event.status === 'pending')?.reason ?? null,
        reason: closed?.reason ?? null,
      };
      if (row.kind !== 'registration') return response;
      if (row.status === 'approved' && (actor.emailVerified || !(await this.platform.read()).policy.requireVerifiedEmail)) {
        await attachRegistrationMemberships(this.db, [response]);
      }
      if (row.ownerId !== actor.userId) return response;
      response.emailVerified = actor.emailVerified;
      response.notificationId = null;
      const latest = await latestRegistration(this.db, actor.userId);
      if (latest?.id !== row.id) return response;
      const notification = await this.db.requestNotification.findFirst({
        where: { requestId: row.id, status: row.status, userId: actor.userId, readAt: null },
        select: { id: true },
      });
      response.notificationId = notification?.id ?? null;
      return response;
    });
  }
}
