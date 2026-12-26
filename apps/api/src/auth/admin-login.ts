import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { isEmail } from 'class-validator';
import { parseKey } from '../ai/secret-box.js';
import { t } from '../i18n/t.js';
import { platformAccessPolicySchema } from './platform-access-policy.js';
import { breakGlassEmails, enforcedDomainFor, passwordAllowedFor, type ConfigReader } from './password-policy.js';
import { ldapConfigOf, ldapUrlProblem } from './sso/ldap-profile.js';
import { liveIdpKinds } from './sso/live-kinds.js';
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

/** Same instance ceiling, verified domain and admin exception as password sign-in. */
export async function adminPasswordAllowed(tx: Db, config: ConfigReader, email: string): Promise<boolean> {
  if (!passwordAllowedFor(email, config)) return false;
  if (!config.get<boolean>('AUTH_SSO_ENABLED') || breakGlassEmails(config).has(email)) return true;
  const enforced = await enforcedDomainFor(tx, email);
  return !enforced || enforced.allowPasswordForAdmins;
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
        select: { provider: { select: { id: true, workspaceId: true, kind: true, config: true, secretCipher: true } } },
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
    // Check local sign-in requirements only. Never contact an IdP while holding the admin lock.
    const sso = config.get<boolean>('AUTH_SSO_ENABLED') && admin.identities.some(({ provider }) => {
      if (provider.kind === 'saml') return !!readSpKey(provider, parseKey(config.get<string>('SETTINGS_ENCRYPTION_KEY')));
      if (provider.kind === 'ldap') return !ldapUrlProblem(ldapConfigOf(provider), config.get<boolean>('AUTH_LDAP_ALLOW_INSECURE') === true);
      return provider.kind === 'oidc';
    });
    const password = !!admin.passwordHash && admin.email === admin.email.trim().toLowerCase() && isEmail(admin.email);
    if (sso || (password && await adminPasswordAllowed(tx, config, admin.email))) ids.push(admin.id);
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
