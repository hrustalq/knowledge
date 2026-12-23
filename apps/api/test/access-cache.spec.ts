import { beforeAll, describe, expect, it, vi } from 'vitest';
import { NestFactory } from '@nestjs/core';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Subject } from 'rxjs';
import type { KnowledgeEvent } from '@knowledge/contracts';
import { AccessService } from '../src/auth/access.service.js';
import { newAccessContext, runInAccessContext } from '../src/auth/access-context.js';
import type { Principal } from '../src/auth/principal.js';
import { PermissionService } from '../src/permissions/permission.service.js';
import { AclEventsService } from '../src/permissions/acl-events.service.js';
import { AccessCacheService, memberCacheKey, scopeCacheKey, type AccessCacheOwner } from '../src/permissions/access-cache.service.js';
import { AccessCacheInvalidator } from '../src/permissions/access-cache-invalidator.js';
import { EventsSubscriber } from '../src/events/events.subscriber.js';
import { noAccessCache } from './access-cache-fakes.js';

/**
 * The process-local access cache (#1652, docs/features/90 phase 2).
 *
 * What is pinned:
 * 1. **The TTL.** A hit inside it, a miss at the 5 000 ms boundary, a load that
 *    rejects leaves nothing behind, and a load that overlapped a drop stores
 *    nothing.
 * 2. **`ACCESS_CACHE_TTL_MS=0` disables it** — every call loads, nothing stored.
 * 3. **Key isolation.** The membership and scope keys never collide, a
 *    read-only key and a write key of one person hold their own scopes, and a
 *    mixed-case UUID keys as its canonical lower-case form.
 * 4. **`dropWorkspace`** clears every entry of one workspace, both kinds.
 * 5. **`dropUsers` / `dropUser`** clear exactly that person — in one workspace,
 *    or in every one.
 * 6. **A write invalidates in-process**, before it publishes: the writer's own
 *    next `requireRole` and `scopeFor` see the new role/grant, and a rejecting
 *    publisher still leaves the entry dropped.
 * 7. **`permissions.changed` drops one person**, not their neighbours.
 * 8. **The invalidator** applies the same rules from the bus, ignores what it
 *    cannot read, and stops on destroy.
 * 9. **`workspaceExists` is never cached** — a tombstone 404s on the next call.
 * 10. **`scopeFor` computes once per key identity**, and a second key computes.
 * 11. **Expired entries are swept** on a 256-store cadence, so the map stays the
 *     TTL window instead of everyone the process ever answered for.
 * 12. **Every ACL-checking entrypoint** registers the invalidator and exactly
 *     one `EventsSubscriber`; `learner` is the documented exception.
 *
 * The counters live on the fake Prisma, and every `findUnique` honours the
 * `where` it was given, so a row for another workspace or user cannot answer.
 */

const WS = '11111111-1111-4111-8111-111111111111';
const WS2 = '22222222-2222-4222-8222-222222222222';
const PROJECT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ROOT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PAGE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ALICE = '44444444-4444-4444-8444-444444444444';
const BOB = '55555555-5555-4555-8555-555555555555';
const CAROL = '66666666-6666-4666-8666-666666666666';
/** A restricted page in WS granted to Alice; its twin is granted to Bob instead. */
const HIDDEN_A = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const HIDDEN_B = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const PROJECT_B = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const WS2_PAGE = '99999999-9999-4999-8999-999999999999';
const GROUP_WS = '77777777-7777-4777-8777-777777777777';
const GROUP_WS2 = '88888888-8888-4888-8888-888888888888';

const alice: Principal = {
  userId: ALICE,
  email: 'alice@x.test',
  displayName: 'Alice',
  avatarUrl: null,
  mode: 'session',
  isAdmin: false,
  locale: 'en',
};
const bob: Principal = {
  ...alice,
  userId: BOB,
  email: 'bob@x.test',
  displayName: 'Bob',
};

const owner = (workspaceId: string, userId: string): AccessCacheOwner => ({
  workspaceId,
  userId,
});

type Row = Record<string, unknown>;
type Select = Record<string, boolean> | undefined;

/** Prisma's `select`: only the columns asked for come back. */
const pick = (row: Row, select: Select): Row =>
  select
    ? Object.fromEntries(
        Object.keys(select)
          .filter((k) => select[k])
          .map((k) => [k, row[k]]),
      )
    : row;

/** `restricted: true` / `false` / absent — the three shapes the code's `where` takes. */
const restrictedMatches = (row: Row, restricted: unknown): boolean =>
  restricted === true ? row.restricted === true : restricted === false ? row.restricted === false : true;

/**
 * A Prisma fake that answers the predicates the code asks, with one counter per
 * method: a membership row is found by its `workspaceId_userId` pair (another
 * workspace's or another person's row cannot answer), the groups and grants are
 * filtered by person and workspace, and the scope's reads filter by workspace
 * and `restricted`, as the real queries do. The fixture holds a row for the
 * *other* person and workspace everywhere, so dropping a predicate fails a case.
 */
function harness(opts: { ttlMs?: number } = {}) {
  const ttlMs = opts.ttlMs ?? 5000;
  const state = {
    deleted: new Set<string>(),
    /** `${workspaceId}:${userId}` → the role PostgreSQL answers with. */
    roles: new Map<string, string>([
      [`${WS}:${ALICE}`, 'viewer'],
      [`${WS}:${BOB}`, 'viewer'],
      [`${WS2}:${ALICE}`, 'viewer'],
    ]),
  };
  const members: Row[] = [
    { workspaceId: WS, userId: ALICE, trustedOperator: false },
    { workspaceId: WS, userId: BOB, trustedOperator: false },
    { workspaceId: WS2, userId: ALICE, trustedOperator: false },
  ];
  const docs: Row[] = [
    {
      id: ROOT,
      workspaceId: WS,
      projectId: PROJECT,
      path: `/${ROOT}/`,
      restricted: false,
    },
    {
      id: PAGE,
      workspaceId: WS,
      projectId: PROJECT,
      path: `/${ROOT}/${PAGE}/`,
      restricted: false,
    },
    {
      id: HIDDEN_A,
      workspaceId: WS,
      projectId: PROJECT,
      path: `/${ROOT}/${HIDDEN_A}/`,
      restricted: true,
    },
    {
      id: HIDDEN_B,
      workspaceId: WS,
      projectId: PROJECT,
      path: `/${ROOT}/${HIDDEN_B}/`,
      restricted: true,
    },
    {
      id: WS2_PAGE,
      workspaceId: WS2,
      projectId: PROJECT_B,
      path: `/${WS2_PAGE}/`,
      restricted: true,
    },
  ];
  const projects: Row[] = [
    { id: PROJECT, workspaceId: WS, restricted: false },
    { id: PROJECT_B, workspaceId: WS2, restricted: true },
  ];
  // One row per person and workspace: a predicate that ignores either column
  // would hand Alice a WS2 group, or Bob's grant, to somebody else.
  const groupMembers: Row[] = [
    { userId: BOB, groupId: GROUP_WS, group: { workspaceId: WS } },
    { userId: ALICE, groupId: GROUP_WS2, group: { workspaceId: WS2 } },
  ];
  const grants: Row[] = [
    { workspaceId: WS, resourceType: 'document', resourceId: HIDDEN_A, subjectType: 'user', subjectId: ALICE, level: 'view' },
    { workspaceId: WS, resourceType: 'document', resourceId: HIDDEN_B, subjectType: 'user', subjectId: BOB, level: 'view' },
    { workspaceId: WS2, resourceType: 'document', resourceId: WS2_PAGE, subjectType: 'user', subjectId: ALICE, level: 'view' },
  ];
  const calls = {
    workspace: 0,
    member: 0,
    groups: 0,
    grants: 0,
    documents: 0,
    projects: 0,
  };

  const prisma = {
    workspace: {
      findUnique: vi.fn(async ({ where, select }: { where: { id: string }; select?: Select }) => {
        calls.workspace += 1;
        if (where.id !== WS && where.id !== WS2) return null;
        return pick(
          {
            id: where.id,
            deletedAt: state.deleted.has(where.id) ? new Date() : null,
          },
          select,
        );
      }),
    },
    workspaceMember: {
      findUnique: vi.fn(
        async ({
          where,
          select,
        }: {
          where: {
            workspaceId_userId: { workspaceId: string; userId: string };
          };
          select?: Select;
        }) => {
          calls.member += 1;
          const { workspaceId, userId } = where.workspaceId_userId;
          const row = members.find((m) => m.workspaceId === workspaceId && m.userId === userId);
          if (!row) return null;
          return pick(
            {
              ...row,
              role: state.roles.get(`${workspaceId}:${userId}`) ?? 'viewer',
            },
            select,
          );
        },
      ),
    },
    userGroupMember: {
      findMany: vi.fn(async ({ where, select }: { where: { userId: string; group: { workspaceId: string } }; select?: Select }) => {
        calls.groups += 1;
        return groupMembers
          .filter((m) => m.userId === where.userId && (m.group as { workspaceId: string }).workspaceId === where.group.workspaceId)
          .map((m) => pick({ groupId: m.groupId }, select));
      }),
    },
    accessGrant: {
      findMany: vi.fn(async ({ where, select }: { where: Record<string, unknown>; select?: Select }) => {
        calls.grants += 1;
        const ids = (where.resourceId as { in?: string[] } | undefined)?.in;
        if (ids) return grants.filter((g) => g.resourceType === where.resourceType && ids.includes(g.resourceId as string)).map((g) => pick(g, select));
        // `computeScope`: this workspace, and a grant whose subject is the caller
        // or one of their groups.
        const subjects = (where.OR ?? []) as Array<{ subjectType: string; subjectId: string | { in: string[] } }>;
        return grants
          .filter(
            (g) =>
              g.workspaceId === where.workspaceId &&
              subjects.some(
                (s) =>
                  s.subjectType === g.subjectType &&
                  (typeof s.subjectId === 'string' ? s.subjectId === g.subjectId : s.subjectId.in.includes(g.subjectId as string)),
              ),
          )
          .map((g) => pick(g, select));
      }),
    },
    document: {
      findUnique: vi.fn(async ({ where, select }: { where: { id: string }; select?: Select }) => {
        const row = docs.find((d) => d.id === where.id);
        return row ? pick(row, select) : null;
      }),
      findMany: vi.fn(async ({ where, select }: { where: Record<string, unknown>; select?: Select }) => {
        calls.documents += 1;
        return docs
          .filter((d) => d.workspaceId === where.workspaceId && restrictedMatches(d, where.restricted))
          .map((row) => pick(row, select));
      }),
    },
    project: {
      findUnique: vi.fn(async ({ where, select }: { where: { id: string }; select?: Select }) => {
        const row = projects.find((p) => p.id === where.id);
        return row ? pick(row, select) : null;
      }),
      findMany: vi.fn(async ({ where, select }: { where: Record<string, unknown>; select?: Select }) => {
        calls.projects += 1;
        return projects
          .filter((p) => p.workspaceId === where.workspaceId && restrictedMatches(p, where.restricted))
          .map((row) => pick(row, select));
      }),
    },
  };

  const config = {
    get: (key: string) => (key === 'ACCESS_CACHE_TTL_MS' ? ttlMs : undefined),
  };
  const cache = new AccessCacheService(config as never);
  const policy = { enforce: vi.fn(async () => undefined) };
  const access = new AccessService(prisma as never, policy as never, cache);
  const permissions = new PermissionService(
    prisma as never,
    access,
    { record: vi.fn(async () => undefined) } as never,
    { get: () => 5000 } as never,
    {} as never,
    cache,
  );
  const publish = vi.fn(async (_event: unknown) => undefined);
  const events = new AclEventsService({ publish } as never, {} as never, cache);
  return {
    calls,
    state,
    prisma,
    cache,
    policy,
    access,
    permissions,
    events,
    publish,
    grants,
    projects,
    docs,
  };
}

type Cache = AccessCacheService;

/** Whether the next `get` had to load — i.e. whether the entry was gone. */
async function reasks(cache: Cache, key: string, who: AccessCacheOwner): Promise<boolean> {
  const load = vi.fn(async () => 'fresh');
  await cache.get(key, who, load);
  return load.mock.calls.length === 1;
}

/** Two requests' worth of a `requireRole`, each with its own memo — the cache is what spans them. */
const request = <T>(run: () => Promise<T>): Promise<T> => runInAccessContext(newAccessContext(), run);

describe('AccessCacheService.get', () => {
  it('a fresh authorization reads through warm entries without caching transactional facts', async () => {
    const cache = new AccessCacheService({ get: () => 5000 } as never);
    const read = (role: string) => cache.get(memberCacheKey(WS, ALICE), owner(WS, ALICE), async () => role);
    expect(await read('admin')).toBe('admin');
    expect(await runInAccessContext({ ...newAccessContext(), fresh: true }, () => read('viewer'))).toBe('viewer');
    expect(await read('editor')).toBe('admin');
  });

  it('serves a hit inside the TTL, loads after it, and stores nothing a rejected load returned', async () => {
    vi.useFakeTimers();
    try {
      const cache = new AccessCacheService({ get: () => 5000 } as never);
      const key = memberCacheKey(WS, ALICE);
      const who = owner(WS, ALICE);
      let version = 1;
      const load = vi.fn(async () => ({ role: 'viewer', version }));

      expect(await cache.get(key, who, load)).toEqual({
        role: 'viewer',
        version: 1,
      });
      version = 2;
      expect(await cache.get(key, who, load)).toEqual({
        role: 'viewer',
        version: 1,
      });
      expect(load).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(5001);
      expect(await cache.get(key, who, load)).toEqual({
        role: 'viewer',
        version: 2,
      });
      expect(load).toHaveBeenCalledTimes(2);

      // Expired again, and this time the load fails: the expired entry is
      // deleted before the load, and nothing is stored for a rejection, so the
      // next call is a real load and can succeed.
      vi.advanceTimersByTime(5001);
      load.mockRejectedValueOnce(new Error('P1017 connection reset'));
      await expect(cache.get(key, who, load)).rejects.toThrow('P1017');
      expect(load).toHaveBeenCalledTimes(3);
      expect(await cache.get(key, who, load)).toEqual({
        role: 'viewer',
        version: 2,
      });
      expect(load).toHaveBeenCalledTimes(4);
      // And the value that load stored is a hit.
      expect(await cache.get(key, who, load)).toEqual({
        role: 'viewer',
        version: 2,
      });
      expect(load).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('loads every time and stores nothing with ACCESS_CACHE_TTL_MS=0', async () => {
    // Also pins the helper every hand-built spec now uses: if it stopped
    // meaning TTL 0, those specs would silently start caching.
    const cache = noAccessCache();
    const key = memberCacheKey(WS, ALICE);
    let value = 1;
    const load = vi.fn(async () => value);
    expect(await cache.get(key, owner(WS, ALICE), load)).toBe(1);
    value = 2;
    expect(await cache.get(key, owner(WS, ALICE), load)).toBe(2);
    expect(load).toHaveBeenCalledTimes(2);
    expect((cache as unknown as { entries: Map<string, unknown> }).entries.size).toBe(0);
  });

  it('serves the hit until the TTL is reached, then loads at exactly 5 000 ms', async () => {
    vi.useFakeTimers();
    try {
      const cache = new AccessCacheService({ get: () => 5000 } as never);
      const key = memberCacheKey(WS, ALICE);
      let loads = 0;
      const load = vi.fn(async () => (loads += 1));
      expect(await cache.get(key, owner(WS, ALICE), load)).toBe(1);

      vi.advanceTimersByTime(4999);
      expect(await cache.get(key, owner(WS, ALICE), load)).toBe(1);
      expect(load).toHaveBeenCalledTimes(1);

      // The implementation is `Date.now() - at < ttl`: exactly at the TTL the
      // entry is stale, so an off-by-one that served it would fail here.
      vi.advanceTimersByTime(1);
      expect(await cache.get(key, owner(WS, ALICE), load)).toBe(2);
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not store a load that overlapped a drop: the next call re-reads', async () => {
    const cache = new AccessCacheService({ get: () => 5000 } as never);
    const key = memberCacheKey(WS, ALICE);
    let release!: (value: string) => void;
    const load = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    );
    const pending = cache.get(key, owner(WS, ALICE), load);
    cache.dropWorkspace(WS);
    release('loaded before the drop');
    expect(await pending).toBe('loaded before the drop');

    // The value answered the request that had already opened the load, but the
    // drop's purpose was to retire it: the next request must not inherit it.
    expect(await reasks(cache, key, owner(WS, ALICE))).toBe(true);
  });
});

describe('the keys', () => {
  it('spells the two formats once, and a read-only key and a write key of one person never collide', async () => {
    expect(memberCacheKey(WS, ALICE)).toBe(`member:${WS}:${ALICE}`);
    expect(scopeCacheKey(WS, ALICE, null)).toBe(`scope:${WS}:${ALICE}:session`);
    expect(scopeCacheKey(WS, ALICE, 'key-a')).toBe(`scope:${WS}:${ALICE}:key-a`);

    const cache = new AccessCacheService({ get: () => 5000 } as never);
    const who = owner(WS, ALICE);
    const member = memberCacheKey(WS, ALICE);
    const read = scopeCacheKey(WS, ALICE, 'key-a');
    const write = scopeCacheKey(WS, ALICE, 'key-b');
    expect(await cache.get(member, who, async () => 'the row')).toBe('the row');
    expect(await cache.get(read, who, async () => ({ readOnly: true }))).toEqual({ readOnly: true });
    expect(await cache.get(write, who, async () => ({ readOnly: false }))).toEqual({ readOnly: false });

    const second = vi.fn(async () => {
      throw new Error('the cache should have answered');
    });
    expect(await cache.get(member, who, second)).toBe('the row');
    expect(await cache.get(read, who, second)).toEqual({ readOnly: true });
    expect(await cache.get(write, who, second)).toEqual({ readOnly: false });
    expect(second).not.toHaveBeenCalled();
  });

  it('canonicalises the ids, so a mixed-case UUID is still dropped by the event', async () => {
    const cache = new AccessCacheService({ get: () => 5000 } as never);
    const upper = WS.toUpperCase();
    const key = memberCacheKey(upper, ALICE.toUpperCase());
    expect(key).toBe(`member:${WS}:${ALICE}`);
    await cache.get(key, owner(upper, ALICE.toUpperCase()), async () => 'warm');
    // The frame spells the workspace the way PostgreSQL stores it; an entry
    // keyed on the caller's casing would survive it.
    cache.dropWorkspace(WS);
    expect(await reasks(cache, key, owner(WS, ALICE))).toBe(true);
  });
});

describe('the drops', () => {
  it('dropWorkspace clears both kinds for that workspace and leaves another workspace alone', async () => {
    const cache = new AccessCacheService({ get: () => 5000 } as never);
    const keys: Array<[string, AccessCacheOwner]> = [
      [memberCacheKey(WS, ALICE), owner(WS, ALICE)],
      [scopeCacheKey(WS, ALICE, null), owner(WS, ALICE)],
      [scopeCacheKey(WS, BOB, 'key-b'), owner(WS, BOB)],
      [memberCacheKey(WS2, ALICE), owner(WS2, ALICE)],
      [scopeCacheKey(WS2, ALICE, 'key-a'), owner(WS2, ALICE)],
    ];
    for (const [key, who] of keys) await cache.get(key, who, async () => 'warm');

    cache.dropWorkspace(WS);

    expect(await reasks(cache, keys[0]![0], keys[0]![1])).toBe(true);
    expect(await reasks(cache, keys[1]![0], keys[1]![1])).toBe(true);
    expect(await reasks(cache, keys[2]![0], keys[2]![1])).toBe(true);
    expect(await reasks(cache, keys[3]![0], keys[3]![1])).toBe(false);
    expect(await reasks(cache, keys[4]![0], keys[4]![1])).toBe(false);
  });

  it('dropUsers clears one person in one workspace: a neighbour and another workspace survive', async () => {
    const cache = new AccessCacheService({ get: () => 5000 } as never);
    const aliceMember = memberCacheKey(WS, ALICE);
    const aliceScope = scopeCacheKey(WS, ALICE, 'key-a');
    const bobMember = memberCacheKey(WS, BOB);
    const aliceElsewhere = memberCacheKey(WS2, ALICE);
    const entries: Array<[string, AccessCacheOwner]> = [
      [aliceMember, owner(WS, ALICE)],
      [aliceScope, owner(WS, ALICE)],
      [bobMember, owner(WS, BOB)],
      [aliceElsewhere, owner(WS2, ALICE)],
    ];
    for (const [key, who] of entries) await cache.get(key, who, async () => 'warm');

    cache.dropUsers(WS, [ALICE]);

    expect(await reasks(cache, aliceMember, owner(WS, ALICE))).toBe(true);
    expect(await reasks(cache, aliceScope, owner(WS, ALICE))).toBe(true);
    expect(await reasks(cache, bobMember, owner(WS, BOB))).toBe(false);
    expect(await reasks(cache, aliceElsewhere, owner(WS2, ALICE))).toBe(false);
    // A drop of keys nothing holds, and an empty list, are no-ops.
    expect(() => cache.dropUsers(WS, [])).not.toThrow();
    expect(() => cache.dropWorkspace('99999999-9999-4999-8999-999999999999')).not.toThrow();
  });

  it('dropUser clears that person in every workspace and leaves the neighbour', async () => {
    const cache = new AccessCacheService({ get: () => 5000 } as never);
    const aliceWS = memberCacheKey(WS, ALICE);
    const aliceScope = scopeCacheKey(WS, ALICE, 'key-a');
    const aliceElsewhere = memberCacheKey(WS2, ALICE);
    const bobWS = memberCacheKey(WS, BOB);
    const entries: Array<[string, AccessCacheOwner]> = [
      [aliceWS, owner(WS, ALICE)],
      [aliceScope, owner(WS, ALICE)],
      [aliceElsewhere, owner(WS2, ALICE)],
      [bobWS, owner(WS, BOB)],
    ];
    for (const [key, who] of entries) await cache.get(key, who, async () => 'warm');

    cache.dropUser(ALICE);

    expect(await reasks(cache, aliceWS, owner(WS, ALICE))).toBe(true);
    expect(await reasks(cache, aliceScope, owner(WS, ALICE))).toBe(true);
    expect(await reasks(cache, aliceElsewhere, owner(WS2, ALICE))).toBe(true);
    expect(await reasks(cache, bobWS, owner(WS, BOB))).toBe(false);
  });
});

describe('the memory ceiling', () => {
  it('sweeps expired entries on the store counter, so a one-off visitor does not stay forever', async () => {
    vi.useFakeTimers();
    try {
      const cache = new AccessCacheService({ get: () => 5000 } as never);
      // The map is the cache's own state: the point of the sweep is what it
      // holds, which no public read can observe once the TTL has passed.
      const entries = (cache as unknown as { entries: Map<string, unknown> }).entries;
      for (let i = 0; i < 256; i += 1) {
        await cache.get(`member:${WS}:${i}`, owner(WS, `${i}`), async () => i);
      }
      expect(entries.size).toBe(256);

      vi.advanceTimersByTime(5001);
      for (let i = 0; i < 255; i += 1) {
        await cache.get(`member:${WS}:next-${i}`, owner(WS, `next-${i}`), async () => i);
      }
      // 255 stores do not sweep: the cadence is 256, not "every store".
      expect(entries.size).toBe(511);
      expect(entries.has(`member:${WS}:0`)).toBe(true);

      await cache.get(`member:${WS}:next-255`, owner(WS, `next-255`), async () => 255);
      // The sweep runs on the 256th store: every value from before the TTL is
      // gone, and the map is exactly the window that is still usable.
      expect(entries.size).toBe(256);
      expect(entries.has(`member:${WS}:0`)).toBe(false);
      expect(entries.has(`member:${WS}:next-0`)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the membership row', () => {
  it('is the pair, not the person or the workspace alone: a stranger and a foreign workspace are refused', async () => {
    const { access, calls } = harness();
    const carol: Principal = {
      ...alice,
      userId: CAROL,
      email: 'carol@x.test',
      displayName: 'Carol',
    };
    await expect(request(() => access.requireRole(carol, WS, 'viewer'))).rejects.toBeInstanceOf(ForbiddenException);
    // "Not a member" is a cached fact: the second refusal answers without a
    // second read, like a member row would.
    await expect(request(() => access.requireRole(carol, WS, 'viewer'))).rejects.toBeInstanceOf(ForbiddenException);
    // Bob is a member of WS and not of WS2. A `where` that dropped either half
    // of the compound key would answer with Alice's row and let him through.
    await expect(request(() => access.requireRole(bob, WS2, 'viewer'))).rejects.toBeInstanceOf(ForbiddenException);
    await request(() => access.requireRole(alice, WS2, 'viewer'));
    expect(calls.member).toBe(3);
  });
});

describe('a write invalidates this process', () => {
  it('re-reads the membership after AclEventsService.changed, and answers from the cache without it', async () => {
    const { access, events, state, calls, publish } = harness();
    await request(() => access.requireRole(alice, WS, 'viewer'));
    expect(calls.member).toBe(1);

    // PostgreSQL moves the role; the cache still answers with the old row.
    state.roles.set(`${WS}:${ALICE}`, 'editor');
    await expect(request(() => access.requireRole(alice, WS, 'editor'))).rejects.toBeInstanceOf(ForbiddenException);
    expect(calls.member).toBe(1);

    await events.changed(WS);
    expect(publish).toHaveBeenCalledOnce();
    await request(() => access.requireRole(alice, WS, 'editor'));
    expect(calls.member).toBe(2);
    // The fresh row is cached in its turn.
    await request(() => access.requireRole(alice, WS, 'editor'));
    expect(calls.member).toBe(2);
  });

  it('recomputes a warmed scope after AclEventsService.changed, so a new grant lands on the next request', async () => {
    const { permissions, events, grants, calls } = harness();
    const first = await request(() => permissions.scopeFor(bob, WS));
    expect(first.denied).toEqual(new Set([HIDDEN_A]));
    expect(first.granted).toEqual(new Set([HIDDEN_B]));

    // The grant lands in PG; the cached scope still denies the page.
    grants.push({ workspaceId: WS, resourceType: 'document', resourceId: HIDDEN_A, subjectType: 'user', subjectId: BOB, level: 'view' });
    const stale = await request(() => permissions.scopeFor(bob, WS));
    expect(stale).toBe(first);
    expect(stale.denied).toEqual(new Set([HIDDEN_A]));

    await events.changed(WS);
    const fresh = await request(() => permissions.scopeFor(bob, WS));
    expect(fresh.denied).toEqual(new Set());
    expect(fresh.granted).toEqual(new Set([HIDDEN_A, HIDDEN_B]));
    expect(calls.grants).toBe(2);
  });

  it('permissions.changed drops that person only: another member still reads the cached row', async () => {
    const { access, events, state, calls } = harness();
    await request(() => access.requireRole(alice, WS, 'viewer'));
    await request(() => access.requireRole(bob, WS, 'viewer'));
    expect(calls.member).toBe(2);

    state.roles.set(`${WS}:${ALICE}`, 'editor');
    state.roles.set(`${WS}:${BOB}`, 'editor');
    events.permissionsChanged(WS, [ALICE]);

    await request(() => access.requireRole(alice, WS, 'editor'));
    expect(calls.member).toBe(3);
    // Bob's entry survived the frame, so his old role is what answers.
    await expect(request(() => access.requireRole(bob, WS, 'editor'))).rejects.toBeInstanceOf(ForbiddenException);
    expect(calls.member).toBe(3);
  });

  it('permissions.changed drops the entry before it defers the publish, so a throwing publisher cannot keep it', async () => {
    const { access, cache, state, calls } = harness();
    // A publisher that throws synchronously is the only way to observe the
    // order from outside: the drop must already have happened when the throw
    // reaches the caller.
    const throwing = new AclEventsService(
      {
        publish: () => {
          throw new Error('redis down');
        },
      } as never,
      {} as never,
      cache,
    );
    await request(() => access.requireRole(alice, WS, 'viewer'));
    expect(calls.member).toBe(1);
    state.roles.set(`${WS}:${ALICE}`, 'editor');
    expect(() => throwing.permissionsChanged(WS, [ALICE])).toThrow('redis down');
    await request(() => access.requireRole(alice, WS, 'editor'));
    expect(calls.member).toBe(2);
  });

  it('drops before publishing, so a publisher that fails still leaves the entry gone', async () => {
    const { access, cache, state, calls, prisma } = harness();
    const failing = new AclEventsService(
      {
        publish: async () => {
          throw new Error('redis down');
        },
      } as never,
      {} as never,
      cache,
    );
    await request(() => access.requireRole(alice, WS, 'viewer'));
    expect(calls.member).toBe(1);

    state.roles.set(`${WS}:${ALICE}`, 'editor');
    await expect(failing.changed(WS)).rejects.toThrow('redis down');

    // Proven through the next read's query count: a cache that still held the
    // old row would not reach `workspaceMember.findUnique` again.
    await request(() => access.requireRole(alice, WS, 'editor'));
    expect(prisma.workspaceMember.findUnique).toHaveBeenCalledTimes(2);
    expect(calls.member).toBe(2);
  });
});

describe('AccessCacheInvalidator', () => {
  /** An invalidator over a cache and a subject standing in for the shared bus. */
  function wired() {
    const cache = new AccessCacheService({ get: () => 5000 } as never);
    const bus = new Subject<KnowledgeEvent>();
    // The three policy caches (#1653) enter the graph here, so the invalidator
    // is constructible with nothing but their `invalidate` hooks. The policy
    // frames themselves are pinned in access-policy-events.spec.ts.
    const policyStub = () => ({ invalidate: vi.fn() }) as never;
    const invalidator = new AccessCacheInvalidator(
      { all: () => bus.asObservable() } as never,
      cache,
      policyStub(),
      policyStub(),
      policyStub(),
    );
    invalidator.onModuleInit();
    return { cache, bus, invalidator };
  }

  it('maps acl.changed to the workspace drop and permissions.changed to that person', async () => {
    const { cache, bus, invalidator } = wired();
    const aliceWS = memberCacheKey(WS, ALICE);
    const bobWS = memberCacheKey(WS, BOB);
    const aliceWS2 = memberCacheKey(WS2, ALICE);
    const warm = async () => {
      for (const [key, who] of [
        [aliceWS, owner(WS, ALICE)],
        [bobWS, owner(WS, BOB)],
        [aliceWS2, owner(WS2, ALICE)],
      ] as Array<[string, AccessCacheOwner]>)
        await cache.get(key, who, async () => 'warm');
    };

    await warm();
    bus.next({ type: 'acl.changed', workspaceId: WS, at: '' });
    expect(await reasks(cache, aliceWS, owner(WS, ALICE))).toBe(true);
    expect(await reasks(cache, bobWS, owner(WS, BOB))).toBe(true);
    expect(await reasks(cache, aliceWS2, owner(WS2, ALICE))).toBe(false);

    await warm();
    bus.next({
      type: 'permissions.changed',
      workspaceId: WS,
      userId: ALICE,
      at: '',
    });
    expect(await reasks(cache, aliceWS, owner(WS, ALICE))).toBe(true);
    expect(await reasks(cache, bobWS, owner(WS, BOB))).toBe(false);
    expect(await reasks(cache, aliceWS2, owner(WS2, ALICE))).toBe(false);

    // After destroy the subscription is gone: the same frame drops nothing.
    await warm();
    invalidator.onModuleDestroy();
    expect(() => bus.next({ type: 'acl.changed', workspaceId: WS, at: '' })).not.toThrow();
    expect(await reasks(cache, aliceWS, owner(WS, ALICE))).toBe(false);
  });

  it('never throws into the subscriber: an unknown, id-less or unreadable frame drops nothing', async () => {
    const { cache, bus, invalidator } = wired();
    const aliceWS = memberCacheKey(WS, ALICE);
    await cache.get(aliceWS, owner(WS, ALICE), async () => 'warm');
    // RxJS reports an observer's exception asynchronously, so `not.toThrow`
    // around `bus.next` would prove nothing; the guard lives in `apply`, and
    // that is what these call directly. `null` is a body a truncated JSON frame
    // leaves, and it must be swallowed by the same guard.
    const apply = (invalidator as unknown as { apply: (event: KnowledgeEvent | null) => void }).apply.bind(invalidator);
    const dropWorkspace = vi.spyOn(cache, 'dropWorkspace');
    const dropUsers = vi.spyOn(cache, 'dropUsers');
    expect(() => apply({ type: 'document.updated', workspaceId: WS, at: '' })).not.toThrow();
    expect(() => apply({ type: 'permissions.changed', workspaceId: WS, at: '' })).not.toThrow();
    expect(() => apply({ type: 'acl.changed', workspaceId: '', at: '' })).not.toThrow();
    expect(() => apply({ type: 'permissions.changed', at: '' } as unknown as KnowledgeEvent)).not.toThrow();
    expect(() => apply(null)).not.toThrow();
    // The id-presence checks are load-bearing: without them an id-less frame
    // would call a drop with '' and still look harmless on the fixture.
    expect(dropWorkspace).not.toHaveBeenCalled();
    expect(dropUsers).not.toHaveBeenCalled();

    // Through the subscription the same frames reach the same guard, and none
    // of them drops an entry.
    bus.next({ type: 'document.updated', workspaceId: WS, at: '' });
    bus.next({ type: 'permissions.changed', workspaceId: WS } as unknown as KnowledgeEvent);
    expect(await reasks(cache, aliceWS, owner(WS, ALICE))).toBe(false);
  });
});

describe('workspaceExists is never cached', () => {
  it('404s a tombstoned workspace on the very next call while the membership row stays cached', async () => {
    const { access, state, calls } = harness();
    await request(() => access.requireRole(alice, WS, 'viewer'));
    expect(calls).toMatchObject({ workspace: 1, member: 1 });

    state.deleted.add(WS);
    await expect(request(() => access.requireRole(alice, WS, 'viewer'))).rejects.toBeInstanceOf(NotFoundException);
    expect(calls).toMatchObject({ workspace: 2, member: 1 });

    state.deleted.delete(WS);
    await request(() => access.requireRole(alice, WS, 'viewer'));
    // The tombstone was read again; the membership row was not.
    expect(calls).toMatchObject({ workspace: 3, member: 1 });
  });
});

describe('scopeFor through the cache', () => {
  it('computes once per key identity: a read-only key and a write key of one person compute separately', async () => {
    const { permissions, calls } = harness();
    const readKey: Principal = {
      ...alice,
      mode: 'api-key',
      apiKey: { id: 'key-a', scope: 'read', workspaceId: null },
    };
    const writeKey: Principal = {
      ...alice,
      mode: 'api-key',
      apiKey: { id: 'key-b', scope: 'write', workspaceId: null },
    };

    const first = await permissions.scopeFor(alice, WS);
    const second = await permissions.scopeFor(alice, WS);
    expect(second).toBe(first);
    expect(calls).toMatchObject({
      member: 1,
      groups: 1,
      grants: 1,
      documents: 1,
      projects: 1,
    });
    // The fixture keeps Bob's grant, his group and a WS2 restricted node
    // beside Alice's: a predicate dropped in any of the five reads shows here.
    expect(first.groupIds).toEqual(new Set());
    expect(first.granted).toEqual(new Set([HIDDEN_A]));
    expect(first.denied).toEqual(new Set([HIDDEN_B]));

    const forBob = await permissions.scopeFor(bob, WS);
    expect(forBob.groupIds).toEqual(new Set([GROUP_WS]));
    expect(forBob.granted).toEqual(new Set([HIDDEN_B]));
    expect(forBob.denied).toEqual(new Set([HIDDEN_A]));

    // The same person in another workspace is another key, another group, grant
    // and set of denied nodes — and it leaves the first workspace's answer alone.
    const elsewhere = await permissions.scopeFor(alice, WS2);
    expect(elsewhere.groupIds).toEqual(new Set([GROUP_WS2]));
    expect(elsewhere.granted).toEqual(new Set([WS2_PAGE]));
    expect(elsewhere.denied).toEqual(new Set([PROJECT_B]));
    expect(await permissions.scopeFor(alice, WS)).toBe(first);

    const read = await permissions.scopeFor(readKey, WS);
    const write = await permissions.scopeFor(writeKey, WS);
    expect(read.readOnly).toBe(true);
    expect(write.readOnly).toBe(false);
    expect(read).not.toBe(write);
    // Five scope computations, but the membership row is shared by person and
    // workspace: the session, the read key and the write key all reuse Alice's.
    expect(calls.member).toBe(3);
    expect(calls.groups).toBe(5);
    // And each key's own answer is what a repeat read returns.
    expect(await permissions.scopeFor(readKey, WS)).toBe(read);
    expect(await permissions.scopeFor(writeKey, WS)).toBe(write);
    expect(calls.member).toBe(3);
    expect(calls.groups).toBe(5);
  });
});

describe('the entrypoints', () => {
  beforeAll(() => process.loadEnvFile(new URL('../../../.env.example', import.meta.url)));

  type Wrapper = { metatype?: unknown };
  type Container = {
    getModules(): Map<string, { providers: Map<unknown, Wrapper> }>;
  };

  /**
   * The invalidator rides `PermissionsCoreModule`, so every ACL-checking graph
   * gets it without a `*.main.ts` edit. `learner` is the documented exception:
   * its module loads no `PermissionsCoreModule` and no Redis, and it reads the
   * scope through the plain functions in `acl-read.ts` — asserting it here
   * would make the exemption a defect.
   */
  it.each([
    ['api', async () => (await import('../src/app.module.js')).AppModule],
    ['worker', async () => (await import('../src/worker.module.js')).WorkerModule],
    ['mcp', async () => (await import('../src/mcp/mcp.module.js')).McpModule],
    ['git', async () => (await import('../src/git/git.module.js')).GitModule],
  ])(
    'registers the invalidator and exactly one subscriber in the %s process',
    async (_name, root) => {
      const app = await NestFactory.createApplicationContext(await root(), {
        // The graph only. Instantiating would open a Redis subscriber, and the
        // stdio MCP entrypoint is designed to boot without Redis — the reason
        // `EventsSubscriber` no longer awaits its first subscribe. What this
        // pins is that the module wiring reaches every ACL-checking process.
        preview: true,
        logger: false,
        abortOnError: false,
      });
      try {
        let invalidators = 0;
        let subscribers = 0;
        for (const mod of (app as unknown as { container: Container }).container.getModules().values()) {
          for (const provider of mod.providers.values()) {
            if (provider.metatype === AccessCacheInvalidator) invalidators += 1;
            else if (provider.metatype === EventsSubscriber) subscribers += 1;
          }
        }
        // Counted, not a Set: two providers of the subscriber would collapse to
        // one member and pass, which is the duplicate connection this guards.
        expect(invalidators).toBe(1);
        expect(subscribers).toBe(1);
      } finally {
        await app.close();
      }
    },
    60_000,
  );
});
