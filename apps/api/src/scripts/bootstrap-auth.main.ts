/**
 * Phase 5 bootstrap (plan.md §11): create/refresh a user, API key, workspace
 * and membership so AUTH_MODE=api-key has something to authenticate against.
 *
 *   node --env-file=apps/api/.env apps/api/dist/scripts/bootstrap-auth.main.js \
 *     --email you@example.com [--name "You"] [--workspace-id <uuid>] \
 *     [--workspace-name "Demo Workspace"] [--role admin] [--operator true]
 *
 * The plaintext API key is printed ONCE; only its SHA-256 lands in Postgres.
 */
import { parseArgs } from 'node:util';
import { PrismaClient } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { lockAdminLogins, preserveAdminLogin } from '../auth/admin-login.js';
import { unapprovedRegistration } from '../auth/registration.js';
import { validateEnv } from '../config/env.js';
import { mintToken } from '../auth/auth-tokens.js';

const DEMO_WORKSPACE_ID = '11111111-1111-4111-8111-111111111111';
const ROLES = ['viewer', 'editor', 'admin'];

const str = { type: 'string' } as const;
const { values: args } = parseArgs({
  options: { email: str, name: str, 'workspace-id': str, 'workspace-name': str, role: str, operator: str, 'platform-admin': str },
});
const arg = (name: keyof typeof args): string | undefined => args[name];

const email = arg('email')?.trim();
if (!email) {
  console.error(
    'Usage: bootstrap-auth --email <email> [--name <display name>] [--workspace-id <uuid>] ' +
      '[--workspace-name <name>] [--role viewer|editor|admin] [--operator true|false]',
  );
  process.exit(1);
}
const displayName = arg('name') ?? email.split('@')[0];
const workspaceId = arg('workspace-id') ?? DEMO_WORKSPACE_ID;
const workspaceName = arg('workspace-name') ?? 'Demo Workspace';
const role = arg('role') ?? 'admin';
const trustedOperator = (arg('operator') ?? 'true') === 'true';
// Auth flow: the bootstrapped user is the initial platform admin by default.
const isAdmin = (arg('platform-admin') ?? 'true') === 'true';
if (!ROLES.includes(role)) {
  console.error(`--role must be one of ${ROLES.join('|')}`);
  process.exit(1);
}

const prisma = new PrismaClient();
try {
  const { token: key, tokenHash: apiKeyHash } = mintToken('kn_', 24);

  const user = await prisma.$transaction(async tx => {
    const upsert = async () => {
      // Match legacy mixed-case accounts without creating a second identity.
      const [existing, other] = await tx.$queryRaw<{ email: string }[]>`
        SELECT email FROM users WHERE lower(email) = ${email.toLowerCase()} ORDER BY id LIMIT 2 FOR UPDATE`;
      if (other) throw new Error('Resolve ambiguous account addresses before bootstrap.');
      const address = existing?.email ?? email.toLowerCase();
      const account = await tx.user.upsert({
        where: { email: address },
        update: { displayName, isAdmin },
        create: { email: address, displayName, isAdmin },
      });
      // The upsert holds the account row even if a concurrent signup won
      // creation. Roll back before provisioning any key or membership.
      if (await unapprovedRegistration(tx, account.id)) throw new Error('Registration approval required before bootstrap.');
      return account;
    };
    // --platform-admin false can demote an existing account.
    if (isAdmin) await lockAdminLogins(tx);
    const account = isAdmin ? await upsert() : await preserveAdminLogin(tx, new ConfigService(validateEnv(process.env)), upsert);
    await tx.workspace.upsert({
      where: { id: workspaceId },
      update: { name: workspaceName },
      create: { id: workspaceId, name: workspaceName },
    });
    return account;
  });
  // A new named key beside any the user already has (docs/features/33):
  // bootstrapping twice must not lock out a client configured with the first.
  await prisma.apiKey.create({
    data: { userId: user.id, name: 'Bootstrap key', keyHash: apiKeyHash, prefix: key.slice(0, 11), scope: 'write' },
  });
  await prisma.workspaceMember.upsert({
    where: { workspaceId_userId: { workspaceId, userId: user.id } },
    update: { role, trustedOperator },
    create: { workspaceId, userId: user.id, role, trustedOperator },
  });

  console.log(
    JSON.stringify({ userId: user.id, email: user.email, workspaceId, workspaceName, role, trustedOperator }, null, 2),
  );
  console.log('\nAPI key (shown once; only its SHA-256 is stored — earlier keys stay valid, revoke them under Settings → Connect AI):');
  console.log(`  ${key}`);
  console.log(`\nWith AUTH_MODE=api-key:  curl -H 'Authorization: Bearer ${key}' http://localhost:3000/v1/me`);
} finally {
  await prisma.$disconnect();
}
