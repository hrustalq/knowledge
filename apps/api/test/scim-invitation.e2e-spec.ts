import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { afterAll, expect, it, vi } from 'vitest';
import type { AuditService } from '../src/auth/audit.service.js';
import { AuthPolicyService } from '../src/auth/auth-policy.service.js';
import { hashToken } from '../src/auth/auth-tokens.js';
import { DEV_PRINCIPAL } from '../src/auth/principal.js';
import { SessionsService } from '../src/auth/sessions.service.js';
import { GroupMappingsService } from '../src/auth/sso/group-mappings.service.js';
import { RoleSyncService } from '../src/auth/sso/role-sync.service.js';
import type { Env } from '../src/config/env.js';
import type { AclEventsService } from '../src/permissions/acl-events.service.js';
import { createPrismaService } from '../src/prisma/prisma.service.js';
import { ScimService } from '../src/scim/scim.service.js';
import { InvitationsService } from '../src/workspaces/invitations.service.js';
import { lockMembership } from '../src/workspaces/membership-guards.js';
import { platformPolicy } from './auth-policy-fakes.js';

const db = createPrismaService();
const config = new ConfigService<Env, true>({
  API_PUBLIC_URL: 'https://example.test', AUTH_MODE: 'api-key', AUTH_SCIM_ENABLED: true,
  AUTH_PASSWORD_LOGIN_ENABLED: true, AUTH_SESSION_TTL_HOURS: 1,
});
const audit = { record: vi.fn() } as unknown as AuditService;
const events = { permissionsChanged: vi.fn() } as unknown as AclEventsService;
const sessions = new SessionsService(db, config);
const scim = new ScimService(db, new RoleSyncService(db, audit, events), sessions, audit, config);
const invitations = new InvitationsService(
  db, config, {} as never, platformPolicy(), new AuthPolicyService(db, config, audit),
  {} as never, {} as never, events, audit,
);
afterAll(() => db.$disconnect());

async function waitForContendingWriter() {
  await vi.waitFor(async () => {
    const blocked = await db.$queryRaw<{ pid: number }[]>`
      SELECT DISTINCT pid FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
    `;
    expect(blocked).not.toHaveLength(0);
  }, { timeout: 3000, interval: 10 });
}

it.each(['PATCH', 'DELETE'])('SCIM %s and invitation acceptance serialize before taking account locks', async method => {
  const workspaceId = randomUUID();
  const userId = randomUUID();
  const inviterId = randomUUID();
  const domain = workspaceId + '.test';
  const email = 'recipient@' + domain;
  const token = randomUUID();
  const caller = { workspaceId, tokenId: randomUUID() };
  try {
    await db.workspace.create({ data: { id: workspaceId, name: workspaceId } });
    await db.user.createMany({ data: [userId, inviterId].map(id => ({
      id, email: id === userId ? email : 'admin@' + domain, displayName: id, emailVerifiedAt: new Date(),
    })) });
    await db.workspaceMember.create({ data: { userId: inviterId, workspaceId, role: 'admin' } });
    await db.ssoDomain.create({ data: { workspaceId, domain, verifiedAt: new Date(), verificationToken: randomUUID() } });
    await db.scimUser.create({ data: { userId, workspaceId, userName: email, raw: { userName: email, active: true } } });
    await db.workspaceInvitation.create({ data: {
      workspaceId, inviterId, email, recipientId: userId, tokenHash: hashToken(token), role: 'viewer',
      expiresAt: new Date(Date.now() + 60_000),
    } });
    const { session } = await sessions.create(userId);
    const ready = Promise.withResolvers<void>();
    // Start outside the acceptance transaction so each side owns its connection.
    const offboard = ready.promise.then(async () => {
      if (method === 'DELETE') return scim.deleteUser(caller, userId);
      await scim.patchUser(caller, userId, { Operations: [{ op: 'replace', path: 'active', value: false }] });
    });
    const accept = db.withTransaction(async () => {
      await lockMembership(db, workspaceId);
      ready.resolve();
      // The directory must be waiting for this lock, without already
      // owning the recipient row that acceptance now needs.
      await waitForContendingWriter();
      return invitations.resolve({
        ...DEV_PRINCIPAL, mode: 'session', isAdmin: false, userId, email, emailVerified: true,
        sessionId: session.id, authMethod: 'password',
      }, token, true);
    }, { timeout: 8000 });
    const results = await Promise.allSettled([accept, offboard]);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    expect(await accept).toMatchObject({ accepted: true });
    expect((await db.user.findUniqueOrThrow({ where: { id: userId } })).disabledAt).toBeInstanceOf(Date);
    expect((await db.session.findUniqueOrThrow({ where: { id: session.id } })).revokedAt).toBeInstanceOf(Date);
  } finally {
    await db.workspaceInvitation.deleteMany({ where: { workspaceId } });
    await db.ssoDomain.deleteMany({ where: { workspaceId } });
    await db.workspaceMember.deleteMany({ where: { workspaceId } });
    await db.session.deleteMany({ where: { userId } });
    await db.user.deleteMany({ where: { id: { in: [userId, inviterId] } } });
    await db.workspace.deleteMany({ where: { id: workspaceId } });
  }
}, 12_000);

it('serializes removal of a SCIM group and its mapping before touching either row', async () => {
  const workspaceId = randomUUID();
  const userId = randomUUID();
  const groupId = randomUUID();
  const mappings = new GroupMappingsService(db, audit, new RoleSyncService(db, audit, events), config);
  try {
    await db.workspace.create({ data: { id: workspaceId, name: workspaceId } });
    await db.user.create({ data: { id: userId, email: userId + '@example.test', displayName: userId } });
    await db.scimGroup.create({ data: { workspaceId, id: groupId, displayName: groupId, members: { create: { userId } } } });
    const mapping = await db.idpGroupMapping.create({ data: { workspaceId, externalGroup: groupId, role: 'editor' } });
    const ready = Promise.withResolvers<void>();
    const removeMapping = ready.promise.then(() => mappings.remove(workspaceId, mapping.id, DEV_PRINCIPAL));
    const deleteGroup = db.withTransaction(async () => {
      await lockMembership(db, workspaceId);
      ready.resolve();
      await waitForContendingWriter();
      await scim.deleteGroup({ workspaceId, tokenId: randomUUID() }, groupId);
    }, { timeout: 8000 });
    const [group, removal] = await Promise.allSettled([deleteGroup, removeMapping]);
    expect(group.status).toBe('fulfilled');
    expect(removal).toMatchObject({ status: 'rejected', reason: { status: 404 } });
    expect(await db.idpGroupMapping.count({ where: { workspaceId } })).toBe(0);
    expect(await db.scimGroup.count({ where: { workspaceId } })).toBe(0);
  } finally {
    await db.idpGroupMapping.deleteMany({ where: { workspaceId } });
    await db.scimGroup.deleteMany({ where: { workspaceId } });
    await db.user.deleteMany({ where: { id: userId } });
    await db.workspace.deleteMany({ where: { id: workspaceId } });
  }
}, 12_000);

it.each(['user', 'group'])('reads the current SCIM %s after acquiring the workspace lock', async kind => {
  const workspaceId = randomUUID();
  const userId = randomUUID();
  const email = userId + '@example.test';
  const groupId = randomUUID();
  const caller = { workspaceId, tokenId: randomUUID() };
  const patch = (path: string, value: unknown) => ({ Operations: [{ op: 'replace', path, value }] });
  try {
    await db.workspace.create({ data: { id: workspaceId, name: workspaceId } });
    await db.user.create({ data: { id: userId, email, displayName: userId } });
    await db.scimUser.create({ data: { workspaceId, userId, userName: email, raw: { userName: email, active: true } } });
    if (kind === 'group') {
      await db.workspaceSettings.create({ data: { workspaceId, scimDefaultRole: 'none' } });
      await db.scimGroup.create({ data: { workspaceId, id: groupId, displayName: groupId } });
      await db.idpGroupMapping.create({ data: { workspaceId, externalGroup: groupId, role: 'editor' } });
    }
    const ready = Promise.withResolvers<void>();
    const second = ready.promise.then(async () => {
      if (kind === 'user') await scim.patchUser(caller, userId, patch('displayName', 'Renamed'));
      else await scim.deleteGroup(caller, groupId);
    });
    const first = db.withTransaction(async () => {
      if (kind === 'user') await scim.patchUser(caller, userId, patch('active', false));
      else {
        await scim.patchGroup(caller, groupId, patch('members', [{ value: userId }]));
        expect(await db.workspaceMember.count({ where: { workspaceId, userId, role: 'editor' } })).toBe(1);
      }
      // Hold the first commit until the second writer is queued behind it.
      ready.resolve();
      await waitForContendingWriter();
    }, { timeout: 8000 });
    await Promise.all([first, second]);
    if (kind === 'user') expect((await db.scimUser.findFirstOrThrow({ where: { workspaceId, userId } })).active).toBe(false);
    else expect(await db.workspaceMember.count({ where: { workspaceId, userId } })).toBe(0);
  } finally {
    await db.workspaceMember.deleteMany({ where: { workspaceId } });
    await db.idpGroupMapping.deleteMany({ where: { workspaceId } });
    await db.scimGroup.deleteMany({ where: { workspaceId } });
    await db.user.deleteMany({ where: { id: userId } });
    await db.workspace.deleteMany({ where: { id: workspaceId } });
  }
}, 12_000);
