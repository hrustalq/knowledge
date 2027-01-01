import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CONNECTOR_PARSERS,
  pipelineFromConfig,
  type ConnectorParserSelection,
  type ConnectorPipelineResolution,
} from '@knowledge/contracts';

/**
 * The pipeline host and its five built-in parsers (#1696, docs/features/91).
 *
 * The golden fixture was captured on the base commit, with the pre-refactor
 * adapter still untouched; the refactored host must reproduce it byte-for-byte
 * for `pipeline = null` and for an explicit copy of the same parsers. The
 * archive download and `safeFetch` are the seams — everything above them runs
 * for real, tree-sitter included.
 *
 * A legacy resolution is completed with the changelog parser when the
 * repository's `.knowledge/wiki.yml` lists the section: `pipelineFromConfig`
 * cannot read the archive, and the golden fixture is exactly that case.
 */
vi.mock('../src/common/safe-fetch.js', () => ({ safeFetch: vi.fn() }));
vi.mock('../src/connectors/adapters/repo-archive.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/connectors/adapters/repo-archive.js')>();
  return { ...real, downloadRepoArchive: vi.fn(), downloadRepoArchiveAtTag: vi.fn() };
});

const { safeFetch } = await import('../src/common/safe-fetch.js');
const archive = await import('../src/connectors/adapters/repo-archive.js');
const { CodebaseAdapter } = await import('../src/connectors/adapters/codebase.adapter.js');
const { PipelineHost } = await import('../src/connectors/adapters/pipeline/pipeline.host.js');
const { RepoMapParser } = await import('../src/connectors/adapters/pipeline/repo-map.parser.js');
const { ApiSpecsParser } = await import('../src/connectors/adapters/pipeline/api-specs.parser.js');
const { TreeSitterService } = await import('../src/connectors/adapters/tree-sitter.service.js');
const { ConnectorSyncService } = await import('../src/connectors/connector-sync.service.js');
const mockFetch = vi.mocked(safeFetch);
const download = vi.mocked(archive.downloadRepoArchive);

type BuiltInParser = import('../src/connectors/adapters/pipeline/pipeline.types.js').BuiltInParser;
type Ctx = import('../src/connectors/adapters/connector.types.js').ConnectorContext;

{
  const { Test } = await import('@nestjs/testing');
  const { I18nJsonLoader, I18nModule } = await import('nestjs-i18n');
  const { I18nRegistry } = await import('../src/i18n/t.js');
  const moduleRef = await Test.createTestingModule({
    imports: [
      I18nModule.forRoot({
        fallbackLanguage: 'en',
        loader: I18nJsonLoader,
        loaderOptions: { path: join(import.meta.dirname, '../src/i18n'), watch: false },
      }),
    ],
    providers: [I18nRegistry],
  }).compile();
  await moduleRef.init();
}

const enc = new TextEncoder();
const files = (entries: Record<string, string>) =>
  new Map(Object.entries(entries).map(([path, text]) => [path, enc.encode(text)]));

/** The fixture decision 14 fixes — the same bytes the golden was captured over. */
const REPO: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'demo', private: true, dependencies: { lodash: '1' } }),
  'apps/api/package.json': JSON.stringify({ name: '@demo/api', dependencies: { '@demo/core': '1', express: '4' } }),
  'apps/api/src/main.ts':
    "import express from 'express';\nimport { UsersService } from './users.js';\nexport function bootstrap(): void {}\n",
  'apps/api/src/users.ts': 'export class UsersService {\n  find(): string { return "a"; }\n}\n',
  'packages/core/package.json': JSON.stringify({ name: '@demo/core', dependencies: { express: '4' } }),
  'packages/core/src/index.ts':
    'export interface Store { get(): string }\nexport function load(id: string): number { return 1; }\n',
  'openapi.yaml': ['openapi: 3.0.0', 'info:', '  title: Demo API', '  version: 1.0.0', 'paths: {}', ''].join('\n'),
  '.knowledge/wiki.yml': 'sections: [overview, architecture, modules, changelog]\n',
};

const golden = JSON.parse(
  readFileSync(join(import.meta.dirname, 'fixtures/codebase-pipeline.golden.json'), 'utf8'),
) as {
  config: Record<string, unknown>;
  units: Array<{ externalId: string; title: string; parentExternalId: string | null; version: string | undefined }>;
  markdown: Record<string, string>;
};

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

/** The same history the pre-refactor capture served: one tag and one conventional commit. */
function serveHistory() {
  mockFetch.mockImplementation(async (url: string | URL) => {
    const u = String(url);
    if (u.includes('/tags?')) return json([{ name: 'v1.0.0', commit: { sha: 'a'.repeat(40) } }]);
    if (u.includes('/search/issues')) return json({ items: [] });
    if (u.includes('/compare/')) {
      return json({
        total_commits: 1,
        commits: [
          {
            sha: '1'.repeat(40),
            commit: { message: 'feat(api): add the users list (#3)', committer: { date: '2026-10-02T00:00:00Z' } },
          },
        ],
        files: [{ filename: 'apps/api/src/users.ts' }],
      });
    }
    if (u.includes('/commits?')) {
      return json([
        {
          sha: '1'.repeat(40),
          commit: { message: 'feat(api): add the users list (#3)', committer: { date: '2026-10-02T00:00:00Z' } },
        },
      ]);
    }
    return new Response('not found', { status: 404 });
  });
}

function serveRepo(entries: Record<string, string> = REPO) {
  download.mockResolvedValue({
    files: files(entries),
    skipped: { oversize: 0, binary: 0 },
    branch: 'main',
    headSha: 'b'.repeat(40),
  });
  vi.mocked(archive.downloadRepoArchiveAtTag).mockImplementation(async (_ctx, tag) => ({
    files: files(entries),
    skipped: { oversize: 0, binary: 0 },
    branch: tag,
    headSha: null,
  }));
}

const chat = vi.fn(async () => 'prose that must not be written at effort low');

function values(): Record<string, unknown> {
  return {
    WIKI_MAX_EFFORT: 'medium',
    WIKI_DIAGRAM_MAX_NODES: 40,
    WIKI_HIGH_EFFORT_MAX_TOOL_CALLS: 5,
    CHANGELOG_MAX_RELEASES: 10,
    CHANGELOG_MAX_COMMITS_PER_RELEASE: 500,
  } as Record<string, unknown>;
}

const agents = {
  resolve: async () => ({ enabled: true, config: { enabled: true, maxToolCalls: 24 }, instructions: '', missing: [] }),
};

function adapter() {
  return new CodebaseAdapter(
    new TreeSitterService(),
    agents as never,
    { chat } as never,
    { assertWithinBudget: async () => undefined } as never,
    { get: (key: string) => values()[key] } as never,
  );
}

function host(parsers?: readonly BuiltInParser[]) {
  return new PipelineHost(
    new TreeSitterService(),
    agents as never,
    { chat } as never,
    { assertWithinBudget: async () => undefined } as never,
    { get: (key: string) => values()[key] } as never,
    parsers,
  );
}

function ctx(config: Record<string, unknown>, pipeline?: ConnectorPipelineResolution): Ctx {
  return {
    connectorId: 'c1',
    workspaceId: 'w1',
    config,
    pipeline: pipeline ?? { source: 'legacy', parsers: pipelineFromConfig(config).parsers },
    credential: null,
    onStage: async () => undefined,
    debug: () => undefined,
    allowPrivate: false,
    userId: 'u1',
    locale: 'en',
    warn: undefined as ((message: string) => void) | undefined,
  };
}

/** The explicit copy of the legacy selection: it carries the changelog parser the file drives. */
function explicitLegacy(config: Record<string, unknown>): ConnectorParserSelection[] {
  const parsers = [...pipelineFromConfig(config).parsers];
  const at = parsers.findIndex((parser) => parser.id === 'knowledge.api-specs');
  parsers.splice(at === -1 ? parsers.length : at, 0, { id: 'knowledge.changelog', version: 1, config: {} });
  return parsers;
}

async function snapshot(a: InstanceType<typeof CodebaseAdapter>, c: Ctx) {
  const units: Array<{ externalId: string; title: string; parentExternalId: string | null; version: string | undefined }> = [];
  const walk = async (parent: { externalId: string; title: string } | null) => {
    for await (const ref of a.children(c, parent)) {
      units.push({
        externalId: ref.externalId,
        title: ref.title,
        parentExternalId: ref.parentExternalId ?? null,
        version: ref.version,
      });
      if (ref.hasChildren) await walk(ref);
    }
  };
  await walk(null);

  const markdown: Record<string, string> = {};
  for (const unit of units) {
    const page = await a.fetch(c, { externalId: unit.externalId, title: unit.title });
    markdown[unit.externalId] = createHash('sha256').update(page.markdown, 'utf8').digest('hex');
  }
  return {
    config: c.config,
    units: [...units].sort((x, y) => x.externalId.localeCompare(y.externalId)),
    markdown: Object.fromEntries(Object.entries(markdown).sort(([x], [y]) => x.localeCompare(y))),
  };
}

beforeEach(() => {
  chat.mockClear();
  mockFetch.mockReset();
  download.mockReset();
  vi.mocked(archive.downloadRepoArchiveAtTag).mockReset();
});

describe('CodebaseAdapter through the pipeline host', () => {
  it('reproduces the pre-refactor golden for pipeline = null and for an explicit copy of the legacy parsers', async () => {
    serveRepo();
    serveHistory();

    expect(await snapshot(adapter(), ctx(golden.config))).toEqual(golden);
    expect(chat).not.toHaveBeenCalled();

    const explicit: ConnectorPipelineResolution = { source: 'explicit', parsers: explicitLegacy(golden.config) };
    expect(await snapshot(adapter(), ctx(golden.config, explicit))).toEqual(golden);
  });

  it('stages the overview, the modules and the specs only for repo-map + api-specs, and renders each', async () => {
    serveRepo();
    serveHistory();
    const config = { repoUrl: 'https://github.com/acme/demo', branch: 'main' };
    const pipeline: ConnectorPipelineResolution = {
      source: 'explicit',
      parsers: [
        { id: 'knowledge.repo-map', version: 1, config: {} },
        { id: 'knowledge.api-specs', version: 1, config: { globs: ['openapi.yaml'] } },
      ],
    };
    const a = adapter();
    const c = ctx(config, pipeline);

    const refs: Array<{ externalId: string; title: string }> = [];
    for await (const ref of a.list(c)) refs.push(ref);
    expect(refs.map((ref) => ref.externalId).sort()).toEqual([
      'module:apps/api',
      'module:packages/core',
      'overview',
      'spec:openapi.yaml',
    ]);
    expect(refs.some((ref) => ref.externalId.startsWith('wiki:') || ref.externalId.startsWith('changelog'))).toBe(false);

    for (const ref of refs) {
      const page = await a.fetch(c, ref);
      expect(page.ref.externalId).toBe(ref.externalId);
      expect(page.markdown.length).toBeGreaterThan(0);
    }
  });

  it('keeps the first parser’s unit and warns naming both when two parsers emit one externalId', async () => {
    serveRepo();
    const repoMap = CONNECTOR_PARSERS.find((parser) => parser.id === 'knowledge.repo-map')!;
    const wiki = CONNECTOR_PARSERS.find((parser) => parser.id === 'knowledge.wiki')!;
    const first: BuiltInParser = {
      info: repoMap,
      parse: async () => ({ units: [{ externalId: 'overview', title: 'first parser', version: 'v1' }], warnings: [] }),
      render: async (_run, ref) => ({ ref, title: ref.title, markdown: 'the first parser wrote this page', warnings: [] }),
    };
    const second: BuiltInParser = {
      info: wiki,
      parse: async () => ({ units: [{ externalId: 'overview', title: 'second parser', version: 'v2' }], warnings: [] }),
      render: async (_run, ref) => ({ ref, title: ref.title, markdown: 'the second parser wrote this page', warnings: [] }),
    };
    const pipeline: ConnectorPipelineResolution = {
      source: 'explicit',
      parsers: [
        { id: 'knowledge.repo-map', version: 1, config: {} },
        { id: 'knowledge.wiki', version: 1, config: {} },
      ],
    };
    const c = ctx({ repoUrl: 'https://github.com/acme/demo', branch: 'main' }, pipeline);
    const warnings: string[] = [];
    c.warn = (message) => warnings.push(message);

    const h = host([first, second]);
    const result = await h.units(c);
    expect(result.map((unit) => [unit.externalId, unit.title])).toEqual([['overview', 'first parser']]);
    expect(warnings.join('\n')).toContain('overview');
    expect(warnings.join('\n')).toContain('knowledge.repo-map');
    expect(warnings.join('\n')).toContain('knowledge.wiki');
    expect(warnings.join('\n')).toContain('the first parser');

    // The recorded owner is the first parser: its render is what `fetch` runs.
    const page = await h.fetch(c, { externalId: 'overview', title: 'first parser' });
    expect(page.markdown).toBe('the first parser wrote this page');
  });

  it('fails the run when the required repo map throws, and degrades an optional parser to a warning', async () => {
    serveRepo();
    const repoMap = CONNECTOR_PARSERS.find((parser) => parser.id === 'knowledge.repo-map')!;
    const wiki = CONNECTOR_PARSERS.find((parser) => parser.id === 'knowledge.wiki')!;
    const base = { repoUrl: 'https://github.com/acme/demo', branch: 'main' };

    const requiredPipeline: ConnectorPipelineResolution = {
      source: 'explicit',
      parsers: [{ id: 'knowledge.repo-map', version: 1, config: {} }],
    };
    const required = host([
      {
        info: repoMap,
        parse: async () => {
          throw new Error('repo map exploded');
        },
      },
    ]);
    await expect(required.units(ctx(base, requiredPipeline))).rejects.toThrow('repo map exploded');

    // A second host, so the failed plan of the first one cannot leak into this case.
    const optionalPipeline: ConnectorPipelineResolution = {
      source: 'explicit',
      parsers: [
        { id: 'knowledge.repo-map', version: 1, config: {} },
        { id: 'knowledge.wiki', version: 1, config: {} },
        { id: 'knowledge.api-specs', version: 1, config: { globs: ['openapi.yaml'] } },
      ],
    };
    const optional = host([
      new RepoMapParser(),
      {
        info: wiki,
        parse: async () => {
          throw new Error('wiki exploded');
        },
      },
      new ApiSpecsParser(),
    ]);
    const c = ctx(base, optionalPipeline);
    const warnings: string[] = [];
    c.warn = (message) => warnings.push(message);
    const refs = await optional.units(c);

    expect(refs.map((ref) => ref.externalId).sort()).toEqual([
      'module:apps/api',
      'module:packages/core',
      'overview',
      'spec:openapi.yaml',
    ]);
    expect(warnings.join('\n')).toContain('knowledge.wiki');
    expect(warnings.join('\n')).toContain('wiki exploded');
  });

  it('moves only the bumped parser’s versions — and the plan key — at selection version 2', async () => {
    serveRepo();
    serveHistory();
    const config = { ...golden.config };
    const v1 = explicitLegacy(config);
    // The route refuses a version the catalogue never shipped; the host does not
    // re-validate a stored selection, which is what lets this case drive one.
    const v2 = v1.map((parser) => (parser.id === 'knowledge.wiki' ? { ...parser, version: 2 } : parser));

    const before = Object.fromEntries((await host().units(ctx(config, { source: 'explicit', parsers: v1 }))).map((ref) => [ref.externalId, ref.version]));
    const after = Object.fromEntries((await host().units(ctx(config, { source: 'explicit', parsers: v2 }))).map((ref) => [ref.externalId, ref.version]));

    expect(before['wiki:architecture']).toBeTypeOf('string');
    expect(after['wiki:architecture']).toBeTypeOf('string');
    expect(after['wiki:architecture']).not.toBe(before['wiki:architecture']);
    for (const id of [
      'overview',
      'module:apps/api',
      'module:packages/core',
      'changelog',
      'changelog:unreleased',
      'changelog:tag:v1.0.0',
      'spec:openapi.yaml',
    ]) {
      expect(after[id]).toBe(before[id]);
    }

    const plain = await host().plan(ctx(config, { source: 'explicit', parsers: v1 }));
    const moved = await host().plan(ctx(config, { source: 'explicit', parsers: v2 }));
    expect(moved.key).not.toBe(plain.key);
  });

  it('keys one plan per context and per pipeline, and downloads once per context', async () => {
    serveRepo();
    const shared = { ...golden.config };
    const different: ConnectorPipelineResolution = {
      source: 'explicit',
      parsers: [
        { id: 'knowledge.repo-map', version: 1, config: {} },
        { id: 'knowledge.api-specs', version: 1, config: { globs: ['openapi.yaml'] } },
      ],
    };
    const one = ctx(shared);
    const two = ctx(shared, different);
    expect(one.config).toBe(two.config);

    const h = host();
    const first = await h.plan(one);
    const second = await h.plan(two);
    expect(first).not.toBe(second);
    expect(first.key).not.toBe(second.key);
    expect(download).toHaveBeenCalledTimes(2);

    // Two calls on one fresh context share the plan and the archive download.
    download.mockClear();
    const three = ctx(shared);
    const once = await h.plan(three);
    expect(await h.plan(three)).toBe(once);
    expect(download).toHaveBeenCalledTimes(1);
  });

  it('leaves the stored index alone when the resolved pipeline selects no knowledge.imports', async () => {
    const replace = vi.fn(async () => 1);
    const codeImports = vi.fn(async () => ({ headSha: null, edges: [], files: [] }));
    const updateMany = vi.fn();
    const service = new ConnectorSyncService(
      { connector: { updateMany } } as never,
      { get: () => 12 } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { replace } as never,
      {} as never,
      {} as never,
    );
    const row = {
      id: 'c1',
      workspaceId: 'w1',
      config: { repoUrl: 'https://github.com/acme/demo', branch: 'main' },
      pipeline: {
        version: 1,
        parsers: [
          { id: 'knowledge.repo-map', version: 1, config: {} },
          { id: 'knowledge.api-specs', version: 1, config: {} },
        ],
      },
    };
    const adapterView = { codeImports } as never;
    const indexCode = (
      service as unknown as {
        indexCode: (row: unknown, adapter: unknown, ctx: unknown, warnings: unknown[]) => Promise<void>;
      }
    ).indexCode.bind(service);

    await indexCode(row, adapterView, ctx({}), []);
    expect(updateMany).toHaveBeenCalledWith({ where: { id: 'c1' }, data: { codeIndexIssue: 'disabled' } });
    expect(codeImports).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();

    // The positive control: an imports parser selected reaches the store, so the
    // case above is the skip and not a service that never writes.
    await indexCode(
      {
        ...row,
        pipeline: {
          version: 1,
          parsers: [...row.pipeline.parsers, { id: 'knowledge.imports', version: 1, config: {} }],
        },
      },
      adapterView,
      ctx({}),
      [],
    );
    expect(codeImports).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledTimes(1);
  });
});
