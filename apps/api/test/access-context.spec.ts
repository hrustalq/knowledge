import { describe, expect, it, vi } from 'vitest';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  accessContextMiddleware,
  currentAccess,
  newAccessContext,
  runInAccessContext,
  withoutAccessContext,
  type AccessContext,
} from '../src/auth/access-context.js';
import { AccessService } from '../src/auth/access.service.js';
import { PermissionService } from '../src/permissions/permission.service.js';
import type { Principal } from '../src/auth/principal.js';
import { noAccessCache } from './access-cache-fakes.js';

/**
 * The request-scoped access memo (issue #1650, docs/features/90 phase 0).
 *
 * What is pinned:
 * 1. **One computation per request.** Two `scopeFor` calls in one context read
 *    the membership, the groups, the grants and the restricted nodes once, and
 *    answer the same `AccessScope` object; outside a context they read twice.
 * 2. **The guard and the handler share it.** `requireResource` followed by the
 *    handler's own `scopeFor` adds no read at all.
 * 3. **A failed load is not memoised.** A rejected scope is dropped before the
 *    caller sees it, so the next call retries and can succeed.
 * 4. **Only the membership row is shared by `requireRole`.** `workspaceExists`
 *    and the sign-in policy run on every call, and their refusals still land.
 * 5. **The key carries the person**, so one context cannot answer for another.
 * 6. **`withoutAccessContext` re-asks inside a request** — the live stream's
 *    per-frame re-judgement keeps its own TTL and `acl.changed` invalidation.
 */

const WS = '11111111-1111-4111-8111-111111111111';
const PROJECT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ROOT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PAGE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ALICE = '44444444-4444-4444-8444-444444444444';
const BOB = '55555555-5555-4555-8555-555555555555';

const alice: Principal = {
  userId: ALICE,
  email: 'alice@x.test',
  displayName: 'Alice',
  avatarUrl: null,
  mode: 'session',
  isAdmin: false,
  locale: 'en',
};
const bob: Principal = { ...alice, userId: BOB, email: 'bob@x.test', displayName: 'Bob' };

type Row = Record<string, unknown>;
type Select = Record<string, boolean> | undefined;

/** Prisma's `select`: only the columns asked for come back. */
const pick = (row: Row, select: Select): Row =>
  select ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]])) : row;

/**
 * A Prisma fake that answers the predicates the code asks, not only the method
 * names: a member is found by its `workspaceId_userId` compound key, the
 * restricted-node reads filter by workspace and `restricted`, and the grant
 * read answers both the scope's subject query and the chain's id list.
 */
function harness() {
  const state = { deletedAt: null as Date | null, role: 'editor' };
  const members: Row[] = [{ workspaceId: WS, userId: ALICE, role: state.role, trustedOperator: false }];
  const docs: Row[] = [
    { id: ROOT, workspaceId: WS, projectId: PROJECT, path: `/${ROOT}/`, restricted: false, title: 'Handbook' },
    { id: PAGE, workspaceId: WS, projectId: PROJECT, path: `/${ROOT}/${PAGE}/`, restricted: false, title: 'Onboarding' },
  ];
  const projects: Row[] = [{ id: PROJECT, workspaceId: WS, name: 'People', restricted: false }];
  const grants: Row[] = [];
  const calls = { member: 0, groups: 0, grants: 0, document: 0, project: 0, workspace: 0 };

  const prisma = {
    workspace: {
      findUnique: vi.fn(async ({ where, select }: { where: { id: string }; select?: Select }) => {
        calls.workspace += 1;
        return where.id === WS ? pick({ id: WS, deletedAt: state.deletedAt }, select) : null;
      }),
    },
    workspaceMember: {
      findUnique: vi.fn(
        async ({
          where,
          select,
        }: {
          where: { workspaceId_userId: { workspaceId: string; userId: string } };
          select?: Select;
        }) => {
          calls.member += 1;
          const { workspaceId, userId } = where.workspaceId_userId;
          const row = members.find((m) => m.workspaceId === workspaceId && m.userId === userId);
          return row ? pick({ ...row, role: state.role }, select) : null;
        },
      ),
    },
    userGroupMember: {
      findMany: vi.fn(async ({ where }: { where: { userId: string; group: { workspaceId: string } } }) => {
        calls.groups += 1;
        // Alice is in no group; nobody in this fixture is.
        return where.userId === ALICE && where.group.workspaceId === WS ? [] : [];
      }),
    },
    accessGrant: {
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        calls.grants += 1;
        const ids = (where.resourceId as { in?: string[] } | undefined)?.in;
        return ids
          ? grants.filter((g) => ids.includes(g.resourceId as string))
          : grants.filter((g) => g.workspaceId === where.workspaceId);
      }),
    },
    document: {
      findUnique: vi.fn(async ({ where, select }: { where: { id: string }; select?: Select }) => {
        const row = docs.find((d) => d.id === where.id);
        return row ? pick(row, select) : null;
      }),
      findMany: vi.fn(async ({ where, select }: { where: Record<string, unknown>; select?: Select }) => {
        calls.document += 1;
        const ids = (where.id as { in?: string[] } | undefined)?.in;
        const rows = ids
          ? docs.filter((d) => ids.includes(d.id as string))
          : docs.filter((d) => d.workspaceId === where.workspaceId && (where.restricted ? d.restricted === true : true));
        return rows.map((row) => pick(row, select));
      }),
    },
    project: {
      findUnique: vi.fn(async ({ where, select }: { where: { id: string }; select?: Select }) => {
        const row = projects.find((p) => p.id === where.id);
        return row ? pick(row, select) : null;
      }),
      findMany: vi.fn(async ({ where, select }: { where: Record<string, unknown>; select?: Select }) => {
        calls.project += 1;
        return projects
          .filter((p) => p.workspaceId === where.workspaceId && (where.restricted ? p.restricted === true : true))
          .map((row) => pick(row, select));
      }),
    },
  };
  const policy = { enforce: vi.fn(async () => undefined) };
  const access = new AccessService(prisma as never, policy as never, noAccessCache());
  const permissions = new PermissionService(
    prisma as never,
    access,
    { record: vi.fn(async () => undefined) } as never,
    { get: () => 5000 } as never,
    {} as never,
    noAccessCache(),
  );
  return { calls, policy, state, prisma, access, permissions };
}

const allReads = (calls: ReturnType<typeof harness>['calls']) => ({ ...calls });

describe('the request memo (#1650)', () => {
  it('computes the scope once per request and twice where no request exists', async () => {
    const outside = harness();
    const first = await outside.permissions.scopeFor(alice, WS);
    const second = await outside.permissions.scopeFor(alice, WS);
    expect(second).not.toBe(first);
    expect(outside.calls).toMatchObject({ member: 2, groups: 2, grants: 2, document: 2, project: 2 });

    const inside = harness();
    let same: unknown;
    await runInAccessContext(newAccessContext(), async () => {
      const a = await inside.permissions.scopeFor(alice, WS);
      const b = await inside.permissions.scopeFor(alice, WS);
      expect(b).toBe(a);
      same = a;
    });
    expect(same).toMatchObject({ workspaceId: WS, userId: ALICE, role: 'editor' });
    expect(inside.calls).toMatchObject({ member: 1, groups: 1, grants: 1, document: 1, project: 1 });
  });

  it('lets the guard and the handler share one scope: the handler adds no read', async () => {
    const { permissions, calls } = harness();
    await runInAccessContext(newAccessContext(), async () => {
      await permissions.requireResource(alice, WS, { type: 'document', id: PAGE }, 'viewer', false);
      // The guard still reads the membership twice, as before this change: the
      // scope's own role-only select and `requireRole`'s full row are different
      // queries, and phase 0 changes no query shape (docs/features/90). What the
      // memo removes is the third read — the handler's duplicated scope.
      expect(calls.member).toBe(2);
      const before = allReads(calls);
      const scope = await permissions.scopeFor(alice, WS);
      expect(allReads(calls)).toEqual(before);
      expect(scope).toMatchObject({ workspaceId: WS, userId: ALICE });
    });
  });

  it('does not memoise a rejected scope: the next call retries and succeeds', async () => {
    const { permissions, calls, prisma } = harness();
    await runInAccessContext(newAccessContext(), async () => {
      prisma.document.findMany.mockRejectedValueOnce(new Error('P1017 connection reset'));
      await expect(permissions.scopeFor(alice, WS)).rejects.toThrow('P1017');
      const retried = await permissions.scopeFor(alice, WS);
      expect(retried).toMatchObject({ workspaceId: WS, userId: ALICE });
      // The failed attempt and the retry each ran the whole computation; the
      // third call is the first one served from the memo.
      expect(calls.member).toBe(2);
      expect(await permissions.scopeFor(alice, WS)).toBe(retried);
      expect(calls.member).toBe(2);
    });
  });

  it('reads the membership once for two requireRole calls, and re-asks the rest every call', async () => {
    const { access, calls, policy } = harness();
    await runInAccessContext(newAccessContext(), async () => {
      await access.requireRole(alice, WS, 'viewer');
      await access.requireRole(alice, WS, 'viewer');
    });
    expect(calls.member).toBe(1);
    expect(calls.workspace).toBe(2);
    expect(policy.enforce).toHaveBeenCalledTimes(2);

    const outside = harness();
    await outside.access.requireRole(alice, WS, 'viewer');
    await outside.access.requireRole(alice, WS, 'viewer');
    expect(outside.calls.member).toBe(2);
  });

  it('still refuses on every call: a role, the tombstone and the sign-in policy are re-decided', async () => {
    const { access, calls, policy, state } = harness();
    await runInAccessContext(newAccessContext(), async () => {
      await access.requireRole(alice, WS, 'viewer');
      // A role the memoised row does not hold.
      await expect(access.requireRole(alice, WS, 'admin')).rejects.toBeInstanceOf(ForbiddenException);
      // The tombstone is read per call, not remembered.
      state.deletedAt = new Date();
      const gone = await access.requireRole(alice, WS, 'viewer').catch((error: unknown) => error);
      expect(gone).toBeInstanceOf(NotFoundException);
      state.deletedAt = null;
      // And a policy refusal is not swallowed by the memoised membership.
      policy.enforce.mockRejectedValueOnce(new ForbiddenException('sso enforced'));
      await expect(access.requireRole(alice, WS, 'viewer')).rejects.toThrow('sso enforced');
    });
    expect(calls.member).toBe(1);
    expect(calls.workspace).toBe(4);
    expect(policy.enforce).toHaveBeenCalledTimes(3);
  });

  it('keys the membership by person: one context cannot answer for another', async () => {
    const { access, calls } = harness();
    await runInAccessContext(newAccessContext(), async () => {
      await access.requireRole(alice, WS, 'viewer');
      await expect(access.requireRole(bob, WS, 'viewer')).rejects.toBeInstanceOf(ForbiddenException);
    });
    expect(calls.member).toBe(2);
  });

  it('keeps withoutAccessContext fresh inside a request — the live stream’s own cache', async () => {
    const { permissions, calls } = harness();
    await runInAccessContext(newAccessContext(), async () => {
      const memoised = await permissions.scopeFor(alice, WS);
      const fresh = await withoutAccessContext(() => permissions.scopeFor(alice, WS));
      expect(fresh).not.toBe(memoised);
      expect(calls.member).toBe(2);
      // The request's own answer is still the one it computed first.
      expect(await permissions.scopeFor(alice, WS)).toBe(memoised);
      expect(calls.member).toBe(2);
    });
  });

  it('opens a fresh memo per request and none at module scope', () => {
    const seen: (AccessContext | undefined)[] = [];
    const run = () => accessContextMiddleware({} as never, {} as never, () => seen.push(currentAccess()));
    run();
    run();
    expect(seen[0]).toBeDefined();
    expect(seen[1]).toBeDefined();
    expect(seen[0]).not.toBe(seen[1]);
    expect(currentAccess()).toBeUndefined();
  });
});
