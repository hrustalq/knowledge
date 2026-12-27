import { BadRequestException, ConflictException, ForbiddenException, GoneException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { WorkspaceInvitation } from '@prisma/client';
import { DEFAULT_MEMBERSHIP_ROLES, type InvitationEntryResponse, type InvitationReviewResponse, type InvitationRole, type WorkspaceInvitationsResponse } from '@knowledge/contracts';
import { newAccessContext, runInAccessContext } from '../auth/access-context.js';
import { AuditService } from '../auth/audit.service.js';
import { AuthFlowService } from '../auth/auth-flow.service.js';
import { AuthPolicyService, policyFailure } from '../auth/auth-policy.service.js';
import { hashToken, mintToken } from '../auth/auth-tokens.js';
import { closedRegistration, unapprovedRegistration } from '../auth/registration.js';
import { loginButtons } from '../auth/sso/login-buttons.js';
import { passwordAllowedFor } from '../auth/password-policy.js';
import { hashPassword } from '../auth/password.js';
import { PlatformAccessPolicyService } from '../auth/platform-access-policy.service.js';
import { registrationDecision } from '../auth/platform-access-policy.js';
import type { Principal } from '../auth/principal.js';
import type { RequestMeta } from '../common/client-ip.js';
import { LISTED_PAGE } from '../common/listed-page.js';
import type { Env } from '../config/env.js';
import { currentLocale, t } from '../i18n/t.js';
import { MailProducer } from '../mail/mail.producer.js';
import { canSeeProject, visibilityWhere } from '../permissions/access-scope.js';
import { AclEventsService } from '../permissions/acl-events.service.js';
import { PermissionService } from '../permissions/permission.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { CreateInvitationDto, InvitationSignupDto } from './invitations.dto.js';
import { lockMembership } from './membership-guards.js';

function unavailable(reason = 'unavailable'): never {
  throw new GoneException({ statusCode: 410, message: t('error.auth.invitationUnavailable'), reason });
}

function grant(role: string): InvitationRole {
  return DEFAULT_MEMBERSHIP_ROLES.find(r => r === role) ?? unavailable();
}

function checkLink(row: WorkspaceInvitation | null) {
  if (!row) unavailable();
  if (row.revokedAt) unavailable('revoked');
  if (!row.acceptedAt && row.expiresAt.getTime() <= Date.now()) unavailable('expired');
  return row;
}

function wrongAccount(): never {
  throw new ForbiddenException({ statusCode: 403, message: t('error.auth.invitationAccount'), reason: 'wrongAccount' });
}

@Injectable()
export class InvitationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly mail: MailProducer,
    private readonly platform: PlatformAccessPolicyService,
    private readonly auth: AuthPolicyService,
    private readonly flow: AuthFlowService,
    private readonly permissions: PermissionService,
    private readonly events: AclEventsService,
    private readonly audit: AuditService,
  ) {}

  async list(workspaceId: string): Promise<WorkspaceInvitationsResponse> {
    const rows = await this.prisma.workspaceInvitation.findMany({
      where: { workspaceId, revokedAt: null, acceptedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, email: true, role: true, expiresAt: true },
    });
    return { invitations: rows.map(r => ({ ...r, role: grant(r.role), expiresAt: r.expiresAt.toISOString() })) };
  }

  private async authority(workspaceId: string, inviterId: string) {
    // Keep both sources of authority stable while spending an invitation.
    const [inviter] = await this.prisma.$queryRaw<{ isAdmin: boolean }[]>`
      SELECT is_admin AS "isAdmin" FROM users WHERE id = ${inviterId}::uuid AND disabled_at IS NULL FOR SHARE`;
    if (!inviter) unavailable();
    if (inviter.isAdmin) return;
    const [membership] = await this.prisma.$queryRaw<{ role: string }[]>`
      SELECT role FROM workspace_members WHERE workspace_id = ${workspaceId}::uuid
        AND user_id = ${inviterId}::uuid AND role = 'admin' FOR SHARE`;
    if (!membership) unavailable();
  }

  async create(principal: Principal, workspaceId: string, dto: CreateInvitationDto) {
    if (!principal.sessionId || principal.mode !== 'session') throw new ForbiddenException(t('error.auth.sessionRequired'));
    const email = dto.email.trim().toLowerCase();
    const { token, tokenHash } = mintToken('ki_');
    const hours = this.config.get('AUTH_INVITE_TTL_HOURS', { infer: true });
    await this.prisma.withTransaction(async () => {
      await lockMembership(this.prisma, workspaceId);
      await this.workspace(workspaceId);
      await this.authority(workspaceId, principal.userId);
      const recipient = await this.prisma.user.findUnique({ where: { email }, select: { id: true } });
      if (recipient && await this.member(workspaceId, recipient.id)) throw new ConflictException(t('error.auth.invitationMember'));
      const projectId = await this.destinationProject(principal, workspaceId, dto);
      // Reissue and acceptance take the same workspace lock. No old, more
      // powerful link may survive a replacement for the same address.
      await this.prisma.workspaceInvitation.updateMany({
        where: { workspaceId, email, acceptedAt: null, revokedAt: null }, data: { revokedAt: new Date() },
      });
      await this.prisma.workspaceInvitation.create({
        data: {
          workspaceId, inviterId: principal.userId, email, recipientId: recipient?.id, tokenHash,
          role: dto.role, projectId, documentId: dto.documentId, expiresAt: new Date(Date.now() + hours * 3_600_000),
        },
      });
      this.prisma.onCommit(() => this.mail.enqueue({ template: 'workspace-invite', token, locale: currentLocale() }));
    });
    return this.list(workspaceId);
  }

  async revoke(workspaceId: string, id: string) {
    const revoked = await this.prisma.workspaceInvitation.updateMany({
      where: { workspaceId, id, acceptedAt: null, revokedAt: null }, data: { revokedAt: new Date() },
    });
    if (!revoked.count) unavailable();
    return this.list(workspaceId);
  }

  private async workspace(id: string) {
    const [row] = await this.prisma.$queryRaw<{ id: string; name: string; slug: string }[]>`
      SELECT id, name, slug FROM workspaces WHERE id = ${id}::uuid AND deleted_at IS NULL FOR SHARE`;
    return row ?? unavailable();
  }

  private member(workspaceId: string, userId: string) {
    return this.prisma.workspaceMember.findUnique({ where: { workspaceId_userId: { workspaceId, userId } } });
  }

  private async invitation(token: string, write: boolean) {
    const tokenHash = hashToken(token);
    const read = () => this.prisma.workspaceInvitation.findUnique({ where: { tokenHash } });
    const initial = checkLink(await read());
    if (!write) return initial;
    await lockMembership(this.prisma, initial.workspaceId);
    await this.prisma.$queryRaw`SELECT id FROM workspace_invitations WHERE id = ${initial.id}::uuid FOR UPDATE`;
    return checkLink(await read());
  }

  private async signIn(row: WorkspaceInvitation) {
    const { workspaceId, email } = row;
    const policy = await this.auth.effective(workspaceId);
    const domain = await this.auth.enforcedDomainFor(email);
    const ssoRequired = policy.ssoEnforced || !passwordAllowedFor(email, this.config) || (!!domain && !this.auth.isBreakGlass(email));
    const signupAllowed = !row.acceptedAt && !ssoRequired && !row.recipientId && !(await this.prisma.user.findUnique({ where: { email }, select: { id: true } }));
    const scope = !policy.ssoEnforced && domain ? domain : { workspaceId };
    return { signupAllowed, ssoRequired, scope };
  }

  private async options(row: WorkspaceInvitation): Promise<InvitationEntryResponse> {
    const { signupAllowed, ssoRequired, scope } = await this.signIn(row);
    const ssoEnabled = this.auth.ssoEnabled;
    const providers = ssoEnabled ? await loginButtons(this.prisma, this.config, scope) : [];
    return { signupAllowed, ssoRequired, workspaceId: scope.workspaceId, ssoEnabled, providers };
  }

  entry(token: string): Promise<InvitationEntryResponse> {
    // Read authority, invitation state and buttons from the same snapshot.
    return runInAccessContext({ ...newAccessContext(), fresh: true }, () => this.prisma.withTransaction(async () => {
      const row = await this.invitation(token, false);
      if (row.acceptedAt) unavailable();
      await this.workspace(row.workspaceId);
      await this.authority(row.workspaceId, row.inviterId);
      return this.options(row);
    }, { isolationLevel: 'RepeatableRead' }));
  }

  reauth(principal: Principal, token: string): Promise<InvitationEntryResponse> {
    // A lost acceptance response can leave a member facing a new sign-in
    // policy. Prove the same recipient and grant as review before offering it.
    return runInAccessContext({ ...newAccessContext(), fresh: true }, () => this.prisma.withTransaction(async () => {
      const { row } = await this.recipientGrant(principal, token, false);
      return this.options(row);
    }, { isolationLevel: 'RepeatableRead' }));
  }

  /** Only a NEW account can use the mailed credential as address proof.
   * Never set a password on an existing account or issue a default membership. */
  async signup(dto: InvitationSignupDto, meta: RequestMeta) {
    const email = dto.email.trim().toLowerCase();
    const initial = await this.invitation(dto.token, false);
    if (initial.email !== email || initial.recipientId) wrongAccount();
    const passwordHash = await hashPassword(dto.password);
    const user = await runInAccessContext({ ...newAccessContext(), fresh: true }, () => this.prisma.withTransaction(async () => {
      const policy = await this.platform.readForWrite();
      const row = await this.invitation(dto.token, true);
      await this.workspace(row.workspaceId);
      await this.authority(row.workspaceId, row.inviterId);
      const { signupAllowed } = await this.signIn(row);
      const decision = registrationDecision(policy, { via: 'invitation', eligible: signupAllowed, emailVerified: true });
      if (decision.outcome !== 'allow' || row.email !== email) unavailable();
      const inserted = await this.prisma.user.createMany({
        skipDuplicates: true,
        data: { email, displayName: dto.displayName.trim(), passwordHash, emailVerifiedAt: new Date(), locale: currentLocale() },
      });
      // Another signup can claim the address while the password is hashing.
      if (!inserted.count) throw new ConflictException(t('error.auth.emailTaken'));
      const created = await this.prisma.user.findUniqueOrThrow({ where: { email } });
      await this.prisma.workspaceInvitation.update({ where: { id: row.id }, data: { recipientId: created.id } });
      return created;
    }));
    return this.flow.issueSession(user, meta, { via: 'signup', authMethod: 'password', workspaceId: null });
  }

  private async recipientGrant(principal: Principal, token: string, accept: boolean) {
    if (principal.mode !== 'session' || !principal.sessionId || principal.apiKey) throw new ForbiddenException(t('error.auth.sessionRequired'));
    const policy = await this.platform.readForWrite();
    const row = await this.invitation(token, accept);
    const { workspaceId, inviterId } = row;
    const role = grant(row.role);
    const workspace = await this.workspace(workspaceId);
    const { caller, application, sessionId } = await this.checkIdentity(principal, row);
    const decision = registrationDecision(policy, { via: 'invitation', eligible: true, emailVerified: caller.emailVerified === true });
    if (decision.outcome !== 'allow') unavailable();
    const member = await this.member(workspaceId, caller.userId);
    // An independent grant (including provisioning) remains authoritative.
    // A replay can report the original result, never restore or re-role it.
    if (member && member.role !== role) unavailable('membershipChanged');
    if (row.acceptedAt && (!member || member.createdAt > row.acceptedAt)) unavailable('membershipChanged');
    if (!row.acceptedAt) await this.authority(workspaceId, inviterId);
    return { row, workspace, role, caller, member, application, sessionId };
  }

  resolve(principal: Principal, token: string, accept: boolean, confirmation?: string): Promise<InvitationReviewResponse> {
    return runInAccessContext({ ...newAccessContext(), fresh: true }, () => this.prisma.withTransaction(async () => {
      const { row, workspace, role, caller, member, application, sessionId } = await this.recipientGrant(principal, token, accept);
      await this.checkSignIn(caller, row);
      // Bind the preview to this offer, owner session and attempt. A
      // replacement or a new application requires a fresh review.
      const reviewId = application ? hashToken([row.id, row.tokenHash, sessionId, application.id].join(':')) : undefined;
      if (!row.acceptedAt && accept) {
        if (application && confirmation !== reviewId) throw new ConflictException(t('error.auth.invitationUnavailable'));
        await this.apply(row, caller.userId, !!member);
        if (application) await this.admitRecipient(row, caller.userId, sessionId);
      }
      const destination = await this.destination(caller, role, row);
      return {
        workspace, role, destination, destinationUnavailable: !!row.projectId && !destination,
        acceptedUserId: accept ? caller.userId : undefined,
        accepted: !!row.acceptedAt || accept, reviewId: accept ? undefined : reviewId,
      };
    }));
  }

  /** Only the signed-in recipient presenting the link can change their signup path.
   * Sending an unsolicited invitation cannot cancel another workspace's enrollment. */
  async prepareVerification(principal: Principal, token: string): Promise<void> {
    await this.prisma.withTransaction(async () => {
      const row = await this.invitation(token, true);
      if (row.acceptedAt) unavailable();
      await this.workspace(row.workspaceId);
      await this.authority(row.workspaceId, row.inviterId);
      const { user } = await this.recipientSession(principal, row);
      if (user.emailVerifiedAt) return;
      // Share the account lock with verifyEmail and resetPassword. Keep the
      // verification links valid, but cancel the grant attached to signup.
      await this.prisma.emailVerificationToken.updateMany({
        where: { userId: user.id, email: row.email, pendingWorkspaceId: { not: null } },
        data: { pendingWorkspaceId: null, pendingRole: null },
      });
    });
  }

  private async recipientSession(principal: Principal, row: WorkspaceInvitation) {
    if (principal.mode !== 'session' || !principal.sessionId || principal.apiKey) throw new ForbiddenException(t('error.auth.sessionRequired'));
    const userId = principal.userId;
    if (principal.email !== row.email || (row.recipientId && row.recipientId !== userId)) wrongAccount();
    if (row.acceptedAt && !row.recipientId) unavailable();
    await this.prisma.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR NO KEY UPDATE`;
    await this.prisma.$queryRaw`SELECT id FROM sessions WHERE id = ${principal.sessionId}::uuid FOR SHARE`;
    const session = await this.prisma.session.findFirst({
      where: { id: principal.sessionId, userId, revokedAt: null, expiresAt: { gt: new Date() } }, include: { user: true },
    });
    if (!session || session.user.disabledAt || session.user.email !== row.email) wrongAccount();
    // The guard may have run before a concurrent reapplication took the
    // account lock. No invitation action is available to a pending owner.
    const application = await unapprovedRegistration(this.prisma, userId);
    if (application && !closedRegistration(application)) throw new ForbiddenException(t('error.auth.registrationRequired'));
    return { ...session, application };
  }

  private async checkIdentity(principal: Principal, row: WorkspaceInvitation) {
    const userId = principal.userId;
    const session = await this.recipientSession(principal, row);
    if (!session.user.emailVerifiedAt) throw new ForbiddenException({ statusCode: 403, message: t('error.auth.emailUnverified'), reason: 'emailUnverified' });
    const caller = { ...principal, isAdmin: session.user.isAdmin, emailVerified: true, sessionCreatedAt: session.createdAt.toISOString() };
    if (session.authMethod !== principal.authMethod || session.providerId !== (principal.providerId ?? null)) unavailable();
    const provisioned = await this.prisma.scimUser.findUnique({
      where: { workspaceId_userId: { workspaceId: row.workspaceId, userId } }, select: { active: true },
    });
    if (provisioned && !provisioned.active) unavailable();
    return { caller, application: session.application, sessionId: session.id };
  }

  private async checkSignIn(caller: Principal, row: WorkspaceInvitation) {
    const policy = await this.auth.effective(row.workspaceId);
    const failure = policyFailure(caller, policy);
    if (failure) throw this.auth.refusal(row.workspaceId, failure, policy);
    const domain = await this.auth.enforcedDomainFor(row.email);
    if (caller.authMethod === 'password' && (!passwordAllowedFor(row.email, this.config) || (domain && !this.auth.isBreakGlass(row.email)))) {
      throw this.auth.refusal(row.workspaceId, 'password-session', policy);
    }
  }

  private async admitRecipient(row: WorkspaceInvitation, userId: string, sessionId: string) {
    // A verified address doesn't prove who chose the original password.
    // Keep only the live session that presented and confirmed the mailed offer.
    await this.prisma.user.update({ where: { id: userId }, data: { passwordHash: null } });
    await this.flow.revokeApplicantCredentials(userId, sessionId);
    // Workspace teardown removes the link. Record the invitation's existing
    // authorization once as a completed platform registration, with no new
    // pending request or admin decision. Leave the previous history intact.
    await this.prisma.onboardingRequest.create({
      data: {
        id: row.id, ownerId: userId, kind: 'registration', status: 'approved', expiresAt: row.expiresAt,
        events: { create: { status: 'approved', actorId: row.inviterId, reason: 'Workspace invitation accepted' } },
      },
    });
  }

  private async apply(row: WorkspaceInvitation, userId: string, existing: boolean) {
    const { workspaceId, role, inviterId, id } = row;
    const now = new Date();
    const spent = await this.prisma.workspaceInvitation.updateMany({
      where: { id, acceptedAt: null, revokedAt: null, expiresAt: { gt: now } }, data: { acceptedAt: now, recipientId: userId },
    });
    if (!spent.count) unavailable();
    if (existing) return;
    const added = await this.prisma.workspaceMember.createMany({ data: [{ workspaceId, userId, role, createdAt: now }], skipDuplicates: true });
    if (!added.count) unavailable('membershipChanged');
    this.events.permissionsChanged(workspaceId, [userId]);
    await this.audit.record({ workspaceId, actor: inviterId, action: 'member.added', target: userId, ok: true, params: { role, invitationId: id } });
  }

  private async destinationProject(principal: Principal, workspaceId: string, dto: CreateInvitationDto) {
    if (!dto.projectId && !dto.documentId) return null;
    const scope = await runInAccessContext({ ...newAccessContext(), fresh: true }, () => this.permissions.scopeFor(principal, workspaceId));
    const page = dto.documentId && await this.prisma.document.findFirst({
      where: { workspaceId, id: dto.documentId, archivedAt: null, ...LISTED_PAGE, ...visibilityWhere(scope) }, select: { projectId: true },
    });
    const projectId = page ? page.projectId : dto.projectId;
    if (!projectId || (dto.documentId && !page) || (dto.projectId && projectId !== dto.projectId)) throw new BadRequestException(t('error.auth.invitationDestination'));
    const project = await this.prisma.project.findFirst({ where: { workspaceId, id: projectId } });
    if (!project || !canSeeProject(scope, project)) throw new BadRequestException(t('error.auth.invitationDestination'));
    return projectId;
  }

  private async destination(caller: Principal, role: InvitationRole, row: WorkspaceInvitation): Promise<InvitationReviewResponse['destination']> {
    const { workspaceId, projectId, documentId } = row;
    if (!projectId) return null;
    const scope = await this.permissions.invitationScope(caller, workspaceId, role);
    const project = await this.prisma.project.findFirst({ where: { id: projectId, workspaceId } });
    if (!project || !canSeeProject(scope, project)) return null;
    if (!documentId) return { projectSlug: project.slug, documentSlug: null, title: project.name };
    const page = await this.prisma.document.findFirst({
      where: { id: documentId, projectId, workspaceId, archivedAt: null, ...LISTED_PAGE, ...visibilityWhere(scope) },
      select: { title: true, urlSlug: true },
    });
    if (!page) return null;
    return { projectSlug: project.slug, documentSlug: page.urlSlug, title: page.title };
  }
}
