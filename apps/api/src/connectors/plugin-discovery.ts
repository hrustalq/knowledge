import { createHash } from 'node:crypto';
import {
  validateConnectorPluginManifest,
  type ConnectorPluginKind,
  type ConnectorPluginManifest,
} from '@knowledge/contracts';
import type { RepoArchive } from './adapters/repo-archive.js';
import type { ResolvedConnectorPlugin } from './adapters/connector.types.js';
import { MAX_PLUGIN_MANIFEST_BYTES, pluginEntryPath, pluginManifestPath } from './connector-plugins.constants.js';

/**
 * Is this exact `id@version` approved and resolvable in the workspace? The
 * host hands in the context's `resolvePlugin` (bound to the workspace by
 * `ConnectorsService.bareContext`); discovery asks once per package whose
 * manifest validated. The answer is the approved row, or null for unknown and
 * disabled alike — what discovery reports as `installed`. A resolver that
 * throws answers null — discovery is a report, and a report never takes the
 * run down.
 */
export type PluginResolver = (pluginId: string, version: string) => Promise<ResolvedConnectorPlugin | null>;

/**
 * One package found under `.knowledge/plugins/`, as the run reports it.
 *
 * A union because a package either has a validated manifest or a refusal
 * reason — never both, never neither. `pluginId` is the directory's name: the
 * identity the approval API keys on (`pluginManifestPath`), so the report
 * names the package where an admin can act on it, even when the manifest
 * inside it is unreadable.
 */
export type DiscoveredPlugin = DiscoveredPluginPackage | DiscoveredPluginDefect;

/** A package whose manifest validated: the entry is hashed and the approval asked. */
export interface DiscoveredPluginPackage {
  pluginId: string;
  manifest: ConnectorPluginManifest;
  /** SHA-256 hex of the entry bytes, or null when the entry could not be read. */
  entrySha256: string | null;
  /** Why the entry could not be read: absent from the archive, or skipped by the loader. */
  entryDefect: 'missing' | 'skipped' | null;
  kind: ConnectorPluginKind;
  /** The exact id@version is approved in the workspace. */
  installed: boolean;
}

/**
 * A package whose manifest did not validate: there is no entry to read and no
 * version to ask about, so `installed` is false by construction.
 */
export interface DiscoveredPluginDefect {
  pluginId: string;
  /** The validator's stable reason, or `too-large` / `not-json` from the read itself. */
  manifestError: string;
  installed: false;
}

/**
 * The package shape `pluginDir`/`pluginManifestPath` describe:
 * `.knowledge/plugins/<id>/plugin.json`. The id is the directory's name —
 * what the approval API addresses a package by.
 */
const PACKAGE_MANIFEST = /^\.knowledge\/plugins\/([^/]+)\/plugin\.json$/;

/**
 * The pure scan (#1719, docs/features/91 § Plugins): every
 * `.knowledge/plugins/<id>/` package in the archive, its manifest validated
 * by the contracts' validator under the 64 KB cap, its entry hashed with the
 * approval service's own idiom, its approval asked — and never one byte of
 * plugin code evaluated, imported or executed.
 *
 * Discovery is a report, not a control path: an invalid manifest, a missing
 * entry and a skipped entry are fields of the answer, never a throw, and the
 * run stages its built-in units as if the scan had not happened. A package
 * the loader skipped for size is `skipped`, never `missing` — "too big to
 * read" must not answer as "not there" (correction 3 of #1713).
 */
export async function discoverPlugins(
  archive: RepoArchive,
  resolveApproved: PluginResolver,
): Promise<DiscoveredPlugin[]> {
  const rows: DiscoveredPlugin[] = [];
  for (const pluginId of packageIds(archive)) {
    rows.push(await discoverPackage(archive, pluginId, resolveApproved));
  }
  return rows;
}

/** The package directory ids in the archive, sorted so a run's warnings are stable. */
function packageIds(archive: RepoArchive): string[] {
  const ids: string[] = [];
  for (const path of archive.files.keys()) {
    const match = PACKAGE_MANIFEST.exec(path);
    if (match) ids.push(match[1] as string);
  }
  return ids.sort();
}

/** One package: the manifest decides everything else, then the entry, then the approval. */
async function discoverPackage(
  archive: RepoArchive,
  pluginId: string,
  resolveApproved: PluginResolver,
): Promise<DiscoveredPlugin> {
  // packageIds matched this exact path in `files`, so the bytes are there.
  const bytes = archive.files.get(pluginManifestPath(pluginId)) as Uint8Array;
  const manifest = readManifest(bytes);
  if (!manifest.ok) {
    return { pluginId, manifestError: manifest.reason, installed: false };
  }
  const entry = readEntry(archive, pluginId, manifest.manifest);
  // The row or null: `installed` is the row's presence, and a resolver that
  // throws answers null like any unknown id — the report never throws.
  const row = await resolveApproved(pluginId, manifest.manifest.version).catch(() => null);
  return {
    pluginId,
    manifest: manifest.manifest,
    entrySha256: entry.sha256,
    entryDefect: entry.defect,
    kind: manifest.manifest.kind,
    installed: row !== null,
  };
}

/**
 * The manifest under the 64 KB cap — refused over the cap, not after (the
 * constants file's rule), then parsed and validated by the contracts'
 * validator. The refusal vocabulary is the approval service's own
 * (`too-large`, `not-json`, then the validator's stable reasons), so one
 * report reads the same at both surfaces.
 */
function readManifest(
  bytes: Uint8Array,
): { ok: true; manifest: ConnectorPluginManifest } | { ok: false; reason: string } {
  if (bytes.length > MAX_PLUGIN_MANIFEST_BYTES) return { ok: false, reason: 'too-large' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    return { ok: false, reason: 'not-json' };
  }
  const validated = validateConnectorPluginManifest(parsed);
  if (!validated.ok) return { ok: false, reason: validated.reason };
  return { ok: true, manifest: validated.manifest };
}

/**
 * The entry at `pluginEntryPath`, hashed with the approval service's own
 * checksum idiom. A path the loader skipped is `skipped`; only a path absent
 * from the archive altogether is `missing`.
 */
function readEntry(
  archive: RepoArchive,
  pluginId: string,
  manifest: ConnectorPluginManifest,
): { sha256: string | null; defect: 'missing' | 'skipped' | null } {
  const path = pluginEntryPath(pluginId, manifest.entry);
  const bytes = archive.files.get(path);
  if (bytes) {
    return { sha256: createHash('sha256').update(bytes).digest('hex'), defect: null };
  }
  if (archive.skippedPaths?.includes(path)) {
    return { sha256: null, defect: 'skipped' };
  }
  return { sha256: null, defect: 'missing' };
}