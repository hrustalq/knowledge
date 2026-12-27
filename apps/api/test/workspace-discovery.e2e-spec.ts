import { randomUUID } from 'node:crypto';
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AccessService } from '../src/auth/access.service.js';
import { AuditService } from '../src/auth/audit.service.js';
import { AuthPolicyService } from '../src/auth/auth-policy.service.js';
import { OnboardingRequestsService } from '../src/auth/onboarding-requests.service.js';
import { DEV_PRINCIPAL, type Principal } from '../src/auth/principal.js';
import type { Env } from '../src/config/env.js';
import type { AccessCacheService } from '../src/permissions/access-cache.service.js';
import type { AclEventsService } from '../src/permissions/acl-events.service.js';
import { createPrismaService } from '../src/prisma/prisma.service.js';
import { WorkspaceDiscoveryService } from '../src/workspaces/workspace-discovery.service.js';

const db = createPrismaService();
const config = new ConfigService<Env, true>({ AUTH_SESSION_TTL_HOURS: 24 });
const audit = { record: vi.fn() } as unknown as AuditService;
const policy = new AuthPolicyService(db, config, audit);
const access = new AccessService(db, policy, {} as AccessCacheService);
const requests = new OnboardingRequestsService(db, policy);
const changed = vi.fn();
const discovery = new WorkspaceDiscoveryService(db, requests, audit, { permissionsChanged: changed } as unknown as AclEventsService);
const domain = randomUUID() + '.test';
function person(isAdmin = false): Principal {
  const userId = randomUUID();
  return { ...DEV_PRINCIPAL, mode: 'session', userId, email: userId + '@' + domain, isAdmin, sessionId: randomUUID() };
}
const admin = person();
const outsider = person();
const platform = person(true);
const applicant = person();
const member = person();
const late = person();
const people = [admin, outsider, platform, applicant, member, late];
const workspaceId = randomUUID();
const privateId = randomUUID();
const otherId = randomUUID();
const ids = [workspaceId, privateId, otherId];
const userId = applicant.userId;
const target = { workspaceId, userId };

beforeAll(async () => {
  await db.user.createMany({ data: people.map(({ userId: id, email, isAdmin }) => ({
    id, email, displayName: email, isAdmin, emailVerifiedAt: new Date(),
  })) });
  await db.session.createMany({ data: people.map(({ userId, sessionId }) => ({
    id: sessionId, userId, tokenHash: randomUUID(), expiresAt: new Date(Date.now() + 3600000),
  })) });
  await db.workspace.createMany({ data: ids.map(id => ({ id, name: id })) });
  await db.workspaceMember.createMany({ data: [
    { workspaceId, userId: admin.userId, role: 'admin' },
    { workspaceId: otherId, userId: outsider.userId, role: 'admin' },
    { workspaceId, userId: member.userId, role: 'viewer', trustedOperator: true },
  ] });
});

afterAll(async () => {
  const workspaceId = { in: ids };
  const userId = { in: people.map(p => p.userId) };
  await db.onboardingRequest.deleteMany({ where: { ownerId: userId } });
  await db.ssoDomain.deleteMany({ where: { workspaceId } });
  await db.workspaceMember.deleteMany({ where: { workspaceId } });
  await db.workspace.deleteMany({ where: { id: workspaceId } });
  await db.session.deleteMany({ where: { userId } });
  await db.user.deleteMany({ where: { id: userId } });
  await db.$disconnect();
});

describe('verified workspace discovery (#2022)', () => {
  it('starts private and returns the same refusal for unknown, private and ineligible targets', async () => {
    expect(await discovery.settings(workspaceId)).toEqual({ mode: 'private' });
    await expect(discovery.configure(outsider, workspaceId, 'verified')).rejects.toThrow(ForbiddenException);
    await discovery.configure(admin, workspaceId, 'domain');
    await db.ssoDomain.create({ data: { workspaceId, domain, verificationToken: randomUUID() } });
    for (const id of [randomUUID(), privateId, workspaceId]) {
      await expect(discovery.submit(applicant, id, 'viewer')).rejects.toEqual(new NotFoundException());
      await expect(access.requireLocalAdmin(outsider, id)).rejects.toEqual(new NotFoundException());
    }
    const visible = async () => (await discovery.list(applicant)).workspaces.filter(w => ids.includes(w.workspaceId));
    expect(await visible()).toEqual([]);
    await db.ssoDomain.update({ where: { domain }, data: { verifiedAt: new Date() } });
    await db.user.update({ where: { id: userId }, data: { emailVerifiedAt: null } });
    await expect(discovery.list(applicant)).rejects.toThrow(ForbiddenException);
    await expect(discovery.submit(applicant, workspaceId, 'viewer')).rejects.toThrow(ForbiddenException);
    await db.user.update({ where: { id: userId }, data: { emailVerifiedAt: new Date(), email: userId + '@sub.' + domain } });
    expect(await visible()).toEqual([]);
    await db.user.update({ where: { id: userId }, data: { email: applicant.email } });
    await expect(discovery.list({ ...applicant, mode: 'api-key' })).rejects.toThrow(ForbiddenException);
    expect(await visible()).toEqual([{
      workspaceId, slug: (await db.workspace.findUniqueOrThrow({ where: { id: workspaceId } })).slug, name: workspaceId, roles: ['viewer', 'editor', 'admin'], kind: 'membership', request: null,
    }]);
  });

  it('rechecks proof, account and opt-in, rejects foreign admins and grants exactly once', async () => {
    await discovery.configure(admin, workspaceId, 'domain');
    await db.ssoDomain.upsert({
      where: { domain }, create: { workspaceId, domain, verifiedAt: new Date(), verificationToken: randomUUID() },
      update: { verifiedAt: new Date() },
    });
    const apply = () => discovery.submit(applicant, workspaceId, 'editor', '  Work with team  ');
    const [first, second] = await Promise.all([apply(), apply()]);
    expect(second).toEqual(first);
    const { id } = first;
    expect((await requests.history(admin, id)).events[0].reason).toBe('Work with team');
    await expect(discovery.submit(applicant, workspaceId, 'admin')).rejects.toThrow(ConflictException);
    const approve = (actor = admin) => discovery.decide(actor, workspaceId, id, 'approve');
    for (const actor of [platform, outsider, applicant]) await expect(approve(actor)).rejects.toThrow(ForbiddenException);
    await expect(discovery.decide(outsider, otherId, id, 'reject')).rejects.toThrow(NotFoundException);
    await db.ssoDomain.update({ where: { domain }, data: { verifiedAt: null } });
    await expect(approve()).rejects.toThrow(ConflictException);
    await discovery.configure(admin, workspaceId, 'private');
    await expect(approve()).rejects.toThrow(ConflictException);
    await discovery.configure(admin, workspaceId, 'verified');
    await db.user.update({ where: { id: userId }, data: { disabledAt: new Date() } });
    await expect(approve()).rejects.toThrow(ForbiddenException);
    await db.user.update({ where: { id: userId }, data: { disabledAt: null } });
    expect(await db.workspaceMember.count({ where: target })).toBe(0);
    const decisions = await Promise.allSettled([approve(), approve()]);
    expect(decisions.filter(d => d.status === 'fulfilled')).toHaveLength(1);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(await apply()).toMatchObject({ id, status: 'approved' });
    expect(await db.workspaceMember.findMany({ where: target })).toMatchObject([{ role: 'editor', trustedOperator: false }]);
    expect((await discovery.list(applicant)).workspaces.find(w => w.workspaceId === workspaceId))
      .toMatchObject({ kind: 'elevation', roles: ['admin'], request: { status: 'approved' } });
  });

  it('never takes over a synced role or downgrades a concurrent grant', async () => {
    await discovery.configure(admin, workspaceId, 'verified');
    const where = { workspaceId_userId: { workspaceId, userId: member.userId } };
    await expect(discovery.submit(member, workspaceId, 'viewer')).rejects.toThrow(ConflictException);
    const { id } = await discovery.submit(member, workspaceId, 'editor');
    const approve = () => discovery.decide(admin, workspaceId, id, 'approve');
    await db.workspaceMember.update({ where, data: { source: 'scim' } });
    await expect(approve()).rejects.toThrow(ConflictException);
    await db.workspaceMember.update({ where, data: { source: 'manual', role: 'admin' } });
    await expect(approve()).rejects.toThrow(ConflictException);
    await db.workspaceMember.update({ where, data: { role: 'viewer' } });
    await approve();
    expect(await db.workspaceMember.findUnique({ where })).toMatchObject({ role: 'editor', trustedOperator: true });
  });

  it('shows rejection and expiry, requires an intentional reapplication and respects an intervening membership', async () => {
    await discovery.configure(admin, workspaceId, 'verified');
    const apply = (previous?: string) => discovery.submit(late, workspaceId, 'viewer', undefined, previous);
    const first = await apply();
    await discovery.decide(admin, workspaceId, first.id, 'reject', 'Please contact us');
    expect(await apply()).toMatchObject({ id: first.id, status: 'rejected', reason: 'Please contact us' });
    const next = await apply(first.id);
    await db.onboardingRequest.update({ where: { id: next.id }, data: { createdAt: new Date(0), expiresAt: new Date(1000) } });
    // Keep creation order for the backdated fixtures.
    await db.onboardingRequest.update({ where: { id: first.id }, data: { createdAt: new Date(-1000) } });
    expect(await apply()).toMatchObject({ id: next.id, status: 'expired' });
    const retry = await apply(next.id);
    expect((await requests.history(late, next.id)).status).toBe('expired');
    await db.workspaceMember.create({ data: { workspaceId, userId: late.userId, role: 'admin' } });
    await expect(discovery.decide(admin, workspaceId, retry.id, 'approve')).rejects.toThrow(ConflictException);
    expect((await requests.history(late, retry.id)).status).toBe('pending');
  });

  it('matches the verified ASCII domain for both forms of an internationalized address', async () => {
    const ascii = 'xn--bcher-kva.' + domain;
    await discovery.configure(outsider, otherId, 'domain');
    await db.ssoDomain.create({ data: { workspaceId: otherId, domain: ascii, verifiedAt: new Date(), verificationToken: randomUUID() } });
    const where = { id: admin.userId };
    await db.user.update({ where, data: { email: admin.userId + '@bücher.' + domain } });
    expect((await discovery.list(admin)).workspaces.map(w => w.workspaceId)).toContain(otherId);
    const request = await discovery.submit(admin, otherId, 'viewer');
    await db.user.update({ where, data: { email: admin.userId + '@' + ascii } });
    expect((await discovery.list(admin)).workspaces.map(w => w.workspaceId)).toContain(otherId);
    await expect(discovery.decide(outsider, otherId, request.id, 'approve')).resolves.toMatchObject({ status: 'approved' });
  });
});

describe('local review and status after discovery closes (#2025)', () => {
  it('retains personal history without disclosing private names and refuses stale, foreign and implicit reviewers', async () => {
    await discovery.configure(outsider, otherId, 'verified');
    const { id } = await discovery.submit(applicant, otherId, 'admin', 'Operations');
    const queue = () => discovery.queue(outsider, otherId);
    const mine = async () => (await discovery.mine({ ...applicant, emailVerified: true })).items.find(row => row.id === id);
    const pending = (await queue()).items.find(row => row.id === id)!;
    expect(pending).toMatchObject({ applicant: applicant.email, justification: 'Operations', requestedRole: 'admin', status: 'pending' });
    expect((await mine())?.workspaceName).toContain(otherId);
    await expect(discovery.queue(platform, otherId)).rejects.toThrow(ForbiddenException);
    await expect(discovery.queue(admin, otherId)).rejects.toThrow(ForbiddenException);
    await expect(discovery.withdraw(outsider, id)).rejects.toThrow(NotFoundException);
    await discovery.configure(outsider, otherId, 'private');
    expect(await mine()).toMatchObject({ workspaceName: null, status: 'pending' });
    expect((await queue()).items.find(row => row.id === id)?.canApprove).toBe(false);
    await discovery.withdraw(applicant, id);
    await expect(discovery.decide(outsider, otherId, id, 'approve')).rejects.toThrow(ConflictException);
    expect(await mine()).toMatchObject({ status: 'withdrawn', closedAt: expect.any(String) });
    expect((await queue()).items.find(row => row.id === id)).toMatchObject({ status: 'withdrawn', canApprove: false });
    expect(await db.workspaceMember.count({ where: { workspaceId: otherId, userId } })).toBe(0);
    expect(await db.requestNotification.count({ where: { requestId: id, userId: platform.userId } })).toBe(0);
    expect(await db.requestNotification.count({ where: { requestId: id, userId: outsider.userId } })).toBe(2);
  });
});
