import { randomUUID } from 'node:crypto';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { describe, expect, it, vi } from 'vitest';
import { AclGuard } from '../src/auth/acl.guard.js';
import { WorkspaceDiscoveryController } from '../src/workspaces/workspace-discovery.controller.js';

const workspaceId = randomUUID();

function guard(method: keyof WorkspaceDiscoveryController, mode = 'session') {
  const access = {
    requireLocalAdmin: vi.fn().mockRejectedValue(new NotFoundException()),
    workspaceExists: vi.fn().mockResolvedValue(workspaceId),
    requireRole: vi.fn(),
  };
  const acl = new AclGuard(new Reflector(), access as never, {} as never, {} as never, {} as never);
  const req = { principal: { mode, sessionId: randomUUID() }, params: { id: workspaceId }, method: 'POST' };
  const result = acl.canActivate({
    getHandler: () => WorkspaceDiscoveryController.prototype[method],
    getClass: () => WorkspaceDiscoveryController,
    switchToHttp: () => ({ getRequest: () => req }),
  } as never);
  return { result, access };
}

describe('workspace discovery routes (#2022)', () => {
  it.each(['settings', 'configure', 'decide'] as const)('hides %s before workspace and policy resolution', async method => {
    const { result, access } = guard(method);
    await expect(result).rejects.toThrow(NotFoundException);
    expect(access.requireLocalAdmin).toHaveBeenCalledWith(expect.anything(), workspaceId);
    expect(access.workspaceExists).not.toHaveBeenCalled();
    expect(access.requireRole).not.toHaveBeenCalled();
  });

  it.each(['list', 'submit'] as const)('admits only sessions to %s without probing a workspace', async method => {
    await expect(guard(method, 'api-key').result).rejects.toThrow(ForbiddenException);
    const { result, access } = guard(method);
    await expect(result).resolves.toBe(true);
    expect(access.workspaceExists).not.toHaveBeenCalled();
    expect(access.requireRole).not.toHaveBeenCalled();
  });
});
