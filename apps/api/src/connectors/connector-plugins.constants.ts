/**
 * The caps and the package paths of the pipeline plugin registry (#1713,
 * docs/features/91 § Plugins).
 *
 * The three caps are the approval service's own. The archive loader's per-file
 * cap is lower than `MAX_PLUGIN_BYTES` (`MAX_FILE_BYTES` in
 * `adapters/repo-archive.ts`), so an entry that lands in `archive.files` is
 * always under it — the service's check is a backstop. The distinction that
 * matters is `archive.skippedPaths`: a file the loader skipped for size, or
 * that is empty or binary, never reaches `files`, and "too big to read" must
 * not answer as "not there" (correction 3 of #1713).
 */

/** The entry file's ceiling: 1 MB, the cap the `connector_plugins.artifact` column documents. */
export const MAX_PLUGIN_BYTES = 1_048_576;

/** A manifest over 64 KB is a typo, not a manifest: refused before parsing, not after. */
export const MAX_PLUGIN_MANIFEST_BYTES = 65_536;

/**
 * Mirrors the contracts' own cap (`MAX_CONFIG_FIELDS` in `connectors/plugins.ts`),
 * which the validator enforces at approval; restated here so the registry's
 * ceilings live in one file.
 */
export const MAX_PLUGIN_CONFIG_FIELDS = 32;

/** The directory one plugin package occupies inside a repository archive. */
export function pluginDir(pluginId: string): string {
  return `.knowledge/plugins/${pluginId}`;
}

/** The manifest's path: `.knowledge/plugins/<pluginId>/plugin.json`. */
export function pluginManifestPath(pluginId: string): string {
  return `${pluginDir(pluginId)}/plugin.json`;
}

/**
 * The entry's path: `.knowledge/plugins/<pluginId>/<manifest.entry>`. The
 * manifest's `entry` is a single file name inside the package directory — the
 * contracts' validator refuses a slash, a backslash or `..` — so the join
 * cannot escape the directory.
 */
export function pluginEntryPath(pluginId: string, entry: string): string {
  return `${pluginDir(pluginId)}/${entry}`;
}