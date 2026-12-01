import { createHmac } from 'node:crypto';
import { BadRequestException, ForbiddenException, Logger, UnauthorizedException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Principal } from '../src/auth/principal.js';
import { NoteAccessService } from '../src/notes/note-access.service.js';
import { NoteSettingsService } from '../src/notes/note-settings.service.js';
import { NotesService } from '../src/notes/notes.service.js';
import { StorageService } from '../src/storage/storage.service.js';
import { NOTE_AUDIT_JOB } from '../src/notes/notes.constants.js';
import { parseZoomTranscript, ZOOM_WEBHOOK_HEADERS } from '../src/notes/zoom/zoom-events.js';
import { ZoomWebhookController } from '../src/notes/zoom/zoom-webhook.controller.js';
import { ZoomWebhookService } from '../src/notes/zoom/zoom-webhook.service.js';

/**
 * #1491 (docs/features/88 § Ingestion): the Zoom event door.
 *
 * The trust path is what is pinned, not the plumbing. The signature is checked
 * over the raw bytes before anything is looked up, and every failure of the
 * credential — an empty secret, a missing header, a bad signature, a stale or
 * future stamp — is the same 401 with the same body. A recording becomes one
 * note through the shared `NotesService.create`, with the instance UUID as the
 * ingestion key, the host as its one participant, and the cues of the VTT as
 * its transcript; the second delivery is a replay answered with `created:
 * false`, one row and one audit claim. The cases that cannot become a note (no
 * grant, a disabled holder, notes off, no transcript, a transcript that will
 * not download or holds no cues) are all 202 with nothing.
 *
 * The fake Prisma applies the predicates the code asks with — the grant's
 * provider/method/account, the note's owner/source/externalId and the audit
 * lease — and models the table's one unique constraint, so the replay case is
 * driven by the same P2002 the service translates rather than by a hand-mocked
 * rejection.
 */

vi.mock('../src/common/safe-fetch.js', () => ({ safeFetch: vi.fn() }));
const { safeFetch } = await import('../src/common/safe-fetch.js');
const mockFetch = vi.mocked(safeFetch);

const SECRET = 'zoom-event-secret-0123456789abcdef';
const USER = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const HOST = 'zoom-host-1';
const UUID = 'recording-uuid-1';
const VTT_URL = 'https://zoom.us/rec/download/vtt';
const DOWNLOAD_TOKEN = 'download-bearer-1';

const VTT = [
  'WEBVTT',
  'Kind: captions',
  '',
  'NOTE a comment block is not a cue',
  '',
  '00:00:00.000 --> 00:00:02.500 align:start position:0%',
  '<v Host>Welcome everyone.',
  '',
  '00:00:03.000 --> 00:00:05.250',
  'Second line',
  'continues here.',
  '',
].join('\n');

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
    audioPurgedAt: data.audioPurgedAt ?? null,
    contentType: data.contentType ?? null,
    sizeBytes: data.sizeBytes ?? 0,
    durationSeconds: data.durationSeconds ?? null,
    createdAt: at,
    updatedAt: at,
  };
}

/** The predicate a note read applies: the fixture is only returned when the `where` admits it. */
function matchesNote(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  // Fail closed: a predicate this flow does not ask with must not silently
  // match, or a future read could be handed a row it should never see.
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
        // The direction comes from the call, not from the fixture's order: a
        // hard-coded `asc` would keep answering "earliest" after the
        // production line asked for `desc`.
        const direction = orderBy?.createdAt === 'desc' ? -1 : 1;
        rows.sort((a, b) => direction * (a.createdAt.getTime() - b.createdAt.getTime()));
        return rows[0] ? { userId: rows[0].userId } : null;
      }),
    },
    note: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        // The table's one unique constraint, modelled rather than hand-mocked:
        // the second delivery's create is what the service's replay branch catches.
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
        // The audit claim's guarded lease: only a row still free (or whose lease
        // lapsed) is claimed, so a second claim on the same row answers zero.
        // Only the predicates this flow asks with are modelled; the claim never
        // filters by owner or status.
        const supported = new Set(['id', 'OR']);
        for (const key of Object.keys(where)) if (!supported.has(key)) throw new Error(`updateMany does not model where.${key}`);
        const at = notes.findIndex((row) => {
          if (where.id !== undefined && row.id !== where.id) return false;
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
    // No `users` row for the disabled account: `ownerPrincipal` refuses it.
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
  };
}

function harness(env: Record<string, unknown> = {}) {
  const prisma = fakePrisma();
  const values: Record<string, unknown> = {
    NOTES_ENABLED: true,
    ZOOM_EVENT_SECRET: SECRET,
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
    presignPut: vi.fn().mockResolvedValue('https://bucket.test/put'),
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
  const oauth = { tokenFor: vi.fn(async (_userId: string, _rejected?: string) => null as string | null) };
  const webhook = new ZoomWebhookService(config as never, prisma as never, notes, settings, oauth as never);
  const controller = new ZoomWebhookController(webhook);
  return { prisma, notes, settings, roles, producer, indexer, oauth, webhook, controller };
}

/** One delivery's headers, signed exactly as Zoom signs: `v0=<hex>` over `v0:<stamp>:<body>`. */
function signed(body: string, opts: { secret?: string; timestamp?: number } = {}) {
  const timestamp = opts.timestamp ?? nowSeconds();
  return {
    [ZOOM_WEBHOOK_HEADERS.timestamp]: String(timestamp),
    [ZOOM_WEBHOOK_HEADERS.signature]: `v0=${createHmac('sha256', opts.secret ?? SECRET).update(`v0:${timestamp}:${body}`).digest('hex')}`,
  };
}

type Harness = ReturnType<typeof harness>;

/** The recording event, with the fields under test defaulted to a connected host's own recording. */
function recording(object: Record<string, unknown> = {}, payload: Record<string, unknown> = {}) {
  return {
    event: 'recording.completed',
    payload: {
      account_id: 'zoom-account-1',
      download_token: DOWNLOAD_TOKEN,
      object: {
        id: 987654321,
        uuid: UUID,
        topic: 'Weekly sync',
        start_time: '2026-12-01T10:00:00Z',
        timezone: 'UTC',
        host_id: HOST,
        host_email: 'owner@example.test',
        participant: { user_name: 'Eldar G.' },
        recording_files: [
          { file_type: 'M4A', download_url: 'https://zoom.us/rec/download/audio' },
          { file_type: 'TRANSCRIPT', download_url: VTT_URL },
        ],
        ...object,
      },
      ...payload,
    },
  };
}

async function receive(h: Harness, body: unknown, opts: { secret?: string; timestamp?: number; headers?: Record<string, string>; raw?: string } = {}) {
  const text = opts.raw ?? (typeof body === 'string' ? body : JSON.stringify(body));
  const headers = { ...signed(text, opts), ...opts.headers };
  return h.webhook.receive(headers, Buffer.from(text));
}

/** The one 401 compared body and status, never class alone. */
async function unauthorized(call: () => Promise<unknown>): Promise<{ status: number; body: unknown }> {
  const error = await call().catch((e: unknown) => e);
  expect(error).toBeInstanceOf(UnauthorizedException);
  const refused = error as UnauthorizedException;
  return { status: refused.getStatus(), body: refused.getResponse() };
}

/** The sample address every connected harness's grant names. */
function connect(h: Harness, over: Partial<Cred> = {}) {
  h.prisma.__credentials.push({ id: 'cred-1', userId: USER, provider: 'zoom', method: 'oauth', accountId: HOST, createdAt: new Date('2026-11-01T00:00:00Z'), ...over });
}

beforeEach(() => {
  mockFetch.mockReset();
});

describe('the Zoom event door (#1491)', () => {
  it('answers the url_validation handshake with the token pair and writes nothing', async () => {
    const h = harness();
    const answer = await receive(h, { event: 'endpoint.url_validation', payload: { plainToken: 'plain-token-1' } });

    expect(answer).toEqual({
      status: 200,
      body: { plainToken: 'plain-token-1', encryptedToken: createHmac('sha256', SECRET).update('plain-token-1').digest('hex') },
    });
    // Nothing was dispatched: no grant read, no note, no job, no fetch.
    expect(h.prisma.credential.findFirst).not.toHaveBeenCalled();
    expect(h.prisma.note.create).not.toHaveBeenCalled();
    expect(h.prisma.noteJob.create).not.toHaveBeenCalled();
    expect(h.prisma.note.updateMany).not.toHaveBeenCalled();
    expect(h.producer.enqueue).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('a wrong signature, a missing header, a stale or future stamp and an empty secret are one 401 with one body, and nothing is dispatched', async () => {
    const withHost = () => {
      const h = harness();
      connect(h);
      return h;
    };

    const wrong = withHost();
    const wrongAnswer = await unauthorized(() => receive(wrong, recording(), { secret: 'not-the-secret' }));

    const missingSignature = withHost();
    const missingAnswer = await unauthorized(() =>
      receive(missingSignature, recording(), { headers: { [ZOOM_WEBHOOK_HEADERS.signature]: '' } }),
    );

    const missingStamp = withHost();
    const missingStampAnswer = await unauthorized(() => receive(missingStamp, recording(), { headers: { [ZOOM_WEBHOOK_HEADERS.timestamp]: '' } }));

    const stale = withHost();
    const staleAnswer = await unauthorized(() => receive(stale, recording(), { timestamp: nowSeconds() - 360 }));

    const future = withHost();
    const futureAnswer = await unauthorized(() => receive(future, recording(), { timestamp: nowSeconds() + 360 }));

    const unconfigured = (() => {
      const h = harness({ ZOOM_EVENT_SECRET: '' });
      connect(h);
      return h;
    })();
    const unconfiguredAnswer = await unauthorized(() => receive(unconfigured, recording()));

    // Same status and the same body for every failure: a distinct message would
    // tell a stranger which half of the credential to keep guessing at.
    expect(wrongAnswer.status).toBe(401);
    for (const answer of [missingAnswer, missingStampAnswer, staleAnswer, futureAnswer, unconfiguredAnswer]) expect(answer).toEqual(wrongAnswer);

    // The refusals sit beside an otherwise admissible delivery: the same
    // fixture, with a good signature, does create one note.
    const admissible = withHost();
    mockFetch.mockResolvedValueOnce(new Response(VTT, { status: 200 }));
    const accepted = await receive(admissible, recording());
    expect(accepted.body).toMatchObject({ noteId: 'n1', created: true });

    // And no refusal reached even the grant lookup, let alone a write or a job.
    for (const h of [wrong, missingSignature, missingStamp, stale, future, unconfigured]) {
      expect(h.prisma.credential.findFirst).not.toHaveBeenCalled();
      expect(h.prisma.note.create).not.toHaveBeenCalled();
      expect(h.prisma.noteJob.create).not.toHaveBeenCalled();
      expect(h.prisma.note.updateMany).not.toHaveBeenCalled();
      expect(h.producer.enqueue).not.toHaveBeenCalled();
    }
  });

  it('a recording.completed for a connected host creates one transcript note with the instance uuid and the host', async () => {
    const h = harness();
    connect(h);
    mockFetch.mockResolvedValueOnce(new Response(VTT, { status: 200 }));

    const answer = await receive(h, recording());

    expect(answer).toEqual({ status: 202, body: { noteId: 'n1', created: true } });
    // Exactly one write: a second row for the same instance would be a duplicate.
    expect(h.prisma.note.create).toHaveBeenCalledTimes(1);
    // The download: the TRANSCRIPT file, the payload's bearer, never the audio file.
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0]![0]).toBe(VTT_URL);
    expect((mockFetch.mock.calls[0]![1]!.headers as Record<string, string>).authorization).toBe(`Bearer ${DOWNLOAD_TOKEN}`);
    expect(h.oauth.tokenFor).not.toHaveBeenCalled();

    const data = h.prisma.note.create.mock.calls[0]![0].data as Record<string, unknown>;
    expect(data).toMatchObject({
      ownerId: USER,
      source: 'zoom',
      externalId: UUID,
      title: 'Weekly sync',
      status: 'indexing',
      participants: [{ name: 'Eldar G.' }],
    });
    expect((data.occurredAt as Date).toISOString()).toBe('2026-12-01T10:00:00.000Z');
    expect(data.transcript).toEqual([
      { i: 0, start: 0, end: 2.5, text: 'Welcome everyone.', speaker: 'Host' },
      { i: 1, start: 3, end: 5.25, text: 'Second line continues here.' },
    ]);
    // The create the signed door calls flips its own row to `ready`; the fake's
    // update lands, so the assertion is about the table, not the call count.
    expect(h.prisma.__notes[0]!.status).toBe('ready');
    expect(h.indexer.indexNote).toHaveBeenCalledWith('n1');

    // One audit claim: the lease, the queued row and the enqueue.
    expect(h.prisma.note.updateMany).toHaveBeenCalledTimes(1);
    expect(h.prisma.noteJob.create).toHaveBeenCalledTimes(1);
    expect(h.prisma.noteJob.create.mock.calls[0]![0].data).toEqual({ noteId: 'n1', type: NOTE_AUDIT_JOB });
    expect(h.producer.enqueue).toHaveBeenCalledWith('job-1', 'n1', NOTE_AUDIT_JOB);
  });

  it('the same event delivered twice answers the first note’s id with created:false, one row and one claim', async () => {
    const h = harness();
    connect(h);
    // A fresh Response per call: a body can be consumed once, and the second
    // delivery is a real second download.
    mockFetch.mockImplementation(async () => new Response(VTT, { status: 200 }));

    const first = await receive(h, recording());
    // A stranger's note with the same source record, first in the table: the
    // owner predicate is what must keep it out of the replay's answer.
    h.prisma.__notes.unshift({ id: 'n-theirs', ownerId: OTHER, source: 'zoom', externalId: UUID, workspaceId: null });
    const second = await receive(h, recording());

    expect(first.body).toEqual({ noteId: 'n1', created: true });
    expect(second).toEqual({ status: 202, body: { noteId: 'n1', created: false } });
    // One row of ours, one index pass, one queued audit; the replay attempted no
    // claim at all — which is what `created` gates.
    expect(h.prisma.__notes.filter((row) => row.ownerId === USER)).toHaveLength(1);
    expect(h.prisma.note.create).toHaveBeenCalledTimes(2);
    expect(h.indexer.indexNote).toHaveBeenCalledTimes(1);
    expect(h.prisma.note.updateMany).toHaveBeenCalledTimes(1);
    expect(h.prisma.noteJob.create).toHaveBeenCalledTimes(1);
    expect(h.producer.enqueue).toHaveBeenCalledTimes(1);
  });

  it('a host nobody connected, a disabled grant holder and a switched-off owner are 202 with nothing', async () => {
    // (a) A grant exists, but for another Zoom account — and another provider's
    // credential names this host's account. The accountId and provider
    // predicates are what keep the delivery from landing on someone's note.
    const unconnected = harness();
    connect(unconnected, { accountId: 'zoom-host-2' });
    connect(unconnected, { id: 'cred-plaud', provider: 'plaud', accountId: HOST });
    const nobody = await receive(unconnected, recording());
    expect(nobody).toEqual({ status: 202, body: {} });
    expect(mockFetch).not.toHaveBeenCalled();

    // (b) The grant's owner has no users row (deleted or disabled): the
    // principal is refused, and Zoom cannot mend that by retrying.
    const disabled = harness();
    connect(disabled, { userId: '99999999-9999-4999-8999-999999999999' });
    expect(await receive(disabled, recording())).toEqual({ status: 202, body: {} });

    // (c) The owner's own notes switch is off.
    const switchedOff = harness();
    connect(switchedOff);
    switchedOff.prisma.noteSettings.findUnique.mockResolvedValue({ enabled: false });
    expect(await receive(switchedOff, recording())).toEqual({ status: 202, body: {} });
    expect(mockFetch).not.toHaveBeenCalled();

    // Nothing at all was written on any of the three: no note, no job, no
    // claim, no enqueue.
    for (const h of [unconnected, disabled, switchedOff]) {
      expect(h.prisma.note.create).not.toHaveBeenCalled();
      expect(h.prisma.noteJob.create).not.toHaveBeenCalled();
      expect(h.prisma.note.updateMany).not.toHaveBeenCalled();
      expect(h.producer.enqueue).not.toHaveBeenCalled();
    }
  });

  it('a recording with no TRANSCRIPT file is 202 and writes nothing (7.3 owns the audio)', async () => {
    const h = harness();
    connect(h);

    const answer = await receive(h, recording({ recording_files: [{ file_type: 'M4A', download_url: 'https://zoom.us/rec/download/audio' }] }));

    expect(answer).toEqual({ status: 202, body: {} });
    expect(mockFetch).not.toHaveBeenCalled();
    expect(h.prisma.note.create).not.toHaveBeenCalled();
    expect(h.prisma.noteJob.create).not.toHaveBeenCalled();
    expect(h.prisma.note.updateMany).not.toHaveBeenCalled();
    expect(h.producer.enqueue).not.toHaveBeenCalled();
  });

  it('a transcript that will not download or holds no cues is 202 and writes nothing', async () => {
    const unreachable = harness();
    connect(unreachable);
    mockFetch.mockResolvedValueOnce(new Response('', { status: 500 }));
    expect(await receive(unreachable, recording())).toEqual({ status: 202, body: {} });

    const noCues = harness();
    connect(noCues);
    mockFetch.mockResolvedValueOnce(new Response('WEBVTT\n\nNOTE nothing to transcribe\n', { status: 200 }));
    expect(await receive(noCues, recording())).toEqual({ status: 202, body: {} });

    for (const h of [unreachable, noCues]) {
      expect(h.prisma.note.create).not.toHaveBeenCalled();
      expect(h.prisma.noteJob.create).not.toHaveBeenCalled();
      expect(h.prisma.note.updateMany).not.toHaveBeenCalled();
      expect(h.producer.enqueue).not.toHaveBeenCalled();
    }
  });

  it('without a download_token it uses the grant’s token, and a refused stored token refreshes exactly once', async () => {
    const h = harness();
    connect(h);
    h.oauth.tokenFor.mockResolvedValueOnce('zoom-access-1').mockResolvedValueOnce('zoom-access-2');
    mockFetch
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(new Response(VTT, { status: 200 }));

    const answer = await receive(h, recording({}, { download_token: undefined }));

    expect(answer.body).toMatchObject({ noteId: 'n1', created: true });
    // The first ask has no rejected token; the retry hands the refused one back,
    // which is 7.1's single-flight refresh — never a second refresh.
    expect(h.oauth.tokenFor.mock.calls).toEqual([[USER], [USER, 'zoom-access-1']]);
    expect((mockFetch.mock.calls[1]![1]!.headers as Record<string, string>).authorization).toBe('Bearer zoom-access-2');
  });

  it('no response, stored row, job or log line carries the tokens, the URL or the secret', async () => {
    const h = harness();
    connect(h);
    mockFetch.mockResolvedValueOnce(new Response(VTT, { status: 200 }));
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    // One accepted-nothing delivery first, so the log half is checked against a
    // line the service actually wrote, then the created note.
    await receive(h, recording({ recording_files: [] }));
    const answer = await receive(h, recording());
    // The note and its audit job exist, so the job half of the sweep greps real
    // rows rather than empty call arrays.
    expect(h.prisma.noteJob.create).toHaveBeenCalledTimes(1);
    expect(h.producer.enqueue).toHaveBeenCalledTimes(1);

    const leaks = [DOWNLOAD_TOKEN, SECRET, 'zoom-access-1', VTT_URL];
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
    // Sanity: the log was actually observed carrying the accepted-nothing
    // warning shape, so an empty call list cannot make the assertions vacuous.
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    log.mockRestore();
    error.mockRestore();
  });

  it('the route reads req.rawBody and writes the status and body the service answers', async () => {
    const h = harness();
    const text = JSON.stringify({ event: 'endpoint.url_validation', payload: { plainToken: 'plain-token-1' } });
    const res = { status: vi.fn(), json: vi.fn() };
    res.status.mockReturnValue(res);
    res.json.mockReturnValue(res);

    await h.controller.receive(signed(text), { rawBody: Buffer.from(text) } as never, res as never);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      plainToken: 'plain-token-1',
      encryptedToken: createHmac('sha256', SECRET).update('plain-token-1').digest('hex'),
    });
  });

  it('refuses a verified delivery whose body is not a Zoom event rather than guessing', async () => {
    const h = harness();
    const notJson = await receive(h, 'not json').catch((e: unknown) => e);
    expect(notJson).toBeInstanceOf(BadRequestException);

    const noEvent = await receive(h, { payload: { object: {} } }).catch((e: unknown) => e);
    expect(noEvent).toBeInstanceOf(BadRequestException);
  });
});

describe('parseZoomTranscript (#1491)', () => {
  it('keeps cue boundaries in seconds and the voice, and drops headers, settings and empty cues', () => {
    expect(parseZoomTranscript(VTT)).toEqual([
      { i: 0, start: 0, end: 2.5, text: 'Welcome everyone.', speaker: 'Host' },
      { i: 1, start: 3, end: 5.25, text: 'Second line continues here.' },
    ]);
  });

  it('accepts the MM:SS clock and an empty cue leaves no hole in the indexes', () => {
    const vtt = ['WEBVTT', '', '00:05.000 --> 00:07.000', 'first', '', '00:08.000 --> 00:09.000', '   ', '', '00:10.000 --> 00:12.000', 'third', ''].join('\n');
    expect(parseZoomTranscript(vtt)).toEqual([
      { i: 0, start: 5, end: 7, text: 'first' },
      { i: 1, start: 10, end: 12, text: 'third' },
    ]);
  });

  it('answers nothing for a file that is not a transcript', () => {
    expect(parseZoomTranscript('WEBVTT\n\nNOTE no cues here\n')).toEqual([]);
    expect(parseZoomTranscript('')).toEqual([]);
  });
});
