import { OnboardingRequestsService } from '../onboarding-requests.service.js';
import { hasPendingInvitation } from '../pending-invitation.js';
import { closedRegistration, unapprovedRegistration } from '../registration.js';
import { claimUnverifiedAccount } from '../account-claim.js';
import { Injectable } from '@nestjs/common';
import type { IdentityProvider, User } from '@prisma/client';
import type { SsoLoginError } from '@knowledge/contracts';
import { PrismaService } from '../../prisma/prisma.service.js';
import { currentLocale } from '../../i18n/t.js';
import { PlatformAccessPolicyService } from '../platform-access-policy.service.js';
import { registrationDecision } from '../platform-access-policy.js';
import { AuditService } from '../audit.service.js';
import type { ExternalIdentity } from './oidc-claims.js';
import { speaksFor } from './domain-proof.js';
import { presetOf } from './oidc-presets.js';
import { RoleSyncService } from './role-sync.service.js';

export type SsoLoginOutcome =
  | { ok: true; user: User; created: boolean; restricted?: boolean }
  | { ok: false; error: SsoLoginError; reason: string; userId?: string };

const domainOf = (email: string): string => email.slice(email.lastIndexOf('@') + 1);

/**
 * The single convergence point of every SSO kind (#75): given who a provider
 * says signed in, decide which account that is — or that it is none.
 *
 * 1. A known (provider, subject) identifies an admitted account even after an address change.
 * 2. Otherwise an existing account is linked by address only when the IdP
 *    vouches for the address **and** its domain is one this provider may
 *    assert. Either alone is an account takeover: an unverified `email` claim
 *    is whatever the person typed, and a verified address on a domain the
 *    provider does not own is someone else's.
 * 3. Otherwise, with JIT on and the same two conditions, a new SSO-only
 *    account (no password) is created.
 * 4. A disabled account is refused whichever way it was found.
 * 5. Memberships follow the asserted groups and the JIT default role
 *    (`RoleSyncService`), never touching a row a person set by hand.
 *
 * Sessions are not opened here: the browser trades a single-use code for one
 * (`SsoFlowService.exchange`), so the token never travels in a URL.
 */
@Injectable()
export class SsoLoginService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly roleSync: RoleSyncService,
    private readonly platform: PlatformAccessPolicyService,
    private readonly requests: OnboardingRequestsService,
  ) {}

  /** Called under SsoFlowService's provider lock, through the final role and login writes. */
  async resolve(provider: IdentityProvider, identity: ExternalIdentity): Promise<SsoLoginOutcome> {
    const found = await this.findOrCreate(provider, identity);
    if (!found.ok) return found;
    const { user } = found;
    if (user.disabledAt) return { ok: false, error: 'account-disabled', reason: 'disabled', userId: user.id };

    // An invited applicant signs in only to review the offer. Even a
    // platform-wide provider must not run JIT or group sync before consent.
    if (found.restricted) return found;
    await this.roleSync.apply({
      provider,
      userId: user.id,
      email: user.email,
      groups: identity.groups,
      groupsKnown: !identity.notes.includes('groups-overage'),
    });
    await this.prisma.userIdentity.updateMany({
      where: { providerId: provider.id, subject: identity.subject },
      data: { lastLoginAt: new Date() },
    });
    return found;
  }

  /** Recovery and invitation acceptance take this same lock before revoking credentials. */
  async lockAccount(userId: string) {
    await this.prisma.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR NO KEY UPDATE`;
    return this.prisma.user.findUnique({ where: { id: userId } });
  }

  /** The offer or the provider's domain authority can lapse before exchange. */
  async canExchange(user: User, provider: IdentityProvider) {
    const request = await unapprovedRegistration(this.prisma, user.id);
    if (!request) return true;
    if (!closedRegistration(request) || user.isAdmin || !user.emailVerifiedAt) return false;
    return await speaksFor(this.prisma, provider, domainOf(user.email)) &&
      await hasPendingInvitation(this.prisma, user.id, user.email);
  }

  private async findOrCreate(provider: IdentityProvider, identity: ExternalIdentity): Promise<SsoLoginOutcome> {
    const where = { providerId_subject: { providerId: provider.id, subject: identity.subject } };
    const linked = await this.prisma.userIdentity.findUnique({ where });
    const email = identity.email;
    const existing = !linked && email ? await this.prisma.user.findUnique({ where: { email }, select: { id: true } }) : null;
    const userId = linked?.userId ?? existing?.id;
    if (userId) {
      // Expiry takes the request lock first, as does withdrawal. Once we
      // lock the account, read both admission and the credential afresh.
      const previous = await unapprovedRegistration(this.prisma, userId);
      if (previous?.status === 'pending') await this.requests.expireIfDue(previous);
      const user = await this.lockAccount(userId);
      if (!user || user.disabledAt) return { ok: false, error: 'account-disabled', reason: 'disabled', userId };
      if (linked && (await this.prisma.userIdentity.findUnique({ where }))?.id !== linked.id) {
        return { ok: false, error: 'account-disabled', reason: 'identity revoked', userId };
      }
      const request = await unapprovedRegistration(this.prisma, userId);
      if (previous?.id !== request?.id) {
        return { ok: false, error: 'account-disabled', reason: 'registration required', userId };
      }
      if (linked && !request) return { ok: true, user, created: false };
      // A previous subject link never substitutes for proof of the current
      // address on a restricted sign-in. Only an admitted owner may link.
      if (!email || email !== user.email) return { ok: false, error: 'email-missing', reason: 'address changed', userId };
      const refusal = await this.refuseAddress(provider, identity, email);
      if (refusal) return { ...refusal, userId };
      // A platform admin passes enforced SSO as break-glass, so a provider
      // that could claim their address would hold every workspace. Never
      // linked by address (GHSA-xj6f-x636-xrx8).
      if (user.isAdmin) {
        return { ok: false, error: 'admin-link-refused', reason: 'platform admin accounts are not linked by address', userId };
      }
      if (request && (!closedRegistration(request) || !await hasPendingInvitation(this.prisma, userId, email))) {
        return { ok: false, error: 'account-disabled', reason: 'registration required', userId };
      }
      if (!request) {
        await this.prisma.userIdentity.create({
          data: { userId, providerId: provider.id, subject: identity.subject, emailAtLink: email },
        });
        void this.audit.record({
          workspaceId: provider.workspaceId,
          actor: userId,
          action: 'sso.identity_linked',
          params: { providerId: provider.id, email },
          ok: true,
          target: userId,
        });
      }
      // A provider that speaks for the domain owns an address signup never
      // proved (#1094), even if this session can only review the invitation.
      const claimed = !user.emailVerifiedAt && await claimUnverifiedAccount(this.prisma, userId);
      if (claimed) {
        void this.audit.record({
          workspaceId: provider.workspaceId,
          actor: userId,
          action: 'auth.account_claimed',
          params: { via: 'sso', providerId: provider.id },
          ok: true,
          target: userId,
        });
      }
      const owner = claimed ? await this.prisma.user.findUniqueOrThrow({ where: { id: userId } }) : user;
      return { ok: true, user: owner, created: false, restricted: !!request };
    }

    if (!email) return { ok: false, error: 'email-missing', reason: 'no email claim' };
    if (!provider.jitEnabled) return { ok: false, error: 'jit-disabled', reason: 'jit off' };
    const refusal = await this.refuseAddress(provider, identity, email);
    if (refusal) return refusal;
    // JIT and domain proof establish eligibility. Managed grants stay
    // with role sync even when public signup has a default workspace.
    const { policy } = await this.platform.read();
    const decision = registrationDecision(policy, { via: 'sso', eligible: true, emailVerified: identity.emailVerified });
    if (decision.outcome !== 'allow') return { ok: false, error: 'failed', reason: 'managed registration unavailable' };
    const user = await this.prisma.user.create({
      data: {
        email,
        displayName: (identity.displayName ?? email.slice(0, email.indexOf('@'))).slice(0, 120),
        passwordHash: null,
        // The provider vouched for it, which is what a confirmation link proves.
        emailVerifiedAt: new Date(),
        locale: currentLocale(),
        identities: { create: { providerId: provider.id, subject: identity.subject, emailAtLink: email } },
      },
    });
    void this.audit.record({
      workspaceId: provider.workspaceId,
      actor: user.id,
      action: 'sso.jit_user_created',
      params: { providerId: provider.id, email },
      ok: true,
      target: user.id,
    });
    return { ok: true, user, created: true };
  }

  /**
   * Why this provider may not speak for `email`, or null when it may. A domain
   * on the list counts only once its workspace proved it (`speaksFor`), so a
   * stored list of unproven domains stops matching at once.
   */
  private async refuseAddress(
    provider: IdentityProvider,
    identity: ExternalIdentity,
    email: string,
  ): Promise<{ ok: false; error: SsoLoginError; reason: string } | null> {
    if (!identity.emailVerified) return { ok: false, error: 'email-not-verified', reason: 'email not verified by the IdP' };
    const domain = domainOf(email);
    if (!(await speaksFor(this.prisma, provider, domain))) {
      return { ok: false, error: 'domain-not-allowed', reason: `domain ${domain} not allowed or not verified` };
    }
    // Google: the account must belong to the Workspace org, not merely carry its address.
    if (presetOf(provider.preset) === 'google' && !(identity.hostedDomain && (await speaksFor(this.prisma, provider, identity.hostedDomain)))) {
      return { ok: false, error: 'domain-not-allowed', reason: `hd ${identity.hostedDomain ?? 'missing'} not allowed` };
    }
    return null;
  }
}
