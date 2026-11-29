import { describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import type { Principal } from '../src/auth/principal.js';
import { envSchema, type Env } from '../src/config/env.js';
import type { AccessScope } from '../src/permissions/access-scope.js';
import type { NoteSegment } from '@knowledge/contracts';
import {
  planNoteAudit,
  readNoteAuditLimits,
  type NoteAuditDeps,
  type NoteAuditSubject,
} from '../src/notes/note-audit.scope.js';
import { buildNoteAuditQuery } from '../src/notes/note-audit.query.js';

/**
 * The audit's workspace set, order and caps (#1437, docs/features/88 § Cross-workspace
 * audit). Built by hand: a fake `prisma` that honours the predicates the planner uses
 * (`role`, `workspaceId in`, `deletedAt`, the order), so a guest test cannot pass
 * because the fake ignored `where`.
 */

const USER = 'u1';

const PRINCIPAL = {
  userId: USER,
  email: 'u@example.com',
  displayName: 'U',
  avatarUrl: null,
  mode: 'session',
  isAdmin: false,
  locale: 'en',
} as Principal;

interface Member {
  workspaceId: string;
  userId: string;
  role: string;
  createdAt: Date;
  /** The workspace itself is not deleted unless this says so. */
  live?: boolean;
}

interface Project {
  id: string;
  workspaceId: string;
  restricted: boolean;
}

/** Day 1 is the oldest membership; the planner orders newest first. */
function member(workspaceId: string, day: number, overrides: Partial<Member> = {}): Member {
  return { workspaceId, userId: USER, role: 'viewer', createdAt: new Date(Date.UTC(2026, 10, day)), ...overrides };
}

function project(id: string, workspaceId: string, restricted = false): Project {
  return { id, workspaceId, restricted };
}

interface MemberFindManyArgs {
  where: { userId: string; role: { not: string }; workspace: { deletedAt: null } };
  select: { workspaceId: true; createdAt: true };
  orderBy: { createdAt?: 'asc' | 'desc'; workspaceId?: 'asc' | 'desc' }[];
}

interface ProjectFindManyArgs {
  where: { id: { in: string[] }; workspaceId: { in: string[] } };
}

/**
 * The fake applies the `orderBy` the planner asked for and nothing of its own:
 * an absent or one-sided clause leaves the rows in fixture order, so a planner
 * that drops its ordering (or turns it around) fails the order cases instead of
 * inheriting a sort the fake performed.
 */
function orderedBy(rows: readonly Member[], orderBy: MemberFindManyArgs['orderBy']): Member[] {
  const compare = (a: Member, b: Member, rule: { createdAt?: 'asc' | 'desc'; workspaceId?: 'asc' | 'desc' }): number => {
    if (rule.createdAt) {
      const byDate = a.createdAt.getTime() - b.createdAt.getTime();
      if (byDate !== 0) return rule.createdAt === 'desc' ? -byDate : byDate;
    }
    if (rule.workspaceId) {
      const byId = a.workspaceId.localeCompare(b.workspaceId);
      if (byId !== 0) return rule.workspaceId === 'desc' ? -byId : byId;
    }
    return 0;
  };
  const rules = orderBy ?? [];
  return [...rows].sort((a, b) => rules.reduce((result, rule) => result || compare(a, b, rule), 0));
}

interface HarnessOptions {
  members: Member[];
  projects?: Project[];
  maxWorkspaces?: number;
  /** Project ids each workspace's scope denies — what the owner has lost there. */
  lost?: Record<string, string[]>;
}

function harness(options: HarnessOptions) {
  const calls = { members: 0, projects: 0 };
  const prisma = {
    workspaceMember: {
      findMany: vi.fn(async (args: MemberFindManyArgs) => {
        calls.members += 1;
        return orderedBy(
          options.members
            .filter((row) => row.userId === args.where.userId)
            .filter((row) => row.role !== args.where.role.not)
            .filter((row) => (args.where.workspace.deletedAt === null ? row.live !== false : true)),
          args.orderBy,
        ).map((row) => ({ workspaceId: row.workspaceId, createdAt: row.createdAt }));
      }),
    },
    project: {
      findMany: vi.fn(async (args: ProjectFindManyArgs) => {
        calls.projects += 1;
        return (options.projects ?? []).filter(
          (row) => args.where.id.in.includes(row.id) && args.where.workspaceId.in.includes(row.workspaceId),
        );
      }),
    },
  };
  const scopeFor = vi.fn(async (_principal: Principal, workspaceId: string) =>
    scopeOf(workspaceId, options.lost?.[workspaceId] ?? []),
  );
  const limits = { NOTE_AUDIT_MAX_WORKSPACES: options.maxWorkspaces ?? 10, NOTE_AUDIT_MAX_PAGES: 60, NOTE_AUDIT_MAX_FINDINGS: 20 };
  const deps: NoteAuditDeps = {
    prisma: prisma as unknown as NoteAuditDeps['prisma'],
    permissions: { scopeFor } as unknown as NoteAuditDeps['permissions'],
    config: { get: (key: string) => limits[key as keyof typeof limits] } as unknown as ConfigService<Env, true>,
  };
  return { deps, scopeFor, calls };
}

function scopeOf(workspaceId: string, denied: string[] = []): AccessScope {
  return {
    workspaceId,
    userId: USER,
    role: 'viewer',
    bypass: false,
    guest: false,
    readOnly: false,
    groupIds: new Set(),
    denied: new Set(denied),
    granted: new Set(),
  };
}

function transcript(): NoteSegment[] {
  return [{ i: 0, start: 0, end: 2, text: 'the deploy failed' }];
}

function subject(overrides: Partial<NoteAuditSubject> = {}): NoteAuditSubject {
  return { workspaceId: null, auditScope: null, title: 'Deploy failed', transcript: transcript(), ...overrides };
}

describe('planNoteAudit', () => {
  it('reads every live non-guest membership, the filed workspace first though it is the oldest', async () => {
    const { deps, calls } = harness({ members: [member('w1', 1), member('w2', 2), member('w3', 3)] });
    const plan = await planNoteAudit(deps, PRINCIPAL, subject({ workspaceId: 'w1' }));
    expect(plan.targets.map((target) => target.workspaceId)).toEqual(['w1', 'w3', 'w2']);
    expect(plan.targets.every((target) => target.projectIds === null)).toBe(true);
    expect(plan.skipped).toEqual([]);
    expect(calls.projects).toBe(0);
  });

  it('treats `all` as every membership even when a stray projectIds rides beside it', async () => {
    const { deps } = harness({ members: [member('w1', 1), member('w2', 2)] });
    const plan = await planNoteAudit(deps, PRINCIPAL, subject({ auditScope: { mode: 'all', projectIds: ['p9'] } }));
    expect(plan.targets.map((target) => target.workspaceId)).toEqual(['w2', 'w1']);
  });

  it('never yields a target for a guest membership, nor for a deleted workspace', async () => {
    const { deps } = harness({
      members: [member('w1', 3, { role: 'guest' }), member('w2', 2, { live: false }), member('w3', 1)],
    });
    const plan = await planNoteAudit(deps, PRINCIPAL, subject());
    expect(plan.targets.map((target) => target.workspaceId)).toEqual(['w3']);
    expect(plan.skipped).toEqual([]);
  });

  it('`none` reads nothing, builds no scope and skips nothing', async () => {
    const { deps, scopeFor, calls } = harness({ members: [member('w1', 1)] });
    const plan = await planNoteAudit(deps, PRINCIPAL, subject({ auditScope: { mode: 'none' } }));
    expect(plan).toMatchObject({ targets: [], skipped: [] });
    expect(plan.query).not.toBeNull();
    expect(scopeFor).not.toHaveBeenCalled();
    expect(calls.members).toBe(0);
  });

  it.each([
    ['a bogus mode', { mode: 'bogus' }],
    ['projects with no array', { mode: 'projects' }],
    ['projects with a non-string id', { mode: 'projects', projectIds: ['p1', 7] }],
    ['projects with no usable id', { mode: 'projects', projectIds: ['  ', ''] }],
    ['a bare array', ['p1']],
    ['a string', 'all'],
  ])('reads a malformed scope as none: %s', async (_name, auditScope) => {
    const { deps, scopeFor, calls } = harness({ members: [member('w1', 1)] });
    const plan = await planNoteAudit(deps, PRINCIPAL, subject({ auditScope }));
    expect(plan).toMatchObject({ targets: [], skipped: [] });
    expect(scopeFor).not.toHaveBeenCalled();
    expect(calls.members).toBe(0);
  });

  it('`projects` narrows the workspace set and the projects inside it, and skips what it drops', async () => {
    const { deps, scopeFor } = harness({
      members: [member('w1', 3), member('w2', 2), member('w3', 1)],
      projects: [project('p1', 'w1', true), project('p2', 'w2'), project('p3', 'w3', true)],
      lost: { w1: ['p1'], w3: ['p3'] },
    });
    const note = subject({ auditScope: { mode: 'projects', projectIds: ['p1', 'p2', 'p3'] } });
    const plan = await planNoteAudit(deps, PRINCIPAL, note);
    expect(plan.targets).toEqual([expect.objectContaining({ workspaceId: 'w2', projectIds: ['p2'] })]);
    expect(plan.skipped).toEqual(['w1', 'w3']);
    // Each candidate's one scope answers both questions: what the owner lost, and what this pass may read.
    expect(scopeFor).toHaveBeenCalledTimes(3);
    // A project the owner lost drops out; the note is never edited to forget it.
    expect(note.auditScope).toEqual({ mode: 'projects', projectIds: ['p1', 'p2', 'p3'] });
  });

  it('does not even read a workspace holding none of the named projects', async () => {
    const { deps, scopeFor } = harness({
      members: [member('w1', 2), member('w2', 1)],
      projects: [project('p9', 'w1'), project('p2', 'w2')],
    });
    const plan = await planNoteAudit(deps, PRINCIPAL, subject({ auditScope: { mode: 'projects', projectIds: ['p2'] } }));
    expect(plan.targets.map((target) => target.workspaceId)).toEqual(['w2']);
    expect(plan.skipped).toEqual(['w1']);
    expect(scopeFor).toHaveBeenCalledTimes(1);
  });

  it('keeps the visible named projects of a workspace that still holds one', async () => {
    const { deps } = harness({
      members: [member('w1', 1)],
      projects: [project('p1', 'w1'), project('p4', 'w1', true), project('p5', 'w2')],
      lost: { w1: ['p4'] },
    });
    const plan = await planNoteAudit(deps, PRINCIPAL, subject({ auditScope: { mode: 'projects', projectIds: ['p4', 'p1'] } }));
    expect(plan.targets.map((target) => target.projectIds)).toEqual([['p1']]);
    expect(plan.skipped).toEqual([]);
  });

  it('caps after narrowing: overflow lands in skipped in enumeration order and costs no scope read', async () => {
    const { deps, scopeFor } = harness({
      members: [member('w1', 4), member('w2', 3), member('w3', 2), member('w4', 1)],
      maxWorkspaces: 2,
    });
    const plan = await planNoteAudit(deps, PRINCIPAL, subject({ workspaceId: 'w3' }));
    expect(plan.targets.map((target) => target.workspaceId)).toEqual(['w3', 'w1']);
    expect(plan.skipped).toEqual(['w2', 'w4']);
    expect(scopeFor).toHaveBeenCalledTimes(2);
  });

  it('`maxWorkspaces = 0` is a kill switch: no target, every workspace skipped', async () => {
    const { deps, scopeFor } = harness({ members: [member('w1', 3), member('w2', 2)], maxWorkspaces: 0 });
    const plan = await planNoteAudit(deps, PRINCIPAL, subject({ workspaceId: 'w2' }));
    expect(plan.targets).toEqual([]);
    expect(plan.skipped).toEqual(['w2', 'w1']);
    expect(scopeFor).not.toHaveBeenCalled();
  });

  it('builds one distinct AccessScope per target', async () => {
    const { deps, scopeFor } = harness({ members: [member('w1', 2), member('w2', 1)] });
    const plan = await planNoteAudit(deps, PRINCIPAL, subject());
    expect(plan.targets).toHaveLength(2);
    expect(plan.targets[0]?.scope).not.toBe(plan.targets[1]?.scope);
    expect(plan.targets.map((target) => target.scope.workspaceId)).toEqual(plan.targets.map((target) => target.workspaceId));
    expect(scopeFor).toHaveBeenCalledTimes(2);
  });

  it('does not target a workspace the owner left, even when the note is filed there', async () => {
    const { deps, scopeFor } = harness({ members: [member('w1', 2), member('w2', 1)] });
    const plan = await planNoteAudit(deps, PRINCIPAL, subject({ workspaceId: 'w-gone' }));
    expect(plan.targets.map((target) => target.workspaceId)).toEqual(['w1', 'w2']);
    expect(plan.skipped).toEqual([]);
    expect(scopeFor.mock.calls.map(([, workspaceId]) => workspaceId)).not.toContain('w-gone');
  });

  it('an empty transcript yields no plan and no read at all', async () => {
    const { deps, scopeFor, calls } = harness({ members: [member('w1', 1)] });
    const plan = await planNoteAudit(deps, PRINCIPAL, subject({ transcript: null }));
    expect(plan).toEqual({ query: null, targets: [], skipped: [] });
    expect(scopeFor).not.toHaveBeenCalled();
    expect(calls).toEqual({ members: 0, projects: 0 });
  });

  it('carries one note-derived query and no workspace text', async () => {
    const { deps } = harness({ members: [member('w1', 2), member('w2', 1)] });
    const note = subject({ workspaceId: 'w1' });
    const plan = await planNoteAudit(deps, PRINCIPAL, note);
    expect(plan.targets).toHaveLength(2);
    // One query answers both passes, byte-identical to the pure builder's: no workspace was consulted for it.
    expect(plan.query).toEqual(buildNoteAuditQuery(note));
    expect(plan.query?.text).toBe('Deploy failed\nthe deploy failed');
    // And a target carries no text of its own — only what the pass needs to read.
    for (const target of plan.targets) expect(Object.keys(target).sort()).toEqual(['projectIds', 'scope', 'workspaceId']);
  });
});

describe('readNoteAuditLimits', () => {
  it('reads all three knobs from one mapping', () => {
    const { deps } = harness({ members: [], maxWorkspaces: 4 });
    expect(readNoteAuditLimits(deps.config)).toEqual({ maxWorkspaces: 4, maxPages: 60, maxFindings: 20 });
  });

  it("ships the ADR's defaults, with 0 a valid kill switch only for workspaces", () => {
    expect(envSchema.shape.NOTE_AUDIT_MAX_WORKSPACES.parse(undefined)).toBe(10);
    expect(envSchema.shape.NOTE_AUDIT_MAX_PAGES.parse(undefined)).toBe(60);
    expect(envSchema.shape.NOTE_AUDIT_MAX_FINDINGS.parse(undefined)).toBe(20);
    expect(envSchema.shape.NOTE_AUDIT_MAX_WORKSPACES.parse('0')).toBe(0);
    expect(envSchema.shape.NOTE_AUDIT_MAX_PAGES.safeParse('0').success).toBe(false);
    expect(envSchema.shape.NOTE_AUDIT_MAX_FINDINGS.safeParse('0').success).toBe(false);
  });
});
