import { ConflictException } from '@nestjs/common';
import type { IdentityProvider, Prisma } from '@prisma/client';
import { isEmail } from 'class-validator';
import { parseKey } from '../ai/secret-box.js';
import { isPrivateAddress } from '../common/safe-url.js';
import { unapprovedRegistration } from './registration.js';
import { t } from '../i18n/t.js';
import { platformAccessPolicySchema } from './platform-access-policy.js';
import { breakGlassEmails, enforcedDomainFor, passwordAllowedFor, type ConfigReader } from './password-policy.js';
import { offeredForDomain } from './sso/domain-proof.js';
import { ldapConfigOf, ldapUrlProblem } from './sso/ldap-profile.js';
import { liveIdpKinds } from './sso/live-kinds.js';
import { OIDC_PRESETS, oidcConfigOf, presetOf } from './sso/oidc-presets.js';
import { readSpKey } from './sso/saml-cert.js';

type Db = Prisma.TransactionClient;

/**
 * Serialize changes that can remove a console login, including changes made
 * through different workspaces. Take the lock BEFORE reading the candidates:
 * at READ COMMITTED a waiter then sees the previous writer's commit.
 */
export async function lockAdminLogins(tx: Db): Promise<void> {
  await tx.$executeRaw`SELECT id FROM platform_access_policy WHERE id = 1 FOR UPDATE`;
}

// The login form uses a native email field before LoginDto validates the submission.
export function browserLoginEmail(email: string): boolean {
  return /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+$/i.test(email) && isEmail(email);
}

/** Same instance ceiling, verified domain and admin exception as password sign-in. */
export async function adminPasswordAllowed(tx: Db, config: ConfigReader, email: string): Promise<boolean> {
  if (!browserLoginEmail(email) || !passwordAllowedFor(email, config)) return false;
  if (!config.get<boolean>('AUTH_SSO_ENABLED') || breakGlassEmails(config).has(email)) return true;
  const enforced = await enforcedDomainFor(tx, email);
  return !enforced || enforced.allowPasswordForAdmins;
}

const loginProvider = {
  id: true, workspaceId: true, kind: true, preset: true, config: true, secretCipher: true,
  showOnLogin: true, platformWide: true, allowedDomains: true,
} as const;

// A linked redirect provider can be opened directly. LDAP needs the credentials
// form behind a platform-wide button or a provider found by email discovery.
// A workspace button already requires a member session or a live invitation.
async function usableProvider(tx: Db, config: ConfigReader, email: string, provider: Pick<IdentityProvider, keyof typeof loginProvider>) {
  if (provider.kind === 'saml') return !!readSpKey(provider, parseKey(config.get<string>('SETTINGS_ENCRYPTION_KEY')));
  if (provider.kind === 'oidc') {
    // Enforce locally knowable discovery restrictions without resolving
    // names or contacting any issuer while the policy row is locked.
    const { issuer, clientId } = oidcConfigOf(provider);
    const url = URL.parse(OIDC_PRESETS[presetOf(provider.preset)].issuer ?? issuer);
    if (!clientId || !url || url.username || url.password) return false;
    if (config.get<boolean>('AUTH_SSO_ALLOW_PRIVATE_URLS')) return url.protocol === 'https:' || url.protocol === 'http:';
    const host = url.hostname.replace(/^\[|\]$|\.$/g, '');
    return url.protocol === 'https:' && host !== 'localhost' && !host.endsWith('.localhost') && !isPrivateAddress(host);
  }
  if (provider.kind !== 'ldap') return false;
  if (ldapUrlProblem(ldapConfigOf(provider), config.get<boolean>('AUTH_LDAP_ALLOW_INSECURE') === true)) return false;
  if (provider.platformWide && provider.showOnLogin) return true;
  if (!browserLoginEmail(email)) return false;
  const domain = email.slice(email.lastIndexOf('@') + 1).toLowerCase();
  return offeredForDomain(tx, provider, domain, await enforcedDomainFor(tx, email));
}

/** Sessions, API keys, unclaimed invitations and unlinked providers cannot sign into the console. */
export async function workingAdminIds(tx: Db, config: ConfigReader, limit: number): Promise<string[]> {
  if (config.get<string>('AUTH_MODE') !== 'api-key') return [];
  const admins = await tx.user.findMany({
    where: { isAdmin: true, disabledAt: null },
    select: {
      id: true, email: true, emailVerifiedAt: true, passwordHash: true,
      identities: {
        where: { provider: { enabled: true, kind: { in: liveIdpKinds(config) } } },
        select: { provider: { select: loginProvider } },
      },
    },
  });
  if (!admins.length) return [];
  const { policy, revision } = await tx.platformAccessPolicy.findUniqueOrThrow({ where: { id: 1 } });
  // A CLI can run before the first API startup has imported the policy.
  const verifiedOnly = revision === 0
    ? config.get<boolean>('AUTH_REQUIRE_VERIFIED_EMAIL') === true
    : platformAccessPolicySchema.parse(policy).requireVerifiedEmail;
  const ids: string[] = [];
  for (const admin of admins) {
    if (verifiedOnly && !admin.emailVerifiedAt) continue;
    if (await unapprovedRegistration(tx, admin.id)) continue;
    const password = !!admin.passwordHash && admin.email === admin.email.trim().toLowerCase();
    if (password && await adminPasswordAllowed(tx, config, admin.email)) {
      ids.push(admin.id);
    } else if (config.get<boolean>('AUTH_SSO_ENABLED')) {
      for (const { provider } of admin.identities) {
        if (await usableProvider(tx, config, admin.email, provider)) {
          ids.push(admin.id);
          break;
        }
      }
    }
    if (ids.length === limit) break;
  }
  return ids;
}

/** Inside the caller's transaction. Allow repairs on an already locked-out installation. */
export async function preserveAdminLogin<T>(tx: Db, config: ConfigReader, change: () => Promise<T>): Promise<T> {
  if (config.get<string>('AUTH_MODE') !== 'api-key') return change();
  await lockAdminLogins(tx);
  const [previous] = await workingAdminIds(tx, config, 1);
  const result = await change();
  if (previous && !(await workingAdminIds(tx, config, 1)).length) {
    throw new ConflictException({ statusCode: 409, reason: 'lastAdminLogin', message: t('error.user.lastAdminLogin') });
  }
  return result;
}
