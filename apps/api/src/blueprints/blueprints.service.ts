import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  BUILT_IN_BLUEPRINT_KEYS,
  UUID_RE,
  isBuiltInBlueprintKey,
  isMethodology,
  type Blueprint,
  type BlueprintEntry,
  type ListBlueprintsResponse,
} from '@knowledge/contracts';
import { PrismaService } from '../prisma/prisma.service.js';
import { t } from '../i18n/t.js';
import { parseBlueprint } from './blueprint.schema.js';
import { BUILT_IN_BLUEPRINTS } from './built-in/index.js';
import { canonical, MethodologyMaterializerService } from './methodology-materializer.service.js';

const BLUEPRINTS_MAX_PER_WORKSPACE = 100;
const busy = () => new ConflictException({ statusCode: 409, message: t('error.blueprint.busy'), reason: 'blueprint-busy', retryable: true });

const withCurrent = { versions: { orderBy: { version: 'desc' }, take: 1 } } as const;
type Row = Prisma.ProjectBlueprintGetPayload<{ include: typeof withCurrent }>;

/**
 * Saved blueprints (#716), on the template model: built-ins are code, a row
 * either adds a blueprint or overrides a built-in (new content, or
 * `enabled = false` to hide it), and every content change appends an
 * immutable version. A project may link one as its methodology (#1121): a
 * linked row is never deleted, only archived (`enabled = false`); an unlinked
 * saved one is deleted outright, and deleting an override resets the built-in.
 */
@Injectable()
export class BlueprintsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly materializer: MethodologyMaterializerService,
  ) {}

  async list(workspaceId: string, includeDisabled = false): Promise<ListBlueprintsResponse> {
    const rows = await this.prisma.projectBlueprint.findMany({
      where: { workspaceId },
      include: withCurrent,
      orderBy: { createdAt: 'desc' },
    });
    const overrides = new Map(rows.filter((r) => r.builtInKey).map((r) => [r.builtInKey!, r]));
    const entries: BlueprintEntry[] = [
      ...BUILT_IN_BLUEPRINT_KEYS.map((key) => this.builtInEntry(key, overrides.get(key))),
      ...rows.filter((r) => !r.builtInKey).map((r) => this.entry(r)),
    ];
    return { blueprints: entries.filter((e) => includeDisabled || e.enabled) };
  }

  /**
   * The blueprint `key` names in this workspace, as scaffold takes it: a
   * built-in key (with its override applied) or a saved blueprint's id. A
   * hidden or unknown one is a 404, or a stale review when the caller supplied one.
   */
  async resolve(workspaceId: string, key: string, reviewed?: Blueprint): Promise<Blueprint> {
    return (await this.resolveEntry(workspaceId, key, reviewed)).blueprint;
  }

  private async resolveEntry(workspaceId: string, key: string, reviewed?: Blueprint): Promise<BlueprintEntry> {
    let entry: BlueprintEntry | undefined;
    if (isBuiltInBlueprintKey(key)) {
      const row = await this.prisma.projectBlueprint.findFirst({ where: { workspaceId, builtInKey: key }, include: withCurrent });
      entry = this.builtInEntry(key, row ?? undefined);
    } else if (UUID_RE.test(key)) {
      const row = await this.prisma.projectBlueprint.findFirst({
        where: { id: key, workspaceId, builtInKey: null, enabled: true },
        include: withCurrent,
      });
      // Re-parsed: a version stored under an older schema must not skip today's checks.
      if (row?.versions[0]) entry = { ...this.entry(row), blueprint: parseBlueprint(row.versions[0].blueprint) };
    }
    // Compare the entire wire value, including array order. Only server content can be applied.
    if (reviewed !== undefined && (!entry?.enabled || canonical(entry.blueprint) !== canonical(reviewed))) {
      throw new ConflictException({ statusCode: 409, message: t('error.blueprint.reviewChanged'), reason: 'blueprint-changed' });
    }
    if (!entry?.enabled) throw new NotFoundException(t('error.blueprint.notFound', { key }));
    return entry;
  }

  /**
   * In the caller's transaction, lock before resolving a reviewed source or
   * linking a project. A built-in may have no row yet, so take its key first
   * to exclude both ways of creating the first override.
   */
  async lockForUse(workspaceId: string, key: string): Promise<void> {
    if (isBuiltInBlueprintKey(key)) {
      const subject = `blueprint-override:${workspaceId.toLowerCase()}:${key}`;
      const [lock] = await this.prisma.$queryRaw<{ acquired: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtextextended(${subject}, 0)) AS acquired`;
      if (!lock?.acquired) throw busy();
      await this.lockRow(Prisma.sql`workspace_id = ${workspaceId}::uuid AND built_in_key = ${key}`);
    } else if (UUID_RE.test(key)) {
      await this.lockRow(Prisma.sql`workspace_id = ${workspaceId}::uuid AND id = ${key}::uuid`);
    }
  }

  // A scaffold can hold its locks for 60s, past both Prisma's 5s default
  // transaction timeout and the client's 30s deadline. Let the caller retry.
  private async lockRow(where: Prisma.Sql): Promise<void> {
    try {
      await this.prisma.$queryRaw`SELECT id FROM project_blueprints WHERE ${where} FOR UPDATE NOWAIT`;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2010' && error.meta?.code === '55P03') throw busy();
      throw error;
    }
  }

  /** A saved blueprint, or (with `builtInKey`) the workspace's one override of a built-in. */
  async create(
    workspaceId: string,
    input: { builtInKey?: string; blueprint?: unknown; enabled?: boolean },
    userId: string,
  ): Promise<BlueprintEntry> {
    const total = await this.prisma.projectBlueprint.count({ where: { workspaceId } });
    if (total >= BLUEPRINTS_MAX_PER_WORKSPACE) {
      throw new ConflictException(t('error.blueprint.limitReached', { max: BLUEPRINTS_MAX_PER_WORKSPACE }));
    }
    if (input.builtInKey !== undefined && !isBuiltInBlueprintKey(input.builtInKey)) {
      throw new NotFoundException(t('error.blueprint.notFound', { key: input.builtInKey }));
    }
    const blueprint = input.blueprint === undefined ? null : parseBlueprint(input.blueprint);
    if (!blueprint && input.builtInKey === undefined) throw new BadRequestException(t('error.blueprint.contentRequired'));
    const row = await this.prisma.withTransaction(async () => {
      if (input.builtInKey !== undefined) {
        await this.lockForUse(workspaceId, input.builtInKey);
        const existing = await this.prisma.projectBlueprint.findFirst({ where: { workspaceId, builtInKey: input.builtInKey }, select: { id: true } });
        if (existing) throw new ConflictException({ statusCode: 409, message: t('error.blueprint.alreadyCustomized'), blueprintId: existing.id });
      }
      const created = await this.prisma.projectBlueprint.create({
        data: {
          workspaceId,
          builtInKey: input.builtInKey ?? null,
          currentVersion: blueprint ? 1 : 0,
          enabled: input.enabled ?? true,
          createdBy: userId,
          ...(blueprint ? { versions: { create: { version: 1, blueprint: json(blueprint), createdBy: userId } } } : {}),
        },
        include: withCurrent,
      });
      if (blueprint) await this.materializeIfNeeded(created.id, workspaceId, blueprint, userId);
      return created;
    });
    return this.entryOf(row);
  }

  /** A changed blueprint appends a version; `enabled` does not. */
  async update(id: string, input: { blueprint?: unknown; enabled?: boolean }, userId: string): Promise<BlueprintEntry> {
    const blueprint = input.blueprint === undefined ? null : parseBlueprint(input.blueprint);
    const updated = await this.prisma.withTransaction(async () => {
      await this.lockRow(Prisma.sql`id = ${id}::uuid`);
      const row = await this.requireRow(id);
      // jsonb stores keys in its own order, so compare a key-sorted form.
      const changed = blueprint && canonical(blueprint) !== canonical(row.versions[0]?.blueprint ?? null);
      const version = row.currentVersion + 1;
      const saved = await this.prisma.projectBlueprint.update({
        where: { id },
        data: {
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          ...(changed ? { currentVersion: version, versions: { create: { version, blueprint: json(blueprint), createdBy: userId } } } : {}),
        },
        include: withCurrent,
      });
      if (changed) await this.materializeIfNeeded(id, row.workspaceId, blueprint, userId);
      return saved;
    });
    return this.entryOf(updated);
  }

  /**
   * A saved version writes the rows its methodology owns (#1121), in the
   * save's transaction. Only a methodology, or a blueprint a project already
   * links: a plain saved blueprint is copied at scaffold, and owning hidden
   * copies of its templates would only spend the workspace's template cap.
   * Linking one materializes it then (phase 3).
   */
  private async materializeIfNeeded(id: string, workspaceId: string, blueprint: Blueprint, userId: string): Promise<void> {
    if (!isMethodology(blueprint) && !(await this.prisma.project.count({ where: { blueprintId: id } }))) return;
    await this.materializer.materialize(workspaceId, id, blueprint, userId);
  }

  /** Exclude link writers from the project count through deletion. */
  async remove(id: string): Promise<void> {
    await this.prisma.withTransaction(async () => {
      await this.lockRow(Prisma.sql`id = ${id}::uuid`);
      const projects = await this.prisma.project.count({ where: { blueprintId: id } });
      if (projects) {
        throw new ConflictException({ statusCode: 409, message: t('error.blueprint.inUse', { count: projects }), reason: 'blueprint-in-use', projects });
      }
      const { count } = await this.prisma.projectBlueprint.deleteMany({ where: { id } });
      if (!count) throw new NotFoundException(t('error.blueprint.notFound', { key: id }));
    });
  }

  /**
   * The row a project links for `key` (#1121), and its content: a saved
   * blueprint's own row, or a built-in's override — created, serving the code,
   * when the workspace never touched it, so the link has an id. A hidden or
   * unknown key is a 404, as `resolve`. Call inside the transaction that writes
   * projects.blueprint_id so deletion cannot slip between the read and link.
   */
  async rowFor(workspaceId: string, key: string, userId: string, reviewed?: Blueprint): Promise<{ id: string; blueprint: Blueprint }> {
    return this.prisma.withTransaction(async () => {
      await this.lockForUse(workspaceId, key);
      const entry = await this.resolveEntry(workspaceId, key, reviewed);
      const id = entry.id ?? (await this.prisma.projectBlueprint.create({
        data: { workspaceId, builtInKey: key, currentVersion: 0, createdBy: userId },
        select: { id: true },
      })).id;
      return { id, blueprint: entry.blueprint };
    });
  }

  /** A linked blueprint by row id, archived or not: what its projects read. Null when the row is gone. */
  async linked(id: string): Promise<BlueprintEntry | null> {
    const row = await this.prisma.projectBlueprint.findUnique({ where: { id }, include: withCurrent });
    if (!row || (!row.builtInKey && !row.versions[0])) return null;
    const entry = this.entryOf(row);
    return { ...entry, blueprint: parseBlueprint(entry.blueprint) };
  }

  private async requireRow(id: string): Promise<Row> {
    const row = await this.prisma.projectBlueprint.findUnique({ where: { id }, include: withCurrent });
    if (!row) throw new NotFoundException(t('error.blueprint.notFound', { key: id }));
    return row;
  }

  private entryOf(row: Row): BlueprintEntry {
    return row.builtInKey && isBuiltInBlueprintKey(row.builtInKey) ? this.builtInEntry(row.builtInKey, row) : this.entry(row);
  }

  private builtInEntry(key: (typeof BUILT_IN_BLUEPRINT_KEYS)[number], row: Row | undefined): BlueprintEntry {
    const own = row?.versions[0];
    return {
      key,
      builtIn: true,
      id: row?.id ?? null,
      enabled: row?.enabled ?? true,
      version: own ? row.currentVersion : 0,
      blueprint: own ? (own.blueprint as unknown as Blueprint) : BUILT_IN_BLUEPRINTS[key],
    };
  }

  private entry(row: Row): BlueprintEntry {
    return {
      key: row.id,
      builtIn: false,
      id: row.id,
      enabled: row.enabled,
      version: row.currentVersion,
      blueprint: row.versions[0]!.blueprint as unknown as Blueprint,
    };
  }
}

const json = (blueprint: Blueprint) => blueprint as unknown as Prisma.InputJsonValue;
