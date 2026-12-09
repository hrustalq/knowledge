import { describe, expect, it } from 'vitest';
import { CONNECTOR_BUILDERS, type ConnectorBuilderSelection } from '@knowledge/contracts';
import type { CodeEdge } from '../src/graph/code-edge.js';
import { componentUsageBuilder } from '../src/connectors/builders/component-usage.builder.js';
import { BUILDER_IMPLEMENTATIONS, runBuilders, type RunBuildersInput } from '../src/connectors/builders/index.js';
import type { ConnectorBuilder } from '../src/connectors/builders/builder.types.js';

/**
 * The builder host (#1703): what `knowledge.component-usage` emits, how a
 * selection this image does not implement degrades, and that a builder's
 * invalid edge set is refused whole while the other builders still write.
 */

const POPOVER = {
  documentId: 'p-popover',
  title: 'Responsive popover',
  componentKey: 'component:popover',
  componentName: 'Popover',
  paths: ['web/ui/Popover.vue'],
  symbols: [],
};
const CARD = {
  documentId: 'p-card',
  title: 'Card',
  componentKey: 'component:card',
  componentName: 'Card',
  paths: ['web/ui/card/'],
  symbols: [],
};
const MODULES = [
  { dir: 'web', documentId: 'm-web', title: 'web' },
  { dir: 'web/pages', documentId: 'm-pages', title: 'Web pages' },
];
const row = (importerPath: string, importedPath: string, names: string[] = ['default']) => ({ importerPath, importedPath, names });

/** The pre-5.2 `componentUsageEdges` fixture, unchanged: the refactor has to reproduce it edge for edge. */
const IMPORTS = [
  row('web/pages/Doc.vue', 'web/ui/Popover.vue'),
  row('web/pages/List.vue', 'web/ui/Popover.vue'),
  row('web/ui/card/Card.vue', 'web/ui/Popover.vue'),
  row('web/main.ts', 'web/ui/Popover.vue'),
  row('web/pages/Doc.vue', 'web/ui/other.ts'),
];

function input(builders: ConnectorBuilderSelection[]): RunBuildersInput {
  return {
    workspaceId: 'w1',
    connector: { id: 'A', projectId: 'p1' },
    builders,
    pages: [POPOVER, CARD],
    imports: IMPORTS,
    modules: MODULES,
  };
}

const select = (id: ConnectorBuilderSelection['id'], config: Record<string, unknown> = {}): ConnectorBuilderSelection => ({
  id,
  version: 1,
  config,
});

const componentUsage = select('knowledge.component-usage');

/** The shipped registry plus a fake, so a case can drive a builder the image does not ship. */
const withBuilders = (...builders: ConnectorBuilder[]) =>
  new Map<string, ConnectorBuilder>([...BUILDER_IMPLEMENTATIONS, ...builders.map((b) => [b.id, b] as const)]);

describe('knowledge.component-usage', () => {
  it('emits today’s DEPENDS_ON component:<key> edges — same targets, confidence 1, same snippet', () => {
    const [run] = runBuilders(input([componentUsage]));
    expect(run.builder).toBe('knowledge.component-usage');
    expect(run.warnings).toEqual([]);
    expect(run.edges).toEqual([
      {
        documentId: 'm-pages',
        title: 'Web pages',
        type: 'DEPENDS_ON',
        target: { key: 'component:popover', type: 'component', name: 'Popover' },
        confidence: 1,
        snippet: 'web/pages/Doc.vue, web/pages/List.vue',
      },
      {
        documentId: 'p-card',
        title: 'Card',
        type: 'DEPENDS_ON',
        target: { key: 'component:popover', type: 'component', name: 'Popover' },
        confidence: 1,
        snippet: 'web/ui/card/Card.vue',
      },
      {
        documentId: 'm-web',
        title: 'web',
        type: 'DEPENDS_ON',
        target: { key: 'component:popover', type: 'component', name: 'Popover' },
        confidence: 1,
        snippet: 'web/main.ts',
      },
    ]);
  });

  it('folds the key but keeps the page’s spelling as the vertex name', () => {
    const mixed = { ...POPOVER, componentKey: 'Component:ResponsivePopover' };
    const [run] = runBuilders({ ...input([componentUsage]), pages: [mixed] });
    expect(run.edges[0].target).toEqual({ key: 'component:responsivepopover', type: 'component', name: 'Popover' });
  });
});

describe('runBuilders', () => {
  it('warns by id for a selection this image does not implement, never silently', () => {
    const [run] = runBuilders(input([select('knowledge.path-mentions')]));
    expect(run).toEqual({ builder: 'knowledge.path-mentions', edges: [], warnings: ['not implemented in this image'] });
  });

  it('stops at the selection the pipeline stored and keeps the stored order', () => {
    const runs = runBuilders(input([select('knowledge.path-mentions'), componentUsage]));
    expect(runs.map((r) => r.builder)).toEqual(['knowledge.path-mentions', 'knowledge.component-usage']);
    expect(runs[1].edges).toHaveLength(3);
  });

  it('refuses a builder’s whole set when one edge names an unknown type', () => {
    const good: CodeEdge = {
      documentId: 'p-popover',
      title: 'Responsive popover',
      type: 'RELATED_TO',
      target: { key: 'file:web/ui/Popover.vue', type: 'file', name: 'Popover.vue' },
      confidence: 0.8,
    };
    const unknown = { ...good, type: 'MENTIONS' } as unknown as CodeEdge;
    const writer: ConnectorBuilder = { id: 'knowledge.path-mentions', build: () => ({ edges: [good, unknown], warnings: [] }) };
    const runs = runBuilders(input([select('knowledge.path-mentions'), componentUsage]), withBuilders(writer));
    // The valid half of the same builder's set goes with it: no partial write.
    expect(runs[0].edges).toEqual([]);
    expect(runs[0].warnings).toEqual(['edge type "MENTIONS" is not in the relation catalogue']);
    // The other builder is unaffected.
    expect(runs[1].edges).toHaveLength(3);
  });

  it('refuses a target outside the code layer, naming the key', () => {
    const concept: CodeEdge = {
      documentId: 'p-popover',
      title: 'Responsive popover',
      type: 'RELATED_TO',
      target: { key: 'team:core', type: 'team', name: 'Core' },
      confidence: 0.8,
    };
    const writer: ConnectorBuilder = { id: 'knowledge.path-mentions', build: () => ({ edges: [concept], warnings: [] }) };
    const [run] = runBuilders(input([select('knowledge.path-mentions')]), withBuilders(writer));
    expect(run.edges).toEqual([]);
    expect(run.warnings).toEqual(['target "team:core" is not a code-layer entity']);
  });

  it('turns a builder that throws into a warning instead of losing the others', () => {
    const broken: ConnectorBuilder = {
      id: 'knowledge.symbol-mentions',
      build: () => {
        throw new Error('boom');
      },
    };
    const runs = runBuilders(input([select('knowledge.symbol-mentions'), componentUsage]), withBuilders(broken));
    expect(runs[0].edges).toEqual([]);
    expect(runs[0].warnings).toEqual(['build failed: boom']);
    expect(runs[1].edges).toHaveLength(3);
  });

  it('implements only catalogue ids, and every implementation is one', () => {
    const catalogue = new Set(CONNECTOR_BUILDERS.map((b) => b.id));
    for (const [id, builder] of BUILDER_IMPLEMENTATIONS) {
      expect(builder.id).toBe(id);
      expect(catalogue.has(id)).toBe(true);
    }
    expect(BUILDER_IMPLEMENTATIONS.get('knowledge.component-usage')).toBe(componentUsageBuilder);
  });
});
