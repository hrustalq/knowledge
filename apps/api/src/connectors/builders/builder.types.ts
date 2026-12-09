import type { ConnectorBuilderId } from '@knowledge/contracts';
import type { ImportRow } from '../../components/component-match.js';
import type { CodeEdge } from '../../graph/code-edge.js';

/**
 * The contract between the builder host and one relation builder (#1703,
 * docs/features/91 § Relation builders).
 *
 * Deliberately smaller than what `ComponentsService` reads: a builder is
 * handed the pages that declare its connector, the connector's import index
 * and its module pages, and it answers edges. It never sees Prisma, a
 * connector token or another binding's declarations, so a builder cannot scan
 * the corpus — the candidate set is the declarations, and a mere mention never
 * becomes an input.
 */

/** A page that declares this connector's repository, with the title its edges are written under. */
export interface BuilderPage {
  documentId: string;
  title: string;
  /** `component:<name>`, canonically folded — the vertex the page describes. */
  componentKey: string;
  /** The component as the page spells it — the vertex's label, never folded. */
  componentName: string;
  paths: string[];
  symbols: string[];
}

/** A module page at the connector's head — what documents a file no declaration covers. */
export interface BuilderModule {
  /** The repo-relative directory the page covers; `''` is the repository root. */
  dir: string;
  documentId: string;
  title: string;
}

/** Everything one builder is run with. */
export interface BuilderInput {
  workspaceId: string;
  /** The binding the edges belong to — `projectId` is its pages' project. */
  connector: { id: string; projectId: string };
  /** The selection's stored `config`; parsed by the builder, not by the host. */
  config: Record<string, unknown>;
  /** Every page that declares this connector, archived pages already dropped. */
  pages: readonly BuilderPage[];
  /** The connector's import index — the facts `componentUsageEdges` reads. */
  imports: readonly ImportRow[];
  /** The connector's module pages, archived pages already dropped. */
  modules: readonly BuilderModule[];
}

/**
 * What a builder answers: the edges it asserts, and what it could not do.
 *
 * A warning is the builder's own words and rides the run's
 * `connector.warning.codebase.builderFailed` key with the host adding its id,
 * so a builder never formats a sentence a person reads in their language.
 */
export interface BuilderResult {
  edges: CodeEdge[];
  warnings: string[];
}

/** One implementation the host can run. The id is the catalogue's, not the implementation's own invention. */
export interface ConnectorBuilder {
  id: ConnectorBuilderId;
  build(input: BuilderInput): BuilderResult;
}
