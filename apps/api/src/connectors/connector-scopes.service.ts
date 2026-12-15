import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type ConnectorScope } from '@prisma/client';
import {
  connectionKindsFor,
  type ConnectionProvider,
  type ConnectionResource,
  type ConnectorKind,
  type ConnectorPipeline,
  type ConnectorScopeKind,
  type ConnectorScopePipelineApplyResponse,
  type ConnectorScopePreviewResponse,
  type ConnectorScopeSettings,
  type ConnectorScopeSummary,
  type ConnectorScopeType,
  type CreateConnectorScopeRequest,
  type DocumentCategory,
  type ListConnectorScopesResponse,
  type PreviewConnectorScopeRequest,
  type UpdateConnectorScopeRequest,
} from '@knowledge/contracts';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { MAX_PAGES } from './adapters/connection-providers.js';
import { ConnectionsService } from './connections.service.js';
import { SCOPE_MAX_RESOURCES, SCOPE_TYPES_BY_PROVIDER, scopeMatcher, scopeSettings } from './connector-scopes.constants.js';

/**
 * Repository scopes (#1663, docs/features/91): the admin surface that creates a
 * namespace binding safely.
 *
 * This service only ever reads upstream. `preview` and `create` list the
 * namespace through {@link ConnectionsService.resources} — page by page, as the
 * person configuring the scope — and nothing here writes a connector, a link or
 * a page. The reconciler that does is session 2.2, and `connector_scope_runs`
 * stays empty until it lands.
 *
 * `SCOPE_MAX_RESOURCES` is a refusal, not a truncation: a namespace over the
 * cap answers `overCap` and `create` inserts nothing, because a scope that
 * silently linked the first 500 repositories would be a lie about what it owns.
 */
@Injectable()
export class ConnectorScopesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly connections: ConnectionsService,
  ) {}

  /**
   * What this namespace would link, with the filters applied and nothing
   * written. Never throws for an upstream refusal — the envelope carries it,
   * exactly as phase 1's browse does, so the picker can show the reason.
   */
  async preview(connectionId: string, input: PreviewConnectorScopeRequest, userId: string): Promise<ConnectorScopePreviewResponse> {
    const connection = await this.connections.require(connectionId);
    this.assertScope(connection.provider, input.kind, input.scopeType);
    return this.inspect(connectionId, input, userId);
  }

  /**
   * Creates the scope row after the same listing, so a scope is never stored
   * over a namespace that could not be read. Refuses (400) a kind with no tree,
   * a failed listing and an over-cap namespace; allows an empty one, which is a
   * group that exists and holds nothing yet.
   */
  async create(connectionId: string, input: CreateConnectorScopeRequest, userId: string | null): Promise<ConnectorScopeSummary> {
    const connection = await this.connections.require(connectionId);
    this.assertScope(connection.provider, input.kind, input.scopeType);

    const listed = await this.inspect(connectionId, input, userId ?? '');
    if (!listed.listable) throw new BadRequestException(t('error.connectorScope.noTree', { provider: connection.provider }));
    if (listed.overCap) throw new BadRequestException(t('error.connectorScope.overCap', { max: SCOPE_MAX_RESOURCES }));
    if (listed.error) throw new BadRequestException(t('error.connectorScope.listingFailed', { reason: listed.error }));

    const project = await this.prisma.project.findFirst({
      where: { id: input.projectId, workspaceId: connection.workspaceId },
      select: { id: true },
    });
    if (!project) throw new NotFoundException(t('error.project.notFound', { id: input.projectId }));

    const key = {
      connectionId,
      kind: input.kind,
      scopeType: input.scopeType,
      externalId: input.externalId.trim(),
      projectId: input.projectId,
    };
    const existing = await this.prisma.connectorScope.findUnique({
      where: { connectionId_kind_scopeType_externalId_projectId: key },
      select: { id: true },
    });
    if (existing) throw duplicate(existing.id);

    let row: ConnectorScope;
    try {
      row = await this.prisma.connectorScope.create({
        data: {
          workspaceId: connection.workspaceId,
          ...key,
          provider: connection.provider,
          parentId: input.parentId ?? null,
          category: input.category ?? 'other',
          recursive: input.recursive ?? true,
          include: (input.include ?? []) as Prisma.InputJsonValue,
          exclude: (input.exclude ?? []) as Prisma.InputJsonValue,
          includeArchived: input.includeArchived ?? false,
          includeForks: input.includeForks ?? true,
          settings: scopeSettings(input.settings) as unknown as Prisma.InputJsonValue,
          enabled: input.enabled ?? true,
          syncIntervalMinutes: input.syncIntervalMinutes ?? null,
          createdBy: userId,
        },
      });
    } catch (err) {
      // Two admins can pass the lookup above at once; the unique index is what
      // actually decides, and the loser gets the same 409 as the loser of a race
      // that lost to a row it can see.
      if (!isUniqueViolation(err)) throw err;
      const raced = await this.prisma.connectorScope.findUnique({
        where: { connectionId_kind_scopeType_externalId_projectId: key },
        select: { id: true },
      });
      throw duplicate(raced?.id ?? '');
    }
    return toSummary(row, ZERO_COUNTS);
  }

  /** This connection's scopes, newest first, with the three child counts batched. */
  async list(connectionId: string): Promise<ListConnectorScopesResponse> {
    const connection = await this.connections.require(connectionId);
    const rows = await this.prisma.connectorScope.findMany({ where: { connectionId }, orderBy: { createdAt: 'desc' } });
    return { workspaceId: connection.workspaceId, connectionId, scopes: await this.withCounts(rows) };
  }

  async get(id: string): Promise<ConnectorScopeSummary> {
    const row = await this.require(id);
    return (await this.withCounts([row]))[0]!;
  }

  /**
   * The mutable half. It does not move the scope, change its namespace or
   * re-list anything: an edit to the filters takes effect at the next
   * reconcile, and this session runs none.
   */
  async update(id: string, input: UpdateConnectorScopeRequest): Promise<ConnectorScopeSummary> {
    const row = await this.require(id);
    const data: Prisma.ConnectorScopeUpdateInput = {};
    if (input.include !== undefined) data.include = input.include as Prisma.InputJsonValue;
    if (input.exclude !== undefined) data.exclude = input.exclude as Prisma.InputJsonValue;
    if (input.includeArchived !== undefined) data.includeArchived = input.includeArchived;
    if (input.includeForks !== undefined) data.includeForks = input.includeForks;
    if (input.recursive !== undefined) data.recursive = input.recursive;
    if (input.enabled !== undefined) data.enabled = input.enabled;
    if (input.syncIntervalMinutes !== undefined) data.syncIntervalMinutes = input.syncIntervalMinutes;
    if (input.settings !== undefined) {
      data.settings = scopeSettings({ ...(row.settings as Partial<ConnectorScopeSettings>), ...input.settings }) as unknown as Prisma.InputJsonValue;
    }
    const updated = await this.prisma.connectorScope.update({ where: { id: row.id }, data });
    return (await this.withCounts([updated]))[0]!;
  }

  /**
   * PUT /v1/scopes/:id/pipeline (#1736): the template a new child copies. The
   * body is the same validated pipeline document `PUT :id/pipeline` takes, or
   * `null` to clear the template — writing it never touches an existing child;
   * that is {@link applyPipeline}, the explicit press.
   */
  async setPipeline(id: string, pipeline: ConnectorPipeline | null): Promise<ConnectorScopeSummary> {
    const row = await this.require(id);
    const updated = await this.prisma.connectorScope.update({
      where: { id: row.id },
      data: { pipeline: pipeline === null ? Prisma.DbNull : (pipeline as unknown as Prisma.InputJsonValue) },
    });
    return (await this.withCounts([updated]))[0]!;
  }

  /**
   * POST /v1/scopes/:id/pipeline/apply (#1736): copy the scope's template to
   * every child of the scope that has not chosen its own pipeline
   * (`pipeline_inherited = true`). A child whose pipeline was edited directly
   * carries the override and is skipped — reported, never silently rewritten.
   * `pipelineSource` is an ordinary inherited setting copied at creation, so it
   * is deliberately not part of this action.
   */
  async applyPipeline(id: string): Promise<ConnectorScopePipelineApplyResponse> {
    const row = await this.require(id);
    const template = (row.pipeline ?? null) as ConnectorPipeline | null;
    const { count: updated } = await this.prisma.connector.updateMany({
      where: { scopeId: row.id, pipelineInherited: true },
      data: { pipeline: template === null ? Prisma.DbNull : (template as unknown as Prisma.InputJsonValue) },
    });
    const skipped = await this.prisma.connector.count({ where: { scopeId: row.id, pipelineInherited: false } });
    return { updated, skipped };
  }

  /**
   * Detaches every child, then deletes the scope row — nothing else. The
   * children keep their pages, their links and their `enabled`: a connector the
   * scope had paused stays disabled until a person enables it, and one it never
   * touched is simply an ordinary connector again.
   */
  async remove(id: string): Promise<void> {
    const row = await this.require(id);
    await this.prisma.$transaction([
      this.prisma.connector.updateMany({ where: { scopeId: row.id }, data: { scopeId: null, scopePaused: false } }),
      this.prisma.connectorScope.delete({ where: { id: row.id } }),
    ]);
  }

  // --- internals ---

  async require(id: string): Promise<ConnectorScope> {
    const row = await this.prisma.connectorScope.findUnique({ where: { id } });
    if (!row) throw new NotFoundException(t('error.connectorScope.notFound', { id }));
    return row;
  }

  /**
   * The listing, read one page at a time through the connection, then filtered.
   *
   * Paging stops at `MAX_PAGES` or as soon as more than `SCOPE_MAX_RESOURCES`
   * repositories are seen — whichever comes first — so an enormous namespace
   * costs six upstream calls, not ten. The filters run over `resource.id`, the
   * full path, which is what a person writes in a glob; a missing archived/fork
   * flag reads as false, never as "unknown, keep it".
   */
  private async inspect(connectionId: string, input: PreviewConnectorScopeRequest, userId: string): Promise<ConnectorScopePreviewResponse> {
    const rows: ConnectionResource[] = [];
    let listable = true;
    let error: string | null = null;

    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const listed = await this.connections.resources(connectionId, input.kind as ConnectorKind, '', userId, {
        namespace: input.externalId,
        recursive: input.recursive ?? true,
        page,
      });
      listable = listed.listable;
      if (!listed.listable) break;
      rows.push(...listed.resources);
      if (listed.error) {
        error = listed.error;
        break;
      }
      if (!listed.hasMore || rows.length > SCOPE_MAX_RESOURCES) break;
    }

    const matched = rows.filter(scopeMatcher(input));

    const overCap = rows.length > SCOPE_MAX_RESOURCES;
    return {
      listable,
      // A lower bound once over the cap: the read stopped at the first page that
      // proved it, and pretending to know the exact size would cost the rest of
      // the namespace for a number nobody acts on.
      total: Math.min(rows.length, SCOPE_MAX_RESOURCES + 1),
      matched: matched.length,
      overCap,
      resources: overCap ? [] : matched,
      error: overCap ? t('error.connectorScope.overCap', { max: SCOPE_MAX_RESOURCES }) : error,
    };
  }

  /** A kind/provider/scope-type triple the connection can actually serve (400 otherwise). */
  private assertScope(provider: string, kind: ConnectorScopeKind, scopeType: ConnectorScopeType): void {
    const types = SCOPE_TYPES_BY_PROVIDER[provider as ConnectionProvider];
    if (!types) throw new BadRequestException(t('error.connectorScope.noTree', { provider }));
    if (!connectionKindsFor(provider as ConnectionProvider).includes(kind as ConnectorKind)) {
      throw new BadRequestException(t('error.connector.connectionMismatch', { provider }));
    }
    if (!types.includes(scopeType)) {
      throw new BadRequestException(t('error.connectorScope.typeMismatch', { provider, scopeType, types: types.join(', ') }));
    }
  }

  /**
   * The three counts, one grouped query each over every listed scope's
   * children — never a read per row, because the Connections tab lists them all.
   * `neverSynced` is `lastSyncedAt = null`, whether or not the child is paused:
   * a paused child has still never synced.
   */
  private async withCounts(rows: ConnectorScope[]): Promise<ConnectorScopeSummary[]> {
    if (rows.length === 0) return [];
    const scopeId = { in: rows.map((row) => row.id) };
    const [all, paused, never] = await Promise.all([
      this.prisma.connector.groupBy({ by: ['scopeId'], where: { scopeId }, _count: { _all: true } }),
      this.prisma.connector.groupBy({ by: ['scopeId'], where: { scopeId, scopePaused: true }, _count: { _all: true } }),
      this.prisma.connector.groupBy({ by: ['scopeId'], where: { scopeId, lastSyncedAt: null }, _count: { _all: true } }),
    ]);
    const counts: Counts = { all: tally(all), paused: tally(paused), never: tally(never) };
    return rows.map((row) => toSummary(row, counts));
  }
}

/** `groupBy` rows as `scopeId → count`, ignoring the null group Postgres never sends here. */
function tally(rows: Array<{ scopeId: string | null; _count: { _all: number } }>): Map<string, number> {
  const map = new Map<string, number>();
  for (const row of rows) if (row.scopeId) map.set(row.scopeId, row._count._all);
  return map;
}

interface Counts {
  all: Map<string, number>;
  paused: Map<string, number>;
  never: Map<string, number>;
}

const ZERO_COUNTS: Counts = { all: new Map(), paused: new Map(), never: new Map() };

function toSummary(row: ConnectorScope, counts: Counts): ConnectorScopeSummary {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    connectionId: row.connectionId,
    kind: row.kind as ConnectorScopeKind,
    projectId: row.projectId,
    parentId: row.parentId,
    category: row.category as DocumentCategory,
    provider: row.provider as ConnectionProvider,
    scopeType: row.scopeType as ConnectorScopeType,
    externalId: row.externalId,
    recursive: row.recursive,
    include: (row.include ?? []) as string[],
    exclude: (row.exclude ?? []) as string[],
    includeArchived: row.includeArchived,
    includeForks: row.includeForks,
    pipeline: (row.pipeline ?? null) as Record<string, unknown> | null,
    settings: scopeSettings(row.settings as Partial<ConnectorScopeSettings>),
    enabled: row.enabled,
    syncIntervalMinutes: row.syncIntervalMinutes,
    lockedAt: row.lockedAt?.toISOString() ?? null,
    lastReconciledAt: row.lastReconciledAt?.toISOString() ?? null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    connectorCount: counts.all.get(row.id) ?? 0,
    pausedCount: counts.paused.get(row.id) ?? 0,
    neverSyncedCount: counts.never.get(row.id) ?? 0,
  };
}

function duplicate(id: string): ConflictException {
  return new ConflictException({
    statusCode: 409,
    message: t('error.connectorScope.duplicate', { id }),
    scopeId: id,
  });
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';
}
