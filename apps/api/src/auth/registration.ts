import { Prisma } from '@prisma/client';
import type { RegistrationMembership } from '@knowledge/contracts/identity';

/** Reapplication and invitation acceptance append a registration under the
 * account lock. A past refusal must never mask a later decision. */
export function latestRegistration(db: Prisma.TransactionClient, ownerId: string) {
  return db.onboardingRequest.findFirst({
    where: { ownerId, kind: 'registration' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, status: true, expiresAt: true },
  });
}

// For notification joins on request r and recipient n. Keep the same ordering
// as latestRegistration, including admissions without an opening event.
const latestForOwner = Prisma.sql`NOT EXISTS (
    SELECT FROM onboarding_requests newer
    WHERE newer.owner_id = r.owner_id AND newer.kind = 'registration'
      AND (newer.created_at, newer.id) > (r.created_at, r.id)
  )`;

export const currentRegistrationNotice = Prisma.sql`(
  r.kind <> 'registration' OR r.owner_id <> n.user_id OR ${latestForOwner}
)`;

/** Only after the caller has scoped these requests to their owner or a platform
 * reviewer. Show live memberships, even after a change of default or revocation. */
export async function attachRegistrationMemberships(
  db: Prisma.TransactionClient,
  requests: { id: string; kind: string; status: string; currentMemberships?: RegistrationMembership[] }[],
) {
  const approved = requests.filter(row => row.kind === 'registration' && row.status === 'approved');
  if (!approved.length) return;
  const rows = await db.$queryRaw<{ id: string; memberships: RegistrationMembership[] }[]>`
    SELECT r.id, COALESCE(json_agg(json_build_object(
             'workspaceId', w.id, 'name', w.name, 'role', m.role
           ) ORDER BY w.name, w.id) FILTER (WHERE w.id IS NOT NULL), '[]') AS memberships
      FROM onboarding_requests r
      LEFT JOIN workspace_members m ON m.user_id = r.owner_id
      LEFT JOIN workspaces w ON w.id = m.workspace_id AND w.deleted_at IS NULL
     WHERE r.id = ANY(${approved.map(row => row.id)}::uuid[]) AND ${latestForOwner}
     GROUP BY r.id
  `;
  const byId = new Map(rows.map(row => [row.id, row.memberships]));
  for (const request of approved) request.currentMemberships = byId.get(request.id);
}

export async function unapprovedRegistration(db: Prisma.TransactionClient, ownerId: string) {
  const latest = await latestRegistration(db, ownerId);
  return latest?.status === 'approved' ? null : latest;
}

export function closedRegistration(row: { status: string } | null) {
  return row?.status === 'withdrawn' || row?.status === 'expired' || row?.status === 'rejected';
}

export const applicationDeadline = () => new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
