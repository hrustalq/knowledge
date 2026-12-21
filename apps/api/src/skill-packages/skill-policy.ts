// ---------------------------------------------------------------------------
// Skill scope policy (#1905, milestone 17 "Install and reuse Agent Skills
// across Knowledge agents", Phase 1 "Package format and access").
//
// One pure answer to "may this caller do this with a skill package at that
// scope": the six actions the rest of the milestone asks about, the stable
// reason a decision was refused, and the ordered rule table. Nothing here
// touches Nest, Prisma, storage or the clock — `SkillPolicyService` resolves
// the storage facts (`AccessScope`, the project row, `requireProjectManage`)
// and hands them in, so routes, agents and MCP ask the same rule without a
// second spelling.
//
// The only value imports are the two pure predicates the rule table names:
// `SKILL_TARGET_KINDS` (the closed target vocabulary) and `canSeeProject`
// (the shipped project visibility rule, which already honours guest grants
// and bypass).
// ---------------------------------------------------------------------------

import { SKILL_TARGET_KINDS, type SkillTarget } from '@knowledge/contracts/ai/skills';
import type { Principal } from '../auth/principal.js';
import { canSeeProject, type AccessScope } from '../permissions/access-scope.js';

/** The six things a caller can ask to do with a skill package. */
export const SKILL_POLICY_ACTIONS = ['manage', 'inspect-candidate', 'discover', 'load', 'read-file', 'execute'] as const;
export type SkillPolicyAction = (typeof SKILL_POLICY_ACTIONS)[number];

/**
 * The stable machine reason a decision was made. `allowed` is the only
 * accepting reason; every other reason names the first rule that refused.
 */
export type SkillPolicyReason =
  | 'allowed'
  | 'not-member' | 'guest' | 'not-admin' | 'not-manager' | 'not-owner'
  | 'foreign-workspace' | 'foreign-project' | 'project-hidden'
  | 'built-in-release-managed' | 'shared-context'
  | 'key-workspace' | 'key-project' | 'key-read-only' | 'key-capture'
  | 'invalid-target';

export interface SkillPolicyDecision { allowed: boolean; reason: SkillPolicyReason }

/** The turn's context: its workspace, and whether it is a shared agent/turn. */
export interface SkillPolicyContext { workspaceId: string; shared?: boolean }

const allow = (): SkillPolicyDecision => ({ allowed: true, reason: 'allowed' });
const deny = (reason: Exclude<SkillPolicyReason, 'allowed'>): SkillPolicyDecision => ({ allowed: false, reason });

/** The storage facts `SkillPolicyService` resolves before asking the pure rule. */
export interface SkillPolicyFacts {
  /** access scope for context.workspaceId; null when the caller is not a member (or the workspace is gone). */
  scope: AccessScope | null;
  /** project row for a project target, read from storage; null when absent or in another workspace. */
  project: { id: string; workspaceId: string; restricted: boolean } | null;
  /** requireProjectManage answer for a project target (inspection asks it with requireWriteKey: false); ignored otherwise. */
  projectManage: boolean;
}

/**
 * Decide one skill action against one target. The first failing rule wins, in
 * this order:
 *
 * 1. `invalid-target` — `target.kind` is not one of the four target kinds;
 * 2. `foreign-workspace` — a scoped target names another workspace than the
 *    turn's (`built-in` carries no workspace and passes);
 * 3. `foreign-project` — a project target whose stored project is missing, is
 *    another project, or belongs to another workspace;
 * 4. key ceilings and pins, ahead of any admin bypass: `key-workspace` for a
 *    key pinned to another workspace, `key-project` for a key pinned to other
 *    projects, then `key-read-only` / `key-capture` for `manage` and `execute`
 *    on a key that is not a write key. `discover`, `load`, `read-file` and
 *    `inspect-candidate` pass any key scope;
 * 5. `not-member` when there is no scope, then the target's own rule:
 *    - `built-in` is release-managed: `manage` and `inspect-candidate` are
 *      `built-in-release-managed`, reads are allowed to any member (guest
 *      included), and `execute` needs `scope.bypass` (else `not-manager`);
 *    - `workspace`: `manage`, `inspect-candidate` and `execute` need
 *      `scope.bypass` (else `not-admin`), reads need a non-guest (`guest`);
 *    - `project`: `canSeeProject` must hold (`project-hidden` for every role,
 *      admin bypass included in the check), reads then pass, and `manage`,
 *      `inspect-candidate` and `execute` need `facts.projectManage`
 *      (`not-manager` otherwise — an editor without a grant, a viewer and a
 *      foreign project all land there);
 *    - `personal`: only the owner (`not-owner` for everyone else, admins and
 *      dev included); the owner is refused as `guest` in a guest scope and as
 *      `shared-context` on a shared agent/turn, and is otherwise allowed all
 *      six actions. Bypass never opens someone else's personal row.
 */
export function decideSkillPolicy(
  principal: Pick<Principal, 'userId' | 'isAdmin' | 'mode' | 'apiKey'>,
  action: SkillPolicyAction,
  target: SkillTarget,
  context: SkillPolicyContext,
  facts: SkillPolicyFacts,
): SkillPolicyDecision {
  if (!(SKILL_TARGET_KINDS as readonly string[]).includes(target.kind)) return deny('invalid-target');

  if (target.kind !== 'built-in' && target.workspaceId !== context.workspaceId) return deny('foreign-workspace');

  if (target.kind === 'project') {
    const project = facts.project;
    if (!project || project.id !== target.projectId || project.workspaceId !== target.workspaceId) {
      return deny('foreign-project');
    }
  }

  const key = principal.apiKey;
  if (key) {
    if (key.workspaceId && key.workspaceId !== context.workspaceId) return deny('key-workspace');
    const pins = key.projectIds;
    if (target.kind === 'project' && pins && pins.length > 0 && !pins.includes(target.projectId)) {
      return deny('key-project');
    }
    if (action === 'manage' || action === 'execute') {
      if (key.scope !== 'write') return deny(key.scope === 'capture' ? 'key-capture' : 'key-read-only');
    }
  }

  const scope = facts.scope;
  if (scope === null) return deny('not-member');

  switch (target.kind) {
    case 'built-in':
      if (action === 'manage' || action === 'inspect-candidate') return deny('built-in-release-managed');
      if (action === 'execute') return scope.bypass ? allow() : deny('not-manager');
      return allow();
    case 'workspace':
      if (action === 'discover' || action === 'load' || action === 'read-file') {
        return scope.guest ? deny('guest') : allow();
      }
      return scope.bypass ? allow() : deny('not-admin');
    case 'project': {
      const project = facts.project!;
      if (!canSeeProject(scope, project)) return deny('project-hidden');
      if (action === 'discover' || action === 'load' || action === 'read-file') return allow();
      return facts.projectManage ? allow() : deny('not-manager');
    }
    case 'personal':
      if (principal.userId !== target.ownerId) return deny('not-owner');
      if (scope.guest) return deny('guest');
      if (context.shared === true) return deny('shared-context');
      return allow();
  }

  return deny('invalid-target');
}
