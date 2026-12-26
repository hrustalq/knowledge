import { describe, expect, it, vi } from 'vitest';
import { Subject } from 'rxjs';
import { ACCESS_POLICY_CACHES, KNOWN_EVENT_TYPES, type KnowledgeEvent } from '@knowledge/contracts';
import { AclEventsService } from '../src/permissions/acl-events.service.js';
import { AccessCacheInvalidator } from '../src/permissions/access-cache-invalidator.js';
import { FeaturesService } from '../src/auth/features.service.js';
import { AuthPolicyService } from '../src/auth/auth-policy.service.js';
import { EditingPolicyService } from '../src/auth/editing-policy.service.js';
import { WorkspacesController } from '../src/workspaces/workspaces.controller.js';
import { AuthPolicyController } from '../src/auth/sso/enforcement.controller.js';
import type { Principal } from '../src/auth/principal.js';

/**
 * The policy caches' cross-process invalidation (#1653, docs/features/90
 * phase 3). What is pinned:
 *
 * 1. **The vocabulary** — `access.policy_changed` is a known event type, and
 *    `ACCESS_POLICY_CACHES` is exactly the three caches.
 * 2. **The frame** — `AclEventsService.policyChanged` publishes
 *    `{ type, workspaceId, policy }` and nothing else, for each of the three,
 *    and awaits the publisher.
 * 3. **Two processes, one database** — a write in A moves PG and drops A's own
 *    entry; B keeps answering its warm copy until the frame lands, then
 *    re-reads. Features, sign-in policy and editing policy alike. This is the
 *    acceptance case: delete the invalidator's branch and it goes red.
 * 4. **Only the named cache drops** — a frame retires one of the three.
 * 5. **The guard** — a frame with no workspace, an unknown policy or `null`
 *    is skipped, never thrown, and drops nothing; a repeated frame is
 *    harmless.
 * 6. **The 30 s TTL stays the backstop** — with no frame, B keeps the old
 *    answer until the clock passes it.
 * 7. **Every write site publishes** — the three workspace routes and the
 *    policy PUT, after the write and with the right cache name.
 * 8. **The writer's own read is fresh without a frame.**
 *
 * The fake Prisma honours `where` and `select`, and every read is counted per
 * service instance, so "did not re-read" is counted rather than assumed.
 */

const WS = '11111111-1111-4111-8111-111111111111';
const WS2 = '22222222-2222-4222-8222-222222222222';
const ACTOR = '33333333-3333-4333-8333-333333333333';

const admin = { userId: ACTOR, mode: 'session', isAdmin: true } as Principal;
const member = { userId: ACTOR, mode: 'session', isAdmin: false } as Principal;

type Row = Record<string, unknown>;

/** One PostgreSQL stand-in both processes read and write. */
function database(rows: Record<string, Row> = {}) {
  const table = new Map<string, Row>(Object.entries(rows).map(([id, row]) => [id, { ...row }]));
  return {
    row: (workspaceId: string): Row | null => table.get(workspaceId) ?? null,
    write(workspaceId: string, data: Row): void {
      table.set(workspaceId, { ...table.get(workspaceId), ...data });
    },
  };
}
type Db = ReturnType<typeof database>;

/**
 * A Prisma stand-in for one service in one process. `where` picks the row and
 * `select` projects it, so a row for another workspace cannot answer; `count`
 * is that service's own read counter.
 */
function prismaFor(db: Db, count: () => void) {
  return {
    withTransaction: (fn: () => Promise<unknown>) => fn(),
    $executeRaw: vi.fn(),
    user: { findMany: async () => [] },
    workspaceSettings: {
      findUnique: vi.fn(async ({ where, select }: { where: { workspaceId: string }; select?: Row }) => {
        count();
        const row = db.row(where.workspaceId);
        if (!row) return null;
        return select ? Object.fromEntries(Object.keys(select).map((column) => [column, row[column] ?? null])) : row;
      }),
      upsert: vi.fn(async ({ where, create, update }: { where: { workspaceId: string }; create: Row; update: Row }) => {
        // Prisma's own branch: `create` only when the row is absent, never on
        // top of an existing one — a create-only column must not reappear.
        db.write(where.workspaceId, db.row(where.workspaceId) ? update : create);
      }),
    },
    // No case seeds a provider: SSO is off on the instance, so `apply` clamps
    // `ssoEnforced` to false and `put`'s `view` asks for the list without
    // touching the cached policy. Deliberately outside `count` — that counter
    // measures the one read the policy cache memoises.
    identityProvider: { findMany: vi.fn(async () => []) },
  };
}

const audit = { record: vi.fn(async () => undefined) };
const allOn = { get: () => true } as never;
const ssoOff = { get: (key: string) => ({ AUTH_SSO_ENABLED: false, AUTH_MODE: 'api-key', AUTH_SESSION_TTL_HOURS: 720 })[key] } as never;
const oneApproval = { get: () => 1 } as never;

/** One process: its own three services, each with its own cache and read counter. */
function processAt(db: Db) {
  const reads = { features: 0, auth: 0, editing: 0 };
  return {
    reads,
    features: new FeaturesService(prismaFor(db, () => (reads.features += 1)) as never, allOn, audit as never),
    authPolicy: new AuthPolicyService(prismaFor(db, () => (reads.auth += 1)) as never, ssoOff, audit as never),
    editing: new EditingPolicyService(prismaFor(db, () => (reads.editing += 1)) as never, oneApproval, audit as never),
  };
}
type Process = ReturnType<typeof processAt>;

/** A second process hearing the shared bus, with its own invalidator. */
function subscriber(process: Process, bus: Subject<KnowledgeEvent>) {
  const invalidator = new AccessCacheInvalidator(
    { all: () => bus.asObservable() } as never,
    {} as never,
    process.features,
    process.authPolicy,
    process.editing,
  );
  invalidator.onModuleInit();
  return invalidator;
}

/** The writing process's publisher: the frame goes onto the same bus. */
function publisher(bus: Subject<KnowledgeEvent>) {
  return new AclEventsService(
    {
      publish: async (event: Omit<KnowledgeEvent, 'at'>) => {
        bus.next({ ...event, at: '' });
      },
    } as never,
    {} as never,
    {} as never,
  );
}

describe('the policy-cache vocabulary (#1653)', () => {
  it('names the event type and exactly the three caches', () => {
    expect(KNOWN_EVENT_TYPES).toContain('access.policy_changed');
    expect(ACCESS_POLICY_CACHES).toEqual(['features', 'auth', 'editing']);
  });
});

describe('AclEventsService.policyChanged', () => {
  it('publishes exactly the workspace and the cache name, for each of the three, and awaits the publisher', async () => {
    for (const policy of ACCESS_POLICY_CACHES) {
      const publish = vi.fn(async (_event: Omit<KnowledgeEvent, 'at'>) => undefined);
      const events = new AclEventsService({ publish } as never, {} as never, {} as never);
      await events.policyChanged(WS, policy);
      expect(publish).toHaveBeenCalledTimes(1);
      // No title, no page, no userId: the publisher adds `at`, nothing else.
      expect(publish.mock.calls[0]![0]).toEqual({ type: 'access.policy_changed', workspaceId: WS, policy });
    }

    // Awaiting is load-bearing: a publisher that has not settled holds the call.
    let release!: () => void;
    const held = new AclEventsService(
      { publish: () => new Promise<void>((resolve) => (release = resolve)) } as never,
      {} as never,
      {} as never,
    );
    let settled = false;
    const call = held.policyChanged(WS, 'features').then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    release();
    await call;
    expect(settled).toBe(true);
  });
});

describe('a policy write reaches every process (#1653)', () => {
  /** Two processes over one database, B subscribed, A publishing. */
  function twoProcesses(seed: Record<string, Row> = { [WS]: {} }) {
    const db = database(seed);
    const a = processAt(db);
    const b = processAt(db);
    const bus = new Subject<KnowledgeEvent>();
    const invalidator = subscriber(b, bus);
    return { db, a, b, bus, invalidator, events: publisher(bus) };
  }

  it('features: B answers the old list until the frame, then the new one', async () => {
    const { a, b, events } = twoProcesses();

    expect((await b.features.state(WS)).disabled).toEqual([]);
    const warm = b.reads.features;

    // A writes: PG moves and A's own entry drops, but B has heard nothing.
    await a.features.set(WS, ['memos'], ACTOR);
    expect((await b.features.state(WS)).disabled).toEqual([]);
    expect(b.reads.features).toBe(warm);

    await events.policyChanged(WS, 'features');

    expect((await b.features.state(WS)).disabled).toEqual(['memos']);
    expect(b.reads.features).toBe(warm + 1);
  });

  it('sign-in policy: B enforces the old policy until the frame, then the new one', async () => {
    const { a, b, events } = twoProcesses();

    expect((await b.authPolicy.effective(WS)).allowApiKeys).toBe(true);
    const warm = b.reads.auth;

    await a.authPolicy.put(WS, { ssoEnforced: null, allowApiKeys: false, allowPasswordForAdmins: null, sessionMaxAgeHours: null }, admin);
    expect((await b.authPolicy.effective(WS)).allowApiKeys).toBe(true);
    expect(b.reads.auth).toBe(warm);

    await events.policyChanged(WS, 'auth');

    expect((await b.authPolicy.effective(WS)).allowApiKeys).toBe(false);
    expect(b.reads.auth).toBe(warm + 1);
  });

  it('editing policy: B merges by the old mode until the frame, then the new one', async () => {
    const { a, b, events } = twoProcesses();

    expect((await b.editing.policy(WS)).publishMode.effective).toBe('review');
    const warm = b.reads.editing;

    await a.editing.set(WS, { publishMode: 'direct' }, ACTOR);
    expect((await b.editing.policy(WS)).publishMode.effective).toBe('review');
    expect(b.reads.editing).toBe(warm);

    await events.policyChanged(WS, 'editing');

    expect((await b.editing.policy(WS)).publishMode.effective).toBe('direct');
    expect(b.reads.editing).toBe(warm + 1);
  });

  it.each([
    ['features', async (a: Process) => void (await a.features.set(WS, ['memos'], ACTOR))],
    [
      'auth',
      async (a: Process) =>
        void (await a.authPolicy.put(WS, { ssoEnforced: null, allowApiKeys: false, allowPasswordForAdmins: null, sessionMaxAgeHours: null }, admin)),
    ],
    ['editing', async (a: Process) => void (await a.editing.set(WS, { publishMode: 'direct' }, ACTOR))],
  ] as Array<[string, (a: Process) => Promise<void>]>)('a %s frame drops only that cache', async (policy, write) => {
    const { a, b, events } = twoProcesses();

    // All three warm in B, so a drop of the wrong cache is visible.
    await b.features.state(WS);
    await b.authPolicy.effective(WS);
    await b.editing.policy(WS);
    const warm = { ...b.reads };

    await write(a);
    const dropFeatures = vi.spyOn(b.features, 'invalidate');
    const dropAuth = vi.spyOn(b.authPolicy, 'invalidate');
    const dropEditing = vi.spyOn(b.editing, 'invalidate');

    await events.policyChanged(WS, policy as (typeof ACCESS_POLICY_CACHES)[number]);

    // The one named cache is dropped, by workspace id, and only that one.
    expect(dropFeatures).toHaveBeenCalledTimes(policy === 'features' ? 1 : 0);
    expect(dropAuth).toHaveBeenCalledTimes(policy === 'auth' ? 1 : 0);
    expect(dropEditing).toHaveBeenCalledTimes(policy === 'editing' ? 1 : 0);
    if (policy === 'features') expect(dropFeatures).toHaveBeenCalledWith(WS);
    // The auth branch passes the id: the no-arg form clears every workspace.
    if (policy === 'auth') expect(dropAuth).toHaveBeenCalledWith(WS);
    if (policy === 'editing') expect(dropEditing).toHaveBeenCalledWith(WS);

    await b.features.state(WS);
    await b.authPolicy.effective(WS);
    await b.editing.policy(WS);
    expect(b.reads).toEqual({
      features: warm.features + (policy === 'features' ? 1 : 0),
      auth: warm.auth + (policy === 'auth' ? 1 : 0),
      editing: warm.editing + (policy === 'editing' ? 1 : 0),
    });
  });

  it('keeps the old answer until the 30 s TTL passes when no frame arrives', async () => {
    const { a, b } = twoProcesses();
    const clock = vi.spyOn(Date, 'now');
    const start = 1_000_000;
    clock.mockReturnValue(start);

    expect((await b.features.state(WS)).disabled).toEqual([]);
    await a.features.set(WS, ['memos'], ACTOR);
    const warm = b.reads.features;

    // Inside the window the entry is still trusted, even though PG moved.
    clock.mockReturnValue(start + 29_999);
    expect((await b.features.state(WS)).disabled).toEqual([]);
    expect(b.reads.features).toBe(warm);

    // Past it — 30 000 ms is already a miss, since the hit test is `<` — B re-reads.
    clock.mockReturnValue(start + 30_001);
    expect((await b.features.state(WS)).disabled).toEqual(['memos']);
    expect(b.reads.features).toBe(warm + 1);
    clock.mockRestore();
  });
});

describe('the invalidator guard (#1653)', () => {
  it('skips an unreadable policy frame without throwing, drops nothing, and repeats harmlessly', () => {
    const db = database({ [WS]: {} });
    const b = processAt(db);
    const invalidator = subscriber(b, new Subject<KnowledgeEvent>());
    const dropFeatures = vi.spyOn(b.features, 'invalidate');
    const dropAuth = vi.spyOn(b.authPolicy, 'invalidate');
    const dropEditing = vi.spyOn(b.editing, 'invalidate');
    // RxJS reports an observer's exception asynchronously, so `not.toThrow`
    // around `bus.next` would prove nothing: the guard lives in `apply`, and
    // that is what this calls. `null` is what a truncated JSON frame leaves.
    const apply = (invalidator as unknown as { apply: (event: KnowledgeEvent | null) => void }).apply.bind(invalidator);

    expect(() => apply({ type: 'access.policy_changed', policy: 'features', at: '' } as unknown as KnowledgeEvent)).not.toThrow();
    expect(() => apply({ type: 'access.policy_changed', workspaceId: '', policy: 'features', at: '' } as unknown as KnowledgeEvent)).not.toThrow();
    expect(() => apply({ type: 'access.policy_changed', workspaceId: WS, policy: 'nope', at: '' } as unknown as KnowledgeEvent)).not.toThrow();
    expect(() => apply({ type: 'access.policy_changed', workspaceId: WS, at: '' } as unknown as KnowledgeEvent)).not.toThrow();
    expect(() => apply(null)).not.toThrow();
    expect(dropFeatures).not.toHaveBeenCalled();
    expect(dropAuth).not.toHaveBeenCalled();
    expect(dropEditing).not.toHaveBeenCalled();

    // A repeated frame is harmless: it drops again, and an absent key is a no-op.
    const frame = { type: 'access.policy_changed', workspaceId: WS, policy: 'features', at: '' } as KnowledgeEvent;
    expect(() => apply(frame)).not.toThrow();
    expect(() => apply(frame)).not.toThrow();
    expect(dropFeatures).toHaveBeenCalledTimes(2);
    expect(dropFeatures).toHaveBeenCalledWith(WS);
  });

  it('still applies the access cache rules after the policy branch was added', () => {
    const db = database({ [WS]: {} });
    const b = processAt(db);
    const dropWorkspace = vi.fn();
    const invalidator = new AccessCacheInvalidator(
      { all: () => new Subject<KnowledgeEvent>().asObservable() } as never,
      { dropWorkspace } as never,
      b.features,
      b.authPolicy,
      b.editing,
    );
    const apply = (invalidator as unknown as { apply: (event: KnowledgeEvent | null) => void }).apply.bind(invalidator);
    apply({ type: 'acl.changed', workspaceId: WS, at: '' });
    expect(dropWorkspace).toHaveBeenCalledWith(WS);
  });
});

describe('the writer keeps its own read fresh (#1653)', () => {
  it('a FeaturesService write drops its own entry with no frame', async () => {
    const db = database({ [WS]: {} });
    const a = processAt(db);

    expect((await a.features.state(WS)).disabled).toEqual([]);
    await a.features.set(WS, ['memos'], ACTOR);
    const afterWrite = a.reads.features;

    expect((await a.features.state(WS)).disabled).toEqual(['memos']);
    expect(a.reads.features).toBe(afterWrite + 1);
  });

  it('a setPurpose write drops it too, and only for that workspace', async () => {
    const db = database({ [WS]: {}, [WS2]: {} });
    const a = processAt(db);

    await a.features.state(WS);
    await a.features.state(WS2);

    await a.features.setPurpose(WS, { uses: [], disabled: ['memos'] }, ACTOR);
    const afterWrite = a.reads.features;

    // WS was dropped by the write, so the next read loads it again…
    await a.features.state(WS);
    expect(a.reads.features).toBe(afterWrite + 1);
    // …and WS2's entry was never touched, so its read costs nothing.
    await a.features.state(WS2);
    expect(a.reads.features).toBe(afterWrite + 1);
  });
});

describe('the write sites publish (#1653)', () => {
  /** A stub with a call log, so write → publish → return is one recorded order. */
  function log() {
    const calls: string[] = [];
    return {
      calls,
      events: {
        policyChanged: vi.fn(async (_workspaceId: string, policy: string) => {
          calls.push(`publish:${policy}`);
        }),
      },
    };
  }

  const featureState = { disabled: [], uses: [], purposeAsked: false };
  const purposeView = { workspaceId: WS, uses: [], description: null, askedAt: null, suggestedDisabled: [], disabled: [] };
  const editingView = { workspaceId: WS };
  const policyView = { workspaceId: WS };

  it('setFeatures writes, publishes features, then re-reads', async () => {
    const { calls, events } = log();
    const features = {
      set: vi.fn(async () => {
        calls.push('write');
        return [];
      }),
      state: vi.fn(async () => {
        calls.push('read');
        return featureState;
      }),
      unavailable: () => [],
    };
    const controller = new WorkspacesController({} as never, features as never, {} as never, events as never);

    const view = await controller.setFeatures(member, WS, { disabled: ['memos'] } as never);

    expect(calls).toEqual(['write', 'publish:features', 'read']);
    expect(view).toEqual({ workspaceId: WS, ...featureState, unavailable: [] });
    expect(events.policyChanged).toHaveBeenCalledWith(WS, 'features');
  });

  it('setPurpose writes, publishes features, then answers', async () => {
    const { calls, events } = log();
    const features = {
      setPurpose: vi.fn(async () => {
        calls.push('write');
        return purposeView;
      }),
    };
    const controller = new WorkspacesController({} as never, features as never, {} as never, events as never);

    const view = await controller.setPurpose(member, WS, { uses: [], disabled: [] } as never);

    expect(calls).toEqual(['write', 'publish:features']);
    expect(view).toBe(purposeView);
    expect(events.policyChanged).toHaveBeenCalledWith(WS, 'features');
  });

  it('setEditingPolicy writes, publishes editing, then answers', async () => {
    const { calls, events } = log();
    const editing = {
      set: vi.fn(async () => {
        calls.push('write');
        return editingView;
      }),
    };
    const controller = new WorkspacesController({} as never, {} as never, editing as never, events as never);

    const view = await controller.setEditingPolicy(member, WS, { publishMode: 'direct' } as never);

    expect(calls).toEqual(['write', 'publish:editing']);
    expect(view).toBe(editingView);
    expect(events.policyChanged).toHaveBeenCalledWith(WS, 'editing');
  });

  it('the policy PUT writes, publishes auth, then answers', async () => {
    const { calls, events } = log();
    const policy = {
      put: vi.fn(async () => {
        calls.push('write');
        return policyView;
      }),
    };
    const controller = new AuthPolicyController(policy as never, events as never);

    const view = await controller.put(member, WS, { allowApiKeys: false } as never);

    expect(calls).toEqual(['write', 'publish:auth']);
    expect(view).toBe(policyView);
    expect(events.policyChanged).toHaveBeenCalledWith(WS, 'auth');
    // The dto's absent fields reach the service as nulls, as before.
    expect(policy.put).toHaveBeenCalledWith(
      WS,
      { ssoEnforced: null, allowApiKeys: false, allowPasswordForAdmins: null, sessionMaxAgeHours: null },
      member,
    );
  });
});
