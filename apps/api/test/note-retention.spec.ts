import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NoteRetentionSweeper } from '../src/notes/note-retention.sweeper.js';

// A spy installed by one test must not outlive it, even when an assertion throws.
afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Note retention (#1427, docs/features/88 § Deletion 5): a settled note's audio
 * ages out while its transcript stays, and a reservation nobody finalized is
 * dropped with its jobs. Built by hand, the memo retention shape — no Nest, no
 * bucket, a fake `findMany` that honours the predicates the sweeper uses.
 */

const NOW = new Date('2026-11-29T12:00:00.000Z');
const DAY = 86_400_000;

interface Row {
  id: string;
  status: string;
  audioKey: string | null;
  audioPurgedAt: Date | null;
  createdAt: Date;
}

/** One note as the sweeper reads it: `ageMs` before the sweep's clock. */
function note(
  id: string,
  status: string,
  ageMs: number,
  overrides: Partial<Pick<Row, 'audioKey' | 'audioPurgedAt'>> = {},
): Row {
  return {
    id,
    status,
    audioKey: overrides.audioKey === undefined ? `users/u1/notes/${id}/source.mp3` : overrides.audioKey,
    audioPurgedAt: overrides.audioPurgedAt ?? null,
    createdAt: new Date(NOW.getTime() - ageMs),
  };
}

/** The rows a real `where` would keep — only the predicates this sweeper uses. */
function matches(row: Row, where: Record<string, unknown>): boolean {
  const status = where.status as { in?: string[] } | string | undefined;
  if (typeof status === 'string' && row.status !== status) return false;
  if (status && typeof status === 'object' && status.in && !status.in.includes(row.status)) return false;
  if ('audioPurgedAt' in where && where.audioPurgedAt === null && row.audioPurgedAt !== null) return false;
  const audioKey = where.audioKey as { not?: string | null } | undefined;
  if (audioKey?.not === null && row.audioKey === null) return false;
  const createdAt = where.createdAt as { lt?: Date } | undefined;
  if (createdAt?.lt && !(row.createdAt < createdAt.lt)) return false;
  return true;
}

function build(rows: Row[], retentionDays = 90, options: { deleted?: number } = {}) {
  const prisma = {
    note: {
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        rows.filter((row) => matches(row, where)).slice(0, 50),
      ),
      update: vi.fn(async (_args: { where: { id: string }; data: Record<string, unknown> }) => ({})),
      deleteMany: vi.fn(async (_args: { where: Record<string, unknown> }) => ({ count: options.deleted ?? 1 })),
    },
    noteJob: { deleteMany: vi.fn(async (_args: { where: Record<string, unknown> }) => ({ count: 1 })) },
    // One transaction boundary: the callback gets the same fakes, so a spec can
    // assert the row and its jobs went through it together.
    $transaction: vi.fn(),
  };
  prisma.$transaction.mockImplementation(async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma));
  const storage = { purgeObjectVersions: vi.fn(async (_objectKey: string) => undefined) };
  const config = {
    get: (key: string) => (key === 'NOTE_AUDIO_RETENTION_DAYS' ? retentionDays : undefined),
  };
  const sweeper = new NoteRetentionSweeper(prisma as never, storage as never, config as never);
  return { sweeper, prisma, storage };
}

describe('NoteRetentionSweeper.sweep', () => {
  it('purges and stamps a settled note older than the window, and deletes nothing', async () => {
    const { sweeper, prisma, storage } = build([note('a', 'ready', 91 * DAY)]);

    await sweeper.sweep(NOW);

    expect(storage.purgeObjectVersions).toHaveBeenCalledWith('users/u1/notes/a/source.mp3');
    expect(prisma.note.update).toHaveBeenCalledWith({ where: { id: 'a' }, data: { audioPurgedAt: NOW } });
    // The transcript, language and length survive: a note without audio is a note.
    expect(prisma.note.deleteMany).not.toHaveBeenCalled();
  });

  it('asks for the settled set only: the window, the unpurged and a key', async () => {
    const { sweeper, prisma } = build([]);

    await sweeper.sweep(NOW);

    const where = prisma.note.findMany.mock.calls[0]![0].where;
    expect(where).toMatchObject({ status: { in: ['ready', 'failed'] }, audioPurgedAt: null, audioKey: { not: null } });
    expect(NOW.getTime() - (where.createdAt as { lt: Date }).lt.getTime()).toBe(90 * DAY);
  });

  it('leaves a note still transcribing, one inside the window, one already purged and one with no key', async () => {
    const { sweeper, prisma, storage } = build([
      note('a', 'transcribing', 400 * DAY),
      note('b', 'ready', 89 * DAY),
      note('c', 'failed', 91 * DAY, { audioPurgedAt: new Date(NOW.getTime() - DAY) }),
      note('d', 'failed', 91 * DAY, { audioKey: null }),
    ]);

    await sweeper.sweep(NOW);

    expect(storage.purgeObjectVersions).not.toHaveBeenCalled();
    expect(prisma.note.update).not.toHaveBeenCalled();
    expect(prisma.note.deleteMany).not.toHaveBeenCalled();
  });

  it('0 keeps audio: no retention query at all', async () => {
    const { sweeper, prisma, storage } = build([note('a', 'ready', 400 * DAY)], 0);

    await sweeper.sweep(NOW);

    // The only query is the abandoned-draft pass.
    const queries = prisma.note.findMany.mock.calls.map(([args]) => args.where);
    expect(queries).toHaveLength(1);
    expect(queries[0]!.status).toBe('draft');
    expect(storage.purgeObjectVersions).not.toHaveBeenCalledWith('users/u1/notes/a/source.mp3');
  });

  it('drops a day-old draft with its jobs, then its object, and leaves a fresh one', async () => {
    const { sweeper, prisma, storage } = build([
      note('b', 'draft', 2 * DAY),
      note('c', 'draft', 60 * 60_000),
    ]);

    await sweeper.sweep(NOW);

    // The row goes first, in one transaction with its jobs, guarded on `draft`.
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.note.deleteMany).toHaveBeenCalledWith({ where: { id: 'b', status: 'draft' } });
    expect(prisma.noteJob.deleteMany).toHaveBeenCalledWith({ where: { noteId: 'b' } });
    expect(prisma.$transaction.mock.invocationCallOrder[0]).toBeLessThan(
      storage.purgeObjectVersions.mock.invocationCallOrder[0]!,
    );
    expect(storage.purgeObjectVersions).toHaveBeenCalledWith('users/u1/notes/b/source.mp3');
    expect(prisma.noteJob.deleteMany).not.toHaveBeenCalledWith({ where: { noteId: 'c' } });
    expect(prisma.note.deleteMany).not.toHaveBeenCalledWith({ where: { id: 'c', status: 'draft' } });
  });

  it('a finalize that commits after the read wins: the guarded delete removes nothing, so nothing is purged', async () => {
    const { sweeper, prisma, storage } = build([note('b', 'draft', 2 * DAY)], 90, { deleted: 0 });

    await sweeper.sweep(NOW);

    // The finalize moved the note to `transcribing`, so its fresh job and its
    // freshly uploaded bytes must be left alone — the recording would otherwise
    // be gone with the note still transcribing and no job to finish it.
    expect(prisma.noteJob.deleteMany).not.toHaveBeenCalled();
    expect(storage.purgeObjectVersions).not.toHaveBeenCalled();
  });

  it('a draft holding the 2.2 placeholder key is deleted without a purge', async () => {
    const { sweeper, prisma, storage } = build([note('b', 'draft', 2 * DAY, { audioKey: '' })]);

    await sweeper.sweep(NOW);

    expect(storage.purgeObjectVersions).not.toHaveBeenCalled();
    expect(prisma.noteJob.deleteMany).toHaveBeenCalledWith({ where: { noteId: 'b' } });
    expect(prisma.note.deleteMany).toHaveBeenCalledWith({ where: { id: 'b', status: 'draft' } });
  });

  it('a failed purge is logged with the key and does not abort the pass: the rest of the batch still goes', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { sweeper, prisma, storage } = build([note('b', 'draft', 2 * DAY), note('c', 'draft', 3 * DAY)]);
    storage.purgeObjectVersions.mockRejectedValueOnce(new Error('bucket down'));

    await expect(sweeper.sweep(NOW)).resolves.toBeUndefined();

    // The row is already gone, so this log is the only pointer to the versions
    // left behind; and the second draft must not be abandoned because the first
    // purge failed. One call must carry the note, the key and the cause.
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/^note b: audio purge failed for users\/u1\/notes\/b\/source\.mp3: bucket down$/),
    );
    expect(storage.purgeObjectVersions).toHaveBeenCalledTimes(2);
    expect(prisma.note.deleteMany).toHaveBeenCalledWith({ where: { id: 'c', status: 'draft' } });
  });

  it('a settled note holding the placeholder key is stamped without a purge', async () => {
    const { sweeper, prisma, storage } = build([note('b', 'ready', 91 * DAY, { audioKey: '' })]);

    await sweeper.sweep(NOW);

    expect(storage.purgeObjectVersions).not.toHaveBeenCalled();
    expect(prisma.note.update).toHaveBeenCalledWith({ where: { id: 'b' }, data: { audioPurgedAt: NOW } });
  });
});
