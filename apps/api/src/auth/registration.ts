import type { Prisma } from '@prisma/client';

/** Only approval admits a direct applicant. Legacy, invited and managed
 * accounts have no registration row. Never infer admission from email proof,
 * a membership, current signup policy or the absence of a pending request. */
export function unapprovedRegistration(db: Prisma.TransactionClient, ownerId: string) {
  return db.onboardingRequest.findFirst({
    where: { ownerId, kind: 'registration', status: { not: 'approved' } },
    select: { id: true },
  });
}

export const applicationDeadline = () => new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
