import { afterEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { cosine, GraphService } from '../src/graph/graph.service.js';
import type { ArcadeClient } from '../src/graph/arcade.client.js';
import type { EntityAliasService } from '../src/graph/entity-alias.service.js';
import type { Env } from '../src/config/env.js';
import { UNFILTERED, type DocumentAclFilter } from '../src/common/document-acl.js';

/**
 * #304: the vector leg is answered by ArcadeDB's HNSW index, with every
 * restriction applied before the top-k is cut. #1288: first over an
 * over-fetched unfiltered list, then inside the walk when that comes back short.
 *
 * The fake below plays ArcadeDB faithfully on one point: `vector.neighbors`
 * honours the predicates in its `filter` subquery before cutting at `k`, and
 * the outer WHERE only after. It ranks exactly (so
 * recall is not what is under test) and throws on a predicate it does not
 * know, so a clause that drifts cannot be silently ignored. A read that left
 * the workspace, live or ACL predicate out of the filter would get the
 * forbidden chunk back in the top-k — and with k = 1, nothing after it.
 *
 * The same behaviour against a real ArcadeDB 26.10.2 is
 * `vector-index.e2e-spec.ts` (needs a throwaway server).
 */

type Row = Record<string, unknown> & { chunkId: string; workspaceId: string; documentId: string; embedding?: number[] };

/** The predicates `GraphService` builds, each with how ArcadeDB evaluates it. */
const PREDICATES: Array<[string, (r: Row, p: Record<string, unknown>) => boolean]> = [
  ['workspaceId = :workspaceId', (r, p) => r.workspaceId === p.workspaceId],
  ['(live IS NULL OR live = true)', (r) => r.live !== false],
  ['NOT (documentId IN :aclDocs)', (r, p) => !(p.aclDocs as string[]).includes(r.documentId)],
  ['documentId IN :aclDocs', (r, p) => (p.aclDocs as string[]).includes(r.documentId)],
  ['(aclNodes IS NULL OR NOT (aclNodes CONTAINSANY :aclNodeIds))', (r, p) => !((r.aclNodes as string[] | undefined) ?? []).some((n) => (p.aclNodeIds as string[]).includes(n))],
  ['revisionId IN :revisionIds', (r, p) => (p.revisionIds as string[]).includes(r.revisionId as string)],
];

function matcher(where: string): (r: Row, p: Record<string, unknown>) => boolean {
  let rest = where;
  const used: Array<(r: Row, p: Record<string, unknown>) => boolean> = [];
  for (const [sql, fn] of PREDICATES) {
    if (rest.includes(sql)) {
      rest = rest.replace(sql, '');
      used.push(fn);
    }
  }
  if (rest.replace(/\bAND\b/g, '').trim()) throw new Error(`fake ArcadeDB: unknown predicate in "${where}" → "${rest}"`);
  return (r, p) => used.every((fn) => fn(r, p));
}

/**
 * A fake store with one vector index per type (#304, #1553). Only `Chunk` and
 * `VoiceProfile` are modelled: `Chunk` keeps the behaviour `searchChunks` reads,
 * and `VoiceProfile` gets its own dimension so a text re-embed cannot rebuild
 * the voice index. The other text types are not answered, so their
 * `ensureVectorIndex` call fails and is swallowed exactly as an older store's
 * would be — none of the cases here reads them.
 */
function fakeArcade(rows: Row[], opts: { indexDim: number | null; voiceDim?: number | null; rejectIndex?: boolean; rejectBootstrapOnce?: boolean; dropVoiceDdl?: boolean; rebuild?: boolean }) {
  const state = {
    ddl: [] as string[],
    efSearch: [] as number[],
    rounds: [] as string[],
    scans: 0,
    /** Each modelled type's `LSM_VECTOR` dimension; a type absent here is not modelled. */
    indexDims: { Chunk: opts.indexDim, VoiceProfile: opts.voiceDim ?? null } as Record<string, number | null>,
    /** The types the DDL has created — what the bootstrap's `schema:types` assertion reads (#1557). */
    types: new Set<string>(),
    /** Each DDL statement's bound parameters, in order, for the raw-statement assertions. */
    commandParams: [] as Array<Record<string, unknown> | undefined>,
    /** Fail the next N `schema:types` lookups, to prove a rejected bootstrap is retried. */
    bootstrapFailures: opts.rejectBootstrapOnce ? 1 : 0,
  };
  rows.forEach((r, i) => (r['@rid'] = `#1:${i}`));
  const query = vi.fn(async (_lang: string, sql: string, params: Record<string, unknown> = {}) => {
    const named = /^SELECT name FROM schema:types WHERE name = '(\w+)'$/.exec(sql);
    if (named) {
      if (state.bootstrapFailures > 0) {
        state.bootstrapFailures--;
        throw new Error('ArcadeDB query failed with 500');
      }
      return state.types.has(named[1]) ? [{ name: named[1] }] : [];
    }
    const indexes = /^SELECT indexes FROM schema:types WHERE name = '(\w+)'$/.exec(sql);
    if (indexes) {
      const type = indexes[1];
      if (!(type in state.indexDims)) throw new Error(`fake ArcadeDB: unexpected query ${sql}`);
      const dimension = state.indexDims[type];
      return [{ indexes: dimension === null ? [] : [{ name: `${type}[embedding]`, dimensions: dimension }] }];
    }
    if (sql === 'select from schema:types') {
      return ['Document', 'DocumentRevision', 'Chunk', 'Entity', 'HAS_REVISION', 'HAS_CHUNK'].map((name) => ({ name }));
    }
    // Filtered: the predicate restricts the candidates BEFORE the top-k cut.
    // Unfiltered (#1288): the top-k of the whole index, THEN the outer WHERE.
    const ann =
      /vector\.neighbors\('Chunk\[embedding\]', :queryVector, :k, \{ efSearch: (\d+), filter: \(SELECT @rid FROM Chunk WHERE (.+)\) \}\)\)\) WHERE workspaceId = :workspaceId$/.exec(sql) ??
      /vector\.neighbors\('Chunk\[embedding\]', :queryVector, :k, \{ efSearch: (\d+) \}\)\)\)() WHERE (.+)$/.exec(sql);
    if (ann) {
      state.efSearch.push(Number(ann[1]));
      state.rounds.push(ann[2] ? 'filtered' : 'overfetch');
      const q = params.queryVector as number[];
      if (q.length !== state.indexDims.Chunk) throw new Error(`Query vector dimension ${q.length} does not match index dimension ${state.indexDims.Chunk}`);
      const inside = ann[2] ? matcher(ann[2]) : () => true;
      const outer = ann[3] ? matcher(ann[3]) : (r: Row, p: Record<string, unknown>) => r.workspaceId === p.workspaceId;
      // The index holds only vectors of its own dimension.
      return rows
        .filter((r) => r.embedding?.length === state.indexDims.Chunk && inside(r, params))
        .map((r) => ({ ...r, distance: 1 - cosine(q, r.embedding!) }))
        .sort((a, b) => a.distance - b.distance)
        .slice(0, params.k as number)
        .filter((r) => outer(r, params));
    }
    const rid = /^SELECT @rid AS rid FROM Chunk WHERE (.+)$/.exec(sql);
    if (rid) {
      const keep = matcher(rid[1]);
      return rows.filter((r) => keep(r, params)).map((r) => ({ rid: r['@rid'] }));
    }
    const byRid = /^SELECT .+ FROM \[(.+)\] WHERE (.+)$/.exec(sql);
    if (byRid) {
      const wanted = new Set(byRid[1].split(', '));
      const keep = matcher(byRid[2]);
      return rows.filter((r) => wanted.has(r['@rid'] as string) && keep(r, params));
    }
    const scan = /^SELECT .+ FROM Chunk WHERE (.+) LIMIT (\d+)$/.exec(sql);
    if (scan) {
      state.scans++;
      const keep = matcher(scan[1]);
      // No ORDER BY: storage order, which is what made the old cap arbitrary.
      return rows.filter((r) => keep(r, params)).slice(0, Number(scan[2]));
    }
    throw new Error(`fake ArcadeDB: unexpected query ${sql}`);
  });
  const command = vi.fn(async (_lang: string, sql: string, params?: Record<string, unknown>) => {
    state.ddl.push(sql);
    state.commandParams.push(params);
    const type = /^CREATE VERTEX TYPE (\w+) IF NOT EXISTS$/.exec(sql);
    if (type && !(opts.dropVoiceDdl && type[1] === 'VoiceProfile')) state.types.add(type[1]);
    const create = /CREATE INDEX IF NOT EXISTS ON (\w+) \(embedding\) LSM_VECTOR METADATA \{ dimensions: (\d+)/.exec(sql);
    if (create) {
      if (opts.rejectIndex) throw new Error('ArcadeDB command failed with 400: unknown index type');
      state.indexDims[create[1]] = Number(create[2]);
    }
    const drop = /^DROP INDEX `(\w+)\[embedding\]`$/.exec(sql);
    if (drop) state.indexDims[drop[1]] = null;
    return [];
  });
  // #1704: the rebuild opt-in when a case asks for it; absent reads as false.
  const config = opts.rebuild
    ? ({ get: (key: string) => (key === 'ARCADE_VECTOR_REBUILD' ? true : undefined) } as unknown as ConfigService<Env, true>)
    : undefined;
  const graph = new GraphService({ query, command } as unknown as ArcadeClient, {} as EntityAliasService, config);
  return { graph, state, query };
}

const WS = 'ws-1';
const query = [1, 0, 0];
/** Spread around the sphere and away from the query. */
const far = (i: number) => [-0.2, Math.cos(i), Math.sin(i)];
const chunk = (chunkId: string, extra: Partial<Row> = {}): Row => ({
  chunkId,
  workspaceId: WS,
  documentId: `doc-${chunkId}`,
  revisionId: `rev-${chunkId}`,
  live: true,
  text: chunkId,
  headingPath: [],
  embedding: far(chunkId.length + chunkId.charCodeAt(chunkId.length - 1)),
  ...extra,
});

/** 6,000 eligible chunks, then the answer, then three exact matches nobody may see. */
function corpus(): Row[] {
  return [
    ...Array.from({ length: 6000 }, (_, i) => chunk(`c${i}`, { embedding: far(i), documentId: `doc-${i % 500}`, revisionId: `rev-${i % 500}` })),
    chunk('planted', { embedding: [0.99, 0.1, 0] }),
    chunk('other-ws', { workspaceId: 'ws-2', embedding: query }),
    chunk('history', { live: false, embedding: query }),
    chunk('secret', { documentId: 'doc-secret', aclNodes: ['node-secret'], embedding: query }),
  ];
}

const deny = (pushdown: boolean): DocumentAclFilter => ({ kind: 'deny', documentIds: new Set(['doc-secret']), nodeIds: ['node-secret'], pushdown });

afterEach(() => vi.restoreAllMocks());

describe('searchChunks through the vector index (#304)', () => {
  it('past 5,000 chunks returns the planted nearest match first, logs no scan-cap error, and never scans', async () => {
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { graph, state } = fakeArcade(corpus(), { indexDim: 3 });
    const hits = await graph.searchChunks(WS, query, 1, deny(true));
    expect(hits.map((h) => h.chunkId)).toEqual(['planted']);
    expect(hits[0].score).toBeCloseTo(cosine(query, [0.99, 0.1, 0]), 6);
    expect(state.scans).toBe(0);
    expect(error).not.toHaveBeenCalled();
    // The beam is the measured 400, and never narrower than what it reads.
    await graph.searchChunks(WS, query, 1000, deny(true));
    expect(state.efSearch).toEqual([400, 8000]);
    // #1288: the matching set is most of the index, so the over-fetch alone answers.
    expect(state.rounds).toEqual(['overfetch', 'overfetch']);
  });

  it('a small workspace in a shared index falls back to the filtered walk and still gets its top-k (#1288)', async () => {
    const small = [0, 1, 2].map((i) => chunk(`small${i}`, { workspaceId: 'ws-small', embedding: [-1, 0.1 * i, 0] }));
    const { graph, state } = fakeArcade([...corpus(), ...small], { indexDim: 3 });
    const hits = await graph.searchChunks('ws-small', query, 3, UNFILTERED);
    expect(hits.map((h) => h.chunkId).sort()).toEqual(['small0', 'small1', 'small2']);
    // The 24 nearest of the index are all ws-1's: the first round is short, the second answers.
    expect(state.rounds).toEqual(['overfetch', 'filtered']);
  });

  it('the scan it replaced misses that match: it ranks the first 5,000 rows', async () => {
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { graph } = fakeArcade(corpus(), { indexDim: null });
    const hits = await graph.searchChunks(WS, query, 1, deny(true));
    expect(hits.map((h) => h.chunkId)).not.toEqual(['planted']);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('ranking an arbitrary subset'));
  });

  for (const [label, acl] of [
    ['deny list in the query', deny(true)],
    ['deny list past ACL_DENY_LIST_MAX, by aclNodes stamp', deny(false)],
  ] as const) {
    it(`another workspace, a non-live revision and a denied page never take a slot, even as exact matches (${label})`, async () => {
      const { graph } = fakeArcade(corpus(), { indexDim: 3 });
      // k = 1: had any of the three been filtered after the search, it would
      // have taken the only slot and the answer would be empty.
      expect((await graph.searchChunks(WS, query, 1, acl)).map((h) => h.chunkId)).toEqual(['planted']);
      const ten = (await graph.searchChunks(WS, query, 10, acl)).map((h) => h.chunkId);
      expect(ten).toHaveLength(10);
      for (const forbidden of ['other-ws', 'history', 'secret']) expect(ten).not.toContain(forbidden);
    });
  }

  it('a guest past the list cap is still filtered after the search', async () => {
    const { graph } = fakeArcade(corpus(), { indexDim: 3 });
    const guest: DocumentAclFilter = { kind: 'allow', documentIds: new Set(['doc-planted']), pushdown: false };
    expect((await graph.searchChunks(WS, query, 10, guest)).map((h) => h.chunkId)).toEqual(['planted']);
  });

  it('a chunk of another dimension is never ranked, through the index or the scan', async () => {
    const rows = [chunk('right', { embedding: [0.9, 0.1, 0] }), chunk('wrong-dim', { embedding: [1, 0] })];
    const { graph, state } = fakeArcade(rows, { indexDim: 3 });
    expect((await graph.searchChunks(WS, query, 5, UNFILTERED)).map((h) => h.chunkId)).toEqual(['right']);
    // A query of another length than the index (mid-swap) scans, and ranks only its own length.
    expect((await graph.searchChunks(WS, [1, 0], 5, UNFILTERED)).map((h) => h.chunkId)).toEqual(['wrong-dim']);
    expect(state.scans).toBe(1);
  });

  it('searchRevisionChunks ranks only the pinned revisions, live or not, through the index', async () => {
    const { graph, state } = fakeArcade(corpus(), { indexDim: 3 });
    const hits = await graph.searchRevisionChunks(WS, ['rev-history', 'rev-7'], query, 50);
    expect(hits[0].chunkId).toBe('history');
    expect(new Set(hits.map((h) => h.revisionId))).toEqual(new Set(['rev-history', 'rev-7']));
    expect(hits).toHaveLength(13); // history + c7, c507 … c5507
    expect(state.scans).toBe(0);
  });
});

describe('readers that need every vector are paged, not capped (#304)', () => {
  it('liveChunks returns every live chunk the reader may see', async () => {
    const { graph } = fakeArcade(corpus(), { indexDim: 3 });
    const live = await graph.liveChunks(WS, deny(true));
    expect(live).toHaveLength(6001); // corpus + planted; not history, secret or ws-2
    expect(new Set(live.map((c) => c.chunkId)).size).toBe(6001);
  });

  it('meanRevisionEmbeddings averages a page over all of its chunks', async () => {
    const rows = Array.from({ length: 2500 }, (_, i) => chunk(`m${i}`, { revisionId: 'rev-big', embedding: [i % 2, 1, 0] }));
    const { graph } = fakeArcade(rows, { indexDim: 3 });
    expect((await graph.meanRevisionEmbeddings(WS, ['rev-big'])).get('rev-big')).toEqual([0.5, 1, 0]);
  });
});

describe('ensureSchema builds each vector index at its own dimension (#304, #1553)', () => {
  it('creates the Chunk index at EMBEDDINGS_DIM and the VoiceProfile one at 192', async () => {
    const { graph, state } = fakeArcade([], { indexDim: null });
    await graph.ensureSchema(1024);
    expect(state.ddl).toContain('CREATE PROPERTY Chunk.embedding IF NOT EXISTS ARRAY_OF_FLOATS');
    expect(state.ddl).toContain('CREATE VERTEX TYPE VoiceProfile IF NOT EXISTS');
    expect(state.ddl.filter((s) => s.includes('LSM_VECTOR'))).toEqual([
      "CREATE INDEX IF NOT EXISTS ON Chunk (embedding) LSM_VECTOR METADATA { dimensions: 1024, similarity: 'COSINE' }",
      "CREATE INDEX IF NOT EXISTS ON VoiceProfile (embedding) LSM_VECTOR METADATA { dimensions: 192, similarity: 'COSINE' }",
    ]);
    expect(state.indexDims).toEqual({ Chunk: 1024, VoiceProfile: 192 });
  });

  it('leaves both indexes alone when their dimensions already match', async () => {
    const { graph, state } = fakeArcade([], { indexDim: 1024, voiceDim: 192 });
    await graph.ensureSchema(1024);
    expect(state.ddl.some((s) => s.startsWith('DROP INDEX') || s.includes('LSM_VECTOR'))).toBe(false);
  });

  it('builds the voice index on an existing store without touching the text one (#1553)', async () => {
    // The upgrade path: a deployed store already has Chunk at EMBEDDINGS_DIM and
    // no VoiceProfile index at all. Only the voice index is built.
    const { graph, state } = fakeArcade([], { indexDim: 1024 });
    await graph.ensureSchema(1024);
    expect(state.ddl.some((s) => s.startsWith('DROP INDEX'))).toBe(false);
    expect(state.ddl.filter((s) => s.includes('LSM_VECTOR'))).toEqual([
      "CREATE INDEX IF NOT EXISTS ON VoiceProfile (embedding) LSM_VECTOR METADATA { dimensions: 192, similarity: 'COSINE' }",
    ]);
    expect(state.indexDims).toEqual({ Chunk: 1024, VoiceProfile: 192 });
  });

  it('a second ensureSchema with the same dimensions re-issues no LSM_VECTOR', async () => {
    const { graph, state } = fakeArcade([], { indexDim: null });
    await graph.ensureSchema(1024);
    expect(state.ddl.filter((s) => s.includes('LSM_VECTOR'))).toHaveLength(2);
    await graph.ensureSchema(1024);
    expect(state.ddl.filter((s) => s.includes('LSM_VECTOR'))).toHaveLength(2);
  });

  it('rebuilds Chunk only under ARCADE_VECTOR_REBUILD, leaving the 192 voice index alone (#1704)', async () => {
    // #1704: a dimension change rebuilds nothing by default — the flag is the
    // only opt-in, and the flag-off path is pinned in vector-index-guard.spec.ts.
    const rows = [chunk('old', { embedding: [1, 0, 0] }), chunk('new', { embedding: [1, 0] })];
    const { graph, state } = fakeArcade(rows, { indexDim: 3, voiceDim: 192, rebuild: true });
    expect((await graph.searchChunks(WS, [1, 0, 0], 5, UNFILTERED)).map((h) => h.chunkId)).toEqual(['old']);
    await graph.ensureSchema(2);
    expect(state.ddl).toContain('DROP INDEX `Chunk[embedding]`');
    expect(state.ddl).not.toContain('DROP INDEX `VoiceProfile[embedding]`');
    expect(state.ddl.filter((s) => s.includes('LSM_VECTOR'))).toEqual([
      "CREATE INDEX IF NOT EXISTS ON Chunk (embedding) LSM_VECTOR METADATA { dimensions: 2, similarity: 'COSINE' }",
    ]);
    expect(state.indexDims).toEqual({ Chunk: 2, VoiceProfile: 192 });
    // The next search uses the new text index.
    expect((await graph.searchChunks(WS, [1, 0], 5, UNFILTERED)).map((h) => h.chunkId)).toEqual(['new']);
  });

  it('does not fail the worker boot when ArcadeDB refuses the index; search scans instead', async () => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { graph, state } = fakeArcade([chunk('a', { embedding: [1, 0, 0] })], { indexDim: null, rejectIndex: true });
    await expect(graph.ensureSchema(3)).resolves.toBeUndefined();
    expect((await graph.searchChunks(WS, query, 5, UNFILTERED)).map((h) => h.chunkId)).toEqual(['a']);
    expect(state.scans).toBe(1);
  });
});

describe("ensureVoiceProfiles, the writer's own bootstrap (#1557)", () => {
  it('creates the type, its plain indexes and the 192-d vector index once, then stays silent', async () => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { graph, state } = fakeArcade([], { indexDim: null });
    await graph.ensureVoiceProfiles();

    expect(state.ddl).toContain('CREATE VERTEX TYPE VoiceProfile IF NOT EXISTS');
    expect(state.ddl).toContain('CREATE PROPERTY VoiceProfile.embedding IF NOT EXISTS ARRAY_OF_FLOATS');
    expect(state.ddl).toContain('CREATE INDEX IF NOT EXISTS ON VoiceProfile (profileId) UNIQUE');
    expect(state.ddl.filter((s) => s.includes('LSM_VECTOR'))).toEqual([
      "CREATE INDEX IF NOT EXISTS ON VoiceProfile (embedding) LSM_VECTOR METADATA { dimensions: 192, similarity: 'COSINE' }",
    ]);
    expect(state.indexDims.VoiceProfile).toBe(192);

    // Memoized: the second enrollment in the same process issues no DDL at all.
    const issued = state.ddl.length;
    await graph.ensureVoiceProfiles();
    expect(state.ddl).toHaveLength(issued);
  });

  it('retries a rejected attempt instead of caching the failure', async () => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { graph, state } = fakeArcade([], { indexDim: null, rejectBootstrapOnce: true });
    await expect(graph.ensureVoiceProfiles()).rejects.toThrow(/500/);
    // The first attempt never reached the index; the second one does.
    await expect(graph.ensureVoiceProfiles()).resolves.toBeUndefined();
    expect(state.indexDims.VoiceProfile).toBe(192);
  });

  it('throws when the type still does not exist, naming the permission hint', async () => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { graph } = fakeArcade([], { indexDim: null, dropVoiceDdl: true });
    await expect(graph.ensureVoiceProfiles()).rejects.toThrow(/missing VoiceProfile[\s\S]*permissions/);
    // Not memoized either: the next enrollment asks the store again.
    await expect(graph.ensureVoiceProfiles()).rejects.toThrow(/missing VoiceProfile/);
  });
});

describe('writeVoiceProfile replaces the one vector (#1557)', () => {
  const embedding = Array.from({ length: 192 }, (_, i) => i / 192);

  it('deletes this profile and creates it, with the embedding bound as an array', async () => {
    const { graph, state } = fakeArcade([], { indexDim: 192, voiceDim: 192 });
    await graph.writeVoiceProfile('w1', 'p1', 'u1', embedding);

    expect(state.ddl).toEqual([
      'DELETE FROM VoiceProfile WHERE profileId = :profileId AND workspaceId = :workspaceId',
      'CREATE VERTEX VoiceProfile SET profileId = :profileId, workspaceId = :workspaceId, userId = :userId, embedding = :embedding',
    ]);
    expect(state.commandParams).toEqual([
      { profileId: 'p1', workspaceId: 'w1' },
      { profileId: 'p1', workspaceId: 'w1', userId: 'u1', embedding },
    ]);
  });

  it('never emits an upsert: the replace is a delete followed by a create, in that order', async () => {
    const { graph, state } = fakeArcade([], { indexDim: 192, voiceDim: 192 });
    // A second write — a re-enroll — runs the same pair again, not an UPDATE.
    await graph.writeVoiceProfile('w1', 'p1', 'u1', embedding);
    await graph.writeVoiceProfile('w1', 'p1', 'u1', embedding);
    expect(state.ddl.filter((s) => s.startsWith('DELETE FROM VoiceProfile'))).toHaveLength(2);
    expect(state.ddl.filter((s) => s.startsWith('CREATE VERTEX VoiceProfile'))).toHaveLength(2);
    expect(state.ddl.some((s) => /UPSERT/i.test(s))).toBe(false);
  });
});
