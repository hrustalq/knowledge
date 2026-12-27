import type { Prisma } from '@prisma/client';
import type { AclEventsService } from '../permissions/acl-events.service.js';
import type { PlatformAccessPolicy } from './platform-access-policy.js';

export type DefaultGrant = NonNullable<PlatformAccessPolicy['defaultMembership']>;

/** A grant or a managed identity established while waiting takes priority. */
export const eligibleForDefault = {
  disabledAt: null, isAdmin: false, identities: { none: {} }, scimRecords: { none: {} },
  memberships: { none: {} }, passwordResets: { none: { purpose: 'invite' } },
} satisfies Prisma.UserWhereInput;

/** Inside the admitting transaction, after any required verification or approval.
 * A default never changes an existing role. */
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
