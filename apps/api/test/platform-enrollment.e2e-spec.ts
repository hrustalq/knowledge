import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { AuthFlowService } from '../src/auth/auth-flow.service.js';
import { mintToken } from '../src/auth/auth-tokens.js';
import { PlatformAccessPolicyService } from '../src/auth/platform-access-policy.service.js';
import type { PlatformAccessPolicy } from '../src/auth/platform-access-policy.js';
import { SessionsService } from '../src/auth/sessions.service.js';
import { createPrismaService } from '../src/prisma/prisma.service.js';
import { noAuthPolicy, platformPolicy } from './auth-policy-fakes.js';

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
  const permissionsChanged = vi.fn();
  const flow = new AuthFlowService(
    db, config as never, sessions, mail as never, { record: vi.fn() } as never, noAuthPolicy, platform,
    {} as never, undefined, undefined, { permissionsChanged } as never,
  );
  const signup = async () => {
    const email = `${randomUUID()}@example.test`;
    const password = 'correct horse';
    const { me } = await flow.signup(email, 'Person', password);
    const login = async () => (await flow.login(email, password)).me;
    return { me, email, userId: me.userId, link: links.get(me.userId)!, login };
  };
  const grants = (userId: string) => db.workspaceMember.findMany({ where: { userId } });
  return { flow, save, signup, grants, workspaceId, permissionsChanged };
}

describe('default membership across sign-ins (#2024)', () => {
  it.each([null, 'viewer', 'editor', 'admin'] as const)('keeps the %s signup default across optional verification and repeated logins', role =>
    probe(async ({ signup, flow, save, grants, workspaceId, permissionsChanged }) => {
      await save({ requireVerifiedEmail: false, defaultMembership: role && { workspaceId, role } });
      const { me, userId, link, login } = await signup();
      const memberships = role ? [{ workspaceId, role, trustedOperator: false, source: 'manual' }] : [];
      const account = { userId, isAdmin: false, canCreateWorkspace: false, memberships };
      expect(me).toMatchObject({ ...account, emailVerified: false });
      expect(await login()).toMatchObject({ ...account, emailVerified: false });
      await flow.verifyEmail(link);
      expect(await login()).toMatchObject({ ...account, emailVerified: true });
      expect(await grants(userId)).toMatchObject(memberships);
      expect(permissionsChanged).toHaveBeenCalledTimes(role ? 1 : 0);
    }));

  it('keeps an explicit role through verification and does not replace it after removal', () =>
    probe(async ({ signup, flow, save, grants, workspaceId, permissionsChanged }) => {
      await save({ defaultMembership: { workspaceId, role: 'admin' } });
      const { userId, link, login } = await signup();
      expect((await login()).memberships).toEqual([]);
      await db.workspaceMember.create({ data: { workspaceId, userId, role: 'viewer' } });
      await flow.verifyEmail(link);
      expect(await login()).toMatchObject({ isAdmin: false, memberships: [{ workspaceId, role: 'viewer' }] });
      await db.workspaceMember.delete({ where: { workspaceId_userId: { workspaceId, userId } } });
      expect((await login()).memberships).toEqual([]);
      expect(await grants(userId)).toEqual([]);
      expect(permissionsChanged).not.toHaveBeenCalled();
    }));
});

describe('direct signup enrollment (#2017)', () => {
  it('waits for proof, preserves an edited grant on replay and grants no trusted operator or platform authority', () =>
    probe(async ({ signup, flow, grants, workspaceId, save, permissionsChanged }) => {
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
      expect(permissionsChanged).toHaveBeenCalledExactlyOnceWith(workspaceId, [userId]);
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

  it.each(['original', 'resend', 'reset'])('cannot restore a removed grant on proof by %s', proof =>
    probe(async ({ flow, save, signup, grants, workspaceId, permissionsChanged }) => {
      await save({ defaultMembership: { workspaceId, role: 'admin' } });
      const { userId, email, link, me } = await signup();
      await db.workspaceMember.create({ data: { workspaceId, userId, role: 'viewer' } });
      await db.workspaceMember.delete({ where: { workspaceId_userId: { workspaceId, userId } } });
      if (proof === 'reset') {
        const reset = await flow.forgotPassword(email);
        await flow.resetPassword(reset.debugToken!, 'another correct horse');
      } else if (proof === 'resend') {
        await db.emailVerificationToken.updateMany({ where: { userId }, data: { createdAt: new Date(0) } });
        const resend = await flow.resendVerification({ ...me, mode: 'session' } as never);
        await flow.verifyEmail(resend.debugToken!);
      } else {
        await flow.verifyEmail(link);
      }
      expect((await db.user.findUniqueOrThrow({ where: { id: userId } })).emailVerifiedAt).not.toBeNull();
      expect(await grants(userId)).toEqual([]);
      expect(permissionsChanged).not.toHaveBeenCalled();
    }));

  it('blocks concurrent policy replacement until the protected write commits', async () => {
    // A separate client avoids joining the request transaction. Never mutate the
    // installed policy, including when a fresh test DB awaits initialization.
    const peer = new PrismaClient();
    const platform = new PlatformAccessPolicyService(db, new ConfigService() as never, {} as never);
    const lock = () => peer.$queryRaw`SELECT id FROM platform_access_policy WHERE id = 1 FOR NO KEY UPDATE NOWAIT`;
    try {
      await db.withTransaction(async () => {
        const row = await db.platformAccessPolicy.findUniqueOrThrow({ where: { id: 1 } });
        if (row.revision === 0) await expect(platform.readForWrite()).rejects.toThrow();
        else expect(await platform.readForWrite()).toEqual(row.policy);
        await expect(lock()).rejects.toMatchObject({ code: 'P2010', meta: { code: '55P03' } });
      });
      expect(await lock()).toEqual([{ id: 1 }]);
    } finally {
      await peer.$disconnect();
    }
  });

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
      expect((await none.login()).memberships).toEqual([]);
      expect(await grants(none.userId)).toEqual([]);
      expect((await signup()).me.memberships).toMatchObject([{ workspaceId, role: 'viewer' }]);
      await db.workspace.update({ where: { id: workspaceId }, data: { deletedAt: new Date() } });
      expect(await grants((await signup()).userId)).toEqual([]);
      await save({ defaultMembership: { workspaceId: randomUUID(), role: 'admin' } });
      expect(await grants((await signup()).userId)).toEqual([]);
    }));
});

describe('concurrent enrollment (#2017)', () => {
  it.each(['original', 'reset', 'resend', 'membership'])('takes the account before any token during a concurrent %s', async action => {
    const peer = new PrismaClient();
    const email = `${randomUUID()}@example.test`;
    const { id: userId } = await db.user.create({ data: { email, displayName: 'Person' } });
    const { id: workspaceId } = await db.workspace.create({ data: { name: 'Direct grant' } });
    const policy = platformPolicy({ requireVerifiedEmail: true, defaultMembership: { workspaceId, role: 'editor' } });
    const policyLock = vi.spyOn(policy, 'readForWrite');
    const config = new ConfigService({ AUTH_PASSWORD_LOGIN_ENABLED: true, AUTH_SESSION_TTL_HOURS: 1 });
    const sessions = new SessionsService(db, config as never);
    const flow = new AuthFlowService(db, config as never, sessions, { enqueue: vi.fn() } as never, {} as never, noAuthPolicy, policy);
    const original = mintToken('kv_');
    const resend = mintToken('kv_');
    const reset = mintToken('kr_');
    const expiresAt = new Date(Date.now() + 60_000);
    const where = { userId };
    let contender: Promise<unknown> | undefined;
    try {
      await db.emailVerificationToken.createMany({ data: [
        { userId, email, expiresAt, tokenHash: original.tokenHash, pendingWorkspaceId: workspaceId, pendingRole: 'editor' },
        { userId, email, expiresAt, tokenHash: resend.tokenHash },
      ] });
      await db.passwordResetToken.create({ data: { userId, expiresAt, tokenHash: reset.tokenHash } });
      // Hold the account on another connection. A contender must wait here,
      // leaving both the link and membership free for the lock holder.
      await peer.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR NO KEY UPDATE`;
        if (action === 'membership') {
          contender = Promise.resolve(db.workspaceMember.create({ data: { workspaceId, userId, role: 'viewer' } }));
        } else if (action === 'reset') {
          contender = flow.resetPassword(reset.token, 'new correct horse');
        } else {
          contender = flow.verifyEmail(action === 'original' ? original.token : resend.token);
        }
        await vi.waitFor(async () => {
          const [row] = await tx.$queryRaw<{ blocked: boolean }[]>`
            SELECT EXISTS (SELECT 1 FROM pg_stat_activity
              WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS blocked`;
          expect(row.blocked).toBe(true);
        }, { timeout: 3000 });
        if (action !== 'membership') expect(policyLock).toHaveBeenCalledOnce();
        const links = await tx.$queryRaw`SELECT id FROM email_verification_tokens WHERE user_id = ${userId}::uuid FOR UPDATE NOWAIT`;
        expect(links).toHaveLength(2);
        const resets = await tx.$queryRaw`SELECT id FROM password_reset_tokens WHERE user_id = ${userId}::uuid FOR UPDATE NOWAIT`;
        expect(resets).toHaveLength(1);
      });
      await contender;
      await flow.verifyEmail(original.token);
      const members = await db.workspaceMember.findMany({ where });
      expect(members).toMatchObject([{ workspaceId, role: action === 'membership' ? 'viewer' : 'editor' }]);
    } finally {
      if (contender) await Promise.allSettled([contender]);
      await peer.$disconnect();
      await db.workspaceMember.deleteMany({ where });
      await db.passwordResetToken.deleteMany({ where });
      await db.user.delete({ where: { id: userId } });
      await db.workspace.delete({ where: { id: workspaceId } });
    }
  });
});
