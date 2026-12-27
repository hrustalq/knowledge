import { randomUUID } from 'node:crypto';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { OnboardingRequest, Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../src/auth/audit.service.js';
import { AuthPolicyService } from '../src/auth/auth-policy.service.js';
import { OnboardingRequestsService } from '../src/auth/onboarding-requests.service.js';
import { DEV_PRINCIPAL, type Principal } from '../src/auth/principal.js';
import type { Env } from '../src/config/env.js';
import { createPrismaService, type PrismaService } from '../src/prisma/prisma.service.js';

function person(isAdmin = false): Principal {
  const userId = randomUUID();
  return { ...DEV_PRINCIPAL, userId, isAdmin, email: userId + '@example.test', mode: 'session', sessionId: randomUUID() };
}

function service(db: PrismaService) {
  const config = new ConfigService<Env, true>({ AUTH_SESSION_TTL_HOURS: 24 });
  return new OnboardingRequestsService(db, new AuthPolicyService(db, config, new AuditService(db)));
}

const db = createPrismaService();
const otherDb = createPrismaService();
const requests = service(db);
const otherRequests = service(otherDb);
const owner = person();
const platform = person(true);
const reviewer = person();
const second = person();
const outsider = person();
const promoted = person();
const people = [owner, platform, reviewer, second, outsider, promoted];
const workspaceId = randomUUID();
const otherId = randomUUID();
const membership = { kind: 'membership', workspaceId, requestedRole: 'editor' } as const;
const deadline = () => new Date(Date.now() + 60_000);

beforeAll(async () => {
  await db.user.createMany({
    data: people.map(({ userId, email, isAdmin }) => ({ id: userId, email, displayName: email, isAdmin })),
  });
  await db.session.createMany({
    data: people.map(({ userId, sessionId }) => ({
      id: sessionId, userId, tokenHash: randomUUID(), expiresAt: new Date(Date.now() + 3_600_000),
    })),
  });
  await db.workspace.createMany({ data: [workspaceId, otherId].map(id => ({ id, name: id })) });
  await db.workspaceMember.createMany({
    data: [
      { workspaceId, userId: reviewer.userId, role: 'admin' },
      { workspaceId, userId: second.userId, role: 'admin' },
      { workspaceId: otherId, userId: outsider.userId, role: 'admin' },
    ],
  });
});

afterAll(async () => {
  const owned = { in: people.map(p => p.userId) };
  const workspaces = { in: [workspaceId, otherId] };
  await db.onboardingRequest.deleteMany({ where: { ownerId: owned } });
  await db.workspaceMember.deleteMany({ where: { workspaceId: workspaces } });
  await db.workspaceSettings.deleteMany({ where: { workspaceId: workspaces } });
  await db.workspace.deleteMany({ where: { id: workspaces } });
  await db.session.deleteMany({ where: { userId: owned } });
  await db.user.deleteMany({ where: { id: owned } });
  await Promise.all([db.$disconnect(), otherDb.$disconnect()]);
});

describe('onboarding request history (#2020, PostgreSQL)', () => {
  it('binds the owner, keeps the justification and lets only the owner withdraw', async () => {
    const target = { kind: 'registration' } as const;
    const { id } = await requests.submit(owner, target, deadline(), '  Join team  ');
    await expect(requests.submit(owner, target, deadline())).rejects.toThrow(ConflictException);
    await expect(requests.withdraw(platform, id)).rejects.toThrow(ForbiddenException);
    await expect(requests.history(reviewer, id)).rejects.toThrow(ForbiddenException);
    await expect(requests.reject({ ...reviewer, isAdmin: true }, id)).rejects.toThrow(ForbiddenException);
    await requests.withdraw(owner, id, '  Changed plans ');
    await expect(requests.reject(platform, id)).rejects.toThrow(ConflictException);
    expect(await requests.history(platform, id)).toMatchObject({
      ownerId: owner.userId, status: 'withdrawn', workspaceId: null,
      events: [
        { status: 'pending', actorId: owner.userId, reason: 'Join team', occurredAt: expect.any(Date) },
        { status: 'withdrawn', actorId: owner.userId, reason: 'Changed plans', occurredAt: expect.any(Date) },
      ],
    });
    const next = await requests.submit(owner, target, deadline());
    expect(next.id).not.toBe(id);
    await requests.reject(platform, next.id);
  });

  it('refuses a session revoked during a queued decision even if the actor becomes an admin', async () => {
    const { id } = await requests.submit(owner, { kind: 'registration' }, deadline());
    const grant = vi.fn();
    let approval: Promise<unknown>;
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM onboarding_requests WHERE id = ${id}::uuid FOR UPDATE`;
      approval = otherRequests.approve(promoted, id, 'registration', grant).catch(error => error);
      await vi.waitFor(async () => {
        const waiting = await tx.$queryRaw`
          SELECT DISTINCT pid FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
        `;
        expect(waiting).toHaveLength(1);
      }, { timeout: 3000 });
      await tx.user.update({ where: { id: promoted.userId }, data: { isAdmin: true } });
      await tx.session.update({ where: { id: promoted.sessionId }, data: { revokedAt: new Date() } });
    });
    expect(await approval!).toBeInstanceOf(ForbiddenException);
    expect(grant).not.toHaveBeenCalled();
    expect(await requests.history(owner, id)).toMatchObject({ status: 'pending', events: [{ status: 'pending' }] });
    await requests.withdraw(owner, id);
  });

  it('binds applicant actions to a live session of the owner', async () => {
    const expired = await db.session.create({
      data: { userId: owner.userId, tokenHash: randomUUID(), expiresAt: new Date(0) },
    });
    const target = { kind: 'registration' } as const;
    const stale = { ...owner, sessionId: expired.id };
    await expect(requests.submit(stale, target, deadline())).rejects.toThrow(ForbiddenException);
    const { id } = await requests.submit(owner, target, deadline());
    for (const actor of [stale, { ...owner, sessionId: platform.sessionId }]) {
      await expect(requests.history(actor, id)).rejects.toThrow(ForbiddenException);
      await expect(requests.withdraw(actor, id)).rejects.toThrow(ForbiddenException);
    }
    await requests.withdraw(owner, id);
  });

  it('records platform rejection, denies self-review and never dispatches the wrong grant', async () => {
    const target = { kind: 'workspace-creation', workspaceName: '  Example  ' } as const;
    const { id } = await requests.submit(owner, target, deadline());
    const grant = vi.fn();
    await expect(requests.approve(platform, id, 'registration', grant)).rejects.toThrow(ConflictException);
    await expect(requests.reject(reviewer, id)).rejects.toThrow(ForbiddenException);
    await requests.reject(platform, id, 'Already exists');
    await expect(requests.approve(platform, id, target.kind, grant)).rejects.toThrow(ConflictException);
    expect(grant).not.toHaveBeenCalled();
    expect(await requests.history(owner, id)).toMatchObject({
      workspaceName: 'Example', status: 'rejected',
      events: [{ status: 'pending' }, { status: 'rejected', actorId: platform.userId, reason: 'Already exists' }],
    });
    const own = await requests.submit(platform, target, deadline());
    await expect(requests.reject(platform, own.id)).rejects.toThrow(ForbiddenException);
    await expect(requests.reject({ ...platform, userId: platform.userId.toUpperCase() }, own.id))
      .rejects.toThrow(ForbiddenException);
    await requests.withdraw(platform, own.id);
  });

  it('requires current local admin authority and the workspace sign-in policy for elevation', async () => {
    const { id } = await requests.submit(owner, { ...membership, kind: 'elevation', requestedRole: 'admin' }, deadline());
    for (const actor of [platform, outsider, owner]) {
      await expect(requests.approve(actor, id, 'elevation', vi.fn())).rejects.toThrow(ForbiddenException);
    }
    await expect(requests.history(outsider, id)).rejects.toThrow(ForbiddenException);
    const where = { workspaceId_userId: { workspaceId, userId: reviewer.userId } };
    await db.workspaceMember.update({ where, data: { role: 'editor' } });
    await expect(requests.reject(reviewer, id)).rejects.toThrow(ForbiddenException);
    await db.workspaceMember.update({ where, data: { role: 'admin' } });
    await db.workspaceSettings.create({ data: { workspaceId, sessionMaxAgeHours: 1, updatedBy: reviewer.userId } });
    const stale = { ...reviewer, sessionCreatedAt: new Date(0).toISOString() };
    await expect(requests.reject(stale, id)).rejects.toThrow(ForbiddenException);
    await requests.reject(reviewer, id);
    expect((await requests.history(owner, id)).events[1]).toMatchObject({ actorId: reviewer.userId, reason: null });
  });

  it.each(['system', 'late approval'])('expires only after the deadline (%s) without granting', async via => {
    const { id } = await requests.submit(owner, membership, deadline());
    await expect(requests.expire(id)).rejects.toThrow(ConflictException);
    // Backdate the fixture without sleeping or replacing the database clock.
    await db.onboardingRequest.update({
      where: { id }, data: { createdAt: new Date(0), expiresAt: new Date(1000) },
    });
    const grant = vi.fn();
    if (via === 'system') await requests.expire(id);
    else await requests.approve(reviewer, id, membership.kind, grant, 'too late');
    expect(grant).not.toHaveBeenCalled();
    await expect(requests.withdraw(owner, id)).rejects.toThrow(ConflictException);
    expect(await db.requestNotification.count({ where: { requestId: id, status: 'expired', userId: owner.userId } })).toBe(1);
    expect(await requests.history(owner, id)).toMatchObject({
      status: 'expired', events: [{ status: 'pending' }, { status: 'expired', actorId: null, reason: null }],
    });
  });

  it('rolls back the claim, history and grant together on a failed approval', async () => {
    const { id } = await requests.submit(owner, membership, deadline());
    await expect(requests.approve(reviewer, id, membership.kind, async tx => {
      await tx.workspaceMember.create({ data: { workspaceId, userId: owner.userId } });
      throw new Error('grant failed');
    })).rejects.toThrow('grant failed');
    expect(await db.workspaceMember.count({ where: { workspaceId, userId: owner.userId } })).toBe(0);
    expect(await requests.history(owner, id)).toMatchObject({ status: 'pending', events: [{ status: 'pending' }] });
    await requests.withdraw(owner, id);
  });

  it.each(['approve', 'reject', 'withdraw'] as const)('serializes approval against a concurrent %s on another connection', async competing => {
    const { id } = await requests.submit(owner, membership, deadline());
    const grant = vi.fn(async (tx: Prisma.TransactionClient, request: OnboardingRequest) => {
      await tx.workspaceMember.create({
        data: { workspaceId: request.workspaceId!, userId: request.ownerId, role: request.requestedRole! },
      });
    });
    // Both transactions must reach the barrier before either reviewer decides.
    const pids = new Set<number>();
    const ready = Promise.withResolvers<void>();
    function decide(client: PrismaService, api: OnboardingRequestsService, actor: Principal) {
      return client.withTransaction(async () => {
        const [row] = await client.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        pids.add(row.pid);
        if (pids.size === 2) ready.resolve();
        await ready.promise;
        if (client === otherDb && competing === 'withdraw') return api.withdraw(owner, id);
        if (client === otherDb && competing === 'reject') return api.reject(actor, id, actor.email);
        return api.approve(actor, id, 'membership', grant, actor.email);
      });
    }
    const results = await Promise.allSettled([decide(db, requests, reviewer), decide(otherDb, otherRequests, second)]);
    expect(pids.size).toBe(2);
    expect(results.filter(r => r.status === 'rejected')).toEqual([{ status: 'rejected', reason: expect.any(ConflictException) }]);
    const winner = results[0].status === 'fulfilled' ? reviewer : second;
    const expected = { approve: 'approved', reject: 'rejected', withdraw: 'withdrawn' };
    const status = winner === reviewer ? 'approved' : expected[competing];
    const actor = status === 'withdrawn' ? owner : winner;
    expect(await requests.history(owner, id)).toMatchObject({
      status,
      events: [{ status: 'pending' }, { status, actorId: actor.userId, reason: actor === owner ? null : actor.email }],
    });
    await expect(requests.approve(reviewer, id, 'membership', grant)).rejects.toThrow(ConflictException);
    const delivered = await db.requestNotification.findMany({
      where: { requestId: id, userId: owner.userId, status: { not: 'pending' } }, select: { status: true },
    });
    expect(delivered).toEqual([{ status }]);
    expect(grant).toHaveBeenCalledTimes(status === 'approved' ? 1 : 0);
    const where = { workspaceId, userId: owner.userId };
    const members = await db.workspaceMember.findMany({ where, select: { role: true } });
    expect(members).toEqual(status === 'approved' ? [{ role: 'editor' }] : []);
    await db.workspaceMember.deleteMany({ where });
  });
});
