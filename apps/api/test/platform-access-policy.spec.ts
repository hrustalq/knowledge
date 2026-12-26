import { describe, expect, it } from 'vitest';
import {
  FRESH_PLATFORM_ACCESS_POLICY as fresh,
  registrationDecision,
  workspaceCreationDecision,
  type PlatformAccessPolicy,
} from '../src/auth/platform-access-policy.js';
import { DEV_PRINCIPAL, type Principal } from '../src/auth/principal.js';

const direct = { via: 'direct', eligible: true, emailVerified: true } as const;
const member: Principal = { ...DEV_PRINCIPAL, mode: 'session', isAdmin: false, emailVerified: true };
const admin = { ...member, isAdmin: true };
const workspaceId = '22222222-2222-4222-8222-222222222222';
const open = {
  ...fresh, registration: 'open', workspaceCreation: 'self-service',
  defaultMembership: { workspaceId, role: 'admin' },
} as const satisfies PlatformAccessPolicy;

describe('independent platform access policies (#2014)', () => {
  it('starts production invitation-only, with verified sessions, operator creation and no demo grant', () => {
    expect(fresh).toEqual({
      registration: 'invitation-only', workspaceCreation: 'admin-only', requireVerifiedEmail: true, defaultMembership: null,
    });
    expect(registrationDecision(fresh, direct)).toEqual({ outcome: 'deny' });
    expect(workspaceCreationDecision(fresh, member, true)).toBe('deny');
    expect(workspaceCreationDecision(fresh, admin, true)).toBe('allow');
    expect(workspaceCreationDecision(fresh, DEV_PRINCIPAL, true)).toBe('allow');
  });

  it.each([
    ['invitation-only', 'self-service', 'deny', 'allow'],
    ['invitation-only', 'approval-required', 'deny', 'approval-required'],
    ['invitation-only', 'admin-only', 'deny', 'deny'],
    ['approval-required', 'self-service', 'approval-required', 'allow'],
    ['approval-required', 'approval-required', 'approval-required', 'approval-required'],
    ['approval-required', 'admin-only', 'approval-required', 'deny'],
    ['open', 'self-service', 'allow', 'allow'],
    ['open', 'approval-required', 'allow', 'approval-required'],
    ['open', 'admin-only', 'allow', 'deny'],
  ])('decides %s registration independently of %s creation for an existing member', (registration, workspaceCreation, signup, create) => {
    const policy = { ...fresh, registration, workspaceCreation };
    expect(registrationDecision(policy, direct).outcome).toBe(signup);
    expect(workspaceCreationDecision(policy, member, true)).toBe(create);
  });

  it.each(['invitation', 'sso', 'scim'] as const)('keeps an authorized %s grant separate from public signup and enrollment', via => {
    const attempt = { ...direct, via };
    for (const registration of ['invitation-only', 'approval-required', 'open']) {
      const policy = { ...open, registration };
      expect(registrationDecision(policy, attempt)).toEqual({ outcome: 'allow', defaultMembership: null });
      expect(registrationDecision(policy, { ...attempt, eligible: false })).toEqual({ outcome: 'deny' });
      expect(registrationDecision(policy, { ...attempt, emailVerified: false })).toEqual({ outcome: 'verify' });
    }
  });

  it('never treats open registration or optional verification as proof of eligibility', () => {
    const policy = { ...open, requireVerifiedEmail: false };
    expect(registrationDecision(policy, { ...direct, eligible: false })).toEqual({ outcome: 'deny' });
    expect(registrationDecision(policy, { ...direct, via: 'invitation', eligible: false })).toEqual({ outcome: 'deny' });
  });

  it.each(['viewer', 'editor', 'admin'])('returns only the configured workspace %s grant for an eligible direct signup', role => {
    const defaultMembership = { workspaceId, role };
    expect(registrationDecision({ ...open, defaultMembership }, direct)).toEqual({ outcome: 'allow', defaultMembership });
  });

  it('can disable enrollment without closing signup or granting creation', () => {
    const policy = { ...fresh, registration: 'open' };
    expect(registrationDecision(policy, direct)).toEqual({ outcome: 'allow', defaultMembership: null });
    expect(workspaceCreationDecision(policy, member, true)).toBe('deny');
  });

  it('holds grants and creation until verification when required, including for admin sessions', () => {
    const unverified = { ...direct, emailVerified: false };
    const session = { ...admin, emailVerified: false };
    expect(registrationDecision(open, unverified)).toEqual({ outcome: 'verify' });
    expect(workspaceCreationDecision(fresh, session, true)).toBe('verify');
    const optional = { ...open, requireVerifiedEmail: false };
    expect(registrationDecision(optional, unverified)).toEqual({ outcome: 'allow', defaultMembership: open.defaultMembership });
    expect(workspaceCreationDecision(optional, session, true)).toBe('allow');
  });

  it('does not grant membership or allow creation while registration is pending', () => {
    const policy = { ...open, registration: 'approval-required' };
    expect(registrationDecision(policy, direct)).toEqual({ outcome: 'approval-required' });
    expect(workspaceCreationDecision(policy, member, false)).toBe('deny');
  });

  it('keeps scoped keys restricted even for platform admins', () => {
    const key = { id: 'k', scope: 'write', workspaceId: null } as const;
    const principal = { ...admin, mode: 'api-key', apiKey: key } as const;
    expect(workspaceCreationDecision(fresh, principal, true)).toBe('allow');
    // Email verification gates sessions. An unrestricted key retains its existing authority.
    expect(workspaceCreationDecision(fresh, { ...principal, emailVerified: false }, true)).toBe('allow');
    const restrictions: Partial<NonNullable<Principal['apiKey']>>[] = [
      { workspaceId }, { scope: 'read' }, { scope: 'capture' }, { install: true },
      { toolsets: ['core'] }, { projectIds: ['p'] },
      { oauth: { clientId: 'client', signInMethod: 'password', signInProviderId: null, grantedAt: '2026-01-01' } },
    ];
    for (const restriction of restrictions) {
      const apiKey = { ...key, ...restriction };
      expect(workspaceCreationDecision(open, { ...principal, apiKey }, true)).toBe('deny');
    }
    expect(workspaceCreationDecision(open, { ...principal, apiKey: undefined }, true)).toBe('deny');
    expect(workspaceCreationDecision(open, { ...admin, apiKey: { ...key, workspaceId } }, true)).toBe('deny');
  });

  it.each([
    null,
    {},
    { ...open, registration: 'unknown' },
    { ...open, workspaceCreation: 'unknown' },
    { ...open, requireVerifiedEmail: 'false' },
    { ...open, defaultMembership: undefined },
    { ...open, futureRestriction: true },
    { ...open, defaultMembership: { workspaceId } },
    { ...open, defaultMembership: { role: 'admin' } },
    { ...open, defaultMembership: { workspaceId: 'bad', role: 'viewer' } },
    { ...open, defaultMembership: { workspaceId, role: 'guest' } },
    { ...open, defaultMembership: { workspaceId, role: 'platform-admin' } },
    { ...open, defaultMembership: { workspaceId, role: 'admin', isAdmin: true } },
  ])('fails closed for an unsupported snapshot %#', snapshot => {
    expect(registrationDecision(snapshot, direct)).toEqual({ outcome: 'deny' });
    expect(workspaceCreationDecision(snapshot, admin, true)).toBe('deny');
  });
});
