import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type OnboardingRequest } from '@prisma/client';
import {
  DEFAULT_MEMBERSHIP_ROLES, type DiscoverableWorkspace, type RequestedWorkspaceRole,
  type WorkspaceDiscoveryMode, type WorkspaceDiscoveryResponse, type WorkspaceDiscoverySettings,
  type WorkspaceRequestResponse, type WorkspaceRole,
} from '@knowledge/contracts/identity';
import { AuditService } from '../auth/audit.service.js';
import { OnboardingRequestsService } from '../auth/onboarding-requests.service.js';
import { normalizeDomain } from '../auth/sso/identity-providers.service.js';
import { ROLE_ORDER, type Principal } from '../auth/principal.js';
import { AclEventsService } from '../permissions/acl-events.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

const APPLICATION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

interface Candidate {
  workspaceId: string;
  slug: string;
  name: string;
  role: WorkspaceRole | null;
  source: string | null;
}

function domainOf(email: string) {
  const at = email.lastIndexOf('@');
  return at > 0 ? normalizeDomain(email.slice(at + 1)) : null;
}

function availableRoles({ role, source }: Pick<Candidate, 'role' | 'source'>): RequestedWorkspaceRole[] {
  if (!role) return [...DEFAULT_MEMBERSHIP_ROLES];
  if (source !== 'manual') return [];
  return DEFAULT_MEMBERSHIP_ROLES.filter(next => ROLE_ORDER[next] > ROLE_ORDER[role]);
}

@Injectable()
export class WorkspaceDiscoveryService {
  constructor(
    private readonly db: PrismaService,
    private readonly requests: OnboardingRequestsService,
    private readonly audit: AuditService,
    private readonly events: AclEventsService,
  ) {}

  async settings(id: string): Promise<WorkspaceDiscoverySettings> {
    const row = await this.db.workspace.findFirst({ where: { id, deletedAt: null }, select: { discovery: true } });
    if (!row) throw new NotFoundException();
    return { mode: row.discovery as WorkspaceDiscoveryMode };
  }

  configure(actor: Principal, id: string, mode: WorkspaceDiscoveryMode) {
    return this.db.withTransaction(async () => {
      const before = await this.requests.lockWorkspaceAdmin(actor, id, 'write');
      await this.requests.lockSession(actor);
      await this.db.workspace.update({ where: { id }, data: { discovery: mode } });
      await this.audit.record({
        action: 'workspace.discovery_updated', actor: actor.userId, workspaceId: id,
        params: { from: before.discovery, to: mode }, ok: true,
      });
      return { mode };
    });
  }

  /** Same predicate for listing, submitting and granting. Hold the account,
   * proof and target through the write so a concurrent opt-out cannot slip in. */
  private async candidates(userId: string, id?: string, submitting = false) {
    const lock = submitting ? Prisma.sql`FOR NO KEY UPDATE` : Prisma.sql`FOR SHARE`;
    const [user] = await this.db.$queryRaw<{ email: string }[]>`
      SELECT email FROM users WHERE id = ${userId}::uuid
        AND disabled_at IS NULL AND email_verified_at IS NOT NULL ${lock}
    `;
    if (!user) throw new ForbiddenException();
    const domain = domainOf(user.email);
    return this.db.$queryRaw<Candidate[]>`
      SELECT w.id AS "workspaceId", w.slug, w.name, m.role, m.source
      FROM workspaces w
      LEFT JOIN workspace_members m ON m.workspace_id = w.id AND m.user_id = ${userId}::uuid
      WHERE w.deleted_at IS NULL
        AND (w.discovery = 'verified' OR (w.discovery = 'domain' AND w.id IN (
          SELECT workspace_id FROM sso_domains WHERE domain = ${domain} AND verified_at IS NOT NULL
          ${id ? Prisma.sql`FOR SHARE` : Prisma.empty}
        )))
        ${id ? Prisma.sql`AND w.id = ${id}::uuid` : Prisma.empty}
      ORDER BY w.name, w.id
      ${id ? Prisma.sql`FOR SHARE OF w` : Prisma.empty}
    `;
  }

  private latest(ownerId: string, ids: string[]) {
    return this.db.$queryRaw<(WorkspaceRequestResponse & { workspaceId: string })[]>`
      SELECT DISTINCT ON (r.workspace_id) r.workspace_id AS "workspaceId", r.id,
             r.requested_role AS "requestedRole", e.reason,
             CASE WHEN r.status = 'pending' AND r.expires_at <= clock_timestamp()
                  THEN 'expired' ELSE r.status END AS status
      FROM onboarding_requests r
      LEFT JOIN onboarding_request_events e ON e.request_id = r.id AND e.status = r.status AND e.status <> 'pending'
      WHERE r.owner_id = ${ownerId}::uuid AND r.workspace_id = ANY(${ids}::uuid[])
      ORDER BY r.workspace_id, r.created_at DESC, r.id DESC
    `;
  }

  async mine(actor: Principal) {
    const inbox = await this.requests.inbox(actor, { type: 'personal' });
    // Never reveal a renamed or now-private workspace through old history.
    if (actor.emailVerified && inbox.items.some(item => item.workspaceId)) {
      const visible = await this.candidates(actor.userId);
      const names = new Map(visible.map(item => [item.workspaceId, item.name + ' (/' + item.slug + ')']));
      for (const item of inbox.items) {
        if (item.workspaceId) item.workspaceName = names.get(item.workspaceId) ?? null;
      }
    }
    return inbox;
  }

  async queue(actor: Principal, workspaceId: string) {
    return this.db.withTransaction(async () => {
      const inbox = await this.requests.inbox(actor, { type: 'workspace', workspaceId });
      const pending = inbox.items.filter(item => item.canApprove);
      if (!pending.length) return inbox;

      // Show a stale role, managed membership or closed discovery as
      // unavailable. The grant still checks the locked candidate again.
      const { mode } = await this.settings(workspaceId);
      const domains = new Set<string | null>();
      if (mode === 'domain') {
        const proofs = await this.db.ssoDomain.findMany({ where: { workspaceId, verifiedAt: { not: null } }, select: { domain: true } });
        for (const proof of proofs) domains.add(proof.domain);
      }
      const members = await this.db.workspaceMember.findMany({
        where: { workspaceId, user: { email: { in: pending.map(item => item.applicant!) } } },
        select: { role: true, source: true, user: { select: { email: true } } },
      });
      const current = new Map(members.map(member => [member.user.email, member]));
      for (const item of pending) {
        const email = item.applicant!;
        const member = current.get(email);
        const eligible = mode === 'verified' || (mode === 'domain' && domains.has(domainOf(email)));
        const roles = availableRoles({ role: (member?.role as WorkspaceRole) ?? null, source: member?.source ?? null });
        item.canApprove = eligible && (!!member === (item.kind === 'elevation')) && roles.includes(item.requestedRole!);
      }
      return inbox;
    });
  }

  async read(actor: Principal, id: string) {
    return this.db.withTransaction(async () => {
      await this.requests.lockSession(actor);
      await this.db.requestNotification.updateMany({
        where: { id, userId: actor.userId, readAt: null }, data: { readAt: new Date() },
      });
      return { read: true };
    });
  }

  async withdraw(actor: Principal, id: string): Promise<WorkspaceRequestResponse> {
    const row = await this.db.onboardingRequest.findFirst({
      where: { id, ownerId: actor.userId, workspaceId: { not: null } },
    });
    if (!row) throw new NotFoundException();
    const event = await this.requests.withdraw(actor, id);
    return {
      id, status: event.status as WorkspaceRequestResponse['status'],
      requestedRole: row.requestedRole as RequestedWorkspaceRole, reason: event.reason,
    };
  }

  list(actor: Principal): Promise<WorkspaceDiscoveryResponse> {
    return this.db.withTransaction(async () => {
      const candidates = await this.candidates(actor.userId);
      await this.requests.lockSession(actor);
      const latest = await this.latest(actor.userId, candidates.map(w => w.workspaceId));
      const byId = new Map(latest.map(({ workspaceId, ...request }) => [workspaceId, request]));
      const workspaces: DiscoverableWorkspace[] = [];
      for (const candidate of candidates) {
        const { workspaceId, slug, name, role } = candidate;
        const request = byId.get(workspaceId) ?? null;
        const roles = availableRoles(candidate);
        if (!roles.length && !request) continue;
        workspaces.push({ workspaceId, slug, name, kind: role ? 'elevation' : 'membership', roles, request });
      }
      return { workspaces };
    });
  }

  submit(actor: Principal, workspaceId: string, requestedRole: RequestedWorkspaceRole, justification?: string, previousRequestId?: string) {
    return this.db.withTransaction(async () => {
      // Serialize applications by owner, including a retry after a lost response.
      const [candidate] = await this.candidates(actor.userId, workspaceId, true);
      await this.requests.lockSession(actor);
      if (!candidate) throw new NotFoundException();
      const [last] = await this.latest(actor.userId, [workspaceId]);
      if (last && (last.status === 'pending' || last.id !== previousRequestId)) {
        if (last.requestedRole !== requestedRole) throw new ConflictException();
        const { id, status, reason } = last;
        return { id, requestedRole, status, reason };
      }
      if (!availableRoles(candidate).includes(requestedRole)) throw new ConflictException();
      if (last?.status === 'expired') {
        // Persist a deadline reached without a decision before reapplying.
        const row = await this.db.onboardingRequest.findUniqueOrThrow({ where: { id: last.id } });
        if (row.status === 'pending') await this.requests.expire(last.id);
      }
      const kind = candidate.role ? 'elevation' : 'membership';
      const deadline = new Date(Date.now() + APPLICATION_TTL_MS);
      const { id } = await this.requests.submit(actor, { kind, workspaceId, requestedRole }, deadline, justification);
      return { id, requestedRole, status: 'pending' as const, reason: null };
    });
  }

  async decide(actor: Principal, workspaceId: string, id: string, decision: 'approve' | 'reject', reason?: string): Promise<WorkspaceRequestResponse> {
    const row = await this.db.onboardingRequest.findFirst({ where: { id, workspaceId } });
    if (!row || (row.kind !== 'membership' && row.kind !== 'elevation')) throw new NotFoundException();
    const event = decision === 'approve'
      ? await this.requests.approve(actor, id, row.kind, (tx, request) => this.grant(tx, request, actor.userId), reason)
      : await this.requests.reject(actor, id, reason);
    return {
      id, status: event.status as WorkspaceRequestResponse['status'],
      requestedRole: row.requestedRole as RequestedWorkspaceRole, reason: event.reason,
    };
  }

  private async grant(tx: Prisma.TransactionClient, request: OnboardingRequest, actor: string) {
    const { workspaceId, ownerId: userId, requestedRole } = request;
    if (!workspaceId || !requestedRole) throw new ConflictException();
    const [candidate] = await this.candidates(userId, workspaceId);
    const role = requestedRole as RequestedWorkspaceRole;
    if (!candidate || !availableRoles(candidate).includes(role)) throw new ConflictException();
    const audit = { workspaceId, actor, target: userId, ok: true };
    if (request.kind === 'membership') {
      if (candidate.role) throw new ConflictException();
      const added = await tx.workspaceMember.createMany({ data: [{ workspaceId, userId, role }], skipDuplicates: true });
      if (!added.count) throw new ConflictException();
      await this.audit.record({ ...audit, action: 'member.added', params: { role, trustedOperator: false } });
    } else {
      if (!candidate.role) throw new ConflictException();
      const updated = await tx.workspaceMember.updateMany({
        where: { workspaceId, userId, role: candidate.role, source: 'manual' }, data: { role },
      });
      if (!updated.count) throw new ConflictException();
      await this.audit.record({ ...audit, action: 'member.updated', params: { role: { from: candidate.role, to: role } } });
    }
    this.events.permissionsChanged(workspaceId, [userId]);
  }
}
