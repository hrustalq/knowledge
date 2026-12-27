import { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service.js';
import { asLocale } from '../i18n/locale.js';
import { requestUpdateMail } from './mail.templates.js';
import type { MailTransport } from './mail.transport.js';

interface Delivery {
  email: string;
  locale: string;
  status: string;
  applicant: boolean;
  slug: string | null;
}

function destination(row: Delivery) {
  if (row.applicant) return '/';
  if (row.slug) return '/' + encodeURIComponent(row.slug) + '/settings/access?tab=requests';
  return '/admin/requests';
}

// The API leases and the worker claims against the same live criteria.
// For applicants, follow latestRegistration's ordering across reapplication
// and invitation admission. An older decision remains in history.
export const eligibleRequestMail = Prisma.sql`
  n.emailed_at IS NULL
  AND n.request_id = r.id AND r.status = n.status AND (r.status <> 'pending' OR r.expires_at > clock_timestamp())
  AND n.user_id = u.id AND u.disabled_at IS NULL AND u.email_verified_at IS NOT NULL
  AND (r.workspace_id IS NULL OR (w.id IS NOT NULL AND w.deleted_at IS NULL))
  AND (r.owner_id = u.id OR (r.workspace_id IS NULL AND u.is_admin) OR EXISTS (
    SELECT FROM workspace_members m WHERE m.user_id = u.id AND m.workspace_id = r.workspace_id AND m.role = 'admin'
  ))
  AND NOT EXISTS (
    SELECT FROM notification_preferences p WHERE p.user_id = u.id AND p.workspace_id = r.workspace_id AND NOT p.email_directed
  )
  AND (r.kind <> 'registration' OR r.owner_id <> u.id OR NOT EXISTS (
    SELECT FROM onboarding_requests newer
    WHERE newer.owner_id = r.owner_id AND newer.kind = 'registration'
      AND (newer.created_at, newer.id) > (r.created_at, r.id)
  ))
`;

/** Only an opaque notification ID crosses Redis. Re-resolve the recipient,
 * current state, reviewer authority and preferences in the claim statement.
 * Never select answers, reasons, display names or applicant details for mail. */
export async function deliverRequestUpdate(db: PrismaService, transport: MailTransport, id: string, web: string) {
  const [row] = await db.$queryRaw<Delivery[]>`
    UPDATE request_notifications n SET emailed_at = clock_timestamp()
    FROM onboarding_requests r LEFT JOIN workspaces w ON w.id = r.workspace_id,
         users u
    WHERE n.id = ${id}::uuid AND ${eligibleRequestMail}
    RETURNING u.email, u.locale, n.status, r.owner_id = u.id AS applicant, w.slug
  `;
  if (!row) return;
  try {
    const url = web.replace(/\/+$/, '') + destination(row);
    await transport.send(row.email, requestUpdateMail(asLocale(row.locale), row.status, row.applicant, url));
  } catch (error) {
    await db.requestNotification.updateMany({ where: { id }, data: { emailedAt: null } });
    throw error;
  }
}
