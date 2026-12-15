import { normalizeEntityKey } from '@knowledge/contracts';
import { componentUsageEdges, type ResolvedDeclaration } from '../../components/component-match.js';
import { usageSnippet, type CodeEdge } from '../../graph/code-edge.js';
import type { BuilderInput, BuilderResult, ConnectorBuilder } from './builder.types.js';

/**
 * `knowledge.component-usage` — the builder every phase-4 connector already
 * runs, moved behind the host unchanged (#236, #1703).
 *
 * Its output is deliberately identical to the pre-5.2 writer's: `DEPENDS_ON
 * component:<key>` at confidence 1 from the page documenting a usage site, with
 * the usage files as the snippet. The refactor proves itself against the old
 * fixtures in `component-declarations.spec.ts`, so any drift here is a
 * behaviour change the phase promised not to make.
 *
 * Kept pure: no Prisma, no clock, no locale — the host owns all three.
 */
export const componentUsageBuilder: ConnectorBuilder = {
  id: 'knowledge.component-usage',
  build(input: BuilderInput): BuilderResult {
    const names = new Map(input.pages.map((page) => [page.componentKey, page.componentName]));
    // A page documenting a usage site is either a declaring page or the module
    // page that stands in for one, so the title lookup spans both.
    const titles = new Map<string, string>([
      ...input.pages.map((page) => [page.documentId, page.title] as const),
      ...input.modules.map((module) => [module.documentId, module.title] as const),
    ]);
    const declarations: ResolvedDeclaration[] = input.pages.map((page) => ({
      documentId: page.documentId,
      componentKey: page.componentKey,
      paths: page.paths,
      symbols: page.symbols,
    }));

    const edges: CodeEdge[] = [];
    for (const [documentId, byKey] of componentUsageEdges(declarations, input.imports, input.modules)) {
      const title = titles.get(documentId);
      // A usage site no live page documents is not a claim the graph can show.
      if (title === undefined) continue;
      for (const [componentKey, usages] of byKey) {
        edges.push({
          documentId,
          title,
          type: 'DEPENDS_ON',
          target: {
            // The page's own spelling, or this rebuild would relabel the vertex
            // the component page's DESCRIBES edge named.
            key: normalizeEntityKey(componentKey),
            type: 'component',
            name: names.get(componentKey) ?? componentKey,
          },
          confidence: 1,
          snippet: usageSnippet(usages),
        });
      }
    }
    return { edges, warnings: [] };
  },
};
