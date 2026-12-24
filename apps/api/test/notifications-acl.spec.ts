import { describe, expect, it, vi } from 'vitest';
import type { AgentRun } from '@prisma/client';
import type { Principal } from '../src/auth/principal.js';
import { EventsPublisher } from '../src/events/events.publisher.js';
import { ACCESS_META } from '../src/auth/access.decorator.js';
import { NotificationsController } from '../src/notifications/notifications.controller.js';
import { NotificationsService } from '../src/notifications/notifications.service.js';
import { AccessPolicyRegistry } from '../src/permissions/access-policy.js';
import { AccessPoliciesService } from '../src/permissions/access-policies.service.js';

/**
 * Notifications follow page visibility (issue #76, phase 5).
 *
 * What is pinned:
 * 1. **A row reaches only people who can open its page**, however they came to
 *    watch it. A guest with a grant is told; a guest or member the chain keeps
 *    out is not.
 * 2. **A mention of someone who cannot open the page notifies nobody** and names
 *    them in `mentionedWithoutAccess`, so the author can grant or ask.
 * 3. **`requireAccess: false`** — the answer to someone's own access request —
 *    reaches them even though they cannot open the page.
 * 4. **An event about no page** still reaches members, not guests.
 */

const WS = '11111111-1111-4111-8111-111111111111';
const PROJECT = '22222222-2222-4222-8222-222222222222';
const PAGE = '33333333-3333-4333-8333-333333333333';
const ALICE = '44444444-4444-4444-8444-444444444444'; // member, granted
const BOB = '55555555-5555-4555-8555-555555555555'; // guest, not granted
const CAROL = '66666666-6666-4666-8666-666666666666'; // guest, granted
const DAN = '77777777-7777-4777-8777-777777777777'; // member, not granted
const ACTOR = '88888888-8888-4888-8888-888888888888';

const ROLES: Record<string, string> = { [ALICE]: 'viewer', [BOB]: 'guest', [CAROL]: 'guest', [DAN]: 'editor' };

/** PAGE is restricted to ALICE and CAROL; the project is open. */
function fakePrisma() {
  return {
    project: { findUnique: vi.fn(async () => ({ workspaceId: WS, name: 'Ops', restricted: false })) },
    document: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        where.id === PAGE ? { workspaceId: WS, projectId: PROJECT, path: `/${PAGE}/` } : null,
      ),
      findMany: vi.fn(async () => [{ id: PAGE, title: 'Incident review', restricted: true }]),
    },
    accessGrant: {
      findMany: vi.fn(async () => [
        { resourceId: PAGE, subjectType: 'user', subjectId: ALICE, level: 'view' },
        { resourceId: PAGE, subjectType: 'user', subjectId: CAROL, level: 'view' },
      ]),
    },
    workspaceMember: {
      findMany: vi.fn(async ({ where }: { where: { userId: { in: string[] }; role?: unknown } }) =>
        where.userId.in
          .filter((id) => ROLES[id] && (where.role === undefined || ROLES[id] === where.role))
          .map((userId) => ({ userId, role: ROLES[userId], user: { isAdmin: false } })),
      ),
    },
    userGroupMember: { findMany: vi.fn(async () => []) },
    notificationPreference: { findMany: vi.fn(async () => []) },
    notificationSubscription: { findUnique: vi.fn(async () => ({ id: 'sub' })), create: vi.fn() },
  };
}

function serviceOver(prisma: ReturnType<typeof fakePrisma>) {
  const service = new NotificationsService(prisma as never);
  vi.spyOn(service as unknown as { write: (i: { userId: string }) => Promise<unknown> }, 'write').mockImplementation(
    async (input) => ({ id: input.userId }),
  );
  return service;
}

function deliverOf(service: NotificationsService) {
  return (service as unknown as { deliver: (...a: unknown[]) => Promise<{ userId: string }[]> }).deliver.bind(service);
}

const everyone = () =>
  new Map([
    [ALICE, 'watching'],
    [BOB, 'watching'],
    [CAROL, 'watching'],
    [DAN, 'watching'],
  ]);

describe('notification delivery under page restrictions', () => {
  it('delivers a reply once even before subscription and checks the requester still has access', async () => {
    const prisma = fakePrisma();
    const subscriptions = [{ userId: ALICE, subjectType: 'document', muted: false, reason: 'watching' }];
    Object.assign(prisma.notificationSubscription, { findMany: async () => subscriptions });
    const service = serviceOver(prisma);
    const event = { type: 'document.comment.updated', workspaceId: WS, documentId: PAGE, actor: 'researcher', at: new Date().toISOString() };
    const recipients = async (userId: string) =>
      (await service.fanOut(event, { userId, threadId: 'thread' })).map(d => d.userId);
    expect(await recipients(ALICE)).toEqual([ALICE]);
    expect(await recipients(CAROL)).toEqual([ALICE, CAROL]);
    expect(await recipients(DAN)).toEqual([ALICE]);
    subscriptions.push({ userId: CAROL, subjectType: 'project', muted: true, reason: 'manual' });
    expect(await recipients(CAROL)).toEqual([ALICE]);
    subscriptions.push({ userId: ALICE, subjectType: 'document', muted: true, reason: 'manual' });
    expect(await recipients(ALICE)).toEqual([]);
  });

  it('reaches only those who can open the page — a granted guest included', async () => {
    const deliveries = await deliverOf(serviceOver(fakePrisma()))(
      { type: 'revision.finalized', workspaceId: WS, documentId: PAGE, title: 'Incident review', actor: ACTOR },
      'document',
      everyone(),
      { workspaceId: WS, subjectType: 'document', subjectId: PAGE },
    );
    expect(deliveries.map((d) => d.userId).sort()).toEqual([ALICE, CAROL].sort());
  });

  it('tells nobody about a page that no longer exists', async () => {
    const deliveries = await deliverOf(serviceOver(fakePrisma()))(
      { type: 'document.updated', workspaceId: WS, documentId: '99999999-9999-4999-8999-999999999999', actor: ACTOR },
      'document',
      everyone(),
      { workspaceId: WS, subjectType: 'document', subjectId: '99999999-9999-4999-8999-999999999999' },
    );
    expect(deliveries).toEqual([]);
  });

  it('delivers an answer to someone’s own request although they cannot open the page', async () => {
    const deliveries = await deliverOf(serviceOver(fakePrisma()))(
      { type: 'access.denied', workspaceId: WS, documentId: PAGE, actor: ACTOR },
      'access',
      new Map([[DAN, 'participant']]),
      { workspaceId: WS, subjectType: null, subjectId: null },
      undefined,
      false,
    );
    expect(deliveries.map((d) => d.userId)).toEqual([DAN]);
  });

  it('still keeps guests out of an event about no page', async () => {
    const deliveries = await deliverOf(serviceOver(fakePrisma()))(
      { type: 'export.completed', workspaceId: WS, actor: ACTOR },
      'job',
      everyone(),
      { workspaceId: WS, subjectType: null, subjectId: null },
    );
    expect(deliveries.map((d) => d.userId).sort()).toEqual([ALICE, DAN].sort());
  });
});

describe('mentions under page restrictions', () => {
  it('notifies the readers and names the members who cannot open the page', async () => {
    const result = await serviceOver(fakePrisma()).notifyMentions({
      workspaceId: WS,
      body: 'see this',
      userIds: [ALICE, BOB, DAN, ACTOR],
      type: 'document.comment.created',
      actor: ACTOR,
      documentId: PAGE,
      subjectType: 'document',
      subjectId: PAGE,
      title: 'Incident review',
    });
    expect(result.deliveries.map((d) => d.userId)).toEqual([ALICE]);
    // ACTOR is no member of the workspace: a stranger's id earns no answer.
    expect(result.mentionedWithoutAccess.sort()).toEqual([BOB, DAN].sort());
  });
});

describe('subscriptions under page restrictions (#773)', () => {
  const scope = (denied: string[]) =>
    ({ workspaceId: WS, userId: DAN, role: 'editor', bypass: false, guest: false, readOnly: false, groupIds: new Set(), denied: new Set(denied), granted: new Set() }) as never;
  const row = (subjectType: string, subjectId: string) => ({ id: subjectId, subjectType, subjectId, muted: false, reason: 'manual', createdAt: new Date(0) });
  const MR = '99999999-9999-4999-8999-999999999999';
  const OTHER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  function service() {
    const restricted = { projectId: PROJECT, path: `/${PAGE}/`, restrictedBy: [PAGE] };
    const prisma = {
      notificationSubscription: {
        findMany: vi.fn(async () => [row('document', PAGE), row('merge-request', MR), row('project', OTHER)]),
        upsert: vi.fn(async () => ({})),
      },
      document: { findUnique: vi.fn(async () => ({ workspaceId: WS })), findMany: vi.fn(async () => [{ id: PAGE, title: 'Secret page', ...restricted }]) },
      mergeRequest: {
        findMany: vi.fn(async () => [{ id: MR, title: 'Secret change', document: restricted }]),
        findUnique: vi.fn(async () => ({ document: { workspaceId: WS } })),
        findUniqueOrThrow: vi.fn(async () => ({ documentId: PAGE })),
      },
      project: { findMany: vi.fn(async () => [{ id: OTHER, name: 'Secret project', restricted: true }]) },
    };
    return { prisma, svc: new NotificationsService(prisma as never) };
  }

  it('names a subject only while the caller can open it', async () => {
    const { svc } = service();
    const hidden = await svc.listSubscriptions(scope([PAGE, OTHER]));
    expect(hidden.subscriptions.map((s) => s.title)).toEqual([null, null, null]);
    expect(hidden.subscriptions.map((s) => s.subjectId)).toEqual([PAGE, MR, OTHER]);
    const open = await svc.listSubscriptions(scope([]));
    expect(open.subscriptions.map((s) => s.title)).toEqual(['Secret page', 'Secret change', 'Secret project']);
  });

  it('still mutes a hidden subject, answering with no title', async () => {
    const { svc, prisma } = service();
    const out = await svc.setSubscription(scope([PAGE, OTHER]), 'document', PAGE, 'muted');
    expect(prisma.notificationSubscription.upsert).toHaveBeenCalled();
    expect(JSON.stringify(out)).not.toMatch(/Secret/);
  });

  it('resolves a merge request to its page, the node the refusal is decided on', async () => {
    const { svc } = service();
    expect(await svc.subjectResource(WS, 'merge-request', MR)).toEqual({ type: 'document', id: PAGE });
    expect(await svc.subjectResource(WS, 'document', PAGE)).toEqual({ type: 'document', id: PAGE });
  });

  it('refuses to start watching what the caller cannot open, and lets them mute it', async () => {
    const refusal = new Error('refused');
    const permissions = { scopeFor: vi.fn(async () => scope([PAGE])), requireLevel: vi.fn(async () => { throw refusal; }) };
    const notifications = { subjectResource: vi.fn(async () => ({ type: 'document', id: PAGE })) };
    // The rule runs on the route now (#1651): `notification-subject-view`, only for `watching`.
    const registry = new AccessPolicyRegistry();
    new AccessPoliciesService(registry, {} as never, {} as never, permissions as never, notifications as never).onModuleInit();
    const run = (state: 'watching' | 'muted') =>
      registry.run('notification-subject-view', {
        principal: {} as never,
        req: {},
        workspaceId: WS,
        params: {},
        body: { workspaceId: WS, subjectType: 'document', subjectId: PAGE, state },
        query: {},
        access: {} as never,
        permissions: permissions as never,
      });
    await expect(run('watching')).rejects.toBe(refusal);
    await expect(run('muted')).resolves.toBeUndefined();
    expect(notifications.subjectResource).toHaveBeenCalledTimes(1);
  });
});

describe('the inbox routes (#777)', () => {
  const spec = (name: keyof NotificationsController) =>
    Reflect.getMetadata(ACCESS_META, NotificationsController.prototype[name]) as { guests?: true };

  it('admit a guest, who is written notifications; subscriptions and preferences do not', () => {
    for (const route of ['list', 'unreadCount', 'markRead'] as const) expect(spec(route).guests).toBe(true);
    for (const route of ['listSubscriptions', 'setSubscription', 'preferences', 'updatePreferences'] as const) {
      expect(spec(route).guests).toBeUndefined();
    }
  });
});

describe('agent run inbox (#1864)', () => {
  const createdAt = new Date('2026-01-15T10:00:00Z');
  const startedAt = new Date('2026-01-15T10:03:00Z');
  const principal = { userId: ALICE, mode: 'session', isAdmin: false } as Principal;
  const scope = {
    workspaceId: WS, userId: ALICE, role: 'viewer', bypass: false, guest: false, readOnly: false,
    groupIds: new Set<string>(), denied: new Set<string>(), granted: new Set<string>(),
  } as const;
  const run = {
    agentKey: 'custom', createdBy: ALICE, status: 'succeeded', subjectKey: 'doc:' + PAGE,
    createdAt, startedAt, input: { note: 'SECRET prompt' }, findings: [{ title: 'SECRET' }, { detail: 'SECRET' }],
    warnings: ['SECRET warning'], summary: 'SECRET summary', error: 'SECRET error',
  };
  function inbox(runs: (Partial<AgentRun> & { id: string })[], ids: (string | null)[] = runs.map(r => r.id)) {
    const rows = ids.map((subjectId, i) => ({
      id: 'notice-' + i, subjectId, workspaceId: WS, type: 'agent.run.succeeded', reason: 'participant',
      actor: 'SECRET', documentId: PAGE, title: 'SECRET old title', metadata: { count: 3, error: 'SECRET' }, createdAt, readAt: null,
    }));
    const db = {
      notification: {
        findMany: vi.fn(async () => rows),
        groupBy: vi.fn(async () => [{ type: 'agent.run.succeeded', reason: 'participant', _count: { _all: rows.length } }]),
      },
      agentRun: { findMany: vi.fn(async () => runs.map(r => ({ ...run, ...r }))) },
      aiAgent: { findMany: vi.fn(async () => [{ key: 'custom', name: 'Arbiter' }]) },
      document: { findMany: vi.fn(async () => [{ id: PAGE, title: 'Billing guide' }, { id: PROJECT, title: 'Returns policy' }]) },
      note: { findMany: vi.fn(async () => [{ id: PAGE, title: 'Personal note' }]) },
      memo: { findMany: vi.fn(async () => []) },
      project: { findMany: vi.fn(async () => [{ id: PROJECT, restricted: true, name: 'SECRET project' }]) },
    };
    return { db, svc: new NotificationsService(db as never) };
  }

  it('batches current titles, keeps ids distinct and exposes only the allowed outcome fields', async () => {
    const { svc, db } = inbox([
      { id: 'a' }, { id: 'b', subjectKey: 'doc:' + PROJECT, findings: [], warnings: [] },
      { id: 'c', status: 'failed' }, { id: 'd', status: 'cancelled', agentKey: 'removed', subjectKey: null, startedAt: null },
    ]);
    const result = await svc.list(scope, principal);
    expect(db.agentRun.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { workspaceId: WS, id: { in: ['a', 'b', 'c', 'd'] } } }));
    expect(db.document.findMany).toHaveBeenCalledTimes(1);
    expect(db.aiAgent.findMany).toHaveBeenCalledTimes(1);
    expect(result.entries.map(e => e.subjectId)).toEqual(['a', 'b', 'c', 'd']);
    expect(result.entries[0]).toMatchObject({ metadata: { count: 3 }, agentRun: {
      agentName: 'Arbiter', subjectTitle: 'Billing guide', status: 'succeeded', findingCount: 2,
      hasWarnings: true, startedAt: startedAt.toISOString(),
    } });
    expect(result.entries[1].agentRun).toMatchObject({ subjectTitle: 'Returns policy', findingCount: 0, hasWarnings: false });
    expect(result.entries[2].agentRun).toMatchObject({ status: 'failed', findingCount: 0 });
    expect(result.entries[3].agentRun).toMatchObject({ status: 'cancelled', agentName: null, subjectTitle: null, startedAt: createdAt.toISOString() });
    expect(JSON.stringify(result)).not.toContain('SECRET');
  });

  it('rechecks page visibility on every read, including deleted, private, missing and id-less rows', async () => {
    const { svc, db } = inbox([
      { id: 'current' }, { id: 'private', subjectKey: 'memo:' + PAGE, createdBy: BOB },
      { id: 'restricted', subjectKey: 'restricted:' + PROJECT }, { id: 'bad', subjectKey: 'doc:invalid' },
    ], ['current', 'private', 'restricted', 'bad', 'deleted', null]);
    expect((await svc.list(scope, principal)).entries[0].agentRun?.subjectTitle).toBe('Billing guide');
    db.document.findMany.mockResolvedValue([]);
    const denied = new Set([PAGE, PROJECT]);
    const result = await svc.list({ ...scope, denied }, principal);
    expect(db.document.findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { workspaceId: WS, id: { in: [PAGE] }, AND: [{ NOT: { restrictedBy: { hasSome: [...denied] } } }] },
    }));
    expect(db.memo.findMany).not.toHaveBeenCalled();
    expect(result).toMatchObject({ unreadCount: 6, counts: { job: 6 } });
    for (const entry of result.entries) {
      expect(entry).toMatchObject({ subjectId: null, documentId: null, title: null, actor: null, metadata: {} });
      expect(entry.agentRun).toBeUndefined();
    }
    expect(JSON.stringify(result)).not.toMatch(/SECRET|Arbiter|Billing guide|findingCount/);
  });

  it('checks every input page even when the multi-page run has no lock key', async () => {
    const { svc, db } = inbox([{ id: 'multi', subjectKey: null, input: { documentIds: [PAGE, PROJECT] } }]);
    expect((await svc.list(scope, principal)).entries[0].agentRun?.subjectTitle).toBeNull();
    db.document.findMany.mockResolvedValue([{ id: PAGE, title: 'Billing guide' }]);
    expect((await svc.list(scope, principal)).entries[0].subjectId).toBeNull();
  });

  it('keeps note audits owner-only even for an admin, and hides all runs from guests', async () => {
    const { svc, db } = inbox([{ id: 'mine', subjectKey: 'note:' + PAGE }, { id: 'other', subjectKey: 'note:' + DAN, createdBy: DAN }]);
    const result = await svc.list(scope, { ...principal, isAdmin: true });
    expect(result.entries[0].agentRun?.subjectTitle).toBe('Personal note');
    expect(result.entries[1].subjectId).toBeNull();
    expect(db.note.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { ownerId: ALICE, id: { in: [PAGE] } } }));
    const guest = await svc.list({ ...scope, guest: true }, principal);
    expect(guest.entries.every(e => !e.subjectId && !e.agentRun)).toBe(true);
    expect(db.agentRun.findMany).toHaveBeenCalledTimes(1);
  });

  it('keeps deliveries id-only, coalesces duplicates, respects muted jobs and never delivers cancellation', async () => {
    const db = {
      ...fakePrisma(),
      agentRun: { findUnique: vi.fn(async () => ({ ...run, createdBy: ALICE })) },
      notification: {
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn(async ({ data }) => ({ ...data, id: 'notice', createdAt })),
        update: vi.fn(async ({ data }) => ({ ...data, type: 'agent.run.succeeded', id: 'notice', reason: 'participant', workspaceId: WS })),
      },
    };
    const service = new NotificationsService(db as never);
    const publish = vi.fn();
    const events = new EventsPublisher({ client: { publish } } as never, service, {} as never);
    const event = { type: 'agent.run.succeeded', workspaceId: WS, subjectId: PAGE };
    await events.publish(event);
    expect(db.notification.create).toHaveBeenCalledWith({ data: expect.objectContaining({ userId: ALICE, subjectId: PAGE, metadata: {}, title: null }) });
    db.notification.findFirst.mockResolvedValue({ id: 'notice', metadata: { error: 'SECRET' }, title: 'SECRET', reason: 'participant' });
    await events.publish(event);
    expect(db.notification.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ metadata: { count: 2 }, title: null }) }));
    expect(JSON.stringify(publish.mock.calls)).not.toMatch(/SECRET|Arbiter|findingCount|warnings/);
    expect(JSON.parse(publish.mock.calls[1][1])).toMatchObject({ type: 'notification.created', userId: ALICE, subjectId: 'notice' });
    db.notificationPreference.findMany.mockResolvedValue([{ userId: ALICE, mutedCategories: ['job'] }]);
    await events.publish({ ...event, type: 'agent.run.failed' });
    await events.publish({ ...event, type: 'agent.run.cancelled' });
    expect(db.agentRun.findUnique).toHaveBeenCalledTimes(3);
    expect(db.notification.findFirst).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledTimes(6);
  });
});
