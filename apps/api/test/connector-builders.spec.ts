import { describe, expect, it } from 'vitest';
import {
  CONNECTOR_BUILDERS,
  applyRepoPipeline,
  validateConnectorPipeline,
  type ConnectorBuilderSelection,
} from '@knowledge/contracts';
import { usageSites } from '../src/components/component-match.js';
import type { CodeEdge } from '../src/graph/code-edge.js';
import { componentUsageBuilder } from '../src/connectors/builders/component-usage.builder.js';
import {
  BUILDER_IMPLEMENTATIONS,
  builderNeedsPageText,
  runBuilders,
  type BuilderPage,
  type RunBuildersInput,
} from '../src/connectors/builders/index.js';
import { pathMentionsBuilder } from '../src/connectors/builders/path-mentions.builder.js';
import { symbolMentionsBuilder } from '../src/connectors/builders/symbol-mentions.builder.js';
import type { ConnectorBuilder } from '../src/connectors/builders/builder.types.js';

/**
 * The builder host and the three built-in builders (#1703, #1708): what
 * `knowledge.component-usage` emits, what the two mention builders claim — and
 * what they deliberately never claim — how a selection this image cannot run
 * degrades, and that a builder's invalid edge set is refused whole.
 */

const POPOVER: BuilderPage = {
  documentId: 'p-popover',
  title: 'Responsive popover',
  componentKey: 'component:popover',
  componentName: 'Popover',
  paths: ['web/ui/Popover.vue'],
  symbols: [],
  markdown: '',
};
const CARD: BuilderPage = {
  documentId: 'p-card',
  title: 'Card',
  componentKey: 'component:card',
  componentName: 'Card',
  paths: ['web/ui/card/'],
  symbols: [],
  markdown: '',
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

const page = (over: Partial<BuilderPage>): BuilderPage => ({
  documentId: 'p-doc',
  title: 'Doc',
  componentKey: 'component:doc',
  componentName: 'Doc',
  paths: [],
  symbols: [],
  markdown: '',
  ...over,
});

function input(builders: ConnectorBuilderSelection[], over: Partial<RunBuildersInput> = {}): RunBuildersInput {
  return {
    workspaceId: 'w1',
    connector: { id: 'A', projectId: 'p1' },
    builders,
    pages: [POPOVER, CARD],
    imports: IMPORTS,
    modules: MODULES,
    files: [],
    ...over,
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

/** Only the usage builder, so selecting a mention builder is the "this image cannot run it" case. */
const onlyUsage = new Map<string, ConnectorBuilder>([[componentUsageBuilder.id, componentUsageBuilder]]);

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

describe('knowledge.path-mentions', () => {
  const DOC = page({
    documentId: 'p-doc',
    title: 'Billing flow',
    paths: ['src/own.ts'],
    markdown: [
      'The flow starts in `src/a/one.ts` and ends in `src/a/two.ts`.',
      'It mentions `src/a/one.ts` again, which must not duplicate the edge.',
      '',
      'A path outside the head: `src/a/gone.ts`. A bare name: `one.ts`.',
      'Its own declared file: `src/own.ts`. A directory: `src/a/`.',
    ].join('\n'),
  });
  const FILES = [{ path: 'src/a/one.ts', exports: [] }, { path: 'src/a/two.ts', exports: [] }, { path: 'src/own.ts', exports: [] }];

  it('emits one RELATED_TO file:<path> per distinct path, at confidence 0.6, with the matched line', () => {
    const [run] = runBuilders(input([select('knowledge.path-mentions')], { pages: [DOC], files: FILES }));
    expect(run.warnings).toEqual([]);
    expect(run.edges).toEqual([
      {
        documentId: 'p-doc',
        title: 'Billing flow',
        type: 'RELATED_TO',
        target: { key: 'file:src/a/one.ts', type: 'file', name: 'src/a/one.ts' },
        confidence: 0.6,
        snippet: 'The flow starts in `src/a/one.ts` and ends in `src/a/two.ts`.',
      },
      {
        documentId: 'p-doc',
        title: 'Billing flow',
        type: 'RELATED_TO',
        target: { key: 'file:src/a/two.ts', type: 'file', name: 'src/a/two.ts' },
        confidence: 0.6,
        snippet: 'The flow starts in `src/a/one.ts` and ends in `src/a/two.ts`.',
      },
    ]);
  });

  it('strips a leading ./ and keeps the head’s own spelling as the target', () => {
    const dotted = page({ markdown: 'See `./src/a/one.ts`.' });
    const [run] = runBuilders(input([select('knowledge.path-mentions')], { pages: [dotted], files: FILES }));
    expect(run.edges.map((e) => e.target)).toEqual([{ key: 'file:src/a/one.ts', type: 'file', name: 'src/a/one.ts' }]);
  });

  it('honours minSegments and ignore, as the form’s text or as an array', () => {
    const files = [
      { path: 'src/a/b.ts', exports: [] },
      { path: 'src/a/generated/schema.ts', exports: [] },
      { path: 'src/a/deep/c.ts', exports: [] },
    ];
    const body = page({ markdown: 'Names `src/a/b.ts`, `src/a/generated/schema.ts` and `src/a/deep/c.ts`.' });
    const keys = (config: Record<string, unknown>) =>
      runBuilders(input([select('knowledge.path-mentions', config)], { pages: [body], files }))[0].edges.map((e) => e.target.key);

    expect(keys({ ignore: '**/generated/**' })).toEqual(['file:src/a/b.ts', 'file:src/a/deep/c.ts']);
    expect(keys({ ignore: ['**/generated/**'] })).toEqual(['file:src/a/b.ts', 'file:src/a/deep/c.ts']);
    expect(keys({ ignore: 'nope/**, **/generated/**' })).toEqual(['file:src/a/b.ts', 'file:src/a/deep/c.ts']);
    expect(keys({ minSegments: 4 })).toEqual(['file:src/a/generated/schema.ts', 'file:src/a/deep/c.ts']);
    expect(keys({ minSegments: 3, ignore: '**/generated/**' })).toEqual(['file:src/a/b.ts', 'file:src/a/deep/c.ts']);
  });

  it('trims the snippet to the matched line, capped at 300 characters', () => {
    const long = 'x'.repeat(400);
    const body = page({ markdown: `${long} src/a/one.ts\n` });
    const [run] = runBuilders(input([select('knowledge.path-mentions')], { pages: [body], files: FILES }));
    const snippet = run.edges[0].snippet ?? '';
    expect(snippet).toHaveLength(300);
    expect(snippet.startsWith('x'.repeat(300))).toBe(true);
  });

  it('refuses a malformed config, and the host turns it into a warning naming the builder', () => {
    for (const minSegments of [0, 9, 1.5, '2', null]) {
      const [run] = runBuilders(input([select('knowledge.path-mentions', { minSegments })], { pages: [DOC], files: FILES }));
      expect(run.edges).toEqual([]);
      expect(run.warnings).toEqual(['build failed: minSegments must be an integer between 1 and 8']);
    }
    for (const ignore of [42, [1], { a: 1 }]) {
      const [run] = runBuilders(input([select('knowledge.path-mentions', { ignore })], { pages: [DOC], files: FILES }));
      expect(run.edges).toEqual([]);
      expect(run.warnings).toEqual(['build failed: ignore must be a comma- or newline-separated string, or an array of globs']);
    }
  });
});

describe('knowledge.symbol-mentions', () => {
  const FILES = [{ path: 'src/core/index.ts', exports: ['HEALTH_FILTERS', 'Locale'] }];
  const DOC = page({
    markdown: ['The list comes from `HEALTH_FILTERS`, which `HEALTH_FILTERS` also names.', 'A local helper: `formatThing`.'].join('\n'),
  });

  it('emits one RELATED_TO symbol:<name> per distinct exported name the page names', () => {
    const [run] = runBuilders(input([select('knowledge.symbol-mentions')], { pages: [DOC], files: FILES }));
    expect(run.warnings).toEqual([]);
    expect(run.edges).toEqual([
      {
        documentId: 'p-doc',
        title: 'Doc',
        type: 'RELATED_TO',
        target: { key: 'symbol:HEALTH_FILTERS', type: 'symbol', name: 'HEALTH_FILTERS' },
        confidence: 0.6,
        snippet: 'The list comes from `HEALTH_FILTERS`, which `HEALTH_FILTERS` also names.',
      },
    ]);
  });

  it('points at the component a candidate page declares, once per distinct component', () => {
    const health = page({
      documentId: 'p-health',
      title: 'Health filters',
      componentKey: 'component:health',
      componentName: 'HealthFilters',
      paths: ['src/core/index.ts'],
      symbols: ['HEALTH_FILTERS', 'Locale'],
    });
    const [run] = runBuilders(
      input([select('knowledge.symbol-mentions')], { pages: [health, DOC], files: FILES }),
    );
    expect(run.edges).toEqual([
      {
        documentId: 'p-doc',
        title: 'Doc',
        type: 'RELATED_TO',
        target: { key: 'component:health', type: 'component', name: 'HealthFilters' },
        confidence: 0.6,
        snippet: 'The list comes from `HEALTH_FILTERS`, which `HEALTH_FILTERS` also names.',
      },
    ]);
  });

  it('skips a name no file exports, a generic word, and a symbol the mentioning page declares itself', () => {
    const own = page({ symbols: ['Locale'], markdown: '`Locale` and `config` and `nothingHere`, plus `Locale` again.' });
    // `config` is exported by this file so the generic-word filter, not the
    // export index, is what drops it; `Locale` is exported but this page
    // declares it; `nothingHere` is exported nowhere.
    const files = [{ path: 'src/core/index.ts', exports: [...FILES[0].exports, 'config'] }];
    const [run] = runBuilders(input([select('knowledge.symbol-mentions')], { pages: [own], files }));
    expect(run.edges).toEqual([]);
  });

  it('drops `default` even when a file lists it', () => {
    const files = [{ path: 'src/app.ts', exports: ['default', 'Registry'] }];
    const doc = page({ markdown: 'The default export and `Registry`.' });
    const [run] = runBuilders(input([select('knowledge.symbol-mentions')], { pages: [doc], files }));
    expect(run.edges.map((e) => e.target.key)).toEqual(['symbol:Registry']);
  });
});

describe('never a usage claim', () => {
  it('emits RELATED_TO only, and the usage answer over the same imports gains no site', () => {
    const doc = page({
      documentId: 'p-widget',
      paths: ['src/other.ts'],
      markdown: 'The widget is `src/widget/index.ts` and it exports `Widget`.',
    });
    const files = [{ path: 'src/widget/index.ts', exports: ['Widget'] }];
    const imports = [row('src/app/a.ts', 'src/widget/index.ts', ['Widget'])];
    const runs = runBuilders(
      input([select('knowledge.path-mentions'), select('knowledge.symbol-mentions')], {
        pages: [doc],
        files,
        imports,
      }),
    );
    // Both builders spoke, and both spoke only in RELATED_TO.
    expect(runs.map((r) => r.edges.length)).toEqual([1, 1]);
    expect(runs.flatMap((r) => r.edges).map((e) => e.type)).toEqual(['RELATED_TO', 'RELATED_TO']);
    expect(runs.flatMap((r) => r.edges).map((e) => e.target.key)).toEqual(['file:src/widget/index.ts', 'symbol:Widget']);
    // The usage sites are exactly the import-derived ones: the page that names
    // the file is not a site, and a mention wrote no `code_imports` row.
    expect(usageSites(['src/widget/index.ts'], [], imports).map((site) => site.path)).toEqual(['src/app/a.ts']);
  });
});

describe('runBuilders', () => {
  it('warns by id for a selection this image does not implement, never silently', () => {
    const [run] = runBuilders(input([select('knowledge.symbol-mentions')]), onlyUsage);
    expect(run).toEqual({ builder: 'knowledge.symbol-mentions', edges: [], warnings: ['not implemented in this image'] });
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

  it('implements every catalogue id, and every implementation is one', () => {
    const catalogue = new Set(CONNECTOR_BUILDERS.map((b) => b.id));
    expect([...BUILDER_IMPLEMENTATIONS.keys()].sort()).toEqual([...catalogue].sort());
    for (const [id, builder] of BUILDER_IMPLEMENTATIONS) {
      expect(builder.id).toBe(id);
    }
    expect(BUILDER_IMPLEMENTATIONS.get('knowledge.component-usage')).toBe(componentUsageBuilder);
    expect(BUILDER_IMPLEMENTATIONS.get('knowledge.path-mentions')).toBe(pathMentionsBuilder);
    expect(BUILDER_IMPLEMENTATIONS.get('knowledge.symbol-mentions')).toBe(symbolMentionsBuilder);
  });

  it('loads page text for the mention builders only', () => {
    expect(builderNeedsPageText('knowledge.component-usage')).toBe(false);
    expect(builderNeedsPageText('knowledge.path-mentions')).toBe(true);
    expect(builderNeedsPageText('knowledge.symbol-mentions')).toBe(true);
    expect(builderNeedsPageText('knowledge.not-a-builder')).toBe(false);
  });
});

describe('a bumped selection', () => {
  const FILES = [{ path: 'src/a/one.ts', exports: ['Widget'] }];
  const DOC = page({ markdown: 'Names `src/a/one.ts` and `Widget`.' });
  const bumped: ConnectorBuilderSelection = { id: 'knowledge.path-mentions', version: 2, config: {} };

  it('runs the same implementation and stacks no second copy over two rebuilds', () => {
    const base = runBuilders(input([select('knowledge.path-mentions'), componentUsage], { pages: [DOC], files: FILES }));
    // A version the catalogue never shipped passes the host's lookup by id —
    // reaching it needs the stored-pipeline validator to be bypassed, which is
    // what this call does.
    const first = runBuilders(input([bumped, componentUsage], { pages: [DOC], files: FILES }));
    const second = runBuilders(input([bumped, componentUsage], { pages: [DOC], files: FILES }));
    expect(first[0].edges).toEqual(base[0].edges);
    expect(second[0].edges).toEqual(first[0].edges);
    expect(second[0].edges).toHaveLength(1);
    // The sibling's edges are byte-identical to the ones it produced before the bump.
    expect(first[1].edges).toEqual(base[1].edges);
  });

  it('is still refused by the stored pipeline’s validator', () => {
    const refused = validateConnectorPipeline({
      version: 1,
      parsers: [{ id: 'knowledge.repo-map', version: 1, config: {} }],
      builders: [{ id: 'knowledge.path-mentions', version: 2, config: {} }],
    });
    expect(refused).toEqual({ ok: false, reason: 'pipeline-unknown-builder-version:knowledge.path-mentions@2' });
  });
});

// `.knowledge/pipeline.yml` narrows a stored builder list (#1735): the list the
// rebuild runs is `applyRepoPipeline`'s answer, so what the host runs is what the
// narrowing left — with the file's config under the connector's.
describe('a builder list narrowed by the repository file (#1735)', () => {
  const FILES = [{ path: 'src/a/one.ts', exports: ['Widget'] }];
  const DOC = page({ markdown: 'Names `src/a/one.ts` and `Widget`.' });
  const base: ConnectorBuilderSelection[] = [
    select('knowledge.component-usage'),
    { id: 'knowledge.path-mentions', version: 1, config: { minSegments: 4 } },
  ];
  const narrow = (file: Parameters<typeof applyRepoPipeline>[1]) =>
    applyRepoPipeline({ parsers: [], builders: base }, file, { pipelineSource: 'connector' }).builders;

  it('runs only the builders the file leaves, and disables the ones it omits', () => {
    const narrowed = narrow({ builders: [{ id: 'knowledge.path-mentions' }] });
    expect(narrowed.map((b) => b.id)).toEqual(['knowledge.path-mentions']);
    const runs = runBuilders(input(narrowed, { pages: [DOC], files: FILES }));
    expect(runs.map((run) => run.builder)).toEqual(['knowledge.path-mentions']);
    expect(runs[0]!.edges).toEqual([]);
  });

  it('lets the file fill a config field the connector left unset, the connector’s own value still winning', () => {
    // The connector demands 4 segments; the file asks for 2 — the connector's wins,
    // so `src/a/one.ts` (three segments) still falls short.
    const kept = narrow({ builders: [{ id: 'knowledge.path-mentions', config: { minSegments: 2 } }] });
    expect(kept).toEqual([
      { id: 'knowledge.path-mentions', version: 1, config: { minSegments: 4 } },
    ]);
    expect(runBuilders(input(kept, { pages: [DOC], files: FILES }))[0]!.edges).toEqual([]);

    // With no connector value the file's own setting applies.
    const unset: ConnectorBuilderSelection[] = [
      { id: 'knowledge.path-mentions', version: 1, config: {} },
    ];
    const filled = applyRepoPipeline(
      { parsers: [], builders: unset },
      { builders: [{ id: 'knowledge.path-mentions', config: { minSegments: 3 } }] },
      { pipelineSource: 'connector' },
    ).builders;
    expect(filled).toEqual([{ id: 'knowledge.path-mentions', version: 1, config: { minSegments: 3 } }]);
    expect(runBuilders(input(filled, { pages: [DOC], files: FILES }))[0]!.edges).toHaveLength(1);
  });
});
