import { UUID_RE } from '@knowledge/contracts/ids';
import { DEFAULT_MEMBERSHIP_ROLES } from '@knowledge/contracts/identity';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { initialMembership } from '../auth/initial-membership.js';
import { platformAccessPolicySchema } from '../auth/platform-access-policy.js';

// The old binary resolves defaults before export. An omitted field here means
// lost evidence, even when that binary would have defaulted signup to open.
const snapshot = z.strictObject({
  signupEnabled: z.boolean(),
  requireVerifiedEmail: z.boolean(),
  workspaceId: z.union([z.literal(''), z.string().regex(UUID_RE)]),
  role: z.enum(DEFAULT_MEMBERSHIP_ROLES),
});

export async function importAccessPolicy(tx: Prisma.TransactionClient, input: unknown) {
  const legacy = snapshot.parse(input);
  const marker = { id: 1, revision: 0, freshInstall: false };
  const row = await tx.platformAccessPolicy.findUniqueOrThrow({ where: { id: marker.id } });
  if (row.freshInstall !== false || row.revision !== 0) {
    throw new Error('Import requires fresh_install = false and revision = 0. Inspect platform_access_policy.');
  }
  const policy = platformAccessPolicySchema.parse({
    registration: legacy.signupEnabled ? 'open' : 'invitation-only',
    workspaceCreation: legacy.signupEnabled ? 'self-service' : 'admin-only',
    requireVerifiedEmail: legacy.requireVerifiedEmail,
    defaultMembership: await initialMembership(tx, legacy.workspaceId, legacy.role),
  });
  const { count } = await tx.platformAccessPolicy.updateMany({
    where: marker,
    data: { revision: 1, policy },
  });
  if (count !== 1) throw new Error('Access policy changed during import. Inspect the saved revision.');
  return { revision: 1, policy };
}
