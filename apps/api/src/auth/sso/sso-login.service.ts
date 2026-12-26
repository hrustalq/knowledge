import { claimUnverifiedAccount } from '../account-claim.js';
import { Injectable } from '@nestjs/common';
import { Prisma, type IdentityProvider, type User } from '@prisma/client';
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
  | { ok: true; user: User; created: boolean }
  | { ok: false; error: SsoLoginError; reason: string; userId?: string };

const domainOf = (email: string): string => email.slice(email.lastIndexOf('@') + 1);

/**
 * The single convergence point of every SSO kind (#75): given who a provider
 * says signed in, decide which account that is — or that it is none.
 *
 * 1. A known (provider, subject) is that account, whatever the address now says.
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
  ) {}

  async resolve(provider: IdentityProvider, identity: ExternalIdentity): Promise<SsoLoginOutcome> {
    const found = await this.findOrCreate(provider, identity);
    if (!found.ok) return found;
    const { user, created } = found;
    if (user.disabledAt) return { ok: false, error: 'account-disabled', reason: 'disabled', userId: user.id };

    await this.roleSync.apply({
      provider,
      userId: user.id,
      groups: identity.groups,
      groupsKnown: !identity.notes.includes('groups-overage'),
    });
    await this.prisma.userIdentity.updateMany({
      where: { providerId: provider.id, subject: identity.subject },
      data: { lastLoginAt: new Date() },
    });
    return { ok: true, user, created };
  }

  private async findOrCreate(
    provider: IdentityProvider,
    identity: ExternalIdentity,
    retried = false,
  ): Promise<SsoLoginOutcome> {
    const linked = await this.prisma.userIdentity.findUnique({
      where: { providerId_subject: { providerId: provider.id, subject: identity.subject } },
      include: { user: true },
    });
    if (linked) return { ok: true, user: linked.user, created: false };

    if (!identity.email) return { ok: false, error: 'email-missing', reason: 'no email claim' };
    const email = identity.email;
    const refusal = await this.refuseAddress(provider, identity, email);
    const existing = await this.prisma.user.findUnique({ where: { email } });

    try {
      if (existing) {
        if (refusal) return { ...refusal, userId: existing.id };
        if (existing.disabledAt) return { ok: false, error: 'account-disabled', reason: 'disabled', userId: existing.id };
        // A platform admin passes enforced SSO as break-glass, so a provider
        // that could claim their address would hold every workspace. Never
        // linked by address; they sign in with their password
        // (GHSA-xj6f-x636-xrx8).
        if (existing.isAdmin) {
          return { ok: false, error: 'admin-link-refused', reason: 'platform admin accounts are not linked by address', userId: existing.id };
        }
        // The link and the claim commit together: a provider that speaks for
        // the domain now owns an address signup never proved (#1094).
        const claimed = await this.prisma.withTransaction(async () => {
          await this.prisma.userIdentity.create({
            data: { userId: existing.id, providerId: provider.id, subject: identity.subject, emailAtLink: email },
          });
          return existing.emailVerifiedAt ? false : claimUnverifiedAccount(this.prisma, existing.id);
        });
        if (claimed) {
          void this.audit.record({
            workspaceId: provider.workspaceId,
            actor: existing.id,
            action: 'auth.account_claimed',
            params: { via: 'sso', providerId: provider.id },
            ok: true,
            target: existing.id,
          });
        }
        void this.audit.record({
          workspaceId: provider.workspaceId,
          actor: existing.id,
          action: 'sso.identity_linked',
          params: { providerId: provider.id, email },
          ok: true,
          target: existing.id,
        });
        // LDAP opens the session directly from this result. A successful
        // claim verified the address and removed the old password in storage.
        const user = claimed ? await this.prisma.user.findUniqueOrThrow({ where: { id: existing.id } }) : existing;
        return { ok: true, user, created: false };
      }

      if (!provider.jitEnabled) return { ok: false, error: 'jit-disabled', reason: 'jit off' };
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
    } catch (e) {
      // Two first sign-ins racing: the loser's insert hits a unique index, and
      // the winner's row is now there to be found.
      if (!retried && e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        return this.findOrCreate(provider, identity, true);
      }
      throw e;
    }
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
