import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  RELATION_EDGE_TYPES,
  entityNameOf,
  entityTypeOf,
  normalizeEntityKey,
} from '@knowledge/contracts';
import { stringArray } from '@knowledge/utils/string-array';
import { aclAdmits, UNFILTERED, type DocumentAclFilter } from '../common/document-acl.js';
import type { Env } from '../config/env.js';
import { VOICE_EMBEDDING_DIM } from '../voice/voice.constants.js';
import { ArcadeClient, ignoreMissingType } from './arcade.client.js';
import { type CodeEdge, codeEdgeProblem, usageSnippet } from './code-edge.js';
import { EntityAliasService } from './entity-alias.service.js';
import {
  asOfChunkClause,
  asOfEdgeClause,
  diffRevisionFacts,
  type ExistingFactRow,
  type FactIntervalRow,
  type Lineage,
  type RevisionStamp,
  type TemporalPoint,
} from './temporal.js';
import { t } from '../i18n/t.js';

export interface ChunkInput {
  chunkId: string;
  index: number;
  text: string;
  headingPath: string[];
  embedding: number[];
}

export interface ChunkHit {
  chunkId: string;
  documentId: string;
  revisionId: string;
  text: string;
  headingPath: string[];
  score: number;
}

/** A live chunk as stored, vector included (`liveChunks`). */
export interface StoredChunk {
  chunkId: string;
  documentId: string;
  idx: number;
  text: string;
  headingPath: string[];
  embedding: number[];
}

/**
 * The HNSW index over `Chunk.embedding` (#304), as `vector.neighbors` names it.
 * One index for one dimension: `ensureSchema` rebuilds it at a new
 * `EMBEDDINGS_DIM` only under `ARCADE_VECTOR_REBUILD` (#1704 — see
 * `ensureVectorIndex`).
 */
const VECTOR_INDEX = 'Chunk[embedding]';
/**
 * The vertex types with a vector index: pages' chunks (#304), chat windows
 * (#339), retained memories (#986), a note's segments (#1395) and a member's
 * voice profile (#1403, built at `VOICE_EMBEDDING_DIM`). Code constants, never
 * input.
 */
type VectorType = 'Chunk' | 'ChatChunk' | 'SessionMessage' | 'MemoryUnit' | 'NoteChunk' | 'VoiceProfile';
/**
 * What `ensureVectorIndex` does when a type's index exists at a dimension other
 * than the one being configured (#1704). **The existing index wins; the config
 * is a claim** — a process that cannot write vectors of the index's dimension
 * must not destroy the serving index on its way to finding that out.
 *
 * - `rebuild`: drop and rebuild at the configured dimension, logged as a
 *   deliberate rebuild. The `ARCADE_VECTOR_REBUILD=1` opt-in, and `VoiceProfile`
 *   always — its dimension is a code constant (#1403) that the accident this
 *   guards against cannot reach, so the flag never gates it.
 * - `fail-closed`: the boot path (`ensureSchema`) — log both dimensions and
 *   throw, so `onModuleInit` fails and the worker refuses to start.
 * - `degrade-open`: the reader path (`ensureNoteChunks`) — log and return
 *   without DDL; the reader degrades exactly as it does when the index is
 *   unavailable.
 */
type MismatchPolicy = 'rebuild' | 'fail-closed' | 'degrade-open';

/**
 * #1704: the fail-closed guard's own error. `ensureVectorIndex`'s catch keeps
 * DDL failures non-fatal — without the index every reader falls back — so the
 * one error that must reach `onModuleInit` is typed to survive it.
 */
class VectorIndexMismatchError extends Error {}

/**
 * The HNSW search beam (`efSearch`), never below `k`. Measured on the demo
 * corpus (5,936 eligible bge-m3 chunks, 120 title queries, docs/architecture/
 * 04-search-graph.md §Vector search): ArcadeDB's adaptive default gave
 * recall@10 0.947 against the exact ranking, 200 gave 0.978, 400 gave 0.988,
 * at the same ~30 ms p95. Raise it if a larger corpus loses recall.
 */
const VECTOR_EF_SEARCH = 400;
/**
 * How many unfiltered neighbours `nearestChunks` reads per wanted chunk before
 * it filters them (#1288), ArcadeDB's own hybrid-leg factor. On the dev store
 * (6,689 live chunks of 7,421) this kept the filtered top-k (overlap ≥ 0.998).
 */
const VECTOR_OVERFETCH = 8;
/** How long a reader trusts what it learned about the vector index before asking ArcadeDB again. */
const VECTOR_INDEX_RECHECK_MS = 30_000;
/**
 * The scan fallback's cap, used only while no index of the query's dimension
 * exists: before the worker's first boot on this version, mid-rebuild after a
 * dimension change, or on an ArcadeDB that rejects the index query. Past it
 * the fallback ranks an arbitrary subset, and says so.
 */
const CHUNK_SCAN_LIMIT = 5000;
/** Rows per read for the readers that need every matching vector (`liveChunks`, `meanRevisionEmbeddings`). */
const VECTOR_PAGE = 1000;
/** A record id as ArcadeDB prints it, the only shape `allChunkRows` inlines into SQL. */
const RID = /^#\d+:\d+$/;
/** Revisions averaged per read in `meanRevisionEmbeddings`. */
const MEAN_BATCH = 100;

/**
 * The live-projection predicate (#83). A chunk or revision-scoped edge is
 * `live` when it belongs to the indexed head of its document's default branch;
 * everything else — older revisions, unmerged branches — is history, kept for
 * the revision diff and `revisionEmbeddingShift` but never served by a
 * workspace-wide read. `IS NULL` keeps rows written before the flag existed
 * visible until `make graph-live-backfill` stamps them, so shipping this
 * changes nothing until the data is reconciled.
 */
const LIVE = '(live IS NULL OR live = true)';

/** An edge row's time axes (#81), in the order `EdgeTemporal` names them. */
const TEMPORAL_COLUMNS = 'validFrom, validTo, ingestedAt, expiredAt, retractedBy, lineage';

function temporalOf(r: Partial<EdgeTemporal>): EdgeTemporal {
  return {
    validFrom: r.validFrom ?? null,
    validTo: r.validTo ?? null,
    ingestedAt: r.ingestedAt ?? null,
    expiredAt: r.expiredAt ?? null,
    retractedBy: r.retractedBy ?? null,
    lineage: r.lineage ?? null,
  };
}

/**
 * A new edge's time axes. A document-level edge (explicit, curated, code) is
 * valid from the moment it is written. A revision-scoped one waits for
 * `stampRevisions`, which reads its revision's times from PG.
 */
function freshTemporal(extractor: string): EdgeTemporal {
  const now = Date.now();
  const scoped = (REVISION_SCOPED_EXTRACTORS as readonly string[]).includes(extractor);
  return {
    validFrom: scoped ? null : now,
    validTo: null,
    ingestedAt: now,
    expiredAt: null,
    retractedBy: null,
    lineage: scoped ? null : 'default',
  };
}

/**
 * The page-permission predicate for a read keyed by `documentId` (#76): the
 * clause to append and its parameter, or null when the read must instead be
 * filtered in memory (`all`, or a list past `ACL_DENY_LIST_MAX`). An empty
 * guest list is still pushed down, as `['']` — no page has an empty id, so it
 * matches nothing, which is the answer.
 */
function aclClause(acl: DocumentAclFilter): { sql: string; params: { aclDocs: string[] } } | null {
  if (acl.kind === 'all' || !acl.pushdown) return null;
  const aclDocs = acl.documentIds.size ? [...acl.documentIds] : [''];
  return {
    sql: acl.kind === 'allow' ? ' AND documentId IN :aclDocs' : ' AND NOT (documentId IN :aclDocs)',
    params: { aclDocs },
  };
}

/**
 * The ACL predicate inside a nearest-neighbour search (#304). While the list
 * fits it is `aclClause`. Past it, a member's filter falls back to the
 * `aclNodes` stamps — the OpenSearch provider's rule — so a denied page does
 * not occupy top-k slots that `aclAdmits` would then empty. A stamp lags a
 * restriction change by one re-stamp tick, which can cost recall, never leak:
 * `aclAdmits` and PG still decide. A guest's long allow list is not pushed.
 */
function annAclClause(acl: DocumentAclFilter): { sql: string; params: Record<string, unknown> } | null {
  const pushed = aclClause(acl);
  if (pushed || acl.kind !== 'deny' || acl.nodeIds.length === 0) return pushed;
  return { sql: ' AND (aclNodes IS NULL OR NOT (aclNodes CONTAINSANY :aclNodeIds))', params: { aclNodeIds: [...acl.nodeIds] } };
}

/** A nearest-neighbour row: `distance` is ArcadeDB's COSINE distance, `1 - cosine`. */
interface NeighbourRow {
  chunkId: string;
  documentId: string;
  revisionId: string;
  text: string;
  headingPath: string[];
  distance: number;
}

/** Fact classes whose edges belong to one revision and so follow its liveness. */
const REVISION_SCOPED_EXTRACTORS = ['frontmatter', 'inferred', 'spec'] as const;
const SCOPED_SQL = `extractor IN [${REVISION_SCOPED_EXTRACTORS.map((e) => `'${e}'`).join(', ')}]`;

/**
 * Relation edge types allowed in the graph (plan.md §6). Edge type names are
 * interpolated into SQL, so everything MUST be validated against this list.
 *
 * The list itself now lives in `@knowledge/contracts`: seven consumers have to
 * agree on it and, until it moved, did not — this file carried eight types, the
 * frontmatter parser and the DTO seven, the workflow canvas five. It is
 * re-exported here so every existing importer of this module is unchanged, and
 * so `assertEdgeType` keeps guarding the same list the writers validate against.
 * Share it; never fork it.
 */
export { RELATION_EDGE_TYPES };

export interface FactInput {
  type: string;
  target: { key: string; type: string; name: string };
  /** plan.md §5 fact classes: explicit / frontmatter (deterministic) / inferred (LLM) / curated, plus code (#236). */
  extractor: 'explicit' | 'frontmatter' | 'inferred' | 'curated' | 'code' | 'spec';
  confidence: number;
  /** Inferred facts carry their source span (plan.md §5). */
  sourceChunkId?: string;
  snippet?: string;
  /**
   * The binding that asserted this edge (#1703). Only `code` facts carry one:
   * a connector's edge set is replaced whole by its own rebuild, so the
   * provenance is what lets one binding's rebuild leave another's alone.
   */
  connectorId?: string;
  /**
   * Whether the edge belongs to the live projection (#83). Only meaningful
   * for revision-scoped classes (frontmatter / inferred / spec); explicit and
   * curated edges are document-level and always live. Defaults to true.
   */
  live?: boolean;
  /**
   * The row's time axes (#81), carried over when an edge is re-keyed
   * (`mergeEntityKey`). Omitted on a fresh write: it is ingested now, and a
   * document-level edge is valid from now on.
   */
  temporal?: EdgeTemporal;
}

/**
 * The two time axes of an edge row (#81), epoch ms. Valid time is the KB's
 * history, stamped from PG revision times (`stampRevisions`); system time is
 * when we wrote and stopped believing the row. Null `validFrom` is a row the
 * backfill has not reached yet, or a branch lineage.
 */
export interface EdgeTemporal {
  validFrom: number | null;
  validTo: number | null;
  ingestedAt: number | null;
  expiredAt: number | null;
  /** `extractor` (re-extraction dropped it) or `user:<id>` (a person retracted it). */
  retractedBy: string | null;
  lineage: Lineage | null;
}

export interface DocumentRelation {
  type: string;
  targetKey: string;
  entityType: string;
  name: string;
  revisionId: string | null;
  extractor: string;
  confidence: number;
  sourceChunkId?: string;
  snippet?: string;
  /** False for edges of a retired revision; legacy rows read as live. */
  live: boolean;
  temporal: EdgeTemporal;
}

/** A revision's facts of one revision-scoped class, replaced whole. */
export interface RevisionFactsInput {
  workspaceId: string;
  documentId: string;
  revisionId: string;
  title: string;
  facts: FactInput[];
  /** Part of the live projection (#83) — see `upsertRevisionChunks`. */
  live: boolean;
}

/** A stored community (#81, #475): its place in the tree, its summary, and every page beneath it. */
export interface StoredCommunity {
  communityId: string;
  level: number;
  parentId: string | null;
  title: string;
  summary: string;
  members: string[];
}

/** One row of the workspace-wide relation graph (Phase 4 traversal). */
export interface WorkspaceRelationGraph {
  edges: Array<{ type: string; documentId: string; targetKey: string; extractor: string; confidence: number }>;
  documents: Record<string, { title: string }>;
  entities: Record<string, { type: string; name: string }>;
}

/**
 * All graph access goes through this service — it is the single injection
 * point for the mandatory server-side workspace predicate (plan.md §6).
 */
/** Every vertex type that carries `workspaceId` — what a workspace's teardown removes (#479). */
export const WORKSPACE_VERTEX_TYPES = ['Chunk', 'DocumentRevision', 'Document', 'Entity', 'Community', 'ChatChunk', 'SessionMessage', 'MemoryUnit', 'VoiceProfile'] as const;

/**
 * The `NoteChunk` type and its plain indexes (#1395, docs/features/88 § The
 * index): one vertex per transcript segment, stamped `ownerId` and `noteId` and
 * **never** a `workspaceId`. A note is filed to a workspace, not owned by one,
 * and a PATCH may re-file it — a stamp would go stale and a vector prefilter on
 * it would hide the note the person just filed there. It therefore joins
 * neither `WORKSPACE_VERTEX_TYPES` nor the teardown: the workspace is a filing
 * hint, and PG re-reads every hit as the final say.
 *
 * Shared by `ensureSchema` (the worker's boot path) and `ensureNoteChunks`
 * (the writer's own, before a note's first write), so the two can never drift.
 */
const NOTE_CHUNK_DDL = [
  'CREATE VERTEX TYPE NoteChunk IF NOT EXISTS',
  'CREATE PROPERTY NoteChunk.noteId IF NOT EXISTS STRING',
  'CREATE PROPERTY NoteChunk.ownerId IF NOT EXISTS STRING',
  'CREATE PROPERTY NoteChunk.segmentIndex IF NOT EXISTS INTEGER',
  'CREATE PROPERTY NoteChunk.text IF NOT EXISTS STRING',
  'CREATE PROPERTY NoteChunk.embedding IF NOT EXISTS ARRAY_OF_FLOATS',
  'CREATE PROPERTY NoteChunk.writtenAt IF NOT EXISTS LONG',
  'CREATE INDEX IF NOT EXISTS ON NoteChunk (ownerId) NOTUNIQUE',
  'CREATE INDEX IF NOT EXISTS ON NoteChunk (noteId) NOTUNIQUE',
] as const;

/**
 * The `VoiceProfile` type and its plain indexes (#1403, docs/features/89 §
 * Voice profiles and § Vector store): one vertex per profile, keyed by the PG
 * row's `profileId` and stamped `workspaceId` and `userId` so a workspace's
 * teardown deletes it with the workspace. No `LSM_VECTOR` line: the vector
 * index is `ensureVectorIndex`'s alone — built at `VOICE_EMBEDDING_DIM`, not at
 * `EMBEDDINGS_DIM` — so its drop-and-rebuild path stays the single owner and a
 * text re-embed never touches it.
 */
const VOICE_PROFILE_DDL = [
  'CREATE VERTEX TYPE VoiceProfile IF NOT EXISTS',
  'CREATE PROPERTY VoiceProfile.profileId IF NOT EXISTS STRING',
  'CREATE PROPERTY VoiceProfile.workspaceId IF NOT EXISTS STRING',
  'CREATE PROPERTY VoiceProfile.userId IF NOT EXISTS STRING',
  'CREATE PROPERTY VoiceProfile.embedding IF NOT EXISTS ARRAY_OF_FLOATS',
  'CREATE INDEX IF NOT EXISTS ON VoiceProfile (profileId) UNIQUE',
  'CREATE INDEX IF NOT EXISTS ON VoiceProfile (workspaceId) NOTUNIQUE',
] as const;

@Injectable()
export class GraphService {
  private readonly logger = new Logger(GraphService.name);

  /** What a reader last learned about each type's vector index: its dimension, or null for none (#304, #339). */
  private readonly vectorIndex = new Map<VectorType, { dimension: number | null; checkedAt: number }>();

  /** The note-chunk bootstrap per dimension (#1395): in flight or done, so the DDL runs once. */
  private readonly noteChunks = new Map<number, Promise<void>>();

  /** The voice-profile bootstrap (#1557): in flight or done, so the DDL runs once per process. */
  private voiceProfiles: Promise<void> | null = null;

  constructor(
    private readonly arcade: ArcadeClient,
    private readonly aliases: EntityAliasService,
    // #1704: the vector-rebuild opt-in. Optional so the hand-built spec
    // harnesses, which construct this positionally, keep working; Nest always
    // resolves it (ConfigModule is global, and ArcadeClient in this very module
    // already requires it). Absent config reads as false — the fail-closed side.
    @Optional() private readonly config?: ConfigService<Env, true>,
  ) {}

  /** Whether `ARCADE_VECTOR_REBUILD` allows the deliberate drop-and-rebuild (#1704). */
  private get vectorRebuildAllowed(): boolean {
    return this.config?.get('ARCADE_VECTOR_REBUILD', { infer: true }) ?? false;
  }

  /** The admin console's ArcadeDB probe (#1238): reads no type, so no workspace predicate applies. */
  async ping(): Promise<void> {
    await this.arcade.query('sql', 'SELECT 1');
  }

  /**
   * Idempotent DDL, applied on worker boot. `vectorDimension` is
   * `EMBEDDINGS_DIM`: it builds the four text types' vector indexes, while the
   * voice index is built at `VOICE_EMBEDDING_DIM` and never joins that loop.
   *
   * Fails closed (#1704): a text type's index at another dimension throws, so
   * `onModuleInit` fails and the worker refuses to start rather than dropping a
   * serving index it cannot write to. `ARCADE_VECTOR_REBUILD=1` is the only
   * opt-in that rebuilds instead.
   */
  async ensureSchema(vectorDimension: number): Promise<void> {
    const statements = [
      'CREATE VERTEX TYPE Document IF NOT EXISTS',
      'CREATE VERTEX TYPE DocumentRevision IF NOT EXISTS',
      'CREATE VERTEX TYPE Chunk IF NOT EXISTS',
      'CREATE VERTEX TYPE Entity IF NOT EXISTS',
      // #81 phase 7: a community of pages with its summary. Structural, not a
      // relation: never in RELATION_EDGE_TYPES, never walked by traversal.
      'CREATE VERTEX TYPE Community IF NOT EXISTS',
      'CREATE EDGE TYPE HAS_REVISION IF NOT EXISTS',
      'CREATE EDGE TYPE HAS_CHUNK IF NOT EXISTS',
      ...RELATION_EDGE_TYPES.map((t) => `CREATE EDGE TYPE ${t} IF NOT EXISTS`),
      'CREATE PROPERTY Document.documentId IF NOT EXISTS STRING',
      'CREATE PROPERTY DocumentRevision.revisionId IF NOT EXISTS STRING',
      'CREATE PROPERTY Chunk.chunkId IF NOT EXISTS STRING',
      'CREATE PROPERTY Chunk.workspaceId IF NOT EXISTS STRING',
      // #304: the type LSM_VECTOR indexes. Declaring it converts nothing
      // already stored, and the index reads those rows as they are.
      'CREATE PROPERTY Chunk.embedding IF NOT EXISTS ARRAY_OF_FLOATS',
      'CREATE PROPERTY Entity.entityKey IF NOT EXISTS STRING',
      'CREATE PROPERTY Entity.workspaceId IF NOT EXISTS STRING',
      'CREATE INDEX IF NOT EXISTS ON Document (documentId) UNIQUE',
      'CREATE INDEX IF NOT EXISTS ON DocumentRevision (revisionId) UNIQUE',
      'CREATE INDEX IF NOT EXISTS ON Chunk (chunkId) UNIQUE',
      'CREATE INDEX IF NOT EXISTS ON Chunk (workspaceId) NOTUNIQUE',
      // #1289: one page's chunks, which `setLiveRevision` and `stampRevisions`
      // update after every job. Without it each UPDATE walked the whole
      // workspace's chunks, embeddings and all. Leading with workspaceId is what
      // makes the planner pick it over Chunk[workspaceId] for `revisionId <>`.
      'CREATE PROPERTY Chunk.documentId IF NOT EXISTS STRING',
      'CREATE PROPERTY Chunk.revisionId IF NOT EXISTS STRING',
      'CREATE INDEX IF NOT EXISTS ON Chunk (workspaceId, documentId, revisionId) NOTUNIQUE',
      'CREATE INDEX IF NOT EXISTS ON Entity (workspaceId, entityKey) UNIQUE',
      'CREATE PROPERTY Community.workspaceId IF NOT EXISTS STRING',
      'CREATE INDEX IF NOT EXISTS ON Community (workspaceId) NOTUNIQUE',
      'CREATE VERTEX TYPE SessionMessage IF NOT EXISTS',
      'CREATE PROPERTY SessionMessage.messageId IF NOT EXISTS STRING',
      'CREATE PROPERTY SessionMessage.workspaceId IF NOT EXISTS STRING',
      'CREATE PROPERTY SessionMessage.ownerId IF NOT EXISTS STRING',
      'CREATE PROPERTY SessionMessage.embedding IF NOT EXISTS ARRAY_OF_FLOATS',
      'CREATE INDEX IF NOT EXISTS ON SessionMessage (messageId) UNIQUE',
      'CREATE INDEX IF NOT EXISTS ON SessionMessage (workspaceId, ownerId) NOTUNIQUE',
      'CREATE VERTEX TYPE ChatChunk IF NOT EXISTS',
      'CREATE PROPERTY ChatChunk.chunkId IF NOT EXISTS STRING',
      'CREATE PROPERTY ChatChunk.workspaceId IF NOT EXISTS STRING',
      'CREATE PROPERTY ChatChunk.bindingId IF NOT EXISTS STRING',
      'CREATE PROPERTY ChatChunk.embedding IF NOT EXISTS ARRAY_OF_FLOATS',
      'CREATE INDEX IF NOT EXISTS ON ChatChunk (chunkId) UNIQUE',
      'CREATE INDEX IF NOT EXISTS ON ChatChunk (workspaceId) NOTUNIQUE',
      // #986: one retained memory's vector, and nothing a reader could show.
      'CREATE VERTEX TYPE MemoryUnit IF NOT EXISTS',
      'CREATE PROPERTY MemoryUnit.unitId IF NOT EXISTS STRING',
      'CREATE PROPERTY MemoryUnit.workspaceId IF NOT EXISTS STRING',
      'CREATE PROPERTY MemoryUnit.bankId IF NOT EXISTS STRING',
      'CREATE PROPERTY MemoryUnit.embedding IF NOT EXISTS ARRAY_OF_FLOATS',
      'CREATE INDEX IF NOT EXISTS ON MemoryUnit (unitId) UNIQUE',
      'CREATE INDEX IF NOT EXISTS ON MemoryUnit (workspaceId) NOTUNIQUE',
      ...NOTE_CHUNK_DDL,
      ...VOICE_PROFILE_DDL,
    ];
    for (const s of statements) {
      try {
        await this.arcade.command('sql', s);
      } catch (e) {
        // Older ArcadeDB versions may not support IF NOT EXISTS on every DDL form.
        this.logger.warn(`DDL skipped ("${s}"): ${(e as Error).message}`);
      }
    }

    // Tolerating each statement individually is right — but tolerating ALL of
    // them is not. Verify the result instead of trusting it: if the types are
    // absent the worker cannot index anything, and without this check that
    // surfaces hours later as an endless stream of jobs failing on "Type with
    // name 'Chunk' was not found", with the real cause (a 403 at boot) already
    // scrolled out of the logs. Throwing here fails onModuleInit, so the worker
    // refuses to start rather than pretending to work.
    const REQUIRED_TYPES = ['Document', 'DocumentRevision', 'Chunk', 'Entity', 'HAS_REVISION', 'HAS_CHUNK'];
    const existing = new Set(
      stringArray((await this.arcade.query<{ name?: string }>('sql', 'select from schema:types'))
        .map((t) => t.name)),
    );
    const missing = REQUIRED_TYPES.filter((t) => !existing.has(t));
    if (missing.length > 0) {
      throw new Error(
        `ArcadeDB schema bootstrap failed: missing ${missing.join(', ')}. ` +
          'Every CREATE above was rejected. The usual cause is permissions, not the DDL: ArcadeDB answers 403 ' +
          "\"User is not allowed to update schema\" when ARCADE_USER has no admin group ON THIS DATABASE — a " +
          'database-scoped entry with a null group silently shadows a server-wide {"*":["admin"]}. See the ' +
          'defaultDatabases note in docker-compose.prod.yml; the group is the third bracket element.',
      );
    }

    // #1704: one flag for the four text types. A mismatch fails the boot
    // (fail-closed) unless ARCADE_VECTOR_REBUILD asks for the rebuild.
    const mismatch: MismatchPolicy = this.vectorRebuildAllowed ? 'rebuild' : 'fail-closed';
    await this.ensureVectorIndex('Chunk', vectorDimension, mismatch);
    await this.ensureVectorIndex('SessionMessage', vectorDimension, mismatch);
    await this.ensureVectorIndex('ChatChunk', vectorDimension, mismatch);
    await this.ensureVectorIndex('MemoryUnit', vectorDimension, mismatch);
    await this.ensureVectorIndex('NoteChunk', vectorDimension, mismatch);
    // Its own width (#1403): outside the loop, so a change of EMBEDDINGS_DIM
    // never rebuilds the voice index at the wrong dimension. It keeps the
    // unconditional rebuild — a code constant cannot suffer the accident #1704
    // guards against, so the flag never gates it.
    await this.ensureVectorIndex('VoiceProfile', VOICE_EMBEDDING_DIM, 'rebuild');
  }

  /**
   * The `NoteChunk` type, its indexes and its vector index, before a note's
   * first write (#1395, docs/features/88 § The index).
   *
   * `ensureSchema` runs only when an **ingestion** job processes — the worker's
   * boot path — so a fresh install whose first work is a note would index
   * against a type nobody created. This is the note side's own bootstrap:
   * public, idempotent and memoized per dimension, so the writer may ask before
   * every note and only the first call runs the DDL. A failed attempt is not
   * memoized — the next call retries, and the caller's failure is the note's
   * vectors being absent, which its lexical leg does not need.
   *
   * Throws when the type still does not exist: an insert against a missing
   * type fails with a message that no longer names the cause.
   */
  async ensureNoteChunks(dimension: number): Promise<void> {
    let pending = this.noteChunks.get(dimension);
    if (!pending) {
      pending = this.createNoteChunks(dimension);
      this.noteChunks.set(dimension, pending);
      // A rejected promise stays rejected for every later caller; dropping it
      // from the map is what makes the next call a retry.
      void pending.catch(() => this.noteChunks.delete(dimension));
    }
    return pending;
  }

  private async createNoteChunks(dimension: number): Promise<void> {
    for (const statement of NOTE_CHUNK_DDL) {
      try {
        await this.arcade.command('sql', statement);
      } catch (e) {
        // The same tolerance `ensureSchema` has for older ArcadeDB versions.
        this.logger.warn(`DDL skipped ("${statement}"): ${(e as Error).message}`);
      }
    }
    const [row] = await this.arcade.query<{ name?: string }>('sql', "SELECT name FROM schema:types WHERE name = 'NoteChunk'");
    if (row?.name !== 'NoteChunk') {
      throw new Error(
        'ArcadeDB schema bootstrap failed: missing NoteChunk. Every CREATE above was rejected — the usual cause is ' +
          'permissions, not the DDL (see the ensureSchema note on ARCADE_USER).',
      );
    }
    // #1704: the reader path degrades open — a mismatch returns without DDL,
    // and the reader keeps its fallback, as when the index is unavailable.
    await this.ensureVectorIndex('NoteChunk', dimension, this.vectorRebuildAllowed ? 'rebuild' : 'degrade-open');
  }

  /**
   * The HNSW index `searchChunks` and `searchRevisionChunks` read (#304).
   *
   * **One index, one dimension, and the existing one wins** (#1704). On
   * 2026-12-09 a dev worker booted against the production store at the repo's
   * dev default and rebuilt all four text indexes at 384 over a 4096 index;
   * every ingestion job since failed. A warning was not a guard, so the
   * mismatch branch asks `mismatch` what to do instead:
   *
   * - `rebuild` — the deliberate path: `ARCADE_VECTOR_REBUILD=1` on the boot or
   *   reader path, and `VoiceProfile` always (#1403). Drop, then create.
   * - `fail-closed` — `ensureSchema`'s boot: log both dimensions and throw, so
   *   `onModuleInit` fails and the worker refuses to start. The index is
   *   untouched.
   * - `degrade-open` — `ensureNoteChunks`' reader path: log and return without
   *   DDL; the reader degrades exactly as it does when the index is
   *   unavailable.
   *
   * No index at all still creates one at the configured dimension, flag or not:
   * a fresh install needs it. DDL failures stay non-fatal (the catch below) —
   * without the index every reader falls back — except the fail-closed guard's
   * own error, which is typed to survive the catch.
   *
   * During a deliberate rebuild ArcadeDB skips every stored vector of another
   * length while it builds (they stay in the type, unindexed, and updating their
   * other fields still works), and refuses to insert one afterwards. So during a
   * reindex the vector leg ranks only the chunks already re-embedded, BM25 finds
   * the rest, and a stale vector is never compared — the rule the scan applied by
   * skipping lengths that differ from the query's.
   */
  private async ensureVectorIndex(type: VectorType, dimension: number, mismatch: MismatchPolicy): Promise<void> {
    if (!Number.isInteger(dimension) || dimension <= 0) {
      this.logger.error(`Vector index skipped: the ${type} index's configured dimension ${dimension} is not a positive integer.`);
      return;
    }
    try {
      const current = await this.readVectorIndexDimension(type);
      if (current === dimension) return;
      if (current !== null && mismatch !== 'rebuild') {
        const message =
          `The ${type} vector index is for ${current} dimensions, but this process is configured for ${dimension}. ` +
          'Refusing to drop and rebuild it: a process that cannot write vectors of the index\'s dimension must not ' +
          'destroy the serving index. Set ARCADE_VECTOR_REBUILD=1 to rebuild deliberately.';
        this.logger.error(message);
        if (mismatch === 'fail-closed') throw new VectorIndexMismatchError(message);
        return;
      }
      if (current !== null) {
        this.logger.warn(
          `Deliberately rebuilding the ${type} vector index: it is for ${current} dimensions, the type's configured dimension is ${dimension}.`,
        );
        await this.arcade.command('sql', `DROP INDEX \`${type}[embedding]\``);
      }
      const started = Date.now();
      const [row] = await this.arcade.command<{ totalIndexed?: number }>(
        'sql',
        `CREATE INDEX IF NOT EXISTS ON ${type} (embedding) LSM_VECTOR METADATA { dimensions: ${dimension}, similarity: 'COSINE' }`,
      );
      this.logger.log(`${type} vector index ready (${dimension} dimensions, ${row?.totalIndexed ?? 0} vectors, ${Date.now() - started} ms).`);
    } catch (e) {
      if (e instanceof VectorIndexMismatchError) throw e;
      this.logger.error(`${type} vector index unavailable, its vector search falls back: ${(e as Error).message}`);
    } finally {
      this.vectorIndex.delete(type);
    }
  }

  /** The dimension of a type's vector index, or null when there is none. `type` is a code constant, never input. */
  private async readVectorIndexDimension(type: VectorType = 'Chunk'): Promise<number | null> {
    const [row] = await this.arcade.query<{ indexes?: Array<{ name?: string; dimensions?: number }> }>(
      'sql',
      `SELECT indexes FROM schema:types WHERE name = '${type}'`,
    );
    const index = row?.indexes?.find((i) => i.name === `${type}[embedding]`);
    return index && typeof index.dimensions === 'number' ? index.dimensions : null;
  }

  /**
   * Whether a query of this length can be answered by the index. Cached for
   * `VECTOR_INDEX_RECHECK_MS`, because only the worker builds the index: the
   * API learns of it within that window and scans until then.
   */
  private async vectorIndexFits(dimension: number, type: VectorType = 'Chunk'): Promise<boolean> {
    const now = Date.now();
    let known = this.vectorIndex.get(type);
    if (!known || now - known.checkedAt > VECTOR_INDEX_RECHECK_MS) {
      known = { dimension: await this.readVectorIndexDimension(type).catch(() => null), checkedAt: now };
      this.vectorIndex.set(type, known);
    }
    return known.dimension === dimension;
  }

  /**
   * The `k` nearest chunks matching `where`, through the index, so nothing
   * outside `where` can take a top-k slot. Null when the index cannot answer
   * — none yet, another dimension, or a rejected query — and the caller scans.
   *
   * Two rounds (#1288). First the `k × VECTOR_OVERFETCH` nearest of the whole
   * index, with `where` on the outer query: when at least `k` of them match,
   * they are the top-k of the matching set. Otherwise — a small workspace in a
   * shared index, a narrow allow-list, an old as-of point — `where` goes
   * **inside** the HNSW walk (`filter`). That form makes ArcadeDB collect every
   * matching RID first, a cost that grows with the workspace's chunk count
   * (~100–700 ms at 6.7k chunks against ~10 ms for the first round), which is
   * why it runs only when the matching set is rare among the nearest.
   *
   * `where` is a predicate over Chunk built only from code constants and bound
   * parameters, and always begins with the workspace predicate; both rounds
   * apply it to the rows they return, and the workspace is checked again here,
   * so a store that ignored the filter still could not hand back another
   * tenant's chunk. ArcadeDB's COSINE `distance` is `1 - cosine` for any
   * vectors, normalized or not, so `score` is the cosine the scan computed and
   * every threshold calibrated on it holds.
   */
  private async nearestChunks(
    queryEmbedding: number[],
    k: number,
    where: string,
    params: Record<string, unknown> & { workspaceId: string },
  ): Promise<ChunkHit[] | null> {
    if (k <= 0) return [];
    if (!(await this.vectorIndexFits(queryEmbedding.length))) return null;
    const columns = 'chunkId, documentId, revisionId, workspaceId, text, headingPath, distance';
    const wanted = Math.floor(k);
    try {
      const overfetch = wanted * VECTOR_OVERFETCH;
      let rows = await this.arcade.query<NeighbourRow & { workspaceId: string }>(
        'sql',
        `SELECT ${columns} FROM (SELECT expand(vector.neighbors('${VECTOR_INDEX}', :queryVector, :k, { efSearch: ${Math.max(VECTOR_EF_SEARCH, overfetch)} }))) WHERE ${where}`,
        { ...params, queryVector: queryEmbedding, k: overfetch },
      );
      if (rows.length < wanted) {
        rows = await this.arcade.query<NeighbourRow & { workspaceId: string }>(
          'sql',
          `SELECT ${columns} FROM (SELECT expand(vector.neighbors('${VECTOR_INDEX}', :queryVector, :k, { efSearch: ${Math.max(VECTOR_EF_SEARCH, wanted)}, filter: (SELECT @rid FROM Chunk WHERE ${where}) }))) WHERE workspaceId = :workspaceId`,
          { ...params, queryVector: queryEmbedding, k: wanted },
        );
      }
      return rows
        .filter((r) => r.workspaceId === params.workspaceId)
        .map((r) => ({
          chunkId: r.chunkId,
          documentId: r.documentId,
          revisionId: r.revisionId,
          text: r.text ?? '',
          headingPath: r.headingPath ?? [],
          score: 1 - r.distance,
        }))
        .sort((a, b) => b.score - a.score);
    } catch (e) {
      this.logger.warn(`Vector index query failed, scanning instead: ${(e as Error).message}`);
      this.vectorIndex.delete('Chunk');
      return null;
    }
  }

  /**
   * Every Chunk row matching `where`, vectors included, for the readers that
   * need each vector rather than the nearest few (#304). No cap: a page is
   * averaged over all of its chunks, and the calibration backtest sees the
   * whole corpus.
   *
   * It reads the matching RIDs first (no vectors), then loads them
   * `VECTOR_PAGE` at a time by RID, re-applying `where` so the workspace
   * predicate holds on every read. Not keyset paging (`@rid > :last ORDER BY
   * @rid`): on 26.10.2 that ordering is not global once the planner splits
   * the live predicate's `OR` into two branches, and a page boundary then
   * skips rows (measured: 1,888 of 1,889).
   */
  private async allChunkRows<T>(fields: string, where: string, params: Record<string, unknown>): Promise<T[]> {
    const rids = (await this.arcade.query<{ rid?: string }>('sql', `SELECT @rid AS rid FROM Chunk WHERE ${where}`, params))
      .map((r) => r.rid)
      .filter((rid): rid is string => typeof rid === 'string' && RID.test(rid));
    const out: T[] = [];
    for (let at = 0; at < rids.length; at += VECTOR_PAGE) {
      // RIDs are inlined (a target list cannot be a parameter) after RID.test.
      const target = rids.slice(at, at + VECTOR_PAGE).join(', ');
      out.push(...(await this.arcade.query<T>('sql', `SELECT ${fields} FROM [${target}] WHERE ${where}`, params)));
    }
    return out;
  }

  /**
   * Idempotent (re)index of a revision: previous chunks for the revision are
   * dropped, then the Document/Revision vertices and chunk vertices+edges are
   * recreated. Safe to run on BullMQ retries.
   *
   * `live` stamps the chunks as part of the live projection (#83): true only
   * for the head of the document's default branch. A non-live revision's
   * chunks are still written — the MR diff and `revisionEmbeddingShift` read
   * them by revision id — but no workspace-wide read returns them.
   *
   * `aclNodes` is the page's `restricted_by` as indexing read it (#76), stamped
   * on the Document vertex and every chunk. A stamp only prefilters: reads are
   * decided by the `DocumentAclFilter` read from PG, and `AclRestampSweeper`
   * rewrites the stamps whenever `restricted_by` changes afterwards.
   */
  async upsertRevisionChunks(input: {
    workspaceId: string;
    documentId: string;
    revisionId: string;
    title: string;
    chunks: ChunkInput[];
    live: boolean;
    aclNodes: string[];
  }): Promise<void> {
    const { workspaceId, documentId, revisionId, title, chunks, live, aclNodes } = input;
    // #817: one transaction, so a reader sees the old chunks or the new ones,
    // never the page missing between the DELETE and the last CREATE. Each
    // chunk's values are bound under its index; nothing is inlined.
    const params: Record<string, unknown> = { workspaceId, documentId, revisionId, title, live, aclNodes, aclRestricted: aclNodes.length > 0 };
    const statements = [
      'BEGIN',
      'DELETE FROM Chunk WHERE revisionId = :revisionId',
      'DELETE FROM DocumentRevision WHERE revisionId = :revisionId',
      'UPDATE Document SET documentId = :documentId, workspaceId = :workspaceId, title = :title, aclNodes = :aclNodes, aclRestricted = :aclRestricted UPSERT WHERE documentId = :documentId',
      'CREATE VERTEX DocumentRevision SET revisionId = :revisionId, documentId = :documentId, workspaceId = :workspaceId',
      'CREATE EDGE HAS_REVISION FROM (SELECT FROM Document WHERE documentId = :documentId) TO (SELECT FROM DocumentRevision WHERE revisionId = :revisionId)',
    ];
    chunks.forEach((chunk, i) => {
      Object.assign(params, {
        [`chunkId${i}`]: chunk.chunkId,
        [`idx${i}`]: chunk.index,
        [`text${i}`]: chunk.text,
        [`headingPath${i}`]: chunk.headingPath,
        [`embedding${i}`]: chunk.embedding,
      });
      statements.push(
        `CREATE VERTEX Chunk SET chunkId = :chunkId${i}, idx = :idx${i}, workspaceId = :workspaceId, documentId = :documentId, revisionId = :revisionId, live = :live, text = :text${i}, headingPath = :headingPath${i}, embedding = :embedding${i}, aclNodes = :aclNodes, aclRestricted = :aclRestricted`,
        `CREATE EDGE HAS_CHUNK FROM (SELECT FROM DocumentRevision WHERE revisionId = :revisionId) TO (SELECT FROM Chunk WHERE chunkId = :chunkId${i})`,
      );
    });
    statements.push('COMMIT');
    await this.arcade.command('sqlscript', statements.join(';\n'), params);
  }

  /** A citable passage for a title match even when the body never says the title. */
  async openingChunks(workspaceId: string, documentIds: string[]): Promise<ChunkHit[]> {
    if (!documentIds.length) return [];
    const rows = await this.arcade.query<Omit<ChunkHit, 'score'>>(
      'sql',
      `SELECT chunkId, documentId, revisionId, text, headingPath FROM Chunk
       WHERE workspaceId = :workspaceId AND documentId IN :documentIds AND idx = 0 AND ${LIVE}`,
      { workspaceId, documentIds },
    );
    // Exact lexical evidence, never a vector score.
    return rows.map(row => ({ ...row, score: 1 }));
  }

  /**
   * A revision's chunks in full, as written, in order: the document detail
   * page's chunk list, and the re-mirror into the BM25 index after a failed
   * write (#173). Reading what the graph holds rather
   * than re-chunking the source keeps the chunk ids the two stores fuse on in
   * step, whatever the chunker has become since.
   */
  async getRevisionChunkTexts(
    workspaceId: string,
    revisionId: string,
  ): Promise<Array<{ chunkId: string; documentId: string; index: number; text: string; headingPath: string[] }>> {
    const rows = await this.arcade.query<{ chunkId: string; documentId: string; idx: number; text: string; headingPath: string[] }>(
      'sql',
      'SELECT chunkId, documentId, idx, text, headingPath FROM Chunk WHERE workspaceId = :workspaceId AND revisionId = :revisionId ORDER BY idx',
      { workspaceId, revisionId },
    );
    return rows.map((r) => ({
      chunkId: r.chunkId,
      documentId: r.documentId,
      index: r.idx,
      text: r.text ?? '',
      headingPath: r.headingPath ?? [],
    }));
  }

  /**
   * Embedding shift between two revisions (plan.md §8 semantic diff):
   * 1 - cosine(mean chunk embedding). Null when either side has no indexed
   * chunks. Lives here so raw vectors never leave the graph layer.
   */
  async revisionEmbeddingShift(
    workspaceId: string,
    fromRevisionId: string,
    toRevisionId: string,
  ): Promise<{ score: number; meaningful: boolean } | null> {
    const means = await this.meanRevisionEmbeddings(workspaceId, [fromRevisionId, toRevisionId]);
    const a = means.get(fromRevisionId);
    const b = means.get(toRevisionId);
    if (!a || !b || a.length !== b.length) return null;
    const score = Math.max(0, 1 - cosine(a, b));
    return { score: Number(score.toFixed(4)), meaningful: score >= 0.1 };
  }

  /**
   * The mean chunk embedding of each revision (#74, the auditor's duplicate
   * check), one read per batch rather than one per page. A revision with no
   * indexed chunks is absent from the map. Raw vectors stay in the graph
   * layer's callers only as means — never a chunk's own vector.
   */
  async meanRevisionEmbeddings(workspaceId: string, revisionIds: readonly string[]): Promise<Map<string, number[]>> {
    const sums = new Map<string, { sum: number[]; n: number }>();
    for (let at = 0; at < revisionIds.length; at += MEAN_BATCH) {
      const batch = revisionIds.slice(at, at + MEAN_BATCH);
      const rows = await this.allChunkRows<{ revisionId: string; embedding: number[] }>(
        'revisionId, embedding',
        'workspaceId = :workspaceId AND revisionId IN :revisionIds',
        { workspaceId, revisionIds: [...batch] },
      );
      for (const r of rows) {
        if (!Array.isArray(r.embedding) || r.embedding.length === 0) continue;
        const acc = sums.get(r.revisionId);
        if (!acc) sums.set(r.revisionId, { sum: [...r.embedding], n: 1 });
        else if (acc.sum.length === r.embedding.length) {
          for (let i = 0; i < acc.sum.length; i++) acc.sum[i] += r.embedding[i];
          acc.n += 1;
        }
      }
    }
    return new Map([...sums].map(([id, { sum, n }]) => [id, sum.map((v) => v / n)]));
  }

  /** Upsert the Document vertex (needed when relations arrive before first indexing). */
  async upsertDocumentVertex(workspaceId: string, documentId: string, title: string): Promise<void> {
    await this.arcade.command(
      'sql',
      'UPDATE Document SET documentId = :documentId, workspaceId = :workspaceId, title = :title UPSERT WHERE documentId = :documentId',
      { documentId, workspaceId, title },
    );
  }

  /**
   * Rewrite a page's `aclNodes` stamps on its Document vertex and every chunk
   * of every revision (#76), after its `restricted_by` changed. Stamps only —
   * nothing is re-embedded or re-chunked.
   */
  async restampDocument(workspaceId: string, documentId: string, aclNodes: string[]): Promise<void> {
    const params = { workspaceId, documentId, aclNodes, aclRestricted: aclNodes.length > 0 };
    for (const type of ['Document', 'Chunk']) {
      await this.arcade.command(
        'sql',
        `UPDATE ${type} SET aclNodes = :aclNodes, aclRestricted = :aclRestricted WHERE workspaceId = :workspaceId AND documentId = :documentId`,
        params,
      );
    }
  }

  /**
   * Erase a document from the graph: its chunks, its revision vertices and the
   * document vertex itself.
   *
   * Deleting a vertex in ArcadeDB removes the edges attached to it, so the
   * document's relation edges (DESCRIBES, DEPENDS_ON, …) go with the Document
   * vertex and need no separate pass — the same reason `upsertRevisionChunks`
   * can re-index by deleting a revision's vertices outright.
   *
   * Carries the mandatory workspace predicate like every other query here
   * (plan.md §6): a document id is not a capability, and a delete is the last
   * place to start trusting one.
   */
  /** Private session vectors carry no transcript, title or tool metadata. */
  async sessionVectorPage(workspaceId: string, after: string, limit: number) {
    return this.arcade.query<{ messageId: string; signature: string }>(
      'sql',
      'SELECT messageId, signature FROM SessionMessage WHERE workspaceId = :workspaceId AND messageId > :after ORDER BY messageId LIMIT :limit',
      { workspaceId, after, limit },
    );
  }

  async saveSessionVector(input: { workspaceId: string; ownerId: string; messageId: string; signature: string; embedding: number[] }) {
    await this.arcade.command('sql',
      'UPDATE SessionMessage SET workspaceId = :workspaceId, ownerId = :ownerId, messageId = :messageId, signature = :signature, embedding = :embedding UPSERT WHERE workspaceId = :workspaceId AND messageId = :messageId',
      input,
    );
  }

  async deleteSessionVectors(workspaceId: string, ids: string[]) {
    if (ids.length) await this.arcade.command('sql',
      'DELETE FROM SessionMessage WHERE workspaceId = :workspaceId AND messageId IN :ids', { workspaceId, ids });
  }

  async nearestSessionMessages(workspaceId: string, ownerId: string, signature: string, vector: number[]) {
    if (!await this.vectorIndexFits(vector.length, 'SessionMessage')) return [];
    const rows = await this.arcade.query<{ messageId: string; distance: number }>('sql',
      `SELECT messageId, distance FROM (
         SELECT expand(vector.neighbors('SessionMessage[embedding]', :vector, 80, {
           efSearch: ${VECTOR_EF_SEARCH}, filter: (SELECT @rid FROM SessionMessage
             WHERE workspaceId = :workspaceId AND ownerId = :ownerId AND signature = :signature)
         }))) WHERE workspaceId = :workspaceId AND ownerId = :ownerId AND signature = :signature`,
      { workspaceId, ownerId, signature, vector },
    );
    return rows.map(row => ({ id: row.messageId, score: 1 - row.distance }));
  }

  /**
   * One chat window's vector (#339) — vector only: the text, the thread and
   * every ACL fact live in PG (`chat_chunks`), which a search joins as the
   * final say, so the vertex carries nothing a reader could show. Written before its PG row, so a crash
   * leaves only a vector with no row — which no search returns (it joins the
   * row) and the indexer's reap removes.
   */
  async upsertChatChunk(input: { workspaceId: string; bindingId: string; chunkId: string; embedding: number[]; writtenAt: number }): Promise<void> {
    await this.arcade.command(
      'sql',
      'UPDATE ChatChunk SET chunkId = :chunkId, workspaceId = :workspaceId, bindingId = :bindingId, embedding = :embedding, writtenAt = :writtenAt UPSERT WHERE chunkId = :chunkId',
      input,
    );
  }

  /**
   * The chat windows nearest a query, among `bindingIds` only — the bindings
   * the caller may read, decided in PG before this runs. The binding filter
   * is inside the HNSW walk, so an unreadable window never takes a slot; the
   * workspace predicate leads it and is repeated outside. Empty when there is
   * no index of the query's dimension: chat has no scan fallback, and its
   * full-text leg still answers.
   */
  async nearestChatChunks(
    workspaceId: string,
    queryEmbedding: number[],
    k: number,
    bindingIds: string[],
  ): Promise<Array<{ chunkId: string; score: number }>> {
    if (k <= 0 || bindingIds.length === 0 || !(await this.vectorIndexFits(queryEmbedding.length, 'ChatChunk'))) return [];
    try {
      const rows = await this.arcade.query<{ chunkId: string; workspaceId: string; distance: number }>(
        'sql',
        `SELECT chunkId, workspaceId, distance FROM (SELECT expand(vector.neighbors('ChatChunk[embedding]', :queryVector, :k, { efSearch: ${Math.max(VECTOR_EF_SEARCH, Math.floor(k))}, filter: (SELECT @rid FROM ChatChunk WHERE workspaceId = :workspaceId AND bindingId IN :bindingIds) }))) WHERE workspaceId = :workspaceId`,
        { workspaceId, bindingIds, queryVector: queryEmbedding, k: Math.floor(k) },
      );
      return rows
        .filter((r) => r.workspaceId === workspaceId)
        .map((r) => ({ chunkId: r.chunkId, score: 1 - r.distance }))
        .sort((a, b) => b.score - a.score);
    } catch (e) {
      this.logger.warn(`Chat vector query failed, full text only: ${(e as Error).message}`);
      this.vectorIndex.delete('ChatChunk');
      return [];
    }
  }

  /** Every chat window vector of a workspace, by id and write time (epoch ms) — what the reap compares with PG. */
  async chatChunkIds(workspaceId: string): Promise<Array<{ chunkId: string; writtenAt: number }>> {
    const rows = await this.arcade.query<{ chunkId?: string; writtenAt?: number }>(
      'sql',
      'SELECT chunkId, writtenAt FROM ChatChunk WHERE workspaceId = :workspaceId',
      { workspaceId },
    );
    return rows.flatMap((r) => (typeof r.chunkId === 'string' ? [{ chunkId: r.chunkId, writtenAt: Number(r.writtenAt ?? 0) }] : []));
  }

  async deleteChatChunks(workspaceId: string, chunkIds: string[]): Promise<void> {
    if (chunkIds.length === 0) return;
    await this.arcade.command('sql', 'DELETE FROM ChatChunk WHERE workspaceId = :workspaceId AND chunkId IN :chunkIds', {
      workspaceId,
      chunkIds,
    });
  }

  /**
   * One profile's vector (#1403, docs/features/89 § Voice profiles): vector
   * first, then the PG row, so a crash between the two leaves a profile that can
   * never match — never a vector nobody owns. Both predicates are mandatory: a
   * delete is the last place to start trusting an id, and `DELETE VERTEX` does
   * not parse on the pinned ArcadeDB.
   *
   * Called by `VoiceProfileService` on every delete shape and by
   * `writeVoiceProfile` before a write, so a re-enroll replaces instead of
   * doubling.
   */
  async deleteVoiceProfile(profileId: string, workspaceId: string): Promise<void> {
    await this.arcade.command('sql', 'DELETE FROM VoiceProfile WHERE profileId = :profileId AND workspaceId = :workspaceId', {
      profileId,
      workspaceId,
    });
  }

  /**
   * The one vector a profile has (#1557, docs/features/89 § Vector store):
   * delete this `profileId`'s vertex, then create it with the new embedding.
   *
   * **Delete, then create — never an upsert on `profileId`.** The form
   * `upsertRevisionChunks` uses leans on `Document[documentId]`, a unique index
   * whose key is the whole predicate; the `VoiceProfile` unique index is on
   * `profileId` alone while the delete carries both predicates, and
   * delete-then-create is what provably replaces a re-enroll with one vertex.
   * A crash in between leaves a profile with no vector — never matchable and
   * re-enrollable, which the doc accepts.
   *
   * `embedding` is bound as an array parameter, as `upsertRevisionChunks` binds
   * each chunk's: nothing is inlined into the statement.
   */
  async writeVoiceProfile(workspaceId: string, profileId: string, userId: string, embedding: number[]): Promise<void> {
    await this.deleteVoiceProfile(profileId, workspaceId);
    await this.arcade.command(
      'sql',
      'CREATE VERTEX VoiceProfile SET profileId = :profileId, workspaceId = :workspaceId, userId = :userId, embedding = :embedding',
      { profileId, workspaceId, userId, embedding },
    );
  }

  /**
   * The active profiles nearest a query (#1404, 3.2, docs/features/89 § Vector
   * store).
   *
   * **Both predicates, inside and outside the walk.** `workspaceId` and the
   * `profileIds` allow-list lead the HNSW filter, so another tenant's profile —
   * or a revoked one the caller's PG read already excluded — never takes a `k`
   * slot, and both are repeated in the outer query as the defensive re-check.
   * `profileIds` is the caller's Postgres set (current consent, pinned
   * model/dimension, owner still a member), so an orphan vector is dropped
   * here by construction; `SpeakerMatchService` re-filters against PG again
   * before it trusts a row.
   *
   * Empty when there is no index of the query's dimension or the query fails:
   * matching is best-effort, and a missed suggestion is the doc's fallback,
   * never a failed transcription. A failed query also drops the cached index
   * flag, so the next run re-reads the schema rather than trusting a dimension
   * that did not answer.
   */
  async nearestVoiceProfiles(
    workspaceId: string,
    profileIds: readonly string[],
    queryEmbedding: readonly number[],
    k: number,
  ): Promise<Array<{ profileId: string; userId: string; score: number }>> {
    if (k <= 0 || profileIds.length === 0 || !(await this.vectorIndexFits(queryEmbedding.length, 'VoiceProfile'))) return [];
    try {
      const rows = await this.arcade.query<{ profileId: string; userId: string; workspaceId: string; distance: number }>(
        'sql',
        `SELECT profileId, userId, workspaceId, distance FROM (SELECT expand(vector.neighbors('VoiceProfile[embedding]', :queryVector, :k, { efSearch: ${Math.max(VECTOR_EF_SEARCH, Math.floor(k))}, filter: (SELECT @rid FROM VoiceProfile WHERE workspaceId = :workspaceId AND profileId IN :profileIds) }))) WHERE workspaceId = :workspaceId`,
        { workspaceId, profileIds, queryVector: queryEmbedding, k: Math.floor(k) },
      );
      return rows
        .filter((r) => r.workspaceId === workspaceId && typeof r.profileId === 'string' && typeof r.userId === 'string')
        .map((r) => ({ profileId: r.profileId, userId: r.userId, score: 1 - r.distance }))
        .sort((a, b) => b.score - a.score);
    } catch (e) {
      this.logger.warn(`Voice vector query failed, no match this run: ${(e as Error).message}`);
      this.vectorIndex.delete('VoiceProfile');
      return [];
    }
  }

  /**
   * The `VoiceProfile` type, its indexes and its 192-d vector index, before a
   * profile's first write (#1557, docs/features/89 § Vector store).
   *
   * `ensureSchema` runs on the worker's boot, but an enrollment can land before
   * any ingestion job created the type — and the first write would fail against
   * a type nobody built. This is the voice side's own bootstrap, the
   * `ensureNoteChunks` shape: public, idempotent and memoized, the DDL and the
   * index once per process. A failed attempt is dropped from the memo so the
   * next call retries.
   *
   * Throws when the type still does not exist: an insert against a missing type
   * fails with a message that no longer names the cause.
   */
  async ensureVoiceProfiles(): Promise<void> {
    if (!this.voiceProfiles) {
      this.voiceProfiles = this.createVoiceProfiles();
      // A rejected promise stays rejected for every later caller; dropping it
      // is what makes the next enrollment a retry.
      void this.voiceProfiles.catch(() => {
        this.voiceProfiles = null;
      });
    }
    return this.voiceProfiles;
  }

  private async createVoiceProfiles(): Promise<void> {
    for (const statement of VOICE_PROFILE_DDL) {
      try {
        await this.arcade.command('sql', statement);
      } catch (e) {
        // The same tolerance `ensureSchema` has for older ArcadeDB versions.
        this.logger.warn(`DDL skipped ("${statement}"): ${(e as Error).message}`);
      }
    }
    const [row] = await this.arcade.query<{ name?: string }>('sql', "SELECT name FROM schema:types WHERE name = 'VoiceProfile'");
    if (row?.name !== 'VoiceProfile') {
      throw new Error(
        'ArcadeDB schema bootstrap failed: missing VoiceProfile. Every CREATE above was rejected — the usual cause is ' +
          'permissions, not the DDL (see the ensureSchema note on ARCADE_USER).',
      );
    }
    // #1704: never gated on the flag — a code constant cannot suffer the accident.
    await this.ensureVectorIndex('VoiceProfile', VOICE_EMBEDDING_DIM, 'rebuild');
  }

  /**
   * Whether a memory's vector can be stored and found (#986): the `MemoryUnit`
   * index exists for this dimension. Only the worker builds it, on boot — an
   * install that never started one has none, and retain says so rather than
   * storing rows no recall could rank.
   */
  memoryIndexReady(dimension: number): Promise<boolean> {
    return this.vectorIndexFits(dimension, 'MemoryUnit');
  }

  /**
   * Retained memories' vectors (#986) — vector only, as a chat window's: the
   * text, the tags and every ACL fact live in PG (`memory_units`), which a
   * recall joins as the final say. Written before their PG rows, so a crash
   * leaves vectors with no row, which no recall returns and the reap removes.
   * `bankId` is the bank's row id, never the client's name for it.
   */
  async upsertMemoryUnits(
    workspaceId: string,
    bankId: string,
    units: Array<{ unitId: string; embedding: number[] }>,
    writtenAt: number,
  ): Promise<void> {
    for (const unit of units) {
      await this.arcade.command(
        'sql',
        'UPDATE MemoryUnit SET unitId = :unitId, workspaceId = :workspaceId, bankId = :bankId, embedding = :embedding, writtenAt = :writtenAt UPSERT WHERE unitId = :unitId',
        { ...unit, workspaceId, bankId, writtenAt },
      );
    }
  }

  /**
   * The memories of one bank nearest a query. The bank filter is inside the
   * HNSW walk, so another bank's memory never takes a slot; the workspace
   * predicate leads it and is repeated outside. `unitIds`, when given, are
   * the only memories that may answer — a tag or type filter PG decided
   * before this ran — and sit inside the walk too. Empty when there is no
   * index of the query's dimension: the full-text leg still answers.
   */
  async nearestMemoryUnits(
    workspaceId: string,
    bankId: string,
    queryEmbedding: number[],
    k: number,
    unitIds: string[] | null = null,
  ): Promise<Array<{ chunkId: string; score: number }>> {
    if (k <= 0 || unitIds?.length === 0 || !(await this.vectorIndexFits(queryEmbedding.length, 'MemoryUnit'))) return [];
    try {
      const rows = await this.arcade.query<{ unitId: string; workspaceId: string; distance: number }>(
        'sql',
        `SELECT unitId, workspaceId, distance FROM (SELECT expand(vector.neighbors('MemoryUnit[embedding]', :queryVector, :k, { efSearch: ${Math.max(VECTOR_EF_SEARCH, Math.floor(k))}, filter: (SELECT @rid FROM MemoryUnit WHERE workspaceId = :workspaceId AND bankId = :bankId${unitIds ? ' AND unitId IN :unitIds' : ''}) }))) WHERE workspaceId = :workspaceId`,
        { workspaceId, bankId, queryVector: queryEmbedding, k: Math.floor(k), ...(unitIds ? { unitIds } : {}) },
      );
      return rows
        .filter((r) => r.workspaceId === workspaceId)
        .map((r) => ({ chunkId: r.unitId, score: 1 - r.distance }))
        .sort((a, b) => b.score - a.score);
    } catch (e) {
      this.logger.warn(`Memory vector query failed, full text only: ${(e as Error).message}`);
      this.vectorIndex.delete('MemoryUnit');
      return [];
    }
  }

  /** Every memory vector of a workspace, by id and write time (epoch ms) — what the reap compares with PG. */
  async memoryUnitIds(workspaceId: string): Promise<Array<{ unitId: string; writtenAt: number }>> {
    const rows = await this.arcade.query<{ unitId?: string; writtenAt?: number }>(
      'sql',
      'SELECT unitId, writtenAt FROM MemoryUnit WHERE workspaceId = :workspaceId',
      { workspaceId },
    );
    return rows.flatMap((r) => (typeof r.unitId === 'string' ? [{ unitId: r.unitId, writtenAt: Number(r.writtenAt ?? 0) }] : []));
  }

  async deleteMemoryUnits(workspaceId: string, unitIds: string[]): Promise<void> {
    if (unitIds.length === 0) return;
    await this.arcade.command('sql', 'DELETE FROM MemoryUnit WHERE workspaceId = :workspaceId AND unitId IN :unitIds', { workspaceId, unitIds });
  }

  /**
   * A note's chunks, as one write set (#1395). The caller deletes the note's
   * previous chunks first (`NoteIndexWriter` is the only writer and deleter),
   * so this is a plain create; the transaction is what keeps a reader from
   * seeing the note's chunks half-written. Nothing here carries a workspace:
   * `ownerId` is the prefilter and PG re-reads every hit.
   */
  async writeNoteChunks(
    ownerId: string,
    noteId: string,
    chunks: ReadonlyArray<{ segmentIndex: number; text: string; embedding: number[] }>,
    writtenAt: number,
  ): Promise<void> {
    if (chunks.length === 0) return;
    const params: Record<string, unknown> = { ownerId, noteId, writtenAt };
    const statements = ['BEGIN'];
    chunks.forEach((chunk, at) => {
      // One binding per column per row, as `upsertRevisionChunks` does: nothing
      // is inlined.
      Object.assign(params, {
        [`segment${at}`]: chunk.segmentIndex,
        [`text${at}`]: chunk.text,
        [`embedding${at}`]: chunk.embedding,
      });
      statements.push(
        `CREATE VERTEX NoteChunk SET noteId = :noteId, ownerId = :ownerId, segmentIndex = :segment${at}, text = :text${at}, ` +
          `embedding = :embedding${at}, writtenAt = :writtenAt`,
      );
    });
    statements.push('COMMIT');
    await this.arcade.command('sqlscript', statements.join(';\n'), params);
  }

  /** Every chunk of one note, gone (#1395). A note id is all it takes: the type has no second tenant. */
  async deleteNoteChunks(noteId: string): Promise<void> {
    await this.arcade.command('sql', 'DELETE FROM NoteChunk WHERE noteId = :noteId', { noteId });
  }

  /**
   * A note's segments nearest a query, among the owner's notes only (#1395).
   *
   * `ownerId` is a **prefilter, never the decision**: it leads the HNSW walk
   * and is repeated outside, and no workspace is applied — a note is filed to a
   * workspace, not owned by one, and a filing that moved would be hidden by a
   * stale stamp. Every hit is re-read in PG through `noteFilterFor` by the
   * caller, which is the final say.
   *
   * Empty when there is no index of the query's dimension or the query fails:
   * the lexical leg still answers, exactly as the page search drops a failing
   * BM25 leg. `segmentIndex` is returned as stored; whether the transcript has
   * that line is the caller's check, after the re-read.
   */
  async nearestNoteChunks(
    ownerId: string,
    queryEmbedding: number[],
    k: number,
  ): Promise<Array<{ noteId: string; segmentIndex: number; score: number }>> {
    if (k <= 0 || !(await this.vectorIndexFits(queryEmbedding.length, 'NoteChunk'))) return [];
    try {
      const rows = await this.arcade.query<{ noteId: string; segmentIndex: number; ownerId: string; distance: number }>(
        'sql',
        `SELECT noteId, segmentIndex, ownerId, distance FROM (SELECT expand(vector.neighbors('NoteChunk[embedding]', :queryVector, :k, { efSearch: ${Math.max(VECTOR_EF_SEARCH, Math.floor(k))}, filter: (SELECT @rid FROM NoteChunk WHERE ownerId = :ownerId) }))) WHERE ownerId = :ownerId`,
        { ownerId, queryVector: queryEmbedding, k: Math.floor(k) },
      );
      return rows
        .filter((r) => r.ownerId === ownerId && typeof r.noteId === 'string' && Number.isInteger(r.segmentIndex))
        .map((r) => ({ noteId: r.noteId, segmentIndex: r.segmentIndex, score: 1 - r.distance }))
        .sort((a, b) => b.score - a.score);
    } catch (e) {
      this.logger.warn(`Note vector query failed, lexical only: ${(e as Error).message}`);
      this.vectorIndex.delete('NoteChunk');
      return [];
    }
  }

  async deleteDocumentGraph(workspaceId: string, documentId: string): Promise<void> {
    for (const type of ['Chunk', 'DocumentRevision', 'Document']) {
      await this.arcade.command(
        'sql',
        `DELETE FROM ${type} WHERE documentId = :documentId AND workspaceId = :workspaceId`,
        { documentId, workspaceId },
      );
    }
  }

  /**
   * Every vertex a workspace owns, for its teardown (#479). Deleting a vertex
   * takes its edges with it, as in `deleteDocumentGraph`; the predicate is the
   * workspace itself, so nothing outside it can match.
   */
  async deleteWorkspaceGraph(workspaceId: string): Promise<void> {
    for (const type of WORKSPACE_VERTEX_TYPES) {
      await this.arcade.command('sql', `DELETE FROM ${type} WHERE workspaceId = :workspaceId`, { workspaceId });
    }
  }

  /**
   * Idempotent replace of a revision's frontmatter-derived relation edges
   * (deterministic facts, plan.md §5). Explicit/curated edges are untouched.
   */
  async replaceRevisionFrontmatterFacts(input: RevisionFactsInput): Promise<void> {
    await this.replaceRevisionScopedFacts('frontmatter', input);
  }

  /**
   * Idempotent replace of an API spec revision's `DESCRIBES` edges to its
   * operations and channels (#78). Deterministic like frontmatter, and its own
   * class so neither replace wipes the other's edges on the same revision.
   */
  async replaceRevisionSpecFacts(input: RevisionFactsInput): Promise<void> {
    await this.replaceRevisionScopedFacts('spec', input);
  }

  private async replaceRevisionScopedFacts(
    extractor: 'frontmatter' | 'spec',
    input: RevisionFactsInput,
  ): Promise<void> {
    const facts = await this.canonicalFacts(input.workspaceId, input.facts);
    await this.reconcileRevisionFacts(extractor, input, facts);
  }

  /**
   * Bring one revision's edges of one extractor in line with `facts` (#81).
   * The first index of a revision only creates. A re-index of the same
   * revision (embedding drift, dependent reindex) keeps re-asserted facts in
   * place, creates new ones, and EXPIRES dropped ones rather than deleting
   * them: the page did not change, our belief did, and `knownAt` must still be
   * able to say what we believed before. Valid time is not touched here — the
   * processor stamps it from PG afterwards (`stampRevisions`).
   */
  private async reconcileRevisionFacts(
    extractor: 'frontmatter' | 'spec' | 'inferred',
    input: RevisionFactsInput,
    facts: FactInput[],
  ): Promise<void> {
    const { workspaceId, documentId, revisionId, title, live } = input;
    const scope = 'workspaceId = :workspaceId AND documentId = :documentId AND revisionId = :revisionId AND extractor = :extractor';
    const existing: ExistingFactRow[] = [];
    for (const type of RELATION_EDGE_TYPES) {
      const rows = await this.arcade
        .query<{ targetKey: string; expiredAt?: number | null }>('sql', `SELECT targetKey, expiredAt FROM ${type} WHERE ${scope}`, {
          workspaceId,
          documentId,
          revisionId,
          extractor,
        })
        .catch(ignoreMissingType([]));
      for (const r of rows) existing.push({ type, targetKey: r.targetKey, expiredAt: r.expiredAt ?? null });
    }
    const { keep, expire, create } = diffRevisionFacts(existing, facts);
    const now = Date.now();

    for (const row of expire) {
      await this.arcade.command(
        'sql',
        `UPDATE ${row.type} SET expiredAt = :now, retractedBy = 'extractor', live = false WHERE ${scope} AND targetKey = :targetKey AND expiredAt IS NULL`,
        { workspaceId, documentId, revisionId, extractor, targetKey: row.targetKey, now },
      );
    }
    for (const fact of keep) {
      await this.arcade.command(
        'sql',
        `UPDATE ${fact.type} SET confidence = :confidence, sourceChunkId = :sourceChunkId, snippet = :snippet, live = :live WHERE ${scope} AND targetKey = :targetKey AND expiredAt IS NULL`,
        {
          workspaceId,
          documentId,
          revisionId,
          extractor,
          targetKey: fact.target.key,
          confidence: fact.confidence,
          sourceChunkId: fact.sourceChunkId ?? null,
          snippet: fact.snippet ?? null,
          live,
        },
      );
    }
    if (create.length === 0) return;
    await this.upsertDocumentVertex(workspaceId, documentId, title);
    for (const fact of create) {
      await this.createRelationEdge(workspaceId, documentId, revisionId, { ...fact, live });
    }
  }

  /**
   * Write the valid-time stamps (#81) onto each revision's chunks and
   * revision-scoped edges. The stamps come from `revisionStamps` over the PG
   * revision list, so this is idempotent and order-free: the processor
   * rewrites the window around the revision it just indexed, the backfill
   * rewrites them all. Document-level edges (explicit, curated, code) carry
   * their own valid time from the moment they were written.
   */
  async stampRevisions(workspaceId: string, documentId: string, stamps: readonly RevisionStamp[]): Promise<void> {
    const scope = 'workspaceId = :workspaceId AND documentId = :documentId AND revisionId = :revisionId';
    const set = 'SET validFrom = :validFrom, validTo = :validTo, lineage = :lineage';
    for (const stamp of stamps) {
      const params = { workspaceId, documentId, ...stamp };
      await this.arcade.command('sql', `UPDATE Chunk ${set} WHERE ${scope}`, params);
      for (const type of RELATION_EDGE_TYPES) {
        await this.arcade.command('sql', `UPDATE ${type} ${set} WHERE ${scope} AND ${SCOPED_SQL}`, params).catch(ignoreMissingType(undefined));
      }
    }
  }

  /**
   * Make `liveRevisionId` the document's live projection (#83): its chunks and
   * revision-scoped edges (frontmatter / inferred) become live, every other
   * revision's become history. Explicit and curated edges are document-level
   * and untouched.
   *
   * Stamps rather than deletes: a branch revision's chunks and edges are what
   * the MR diff and `revisionEmbeddingShift` read, by revision id, and they
   * must survive the page's head moving on.
   *
   * The new revision is raised before the old ones are lowered, so a
   * concurrent read sees a duplicate for a moment rather than a missing page.
   * Idempotent — the ingestion processor calls it after every job, whichever
   * revision finished last, so an out-of-order finish still converges on the
   * current head.
   */
  async setLiveRevision(workspaceId: string, documentId: string, liveRevisionId: string | null): Promise<void> {
    // `null` retires the whole document — a page whose default branch has no
    // indexed revision yet has nothing live. No revision id is the empty
    // string, so the raise below matches nothing and the lower matches all.
    const params = { workspaceId, documentId, revisionId: liveRevisionId ?? '' };
    const scope = 'workspaceId = :workspaceId AND documentId = :documentId';

    // Chunk rows carry their embedding, so rewriting one is not free (#1289):
    // only rows whose flag changes are touched. A legacy row with no flag
    // reads as live, hence `ifnull` (`<>` drops nulls in ArcadeDB, and an OR
    // makes the planner leave the index).
    await this.arcade.command('sql', `UPDATE Chunk SET live = true WHERE ${scope} AND revisionId = :revisionId AND ifnull(live, false) = false`, params);
    for (const type of RELATION_EDGE_TYPES) {
      await this.arcade
        // An expired row (#81) is history even on the live revision.
        .command('sql', `UPDATE ${type} SET live = true WHERE ${scope} AND ${SCOPED_SQL} AND revisionId = :revisionId AND expiredAt IS NULL`, params)
        .catch(ignoreMissingType(undefined));
    }

    await this.arcade.command('sql', `UPDATE Chunk SET live = false WHERE ${scope} AND revisionId <> :revisionId AND ifnull(live, true) = true`, params);
    for (const type of RELATION_EDGE_TYPES) {
      await this.arcade
        .command('sql', `UPDATE ${type} SET live = false WHERE ${scope} AND ${SCOPED_SQL} AND revisionId <> :revisionId`, params)
        .catch(ignoreMissingType(undefined));
    }
  }

  /**
   * Replace one binding's `code` edges (#236, #1703): a page that uses the code
   * a declaration covers `DEPENDS_ON` the component — or, from 5.3, `RELATED_TO`
   * a file or symbol a declaring page names. The edges are derived from the
   * connector's own import index and declarations, so they are document-level
   * (no revision, always live), stamped with the asserting `connectorId`, and
   * owned by nothing but this method — rebuilt whole after each pull, never
   * edited.
   *
   * Scoped to one connector, because that is what a per-binding builder needs:
   * two connectors may point at the same repository and the same page may be a
   * candidate for both, so rebuilding A must leave B's edges byte-identical.
   * `connectorId: null` is the one-time sweep of the pre-5.2 rows no binding
   * owns (`rebuild(workspaceId)` runs it once; the PR names the command).
   *
   * The whole set is validated **before** the DELETE: an invalid edge anywhere
   * in it would otherwise leave the binding with a partial graph and its
   * previous edges gone. `createRelationEdge`'s own asserts stay as the last
   * line of defence.
   *
   * `snippet` carries the provenance: the usage files the edge stands for.
   */
  async replaceCodeFacts(input: { workspaceId: string; connectorId: string | null; edges: CodeEdge[] }): Promise<number> {
    const { workspaceId, connectorId } = input;
    // Folded before the DELETE for the reason `canonicalFacts` gives — though
    // this DELETE is by extractor and connector, the keys written must be the
    // canonical ones.
    const facts = await this.canonicalFacts(
      workspaceId,
      input.edges.map((edge) => {
        const fact: FactInput = {
          type: edge.type,
          target: edge.target,
          extractor: 'code',
          confidence: edge.confidence,
          snippet: edge.snippet,
          live: true,
        };
        if (connectorId !== null) fact.connectorId = connectorId;
        return fact;
      }),
    );
    for (const fact of facts) {
      const problem = codeEdgeProblem(fact);
      if (problem !== null) throw new Error(`Code edge refused for connector ${connectorId ?? 'none'}: ${problem}`);
    }
    const scope = connectorId === null ? 'connectorId IS NULL' : 'connectorId = :connectorId';
    const params: Record<string, unknown> = { workspaceId };
    if (connectorId !== null) params.connectorId = connectorId;
    // Every type a builder may emit, not just DEPENDS_ON: a generic writer that
    // deletes one table leaves a 5.3 `RELATED_TO` edge behind on every rebuild,
    // and the next pull stacks a second copy beside it.
    for (const type of RELATION_EDGE_TYPES) {
      await this.arcade
        .command('sql', `DELETE FROM ${type} WHERE workspaceId = :workspaceId AND extractor = 'code' AND ${scope}`, params)
        .catch(ignoreMissingType(undefined));
    }
    const titled = new Set<string>();
    // `canonicalFacts` answers one fact per input in order, so `facts[i]` is
    // `input.edges[i]`'s page and title.
    for (const [i, fact] of facts.entries()) {
      const { documentId, title } = input.edges[i];
      if (!titled.has(documentId)) {
        await this.upsertDocumentVertex(workspaceId, documentId, title);
        titled.add(documentId);
      }
      await this.createRelationEdge(workspaceId, documentId, null, fact);
    }
    return facts.length;
  }

  /**
   * Explicit relations from the REST payload; re-posting the same relation
   * replaces it — the previous row is retracted (#81), not deleted.
   * `actor` is the users.id the retraction is attributed to.
   */
  async addExplicitRelations(input: {
    workspaceId: string;
    documentId: string;
    revisionId: string | null;
    title: string;
    facts: FactInput[];
    actor?: string;
  }): Promise<void> {
    const { workspaceId, documentId, revisionId, title } = input;
    const facts = await this.canonicalFacts(workspaceId, input.facts);
    if (facts.length === 0) return;
    await this.upsertDocumentVertex(workspaceId, documentId, title);
    for (const fact of facts) {
      this.assertEdgeType(fact.type);
      await this.retract(workspaceId, documentId, fact.type, fact.target.key, ['explicit'], input.actor);
      await this.createRelationEdge(workspaceId, documentId, revisionId, fact);
    }
  }

  /**
   * Retract a document's open edges of `(type, targetKey)` (#81): expired and
   * out of the live projection, attributed to the person, but kept so the
   * facts timeline and `knownAt` can still show them. A document-level edge
   * also stops being valid now — the page's owner withdrew the claim. A
   * revision-scoped edge keeps its PG-stamped valid time: the revision still
   * said it, we just no longer believe it.
   */
  private async retract(
    workspaceId: string,
    documentId: string,
    type: string,
    targetKey: string,
    extractors: readonly string[] | null,
    actor: string | undefined,
  ): Promise<void> {
    const params = {
      workspaceId,
      documentId,
      targetKey,
      now: Date.now(),
      retractedBy: actor ? `user:${actor}` : 'user',
      ...(extractors ? { extractors: [...extractors] } : {}),
    };
    const where = `workspaceId = :workspaceId AND documentId = :documentId AND targetKey = :targetKey AND expiredAt IS NULL${extractors ? ' AND extractor IN :extractors' : ''}`;
    await this.arcade
      .command('sql', `UPDATE ${type} SET validTo = :now WHERE ${where} AND NOT (${SCOPED_SQL})`, params)
      .catch(ignoreMissingType(undefined));
    await this.arcade
      .command('sql', `UPDATE ${type} SET expiredAt = :now, retractedBy = :retractedBy, live = false WHERE ${where}`, params)
      .catch(ignoreMissingType(undefined));
  }

  /**
   * The entity keys each of `documentIds` names (#475), for a search result's
   * `layer`. The workspace graph's view — live, or as of `at` — and its ACL,
   * but only these pages: one small query per edge type, not the whole graph.
   */
  async entityKeysOf(workspaceId: string, documentIds: string[], acl: DocumentAclFilter, at?: TemporalPoint): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    if (documentIds.length === 0) return out;
    const pushed = aclClause(acl);
    const asOf = at ? asOfEdgeClause(at, SCOPED_SQL) : null;
    const rows = await Promise.all(
      RELATION_EDGE_TYPES.map((type) =>
        this.arcade
          .query<{ documentId: string; targetKey: string }>(
            'sql',
            `SELECT documentId, targetKey FROM ${type} WHERE workspaceId = :workspaceId AND documentId IN :documentIds${pushed?.sql ?? ''} AND ${asOf?.sql ?? LIVE} LIMIT 20000`,
            { workspaceId, documentIds, ...pushed?.params, ...asOf?.params },
          )
          .catch(ignoreMissingType([])),
      ),
    );
    for (const r of rows.flat()) {
      if (!aclAdmits(acl, r.documentId)) continue;
      out.set(r.documentId, [...(out.get(r.documentId) ?? []), r.targetKey]);
    }
    return out;
  }

  /**
   * The entity keys one revision's own deterministic facts name (#674, phase
   * 5): frontmatter and spec, never `inferred` — a model's reading drifts
   * between two revisions of the same text, and a dropped key here flags other
   * pages as certain. Expired (re-extracted away) and retracted rows are out.
   */
  async revisionEntityKeys(workspaceId: string, documentId: string, revisionId: string): Promise<Set<string>> {
    const rows = await Promise.all(
      RELATION_EDGE_TYPES.map((type) =>
        this.arcade
          .query<{ targetKey: string }>(
            'sql',
            `SELECT targetKey FROM ${type} WHERE workspaceId = :workspaceId AND documentId = :documentId AND revisionId = :revisionId AND extractor IN ['frontmatter', 'spec'] AND expiredAt IS NULL AND retractedBy IS NULL LIMIT 20000`,
            { workspaceId, documentId, revisionId },
          )
          .catch(ignoreMissingType([])),
      ),
    );
    return new Set(rows.flat().map((r) => r.targetKey));
  }

  /** The pages with a live edge to any of `keys`, each with the keys it names — `keys` is small, the pages are not known. */
  async documentsNamingKeys(workspaceId: string, keys: string[], acl: DocumentAclFilter): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    if (keys.length === 0) return out;
    const pushed = aclClause(acl);
    const rows = await Promise.all(
      RELATION_EDGE_TYPES.map((type) =>
        this.arcade
          .query<{ documentId: string; targetKey: string }>(
            'sql',
            `SELECT documentId, targetKey FROM ${type} WHERE workspaceId = :workspaceId AND targetKey IN :keys AND ${LIVE}${pushed?.sql ?? ''} LIMIT 20000`,
            { workspaceId, keys, ...pushed?.params },
          )
          .catch(ignoreMissingType([])),
      ),
    );
    for (const r of rows.flat()) {
      if (!aclAdmits(acl, r.documentId)) continue;
      const named = out.get(r.documentId) ?? [];
      if (!named.includes(r.targetKey)) out.set(r.documentId, [...named, r.targetKey]);
    }
    return out;
  }

  /**
   * Relation edges of a document, with provenance (workspace-scoped).
   *
   * `liveOnly` (#83) restricts to the live projection — what the page asserts
   * now. Leave it off where revision history is the point: the semantic diff
   * and the facts timeline filter by revision id themselves.
   */
  async getDocumentRelations(
    workspaceId: string,
    documentId: string,
    opts: { liveOnly?: boolean; includeExpired?: boolean } = {},
  ): Promise<DocumentRelation[]> {
    const out: DocumentRelation[] = [];
    const liveClause = opts.liveOnly ? ` AND ${LIVE}` : '';
    for (const type of RELATION_EDGE_TYPES) {
      const rows = await this.arcade
        .query<{ targetKey: string; revisionId: string | null; extractor: string; confidence: number; sourceChunkId?: string | null; snippet?: string | null; live?: boolean | null } & Partial<EdgeTemporal>>(
          'sql',
          `SELECT targetKey, revisionId, extractor, confidence, sourceChunkId, snippet, live, ${TEMPORAL_COLUMNS} FROM ${type} WHERE workspaceId = :workspaceId AND documentId = :documentId${liveClause}`,
          { workspaceId, documentId },
        )
        .catch(ignoreMissingType([]));
      for (const r of rows) {
        const temporal = temporalOf(r);
        // Expired rows (#81) are what we stopped believing: only the facts
        // timeline asks for them.
        if (temporal.expiredAt !== null && !opts.includeExpired) continue;
        out.push({ type, targetKey: r.targetKey, entityType: '', name: '', revisionId: r.revisionId ?? null, extractor: r.extractor, confidence: r.confidence, sourceChunkId: r.sourceChunkId ?? undefined, snippet: r.snippet ?? undefined, live: r.live !== false, temporal });
      }
    }
    if (out.length === 0) return out;

    const keys = [...new Set(out.map((r) => r.targetKey))];
    const entities = await this.arcade.query<{ entityKey: string; entityType: string; name: string }>(
      'sql',
      'SELECT entityKey, entityType, name FROM Entity WHERE workspaceId = :workspaceId AND entityKey IN :keys',
      { workspaceId, keys },
    );
    const byKey = new Map(entities.map((e) => [e.entityKey, e]));
    for (const r of out) {
      const e = byKey.get(r.targetKey);
      r.entityType = e?.entityType ?? 'entity';
      r.name = e?.name ?? r.targetKey;
    }
    return out;
  }

  /**
   * Fold every edge pointing at `alias` onto `canonicalKey`, then drop the
   * abandoned vertex. Returns how many edges moved.
   *
   * Declaring an alias only changes what *future* writes resolve to; the ru and
   * en halves already in the graph stay split until something moves them. This
   * is that something, and it runs when the alias is declared rather than on a
   * schedule — there is no cron in this repo, and the moment of declaration is
   * the only moment a new fork becomes resolvable.
   *
   * Read-then-recreate rather than `UPDATE ... SET targetKey`: an edge holds
   * both the denormalized `targetKey` and a real link to the vertex, so setting
   * the column alone would leave the link pointing at a vertex about to be
   * deleted. Going back through `createRelationEdge` keeps one write path, so
   * the edge-type allowlist and the canonical-key assertion still apply.
   * Idempotent: a second run finds no alias-keyed edges and does nothing.
   */
  async mergeEntityKey(workspaceId: string, alias: string, canonicalKey: string): Promise<number> {
    const from = normalizeEntityKey(alias);
    const to = normalizeEntityKey(canonicalKey);
    if (!from || !to || from === to) return 0;

    let moved = 0;
    for (const type of RELATION_EDGE_TYPES) {
      const rows = await this.arcade
        .query<{
          documentId: string;
          revisionId: string | null;
          extractor: FactInput['extractor'];
          confidence: number;
          sourceChunkId?: string | null;
          snippet?: string | null;
          live?: boolean | null;
          connectorId?: string | null;
        } & Partial<EdgeTemporal>>(
          'sql',
          `SELECT documentId, revisionId, extractor, confidence, sourceChunkId, snippet, live, connectorId, ${TEMPORAL_COLUMNS} FROM ${type} WHERE workspaceId = :workspaceId AND targetKey = :targetKey`,
          { workspaceId, targetKey: from },
        )
        .catch(ignoreMissingType([]));
      if (rows.length === 0) continue;

      await this.arcade
        .command('sql', `DELETE FROM ${type} WHERE workspaceId = :workspaceId AND targetKey = :targetKey`, {
          workspaceId,
          targetKey: from,
        })
        .catch(ignoreMissingType(undefined));

      for (const r of rows) {
        const fact: FactInput = {
          type,
          target: { key: to, type: entityTypeOf(to), name: entityNameOf(to) },
          extractor: r.extractor,
          confidence: r.confidence,
          // A retired edge stays retired, and keeps its history (#81), when
          // its target is re-keyed.
          live: r.live !== false,
          temporal: temporalOf(r),
        };
        if (r.sourceChunkId) fact.sourceChunkId = r.sourceChunkId;
        if (r.snippet) fact.snippet = r.snippet;
        // A code edge stays its binding's when its target is re-keyed;
        // otherwise the merge would leave a row the next sweep deletes.
        if (r.connectorId) fact.connectorId = r.connectorId;
        await this.createRelationEdge(workspaceId, r.documentId, r.revisionId ?? null, fact);
        moved += 1;
      }
    }

    await this.arcade
      .command('sql', 'DELETE FROM Entity WHERE workspaceId = :workspaceId AND entityKey = :entityKey', {
        workspaceId,
        entityKey: from,
      })
      .catch(ignoreMissingType(undefined));
    return moved;
  }

  private async createRelationEdge(
    workspaceId: string,
    documentId: string,
    revisionId: string | null,
    fact: FactInput,
  ): Promise<void> {
    this.assertEdgeType(fact.type);
    this.assertCanonicalKey(fact.target.key);
    await this.arcade.command(
      'sql',
      'UPDATE Entity SET entityKey = :key, workspaceId = :workspaceId, entityType = :entityType, name = :name UPSERT WHERE entityKey = :key AND workspaceId = :workspaceId',
      { key: fact.target.key, workspaceId, entityType: fact.target.type, name: fact.target.name },
    );
    await this.arcade.command(
      'sql',
      `CREATE EDGE ${fact.type} FROM (SELECT FROM Document WHERE documentId = :documentId) TO (SELECT FROM Entity WHERE entityKey = :key AND workspaceId = :workspaceId) SET workspaceId = :workspaceId, documentId = :documentId, revisionId = :revisionId, live = :live, targetKey = :key, extractor = :extractor, confidence = :confidence, sourceChunkId = :sourceChunkId, snippet = :snippet, connectorId = :connectorId, ${TEMPORAL_COLUMNS.split(', ').map((c) => `${c} = :${c}`).join(', ')}`,
      {
        documentId,
        key: fact.target.key,
        workspaceId,
        revisionId,
        live: fact.live ?? true,
        ...(fact.temporal ?? freshTemporal(fact.extractor)),
        extractor: fact.extractor,
        confidence: fact.confidence,
        sourceChunkId: fact.sourceChunkId ?? null,
        snippet: fact.snippet ?? null,
        connectorId: fact.connectorId ?? null,
      },
    );
  }

  private assertEdgeType(type: string): void {
    if (!(RELATION_EDGE_TYPES as readonly string[]).includes(type)) {
      throw new Error(`Relation type ${type} is not in the allowed edge-type list`);
    }
  }

  /**
   * Entity keys are folded here, at the one place every write passes through.
   *
   * Callers normalize too, but a caller can forget; this is the recorder, the
   * same role it plays for the mandatory workspace predicate. Note it must run
   * BEFORE the guarded DELETEs in the methods below, not inside
   * `createRelationEdge`: those delete by `targetKey`, so folding only on the
   * way in would leave the delete looking for a key that is no longer written
   * and quietly duplicate an edge on every re-post.
   */
  private async canonicalFacts(workspaceId: string, facts: FactInput[]): Promise<FactInput[]> {
    const keys = await this.aliases.resolveAll(
      workspaceId,
      facts.map((f) => f.target.key),
    );
    return facts.map((f, i) => {
      const key = keys[i];
      if (key === f.target.key) return f;
      // The display name has to follow the key. Left alone, the UPSERT below
      // would let whichever page indexed last stamp "Биллинг" over "Billing"
      // on the vertex they now share.
      return {
        ...f,
        target: { ...f.target, key, type: entityTypeOf(key), name: entityNameOf(key) },
      };
    });
  }

  /**
   * A key that reached the edge writer un-folded is a fork in the making, and
   * the index will not complain — it will happily hold both spellings. Fail
   * loudly instead, so a write path added later is caught on its first run.
   */
  private assertCanonicalKey(key: string): void {
    if (key !== normalizeEntityKey(key)) {
      throw new Error(`Entity key ${key} reached the graph un-normalized`);
    }
  }

  /**
   * Idempotent replace of a revision's LLM-inferred relation edges (plan.md
   * §5 "inferred" class). Facts duplicating an existing curated or explicit
   * edge (same type + target) are skipped — curated/explicit facts are never
   * silently overwritten by automated re-extraction.
   */
  async replaceRevisionInferredFacts(input: {
    workspaceId: string;
    documentId: string;
    revisionId: string;
    title: string;
    facts: FactInput[];
    /** Part of the live projection (#83) — see `upsertRevisionChunks`. */
    live: boolean;
  }): Promise<void> {
    const facts = await this.canonicalFacts(input.workspaceId, input.facts);
    const protectedPairs = new Set<string>();
    if (facts.length > 0) {
      // Retracted curated/explicit rows are not read (#81): a withdrawn claim
      // protects nothing.
      for (const rel of await this.getDocumentRelations(input.workspaceId, input.documentId)) {
        if (rel.extractor === 'curated' || rel.extractor === 'explicit') {
          protectedPairs.add(`${rel.type} ${rel.targetKey}`);
        }
      }
    }
    await this.reconcileRevisionFacts(
      'inferred',
      input,
      facts.filter((f) => !protectedPairs.has(`${f.type} ${f.target.key}`)),
    );
  }

  /**
   * Curate a relation (plan.md §5 "curated" class): user-confirmed, confidence
   * 1, replaces any inferred/curated edge with the same (type, target).
   */
  async curateRelation(input: {
    workspaceId: string;
    documentId: string;
    revisionId: string | null;
    title: string;
    fact: FactInput;
    /** users.id the retraction of the replaced edge is attributed to (#81). */
    actor?: string;
  }): Promise<void> {
    const { workspaceId, documentId, revisionId, title } = input;
    const [fact] = await this.canonicalFacts(workspaceId, [input.fact]);
    this.assertEdgeType(fact.type);
    await this.retract(workspaceId, documentId, fact.type, fact.target.key, ['inferred', 'curated'], input.actor);
    await this.upsertDocumentVertex(workspaceId, documentId, title);
    await this.createRelationEdge(workspaceId, documentId, revisionId, { ...fact, extractor: 'curated', confidence: 1 });
  }

  /**
   * Retract a document's relation edges by (type, target), optionally one fact
   * class only (#81): they leave every current view but stay in the facts
   * timeline, attributed to `actor`. Only `deleteDocumentGraph` erases.
   */
  async deleteRelations(
    workspaceId: string,
    documentId: string,
    type: string,
    targetKey: string,
    extractor?: string,
    actor?: string,
  ): Promise<void> {
    this.assertEdgeType(type);
    // Fold here too: edges are stored under the canonical key, so a delete for
    // the spelling the caller happens to hold would silently match nothing.
    await this.retract(workspaceId, documentId, type, normalizeEntityKey(targetKey), extractor ? [extractor] : null, actor);
  }

  /**
   * Document ids carrying ANY of the given tag entity keys (`tag:<name>`), for
   * the search tag filter. Deliberately narrow: the full relation graph is a
   * query per edge type, far too much work to answer "which docs have tag X",
   * and the tag filter must also work in semantic/keyword mode where the
   * expansion graph is never loaded.
   *
   * `acl` (#76) keeps out pages the reader may not open.
   */
  async getDocumentIdsByTags(workspaceId: string, tagKeys: string[], acl: DocumentAclFilter, at?: TemporalPoint): Promise<Set<string>> {
    if (tagKeys.length === 0) return new Set();
    const pushed = aclClause(acl);
    // #81: as of a point, the pages tagged then.
    const asOf = at ? asOfEdgeClause(at, SCOPED_SQL) : null;
    const rows = await this.arcade
      .query<{ documentId: string }>(
        'sql',
        `SELECT documentId FROM TAGGED_WITH WHERE workspaceId = :workspaceId AND targetKey IN :keys AND ${asOf?.sql ?? LIVE}${pushed?.sql ?? ''} LIMIT 20000`,
        { workspaceId, keys: tagKeys, ...pushed?.params, ...asOf?.params },
      )
      // A TAGGED_WITH type not created yet means "no matches", not a 500.
      .catch(ignoreMissingType([]));
    return new Set(rows.map((r) => r.documentId).filter((id) => aclAdmits(acl, id)));
  }

  /**
   * The workspace's full relation graph (edges + node labels) for Phase 4
   * traversal. Small-scale by design — BFS happens in Node, mirroring the
   * cosine-in-Node search approach; swap for native traversal later.
   *
   * `acl` (#76): pages the reader may not open are not nodes, their edges go,
   * and so does every entity no remaining edge mentions — a restricted page
   * must not leak the names it introduces through the graph view, entity
   * lists or search's graph expansion. With nothing hidden (`all`) the graph
   * is returned as it always was, entities without live edges included.
   *
   * `at` (#81) reads the graph as it stood at that point instead of the live
   * projection: the edges whose interval covers it, under the same ACL. An
   * entity exists at a point only through an edge valid then, so as-of keeps
   * only mentioned entities too.
   */
  async getWorkspaceRelationGraph(workspaceId: string, acl: DocumentAclFilter, at?: TemporalPoint): Promise<WorkspaceRelationGraph> {
    const pushed = aclClause(acl);
    const where = `workspaceId = :workspaceId${pushed?.sql ?? ''}`;
    const params = { workspaceId, ...pushed?.params };
    const asOf = at ? asOfEdgeClause(at, SCOPED_SQL) : null;
    const edges: WorkspaceRelationGraph['edges'] = [];
    for (const type of RELATION_EDGE_TYPES) {
      const rows = await this.arcade
        .query<{ documentId: string; targetKey: string; extractor: string; confidence: number }>(
          'sql',
          `SELECT documentId, targetKey, extractor, confidence FROM ${type} WHERE ${where} AND ${asOf?.sql ?? LIVE} LIMIT 20000`,
          { ...params, ...asOf?.params },
        )
        .catch(ignoreMissingType([]));
      for (const r of rows) {
        if (!aclAdmits(acl, r.documentId)) continue;
        edges.push({ type, documentId: r.documentId, targetKey: r.targetKey, extractor: r.extractor, confidence: r.confidence });
      }
    }

    const docs = await this.arcade.query<{ documentId: string; title: string }>(
      'sql',
      `SELECT documentId, title FROM Document WHERE ${where} LIMIT 20000`,
      params,
    );
    const ents = await this.arcade.query<{ entityKey: string; entityType: string; name: string }>(
      'sql',
      'SELECT entityKey, entityType, name FROM Entity WHERE workspaceId = :workspaceId LIMIT 20000',
      { workspaceId },
    );
    const mentioned = acl.kind === 'all' && !at ? null : new Set(edges.map((e) => e.targetKey));
    return {
      edges,
      documents: Object.fromEntries(
        docs.filter((d) => aclAdmits(acl, d.documentId)).map((d) => [d.documentId, { title: d.title }]),
      ),
      entities: Object.fromEntries(
        ents
          .filter((e) => !mentioned || mentioned.has(e.entityKey))
          .map((e) => [e.entityKey, { type: e.entityType, name: e.name }]),
      ),
    };
  }

  /**
   * Replace a workspace's communities (#81, phase 7): the summaries the atlas
   * agent wrote, each with its member pages and its summary's embedding. Whole
   * replace, like the code edges — a rebuild is a new answer, not an edit.
   * `fingerprint` is the projection they were built from, so an unchanged
   * graph can skip the next rebuild. `level`/`parentId` place each one in the
   * tree (#475); `members` is every page beneath it.
   */
  async replaceCommunities(
    workspaceId: string,
    communities: ReadonlyArray<StoredCommunity & { embedding: number[] }>,
    fingerprint: string,
  ): Promise<void> {
    await this.arcade.command('sql', 'DELETE FROM Community WHERE workspaceId = :workspaceId', { workspaceId }).catch(ignoreMissingType(undefined));
    const builtAt = Date.now();
    for (const c of communities) {
      await this.arcade.command(
        'sql',
        'CREATE VERTEX Community SET workspaceId = :workspaceId, communityId = :communityId, level = :level, parentId = :parentId, title = :title, summary = :summary, members = :members, embedding = :embedding, fingerprint = :fingerprint, builtAt = :builtAt',
        { workspaceId, ...c, fingerprint, builtAt },
      );
    }
  }

  /** The fingerprint the stored communities were built from, or null when there are none. */
  async communityFingerprint(workspaceId: string): Promise<string | null> {
    const rows = await this.arcade
      .query<{ fingerprint: string }>('sql', 'SELECT fingerprint FROM Community WHERE workspaceId = :workspaceId LIMIT 1', { workspaceId })
      .catch(ignoreMissingType([]));
    return rows[0]?.fingerprint ?? null;
  }

  /**
   * Communities, closest to `queryEmbedding` first (or as stored without
   * one). Vectors stay here; callers get the score. Unfiltered: the caller
   * withholds a community any of whose pages the reader may not open — its
   * summary was written from all of them (#76).
   */
  async communities(workspaceId: string, queryEmbedding?: number[]): Promise<Array<StoredCommunity & { builtAt: number; score: number }>> {
    const rows = await this.arcade
      .query<Omit<StoredCommunity, 'level' | 'parentId'> & { level?: number | null; parentId?: string | null; embedding: number[]; builtAt: number }>(
        'sql',
        'SELECT communityId, level, parentId, title, summary, members, embedding, builtAt FROM Community WHERE workspaceId = :workspaceId LIMIT 1000',
        { workspaceId },
      )
      .catch(ignoreMissingType([]));
    return rows
      .map((r) => ({
        communityId: r.communityId,
        // Rows built before #475 have neither: one level, all roots.
        level: r.level ?? 0,
        parentId: r.parentId ?? null,
        title: r.title,
        summary: r.summary,
        members: r.members ?? [],
        builtAt: r.builtAt,
        score: queryEmbedding && Array.isArray(r.embedding) && r.embedding.length === queryEmbedding.length ? cosine(queryEmbedding, r.embedding) : 0,
      }))
      .sort((a, b) => b.score - a.score);
  }

  /**
   * Every default-lineage edge interval touching `[from, to)` (#81), for the
   * graph timeline's day counts. Same per-type cap and ACL as the workspace
   * graph; `factChangeDays` does the counting.
   */
  async factIntervals(workspaceId: string, acl: DocumentAclFilter, from: number, to: number): Promise<FactIntervalRow[]> {
    const pushed = aclClause(acl);
    const out: FactIntervalRow[] = [];
    for (const type of RELATION_EDGE_TYPES) {
      const rows = await this.arcade
        .query<{ documentId: string; targetKey: string; validFrom?: number | null; validTo?: number | null }>(
          'sql',
          `SELECT documentId, targetKey, validFrom, validTo FROM ${type} WHERE workspaceId = :workspaceId${pushed?.sql ?? ''} AND lineage = 'default' AND ((validFrom >= :from AND validFrom < :to) OR (validTo >= :from AND validTo < :to)) LIMIT 20000`,
          { workspaceId, from, to, ...pushed?.params },
        )
        .catch(ignoreMissingType([]));
      for (const r of rows) {
        if (!aclAdmits(acl, r.documentId)) continue;
        out.push({ documentId: r.documentId, type, targetKey: r.targetKey, validFrom: r.validFrom ?? null, validTo: r.validTo ?? null });
      }
    }
    return out;
  }

  /**
   * Semantic search over the live projection (or, with `at`, the chunks valid
   * then): the `k` chunks nearest `queryEmbedding` that the reader may see.
   *
   * #304: answered by the HNSW index, with the workspace, the live (or as-of)
   * predicate and the ACL applied by ArcadeDB before ranking ends
   * (`nearestChunks`), so a chunk of another workspace, a non-live revision or
   * a denied page never takes a slot. ArcadeDB returns at most `k ×
   * VECTOR_OVERFETCH` rows, not the corpus. `aclAdmits` still runs last — the
   * stores only prefilter, PG and this check decide.
   *
   * Until an index of the query's dimension exists (first boot on this
   * version, a dimension change mid-rebuild) it falls back to the scan.
   */
  async searchChunks(workspaceId: string, queryEmbedding: number[], k: number, acl: DocumentAclFilter, at?: TemporalPoint): Promise<ChunkHit[]> {
    // #81: as of a point, the chunks that were each page's content then.
    const asOf = at ? asOfChunkClause(at) : null;
    const pre = annAclClause(acl);
    const hits = await this.nearestChunks(queryEmbedding, k, `workspaceId = :workspaceId AND ${asOf?.sql ?? LIVE}${pre?.sql ?? ''}`, {
      workspaceId,
      ...pre?.params,
      ...asOf?.params,
    });
    if (hits) return hits.filter((h) => aclAdmits(acl, h.documentId)).slice(0, k);

    const pushed = aclClause(acl);
    return this.scanChunks(
      `workspaceId = :workspaceId AND ${asOf?.sql ?? LIVE}${pushed?.sql ?? ''}`,
      { workspaceId, ...pushed?.params, ...asOf?.params },
      queryEmbedding,
      k,
      acl,
    );
  }

  /**
   * The pre-#304 exhaustive ranking, kept as the fallback for when the index
   * cannot answer: every candidate vector crosses the wire and is ranked by
   * cosine here. A vector whose length differs from the query's is skipped.
   */
  private async scanChunks(where: string, params: Record<string, unknown>, queryEmbedding: number[], k: number, acl: DocumentAclFilter): Promise<ChunkHit[]> {
    const rows = await this.arcade.query<NeighbourRow & { embedding: number[] }>(
      'sql',
      `SELECT chunkId, documentId, revisionId, text, headingPath, embedding FROM Chunk WHERE ${where} LIMIT ${CHUNK_SCAN_LIMIT}`,
      params,
    );
    // An exhaustive scan does not degrade gracefully at the cap — it ranks an
    // arbitrary subset and returns it as if it were the best match.
    if (rows.length >= CHUNK_SCAN_LIMIT) {
      this.logger.error(
        `Vector search scanned ${CHUNK_SCAN_LIMIT} chunks — the fallback's cap — and is ranking an arbitrary subset. ` +
          'The chunk vector index is missing or of another dimension; the worker builds it on boot (ensureSchema).',
      );
    }
    return rows
      .filter((r) => aclAdmits(acl, r.documentId))
      .filter((r) => Array.isArray(r.embedding) && r.embedding.length === queryEmbedding.length)
      .map((r) => ({
        chunkId: r.chunkId,
        documentId: r.documentId,
        revisionId: r.revisionId,
        text: r.text ?? '',
        headingPath: r.headingPath ?? [],
        score: cosine(queryEmbedding, r.embedding),
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, k);
  }

  /**
   * Every live chunk of a workspace with its stored vector, unranked — handed
   * over whole so the capture calibration backtest (#234) can score many
   * probes against one read. Paged, not capped (#304); same ACL pushdown.
   */
  async liveChunks(workspaceId: string, acl: DocumentAclFilter): Promise<StoredChunk[]> {
    const pushed = aclClause(acl);
    const rows = await this.allChunkRows<StoredChunk>(
      'chunkId, documentId, idx, text, headingPath, embedding',
      `workspaceId = :workspaceId AND ${LIVE}${pushed?.sql ?? ''}`,
      { workspaceId, ...pushed?.params },
    );
    return rows
      .filter((r) => aclAdmits(acl, r.documentId) && Array.isArray(r.embedding))
      .map((r) => ({
        chunkId: r.chunkId,
        documentId: r.documentId,
        idx: r.idx ?? 0,
        text: r.text ?? '',
        headingPath: r.headingPath ?? [],
        embedding: r.embedding,
      }));
  }

  /**
   * Semantic search over the chunks of the given revisions only, live or not —
   * a published version pins revisions that may since have become history
   * (issue #77 phase 3, a site's Ask). The caller owns the list, so nothing
   * outside it can rank; the workspace predicate still applies. Through the
   * index with the revision list as the filter (#304), else the scan.
   */
  async searchRevisionChunks(workspaceId: string, revisionIds: readonly string[], queryEmbedding: number[], k: number): Promise<ChunkHit[]> {
    if (!revisionIds.length) return [];
    const where = 'workspaceId = :workspaceId AND revisionId IN :revisionIds';
    const params = { workspaceId, revisionIds: [...revisionIds] };
    const hits = await this.nearestChunks(queryEmbedding, k, where, params);
    if (hits) return hits.slice(0, k);
    return this.scanChunks(where, params, queryEmbedding, k, UNFILTERED);
  }

  /**
   * Phase 5 trusted-operator queries (plan.md §9): read-only, single
   * statement, row-capped, every FROM narrowed to the workspace by
   * `scopeOperatorQuery` (#589). A row that still carries someone else's
   * `workspaceId` is dropped — the fence's second line, not its first.
   */
  async operatorQuery(
    workspaceId: string,
    query: string,
    limit: number,
  ): Promise<{ rows: Record<string, unknown>[]; truncated: boolean }> {
    const scoped = scopeOperatorQuery(query);
    const cap = Math.max(1, Math.floor(limit));
    let rows: Record<string, unknown>[];
    try {
      rows = await this.arcade.query<Record<string, unknown>>('sql', `SELECT FROM ( ${scoped} ) LIMIT ${cap + 1}`, {
        workspaceId,
      });
    } catch (e) {
      // ArcadeDB's own refusal of the query (a parse error, an unknown
      // property) is the operator's to read; an unreachable store is not a 400.
      const failed = /^ArcadeDB query failed with (400|500): ([\s\S]*)$/.exec((e as Error).message);
      if (!failed) throw e;
      const reason = /"detail":"((?:[^"\\]|\\.)*)/.exec(failed[2])?.[1] ?? failed[2];
      throw new BadRequestException(t('error.graph.queryFailed', { reason, query: scoped }));
    }
    rows = rows.filter((r) => !holdsForeignWorkspace(r, workspaceId));
    return { rows: rows.slice(0, cap), truncated: rows.length > cap };
  }
}

/** Any `workspaceId` other than this one, at any depth: a nested record is as foreign as a top-level one (#788). */
function holdsForeignWorkspace(value: unknown, workspaceId: string): boolean {
  if (Array.isArray(value)) return value.some((v) => holdsForeignWorkspace(v, workspaceId));
  if (typeof value !== 'object' || value === null) return false;
  return Object.entries(value).some(
    ([key, v]) => (key === 'workspaceId' && v !== workspaceId) || holdsForeignWorkspace(v, workspaceId),
  );
}

/**
 * The only FROM targets an operator query may name: the types whose rows store `workspaceId` (#589).
 *
 * Private session vectors are owner-only, even for workspace operators.
 * `VoiceProfile` is swept with its workspace but never queried by a person: an
 * embedding is biometric, so an operator SQL read would expose it. It stays in
 * `WORKSPACE_VERTEX_TYPES` for teardown and is filtered out here on purpose —
 * do not "fix" the two lists back together (#1403).
 */
const OPERATOR_QUERY_TYPES: readonly string[] = [
  ...WORKSPACE_VERTEX_TYPES.filter((t) => t !== 'VoiceProfile' && t !== 'SessionMessage'),
  ...RELATION_EDGE_TYPES,
];

/**
 * What an operator query may call (#788), lowercase. Not on a list means
 * refused, so a reader a later ArcadeDB adds fails closed. Leave off anything
 * that turns a value into a record (`asRecord`, `asRID`), reads by name or
 * walks from record ids it is handed (`shortestPath`, `dijkstra`).
 * `operator-query.e2e-spec.ts` runs each entry against a real store.
 *
 * Clause keywords are here because `IN (`, `AND (` read like calls to the scan.
 */
export const OPERATOR_QUERY_FUNCTIONS: ReadonlySet<string> = new Set([
  // clause keywords
  'select', 'traverse', 'from', 'where', 'and', 'or', 'not', 'in', 'like', 'ilike', 'between', 'matches', 'instanceof',
  'contains', 'containsall', 'containsany', 'containskey', 'containsvalue', 'containstext', 'by', 'having', 'unwind', 'while',
  // aggregates and helpers
  'count', 'sum', 'avg', 'min', 'max', 'first', 'last', 'distinct', 'list', 'set', 'map', 'expand', 'coalesce', 'ifnull', 'if',
  'abs', 'date', 'sysdate',
  // moves as functions, from the current row (`in` is above)
  'out', 'both', 'oute', 'ine', 'bothe', 'outv', 'inv', 'bothv',
]);
/** Pure value methods, safe on any receiver. */
export const OPERATOR_QUERY_METHODS: ReadonlySet<string> = new Set([
  'tolowercase', 'touppercase', 'trim', 'length', 'size', 'left', 'right', 'substring', 'replace', 'indexof', 'split', 'prefix',
  'append', 'charat', 'asstring', 'asinteger', 'aslong', 'asfloat', 'asdecimal', 'asboolean', 'asdate', 'asdatetime',
]);
/**
 * Moves leave a row over its own edges, so they need a computed receiver. After
 * a bare name the store first looks for a function of that dotted name
 * (`text.format`, `vector.neighbors`), and a `x.out` an upgrade adds must not
 * pass for a move.
 */
export const OPERATOR_QUERY_MOVES: ReadonlySet<string> = new Set(['out', 'in', 'both', 'oute', 'ine', 'bothe', 'outv', 'inv', 'bothv']);

function refuseOperatorSyntax(syntax: string): never {
  const allowed = [...OPERATOR_QUERY_FUNCTIONS, ...[...OPERATOR_QUERY_METHODS, ...OPERATOR_QUERY_MOVES].map((m) => `.${m}`)].join(', ');
  throw new BadRequestException(t('error.graph.unsupportedSyntax', { syntax, allowed }));
}

/**
 * Every `(` must open a group or a call on the list. The look is backwards from
 * the paren rather than for `name(`, so an unexpected character before one is
 * refused rather than missed.
 */
function refuseUnlistedCalls(q: string): void {
  for (const { index } of q.matchAll(/\(/g)) {
    const before = q.slice(0, index).trimEnd();
    const name = /[\p{L}\p{N}_$@]+$/u.exec(before)?.[0];
    if (!name) {
      if (!/[(,=<>+\-*/%!|&[{:?]$/.test(before)) refuseOperatorSyntax(`${before.slice(-1)}(`);
      continue;
    }
    const head = before.slice(0, -name.length).trimEnd();
    const isMethod = head.endsWith('.');
    const called = name.toLowerCase();
    const allowed = isMethod
      ? OPERATOR_QUERY_METHODS.has(called) || (OPERATOR_QUERY_MOVES.has(called) && /[)\]]\s*\.$/.test(head))
      : OPERATOR_QUERY_FUNCTIONS.has(called);
    if (!allowed) refuseOperatorSyntax(`${isMethod ? '.' : ''}${name}(`);
  }
}

/**
 * The tenant fence of the trusted-operator query (#589). Every `FROM <Type>`
 * becomes `FROM (SELECT FROM <Type> WHERE workspaceId = :workspaceId)`, so the
 * predicate narrows what the query reads rather than what it returns — a
 * count, a GROUP BY or an inner LIMIT then means what it says. Any other
 * target (a RID, `schema:`, an unscoped type such as HAS_CHUNK) is refused,
 * and so are comments, `#` (RID literals), backticks, MATCH and any call off
 * the allowlist (#788). String literals are not parsed, so one holding
 * `from x`, `--` or `foo (bar)` is refused too — the fence errs closed.
 */
export function scopeOperatorQuery(query: string): string {
  const q = query.trim().replace(/;+\s*$/, '');
  if (!/^select\b/i.test(q)) throw new BadRequestException(t('error.graph.selectOnly'));
  if (q.includes(';')) throw new BadRequestException(t('error.graph.singleStatement'));
  const forbidden = /\b(insert|update|delete|create|drop|alter|truncate|grant|revoke|backup|import|export)\b/i;
  if (forbidden.test(q)) {
    throw new BadRequestException(t('error.graph.writeKeyword'));
  }
  const syntax = /\/\*|\*\/|--|\/\/|#|`|\bmatch\b/i.exec(q);
  if (syntax) refuseOperatorSyntax(syntax[0]);
  refuseUnlistedCalls(q);

  const types = OPERATOR_QUERY_TYPES.join(', ');
  let targets = 0;
  const scoped = q.replace(/\bfrom\b(\s*)([A-Za-z_]\w*)?/gi, (match, gap: string, name: string | undefined, at: number) => {
    targets++;
    const rest = q.slice(at + match.length);
    // A subquery: its own FROMs are scanned as the replace walks on.
    if (!name && /^\(\s*(select|traverse)\b/i.test(rest)) return match;
    const type = name && OPERATOR_QUERY_TYPES.find((known) => known.toLowerCase() === name.toLowerCase());
    // What may follow a type: the end, a closing paren, or the next clause's keyword.
    if (!type || !/^\s*($|\)|[A-Za-z])/.test(rest)) {
      const target = (name ?? '') + (rest.match(/^\S*/)?.[0] ?? '');
      throw new BadRequestException(t('error.graph.unscopedTarget', { target: target.slice(0, 60) || '∅', types }));
    }
    return `FROM${gap}(SELECT FROM ${type} WHERE workspaceId = :workspaceId)`;
  });
  if (!targets) throw new BadRequestException(t('error.graph.noTarget', { types }));
  return scoped;
}

export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}
