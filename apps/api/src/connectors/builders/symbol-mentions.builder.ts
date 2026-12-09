import type { CodeEdge } from '../../graph/code-edge.js';
import { MENTION_CONFIDENCE, type BuilderInput, type BuilderPage, type BuilderResult, type ConnectorBuilder } from './builder.types.js';

/**
 * `knowledge.symbol-mentions` (#1708, docs/features/91 § Relation builders).
 *
 * A page that declares a repository and names an exported symbol gets
 * `RELATED_TO symbol:<name>`; when another page in this binding's candidate set
 * declares that symbol, the edge points at `component:<key>` instead — the
 * stronger, human-declared claim is already there, and this is what makes a
 * page that names `HEALTH_FILTERS` show up beside the page that documents it.
 *
 * No config: the export index is the whole filter. A name the mentioning page
 * declares itself is skipped — its own `DESCRIBES`/`DEPENDS_ON` edges already
 * say it, and a page never backlinks to itself (`docs/features/91`, decision 4).
 *
 * Kept pure: no Prisma, no clock, no locale — the host owns all three.
 */

/** Identifier tokens a page may name a symbol by: at least three characters. */
const IDENTIFIER = /[A-Za-z_$][A-Za-z0-9_$]{2,}/g;

/**
 * Words that are also exported names somewhere and say nothing as an edge: a
 * page writing "config" or "index" is discussing a concept, not that file's
 * export. `default` is on the list because it is not a name a reader writes.
 */
const GENERIC_NAMES = new Set(['default', 'index', 'main', 'app', 'utils', 'types', 'style', 'styles', 'config', 'helpers']);

/** The page a symbol mention points at when some page declares that symbol. */
interface SymbolOwner {
  documentId: string;
  componentKey: string;
  componentName: string;
}

/** Longest snippet an edge carries — the matched line is the evidence, its tail is not. */
const MAX_SNIPPET = 300;

export const symbolMentionsBuilder: ConnectorBuilder = {
  id: 'knowledge.symbol-mentions',
  needsPageText: true,
  build(input: BuilderInput): BuilderResult {
    const exported = exportedNames(input.files);
    const owners = symbolOwners(input.pages);
    const edges: CodeEdge[] = [];
    for (const page of input.pages) {
      // One edge per distinct name and per distinct declaring component.
      const symbols = new Set<string>();
      const components = new Set<string>();
      for (const line of page.markdown.split('\n')) {
        for (const match of line.matchAll(IDENTIFIER)) {
          const name = match[0];
          if (GENERIC_NAMES.has(name) || !exported.has(name)) continue;
          if (page.symbols.includes(name)) continue;
          const snippet = line.trim().slice(0, MAX_SNIPPET);
          const declaring = (owners.get(name) ?? []).filter((owner) => owner.documentId !== page.documentId);
          if (declaring.length === 0) {
            if (symbols.has(name)) continue;
            symbols.add(name);
            edges.push({
              documentId: page.documentId,
              title: page.title,
              type: 'RELATED_TO',
              target: { key: `symbol:${name}`, type: 'symbol', name },
              confidence: MENTION_CONFIDENCE,
              snippet,
            });
            continue;
          }
          for (const owner of declaring) {
            if (components.has(owner.componentKey)) continue;
            components.add(owner.componentKey);
            edges.push({
              documentId: page.documentId,
              title: page.title,
              type: 'RELATED_TO',
              target: { key: owner.componentKey, type: 'component', name: owner.componentName },
              confidence: MENTION_CONFIDENCE,
              snippet,
            });
          }
        }
      }
    }
    return { edges, warnings: [] };
  },
};

/** Every name some file at the head exports, minus the words a mention would never mean. */
function exportedNames(files: BuilderInput['files']): Set<string> {
  const names = new Set<string>();
  for (const file of files) {
    for (const name of file.exports) {
      if (!GENERIC_NAMES.has(name)) names.add(name);
    }
  }
  return names;
}

/** The pages that declare each symbol, in candidate order. */
function symbolOwners(pages: readonly BuilderPage[]): Map<string, SymbolOwner[]> {
  const owners = new Map<string, SymbolOwner[]>();
  for (const page of pages) {
    for (const name of page.symbols) {
      const list = owners.get(name) ?? [];
      list.push({ documentId: page.documentId, componentKey: page.componentKey, componentName: page.componentName });
      owners.set(name, list);
    }
  }
  return owners;
}
