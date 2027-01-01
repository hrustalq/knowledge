import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, type Connection, type Connector, type ConnectorScope } from '@prisma/client';
import {
  connectorResourceKey,
  type ConnectionProvider,
  type ConnectionResource,
  type ConnectorKind,
  type ConnectorPipeline,
  type ConnectorScopeRunError,
  type ConnectorScopeSettings,
  type DocumentCategory,
} from '@knowledge/contracts';
import { parseKey } from '../ai/secret-box.js';
import { safeFetch } from '../common/safe-fetch.js';
import type { Env } from '../config/env.js';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { githubRepoResource, MAX_PAGES, namespaceResources, PER_PAGE } from './adapters/connection-providers.js';
import { githubHeaders } from './adapters/repo-archive.js';
import { connectionSecret } from './connection-binding.js';
import {
  SCOPE_MAX_RESOURCES,
  SCOPE_MAX_RUN_ERRORS,
  SCOPE_PAGE_TIMEOUT_MS,
  scopeMatcher,
  scopeSettings,
} from './connector-scopes.constants.js';
import { ConnectorsService } from './connectors.service.js';
import { GithubAppService } from './github/github-app.service.js';

/** The scope plus the two rows a reconcile reads through: its connection and its project's name. */
type ScopeWithTarget = ConnectorScope & { connection: Connection; project: { name: string } };

/** What one pass changed. `errors` rides the run and never fails it. */
interface Applied {
  added: number;
  resumed: number;
  paused: number;
  unchanged: number;
  errors: ConnectorScopeRunError[];
}

const NOTHING_APPLIED: Applied = { added: 0, resumed: 0, paused: 0, unchanged: 0, errors: [] };

/** A listing that cannot be trusted: the run fails and no child moves. */
class ScopeListingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScopeListingError';
  }
}

/**
 * The reconcile pass (#1663, session 2.2; docs/features/91 § Reconciliation).
 *
 * Runs in the worker, so it reads with the connection's own credential and
 * never through `ConnectionsService` — that service exists to act as a person,
 * and a scheduled pass has none. A GitHub App scope lists the installation's
 * repositories **as the installation**, which is a deliberate divergence from
 * the preview's person-scoped read; `GithubAppService.installationToken` is the
 * same mint every adapter already uses.
 *
 * The order is the contract: list fully, then write. A 401/403/5xx, a kind with
 * no tree, or a namespace over `SCOPE_MAX_RESOURCES` fails the run with zero
 * counts and no child touched — "cannot see" is not "gone". Once the listing
 * succeeded, per-repository create failures ride in `errors` and the rest of
 * the pass continues; that pass is still `succeeded`.
 *
 * A child is identified by `connectorResourceKey(kind, { repoUrl, subdir })`
 * inside the target project. Only an unscoped row is adopted; one owned by
 * another scope is left alone. `enabled` is a person's switch and is never
 * written here — the reconciler only ever moves `scope_paused`.
 */
@Injectable()
export class ConnectorScopeReconciler {
  private readonly logger = new Logger(ConnectorScopeReconciler.name);
  private readonly key: Buffer | null;
  private readonly allowPrivate: boolean;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly connectors: ConnectorsService,
    private readonly githubApp: GithubAppService,
  ) {
    this.key = parseKey(this.config.get('SETTINGS_ENCRYPTION_KEY', { infer: true }));
    this.allowPrivate = this.config.get('CONNECTOR_ALLOW_PRIVATE_URLS', { infer: true });
  }

  /**
   * One queued run to its terminal state. A re-delivery is a no-op (the claim
   * matches only `queued`), and nothing throws out of here: the run row is the
   * only place a failure can be read, and BullMQ must not retry a pass whose
   * upstream is still refusing.
   */
  async run(runId: string): Promise<void> {
    const claimed = await this.prisma.connectorScopeRun.updateMany({
      where: { id: runId, status: 'queued' },
      data: { status: 'running', startedAt: new Date() },
    });
    if (claimed.count === 0) return;

    const run = await this.prisma.connectorScopeRun.findUnique({ where: { id: runId } });
    if (!run) return;

    const scope = await this.prisma.connectorScope.findUnique({
      where: { id: run.scopeId },
      include: { connection: true, project: { select: { name: true } } },
    });
    if (!scope) {
      // The scope was deleted between the enqueue and the claim. There is no
      // lease to release — only the run row left to answer.
      await this.finish(runId, 'failed', NOTHING_APPLIED, [
        { externalId: null, message: t('error.connectorScope.notFound', { id: run.scopeId }) },
      ]);
      return;
    }

    try {
      // The lease is stamped inside the try: a scope deleted between the load
      // and this write must not throw out of a job BullMQ will not retry.
      await this.prisma.connectorScope.update({ where: { id: scope.id }, data: { lockedAt: new Date() } });
      const resources = await this.list(scope);
      const matched = resources.filter(
        scopeMatcher({
          include: asGlobs(scope.include),
          exclude: asGlobs(scope.exclude),
          includeArchived: scope.includeArchived,
          includeForks: scope.includeForks,
        }),
      );
      const applied = await this.apply(scope, matched);
      await this.finish(runId, 'succeeded', applied, applied.errors);
      this.logger.log(
        `Scope ${scope.id} reconciled: +${applied.added} ~${applied.resumed} -${applied.paused} =${applied.unchanged}` +
          (applied.errors.length ? `, ${applied.errors.length} failed` : ''),
      );
    } catch (err) {
      const message = (err as Error).message.slice(0, 1000);
      this.logger.warn(`Scope ${scope.id} reconcile failed: ${message}`);
      await this.finish(runId, 'failed', NOTHING_APPLIED, [{ externalId: null, message }]).catch((finishErr: unknown) =>
        this.logger.error(`Scope ${scope.id} run ${runId} could not be failed: ${(finishErr as Error).message}`),
      );
    } finally {
      // On failure too: a broken credential must wait a whole interval rather
      // than hammering upstream on every sweeper tick.
      await this.prisma.connectorScope
        .update({ where: { id: scope.id }, data: { lockedAt: null, lastReconciledAt: new Date() } })
        .catch((err: unknown) => this.logger.warn(`Scope ${scope.id} lease could not be released: ${(err as Error).message}`));
    }
  }

  // --- listing ---

  /** Every repository under the scope's namespace, through the connection's own credential. */
  private async list(scope: ScopeWithTarget): Promise<ConnectionResource[]> {
    if (scope.provider === 'github' && scope.connection.method === 'app') return this.listInstallation(scope);
    return this.listToken(scope);
  }

  /**
   * A token connection's namespace, page by page through phase 1's recursive
   * listing. A fresh `ProbeContext` per page — one 20 s signal for the whole
   * walk would abort page two of a large group — and a fresh read stops at
   * `MAX_PAGES` or the moment the cap is provably exceeded.
   */
  private async listToken(scope: ScopeWithTarget): Promise<ConnectionResource[]> {
    const credential = await connectionSecret(this.prisma, scope.connection, this.key);
    const rows: ConnectionResource[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const ctx = {
        credential,
        debug: () => undefined,
        allowPrivate: this.allowPrivate,
        signal: AbortSignal.timeout(SCOPE_PAGE_TIMEOUT_MS),
      };
      const listed = await namespaceResources(
        scope.provider as ConnectionProvider,
        scope.connection.site,
        ctx,
        scope.externalId,
        scope.recursive,
        page,
      );
      if (!listed) throw new ScopeListingError(t('error.connectorScope.noTree', { provider: scope.provider }));
      rows.push(...listed.resources);
      // The cap is a refusal, never a truncation: a scope that silently linked
      // the first 500 repositories would lie about what it owns.
      if (rows.length > SCOPE_MAX_RESOURCES) {
        throw new ScopeListingError(t('error.connectorScope.overCap', { max: SCOPE_MAX_RESOURCES }));
      }
      if (!listed.hasMore) break;
    }
    return rows;
  }

  /**
   * A GitHub App installation's repositories, as the **installation** — not as
   * the person who configured the scope. A scheduled run must not depend on
   * anyone's OAuth token, which is why this path does not go through
   * `GithubBrowseService` (and why the worker can hold it at all). Filtered by
   * `owner.login`, because an installation can span several accounts.
   */
  private async listInstallation(scope: ScopeWithTarget): Promise<ConnectionResource[]> {
    const installation = scope.connection.externalRef;
    const token = installation ? await this.githubApp.installationToken(installation) : null;
    if (!token) throw new ScopeListingError(t('error.connector.credentialRequired'));

    const wanted = scope.externalId.toLowerCase();
    const rows: ConnectionResource[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const res = await safeFetch(
        `https://api.github.com/installation/repositories?per_page=${PER_PAGE}&page=${page}`,
        {
          headers: githubHeaders({ credential: token } as never),
          signal: AbortSignal.timeout(SCOPE_PAGE_TIMEOUT_MS),
        },
      );
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new ScopeListingError(
          `${t('error.connectorScope.listingFailed', { reason: `${res.status} from GitHub` })}${body ? `: ${body.slice(0, 300)}` : ''}`,
        );
      }
      const body = (await res.json()) as { repositories?: Array<Parameters<typeof githubRepoResource>[0] & { owner?: { login?: string } | null }> };
      const batch = (body.repositories ?? []).filter((repo) => (repo.owner?.login ?? '').toLowerCase() === wanted);
      rows.push(...batch.map(githubRepoResource));
      if (rows.length > SCOPE_MAX_RESOURCES) {
        throw new ScopeListingError(t('error.connectorScope.overCap', { max: SCOPE_MAX_RESOURCES }));
      }
      // A short page is the end of the installation's listing, whatever the cap.
      if ((body.repositories ?? []).length < PER_PAGE) break;
    }
    return rows;
  }

  // --- applying ---

  /**
   * The desired set against the project's rows. Nothing is deleted, and a row a
   * person disabled is never moved: pausing writes `scope_paused` only, resuming
   * clears only that flag, and the only `enabled` written here is the `true` a
   * newly created child starts with inside `ConnectorsService.create`.
   */
  private async apply(scope: ScopeWithTarget, desired: ConnectionResource[]): Promise<Applied> {
    const applied: Applied = { ...NOTHING_APPLIED, errors: [] };
    const kind = scope.kind as ConnectorKind;
    const settings = scopeSettings(scope.settings as Partial<ConnectorScopeSettings>);

    const [projectRows, workspaceRows] = await Promise.all([
      // The whole kind in the target project, not only `scope_id IS NULL`: a
      // connector owned by *another* scope must be recognised and left alone,
      // and that is only possible by loading it.
      this.prisma.connector.findMany({
        where: { workspaceId: scope.workspaceId, projectId: scope.projectId, kind: scope.kind },
      }),
      this.prisma.connector.findMany({ where: { workspaceId: scope.workspaceId }, select: { name: true } }),
    ]);

    const own = new Map<string, Connector>();
    const loose = new Map<string, Connector>();
    const otherScope = new Set<string>();
    for (const row of projectRows) {
      // A scope follows a repository even when someone pins its child to another branch.
      const key = connectorResourceKey(kind, { ...(row.config as Record<string, unknown>), branch: '' });
      if (row.scopeId === scope.id) own.set(key, row);
      else if (row.scopeId === null) loose.set(key, row);
      else otherScope.add(key);
    }
    const names = new Set(workspaceRows.map((row) => row.name));

    const wanted = new Set<string>();
    for (const resource of desired) {
      const config = childConfig(settings.subdir, resource);
      const key = connectorResourceKey(kind, { ...config, branch: '' });
      wanted.add(key);

      const child = own.get(key);
      if (child) {
        // A person-disabled child is never resumed: `enabled` is theirs.
        if (child.scopePaused && child.enabled) {
          await this.prisma.connector.updateMany({ where: { id: child.id, scopeId: scope.id }, data: { scopePaused: false } });
          applied.resumed += 1;
        } else {
          applied.unchanged += 1;
        }
        continue;
      }
      // Belongs to another scope: no duplicate, no steal.
      if (otherScope.has(key)) {
        applied.unchanged += 1;
        continue;
      }
      const handLinked = loose.get(key);
      if (handLinked) {
        const { count } = await this.prisma.connector.updateMany({
          where: { id: handLinked.id, scopeId: null },
          data: { scopeId: scope.id, scopePaused: false },
        });
        if (count === 1) {
          loose.delete(key);
          applied.added += 1;
        } else {
          applied.unchanged += 1;
        }
        continue;
      }

      try {
        const created = await this.connectors.create(
          {
            workspaceId: scope.workspaceId,
            kind: scope.kind,
            name: uniqueChildName(resource.label, scope.project.name, names),
            projectId: scope.projectId,
            parentId: scope.parentId,
            category: scope.category as DocumentCategory,
            connectionId: scope.connectionId,
            scopeId: scope.id,
            config,
            enabled: true,
            syncMode: settings.syncMode,
            conflict: settings.conflict,
            syncIntervalMinutes: settings.syncIntervalMinutes,
            aclMode: settings.aclMode,
            // #1736: a new child copies the scope's pipeline template and still
            // inherits it; `pipelineSource` is an ordinary inherited setting.
            pipeline: (scope.pipeline ?? null) as ConnectorPipeline | null,
            pipelineInherited: true,
            pipelineSource: settings.pipelineSource,
          },
          scope.createdBy ?? undefined,
          // A worker has no person to ask, and the scope's connection was
          // validated when the scope was created: this path asks nothing again.
          async () => true,
        );
        names.add(created.name);
        applied.added += 1;
      } catch (err) {
        // One repository's failure must not lose the other 199.
        applied.errors.push({ externalId: resource.id, message: (err as Error).message.slice(0, 500) });
      }
    }

    for (const [key, child] of own) {
      if (wanted.has(key)) continue;
      // A person disabled it, or it is already paused: nothing to do either way.
      if (!child.enabled || child.scopePaused) {
        applied.unchanged += 1;
        continue;
      }
      const { count } = await this.prisma.connector.updateMany({
        where: { id: child.id, scopeId: scope.id, enabled: true },
        data: { scopePaused: true },
      });
      if (count === 1) applied.paused += 1;
      else applied.unchanged += 1;
    }

    return applied;
  }

  /** The run's terminal state, guarded so a stale-failed run keeps the verdict it already has. */
  private async finish(runId: string, status: 'succeeded' | 'failed', counts: Applied, errors: ConnectorScopeRunError[]): Promise<void> {
    const kept = errors.slice(0, SCOPE_MAX_RUN_ERRORS);
    await this.prisma.connectorScopeRun.updateMany({
      where: { id: runId, status: 'running' },
      data: {
        status,
        added: counts.added,
        resumed: counts.resumed,
        paused: counts.paused,
        unchanged: counts.unchanged,
        // `DbNull` is SQL NULL; a plain `null` would store the JSON literal.
        errors: kept.length ? (kept as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
        finishedAt: new Date(),
      },
    });
  }
}

/** A stored glob list, never a Json value of another shape. */
function asGlobs(value: Prisma.JsonValue): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/**
 * The child's config: the resource's own (`repoUrl`), plus the scope's `subdir`
 * template. `{repo}` is the last path segment of `resource.id`; a template
 * without it is copied verbatim.
 */
function childConfig(subdir: string | null, resource: ConnectionResource): Record<string, string> {
  const config = { ...resource.config } as Record<string, string>;
  if (subdir !== null) config.subdir = subdir.replaceAll('{repo}', resource.id.split('/').pop() ?? '');
  return config;
}

/**
 * `'<label> · <project>'` cut to 110 characters, with `(2)`, `(3)`… on a
 * workspace-name collision — the exact loop `ConnectionsService.link()` uses,
 * so a scope-created connector and a hand-linked one collide the same way.
 */
function uniqueChildName(label: string, projectName: string, taken: Set<string>): string {
  const base = `${label} · ${projectName}`.slice(0, 110);
  let name = base;
  for (let n = 2; taken.has(name); n += 1) name = `${base} (${n})`;
  return name;
}
