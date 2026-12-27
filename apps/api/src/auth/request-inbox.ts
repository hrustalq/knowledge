import { Prisma } from '@prisma/client';
import type { RequestInboxItem, RequestInboxResponse } from '@knowledge/contracts/identity';
import { attachRegistrationMemberships, currentRegistrationNotice } from './registration.js';
import type { PlatformAccessPolicy } from './platform-access-policy.js';

export type InboxScope =
  | { type: 'personal' }
  | { type: 'platform'; policy: PlatformAccessPolicy }
  | { type: 'workspace'; workspaceId: string };

function predicate(scope: InboxScope, userId: string) {
  if (scope.type === 'personal') return Prisma.sql`r.owner_id = ${userId}::uuid`;
  const target = scope.type === 'platform' ? Prisma.sql`r.workspace_id IS NULL` : Prisma.sql`r.workspace_id = ${scope.workspaceId}::uuid`;
  return Prisma.sql`${target} AND r.owner_id <> ${userId}::uuid`;
}

type Row = Omit<RequestInboxItem, 'createdAt' | 'expiresAt' | 'closedAt' | 'canApprove'> & {
  createdAt: Date; expiresAt: Date; closedAt: Date | null; verified: boolean; active: boolean;
};

// An offer only. Approval still takes all locks and checks current eligibility.
function canApprove(row: Row, scope: InboxScope) {
  if (scope.type === 'personal' || row.status !== 'pending' || !row.active) return false;
  if (scope.type === 'workspace') return row.verified;
  if (scope.policy.requireVerifiedEmail && !row.verified) return false;
  const mode = row.kind === 'registration' ? scope.policy.registration : scope.policy.workspaceCreation;
  return mode === 'approval-required';
}

/** Caller holds the current authority and session locks. One snapshot for
 * request and event, even if somebody else decides during the read. Only a
 * real application has an opening event (invitation grants are separate). */
export async function requestInbox(db: Prisma.TransactionClient, scope: InboxScope, userId: string): Promise<RequestInboxResponse> {
  const review = scope.type !== 'personal';
  const rows = await db.$queryRaw<Row[]>`
    SELECT r.id, r.kind, r.workspace_id AS "workspaceId", r.workspace_name AS "workspaceName",
           r.requested_role AS "requestedRole", r.created_at AS "createdAt", r.expires_at AS "expiresAt",
           CASE WHEN r.status = 'pending' AND r.expires_at <= statement_timestamp() THEN 'expired' ELSE r.status END AS status,
           opened.reason AS justification, closed.reason, closed.occurred_at AS "closedAt",
           CASE WHEN ${review} THEN u.email END AS applicant,
           CASE WHEN ${review} AND closed.status IN ('approved', 'rejected') THEN closed.actor_id END AS "reviewerId",
           u.email_verified_at IS NOT NULL AS verified,
           u.id IS NOT NULL AND u.disabled_at IS NULL AND (r.kind <> 'workspace-creation' OR NOT u.is_admin) AS active,
           n.id AS "notificationId"
      FROM onboarding_requests r
      JOIN onboarding_request_events opened ON opened.request_id = r.id AND opened.status = 'pending'
      LEFT JOIN onboarding_request_events closed ON closed.request_id = r.id AND closed.status <> 'pending'
      LEFT JOIN users u ON u.id = r.owner_id
      LEFT JOIN request_notifications n ON n.request_id = r.id AND n.status = r.status
        AND n.user_id = ${userId}::uuid AND n.read_at IS NULL
        AND ${currentRegistrationNotice}
        AND (r.status <> 'pending' OR r.expires_at > statement_timestamp())
     WHERE ${predicate(scope, userId)}
     ORDER BY COALESCE(closed.occurred_at, opened.occurred_at) DESC, r.id DESC
  `;
  if (scope.type !== 'workspace') await attachRegistrationMemberships(db, rows);
  return {
    items: rows.map(row => {
      const { active, verified, createdAt, closedAt, expiresAt, ...item } = row;
      return {
        ...item, createdAt: createdAt.toISOString(), expiresAt: expiresAt.toISOString(),
        closedAt: closedAt?.toISOString() ?? null, canApprove: canApprove(row, scope),
      };
    }),
  };
}
