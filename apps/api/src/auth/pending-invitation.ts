import type { PrismaService } from '../prisma/prisma.service.js';

/** Only a current invitation can displace an automatic fallback. Never apply its role here. */
export async function hasPendingInvitation(prisma: PrismaService, userId: string, email: string, workspaceId?: string) {
  const [pending] = await prisma.$queryRaw<{ id: string }[]>`
    SELECT i.id FROM workspace_invitations i
      JOIN workspaces w ON w.id = i.workspace_id AND w.deleted_at IS NULL
      JOIN users sender ON sender.id = i.inviter_id AND sender.disabled_at IS NULL
     WHERE i.email = ${email} AND (i.recipient_id IS NULL OR i.recipient_id = ${userId}::uuid)
       AND (${workspaceId ?? null}::uuid IS NULL OR i.workspace_id = ${workspaceId ?? null}::uuid)
       AND i.revoked_at IS NULL AND i.accepted_at IS NULL AND i.expires_at > clock_timestamp()
       AND (sender.is_admin OR EXISTS (
         SELECT 1 FROM workspace_members m
          WHERE m.workspace_id = i.workspace_id AND m.user_id = sender.id AND m.role = 'admin'
       ))
     LIMIT 1`;
  return !!pending;
}
