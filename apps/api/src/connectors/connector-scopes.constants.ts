import type {
  ConnectionProvider,
  ConnectionResource,
  ConnectorScopeSettings,
  ConnectorScopeType,
} from '@knowledge/contracts';
import { globToRegExp } from '../common/glob.js';

/**
 * What a repository scope will and will not accept (#1663, docs/features/91).
 *
 * `SCOPE_MAX_RESOURCES` is the one that matters: it is a **refusal**, not a
 * truncation. A namespace bigger than this must be narrowed with include or
 * exclude globs before a scope can exist, because a silently capped scope
 * would leave repositories unlinked with nothing saying so.
 */
export const SCOPE_MAX_RESOURCES = 500;

/** A saved glob list is a filter, not a script: 50 patterns is already unreadable in a card. */
export const SCOPE_MAX_GLOBS = 50;
export const SCOPE_MAX_GLOB_LENGTH = 200;
/** A GitLab full path or a GitHub login; both are far shorter than this. */
export const SCOPE_MAX_EXTERNAL_ID = 300;

/**
 * A run still `queued` this long after it was created has probably lost its
 * job: the sweeper re-enqueues it under its own id, which a live job absorbs.
 */
export const SCOPE_QUEUED_STALE_MS = 15 * 60_000;

/**
 * The reconcile lease, measured on `connector_scopes.locked_at` and on a
 * `connector_scope_runs.started_at`: a pass that outlives it is dead, and the
 * sweeper fails it rather than letting it hold the scope forever.
 */
export const SCOPE_RUN_LEASE_MS = 15 * 60_000;

/** Per-repository failures a run keeps. The rest are dropped rather than growing one row without bound. */
export const SCOPE_MAX_RUN_ERRORS = 50;

/**
 * One listing page's upstream read. A fresh signal per page: one signal for the
 * whole walk would abort a multi-page listing on its first few pages.
 */
export const SCOPE_PAGE_TIMEOUT_MS = 20_000;

/** The four filters over a namespace listing, as a scope stores or a preview submits them. */
export interface ScopeFilters {
  include?: string[];
  exclude?: string[];
  includeArchived?: boolean;
  includeForks?: boolean;
}

/**
 * The one predicate the preview and the reconciler share, over `resource.id`
 * (the full repository path).
 *
 * `include` is a whitelist when non-empty and no filter at all when empty;
 * `exclude` always removes. Archived and fork resources are dropped unless
 * explicitly asked for — a missing flag reads as false, never as "unknown,
 * keep it". The two call sites disagree about nothing: the preview showing one
 * set and the reconciler creating another would make the scope a lie.
 */
export function scopeMatcher(filters: ScopeFilters): (resource: ConnectionResource) => boolean {
  const include = (filters.include ?? []).map(globToRegExp);
  const exclude = (filters.exclude ?? []).map(globToRegExp);
  return (resource) =>
    (include.length === 0 || include.some((pattern) => pattern.test(resource.id))) &&
    !exclude.some((pattern) => pattern.test(resource.id)) &&
    (filters.includeArchived === true || resource.archived !== true) &&
    (filters.includeForks !== false || resource.fork !== true);
}

/**
 * A scope inherits these into every child it creates, so a child is configured
 * exactly as a hand-made connector is. `subdir` is the child's `config.subdir`
 * with `{repo}` expanded to the repository's short name (session 2.2).
 */
export const SCOPE_SETTINGS_DEFAULTS: ConnectorScopeSettings = {
  syncMode: 'auto',
  conflict: 'manual',
  syncIntervalMinutes: null,
  aclMode: 'off',
  subdir: null,
  pipelineSource: 'connector',
};

/**
 * Which hierarchy each provider actually has. GitLab has groups and subgroups
 * but no per-person repository tree; GitHub has organisations and personal
 * accounts, and its orgs are flat. A scope whose type is not in its provider's
 * row is refused, rather than stored and never listable.
 */
export const SCOPE_TYPES_BY_PROVIDER: Partial<Record<ConnectionProvider, readonly ConnectorScopeType[]>> = {
  gitlab: ['group'],
  github: ['org', 'user'],
};

/**
 * The settings a scope stores: the submitted half over the defaults, so an
 * absent field and an explicit `null` mean the same documented thing and a row
 * written by an older caller still reads as a complete object.
 */
export function scopeSettings(input?: Partial<ConnectorScopeSettings> | null): ConnectorScopeSettings {
  const given = (input ?? {}) as Partial<Record<keyof ConnectorScopeSettings, unknown>>;
  const text = (value: unknown, fallback: string) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback);
  return {
    syncMode: text(given.syncMode, SCOPE_SETTINGS_DEFAULTS.syncMode) as ConnectorScopeSettings['syncMode'],
    conflict: text(given.conflict, SCOPE_SETTINGS_DEFAULTS.conflict) as ConnectorScopeSettings['conflict'],
    syncIntervalMinutes:
      typeof given.syncIntervalMinutes === 'number' && Number.isFinite(given.syncIntervalMinutes)
        ? Math.trunc(given.syncIntervalMinutes)
        : null,
    aclMode: text(given.aclMode, SCOPE_SETTINGS_DEFAULTS.aclMode) as ConnectorScopeSettings['aclMode'],
    subdir: typeof given.subdir === 'string' && given.subdir.trim() !== '' ? given.subdir.trim() : null,
    // #1736: only `'repo'` widens the repository file's plugin choice; anything
    // else is the column's own default.
    pipelineSource: given.pipelineSource === 'repo' ? 'repo' : 'connector',
  };
}
