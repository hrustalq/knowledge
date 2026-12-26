import { describe, expect, it } from 'vitest';
import { DEV_PRINCIPAL, type Principal } from '../src/auth/principal.js';
import { toMeResponse } from '../src/auth/me-response.js';
import { FRESH_PLATFORM_ACCESS_POLICY as fresh } from '../src/auth/platform-access-policy.js';
import { workspaceCreationRefusal } from '../src/auth/workspace-creation.js';

const person: Principal = { ...DEV_PRINCIPAL, mode: 'session', isAdmin: false, emailVerified: true };
const selfService = { ...fresh, workspaceCreation: 'self-service' } as const;

describe('workspace creation and /me use the same policy (#2017)', () => {
  it.each([
    [person, selfService, null],
    [person, { ...fresh, registration: 'open' }, 'closed'],
    [person, { ...fresh, workspaceCreation: 'approval-required' }, 'closed'],
    [{ ...person, isAdmin: true }, fresh, null],
    [DEV_PRINCIPAL, fresh, null],
    [{ ...person, isAdmin: true, emailVerified: false }, selfService, 'closed'],
    [{ ...person, emailVerified: false }, { ...selfService, requireVerifiedEmail: false }, null],
    [{ ...person, isAdmin: true, mode: 'api-key', apiKey: { id: 'k', scope: 'write', workspaceId: 'w1' } }, selfService, 'pinned'],
    [{ ...person, isAdmin: true, mode: 'api-key', apiKey: { id: 'k', scope: 'read', workspaceId: null } }, selfService, 'closed'],
  ] as const)('reports direct creation only when allowed %#', (principal, policy, refusal) => {
    expect(workspaceCreationRefusal(principal, policy)).toBe(refusal);
    expect(toMeResponse(principal, [], policy, false)).toMatchObject({
      canCreateWorkspace: refusal === null, emailVerificationRequired: policy.requireVerifiedEmail,
    });
  });
});
