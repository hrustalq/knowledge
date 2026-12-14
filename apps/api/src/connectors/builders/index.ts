import type { ConnectorBuilderId, ConnectorBuilderSelection } from '@knowledge/contracts';
import { errorText } from '@knowledge/utils/error-text';
import type { ImportRow } from '../../components/component-match.js';
import { codeEdgeProblem, type CodeEdge } from '../../graph/code-edge.js';
import type { BuilderFile, BuilderModule, BuilderPage, ConnectorBuilder } from './builder.types.js';
import { componentUsageBuilder } from './component-usage.builder.js';
import { pathMentionsBuilder } from './path-mentions.builder.js';
import { symbolMentionsBuilder } from './symbol-mentions.builder.js';

export type {
  BuilderFile,
  BuilderInput,
  BuilderModule,
  BuilderPage,
  BuilderResult,
  ConnectorBuilder,
} from './builder.types.js';

/**
 * The builder host (#1703, docs/features/91 § Relation builders).
 *
 * 5.1 shipped the catalogue; this is what runs a binding's selection of it.
 * Every selected id is looked up here and nowhere else, so an id the catalogue
 * knows but this image does not implement is a visible warning, never a silent
 * skip.
 *
 * The host also owns the one validation every edge passes: a builder's set is
 * refused whole (no partial write) when any edge names a type outside
 * `RELATION_EDGE_TYPES` or a target outside the code layer, and the reason
 * names the edge so an operator can fix the builder or its config.
 *
 * It dispatches by id, never by version: a selection's `version` is the
 * catalogue's promise about the builder's semantics, and edges carry no
 * version, so a bumped selection re-runs the same implementation and replaces
 * its own rows with the delete-then-write the writer already does.
 */

/**
 * The implementations this image ships. A `Map`, not an array, so a lookup
 * cannot match an id by prefix or by typo; the key is the catalogue's id and
 * the value's own `id` is asserted against it below.
 */
export const BUILDER_IMPLEMENTATIONS: ReadonlyMap<ConnectorBuilderId, ConnectorBuilder> = new Map([
  [componentUsageBuilder.id, componentUsageBuilder],
  [pathMentionsBuilder.id, pathMentionsBuilder],
  [symbolMentionsBuilder.id, symbolMentionsBuilder],
]);

/**
 * Whether a selection of `id` needs `BuilderPage.markdown` loaded. The caller
 * asks before it reads a single page body, so a selection of builders that do
 * not name it — every pre-phase-5 connector — keeps its zero storage reads.
 * An id this image does not implement reads as false; it is skipped anyway.
 */
export function builderNeedsPageText(id: string): boolean {
  const builder = BUILDER_IMPLEMENTATIONS.get(id as ConnectorBuilderId);
  return builder?.needsPageText === true;
}

/** One builder's outcome: its edges (empty when refused) and why it was skipped. */
export interface BuilderRun {
  /**
   * The selection's id — a built-in id, or a plugin ref's id when the
   * selection names one, so a warning can name what it skipped.
   */
  builder: string;
  edges: CodeEdge[];
  warnings: string[];
}

/**
 * One skipped builder in the shape the run's i18n key takes:
 * `connector.warning.codebase.builderFailed` interpolates `builder` and
 * `error`. The host returns reasons, never sentences — the caller knows the
 * connector's language and the host does not.
 */
export interface BuilderWarning {
  builder: string;
  error: string;
}

/** What the host is run with: the binding, its selection, and the facts every builder shares. */
export interface RunBuildersInput {
  workspaceId: string;
  connector: { id: string; projectId: string };
  /** The resolved selection, in stored order — the order the builders run in. */
  builders: readonly ConnectorBuilderSelection[];
  pages: readonly BuilderPage[];
  imports: readonly ImportRow[];
  modules: readonly BuilderModule[];
  files: readonly BuilderFile[];
}

/**
 * Run `input.builders` in stored order and answer one `BuilderRun` per
 * selection.
 *
 * A selection with no implementation, a builder that throws, and a result with
 * an invalid edge all degrade the same way: that builder contributes no edges
 * and one warning. The other builders still run and their edges still write —
 * one broken binding must not cost its workspace the rest of its graph.
 *
 * `implementations` is injectable for the specs: the registry is a module-level
 * map, and a case proving the refusal has to hand the host a builder that emits
 * a bad edge without editing the registry every other case reads.
 */
export function runBuilders(
  input: RunBuildersInput,
  implementations: ReadonlyMap<string, ConnectorBuilder> = BUILDER_IMPLEMENTATIONS,
): BuilderRun[] {
  return input.builders.map((selection) => {
    const builder = implementations.get(selection.id);
    if (!builder) return { builder: selection.id, edges: [], warnings: ['not implemented in this image'] };
    let result: ReturnType<ConnectorBuilder['build']>;
    try {
      result = builder.build({
        workspaceId: input.workspaceId,
        connector: input.connector,
        config: selection.config,
        pages: input.pages,
        imports: input.imports,
        modules: input.modules,
        files: input.files,
      });
    } catch (error) {
      return { builder: selection.id, edges: [], warnings: [`build failed: ${errorText(error)}`] };
    }
    for (const edge of result.edges) {
      const problem = codeEdgeProblem(edge);
      // The whole set, not the offending edge: a partial set is a graph the
      // next read cannot tell from a complete one.
      if (problem !== null) return { builder: selection.id, edges: [], warnings: [problem] };
    }
    return { builder: selection.id, edges: result.edges, warnings: result.warnings };
  });
}
