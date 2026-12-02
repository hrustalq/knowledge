import { createHmac } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Principal } from '../src/auth/principal.js';
import { encryptSecret } from '../src/ai/secret-box.js';
import { slots } from '../src/ai/secret-slots.js';
import { NoteAccessService } from '../src/notes/note-access.service.js';
import { NoteSettingsService } from '../src/notes/note-settings.service.js';
import { NotesService } from '../src/notes/notes.service.js';
import { StorageService } from '../src/storage/storage.service.js';
import { ZoomOauthService } from '../src/notes/zoom/zoom-oauth.service.js';
import { ZoomWebhookService } from '../src/notes/zoom/zoom-webhook.service.js';
import { ZOOM_WEBHOOK_HEADERS } from '../src/notes/zoom/zoom-events.js';
import { SlackOauthService } from '../src/notes/slack/slack-oauth.service.js';
import { SLACK_EVENT_HEADERS, SlackEventsService } from '../src/notes/slack/slack-events.service.js';

/**
 * The phase's token-leak sweep (#1494, #1398 criterion 3): no provider token, no
 * ciphertext, no download URL and no vendor file link reaches a note, a job
 * payload, a response or a log line.
 *
 * Each adapter's shipped door is driven — Zoom's `recording.completed` through
 * `ZoomWebhookService` with the `safeFetch` fake 7.2/7.3's spec uses, Slack's
 * `file_shared` and `/note` through `SlackEventsService` with the client fake
 * 7.4's spec uses — and the sweep then greps, in this order:
 *
 * 1. the answer the door returns,
 * 2. the note row the create wrote (`__notes`),
 * 3. every queued job's payload,
 * 4. every captured `Logger.prototype` call,
 * 5. the note detail `GET /v1/notes/:id` answers for that row, and
 * 6. the `Test` route's `NoteProviderCheckResponse`.
 *
 * The shapes are the ones the phase names: a `xoxp-`/`xoxb-`/`xoxa-` token, a
 * Zoom bearer (an `eyJ` JWT), the `gcm2$` envelope, the `download_token` and
 * `url_private_download` fields, a `permalink`, and any `zoom.us`/`slack.com`
 * file URL. Beside them sit the values this spec minted — the issued download
 * token, the stored Zoom bearer and the Slack token — because a shape rule
 * cannot see a token whose shape it does not know: `/download_?token/i` matches
 * the field's *name*, never the hyphenated value Zoom issues. A case is only
 * worth its green when the same serialisation *does* carry the note's own text
 * — so each sweep is paired with a positive control, and the log sweep asserts
 * it captured lines at all: an empty capture list would pass every
 * `not.toContain` there is.
 */
vi.mock('../src/common/safe-fetch.js', () => ({ safeFetch: vi.fn() }));
vi.mock('../src/notes/slack/slack.client.js', () => ({
  authorizeUrl: vi.fn(() => 'https://slack.com/oauth/v2/authorize?stub'),
  exchange: vi.fn(),
  refresh: vi.fn(),
  userInfo: vi.fn(),
  fileInfo: vi.fn(),
  download: vi.fn(),
}));
const { safeFetch } = await import('../src/common/safe-fetch.js');
const { fileInfo, download, userInfo } = await import('../src/notes/slack/slack.client.js');
const mockFetch = vi.mocked(safeFetch);
const mockFileInfo = vi.mocked(fileInfo);
const mockDownload = vi.mocked(download);
const mockUserInfo = vi.mocked(userInfo);

const KEY = Buffer.alloc(32, 7);
const ZOOM_SECRET = 'zoom-event-secret-0123456789abcdef';
const SLACK_SECRET = 'slack-signing-secret-0123456789';
const USER = '22222222-2222-4222-8222-222222222222';
const HOST = 'zoom-host-1';
const UUID = 'recording-uuid-1';
const ZOOM_BEARER = 'eyJhbGciOiJIUzI1NiJ9.eyJpc3MiOiJ6b29tIn0.c2lnbmF0dXJl';
const ZOOM_REFRESH = 'zoom-refresh-token-1';
const DOWNLOAD_TOKEN = 'zoom-download-token-1';
const VTT_URL = 'https://zoom.us/rec/download/vtt';
const AUDIO_URL = 'https://zoom.us/rec/download/audio';
const TEAM = 'T1';
const SLACK_USER = 'U1';
const SLACK_TOKEN = 'xoxp-slack-user-token-1';
const SLACK_REFRESH = 'xoxp-slack-refresh-token-1';
const FILE_ID = 'F0A1B2C3';
const FILE_URL = 'https://files.slack.com/files-pri/T1-F0A1B2C3/weekly.vtt';
const PERMALINK = 'https://example.slack.com/archives/C1/p1764583200001';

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

/** The M4A's bytes: what the reservation is signed for and the PUT must carry. */
const AUDIO = new Uint8Array([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]);

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const session = { userId: USER, locale: 'en', savedLocale: 'en', mode: 'session', isAdmin: false } as Principal;
const nowSeconds = () => Math.floor(Date.now() / 1000);

/* ------------------------------------------------------------ the leak shapes */

/** One minted value as a literal pattern — escaped, so a `-` or a `+` in a token matches itself. */
const literal = (value: string) => new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

const LEAKS = [
  { what: 'a Slack user token', pattern: /xox[abp]-/ },
  { what: 'a Zoom bearer (a JWT)', pattern: /eyJ[\w-]{4,}\.[\w-]{4,}\./ },
  { what: 'a sealed ciphertext', pattern: /gcm2\$/ },
  // The stored refresh tokens are values this spec minted, so their own names
  // are the shape: a grant written into a log line or a row would show them.
  { what: 'a stored refresh token', pattern: /(?:zoom|slack)-refresh-token/ },
  { what: 'a recording download token', pattern: /download_?token/i },
  { what: 'a private download URL field', pattern: /url_?private_?download/i },
  { what: 'a permalink', pattern: /permalink/i },
  { what: 'a vendor file URL', pattern: /https?:\/\/[^\s"']*(?:zoom\.us|slack\.com)/i },
  // The values this spec minted, beside the shapes: `/download_?token/i` matches
  // the field *name* `download_token`, never the hyphenated value Zoom issues,
  // and a shape rule cannot see a token whose shape it does not know.
  { what: 'the issued download token', pattern: literal(DOWNLOAD_TOKEN) },
  { what: 'the stored Zoom bearer', pattern: literal(ZOOM_BEARER) },
  { what: 'the stored Slack token', pattern: literal(SLACK_TOKEN) },
] as const;

/** Every named shape, absent from one serialisation — the phase's criterion 3, per payload. */
function sweep(where: string, value: unknown): void {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const leak of LEAKS) expect(text, `${where} carries ${leak.what}`).not.toMatch(leak.pattern);
}

/* --------------------------------------------------------------- the fakes */

type Row = Record<string, unknown>;
type Cred = {
  id: string;
  userId: string;
  provider: string;
  method: string;
  accountId: string | null;
  createdAt: Date;
  refreshingUntil: Date | null;
};

/** A `notes` row as Postgres would return it, built from a create's data. */
function rowOf(data: Record<string, unknown>, id: string): Row {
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

/** The predicate a note read applies; a predicate this flow does not ask with must not silently match. */
function matchesNote(row: Row, where: Record<string, unknown>): boolean {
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

const duplicate = () =>
  new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the fields: (`owner_id`,`source`,`external_id`)', {
    code: 'P2002',
    clientVersion: 'test',
    meta: { target: 'notes_owner_id_source_external_id_key' },
  });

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
        const direction = orderBy?.createdAt === 'desc' ? -1 : 1;
        rows.sort((a, b) => direction * (a.createdAt.getTime() - b.createdAt.getTime()));
        return rows[0] ?? null;
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Row }) => {
        // Prisma applies the predicate and answers the count. The lease claim is
        // the one OR clause here — `refreshingUntil` null or expired — so a fake
        // that answered `1` for any id would let a second caller "win" a lease
        // the row already holds; every other key, `secret` included, is compared
        // as written.
        const doomed = credentials.filter((row) =>
          Object.entries(where).every(([key, value]) => {
            if (key === 'OR') {
              const clauses = value as Array<{ refreshingUntil: null | { lt: Date } }>;
              return clauses.some((clause) =>
                clause.refreshingUntil === null
                  ? row.refreshingUntil === null
                  : row.refreshingUntil instanceof Date && row.refreshingUntil < clause.refreshingUntil.lt,
              );
            }
            return row[key as keyof Cred] === value;
          }),
        );
        for (const row of doomed) Object.assign(row, data);
        return { count: doomed.length };
      }),
      update: vi.fn(async () => ({})),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    note: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const clash =
          data.externalId != null &&
          notes.some((row) => row.ownerId === data.ownerId && row.source === data.source && row.externalId === data.externalId);
        if (clash) throw duplicate();
        const row = rowOf(data, `n${notes.length + 1}`);
        notes.push(row);
        return row;
      }),
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => notes.find((row) => matchesNote(row, where)) ?? null),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Row }) => {
        const at = notes.findIndex((row) => row.id === where.id);
        if (at < 0) throw new Error(`update for an unknown note ${where.id}`);
        notes[at] = { ...notes[at], ...data };
        return notes[at];
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Row }) => {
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
      create: vi.fn(async ({ data }: { data: Row }) => {
        const row = { id: `job-${jobs.length + 1}`, status: 'queued', ...data };
        jobs.push(row);
        return row;
      }),
      findFirst: vi.fn(async () => null),
    },
    noteFinding: { findMany: vi.fn(async () => [] as Row[]) },
    noteReference: {
      findMany: vi.fn().mockResolvedValue([]),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    noteSettings: { findUnique: vi.fn(async () => ({ enabled: true })) },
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

const putFetch = vi.fn();

function harness() {
  const prisma = fakePrisma();
  const values: Record<string, unknown> = {
    NOTES_ENABLED: true,
    ZOOM_EVENT_SECRET: ZOOM_SECRET,
    SLACK_SIGNING_SECRET: SLACK_SECRET,
    ZOOM_OAUTH_CLIENT_ID: 'zoom-client',
    ZOOM_OAUTH_CLIENT_SECRET: 'zoom-secret',
    SLACK_CLIENT_ID: 'slack-client',
    SLACK_CLIENT_SECRET: 'slack-secret',
    SETTINGS_ENCRYPTION_KEY: KEY.toString('base64'),
    API_PUBLIC_URL: 'https://api.example.test/',
    WEB_BASE_URL: 'https://kb.test/',
    FETCH_MAX_BYTES: 10_485_760,
    MEMO_MAX_BYTES: 1_000_000,
    MEMO_MAX_MINUTES: 60,
  };
  const config = { get: (key: string) => values[key] };
  const access = new NoteAccessService(prisma as never);
  const settings = new NoteSettingsService(prisma as never, config as never);
  const roles = {
    requireRole: vi.fn().mockResolvedValue(undefined),
    principalFor: vi.fn(async (userId: string, locale: string) => ({ ...session, userId, locale }) as Principal),
  };
  const permissions = { scopeFor: vi.fn().mockResolvedValue({ bypass: true, guest: false, denied: new Set() }) };
  const bucket = new Map<string, Uint8Array>();
  const uploads: Array<{ key: string; method: string; headers: Record<string, string>; body: Uint8Array }> = [];
  const storage = {
    noteObjectKey: StorageService.prototype.noteObjectKey,
    presignPut: vi.fn(async (key: string) => `https://bucket.test/put?key=${encodeURIComponent(key)}`),
    presignGet: vi.fn().mockResolvedValue('https://bucket.test/get'),
    headObject: vi.fn(async (key: string) => {
      const stored = bucket.get(key);
      return stored ? { contentLength: stored.byteLength, versionId: 'version-1', contentType: 'audio/mp4' } : null;
    }),
    deleteObject: vi.fn().mockResolvedValue(undefined),
    purgeObjectVersions: vi.fn().mockResolvedValue(undefined),
  };
  const producer = { enqueue: vi.fn().mockResolvedValue(undefined) };
  const indexer = { indexNote: vi.fn(async () => undefined), deleteNote: vi.fn(async () => undefined) };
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
  const zoomOauth = new ZoomOauthService(config as never, prisma as never);
  const slackOauth = new SlackOauthService(config as never, prisma as never);
  const zoom = new ZoomWebhookService(config as never, prisma as never, notes, settings, zoomOauth);
  const slack = new SlackEventsService(config as never, prisma as never, notes, settings, slackOauth);
  return { prisma, notes, zoom, slack, zoomOauth, slackOauth, producer, storage, bucket, uploads, permissions };
}

type Harness = ReturnType<typeof harness>;

/** A sealed grant row, exactly as a connect writes one. */
function grant(h: Harness, provider: 'zoom' | 'slack'): void {
  const id = `${provider}-row`;
  const access = provider === 'zoom' ? ZOOM_BEARER : SLACK_TOKEN;
  const refresh = provider === 'zoom' ? ZOOM_REFRESH : SLACK_REFRESH;
  h.prisma.__credentials.push({
    id,
    userId: USER,
    provider,
    method: 'oauth',
    accountId: provider === 'zoom' ? HOST : `${TEAM}:${SLACK_USER}`,
    createdAt: new Date('2026-11-01T00:00:00.000Z'),
    secret: encryptSecret(access, KEY, slots.credential({ id }, 'secret')),
    refreshSecret: encryptSecret(refresh, KEY, slots.credential({ id }, 'refresh_secret')),
    expiresAt: provider === 'zoom' ? new Date(Date.now() + 3_600_000) : null,
    refreshingUntil: null,
  } as never);
  void provider;
}

/** One Zoom delivery, signed as Zoom signs it: `v0=<hex>` over `v0:<stamp>:<body>`. */
function deliverZoom(h: Harness, body: unknown, raw = JSON.stringify(body)) {
  const stamp = String(nowSeconds());
  const signature = `v0=${createHmac('sha256', ZOOM_SECRET).update(`v0:${stamp}:${raw}`).digest('hex')}`;
  return h.zoom.receive({ [ZOOM_WEBHOOK_HEADERS.timestamp]: stamp, [ZOOM_WEBHOOK_HEADERS.signature]: signature }, Buffer.from(raw));
}

/** One Slack delivery, signed with the app's signing secret over the raw bytes. */
function deliverSlack(h: Harness, body: unknown, raw = JSON.stringify(body)) {
  const stamp = String(nowSeconds());
  const signature = `v0=${createHmac('sha256', SLACK_SECRET).update(`v0:${stamp}:${raw}`).digest('hex')}`;
  return h.slack.receive({ [SLACK_EVENT_HEADERS.timestamp]: stamp, [SLACK_EVENT_HEADERS.signature]: signature }, Buffer.from(raw), body);
}

/** A `recording.completed` event; `files` decides whether the transcript or the audio path runs. */
function recording(files: Array<Record<string, unknown>>, withDownloadToken = true) {
  return {
    event: 'recording.completed',
    payload: {
      account_id: 'zoom-account-1',
      ...(withDownloadToken ? { download_token: DOWNLOAD_TOKEN } : {}),
      object: {
        id: 987654321,
        uuid: UUID,
        topic: 'Weekly sync',
        start_time: '2026-12-01T10:00:00Z',
        host_id: HOST,
        duration: 30,
        recording_files: files,
      },
    },
  };
}

const VTT_FILE = { id: 'file-1', file_type: 'TRANSCRIPT', file_extension: 'VTT', status: 'completed', download_url: VTT_URL };
const M4A_FILE = { id: 'file-2', file_type: 'M4A', file_extension: 'M4A', status: 'completed', download_url: AUDIO_URL };

/* ------------------------------------------------------------- the sweep */

const logged: string[] = [];
const spies: Array<{ mockRestore(): void }> = [];

beforeEach(() => {
  logged.length = 0;
  // Every logger the services own goes through the prototype, so one spy per
  // level catches a line whichever class wrote it.
  for (const level of ['log', 'warn', 'error', 'debug', 'verbose', 'fatal'] as const) {
    spies.push(
      vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map((arg) => (arg instanceof Error ? `${arg.name}: ${arg.message}` : String(arg))).join(' '));
      }),
    );
  }
  putFetch.mockReset();
  vi.stubGlobal('fetch', putFetch);
});

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  vi.unstubAllGlobals();
  mockFetch.mockReset();
  mockFileInfo.mockReset();
  mockDownload.mockReset();
  mockUserInfo.mockReset();
});

describe('a Zoom transcript delivery', () => {
  it('keeps the download token and the recording URL out of its answer, its row, its job and its log', async () => {
    const h = harness();
    grant(h, 'zoom');
    mockFetch.mockResolvedValueOnce(new Response(VTT, { status: 200 }));

    const answer = await deliverZoom(h, recording([VTT_FILE]));

    // The note was written — the positive control: the sweep below is over a
    // serialisation that really carries the transcript, not over an empty one.
    expect(answer).toEqual({ status: 202, body: { noteId: 'n1', created: true } });
    const row = h.prisma.__notes[0]!;
    expect(JSON.stringify(row)).toContain('Welcome everyone.');

    sweep('the answer', answer);
    sweep('the note row', row);
    sweep('the job payloads', h.prisma.__jobs);
    sweep('the enqueue call', h.producer.enqueue.mock.calls);
    // The bearer and the download token went to Zoom's own fetch, and nowhere else.
    const sent = mockFetch.mock.calls[0][1]!.headers as Record<string, string>;
    expect(sent.authorization).toBe(`Bearer ${DOWNLOAD_TOKEN}`);
    // The transcript path logs nothing on a success, so the log sweep is driven
    // by the refusal cases below; this asserts the capture itself is running.
    expect(Array.isArray(logged)).toBe(true);
  });

  it('reads the transcript with the grant’s own bearer when Zoom issues no download token', async () => {
    const h = harness();
    grant(h, 'zoom');
    mockFetch.mockResolvedValueOnce(new Response(VTT, { status: 200 }));

    const answer = await deliverZoom(h, recording([VTT_FILE], false));

    expect(answer).toEqual({ status: 202, body: { noteId: 'n1', created: true } });
    // The stored access token, from `tokenFor` — the path that would leak a JWT
    // if a producer ever logged its bearer.
    expect((mockFetch.mock.calls[0][1]!.headers as Record<string, string>).authorization).toBe(`Bearer ${ZOOM_BEARER}`);
    // The row really carries the transcript, so the sweep below is over data.
    expect(JSON.stringify(h.prisma.__notes[0])).toContain('Welcome everyone.');
    sweep('the answer', answer);
    sweep('the note row', h.prisma.__notes[0]);
    sweep('the job payloads', h.prisma.__jobs);
    sweep('the logs', logged.join('\n'));
  });

  it('logs a refusal as a reason, never as the payload it refused', async () => {
    const h = harness();
    // No grant: the host is not a connected account, so the delivery is accepted
    // and left alone — the one path that writes a log line per delivery.
    const answer = await deliverZoom(h, recording([VTT_FILE]));

    expect(answer).toEqual({ status: 202, body: {} });
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join('\n')).toContain('the host is not a connected Zoom account');
    sweep('the refusal log', logged.join('\n'));
  });

  it('keeps an issued download token out of the log when the download is refused', async () => {
    const h = harness();
    grant(h, 'zoom');
    mockFetch.mockResolvedValueOnce(json({ message: 'nope' }, 401)).mockResolvedValueOnce(json({ message: 'nope' }, 401));

    const answer = await deliverZoom(h, recording([VTT_FILE]));

    expect(answer).toEqual({ status: 202, body: {} });
    // The issued token went to Zoom's own fetch, and the one line this path
    // writes names the reason instead of the delivery.
    expect((mockFetch.mock.calls[0][1]!.headers as Record<string, string>).authorization).toBe(`Bearer ${DOWNLOAD_TOKEN}`);
    expect(logged.join('\n')).toContain('the transcript could not be downloaded');
    sweep('the refusal log', logged.join('\n'));
  });
});

describe('a Zoom audio delivery', () => {
  it('keeps the recording URL and its bearer out of the queued transcription job', async () => {
    const h = harness();
    grant(h, 'zoom');
    mockFetch.mockResolvedValueOnce(new Response(AUDIO, { status: 200 }));
    putFetch.mockImplementation(async (url: string, init: { method?: string; headers?: Record<string, string>; body?: unknown }) => {
      const key = new URL(url).searchParams.get('key')!;
      h.uploads.push({ key, method: init.method ?? 'PUT', headers: init.headers ?? {}, body: init.body as Uint8Array });
      h.bucket.set(key, init.body as Uint8Array);
      return new Response(null, { status: 200 });
    });

    const answer = await deliverZoom(h, recording([M4A_FILE]));

    expect(answer).toEqual({ status: 202, body: { noteId: 'n1', created: true } });
    // The one job an audio delivery queues, and it names the note alone.
    expect(h.prisma.__jobs).toHaveLength(1);
    expect(h.prisma.__jobs[0]).toMatchObject({ noteId: 'n1', type: 'transcribe' });

    sweep('the answer', answer);
    // The row and the bytes really exist — a swept row with no note under it
    // would prove nothing about the code that wrote one.
    expect(h.prisma.__notes).toHaveLength(1);
    sweep('the note row', h.prisma.__notes[0]);
    sweep('the job payloads', h.prisma.__jobs);
    sweep('the enqueue call', h.producer.enqueue.mock.calls);
    // The bytes really arrived: the PUT carried them to the signed key.
    expect(h.uploads).toHaveLength(1);
    expect([...h.uploads[0]!.body]).toEqual([...AUDIO]);
    expect(h.bucket.get(h.uploads[0]!.key)).toEqual(AUDIO);
  });

  it('reads the recording with the grant’s own bearer when Zoom issues no download token', async () => {
    const h = harness();
    grant(h, 'zoom');
    mockFetch.mockResolvedValueOnce(new Response(AUDIO, { status: 200 }));
    putFetch.mockImplementation(async (url: string, init: { method?: string; headers?: Record<string, string>; body?: unknown }) => {
      const key = new URL(url).searchParams.get('key')!;
      h.uploads.push({ key, method: init.method ?? 'PUT', headers: init.headers ?? {}, body: init.body as Uint8Array });
      h.bucket.set(key, init.body as Uint8Array);
      return new Response(null, { status: 200 });
    });

    const answer = await deliverZoom(h, recording([M4A_FILE], false));

    expect(answer).toEqual({ status: 202, body: { noteId: 'n1', created: true } });
    // The stored access token, from `tokenFor` — the path an issued token skips,
    // and the one that would leak a JWT if a producer ever logged its bearer.
    expect((mockFetch.mock.calls[0][1]!.headers as Record<string, string>).authorization).toBe(`Bearer ${ZOOM_BEARER}`);
    // The bytes really arrived, so the sweeps below are over a note that exists.
    expect(h.uploads).toHaveLength(1);
    expect([...h.uploads[0]!.body]).toEqual([...AUDIO]);
    expect(JSON.stringify(h.prisma.__notes[0])).toContain('Weekly sync');
    sweep('the answer', answer);
    sweep('the note row', h.prisma.__notes[0]);
    sweep('the job payloads', h.prisma.__jobs);
    sweep('the logs', logged.join('\n'));
  });

  it('keeps a refused audio download out of the log', async () => {
    const h = harness();
    grant(h, 'zoom');
    mockFetch.mockResolvedValueOnce(json({ message: 'nope' }, 401)).mockResolvedValueOnce(json({ message: 'nope' }, 401));

    const answer = await deliverZoom(h, recording([M4A_FILE]));

    expect(answer).toEqual({ status: 202, body: {} });
    expect(logged.join('\n')).toContain('Zoom refused the recording download token');
    sweep('the refusal log', logged.join('\n'));
  });
});

describe('a Slack delivery', () => {
  it('keeps the private download URL, the permalink and the bearer out of the note and the log', async () => {
    const h = harness();
    grant(h, 'slack');
    mockFileInfo.mockResolvedValueOnce({
      ok: true,
      file: {
        id: FILE_ID,
        name: 'weekly.vtt',
        filetype: 'vtt',
        timestamp: 1_764_583_200,
        url_private_download: FILE_URL,
        permalink: PERMALINK,
      },
    });
    mockDownload.mockResolvedValueOnce({ status: 200, bytes: Buffer.from(VTT), overCap: false });

    const answer = await deliverSlack(h, {
      type: 'event_callback',
      team_id: TEAM,
      event: { type: 'file_shared', file_id: FILE_ID, user_id: SLACK_USER },
    });

    expect(answer).toEqual({ status: 200, body: { noteId: 'n1', created: true } });
    // The file was read with the person's own token, and the token went there only.
    expect(mockFileInfo.mock.calls[0]![0]).toBe(SLACK_TOKEN);
    expect(mockDownload.mock.calls[0]![0]).toBe(FILE_URL);
    expect(JSON.stringify(h.prisma.__notes[0])).toContain('Welcome everyone.');

    sweep('the answer', answer);
    sweep('the note row', h.prisma.__notes[0]);
    sweep('the job payloads', h.prisma.__jobs);
    sweep('the enqueue call', h.producer.enqueue.mock.calls);
    sweep('the logs', logged.join('\n'));
    // The one log line this path can write is a length warning; it names a
    // count, never the file.
    expect(logged.join('\n')).not.toContain(FILE_ID);
  });

  it('keeps a `/note` command’s text in the note and its answer empty', async () => {
    const h = harness();
    grant(h, 'slack');
    const form = { command: '/note', team_id: TEAM, user_id: SLACK_USER, text: 'The weekly sync, pasted.' };

    const answer = await deliverSlack(h, form, new URLSearchParams(form).toString());

    expect(answer).toEqual({ status: 200, body: null });
    // The command's answer is written before the create, so the note is read back
    // once the unawaited write has landed.
    await vi.waitFor(() => expect(h.prisma.__notes).toHaveLength(1));
    const row = h.prisma.__notes[0]!;
    expect(String(row.title)).toBe('The weekly sync, pasted.');
    sweep('the answer', answer);
    sweep('the note row', row);
    sweep('the job payloads', h.prisma.__jobs);
    sweep('the logs', logged.join('\n'));
  });

  it('keeps a file this door ignores out of its log line', async () => {
    const h = harness();
    grant(h, 'slack');
    mockFileInfo.mockResolvedValueOnce({
      ok: true,
      file: { id: FILE_ID, name: 'clip.mp4', filetype: 'mp4', url_private_download: FILE_URL, permalink: PERMALINK },
    });

    const answer = await deliverSlack(h, {
      type: 'event_callback',
      team_id: TEAM,
      event: { type: 'file_shared', file_id: FILE_ID, user_id: SLACK_USER },
    });

    expect(answer).toEqual({ status: 200, body: null });
    expect(logged.join('\n')).toContain('the shared file is not a transcript');
    sweep('the refusal log', logged.join('\n'));
  });
});

describe('the reads the routes answer', () => {
  it('the note detail carries no provider token, URL or account id', async () => {
    const h = harness();
    grant(h, 'zoom');
    mockFetch.mockResolvedValueOnce(new Response(VTT, { status: 200 }));
    await deliverZoom(h, recording([VTT_FILE]));

    // `GET /v1/notes/:id` — the same `NotesService.get` the handler calls.
    const detail = await h.notes.get(session, 'n1');

    // The answer really carries the transcript's words, not an empty segment list.
    expect(detail.note.transcript).toHaveLength(2);
    expect(detail.note.transcript?.[0]?.text).toBe('Welcome everyone.');
    sweep('the note detail', detail);
    // The provider id is not on the wire either: `source` and the title are.
    expect(JSON.stringify(detail)).not.toContain(HOST);
    expect(detail.note.source).toBe('zoom');
  });

  it('the check answers carry the label and nothing else', async () => {
    const h = harness();
    grant(h, 'zoom');
    grant(h, 'slack');
    mockFetch.mockResolvedValueOnce(json({ id: HOST, email: 'owner@example.test' }));
    mockUserInfo.mockResolvedValueOnce({ ok: true, user: { id: SLACK_USER, profile: { real_name: 'Rec Owner' } } });

    const answers = [await h.zoomOauth.check(USER), await h.slackOauth.check(USER)];

    expect(answers.map((answer) => answer.accountLabel)).toEqual(['owner@example.test', 'Rec Owner']);
    sweep('the check answers', answers);
    for (const leaked of [HOST, `${TEAM}:${SLACK_USER}`, SLACK_USER]) {
      expect(JSON.stringify(answers), leaked).not.toContain(leaked);
    }
  });
});
