import { UUID_RE } from '@knowledge/contracts/ids';
import { DEFAULT_MEMBERSHIP_ROLES, REGISTRATION_MODES, WORKSPACE_CREATION_MODES } from '@knowledge/contracts/identity';
import { z } from 'zod';
import { isPlatformAdmin, type Principal } from './principal.js';

/** A complete snapshot. Never fill in missing or unknown settings from another version. */
export const platformAccessPolicySchema = z.strictObject({
  registration: z.enum(REGISTRATION_MODES),
  workspaceCreation: z.enum(WORKSPACE_CREATION_MODES),
  requireVerifiedEmail: z.boolean(),
  defaultMembership: z.strictObject({
    workspaceId: z.string().regex(UUID_RE),
    role: z.enum(DEFAULT_MEMBERSHIP_ROLES),
  }).nullable(),
});
export type PlatformAccessPolicy = z.infer<typeof platformAccessPolicySchema>;

/** New production installations only. An upgrade must preserve its effective settings. */
export const FRESH_PLATFORM_ACCESS_POLICY = {
  registration: 'invitation-only',
  workspaceCreation: 'admin-only',
  requireVerifiedEmail: true,
  defaultMembership: null,
} as const satisfies PlatformAccessPolicy;

interface RegistrationAttempt {
  via: 'direct' | 'invitation' | 'sso' | 'scim';
  /** Server checked identity, provider rules and, where applicable, the current grant. */
  eligible: boolean;
  emailVerified: boolean;
}

type RegistrationDecision =
  | { outcome: 'deny' | 'verify' | 'approval-required' }
  | { outcome: 'allow'; defaultMembership: PlatformAccessPolicy['defaultMembership'] };

/** Only an uninvited signup can receive the default. Never fall back from a refused grant. */
export function registrationDecision(snapshot: unknown, attempt: RegistrationAttempt): RegistrationDecision {
  const parsed = platformAccessPolicySchema.safeParse(snapshot);
  if (!parsed.success || attempt.eligible !== true) return { outcome: 'deny' };
  const policy = parsed.data;
  const needsVerification = policy.requireVerifiedEmail && attempt.emailVerified !== true;

  switch (attempt.via) {
    case 'direct':
      if (policy.registration === 'invitation-only') return { outcome: 'deny' };
      if (needsVerification) return { outcome: 'verify' };
      if (policy.registration === 'approval-required') return { outcome: 'approval-required' };
      if (policy.registration === 'open') return { outcome: 'allow', defaultMembership: policy.defaultMembership };
      return { outcome: 'deny' };
    case 'invitation':
    case 'sso':
    case 'scim':
      if (needsVerification) return { outcome: 'verify' };
      return { outcome: 'allow', defaultMembership: null };
    default:
      return { outcome: 'deny' };
  }
}

/** A registered person needs no existing membership. A pending applicant cannot create. */
export function workspaceCreationDecision(
  snapshot: unknown,
  principal: Pick<Principal, 'mode' | 'isAdmin' | 'emailVerified' | 'apiKey'>,
  registered: boolean,
): 'allow' | 'deny' | 'verify' | 'approval-required' {
  const parsed = platformAccessPolicySchema.safeParse(snapshot);
  if (!parsed.success || registered !== true) return 'deny';
  const policy = parsed.data;
  if (principal.apiKey && principal.mode !== 'api-key') return 'deny';
  if (principal.mode === 'api-key') {
    const key = principal.apiKey;
    if (key?.scope !== 'write' || key.workspaceId !== null) return 'deny';
    if (key.toolsets || key.install || key.oauth || key.projectIds) return 'deny';
  } else if (principal.mode === 'session') {
    if (policy.requireVerifiedEmail && principal.emailVerified !== true) return 'verify';
  } else if (principal.mode !== 'dev') {
    return 'deny';
  }
  if (isPlatformAdmin(principal) || policy.workspaceCreation === 'self-service') return 'allow';
  if (policy.workspaceCreation === 'approval-required') return 'approval-required';
  return 'deny';
}
