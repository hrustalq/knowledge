// ---------------------------------------------------------------------------
// Skill task-role normalization and matching (#1939, milestone 17 "Install
// and reuse Agent Skills across Knowledge agents", Phase 1 of 7).
//
// Pure helper: no Nest, no database, no Node built-ins, no filesystem, no
// network and no authorization import. The vocabulary
// (SKILL_TASK_ROLES, SkillTaskRole, isSkillTaskRole) comes from
// @knowledge/contracts/ai/skills (#1901). Scope controls access; a task role
// selects which work an installed package may guide. A role match never
// confers access: the caller supplies its scope fact as `inScope`, and this
// module only reports `{ eligible, role, reason }`.
//
// Nothing here is wired into a chat turn: AiSkillsService.forTurn and the
// generated stacks stay untouched; package installations use this matcher
// beside them.
// ---------------------------------------------------------------------------
import { isSkillTaskRole, SKILL_TASK_ROLES, type SkillTaskRole } from '@knowledge/contracts/ai/skills';

/** Strings a caller may send to mean "every role"; always refused as `role-wildcard`. */
const SKILL_ROLE_WILDCARDS: readonly string[] = ['*', 'all', 'any'];

/** The outcome of normalizing one role assignment: the ordered roles, or the stable refusal. */
export type SkillRoleNormalization =
  | { ok: true; taskRoles: SkillTaskRole[] }
  | { ok: false; code: 'invalid-role'; reason: string };

/** The one refusal shape for every normalization rule. */
function invalidRole(reason: string): SkillRoleNormalization {
  return { ok: false, code: 'invalid-role', reason };
}

/**
 * A plain JSON object and nothing else — the rule `connectors/plugins.ts`
 * holds: an array, a class instance, a `Date` or a prototype-carrying object
 * is refused, because `Object.keys` sees only own keys and an inherited key
 * would otherwise walk past the exact-key check. Plain means
 * `Object.prototype` or a `null` prototype, the same predicate the contracts
 * validators and the sibling SKILL.md parser use — a null-prototype object
 * cannot carry an inherited key.
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Validate a raw role assignment array: non-empty, every entry one of the four
 * exact {@link SKILL_TASK_ROLES}, no wildcards, deduplicated, returned in the
 * catalog order of SKILL_TASK_ROLES. Refuses with `not-an-array`,
 * `roles-empty`, `role-not-string`, `role-wildcard` or `role-unknown:<value>`
 * — never trims, case-folds or repairs an entry. The first bad entry decides
 * the reason; the returned array is newly allocated.
 */
export function normalizeSkillTaskRoles(value: unknown): SkillRoleNormalization {
  if (!Array.isArray(value)) return invalidRole('not-an-array');
  if (value.length === 0) return invalidRole('roles-empty');
  const selected = new Set<SkillTaskRole>();
  for (const entry of value) {
    if (typeof entry !== 'string') return invalidRole('role-not-string');
    if (SKILL_ROLE_WILDCARDS.includes(entry)) return invalidRole('role-wildcard');
    if (!isSkillTaskRole(entry)) return invalidRole(`role-unknown:${entry}`);
    selected.add(entry);
  }
  return { ok: true, taskRoles: SKILL_TASK_ROLES.filter((role) => selected.has(role)) };
}

/**
 * The same normalization over an installation assignment object
 * `{ taskRoles }`: the value must be a plain object whose own enumerable keys
 * are exactly `taskRoles`. A non-plain object or any extra key is refused as
 * `assignment-shape` — never ignored — and the array inside follows
 * {@link normalizeSkillTaskRoles}.
 */
export function normalizeSkillRoleAssignment(value: unknown): SkillRoleNormalization {
  if (!isPlainRecord(value)) return invalidRole('assignment-shape');
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== 'taskRoles') return invalidRole('assignment-shape');
  return normalizeSkillTaskRoles(value.taskRoles);
}

/**
 * The one entry point both accepted assignment shapes share: a raw `taskRoles`
 * array, or the `{ taskRoles }` installation assignment object. Anything else
 * is handed to {@link normalizeSkillRoleAssignment}, so it refuses with
 * `assignment-shape`.
 */
function normalizeAssigned(value: unknown): SkillRoleNormalization {
  return Array.isArray(value) ? normalizeSkillTaskRoles(value) : normalizeSkillRoleAssignment(value);
}

/**
 * The task kinds a skill role can serve: writing or editing documentation, or
 * preparing an implementation brief.
 */
export const SKILL_ROLE_TASK_KINDS = ['documentation', 'implementation-brief'] as const;
export type SkillRoleTaskKind = (typeof SKILL_ROLE_TASK_KINDS)[number];

/**
 * The only roles that may serve each task kind: documentation for
 * writing/editing docs, the three handoff-backend/frontend/ui roles for
 * preparing an implementation brief.
 */
export const SKILL_ROLES_BY_TASK_KIND: Record<SkillRoleTaskKind, readonly SkillTaskRole[]> = {
  documentation: ['documentation'],
  'implementation-brief': ['handoff-backend', 'handoff-frontend', 'handoff-ui'],
};

/** Whether `value` is one of the two task kinds. */
function isSkillRoleTaskKind(value: unknown): value is SkillRoleTaskKind {
  return (SKILL_ROLE_TASK_KINDS as readonly unknown[]).includes(value);
}

export type SkillRoleMatchReason =
  | 'matched'
  | 'role-required'
  | 'role-mismatch'
  | 'role-outside-task'
  | 'out-of-scope'
  | 'invalid-role'
  | 'invalid-task-kind';

export interface SkillRoleMatch {
  eligible: boolean;
  /** The exact selected role that matched; null when not eligible. */
  role: SkillTaskRole | null;
  reason: SkillRoleMatchReason;
}

export interface SkillRoleMatchInput {
  /** The installation's assignment: a SkillRoleAssignment / raw taskRoles array; required — a legacy skill with no assignment never matches (invalid-role). */
  assigned: unknown;
  /** The per-request selection (`SkillRoleRequest.taskRole`); absent/null = no role selected. */
  taskRole?: unknown;
  /** Optional task kind; when given, the selected role must be one of SKILL_ROLES_BY_TASK_KIND[taskKind]. */
  taskKind?: unknown;
  /** Optional: the caller's authorization layer (#1905) already said the package is out of scope. Default true is NOT permission — role eligibility never confers access. */
  inScope?: boolean;
  /** Explicit pin/pick of this installation. Chooses the package, never the role: a pin with the wrong role is still role-mismatch. */
  explicitPick?: boolean;
}

/**
 * Match one explicitly selected task role against an installation's role
 * assignment. The evaluation order is fixed and the first non-passing fact
 * wins: (1) the assignment must normalize (`invalid-role`); (2) a supplied
 * task kind must be one of {@link SKILL_ROLE_TASK_KINDS}
 * (`invalid-task-kind`); (3) a missing/null `taskRole` is `role-required` — a
 * sole-role assignment is never auto-selected; (4) an unknown `taskRole` is
 * `invalid-role`; (5) a role outside the supplied kind's allowed set is
 * `role-outside-task`; (6) `inScope === false` is `out-of-scope`; (7) exact
 * presence in the assignment is `matched`, otherwise `role-mismatch`.
 *
 * `explicitPick` chooses the package, never the role, and changes nothing
 * here. Matching is exact string equality: one role never implies another,
 * and the result carries only `{ eligible, role, reason }`.
 */
export function matchSkillRole(input: SkillRoleMatchInput): SkillRoleMatch {
  const normalized = normalizeAssigned(input.assigned);
  if (!normalized.ok) return { eligible: false, role: null, reason: 'invalid-role' };

  let taskKind: SkillRoleTaskKind | undefined;
  if (input.taskKind !== undefined) {
    if (!isSkillRoleTaskKind(input.taskKind)) {
      return { eligible: false, role: null, reason: 'invalid-task-kind' };
    }
    taskKind = input.taskKind;
  }

  const taskRole = input.taskRole;
  if (taskRole === undefined || taskRole === null) {
    return { eligible: false, role: null, reason: 'role-required' };
  }
  if (!isSkillTaskRole(taskRole)) return { eligible: false, role: null, reason: 'invalid-role' };

  if (taskKind !== undefined && !SKILL_ROLES_BY_TASK_KIND[taskKind].includes(taskRole)) {
    return { eligible: false, role: null, reason: 'role-outside-task' };
  }
  if (input.inScope === false) return { eligible: false, role: null, reason: 'out-of-scope' };

  if (normalized.taskRoles.includes(taskRole)) {
    return { eligible: true, role: taskRole, reason: 'matched' };
  }
  return { eligible: false, role: null, reason: 'role-mismatch' };
}

/** One catalog candidate: an installation id (the dedupe key) and its raw role assignment. */
export interface SkillRoleCandidate {
  installationId: string;
  assigned?: unknown;
}

/** One eligible catalog candidate paired with the exact role that matched it. */
export interface SkillRoleEligible<T extends SkillRoleCandidate> {
  candidate: T;
  role: SkillTaskRole;
}

/**
 * The role-eligible installations for one explicit role selection, in catalog
 * order. An absent/null `taskRole` returns `[]` — browsing authorized
 * metadata (see {@link skillRoleOptions}) never loads a package silently and a
 * sole-role package is not auto-selected. With a selected role, only
 * candidates whose assignment normalizes, includes that exact role, satisfies
 * the supplied task kind and passes `inScope` (when given) are emitted; legacy
 * candidates with no assignment and invalid assignments are skipped, and
 * duplicates collapse to the first eligible candidate for an installationId.
 * No fallback to another role or another candidate.
 */
export function eligibleSkillRoleCandidates<T extends SkillRoleCandidate>(
  candidates: readonly T[],
  request: { taskRole?: unknown; taskKind?: unknown; inScope?: (candidate: T) => boolean },
): SkillRoleEligible<T>[] {
  const { taskRole, taskKind, inScope } = request;
  if (taskRole === undefined || taskRole === null) return [];

  let kind: SkillRoleTaskKind | undefined;
  if (taskKind !== undefined) {
    if (!isSkillRoleTaskKind(taskKind)) return [];
    kind = taskKind;
  }
  if (!isSkillTaskRole(taskRole)) return [];
  if (kind !== undefined && !SKILL_ROLES_BY_TASK_KIND[kind].includes(taskRole)) return [];

  const eligible: SkillRoleEligible<T>[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate.installationId)) continue;
    const normalized = normalizeAssigned(candidate.assigned);
    if (!normalized.ok) continue;
    if (!normalized.taskRoles.includes(taskRole)) continue;
    if (inScope !== undefined && !inScope(candidate)) continue;
    seen.add(candidate.installationId);
    eligible.push({ candidate, role: taskRole });
  }
  return eligible;
}

/**
 * Normalized roles for the labeled picker (catalog order); null for an
 * invalid assignment. Metadata only — never a load decision: a listed role
 * still needs an explicit selection before anything loads.
 */
export function skillRoleOptions(assigned: unknown): SkillTaskRole[] | null {
  const normalized = normalizeAssigned(assigned);
  return normalized.ok ? normalized.taskRoles : null;
}
