import { Prisma } from '@prisma/client';
import { unapprovedRegistration } from '../auth/registration.js';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PlatformAccessPolicyService } from '../auth/platform-access-policy.service.js';
import {
  memberCapabilitiesOf,
  membershipSourceOf,
  type MemberCapability,
  type CreateWorkspaceResponse,
  type DeleteWorkspaceResponse,
  type WorkspaceDeletionPreviewResponse,
  type ListWorkspaceCandidatesResponse,
  type ListWorkspaceMembersResponse,
  type ListWorkspacesResponse,
  type UpdateWorkspaceResponse,
  type WorkspaceRole,
} from '@knowledge/contracts';
import { AuditService } from '../auth/audit.service.js';
import { AclEventsService } from '../permissions/acl-events.service.js';
import type { Principal } from '../auth/principal.js';
import { createWorkspace, workspaceCreationRefusal } from '../auth/workspace-creation.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { userAvatarUrl } from '../common/avatar-url.js';
import type { AddMemberDto, UpdateMemberDto } from './workspaces.dto.js';
import { t } from '../i18n/t.js';
import { removeMemberGuarded, setRoleGuarded } from './membership-guards.js';
import { WorkspaceTeardownService } from './workspace-teardown.service.js';
import { WorkspaceTeardownSweeper } from './workspace-teardown.sweeper.js';
import { VoiceProfileService } from '../voice/voice.service.js';

/** A whole address, the only thing a non-platform-admin's picker matches (#1091). */
const EXACT_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Access-control management: workspaces + workspace_members CRUD. Role checks
 * happen in AclGuard (@Access('admin', 'workspace') on mutating routes); this
 * service adds the invariants ACLs cannot express: last-admin protection
 * (`membership-guards.ts`) and rows an identity provider manages (#75).
 */
@Injectable()
export class WorkspacesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly teardown: WorkspaceTeardownService,
    private readonly sweeper: WorkspaceTeardownSweeper,
    private readonly platform: PlatformAccessPolicyService,
    private readonly aclEvents: AclEventsService,
    private readonly voice: VoiceProfileService,
  ) {}

  async list(principal: Principal): Promise<ListWorkspacesResponse> {
    const seesAll = principal.mode === 'dev' || principal.isAdmin;
    const memberships = await this.prisma.workspaceMember.findMany({ where: { userId: principal.userId } });
    const roleByWorkspace = new Map(memberships.map((m) => [m.workspaceId, m.role as WorkspaceRole]));

    const workspaces = await this.prisma.workspace.findMany({
      where: { deletedAt: null, ...(seesAll ? {} : { id: { in: [...roleByWorkspace.keys()] } }) },
      orderBy: { createdAt: 'asc' },
      include: { _count: { select: { members: true } } },
    });
    return {
      workspaces: workspaces.map((w) => ({
        workspaceId: w.id,
        slug: w.slug,
        name: w.name,
        createdAt: w.createdAt.toISOString(),
        memberCount: w._count.members,
        myRole: roleByWorkspace.get(w.id) ?? null,
      })),
    };
  }

  async create(principal: Principal, name: string): Promise<CreateWorkspaceResponse> {
    if (principal.apiKey?.workspaceId) throw new ForbiddenException(t('error.auth.apiKeyPinnedNoCreate'));
    // One transaction: a workspace whose founding admin never committed is
    // invisible to its creator (list scopes to membership), un-joinable (adding a
    // member is admin-gated) and undeletable — an
    // orphan row nobody can reach (deleting one takes an admin, #479).
    const workspace = await this.prisma.withTransaction(async () => {
      const refusal = workspaceCreationRefusal(principal, await this.platform.readForWrite());
      if (refusal) throw new ForbiddenException(t('error.workspace.creationClosed'));
      return createWorkspace(this.prisma, name, principal.mode === 'dev' ? null : principal.userId);
    });
    void this.audit.record({
      workspaceId: workspace.id,
      actor: principal.userId,
      action: 'workspace.created',
      params: { name: workspace.name },
      target: workspace.id,
      ok: true,
    });
    return { workspaceId: workspace.id, slug: workspace.slug, name: workspace.name };
  }

  /** Rename (#478). The audit row keeps both names, so the old one can still be searched for. */
  async rename(principal: Principal, workspaceId: string, name: string): Promise<UpdateWorkspaceResponse> {
    const before = await this.prisma.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { name: true } });
    if (before.name !== name) {
      await this.prisma.workspace.update({ where: { id: workspaceId }, data: { name } });
      void this.audit.record({
        workspaceId,
        actor: principal.userId,
        action: 'workspace.renamed',
        params: { from: before.name, to: name },
        target: workspaceId,
        ok: true,
      });
    }
    return { workspaceId, name };
  }

  async deletionPreview(workspaceId: string): Promise<WorkspaceDeletionPreviewResponse> {
    const ws = await this.prisma.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { name: true } });
    return { workspaceId, name: ws.name, counts: await this.teardown.preview(workspaceId) };
  }

  /**
   * Tombstone the workspace (#479). From this commit on it is gone to every
   * caller — `requireRole` and `workspaceExists` read the tombstone — and the
   * teardown sweeper deletes what it owned.
   *
   * The doors that never pass `requireRole` close in the same transaction,
   * each through the switch its own reader already honours: no publishing
   * row means the code default (nothing public: share links, sites, public
   * embeds); keys narrowed to it and SCIM tokens are revoked; its sign-in
   * providers, connectors, chat bots, triggers and agent schedules are turned
   * off. Nothing has to learn a new predicate, and the sweeper's next pass
   * deletes all of these rows anyway.
   */
  async remove(principal: Principal, workspaceId: string, confirm: string | undefined): Promise<DeleteWorkspaceResponse> {
    const ws = await this.prisma.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { name: true } });
    if (confirm !== ws.name) throw new BadRequestException(t('error.workspace.deleteConfirmMismatch'));
    const counts = await this.teardown.preview(workspaceId);
    const now = new Date();
    const claimed = await this.platform.protectAdminLogin(async tx => {
      const where = { workspaceId };
      const tombstoned = await tx.workspace.updateMany({ where: { id: workspaceId, deletedAt: null }, data: { deletedAt: now } });
      if (tombstoned.count === 0) return false;
      await tx.publishingSettings.deleteMany({ where });
      // Match SSO provisioning, which locks the provider before an account claim revokes keys.
      await tx.identityProvider.updateMany({ where, data: { enabled: false } });
      // A verified domain can be the only route to another workspace's
      // platform-wide directory. Include its loss in the last-login check.
      await tx.ssoDomain.deleteMany({ where });
      await tx.apiKey.updateMany({ where: { ...where, revokedAt: null }, data: { revokedAt: now } });
      await tx.scimToken.updateMany({ where: { ...where, revokedAt: null }, data: { revokedAt: now } });
      await tx.connector.updateMany({ where, data: { enabled: false } });
      await tx.chatIntegration.updateMany({ where, data: { enabled: false } });
      await tx.agentTrigger.updateMany({ where, data: { enabled: false } });
      await tx.aiAgent.updateMany({ where, data: { scheduleEnabled: false } });
      return true;
    });
    // A concurrent delete won the claim; to this caller it is already gone.
    if (!claimed) throw new NotFoundException(t('error.workspace.notFound', { id: workspaceId }));
    // audit_logs is the one table the teardown keeps, so this outlives every row it counts.
    void this.audit.record({
      workspaceId,
      actor: principal.userId,
      action: 'workspace.deleted',
      params: { name: ws.name, ...counts },
      target: workspaceId,
      ok: true,
    });
    void this.sweeper.sweep();
    return { workspaceId, deletedAt: now.toISOString(), counts };
  }

  async listMembers(workspaceId: string): Promise<ListWorkspaceMembersResponse> {
    const members = await this.prisma.workspaceMember.findMany({
      where: { workspaceId },
      orderBy: { createdAt: 'asc' },
      include: { user: true },
    });
    return {
      workspaceId,
      members: members.map((m) => ({
        userId: m.userId,
        email: m.user.email,
        displayName: m.user.displayName,
        avatarUrl: userAvatarUrl(m.user),
        role: m.role as WorkspaceRole,
        trustedOperator: m.trustedOperator,
        capabilities: memberCapabilitiesOf(m.capabilities),
        source: membershipSourceOf(m.source),
        disabled: m.user.disabledAt !== null,
        createdAt: m.createdAt.toISOString(),
      })),
    };
  }

  /**
   * Users who could still be added to the workspace (existing members filtered
   * out), for the add-member picker; `addMember` takes the email of an
   * *existing* account.
   *
   * A workspace admin is anyone who made a workspace, so a fragment search
   * would page through every tenant's people (#1091). Theirs takes one full
   * address and answers at most that account; only a platform admin, who
   * manages accounts anyway, searches by fragment.
   */
  async listCandidates(
    principal: Principal,
    workspaceId: string,
    query: string | undefined,
    limit: number,
  ): Promise<ListWorkspaceCandidatesResponse> {
    const needle = query?.trim().toLowerCase() ?? '';
    const broad = principal.isAdmin || principal.mode === 'dev';
    if (!broad && !EXACT_EMAIL.test(needle)) return { workspaceId, candidates: [] };
    const match = broad
      ? Prisma.sql`strpos(lower(u.email), ${needle}) > 0 OR strpos(lower(u.display_name), ${needle}) > 0`
      : Prisma.sql`u.email = ${needle}`;
    // Match latestRegistration before LIMIT. Older refusals must not hide
    // an admitted person, and pending accounts must not crowd out results.
    const users = await this.prisma.$queryRaw<{ id: string; email: string; displayName: string; disabledAt: Date | null }[]>`
      SELECT u.id, u.email, u.display_name AS "displayName", u.disabled_at AS "disabledAt"
      FROM users u
      WHERE (${match})
        AND NOT EXISTS (
          SELECT 1 FROM workspace_members m WHERE m.workspace_id = ${workspaceId}::uuid AND m.user_id = u.id
        )
        AND COALESCE((
          SELECT r.status FROM onboarding_requests r
          WHERE r.owner_id = u.id AND r.kind = 'registration'
          ORDER BY r.created_at DESC, r.id DESC LIMIT 1
        ), 'approved') = 'approved'
      ORDER BY u.display_name, u.id LIMIT ${limit}
    `;
    return {
      workspaceId,
      candidates: users.map((u) => ({
        userId: u.id,
        email: u.email,
        displayName: u.displayName,
        disabled: u.disabledAt !== null,
      })),
    };
  }

  async addMember(workspaceId: string, dto: AddMemberDto, actorId: string): Promise<ListWorkspaceMembersResponse> {
    const user = await this.prisma.user.findUnique({ where: { email: dto.email.trim().toLowerCase() } });
    if (!user || await unapprovedRegistration(this.prisma, user.id)) throw new NotFoundException(t('error.workspace.noUserWithEmail'));
    const existing = await this.prisma.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId, userId: user.id } },
    });
    // Re-adding a member is a role change, and gets the same guards: the last
    // admin is not demoted, and an IdP-managed row is not silently taken over.
    if (existing) {
      return this.updateMember(
        workspaceId,
        user.id,
        { role: dto.role, trustedOperator: dto.trustedOperator ?? false, capabilities: dto.capabilities },
        actorId,
      );
    }
    const capabilities = memberCapabilitiesOf(dto.capabilities);
    const created = await this.prisma.workspaceMember.createMany({
      data: [{ workspaceId, userId: user.id, role: dto.role, trustedOperator: dto.trustedOperator ?? false, capabilities }],
      skipDuplicates: true,
    });
    if (created.count === 1) {
      void this.audit.record({
        workspaceId,
        actor: actorId,
        action: 'member.added',
        params: { role: dto.role, trustedOperator: dto.trustedOperator ?? false },
        target: user.id,
        ok: true,
      });
      this.recordCapabilities(workspaceId, user.id, actorId, [], capabilities);
      this.aclEvents.permissionsChanged(workspaceId, [user.id]);
    }
    return this.listMembers(workspaceId);
  }

  async updateMember(
    workspaceId: string,
    userId: string,
    dto: UpdateMemberDto,
    actorId: string,
  ): Promise<ListWorkspaceMembersResponse> {
    const member = await this.requireMember(workspaceId, userId);
    const capabilitiesBefore = memberCapabilitiesOf(member.capabilities);
    const before = { role: member.role, trustedOperator: member.trustedOperator };
    // A row JIT, group sync or SCIM wrote is theirs (#75): a hand edit would be
    // undone at the next sign-in. Taking it over is an explicit act. Read
    // through membershipSourceOf, as the member list is: what shows as manual edits as manual.
    // Capabilities are the exception (#468): no IdP writes them, so editing
    // them alone fights nothing and needs no takeover.
    const source = membershipSourceOf(member.source);
    const touchesSynced = dto.role !== undefined || dto.trustedOperator !== undefined;
    if (source !== 'manual' && touchesSynced && !dto.convertToManual) {
      throw new ConflictException({
        statusCode: 409,
        message: t('error.workspace.managedByIdp', { source }),
        source,
      });
    }
    // One commit (#808): a refused demotion leaves the other fields as they were.
    await this.prisma.withTransaction(async () => {
      if (dto.role !== undefined && !(await setRoleGuarded(this.prisma, workspaceId, userId, dto.role))) {
        throw new BadRequestException(t('error.workspace.lastAdminDemote'));
      }
      await this.prisma.workspaceMember.update({
        where: { workspaceId_userId: { workspaceId, userId } },
        data: {
          ...(dto.trustedOperator !== undefined ? { trustedOperator: dto.trustedOperator } : {}),
          ...(dto.capabilities !== undefined ? { capabilities: memberCapabilitiesOf(dto.capabilities) } : {}),
          ...(dto.convertToManual ? { source: 'manual' } : {}),
        },
      });
    });
    // One row naming each field that moved, old and new (#1251); a no-op writes nothing.
    const moved = {
      ...(dto.role !== undefined && dto.role !== before.role ? { role: { from: before.role, to: dto.role } } : {}),
      ...(dto.trustedOperator !== undefined && dto.trustedOperator !== before.trustedOperator
        ? { trustedOperator: { from: before.trustedOperator, to: dto.trustedOperator } }
        : {}),
      ...(dto.convertToManual && source !== 'manual' ? { source: { from: source, to: 'manual' } } : {}),
    };
    if (Object.keys(moved).length) {
      void this.audit.record({ workspaceId, actor: actorId, action: 'member.updated', params: moved, target: userId, ok: true });
    }
    if (dto.capabilities !== undefined) {
      this.recordCapabilities(workspaceId, userId, actorId, capabilitiesBefore, memberCapabilitiesOf(dto.capabilities));
    }
    if (dto.role !== undefined || dto.trustedOperator !== undefined || dto.capabilities !== undefined) {
      this.aclEvents.permissionsChanged(workspaceId, [userId]);
    }
    return this.listMembers(workspaceId);
  }

  /** One audit row per capability change (#468), naming what was granted and revoked. A no-op writes nothing. */
  private recordCapabilities(
    workspaceId: string,
    userId: string,
    actor: string,
    before: MemberCapability[],
    after: MemberCapability[],
  ): void {
    const granted = after.filter((c) => !before.includes(c));
    const revoked = before.filter((c) => !after.includes(c));
    if (granted.length === 0 && revoked.length === 0) return;
    void this.audit.record({
      workspaceId,
      actor,
      action: 'member.capabilities_changed',
      params: { granted, revoked },
      target: userId,
      ok: true,
    });
  }

  /**
   * Removing an IdP-managed member is allowed: it is the one hand edit sync
   * cannot fight over, though the next sign-in through that IdP may add them
   * back if a mapping or the default role still says so.
   *
   * The person's voice profile in this workspace goes with them
   * (docs/features/89 § Deletion matrix, "leaving a workspace") — after the
   * guarded removal, never before: the guard refuses a last admin, and a
   * profile deleted ahead of a refused removal would be a bigger loss than the
   * window the doc already accepts ("matching skips a profile whose owner is no
   * longer a member even before that delete runs"). Only this workspace's row is
   * in scope; the same person's profile elsewhere is untouched.
   */
  async removeMember(workspaceId: string, userId: string, actorId: string): Promise<ListWorkspaceMembersResponse> {
    const member = await this.requireMember(workspaceId, userId);
    if (!(await removeMemberGuarded(this.prisma, workspaceId, userId))) {
      throw new BadRequestException(t('error.workspace.lastAdminRemove'));
    }
    await this.voice.removeForMember(workspaceId, userId);
    void this.audit.record({
      workspaceId,
      actor: actorId,
      action: 'member.removed',
      params: { role: member.role, source: membershipSourceOf(member.source) },
      target: userId,
      ok: true,
    });
    this.aclEvents.permissionsChanged(workspaceId, [userId]);
    return this.listMembers(workspaceId);
  }

  private async requireMember(workspaceId: string, userId: string) {
    const member = await this.prisma.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId, userId } },
    });
    if (!member) throw new NotFoundException(t('error.workspace.notAMember', { userId, workspaceId }));
    return member;
  }
}
