import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createPrismaService } from '../src/prisma/prisma.service.js';

/**
 * PostgreSQL acceptance spec for #1904 (portable Agent Skills persistence).
 *
 * Runs against a disposable migrated database via an inline `DATABASE_URL`
 * (never the shared stack): no Nest app, no Redis, no MinIO. Only the rows this
 * spec creates are touched; deleting the installations cascades versions,
 * review attempts and activation events and unlinks import jobs.
 *
 * The fresh-migration and existing-row survival evidence is a scripted
 * verification outside this spec: `prisma migrate reset --force --skip-seed`
 * applied all migrations from zero, `prisma migrate deploy` then reported "No
 * pending migrations to apply", and a second database migrated through
 * 20271220130000 kept its ai_skills (manual/repo/generated, skill/styleguide),
 * personal_skills and skill_proposals rows unchanged after
 * 20271220140000_skill_packages/migration.sql ran — the file carries no
 * INSERT/UPDATE/DELETE against any existing table.
 */

const db = createPrismaService();
const HEX = '0123456789abcdef'.repeat(4);

const installationIds: string[] = [];
const importJobIds: string[] = [];

interface InstallationFixture {
  targetKind: string;
  workspaceId?: string | null;
  projectId?: string | null;
  ownerId?: string | null;
  name?: string;
  enabled?: boolean;
  taskRoles?: string[];
}

async function install(fixture: InstallationFixture) {
  const id = randomUUID();
  const row = await db.skillInstallation.create({
    data: {
      id,
      targetKind: fixture.targetKind,
      workspaceId: fixture.workspaceId ?? null,
      projectId: fixture.projectId ?? null,
      ownerId: fixture.ownerId ?? null,
      name: fixture.name ?? `skill-${randomUUID()}`,
      enabled: fixture.enabled ?? false,
      taskRoles: fixture.taskRoles ?? ['documentation'],
    },
  });
  installationIds.push(id);
  return row;
}

async function version(installationId: string, digest = HEX, manifest: unknown = []) {
  return db.skillPackageVersion.create({
    data: {
      id: randomUUID(),
      installationId,
      digest,
      manifest: manifest as never,
      provenance: { source: 'manual', locator: null, revision: null, root: null, fetchedAt: null },
      objectPointers: { 'SKILL.md': { key: `skills/${randomUUID()}/SKILL.md`, versionId: randomUUID() } },
    },
  });
}

async function job(fixture: {
  targetKind: string;
  workspaceId?: string | null;
  projectId?: string | null;
  ownerId?: string | null;
  installationId?: string | null;
  stagedVersionId?: string | null;
  sourceKind?: string;
  status?: string;
}) {
  const id = randomUUID();
  const row = await db.skillImportJob.create({
    data: {
      id,
      targetKind: fixture.targetKind,
      workspaceId: fixture.workspaceId ?? null,
      projectId: fixture.projectId ?? null,
      ownerId: fixture.ownerId ?? null,
      installationId: fixture.installationId ?? null,
      stagedVersionId: fixture.stagedVersionId ?? null,
      sourceKind: fixture.sourceKind ?? 'manual',
      status: fixture.status ?? 'pending-upload',
    },
  });
  importJobIds.push(id);
  return row;
}

type DbError = Error & { code?: string };

/** Runs `run` and asserts it rejects; `code` (Prisma) and message pattern stay attributable. */
async function rejection(
  run: () => Promise<unknown>,
  expected: { code?: string; text: RegExp },
): Promise<void> {
  let caught: unknown;
  let failed = false;
  try {
    await run();
  } catch (error) {
    caught = error;
    failed = true;
  }
  if (!failed) throw new Error(`expected rejection matching ${expected.text} but the write succeeded`);
  const error = caught as DbError;
  if (expected.code !== undefined) expect(error.code, error.message).toBe(expected.code);
  expect(error.message).toMatch(expected.text);
}

afterEach(async () => {
  await db.skillImportJob.deleteMany({ where: { id: { in: importJobIds } } });
  await db.skillInstallation.deleteMany({ where: { id: { in: installationIds } } });
  importJobIds.length = 0;
  installationIds.length = 0;
});

afterAll(async () => {
  await db.$disconnect();
});

describe('skill package persistence', () => {
  it('enforces per-target uniqueness including the null cases', async () => {
    const builtInName = `built-${randomUUID()}`;
    await install({ targetKind: 'built-in', name: builtInName });
    await rejection(() => install({ targetKind: 'built-in', name: builtInName }), {
      code: 'P2002',
      text: /\(`name`\)/,
    });

    const workspaceA = randomUUID();
    const workspaceB = randomUUID();
    const workspaceName = `ws-${randomUUID()}`;
    await install({ targetKind: 'workspace', workspaceId: workspaceA, name: workspaceName });
    await rejection(() => install({ targetKind: 'workspace', workspaceId: workspaceA, name: workspaceName }), {
      code: 'P2002',
      text: /\(`workspace_id`,`name`\)/,
    });
    await install({ targetKind: 'workspace', workspaceId: workspaceB, name: workspaceName });

    const projectA = randomUUID();
    const projectB = randomUUID();
    const projectName = `prj-${randomUUID()}`;
    const projectInstall = await install({
      targetKind: 'project',
      workspaceId: workspaceA,
      projectId: projectA,
      name: projectName,
    });
    await install({
      targetKind: 'project',
      workspaceId: workspaceA,
      projectId: projectB,
      name: projectName,
    });
    await rejection(
      () =>
        install({
          targetKind: 'project',
          workspaceId: workspaceA,
          projectId: projectA,
          name: projectName,
        }),
      { code: 'P2002', text: /\(`workspace_id`,`project_id`,`name`\)/ },
    );
    expect(projectInstall.projectId).toBe(projectA);

    const ownerA = randomUUID();
    const ownerB = randomUUID();
    const personalName = `pers-${randomUUID()}`;
    await install({ targetKind: 'personal', workspaceId: workspaceA, ownerId: ownerA, name: personalName });
    await install({ targetKind: 'personal', workspaceId: workspaceA, ownerId: ownerB, name: personalName });
    await rejection(
      () =>
        install({
          targetKind: 'personal',
          workspaceId: workspaceA,
          ownerId: ownerA,
          name: personalName,
        }),
      { code: 'P2002', text: /\(`workspace_id`,`owner_id`,`name`\)/ },
    );
  });

  it('rejects every invalid scope combination and canonical-name shape', async () => {
    const workspaceId = randomUUID();
    const projectId = randomUUID();
    const ownerId = randomUUID();
    const scope = /skill_installations_scope_check/;

    await rejection(() => install({ targetKind: 'built-in', workspaceId }), { text: scope });
    await rejection(() => install({ targetKind: 'workspace' }), { text: scope });
    await rejection(() => install({ targetKind: 'workspace', workspaceId, projectId }), { text: scope });
    await rejection(() => install({ targetKind: 'project', workspaceId }), { text: scope });
    await rejection(() => install({ targetKind: 'personal', workspaceId }), { text: scope });
    await rejection(() => install({ targetKind: 'project', workspaceId, projectId, ownerId }), { text: scope });
    await rejection(() => install({ targetKind: 'workspace', workspaceId, ownerId }), { text: scope });

    const name = /skill_installations_name_check/;
    await rejection(() => install({ targetKind: 'workspace', workspaceId, name: 'Release Notes' }), { text: name });
    await rejection(() => install({ targetKind: 'workspace', workspaceId, name: '-leading' }), { text: name });
    await rejection(() => install({ targetKind: 'workspace', workspaceId, name: 'a'.repeat(65) }), { text: name });

    await rejection(
      () => job({ targetKind: 'built-in', workspaceId, sourceKind: 'manual', status: 'pending-upload' }),
      { text: /skill_import_jobs_scope_check/ },
    );
  });

  it('lets exactly one concurrent create of the same target and name win', async () => {
    const workspaceId = randomUUID();
    const name = `race-${randomUUID()}`;
    const make = () =>
      db.skillInstallation.create({
        data: { id: randomUUID(), targetKind: 'workspace', workspaceId, name, taskRoles: ['documentation'] },
      });
    const results = await Promise.allSettled([make(), make()]);
    for (const result of results) {
      if (result.status === 'fulfilled') installationIds.push(result.value.id);
    }
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const error = (rejected[0] as PromiseRejectedResult).reason as DbError;
    expect(error.code).toBe('P2002');
    expect(error.message).toMatch(/\(`workspace_id`,`name`\)/);
  });

  it('requires explicit non-empty task roles and records role changes with actor and time', async () => {
    const workspaceId = randomUUID();
    const rolesCheck = /skill_installations_task_roles_check/;

    await rejection(
      () => install({ targetKind: 'workspace', workspaceId, taskRoles: [] }),
      { text: rolesCheck },
    );
    await rejection(
      () => install({ targetKind: 'workspace', workspaceId, taskRoles: ['unknown'] }),
      { text: rolesCheck },
    );
    const single = await install({ targetKind: 'workspace', workspaceId, taskRoles: ['documentation'] });
    expect(single.enabled).toBe(false);
    expect(single.taskRoles).toEqual(['documentation']);
    const multi = await install({
      targetKind: 'workspace',
      workspaceId,
      taskRoles: ['handoff-frontend', 'handoff-ui'],
    });
    expect(multi.taskRoles).toEqual(['handoff-frontend', 'handoff-ui']);

    const row = await version(single.id);
    await rejection(
      () =>
        db.skillInstallation.update({
          where: { id: single.id },
          data: { activeVersionId: row.id, activatedAt: null },
        }),
      { text: /skill_installations_active_version_check/ },
    );

    const actorId = randomUUID();
    await db.skillInstallation.update({
      where: { id: single.id },
      data: { taskRoles: ['handoff-backend'] },
    });
    const event = await db.skillActivationEvent.create({
      data: {
        id: randomUUID(),
        installationId: single.id,
        versionId: null,
        action: 'roles-changed',
        actorId,
        taskRoles: ['handoff-backend'],
      },
    });
    expect(event.actorId).toBe(actorId);
    expect(event.createdAt).toBeInstanceOf(Date);
    expect(event.taskRoles).toEqual(['handoff-backend']);

    await rejection(
      () =>
        db.skillActivationEvent.create({
          data: {
            id: randomUUID(),
            installationId: single.id,
            action: 'roles-changed',
            actorId,
            taskRoles: [],
          },
        }),
      { text: /skill_activation_events_task_roles_check/ },
    );
    await rejection(
      () =>
        db.skillActivationEvent.create({
          data: {
            id: randomUUID(),
            installationId: single.id,
            action: 'roles-changed',
            actorId,
            taskRoles: ['unknown'],
          },
        }),
      { text: /skill_activation_events_task_roles_check/ },
    );
  });

  it('refuses cross-install version pointers and accepts a version of the owning installation', async () => {
    const workspaceId = randomUUID();
    const owner = await install({ targetKind: 'workspace', workspaceId, name: `owner-${randomUUID()}` });
    const other = await install({ targetKind: 'workspace', workspaceId, name: `other-${randomUUID()}` });
    const ownerVersion = await version(owner.id);
    const otherVersion = await version(other.id, 'f'.repeat(64));

    await rejection(
      () =>
        db.skillInstallation.update({
          where: { id: owner.id },
          data: { activeVersionId: otherVersion.id, activatedAt: new Date() },
        }),
      { text: /skill_installations_active_version_fk/ },
    );
    await rejection(
      () =>
        db.skillActivationEvent.create({
          data: {
            id: randomUUID(),
            installationId: owner.id,
            versionId: otherVersion.id,
            action: 'activated',
            taskRoles: ['documentation'],
          },
        }),
      { text: /skill_activation_events_version_fkey/ },
    );
    await rejection(
      () =>
        job({
          targetKind: 'workspace',
          workspaceId,
          installationId: owner.id,
          stagedVersionId: otherVersion.id,
          sourceKind: 'manual',
          status: 'staged',
        }),
      { text: /skill_import_jobs_staged_version_fkey/ },
    );

    const activated = await db.skillInstallation.update({
      where: { id: owner.id },
      data: { activeVersionId: ownerVersion.id, activatedAt: new Date() },
    });
    expect(activated.activeVersionId).toBe(ownerVersion.id);
    const event = await db.skillActivationEvent.create({
      data: {
        id: randomUUID(),
        installationId: owner.id,
        versionId: ownerVersion.id,
        action: 'activated',
        taskRoles: ['documentation'],
      },
    });
    expect(event.versionId).toBe(ownerVersion.id);
    const stagedJob = await job({
      targetKind: 'workspace',
      workspaceId,
      installationId: owner.id,
      stagedVersionId: ownerVersion.id,
      sourceKind: 'manual',
      status: 'staged',
    });
    expect(stagedJob.stagedVersionId).toBe(ownerVersion.id);
  });

  it('binds an import job target to its installation target across ids and changes', async () => {
    const workspaceA = randomUUID();
    const workspaceB = randomUUID();
    const installA = await install({ targetKind: 'workspace', workspaceId: workspaceA });
    const installB = await install({ targetKind: 'workspace', workspaceId: workspaceB });
    const versionB = await version(installB.id, 'e'.repeat(64));
    const targetMessage = /skill_import_jobs target must match its installation/;

    await rejection(
      () =>
        job({
          targetKind: 'workspace',
          workspaceId: workspaceA,
          installationId: installB.id,
          stagedVersionId: versionB.id,
          sourceKind: 'manual',
          status: 'staged',
        }),
      { text: targetMessage },
    );

    const projectA = randomUUID();
    const projectB = randomUUID();
    const projectInstallB = await install({
      targetKind: 'project',
      workspaceId: workspaceA,
      projectId: projectB,
    });
    const projectVersionB = await version(projectInstallB.id, 'd'.repeat(64));
    await rejection(
      () =>
        job({
          targetKind: 'project',
          workspaceId: workspaceA,
          projectId: projectA,
          installationId: projectInstallB.id,
          stagedVersionId: projectVersionB.id,
          sourceKind: 'manual',
          status: 'staged',
        }),
      { text: targetMessage },
    );

    const ownerA = randomUUID();
    const ownerB = randomUUID();
    const personalB = await install({ targetKind: 'personal', workspaceId: workspaceA, ownerId: ownerB });
    await rejection(
      () =>
        job({
          targetKind: 'personal',
          workspaceId: workspaceA,
          ownerId: ownerA,
          installationId: personalB.id,
          sourceKind: 'manual',
          status: 'pending-upload',
        }),
      { text: targetMessage },
    );
    await rejection(
      () =>
        job({
          targetKind: 'workspace',
          workspaceId: workspaceA,
          installationId: personalB.id,
          sourceKind: 'manual',
          status: 'pending-upload',
        }),
      { text: targetMessage },
    );

    const linked = await job({
      targetKind: 'workspace',
      workspaceId: workspaceA,
      installationId: installA.id,
      sourceKind: 'manual',
      status: 'pending-upload',
    });
    expect(linked.installationId).toBe(installA.id);

    await rejection(
      () => db.skillImportJob.update({ where: { id: linked.id }, data: { workspaceId: workspaceB } }),
      { text: targetMessage },
    );
    await rejection(
      () =>
        db.skillImportJob.update({
          where: { id: linked.id },
          data: { targetKind: 'project', projectId: projectA },
        }),
      { text: targetMessage },
    );
    await rejection(
      () => db.skillInstallation.update({ where: { id: installA.id }, data: { workspaceId: workspaceB } }),
      { text: /installation target is immutable/ },
    );

    await db.skillImportJob.delete({ where: { id: linked.id } });
    await rejection(
      () => db.skillInstallation.update({ where: { id: installA.id }, data: { workspaceId: workspaceB } }),
      { text: /installation target is immutable/ },
    );
  });

  it('keeps versions immutable, validates their metadata, and cascades on installation delete', async () => {
    const workspaceId = randomUUID();
    const owner = await install({ targetKind: 'workspace', workspaceId });
    const versionId = randomUUID();
    const base = {
      id: versionId,
      installationId: owner.id,
      digest: HEX,
      manifest: [],
      provenance: { source: 'manual', locator: null, revision: null, root: null, fetchedAt: null },
      objectPointers: {},
    };
    await rejection(
      () => db.skillPackageVersion.create({ data: { ...base, id: randomUUID(), digest: 'not-a-digest' } }),
      { text: /skill_package_versions_digest_check/ },
    );
    await rejection(
      () => db.skillPackageVersion.create({ data: { ...base, id: randomUUID(), manifest: {} as never } }),
      { text: /skill_package_versions_manifest_check/ },
    );
    await rejection(
      () => db.skillPackageVersion.create({ data: { ...base, id: randomUUID(), provenance: [] as never } }),
      { text: /skill_package_versions_provenance_check/ },
    );
    await rejection(
      () => db.skillPackageVersion.create({ data: { ...base, id: randomUUID(), objectPointers: [] as never } }),
      { text: /skill_package_versions_object_pointers_check/ },
    );
    await db.skillPackageVersion.create({ data: base });

    const attempt = await db.skillReviewAttempt.create({
      data: { id: randomUUID(), versionId, digest: HEX, policyVersion: 'p1', status: 'pending' },
    });
    const event = await db.skillActivationEvent.create({
      data: {
        id: randomUUID(),
        installationId: owner.id,
        versionId,
        action: 'activated',
        taskRoles: ['documentation'],
      },
    });
    await db.skillInstallation.update({
      where: { id: owner.id },
      data: { activeVersionId: versionId, activatedAt: new Date() },
    });
    const stagedJob = await job({
      targetKind: 'workspace',
      workspaceId,
      installationId: owner.id,
      stagedVersionId: versionId,
      sourceKind: 'manual',
      status: 'staged',
    });
    const pendingJob = await job({
      targetKind: 'workspace',
      workspaceId,
      installationId: owner.id,
      stagedVersionId: null,
      sourceKind: 'manual',
      status: 'pending-upload',
    });

    const immutable = /skill_package_versions rows are immutable/;
    await rejection(
      () => db.skillPackageVersion.update({ where: { id: versionId }, data: { digest: 'a'.repeat(64) } }),
      { text: immutable },
    );
    await rejection(
      () => db.skillPackageVersion.update({ where: { id: versionId }, data: { manifest: [{ path: 'SKILL.md' }] as never } }),
      { text: immutable },
    );
    await rejection(
      () => db.skillPackageVersion.update({ where: { id: versionId }, data: { provenance: { source: 'github' } as never } }),
      { text: immutable },
    );
    await rejection(
      () => db.skillPackageVersion.update({ where: { id: versionId }, data: { objectPointers: { 'SKILL.md': {} } as never } }),
      { text: immutable },
    );
    const unchanged = await db.skillPackageVersion.findUniqueOrThrow({ where: { id: versionId } });
    expect(unchanged.digest).toBe(HEX);
    expect(unchanged.manifest).toEqual([]);
    expect(unchanged.provenance).toEqual({
      source: 'manual', locator: null, revision: null, root: null, fetchedAt: null,
    });
    expect(unchanged.objectPointers).toEqual({});

    await db.skillInstallation.delete({ where: { id: owner.id } });
    installationIds.splice(installationIds.indexOf(owner.id), 1);
    expect(await db.skillPackageVersion.findUnique({ where: { id: versionId } })).toBeNull();
    expect(await db.skillReviewAttempt.findUnique({ where: { id: attempt.id } })).toBeNull();
    expect(await db.skillActivationEvent.findUnique({ where: { id: event.id } })).toBeNull();
    const unlinked = await db.skillImportJob.findUniqueOrThrow({ where: { id: stagedJob.id } });
    expect(unlinked.installationId).toBeNull();
    expect(unlinked.stagedVersionId).toBeNull();
    expect(unlinked.status).toBe('cancelled');
    const stillPending = await db.skillImportJob.findUniqueOrThrow({ where: { id: pendingJob.id } });
    expect(stillPending.installationId).toBeNull();
    expect(stillPending.stagedVersionId).toBeNull();
    expect(stillPending.status).toBe('pending-upload');
  });

  it('keys review attempts to version, digest and policy and tracks import jobs', async () => {
    const workspaceId = randomUUID();
    const owner = await install({ targetKind: 'workspace', workspaceId });
    const row = await version(owner.id);
    const policy = `policy-${randomUUID()}`;

    const attempt = await db.skillReviewAttempt.create({
      data: { id: randomUUID(), versionId: row.id, digest: HEX, policyVersion: policy, status: 'pending' },
    });
    expect(attempt.findings).toEqual([]);
    await rejection(
      () =>
        db.skillReviewAttempt.create({
          data: { id: randomUUID(), versionId: row.id, digest: HEX, policyVersion: policy, status: 'pending' },
        }),
      { code: 'P2002', text: /\(`version_id`,`digest`,`policy_version`\)/ },
    );
    const otherPolicy = await db.skillReviewAttempt.create({
      data: { id: randomUUID(), versionId: row.id, digest: HEX, policyVersion: `${policy}-v2`, status: 'pending' },
    });
    const otherDigest = await db.skillReviewAttempt.create({
      data: { id: randomUUID(), versionId: row.id, digest: 'b'.repeat(64), policyVersion: policy, status: 'blocked' },
    });
    expect(otherPolicy.policyVersion).toBe(`${policy}-v2`);
    expect(otherDigest.digest).toBe('b'.repeat(64));
    const retried = await db.skillReviewAttempt.update({
      where: { id: attempt.id },
      data: { status: 'reviewing', findings: [{ code: 'x' }] },
    });
    expect(retried.findings).toEqual([{ code: 'x' }]);
    await rejection(
      () => db.skillReviewAttempt.update({ where: { id: attempt.id }, data: { status: 'unknown' } }),
      { text: /skill_review_attempts_status_check/ },
    );
    await rejection(
      () => db.skillReviewAttempt.update({ where: { id: attempt.id }, data: { findings: { x: 1 } as never } }),
      { text: /skill_review_attempts_findings_check/ },
    );

    const pending = await job({ targetKind: 'workspace', workspaceId, sourceKind: 'github', status: 'pending-upload' });
    expect(pending.installationId).toBeNull();
    expect(pending.stagedVersionId).toBeNull();
    await rejection(
      () => job({ targetKind: 'workspace', workspaceId, sourceKind: 'bogus', status: 'pending-upload' }),
      { text: /skill_import_jobs_source_kind_check/ },
    );
    await rejection(
      () => job({ targetKind: 'workspace', workspaceId, sourceKind: 'manual', status: 'bogus' }),
      { text: /skill_import_jobs_status_check/ },
    );
    // MATCH SIMPLE: a job may name an installation with no staged version yet.
    const staging = await job({
      targetKind: 'workspace',
      workspaceId,
      installationId: owner.id,
      stagedVersionId: null,
      sourceKind: 'skills-sh',
      status: 'pending-upload',
    });
    expect(staging.installationId).toBe(owner.id);
    expect(staging.stagedVersionId).toBeNull();

    const stagedCheck = /skill_import_jobs_staged_version_check/;
    await rejection(
      () =>
        job({
          targetKind: 'workspace',
          workspaceId,
          installationId: null,
          stagedVersionId: randomUUID(),
          sourceKind: 'manual',
          status: 'staged',
        }),
      { text: stagedCheck },
    );
    await rejection(
      () =>
        job({
          targetKind: 'workspace',
          workspaceId,
          installationId: null,
          stagedVersionId: row.id,
          sourceKind: 'manual',
          status: 'staged',
        }),
      { text: stagedCheck },
    );
  });

  it('clears both staged references and cancels staged work when a job is unlinked', async () => {
    const workspaceId = randomUUID();
    const owner = await install({ targetKind: 'workspace', workspaceId });
    const row = await version(owner.id);
    const staged = await job({
      targetKind: 'workspace',
      workspaceId,
      installationId: owner.id,
      stagedVersionId: row.id,
      sourceKind: 'manual',
      status: 'staged',
    });
    const unlinked = await db.skillImportJob.update({
      where: { id: staged.id },
      data: { installationId: null },
    });
    expect(unlinked.installationId).toBeNull();
    expect(unlinked.stagedVersionId).toBeNull();
    expect(unlinked.status).toBe('cancelled');
  });

  it('keeps activation timestamps monotonic and never cleared', async () => {
    const workspaceId = randomUUID();
    const owner = await install({ targetKind: 'workspace', workspaceId });
    const first = await version(owner.id);
    const second = await version(owner.id, 'c'.repeat(64));
    const activatedAt = new Date('2026-01-01T00:00:00.000Z');
    await db.skillInstallation.update({
      where: { id: owner.id },
      data: { activeVersionId: first.id, activatedAt },
    });

    const message = /activation timestamp must not decrease or be cleared/;
    await rejection(
      () =>
        db.skillInstallation.update({
          where: { id: owner.id },
          data: { activatedAt: new Date('2025-12-31T23:59:59.000Z') },
        }),
      { text: message },
    );
    await rejection(
      () => db.skillInstallation.update({ where: { id: owner.id }, data: { activatedAt: null } }),
      { text: message },
    );

    const cleared = await db.skillInstallation.update({
      where: { id: owner.id },
      data: { activeVersionId: null },
    });
    expect(cleared.activeVersionId).toBeNull();
    expect(cleared.activatedAt?.toISOString()).toBe(activatedAt.toISOString());

    const later = new Date('2026-01-02T00:00:00.000Z');
    const reactivated = await db.skillInstallation.update({
      where: { id: owner.id },
      data: { activeVersionId: second.id, activatedAt: later },
    });
    expect(reactivated.activeVersionId).toBe(second.id);
    expect(reactivated.activatedAt?.toISOString()).toBe(later.toISOString());
  });

  it('stores the same bytes across two project installs and records a multi-role change', async () => {
    const workspaceId = randomUUID();
    const projectA = randomUUID();
    const projectB = randomUUID();
    const name = `shared-${randomUUID()}`;
    const first = await install({ targetKind: 'project', workspaceId, projectId: projectA, name });
    const second = await install({ targetKind: 'project', workspaceId, projectId: projectB, name });
    const manifest = [
      { path: 'SKILL.md', kind: 'skill-md', size: 120, sha256: HEX, mediaType: 'text/markdown', executable: false },
    ];
    const shared = { source: 'skills-sh', locator: 'owner/repo/skills/release-notes', revision: 'abc123', root: 'release-notes', fetchedAt: '2026-12-20T00:00:00Z' };
    const pointers = { 'SKILL.md': { key: 'skills/release-notes/SKILL.md', versionId: 'v1' } };
    const createSame = (installationId: string) =>
      db.skillPackageVersion.create({
        data: {
          id: randomUUID(),
          installationId,
          digest: HEX,
          manifest: manifest as never,
          provenance: shared as never,
          objectPointers: pointers as never,
        },
      });
    await createSame(first.id);
    await createSame(second.id);
    const rows = await db.skillPackageVersion.findMany({
      where: { installationId: { in: [first.id, second.id] } },
      orderBy: { installationId: 'asc' },
    });
    expect(rows).toHaveLength(2);
    expect(rows[0]!.digest).toBe(rows[1]!.digest);
    expect(rows[0]!.manifest).toEqual(rows[1]!.manifest);
    expect(rows[0]!.objectPointers).toEqual(rows[1]!.objectPointers);

    const actorId = randomUUID();
    const updated = await db.skillInstallation.update({
      where: { id: first.id },
      data: { taskRoles: ['handoff-frontend', 'handoff-ui'] },
    });
    expect(updated.taskRoles).toEqual(['handoff-frontend', 'handoff-ui']);
    expect(await db.skillPackageVersion.count({ where: { installationId: first.id } })).toBe(1);
    const changed = await db.skillActivationEvent.create({
      data: {
        id: randomUUID(),
        installationId: first.id,
        versionId: rows.find((row) => row.installationId === first.id)!.id,
        action: 'roles-changed',
        actorId,
        taskRoles: ['handoff-frontend', 'handoff-ui'],
      },
    });
    expect(changed.action).toBe('roles-changed');
    expect(changed.actorId).toBe(actorId);
    expect(changed.createdAt).toBeInstanceOf(Date);
    expect(changed.taskRoles).toEqual(['handoff-frontend', 'handoff-ui']);
  });

  it('has no foreign keys pointing outside the five skill package tables', async () => {
    const fks = await db.$queryRaw<
      Array<{ name: string; referenced: string; on_update: string; on_delete: string; set_columns: string }>
    >`
      SELECT c.conname AS name,
             c.confrelid::regclass::text AS referenced,
             c.confupdtype::text AS on_update,
             c.confdeltype::text AS on_delete,
             COALESCE((
               SELECT string_agg(a.attname, ',' ORDER BY a.attname)
               FROM pg_attribute a
               WHERE a.attrelid = c.conrelid AND a.attnum = ANY (c.confdelsetcols)
             ), '') AS set_columns
      FROM pg_constraint c
      WHERE c.contype = 'f'
        AND c.conrelid IN (
          'skill_installations'::regclass,
          'skill_package_versions'::regclass,
          'skill_import_jobs'::regclass,
          'skill_review_attempts'::regclass,
          'skill_activation_events'::regclass
        )
      ORDER BY c.conname
    `;
    const allowed = new Set([
      'skill_installations',
      'skill_package_versions',
      'skill_import_jobs',
      'skill_review_attempts',
      'skill_activation_events',
    ]);
    expect(fks.filter((fk) => !allowed.has(fk.referenced))).toEqual([]);
    expect(fks.map(({ name, on_update, on_delete, set_columns }) => ({ name, on_update, on_delete, set_columns }))).toEqual([
      { name: 'skill_activation_events_installation_id_fkey', on_update: 'c', on_delete: 'c', set_columns: '' },
      { name: 'skill_activation_events_version_fkey', on_update: 'c', on_delete: 'a', set_columns: '' },
      { name: 'skill_import_jobs_installation_id_fkey', on_update: 'c', on_delete: 'n', set_columns: '' },
      { name: 'skill_import_jobs_staged_version_fkey', on_update: 'c', on_delete: 'a', set_columns: '' },
      { name: 'skill_installations_active_version_fk', on_update: 'c', on_delete: 'n', set_columns: 'active_version_id' },
      { name: 'skill_package_versions_installation_id_fkey', on_update: 'c', on_delete: 'c', set_columns: '' },
      { name: 'skill_review_attempts_version_id_fkey', on_update: 'c', on_delete: 'c', set_columns: '' },
    ]);
  });
});
