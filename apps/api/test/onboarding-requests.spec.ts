import { randomUUID } from 'node:crypto';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { AuthPolicyService } from '../src/auth/auth-policy.service.js';
import { OnboardingRequestsService } from '../src/auth/onboarding-requests.service.js';
import { DEV_PRINCIPAL, type Principal } from '../src/auth/principal.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';

const userId = randomUUID();
const owner: Principal = { ...DEV_PRINCIPAL, mode: 'session', isAdmin: false, userId, sessionId: randomUUID() };
const workspaceId = randomUUID();
const deadline = new Date(Date.now() + 60_000);
type Target = Parameters<OnboardingRequestsService['submit']>[1];

function setup() {
  const create = vi.fn();
  const withTransaction = vi.fn((fn: () => Promise<unknown>) => fn());
  const db = { onboardingRequest: { create }, withTransaction, $queryRaw: vi.fn().mockResolvedValue([{ id: workspaceId }]) };
  return { create, withTransaction, requests: new OnboardingRequestsService(db as unknown as PrismaService, {} as AuthPolicyService) };
}

describe('onboarding request boundary (#2020)', () => {
  it.each([
    { kind: 'registration', ownerId: randomUUID() },
    { kind: 'registration', status: 'approved' },
    { kind: 'workspace-creation', workspaceName: '  ' },
    { kind: 'workspace-creation', workspaceName: 'Example', workspaceId },
    { kind: 'membership', requestedRole: 'viewer' },
    { kind: 'membership', workspaceId, requestedRole: 'guest' },
    { kind: 'elevation', workspaceId, requestedRole: 'platform-admin' },
    { kind: 'project', workspaceId, requestedRole: 'admin' },
  ])('rejects a malformed or over-specified target %j', async target => {
    const { requests, withTransaction } = setup();
    await expect(requests.submit(owner, target as Target, deadline)).rejects.toThrow(BadRequestException);
    expect(withTransaction).not.toHaveBeenCalled();
  });

  it('binds the opening event and request to the same applicant', async () => {
    const { requests, create } = setup();
    const target = { kind: 'membership', workspaceId, requestedRole: 'viewer' } as const;
    await requests.submit(owner, target, deadline, '   ');
    expect(create).toHaveBeenCalledWith({ data: {
      ...target, expiresAt: deadline, ownerId: userId,
      events: { create: { status: 'pending', actorId: userId, reason: null } },
    } });
    await expect(requests.submit(owner, target, new Date(0))).rejects.toThrow(BadRequestException);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('keeps non-session principals out of applicant and reviewer operations', async () => {
    const { requests, withTransaction } = setup();
    const key: Principal = { ...owner, mode: 'api-key', apiKey: { id: 'key', scope: 'write', workspaceId } };
    for (const actor of [key, { ...owner, sessionId: undefined }, DEV_PRINCIPAL]) {
      await expect(requests.submit(actor, { kind: 'registration' }, deadline)).rejects.toThrow(ForbiddenException);
      await expect(requests.history(actor, 'id')).rejects.toThrow(ForbiddenException);
      await expect(requests.withdraw(actor, 'id')).rejects.toThrow(ForbiddenException);
      await expect(requests.reject(actor, 'id')).rejects.toThrow(ForbiddenException);
      await expect(requests.approve(actor, 'id', 'registration', vi.fn())).rejects.toThrow(ForbiddenException);
    }
    expect(withTransaction).not.toHaveBeenCalled();
  });
});
