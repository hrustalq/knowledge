import type { Prisma } from '@prisma/client';
import type { PlatformAccessPolicy } from './platform-access-policy.js';

type Membership = NonNullable<PlatformAccessPolicy['defaultMembership']>;

/** Snapshot only a live target. Never substitute the demo for a disabled or lost grant. */
export async function initialMembership(db: Prisma.TransactionClient, workspaceId: string, role: Membership['role']) {
  if (!workspaceId) return null;
  const workspace = await db.workspace.findFirst({
    where: { id: workspaceId, deletedAt: null },
    select: { id: true },
  });
  if (!workspace) return null;
  return { workspaceId: workspace.id, role };
}
