import { Inject, Injectable, Logger } from '@nestjs/common';
import { SEARCH_RRF_K, type NoteSearchHit, type NoteSearchResponse, type NoteSegment } from '@knowledge/contracts';
import { Prisma } from '@prisma/client';
import type { Principal } from '../auth/principal.js';
import { EMBEDDING_PROVIDER, type EmbeddingProvider } from '../embedding/embedding.provider.js';
import { GraphService } from '../graph/graph.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { SearchNotesQueryDto } from './dto/notes.dto.js';
import { attachProjectNames } from './note-project-names.js';
import { assertWorkspaceAllowed, noteFilterFor, noteScopeFor, pinOf, type NoteScope } from './note-scope.js';
import { NOTE_SEARCH_POOL, NOTE_SNIPPET_CHARS } from './notes.constants.js';
import { transcriptOf } from './note-transcript.js';
import { toInfo } from './notes.service.js';

/** One leg's appearance of a note: its rank in that leg and the transcript line it names. */
interface Appearance {
  leg: 'lexical' | 'vector';
  /** Zero-based order within the leg's own results. */
  rank: number;
  /** The line a vector vertex names; null for a lexical hit, whose citation is derived. */
  segmentIndex: number | null;
}

/** A note's standing after the fusion: one entry per note, however many times either leg named it. */
interface FusedNote {
  noteId: string;
  score: number;
  best: Appearance;
}

/**
 * The note index (#1395, docs/features/88 § The index): the owner's own notes,
 * searched over their own words, and **never** page search — a note has no
 * `Document` row, so every `AccessScope`-shaped reader cannot see one even by
 * mistake.
 *
 * Two legs, fused with the page's RRF constant:
 *
 * - **lexical** — PostgreSQL full-text over `notes.transcript`, the `simple`
 *   configuration on purpose: a note may switch language mid-recording and the
 *   platform never translates. The GIN index from
 *   `20270217100000_note_search` is used only when the WHERE and the `ts_rank`
 *   spell the indexed expression out identically, so both are written out in
 *   full with the same bound `q`.
 * - **vector** — `NoteChunk` vertices, prefiltered by `ownerId` alone.
 *
 * `noteFilterFor` is the final say: every fused candidate is re-read in PG under
 * it, so a stale vertex, a re-filed note or another person's chunk can never
 * widen the scope. Both legs over-fetch `NOTE_SEARCH_POOL` per returned hit, so
 * a dropped candidate does not shrink the page.
 *
 * A search is **not** written to `search_queries` (ADR § Where a note must never
 * appear): a personal query is not workspace analytics, so this service holds no
 * `AnalyticsRecorder`.
 */
@Injectable()
export class NoteSearchService {
  private readonly logger = new Logger(NoteSearchService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly graph: GraphService,
    @Inject(EMBEDDING_PROVIDER) private readonly embeddings: EmbeddingProvider,
  ) {}

  /**
   * The owner's notes matching `q`, best first, each with the transcript line
   * that matched and a snippet of it.
   *
   * The pin is a scope, not a default: a pinned key naming another workspace is
   * a 403 (`apiKeyWorkspace`) before anything is read, exactly as `list` answers
   * it. The DTO has already refused a blank `q`; no `tsquery` is ever built
   * from an empty string.
   */
  async search(principal: Principal, query: SearchNotesQueryDto): Promise<NoteSearchResponse> {
    assertWorkspaceAllowed(pinOf(principal), query.workspaceId);
    const scope = noteScopeFor(principal);
    const limit = Math.min(Math.max(query.limit ?? 20, 1), 50);
    const pool = limit * NOTE_SEARCH_POOL;
    const [lexical, vector] = await Promise.all([
      this.lexical(scope, query.q, query.workspaceId, pool),
      this.vector(scope, query.q, pool),
    ]);
    const fused = fuseNoteHits(lexical, vector);
    if (fused.length === 0) return { hits: [] };

    // PG's final say: the fused ids, re-read through the one predicate. A note
    // the read does not return — another owner's, a stale vertex, a filing the
    // pin excludes — is dropped here, whatever a leg claimed.
    const rows = await this.prisma.note.findMany({
      where: {
        id: { in: fused.map((hit) => hit.noteId) },
        ...noteFilterFor(scope),
        // `ready` is the only state a reader searches (docs/features/88 § Model).
        status: 'ready',
        ...(query.workspaceId && !scope.workspaces ? { workspaceId: query.workspaceId } : {}),
      },
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    const terms = termsOf(query.q);
    const hits: NoteSearchHit[] = [];
    for (const fusedHit of fused) {
      const row = byId.get(fusedHit.noteId);
      if (!row) continue;
      const cited = cite(fusedHit, transcriptOf(row.transcript) ?? [], terms);
      // No citing line is no hit: a note can match the tsquery through its JSON
      // keys (`speaker`, `text`, `i`), and a vertex can name a line an edit has
      // since removed. Neither may put a note in front of a reader.
      if (!cited) continue;
      hits.push({ ...toInfo(row), segmentIndex: cited.i, snippet: snippetOf(cited.text) });
      if (hits.length === limit) break;
    }
    // The same project-name resolver the list uses (#1452): a hit is a list row
    // plus its citation, so it carries the name under the same rule.
    return { hits: await attachProjectNames(this.prisma, principal, hits) };
  }

  /**
   * The lexical leg: one `$queryRaw` over `notes`, the scope bound, never
   * interpolated.
   *
   * `to_tsvector('simple', n.transcript::text)` appears at all three places with
   * the same bound `q` — the WHERE, the `ts_rank` and its ORDER BY — because the
   * planner must see the expression `notes_transcript_fts` was built on. An
   * alias (`FROM websearch_to_tsquery(…) AS q(query)`) reads better and loses
   * the index; `EXPLAIN` in the PR is the proof.
   *
   * Recency is the tie-break: two segments ranking alike are best read newest
   * first, the list's own order.
   */
  private async lexical(
    scope: NoteScope,
    q: string,
    workspaceId: string | undefined,
    pool: number,
  ): Promise<Array<{ noteId: string; rank: number }>> {
    const scopeWhere = Prisma.sql`
      n.owner_id = ${scope.ownerId}::uuid
      AND n.status = 'ready'
      ${
        scope.workspaces
          ? Prisma.sql`AND n.workspace_id IN (${Prisma.join(scope.workspaces.map((id) => Prisma.sql`${id}::uuid`))})`
          : Prisma.empty
      }
      ${workspaceId && !scope.workspaces ? Prisma.sql`AND n.workspace_id = ${workspaceId}::uuid` : Prisma.empty}
    `;
    const rows = await this.prisma.$queryRaw<Array<{ noteId: string; rank: number }>>(Prisma.sql`
      SELECT n.id AS "noteId",
             ts_rank(to_tsvector('simple', n.transcript::text), websearch_to_tsquery('simple', ${q})) AS rank
      FROM notes n
      WHERE ${scopeWhere}
        AND to_tsvector('simple', n.transcript::text) @@ websearch_to_tsquery('simple', ${q})
      ORDER BY ts_rank(to_tsvector('simple', n.transcript::text), websearch_to_tsquery('simple', ${q})) DESC,
               n.created_at DESC
      LIMIT ${pool}
    `);
    return rows.map((row) => ({ noteId: row.noteId, rank: Number(row.rank) }));
  }

  /**
   * The vector leg: one embedding of the query, then the owner's nearest
   * segments. No workspace predicate — a filing can move — and an outage costs
   * recall only: the lexical leg still answers, as a failing BM25 leg is dropped
   * on the page search.
   */
  private async vector(
    scope: NoteScope,
    q: string,
    pool: number,
  ): Promise<Array<{ noteId: string; segmentIndex: number; score: number }>> {
    try {
      const embedding = await this.embeddings.embed(q);
      return await this.graph.nearestNoteChunks(scope.ownerId, embedding, pool);
    } catch (error) {
      this.logger.warn(`note search: vector leg skipped: ${(error as Error)?.message ?? String(error)}`);
      return [];
    }
  }
}

/**
 * RRF over the two legs, one entry per note.
 *
 * `1 / (k + rank + 1)` per appearance, so a note both legs found outranks one
 * either found alone, and a note's own repeated vector hits count once each
 * while it still appears once. The citing appearance is the best-ranked one,
 * **lexical first on a tie** — a lexical hit's line is derived from the query,
 * a vector hit's comes from its vertex, and the derived one is the more
 * conservative of the two.
 *
 * Lexical appearances are inserted first and the sort is stable, so equal
 * scores keep the lexical order the page's own fusion has.
 */
function fuseNoteHits(
  lexical: ReadonlyArray<{ noteId: string; rank: number }>,
  vector: ReadonlyArray<{ noteId: string; segmentIndex: number }>,
): FusedNote[] {
  const fused = new Map<string, FusedNote>();
  const add = (noteId: string, appearance: Appearance) => {
    const increment = 1 / (SEARCH_RRF_K + appearance.rank + 1);
    const existing = fused.get(noteId);
    if (!existing) {
      fused.set(noteId, { noteId, score: increment, best: appearance });
      return;
    }
    existing.score += increment;
    const better =
      appearance.rank < existing.best.rank ||
      (appearance.rank === existing.best.rank && appearance.leg === 'lexical' && existing.best.leg === 'vector');
    if (better) existing.best = appearance;
  };
  lexical.forEach((hit, rank) => add(hit.noteId, { leg: 'lexical', rank, segmentIndex: null }));
  vector.forEach((hit, rank) => add(hit.noteId, { leg: 'vector', rank, segmentIndex: hit.segmentIndex }));
  return [...fused.values()].sort((a, b) => b.score - a.score);
}

/**
 * The transcript line a hit cites, or null when there is none to cite.
 *
 * A vector appearance names its own line, and the citation is trusted only once
 * the transcript has that `i` — a vertex can outlive the segment it indexed.
 * A lexical appearance names no line: `transcript::text` also tokenizes the
 * JSON keys, so the service derives the best-overlapping segment and drops the
 * note when no segment contains a query term. The snippet therefore always
 * comes from the transcript, never from a vertex.
 */
function cite(hit: FusedNote, segments: readonly NoteSegment[], terms: readonly string[]): NoteSegment | null {
  if (hit.best.leg === 'vector') {
    if (hit.best.segmentIndex === null) return null;
    return segments.find((segment) => segment.i === hit.best.segmentIndex) ?? null;
  }
  let best: NoteSegment | null = null;
  let bestScore = 0;
  // Transcript order, and a later equal score never replaces the earlier line.
  for (const segment of segments) {
    const score = overlap(segment.text, terms);
    if (score > bestScore) {
      best = segment;
      bestScore = score;
    }
  }
  return best;
}

/**
 * The query's terms under the `simple` tokenizer's own rule: lowercased, split
 * on every run of non-alphanumeric characters. Unique, because a term said
 * twice in a query is one term.
 */
function termsOf(query: string): string[] {
  return [...new Set(query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean))];
}

/** How many of the query's distinct terms a segment contains under the same tokenizer. */
function overlap(text: string, terms: readonly string[]): number {
  const tokens = new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));
  return terms.reduce((found, term) => (tokens.has(term) ? found + 1 : found), 0);
}

/**
 * A hit's snippet: the segment's text with its whitespace collapsed, at most
 * `NOTE_SNIPPET_CHARS` characters **including** the `…` that marks a cut, and
 * cut at a word boundary. A single unbroken run is cut where the cap falls —
 * there is no boundary to keep — so the cap holds whatever the text is.
 */
function snippetOf(text: string): string {
  const flat = text.replace(/\s+/gu, ' ').trim();
  if (flat.length <= NOTE_SNIPPET_CHARS) return flat;
  // One character of the cap is the ellipsis itself.
  const cut = flat.slice(0, NOTE_SNIPPET_CHARS - 1);
  const boundary = cut.lastIndexOf(' ');
  return `${(boundary > 0 ? cut.slice(0, boundary) : cut).trimEnd()}…`;
}
