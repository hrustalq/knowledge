import { Prisma } from '@prisma/client';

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
export const currentRegistrationNotice = Prisma.sql`(
  r.kind <> 'registration' OR r.owner_id <> n.user_id OR NOT EXISTS (
    SELECT FROM onboarding_requests newer
    WHERE newer.owner_id = r.owner_id AND newer.kind = 'registration'
      AND (newer.created_at, newer.id) > (r.created_at, r.id)
  )
)`;

export async function unapprovedRegistration(db: Prisma.TransactionClient, ownerId: string) {
  const latest = await latestRegistration(db, ownerId);
  return latest?.status === 'approved' ? null : latest;
}

export function closedRegistration(row: { status: string } | null) {
  return row?.status === 'withdrawn' || row?.status === 'expired' || row?.status === 'rejected';
}

export const applicationDeadline = () => new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
