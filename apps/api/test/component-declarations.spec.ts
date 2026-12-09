import { describe, expect, it, vi } from 'vitest';
import { renderTemplateFrontmatter } from '@knowledge/contracts';
import { readComponentFrontmatter } from '../src/common/frontmatter.js';
import {
  componentKeyFor,
  componentUsageEdges,
  coversFile,
  pathCovers,
  resolveDeclaration,
  usesSymbols,
} from '../src/components/component-match.js';
import { ComponentsService } from '../src/components/components.service.js';
import type { CodeEdge } from '../src/graph/code-edge.js';
import { extractFrontmatterFacts } from '../src/ingestion/relations.js';
import { parseTemplateSource } from '../src/templates/template-source.js';
import { BUILT_IN_TEMPLATES } from '../src/templates/built-in/index.js';
import { GraphService } from '../src/graph/graph.service.js';
import type { ArcadeClient } from '../src/graph/arcade.client.js';
import type { EntityAliasService } from '../src/graph/entity-alias.service.js';

/**
 * Component pages, phase 2 (#236): reading a `component:` block, resolving it
 * to a code connector — project-first since #1703 — which imports count as a
 * use, which pages document a usage site, the built-in template, the `code`
 * edge writer's per-connector scope, and what `record` tells its caller to
 * rebuild.
 */

describe('readComponentFrontmatter', () => {
  it('is null without a block, and lenient about the shape of one', () => {
    expect(readComponentFrontmatter({ title: 'x' })).toBeNull();
    expect(readComponentFrontmatter({ component: { paths: './src/a.ts', symbols: 'A', repository: ' o/r ' } })).toEqual({
      repository: 'o/r',
      paths: ['src/a.ts'],
      symbols: ['A'],
      name: null,
    });
  });

  it('drops blank and duplicate entries, and keeps a block that declares no path', () => {
    expect(readComponentFrontmatter({ Component: { repository: '', paths: ['', '/a.ts', 'a.ts'], name: 'A' } })).toEqual({
      repository: null,
      paths: ['a.ts'],
      symbols: [],
      name: 'A',
    });
    expect(readComponentFrontmatter({ component: 'x' })?.paths).toEqual([]);
  });
});

describe('path and symbol matching', () => {
  it('covers a file by its path, a directory above it, or a glob', () => {
    expect(pathCovers('src/a.ts', 'src/a.ts')).toBe(true);
    expect(pathCovers('src', 'src/x/a.ts')).toBe(true);
    expect(pathCovers('src/', 'src/a.ts')).toBe(true);
    expect(pathCovers('src', 'srcx/a.ts')).toBe(false);
    expect(pathCovers('src/*.ts', 'src/a.ts')).toBe(true);
    expect(pathCovers('src/*.ts', 'src/x/a.ts')).toBe(false);
    expect(pathCovers('src/**/*.vue', 'src/a.vue')).toBe(true);
    expect(pathCovers('src/**/*.vue', 'src/x/y/a.vue')).toBe(true);
    expect(pathCovers('src/a.ts', 'src/a.tsx')).toBe(false);
    expect(coversFile([], 'a.ts')).toBe(false);
  });

  it('counts a named, namespace or file-named default import as a use of a symbol, never a side-effect import', () => {
    expect(usesSymbols([], [], 'a.ts')).toBe(true);
    expect(usesSymbols(['HEALTH_FILTERS'], ['HEALTH_FILTERS', 'x'], 'core/index.ts')).toBe(true);
    expect(usesSymbols(['HEALTH_FILTERS'], ['other'], 'core/index.ts')).toBe(false);
    expect(usesSymbols(['HEALTH_FILTERS'], ['*'], 'core/index.ts')).toBe(true);
    expect(usesSymbols(['ResponsivePopover'], ['default'], 'ui/ResponsivePopover.vue')).toBe(true);
    expect(usesSymbols(['Other'], ['default'], 'ui/ResponsivePopover.vue')).toBe(false);
    expect(usesSymbols(['A'], [], 'a.ts')).toBe(false);
  });
});

describe('componentKeyFor', () => {
  const block = { repository: null, paths: ['a.ts'], symbols: [], name: null };
  it('takes component.name, then the DESCRIBES component relation, then the title — folded', () => {
    expect(componentKeyFor({ ...block, name: 'Responsive Popover' }, {}, 'T')).toEqual({
      key: 'component:responsive-popover',
      name: 'Responsive Popover',
    });
    const fm = { relations: [{ type: 'describes', target: 'component:ResponsivePopover' }] };
    expect(componentKeyFor(block, fm, 'T')).toEqual({ key: 'component:responsivepopover', name: 'ResponsivePopover' });
    expect(componentKeyFor(block, { relations: [{ type: 'DESCRIBES', target: 'service:x' }] }, 'Popover')).toEqual({
      key: 'component:popover',
      name: 'Popover',
    });
  });
});

describe('resolveDeclaration', () => {
  const one = [{ id: 'c1', repoUrl: 'https://github.com/Hrustalq/Knowledge.git', projectId: 'p1' }];
  const two = [...one, { id: 'c2', repoUrl: 'https://github.com/acme/web', projectId: 'p2' }];
  const paths = ['a.ts'];

  it('needs a path and a connector', () => {
    expect(resolveDeclaration({ repository: null, paths: [] }, one)).toEqual({ connectorId: null, warning: 'no-paths' });
    expect(resolveDeclaration({ repository: null, paths }, [])).toEqual({ connectorId: null, warning: 'no-connector' });
  });

  it('takes the only connector when the page names none, and refuses to guess between several', () => {
    expect(resolveDeclaration({ repository: null, paths }, one)).toEqual({ connectorId: 'c1', warning: null });
    expect(resolveDeclaration({ repository: null, paths }, two)).toEqual({ connectorId: null, warning: 'ambiguous-repository' });
  });

  it('matches owner/repo, a bare repo name or a URL, case-insensitively', () => {
    for (const repository of ['hrustalq/knowledge', 'knowledge', 'https://github.com/hrustalq/knowledge', 'github.com/HRUSTALQ/knowledge.git']) {
      expect(resolveDeclaration({ repository, paths }, two)).toEqual({ connectorId: 'c1', warning: null });
    }
  });

  it('warns on a repository no connector reads, and on one several do', () => {
    expect(resolveDeclaration({ repository: 'acme/api', paths }, two)).toEqual({ connectorId: null, warning: 'unknown-repository' });
    const same = [...one, { id: 'c3', repoUrl: 'https://github.com/hrustalq/knowledge', projectId: 'p3' }];
    expect(resolveDeclaration({ repository: 'hrustalq/knowledge', paths }, same)).toEqual({
      connectorId: null,
      warning: 'ambiguous-repository',
    });
  });

  it('prefers the connector of the page’s own project when one repository is linked twice', () => {
    // The oldest connector is listed first: the project decides, not the order.
    const linked = [
      { id: 'brand', repoUrl: 'https://github.com/acme/api', projectId: 'other' },
      { id: 'local', repoUrl: 'https://github.com/acme/api', projectId: 'p1' },
    ];
    expect(resolveDeclaration({ repository: 'acme/api', paths }, linked, 'p1')).toEqual({ connectorId: 'local', warning: null });
    // No connector in the page's project: the unique workspace match still wins.
    expect(resolveDeclaration({ repository: 'acme/api', paths }, [linked[0]], 'p1')).toEqual({ connectorId: 'brand', warning: null });
    // Two elsewhere remain ambiguous, and a page with no project keeps the old rule.
    expect(resolveDeclaration({ repository: 'acme/api', paths }, linked, 'p2')).toEqual({ connectorId: null, warning: 'ambiguous-repository' });
    expect(resolveDeclaration({ repository: 'acme/api', paths }, linked)).toEqual({ connectorId: null, warning: 'ambiguous-repository' });
  });

  it('never applies the project preference to a page that names no repository', () => {
    const linked = [
      { id: 'c1', repoUrl: 'https://github.com/acme/api', projectId: 'p1' },
      { id: 'c2', repoUrl: 'https://github.com/acme/web', projectId: 'p1' },
    ];
    expect(resolveDeclaration({ repository: null, paths }, linked, 'p1')).toEqual({ connectorId: null, warning: 'ambiguous-repository' });
  });
});

describe('componentUsageEdges', () => {
  const popover = { documentId: 'p-popover', componentKey: 'component:popover', paths: ['web/ui/Popover.vue'], symbols: [] };
  const card = { documentId: 'p-card', componentKey: 'component:card', paths: ['web/ui/card/'], symbols: [] };
  const modules = [
    { dir: 'web', documentId: 'm-web' },
    { dir: 'web/pages', documentId: 'm-pages' },
  ];
  const row = (importerPath: string, importedPath: string, names: string[] = ['default']) => ({ importerPath, importedPath, names });

  it('ties a usage site to the component pages covering it, else to its deepest module page', () => {
    const edges = componentUsageEdges(
      [popover, card],
      [
        row('web/pages/Doc.vue', 'web/ui/Popover.vue'),
        row('web/pages/List.vue', 'web/ui/Popover.vue'),
        row('web/ui/card/Card.vue', 'web/ui/Popover.vue'),
        row('web/main.ts', 'web/ui/Popover.vue'),
        row('web/pages/Doc.vue', 'web/ui/other.ts'),
      ],
      modules,
    );
    expect(Object.fromEntries([...edges].map(([page, byKey]) => [page, Object.fromEntries(byKey)]))).toEqual({
      'm-pages': { 'component:popover': ['web/pages/Doc.vue', 'web/pages/List.vue'] },
      'p-card': { 'component:popover': ['web/ui/card/Card.vue'] },
      'm-web': { 'component:popover': ['web/main.ts'] },
    });
  });

  it('ignores the component using itself, and never makes a page its own dependent', () => {
    const self = { ...card, documentId: 'p-card', paths: ['web/ui/card/', 'web/ui/Popover.vue'], componentKey: 'component:card' };
    const edges = componentUsageEdges([self], [row('web/ui/card/Card.vue', 'web/ui/Popover.vue')], modules);
    expect(edges.size).toBe(0);
    const covered = componentUsageEdges([popover, { ...card, paths: ['web/ui/'] }], [row('web/ui/X.vue', 'web/ui/Popover.vue')], modules);
    expect([...covered.keys()]).toEqual(['p-card']);
  });

  it('with symbols declared, a file importing the module but not the symbol is no usage', () => {
    const core = { documentId: 'p-core', componentKey: 'component:health', paths: ['contracts/core/index.ts'], symbols: ['HEALTH_FILTERS'] };
    const edges = componentUsageEdges(
      [core],
      [row('web/pages/A.vue', 'contracts/core/index.ts', ['HEALTH_FILTERS']), row('web/pages/B.vue', 'contracts/core/index.ts', ['Locale'])],
      modules,
    );
    expect(edges.get('m-pages')?.get('component:health')).toEqual(['web/pages/A.vue']);
  });
});

describe('the component template', () => {
  it.each(['en', 'ru'] as const)('(%s) renders a block the reader resolves, with a blank repository read as none', (locale) => {
    const parsed = parseTemplateSource(BUILT_IN_TEMPLATES.component.text[locale].source);
    const fm = renderTemplateFrontmatter(
      parsed.data,
      parsed.meta,
      { name: 'ResponsivePopover', path: 'apps/web/src/components/ResponsivePopover.vue' },
      { locale, title: 'Popover' },
    );
    const block = readComponentFrontmatter(fm)!;
    expect(block).toEqual({
      repository: null,
      paths: ['apps/web/src/components/ResponsivePopover.vue'],
      symbols: [],
      name: null,
    });
    expect(componentKeyFor(block, fm, 'Popover').key).toBe('component:responsivepopover');
    expect(extractFrontmatterFacts(fm)).toContainEqual({
      type: 'DESCRIBES',
      target: { key: 'component:responsivepopover', type: 'component', name: 'ResponsivePopover' },
    });
  });
});

type Command = { sql: string; params?: Record<string, unknown> };

describe('code edges', () => {
  function graph() {
    const commands: Command[] = [];
    const arcade = {
      query: vi.fn(async () => []),
      command: vi.fn(async (_lang: string, sql: string, params?: Record<string, unknown>) => {
        commands.push({ sql, params });
        return [];
      }),
    };
    const aliases = { resolveAll: vi.fn(async (_ws: string, keys: string[]) => keys) };
    return { graph: new GraphService(arcade as unknown as ArcadeClient, aliases as unknown as EntityAliasService), commands };
  }

  const edge = (over: Partial<CodeEdge> = {}): CodeEdge => ({
    documentId: 'd1',
    title: 'Pages',
    type: 'DEPENDS_ON',
    target: { key: 'component:popover', type: 'component', name: 'Popover' },
    confidence: 1,
    snippet: 'a.vue, b.vue',
    ...over,
  });
  const deletes = (commands: Command[]) => commands.filter((c) => c.sql.startsWith('DELETE'));
  const creates = (commands: Command[]) => commands.filter((c) => c.sql.startsWith('CREATE EDGE'));

  it('an author cannot write one: a frontmatter relation carries no extractor of its own', () => {
    const facts = extractFrontmatterFacts({
      relations: [{ type: 'DEPENDS_ON', target: 'component:popover', extractor: 'code' }],
    });
    expect(facts).toEqual([{ type: 'DEPENDS_ON', target: { key: 'component:popover', type: 'component', name: 'popover' } }]);
  });

  it('replaces one binding’s edges, stamps its connector and writes them document-level', async () => {
    const { graph: g, commands } = graph();
    await g.replaceCodeFacts({ workspaceId: 'w1', connectorId: 'A', edges: [edge()] });
    await g.replaceCodeFacts({ workspaceId: 'w1', connectorId: 'A', edges: [edge()] });

    expect(deletes(commands).map((c) => c.sql)).toEqual([
      "DELETE FROM DEPENDS_ON WHERE workspaceId = :workspaceId AND extractor = 'code' AND connectorId = :connectorId",
      "DELETE FROM DEPENDS_ON WHERE workspaceId = :workspaceId AND extractor = 'code' AND connectorId = :connectorId",
    ]);
    expect(deletes(commands)[0].params).toEqual({ workspaceId: 'w1', connectorId: 'A' });
    const writes = creates(commands);
    expect(writes).toHaveLength(2);
    expect(writes[0].sql).toContain('CREATE EDGE DEPENDS_ON');
    expect(writes[0].params).toMatchObject({
      documentId: 'd1',
      key: 'component:popover',
      revisionId: null,
      live: true,
      extractor: 'code',
      connectorId: 'A',
      snippet: 'a.vue, b.vue',
    });
    // The delete runs before the create each time, so the second call cannot stack a copy.
    const order = commands.map((c) => c.sql.split(' ')[0]);
    expect(order.lastIndexOf('DELETE')).toBeLessThan(order.lastIndexOf('CREATE'));
    // The vertex keeps the page's spelling.
    expect(commands.find((c) => c.sql.startsWith('UPDATE Entity'))?.params).toMatchObject({ name: 'Popover', entityType: 'component' });
  });

  it('sweeps only the rows no binding owns when it is given no connector', async () => {
    const { graph: g, commands } = graph();
    await g.replaceCodeFacts({ workspaceId: 'w1', connectorId: null, edges: [] });
    expect(deletes(commands).map((c) => c.sql)).toEqual([
      "DELETE FROM DEPENDS_ON WHERE workspaceId = :workspaceId AND extractor = 'code' AND connectorId IS NULL",
    ]);
    expect(deletes(commands)[0].params).toEqual({ workspaceId: 'w1' });
    expect(creates(commands)).toHaveLength(0);
  });

  it('leaves a sibling binding’s edges untouched, even when both read one repository', async () => {
    const { graph: g, commands } = graph();
    const edgeB = edge({ documentId: 'db', title: 'B page', target: { key: 'component:slider', type: 'component', name: 'Slider' } });
    await g.replaceCodeFacts({ workspaceId: 'w1', connectorId: 'B', edges: [edgeB] });
    const bWrite = creates(commands)[0];
    const bParams = structuredClone(bWrite.params);

    commands.length = 0;
    await g.replaceCodeFacts({ workspaceId: 'w1', connectorId: 'A', edges: [edge()] });

    // A's own delete names A and nothing else; no command of A's run mentions B.
    expect(deletes(commands)).toHaveLength(1);
    expect(deletes(commands)[0].sql).toBe(
      "DELETE FROM DEPENDS_ON WHERE workspaceId = :workspaceId AND extractor = 'code' AND connectorId = :connectorId",
    );
    expect(deletes(commands)[0].params).toEqual({ workspaceId: 'w1', connectorId: 'A' });
    expect(commands.some((c) => JSON.stringify(c.params ?? {}).includes('"connectorId":"B"'))).toBe(false);
    expect(creates(commands).map((c) => c.params?.connectorId)).toEqual(['A']);
    // B's edge as it was written is still exactly what B's rebuild produced.
    expect(bWrite.params).toEqual(bParams);
    expect(bWrite.params).toMatchObject({ connectorId: 'B', documentId: 'db', key: 'component:slider' });
  });

  it('refuses the whole set before deleting anything', async () => {
    const { graph: g, commands } = graph();
    const unknownType = { ...edge(), type: 'MENTIONS' } as unknown as CodeEdge;
    await expect(g.replaceCodeFacts({ workspaceId: 'w1', connectorId: 'A', edges: [edge(), unknownType] })).rejects.toThrow(
      /edge type "MENTIONS" is not in the relation catalogue/,
    );
    const conceptTarget = edge({ target: { key: 'team:core', type: 'team', name: 'Core' } });
    await expect(g.replaceCodeFacts({ workspaceId: 'w1', connectorId: 'A', edges: [edge(), conceptTarget] })).rejects.toThrow(
      /target "team:core" is not a code-layer entity/,
    );
    // No delete, no partial write: the binding's previous edges survive.
    expect(commands).toEqual([]);
  });
});

describe('ComponentsService.record', () => {
  const declaration = (over: Record<string, unknown> = {}) => ({
    documentId: 'd1',
    workspaceId: 'w1',
    revisionId: 'r1',
    componentKey: 'component:popover',
    componentName: 'Popover',
    repository: 'acme/api',
    connectorId: 'c2',
    paths: ['src/a.ts'],
    symbols: [],
    warning: null,
    missingPaths: [],
    ...over,
  });
  const frontmatter = { component: { repository: 'acme/api', paths: ['src/a.ts'] } };

  function service(opts: { before?: Record<string, unknown> | null; connectors?: Array<{ id: string; repoUrl: string; projectId: string }> }) {
    const upsert = vi.fn(async (_args: Record<string, unknown>) => undefined);
    const deleteMany = vi.fn(async (_args: Record<string, unknown>) => undefined);
    const prisma = {
      componentDeclaration: { findUnique: vi.fn(async () => opts.before ?? null), upsert, deleteMany },
      connector: {
        findMany: vi.fn(async () =>
          (opts.connectors ?? []).map((c) => ({ id: c.id, config: { repoUrl: c.repoUrl }, projectId: c.projectId })),
        ),
      },
    };
    return { svc: new ComponentsService(prisma as never, {} as never), upsert, deleteMany };
  }
  const record = (svc: ComponentsService, projectId = 'p1', fm: Record<string, unknown> = frontmatter) =>
    svc.record({ workspaceId: 'w1', documentId: 'd1', revisionId: 'r2', title: 'Popover', projectId, frontmatter: fm });

  it('answers the connector the declaration left and the one its project resolved it to', async () => {
    const { svc, upsert } = service({
      before: declaration(),
      connectors: [
        // The oldest is another project's binding; the page's own project wins.
        { id: 'c2', repoUrl: 'https://github.com/acme/api', projectId: 'other' },
        { id: 'c1', repoUrl: 'https://github.com/acme/api', projectId: 'p1' },
      ],
    });
    expect(await record(svc)).toEqual({ changed: true, connectorIds: ['c2', 'c1'] });
    expect(upsert.mock.calls[0][0]).toMatchObject({ update: { connectorId: 'c1', warning: null } });
  });

  it('answers only the old connector when the declaration stops resolving, and none when it never did', async () => {
    const moved = service({ before: declaration(), connectors: [{ id: 'c2', repoUrl: 'https://github.com/acme/api', projectId: 'p1' }] });
    expect(await record(moved.svc, 'p1', { component: { repository: 'acme/gone', paths: ['src/a.ts'] } })).toEqual({
      changed: true,
      connectorIds: ['c2'],
    });
    expect(moved.upsert.mock.calls[0][0]).toMatchObject({ update: { connectorId: null, warning: 'unknown-repository' } });

    const never = service({ before: null, connectors: [] });
    expect(await record(never.svc)).toEqual({ changed: true, connectorIds: [] });
    expect(never.upsert.mock.calls[0][0]).toMatchObject({ create: { connectorId: null, warning: 'no-connector' } });
  });

  it('answers no connector for a declaration that did not move', async () => {
    const { svc } = service({
      before: declaration({ connectorId: 'c1' }),
      connectors: [{ id: 'c1', repoUrl: 'https://github.com/acme/api', projectId: 'p1' }],
    });
    expect(await record(svc)).toEqual({ changed: false, connectorIds: [] });
  });

  it('answers the dropped connector when a page stops declaring, and nothing at all', async () => {
    const dropped = service({ before: declaration(), connectors: [] });
    expect(await record(dropped.svc, 'p1', {})).toEqual({ changed: true, connectorIds: ['c2'] });
    expect(dropped.deleteMany).toHaveBeenCalledWith({ where: { documentId: 'd1' } });

    const none = service({ before: null, connectors: [] });
    expect(await record(none.svc, 'p1', {})).toEqual({ changed: false, connectorIds: [] });
    expect(none.deleteMany).not.toHaveBeenCalled();
  });
});

describe('ComponentsService.rebuildConnector', () => {
  const connectors = [
    { id: 'A', config: { repoUrl: 'https://github.com/acme/api' }, pipeline: null, projectId: 'p1' },
    { id: 'B', config: { repoUrl: 'https://github.com/acme/api' }, pipeline: null, projectId: 'p2' },
  ];
  const declaration = (over: Record<string, unknown>) => ({
    workspaceId: 'w1',
    revisionId: 'r1',
    componentName: 'Widget',
    repository: 'acme/api',
    symbols: [],
    warning: null,
    missingPaths: [],
    ...over,
  });

  function service() {
    const writes: Array<{ workspaceId: string; connectorId: string | null; edges: CodeEdge[] }> = [];
    const graph = {
      replaceCodeFacts: vi.fn(async (input: { workspaceId: string; connectorId: string | null; edges: CodeEdge[] }) => {
        writes.push(structuredClone(input));
        return input.edges.length;
      }),
    };
    const prisma = {
      connector: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => connectors.find((c) => c.id === where.id) ?? null),
        findMany: vi.fn(async () => connectors),
      },
      componentDeclaration: {
        findMany: vi.fn(async () => [
          // Both pages declare the same repository; each project owns one binding.
          declaration({ documentId: 'dA', componentKey: 'component:widget', paths: ['src/widget/'], document: { projectId: 'p1' } }),
          declaration({ documentId: 'dB', componentKey: 'component:card', paths: ['src/card/'], document: { projectId: 'p2' } }),
        ]),
        update: vi.fn(async () => undefined),
      },
      codeFile: {
        findMany: vi.fn(async ({ where }: { where: { connectorId: string } }) => [
          { path: where.connectorId === 'A' ? 'src/widget/index.ts' : 'src/card/Card.vue' },
        ]),
      },
      codeImport: {
        findMany: vi.fn(async ({ where }: { where: { connectorId: string } }) => [
          where.connectorId === 'A'
            ? { importerPath: 'src/app/a.ts', importedPath: 'src/widget/index.ts', names: [] }
            : { importerPath: 'src/app/b.ts', importedPath: 'src/card/Card.vue', names: ['default'] },
        ]),
      },
      connectorLink: {
        findMany: vi.fn(async ({ where }: { where: { connectorId: string } }) => [
          { externalId: 'module:src/app', documentId: where.connectorId === 'A' ? 'm-app-a' : 'm-app-b' },
        ]),
      },
      document: {
        findMany: vi.fn(async () => [
          { id: 'm-app-a', title: 'App A' },
          { id: 'm-app-b', title: 'App B' },
          { id: 'dA', title: 'Widget' },
          { id: 'dB', title: 'Card' },
        ]),
      },
    };
    return { svc: new ComponentsService(prisma as never, graph as never), writes };
  }

  it('rebuilds only its own connector’s set, even when both bindings read one repository', async () => {
    const { svc, writes } = service();
    expect(await svc.rebuildConnector('B')).toEqual({ written: 1, warnings: [] });
    const bWrite = structuredClone(writes[0]);

    expect(await svc.rebuildConnector('A')).toEqual({ written: 1, warnings: [] });
    expect(writes).toHaveLength(2);
    expect(writes[0].connectorId).toBe('B');
    expect(writes[0].edges.map((e) => [e.documentId, e.target.key])).toEqual([['m-app-b', 'component:card']]);
    // A's write carries A's id, A's page and A's component — nothing of B's.
    expect(writes[1].connectorId).toBe('A');
    expect(writes[1].edges.map((e) => [e.documentId, e.target.key])).toEqual([['m-app-a', 'component:widget']]);
    expect(JSON.stringify(writes[1])).not.toContain('component:card');
    // B's edge set is exactly what B's own rebuild produced: A never rewrote it.
    expect(writes[0]).toEqual(bWrite);
  });
});
