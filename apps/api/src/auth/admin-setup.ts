import { GoneException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { AdminSetupPreview } from '@knowledge/contracts';
import type { Prisma } from '@prisma/client';
import { unapprovedRegistration } from './registration.js';
import { t } from '../i18n/t.js';
import { adminPasswordAllowed, browserLoginEmail, lockAdminLogins } from './admin-login.js';
import { writeRequiredAudit } from './audit.service.js';
import { hashToken, mintToken } from './auth-tokens.js';

type Db = Prisma.TransactionClient;
const TTL_MS = 15 * 60_000;

/** A setup link never promotes an existing account. Recovery never restores a revoked role or a disabled account. */
async function target(tx: Db, config: ConfigService, email: string) {
  if (config.get('AUTH_MODE') !== 'api-key' || !(await adminPasswordAllowed(tx, config, email))) return null;
  // Legacy bootstrap kept the operator's casing. Match literally (even
  // for "_" or "%" in the address), refusing any ambiguous ownership.
  // During redemption hold the account through normalization and revocation.
  const [user, other] = await tx.$queryRaw<{ id: string; isAdmin: boolean; disabledAt: Date | null }[]>`
    SELECT id, is_admin AS "isAdmin", disabled_at AS "disabledAt" FROM users
    WHERE lower(email) = ${email} ORDER BY id LIMIT 2 FOR UPDATE`;
  if (other) return null;
  if (user) {
    if (!user.isAdmin || user.disabledAt || await unapprovedRegistration(tx, user.id)) return null;
    return { mode: 'recovery', userId: user.id } as const;
  }
  // A legacy admin flag on an applicant cannot be used for recovery.
  // An admitted admin still blocks setup even if their login needs repair.
  const admins = await tx.user.findMany({ where: { isAdmin: true, disabledAt: null }, select: { id: true } });
  for (const admin of admins) if (!(await unapprovedRegistration(tx, admin.id))) return null;
  return { mode: 'setup', userId: null } as const;
}

/** Server CLI only. The operator vouches for this one address. Never log the returned URL. */
export async function issueAdminLink(tx: Db, config: ConfigService, raw: string): Promise<string> {
  const email = raw.trim().toLowerCase();
  if (!browserLoginEmail(email)) throw new Error('Expected --email <administrator email> accepted by the browser login form');
  const url = new URL('/admin/setup', config.getOrThrow<string>('WEB_BASE_URL'));
  if (url.username || url.password || (url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new Error('Set WEB_BASE_URL to the public HTTPS origin (HTTP only on localhost).');
  }
  await lockAdminLogins(tx);
  const account = await target(tx, config, email);
  if (!account) throw new Error('Use an enabled administrator address or an unused address for first setup. Check AUTH_MODE and password/SSO policy.');
  const { token, tokenHash } = mintToken('ka_');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + TTL_MS);
  await tx.adminSetupLink.updateMany({
    where: { usedAt: null, revokedAt: null, expiresAt: { gt: now } }, data: { revokedAt: now },
  });
  await tx.adminSetupLink.create({ data: { tokenHash, email, userId: account.userId, expiresAt } });
  await writeRequiredAudit(tx, {
    workspaceId: null, ok: true,
    actor: 'server-operator', action: 'auth.admin_link_issued', target: account.userId ?? email,
    params: { mode: account.mode, email, expiresAt: expiresAt.toISOString() },
  });
  url.hash = new URLSearchParams({ token }).toString();
  return url.href;
}

export async function inspectAdminLink(db: Db, config: ConfigService, token: string): Promise<AdminSetupPreview> {
  const link = await db.adminSetupLink.findUnique({ where: { tokenHash: hashToken(token) } });
  if (!link || link.revokedAt) return { state: 'invalid' };
  if (link.usedAt) return { state: 'used' };
  if (link.expiresAt.getTime() <= Date.now()) return { state: 'expired' };
  const account = await target(db, config, link.email);
  if (!account || account.userId !== link.userId) return { state: 'invalid' };
  return { state: 'ready', email: link.email, mode: account.mode, expiresAt: link.expiresAt.toISOString() };
}

export function unavailable(reason: 'expired' | 'used' | 'invalid'): GoneException {
  return new GoneException({ statusCode: 410, reason, message: t('error.user.adminLinkUnavailable') });
}
