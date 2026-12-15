import { RELATION_EDGE_TYPES, entityLayerFor, type RelationEdgeType } from '@knowledge/contracts';

/**
 * One edge a relation builder asserts for its binding (#1703, docs/features/91
 * § Relation builders).
 *
 * The builder host and the graph writer share this shape rather than the
 * writer's `FactInput`: a builder never names an extractor, a liveness flag or
 * a revision, and it must not be able to. Everything that is not the builder's
 * claim — `extractor: 'code'`, `live: true`, the connector's provenance — is
 * stamped by `GraphService.replaceCodeFacts`, which is the one place a code
 * edge is written.
 */
export interface CodeEdge {
  /** The page the edge starts at — a declaring page or one documenting a usage site. */
  documentId: string;
  /** That page's title, so the writer can put the vertex in place without a second read. */
  title: string;
  type: RelationEdgeType;
  /** The entity the edge points at, already canonical: `component:<key>`, `file:<path>`, … */
  target: { key: string; type: string; name: string };
  confidence: number;
  /** The provenance a person reads instead of opening the page: the usage files, a matched path, a symbol. */
  snippet?: string;
}

/**
 * Why this edge may not reach the graph, or null when it may.
 *
 * The one predicate every code-edge write runs — the builder host before it
 * hands a builder's set to the writer, and the writer again before its own
 * destructive step (its `createRelationEdge` asserts stay the last line of
 * defence). Two rules, both from the graph's own closed sets: a type is
 * interpolated into SQL, so it must be a `RELATION_EDGE_TYPES` member, and a
 * target prefix the layer map does not know resolves to the `concept` layer,
 * which is every entity the code pages never show.
 *
 * Returns the reason, never throws: a builder's set is refused whole and the
 * caller turns the reason into a warning naming the builder.
 */
export function codeEdgeProblem(edge: { type: string; target: { key: string } }): string | null {
  if (!(RELATION_EDGE_TYPES as readonly string[]).includes(edge.type)) {
    return `edge type "${edge.type}" is not in the relation catalogue`;
  }
  if (entityLayerFor(edge.target.key) === 'concept') {
    return `target "${edge.target.key}" is not a code-layer entity`;
  }
  return null;
}

/** A code edge's provenance: the usage files, cut at a whole path. */
export function usageSnippet(usages: readonly string[], max = 1000): string {
  const shown: string[] = [];
  let used = 0;
  for (const path of usages) {
    if (shown.length > 0 && used + path.length + 2 > max) break;
    shown.push(path);
    used += path.length + 2;
  }
  const rest = usages.length - shown.length;
  return rest > 0 ? `${shown.join(', ')} and ${rest} more` : shown.join(', ');
}
