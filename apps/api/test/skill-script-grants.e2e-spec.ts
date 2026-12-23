import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { AccessService } from '../src/auth/access.service.js';
import { AuditService } from '../src/auth/audit.service.js';
import { DEV_PRINCIPAL } from '../src/auth/principal.js';
import { TokenAuthService } from '../src/auth/token-auth.service.js';
import { PermissionService } from '../src/permissions/permission.service.js';
import { createPrismaService } from '../src/prisma/prisma.service.js';
import { SkillBuiltInCatalog } from '../src/skill-packages/skill-built-in-catalog.service.js';
import { SkillLibraryService } from '../src/skill-packages/skill-library.service.js';
import { SkillPackageResolver } from '../src/skill-packages/skill-package-resolver.service.js';
import { SkillPolicyService } from '../src/skill-packages/skill-policy.service.js';
import { runSkillPreflight, SKILL_PREFLIGHT_POLICY_VERSION as policyVersion } from '../src/skill-packages/skill-preflight.js';
import { planSkillReview } from '../src/skill-packages/skill-review.js';
import { SkillScriptService } from '../src/skill-packages/skill-script.service.js';
import { validateSkillTree } from '../src/skill-packages/skill-tree.js';
import { noAccessCache } from './access-cache-fakes.js';
import { noAuthPolicy } from './auth-policy-fakes.js';

// Dedicated PostgreSQL only. Byte reads and the operator ceiling are in-memory doubles.
const db = createPrismaService();
const workspaceId = randomUUID();
const userId = randomUUID();
const projectId = randomUUID();
const path = 'scripts/private.py';
const actor = { ...DEV_PRINCIPAL, mode: 'session', userId, isAdmin: false } as const;
const audience = { kind: 'private' } as const;
const taskRoles = ['documentation'];
const agentId = randomUUID();
const grantee = { kind: 'agent', agentId } as const;

afterEach(async () => {
  const where = { workspaceId };
  await db.skillScriptEntry.deleteMany({ where });
  await db.skillScriptPolicy.deleteMany({ where });
  await db.skillInstallation.deleteMany({ where });
  await db.auditLog.deleteMany({ where });
  await db.accessGrant.deleteMany({ where });
  await db.project.deleteMany({ where });
  await db.aiAgent.deleteMany({ where });
  await db.workspaceMember.deleteMany({ where });
  await db.user.deleteMany({ where: { id: userId } });
  await db.workspace.deleteMany({ where: { id: workspaceId } });
});
afterAll(() => db.$disconnect());

async function setup(kind: 'workspace' | 'project' | 'personal' = 'workspace') {
  await db.workspace.create({ data: { id: workspaceId, name: 'consent' } });
  await db.user.create({ data: { id: userId, displayName: 'Owner', email: userId + '@example.test' } });
  await db.workspaceMember.create({ data: { workspaceId, userId, role: kind === 'workspace' ? 'admin' : 'editor' } });
  await db.aiAgent.create({ data: { workspaceId, id: agentId, key: 'writer' } });
  if (kind === 'project') {
    await db.project.create({ data: { id: projectId, workspaceId, name: 'Restricted', restricted: true } });
    await db.accessGrant.create({ data: {
      workspaceId, resourceType: 'project', resourceId: projectId, subjectType: 'user', subjectId: userId, level: 'manage',
    } });
  }
  const target = kind === 'project' ? { kind, projectId } : { kind };
  const { id } = await db.skillInstallation.create({ data: {
    id: randomUUID(), workspaceId, targetKind: kind, name: 'consent', taskRoles,
    projectId: kind === 'project' ? projectId : null, ownerId: kind === 'personal' ? userId : null,
  } });
  const versions = new Map<string, Map<string, Buffer>>();
  async function stage(text: string) {
    const raw = new Map([['SKILL.md', Buffer.from(text)], [path, Buffer.from('print("sensitive content")')]]);
    const tree = validateSkillTree(Array.from(raw, ([path, bytes]) => ({ path, bytes })));
    if (!tree.ok) throw new Error(tree.reason);
    const { files: manifest, digest } = tree.manifest;
    const { id: versionId } = await db.skillPackageVersion.create({ data: {
      installationId: id, digest, manifest: JSON.parse(JSON.stringify(manifest)), provenance: {}, objectPointers: {},
    } });
    versions.set(versionId, raw);
    const preflight = await runSkillPreflight({ manifest, digest, readFile: file => raw.get(file)! });
    const { planned } = planSkillReview(manifest.map(file => raw.get(file.path)!));
    await db.skillReviewAttempt.create({ data: {
      versionId, digest, actorId: userId, policyVersion, status: 'passed', runCount: 1, dueAt: null,
      preflight: JSON.parse(JSON.stringify(preflight)), coverage: { complete: true, passiveImages: [], planned, reviewed: planned },
    } });
    return { versionId, digest };
  }
  const config = { get: (name: string) => name === 'SKILL_SCRIPTS_ENABLED' } as never;
  const tokens = new TokenAuthService(config, db, null as never, null as never);
  const access = new AccessService(db, noAuthPolicy, noAccessCache());
  const audit = new AuditService(db);
  const permissions = new PermissionService(db, access, audit, config, null as never, noAccessCache());
  const policy = new SkillPolicyService(db, permissions, access);
  const catalog = new SkillBuiltInCatalog(policy);
  const storage = { readFile: async (_id: string, version: string, file: string) => versions.get(version)!.get(file)! } as never;
  const resolver = new SkillPackageResolver(db, policy, permissions, tokens, catalog, storage);
  const library = new SkillLibraryService(db, policy, tokens, audit, storage, resolver, catalog, access);
  const scripts = new SkillScriptService(db, config, tokens, access, policy, resolver, catalog, storage, audit);
  const a = await stage('Private instructions A');
  const initial = await library.confirm(actor, id, {
    workspaceId, target, ...a, taskRoles, expectedActiveVersionId: null, expectedActivatedAt: null,
  });
  const pin = { workspaceId, projectId: target.projectId, path, activeVersionId: a.versionId, activeDigest: a.digest, activatedAt: initial.activatedAt };
  const request = { ...pin, grantee, audience };
  const admin = kind === 'workspace' ? actor : DEV_PRINCIPAL;
  const optIn = () => scripts.configure(admin, { workspaceId, enabled: true, expectedRevision: null });
  async function grant() {
    const policy = await optIn();
    const entry = await scripts.edit(actor, id, { ...pin, expectedRevision: policy.revision, enabled: true });
    return scripts.edit(actor, id, { ...request, expectedRevision: entry.revision, enabled: true });
  }
  return { scripts, library, id, pin, request, optIn, grant, audit, stage, a, target, resolver };
}

describe('durable skill script consent (#1928)', () => {
  it('applies the upgrade over an enabled installation with no implicit consent', async () => {
    const { id } = await setup();
    const migration = readFileSync(new URL('../prisma/migrations/20271223150000_skill_script_consent/migration.sql', import.meta.url), 'utf8');
    // Replay the committed SQL in a private namespace. Roll the entire schema back.
    const rollback = new Error('end upgrade probe');
    await expect(db.$transaction(async tx => {
      const schema = 'upgrade_' + id.replaceAll('-', '');
      await tx.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
      await tx.$executeRawUnsafe(`CREATE TABLE "${schema}".skill_installations AS TABLE skill_installations WITH NO DATA`);
      await tx.$executeRawUnsafe(`INSERT INTO "${schema}".skill_installations SELECT * FROM skill_installations WHERE id = $1::uuid`, id);
      await tx.$executeRawUnsafe(`SET LOCAL search_path = "${schema}"`);
      const before = await tx.$queryRaw`SELECT * FROM skill_installations`;
      expect(before).toMatchObject([{ enabled: true }]);
      for (const statement of migration.split(';')) if (statement.trim()) await tx.$executeRawUnsafe(statement);
      expect(await tx.$queryRaw`SELECT * FROM skill_installations`).toEqual(before);
      expect(await tx.$queryRaw`SELECT * FROM skill_script_policies`).toEqual([]);
      expect(await tx.$queryRaw`SELECT * FROM skill_script_entries`).toEqual([]);
      expect(await tx.$queryRaw`SELECT * FROM skill_script_grants`).toEqual([]);
      throw rollback;
    })).rejects.toBe(rollback);
  });

  it('starts with no consent, serializes competing edits and rolls back with the audit', async () => {
    const { scripts, id, pin, request, optIn, audit, resolver } = await setup();
    expect(await scripts.status(actor, id, request)).toMatchObject({ denial: 'workspace-disabled', revision: null });
    expect(await resolver.load({ principal: actor, workspaceId, audience }, id, { ...pin, taskRole: 'documentation' })).toMatchObject({ text: 'Private instructions A' });
    await expect(scripts.edit(actor, id, { ...pin, enabled: false, expectedRevision: null }))
      .rejects.toMatchObject({ status: 403, response: { reason: 'workspace-disabled' } });
    const state = await optIn();
    expect(await scripts.status(actor, id, request)).toMatchObject({ denial: 'entry-disabled' });
    const edit = { ...pin, expectedRevision: state.revision, enabled: true };
    const outcomes = await Promise.allSettled([scripts.edit(actor, id, edit), scripts.edit(actor, id, edit)]);
    expect(outcomes.filter(o => o.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.find(o => o.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
    const entry = await scripts.status(actor, id, request);
    expect(entry.denial).toBe('grant-required');
    const change = { ...request, expectedRevision: entry.revision, enabled: true };
    vi.spyOn(audit, 'recordRequired').mockRejectedValueOnce(new Error('audit unavailable'));
    await expect(scripts.edit(actor, id, change)).rejects.toThrow('audit unavailable');
    expect(await scripts.status(actor, id, request)).toEqual(entry);
    const granted = await scripts.edit(actor, id, change);
    expect((await scripts.consent(actor, id, request)).grant).toEqual({
      workspaceId, path, activeVersionId: pin.activeVersionId, activeDigest: pin.activeDigest, activatedAt: pin.activatedAt,
      grantee, audience, installationId: id, target: { kind: 'workspace', workspaceId },
    });
    expect((await scripts.consent(actor, id, { ...request, audience: { kind: 'workspace' } })).grant).toBeNull();
    await scripts.edit(actor, id, { ...request, enabled: false, expectedRevision: granted.revision });
    expect(await scripts.consent(actor, id, request)).toMatchObject({ enabledPaths: [path], grant: null });
    const events = await db.auditLog.findMany({ where: { workspaceId, action: { startsWith: 'ai.skill.script.' } } });
    expect(events).toHaveLength(4);
    expect(JSON.stringify(events)).not.toMatch(/private\.py|instructions|sensitive content|audit unavailable|argv|stdin|stdout|credentials/i);
  });

  it('clears grants on path and workspace disable, even after opt-in again', async () => {
    const { scripts, id, pin, request, grant } = await setup();
    const initial = await grant();
    const off = await scripts.edit(actor, id, { ...pin, enabled: false, expectedRevision: initial.revision });
    const on = await scripts.edit(actor, id, { ...pin, enabled: true, expectedRevision: off.revision });
    expect((await scripts.status(actor, id, request)).denial).toBe('grant-required');
    const second = await scripts.edit(actor, id, { ...request, enabled: true, expectedRevision: on.revision });
    const disabled = await scripts.configure(actor, { workspaceId, enabled: false, expectedRevision: second.revision });
    await scripts.configure(actor, { workspaceId, enabled: true, expectedRevision: disabled.revision });
    expect((await scripts.status(actor, id, request)).denial).toBe('entry-disabled');
    await expect(scripts.edit(actor, id, { ...pin, enabled: true, expectedRevision: second.revision })).rejects.toMatchObject({ status: 409 });
  });

  it('refuses read-only and capture keys, foreign agents, missing current review and lost membership', async () => {
    const { scripts, id, pin, request, grant } = await setup();
    const state = await grant();
    const key = await db.apiKey.create({ data: { userId, workspaceId, name: 'Narrow', prefix: 'test', keyHash: randomUUID() } });
    for (const scope of ['read', 'capture'] as const) {
      const caller = { ...actor, mode: 'api-key' as const, apiKey: { id: key.id, scope, workspaceId } };
      await expect(scripts.configure(caller, { workspaceId, enabled: false, expectedRevision: state.revision })).rejects.toMatchObject({ status: 403 });
      await expect(scripts.edit(caller, id, { ...pin, enabled: false, expectedRevision: state.revision })).rejects.toMatchObject({ status: 403 });
    }
    await expect(scripts.edit(actor, id, {
      ...request, grantee: { kind: 'agent', agentId: randomUUID() }, enabled: true, expectedRevision: state.revision,
    })).rejects.toMatchObject({ status: 403 });
    await db.skillReviewAttempt.updateMany({ where: { versionId: pin.activeVersionId }, data: { status: 'blocked' } });
    expect((await scripts.consent(actor, id, request)).grant).toBeNull();
    await expect(scripts.edit(actor, id, { ...request, enabled: true, expectedRevision: state.revision })).rejects.toMatchObject({ status: 404 });
    await db.workspaceMember.deleteMany({ where: { workspaceId } });
    await expect(scripts.capability(actor, workspaceId)).rejects.toMatchObject({ status: 403 });
  });

  it('requires current project management and refuses a pinned key for another project', async () => {
    const { scripts, id, request, grant } = await setup('project');
    await expect(scripts.configure(actor, { workspaceId, enabled: true, expectedRevision: null })).rejects.toMatchObject({ status: 403 });
    await grant();
    expect((await scripts.status(actor, id, request)).granted).toBe(true);
    const key = await db.apiKey.create({ data: { userId, workspaceId, name: 'MCP', prefix: 'test', keyHash: randomUUID() } });
    const limited = { ...actor, apiKey: { id: key.id, scope: 'write', workspaceId, projectIds: [randomUUID()] } } as const;
    expect((await scripts.status(limited, id, request)).granted).toBe(false);
    expect((await scripts.status(actor, id, { ...request, projectId: randomUUID() })).granted).toBe(false);
    await db.accessGrant.deleteMany({ where: { workspaceId } });
    expect(await scripts.consent(actor, id, request)).toMatchObject({ grant: null, enabledPaths: [] });
  });

  it('keeps personal MCP consent private and bound to its live owner and key', async () => {
    const { scripts, id, request, grant } = await setup('personal');
    const state = await grant();
    expect((await scripts.status(DEV_PRINCIPAL, id, request)).granted).toBe(false);
    expect((await scripts.status(actor, id, { ...request, audience: { kind: 'workspace' } })).granted).toBe(false);
    const key = await db.apiKey.create({ data: { userId, workspaceId, name: 'MCP', prefix: 'test', keyHash: randomUUID(), toolsets: ['agents'] } });
    const mcp = { ...request, grantee: { kind: 'mcp', connectionId: key.id } } as const;
    await scripts.edit(actor, id, { ...mcp, enabled: true, expectedRevision: state.revision });
    expect((await scripts.consent(actor, id, mcp)).grant?.grantee).toEqual({ ...mcp.grantee, userId });
    await db.apiKey.update({ where: { id: key.id }, data: { revokedAt: new Date() } });
    expect((await scripts.consent(actor, id, mcp)).grant).toBeNull();
  });

  it('does not revive consent on rollback to identical A or re-enable', async () => {
    const { scripts, library, id, pin, request, grant, stage, a, target } = await setup();
    const state = await grant();
    const b = await stage('Private instructions B');
    const replace = await library.confirm(actor, id, {
      workspaceId, target, ...b, taskRoles, expectedActivatedAt: request.activatedAt, expectedActiveVersionId: a.versionId,
    });
    const back = await library.activate(actor, id, {
      workspaceId, target, ...a, expectedActivatedAt: replace.activatedAt, expectedActiveVersionId: b.versionId,
    }, 'rollback');
    expect(back.activatedAt).not.toBe(request.activatedAt);
    expect((await scripts.status(actor, id, request)).denial).toBe('stale-selection');
    const current = { ...request, activatedAt: back.activatedAt };
    expect((await scripts.status(actor, id, current)).denial).toBe('entry-disabled');
    await expect(scripts.edit(actor, id, { ...request, expectedRevision: state.revision, enabled: true })).rejects.toMatchObject({ status: 409 });
    const entry = await scripts.edit(actor, id, { ...pin, activatedAt: back.activatedAt, expectedRevision: state.revision, enabled: true });
    await scripts.edit(actor, id, { ...current, expectedRevision: entry.revision, enabled: true });
    expect((await scripts.status(actor, id, current)).granted).toBe(true);
    const disabled = await library.disable(actor, id, {
      workspaceId, target, expectedActivatedAt: back.activatedAt, expectedActiveVersionId: a.versionId,
    });
    const restored = await library.activate(actor, id, {
      workspaceId, target, ...a, expectedActivatedAt: disabled.activatedAt, expectedActiveVersionId: a.versionId,
    }, 'enable');
    expect((await scripts.status(actor, id, { ...request, activatedAt: restored.activatedAt })).denial).toBe('entry-disabled');
  });
});
