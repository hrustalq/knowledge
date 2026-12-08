import type {
  ConnectionProvider,
  ConnectorScopeSettings,
  ConnectorScopeType,
} from '@knowledge/contracts';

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
  };
}
