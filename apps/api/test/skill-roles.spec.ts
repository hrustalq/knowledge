import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  isSkillTaskRole,
  SKILL_PACKAGE_ERROR_CODES,
  SKILL_TASK_ROLES,
  type SkillRoleAssignment,
  type SkillTaskRole,
} from '@knowledge/contracts/ai/skills';
import {
  eligibleSkillRoleCandidates,
  matchSkillRole,
  normalizeSkillRoleAssignment,
  normalizeSkillTaskRoles,
  SKILL_ROLE_TASK_KINDS,
  SKILL_ROLES_BY_TASK_KIND,
  skillRoleOptions,
  type SkillRoleCandidate,
  type SkillRoleMatch,
  type SkillRoleMatchInput,
} from '../src/skill-packages/skill-roles.js';

/**
 * The pure skill task-role matcher (#1939, milestone 17 "Install and reuse
 * Agent Skills across Knowledge agents", Phase 1 of 7). The table-driven
 * acceptance spec: every pair of roles, a dual-role installation, missing
 * context, unknown input, the task-kind mapping, an explicit pin with the
 * wrong role, an out-of-scope package, the candidate filter, purity and the
 * legacy-compatibility contract. No database, no Docker, no Nest.
 */

const ALL_ROLES: readonly SkillTaskRole[] = SKILL_TASK_ROLES;
const MODULE_PATH = join(import.meta.dirname, '..', 'src', 'skill-packages', 'skill-roles.ts');
const SOURCE = readFileSync(MODULE_PATH, 'utf8');

/** Asserts the whole match result: exact three keys, no extra field. */
function expectMatch(input: SkillRoleMatchInput, expected: SkillRoleMatch): void {
  const result = matchSkillRole(input);
  expect(Object.keys(result).sort().join(',')).toBe('eligible,reason,role');
  expect(result).toEqual(expected);
}

/** A single-role installation assignment object. */
function oneRole(role: SkillTaskRole): SkillRoleAssignment {
  return { taskRoles: [role] };
}

describe('every pair of roles — exact match only on the diagonal', () => {
  const pairTable: Array<[SkillTaskRole, SkillTaskRole, SkillRoleMatch]> = [];
  for (const assignedRole of ALL_ROLES) {
    for (const taskRole of ALL_ROLES) {
      pairTable.push([
        assignedRole,
        taskRole,
        assignedRole === taskRole
          ? { eligible: true, role: taskRole, reason: 'matched' }
          : { eligible: false, role: null, reason: 'role-mismatch' },
      ]);
    }
  }

  it.each(pairTable)('assignment %s with selected %s', (assignedRole, taskRole, expected) => {
    expectMatch({ assigned: oneRole(assignedRole), taskRole }, expected);
    expectMatch({ assigned: [assignedRole], taskRole }, expected);
  });

  it('has exactly four eligible cells of sixteen and no implication pairs', () => {
    const eligible = pairTable.filter(([, , result]) => result.eligible);
    expect(pairTable).toHaveLength(16);
    expect(eligible).toHaveLength(4);
    expect(eligible.map(([assignedRole, taskRole]) => [assignedRole, taskRole])).toEqual(
      ALL_ROLES.map((role) => [role, role]),
    );

    // Neither frontend↔ui, backend↔documentation nor any other pair implies another role.
    const noImplication: Array<[SkillTaskRole, SkillTaskRole]> = [
      ['handoff-frontend', 'handoff-ui'],
      ['handoff-ui', 'handoff-frontend'],
      ['handoff-backend', 'documentation'],
      ['documentation', 'handoff-backend'],
      ['handoff-backend', 'handoff-frontend'],
      ['handoff-frontend', 'handoff-backend'],
      ['handoff-ui', 'handoff-backend'],
      ['documentation', 'handoff-ui'],
    ];
    for (const [assignedRole, taskRole] of noImplication) {
      expectMatch({ assigned: oneRole(assignedRole), taskRole }, { eligible: false, role: null, reason: 'role-mismatch' });
    }
  });
});

describe('dual-role installation', () => {
  const dual: SkillRoleCandidate & { assigned: SkillRoleAssignment } = {
    installationId: 'install-dual',
    assigned: { taskRoles: ['handoff-frontend', 'handoff-ui'] },
  };

  it('serves either assigned role from the same installation', () => {
    expectMatch({ assigned: dual.assigned, taskRole: 'handoff-frontend' }, { eligible: true, role: 'handoff-frontend', reason: 'matched' });
    expectMatch({ assigned: dual.assigned, taskRole: 'handoff-ui' }, { eligible: true, role: 'handoff-ui', reason: 'matched' });
    expectMatch({ assigned: dual.assigned, taskRole: 'documentation' }, { eligible: false, role: null, reason: 'role-mismatch' });
    expectMatch({ assigned: dual.assigned, taskRole: 'handoff-backend' }, { eligible: false, role: null, reason: 'role-mismatch' });
  });

  it('appears once in the candidate list for either role, carrying the same installation id', () => {
    for (const role of ['handoff-frontend', 'handoff-ui'] as const) {
      const eligible = eligibleSkillRoleCandidates([dual], { taskRole: role });
      expect(eligible).toHaveLength(1);
      expect(eligible[0]).toEqual({ candidate: dual, role });
      expect(eligible[0]?.candidate).toBe(dual);
      expect(eligible[0]?.candidate.installationId).toBe('install-dual');
    }
    expect(eligibleSkillRoleCandidates([dual], { taskRole: 'handoff-backend' })).toEqual([]);
  });

  it('a frontend-only assignment never matches handoff-ui', () => {
    const frontendOnly: SkillRoleCandidate = { installationId: 'install-frontend', assigned: { taskRoles: ['handoff-frontend'] } };
    expectMatch({ assigned: frontendOnly.assigned, taskRole: 'handoff-ui' }, { eligible: false, role: null, reason: 'role-mismatch' });
    expect(eligibleSkillRoleCandidates([frontendOnly], { taskRole: 'handoff-ui' })).toEqual([]);
    expect(eligibleSkillRoleCandidates([frontendOnly], { taskRole: 'handoff-frontend' })).toEqual([
      { candidate: frontendOnly, role: 'handoff-frontend' },
    ]);
  });
});

describe('missing context — no selected role', () => {
  const assignments: Array<[string, unknown]> = [
    ['single-role', ['documentation']],
    ['dual-role', { taskRoles: ['handoff-frontend', 'handoff-ui'] }],
    ['all-roles', [...ALL_ROLES]],
  ];

  it.each(assignments)('%s assignment is role-required without a selected role', (_name, assigned) => {
    expectMatch({ assigned }, { eligible: false, role: null, reason: 'role-required' });
    expectMatch({ assigned, taskRole: null }, { eligible: false, role: null, reason: 'role-required' });
    expectMatch({ assigned, taskRole: undefined, explicitPick: true }, { eligible: false, role: null, reason: 'role-required' });
    expectMatch({ assigned, explicitPick: true, taskKind: 'documentation' }, { eligible: false, role: null, reason: 'role-required' });
  });

  it('returns no candidates without a selected role: a sole role is never auto-selected', () => {
    const catalog: SkillRoleCandidate[] = [
      { installationId: 'sole', assigned: ['documentation'] },
      { installationId: 'dual', assigned: { taskRoles: ['handoff-frontend', 'handoff-ui'] } },
      { installationId: 'all', assigned: [...ALL_ROLES] },
    ];
    expect(eligibleSkillRoleCandidates(catalog, {})).toEqual([]);
    expect(eligibleSkillRoleCandidates(catalog, { taskRole: undefined })).toEqual([]);
    expect(eligibleSkillRoleCandidates(catalog, { taskRole: null })).toEqual([]);
    expect(eligibleSkillRoleCandidates(catalog, { taskKind: 'documentation' })).toEqual([]);
  });

  it('still offers the ordered labels for an explicit pick, the sole role included', () => {
    expect(skillRoleOptions(['documentation'])).toEqual(['documentation']);
    expect(skillRoleOptions({ taskRoles: ['handoff-ui', 'handoff-frontend'] })).toEqual(['handoff-frontend', 'handoff-ui']);
    expect(skillRoleOptions({ taskRoles: [...ALL_ROLES].reverse() })).toEqual([...ALL_ROLES]);
  });
});

describe('unknown input — normalization reasons', () => {
  const arrayRefusals: Array<[string, unknown, string]> = [
    ['undefined', undefined, 'not-an-array'],
    ['null', null, 'not-an-array'],
    ['a number', 42, 'not-an-array'],
    ['a string', 'documentation', 'not-an-array'],
    ['an assignment object', { taskRoles: ['documentation'] }, 'not-an-array'],
    ['an empty array', [], 'roles-empty'],
    ['a number entry', [42], 'role-not-string'],
    ['a null entry', [null], 'role-not-string'],
    ['an object entry', [{}], 'role-not-string'],
    ['a wildcard *', ['*'], 'role-wildcard'],
    ['a wildcard all', ['all'], 'role-wildcard'],
    ['a wildcard any', ['any'], 'role-wildcard'],
    ['a wildcard beside a valid role', ['documentation', 'any'], 'role-wildcard'],
    ['a case variant', ['Documentation'], 'role-unknown:Documentation'],
    ['a leading space', [' documentation'], 'role-unknown: documentation'],
    ['a trailing space', ['documentation '], 'role-unknown:documentation '],
    ['whitespace only', [' '], 'role-unknown: '],
    ['an empty string', [''], 'role-unknown:'],
    ['an unknown role name', ['backend'], 'role-unknown:backend'],
    ['a typo beside a valid role', ['documentation', 'handoff'], 'role-unknown:handoff'],
  ];

  it.each(arrayRefusals)('normalizeSkillTaskRoles refuses %s as invalid-role', (_name, value, reason) => {
    expect(normalizeSkillTaskRoles(value)).toEqual({ ok: false, code: 'invalid-role', reason });
  });

  const assignmentRefusals: Array<[string, unknown, string]> = [
    ['undefined', undefined, 'assignment-shape'],
    ['null', null, 'assignment-shape'],
    ['a number', 42, 'assignment-shape'],
    ['a string', 'documentation', 'assignment-shape'],
    ['a raw array', ['documentation'], 'assignment-shape'],
    ['an empty object', {}, 'assignment-shape'],
    ['a wrong key', { roles: ['documentation'] }, 'assignment-shape'],
    ['an extra key', { taskRoles: ['documentation'], scope: 'workspace' }, 'assignment-shape'],
    ['a Date', new Date(), 'assignment-shape'],
    ['an inherited taskRoles', Object.create({ taskRoles: ['documentation'] }), 'assignment-shape'],
    // Own key set is exactly taskRoles, so only the plain-object guard refuses this one.
    ['a prototype-carrying object with own taskRoles', Object.assign(Object.create({}), { taskRoles: ['documentation'] }), 'assignment-shape'],
    ['a non-array taskRoles', { taskRoles: 'documentation' }, 'not-an-array'],
    ['an empty taskRoles', { taskRoles: [] }, 'roles-empty'],
    ['a wildcard taskRoles', { taskRoles: ['*'] }, 'role-wildcard'],
    ['a case variant taskRoles', { taskRoles: ['Documentation'] }, 'role-unknown:Documentation'],
  ];

  it.each(assignmentRefusals)('normalizeSkillRoleAssignment refuses %s as invalid-role', (_name, value, reason) => {
    expect(normalizeSkillRoleAssignment(value)).toEqual({ ok: false, code: 'invalid-role', reason });
  });

  it('accepts both assignment shapes, collapses duplicates and returns catalog order', () => {
    expect(normalizeSkillTaskRoles(['handoff-ui', 'documentation', 'handoff-ui'])).toEqual({
      ok: true,
      taskRoles: ['documentation', 'handoff-ui'],
    });
    expect(normalizeSkillTaskRoles([...ALL_ROLES].reverse())).toEqual({ ok: true, taskRoles: [...ALL_ROLES] });
    expect(normalizeSkillRoleAssignment({ taskRoles: ['handoff-ui', 'documentation', 'handoff-ui'] })).toEqual({
      ok: true,
      taskRoles: ['documentation', 'handoff-ui'],
    });
    const fromJson: unknown = JSON.parse(JSON.stringify({ taskRoles: ['handoff-frontend', 'handoff-backend'] }));
    expect(normalizeSkillRoleAssignment(fromJson)).toEqual({ ok: true, taskRoles: ['handoff-backend', 'handoff-frontend'] });
    // A null-prototype object is plain under the contracts predicate (Object.prototype or null),
    // so it carries no inherited key that could walk past the exact-key check.
    expect(normalizeSkillRoleAssignment(Object.assign(Object.create(null), { taskRoles: ['handoff-ui'] }))).toEqual({
      ok: true,
      taskRoles: ['handoff-ui'],
    });
  });

  it('never mutates the caller array and returns a freshly allocated result', () => {
    const input = ['handoff-ui', 'documentation', 'handoff-ui'];
    const before = [...input];
    const result = normalizeSkillTaskRoles(input);
    expect(input).toEqual(before);
    expect(result).toEqual({ ok: true, taskRoles: ['documentation', 'handoff-ui'] });
    if (result.ok) expect(result.taskRoles).not.toBe(input);

    const assignment = { taskRoles: ['handoff-ui', 'documentation'] };
    const assignmentBefore = [...assignment.taskRoles];
    expect(normalizeSkillRoleAssignment(assignment)).toEqual({ ok: true, taskRoles: ['documentation', 'handoff-ui'] });
    expect(assignment.taskRoles).toEqual(assignmentBefore);
  });

  const assignedRefusals: Array<[string, unknown]> = [
    ['undefined', undefined],
    ['null', null],
    ['a number', 42],
    ['an object without taskRoles', {}],
    ['an empty array', []],
    ['a wildcard', ['*']],
    ['a case variant', ['Documentation']],
    ['an assignment with an extra key', { taskRoles: ['documentation'], extra: true }],
    ['an unknown role name', { taskRoles: ['nope'] }],
  ];

  it.each(assignedRefusals)('matchSkillRole refuses an invalid assigned value: %s', (_name, assigned) => {
    expectMatch({ assigned, taskRole: 'documentation' }, { eligible: false, role: null, reason: 'invalid-role' });
    expectMatch({ assigned }, { eligible: false, role: null, reason: 'invalid-role' });
    expect(skillRoleOptions(assigned)).toBeNull();
    expect(eligibleSkillRoleCandidates([{ installationId: 'i-1', assigned }], { taskRole: 'documentation' })).toEqual([]);
  });

  const roleRefusals: Array<[string, unknown]> = [
    ['a wildcard *', '*'],
    ['a wildcard all', 'all'],
    ['a wildcard any', 'any'],
    ['a case variant', 'Documentation'],
    ['a leading space', ' documentation'],
    ['a trailing space', 'documentation '],
    ['an empty string', ''],
    ['an unknown role name', 'unknown'],
    ['a number', 42],
    ['an object', {}],
    ['an array', ['documentation']],
  ];

  it.each(roleRefusals)('matchSkillRole and the candidate filter refuse an invalid taskRole: %s', (_name, taskRole) => {
    expectMatch({ assigned: ['documentation'], taskRole }, { eligible: false, role: null, reason: 'invalid-role' });
    expect(eligibleSkillRoleCandidates([{ installationId: 'i-1', assigned: ['documentation'] }], { taskRole })).toEqual([]);
  });

  const kindRefusals: Array<[string, unknown]> = [
    ['an unknown kind', 'architecture'],
    ['a case variant', 'Documentation'],
    ['a trailing space', 'documentation '],
    ['an empty string', ''],
    ['a number', 42],
    ['an object', {}],
    ['null', null],
  ];

  it.each(kindRefusals)('matchSkillRole refuses an invalid taskKind: %s', (_name, taskKind) => {
    expectMatch(
      { assigned: ['documentation'], taskRole: 'documentation', taskKind },
      { eligible: false, role: null, reason: 'invalid-task-kind' },
    );
    expectMatch({ assigned: ['documentation'], taskKind }, { eligible: false, role: null, reason: 'invalid-task-kind' });
    expect(
      eligibleSkillRoleCandidates([{ installationId: 'i-1', assigned: ['documentation'] }], { taskRole: 'documentation', taskKind }),
    ).toEqual([]);
  });

  it('evaluates the facts in order: assignment, task kind, missing role, role, task scope, scope, membership', () => {
    // An invalid assignment wins over an invalid task kind and an invalid role.
    expectMatch({ assigned: [], taskRole: '*', taskKind: 'nope' }, { eligible: false, role: null, reason: 'invalid-role' });
    // An invalid task kind wins over a missing or invalid role.
    expectMatch({ assigned: ['documentation'], taskRole: '*', taskKind: 'nope' }, { eligible: false, role: null, reason: 'invalid-task-kind' });
    // A missing role wins over the role/task-kind compatibility check.
    expectMatch({ assigned: ['documentation'], taskKind: 'implementation-brief' }, { eligible: false, role: null, reason: 'role-required' });
    // An invalid role wins over the role/task-kind compatibility check for a valid kind.
    expectMatch(
      { assigned: ['documentation'], taskRole: '*', taskKind: 'documentation' },
      { eligible: false, role: null, reason: 'invalid-role' },
    );
    // An invalid role wins over an out-of-scope fact.
    expectMatch({ assigned: ['documentation'], taskRole: '*', inScope: false }, { eligible: false, role: null, reason: 'invalid-role' });
    // A role outside the task kind wins over an out-of-scope fact.
    expectMatch(
      { assigned: ['handoff-ui'], taskRole: 'handoff-ui', taskKind: 'documentation', inScope: false },
      { eligible: false, role: null, reason: 'role-outside-task' },
    );
    // An out-of-scope fact wins over a membership mismatch.
    expectMatch(
      { assigned: ['documentation'], taskRole: 'handoff-ui', inScope: false },
      { eligible: false, role: null, reason: 'out-of-scope' },
    );
  });
});

describe('task kind mapping', () => {
  it('pins the two task kinds and the only roles allowed for each', () => {
    expect([...SKILL_ROLE_TASK_KINDS]).toEqual(['documentation', 'implementation-brief']);
    expect(SKILL_ROLES_BY_TASK_KIND).toEqual({
      documentation: ['documentation'],
      'implementation-brief': ['handoff-backend', 'handoff-frontend', 'handoff-ui'],
    });
  });

  it('documentation kind accepts only documentation and refuses every handoff role', () => {
    expectMatch(
      { assigned: ['documentation'], taskRole: 'documentation', taskKind: 'documentation' },
      { eligible: true, role: 'documentation', reason: 'matched' },
    );
    for (const role of ['handoff-backend', 'handoff-frontend', 'handoff-ui'] as const) {
      expectMatch(
        { assigned: [role], taskRole: role, taskKind: 'documentation' },
        { eligible: false, role: null, reason: 'role-outside-task' },
      );
    }
  });

  it('implementation-brief accepts each handoff role and refuses documentation', () => {
    for (const role of ['handoff-backend', 'handoff-frontend', 'handoff-ui'] as const) {
      expectMatch(
        { assigned: [role], taskRole: role, taskKind: 'implementation-brief' },
        { eligible: true, role, reason: 'matched' },
      );
    }
    expectMatch(
      { assigned: ['documentation'], taskRole: 'documentation', taskKind: 'implementation-brief' },
      { eligible: false, role: null, reason: 'role-outside-task' },
    );
  });

  it('filters candidates by the same task kind rule', () => {
    const docs: SkillRoleCandidate = { installationId: 'docs', assigned: ['documentation'] };
    const handoff: SkillRoleCandidate = { installationId: 'fe', assigned: { taskRoles: ['handoff-frontend', 'handoff-ui'] } };
    const catalog = [docs, handoff];
    expect(eligibleSkillRoleCandidates(catalog, { taskRole: 'documentation', taskKind: 'documentation' })).toEqual([
      { candidate: docs, role: 'documentation' },
    ]);
    expect(eligibleSkillRoleCandidates(catalog, { taskRole: 'handoff-ui', taskKind: 'implementation-brief' })).toEqual([
      { candidate: handoff, role: 'handoff-ui' },
    ]);
    expect(eligibleSkillRoleCandidates(catalog, { taskRole: 'handoff-ui', taskKind: 'documentation' })).toEqual([]);
    expect(eligibleSkillRoleCandidates(catalog, { taskRole: 'documentation', taskKind: 'implementation-brief' })).toEqual([]);
  });
});

describe('explicit pin with the wrong role', () => {
  it('stays role-mismatch when the pin is right and the role is wrong', () => {
    expectMatch(
      { assigned: ['documentation'], taskRole: 'handoff-ui', explicitPick: true },
      { eligible: false, role: null, reason: 'role-mismatch' },
    );
  });

  it('matches when the pin and the role both match', () => {
    expectMatch(
      { assigned: ['documentation'], taskRole: 'documentation', explicitPick: true },
      { eligible: true, role: 'documentation', reason: 'matched' },
    );
  });

  it('never lets the pin bypass a missing, invalid, outside-task, out-of-scope or unmatched fact', () => {
    expectMatch({ assigned: ['documentation'], explicitPick: true }, { eligible: false, role: null, reason: 'role-required' });
    expectMatch({ assigned: ['documentation'], taskRole: '*', explicitPick: true }, { eligible: false, role: null, reason: 'invalid-role' });
    expectMatch(
      { assigned: ['handoff-ui'], taskRole: 'handoff-ui', taskKind: 'documentation', explicitPick: true },
      { eligible: false, role: null, reason: 'role-outside-task' },
    );
    expectMatch(
      { assigned: ['documentation'], taskRole: 'documentation', inScope: false, explicitPick: true },
      { eligible: false, role: null, reason: 'out-of-scope' },
    );
  });
});

describe('out-of-scope package', () => {
  it('is out-of-scope when the role matches but the scope fact says false', () => {
    expectMatch(
      { assigned: ['documentation'], taskRole: 'documentation', inScope: false },
      { eligible: false, role: null, reason: 'out-of-scope' },
    );
    expectMatch(
      { assigned: { taskRoles: ['handoff-frontend', 'handoff-ui'] }, taskRole: 'handoff-ui', inScope: false },
      { eligible: false, role: null, reason: 'out-of-scope' },
    );
  });

  it('treats an absent or true inScope as the fact default, never as a match on its own', () => {
    expectMatch({ assigned: ['documentation'], taskRole: 'documentation' }, { eligible: true, role: 'documentation', reason: 'matched' });
    expectMatch(
      { assigned: ['documentation'], taskRole: 'documentation', inScope: true },
      { eligible: true, role: 'documentation', reason: 'matched' },
    );
    expectMatch(
      { assigned: ['documentation'], taskRole: 'handoff-ui', inScope: true },
      { eligible: false, role: null, reason: 'role-mismatch' },
    );
  });

  it('excludes an out-of-scope candidate through the inScope callback', () => {
    const allowed: SkillRoleCandidate = { installationId: 'allowed', assigned: ['documentation'] };
    const forbidden: SkillRoleCandidate = { installationId: 'forbidden', assigned: ['documentation'] };
    const catalog = [allowed, forbidden];
    const scoped = eligibleSkillRoleCandidates(catalog, {
      taskRole: 'documentation',
      inScope: (candidate) => candidate.installationId === 'allowed',
    });
    expect(scoped).toEqual([{ candidate: allowed, role: 'documentation' }]);
    expect(eligibleSkillRoleCandidates(catalog, { taskRole: 'documentation' })).toEqual([
      { candidate: allowed, role: 'documentation' },
      { candidate: forbidden, role: 'documentation' },
    ]);
    expect(eligibleSkillRoleCandidates(catalog, { taskRole: 'documentation', inScope: () => true })).toHaveLength(2);
  });

  it('does not call the inScope callback for a candidate its assignment or role already excludes', () => {
    const asked: string[] = [];
    const legacy: SkillRoleCandidate = { installationId: 'legacy' };
    const invalid: SkillRoleCandidate = { installationId: 'invalid', assigned: ['nope'] };
    const otherRole: SkillRoleCandidate = { installationId: 'other-role', assigned: ['handoff-ui'] };
    const match: SkillRoleCandidate = { installationId: 'match', assigned: ['documentation'] };
    const eligible = eligibleSkillRoleCandidates([legacy, invalid, otherRole, match], {
      taskRole: 'documentation',
      inScope: (candidate) => {
        asked.push(candidate.installationId);
        return true;
      },
    });
    expect(eligible.map((entry) => entry.candidate.installationId)).toEqual(['match']);
    expect(asked).toEqual(['match']);
  });
});

describe('candidate filtering', () => {
  const dual: SkillRoleCandidate = { installationId: 'dual', assigned: { taskRoles: ['handoff-frontend', 'handoff-ui'] } };
  const singleUi: SkillRoleCandidate = { installationId: 'single-ui', assigned: ['handoff-ui'] };
  const legacy: SkillRoleCandidate = { installationId: 'legacy' };
  const invalid: SkillRoleCandidate = { installationId: 'invalid', assigned: { taskRoles: ['*'] } };
  const extraKey: SkillRoleCandidate = { installationId: 'extra-key', assigned: { taskRoles: ['handoff-ui'], scope: 'workspace' } };
  const dualDuplicate: SkillRoleCandidate = { installationId: 'dual', assigned: { taskRoles: ['handoff-ui'] } };
  const docs: SkillRoleCandidate = { installationId: 'docs', assigned: { taskRoles: ['documentation'] } };
  const catalog = [dual, singleUi, legacy, invalid, extraKey, dualDuplicate, docs];

  it('returns exactly the matching packages once each from a mixed catalog', () => {
    const ui = eligibleSkillRoleCandidates(catalog, { taskRole: 'handoff-ui' });
    expect(ui.map((entry) => [entry.candidate.installationId, entry.role])).toEqual([
      ['dual', 'handoff-ui'],
      ['single-ui', 'handoff-ui'],
    ]);
    expect(ui[0]?.candidate).toBe(dual);
    for (const entry of ui) expect(Object.keys(entry).sort().join(',')).toBe('candidate,role');

    expect(eligibleSkillRoleCandidates(catalog, { taskRole: 'documentation' })).toEqual([{ candidate: docs, role: 'documentation' }]);
    expect(eligibleSkillRoleCandidates(catalog, { taskRole: 'handoff-frontend' })).toEqual([{ candidate: dual, role: 'handoff-frontend' }]);
    expect(eligibleSkillRoleCandidates(catalog, { taskRole: 'handoff-backend' })).toEqual([]);
  });

  it('skips legacy candidates with no assigned and every invalid assignment', () => {
    expect(eligibleSkillRoleCandidates([legacy, invalid, extraKey], { taskRole: 'handoff-ui' })).toEqual([]);
    expect(eligibleSkillRoleCandidates([legacy, invalid, extraKey], { taskRole: 'documentation' })).toEqual([]);
  });

  it('returns an empty list without a role or with an empty catalog', () => {
    expect(eligibleSkillRoleCandidates(catalog, {})).toEqual([]);
    expect(eligibleSkillRoleCandidates(catalog, { taskRole: null })).toEqual([]);
    expect(eligibleSkillRoleCandidates([], { taskRole: 'handoff-ui' })).toEqual([]);
    expect(eligibleSkillRoleCandidates([], {})).toEqual([]);
  });
});

describe('matcher purity — the matcher confers nothing', () => {
  it('imports only the contracts skills entry and references no authorization surface', () => {
    expect(SOURCE).toContain("from '@knowledge/contracts/ai/skills'");
    const imports = [...SOURCE.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
    expect(imports.length).toBeGreaterThan(0);
    expect([...new Set(imports)]).toEqual(['@knowledge/contracts/ai/skills']);
    for (const forbidden of ['../permissions/', '../auth/', '@nestjs', '../prisma', 'apiKey', 'grant', 'membership']) {
      expect(SOURCE).not.toContain(forbidden);
    }
  });

  it('has no Node built-in import, no service and no environment read', () => {
    expect(SOURCE).not.toMatch(/from\s+['"]node:/);
    expect(SOURCE).not.toContain('process.env');
    expect(SOURCE).not.toContain('Prisma');
    expect(SOURCE).not.toContain('Injectable');
  });

  it('returns only the three-field match result for every reason', () => {
    const inputs: SkillRoleMatchInput[] = [
      { assigned: ['documentation'], taskRole: 'documentation' },
      { assigned: ['documentation'] },
      { assigned: ['documentation'], taskRole: 'handoff-ui' },
      { assigned: ['handoff-ui'], taskRole: 'handoff-ui', taskKind: 'documentation' },
      { assigned: ['documentation'], taskRole: 'documentation', inScope: false },
      { assigned: ['*'], taskRole: 'documentation' },
      { assigned: ['documentation'], taskRole: 'documentation', taskKind: 'nope' },
    ];
    const reasons = new Set(inputs.map((input) => matchSkillRole(input).reason));
    expect([...reasons].sort()).toEqual([
      'invalid-role',
      'invalid-task-kind',
      'matched',
      'out-of-scope',
      'role-mismatch',
      'role-outside-task',
      'role-required',
    ]);
    for (const input of inputs) {
      const result = matchSkillRole(input);
      expect(Object.keys(result).sort().join(',')).toBe('eligible,reason,role');
    }
  });
});

describe('legacy compatibility', () => {
  it('adds invalid-role to the closed contracts code list without changing the role vocabulary', () => {
    expect(SKILL_PACKAGE_ERROR_CODES).toContain('invalid-role');
    expect([...SKILL_TASK_ROLES]).toEqual(['documentation', 'handoff-backend', 'handoff-frontend', 'handoff-ui']);
    for (const role of SKILL_TASK_ROLES) expect(isSkillTaskRole(role)).toBe(true);
    for (const value of ['Documentation', 'documentation ', '*', 'all', 'any', '']) {
      expect(isSkillTaskRole(value)).toBe(false);
    }
  });
});
