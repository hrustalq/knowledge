import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { NotesOutboxSweeper } from '../src/notes/notes-outbox.sweeper.js';
import { NotesProcessor } from '../src/notes/notes.processor.js';
import { StorageService } from '../src/storage/storage.service.js';

// The link's one fetch (#1427): mocked, so no spec touches the network.
vi.mock('../src/common/safe-fetch.js', () => ({ safeFetch: vi.fn() }));
const { safeFetch } = await import('../src/common/safe-fetch.js');
const safeFetchMock = vi.mocked(safeFetch);

/** A 200 whose body is `bytes`, as `safeFetch` would answer. */
const fetched = (body: string, contentType = 'audio/mpeg') =>
  new Response(Buffer.from(body), { status: 200, headers: { 'content-type': contentType } });

beforeEach(() => {
  safeFetchMock.mockReset();
  safeFetchMock.mockResolvedValue(fetched('OggS') as never);
});

/**
 * The note processor and its relay (#1426): what a queued `NoteJob` does to its
 * note, what it records, and what it refuses to do twice. Built by hand, the
 * `usage-cost.spec.ts` way — no Nest, no Redis, no speech server.
 */

const NOTE = {
  id: 'n1',
  ownerId: 'u1',
  workspaceId: 'ws1',
  audioKey: 'users/u1/notes/n1/source.mp3',
  locale: 'en',
  status: 'transcribing',
};

const SEGMENTS = [
  { i: 0, start: 0, end: 1.2, text: 'call [PERSON_1]', speaker: 'Speaker 1' },
  { i: 1, start: 1.2, end: 2.39, text: 'about [PHONE_1]' },
];

const JOB = { id: 'j1', data: { noteId: 'n1' } };

interface Call {
  where: Record<string, unknown>;
  data: Record<string, unknown>;
}

function build(
  options: {
    note?: Record<string, unknown> | null;
    payload?: Record<string, unknown> | null;
    jobClaim?: number;
    /** The settle's own claim (`status: 'transcribing'`); 0 = another attempt won the note. */
    noteClaim?: number;
    /** The in-transaction `indexing` write; 0 = the note left `transcribing` mid-call. */
    indexClaim?: number;
    /** The post-commit flip's count; 0 means the note was deleted between the settle and the flip (#1395). */
    flipClaim?: number;
    probe?: number;
    transcribe?: (request: { bill?: { costMicros: number | null } }) => Promise<unknown>;
    /** The owner's readable workspaces and the pages a mention may resolve in (#1446). */
    members?: Array<{ workspaceId: string; userId: string; role: string }>;
    pages?: Array<{ id: string; workspaceId: string; projectId: string; path: string; restrictedBy: string[] }>;
  } = {},
) {
  const note = options.note === undefined ? { ...NOTE } : options.note;
  const prisma = {
    note: {
      findUnique: vi.fn(async (_args: { where: { id: string } }) => note),
      updateMany: vi.fn(async (args: Call) => {
        const status = (args.data as { status?: string }).status;
        return {
          count: status === 'indexing' ? (options.indexClaim ?? 1) : status === 'ready' ? (options.flipClaim ?? 1) : (options.noteClaim ?? 1),
        };
      }),
      update: vi.fn(async (_args: Call) => ({})),
    },
    noteJob: {
      findUnique: vi.fn(async (_args: { where: { id: string }; select: { payload: true } }) => ({
        payload: options.payload ?? null,
      })),
      // The audit job a `ready` settle creates (#1438).
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'audit-1', ...data })),
      updateMany: vi.fn(async (_args: Call) => ({ count: options.jobClaim ?? 1 })),
      update: vi.fn(async (_args: Call) => ({})),
    },
    // The settle replaces its mention set (#1446) inside the same transaction,
    // even when the transcript names nothing.
    noteReference: {
      deleteMany: vi.fn(async (_args: Call) => ({ count: 0 })),
      createMany: vi.fn(async (_args: { data: unknown[] }) => ({ count: 0 })),
    },
    // The resolution reads: the owner's reader memberships, and the pages a
    // path could name. Both apply the predicate they are asked with — a
    // `findMany` that ignored the workspace would resolve a page the code
    // never queried.
    workspaceMember: {
      findMany: vi.fn(async (args: { where: { userId: string; role?: { not: string } } }) =>
        (options.members ?? []).filter(
          (row) => row.userId === args.where.userId && (args.where.role?.not === undefined || row.role !== args.where.role.not),
        ),
      ),
    },
    document: {
      findMany: vi.fn(async (args: { where: { workspaceId: { in: string[] }; path: { in: string[] } } }) =>
        (options.pages ?? []).filter(
          (row) => args.where.workspaceId.in.includes(row.workspaceId) && args.where.path.in.includes(row.path),
        ),
      ),
    },
    $transaction: vi.fn(),
  };
  // The transaction hands the processor its own client, and every write it
  // records here went through that client — a replace outside the boundary
  // would show up as a plain `noteReference` call with no `@tx` entry.
  const txWrites: string[] = [];
  const tx = {
    ...prisma,
    note: {
      ...prisma.note,
      updateMany: vi.fn(async (args: Call) => {
        txWrites.push((args.data as { status?: string }).status === 'indexing' ? 'note.updateMany:indexing' : 'note.updateMany:claim');
        return prisma.note.updateMany(args);
      }),
    },
    noteReference: {
      deleteMany: vi.fn(async (args: Call) => {
        txWrites.push('noteReference.deleteMany');
        return prisma.noteReference.deleteMany(args);
      }),
      createMany: vi.fn(async (args: { data: unknown[] }) => {
        txWrites.push('noteReference.createMany');
        return prisma.noteReference.createMany(args);
      }),
    },
  };
  prisma.$transaction.mockImplementation(async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(tx as never));
  const storage = {
    // The real key builder, so the spec asserts the `users/` prefix rather than a fake's guess.
    noteObjectKey: StorageService.prototype.noteObjectKey,
    downloadToFile: vi.fn(async (_objectKey: string, _path: string) => undefined),
    putObjectFile: vi.fn(async (_objectKey: string, _path: string, _contentType: string) => undefined),
  };
  const speech = {
    provider: 'gen-api',
    model: 'gen-stt',
    speakers: false,
    probeSeconds: vi.fn(async () => options.probe ?? 2.39),
    transcribe: vi.fn(
      options.transcribe ??
        (async (request: { bill?: { costMicros: number | null } }) => {
          if (request.bill) request.bill.costMicros = 17_900;
          return { segments: SEGMENTS, language: 'ru', costMicros: 17_900 };
        }),
    ),
  };
  const usage = {
    assertWithinBudget: vi.fn(async (_workspaceId: string, _userId: string) => undefined),
    recordTranscription: vi.fn(async (_input: Record<string, unknown>) => undefined),
  };
  const agents = { enqueue: vi.fn(async (_runId: string) => undefined) };
  const queued = { enqueue: vi.fn(async (_jobId: string, _noteId: string, _type?: string) => undefined) };
  const permissions = {
    scopeFor: vi.fn(async (_principal: unknown, workspaceId: string) => ({
      workspaceId,
      userId: 'u1',
      role: 'viewer',
      bypass: true,
      guest: false,
      readOnly: false,
      groupIds: new Set<string>(),
      denied: new Set<string>(),
      granted: new Set<string>(),
    })),
  };
  // The owner as background work resolves them; a disabled account is what
  // throws `ForbiddenException` and keeps the transcription's mentions
  // unresolved (#1446).
  const access = { principalFor: vi.fn(async () => ({ userId: 'u1', locale: 'en', mode: 'session', isAdmin: false })) };
  // The note index (#1395): a settle writes the chunks after its transaction and
  // flips `indexing → ready`. A fake, so no spec touches ArcadeDB or an embedding.
  const indexer = {
    indexNote: vi.fn(async (_noteId: string) => undefined),
    deleteNote: vi.fn(async (_noteId: string) => undefined),
  };
  // The voice rung (#1404): `workspaceId` is filed, so the matcher is asked and
  // answers no rows — this spec is about the settle, not about matching.
  const matcher = { matches: vi.fn(async () => []) };
  const processor = new NotesProcessor(
    prisma as never,
    storage as never,
    speech as never,
    usage as never,
    { get: (key: string) => (key === 'MEMO_MAX_BYTES' ? 1_000 : 120) } as never,
    permissions as never,
    access as never,
    agents as never,
    queued as never,
    indexer as never,
    matcher as never,
  );
  return { processor, prisma, storage, speech, usage, agents, queued, permissions, access, indexer, matcher, txWrites };
}

const writes = (prisma: ReturnType<typeof build>['prisma']): Call[] =>
  prisma.note.updateMany.mock.calls.map(([args]) => args);

describe('a note becomes a transcript (#1426)', () => {
  it('transcribes a filed note: budget first, then bytes, one transaction, one usage row', async () => {
    const { processor, prisma, storage, speech, usage } = build();
    await processor.process(JOB as never);

    // The budget is asked before a byte moves: a refusal would cost nothing.
    expect(usage.assertWithinBudget.mock.calls[0]).toEqual(['ws1', 'u1']);
    expect(usage.assertWithinBudget.mock.invocationCallOrder[0]).toBeLessThan(
      storage.downloadToFile.mock.invocationCallOrder[0]!,
    );
    expect(storage.downloadToFile).toHaveBeenCalledTimes(1);
    // The 2.3 path reads the bucket; it never fetches a link.
    expect(safeFetchMock).not.toHaveBeenCalled();
    expect(speech.transcribe).toHaveBeenCalledTimes(1);

    // One guarded write in the transaction — the masked segments, the language,
    // the rounded length, `indexing` — then the index and the flip to `ready`.
    const indexing = writes(prisma).filter((args) => args.data.status === 'indexing');
    expect(indexing).toHaveLength(1);
    expect(indexing[0]!.where).toEqual({ id: 'n1', status: 'transcribing' });
    expect(indexing[0]!.data).toMatchObject({
      transcript: SEGMENTS,
      language: 'ru',
      durationSeconds: 2,
      // The voice rung's rows land in the settle's own write (#1404, 3.2).
      speakerMatches: [],
      stage: null,
      error: null,
    });
    const ready = writes(prisma).filter((args) => args.data.status === 'ready');
    expect(ready).toHaveLength(1);
    // The flip is guarded on `indexing`: a note deleted while its chunks were
    // written must not be resurrected by a settled transcription (#1395).
    expect(ready[0]!.where).toEqual({ id: 'n1', status: 'indexing' });

    // The job's summary, never the transcript.
    const done = prisma.noteJob.update.mock.calls.map(([args]) => args).filter((args) => args.data.status === 'done');
    expect(done).toHaveLength(1);
    expect(done[0]!.data.payload).toEqual({ language: 'ru', durationSeconds: 2 });
    expect(done[0]!.data.completedAt).toBeInstanceOf(Date);
    // A success clears a previous attempt's message rather than leaving `done` beside it.
    expect(done[0]!.data.error).toBe(Prisma.DbNull);

    expect(usage.recordTranscription).toHaveBeenCalledTimes(1);
    const row = usage.recordTranscription.mock.calls[0]![0] as Record<string, unknown>;
    expect(row).toMatchObject({
      workspaceId: 'ws1',
      userId: 'u1',
      provider: 'gen-api',
      model: 'gen-stt',
      audioSeconds: 2,
      ok: true,
      cost: { micros: 17_900, currency: 'RUB' },
    });
    expect(row).not.toHaveProperty('error');
  });

  it('an unfiled note has no workspace budget and records its spend with none', async () => {
    const { processor, usage } = build({ note: { ...NOTE, workspaceId: null } });
    await processor.process(JOB as never);

    expect(usage.assertWithinBudget).not.toHaveBeenCalled();
    expect(usage.recordTranscription).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: null, userId: 'u1', ok: true }),
    );
  });

  it('a redelivered job claims nothing and transcribes nothing', async () => {
    const { processor, prisma, storage, speech, usage } = build({ jobClaim: 0 });
    await processor.process(JOB as never);

    expect(prisma.note.findUnique).not.toHaveBeenCalled();
    expect(storage.downloadToFile).not.toHaveBeenCalled();
    expect(speech.transcribe).not.toHaveBeenCalled();
    expect(usage.recordTranscription).not.toHaveBeenCalled();
  });

  it('a note no longer awaiting a transcript closes the job done, without a speech call', async () => {
    const { processor, prisma, speech, usage } = build({ noteClaim: 0 });
    await processor.process(JOB as never);

    expect(speech.transcribe).not.toHaveBeenCalled();
    expect(usage.recordTranscription).not.toHaveBeenCalled();
    const closed = prisma.noteJob.update.mock.calls.map(([args]) => args).filter((args) => args.data.status === 'done');
    expect(closed).toHaveLength(1);
  });
});

describe('a recording link becomes a transcript (#1427)', () => {
  const LINK = 'https://cdn.test/walk.mp3';
  /** A link note as the create leaves it: `draft`, no key, the URL on its job. */
  const linkNote = (overrides: Record<string, unknown> = {}) => ({ ...NOTE, status: 'draft', audioKey: null, ...overrides });
  const withLink = (overrides: Parameters<typeof build>[0] = {}, noteOverrides: Record<string, unknown> = {}) =>
    build({ note: linkNote(noteOverrides), payload: { audioUrl: LINK }, ...overrides });

  it('fetches once, caps the bytes, claims before the upload, then transcribes the local file', async () => {
    const { processor, prisma, storage, speech, usage } = withLink();
    await processor.process(JOB as never);

    // The budget is asked before the first byte is obtained — the fetch included.
    expect(usage.assertWithinBudget.mock.calls[0]).toEqual(['ws1', 'u1']);
    expect(usage.assertWithinBudget.mock.invocationCallOrder[0]).toBeLessThan(
      safeFetchMock.mock.invocationCallOrder[0]!,
    );
    expect(safeFetchMock).toHaveBeenCalledTimes(1);
    expect(safeFetchMock.mock.calls[0]![0]).toBe(LINK);

    // The format comes from the link's own extension; the stored type is the
    // format's own, under the owner's prefix — outside every workspace.
    expect(storage.putObjectFile).toHaveBeenCalledTimes(1);
    const [key, path, type] = storage.putObjectFile.mock.calls[0]!;
    expect(key).toBe('users/u1/notes/n1/source.mp3');
    expect(path).toMatch(/\/source$/);
    expect(type).toBe('audio/mpeg');

    // The claim happens while the note is still keyless, and before the object
    // is written: a reservation that landed during the fetch wins.
    const claim = writes(prisma).find((args) => args.data.status === 'transcribing');
    expect(claim!.where).toEqual({ id: 'n1', status: 'draft', audioKey: null });
    expect(claim!.data).toMatchObject({
      audioKey: 'users/u1/notes/n1/source.mp3',
      contentType: 'audio/mpeg',
      sizeBytes: 4,
      stage: null,
      error: null,
    });
    expect(prisma.note.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      storage.putObjectFile.mock.invocationCallOrder[0]!,
    );

    // No second download: the probe and the speech call read the fetched file.
    expect(storage.downloadToFile).not.toHaveBeenCalled();
    expect(speech.transcribe).toHaveBeenCalledTimes(1);
    expect(speech.transcribe.mock.calls[0]![0]).toMatchObject({ path });

    // `indexing` with the transcript, the job done with the outcome, one usage
    // row — then the index and the flip to `ready` (#1395).
    const indexing = writes(prisma).filter((args) => args.data.status === 'indexing');
    expect(indexing).toHaveLength(1);
    expect(indexing[0]!.data).toMatchObject({ transcript: SEGMENTS, language: 'ru', durationSeconds: 2 });
    const ready = writes(prisma).filter((args) => args.data.status === 'ready');
    expect(ready).toHaveLength(1);
    expect(ready[0]!.where).toEqual({ id: 'n1', status: 'indexing' });
    const done = prisma.noteJob.update.mock.calls.map(([args]) => args).filter((args) => args.data.status === 'done');
    expect(done[0]!.data.payload).toEqual({ language: 'ru', durationSeconds: 2 });
    expect(usage.recordTranscription).toHaveBeenCalledTimes(1);
  });

  it('takes the format from the response type when the link has no usable extension', async () => {
    safeFetchMock.mockResolvedValueOnce(fetched('OggS', 'audio/mp4; codecs=mp4a') as never);
    const { processor, storage } = build({ note: linkNote(), payload: { audioUrl: 'https://cdn.test/recordings/7' } });
    await processor.process(JOB as never);

    expect(storage.putObjectFile).toHaveBeenCalledWith(
      'users/u1/notes/n1/source.m4a',
      expect.stringMatching(/\/source$/),
      'audio/mp4',
    );
  });

  it('a fetch refused at runtime leaves the note failed at fetching, with no probe, no speech call and no usage row', async () => {
    const blocked = 'blocked: cdn.test resolves to a private address (10.0.0.5)';
    safeFetchMock.mockRejectedValueOnce(new Error(blocked));
    const { processor, prisma, speech, usage } = withLink();
    await processor.process(JOB as never);

    expect(speech.probeSeconds).not.toHaveBeenCalled();
    expect(speech.transcribe).not.toHaveBeenCalled();
    expect(usage.recordTranscription).not.toHaveBeenCalled();
    const failed = writes(prisma).filter((args) => args.data.status === 'failed');
    expect(failed[0]!.data).toEqual({ status: 'failed', stage: 'fetching', error: blocked });
    // The link dies with the job that used it.
    const jobFailed = prisma.noteJob.update.mock.calls.map(([args]) => args).filter((args) => args.data.status === 'failed');
    expect(jobFailed[0]!.data).toMatchObject({
      status: 'failed',
      completedAt: expect.any(Date),
      payload: Prisma.DbNull,
    });
  });

  it('a fetch that times out fails the note at fetching with the timeout’s own message, and queues nothing', async () => {
    // The processor hands the fetch an abort signal — without one its
    // ten-minute `AbortSignal.timeout` could never fire, so the timeout branch
    // would be unreachable. Waiting for that timer is not an option in a unit
    // spec, so the mock expires at once and rejects with the very reason such a
    // signal produces: a `TimeoutError` carrying a message, not a hand-built
    // Error and not an empty one that would fall back to `transcriptionFailed`.
    let handed: AbortSignal | undefined;
    let reason: unknown;
    safeFetchMock.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          handed = init?.signal ?? undefined;
          if (!handed) return reject(new Error('safeFetch was handed no abort signal'));
          const expired = AbortSignal.timeout(0);
          expired.addEventListener(
            'abort',
            () => {
              reason = expired.reason;
              reject(expired.reason);
            },
            { once: true },
          );
        }) as never,
    );
    const { processor, prisma, speech, usage } = withLink();

    await processor.process(JOB as never);

    expect(handed).toBeInstanceOf(AbortSignal);
    expect((reason as DOMException).name).toBe('TimeoutError');
    expect(speech.probeSeconds).not.toHaveBeenCalled();
    expect(speech.transcribe).not.toHaveBeenCalled();
    expect(usage.recordTranscription).not.toHaveBeenCalled();
    // Nothing was queued by the failure: `fetching` is terminal, and the retry
    // route refuses it (that 409 is the e2e's).
    expect(prisma.noteJob.create).not.toHaveBeenCalled();

    const failed = writes(prisma).filter((args) => args.data.status === 'failed');
    expect(failed).toHaveLength(1);
    // The guard `retry` reads, and the timeout's own words rather than the
    // generic fallback: the detail shows what happened.
    expect(failed[0]!.where).toEqual({ id: 'n1', status: { in: ['draft', 'transcribing'] } });
    expect(failed[0]!.data).toEqual({ status: 'failed', stage: 'fetching', error: (reason as Error).message });
    expect((reason as Error).message).not.toBe('');
    expect(failed[0]!.data.error).not.toBe('error.note.transcriptionFailed');

    // One job update, the same message, no link left for a second attempt.
    const jobFailed = prisma.noteJob.update.mock.calls.map(([args]) => args).filter((args) => args.data.status === 'failed');
    expect(jobFailed).toHaveLength(1);
    expect(jobFailed[0]!.data).toEqual({
      status: 'failed',
      error: { message: (reason as Error).message },
      completedAt: expect.any(Date),
      payload: Prisma.DbNull,
    });
  });

  it('a non-2xx answer is audioUrlFailed', async () => {
    safeFetchMock.mockResolvedValueOnce(new Response('nope', { status: 404 }) as never);
    const { processor, prisma, speech } = withLink();
    await processor.process(JOB as never);

    expect(speech.transcribe).not.toHaveBeenCalled();
    const failed = writes(prisma).filter((args) => args.data.status === 'failed');
    expect(failed[0]!.data).toMatchObject({ status: 'failed', stage: 'fetching', error: 'error.note.audioUrlFailed' });
  });

  it('a body over MEMO_MAX_BYTES is refused with the measured size, before any claim or upload', async () => {
    safeFetchMock.mockResolvedValueOnce(fetched('x'.repeat(1_200)) as never);
    const { processor, prisma, storage, speech } = withLink();
    await processor.process(JOB as never);

    expect(speech.probeSeconds).not.toHaveBeenCalled();
    expect(storage.putObjectFile).not.toHaveBeenCalled();
    expect(writes(prisma).filter((args) => args.data.status === 'transcribing')).toHaveLength(0);
    const failed = writes(prisma).filter((args) => args.data.status === 'failed');
    expect(failed[0]!.data).toMatchObject({ status: 'failed', stage: 'fetching', error: 'error.note.tooLarge' });
  });

  it('a link whose name and type say nothing notes take is unsupportedFormat', async () => {
    safeFetchMock.mockResolvedValueOnce(fetched('BM', 'image/png') as never);
    const { processor, prisma, storage } = build({ note: linkNote(), payload: { audioUrl: 'https://cdn.test/scan.png' } });
    await processor.process(JOB as never);

    expect(storage.putObjectFile).not.toHaveBeenCalled();
    const failed = writes(prisma).filter((args) => args.data.status === 'failed');
    expect(failed[0]!.data).toMatchObject({ status: 'failed', stage: 'fetching', error: 'error.note.unsupportedFormat' });
  });

  it('a reservation that won the note while the fetch ran gets the job closed done, no object and no link', async () => {
    const { processor, prisma, storage, speech } = withLink({ noteClaim: 0 });
    await processor.process(JOB as never);

    expect(storage.putObjectFile).not.toHaveBeenCalled();
    expect(speech.transcribe).not.toHaveBeenCalled();
    const done = prisma.noteJob.update.mock.calls.map(([args]) => args).filter((args) => args.data.status === 'done');
    expect(done).toHaveLength(1);
    // The link dies with the attempt even when the attempt writes nothing.
    expect(done[0]!.data.payload).toBe(Prisma.DbNull);
    // Nothing is failed: the note is the person's reservation, not our failure.
    expect(writes(prisma).filter((args) => args.data.status === 'failed')).toHaveLength(0);
  });

  it('stops a streamed body at the byte cap while it streams, instead of draining it first', async () => {
    let served = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        served += 1;
        controller.enqueue(new Uint8Array(800).fill(120));
        if (served >= 100) controller.close();
      },
    });
    safeFetchMock.mockResolvedValueOnce(
      new Response(body, { status: 200, headers: { 'content-type': 'audio/mpeg' } }) as never,
    );
    const { processor, prisma } = withLink();

    await processor.process(JOB as never);

    // 800-byte chunks under a 1000-byte cap: the refusal lands on the second
    // chunk, so an implementation that buffered the whole body first (100
    // pulls) is distinguishable from one that caps the stream.
    expect(served).toBeGreaterThanOrEqual(2);
    expect(served).toBeLessThan(100);
    const failed = writes(prisma).filter((args) => args.data.status === 'failed');
    expect(failed[0]!.data).toMatchObject({ status: 'failed', stage: 'fetching', error: 'error.note.tooLarge' });
  });

  it('an upload that fails stays at fetching: the object never landed, and a retry could not read it', async () => {
    const { processor, prisma, storage, speech } = withLink();
    storage.putObjectFile.mockRejectedValueOnce(new Error('bucket down'));

    await processor.process(JOB as never);

    expect(speech.probeSeconds).not.toHaveBeenCalled();
    const failed = writes(prisma).filter((args) => args.data.status === 'failed');
    expect(failed[0]!.data).toMatchObject({ status: 'failed', stage: 'fetching', error: 'bucket down' });
  });

  it('a draft whose job carries no link takes the ordinary path', async () => {
    const { processor, storage, speech } = build({
      note: linkNote({ audioKey: 'users/u1/notes/n1/source.mp3' }),
    });
    await processor.process(JOB as never);

    expect(storage.downloadToFile).toHaveBeenCalledTimes(1);
    expect(safeFetchMock).not.toHaveBeenCalled();
    expect(speech.transcribe).toHaveBeenCalledTimes(1);
  });
});

describe('a failed transcript (#1426)', () => {
  it('leaves the note failed at transcribing with no transcript, and bills the attempt', async () => {
    const { processor, prisma, usage } = build({
      transcribe: async () => {
        throw new Error('speech server refused');
      },
    });
    await processor.process(JOB as never);

    const failed = writes(prisma).filter((args) => args.data.status === 'failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]!.data).toEqual({ status: 'failed', stage: 'transcribing', error: 'speech server refused' });
    // No transcript on any note write — not even an empty one.
    for (const args of writes(prisma)) expect(args.data).not.toHaveProperty('transcript');

    const jobFailed = prisma.noteJob.update.mock.calls.map(([args]) => args).filter((args) => args.data.status === 'failed');
    expect(jobFailed[0]!.data).toMatchObject({ error: { message: 'speech server refused' }, completedAt: expect.any(Date) });

    expect(usage.recordTranscription).toHaveBeenCalledTimes(1);
    expect(usage.recordTranscription).toHaveBeenCalledWith(
      expect.objectContaining({ ok: false, error: 'speech server refused', audioSeconds: 2 }),
    );
  });

  it('refuses a recording over the memo ceiling before the speech call, and bills the probe', async () => {
    const { processor, prisma, speech, usage } = build({ probe: 7_201 });
    await processor.process(JOB as never);

    expect(speech.transcribe).not.toHaveBeenCalled();
    const failed = writes(prisma).filter((args) => args.data.status === 'failed');
    expect(failed[0]!.data.error).toBe('error.note.tooLong');
    expect(usage.recordTranscription).toHaveBeenCalledWith(expect.objectContaining({ ok: false, audioSeconds: 7_201 }));
  });

  it('a budget refusal fails the note before the download and writes no usage row', async () => {
    const { processor, prisma, storage, usage } = build();
    usage.assertWithinBudget.mockRejectedValueOnce(new Error('monthly budget is spent'));
    await processor.process(JOB as never);

    expect(storage.downloadToFile).not.toHaveBeenCalled();
    expect(usage.recordTranscription).not.toHaveBeenCalled();
    const failed = writes(prisma).filter((args) => args.data.status === 'failed');
    expect(failed[0]!.data).toMatchObject({ status: 'failed', stage: 'transcribing', error: 'monthly budget is spent' });
  });

  it('a note with no recording key fails without a download', async () => {
    const { processor, prisma, storage } = build({ note: { ...NOTE, audioKey: null } });
    await processor.process(JOB as never);

    expect(storage.downloadToFile).not.toHaveBeenCalled();
    const failed = writes(prisma).filter((args) => args.data.status === 'failed');
    expect(failed[0]!.data.error).toBe('error.note.audioMissing');
  });
});

describe('a settle writes its transcript’s mentions (#1446)', () => {
  const NAMED = [
    { i: 0, start: 0, end: 2, text: 'see https://example.test/runbook and docs/features/88-notes.md' },
  ];
  const transcribe = async () => ({ segments: NAMED, language: 'en', costMicros: 1 });
  const PAGE = { id: 'd1', workspaceId: 'ws1', projectId: 'p1', path: 'docs/features/88-notes.md', restrictedBy: [] };

  it('replaces them inside the settle transaction, resolving the one page the owner can open', async () => {
    const { processor: run, prisma, txWrites } = build({
      transcribe,
      members: [{ workspaceId: 'ws1', userId: 'u1', role: 'viewer' }],
      pages: [PAGE],
    });

    await run.process(JOB as never);

    // The transcript's write (`indexing`), then the delete, then the insert — all
    // on the client the transaction handed the processor.
    expect(txWrites.slice(0, 3)).toEqual(['note.updateMany:indexing', 'noteReference.deleteMany', 'noteReference.createMany']);
    expect(prisma.noteReference.deleteMany).toHaveBeenCalledWith({ where: { noteId: 'n1', origin: 'mentioned' } });
    expect(prisma.noteReference.createMany).toHaveBeenCalledWith({
      data: [
        {
          noteId: 'n1',
          origin: 'mentioned',
          kind: 'url',
          label: 'https://example.test/runbook',
          segmentIndex: 0,
          documentId: null,
          revisionId: null,
          url: 'https://example.test/runbook',
        },
        {
          noteId: 'n1',
          origin: 'mentioned',
          kind: 'page',
          label: 'docs/features/88-notes.md',
          segmentIndex: 0,
          documentId: 'd1',
          revisionId: null,
          url: null,
        },
      ],
    });
    // The note became what the person recorded: one write set, settled
    // `indexing`, and the flip to `ready` after its chunks (#1395).
    expect(txWrites[0]).toBe('note.updateMany:indexing');
    expect(writes(prisma).some((args) => args.data.status === 'ready')).toBe(true);
  });

  it('a disabled owner writes them unresolved and does not fail the transcription', async () => {
    const { processor: run, prisma, access } = build({ transcribe });
    access.principalFor.mockRejectedValueOnce(new ForbiddenException('run owner unavailable'));

    await run.process(JOB as never);

    expect(prisma.noteReference.createMany).toHaveBeenCalledWith({
      data: [
        {
          noteId: 'n1',
          origin: 'mentioned',
          kind: 'url',
          label: 'https://example.test/runbook',
          segmentIndex: 0,
          documentId: null,
          revisionId: null,
          url: 'https://example.test/runbook',
        },
        {
          noteId: 'n1',
          origin: 'mentioned',
          kind: 'file',
          label: 'docs/features/88-notes.md',
          segmentIndex: 0,
          documentId: null,
          revisionId: null,
          url: null,
        },
      ],
    });
    // Resolution is a convenience, not a right: the note still settles, and no
    // page was read for an owner nobody can resolve.
    expect(writes(prisma).some((args) => args.data.status === 'ready')).toBe(true);
    expect(writes(prisma).some((args) => args.data.status === 'failed')).toBe(false);
    expect(prisma.document.findMany).not.toHaveBeenCalled();
  });

  it('a resolution failure that is not a refusal fails the settle', async () => {
    const { processor: run, prisma, access } = build({ transcribe });
    // Only `ForbiddenException` is the disabled-owner case; anything else is an
    // outage, and a half-read workspace must not pass for “no pages”.
    access.principalFor.mockRejectedValueOnce(new Error('pg down'));

    await run.process(JOB as never);

    expect(prisma.noteReference.deleteMany).not.toHaveBeenCalled();
    expect(writes(prisma).some((args) => args.data.status === 'failed')).toBe(true);
  });

  it('a settle that lost the note writes no reference at all: the replace rolls back with it', async () => {
    const { processor: run, prisma, txWrites } = build({ transcribe, indexClaim: 0 });

    await run.process(JOB as never);

    // The guarded update matched nothing, so the transaction threw before the
    // replace — the delete never ran either. (The failure path then opens its
    // own transaction to mark the note failed; that is the only later write.)
    expect(txWrites[0]).toBe('note.updateMany:indexing');
    expect(txWrites).not.toContain('noteReference.deleteMany');
    expect(txWrites).not.toContain('noteReference.createMany');
    expect(prisma.noteReference.deleteMany).not.toHaveBeenCalled();
    expect(prisma.noteReference.createMany).not.toHaveBeenCalled();
    expect(writes(prisma).some((args) => args.data.status === 'failed')).toBe(true);
  });
});

describe('the settle’s own index (#1395)', () => {
  it('writes the note’s chunks and flips it to ready, after the commit', async () => {
    const { processor: run, prisma, indexer } = build();

    await run.process(JOB as never);

    expect(indexer.indexNote).toHaveBeenCalledWith('n1');
    const ready = writes(prisma).filter((args) => args.data.status === 'ready');
    expect(ready).toHaveLength(1);
    expect(ready[0]!.where).toEqual({ id: 'n1', status: 'indexing' });
    // The flip won, so the chunks are the note's and stay: only a lost flip
    // removes them.
    expect(indexer.deleteNote).not.toHaveBeenCalled();
  });

  it('a failed embed still flips to ready: the lexical leg needs the transcript alone', async () => {
    const { processor: run, prisma, indexer } = build();
    indexer.indexNote.mockRejectedValueOnce(new Error('embeddings down'));

    await run.process(JOB as never);

    expect(writes(prisma).some((args) => args.data.status === 'ready')).toBe(true);
    expect(writes(prisma).some((args) => args.data.status === 'failed')).toBe(false);
  });

  it('a flip that lost the note removes the chunks it just wrote', async () => {
    const { processor: run, indexer } = build({ flipClaim: 0 });

    await run.process(JOB as never);

    // The guarded flip matched nothing: the note was deleted between the commit
    // and the flip, so the chunks describe a note nobody can read.
    expect(indexer.indexNote).toHaveBeenCalledWith('n1');
    expect(indexer.deleteNote).toHaveBeenCalledWith('n1');
  });
});

describe('the note outbox relay (#1426)', () => {
  it('re-enqueues stale queued rows by their own id and type, and changes no status', async () => {
    const rows = [
      { id: 'j1', noteId: 'n1', type: 'transcribe' },
      { id: 'j2', noteId: 'n2', type: 'audit' },
    ];
    const prisma = {
      noteJob: {
        findMany: vi.fn(async (_args: { where: Record<string, unknown>; take: number; orderBy: Record<string, string> }) => rows),
      },
    };
    const producer = { enqueue: vi.fn(async (_jobId: string, _noteId: string, _type?: string) => undefined) };
    const sweeper = new NotesOutboxSweeper(prisma as never, producer as never);
    await sweeper.sweep();

    const query = prisma.noteJob.findMany.mock.calls[0]![0] as {
      where: { status: string; createdAt: { lt: Date } };
      take: number;
      orderBy: Record<string, string>;
    };
    expect(query.where.status).toBe('queued');
    expect(Date.now() - query.where.createdAt.lt.getTime()).toBeGreaterThanOrEqual(59_000);
    expect(query).toMatchObject({ take: 20, orderBy: { createdAt: 'asc' } });
    // The job's name is its type: a relayed audit keeps meaning what it was created for.
    expect(producer.enqueue.mock.calls).toEqual([
      ['j1', 'n1', 'transcribe'],
      ['j2', 'n2', 'audit'],
    ]);
  });

  it('leaves a row of an unknown type queued rather than enqueuing a name no processor runs', async () => {
    const prisma = { noteJob: { findMany: vi.fn(async () => [{ id: 'j1', noteId: 'n1', type: 'summarise' }]) } };
    const producer = { enqueue: vi.fn(async () => undefined) };
    const sweeper = new NotesOutboxSweeper(prisma as never, producer as never);
    await sweeper.sweep();

    expect(producer.enqueue).not.toHaveBeenCalled();
  });
});

describe('the note transcription copy (#1426)', () => {
  const catalogue = (lang: string): Record<string, string> =>
    JSON.parse(readFileSync(join(import.meta.dirname, `../src/i18n/${lang}/error.json`), 'utf8')).note;

  const placeholders = (message: string): string[] =>
    [...message.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!).sort();

  it.each(['transcriptionFailed', 'audioMissing', 'speaker'])('%s exists in both languages', (key) => {
    for (const lang of ['en', 'ru']) expect(catalogue(lang)[key], `${lang}.${key}`).toBeTypeOf('string');
    expect(placeholders(catalogue('ru')[key]!)).toEqual(placeholders(catalogue('en')[key]!));
  });

  it('the speaker labels read `{n}`', () => {
    expect(placeholders(catalogue('en').speaker!)).toEqual(['n']);
    expect(placeholders(catalogue('ru').speaker!)).toEqual(['n']);
  });
});
