import { describe, expect, it, vi } from 'vitest';
import {
  BadRequestException,
  ConflictException,
  GoneException,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { memoExtensionFor, memoProgressFor } from '@knowledge/contracts';
import { MemosService, transcriptionState } from '../src/memos/memos.service.js';
import { CreateMemoDto, SaveMemoParticipantDto, SaveMemoParticipantsDto } from '../src/memos/dto/memos.dto.js';
import type { Principal } from '../src/auth/principal.js';
import { scribeSegments, stitchTranscript } from '../src/speech/transcript.js';
import { fixedCuts, parsePauses, pauseCuts } from '../src/speech/audio.js';
import { MemoRetentionSweeper } from '../src/memos/memo-retention.sweeper.js';
import { MemosProcessor } from '../src/memos/memos.processor.js';
import { mergeTrackTranscripts, readTracks, trackLabel } from '../src/memos/transcript.js';
import { readSpeakerMatches } from '../src/memos/speakers.js';
import { speakerMatches } from '../src/memos/participants.js';

/**
 * Memos (#551): what is pinned here is the door — which files are taken, that
 * a server with no speech endpoint refuses before handing out a URL, and that
 * a memo is read only by its uploader (a 404 for anyone else, admins aside).
 */
describe('memoExtensionFor', () => {
  it('takes the extension first, the content type as the fallback', () => {
    expect(memoExtensionFor('Daily 27.10.M4A', 'application/octet-stream')).toBe('.m4a');
    expect(memoExtensionFor('recording', 'audio/mpeg; charset=binary')).toBe('.mp3');
    expect(memoExtensionFor('call.wav', '')).toBe('.wav');
  });

  it('refuses what is not audio memos take', () => {
    expect(memoExtensionFor('talk.mp4', 'video/mp4')).toBeNull();
    expect(memoExtensionFor('notes.txt', 'text/plain')).toBeNull();
  });
});

describe('transcriptionState', () => {
  it('names the variable that is missing', () => {
    expect(transcriptionState('none', 'http://x', 'k')).toEqual({ enabled: false, missing: 'TRANSCRIPTION_PROVIDER' });
    expect(transcriptionState('openai-compatible', ' ', 'k')).toEqual({ enabled: false, missing: 'TRANSCRIPTION_BASE_URL' });
    expect(transcriptionState('openai-compatible', 'http://x', '')).toEqual({ enabled: true, missing: null });
  });

  it('asks gen-api for its key only (#584)', () => {
    expect(transcriptionState('gen-api', '', ' ')).toEqual({ enabled: false, missing: 'TRANSCRIPTION_API_KEY' });
    expect(transcriptionState('gen-api', '', 'k')).toEqual({ enabled: true, missing: null });
  });
});

describe('memo chunk cuts (#584)', () => {
  it('reads the middle of each pause from silencedetect', () => {
    const log = [
      '[silencedetect @ 0x1] silence_start: -0.01',
      '[silencedetect @ 0x1] silence_end: 0.5 | silence_duration: 0.51',
      '[silencedetect @ 0x1] silence_start: 41',
      '[silencedetect @ 0x1] silence_end: 42 | silence_duration: 1',
      '[silencedetect @ 0x1] silence_start: 99.5',
    ].join('\n');
    expect(parsePauses(log)).toEqual([0.25, 41.5]);
  });

  it('cuts at the latest pause in the second half of each minute, hard where there is none', () => {
    // 10 and 70 sit in a first half; 45 and 55 share a window (55 wins); 170–200 has no pause.
    expect(pauseCuts([10, 45, 55, 70, 100, 140], 250)).toEqual([55, 100, 140, 200]);
    expect(pauseCuts([30], 60)).toEqual([]);
  });

  it('keeps ten-minute pieces for a server that times its own segments', () => {
    expect(fixedCuts(599)).toEqual([]);
    expect(fixedCuts(1300)).toEqual([600, 1200]);
  });
});

describe('memoProgressFor (#876)', () => {
  const at = '2026-11-10T10:00:00.000Z';
  const run = (status: string) => ({ status, createdAt: '2026-11-10T10:01:00.000Z', startedAt: status === 'pending' ? null : '2026-11-10T10:02:00.000Z', finishedAt: status === 'succeeded' ? '2026-11-10T10:03:00.000Z' : null });
  const of = (status: string, r: ReturnType<typeof run> | null = null) => memoProgressFor({ status: status as never, updatedAt: at }, r);

  it('names the step and whether anything has picked it up', () => {
    expect(of('uploaded')).toEqual({ step: 'transcribe', state: 'waiting', since: at });
    expect(of('transcribing')?.state).toBe('running');
    // A Plaud memo arrives here: a transcript, and no run yet.
    expect(of('transcribed')).toEqual({ step: 'analyse', state: 'waiting', since: at });
    expect(of('analysing', run('pending'))).toEqual({ step: 'analyse', state: 'waiting', since: '2026-11-10T10:01:00.000Z' });
    expect(of('analysing', run('running'))).toEqual({ step: 'analyse', state: 'running', since: '2026-11-10T10:02:00.000Z' });
  });

  it('says a finished run is waiting for its merge requests, and nothing once the memo has settled', () => {
    expect(of('analysing', run('succeeded'))).toEqual({ step: 'publish', state: 'waiting', since: '2026-11-10T10:03:00.000Z' });
    expect(of('done', run('succeeded'))).toBeNull();
    expect(of('failed')).toBeNull();
  });
});

describe('MemosService', () => {
  const env: Record<string, unknown> = {
    MEMO_MAX_BYTES: 1000,
    MEMO_MAX_MINUTES: 1,
    TRANSCRIPTION_PROVIDER: 'openai-compatible',
    TRANSCRIPTION_BASE_URL: 'http://stt',
    SPEAKER_AUTO_THRESHOLD: 1,
    SPEAKER_AUTO_MARGIN: 1,
  };
  const member = { userId: 'u1', isAdmin: false } as Principal;

  function service(overrides: Record<string, unknown> = {}) {
    const prisma = { memo: { findFirst: vi.fn().mockResolvedValue(null) } };
    const config = { get: (key: string) => ({ ...env, ...overrides })[key] };
    return {
      prisma,
      memos: new MemosService(prisma as never, {} as never, {} as never, {} as never, {} as never, config as never),
    };
  }

  /**
   * The roster read (#1413) needs a row and a membership table. The fake applies
   * the `where` the production line asks for — this workspace, and `userId in` —
   * so a read that named the wrong workspace, or none, fails instead of passing
   * on a fixture list returned regardless.
   */
  const memberRows = [
    { workspaceId: 'w1', userId: 'u1' },
    { workspaceId: 'w1', userId: 'u2' },
    { workspaceId: 'w2', userId: 'u9' },
  ];

  /**
   * The write's mapping (#1414) reads `users`. One row passes every predicate
   * and two each fail one — u2 is unverified, u9 is verified but a member of
   * another workspace — so a `findMany` that dropped a predicate would hand the
   * mapping a link the rule forbids.
   */
  const userRows = [
    { id: 'u1', email: 'ada@example.com', displayName: 'Ada Lovelace', emailVerifiedAt: new Date('2026-01-01T00:00:00.000Z'), memberships: ['w1'] },
    { id: 'u2', email: 'bob@example.com', displayName: 'Bob Stone', emailVerifiedAt: null, memberships: ['w1'] },
    { id: 'u9', email: 'gone@example.com', displayName: 'Gone Away', emailVerifiedAt: new Date('2026-01-01T00:00:00.000Z'), memberships: ['w2'] },
  ];

  const storedMemo = (over: Record<string, unknown> = {}) => ({
    id: 'm1',
    workspaceId: 'w1',
    projectId: 'p1',
    createdBy: 'u1',
    title: 'Retro',
    filename: 'retro.mp3',
    contentType: 'audio/mpeg',
    sizeBytes: 10,
    audioKey: 'workspaces/w1/memos/m1/source.mp3',
    audioPurgedAt: null,
    durationSeconds: 60,
    language: null,
    status: 'transcribed',
    stage: null,
    error: null,
    transcript: null,
    type: null,
    tags: [],
    triage: null,
    triagedAt: null,
    speakers: null,
    participants: [],
    tracks: null,
    speakerMatches: [],
    summary: null,
    dropped: null,
    agentRunId: null,
    publishedAt: null,
    locale: 'en',
    source: 'upload',
    externalId: null,
    createdAt: new Date('2026-12-03T10:00:00.000Z'),
    updatedAt: new Date('2026-12-03T10:00:00.000Z'),
    ...over,
  });

  function reader(over: Record<string, unknown> = {}, memberships = memberRows) {
    const row = storedMemo(over);
    const prisma = {
      memo: {
        // Both predicates `require` asks for: the id, and the uploader unless
        // the caller is a platform admin. A fake that returned the row for any
        // caller would make "another user is refused" unfalsifiable.
        findFirst: vi.fn(async ({ where }: { where: { id: string; createdBy?: string } }) =>
          where.id === row.id && (!where.createdBy || where.createdBy === row.createdBy) ? row : null,
        ),
        update: vi.fn(async ({ data }: { where: { id: string }; data: { participants?: unknown; speakerMatches?: unknown } }) => {
          (row as Record<string, unknown>).participants = data.participants;
          (row as Record<string, unknown>).speakerMatches = data.speakerMatches;
          return row;
        }),
        // `loadSpeakers` asks for the uploader's earlier memos; this fixture
        // has none, which is the empty "remembered" table.
        findMany: vi.fn(async () => []),
      },
      user: {
        // Both shapes the production lines send: the roster write's verified
        // addresses, and `memberNames`' ids for the display names (#1569).
        findMany: vi.fn(
          async ({
            where,
          }: {
            where: {
              email?: { in: string[] };
              id?: { in: string[] };
              emailVerifiedAt?: { not: null };
              memberships?: { some: { workspaceId: string } };
            };
          }) => {
            if (where.id?.in) return userRows.filter((user) => where.id!.in.includes(user.id)).map(({ id, displayName }) => ({ id, displayName }));
            return userRows
              .filter((user) => where.email?.in.includes(user.email) ?? true)
              .filter((user) => (where.emailVerifiedAt?.not === null ? user.emailVerifiedAt !== null : true))
              .filter((user) => (where.memberships ? user.memberships.includes(where.memberships.some.workspaceId) : true))
              .map(({ id, email }) => ({ id, email }));
          },
        ),
      },
      workspaceMember: {
        // Two shapes: the participants read asks about the ids it named, and
        // `loadSpeakers` asks for the whole workspace. Both predicates apply,
        // so a read naming the wrong workspace keeps a non-member.
        findMany: vi.fn(async ({ where }: { where: { workspaceId: string; userId?: { in: string[] } } }) =>
          memberships
            .filter((m) => m.workspaceId === where.workspaceId && (!where.userId || where.userId.in.includes(m.userId)))
            .map(({ userId }) => ({ userId })),
        ),
      },
    };
    const config = { get: (key: string) => env[key] };
    return {
      row,
      prisma,
      memos: new MemosService(prisma as never, {} as never, {} as never, {} as never, {} as never, config as never, {} as never),
    };
  }

  it('reads a memo only through its uploader, and answers anyone else with a bare 404', async () => {
    const { prisma, memos } = service();
    await expect(memos.get(member, 'm1')).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.memo.findFirst).toHaveBeenCalledWith({ where: { id: 'm1', createdBy: 'u1' } });

    await memos.get({ userId: 'admin', isAdmin: true } as Principal, 'm1').catch(() => undefined);
    expect(prisma.memo.findFirst).toHaveBeenLastCalledWith({ where: { id: 'm1' } });
  });

  it('renames a memo for its uploader only (#875)', async () => {
    const { prisma, memos } = service();
    const update = vi.fn();
    Object.assign(prisma.memo, { update });
    await expect(memos.update(member, 'm1', { title: 'Retro' })).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.memo.findFirst).toHaveBeenCalledWith({ where: { id: 'm1', createdBy: 'u1' } });
    expect(update).not.toHaveBeenCalled();
  });

  it('keeps a built-in type’s row sparse: text sent back as shipped is stored as inherit (#879)', async () => {
    const { prisma, memos } = service();
    const upsert = vi.fn();
    Object.assign(prisma, { memoType: { findUnique: vi.fn().mockResolvedValue(null), upsert, findMany: vi.fn().mockResolvedValue([]) } });
    const shipped = (await memos.types('ws')).find((x) => x.key === 'daily')!;
    await memos.saveType(member, 'ws', 'daily', { name: shipped.name, guidance: shipped.guidance, hidden: true });
    expect(upsert.mock.calls[0]![0].update).toEqual({ name: null, guidance: null, hidden: true });
    await expect(memos.saveType(member, 'ws', 'customer-call', { guidance: 'x' })).rejects.toThrow();
  });

  it('refuses to reserve when this server cannot transcribe, naming what to set', async () => {
    const { memos } = service({ TRANSCRIPTION_PROVIDER: 'none' });
    const refused = await memos
      .create(member, { workspaceId: 'w', projectId: 'p', filename: 'a.mp3', contentType: 'audio/mpeg', sizeBytes: 10 })
      .catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ServiceUnavailableException);
    expect((refused as ServiceUnavailableException).getResponse()).toMatchObject({ missing: 'TRANSCRIPTION_PROVIDER' });
  });

  it('refuses a recording the browser says is longer than the ceiling, before any upload', async () => {
    const { memos } = service();
    await expect(
      memos.create(member, {
        workspaceId: 'w',
        projectId: 'p',
        filename: 'a.mp3',
        contentType: 'audio/mpeg',
        sizeBytes: 10,
        durationSeconds: 61,
      }),
    ).rejects.toBeInstanceOf(PayloadTooLargeException);
  });

  it('reads a memo that named nobody as an empty roster, and asks no membership question (#1413)', async () => {
    // `undefined` is the row a fake built before the column has no key at all.
    for (const participants of [undefined, null, []]) {
      const { prisma, memos } = reader(participants === undefined ? {} : { participants });
      expect((await memos.get(member, 'm1')).participants).toEqual([]);
      expect(prisma.workspaceMember.findMany).not.toHaveBeenCalled();
    }
  });

  it('round-trips a stored roster, keeping a member’s link and emitting every field (#1413)', async () => {
    const { prisma, memos } = reader({
      participants: [
        { name: 'Anna Petrova', email: 'anna@example.com', userId: 'u1', source: 'manual' },
        // `external` is never stored: a stale one is ignored, and so is any unknown key.
        { name: 'Bob Guest', source: 'metadata', external: true, mystery: 1 },
        { name: 'Cleo', userId: 'u2', source: 'manual', trackKey: 'track-2', external: true },
      ],
    });
    expect((await memos.get(member, 'm1')).participants).toEqual([
      { name: 'Anna Petrova', email: 'anna@example.com', userId: 'u1', external: false, source: 'manual', trackKey: null },
      { name: 'Bob Guest', email: null, userId: null, external: true, source: 'metadata', trackKey: null },
      { name: 'Cleo', email: null, userId: 'u2', external: false, source: 'manual', trackKey: 'track-2' },
    ]);
    // Only the ids a participant named are asked about, in one read.
    expect(prisma.workspaceMember.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.workspaceMember.findMany).toHaveBeenCalledWith({
      where: { workspaceId: 'w1', userId: { in: ['u1', 'u2'] } },
      select: { userId: true },
    });
  });

  it('drops the link of someone who is not a member of this workspace, leaving the row as stored (#1413)', async () => {
    // u9 is a member of w2: a real row, the wrong workspace.
    const stored = [{ name: 'Gone', userId: 'u9', source: 'manual' }];
    const { row, memos } = reader({ participants: stored });
    expect((await memos.get(member, 'm1')).participants).toEqual([
      { name: 'Gone', email: null, userId: null, external: true, source: 'manual', trackKey: null },
    ]);
    // The read dropped the link; the row it read is untouched. The expected
    // value is written out rather than reusing the fixture array, so an
    // in-place mutation of the stored entry fails here instead of matching
    // through a shared reference.
    expect(row.participants).toEqual([{ name: 'Gone', userId: 'u9', source: 'manual' }]);
  });

  it('keeps a member’s link on a memo that has no transcript yet (#1413)', async () => {
    // The trap: `loadSpeakers` answers an empty `members` map whenever the
    // transcript has no labels (`speakers.ts:96`), so a roster listed before
    // transcription loses every link if this read is wired to that map. This
    // memo has no transcript, and its member must survive.
    const { prisma, memos } = reader({
      transcript: null,
      participants: [{ name: 'Anna Petrova', email: 'anna@example.com', userId: 'u1', source: 'manual' }],
    });
    expect((await memos.get(member, 'm1')).participants).toEqual([
      { name: 'Anna Petrova', email: 'anna@example.com', userId: 'u1', external: false, source: 'manual', trackKey: null },
    ]);
    expect(prisma.workspaceMember.findMany).toHaveBeenCalledTimes(1);
  });

  it('reads a stored value nobody can parse as no roster, never a partial list (#1413)', async () => {
    const malformed: unknown[] = [
      'not a list',
      { name: 'Anna' },
      [null],
      [{ name: 1 }],
      [{ name: '   ' }],
      [{ name: 'Anna', source: 'zoom' }],
      [{ name: 'Anna' }, { name: '' }],
    ];
    for (const participants of malformed) {
      const { prisma, memos } = reader({ participants });
      expect((await memos.get(member, 'm1')).participants, JSON.stringify(participants)).toEqual([]);
      expect(prisma.workspaceMember.findMany).not.toHaveBeenCalled();
    }
  });

  it('keeps only the listed ids this workspace still holds — two rows, one dropped (#1413)', async () => {
    const { prisma, memos } = reader({
      participants: [
        { name: 'Anna', userId: 'u1', source: 'manual' },
        { name: 'Gone', userId: 'u9', source: 'manual' },
        { name: 'Bob', source: 'metadata' },
      ],
    });
    const { participants } = await memos.get(member, 'm1');
    expect(participants.map((p) => [p.name, p.userId, p.external])).toEqual([
      ['Anna', 'u1', false],
      ['Gone', null, true],
      ['Bob', null, true],
    ]);
    // The fake applies both predicates the production line names: dropping
    // `workspaceId` would keep u9, dropping `userId in` would add u2. Either
    // wrong read changes the rows above.
    expect(await prisma.workspaceMember.findMany.mock.results[0]!.value).toEqual([{ userId: 'u1' }]);
  });

  it('returns the stored machine answers of this workspace’s members, whole and in order (#1569)', async () => {
    const voiceU1 = { label: 'Anna', userId: 'u1', confidence: 0.91, margin: 0.2, model: 'spkrec-ecapa', evidence: 'voice', decidedAt: '2026-12-02T10:00:00.000Z' };
    // u9 is a member of w2: a real stored row, the wrong workspace.
    const voiceU9 = { label: 'Anna', userId: 'u9', confidence: 0.99, margin: 0.4, model: 'spkrec-ecapa', evidence: 'voice', decidedAt: '2026-12-02T10:01:00.000Z' };
    // A label the transcript no longer carries stays stored; the filter is
    // membership only, so it is answered and the page joins it by label.
    const metadata = { label: 'Bob', userId: 'u2', confidence: null, margin: null, model: null, evidence: 'metadata', decidedAt: '2026-12-02T10:02:00.000Z' };
    const { prisma, memos } = reader({
      transcript: [{ i: 0, start: 0, end: 1, speaker: 'Anna', text: '…' }],
      speakerMatches: [voiceU1, voiceU9, metadata],
    });

    const read = await memos.get(member, 'm1');

    // Dropping the membership filter keeps voiceU9, so this list is the
    // evidence the filter is load-bearing.
    expect(read.matches).toEqual([voiceU1, metadata]);
    // The chips annotate the speakers `resolveSpeakers` resolved: below the
    // block's 1/1 lines, u1's voice row is a suggestion, never a userId.
    expect(read.speakers).toEqual([{ label: 'Anna', userId: null, source: null, suggestedUserId: 'u1' }]);
    // One `loadSpeakers` call feeds both halves: one earlier-memo read and one
    // membership read, exactly `memberNames`' shape.
    expect(prisma.memo.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.workspaceMember.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.workspaceMember.findMany).toHaveBeenCalledWith({ where: { workspaceId: 'w1' }, select: { userId: true }, take: 2000 });
  });

  it('answers no machine rows on a memo with no transcript, its roster still read (#1569)', async () => {
    const stored = [{ label: 'Anna', userId: 'u1', confidence: 0.91, margin: 0.2, model: 'spkrec-ecapa', evidence: 'voice', decidedAt: '2026-12-02T10:00:00.000Z' }];
    const { memos } = reader({
      transcript: null,
      speakerMatches: stored,
      participants: [{ name: 'Anna Petrova', email: 'anna@example.com', userId: 'u1', source: 'manual' }],
    });

    const read = await memos.get(member, 'm1');

    // `loadSpeakers`' empty-members early return: no evidence to filter, and
    // the roster is a separate read that still re-checks its links.
    expect(read.matches).toEqual([]);
    expect(read.participants).toEqual([
      { name: 'Anna Petrova', email: 'anna@example.com', userId: 'u1', external: false, source: 'manual', trackKey: null },
    ]);
  });

  it('maps a verified member by address on the write, keeps a guest external, and stores every field (#1414)', async () => {
    const { prisma, row, memos } = reader();
    const answer = await memos.saveParticipants(member, 'm1', [
      { name: ' Ada ', email: ' Ada@EXAMPLE.COM ' },
      { name: 'Guest', email: 'guest@example.com' },
    ]);
    expect(answer).toEqual([
      { name: 'Ada', email: 'Ada@EXAMPLE.COM', userId: 'u1', external: false, source: 'manual', trackKey: null },
      { name: 'Guest', email: 'guest@example.com', userId: null, external: true, source: 'manual', trackKey: null },
    ]);
    // The address is folded only for the lookup; the stored row keeps it as
    // the caller wrote it (trimmed), and `external` is never stored.
    const stored = [
      { name: 'Ada', email: 'Ada@EXAMPLE.COM', userId: 'u1', source: 'manual', trackKey: null },
      { name: 'Guest', email: 'guest@example.com', userId: null, source: 'manual', trackKey: null },
    ];
    expect(prisma.memo.update).toHaveBeenCalledTimes(1);
    expect(prisma.memo.update).toHaveBeenCalledWith({ where: { id: 'm1' }, data: { participants: stored, speakerMatches: [] } });
    expect(row.participants).toEqual(stored);
    // One read for the whole list, on the folded keys and the memo's workspace.
    expect(prisma.user.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.user.findMany).toHaveBeenCalledWith({
      where: {
        email: { in: ['ada@example.com', 'guest@example.com'] },
        emailVerifiedAt: { not: null },
        memberships: { some: { workspaceId: 'w1' } },
      },
      select: { id: true, email: true },
    });
    // The membership re-check the answer carries, for the one id assigned.
    expect(prisma.workspaceMember.findMany).toHaveBeenCalledWith({
      where: { workspaceId: 'w1', userId: { in: ['u1'] } },
      select: { userId: true },
    });
  });

  it('leaves an unverified address external: an unproven address never resolves an id (#1414)', async () => {
    const { prisma, memos } = reader();
    expect(await memos.saveParticipants(member, 'm1', [{ name: 'Bob', email: 'bob@example.com' }])).toEqual([
      { name: 'Bob', email: 'bob@example.com', userId: null, external: true, source: 'manual', trackKey: null },
    ]);
    expect(prisma.memo.update.mock.calls[0]![0].data).toEqual({
      participants: [{ name: 'Bob', email: 'bob@example.com', userId: null, source: 'manual', trackKey: null }],
      speakerMatches: [],
    });
  });

  it('keeps a verified member of another workspace external (#1414)', async () => {
    const { prisma, memos } = reader();
    expect(await memos.saveParticipants(member, 'm1', [{ name: 'Gone', email: 'gone@example.com' }])).toEqual([
      { name: 'Gone', email: 'gone@example.com', userId: null, external: true, source: 'manual', trackKey: null },
    ]);
    expect(prisma.memo.update.mock.calls[0]![0].data).toEqual({
      participants: [{ name: 'Gone', email: 'gone@example.com', userId: null, source: 'manual', trackKey: null }],
      speakerMatches: [],
    });
  });

  it('refuses another user and writes nothing (#1414)', async () => {
    const { prisma, memos } = reader();
    await expect(
      memos.saveParticipants({ userId: 'someone-else', isAdmin: false } as Principal, 'm1', [{ name: 'Ada', email: 'ada@example.com' }]),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.memo.update).not.toHaveBeenCalled();
    expect(prisma.user.findMany).not.toHaveBeenCalled();
  });

  it('a participant never grants access: another member named in the roster still gets the 404 (#1414)', async () => {
    // u2 is a member of w1 and stored in the roster; the memo is still its
    // uploader's alone, because nothing between `require` and the row reads
    // `participants`.
    const { memos } = reader({ participants: [{ name: 'Bob', email: 'bob@example.com', userId: 'u2', source: 'manual' }] });
    await expect(memos.get({ userId: 'u2', isAdmin: false } as Principal, 'm1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('dedupes by address, then by folded name, keeping the first occurrence in input order (#1414)', async () => {
    const { prisma, memos } = reader();
    // Same address in different case and whitespace: one row, the first name;
    // the guest after it proves the survivors keep input order.
    expect(
      await memos.saveParticipants(member, 'm1', [
        { name: 'Ada', email: 'ada@example.com' },
        { name: 'ADA LOVELACE', email: ' ADA@EXAMPLE.COM ' },
        { name: 'Guest', email: 'guest@example.com' },
      ]),
    ).toEqual([
      { name: 'Ada', email: 'ada@example.com', userId: 'u1', external: false, source: 'manual', trackKey: null },
      { name: 'Guest', email: 'guest@example.com', userId: null, external: true, source: 'manual', trackKey: null },
    ]);

    // The name pass over survivors: one 'Ada Lovelace', the first spelling, trimmed.
    expect(
      await memos.saveParticipants(member, 'm1', [{ name: ' Ada  Lovelace ' }, { name: 'ada lovelace' }]),
    ).toEqual([{ name: 'Ada  Lovelace', email: null, userId: null, external: true, source: 'manual', trackKey: null }]);
    expect(prisma.memo.update).toHaveBeenCalledTimes(2);
    expect(prisma.memo.update.mock.calls[1]![0].data).toEqual({
      participants: [{ name: 'Ada  Lovelace', email: null, userId: null, source: 'manual', trackKey: null }],
      speakerMatches: [],
    });
  });

  it('clears the roster with an empty list (#1414)', async () => {
    const { row, prisma, memos } = reader({ participants: [{ name: 'Ada', email: 'ada@example.com', userId: 'u1', source: 'manual' }] });
    expect(await memos.saveParticipants(member, 'm1', [])).toEqual([]);
    expect(prisma.memo.update).toHaveBeenCalledWith({ where: { id: 'm1' }, data: { participants: [], speakerMatches: [] } });
    expect(row.participants).toEqual([]);
    // Nobody was named: no address to resolve and no link to re-check.
    expect(prisma.user.findMany).not.toHaveBeenCalled();
    expect(prisma.workspaceMember.findMany).not.toHaveBeenCalled();
  });

  it('caps the list at 100 and refuses a malformed address at the DTO (#1414)', async () => {
    const errors = async (body: Record<string, unknown>) => (await validate(plainToInstance(SaveMemoParticipantsDto, body))).length;

    expect(await errors({ participants: [{ name: 'Ada', email: 'ada@example.com' }] })).toBe(0);
    expect(await errors({ participants: Array.from({ length: 101 }, (_, i) => ({ name: `Person ${i}` })) })).toBeGreaterThan(0);
    expect(await errors({ participants: [{ name: 'Ada', email: 'nope' }] })).toBeGreaterThan(0);
    // A blank address means none, not a malformed one; a bare string is not an
    // object and must not slip through `@ValidateNested` alone.
    expect(await errors({ participants: [{ name: 'Ada', email: '   ' }] })).toBe(0);
    // The nested transform is what turns it into none, not a blank string.
    expect(plainToInstance(SaveMemoParticipantDto, { name: 'Ada', email: '   ' }).email).toBeNull();
    expect(await errors({ participants: ['x'] })).toBeGreaterThan(0);
    expect(await errors({ participants: [{ name: '   ' }] })).toBeGreaterThan(0);
  });

  it('drops a link the workspace lost from the PUT’s own answer, leaving the stored row as written (#1414)', async () => {
    // u1 is a verified member of w1 when the mapping asks (`userRows`), and the
    // membership row is gone by the answer's re-check — the deletion between the
    // two reads that the read-back exists to catch.
    const { prisma, memos } = reader({}, []);
    expect(await memos.saveParticipants(member, 'm1', [{ name: 'Ada', email: 'ada@example.com' }])).toEqual([
      { name: 'Ada', email: 'ada@example.com', userId: null, external: true, source: 'manual', trackKey: null },
    ]);
    // The row keeps the id the mapping proved at write time; only the derived
    // answer withheld it.
    expect(prisma.memo.update.mock.calls[0]![0].data).toEqual({
      participants: [{ name: 'Ada', email: 'ada@example.com', userId: 'u1', source: 'manual', trackKey: null }],
      speakerMatches: [],
    });
  });
});

describe('stitchTranscript', () => {
  it('shifts each chunk by its offset, numbers segments across chunks and drops silence', () => {
    const { segments, language } = stitchTranscript([
      { offset: 0, duration: 600, language: 'russian', text: '', segments: [{ start: 1.234, end: 4, text: ' Привет ' }, { start: 4, end: 5, text: '  ' }] },
      { offset: 600, duration: 30, language: 'english', text: '', segments: [{ start: 2, end: 6.5, text: 'Ship it on Friday.' }] },
    ]);
    expect(segments).toEqual([
      { i: 0, start: 1.23, end: 4, text: 'Привет' },
      { i: 1, start: 602, end: 606.5, text: 'Ship it on Friday.' },
    ]);
    expect(language).toBe('russian');
  });

  it('keeps a chunk the server answered without segments as one span', () => {
    const { segments } = stitchTranscript([{ offset: 1200, duration: 42, language: null, text: 'Только текст', segments: [] }]);
    expect(segments).toEqual([{ i: 0, start: 1200, end: 1242, text: 'Только текст' }]);
  });

  it('masks a secret or an address before it is stored, with one placeholder per value across segments', () => {
    const { segments } = stitchTranscript([
      {
        offset: 0,
        duration: 60,
        language: 'english',
        text: '',
        segments: [
          { start: 0, end: 5, text: 'Write to anna@example.com about it' },
          { start: 5, end: 9, text: 'the key is ghp_0123456789abcdefghijABCDEFGHIJ012345' },
          { start: 9, end: 12, text: 'and cc anna@example.com again' },
        ],
      },
    ]);
    expect(segments.map((s) => s.text)).toEqual([
      'Write to [EMAIL_1] about it',
      'the key is [SECRET_1]',
      'and cc [EMAIL_1] again',
    ]);
  });
});

describe('speakers from a Scribe answer (#878)', () => {
  // The shape gen-api's `speech-to-text` returned on a real call: words and the spacing between them.
  const say = (speaker: string, at: number, text: string) =>
    text.split(' ').flatMap((word, i) => [
      ...(i ? [{ text: ' ', start: at + i * 0.4 - 0.1, end: at + i * 0.4, type: 'spacing', speaker_id: speaker }] : []),
      { text: word, start: at + i * 0.4, end: at + i * 0.4 + 0.3, type: 'word', speaker_id: speaker },
    ]);

  it('starts a segment when the voice changes or after a long pause, and drops what is not speech', () => {
    const segments = scribeSegments([
      ...say('speaker_0', 0, 'Where are we on billing?'),
      { text: '(laughter)', start: 2.2, end: 2.6, type: 'audio_event', speaker_id: 'speaker_0' },
      ...say('speaker_1', 3, 'Next Tuesday.'),
      ...say('speaker_1', 9, 'And the old queue stays.'),
    ]);
    expect(segments.map((s) => [s.speaker, s.text.trim()])).toEqual([
      ['speaker_0', 'Where are we on billing?'],
      ['speaker_1', 'Next Tuesday.'],
      ['speaker_1', 'And the old queue stays.'],
    ]);
    expect(segments[0]!.start).toBe(0);
    expect(segments[0]!.end).toBeCloseTo(1.9);
  });

  it('keeps one number per person across overlapping hourly pieces, and every word once (#893)', () => {
    const names = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet'];
    // Two people taking turns every 8 s around the hour; the second piece reaches back 30 s.
    const lines = [100, 200, 3540, 3548, 3556, 3564, 3572, 3580, 3588, 3596, 3604, 3612, 5000, 6000].map((at, k) => ({
      at, who: k % 2 ? 'boris' : 'anna', text: `${k % 2 ? 'Boris' : 'Anna'} ${names[k % names.length]} done.`,
    }));
    // Scribe's ids are per request: the second piece calls Anna speaker_1.
    const piece = (offset: number, duration: number, ids: Record<string, string>, jitter: number) => ({
      offset, duration, language: 'eng', text: '', segments: [], anonymousSpeakers: true,
      words: lines
        .filter((l) => l.at >= offset && l.at < offset + duration)
        .flatMap((l) => say(ids[l.who]!, l.at - offset + jitter, l.text)),
    });
    const { segments } = stitchTranscript(
      [piece(0, 3600, { anna: 'speaker_0', boris: 'speaker_1' }, 0), piece(3570, 3630, { anna: 'speaker_1', boris: 'speaker_0' }, 0.03)],
      (n) => `Voice ${n}`,
    );
    expect(segments.map((s) => [s.speaker, s.text])).toEqual(lines.map((l) => [l.who === 'anna' ? 'Voice 1' : 'Voice 2', l.text]));
  });

  it('transcribes a single Scribe piece as its words segment, untouched (#893)', () => {
    const words = [...say('speaker_0', 0, 'One piece only.'), ...say('speaker_1', 3, 'Same as before.')];
    const { segments } = stitchTranscript([{ offset: 0, duration: 10, language: null, text: '', segments: [], anonymousSpeakers: true, words }]);
    expect(segments.map((s) => [s.speaker, s.text, s.start])).toEqual(
      scribeSegments(words).map((s, i) => [`Speaker ${i + 1}`, s.text.trim(), s.start]),
    );
  });

  it('numbers voices across pieces that do not overlap, never reusing a number, and leaves a Plaud name alone', () => {
    const chunk = (offset: number, ids: string[]) => ({
      offset, duration: 10, language: null, text: '', anonymousSpeakers: true,
      segments: ids.map((speaker, i) => ({ start: i, end: i + 1, text: `line ${i}`, speaker })),
    });
    const { segments } = stitchTranscript([chunk(0, ['speaker_0', 'speaker_1', 'speaker_0']), chunk(3600, ['speaker_0'])], (n) => `Voice ${n}`);
    expect(segments.map((s) => s.speaker)).toEqual(['Voice 1', 'Voice 2', 'Voice 1', 'Voice 3']);

    const named = stitchTranscript([{ offset: 0, duration: 5, language: null, text: '', segments: [{ start: 0, end: 1, text: 'hi', speaker: 'Eldar' }] }]);
    expect(named.segments[0]!.speaker).toBe('Eldar');
  });
});

describe('MemoRetentionSweeper', () => {
  function sweeper(days: number) {
    const purged: string[] = []
    const prisma = {
      memo: {
        findMany: vi.fn(async ({ where }: { where: { status: unknown; updatedAt?: unknown } }) =>
          where.updatedAt
            ? [{ id: 'lost' }]
            : where.status === 'pending'
              ? [{ id: 'p1', audioKey: 'k/p1' }]
              : [
                  {
                    id: 'd1',
                    workspaceId: 'w1',
                    audioKey: 'k/d1',
                    // The manifest the sweeper must read to purge the tracks too.
                    tracks: [{ key: 'ada', participantExternalId: 'Ada', audioKey: 'workspaces/w1/memos/d1/track-0.mp3' }],
                  },
                ],
        ),
        update: vi.fn(async () => ({})),
        updateMany: vi.fn(async () => ({ count: 1 })),
        deleteMany: vi.fn(async () => ({ count: 1 })),
      },
    }
    const storage = { purgeObjectVersions: vi.fn(async (key: string) => void purged.push(key)) }
    const producer = { enqueue: vi.fn(async () => undefined) }
    const config = { get: () => days }
    return { prisma, purged, producer, run: new MemoRetentionSweeper(prisma as never, storage as never, producer as never, config as never) }
  }

  it('fails a transcribing memo that made no progress, leaving a recent one to its worker (#776)', async () => {
    const { prisma, run } = sweeper(30)
    const now = new Date('2026-12-01T00:00:00Z')
    await run.sweep(now)
    const asked = prisma.memo.findMany.mock.calls.map((c) => (c[0] as { where: { status: unknown; updatedAt?: { lt: Date } } }).where)
    const stale = asked.find((w) => w.status === 'transcribing')!
    expect(stale.updatedAt!.lt.getTime()).toBe(now.getTime() - 30 * 60_000)
    const write = prisma.memo.updateMany.mock.calls[0]![0] as { where: Record<string, unknown>; data: Record<string, unknown> }
    // Guarded on the same cut-off, so a worker that reported in since the read is left alone.
    expect(write.where).toMatchObject({ status: 'transcribing', updatedAt: { lt: stale.updatedAt!.lt } })
    expect(write.data).toMatchObject({ status: 'failed', stage: 'transcribing' })
  })

  it('purges every version of settled audio past retention, keeps the transcript, and drops stale reservations', async () => {
    const { prisma, purged, run } = sweeper(30)
    const now = new Date('2026-12-01T00:00:00Z')
    await run.sweep(now)
    const settled = prisma.memo.findMany.mock.calls[1]![0] as unknown as { where: Record<string, unknown>; select: Record<string, unknown> }
    expect(settled.where).toMatchObject({ audioPurgedAt: null, status: { in: ['done', 'failed'] } })
    // The manifest is selected with the key, or the sweeper could not purge a track object (#1415).
    expect(settled.select).toEqual({ id: true, workspaceId: true, audioKey: true, tracks: true })
    // The track object goes before the nominal key; the abandoned reservation follows.
    expect(purged).toEqual(['workspaces/w1/memos/d1/track-0.mp3', 'k/d1', 'k/p1'])
    expect(prisma.memo.update).toHaveBeenCalledWith({ where: { id: 'd1' }, data: { audioPurgedAt: now } })
    expect(prisma.memo.deleteMany).toHaveBeenCalledWith({ where: { id: 'p1', status: 'pending' } })
  })

  it('re-enqueues an uploaded or resumed memo whose job was lost (#657)', async () => {
    const { prisma, producer, run } = sweeper(0)
    const now = new Date('2026-12-01T00:00:00Z')
    await run.sweep(now)
    const relay = prisma.memo.findMany.mock.calls[0]![0] as { where: Record<string, unknown> }
    expect(relay.where).toEqual({
      status: { in: ['uploaded', 'transcribed'] },
      updatedAt: { lt: new Date(now.getTime() - 10 * 60_000) },
    })
    expect(producer.enqueue).toHaveBeenCalledExactlyOnceWith('lost')
  })

  it('keeps audio forever at 0 days, but still clears abandoned reservations', async () => {
    const { prisma, purged, run } = sweeper(0)
    await run.sweep()
    expect(prisma.memo.update).not.toHaveBeenCalled()
    expect(purged).toEqual(['k/p1'])
  })
})

describe('MemosService.retry', () => {
  function service(row: Record<string, unknown>, claimed = 1) {
    const prisma = {
      memo: { findFirst: vi.fn(async () => row), updateMany: vi.fn(async () => ({ count: claimed })) },
    }
    const producer = { enqueue: vi.fn(async () => undefined) }
    const config = { get: (k: string) => ({ MEMO_MAX_BYTES: 1, MEMO_MAX_MINUTES: 1, TRANSCRIPTION_PROVIDER: 'openai-compatible', TRANSCRIPTION_BASE_URL: 'http://stt', SPEAKER_AUTO_THRESHOLD: 1, SPEAKER_AUTO_MARGIN: 1 })[k] }
    return { prisma, producer, memos: new MemosService(prisma as never, {} as never, {} as never, {} as never, producer as never, config as never) }
  }
  const base = { id: 'm1', status: 'failed', createdBy: 'u1', audioPurgedAt: null, createdAt: new Date(), updatedAt: new Date() }

  it('re-reads a memo that has its transcript, and re-transcribes one that has none', async () => {
    const withTranscript = service({ ...base, transcript: [{ i: 0, start: 0, end: 1, text: 'x' }] })
    await withTranscript.memos.retry({ userId: 'u1', isAdmin: false } as Principal, 'm1')
    expect(withTranscript.prisma.memo.updateMany.mock.calls[0]![0]).toMatchObject({ where: { status: 'failed' }, data: { status: 'transcribed' } })
    expect(withTranscript.producer.enqueue).toHaveBeenCalledWith('m1')

    const bare = service({ ...base, transcript: null })
    await bare.memos.retry({ userId: 'u1', isAdmin: false } as Principal, 'm1')
    expect(bare.prisma.memo.updateMany.mock.calls[0]![0]).toMatchObject({ data: { status: 'uploaded' } })
  })

  it('refuses a memo that is not failed, and queues nothing', async () => {
    const { memos, producer } = service({ ...base, status: 'done', transcript: null }, 0)
    await expect(memos.retry({ userId: 'u1', isAdmin: false } as Principal, 'm1')).rejects.toBeInstanceOf(ConflictException)
    expect(producer.enqueue).not.toHaveBeenCalled()
  })
})

describe('MemoPublishSweeper — the claim is a lease (#809)', async () => {
  const { MemoPublishSweeper } = await import('../src/memos/memo-publish.sweeper.js');

  it('retakes a memo still analysing whose claim is older than the lease, by the same predicate it read', async () => {
    const queryRaw = vi.fn(async () => [{ id: 'memo-1' }]);
    const updateMany = vi.fn(async () => ({ count: 0 }));
    const prisma = { $queryRaw: queryRaw, memo: { updateMany, findUnique: vi.fn() } };
    const sweeper = new MemoPublishSweeper(prisma as never, {} as never, {} as never, {} as never, {} as never);
    await sweeper.sweep();
    const sql = (queryRaw.mock.calls[0] as unknown as [TemplateStringsArray])[0].join('?');
    expect(sql).toContain('m.published_at IS NULL OR m.published_at < ?');
    const where = (updateMany.mock.calls[0] as unknown as [{ where: { OR: Array<{ publishedAt: null | { lt: Date } }> } }])[0]
      .where;
    const lease = where.OR[1]!.publishedAt as { lt: Date };
    expect(where).toMatchObject({ id: 'memo-1', status: 'analysing', OR: [{ publishedAt: null }, { publishedAt: { lt: expect.any(Date) } }] });
    expect(Date.now() - lease.lt.getTime()).toBeGreaterThanOrEqual(10 * 60_000 - 1000);
    // Lost the race for the claim: nothing else is read.
    expect(prisma.memo.findUnique).not.toHaveBeenCalled();
  });
});

describe('readTracks (#1415)', () => {
  const where = { workspaceId: 'w1', memoId: 'm1' };
  const prefix = 'workspaces/w1/memos/m1/';
  const track = (over: Record<string, unknown> = {}) => ({
    key: 'ada',
    participantExternalId: 'ada@example.com',
    audioKey: `${prefix}track-0.m4a`,
    ...over,
  });

  it('reads null, undefined and [] as no manifest', () => {
    for (const value of [null, undefined, []]) {
      expect(readTracks(value, where)).toEqual({ kind: 'none' });
    }
  });

  it('reads a valid manifest as tracks, unchanged', () => {
    const manifest = [track(), track({ key: 'bob', participantExternalId: 'Bob', audioKey: `${prefix}track-1.wav` })];
    // Frozen: a reader that rewrote its input in place would throw rather than
    // compare equal to the very array it was handed.
    const input = manifest.map((entry) => Object.freeze({ ...entry }));
    expect(readTracks(input, where)).toEqual({ kind: 'tracks', tracks: manifest });
  });

  it('refuses a manifest with a bad entry, a duplicate key or a foreign object, never a partial list', () => {
    const malformed: unknown[] = [
      'not a list',
      { key: 'ada' },
      [null],
      ['ada'],
      // A shape the DTO would have refused, and the worker must not act on.
      [{ ...track(), key: '' }],
      [{ ...track(), participantExternalId: '   ' }],
      // Another workspace's object, another memo's, and one that walks up.
      [{ ...track(), audioKey: 'workspaces/w2/memos/m1/track-0.m4a' }],
      [{ ...track(), audioKey: 'workspaces/w1/memos/m2/track-0.m4a' }],
      [{ ...track(), audioKey: 'workspaces/w1/memos/m1/../m2/track-0.m4a' }],
      [{ ...track(), audioKey: 'workspaces/w1/memos/m1' }],
      // A duplicate key names one speaker twice.
      [track(), track({ participantExternalId: 'Bob' })],
      // One bad entry voids the whole list; it is never a partial manifest.
      [track(), { ...track(), key: 'bob', audioKey: 'elsewhere/track-1.wav' }],
    ];
    for (const value of malformed) {
      expect(readTracks(value, where), JSON.stringify(value)).toEqual({ kind: 'invalid' });
    }
  });
});

describe('trackLabel (#1415)', () => {
  const people = [{ name: 'Ada Lovelace' }, { name: 'Bob' }];

  it('names the participant whose folded name is the track id', () => {
    expect(trackLabel(people, { key: 't1', participantExternalId: ' ada   LOVELACE ' })).toBe('Ada Lovelace');
  });

  it('falls back to the track key when nobody matches, or the id is blank', () => {
    expect(trackLabel(people, { key: 'carol', participantExternalId: 'Carol' })).toBe('carol');
    expect(trackLabel(people, { key: 'carol', participantExternalId: '   ' })).toBe('carol');
    expect(trackLabel([], { key: 'carol', participantExternalId: 'Ada Lovelace' })).toBe('carol');
  });
});

describe('speakerMatches (#1416)', () => {
  const at = '2026-12-03T12:00:00.000Z';
  const members = new Map([
    ['u1', 'Ada Lovelace'],
    ['u2', 'Bob Stone'],
  ]);

  it('maps an exact single member name to one metadata row with nulls and the ISO decision time', () => {
    expect(speakerMatches({ labels: ['Ada Lovelace'], participants: [], members, decidedAt: at })).toEqual([
      { label: 'Ada Lovelace', userId: 'u1', confidence: null, margin: null, model: null, evidence: 'metadata', decidedAt: at },
    ]);
  });

  it('folds case and inner whitespace on both sides, and keeps the label as the transcript wrote it', () => {
    expect(speakerMatches({ labels: ['  ada   LOVELACE '], participants: [], members, decidedAt: at })).toEqual([
      { label: '  ada   LOVELACE ', userId: 'u1', confidence: null, margin: null, model: null, evidence: 'metadata', decidedAt: at },
    ]);
  });

  it('stays silent when two members share the display name', () => {
    const twins = new Map([
      ['u1', 'Ada Lovelace'],
      ['u4', 'Ada Lovelace'],
    ]);
    expect(speakerMatches({ labels: ['Ada Lovelace'], participants: [], members: twins, decidedAt: at })).toEqual([]);
  });

  it('never matches a first name: byName’s first-name rule is a suggestion, not a match', () => {
    expect(speakerMatches({ labels: ['Ada'], participants: [], members, decidedAt: at })).toEqual([]);
  });

  it('stays silent for a name nobody has and for a numbered voice', () => {
    expect(speakerMatches({ labels: ['Nobody Here', 'Speaker 1', 'Участник 2'], participants: [], members, decidedAt: at })).toEqual([]);
  });

  it('never turns a guest into a user: a named guest in the roster produces no row', () => {
    expect(
      speakerMatches({ labels: ['Guest Person'], participants: [{ name: 'Guest Person', userId: null }], members, decidedAt: at }),
    ).toEqual([]);
  });

  it('matches a participant the roster resolved, and only while that person is a member', () => {
    const participants = [{ name: 'Ada Lovelace', userId: 'u1' }];
    expect(speakerMatches({ labels: ['Ada Lovelace'], participants, members, decidedAt: at })).toEqual([
      { label: 'Ada Lovelace', userId: 'u1', confidence: null, margin: null, model: null, evidence: 'metadata', decidedAt: at },
    ]);
    // A stored id the workspace no longer holds is not a candidate: the read drops who has left.
    expect(speakerMatches({ labels: ['Ada Lovelace'], participants, members: new Map([['u2', 'Bob Stone']]), decidedAt: at })).toEqual([]);
  });

  it('writes a track row for a manifest label, preferring it over the metadata reading', () => {
    const tracks = [{ key: 't1', participantExternalId: 'Ada Lovelace' }];
    expect(speakerMatches({ labels: ['Ada Lovelace'], participants: [{ name: 'Ada Lovelace', userId: 'u1' }], members, tracks, decidedAt: at })).toEqual([
      { label: 'Ada Lovelace', userId: 'u1', confidence: null, margin: null, model: null, evidence: 'track', decidedAt: at },
    ]);
  });

  it('writes no row for a track key label that matches nobody', () => {
    const tracks = [{ key: 'track-2', participantExternalId: 'Carol' }];
    expect(speakerMatches({ labels: ['track-2'], participants: [], members, tracks, decidedAt: at })).toEqual([]);
  });

  it('does not apply the numbered-voice skip to a track label, which the manifest decided', () => {
    // The manifest said this voice is the member whose display name is the key.
    const tracks = [{ key: 'Speaker 1', participantExternalId: 'Carol' }];
    const withVoice = new Map([...members, ['u5', 'Speaker 1']]);
    expect(speakerMatches({ labels: ['Speaker 1'], participants: [], members: withVoice, tracks, decidedAt: at })).toEqual([
      { label: 'Speaker 1', userId: 'u5', confidence: null, margin: null, model: null, evidence: 'track', decidedAt: at },
    ]);
  });

  it('emits one row per folded label, never two', () => {
    const rows = speakerMatches({ labels: ['Ada Lovelace', 'ada lovelace'], participants: [], members, decidedAt: at });
    expect(rows.map((row) => [row.label, row.userId])).toEqual([['Ada Lovelace', 'u1']]);
  });
});

describe('readSpeakerMatches (#1416)', () => {
  const at = '2026-12-03T12:00:00.000Z';
  const row = { label: 'Ada Lovelace', userId: 'u1', confidence: null, margin: null, model: null, evidence: 'metadata', decidedAt: at };

  it('reads a stored array and drops unknown keys', () => {
    expect(readSpeakerMatches([{ ...row, mystery: 1 }])).toEqual([row]);
    // A voice row keeps its scores and model.
    const voice = { label: 'Speaker 1', userId: 'u2', confidence: 0.91, margin: 0.24, model: 'spkrec-ecapa', evidence: 'voice', decidedAt: at };
    expect(readSpeakerMatches([voice])).toEqual([voice]);
  });

  it('refuses the whole list when any entry is not a row this code could have written', () => {
    const malformed: unknown[] = [
      'not a list',
      { label: 'Ada' },
      [null],
      [row, { label: '' }],
      [row, { ...row, userId: '' }],
      [row, { ...row, confidence: 'high' }],
      [row, { ...row, margin: Number.POSITIVE_INFINITY }],
      [row, { ...row, model: 3 }],
      [row, { ...row, evidence: 'guess' }],
      [row, { ...row, decidedAt: 42 }],
      [row, { ...row, decidedAt: '' }],
    ];
    for (const value of malformed) {
      expect(readSpeakerMatches(value), JSON.stringify(value)).toEqual([]);
    }
  });
});

describe('mergeTrackTranscripts (#1415)', () => {
  it('interleaves the tracks chronologically, renumbers from 0 and keeps each speaker', () => {
    const merged = mergeTrackTranscripts([
      {
        speaker: 'Ada',
        segments: [
          { i: 0, start: 0, end: 2, text: 'a-one' },
          { i: 1, start: 5, end: 6, text: 'a-two' },
        ],
      },
      {
        speaker: 'bob',
        segments: [
          { i: 0, start: 1, end: 1.5, text: 'b-one' },
          { i: 1, start: 5, end: 5.5, text: 'b-two' },
        ],
      },
    ]);
    expect(merged).toEqual([
      { i: 0, start: 0, end: 2, text: 'a-one', speaker: 'Ada' },
      { i: 1, start: 1, end: 1.5, text: 'b-one', speaker: 'bob' },
      // Equal starts keep manifest order.
      { i: 2, start: 5, end: 6, text: 'a-two', speaker: 'Ada' },
      { i: 3, start: 5, end: 5.5, text: 'b-two', speaker: 'bob' },
    ]);
    // Exactly the stored shape, not the server's own fields.
    expect(Object.keys(merged[0]!).sort()).toEqual(['end', 'i', 'speaker', 'start', 'text']);
  });

  it('is empty for no tracks', () => {
    expect(mergeTrackTranscripts([])).toEqual([]);
  });
});

describe('MemosService tracks (#1415)', () => {
  const env: Record<string, unknown> = {
    MEMO_MAX_BYTES: 1000,
    MEMO_MAX_MINUTES: 1,
    TRANSCRIPTION_PROVIDER: 'openai-compatible',
    TRANSCRIPTION_BASE_URL: 'http://stt',
    SPEAKER_AUTO_THRESHOLD: 1,
    SPEAKER_AUTO_MARGIN: 1,
  };
  const uploader = { userId: 'u1', isAdmin: false } as Principal;
  const workshop = '11111111-1111-4111-8111-111111111111';
  const project = '22222222-2222-4222-8222-222222222222';
  const manifest = [
    { key: 'ada', participantExternalId: 'ada@example.com', filename: 'Ada.m4a', sizeBytes: 400 },
    // 400 + 500 = 900, below the 1000 ceiling, so the sum cannot be a clamped value.
    { key: 'bob', participantExternalId: 'Bob', filename: 'bob.wav', sizeBytes: 500 },
  ];
  const storedTracks = () => [
    { key: 'ada', participantExternalId: 'ada@example.com', audioKey: 'workspaces/w1/memos/m1/track-0.m4a' },
    { key: 'bob', participantExternalId: 'Bob', audioKey: 'workspaces/w1/memos/m1/track-1.wav' },
  ];

  /**
   * A row store that applies the predicates the production lines send: `require`
   * matches the id, `updateMany` honours `status`, and `create` mints the id the
   * service then keys the objects by — so the derived keys are the ones asserted,
   * not a fixture's.
   */
  function tracksService(over: Record<string, unknown> = {}) {
    const rows = new Map<string, Record<string, unknown>>();
    const presigns: Array<{ key: string; type: string; contentLength: number }> = [];
    const purged: string[] = [];
    let seq = 0;
    const prisma = {
      memo: {
        // Both predicates `require` sends: the id, and the uploader unless the
        // caller is a platform admin. A fake that ignored `createdBy` would let
        // a dropped predicate pass.
        findFirst: vi.fn(async ({ where }: { where: { id: string; createdBy?: string } }) => {
          const row = rows.get(where.id);
          return row && (!where.createdBy || row.createdBy === where.createdBy) ? row : null;
        }),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          const row = {
            status: 'pending',
            audioPurgedAt: null,
            transcript: null,
            dropped: null,
            summary: null,
            speakers: null,
            participants: [],
            triage: null,
            triagedAt: null,
            type: null,
            tags: [],
            agentRunId: null,
            publishedAt: null,
            locale: 'en',
            source: 'upload',
            externalId: null,
            stage: null,
            error: null,
            durationSeconds: null,
            language: null,
            createdAt: new Date('2026-12-03T10:00:00.000Z'),
            updatedAt: new Date('2026-12-03T10:00:00.000Z'),
            ...data,
            id: `m${++seq}`,
          };
          rows.set(row.id, row);
          return row;
        }),
        update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const row = { ...rows.get(where.id), ...data };
          rows.set(where.id, row);
          return row;
        }),
        updateMany: vi.fn(async ({ where, data }: { where: { id: string; status?: string }; data: Record<string, unknown> }) => {
          const row = rows.get(where.id);
          if (!row || (where.status !== undefined && (row.status as string) !== where.status)) return { count: 0 };
          Object.assign(row, data);
          return { count: 1 };
        }),
        delete: vi.fn(async ({ where }: { where: { id: string } }) => {
          const row = rows.get(where.id);
          rows.delete(where.id);
          return row;
        }),
      },
      project: { findFirst: vi.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id })) },
      workspaceMember: { findMany: vi.fn(async () => []) },
      user: { findMany: vi.fn(async () => []) },
    };
    const storage = {
      memoObjectKey: (workspaceId: string, memoId: string, name: string) => `workspaces/${workspaceId}/memos/${memoId}/${name}`,
      presignPut: vi.fn(async (key: string, type: string, _expiresIn: number, opts: { contentLength?: number }) => {
        presigns.push({ key, type, contentLength: opts.contentLength ?? 0 });
        return `https://put.test/${key}`;
      }),
      headObject: vi.fn(async (_key: string): Promise<{ contentLength: number } | null> => ({ contentLength: 10 })),
      deleteObject: vi.fn(async () => undefined),
      purgeObjectVersions: vi.fn(async (key: string) => void purged.push(key)),
      presignGet: vi.fn(async () => 'https://get.test/audio'),
    };
    const permissions = { scopeFor: vi.fn(async () => ({})), requireLevel: vi.fn(async () => undefined) };
    const usage = { assertWithinBudget: vi.fn(async () => undefined) };
    const producer = { enqueue: vi.fn(async () => undefined) };
    const config = { get: (key: string) => ({ ...env, ...over })[key] };
    const memos = new MemosService(
      prisma as never,
      storage as never,
      permissions as never,
      usage as never,
      producer as never,
      config as never,
      {} as never,
    );
    return { prisma, storage, permissions, producer, rows, presigns, purged, memos };
  }

  const storedRow = (over: Record<string, unknown> = {}) => ({
    id: 'm1',
    workspaceId: 'w1',
    projectId: 'p1',
    createdBy: 'u1',
    title: 'Call',
    filename: 'Ada.m4a',
    contentType: 'audio/mp4',
    sizeBytes: 1000,
    audioKey: 'workspaces/w1/memos/m1/source.m4a',
    audioPurgedAt: null,
    durationSeconds: null,
    language: null,
    status: 'pending',
    stage: null,
    error: null,
    transcript: null,
    type: null,
    tags: [],
    triage: null,
    triagedAt: null,
    speakers: null,
    participants: [],
    tracks: storedTracks(),
    summary: null,
    dropped: null,
    agentRunId: null,
    publishedAt: null,
    locale: 'en',
    source: 'upload',
    externalId: null,
    createdAt: new Date('2026-12-03T10:00:00.000Z'),
    updatedAt: new Date('2026-12-03T10:00:00.000Z'),
    ...over,
  });

  const dtoErrors = async (body: Record<string, unknown>) => (await validate(plainToInstance(CreateMemoDto, body))).length;

  it('presigns one URL per track, stores the derived manifest and sums the declared sizes', async () => {
    const { memos, prisma, rows, presigns } = tracksService();
    const answer = await memos.create(uploader, { workspaceId: 'w1', projectId: project, tracks: manifest });

    // One PUT per track, in manifest order, each with its own type and length.
    expect(answer.tracks).toEqual([
      {
        key: 'ada',
        url: 'https://put.test/workspaces/w1/memos/m1/track-0.m4a',
        method: 'PUT',
        headers: { 'Content-Type': 'audio/mp4' },
        expiresAt: expect.any(String),
      },
      {
        key: 'bob',
        url: 'https://put.test/workspaces/w1/memos/m1/track-1.wav',
        method: 'PUT',
        headers: { 'Content-Type': 'audio/wav' },
        expiresAt: expect.any(String),
      },
    ]);
    // `upload` stays required and signs the nominal key; a tracks caller ignores it.
    expect(answer.upload).toMatchObject({
      url: 'https://put.test/workspaces/w1/memos/m1/source.m4a',
      method: 'PUT',
      headers: { 'Content-Type': 'audio/mp4' },
    });
    // The row describes the manifest: first track's name and format, declared sum.
    expect(answer.memo).toMatchObject({ filename: 'Ada.m4a', contentType: 'audio/mp4', sizeBytes: 900, title: 'Ada' });
    const row = rows.get('m1')!;
    expect(row.audioKey).toBe('workspaces/w1/memos/m1/source.m4a');
    // The server derives each object key under the memo's own prefix; the caller named only `key`.
    expect(row.tracks).toEqual(storedTracks());
    expect(presigns).toEqual([
      { key: 'workspaces/w1/memos/m1/track-0.m4a', type: 'audio/mp4', contentLength: 400 },
      { key: 'workspaces/w1/memos/m1/track-1.wav', type: 'audio/wav', contentLength: 500 },
      { key: 'workspaces/w1/memos/m1/source.m4a', type: 'audio/mp4', contentLength: 900 },
    ]);
    expect(prisma.memo.create).toHaveBeenCalledTimes(1);
    expect(prisma.memo.create).toHaveBeenCalledWith({ data: expect.objectContaining({ sizeBytes: 900, filename: 'Ada.m4a' }) });
  });

  it('refuses both sources and neither, writing no row', async () => {
    const { memos, prisma } = tracksService();
    const both = await memos
      .create(uploader, { workspaceId: 'w1', projectId: project, filename: 'call.mp3', contentType: 'audio/mpeg', sizeBytes: 10, tracks: manifest })
      .catch((error: unknown) => error);
    expect(both).toBeInstanceOf(BadRequestException);
    const neither = await memos.create(uploader, { workspaceId: 'w1', projectId: project }).catch((error: unknown) => error);
    expect(neither).toBeInstanceOf(BadRequestException);
    expect(prisma.memo.create).not.toHaveBeenCalled();

    // The DTO makes the file trio required only when the manifest is absent; a
    // body with both passes the DTO and the service is what refuses it.
    expect(await dtoErrors({ workspaceId: workshop, projectId: project, tracks: manifest })).toBe(0);
    expect(await dtoErrors({ workspaceId: workshop, projectId: project })).toBeGreaterThan(0);
    expect(await dtoErrors({ workspaceId: workshop, projectId: project, filename: 'a.mp3', contentType: 'audio/mpeg', sizeBytes: 5 })).toBe(0);
    // The cap bounds the presign fan-out.
    const many = Array.from({ length: 51 }, (_, i) => ({ key: `t${i}`, participantExternalId: `p${i}`, filename: 'a.mp3', sizeBytes: 1 }));
    expect(await dtoErrors({ workspaceId: workshop, projectId: project, tracks: many })).toBeGreaterThan(0);
    expect(await dtoErrors({ workspaceId: workshop, projectId: project, tracks: [{ ...manifest[0]!, key: '' }] })).toBeGreaterThan(0);
  });

  it('refuses a track that is not audio, naming that track', async () => {
    const { memos, prisma } = tracksService();
    // The first track is admissible, so a check that only looked at `tracks[0]` would pass this body.
    const refused = await memos
      .create(uploader, { workspaceId: 'w1', projectId: project, tracks: [manifest[0]!, { ...manifest[1]!, filename: 'bob.txt' }] })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(UnsupportedMediaTypeException);
    expect((refused as Error).message).toBe('error.memo.unsupportedFormat');
    expect(prisma.memo.create).not.toHaveBeenCalled();
  });

  it('refuses a duplicate track key', async () => {
    const { memos, prisma } = tracksService();
    const refused = await memos
      .create(uploader, { workspaceId: 'w1', projectId: project, tracks: [manifest[0]!, { ...manifest[1]!, key: 'ada' }] })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(BadRequestException);
    expect((refused as Error).message).toBe('error.memo.tracksInvalid');
    expect(prisma.memo.create).not.toHaveBeenCalled();
  });

  it('reads a tracks memo only through its uploader', async () => {
    const { memos, rows, storage } = tracksService();
    rows.set('m1', storedRow());
    await expect(memos.finalize({ userId: 'u2', isAdmin: false } as Principal, 'm1')).rejects.toBeInstanceOf(NotFoundException);
    expect(storage.headObject).not.toHaveBeenCalled();

    // A platform admin is not filtered by `createdBy`: `require` sends the id
    // alone and the same call proceeds to HEAD the tracks.
    await memos.finalize({ userId: 'admin', isAdmin: true } as Principal, 'm1');
    expect(storage.headObject).toHaveBeenCalledTimes(2);
  });

  it('finalize HEADs every track, stores their sum and refuses a manifest it cannot read', async () => {
    const { memos, prisma, storage, producer, rows } = tracksService();
    rows.set('m1', storedRow());
    // The nominal key is not read at all: a tracks memo's size is its tracks'.
    storage.headObject.mockImplementation(async (key: string) => ({ contentLength: key.endsWith('track-0.m4a') ? 300 : 700 }));

    const info = await memos.finalize(uploader, 'm1');
    expect(storage.headObject.mock.calls.map(([key]) => key)).toEqual([
      'workspaces/w1/memos/m1/track-0.m4a',
      'workspaces/w1/memos/m1/track-1.wav',
    ]);
    expect(info).toMatchObject({ status: 'uploaded', sizeBytes: 1000 });
    expect(prisma.memo.updateMany).toHaveBeenCalledWith({
      where: { id: 'm1', status: 'pending' },
      data: { status: 'uploaded', sizeBytes: 1000 },
    });
    expect(producer.enqueue).toHaveBeenCalledWith('m1');

    // A stored manifest this code will not act on is a 400, never the single-file path.
    const invalid = tracksService();
    invalid.rows.set('m1', storedRow({ tracks: [{ key: 'ada', participantExternalId: 'Ada', audioKey: 'workspaces/w2/memos/m1/track-0.m4a' }] }));
    const bad = await invalid.memos.finalize(uploader, 'm1').catch((error: unknown) => error);
    expect(bad).toBeInstanceOf(BadRequestException);
    expect((bad as Error).message).toBe('error.memo.tracksInvalid');
    expect(invalid.storage.headObject).not.toHaveBeenCalled();
    expect(invalid.rows.has('m1')).toBe(true);
  });

  it('refuses a missing track object, and a sum over the ceiling deletes the row and every object', async () => {
    const missing = tracksService();
    missing.rows.set('m1', storedRow());
    missing.storage.headObject.mockImplementation(async (key: string) => (key.endsWith('track-1.wav') ? null : { contentLength: 10 }));
    const absent = await missing.memos.finalize(uploader, 'm1').catch((error: unknown) => error);
    expect(absent).toBeInstanceOf(BadRequestException);
    expect((absent as Error).message).toBe('error.memo.uploadMissing');
    // A refused finalize is a 400 that destroys nothing: the row and its
    // objects stay for the caller to retry.
    expect(missing.rows.has('m1')).toBe(true);
    expect(missing.prisma.memo.delete).not.toHaveBeenCalled();
    expect(missing.storage.purgeObjectVersions).not.toHaveBeenCalled();
    expect(missing.prisma.memo.updateMany).not.toHaveBeenCalled();
    expect(missing.producer.enqueue).not.toHaveBeenCalled();

    // 600 + 600 = 1200 over the 1000-byte ceiling of the spec's env.
    const tooLarge = tracksService();
    tooLarge.rows.set('m1', storedRow());
    tooLarge.storage.headObject.mockResolvedValue({ contentLength: 600 });
    const refused = await tooLarge.memos.finalize(uploader, 'm1').catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(PayloadTooLargeException);
    // Every version, not a delete marker: the bucket is versioned and the row goes.
    expect(tooLarge.storage.purgeObjectVersions.mock.calls.map(([key]) => key)).toEqual([
      'workspaces/w1/memos/m1/track-0.m4a',
      'workspaces/w1/memos/m1/track-1.wav',
      'workspaces/w1/memos/m1/source.m4a',
    ]);
    expect(tooLarge.storage.deleteObject).not.toHaveBeenCalled();
    expect(tooLarge.prisma.memo.delete).toHaveBeenCalledWith({ where: { id: 'm1' } });
    expect(tooLarge.rows.has('m1')).toBe(false);
    expect(tooLarge.producer.enqueue).not.toHaveBeenCalled();
  });

  it('offers no single stream for a tracks memo: audioAvailable false, GET audio gone', async () => {
    const { memos, rows } = tracksService();
    rows.set('m1', storedRow({ status: 'transcribed' }));
    const detail = await memos.get(uploader, 'm1');
    expect(detail.memo.audioAvailable).toBe(false);
    await expect(memos.audioUrl(uploader, 'm1')).rejects.toBeInstanceOf(GoneException);

    // A mixed file keeps its one stream.
    rows.set('m2', storedRow({ id: 'm2', status: 'transcribed', tracks: null, audioKey: 'workspaces/w1/memos/m2/source.m4a' }));
    expect((await memos.get(uploader, 'm2')).memo.audioAvailable).toBe(true);
    expect(await memos.audioUrl(uploader, 'm2')).toBe('https://get.test/audio');
  });

  it('delete purges the nominal key and every track object', async () => {
    const { memos, rows, purged } = tracksService();
    rows.set('m1', storedRow({ status: 'done' }));
    expect(await memos.remove(uploader, 'm1')).toEqual({ deleted: true });
    expect(purged).toEqual([
      'workspaces/w1/memos/m1/source.m4a',
      'workspaces/w1/memos/m1/track-0.m4a',
      'workspaces/w1/memos/m1/track-1.wav',
    ]);
    expect(rows.has('m1')).toBe(false);
  });
});

describe('MemosService speaker matches (#1416)', () => {
  const env: Record<string, unknown> = {
    MEMO_MAX_BYTES: 1000,
    MEMO_MAX_MINUTES: 60,
    TRANSCRIPTION_PROVIDER: 'openai-compatible',
    TRANSCRIPTION_BASE_URL: 'http://stt',
    PLAUD_TRANSCRIBE_MINUTES_PER_MONTH: 0,
    SPEAKER_AUTO_THRESHOLD: 1,
    SPEAKER_AUTO_MARGIN: 1,
  };
  const uploader = { userId: 'u1', isAdmin: false } as Principal;
  const project = '22222222-2222-4222-8222-222222222222';
  const transcript = [
    { i: 0, start: 0, end: 2, text: 'first', speaker: 'Ada Lovelace' },
    { i: 1, start: 2, end: 4, text: 'second', speaker: 'Guest Person' },
  ];

  const storedRow = (over: Record<string, unknown> = {}) => ({
    id: 'm1',
    workspaceId: 'w1',
    projectId: 'p1',
    createdBy: 'u1',
    title: 'Call',
    filename: 'call.m4a',
    contentType: 'audio/mp4',
    sizeBytes: 1000,
    audioKey: 'workspaces/w1/memos/m1/source.m4a',
    audioPurgedAt: null,
    durationSeconds: 60,
    language: null,
    status: 'transcribed',
    stage: null,
    error: null,
    transcript,
    type: null,
    tags: [],
    triage: null,
    triagedAt: null,
    speakers: null,
    participants: [],
    tracks: null,
    speakerMatches: [],
    summary: null,
    dropped: null,
    agentRunId: null,
    publishedAt: null,
    locale: 'en',
    source: 'upload',
    externalId: null,
    createdAt: new Date('2026-12-03T10:00:00.000Z'),
    updatedAt: new Date('2026-12-03T10:00:00.000Z'),
    ...over,
  });

  /**
   * The two reads the exact rung and the roster share: membership answers with
   * this workspace's ids, `user.findMany` honours both shapes it is asked in —
   * the verified-address lookup (`email in`) and `memberNames`' `id in`. A fake
   * that answered one shape only would let a writer resolve a name the other
   * path cannot see.
   */
  function matchesService(over: { row?: Record<string, unknown>; users?: Array<Record<string, unknown>>; memberIds?: string[] } = {}) {
    const users = over.users ?? [
      { id: 'u1', email: 'ada@example.com', displayName: 'Ada Lovelace', emailVerifiedAt: new Date('2026-01-01T00:00:00.000Z') },
      { id: 'u2', email: 'bob@example.com', displayName: 'Bob Stone', emailVerifiedAt: new Date('2026-01-01T00:00:00.000Z') },
    ];
    const memberIds = over.memberIds ?? users.map((user) => user.id as string);
    const row = storedRow(over.row);
    const updates: Array<Record<string, unknown>> = [];
    const prisma = {
      memo: {
        // Both lookups `importPlaud` and `require` make: the id (with the
        // uploader unless the caller is an admin), and the source recording's
        // identity (`workspaceId`/`createdBy`/`source`/`externalId`), which is
        // what makes the second import of one recording answer the first row.
        findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
          const same = ['id', 'workspaceId', 'createdBy', 'source', 'externalId'].every((key) => where[key] === undefined || row[key as keyof typeof row] === where[key]);
          return same ? row : null;
        }),
        update: vi.fn(async ({ data }: { where: { id: string }; data: Record<string, unknown> }) => {
          updates.push(data);
          Object.assign(row, data);
          return row;
        }),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          updates.push(data);
          Object.assign(row, data);
          return row;
        }),
        findMany: vi.fn(async () => []),
      },
      workspaceMember: {
        findMany: vi.fn(async ({ where }: { where: { workspaceId: string; userId?: { in: string[] } } }) =>
          memberIds.filter((id) => !where.userId || where.userId.in.includes(id)).map((userId) => ({ userId })),
        ),
      },
      user: {
        findMany: vi.fn(async ({ where }: { where: { email?: { in: string[] }; id?: { in: string[] } } }) => {
          if (where.id?.in) return users.filter((user) => where.id!.in.includes(user.id as string)).map(({ id, displayName }) => ({ id, displayName }));
          return users
            .filter((user) => where.email!.in.includes(user.email as string) && user.emailVerifiedAt !== null && memberIds.includes(user.id as string))
            .map(({ id, email }) => ({ id, email }));
        }),
      },
      project: { findFirst: vi.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id })) },
    };
    const storage = { purgeObjectVersions: vi.fn(async () => undefined), presignGet: vi.fn(async () => 'https://get.test/audio') };
    const permissions = { scopeFor: vi.fn(async () => ({})), requireLevel: vi.fn(async () => undefined) };
    const usage = { assertWithinBudget: vi.fn(async () => undefined) };
    const producer = { enqueue: vi.fn(async () => undefined) };
    const plaud = {
      recording: vi.fn(async () => ({ id: 'f1', name: 'call.m4a', startAt: '2026-12-03T09:00:00', durationSeconds: 60, serial: null })),
      transcript: vi.fn(async () => [
        { start: 0, end: 2, text: 'hello', speaker: 'Ada Lovelace' },
        { start: 2, end: 4, text: 'hi', speaker: 'Guest Person' },
      ]),
    };
    const config = { get: (key: string) => env[key] };
    const memos = new MemosService(
      prisma as never,
      storage as never,
      permissions as never,
      usage as never,
      producer as never,
      config as never,
      plaud as never,
    );
    return { prisma, row, updates, memos, plaud, producer };
  }

  it('re-runs the exact rung when the roster arrives after the transcript, writing both columns', async () => {
    // Bob is a member and a stored transcript label but is NOT in this PUT:
    // his row can only come from re-running the rung over the stored labels
    // and the member map, which is what makes the recomputation load-bearing.
    const stored = [...transcript, { i: 2, start: 4, end: 6, text: 'third', speaker: 'Bob Stone' }];
    const { prisma, updates, memos } = matchesService({ row: { transcript: stored } });
    await memos.saveParticipants(uploader, 'm1', [{ name: 'Ada Lovelace', email: 'ada@example.com' }]);

    const data = updates.at(-1)!;
    expect(data.participants).toEqual([
      { name: 'Ada Lovelace', email: 'ada@example.com', userId: 'u1', source: 'manual', trackKey: null },
    ]);
    // The labels were in the transcript before the roster named her; the guest's
    // label matches nobody and produces nothing.
    expect(data.speakerMatches).toEqual([
      { label: 'Ada Lovelace', userId: 'u1', confidence: null, margin: null, model: null, evidence: 'metadata', decidedAt: expect.any(String) },
      { label: 'Bob Stone', userId: 'u2', confidence: null, margin: null, model: null, evidence: 'metadata', decidedAt: expect.any(String) },
    ]);
    // The shared member read: one capped membership query, exactly `memberNames`.
    expect(prisma.workspaceMember.findMany).toHaveBeenCalledWith({ where: { workspaceId: 'w1' }, select: { userId: true }, take: 2000 });
    // `memos.speakers` is the uploader's own statement: this write never touches it.
    expect(data).not.toHaveProperty('speakers');
  });

  it('replaces its own rows on a second PUT and keeps a stored voice row', async () => {
    const voice = { label: 'Guest Person', userId: 'u2', confidence: 0.91, margin: 0.3, model: 'spkrec-ecapa', evidence: 'voice', decidedAt: '2026-12-01T00:00:00.000Z' };
    const { updates, memos } = matchesService({ row: { speakerMatches: [voice] } });

    await memos.saveParticipants(uploader, 'm1', [{ name: 'Ada Lovelace', email: 'ada@example.com' }]);
    const first = updates.at(-1)!.speakerMatches as Array<Record<string, unknown>>;
    expect(first.map((match) => [match.label, match.evidence])).toEqual([
      ['Guest Person', 'voice'],
      ['Ada Lovelace', 'metadata'],
    ]);
    await memos.saveParticipants(uploader, 'm1', [{ name: 'Ada Lovelace', email: 'ada@example.com' }]);

    const rows = updates.at(-1)!.speakerMatches as Array<Record<string, unknown>>;
    // Phase 3's row survives; the metadata row this write owns appears once.
    expect(rows.map((match) => [match.label, match.evidence])).toEqual([
      ['Guest Person', 'voice'],
      ['Ada Lovelace', 'metadata'],
    ]);
    expect(updates.at(-1)).not.toHaveProperty('speakers');
  });

  it('reads a malformed stored array as no machine answer, writing the empty state', async () => {
    const { updates, memos } = matchesService({ row: { transcript: null, speakerMatches: [{ label: 'Ada Lovelace' }] } });
    await memos.saveParticipants(uploader, 'm1', [{ name: 'Guest Person' }]);
    expect(updates.at(-1)!.speakerMatches).toEqual([]);
  });

  it('answers a "not them" choice by suppressing the machine row on the next read', async () => {
    // The row clears both lines of this block's env (1/1), so without the choice
    // the read would answer `auto` for u2 — the write is what silences it.
    const voice = { label: 'Speaker 1', userId: 'u2', confidence: 1, margin: 1, model: 'spkrec-ecapa', evidence: 'voice', decidedAt: '2026-12-01T00:00:00.000Z' };
    const { prisma, memos } = matchesService({
      row: { transcript: [{ i: 0, start: 0, end: 2, text: 'first', speaker: 'Speaker 1' }], speakerMatches: [voice] },
    });

    const speakers = await memos.matchSpeaker(uploader, 'm1', 'Speaker 1', null);

    expect(speakers).toEqual([{ label: 'Speaker 1', userId: null, source: 'confirmed', suggestedUserId: null }]);
    expect(prisma.memo.update).toHaveBeenCalledWith({ where: { id: 'm1' }, data: { speakers: { 'Speaker 1': null } } });
  });

  it('importPlaud writes the named transcript’s rows in the same insert, with no roster and no voice', async () => {
    const { prisma, updates, memos, producer } = matchesService();
    await memos.importPlaud(uploader, { workspaceId: 'w1', projectId: project, fileId: 'f1' });

    const created = updates[0]!;
    expect(created.speakerMatches).toEqual([
      { label: 'Ada Lovelace', userId: 'u1', confidence: null, margin: null, model: null, evidence: 'metadata', decidedAt: expect.any(String) },
    ]);
    // At import there is no roster: the member map is the only candidate source.
    expect(created).not.toHaveProperty('participants');
    expect(created).not.toHaveProperty('speakers');
    expect(prisma.workspaceMember.findMany).toHaveBeenCalledWith({ where: { workspaceId: 'w1' }, select: { userId: true }, take: 2000 });
    expect(producer.enqueue).toHaveBeenCalledWith('m1');
  });

  it('an already imported memo is not recomputed: the early return writes nothing', async () => {
    const { memos, updates, plaud } = matchesService();
    // The second import of one recording finds the row the first created.
    await memos.importPlaud(uploader, { workspaceId: 'w1', projectId: project, fileId: 'f1' });
    await memos.importPlaud(uploader, { workspaceId: 'w1', projectId: project, fileId: 'f1' });
    expect(updates).toHaveLength(1);
    // Plaud's own transcript is not read again for a memo that already exists.
    expect(plaud.transcript).toHaveBeenCalledTimes(1);
  });
});

describe('MemosProcessor tracks (#1415)', () => {
  const manifest = [
    { key: 'ada', participantExternalId: 'ada', audioKey: 'workspaces/w1/memos/m1/track-0.m4a' },
    { key: 'bob', participantExternalId: 'Bob', audioKey: 'workspaces/w1/memos/m1/track-1.wav' },
  ];
  const storedRow = (over: Record<string, unknown> = {}) => ({
    id: 'm1',
    workspaceId: 'w1',
    projectId: 'p1',
    createdBy: 'u1',
    title: 'Call',
    filename: 'Ada.m4a',
    contentType: 'audio/mp4',
    sizeBytes: 1000,
    audioKey: 'workspaces/w1/memos/m1/source.m4a',
    audioPurgedAt: null,
    durationSeconds: null,
    language: null,
    status: 'uploaded',
    stage: null,
    error: null,
    transcript: null,
    type: null,
    tags: [],
    triage: null,
    triagedAt: null,
    speakers: null,
    participants: [{ name: 'Ada', source: 'manual' }],
    tracks: manifest,
    summary: null,
    dropped: null,
    agentRunId: null,
    publishedAt: null,
    locale: 'en',
    source: 'upload',
    externalId: null,
    createdAt: new Date('2026-12-03T10:00:00.000Z'),
    updatedAt: new Date('2026-12-03T10:00:00.000Z'),
    ...over,
  });

  /**
   * The job's own reads: the claim is honoured on `status`, and `speech` answers
   * per track so the merge — not one fixture list — decides the order.
   */
  function processor(row: Record<string, unknown>) {
    const updates: Array<Record<string, unknown>> = [];
    const downloads: string[] = [];
    const prisma = {
      memo: {
        findUnique: vi.fn(async () => row),
        // The claim's own predicate: a memo outside these statuses is not claimed.
        updateMany: vi.fn(async ({ where }: { where: { status?: { in?: string[] } } }) => {
          if (where.status?.in && !where.status.in.includes(row.status as string)) return { count: 0 };
          return { count: 1 };
        }),
        update: vi.fn(async ({ data }: { where: { id: string }; data: Record<string, unknown> }) => {
          updates.push(data);
          return row;
        }),
      },
      // The member map the exact rung resolves a track's label against (#1416):
      // u3 is the member the roster resolved, with a display name that is not
      // the label — so a row's userId can only come from the participant.
      workspaceMember: { findMany: vi.fn(async () => [{ userId: 'u3' }]) },
      user: { findMany: vi.fn(async () => [{ id: 'u3', displayName: 'A. L.' }]) },
    };
    const storage = { downloadToFile: vi.fn(async (key: string) => void downloads.push(key)) };
    const speech = {
      provider: 'fake',
      model: 'fake-1',
      speakers: true,
      probeSeconds: vi.fn(async (path: string): Promise<number> => (path.endsWith('source-1') ? 40 : 60)),
      transcribe: vi.fn(async (request: { path: string; seconds: number; speakers: boolean; voice?: (n: number) => string }) =>
        request.path.endsWith('source-1')
          // The second track ends later than the last segment of the first
          // (14 > 12) and says another language: max end and first non-null win.
          ? { segments: [{ i: 0, start: 2, end: 14, text: 'second' }], language: 'en', costMicros: 0 }
          : {
              segments: [
                { i: 0, start: 0, end: 4, text: 'first' },
                { i: 1, start: 10, end: 12, text: 'again' },
              ],
              language: 'ru',
              costMicros: 0,
            },
      ),
    };
    const usage = { recordTranscription: vi.fn(async (_row: Record<string, unknown>) => undefined) };
    const config = { get: (key: string) => ({ MEMO_MAX_MINUTES: 1, MEMO_MAX_BYTES: 10_000, MEMO_TRIAGE_ENABLED: true })[key] };
    // The voice rung (#1404): a fake that answers no rows unless a case asks it
    // for one — the tracks path must never reach it.
    const matcher = { matches: vi.fn(async () => [] as Array<Record<string, unknown>>) };
    const runner = new MemosProcessor(
      prisma as never,
      storage as never,
      speech as never,
      usage as never,
      {} as never,
      config as never,
      {} as never,
      matcher as never,
    );
    return { prisma, storage, speech, usage, updates, downloads, runner, matcher };
  }

  it('transcribes each track on its own, labels it and merges the parts chronologically', async () => {
    const { runner, prisma, speech, usage, updates, downloads } = processor(storedRow());
    await runner.process({ data: { memoId: 'm1' } } as never);

    // The claim names the statuses it takes, and a memo outside them is not transcribed.
    expect(prisma.memo.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'm1', status: { in: ['uploaded', 'failed'] } }) }),
    );
    // Each track is its own download and its own call: no diarization inside one.
    expect(downloads).toEqual(['workspaces/w1/memos/m1/track-0.m4a', 'workspaces/w1/memos/m1/track-1.wav']);
    expect(speech.transcribe).toHaveBeenCalledTimes(2);
    expect(speech.transcribe.mock.calls.map(([request]) => [request.path, request.seconds, request.speakers])).toEqual([
      [expect.stringContaining('source-0'), 60, false],
      [expect.stringContaining('source-1'), 40, false],
    ]);
    // The participant's own name, then the key when nobody matches that id.
    const stored = updates.find((data) => data.status === 'transcribed')!;
    expect(stored.transcript).toEqual([
      { i: 0, start: 0, end: 4, text: 'first', speaker: 'Ada' },
      { i: 1, start: 2, end: 14, text: 'second', speaker: 'bob' },
      { i: 2, start: 10, end: 12, text: 'again', speaker: 'Ada' },
    ]);
    // The largest end (14), not the last segment's (12) and not the sum of the
    // tracks; the first track that says decides the language ('ru', not 'en').
    expect(stored.durationSeconds).toBe(14);
    expect(stored.language).toBe('ru');
    // The usage row bills every second of track audio, so a later failure still records the earlier tracks.
    expect(usage.recordTranscription).toHaveBeenCalledWith(expect.objectContaining({ audioSeconds: 100, ok: true }));
  });

  it('writes the manifest’s exact rows in the transcript update (#1416), and never runs the matcher', async () => {
    // The roster already resolved Ada to u3, whose display name is not the
    // label: only the participant's own `userId` can produce this match.
    const { runner, updates, matcher } = processor(storedRow({ participants: [{ name: 'Ada', source: 'manual', userId: 'u3' }] }));
    await runner.process({ data: { memoId: 'm1' } } as never);

    const stored = updates.find((data) => data.status === 'transcribed')!;
    expect(stored.speakerMatches).toEqual([
      { label: 'Ada', userId: 'u3', confidence: null, margin: null, model: null, evidence: 'track', decidedAt: expect.any(String) },
    ]);
    // A tracks memo's labels are exact and its audio is N files: voice never runs there (#1563).
    expect(matcher.matches).not.toHaveBeenCalled();
  });

  it('keeps the single-file path for a mixed memo, and reaches the matcher for it', async () => {
    const { runner, speech, storage, updates, matcher } = processor(storedRow({ tracks: null }));
    const voiceRow = {
      label: 'Speaker 1',
      userId: 'u3',
      confidence: 0.4,
      margin: null,
      model: 'speechbrain/spkrec-ecapa-voxceleb',
      evidence: 'voice',
      decidedAt: '2026-12-04T00:00:00.000Z',
    };
    matcher.matches.mockResolvedValueOnce([voiceRow]);
    await runner.process({ data: { memoId: 'm1' } } as never);

    expect(storage.downloadToFile).toHaveBeenCalledWith('workspaces/w1/memos/m1/source.m4a', expect.stringContaining('source'));
    expect(speech.transcribe).toHaveBeenCalledTimes(1);
    const request = speech.transcribe.mock.calls[0]![0];
    // The server's own speaker labelling, exactly as before the manifest existed.
    expect(request.speakers).toBe(true);
    expect(request.voice!(1)).toBe('error.memo.speaker');
    const stored = updates.find((data) => data.status === 'transcribed')!;
    expect(stored).toMatchObject({ durationSeconds: 60, language: 'ru' });
    // The exact rungs run first (none here: the segments carry no speaker), and
    // the voice rows are written in the transcript's own update (#1563).
    expect(matcher.matches).toHaveBeenCalledWith({
      workspaceId: 'w1',
      file: expect.stringContaining('source'),
      segments: expect.any(Array),
      resolvedLabels: [],
      // Billed to the memo's uploader (#1565), the same id `recordTranscription` gets.
      ownerId: 'u1',
      // The audit row's target (#1577): the memo whose array will carry the rows.
      resource: { kind: 'memo', id: 'm1' },
    });
    expect(stored.speakerMatches).toEqual([voiceRow]);
    expect(stored.transcript).toEqual([
      { i: 0, start: 0, end: 4, text: 'first' },
      { i: 1, start: 10, end: 12, text: 'again' },
    ]);
  });

  it('fails the memo on a manifest it will not act on, transcribing nothing', async () => {
    const { runner, speech, prisma, updates } = processor(storedRow({ tracks: [{ key: 'ada', audioKey: 'workspaces/w2/memos/m1/track-0.m4a' }] }));
    await runner.process({ data: { memoId: 'm1' } } as never);

    expect(speech.transcribe).not.toHaveBeenCalled();
    expect(prisma.memo.updateMany).toHaveBeenCalledTimes(1);
    const failure = updates.at(-1)!;
    expect(failure).toMatchObject({ status: 'failed', stage: 'transcribing', error: 'error.memo.tracksInvalid' });
  });

  it('bills a probed track the ceiling rejects, as the single-file branch does (#793)', async () => {
    const { runner, speech, usage, updates } = processor(storedRow());
    // One minute is the ceiling; the first track alone is longer.
    speech.probeSeconds.mockResolvedValue(90);
    await runner.process({ data: { memoId: 'm1' } } as never);

    expect(speech.transcribe).not.toHaveBeenCalled();
    expect(usage.recordTranscription).toHaveBeenCalledWith(
      expect.objectContaining({ audioSeconds: 90, ok: false, error: 'error.memo.tooLong' }),
    );
    expect(updates.at(-1)).toMatchObject({ status: 'failed', stage: 'transcribing', error: 'error.memo.tooLong' });
  });
});
