import type { Prisma } from '@prisma/client';

export const REVIEW_BACKOFF_MS = [30_000, 120_000];
export const MAX_REVIEW_RUNS = REVIEW_BACKOFF_MS.length + 1;

/** Work the outbox may deliver and a replacement must fence. */
export const outstandingReview = {
  actorId: { not: null },
  dueAt: { not: null },
  OR: [{ status: { in: ['pending', 'reviewing'] } }, { status: 'inconclusive', failureCode: 'transient' }],
} satisfies Prisma.SkillReviewAttemptWhereInput;
