import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { Principal } from '../src/auth/principal.js';
import { BlueprintsService } from '../src/blueprints/blueprints.service.js';
import { createPrismaService } from '../src/prisma/prisma.service.js';
import { ProjectMethodologyService } from '../src/projects/project-methodology.service.js';
import { ProjectScaffoldService } from '../src/projects/project-scaffold.service.js';

// Start the contender outside the first request's ambient transaction. Keep
// the holder open until the contender has answered, without timing sleeps.
async function contend(start: (pause: () => Promise<void>) => Promise<unknown>, compete: () => Promise<void>): Promise<void> {
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const holder = start(() => {
    ready.resolve();
    return release.promise;
  });
  try {
    await Promise.race([ready.promise, holder.then(() => { throw new Error('Holder never paused'); })]);
    await compete();
  } finally {
    release.resolve();
    await holder;
  }
}

describe('blueprint locks (#2036, PostgreSQL)', () => {
  const db = createPrismaService();
  const workspaceId = randomUUID();
  const userId = randomUUID();
  const principal = { userId } as Principal;
  const request = { workspaceId, name: 'Lock test', locale: 'en' as const };
  const method = { name: { en: 'Original' }, tree: [], levels: [{ key: 'one', name: { en: 'One' }, templateRefs: [] }] };
  const changed = { ...method, name: { en: 'Edited' } };
  const busy = { status: 409, response: { reason: 'blueprint-busy', retryable: true } };

  // Real transactions, blueprint versions and project links. An empty tree
  // keeps this PostgreSQL-only and lets us pause just before writing a link.
  const materializer = { materialize: vi.fn(async () => 0) };
  const blueprints = new BlueprintsService(db, materializer as never);
  const permissions = { scopeFor: async () => ({}) };
  const access = { requireRole: vi.fn(async (): Promise<void> => undefined) };
  const projects = {
    create: async () => {
      const { id } = await db.project.create({ data: { workspaceId, name: request.name } });
      return { project: { projectId: id } };
    },
    get: async (projectId: string) => ({ projectId }),
  };
  const scaffold = new ProjectScaffoldService(
    db, projects as never, {} as never, {} as never, {} as never, permissions as never, {} as never,
    blueprints, materializer as never, access as never,
  );
  const methodology = new ProjectMethodologyService(db, blueprints, materializer as never, scaffold, permissions as never);

  afterEach(async () => {
    await db.project.deleteMany({ where: { workspaceId } });
    await db.projectBlueprint.deleteMany({ where: { workspaceId } });
  });
  afterAll(() => db.$disconnect());

  it('rejects competing first overrides and first links while a built-in is under review', async () => {
    const key = 'blank';
    const reviewedBlueprint = await blueprints.resolve(workspaceId, key);
    const dto = { ...request, blueprintKey: key, reviewedBlueprint };
    const { project } = await projects.create();
    await contend(pause => {
      access.requireRole.mockImplementationOnce(pause);
      return scaffold.scaffold(dto, reviewedBlueprint, principal);
    }, async () => {
      await expect(blueprints.create(workspaceId, { builtInKey: key }, userId)).rejects.toMatchObject(busy);
      await expect(methodology.set(project.projectId, { blueprintKey: key }, principal)).rejects.toMatchObject(busy);
    });
    expect(await db.projectBlueprint.count({ where: { workspaceId } })).toBe(0);
    await blueprints.create(workspaceId, { builtInKey: key, blueprint: changed }, userId);
    await expect(scaffold.scaffold(dto, reviewedBlueprint, principal)).rejects.toMatchObject({ status: 409, response: { reason: 'blueprint-changed' } });
  });

  it.each(['inline wizard', 'project methodology', 'reviewed scaffold'])('%s excludes deletion and edits until its link commits', async writer => {
    const builtInKey = writer === 'project methodology' ? 'discovery' : undefined;
    const { key, id } = await blueprints.create(workspaceId, { builtInKey, blueprint: method }, userId);
    await contend(async pause => {
      materializer.materialize.mockImplementationOnce(async () => { await pause(); return 0; });
      if (writer === 'project methodology') {
        const { project } = await projects.create();
        await methodology.set(project.projectId, { blueprintKey: key }, principal);
      } else {
        const source = writer === 'inline wizard' ? { blueprint: method, methodologyKey: key } : { blueprintKey: key, reviewedBlueprint: method };
        await scaffold.scaffold({ ...request, ...source }, method, principal, key);
      }
    }, async () => {
      await expect(blueprints.remove(id!)).rejects.toMatchObject(busy);
      await expect(blueprints.update(id!, { blueprint: changed }, userId)).rejects.toMatchObject(busy);
      await expect(blueprints.update(id!, { enabled: false }, userId)).rejects.toMatchObject(busy);
    });
    await expect(blueprints.remove(id!)).rejects.toMatchObject({ response: { reason: 'blueprint-in-use', projects: 1 } });
    expect(await db.project.count({ where: { workspaceId, blueprintId: id } })).toBe(1);
  });

  it.each([undefined, 'discovery'])('never links a deleted row when deletion wins first (override %s)', async builtInKey => {
    const { key, id } = await blueprints.create(workspaceId, { builtInKey, blueprint: method }, userId);
    const { project } = await projects.create();
    const link = () => methodology.set(project.projectId, { blueprintKey: key }, principal);
    await contend(pause => db.withTransaction(async () => {
      await blueprints.remove(id!);
      await pause();
    }), async () => {
      await expect(link()).rejects.toMatchObject(busy);
    });
    if (builtInKey) {
      // Resetting the override restores the built-in. A retry must use its new row.
      await link();
      const { blueprintId } = await db.project.findUniqueOrThrow({ where: { id: project.projectId } });
      expect(blueprintId).not.toBe(id);
      await expect(blueprints.linked(blueprintId!)).resolves.toMatchObject({ key, version: 0 });
    } else {
      await expect(link()).rejects.toMatchObject({ status: 404 });
      expect(await db.project.count({ where: { workspaceId, blueprintId: id } })).toBe(0);
    }
  });

  it('rechecks a review after a competing save and appends the retry to the committed version', async () => {
    const { key } = await blueprints.create(workspaceId, { blueprint: method }, userId);
    const dto = { ...request, blueprintKey: key, reviewedBlueprint: method };
    const prior = await scaffold.resolve(dto);
    await contend(pause => db.withTransaction(async () => {
      await blueprints.update(key, { blueprint: changed }, userId);
      await pause();
    }), async () => {
      await expect(scaffold.scaffold(dto, prior, principal, key)).rejects.toMatchObject(busy);
      await expect(blueprints.update(key, { blueprint: method }, userId)).rejects.toMatchObject(busy);
    });
    await expect(scaffold.scaffold(dto, prior, principal, key)).rejects.toMatchObject({ status: 409, response: { reason: 'blueprint-changed' } });
    expect(await db.project.count({ where: { workspaceId } })).toBe(0);
    await expect(blueprints.update(key, { blueprint: method }, userId)).resolves.toMatchObject({ version: 3, blueprint: method });
  });
});
