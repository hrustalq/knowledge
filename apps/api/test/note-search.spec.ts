import { describe, expect, it, vi } from 'vitest';
import { ForbiddenException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { Prisma } from '@prisma/client';
import type { Principal } from '../src/auth/principal.js';
import { SearchNotesQueryDto } from '../src/notes/dto/notes.dto.js';
import { NoteIndexWriter } from '../src/notes/note-index.writer.js';
import { NoteSearchService } from '../src/notes/note-search.service.js';
import { NOTE_SEARCH_POOL, NOTE_SNIPPET_CHARS } from '../src/notes/notes.constants.js';

/**
 * The note index (#1395, docs/features/88 § The index): two legs over the
 * note's own text, fused, with PG as the final say.
 *
 * What is pinned here is the rule, not the plumbing: a hit always cites a line
 * the transcript has (a JSON key or a stale vertex is not a citation), `ready`
 * is the only state a reader searches, the pin narrows a search exactly as it
 * narrows the list, and the fusion ranks a note both legs found above one either
 * found alone. The writer is pinned the same way: whole segments, one vertex
 * each, never a mid-segment chunk.
 *
 * The fake `note.findMany` **applies the predicate it is handed** — a fake that
 * returned its fixtures regardless would make every negative case pass for the
 * wrong reason. The lexical leg's SQL is asserted on the template it builds
 * (scope bound, the indexed expression spelled out) because matching text is
 * PostgreSQL's job and is proven by the migration's `EXPLAIN`, not by a JS fake.
 */

const at = new Date('2026-11-29T10:00:00.000Z');

const session = { userId: 'u1', locale: 'en', savedLocale: 'en', mode: 'session', isAdmin: false } as Principal;
const pinned = { ...session, apiKey: { id: 'k', scope: 'write', workspaceId: 'w1' } } as Principal;

const segments = (...texts: string[]) => texts.map((text, i) => ({ i, start: i, end: i + 1, text }));

/** A `notes` row as Postgres returns it; every column the wire mapping reads. */
interface NoteRowFixture {
  id: string;
  ownerId: string;
  workspaceId: string | null;
  status: string;
  title: string;
  transcript: unknown;
  [column: string]: unknown;
}

function row(overrides: Partial<NoteRowFixture> = {}): NoteRowFixture {
  return {
    id: 'n1',
    ownerId: 'u1',
    workspaceId: null,
    projectId: null,
    occurredAt: null,
    title: 'Walk with Anna',
    source: 'manual',
    externalId: null,
    status: 'ready',
    stage: null,
    error: null,
    transcript: segments('the quarterly runbook'),
    language: null,
    summary: null,
    errorAnalysis: null,
    durationSeconds: null,
    auditScope: null,
    audioKey: null,
    audioPurgedAt: null,
    contentType: null,
    sizeBytes: 0,
    auditClaimedAt: null,
    auditedAt: null,
    auditSkipped: null,
    locale: 'en',
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

/** The predicates the final read may hand `findMany`; every one is applied, not assumed. */
function matches(note: NoteRowFixture, where: Record<string, unknown>): boolean {
  const ownerId = where.ownerId as string | undefined;
  if (ownerId !== undefined && note.ownerId !== ownerId) return false;
  const status = where.status as string | undefined;
  if (status !== undefined && note.status !== status) return false;
  const ids = where.id as { in: string[] } | undefined;
  if (ids && !ids.in.includes(note.id)) return false;
  const workspace = where.workspaceId;
  if (workspace !== undefined) {
    if (typeof workspace === 'string') {
      if (note.workspaceId !== workspace) return false;
    } else {
      const list = (workspace as { in: string[] }).in;
      if (note.workspaceId === null || !list.includes(note.workspaceId)) return false;
    }
  }
  return true;
}

/** A project as the name resolver reads it; `restricted` defaults to false. */
interface ProjectFixture {
  id: string;
  name: string;
  workspaceId: string;
  restricted?: boolean;
}

/**
 * The fakes the hit's `projectName` needs (#1452), with the predicates the
 * resolver hands them applied — a fake returning its fixtures unconditionally
 * would make “a workspace they left is withheld” true by accident.
 */
function projectFakes(projects: ProjectFixture[], memberships: Array<{ userId: string; workspaceId: string; role: string }>) {
  return {
    project: {
      findMany: vi.fn(async (args: { where: { id?: { in: string[] }; workspaceId?: { in: string[] } } }) => {
        const ids = args.where.id?.in;
        const workspaces = args.where.workspaceId?.in;
        return projects
          .filter((project) => (ids ? ids.includes(project.id) : true))
          .filter((project) => (workspaces ? workspaces.includes(project.workspaceId) : true))
          .map((project) => ({ ...project, restricted: project.restricted ?? false }));
      }),
    },
    workspaceMember: {
      findMany: vi.fn(async (args: { where: { userId: string } }) =>
        memberships
          .filter((member) => member.userId === args.where.userId)
          .map((member) => ({ workspaceId: member.workspaceId, role: member.role })),
      ),
    },
  };
}

function harness(
  rows: NoteRowFixture[],
  extras: { projects?: ProjectFixture[]; memberships?: Array<{ userId: string; workspaceId: string; role: string }> } = {},
) {
  const prisma = {
    note: {
      // The final read: the whole point of "PG has the final say", so the fake
      // applies the predicate instead of answering its fixture list.
      findMany: vi.fn(async (args: { where: Record<string, unknown> }) => rows.filter((note) => matches(note, args.where))),
      findUnique: vi.fn(async (args: { where: { id: string } }) => rows.find((note) => note.id === args.where.id) ?? null),
    },
    ...projectFakes(extras.projects ?? [], extras.memberships ?? []),
    // The lexical leg matches nothing until a case says what PostgreSQL found.
    $queryRaw: vi.fn().mockResolvedValue([]),
  };
  const graph = { nearestNoteChunks: vi.fn(async (_ownerId: string, _embedding: number[], _k: number) => [] as Array<{ noteId: string; segmentIndex: number; score: number }>) };
  const embeddings = {
    dimension: 4,
    embed: vi.fn(async (_text: string) => [0.5, 0.5, 0.5, 0.5]),
    embedBatch: vi.fn(async (texts: string[]) => texts.map(() => [0.5, 0.5, 0.5, 0.5])),
  };
  const search = new NoteSearchService(prisma as never, graph as never, embeddings as never);
  return { prisma, graph, embeddings, search };
}

/** The lexical leg's fixture: what PostgreSQL says matched, in rank order. */
function lexical(prisma: ReturnType<typeof harness>['prisma'], ...hits: Array<{ noteId: string; rank?: number }>) {
  prisma.$queryRaw.mockResolvedValue(hits.map((hit, rank) => ({ noteId: hit.noteId, rank: hit.rank ?? 1 / (rank + 1) })));
}

/** The SQL the lexical leg built, as the planner would read it: the template plus its bindings. */
function builtQuery(prisma: ReturnType<typeof harness>['prisma'], at = 0) {
  const [sql] = prisma.$queryRaw.mock.calls[at]!;
  return { text: (sql as Prisma.Sql).strings.join('?'), values: (sql as Prisma.Sql).values };
}

describe('the lexical leg', () => {
  it('finds a note by its own words and cites the segment they are in', async () => {
    // The term sits in the *second* segment: a citation that always answered
    // the first line would pass a one-segment fixture and be wrong here.
    const h = harness([
      row({ transcript: segments('hello there, thanks for joining', 'we should open the quarterly runbook', 'and then deploy') }),
    ]);
    lexical(h.prisma, { noteId: 'n1' });

    const result = await h.search.search(session, { q: 'runbook' });

    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]).toMatchObject({
      noteId: 'n1',
      title: 'Walk with Anna',
      status: 'ready',
      segmentIndex: 1,
      snippet: 'we should open the quarterly runbook',
    });
  });

  it('matches the indexed expression at the WHERE and at the rank, with the scope bound', async () => {
    const h = harness([row()]);
    lexical(h.prisma, { noteId: 'n1' });

    await h.search.search(session, { q: 'runbook', limit: 5 });

    const { text, values } = builtQuery(h.prisma);
    // The GIN index is on this exact expression: an alias or a reordered cast
    // would silently lose it, so both spellings are pinned.
    expect(text).toContain("to_tsvector('simple', n.transcript::text) @@ websearch_to_tsquery('simple', ?)");
    expect(text).toContain("ORDER BY ts_rank(to_tsvector('simple', n.transcript::text), websearch_to_tsquery('simple', ?)) DESC");
    expect(text).toContain("n.status = 'ready'");
    // The scope is bound, never interpolated: the owner, the query, the pool.
    expect(values).toContain('u1');
    expect(values).toContain('runbook');
    expect(values).toContain(5 * NOTE_SEARCH_POOL);
  });

  it('drops a note that matched only a JSON key: no segment holds the query term', async () => {
    const h = harness([row({ transcript: [{ i: 0, start: 0, end: 1, text: 'hello there', speaker: 'Nina' }] })]);
    // `transcript::text` also tokenizes `speaker`, `text` and `i`, so PostgreSQL
    // really does match `speaker` here — and no transcript line says it.
    lexical(h.prisma, { noteId: 'n1' });

    const result = await h.search.search(session, { q: 'speaker' });

    expect(result.hits).toEqual([]);
  });

  it('never returns a note the final read does not call ready, and asks for `ready`', async () => {
    const h = harness([row({ status: 'indexing' })]);
    // Over-permissive on purpose: the candidate is handed to the service as if
    // a leg had matched it, and the final read is the only thing that may drop it.
    lexical(h.prisma, { noteId: 'n1' });

    const result = await h.search.search(session, { q: 'runbook' });

    expect(result.hits).toEqual([]);
    expect(h.prisma.note.findMany.mock.calls[0]![0].where).toMatchObject({ status: 'ready' });
  });

  it('keeps the page whole when the vector leg is down', async () => {
    const h = harness([row()]);
    lexical(h.prisma, { noteId: 'n1' });
    h.embeddings.embed.mockRejectedValueOnce(new Error('embedding provider down'));

    const result = await h.search.search(session, { q: 'runbook' });

    expect(result.hits.map((hit) => hit.noteId)).toEqual(['n1']);
  });
});

describe('the search’s scope', () => {
  const rows = () => [
    row({ id: 'n1', workspaceId: 'w1' }),
    row({ id: 'n2', workspaceId: null }),
    row({ id: 'n3', workspaceId: 'w2' }),
  ];

  it('a pinned key sees only its own workspace, never an unfiled note', async () => {
    const h = harness(rows());
    // The lexical fake is over-permissive: it hands back every note of the owner,
    // as a stale vertex or a missed SQL predicate would. The final read decides.
    lexical(h.prisma, { noteId: 'n1' }, { noteId: 'n2' }, { noteId: 'n3' });

    const result = await h.search.search(pinned, { q: 'runbook' });

    expect(result.hits.map((hit) => hit.noteId)).toEqual(['n1']);
    expect(h.prisma.note.findMany.mock.calls[0]![0].where).toMatchObject({ ownerId: 'u1', workspaceId: { in: ['w1'] } });
    // The lexical leg is narrowed before it ranks: a pinned key's scope is in the SQL too.
    expect(builtQuery(h.prisma).values).toContain('w1');
  });

  it('an unpinned key includes the unfiled note', async () => {
    const h = harness(rows());
    lexical(h.prisma, { noteId: 'n1' }, { noteId: 'n2' });

    const result = await h.search.search(session, { q: 'runbook' });

    expect(result.hits.map((hit) => hit.noteId)).toEqual(['n1', 'n2']);
    expect(h.prisma.note.findMany.mock.calls[0]![0].where).not.toHaveProperty('workspaceId');
  });

  it('narrows to a named workspace, and a pinned key naming another is a 403 before any read', async () => {
    const h = harness(rows());
    lexical(h.prisma, { noteId: 'n1' }, { noteId: 'n3' });

    const narrowed = await h.search.search(session, { q: 'runbook', workspaceId: 'w2' });
    expect(narrowed.hits.map((hit) => hit.noteId)).toEqual(['n3']);
    expect(h.prisma.note.findMany.mock.calls[0]![0].where).toMatchObject({ workspaceId: 'w2' });

    const before = h.prisma.$queryRaw.mock.calls.length;
    const refused = h.search.search(pinned, { q: 'runbook', workspaceId: 'w2' });
    // A 403, not any refusal: the class and the key `AclGuard` uses.
    await expect(refused).rejects.toBeInstanceOf(ForbiddenException);
    await expect(refused).rejects.toThrow(/apiKeyWorkspace/);
    expect(h.prisma.$queryRaw).toHaveBeenCalledTimes(before);
  });

  it('another owner’s note is never returned, even when a leg names it', async () => {
    const h = harness([row({ id: 'n1' }), row({ id: 'n2', ownerId: 'u2' })]);
    lexical(h.prisma, { noteId: 'n1' }, { noteId: 'n2' });

    const result = await h.search.search(session, { q: 'runbook' });

    expect(result.hits.map((hit) => hit.noteId)).toEqual(['n1']);
  });
});

describe('the vector leg and the fusion', () => {
  it('reports a vector hit once, with the segment its vertex names', async () => {
    const h = harness([row({ transcript: segments('hello there', 'the quarterly runbook') })]);
    h.graph.nearestNoteChunks.mockResolvedValueOnce([
      { noteId: 'n1', segmentIndex: 1, score: 0.9 },
      { noteId: 'n1', segmentIndex: 1, score: 0.8 },
    ]);

    // No query term is in the transcript: a semantic hit is cited by its vertex,
    // never by a term the note did not say.
    const result = await h.search.search(session, { q: 'rollback procedure' });

    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]).toMatchObject({ noteId: 'n1', segmentIndex: 1, snippet: 'the quarterly runbook' });
    expect(h.embeddings.embed).toHaveBeenCalledWith('rollback procedure');
    expect(h.graph.nearestNoteChunks).toHaveBeenCalledWith('u1', [0.5, 0.5, 0.5, 0.5], 20 * NOTE_SEARCH_POOL);
  });

  it('drops a vertex for another owner, and one whose segment the transcript no longer has', async () => {
    const h = harness([
      row({ id: 'n1', transcript: segments('the quarterly runbook') }),
      row({ id: 'n2', ownerId: 'u2', transcript: segments('the quarterly runbook') }),
      row({ id: 'n3', transcript: segments('only one line') }),
    ]);
    h.graph.nearestNoteChunks.mockResolvedValueOnce([
      { noteId: 'n2', segmentIndex: 0, score: 0.9 },
      { noteId: 'n3', segmentIndex: 7, score: 0.8 },
      { noteId: 'n1', segmentIndex: 0, score: 0.7 },
    ]);

    const result = await h.search.search(session, { q: 'runbook' });

    expect(result.hits.map((hit) => hit.noteId)).toEqual(['n1']);
  });

  it('ranks a note both legs found above one either found alone, and lists it once', async () => {
    const h = harness([
      row({ id: 'both', transcript: segments('the quarterly runbook') }),
      row({ id: 'lex', transcript: segments('the quarterly runbook') }),
      row({ id: 'vec', transcript: segments('the quarterly runbook') }),
    ]);
    // Each single-leg note leads its own leg, and the shared one is second in
    // both: only a real fusion puts `both` first — concatenating the legs, or
    // answering in fixture order, would list `lex` first.
    lexical(h.prisma, { noteId: 'lex' }, { noteId: 'both' });
    h.graph.nearestNoteChunks.mockResolvedValueOnce([
      { noteId: 'vec', segmentIndex: 0, score: 0.9 },
      { noteId: 'both', segmentIndex: 0, score: 0.8 },
    ]);

    const result = await h.search.search(session, { q: 'runbook' });

    expect(result.hits.map((hit) => hit.noteId)).toEqual(['both', 'lex', 'vec']);
    expect(result.hits.filter((hit) => hit.noteId === 'both')).toHaveLength(1);
  });

  it('cuts a 400-character segment at a word boundary, inside the cap', async () => {
    const long = 'the quarterly runbook and the release train '.repeat(10).slice(0, 400);
    expect(long).toHaveLength(400);
    const h = harness([row({ transcript: segments(long) })]);
    lexical(h.prisma, { noteId: 'n1' });

    const result = await h.search.search(session, { q: 'runbook' });
    const snippet = result.hits[0]!.snippet;

    // The whole snippet — ellipsis included — is within the cap.
    expect(snippet.length).toBeLessThanOrEqual(NOTE_SNIPPET_CHARS);
    expect(snippet.endsWith('…')).toBe(true);
    const kept = snippet.slice(0, -1);
    // Near the cap, not the first word: a cut that stopped early would pass a
    // one-sided assertion.
    expect(kept.length).toBeGreaterThan(NOTE_SNIPPET_CHARS - 30);
    // A prefix of the segment, and the next character is the boundary it cut at.
    expect(long.startsWith(kept)).toBe(true);
    expect(long[kept.length]).toBe(' ');
  });

  it('caps an unbroken run at the character limit, with nowhere to cut but the cap', async () => {
    // The term is its own token (the tokenizer splits at the full stop), then a
    // run with no whitespace at all: the only cut available is the cap itself.
    const unbroken = `runbook.${'x'.repeat(392)}`;
    const h = harness([row({ transcript: segments(unbroken) })]);
    lexical(h.prisma, { noteId: 'n1' });

    const result = await h.search.search(session, { q: 'runbook' });
    const snippet = result.hits[0]!.snippet;

    expect(snippet).toBe(`${unbroken.slice(0, NOTE_SNIPPET_CHARS - 1)}…`);
    expect(snippet.length).toBe(NOTE_SNIPPET_CHARS);
  });

  it('collapses whitespace in a short snippet', async () => {
    const h = harness([row({ transcript: segments('  the\nquarterly   runbook  ') })]);
    lexical(h.prisma, { noteId: 'n1' });

    const result = await h.search.search(session, { q: 'runbook' });

    expect(result.hits[0]!.snippet).toBe('the quarterly runbook');
  });
});

/**
 * A hit's `projectName` (#1452, decision 5): the same resolver the list uses, so
 * a hit is a list row plus its citation — never a name the reader could not open.
 */
describe('a hit’s resolved project name', () => {
  const PROJECTS: ProjectFixture[] = [
    { id: 'p-open', name: 'Platform', workspaceId: 'w1' },
    { id: 'p-secret', name: 'Hiring', workspaceId: 'w1', restricted: true },
  ];

  it('carries the name beside the citation and the snippet', async () => {
    const h = harness([row({ workspaceId: 'w1', projectId: 'p-open' })], {
      projects: PROJECTS,
      memberships: [{ userId: 'u1', workspaceId: 'w1', role: 'viewer' }],
    });
    lexical(h.prisma, { noteId: 'n1' });

    const result = await h.search.search(session, { q: 'runbook' });

    expect(result.hits[0]).toMatchObject({
      noteId: 'n1',
      projectId: 'p-open',
      projectName: 'Platform',
      segmentIndex: 0,
      snippet: 'the quarterly runbook',
    });
  });

  it('withholds a restricted project’s name for a member, and keeps the filing itself', async () => {
    const h = harness([row({ workspaceId: 'w1', projectId: 'p-secret' })], {
      projects: PROJECTS,
      memberships: [{ userId: 'u1', workspaceId: 'w1', role: 'editor' }],
    });
    lexical(h.prisma, { noteId: 'n1' });

    const result = await h.search.search(session, { q: 'runbook' });

    expect(result.hits[0]).toMatchObject({ noteId: 'n1', projectId: 'p-secret', projectName: null });
  });
});

describe('SearchNotesQueryDto', () => {
  it('refuses a blank or missing query', async () => {
    for (const body of [{}, { q: '' }, { q: '   ' }]) {
      const errors = await validate(plainToInstance(SearchNotesQueryDto, body));
      expect(errors.map((error) => error.property)).toContain('q');
    }
  });

  it('accepts a real query, clamps limit to 50 and a pinned workspace to a uuid', async () => {
    const ok = plainToInstance(SearchNotesQueryDto, { q: '  runbook  ' });
    expect(await validate(ok)).toEqual([]);
    // Trimmed before the service builds a tsquery.
    expect(ok.q).toBe('runbook');
    expect(ok.limit).toBe(20);

    expect((await validate(plainToInstance(SearchNotesQueryDto, { q: 'x', limit: 51 }))).map((e) => e.property)).toContain('limit');
    expect((await validate(plainToInstance(SearchNotesQueryDto, { q: 'x', workspaceId: 'nope' }))).map((e) => e.property)).toContain(
      'workspaceId',
    );
  });
});

describe('NoteIndexWriter', () => {
  function harness(
    note: Record<string, unknown> | null,
    options: { embedBatch?: (texts: string[]) => Promise<number[][]> } = {},
  ) {
    const prisma = {
      // The fake applies the id it is asked for: a writer that read the wrong
      // note would get nothing and index nothing, and the case would fail.
      note: { findUnique: vi.fn(async (args: { where: { id: string } }) => (note && note.id === args.where.id ? note : null)) },
    };
    const graph = {
      ensureNoteChunks: vi.fn(async (_dimension: number) => undefined),
      deleteNoteChunks: vi.fn(async (_noteId: string) => undefined),
      writeNoteChunks: vi.fn(
        async (_ownerId: string, _noteId: string, _chunks: Array<{ segmentIndex: number; text: string; embedding: number[] }>, _at: number) => undefined,
      ),
    };
    const embeddings = {
      dimension: 4,
      embedBatch: vi.fn(options.embedBatch ?? (async (texts: string[]) => texts.map(() => [0.5, 0.5, 0.5, 0.5]))),
    };
    const writer = new NoteIndexWriter(prisma as never, graph as never, embeddings as never);
    return { writer, prisma, graph, embeddings };
  }

  it('writes one vertex per non-blank segment, embedded under the note’s title', async () => {
    // A full segment's worth of text: a chunker that split a segment in two
    // would write more than one vertex for it, which this case forbids.
    const speech = 'the quarterly runbook '.repeat(15).trim();
    const { writer, graph, embeddings } = harness({
      id: 'n1',
      ownerId: 'u1',
      title: 'Walk',
      status: 'indexing',
      transcript: [
        { i: 0, start: 0, end: 30, text: speech },
        { i: 1, start: 30, end: 31, text: '   ' },
        { i: 2, start: 31, end: 32, text: 'and then deploy' },
      ],
    });

    await writer.indexNote('n1');

    // The type is created before the first write: a fresh install may never have
    // started an ingestion job (the bootstrap the brief makes the writer own).
    expect(graph.ensureNoteChunks).toHaveBeenCalledWith(4);
    expect(embeddings.embedBatch).toHaveBeenCalledWith([`Walk\n${speech}`, 'Walk\nand then deploy']);
    expect(graph.writeNoteChunks).toHaveBeenCalledTimes(1);
    const [ownerId, noteId, chunks, writtenAt] = graph.writeNoteChunks.mock.calls[0]!;
    expect(ownerId).toBe('u1');
    expect(noteId).toBe('n1');
    expect(chunks.map((chunk) => chunk.segmentIndex)).toEqual([0, 2]);
    // The whole segment, never a slice: the vertex stores the segment's own text
    // (and never the embedded title prefix).
    expect(chunks.map((chunk) => chunk.text)).toEqual([speech, 'and then deploy']);
    expect(chunks[0]!.text.length).toBeGreaterThan(280);
    expect(writtenAt).toBeTypeOf('number');
  });

  it('re-indexes by deleting first, so a changed transcript leaves no old line searchable', async () => {
    const { writer, graph } = harness({ id: 'n1', ownerId: 'u1', title: 'Walk', status: 'ready', transcript: segments('a', 'b') });

    await writer.indexNote('n1');
    await writer.indexNote('n1');

    expect(graph.deleteNoteChunks).toHaveBeenCalledTimes(2);
    expect(graph.deleteNoteChunks).toHaveBeenNthCalledWith(1, 'n1');
    // Every call deletes before it writes, not just the first: a delete that
    // ran after the second call's write would remove the chunks that call just
    // wrote — it deletes by note id, so the note would end up with none.
    for (const at of [0, 1]) {
      expect(graph.deleteNoteChunks.mock.invocationCallOrder[at]).toBeLessThan(
        graph.writeNoteChunks.mock.invocationCallOrder[at]!,
      );
    }
  });

  it('a note with no transcript, or only blank segments, has its chunks removed and nothing embedded', async () => {
    for (const transcript of [null, segments('   ', '')]) {
      const { writer, graph, embeddings } = harness({ id: 'n1', ownerId: 'u1', title: 'Walk', status: 'ready', transcript });
      await writer.indexNote('n1');
      expect(graph.deleteNoteChunks).toHaveBeenCalledWith('n1');
      expect(embeddings.embedBatch).not.toHaveBeenCalled();
      expect(graph.writeNoteChunks).not.toHaveBeenCalled();
    }
  });

  it('a failed embed throws, and leaves whatever it wrote for the next index to delete', async () => {
    const { writer, graph } = harness(
      { id: 'n1', ownerId: 'u1', title: 'Walk', status: 'ready', transcript: segments('a') },
      {
        embedBatch: async () => {
          throw new Error('embedding provider down');
        },
      },
    );

    await expect(writer.indexNote('n1')).rejects.toThrow('embedding provider down');
    expect(graph.writeNoteChunks).not.toHaveBeenCalled();
  });

  it('a note that vanished indexes nothing, and deleteNote is the one delete call', async () => {
    const { writer, graph } = harness(null);

    await writer.indexNote('n1');
    expect(graph.deleteNoteChunks).not.toHaveBeenCalled();

    await writer.deleteNote('n1');
    expect(graph.deleteNoteChunks).toHaveBeenCalledWith('n1');
  });
});
