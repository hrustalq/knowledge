import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { AuthFlowService } from '../src/auth/auth-flow.service.js';
import { mintToken } from '../src/auth/auth-tokens.js';
import { PlatformAccessPolicyService } from '../src/auth/platform-access-policy.service.js';
import type { PlatformAccessPolicy } from '../src/auth/platform-access-policy.js';
import { SessionsService } from '../src/auth/sessions.service.js';
import { createPrismaService } from '../src/prisma/prisma.service.js';
import { noAuthPolicy } from './auth-policy-fakes.js';

// PostgreSQL only. The policy and every account created here roll back together.
const db = createPrismaService();
afterAll(() => db.$disconnect());

async function probe(test: (world: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const rollback = new Error('end enrollment probe');
  // Capture the links with an in-memory mail queue inside the rollback boundary.
  const hook = vi.spyOn(db, 'onCommit').mockImplementation(fn => { void fn(); });
  try {
    await expect(db.withTransaction(async () => {
      await test(await fixture());
      throw rollback;
    }, { timeout: 15_000 })).rejects.toBe(rollback);
  } finally {
    hook.mockRestore();
  }
}

async function fixture() {
  const { id: workspaceId } = await db.workspace.create({ data: { name: 'Selected workspace' } });
  const config = new ConfigService({
    AUTH_SESSION_TTL_HOURS: 1, AUTH_VERIFY_TTL_HOURS: 1, AUTH_RESET_TTL_MIN: 5, AUTH_ECHO_TOKENS: true,
    AUTH_DEFAULT_WORKSPACE_ID: workspaceId, AUTH_DEFAULT_ROLE: 'admin', AUTH_SIGNUP_ENABLED: false,
  });
  const platform = new PlatformAccessPolicyService(db, config as never, {} as never);
  const policy: PlatformAccessPolicy = {
    registration: 'open', workspaceCreation: 'admin-only', requireVerifiedEmail: true,
    defaultMembership: { workspaceId, role: 'editor' },
  };
  const save = async (patch: Partial<PlatformAccessPolicy>) => {
    Object.assign(policy, patch);
    await db.platformAccessPolicy.update({ where: { id: 1 }, data: { revision: { increment: 1 }, policy } });
  };
  await save({});
  const links = new Map<string, string>();
  const mail = { enqueue: async ({ userId, token }: { userId: string; token: string }) => links.set(userId, token) };
  const sessions = new SessionsService(db, config as never);
  const flow = new AuthFlowService(db, config as never, sessions, mail as never, { record: vi.fn() } as never, noAuthPolicy, platform);
  const signup = async () => {
    const email = `${randomUUID()}@example.test`;
    const { me } = await flow.signup(email, 'Person', 'correct horse');
    return { me, email, userId: me.userId, link: links.get(me.userId)! };
  };
  const grants = (userId: string) => db.workspaceMember.findMany({ where: { userId } });
  return { flow, save, signup, grants, workspaceId };
}

describe('direct signup enrollment (#2017)', () => {
  it('waits for proof, preserves an edited grant on replay and grants no trusted operator or platform authority', () =>
    probe(async ({ signup, flow, grants, workspaceId, save }) => {
      await save({ defaultMembership: { workspaceId, role: 'admin' } });
      const { me, userId, link } = await signup();
      expect(me).toMatchObject({ emailVerified: false, emailVerificationRequired: true, memberships: [], canCreateWorkspace: false });
      expect(await grants(userId)).toEqual([]);
      await flow.verifyEmail(link);
      expect(await grants(userId)).toMatchObject([{ workspaceId, role: 'admin', trustedOperator: false }]);
      expect((await db.user.findUniqueOrThrow({ where: { id: userId } })).isAdmin).toBe(false);
      await db.workspaceMember.updateMany({ where: { userId }, data: { role: 'viewer' } });
      await flow.verifyEmail(link);
      expect(await grants(userId)).toMatchObject([{ workspaceId, role: 'viewer' }]);
    }));

  it('accepts a fresh verification link or a password reset as proof only for the original signup', () =>
    probe(async ({ signup, flow, grants, workspaceId }) => {
      const first = await signup();
      await db.emailVerificationToken.updateMany({ where: { userId: first.userId }, data: { createdAt: new Date(0), expiresAt: new Date(1) } });
      const resend = await flow.resendVerification({ ...first.me, mode: 'session' } as never);
      await flow.verifyEmail(resend.debugToken!);
      expect(await grants(first.userId)).toMatchObject([{ workspaceId, role: 'editor' }]);
      const second = await signup();
      const reset = await flow.forgotPassword(second.email);
      await flow.resetPassword(reset.debugToken!, 'new correct horse');
      expect(await grants(second.userId)).toMatchObject([{ workspaceId, role: 'editor' }]);
    }));

  it('never enrolls a legacy or invited user, a managed account or an existing member', () =>
    probe(async ({ flow, grants, signup, workspaceId }) => {
      const old = await db.user.create({ data: { email: `${randomUUID()}@example.test`, displayName: 'Existing' } });
      const link = await flow.resendVerification({ mode: 'session', userId: old.id } as never);
      await flow.verifyEmail(link.debugToken!);
      expect(await grants(old.id)).toEqual([]);
      const invited = await db.user.create({ data: { email: `${randomUUID()}@example.test`, displayName: 'Invited' } });
      const { token, tokenHash } = mintToken('kr_');
      await db.passwordResetToken.create({ data: { userId: invited.id, tokenHash, purpose: 'invite', expiresAt: new Date(Date.now() + 60_000) } });
      await flow.resetPassword(token, 'correct horse');
      expect(await grants(invited.id)).toEqual([]);
      const managed = await signup();
      await db.scimUser.create({ data: { workspaceId, userId: managed.userId, active: false } });
      await flow.verifyEmail(managed.link);
      expect(await grants(managed.userId)).toEqual([]);
      const member = await signup();
      const other = await db.workspace.create({ data: { name: 'Granted separately' } });
      await db.workspaceMember.create({ data: { userId: member.userId, workspaceId: other.id, role: 'viewer', source: 'scim' } });
      await flow.verifyEmail(member.link);
      expect(await grants(member.userId)).toMatchObject([{ workspaceId: other.id, role: 'viewer', source: 'scim' }]);
    }));

  it('rechecks the same grant and registration on proof and never falls back to environment defaults', () =>
    probe(async ({ signup, flow, save, grants, workspaceId }) => {
      const changed = await signup();
      await save({ defaultMembership: { workspaceId, role: 'admin' } });
      await flow.verifyEmail(changed.link);
      expect(await grants(changed.userId)).toEqual([]);
      const closed = await signup();
      await save({ registration: 'approval-required' });
      await flow.verifyEmail(closed.link);
      expect(await grants(closed.userId)).toEqual([]);
      await save({ registration: 'open', requireVerifiedEmail: false, defaultMembership: null });
      const none = await signup();
      expect(await grants(none.userId)).toEqual([]);
      await save({ defaultMembership: { workspaceId, role: 'viewer' } });
      await flow.verifyEmail(none.link);
      expect(await grants(none.userId)).toEqual([]);
      expect((await signup()).me.memberships).toMatchObject([{ workspaceId, role: 'viewer' }]);
      await db.workspace.update({ where: { id: workspaceId }, data: { deletedAt: new Date() } });
      expect(await grants((await signup()).userId)).toEqual([]);
      await save({ defaultMembership: { workspaceId: randomUUID(), role: 'admin' } });
      expect(await grants((await signup()).userId)).toEqual([]);
    }));
});
