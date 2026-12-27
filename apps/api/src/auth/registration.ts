import type { Prisma } from '@prisma/client';

/** Reapplication and invitation acceptance append a registration under the
 * account lock. A past refusal must never mask a later decision. */
export function latestRegistration(db: Prisma.TransactionClient, ownerId: string) {
  return db.onboardingRequest.findFirst({
    where: { ownerId, kind: 'registration' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, status: true, expiresAt: true },
  });
}

export async function unapprovedRegistration(db: Prisma.TransactionClient, ownerId: string) {
  const latest = await latestRegistration(db, ownerId);
  return latest?.status === 'approved' ? null : latest;
}

export function closedRegistration(row: { status: string } | null) {
  return row?.status === 'withdrawn' || row?.status === 'expired' || row?.status === 'rejected';
}

export const applicationDeadline = () => new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
