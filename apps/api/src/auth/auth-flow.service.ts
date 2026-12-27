import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  UnauthorizedException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type {
  AuthMethod,
  AuthSessionResponse,
  ForgotPasswordResponse,
  ResendVerificationResponse,
} from '@knowledge/contracts';
import { Prisma, type User, type PasswordResetToken } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { userAvatarUrl } from '../common/avatar-url.js';
import { MailProducer } from '../mail/mail.producer.js';
import { burnPasswordCheck, hashPassword, verifyPassword } from './password.js';
import type { Principal } from './principal.js';
import { SessionsService, type SessionMeta } from './sessions.service.js';
import type { Issued } from './session-cookie.js';
import { passwordAllowedFor } from './password-policy.js';
import { AuthPolicyService, type EnforcedDomain } from './auth-policy.service.js';
import { AuditService } from './audit.service.js';
import type { RequestMeta } from '../common/client-ip.js';
import { NoteSettingsService } from '../notes/note-settings.service.js';
import { PlatformAccessPolicyService } from './platform-access-policy.service.js';
import { registrationDecision, type PlatformAccessPolicy } from './platform-access-policy.js';
import { AclEventsService } from '../permissions/acl-events.service.js';
import { hashToken, mintToken } from './auth-tokens.js';
import { OnboardingRequestsService } from './onboarding-requests.service.js';
import { applicationDeadline, closedRegistration, unapprovedRegistration } from './registration.js';
import { LoginBackoff } from './login-backoff.js';
import { RateLimitedException } from '../public/public-rate-limit.js';
import { toMeResponse } from './me-response.js';
import { asLocale } from '../i18n/locale.js';
import { currentLocale, t } from '../i18n/t.js';
import type { Env } from '../config/env.js';

/** Floor between two verification mails to one person — a resend button is easy to hold down. */
const RESEND_COOLDOWN_MS = 60_000;

// Bind mailbox proof to one closed attempt and one address. A delayed
// reset must not work against a later application or after admission.
const recoveryPurpose = (id: string, email: string) => 'registration:' + id + ':' + hashToken(email);

// A verification requirement can precede either outcome. Never silently
// convert an application to an open signup (or vice versa) on a policy change.
function directSignup(policy: PlatformAccessPolicy, eligible: boolean, apply = false) {
  if (policy.registration !== (apply ? 'approval-required' : 'open')) return null;
  const decision = registrationDecision(policy, { via: 'direct', eligible, emailVerified: false });
  return decision.outcome === 'deny' ? null : decision;
}

type DefaultGrant = NonNullable<PlatformAccessPolicy['defaultMembership']>;

/** How a session is being opened, beyond who for: what the session and its audit row record. */
export interface IssueSessionOptions extends Pick<SessionMeta, 'providerId' | 'idpSessionId' | 'idpSubjectHash' | 'ttlHours'> {
  authMethod: AuthMethod;
  /** The workspace the sign-in belongs to — an SSO provider's. Null for a password sign-in. */
  workspaceId: string | null;
  via: 'login' | 'signup' | 'sso';
  application?: { justification?: string };
  /** A password got past an enforced domain (break-glass email or admin exception): said in the audit row. */
  breakGlass?: boolean;
}

/**
 * Auth flow (login / signup / password restoration) layered on Phase 5 auth.
 * Session tokens (`ks_`) are resolved by AuthGuard next to API keys (`kn_`);
 * ACLs stay exactly where they were — workspace_members via AclGuard.
 */
@Injectable()
export class AuthFlowService {
  private readonly logger = new Logger(AuthFlowService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly sessions: SessionsService,
    private readonly mail: MailProducer,
    private readonly audit: AuditService,
    private readonly policy: AuthPolicyService,
    private readonly platform: PlatformAccessPolicyService,
    private readonly requests: OnboardingRequestsService,
    // Optional so a spec that builds the service by hand needs none.
    @Optional() private readonly backoff?: LoginBackoff,
    // Optional for the same reason; the module provides it (docs/features/88 § Auth).
    @Optional() private readonly noteSettings?: NoteSettingsService,
    @Optional() private readonly aclEvents?: AclEventsService,
  ) {}

  /**
   * `debugToken` only when AUTH_ECHO_TOKENS asks for it (#1093): a dev or e2e
   * flow need not have an inbox, but a deployment that forgot NODE_ENV must
   * not hand a reset token to whoever typed the address.
   */
  private get echoTokens(): boolean {
    return this.config.get<boolean>('AUTH_ECHO_TOKENS') === true;
  }

  /** Public entry options never look up an account or expose a default tenant. */
  async signupOptions(passwordAllowed: boolean) {
    const { policy } = await this.platform.read();
    return {
      signupEnabled: directSignup(policy, passwordAllowed) !== null,
      registrationRequestEnabled: this.config.get('AUTH_MODE', { infer: true }) === 'api-key' &&
        directSignup(policy, passwordAllowed, true) !== null,
      emailVerificationRequired: policy.requireVerifiedEmail,
    };
  }

  async signup(
    email: string, displayName: string, password: string, meta?: RequestMeta,
    application?: IssueSessionOptions['application'] & { resetToken?: string },
  ): Promise<Issued<AuthSessionResponse>> {
    const eligible = !application || this.config.get('AUTH_MODE', { infer: true }) === 'api-key';
    if (!directSignup((await this.platform.read()).policy, eligible, !!application)) {
      throw new ForbiddenException(t('error.auth.signupDisabled'));
    }
    const normalized = email.trim().toLowerCase();
    // A signup is a password account: under an SSO-only ceiling it would be one nobody can use.
    if (!passwordAllowedFor(normalized, this.config)) throw new ForbiddenException(t('error.auth.passwordLoginDisabled'));
    // A verified, enforced domain signs up through its IdP (JIT), never with a password.
    const enforced = await this.passwordBlockedBy(normalized);
    if (enforced) throw this.domainRefusal(enforced);
    if (application?.resetToken) {
      return this.reapply(normalized, displayName, password, application.resetToken, application.justification, meta);
    }
    const existing = await this.prisma.user.findUnique({ where: { email: normalized } });
    if (existing) throw new ConflictException(t('error.auth.emailTaken'));

    const passwordHash = await hashPassword(password);
    // Recheck after the slow hash. The account, link and any immediate
    // grant commit together, and mail is queued only after commit (#658).
    const created = await this.prisma.withTransaction(async () => {
      const policy = await this.platform.readForWrite();
      const decision = directSignup(policy, true, !!application);
      if (!decision) throw new ForbiddenException(t('error.auth.signupDisabled'));
      const blocked = await this.passwordBlockedBy(normalized);
      if (blocked) throw this.domainRefusal(blocked);
      const user = await this.prisma.user.create({
        data: {
          email: normalized,
          displayName: displayName.trim(),
          passwordHash,
          // The language the signup form was in, so the first mail can be read.
          locale: currentLocale(),
        },
      }).catch((error: unknown) => {
        // A concurrent signup can win after the initial email lookup.
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          throw new ConflictException(t('error.auth.emailTaken'));
        }
        throw error;
      });
      await this.sendVerification(user, !application && decision.outcome === 'verify' ? policy.defaultMembership : null);
      if (application) {
        // Account, verification, first session and application must be atomic.
        return this.issueSession(user, meta, { authMethod: 'password', workspaceId: null, via: 'signup', application });
      }
      if (decision.outcome === 'allow' && decision.defaultMembership) {
        await this.enroll(user.id, decision.defaultMembership);
      }
      return user;
    });
    if ('token' in created) return created;
    return this.issueSession(created, meta, { authMethod: 'password', workspaceId: null, via: 'signup' });
  }

  private async enroll(userId: string, grant: DefaultGrant): Promise<void> {
    const { workspaceId, role } = grant;
    const target = await this.prisma.workspace.findUnique({ where: { id: workspaceId, deletedAt: null }, select: { id: true } });
    if (!target) return;
    await this.prisma.workspaceMember.upsert({
      where: { workspaceId_userId: { workspaceId, userId } },
      update: {},
      create: { workspaceId, userId, role },
    });
    this.aclEvents?.permissionsChanged(workspaceId, [userId]);
  }

  /** Only the transaction that first proves the address may finish a signup. */
  private async finishEnrollment(userId: string, email: string, policy: PlatformAccessPolicy): Promise<void> {
    const decision = registrationDecision(policy, { via: 'direct', eligible: true, emailVerified: true });
    if (decision.outcome !== 'allow' || !decision.defaultMembership) return;
    if (!passwordAllowedFor(email, this.config) || await this.passwordBlockedBy(email)) return;
    // Claim the original grant once, even when proof came from a resend or
    // password reset. A concurrent manual or managed grant cancels it in SQL.
    const { workspaceId, role } = decision.defaultMembership;
    const claimed = await this.prisma.emailVerificationToken.updateMany({
      where: {
        userId, email, pendingWorkspaceId: workspaceId, pendingRole: role,
        user: {
          disabledAt: null, email, isAdmin: false, identities: { none: {} }, scimRecords: { none: {} },
          memberships: { none: {} }, passwordResets: { none: { purpose: 'invite' } },
        },
      },
      data: { pendingWorkspaceId: null, pendingRole: null },
    });
    if (claimed.count) await this.enroll(userId, decision.defaultMembership);
  }

  async login(email: string, password: string, meta?: RequestMeta): Promise<Issued<AuthSessionResponse>> {
    const normalized = email.trim().toLowerCase();
    // Before anything is looked up: a guess in the wait costs nothing and says nothing.
    const wait = meta && this.backoff ? await this.backoff.retryAfter(normalized, meta.ip) : 0;
    if (wait > 0) throw new RateLimitedException(t('error.auth.rateLimited'), wait, 'login-backoff');
    // The ceiling is instance-wide, so saying so reveals nothing about the account.
    if (!passwordAllowedFor(normalized, this.config)) {
      this.recordFailure(normalized, 'password-login-disabled', meta);
      throw new ForbiddenException(t('error.auth.passwordLoginDisabled'));
    }
    // A verified, enforced domain (#75 phase 4) is domain-wide too.
    const domain = await this.policy.enforcedDomainFor(normalized);
    const breakGlass = domain !== null || this.config.get<boolean>('AUTH_PASSWORD_LOGIN_ENABLED') === false;
    const enforced = domain && !this.policy.isBreakGlass(normalized) ? domain : null;
    // No admin exception on this domain: refused before any password is looked at.
    if (enforced && !enforced.allowPasswordForAdmins) {
      this.recordFailure(normalized, 'sso-required-for-domain', meta);
      throw this.domainRefusal(enforced);
    }
    const user = await this.prisma.user.findUnique({ where: { email: normalized } });
    if (!user?.passwordHash) await burnPasswordCheck(password);
    const reason = !user
      ? 'unknown-email'
      : !user.passwordHash
        ? 'no-password'
        : // #1143: checked before the account state, so a disabled account
          // spends the same scrypt a wrong password does.
          !(await verifyPassword(password, user.passwordHash))
          ? 'wrong-password'
          : user.disabledAt
            ? 'disabled'
            : null;
    // With the admin exception on, the refusal is the same 403 for a wrong
    // password, an unknown address and a non-admin — so the answer never says
    // which addresses belong to an admin. Only the right admin password passes.
    if (enforced && (reason || !user?.isAdmin)) {
      this.recordFailure(normalized, reason ? `sso-required-for-domain:${reason}` : 'sso-required-for-domain', meta, user?.id);
      throw this.domainRefusal(enforced);
    }
    // Uniform failure: never reveal whether the email, password, or account state is wrong.
    // The reason goes to the audit trail only, which a platform admin reads.
    if (reason || !user) {
      this.recordFailure(normalized, reason ?? 'unknown-email', meta, user?.id);
      if (meta) await this.backoff?.failed(normalized, meta.ip);
      throw new UnauthorizedException(t('error.auth.invalidCredentials'));
    }
    await this.backoff?.cleared(normalized, meta?.ip);
    return this.issueSession(user, meta, {
      authMethod: 'password',
      workspaceId: domain?.workspaceId ?? null,
      via: 'login',
      // A password past an SSO-only ceiling or an enforced domain: someone used the way back in.
      ...(breakGlass ? { breakGlass: true } : {}),
    });
  }

  /**
   * The enforced domain that refuses `email` a password, or null (#75 phase 4).
   * AUTH_BREAK_GLASS_EMAILS passes; the admin exception is the caller's to
   * judge, because it needs the password first.
   */
  private async passwordBlockedBy(email: string): Promise<EnforcedDomain | null> {
    const enforced = await this.policy.enforcedDomainFor(email);
    return enforced && !this.policy.isBreakGlass(email) ? enforced : null;
  }

  /** Domain-wide, so it reveals nothing about the account; `providerId` is where to send the person. */
  private domainRefusal(enforced: EnforcedDomain): ForbiddenException {
    return new ForbiddenException({
      statusCode: HttpStatus.FORBIDDEN,
      message: t('error.auth.ssoRequiredForDomain', { domain: enforced.domain }),
      reason: 'ssoRequiredForDomain',
      domain: enforced.domain,
      providerId: enforced.providerId,
    });
  }

  private recordFailure(email: string, error: string, meta: RequestMeta | undefined, target?: string): void {
    void this.audit.record({
      workspaceId: null,
      actor: 'anonymous',
      action: 'auth.login_failed',
      params: { method: 'password', email: email.slice(0, 320) },
      ok: false,
      error,
      ip: meta?.ip,
      target: target ?? null,
    });
  }

  async logout(principal: Principal, meta?: RequestMeta): Promise<void> {
    if (!principal.sessionId) return;
    await this.sessions.revoke(principal.sessionId);
    void this.audit.record({
      workspaceId: null,
      actor: principal.userId,
      action: 'auth.logout',
      params: { sessionId: principal.sessionId },
      ok: true,
      ip: meta?.ip,
      target: principal.userId,
    });
  }

  async forgotPassword(email: string): Promise<ForgotPasswordResponse> {
    const normalized = email.trim().toLowerCase();
    // A reset link for a password that cannot be used would only be a way to mint one.
    if (!passwordAllowedFor(normalized, this.config)) return { ok: true };
    const enforced = await this.passwordBlockedBy(normalized);
    const user = await this.prisma.user.findUnique({ where: { email: normalized } });
    if (!user || user.disabledAt) return { ok: true }; // no account enumeration
    let application = await unapprovedRegistration(this.prisma, user.id);
    if (application?.status === 'pending' && application.expiresAt <= new Date()) {
      await this.requests.expireIfDue(application);
      application = await unapprovedRegistration(this.prisma, user.id);
    }
    if (application && !closedRegistration(application)) return { ok: true };
    // An enforced domain mints no reset link, except for the admin its exception lets in.
    if (enforced && !(enforced.allowPasswordForAdmins && user.isAdmin)) return { ok: true };

    const purpose = application ? recoveryPurpose(application.id, normalized) : 'reset';
    const { token, tokenHash } = mintToken('kr_');
    const ttlMin = this.config.get('AUTH_RESET_TTL_MIN', { infer: true });
    // Opportunistic cleanup, as sessions do: an expired link is refused anyway.
    await this.prisma.passwordResetToken.deleteMany({ where: { expiresAt: { lt: new Date() } } });
    await this.prisma.passwordResetToken.create({
      data: { userId: user.id, tokenHash, purpose, expiresAt: new Date(Date.now() + ttlMin * 60_000) },
    });
    // Queued, never sent inline: the response takes the same time whether or
    // not the account exists. The link itself is not logged here — under
    // MAIL_TRANSPORT=log the worker prints the whole message, and under smtp a
    // reset link in a log file is a credential in a log file.
    await this.mail.enqueue({ template: 'password-reset', userId: user.id, token });
    this.logger.log(`Password reset requested for user ${user.id}`);
    return this.echoTokens ? { ok: true, debugToken: token } : { ok: true };
  }

  // Verification, reset, managed claims and membership grants take the user
  // lock before touching a pending enrollment or spending a link. Otherwise
  // the original and a resend can each hold a row the other needs.
  private async lockEnrollment(userId: string): Promise<PlatformAccessPolicy> {
    // Administrator recovery locks the policy row before the account too.
    const policy = await this.platform.readForWrite();
    await this.prisma.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR NO KEY UPDATE`;
    return policy;
  }

  private async resetLink(token: string) {
    const reset = await this.prisma.passwordResetToken.findUnique({ where: { tokenHash: hashToken(token) } });
    if (!reset || reset.usedAt || reset.expiresAt <= new Date()) throw new BadRequestException(t('error.auth.invalidResetToken'));
    return reset;
  }

  /** Under the user lock. A repeat application consumes the proof in the
   * same commit as the new password, restricted session and opening event. */
  private async reapply(email: string, name: string, password: string, token: string, justification?: string, meta?: RequestMeta) {
    const reset = await this.resetLink(token);
    const passwordHash = await hashPassword(password);
    const issued = await this.prisma.withTransaction(async () => {
      const policy = await this.lockEnrollment(reset.userId);
      if (!directSignup(policy, true, true)) throw new ForbiddenException(t('error.auth.signupDisabled'));
      const user = await this.spendReset(reset, passwordHash, policy, { email, displayName: name.trim() });
      return this.issueSession(user, meta, { authMethod: 'password', workspaceId: null, via: 'signup', application: { justification } });
    });
    await this.backoff?.cleared(email);
    return issued;
  }

  async resetPassword(token: string, password: string): Promise<void> {
    const reset = await this.resetLink(token);
    const passwordHash = await hashPassword(password);
    const owner = await this.prisma.withTransaction(async () => {
      const policy = await this.lockEnrollment(reset.userId);
      return this.spendReset(reset, passwordHash, policy);
    });
    await this.backoff?.cleared(owner.email);
  }

  /** A reset proves an address, never admission. Only a link mailed for
   * this closed request may reclaim its account, even after policy changes. */
  private async spendReset(
    reset: PasswordResetToken, passwordHash: string, policy: PlatformAccessPolicy,
    reapply?: { email: string; displayName: string },
  ) {
    const { userId } = reset;
    const application = await unapprovedRegistration(this.prisma, userId);
    if (application) {
      const owner = await this.prisma.user.findUnique({ where: { id: userId } });
      if (!closedRegistration(application) || !owner || owner.disabledAt || owner.isAdmin ||
          (reapply && owner.email !== reapply.email) || reset.purpose !== recoveryPurpose(application.id, owner.email) ||
          !passwordAllowedFor(owner.email, this.config) || await this.passwordBlockedBy(owner.email)) {
        throw new BadRequestException(t('error.auth.invalidResetToken'));
      }
    } else if (reapply || reset.purpose.startsWith('registration:')) {
      throw new BadRequestException(t('error.auth.invalidResetToken'));
    }
    const now = new Date();
    const spent = await this.prisma.passwordResetToken.updateMany({
      where: { id: reset.id, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    });
    if (!spent.count) throw new BadRequestException(t('error.auth.invalidResetToken'));
    const user = await this.prisma.user.update({ where: { id: userId }, data: { passwordHash, displayName: reapply?.displayName } });
    const verified = await this.prisma.user.updateMany({ where: { id: userId, emailVerifiedAt: null }, data: { emailVerifiedAt: now } });
    if (application) {
      await this.revokeApplicantCredentials(userId);
    } else {
      await this.prisma.passwordResetToken.updateMany({ where: { userId, usedAt: null }, data: { usedAt: now } });
      if (verified.count && reset.purpose === 'reset') await this.finishEnrollment(userId, user.email, policy);
      await this.sessions.revokeAllForUser(userId);
    }
    if (reset.purpose !== 'invite') this.prisma.onCommit(() => this.mail.enqueue({ template: 'password-changed', userId }));
    return user;
  }

  /** Called under the account lock after replacing or clearing the original
   * password. Only invitation acceptance keeps the confirming session. */
  async revokeApplicantCredentials(userId: string, keepSessionId?: string) {
    const now = new Date();
    await this.sessions.revokeAllForUser(userId, keepSessionId);
    // An earlier applicant may have linked a subject. Also withdraw grants
    // already spent by an exchange that is still waiting on the account lock.
    await this.prisma.userIdentity.deleteMany({ where: { userId } });
    await this.prisma.ssoAuthRequest.updateMany({ where: { userId }, data: { userId: null, exchangeCodeHash: null } });
    await this.prisma.apiKey.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } });
    await this.prisma.passwordResetToken.updateMany({ where: { userId, usedAt: null }, data: { usedAt: now } });
    await this.prisma.emailVerificationToken.updateMany({ where: { userId, usedAt: null }, data: { usedAt: now } });
  }

  async changePassword(principal: Principal, currentPassword: string, newPassword: string): Promise<void> {
    if (principal.mode === 'dev') throw new BadRequestException(t('error.auth.noPasswordInDevMode'));
    const user = await this.prisma.user.findUnique({ where: { id: principal.userId } });
    if (!user?.passwordHash || !(await verifyPassword(currentPassword, user.passwordHash))) {
      throw new UnauthorizedException(t('error.auth.currentPasswordIncorrect'));
    }
    const passwordHash = await hashPassword(newPassword);
    // One commit (#656): once the hash lands the old password no longer proves anything, so a retry cannot redo the revoke.
    await this.prisma.withTransaction(async () => {
      // A recovery or reset may have replaced the credential during scrypt.
      const changed = await this.prisma.user.updateMany({
        where: { id: user.id, passwordHash: user.passwordHash, disabledAt: null }, data: { passwordHash },
      });
      if (!changed.count) throw new UnauthorizedException(t('error.auth.currentPasswordIncorrect'));
      await this.sessions.revokeAllForUser(user.id, principal.sessionId);
      this.prisma.onCommit(() => this.mail.enqueue({ template: 'password-changed', userId: user.id }));
    });
  }

  /**
   * Redeem a `kv_` link (docs/features/41). The token proves the address it
   * was sent to, so it verifies only while that is still the account's
   * address. One guarded update per row: a double click spends it once.
   */
  async verifyEmail(token: string): Promise<void> {
    const row = await this.prisma.emailVerificationToken.findUnique({
      where: { tokenHash: hashToken(token) },
      include: { user: true },
    });
    if (!row || row.expiresAt < new Date() || row.user.email !== row.email || row.user.disabledAt) {
      throw new BadRequestException(t('error.auth.invalidVerifyToken'));
    }
    // The spent token and the verified address commit together (#658), or a
    // failure between them burns the link and leaves the address unverified.
    await this.prisma.withTransaction(async () => {
      const policy = await this.lockEnrollment(row.userId);
      const now = new Date();
      const spent = await this.prisma.emailVerificationToken.updateMany({
        where: { id: row.id, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });
      // Already used: fine if it already verified (the second tab of a double
      // click), refused otherwise.
      if (spent.count === 0 && !row.user.emailVerifiedAt) {
        throw new BadRequestException(t('error.auth.invalidVerifyToken'));
      }
      const verified = await this.prisma.user.updateMany({
        where: { id: row.userId, email: row.email, disabledAt: null, emailVerifiedAt: null },
        data: { emailVerifiedAt: now },
      });
      if (verified.count) await this.finishEnrollment(row.userId, row.email, policy);
    });
  }

  async resendVerification(principal: Principal): Promise<ResendVerificationResponse> {
    if (principal.mode === 'dev') throw new BadRequestException(t('error.auth.noVerifyInDevMode'));
    const user = await this.prisma.user.findUnique({ where: { id: principal.userId } });
    if (!user) throw new UnauthorizedException(t('error.auth.invalidSession'));
    if (user.emailVerifiedAt) return { ok: true, alreadyVerified: true };

    const last = await this.prisma.emailVerificationToken.findFirst({
      where: { userId: user.id },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    if (last && Date.now() - last.createdAt.getTime() < RESEND_COOLDOWN_MS) {
      throw new HttpException(
        { statusCode: HttpStatus.TOO_MANY_REQUESTS, message: t('error.auth.verifyTooSoon') },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const token = await this.sendVerification(user);
    return this.echoTokens ? { ok: true, alreadyVerified: false, debugToken: token } : { ok: true, alreadyVerified: false };
  }

  private async sendVerification(user: User, pending: DefaultGrant | null = null): Promise<string> {
    const { token, tokenHash } = mintToken('kv_');
    const hours = this.config.get('AUTH_VERIFY_TTL_HOURS', { infer: true });
    await this.prisma.emailVerificationToken.create({
      data: {
        pendingWorkspaceId: pending?.workspaceId, pendingRole: pending?.role,
        userId: user.id, email: user.email, tokenHash, expiresAt: new Date(Date.now() + hours * 3_600_000),
      },
    });
    // Post-commit: `signup` calls this inside its boundary, and a mail for a
    // token that rolled back would carry a dead link. Never throws either way.
    this.prisma.onCommit(() => this.mail.enqueue({ template: 'verify-email', userId: user.id, token }));
    return token;
  }

  /**
   * Session + MeResponse for every way of signing in — password, signup, SSO
   * (#75). A signup is its first sign-in, and audited as one. An SSO sign-in
   * is audited under its provider's workspace, so that workspace's admins see it.
   */
  async issueSession(verified: User, meta: RequestMeta | undefined, opts: IssueSessionOptions): Promise<Issued<AuthSessionResponse>> {
    const { policy } = await this.platform.read();
    const sessionMeta: SessionMeta = {
      authMethod: opts.authMethod,
      ip: meta?.ip,
      userAgent: meta?.userAgent,
    };
    if (opts.providerId) sessionMeta.providerId = opts.providerId;
    if (opts.idpSessionId) sessionMeta.idpSessionId = opts.idpSessionId;
    if (opts.idpSubjectHash) sessionMeta.idpSubjectHash = opts.idpSubjectHash;
    if (opts.ttlHours) sessionMeta.ttlHours = opts.ttlHours;
    const create = async (user: User) => {
      const { token, session } = await this.sessions.create(user.id, sessionMeta);
      // Observe restrictions while the password lock still protects this
      // session. A later recovery can revoke it before the response is built.
      const registration = opts.application ? null : await unapprovedRegistration(this.prisma, user.id);
      return { user, token, session, registration };
    };
    const issuePassword = async () => {
      // A reset or ownership claim changes this row before revoking sessions.
      // Hold it through insertion so either we see the change or they revoke us.
      // Leave foreign-key checks free for other session issuers that already
      // hold rows from expired-session cleanup.
      const [locked] = await this.prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM users WHERE id = ${verified.id}::uuid FOR NO KEY UPDATE`;
      if (!locked) return null;
      const current = await this.prisma.user.findUnique({ where: { id: locked.id } });
      if (!current?.passwordHash || current.passwordHash !== verified.passwordHash) return null;
      if (current.disabledAt || current.email !== verified.email) return null;
      if (!passwordAllowedFor(current.email, this.config)) throw new ForbiddenException(t('error.auth.passwordLoginDisabled'));
      const enforced = await this.passwordBlockedBy(current.email);
      if (enforced && !(opts.via === 'login' && enforced.allowPasswordForAdmins && current.isAdmin)) {
        throw this.domainRefusal(enforced);
      }
      return create(current);
    };
    const issued = opts.authMethod === 'password' ? await this.prisma.withTransaction(issuePassword) : await create(verified);
    if (!issued) {
      this.recordFailure(verified.email, 'stale-credentials', meta, verified.id);
      throw new UnauthorizedException(t('error.auth.invalidCredentials'));
    }
    const { user, token, session } = issued;
    // A returning owner may go straight from login to invitation review.
    // Settle expiry outside the password lock, in lifecycle lock order.
    if (opts.via === 'login' && issued.registration?.status === 'pending') {
      await this.requests.expireIfDue(issued.registration);
    }
    void this.audit.record({
      workspaceId: opts.workspaceId,
      actor: user.id,
      action: 'auth.login',
      params: {
        method: opts.authMethod,
        via: opts.via,
        sessionId: session.id,
        ...(opts.providerId ? { providerId: opts.providerId } : {}),
        ...(opts.breakGlass ? { breakGlass: true } : {}),
      },
      ok: true,
      ip: meta?.ip,
      target: user.id,
    });
    const principal: Principal = {
      userId: user.id,
      email: user.email,
      displayName: user.displayName,
      avatarUrl: userAvatarUrl(user),
      mode: 'session',
      isAdmin: user.isAdmin,
      locale: asLocale(user.locale),
      emailVerified: user.emailVerifiedAt !== null,
      sessionId: session.id,
      authMethod: opts.authMethod,
    };
    const application = opts.application
      ? await this.requests.submit(principal, { kind: 'registration' }, applicationDeadline(), opts.application.justification)
      : issued.registration;
    if (application) {
      const me = toMeResponse({ ...principal, isAdmin: false }, [], policy, false);
      return { token, expiresAt: session.expiresAt.toISOString(), registrationRequestId: application.id, me: { ...me, canCreateWorkspace: false, canRequestWorkspace: false } };
    }
    const memberships = await this.prisma.workspaceMember.findMany({ where: { userId: user.id, workspace: { deletedAt: null } } });
    const me = toMeResponse(
      principal,
      memberships,
      policy,
      // Both switches read on execution: a sign-in is the moment a client learns
      // whether notes exist for it, so the answer cannot be cached on the session.
      (await this.noteSettings?.availableFor(principal)) ?? false,
    );
    return { token, expiresAt: session.expiresAt.toISOString(), me };
  }
}
