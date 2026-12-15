import type { ConnectorBuilderSelection } from '@knowledge/contracts';
import { codeEdgeProblem, type CodeEdge } from '../../graph/code-edge.js';
import type { RepoArchive } from '../adapters/repo-archive.js';
import { runPlugin } from '../adapters/pipeline/plugin-host.js';
import { resolvePluginForSlot, type PluginSlotResolver } from '../plugin-resolution.js';
import type { BuilderWarning } from './index.js';

/**
 * The plugin-builder pass (#1721, docs/features/91 § Plugins): run a stored
 * pipeline's plugin selections through the 6.2 sandbox and persist what they
 * emit as `code` edges.
 *
 * This is the builder half of the plugin host. The parser half (#1720) stages
 * units and drops edges; this pass does the reverse — it drops the units
 * (`result.units`, unit staging is the parser slot's job), drops the code index
 * (`result.codeIndex`, code imports are the pull's job) and drops the plugin's
 * `log` warnings (the `builderFailed` channel means failure; the sandbox caps
 * logs at 20 KB, so they are debug output) — and persists `result.edges`.
 *
 * The gate/approval/kind order is #1720's shared helper, reused verbatim: a
 * selection that is not approved, or whose kind does not run in the builders
 * slot, contributes no edges and one warning, and the other selections still
 * run. A sandbox failure, an edge whose source resolves to no page, and an edge
 * that fails `codeEdgeProblem` all degrade the same way the built-in host
 * degrades: that plugin's whole edge set is refused (no partial write) and the
 * reason names what it refused. One broken binding must not cost its workspace
 * the rest of its graph.
 */

/**
 * A declaring page as the plugin path reads it: the page an edge can anchor to
 * and the repo paths that anchor to it. The caller loads these with their
 * titles already resolved (the titles map filters `archivedAt: null`), so a
 * declaring match is a live page by construction.
 */
export interface PluginDeclaringPage {
  documentId: string;
  title: string;
  paths: readonly string[];
}

/** What the plugin pass is run with: the selections, the archive, and the facts a source resolves against. */
export interface RunPluginBuildersInput {
  workspaceId: string;
  connectorId: string;
  /** The pipeline's plugin selections, in stored order. */
  pluginSelections: readonly ConnectorBuilderSelection[];
  /**
   * The workspace's approval check, closed over the connector's workspace:
   * `(id, version) => row | null`. Always a function — the caller folds an
   * absent resolver into one that answers `null`, so an unapproved plugin reads
   * as not-approved rather than crashing the rebuild.
   */
  resolve: PluginSlotResolver;
  /** CONNECTOR_PLUGIN_SCRIPTS: off means no plugin builder executes. */
  gateEnabled: boolean;
  /** CONNECTOR_PLUGIN_TIMEOUT_MS, passed through to the sandbox (clamped inside). */
  timeoutMs: number;
  /** The repository the plugin reads, from the run's ctx or the indexed head. */
  archive: RepoArchive;
  /** The bound repository's name, for `host.repo()`. */
  repo: string;
  /** The connector's full link set (`externalId → documentId`), lazily loaded. */
  links: ReadonlyMap<string, string>;
  /** The connector's declaring pages, with titles. */
  declaring: readonly PluginDeclaringPage[];
  /**
   * A lazily resolved link page's title, or null when the page is archived or
   * gone. The caller backs this with a `document` query (`archivedAt: null`);
   * the titles map cannot serve it, because a link's page is not necessarily a
   * declaring page or a `module:` link.
   */
  pageTitle: (documentId: string) => Promise<string | null>;
}

/** The plugin pass's outcome: the edges that survived, and why a selection was skipped. */
export interface PluginBuilderOutcome {
  edges: CodeEdge[];
  warnings: BuilderWarning[];
}

/**
 * Why a selection did not run, as the raw reason the `builderFailed` channel
 * interpolates. The order is the helper's: gate, approval, kind.
 */
function refusalReason(result: Awaited<ReturnType<typeof resolvePluginForSlot>>): string {
  if (result.ok) return '';
  if (result.reason === 'kindMismatch') {
    return `the plugin's kind "${result.plugin.kind}" does not run in the builders slot`;
  }
  if (result.reason === 'gateOff') return 'plugin scripts are disabled';
  return 'not approved in this workspace';
}

/**
 * Resolve one emitted edge's `source` to the page it anchors to, or null when
 * it anchors to none.
 *
 * The order is the issue's: (a) a `connectorLink` whose `externalId` matches —
 * the page must still be live, so the caller's `pageTitle` validates it; then
 * (b) a declaring page whose `paths` contain the source. A link to an archived
 * page is not a resolution, so it falls through to the declaring pages rather
 * than anchoring the edge to a page the graph must not show.
 */
async function resolveSource(
  source: string,
  input: RunPluginBuildersInput,
  pageTitle: (documentId: string) => Promise<string | null>,
): Promise<{ documentId: string; title: string } | null> {
  const linked = input.links.get(source);
  if (linked !== undefined) {
    const title = await pageTitle(linked);
    if (title !== null) return { documentId: linked, title };
  }
  const declaring = input.declaring.find((row) => row.paths.includes(source));
  if (declaring !== undefined) return { documentId: declaring.documentId, title: declaring.title };
  return null;
}

/**
 * Run `input.pluginSelections` in stored order and answer the edges that
 * survived plus one warning per selection that did not run.
 *
 * The sandbox is the real `runPlugin` — the manifest is re-validated, the
 * artifact re-hashed, and the code runs under the same caps and interrupt
 * handler as the parser slot's. Nothing here reads the environment or the
 * database beyond the `pageTitle` the caller hands in.
 */
export async function runPluginBuilders(input: RunPluginBuildersInput): Promise<PluginBuilderOutcome> {
  const edges: CodeEdge[] = [];
  const warnings: BuilderWarning[] = [];
  // The same link page anchored by two edges is one `pageTitle` query, not two.
  const titleCache = new Map<string, string | null>();
  const pageTitle = async (documentId: string): Promise<string | null> => {
    if (!titleCache.has(documentId)) titleCache.set(documentId, await input.pageTitle(documentId));
    return titleCache.get(documentId) ?? null;
  };

  for (const selection of input.pluginSelections) {
    const resolved = await resolvePluginForSlot(input.resolve, 'builders', selection, input.gateEnabled);
    if (!resolved.ok) {
      warnings.push({ builder: selection.id, error: refusalReason(resolved) });
      continue;
    }
    const plugin = resolved.plugin;
    const result = await runPlugin({
      pluginId: plugin.pluginId,
      version: plugin.version,
      kind: plugin.kind,
      manifest: plugin.manifest,
      artifact: plugin.artifact,
      checksum: plugin.checksum,
      files: input.archive.files,
      branch: input.archive.branch,
      headSha: input.archive.headSha,
      repo: input.repo,
      timeoutMs: input.timeoutMs,
    });
    if (!result.ok) {
      warnings.push({ builder: selection.id, error: `run failed (${result.failure}): ${result.reason}` });
      continue;
    }

    // The whole set or none of it: the first edge that anchors to no page, or
    // that fails the catalogue, refuses this plugin's edges and names why. The
    // other selections' edges are unaffected and still write.
    const mapped: CodeEdge[] = [];
    let refused = false;
    for (const edge of result.edges) {
      const page = await resolveSource(edge.source, input, pageTitle);
      if (page === null) {
        warnings.push({ builder: selection.id, error: `edge source "${edge.source}" resolves to no page` });
        refused = true;
        break;
      }
      const codeEdge: CodeEdge = {
        documentId: page.documentId,
        title: page.title,
        type: edge.type,
        target: edge.target,
        confidence: edge.confidence,
        snippet: edge.snippet,
      };
      const problem = codeEdgeProblem(codeEdge);
      if (problem !== null) {
        warnings.push({ builder: selection.id, error: problem });
        refused = true;
        break;
      }
      mapped.push(codeEdge);
    }
    if (!refused) edges.push(...mapped);
  }

  return { edges, warnings };
}
