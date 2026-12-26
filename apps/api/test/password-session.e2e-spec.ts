import { randomUUID } from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaClient } from '@prisma/client';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { claimUnverifiedAccount } from '../src/auth/account-claim.js';
import { AuthFlowService } from '../src/auth/auth-flow.service.js';
import { hashPassword } from '../src/auth/password.js';
import { SessionsService } from '../src/auth/sessions.service.js';
import { createPrismaService } from '../src/prisma/prisma.service.js';
import { noAuthPolicy, platformPolicy } from './auth-policy-fakes.js';

const db = createPrismaService();
// Outside the ambient transaction, even when called from inside SessionsService.create.
const observer = new PrismaClient();
afterAll(async () => {
  await Promise.all([db.$disconnect(), observer.$disconnect()]);
});

async function fixture() {
  const config = new ConfigService({
    AUTH_PASSWORD_LOGIN_ENABLED: true, AUTH_SESSION_TTL_HOURS: 1, AUTH_RESET_TTL_MIN: 5, AUTH_ECHO_TOKENS: true,
  });
  const sessions = new SessionsService(db, config as never);
  const audit = { record: vi.fn() };
  const mail = { enqueue: vi.fn(async () => undefined) };
  const flow = new AuthFlowService(db, config as never, sessions, mail as never, audit as never, noAuthPolicy, platformPolicy());
  const user = await db.user.create({
    data: { email: `${randomUUID()}@example.test`, displayName: 'Person', passwordHash: await hashPassword('original password') },
  });
  const where = { userId: user.id };
  const issue = (via: 'signup' | 'login') => flow.issueSession(user, undefined, { authMethod: 'password', via, workspaceId: null });
  const cleanup = async () => {
    await db.session.deleteMany({ where });
    await db.passwordResetToken.deleteMany({ where });
    await db.user.delete({ where: { id: user.id } });
  };
  return { flow, sessions, user, issue, cleanup, where, audit };
}

describe('password session issuance (#2017)', () => {
  it.each(['signup', 'login'] as const)('refuses a stale %s after the account owner revoked sessions', async via => {
    const { flow, sessions, user, issue, cleanup, where, audit } = await fixture();
    try {
      await sessions.create(user.id);
      if (via === 'signup') {
        expect(await claimUnverifiedAccount(db, user.id)).toBe(true);
      } else {
        const reset = await flow.forgotPassword(user.email);
        await flow.resetPassword(reset.debugToken!, 'replacement password');
      }

      await expect(issue(via)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(await db.session.count({ where: { ...where, revokedAt: null } })).toBe(0);
      expect(audit.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: 'auth.login_failed', error: 'stale-credentials' }));
    } finally {
      await cleanup();
    }
  });

  it('holds the user lock through insertion and returns the current account', async () => {
    const { sessions, user, issue, cleanup } = await fixture();
    try {
      await db.user.update({ where: { id: user.id }, data: { displayName: 'Updated', emailVerifiedAt: new Date() } });
      const create = sessions.create.bind(sessions);
      vi.spyOn(sessions, 'create').mockImplementationOnce(async (id, meta) => {
        const issued = await create(id, meta);
        // A foreign-key check alone would still allow a password update.
        const unlocked = await observer.$queryRaw`SELECT id FROM users WHERE id = ${id}::uuid FOR NO KEY UPDATE SKIP LOCKED`;
        expect(unlocked).toEqual([]);
        // Another issuer may already hold expired sessions during cleanup.
        // It must still be able to check the foreign key on its new session.
        expect(await observer.$queryRaw`SELECT id FROM users WHERE id = ${id}::uuid FOR KEY SHARE NOWAIT`).toEqual([{ id }]);
        expect(await observer.session.findUnique({ where: { id: issued.session.id } })).toBeNull();
        return issued;
      });
      const { me, token } = await issue('login');
      expect(me).toMatchObject({ displayName: 'Updated', emailVerified: true });
      expect(await sessions.resolve(token)).toMatchObject({ userId: user.id });
    } finally {
      await cleanup();
    }
  });
});
