import type { Principal } from './principal.js';
import { workspaceCreationDecision, type PlatformAccessPolicy } from './platform-access-policy.js';

/** The same answer for POST /workspaces, /me and the permission catalogue.
 * Every authenticated account is registered until pending accounts exist (#2021).
 * An approval request is never permission to create directly. */
export function workspaceCreationRefusal(principal: Principal, policy: PlatformAccessPolicy): 'pinned' | 'closed' | null {
  if (principal.apiKey?.workspaceId) return 'pinned';
  return workspaceCreationDecision(policy, principal, true) === 'allow' ? null : 'closed';
}
