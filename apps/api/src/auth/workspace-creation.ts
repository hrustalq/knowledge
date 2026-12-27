import type { Prisma } from '@prisma/client';
import type { Principal } from './principal.js';
import { workspaceCreationDecision, type PlatformAccessPolicy } from './platform-access-policy.js';

/** The same answer for POST /workspaces, /me and the permission catalogue.
 * The credential resolver admits only registered principals to these routes.
 * An approval request is never permission to create directly. */
export function workspaceCreationRefusal(principal: Principal, policy: PlatformAccessPolicy): 'pinned' | 'closed' | null {
  if (principal.apiKey?.workspaceId) return 'pinned';
  return workspaceCreationDecision(policy, principal, true) === 'allow' ? null : 'closed';
}

/** Called inside the direct creation or approval transaction. Only the
 * synthetic dev principal has no real account to make founding admin. */
export async function createWorkspace(tx: Prisma.TransactionClient, name: string, ownerId: string | null, id?: string) {
  const workspace = await tx.workspace.create({ data: { id, name: name.trim() } });
  if (ownerId) {
    await tx.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: ownerId, role: 'admin', trustedOperator: true },
    });
  }
  return workspace;
}
