import { afterEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import { GraphService } from '../src/graph/graph.service.js';
import type { ArcadeClient } from '../src/graph/arcade.client.js';
import type { EntityAliasService } from '../src/graph/entity-alias.service.js';
import type { ConfigService } from '@nestjs/config';
import type { Env } from '../src/config/env.js';
import { IngestionProcessor } from '../src/ingestion/ingestion.processor.js';

/**
 * #1704: the vector-index dimension guard — an existing index is never dropped
 * or rebuilt implicitly.
 *
 * What is pinned, per the issue's acceptance criteria:
 * 1. Index at another dimension, flag off: the boot path (`ensureSchema`)
 *    throws with both dimensions named and issues no vector DDL — and that
 *    throw fails `IngestionProcessor.onModuleInit`, so the worker refuses to
 *    start.
 * 2. Same input on the reader path (`ensureNoteChunks`): returns without
 *    throwing, no DDL, and the reader degrades exactly as it does when the
 *    index is unavailable.
 * 3. Same input with `ARCADE_VECTOR_REBUILD=1`: dropped and rebuilt at the
 *    configured dimension, logged as deliberate.
 * 4. No index: created at the configured dimension, flag or not.
 * 5. Index at the configured dimension: no DDL.
 * Plus the decision that `VoiceProfile` never consults the flag (#1704
 * decision 3): it keeps its unconditional rebuild.
 *
 * The fake records every issued statement and models each type's LSM_VECTOR
 * dimension, so "no DDL issued" and "the index untouched" are assertions about
 * the store's state, not about a mock's call count.
 */

/** The types `ensureSchema` bootstraps and its REQUIRED_TYPES check reads back. */
const BOOTSTRAP_TYPES = ['Document', 'DocumentRevision', 'Chunk', 'Entity', 'HAS_REVISION', 'HAS_CHUNK'];

function fakeArcade(opts: { indexes?: Record<string, number | null>; rebuild?: boolean } = {}) {
  const state = {
    /** Every statement the service issued, in order. */
    ddl: [] as string[],
    /** Each type's LSM_VECTOR dimension; absent or null = no index. */
    indexDims: { ...(opts.indexes ?? {}) } as Record<string, number | null>,
  };
  const query = vi.fn(async (_lang: string, sql: string) => {
    const indexes = /^SELECT indexes FROM schema:types WHERE name = '(\w+)'$/.exec(sql);
    if (indexes) {
      const dimension = state.indexDims[indexes[1]] ?? null;
      return [{ indexes: dimension === null ? [] : [{ name: `${indexes[1]}[embedding]`, dimensions: dimension }] }];
    }
    const named = /^SELECT name FROM schema:types WHERE name = '(\w+)'$/.exec(sql);
    if (named) return [{ name: named[1] }];
    if (sql === 'select from schema:types') return BOOTSTRAP_TYPES.map((name) => ({ name }));
    throw new Error(`fake ArcadeDB: unexpected query ${sql}`);
  });
  const command = vi.fn(async (_lang: string, sql: string) => {
    state.ddl.push(sql);
    const create = /CREATE INDEX IF NOT EXISTS ON (\w+) \(embedding\) LSM_VECTOR METADATA \{ dimensions: (\d+)/.exec(sql);
    if (create) state.indexDims[create[1]] = Number(create[2]);
    const drop = /^DROP INDEX `(\w+)\[embedding\]`$/.exec(sql);
    if (drop) state.indexDims[drop[1]] = null;
    return [];
  });
  const config = {
    get: (key: string) => (key === 'ARCADE_VECTOR_REBUILD' ? (opts.rebuild ?? false) : undefined),
  } as unknown as ConfigService<Env, true>;
  const graph = new GraphService({ query, command } as unknown as ArcadeClient, {} as EntityAliasService, config);
  return { graph, state };
}

/** The statements that would destroy or replace a vector index. */
const vectorDdl = (state: { ddl: string[] }): string[] =>
  state.ddl.filter((s) => s.startsWith('DROP INDEX') || s.includes('LSM_VECTOR'));

/** The store of the 2026-12-09 incident: five text indexes at 4096, voice at 192. */
const incidentStore = () => ({ Chunk: 4096, ChatChunk: 4096, SessionMessage: 4096, MemoryUnit: 4096, NoteChunk: 4096, VoiceProfile: 192 });

afterEach(() => vi.restoreAllMocks());

describe('the vector-index dimension guard (#1704)', () => {
  it('boot throws with both dimensions named and issues no vector DDL', async () => {
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { graph, state } = fakeArcade({ indexes: incidentStore() });
    const thrown = await graph.ensureSchema(384).then(() => null, (e: Error) => e);
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain('4096');
    expect((thrown as Error).message).toContain('384');
    // The index is untouched: nothing was dropped or created.
    expect(vectorDdl(state)).toEqual([]);
    expect(state.indexDims.Chunk).toBe(4096);
    // And the refusal is logged, naming both dimensions too.
    expect(error).toHaveBeenCalledWith(expect.stringContaining('4096'));
  });

  it('the throw fails onModuleInit, so the worker refuses to start', async () => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { graph } = fakeArcade({ indexes: incidentStore() });
    // The worker's boot hook is exactly `await this.graph.ensureSchema(...)`
    // (ingestion.processor.ts); a rejected ensureSchema rejects the hook, and
    // Nest fails the app's init.
    const none = undefined as never;
    const processor = new IngestionProcessor(
      none, none, graph, { dimension: 384 } as never,
      none, none, none, none, none, none, none, none, none, none, none,
    );
    await expect(processor.onModuleInit()).rejects.toThrow(/4096/);
  });

  it('the reader path returns without throwing, issues no DDL and degrades open', async () => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { graph, state } = fakeArcade({ indexes: incidentStore() });
    await expect(graph.ensureNoteChunks(384)).resolves.toBeUndefined();
    expect(vectorDdl(state)).toEqual([]);
    expect(state.indexDims.NoteChunk).toBe(4096);
    // The caller's fallback is the one it already had: a query of another
    // dimension than the index is not answered by it (the lexical leg answers).
    await expect(graph.nearestNoteChunks('owner-1', new Array(384).fill(0.1), 5)).resolves.toEqual([]);
  });

  it('ARCADE_VECTOR_REBUILD=1 drops and rebuilds at the configured dimension, logged as deliberate', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { graph, state } = fakeArcade({ indexes: incidentStore(), rebuild: true });
    await expect(graph.ensureSchema(384)).resolves.toBeUndefined();
    expect(state.ddl).toContain('DROP INDEX `Chunk[embedding]`');
    expect(state.ddl).toContain("CREATE INDEX IF NOT EXISTS ON Chunk (embedding) LSM_VECTOR METADATA { dimensions: 384, similarity: 'COSINE' }");
    expect(state.indexDims.Chunk).toBe(384);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Deliberately rebuilding'));
  });

  it('a fresh install creates the index at the configured dimension, flag or not', async () => {
    const { graph, state } = fakeArcade({});
    await expect(graph.ensureSchema(384)).resolves.toBeUndefined();
    expect(state.ddl).toContain("CREATE INDEX IF NOT EXISTS ON Chunk (embedding) LSM_VECTOR METADATA { dimensions: 384, similarity: 'COSINE' }");
    expect(state.ddl.some((s) => s.startsWith('DROP INDEX'))).toBe(false);
    expect(state.indexDims.Chunk).toBe(384);
  });

  it('issues no DDL when the index already matches the configured dimension', async () => {
    const { graph, state } = fakeArcade({ indexes: { Chunk: 384, ChatChunk: 384, SessionMessage: 384, MemoryUnit: 384, NoteChunk: 384, VoiceProfile: 192 } });
    await expect(graph.ensureSchema(384)).resolves.toBeUndefined();
    expect(vectorDdl(state)).toEqual([]);
  });

  it('VoiceProfile never consults the flag: it keeps its unconditional rebuild', async () => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    // The text types match; only VoiceProfile differs — and the flag is off.
    const { graph, state } = fakeArcade({ indexes: { Chunk: 384, ChatChunk: 384, SessionMessage: 384, MemoryUnit: 384, NoteChunk: 384, VoiceProfile: 999 } });
    await expect(graph.ensureSchema(384)).resolves.toBeUndefined();
    expect(state.ddl).toContain('DROP INDEX `VoiceProfile[embedding]`');
    expect(state.indexDims.VoiceProfile).toBe(192);
  });
});
