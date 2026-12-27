import type { Prisma } from '@prisma/client';

/** Only the key reader shared by typed and untyped ConfigService instances. */
export type ConfigReader = { get<T>(key: string): T | undefined };

/**
 * Whether `email` may sign in with a password at all (#75).
 *
 * AUTH_PASSWORD_LOGIN_ENABLED is an instance ceiling; AUTH_BREAK_GLASS_EMAILS
 * is the way past it when the identity provider is down — and the only one,
 * so an SSO-only install is never one IdP outage from being locked out.
 * One predicate for login, signup, forgot-password and the login page's
 * discovery, so they cannot disagree about who sees a password field.
 */
export function passwordAllowedFor(email: string, config: ConfigReader): boolean {
  if (config.get<boolean>('AUTH_PASSWORD_LOGIN_ENABLED') !== false) return true;
  return breakGlassEmails(config).has(email.trim().toLowerCase());
}

export function breakGlassEmails(config: ConfigReader): Set<string> {
  const raw = config.get<string>('AUTH_BREAK_GLASS_EMAILS') ?? '';
  return new Set(
    raw
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );
}

/** A verified, enforced domain an address belongs to — and what its workspace allows past it. */
export interface EnforcedDomain {
  domain: string;
  workspaceId: string;
  providerId: string | null;
  allowPasswordForAdmins: boolean;
}

/** Shared by normal sign-in and the check that an administrator can still sign in. */
export async function enforcedDomainFor(db: Prisma.TransactionClient, email: string): Promise<EnforcedDomain | null> {
  const normalized = email.trim().toLowerCase();
  const at = normalized.lastIndexOf('@');
  if (at < 0) return null;
  const row = await db.ssoDomain.findUnique({ where: { domain: normalized.slice(at + 1) } });
  if (!row?.enforced || !row.verifiedAt) return null;
  const settings = await db.workspaceSettings.findUnique({
    where: { workspaceId: row.workspaceId },
    select: { allowPasswordForAdmins: true },
  });
  return {
    domain: row.domain,
    workspaceId: row.workspaceId,
    providerId: row.providerId,
    allowPasswordForAdmins: settings?.allowPasswordForAdmins === true,
  };
}
