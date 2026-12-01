import { createHmac } from 'node:crypto';
import { ForbiddenException, Logger, UnauthorizedException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Principal } from '../src/auth/principal.js';
import { NoteAccessService } from '../src/notes/note-access.service.js';
import { NoteSettingsService } from '../src/notes/note-settings.service.js';
import { NotesService } from '../src/notes/notes.service.js';
import { NOTE_AUDIT_JOB } from '../src/notes/notes.constants.js';
import { StorageService } from '../src/storage/storage.service.js';
import { SlackEventsController } from '../src/notes/slack/slack-events.controller.js';
import { SLACK_EVENT_HEADERS, SlackEventsService } from '../src/notes/slack/slack-events.service.js';

/**
 * #1493 (docs/features/88 § Ingestion): the Slack event door.
 *
 * The trust path is what is pinned, not the plumbing. The signature is checked
 * over the raw bytes before anything is looked up, and every failure of the
 * credential — an empty secret, a missing header, a bad signature, a stale
 * stamp — is the same 401 with the same body, while an empty signing secret
 * refuses even the `url_verification` challenge.
 *
 * A `.vtt` shared by a connected person becomes one note through the shared
 * `NotesService.create`, with Slack's file id as the ingestion key and the cues
 * as its transcript; the second delivery of the same file is a replay answered
 * with `created: false`, one row and one audit claim, and it fetches nothing. A
 * `/note` command answers an empty 200 **before** it creates, so the note lands
 * after the acknowledgement; its cap is refused in the reply and writes
 * nothing, and Slack's retry header is answered without re-running the work.
 *
 * Two fakes, at the module boundary the service actually crosses: the Slack
 * client (`fileInfo`/`download`, so no HTTP shape leaks into an assertion) and
 * the repository's `t()`, whose arguments are what carry the refusal's limit —
 * a bare unit test has no i18n service and would answer only the key.
 *
 * The fake Prisma applies the predicates the code asks with — the grant's
 * provider/method/account, the note's owner/source/externalId, the audit lease
 * — and models the table's one unique constraint, so the replay is driven by
 * the same P2002 the service translates rather than by a hand-mocked rejection.
 */
vi.mock('../src/notes/slack/slack.client.js', () => ({ fileInfo: vi.fn(), download: vi.fn() }));
vi.mock('../src/i18n/t.js', () => ({
  t: vi.fn((key: string, args?: Record<string, unknown>) => (args ? `${key}:${JSON.stringify(args)}` : key)),
}));
const { fileInfo, download } = await import('../src/notes/slack/slack.client.js');
const mockFileInfo = vi.mocked(fileInfo);
const mockDownload = vi.mocked(download);

const SECRET = 'slack-signing-secret-0123456789';
const USER = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const GONE = '99999999-9999-4999-8999-999999999999';
const TEAM = 'T1';
const SLACK_USER = 'U1';
const ACCOUNT = `${TEAM}:${SLACK_USER}`;
const FILE_ID = 'F0A1B2C3';
const VTT_URL = 'https://files.slack.com/files-pri/T1-F0A1B2C3/weekly.vtt';
const TOKEN = 'xoxp-slack-token-1';
const FILE_TIMESTAMP = 1_764_583_200;

const VTT = [
  'WEBVTT',
  '',
  '00:00:00.000 --> 00:00:02.500',
  '<v Host>Welcome everyone.',
  '',
  '00:00:03.000 --> 00:00:05.250',
  'Second line',
  'continues here.',
  '',
].join('\n');

const TEXT = ['Weekly sync', '', 'First paragraph of the transcript.', '', 'Second paragraph.'].join('\n');

const session = { userId: USER, locale: 'en', savedLocale: 'en', mode: 'session', isAdmin: false } as Principal;
const nowSeconds = () => Math.floor(Date.now() / 1000);

/** A `notes` row as Postgres would return it, built from a create's data. */
function rowOf(data: Record<string, unknown>, id: string): Record<string, unknown> {
  const at = new Date('2026-12-01T10:05:00.000Z');
  return {
    id,
    ownerId: data.ownerId,
    workspaceId: data.workspaceId ?? null,
    projectId: data.projectId ?? null,
    occurredAt: data.occurredAt ?? null,
    title: data.title,
    source: data.source,
    externalId: data.externalId ?? null,
    status: data.status,
    stage: null,
    error: null,
    transcript: data.transcript ?? null,
    language: data.language ?? null,
    participants: data.participants ?? null,
    summary: null,
    errorAnalysis: null,
    auditScope: data.auditScope ?? null,
    auditClaimedAt: null,
    auditedAt: null,
    auditSkipped: null,
    locale: data.locale,
    audioKey: data.audioKey ?? null,
    audioPurgedAt: null,
    contentType: data.contentType ?? null,
    sizeBytes: data.sizeBytes ?? 0,
    durationSeconds: data.durationSeconds ?? null,
    createdAt: at,
    updatedAt: at,
  };
}

/** The predicate a note read applies: the fixture is only returned when the `where` admits it. */
function matchesNote(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  // Fail closed: a predicate this flow does not ask with must not silently match.
  const known = new Set(['id', 'ownerId', 'source', 'externalId', 'workspaceId']);
  for (const key of Object.keys(where)) if (!known.has(key)) throw new Error(`matchesNote does not model where.${key}`);
  if (where.id !== undefined && row.id !== where.id) return false;
  if (where.ownerId !== undefined && row.ownerId !== where.ownerId) return false;
  if (where.source !== undefined && row.source !== where.source) return false;
  if (where.externalId !== undefined && row.externalId !== where.externalId) return false;
  const workspace = where.workspaceId;
  if (workspace === null && row.workspaceId !== null) return false;
  if (typeof workspace === 'string' && row.workspaceId !== workspace) return false;
  if (workspace && typeof workspace === 'object') {
    const inside = (workspace as { in?: string[] }).in ?? [];
    if (!inside.includes(row.workspaceId as string)) return false;
  }
  return true;
}

/** A P2002 as Prisma raises it on `notes`' one unique constraint. */
const duplicate = () =>
  new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the fields: (`owner_id`,`source`,`external_id`)', {
    code: 'P2002',
    clientVersion: 'test',
    meta: { target: 'notes_owner_id_source_external_id_key' },
  });

type Row = Record<string, unknown>;
type Cred = { id: string; userId: string; provider: string; method: string; accountId: string | null; createdAt: Date };

function fakePrisma() {
  const credentials: Cred[] = [];
  const notes: Row[] = [];
  const jobs: Row[] = [];
  // One box the spec and the create share: a case stages a race by filling it.
  const hooks: { raceBeforeCreate: null | (() => void) } = { raceBeforeCreate: null };
  const prisma = {
    credential: {
      findFirst: vi.fn(async ({ where, orderBy }: { where: Partial<Cred>; orderBy?: { createdAt?: 'asc' | 'desc' } }) => {
        const rows = credentials.filter(
          (row) =>
            (where.id === undefined || row.id === where.id) &&
            (where.userId === undefined || row.userId === where.userId) &&
            (where.provider === undefined || row.provider === where.provider) &&
            (where.method === undefined || row.method === where.method) &&
            (where.accountId === undefined || row.accountId === where.accountId),
        );
        // The direction comes from the call, not from the fixture's order.
        const direction = orderBy?.createdAt === 'desc' ? -1 : 1;
        rows.sort((a, b) => direction * (a.createdAt.getTime() - b.createdAt.getTime()));
        return rows[0] ? { userId: rows[0].userId } : null;
      }),
    },
    note: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        // A case can stage the other delivery's row landing between this create's
        // pre-read and its insert — the only way to reach `createOrReplay`'s catch.
        hooks.raceBeforeCreate?.();
        hooks.raceBeforeCreate = null;
        // The table's one unique constraint, modelled rather than hand-mocked.
        const clash =
          data.externalId != null &&
          notes.some((row) => row.ownerId === data.ownerId && row.source === data.source && row.externalId === data.externalId);
        if (clash) throw duplicate();
        const row = rowOf(data, `n${notes.length + 1}`);
        notes.push(row);
        return row;
      }),
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => notes.find((row) => matchesNote(row, where)) ?? null),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const at = notes.findIndex((row) => row.id === where.id);
        if (at < 0) throw new Error(`update for an unknown note ${where.id}`);
        notes[at] = { ...notes[at], ...data };
        return notes[at];
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        // The one guarded move this flow makes: the audit claim's lease (`id` + `OR`).
        const supported = new Set(['id', 'status', 'OR']);
        for (const key of Object.keys(where)) if (!supported.has(key)) throw new Error(`updateMany does not model where.${key}`);
        const at = notes.findIndex((row) => {
          if (where.id !== undefined && row.id !== where.id) return false;
          if (where.status !== undefined && row.status !== where.status) return false;
          const or = where.OR as Array<{ auditClaimedAt: null | { lt: Date } }> | undefined;
          if (!or) return true;
          return or.some((clause) =>
            clause.auditClaimedAt === null
              ? row.auditClaimedAt === null
              : row.auditClaimedAt instanceof Date && (row.auditClaimedAt as Date) < clause.auditClaimedAt.lt,
          );
        });
        if (at < 0) return { count: 0 };
        notes[at] = { ...notes[at], ...data };
        return { count: 1 };
      }),
    },
    noteJob: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `job-${jobs.length + 1}`, status: 'queued', ...data };
        jobs.push(row);
        return row;
      }),
    },
    noteReference: {
      findMany: vi.fn().mockResolvedValue([]),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    noteSettings: { findUnique: vi.fn(async () => ({ enabled: true })) },
    // Every owner has a locale here; the disabled-account refusal is the
    // `principalFor` seam below throwing, which is what `identityOf` catches.
    user: { findUnique: vi.fn(async () => ({ locale: 'en' })) },
    project: { findUnique: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]) },
    document: { findMany: vi.fn().mockResolvedValue([]) },
    documentBranch: { findMany: vi.fn().mockResolvedValue([]) },
    workspaceMember: { findMany: vi.fn().mockResolvedValue([]) },
    agentRun: { findFirst: vi.fn().mockResolvedValue(null) },
  };
  return {
    ...prisma,
    $transaction: vi.fn(async (fn: (tx: typeof prisma) => unknown) => fn(prisma)),
    __credentials: credentials,
    __notes: notes,
    __jobs: jobs,
    /** Fill `raceBeforeCreate` to stage a row landing at the next `note.create`. */
    __hooks: hooks,
  };
}

function harness(env: Record<string, unknown> = {}) {
  const prisma = fakePrisma();
  const values: Record<string, unknown> = {
    NOTES_ENABLED: true,
    SLACK_SIGNING_SECRET: SECRET,
    FETCH_MAX_BYTES: 10_485_760,
    MEMO_MAX_BYTES: 1_000_000,
    MEMO_MAX_MINUTES: 60,
    WEB_BASE_URL: 'https://kb.test/',
    SETTINGS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    ...env,
  };
  const config = { get: (key: string) => values[key] };
  const access = new NoteAccessService(prisma as never);
  const settings = new NoteSettingsService(prisma as never, config as never);
  const roles = {
    requireRole: vi.fn().mockResolvedValue(undefined),
    principalFor: vi.fn(async (userId: string, locale: string) => {
      if (userId !== USER && userId !== OTHER) throw new ForbiddenException('run owner unavailable');
      return { ...session, userId, locale } as Principal;
    }),
  };
  const permissions = { scopeFor: vi.fn().mockResolvedValue({ bypass: true, guest: false, denied: new Set() }) };
  const storage = {
    noteObjectKey: StorageService.prototype.noteObjectKey,
    presignPut: vi.fn(async (key: string) => `https://bucket.test/put?key=${encodeURIComponent(key)}`),
    presignGet: vi.fn().mockResolvedValue('https://bucket.test/get'),
    headObject: vi.fn().mockResolvedValue(null),
    deleteObject: vi.fn().mockResolvedValue(undefined),
    purgeObjectVersions: vi.fn().mockResolvedValue(undefined),
  };
  const producer = { enqueue: vi.fn().mockResolvedValue(undefined) };
  const indexer = { indexNote: vi.fn(async (_id: string) => undefined), deleteNote: vi.fn(async (_id: string) => undefined) };
  const notes = new NotesService(
    prisma as never,
    access,
    settings,
    roles as never,
    permissions as never,
    storage as never,
    producer as never,
    config as never,
    indexer as never,
  );
  const oauth = { tokenFor: vi.fn(async (_userId: string, _rejected?: string) => TOKEN as string | null) };
  const events = new SlackEventsService(config as never, prisma as never, notes, settings, oauth as never);
  const controller = new SlackEventsController(events);
  return { prisma, notes, settings, roles, producer, indexer, oauth, events, controller, storage };
}

/** One delivery's headers, signed exactly as Slack signs: `v0=<hex>` over `v0:<stamp>:<body>`. */
function signed(body: string, opts: { secret?: string; timestamp?: number } = {}) {
  const timestamp = opts.timestamp ?? nowSeconds();
  return {
    [SLACK_EVENT_HEADERS.timestamp]: String(timestamp),
    [SLACK_EVENT_HEADERS.signature]: `v0=${createHmac('sha256', opts.secret ?? SECRET).update(`v0:${timestamp}:${body}`).digest('hex')}`,
  };
}

type Harness = ReturnType<typeof harness>;

/** The Events API envelope around a `file_shared` event, with the fields under test defaulted. */
function shared(event: Record<string, unknown> = {}, envelope: Record<string, unknown> = {}) {
  return {
    type: 'event_callback',
    team_id: TEAM,
    api_app_id: 'A1',
    event_id: 'Ev1',
    event_time: FILE_TIMESTAMP,
    event: { type: 'file_shared', file_id: FILE_ID, file: { id: FILE_ID }, user_id: SLACK_USER, channel_id: 'C1', event_ts: '1.1', ...event },
    ...envelope,
  };
}

/** A slash command's urlencoded body, the shape Express hands the handler as `req.body`. */
function commandBody(text: string, over: Record<string, string> = {}) {
  return new URLSearchParams({ command: '/note', text, team_id: TEAM, user_id: SLACK_USER, channel_id: 'C1', ...over }).toString();
}

async function receive(
  h: Harness,
  body: unknown,
  opts: { secret?: string; timestamp?: number; headers?: Record<string, string>; raw?: string } = {},
): Promise<Awaited<ReturnType<SlackEventsService['receive']>>> {
  const text = opts.raw ?? (typeof body === 'string' ? body : JSON.stringify(body));
  const headers = { ...signed(text, opts), ...opts.headers };
  // Exactly what `req.body` holds: Express parses a urlencoded command into an object of strings.
  const parsed = typeof body === 'string' ? Object.fromEntries(new URLSearchParams(body)) : body;
  return h.events.receive(headers, Buffer.from(text), parsed);
}

/** The one 401 compared body and status, never class alone. */
async function unauthorized(call: () => Promise<unknown>): Promise<{ status: number; body: unknown }> {
  const error = await call().catch((e: unknown) => e);
  expect(error).toBeInstanceOf(UnauthorizedException);
  const refused = error as UnauthorizedException;
  return { status: refused.getStatus(), body: refused.getResponse() };
}

/** A connected sharer whose grant names Slack's team:user pair. */
function connect(h: Harness, over: Partial<Cred> = {}) {
  h.prisma.__credentials.push({
    id: 'cred-1',
    userId: USER,
    provider: 'slack',
    method: 'oauth',
    accountId: ACCOUNT,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    ...over,
  });
}

/** `files.info` for one shared file; the caller may override any field, or answer a refusal. */
function fileAnswer(file: Record<string, unknown> = {}, ok = true) {
  mockFileInfo.mockResolvedValue({
    ok,
    file: { id: FILE_ID, name: 'Weekly sync.vtt', filetype: 'vtt', timestamp: FILE_TIMESTAMP, url_private_download: VTT_URL, permalink: 'https://acme.slack.com/files/U1/F0A1B2C3', ...file },
  });
}

/** The download answering `text` (or a status), recorded by the mock's own call list. */
function serve(text = VTT, status = 200) {
  mockDownload.mockImplementation(async () => ({ status, bytes: status === 200 ? new TextEncoder().encode(text) : null, overCap: false }));
}

beforeEach(() => {
  mockFileInfo.mockReset();
  mockDownload.mockReset();
  serve();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the Slack event door (#1493)', () => {
  it('answers the url_verification challenge and stores nothing', async () => {
    const h = harness();
    connect(h);

    const answer = await receive(h, { type: 'url_verification', challenge: 'challenge-1', token: 'legacy' });

    expect(answer).toEqual({ status: 200, body: { challenge: 'challenge-1' } });
    // Nothing was dispatched: no grant read, no file, no note, no job.
    expect(h.prisma.credential.findFirst).not.toHaveBeenCalled();
    expect(mockFileInfo).not.toHaveBeenCalled();
    expect(mockDownload).not.toHaveBeenCalled();
    expect(h.prisma.note.create).not.toHaveBeenCalled();
    expect(h.prisma.noteJob.create).not.toHaveBeenCalled();
    expect(h.prisma.note.updateMany).not.toHaveBeenCalled();
    expect(h.producer.enqueue).not.toHaveBeenCalled();
  });

  it('a wrong signature, a missing header, a stale stamp and an empty secret are one 401 with one body — the challenge included', async () => {
    const withHost = () => {
      const h = harness();
      connect(h);
      return h;
    };

    const wrong = withHost();
    const wrongAnswer = await unauthorized(() => receive(wrong, shared(), { secret: 'not-the-secret' }));

    const missingSignature = withHost();
    const missingAnswer = await unauthorized(() => receive(missingSignature, shared(), { headers: { [SLACK_EVENT_HEADERS.signature]: '' } }));

    const missingStamp = withHost();
    const missingStampAnswer = await unauthorized(() => receive(missingStamp, shared(), { headers: { [SLACK_EVENT_HEADERS.timestamp]: '' } }));

    // Ten minutes old: outside Slack's five-minute replay window.
    const stale = withHost();
    const staleAnswer = await unauthorized(() => receive(stale, shared(), { timestamp: nowSeconds() - 600 }));

    const unconfigured = (() => {
      const h = harness({ SLACK_SIGNING_SECRET: '' });
      connect(h);
      return h;
    })();
    // An empty signing secret is the off switch: the handshake is refused too —
    // and the delivery is signed with that empty secret, so only the guard can
    // be what refuses it (a signature under '' would otherwise verify).
    const unconfiguredAnswer = await unauthorized(() =>
      receive(unconfigured, { type: 'url_verification', challenge: 'c1' }, { secret: '' }),
    );

    expect(wrongAnswer.status).toBe(401);
    for (const answer of [missingAnswer, missingStampAnswer, staleAnswer, unconfiguredAnswer]) expect(answer).toEqual(wrongAnswer);

    // The refusals sit beside an otherwise admissible delivery: the same
    // fixture, with a good signature, does create one note.
    const admissible = withHost();
    fileAnswer();
    serve();
    const accepted = await receive(admissible, shared());
    expect(accepted.body).toMatchObject({ noteId: 'n1', created: true });

    // And no refusal reached even the grant lookup, let alone a write. The twin
    // above used the client fake; its calls are cleared so the loop reads only
    // what the refusals did.
    mockFileInfo.mockClear();
    mockDownload.mockClear();
    for (const h of [wrong, missingSignature, missingStamp, stale, unconfigured]) {
      expect(h.prisma.credential.findFirst).not.toHaveBeenCalled();
      expect(mockFileInfo).not.toHaveBeenCalled();
      expect(h.prisma.note.create).not.toHaveBeenCalled();
      expect(h.prisma.noteJob.create).not.toHaveBeenCalled();
      expect(h.prisma.note.updateMany).not.toHaveBeenCalled();
      expect(h.producer.enqueue).not.toHaveBeenCalled();
    }
  });

  it('a .vtt shared by a connected person becomes one note with Slack’s file id, its cues and one audit claim', async () => {
    const h = harness();
    connect(h);
    fileAnswer();

    const answer = await receive(h, shared());

    expect(answer).toEqual({ status: 200, body: { noteId: 'n1', created: true } });
    expect(mockFileInfo).toHaveBeenCalledTimes(1);
    expect(mockFileInfo.mock.calls[0]![0]).toBe(TOKEN);
    expect(mockFileInfo.mock.calls[0]![1]).toBe(FILE_ID);
    // The download is the private URL with the grant's bearer, not a tokenised link.
    expect(mockDownload).toHaveBeenCalledTimes(1);
    expect(mockDownload.mock.calls[0]![0]).toBe(VTT_URL);
    expect(mockDownload.mock.calls[0]![1]).toBe(TOKEN);

    expect(h.prisma.note.create).toHaveBeenCalledTimes(1);
    const data = h.prisma.note.create.mock.calls[0]![0].data as Record<string, unknown>;
    expect(data).toMatchObject({ ownerId: USER, source: 'slack', externalId: FILE_ID, title: 'Weekly sync', status: 'indexing' });
    expect(data).not.toHaveProperty('participants');
    expect(data).not.toHaveProperty('language');
    expect((data.occurredAt as Date).toISOString()).toBe(new Date(FILE_TIMESTAMP * 1000).toISOString());
    expect(data.transcript).toEqual([
      { i: 0, start: 0, end: 2.5, text: 'Welcome everyone.', speaker: 'Host' },
      { i: 1, start: 3, end: 5.25, text: 'Second line continues here.' },
    ]);
    // The create the shared door calls flips its own row to `ready`; the fake's
    // update landed, so the assertion is about the table, not the call count.
    expect(h.prisma.__notes[0]!.status).toBe('ready');
    expect(h.indexer.indexNote).toHaveBeenCalledWith('n1');

    // One audit claim: the lease, the queued row and the enqueue.
    expect(h.prisma.note.updateMany).toHaveBeenCalledTimes(1);
    expect(h.prisma.noteJob.create).toHaveBeenCalledTimes(1);
    expect(h.prisma.noteJob.create.mock.calls[0]![0].data).toEqual({ noteId: 'n1', type: NOTE_AUDIT_JOB });
    expect(h.producer.enqueue).toHaveBeenCalledWith('job-1', 'n1', NOTE_AUDIT_JOB);
    // The lease is the claim's own write, not just a call: a `updateMany` with no
    // `auditClaimedAt` would leave the note claimable a second time.
    expect(h.prisma.__notes[0]!.auditClaimedAt).toBeInstanceOf(Date);
  });

  it('the same file shared twice answers the first note’s id with created:false, one row and one claim, and fetches nothing again', async () => {
    const h = harness();
    connect(h);
    fileAnswer();

    const first = await receive(h, shared());
    // A stranger's note with the same file id, first in the table: the owner
    // predicate is what must keep it out of the replay's answer.
    h.prisma.__notes.unshift({ id: 'n-theirs', ownerId: OTHER, source: 'slack', externalId: FILE_ID, workspaceId: null });
    const second = await receive(h, shared());

    expect(first.body).toEqual({ noteId: 'n1', created: true });
    expect(second).toEqual({ status: 200, body: { noteId: 'n1', created: false } });
    expect(h.prisma.__notes.filter((row) => row.ownerId === USER)).toHaveLength(1);
    expect(h.prisma.note.create).toHaveBeenCalledTimes(1);
    // A replay is answered before any HTTP: the metadata and the bytes are fetched once.
    expect(mockFileInfo).toHaveBeenCalledTimes(1);
    expect(mockDownload).toHaveBeenCalledTimes(1);
    expect(h.prisma.note.updateMany).toHaveBeenCalledTimes(1);
    expect(h.prisma.noteJob.create).toHaveBeenCalledTimes(1);
    expect(h.producer.enqueue).toHaveBeenCalledTimes(1);
  });

  it('a create that loses the race to a second delivery answers the winner’s id and writes no second row', async () => {
    const h = harness();
    connect(h);
    fileAnswer();
    // The staged race: this delivery's pre-read ran before the other copy's row
    // landed, so the create itself meets the unique key and `createOrReplay` has
    // to translate the P2002 into the first note's id.
    h.prisma.__hooks.raceBeforeCreate = () => {
      h.prisma.__notes.push({ id: 'n-race', ownerId: USER, source: 'slack', externalId: FILE_ID, workspaceId: null });
    };

    const answer = await receive(h, shared());

    expect(answer).toEqual({ status: 200, body: { noteId: 'n-race', created: false } });
    expect(h.prisma.__notes).toHaveLength(1);
    expect(h.prisma.note.create).toHaveBeenCalledTimes(1);
    // A replay claims nothing: the winner already owns the audit.
    expect(h.prisma.noteJob.create).not.toHaveBeenCalled();
    expect(h.prisma.note.updateMany).not.toHaveBeenCalled();
    expect(h.producer.enqueue).not.toHaveBeenCalled();
  });

  it('a .txt file splits into segments without timings, and a file that is not a transcript is ignored', async () => {
    const text = harness();
    connect(text);
    fileAnswer({ name: 'standup.txt', filetype: 'text' });
    serve(TEXT);

    const answer = await receive(text, shared());
    expect(answer.body).toMatchObject({ noteId: 'n1', created: true });
    const data = text.prisma.note.create.mock.calls[0]![0].data as Record<string, unknown>;
    // Paragraphs on blank lines, no timings and no speaker: the source names none,
    // and a zero-length cue is honest where an invented timeline would not be.
    expect(data.transcript).toEqual([
      { i: 0, start: 0, end: 0, text: 'Weekly sync' },
      { i: 1, start: 0, end: 0, text: 'First paragraph of the transcript.' },
      { i: 2, start: 0, end: 0, text: 'Second paragraph.' },
    ]);

    // A shared video (or PDF, or image) is answered 200 and left alone: this
    // adapter fetches no media, and Slack exposes no audio for a file share.
    const video = harness();
    connect(video);
    fileAnswer({ name: 'recording.mp4', filetype: 'mp4' });
    mockDownload.mockClear();
    expect(await receive(video, shared())).toEqual({ status: 200, body: null });
    expect(mockDownload).not.toHaveBeenCalled();
    expect(video.prisma.note.create).not.toHaveBeenCalled();
    expect(video.prisma.noteJob.create).not.toHaveBeenCalled();
  });

  it('a share from a person with no grant, a disabled holder and a switched-off owner are 200 with nothing', async () => {
    // (a) A grant exists, but for another Slack account — and another feature's
    // credential names this pair. The accountId and provider predicates are what
    // keep the delivery from landing on someone's note.
    const unconnected = harness();
    connect(unconnected, { accountId: 'T2:U2' });
    connect(unconnected, { id: 'cred-plaud', provider: 'plaud', accountId: ACCOUNT });
    expect(await receive(unconnected, shared())).toEqual({ status: 200, body: null });
    expect(mockFileInfo).not.toHaveBeenCalled();

    // (b) The grant's owner has no available users row (deleted or disabled).
    const disabled = harness();
    connect(disabled, { userId: GONE });
    expect(await receive(disabled, shared())).toEqual({ status: 200, body: null });

    // (c) The owner's own notes switch is off.
    const switchedOff = harness();
    connect(switchedOff);
    switchedOff.prisma.noteSettings.findUnique.mockResolvedValue({ enabled: false });
    expect(await receive(switchedOff, shared())).toEqual({ status: 200, body: null });
    expect(mockFileInfo).not.toHaveBeenCalled();

    for (const h of [unconnected, disabled, switchedOff]) {
      expect(h.prisma.note.create).not.toHaveBeenCalled();
      expect(h.prisma.noteJob.create).not.toHaveBeenCalled();
      expect(h.prisma.note.updateMany).not.toHaveBeenCalled();
      expect(h.producer.enqueue).not.toHaveBeenCalled();
    }
  });

  it('a file Slack will not serve, a body over the cap and a transcript with no text write nothing', async () => {
    // (a) files.info refuses: nothing is downloaded and no row appears.
    const unreadable = harness();
    connect(unreadable);
    mockFileInfo.mockResolvedValue({ ok: false, file: undefined });
    expect(await receive(unreadable, shared())).toEqual({ status: 200, body: null });
    expect(mockDownload).not.toHaveBeenCalled();

    // (b) A download over FETCH_MAX_BYTES is refused even when it handed back its
    // partial bytes: only the `overCap` check stands between them and a note.
    const overCap = harness({ FETCH_MAX_BYTES: 64 });
    connect(overCap);
    fileAnswer();
    mockDownload.mockResolvedValue({ status: 200, bytes: new TextEncoder().encode(VTT), overCap: true });
    expect(await receive(overCap, shared())).toEqual({ status: 200, body: null });
    // The ceiling the service read is the one it handed the fetch.
    expect(mockDownload.mock.calls[0]![2]).toBe(64);

    // (c) A file that parses to no cues is the accepted-nothing answer.
    const empty = harness();
    connect(empty);
    fileAnswer();
    serve('WEBVTT\n\nNOTE nothing to transcribe\n');
    expect(await receive(empty, shared())).toEqual({ status: 200, body: null });

    for (const h of [unreadable, overCap, empty]) {
      expect(h.prisma.note.create).not.toHaveBeenCalled();
      expect(h.prisma.noteJob.create).not.toHaveBeenCalled();
      expect(h.prisma.note.updateMany).not.toHaveBeenCalled();
      expect(h.producer.enqueue).not.toHaveBeenCalled();
    }
  });

  it('a download’s 401 refreshes once through tokenFor(ownerId, refused), and a second 401 writes nothing', async () => {
    // (a) The stored token is refused and handed back once: the grant's refresh.
    const stored = harness();
    connect(stored);
    fileAnswer();
    // The grant answers its stored token until that token is handed back as
    // refused, then it answers the refreshed one.
    stored.oauth.tokenFor.mockImplementation(async (_id: string, rejected?: string) => (rejected ? 'xoxp-slack-token-2' : TOKEN));
    mockDownload
      .mockResolvedValueOnce({ status: 401, bytes: null, overCap: false })
      .mockImplementationOnce(async () => ({ status: 200, bytes: new TextEncoder().encode(VTT), overCap: false }));

    const refreshed = await receive(stored, shared());
    expect(refreshed.body).toEqual({ noteId: 'n1', created: true });
    // Three asks: the metadata read, the download, then the one refresh with the refused token.
    expect(stored.oauth.tokenFor.mock.calls).toEqual([[USER], [USER], [USER, TOKEN]]);
    expect(mockDownload.mock.calls.map((call) => call[1])).toEqual([TOKEN, 'xoxp-slack-token-2']);

    // (b) A second 401 is the accepted-nothing answer: no note, no job, no claim.
    const refused = harness();
    connect(refused);
    fileAnswer();
    refused.oauth.tokenFor.mockImplementation(async (_id: string, rejected?: string) => (rejected ? 'xoxp-slack-token-2' : TOKEN));
    serve('', 401);
    expect(await receive(refused, shared())).toEqual({ status: 200, body: null });
    expect(refused.oauth.tokenFor).toHaveBeenCalledTimes(3);
    expect(refused.prisma.note.create).not.toHaveBeenCalled();
    expect(refused.prisma.noteJob.create).not.toHaveBeenCalled();
    expect(refused.producer.enqueue).not.toHaveBeenCalled();
  });
});

describe('the Slack slash command (#1493)', () => {
  it('answers an empty 200 and creates one note with no source id and the first line as its title', async () => {
    const h = harness();
    connect(h);

    const answer = await receive(h, commandBody(TEXT));

    // Slack's acknowledgement: 200 with nothing, before the note exists.
    expect(answer).toEqual({ status: 200, body: null });
    await vi.waitFor(() => expect(h.prisma.note.create).toHaveBeenCalledTimes(1));

    const data = h.prisma.note.create.mock.calls[0]![0].data as Record<string, unknown>;
    expect(data).toMatchObject({ ownerId: USER, source: 'slack', externalId: null, title: 'Weekly sync', status: 'indexing' });
    expect(data).not.toHaveProperty('occurredAt');
    expect(data).not.toHaveProperty('participants');
    expect(data.transcript).toEqual([
      { i: 0, start: 0, end: 0, text: 'Weekly sync' },
      { i: 1, start: 0, end: 0, text: 'First paragraph of the transcript.' },
      { i: 2, start: 0, end: 0, text: 'Second paragraph.' },
    ]);
    // The note is audited: a transcript note starts `ready` and nothing else would read it.
    expect(h.prisma.note.updateMany).toHaveBeenCalledTimes(1);
    expect(h.prisma.noteJob.create).toHaveBeenCalledTimes(1);
    expect(h.producer.enqueue).toHaveBeenCalledWith('job-1', 'n1', NOTE_AUDIT_JOB);
  });

  it('two identical commands with no retry header are two notes — the honest consequence of having no source id', async () => {
    const h = harness();
    connect(h);

    expect(await receive(h, commandBody('One short transcript.'))).toEqual({ status: 200, body: null });
    await vi.waitFor(() => expect(h.prisma.note.create).toHaveBeenCalledTimes(1));
    expect(await receive(h, commandBody('One short transcript.'))).toEqual({ status: 200, body: null });
    await vi.waitFor(() => expect(h.prisma.note.create).toHaveBeenCalledTimes(2));

    // `externalId` is null, so Postgres treats the two rows as distinct: there is
    // no source record to dedupe on, and inventing one would be a lie.
    expect(h.prisma.__notes).toHaveLength(2);
    expect(h.prisma.__notes.map((row) => row.externalId)).toEqual([null, null]);
  });

  it('a Slack retry of a command is answered 200 and writes no second note', async () => {
    const h = harness();
    connect(h);
    const body = commandBody('A transcript that lands once.');

    expect(await receive(h, body)).toEqual({ status: 200, body: null });
    await vi.waitFor(() => expect(h.prisma.note.create).toHaveBeenCalledTimes(1));

    const retry = await receive(h, body, { headers: { [SLACK_EVENT_HEADERS.retry]: '1' } });
    expect(retry).toEqual({ status: 200, body: null });
    // The command path creates without awaiting its answer, so give a create that
    // should never happen a turn to land before counting: an assertion made in
    // the same microtask would read the retry as safe whatever the guard does.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.prisma.note.create).toHaveBeenCalledTimes(1);
    expect(h.prisma.__notes).toHaveLength(1);
  });

  it('a 4 000-character command is refused in the reply with the limit, and no note is even attempted', async () => {
    const h = harness();
    connect(h);

    const answer = await receive(h, commandBody('word '.repeat(800)));

    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      response_type: 'ephemeral',
      text: 'validation.maxLength:{"property":"transcript","n":3000}',
    });
    // A turn for the unawaited path: a refused text must schedule no create at all.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.prisma.note.create).not.toHaveBeenCalled();
    expect(h.prisma.__notes).toHaveLength(0);
    expect(h.prisma.noteJob.create).not.toHaveBeenCalled();
    // The cap is checked before the identity is read: a refused text costs no lookup.
    expect(h.prisma.credential.findFirst).not.toHaveBeenCalled();
  });

  it('a command from a person nobody connected, a disabled holder or a switched-off owner writes nothing', async () => {
    const unconnected = harness();
    connect(unconnected, { accountId: 'T2:U2' });
    expect(await receive(unconnected, commandBody('hello'))).toEqual({ status: 200, body: null });

    const disabled = harness();
    connect(disabled, { userId: GONE });
    expect(await receive(disabled, commandBody('hello'))).toEqual({ status: 200, body: null });

    const switchedOff = harness();
    connect(switchedOff);
    switchedOff.prisma.noteSettings.findUnique.mockResolvedValue({ enabled: false });
    expect(await receive(switchedOff, commandBody('hello'))).toEqual({ status: 200, body: null });

    // The refusals are the unawaited path's, so give them a turn to (not) write.
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const h of [unconnected, disabled, switchedOff]) {
      expect(h.prisma.note.create).not.toHaveBeenCalled();
      expect(h.prisma.noteJob.create).not.toHaveBeenCalled();
      expect(h.producer.enqueue).not.toHaveBeenCalled();
    }
  });

  it('a failed create is logged, never thrown out of the answered delivery', async () => {
    const h = harness();
    connect(h);
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    h.prisma.note.create.mockRejectedValueOnce(new Error('database is down'));

    expect(await receive(h, commandBody('a transcript that cannot be stored'))).toEqual({ status: 200, body: null });
    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    // The line names nothing from Slack: no token, no URL, no payload value.
    expect(error.mock.calls.flat().join('\n')).toContain('the note was not created');
    expect(h.prisma.__notes).toHaveLength(0);
  });

  it('a delivery that is neither a command nor an event is accepted and ignored', async () => {
    const h = harness();
    connect(h);

    expect(await receive(h, { type: 'event_callback', event: { type: 'app_mention' } })).toEqual({ status: 200, body: null });
    expect(await receive(h, { type: 'app_rate_limited' })).toEqual({ status: 200, body: null });
    expect(h.prisma.note.create).not.toHaveBeenCalled();
  });
});

describe('the Slack route and its leaks (#1493)', () => {
  it('reads req.rawBody and req.body and writes the status and body the service answers', async () => {
    const h = harness();
    const text = JSON.stringify({ type: 'url_verification', challenge: 'challenge-1' });
    const res = { status: vi.fn(), json: vi.fn(), end: vi.fn() };
    res.status.mockReturnValue(res);
    res.json.mockReturnValue(res);
    res.end.mockReturnValue(res);

    await h.controller.receive(signed(text), { rawBody: Buffer.from(text), body: JSON.parse(text) } as never, res as never);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ challenge: 'challenge-1' });

    // A command's acknowledgement is an empty 200: no body at all, which is what
    // Slack documents, and `json({})` would be a different answer.
    connect(h);
    const form = commandBody('a short transcript');
    res.status.mockClear();
    res.json.mockClear();
    await h.controller.receive(signed(form), { rawBody: Buffer.from(form), body: Object.fromEntries(new URLSearchParams(form)) } as never, res as never);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).not.toHaveBeenCalled();
    expect(res.end).toHaveBeenCalled();
    await vi.waitFor(() => expect(h.prisma.note.create).toHaveBeenCalledTimes(1));
  });

  it('no response, stored row, job or log line carries the token, the download URL or the permalink', async () => {
    const h = harness();
    connect(h);
    fileAnswer();
    serve();
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    // One accepted-nothing delivery first, so the log half is checked against a
    // line the service actually wrote, then a created note.
    mockFileInfo.mockResolvedValueOnce({ ok: false, file: undefined });
    await receive(h, shared());
    const answer = await receive(h, shared());
    expect(h.prisma.note.create).toHaveBeenCalledTimes(1);
    expect(h.prisma.noteJob.create).toHaveBeenCalledTimes(1);
    expect(h.producer.enqueue).toHaveBeenCalledTimes(1);

    const leaks = [TOKEN, SECRET, VTT_URL, 'https://acme.slack.com/files/U1/F0A1B2C3'];
    const answerText = JSON.stringify(answer);
    const storedText = JSON.stringify(h.prisma.note.create.mock.calls[0]![0].data);
    const jobText = JSON.stringify([h.prisma.noteJob.create.mock.calls, h.producer.enqueue.mock.calls]);
    const logText = [...warn.mock.calls, ...log.mock.calls, ...error.mock.calls].flat().join('\n');
    for (const leak of leaks) {
      expect(answerText).not.toContain(leak);
      expect(storedText).not.toContain(leak);
      expect(jobText).not.toContain(leak);
      expect(logText).not.toContain(leak);
    }
    // The note keeps its own key and the text, and nothing Slack named privately.
    expect(storedText).toContain(FILE_ID);
    // Sanity: the log was actually observed, so an empty call list cannot make
    // the sweep vacuous.
    expect(warn).toHaveBeenCalled();
  });
});
