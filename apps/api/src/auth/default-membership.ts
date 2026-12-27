import type { Prisma } from '@prisma/client';
import type { AclEventsService } from '../permissions/acl-events.service.js';
import type { PlatformAccessPolicy } from './platform-access-policy.js';

export type DefaultGrant = NonNullable<PlatformAccessPolicy['defaultMembership']>;

/** Called inside the transaction that admits a new direct signup or claims
 * its pending verification. A default never changes an existing role. */
export async function enrollDirectSignup(
  tx: Prisma.TransactionClient, userId: string, grant: DefaultGrant, aclEvents?: AclEventsService,
): Promise<void> {
  const { workspaceId, role } = grant;
  const target = await tx.workspace.findUnique({ where: { id: workspaceId, deletedAt: null }, select: { id: true } });
  if (!target) return;
  await tx.workspaceMember.upsert({
    where: { workspaceId_userId: { workspaceId, userId } },
    update: {},
    create: { workspaceId, userId, role },
  });
  aclEvents?.permissionsChanged(workspaceId, [userId]);
}
