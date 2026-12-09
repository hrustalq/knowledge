import { describe, expect, it, vi } from 'vitest';
import { GraphService } from '../src/graph/graph.service.js';
import { UNFILTERED } from '../src/common/document-acl.js';
import type { ArcadeClient } from '../src/graph/arcade.client.js';
import type { EntityAliasService } from '../src/graph/entity-alias.service.js';
import { IngestionProcessor } from '../src/ingestion/ingestion.processor.js';

/**
 * #83 — only the live projection (the indexed head of each page's default
 * branch) may be served by workspace-wide reads. Older revisions and unmerged
 * branches keep their chunks and edges for the MR diff and the facts history,
 * but must not reach search, the tag filter, the graph or an agent.
 */

const WS = 'ws-1';
const DOC = 'doc-1';

/**
 * A stand-in for ArcadeDB that holds rows per type and honours exactly one
 * predicate: the live filter. That is the point — a read that forgets to ask
 * for it gets every revision back, which is what dev did before #83.
 */
function fakeArcade(tables: Record<string, Array<Record<string, unknown>>>) {
  const commands: Array<{ sql: string; params?: Record<string, unknown> }> = [];
  const typeOf = (sql: string) => /FROM\s+(\w+)/i.exec(sql)?.[1] ?? '';
  const arcade = {
    query: vi.fn(async (_lang: string, sql: string) => {
      const rows = tables[typeOf(sql)] ?? [];
      return /\(live IS NULL OR live = true\)/.test(sql) ? rows.filter((r) => r.live !== false) : rows;
    }),
    command: vi.fn(async (_lang: string, sql: string, params?: Record<string, unknown>) => {
      commands.push({ sql, params });
      return [];
    }),
  };
  return { arcade, commands };
}

function graphWith(tables: Record<string, Array<Record<string, unknown>>>) {
  const { arcade, commands } = fakeArcade(tables);
  const aliases = { resolveAll: vi.fn(async (_ws: string, keys: string[]) => keys) };
  const graph = new GraphService(arcade as unknown as ArcadeClient, aliases as unknown as EntityAliasService);
  return { graph, arcade, commands };
}

const emb = [1, 0, 0];
const chunk = (revisionId: string, live: boolean | undefined, text: string) => ({
  chunkId: `${revisionId}:0`,
  documentId: DOC,
  revisionId,
  text,
  headingPath: [],
  embedding: emb,
  ...(live === undefined ? {} : { live }),
});

describe('GraphService reads serve the live projection only (#83)', () => {
  it('searchChunks does not return a removed sentence from an older revision', async () => {
    const { graph } = graphWith({
      Chunk: [chunk('r1', false, 'Alpha unique-token-zebra'), chunk('r2', true, 'Alpha')],
    });
    const hits = await graph.searchChunks(WS, emb, 10, UNFILTERED);
    expect(hits.map((h) => h.revisionId)).toEqual(['r2']);
  });

  it('searchChunks does not return an unmerged branch draft', async () => {
    const { graph } = graphWith({
      Chunk: [chunk('main-head', true, 'Alpha'), chunk('feature-x', false, 'beta-draft-token')],
    });
    const hits = await graph.searchChunks(WS, emb, 10, UNFILTERED);
    expect(hits.some((h) => h.text.includes('beta-draft-token'))).toBe(false);
  });

  it('rows written before the flag existed stay visible until the backfill', async () => {
    const { graph } = graphWith({ Chunk: [chunk('legacy', undefined, 'old but only copy')] });
    expect(await graph.searchChunks(WS, emb, 10, UNFILTERED)).toHaveLength(1);
  });

  it('the tag filter drops a page whose tag was removed', async () => {
    const { graph } = graphWith({
      TAGGED_WITH: [{ documentId: DOC, targetKey: 'tag:legacy', live: false }],
    });
    expect([...(await graph.getDocumentIdsByTags(WS, ['tag:legacy'], UNFILTERED))]).toEqual([]);
  });

  it('the workspace relation graph drops edges of a retired revision', async () => {
    const { graph } = graphWith({
      DEPENDS_ON: [
        { documentId: DOC, targetKey: 'service:old', extractor: 'frontmatter', confidence: 1, live: false },
        { documentId: DOC, targetKey: 'service:new', extractor: 'frontmatter', confidence: 1, live: true },
      ],
      Document: [{ documentId: DOC, title: 'Doc' }],
      Entity: [],
    });
    const g = await graph.getWorkspaceRelationGraph(WS, UNFILTERED);
    expect(g.edges.map((e) => e.targetKey)).toEqual(['service:new']);
  });

  it('getDocumentRelations keeps history by default and narrows with liveOnly', async () => {
    const { graph } = graphWith({
      DEPENDS_ON: [
        { targetKey: 'service:old', revisionId: 'r1', extractor: 'frontmatter', confidence: 1, live: false },
        { targetKey: 'service:new', revisionId: 'r2', extractor: 'frontmatter', confidence: 1, live: true },
      ],
      Entity: [],
    });
    // The semantic diff and the facts timeline read history by revision id.
    expect((await graph.getDocumentRelations(WS, DOC)).map((r) => r.targetKey)).toEqual(['service:old', 'service:new']);
    const live = await graph.getDocumentRelations(WS, DOC, { liveOnly: true });
    expect(live.map((r) => r.targetKey)).toEqual(['service:new']);
  });
});

describe('GraphService.setLiveRevision (#83)', () => {
  it('raises the new revision before lowering the rest, scoped to the page and workspace', async () => {
    const { graph, commands } = graphWith({});
    await graph.setLiveRevision(WS, DOC, 'r2');

    const updates = commands.filter((c) => c.sql.startsWith('UPDATE'));
    const firstLower = updates.findIndex((c) => /live = false/.test(c.sql));
    const lastRaise = updates.map((c) => /live = true/.test(c.sql)).lastIndexOf(true);
    expect(firstLower).toBeGreaterThan(lastRaise);

    for (const c of updates) {
      expect(c.sql).toContain('workspaceId = :workspaceId AND documentId = :documentId');
      expect(c.params).toMatchObject({ workspaceId: WS, documentId: DOC, revisionId: 'r2' });
    }
    // Explicit and curated edges are document-level: never retired.
    for (const c of updates.filter((u) => !u.sql.startsWith('UPDATE Chunk'))) {
      expect(c.sql).toContain("extractor IN ['frontmatter', 'inferred', 'spec']");
    }
    expect(updates.some((c) => /^UPDATE Chunk SET live = false .*revisionId <> :revisionId/.test(c.sql))).toBe(true);
  });

  it('rewrites only chunks whose flag changes, counting a legacy unflagged row as live (#1289)', async () => {
    const { graph, commands } = graphWith({});
    await graph.setLiveRevision(WS, DOC, 'r2');
    const chunkSql = commands.filter((c) => c.sql.startsWith('UPDATE Chunk')).map((c) => c.sql);
    // `live <> true` would skip a null row in ArcadeDB and leave a retired revision served.
    expect(chunkSql.find((s) => /SET live = true/.test(s))).toMatch(/ifnull\(live, false\) = false$/);
    expect(chunkSql.find((s) => /SET live = false/.test(s))).toMatch(/ifnull\(live, true\) = true$/);
  });

  it('never deletes — branch revisions are still needed for the MR diff', async () => {
    const { graph, commands } = graphWith({});
    await graph.setLiveRevision(WS, DOC, 'r2');
    expect(commands.some((c) => /^DELETE/i.test(c.sql))).toBe(false);
  });
});

describe('IngestionProcessor stamps and reconciles the live projection (#83)', () => {
  function processorFor(opts: { revisionId: string; headId: string; headStatus?: string; claimed?: boolean; graph?: GraphService; extract?: () => Promise<unknown> }) {
    const revision = {
      id: opts.revisionId,
      documentId: DOC,
      authorId: 'u',
      s3Key: `workspaces/${WS}/documents/${DOC}/revisions/${opts.revisionId}/source.md`,
      contentType: 'text/markdown',
      document: { id: DOC, workspaceId: WS, title: 'Doc', restrictedBy: [] },
    };
    const prisma = {
      workspace: { findUnique: async () => ({ deletedAt: null }) },
      ingestionJob: {
        findUnique: vi.fn(async () => ({ id: 'job', status: 'queued', workspaceId: WS, revisionId: revision.id, payload: {} })),
        update: vi.fn(),
        updateMany: vi.fn(async () => ({ count: opts.claimed === false ? 0 : 1 })),
      },
      documentRevision: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          where.id === revision.id ? revision : { id: where.id, status: opts.headStatus ?? 'indexed' },
        ),
        update: vi.fn(),
      },
      document: {
        findUnique: vi.fn(async () => ({
          defaultBranch: 'main',
          branches: [
            { id: 'b-main', name: 'main', headRevisionId: opts.headId },
            { id: 'b-x', name: 'x', headRevisionId: 'feature-x' },
          ],
          // #81 stamps valid time from these.
          revisions: [
            { id: 'r1', branchId: 'b-main', finalizedAt: new Date(1000) },
            { id: 'r2', branchId: 'b-main', finalizedAt: new Date(2000) },
            { id: 'feature-x', branchId: 'b-x', finalizedAt: new Date(1500) },
          ],
        })),
      },
      $transaction: vi.fn(async () => []),
      withTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    };
    const graph = opts.graph ?? {
      upsertRevisionChunks: vi.fn(),
      replaceRevisionFrontmatterFacts: vi.fn(),
      replaceRevisionInferredFacts: vi.fn(),
      setLiveRevision: vi.fn(),
      stampRevisions: vi.fn(),
      getWorkspaceRelationGraph: vi.fn(async () => ({ edges: [], documents: {}, entities: {} })),
    };
    const fulltext = { enabled: false, indexRevisionChunks: vi.fn(), setLiveRevision: vi.fn(), stampRevisions: vi.fn() };
    const apiSpecs = {};
    // #81: a head going live supersedes conflicts quoting its older revisions.
    const conflicts = { supersedeStale: vi.fn(async () => 0) };
    const processor = new IngestionProcessor(
      prisma as never,
      { getObjectText: vi.fn(async () => '---\ntags: [legacy]\n---\n# T\n\nAlpha unique-token-zebra\n'), putObjectJson: vi.fn() } as never,
      graph as never,
      { embedBatch: vi.fn(async (xs: string[]) => xs.map(() => emb)) } as never,
      { forWorkspace: vi.fn(async () => ({ extractor: { enabled: !!opts.extract, extract: opts.extract }, tuning: {}, config: {} })) } as never,
      fulltext as never,
      { get: vi.fn((key: string) => (key === 'WEB_BASE_URL' ? 'http://localhost:5173' : 0)) } as never,
      { publish: vi.fn() } as never,
      { enqueue: vi.fn() } as never,
      { record: vi.fn(async () => ({ changed: false, connectorIds: [] })), rebuildConnector: vi.fn(async () => ({ written: 0, warnings: [] })) } as never,
      apiSpecs as never,
      conflicts as never,
      undefined as never,
      { recordRevision: vi.fn(async () => undefined), chunksFor: vi.fn(async () => []) } as never,
    );
    return { processor, graph, fulltext, conflicts, prisma };
  }
  const run = (p: IngestionProcessor) => p.process({ data: { ingestionJobId: 'job' } } as never);

  it('the default-branch head is written live and becomes the live revision', async () => {
    const { processor, graph, fulltext, conflicts } = processorFor({ revisionId: 'r2', headId: 'r2' });
    await run(processor);
    expect(conflicts.supersedeStale).toHaveBeenCalledWith(WS, DOC, 'r2');
    expect(graph.upsertRevisionChunks).toHaveBeenCalledWith(expect.objectContaining({ live: true }));
    expect(graph.replaceRevisionFrontmatterFacts).toHaveBeenCalledWith(expect.objectContaining({ live: true }));
    expect(graph.replaceRevisionInferredFacts).toHaveBeenCalledWith(expect.objectContaining({ live: true }));
    expect(graph.setLiveRevision).toHaveBeenCalledWith(WS, DOC, 'r2');
    expect(fulltext.setLiveRevision).toHaveBeenCalledWith(WS, DOC, 'r2');
    // #81: the new head opens, its predecessor closes at the head's finalize time.
    expect(graph.stampRevisions).toHaveBeenCalledWith(WS, DOC, [
      { revisionId: 'r1', validFrom: 1000, validTo: 2000, lineage: 'default' },
      { revisionId: 'r2', validFrom: 2000, validTo: null, lineage: 'default' },
    ]);
    // The BM25 mirror gets the same window (#81, phase 3).
    expect(fulltext.stampRevisions).toHaveBeenCalledWith(WS, DOC, graph.stampRevisions.mock.calls[0][2]);
  });

  it('a branch revision is written but never made live', async () => {
    const { processor, graph } = processorFor({ revisionId: 'feature-x', headId: 'r2' });
    await run(processor);
    expect(graph.upsertRevisionChunks).toHaveBeenCalledWith(expect.objectContaining({ live: false }));
    expect(graph.replaceRevisionFrontmatterFacts).toHaveBeenCalledWith(expect.objectContaining({ live: false }));
    expect(graph.setLiveRevision).not.toHaveBeenCalledWith(WS, DOC, 'feature-x');
    expect(graph.stampRevisions).toHaveBeenCalledWith(WS, DOC, [{ revisionId: 'feature-x', validFrom: null, validTo: null, lineage: 'branch' }]);
  });

  it('a delivery of a job another worker holds running is dropped before the pipeline (#809)', async () => {
    const { processor, graph, prisma } = processorFor({ revisionId: 'r2', headId: 'r2', claimed: false });
    await run(processor);
    expect(prisma.ingestionJob.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'job', status: { in: ['queued', 'failed'] } } }),
    );
    expect(prisma.documentRevision.update).not.toHaveBeenCalled();
    expect(graph.upsertRevisionChunks).not.toHaveBeenCalled();
  });

  describe('a graph write that fails fails the job (#817)', () => {
    const http500 = new Error('ArcadeDB query failed with 500: {"exception":"java.io.IOException","detail":"Timeout"}');
    const missing = new Error(`ArcadeDB query failed with 500: {"exception":"com.arcadedb.exception.SchemaException","detail":"Type with name 'TAGGED_WITH' was not found"}`);
    const statuses = (prisma: { ingestionJob: { update: ReturnType<typeof vi.fn> } }) =>
      prisma.ingestionJob.update.mock.calls.map(([a]) => (a as { data: { status: string } }).data.status);

    it('a 500 while reading the facts to reconcile fails the job and creates no edge', async () => {
      const { graph, arcade, commands } = graphWith({});
      arcade.query.mockImplementation(async (_l: string, sql: string) => {
        if (/FROM TAGGED_WITH/.test(sql)) throw http500;
        return [];
      });
      const { processor, prisma } = processorFor({ revisionId: 'r2', headId: 'r2', graph });
      await expect(run(processor)).rejects.toThrow(/500/);
      expect(statuses(prisma)).toEqual(['failed']);
      // Before #817 the read answered [] and the re-index created a second live edge.
      expect(commands.some((c) => c.sql.startsWith('CREATE EDGE TAGGED_WITH'))).toBe(false);
    });

    it('a type not created yet still reads as no rows', async () => {
      const { graph, arcade, commands } = graphWith({});
      arcade.query.mockImplementation(async (_l: string, sql: string) => {
        if (/FROM TAGGED_WITH/.test(sql)) throw missing;
        return [];
      });
      const { processor, prisma } = processorFor({ revisionId: 'r2', headId: 'r2', graph });
      await run(processor);
      expect(statuses(prisma)).not.toContain('failed');
      expect(commands.some((c) => c.sql.startsWith('CREATE EDGE TAGGED_WITH'))).toBe(true);
    });

    it('a 500 while moving the live flags fails the job', async () => {
      const { graph, arcade } = graphWith({});
      arcade.command.mockImplementation(async (_l: string, sql: string) => {
        if (sql.startsWith('UPDATE DEPENDS_ON SET live = false')) throw http500;
        return [];
      });
      const { processor, prisma } = processorFor({ revisionId: 'r2', headId: 'r2', graph });
      await expect(run(processor)).rejects.toThrow(/500/);
      expect(statuses(prisma)).toEqual(['failed']);
    });

    it('a failing model stays non-fatal and leaves the inferred edges alone', async () => {
      const { processor, graph, prisma } = processorFor({
        revisionId: 'r2',
        headId: 'r2',
        extract: async () => {
          throw new Error('model timeout');
        },
      });
      await run(processor);
      expect(statuses(prisma)).not.toContain('failed');
      expect((graph as { replaceRevisionInferredFacts: ReturnType<typeof vi.fn> }).replaceRevisionInferredFacts).not.toHaveBeenCalled();
    });
  });

  it('keeps the previous revision live while the new head is still indexing', async () => {
    const { processor, graph } = processorFor({ revisionId: 'r1', headId: 'r2', headStatus: 'indexing' });
    await run(processor);
    expect(graph.setLiveRevision).not.toHaveBeenCalled();
  });
});
