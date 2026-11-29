import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma } from '@prisma/client';
import { NotesOutboxSweeper } from '../src/notes/notes-outbox.sweeper.js';
import { NotesProcessor } from '../src/notes/notes.processor.js';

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
    jobClaim?: number;
    noteClaim?: number;
    probe?: number;
    transcribe?: (request: { bill?: { costMicros: number | null } }) => Promise<unknown>;
  } = {},
) {
  const note = options.note === undefined ? { ...NOTE } : options.note;
  const prisma = {
    note: {
      findUnique: vi.fn(async (_args: { where: { id: string } }) => note),
      updateMany: vi.fn(async (_args: Call) => ({ count: options.noteClaim ?? 1 })),
      update: vi.fn(async (_args: Call) => ({})),
    },
    noteJob: {
      updateMany: vi.fn(async (_args: Call) => ({ count: options.jobClaim ?? 1 })),
      update: vi.fn(async (_args: Call) => ({})),
    },
    $transaction: vi.fn(),
  };
  prisma.$transaction.mockImplementation(async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma));
  const storage = { downloadToFile: vi.fn(async () => undefined) };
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
  const processor = new NotesProcessor(
    prisma as never,
    storage as never,
    speech as never,
    usage as never,
    { get: () => 120 } as never,
  );
  return { processor, prisma, storage, speech, usage };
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
    expect(speech.transcribe).toHaveBeenCalledTimes(1);

    // One guarded write: the masked segments, the language, the rounded length, `ready`.
    const ready = writes(prisma).filter((args) => args.data.status === 'ready');
    expect(ready).toHaveLength(1);
    expect(ready[0]!.where).toEqual({ id: 'n1', status: 'transcribing' });
    expect(ready[0]!.data).toMatchObject({
      transcript: SEGMENTS,
      language: 'ru',
      durationSeconds: 2,
      stage: null,
      error: null,
    });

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

describe('the note outbox relay (#1426)', () => {
  it('re-enqueues stale queued rows by their own id, and changes no status', async () => {
    const rows = [
      { id: 'j1', noteId: 'n1' },
      { id: 'j2', noteId: 'n2' },
    ];
    const prisma = {
      noteJob: {
        findMany: vi.fn(async (_args: { where: Record<string, unknown>; take: number; orderBy: Record<string, string> }) => rows),
      },
    };
    const producer = { enqueue: vi.fn(async (_jobId: string, _noteId: string) => undefined) };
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
    expect(producer.enqueue.mock.calls).toEqual([
      ['j1', 'n1'],
      ['j2', 'n2'],
    ]);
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
