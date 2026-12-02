import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  NoteDetailResponse,
  NoteIngestKeyMintResponse,
  NoteIngestResponse,
  NoteIngestSource,
} from '@knowledge/contracts';
import request from 'supertest';
import { formatBytes } from '../src/common/format-bytes.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import type { StorageService } from '../src/storage/storage.service.js';

/**
 * #1476 — phase 6's acceptance (docs/features/88 § Ingestion, #1397) at the
 * wire: the signed route, the replay, every refusal and the failed fetch,
 * against live infra and the real worker module.
 *
 * What only this file can prove: `req.rawBody` is what the HMAC is checked
 * against, so the signed door has to be driven through Express's parser — the
 * unit matrix in `note-ingest.spec.ts` hands the controller a buffer. The
 * harness (`test/e2e-app.ts`) therefore carries `main.ts`'s `rawBody` option and
 * its `HTTP_BODY_LIMIT` parser; without them every delivery here is a 401 and
 * the 1 MiB refusal is unreachable behind body-parser's 100 kB default.
 *
 * The person is the run's own (a per-run address, its own switch, its own
 * keys) and `afterAll` deletes what it wrote by owner — never the shared dev
 * principal's. The 429 case mints a key for a *second* source so its 60 hits
 * cannot strangle the deliveries that come after it.
 *
 * Needs `make infra-up` and a migrated database; not part of `make verify`:
 * `pnpm --filter @knowledge/api exec vitest run --config ./vitest.config.e2e.ts test/note-ingest.e2e-spec.ts`
 */

/** The segments every transcript delivery carries: a phone and an email, so masking is proven at the wire. */
const SEGMENTS = [
  { i: 0, start: 0, end: 1.5, text: 'Позвони на +7 999 123-45-67' },
  { i: 1, start: 1.5, end: 3, text: 'и напиши anna@example.com сегодня.' },
];

/** The same two segments after `createMasker` — one placeholder per value, in order. */
const MASKED = ['Позвони на [PHONE_1]', 'и напиши [EMAIL_1] сегодня.'];

/** The en catalogue, so a refusal is asserted by the message its key renders rather than by its status alone. */
const CATALOGUE = JSON.parse(readFileSync(join(import.meta.dirname, '../src/i18n/en/error.json'), 'utf8')) as Record<
  'note',
  Record<string, string>
>;

/** One `error.*` message as the catalogue spells it, with its `{placeholders}` filled. */
function message(key: string, args: Record<string, string | number> = {}): string {
  const text = CATALOGUE.note[key];
  if (text === undefined) throw new Error(`the en catalogue has no note.${key}`);
  return Object.entries(args).reduce((filled, [name, value]) => filled.replaceAll(`{${name}}`, String(value)), text);
}

/** Polls `read` until it answers, the analytics spec's helper: a job settles in seconds, but a worker tick is not free. */
async function until<T>(read: () => Promise<T | null | undefined>, what: string, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** What one minted key is, as the caller holds it: the id it names and the secret it signs with. */
interface Key {
  keyId: string;
  secret: string;
}

describe('signed note ingestion, end to end (e2e, #1476)', () => {
  const nonce = randomBytes(4).toString('hex');
  /** The person's own address, unique per run: two runs against one database must not share keys, notes or a switch. */
  const email = `note-ingest-e2e-${nonce}@example.test`;
  let app: INestApplication;
  let prisma: PrismaService;
  let config: ConfigService;
  let storage: StorageService;
  let session: string;
  let sessionId: string;
  let userId: string;
  let zoomKey: Key;
  let slackKey: Key;
  let revokedKey: Key;

  const http = () => request(app.getHttpServer());
  const auth = () => ({ Authorization: `Bearer ${session}` });
  const ok = (code: number) => (res: request.Response) => {
    if (res.status !== code) throw new Error(`${res.status} (wanted ${code}): ${JSON.stringify(res.body)}`);
  };

  /** A Zoom-shaped delivery body: the required three fields, a stamp and a transcript. `extra` overrides a field. */
  function delivery(externalId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      title: `Call ${nonce}`,
      source: 'zoom',
      externalId,
      occurredAt: '2026-11-30T09:00:00.000Z',
      transcript: SEGMENTS,
      ...extra,
    };
  }

  /**
   * One signed delivery, byte for byte: the string sent is the string signed,
   * which is the whole point of the route. `keyId` and `signature` are
   * overridable so a refusal case can lie about exactly one of them.
   */
  function deliver(
    body: unknown,
    opts: { key?: Key; keyId?: string; timestamp?: number; signature?: string } = {},
  ): request.Test {
    const key = opts.key ?? zoomKey;
    const text = JSON.stringify(body);
    const timestamp = opts.timestamp ?? Math.floor(Date.now() / 1000);
    const signature =
      opts.signature ?? `sha256=${createHmac('sha256', key.secret).update(`${timestamp}.${text}`).digest('hex')}`;
    return http()
      .post('/v1/notes/ingest')
      .set('Content-Type', 'application/json')
      .set('X-Knowledge-Key-Id', opts.keyId ?? key.keyId)
      .set('X-Knowledge-Timestamp', String(timestamp))
      .set('X-Knowledge-Signature', signature)
      .send(text);
  }

  /** A key minted through the session route the person actually uses, never inserted behind it. */
  async function mint(source: NoteIngestSource, label: string): Promise<Key> {
    const res = await http().post('/v1/me/notes/ingest-keys').set(auth()).send({ source, label }).expect(ok(201));
    const minted = res.body as NoteIngestKeyMintResponse;
    expect(minted).toMatchObject({ source, label });
    expect(minted.secret.length).toBeGreaterThan(40);
    return { keyId: minted.keyId, secret: minted.secret };
  }

  /** The notes this person owns, and the jobs those notes own — the two counters a refusal case compares. */
  const noteIds = async (): Promise<string[]> =>
    (await prisma.note.findMany({ where: { ownerId: userId }, select: { id: true } })).map((row) => row.id);
  const jobCount = async (): Promise<number> => {
    const ids = await noteIds();
    return ids.length ? prisma.noteJob.count({ where: { noteId: { in: ids } } }) : 0;
  };
  /**
   * How many notes *anywhere* name this source record. A refusal that writes a
   * row under another owner — or under none — would escape a count narrowed to
   * this run's person, and this is the check that would catch it.
   */
  const notesFor = (externalId: string): Promise<number> => prisma.note.count({ where: { externalId } });

  /** The note's one audit job, once the worker has settled it; a failed job fails the case with its message. */
  async function auditJob(noteId: string) {
    return until(async () => {
      const rows = await prisma.noteJob.findMany({
        where: { noteId, type: 'audit' },
        select: { status: true, error: true, payload: true },
      });
      if (rows.length === 0) return undefined;
      if (rows[0]!.status === 'failed') throw new Error(`the audit job failed: ${JSON.stringify(rows[0]!.error)}`);
      return rows[0]!.status === 'done' ? rows : undefined;
    }, `note ${noteId}'s audit job to settle`);
  }

  /** The note at `GET /v1/notes/:id`, the read a person performs, so a status is never read off the database alone. */
  async function detail(id: string) {
    const res = await http().get(`/v1/notes/${id}`).set(auth()).expect(ok(200));
    return (res.body as NoteDetailResponse).note;
  }

  beforeAll(async () => {
    // Before the app module is imported: ConfigModule validates the env once, and `.env` ships the ceiling off.
    process.env.AUTH_MODE = 'api-key';
    process.env.NOTES_ENABLED = 'true';
    // The key an ingestion secret is sealed with. The dev `.env` leaves it empty (every reader that needs one refuses),
    // so the run hands the app its own fixed 32 bytes — no real secret, and the mint/verify path is the one under test.
    process.env.SETTINGS_ENCRYPTION_KEY = Buffer.alloc(32, 3).toString('base64');

    // Sequential, never one `Promise.all` (#1516): `NotesWorkerModule` pulls `@nestjs/bullmq` →
    // `@nestjs/bull-shared`, whose CJS `require('@nestjs/core')` raced `./e2e-app.js`'s ESM load of
    // the same module — "Cannot require() ES Module … because it is not yet fully loaded".
    const { createE2eApp } = await import('./e2e-app.js');
    const { NotesWorkerModule } = await import('../src/notes/notes-worker.module.js');
    const { PrismaService } = await import('../src/prisma/prisma.service.js');
    const { SessionsService } = await import('../src/auth/sessions.service.js');
    const { NoteSettingsService } = await import('../src/notes/note-settings.service.js');
    const { StorageService } = await import('../src/storage/storage.service.js');
    app = await createE2eApp([NotesWorkerModule]);
    prisma = app.get(PrismaService);
    config = app.get(ConfigService);
    storage = app.get(StorageService);

    const user = await prisma.user.create({
      data: { email, displayName: 'Note ingest e2e', isAdmin: false, emailVerifiedAt: new Date() },
    });
    userId = user.id;
    // The person's switch defaults off; an absent row reads as off, so the run turns it on for its own person only.
    await app.get(NoteSettingsService).setEnabled(userId, true);
    const created = await app.get(SessionsService).create(userId);
    session = created.token;
    sessionId = created.session.id;

    zoomKey = await mint('zoom', 'e2e zoom');
    // A second source, so the 429 case's 60 hits cannot strangle the zoom key's later deliveries.
    slackKey = await mint('slack', 'e2e slack');
    revokedKey = await mint('webhook', 'e2e revoked');
    await http().delete(`/v1/me/notes/ingest-keys/${revokedKey.keyId}`).set(auth()).expect(ok(204));
  }, 120_000);

  afterAll(async () => {
    if (app) {
      if (userId) {
        // Every object this run wrote goes before its row, and the rows the run owns go with it by owner id — the 429
        // loop and the audit jobs make a hand-kept id list impractical.
        const rows = await prisma.note.findMany({ where: { ownerId: userId }, select: { id: true, audioKey: true } });
        for (const row of rows) if (row.audioKey) await storage.purgeObjectVersions(row.audioKey).catch(() => undefined);
        const ids = rows.map((row) => row.id);
        await prisma.noteJob.deleteMany({ where: { noteId: { in: ids } } });
        await prisma.noteReference.deleteMany({ where: { noteId: { in: ids } } });
        await prisma.noteFinding.deleteMany({ where: { noteId: { in: ids } } });
        await prisma.note.deleteMany({ where: { ownerId: userId } });
        await prisma.noteIngestKey.deleteMany({ where: { ownerId: userId } });
        await prisma.aiUsage.deleteMany({ where: { userId } });
        await prisma.noteSettings.deleteMany({ where: { userId } });
        if (sessionId) await prisma.session.deleteMany({ where: { id: sessionId } });
        // The run's person is its own (a per-run address), so it goes too: keeping it would leave one orphan account
        // per run. No FK on a user column, so this cannot strand anything the deletes above did not already take.
        await prisma.user.deleteMany({ where: { id: userId } });
      }
      await app.close();
    }
  });

  it('creates one note and one audit for a Zoom payload delivered twice, answering the same Location', async () => {
    const externalId = `zoom-replay-${nonce}`;
    const body = delivery(externalId);

    const first = await deliver(body).expect(ok(202));
    const noteId = (first.body as NoteIngestResponse).noteId;
    expect(first.body).toEqual({ noteId });
    expect(first.headers.location).toBe(`/v1/notes/${noteId}`);

    // The replay: the same source record again, and the answer is the note the first delivery wrote.
    const second = await deliver(body).expect(ok(202));
    expect(second.headers.location).toBe(first.headers.location);
    expect(second.body).toEqual(first.body);

    const rows = await prisma.note.findMany({ where: { ownerId: userId, source: 'zoom', externalId } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: noteId, ownerId: userId, status: 'ready' });

    // "Audited once" is the audit *job* row, not `auditedAt`: this person has no workspace, so the pass plans
    // nothing and the stamp stays null — correct behaviour, and the replay claimed no second pass.
    const jobs = await auditJob(noteId);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.payload).toMatchObject({ planned: 0 });
    const stored = await prisma.note.findUniqueOrThrow({ where: { id: noteId }, select: { auditedAt: true } });
    expect(stored.auditedAt).toBeNull();

    const note = await detail(noteId);
    expect(note).toMatchObject({ status: 'ready', source: 'zoom', externalId, stage: null, error: null });
    expect(note.transcript!.map((segment) => segment.text)).toEqual(MASKED);
    // The audit settles on a worker tick, so the case may not be judged by vitest's 5 s default.
  }, 30_000);

  it('lands a transcript-only delivery ready, masked, with its one audit', async () => {
    const externalId = `zoom-once-${nonce}`;
    const res = await deliver({ title: `Solo ${nonce}`, source: 'zoom', externalId, transcript: SEGMENTS }).expect(ok(202));
    const noteId = (res.body as NoteIngestResponse).noteId;
    expect(res.headers.location).toBe(`/v1/notes/${noteId}`);

    const note = await detail(noteId);
    expect(note).toMatchObject({ status: 'ready', source: 'zoom', externalId, title: `Solo ${nonce}` });
    // Masked before the row existed: the stored text is the placeholder, never the spoken value.
    expect(note.transcript!.map((segment) => segment.text)).toEqual(MASKED);

    const jobs = await auditJob(noteId);
    expect(jobs).toHaveLength(1);
  }, 30_000);

  it('answers one 401 for a bad signature, an unknown key, a revoked key and a stale stamp', async () => {
    const before = await prisma.note.count({ where: { ownerId: userId } });
    const body = delivery(`auth-${nonce}`);
    const stamp = Math.floor(Date.now() / 1000);

    const responses = [
      // The right key, the wrong secret: a signature over the body under some other key.
      await deliver(body, { signature: `sha256=${'0'.repeat(64)}` }).expect(ok(401)),
      // An id no row answers for, signed with a real secret.
      await deliver(body, { keyId: randomUUID() }).expect(ok(401)),
      // A key that verified yesterday and was revoked today.
      await deliver({ ...body, source: 'webhook' }, { key: revokedKey }).expect(ok(401)),
      // A correct HMAC over a stamp an hour old: the stamp is inside the signed string, so only the window refuses.
      await deliver(body, { timestamp: stamp - 3600 }).expect(ok(401)),
    ];

    // One status and one body, field by field — the id, the stamp and the request id are the only things that
    // differ, and comparing them would hide the leak a distinct message would be.
    const comparable = (payload: Record<string, unknown>) => {
      const { requestId: _requestId, timestamp: _timestamp, ...rest } = payload;
      return rest;
    };
    expect(new Set(responses.map((res) => JSON.stringify(comparable(res.body as Record<string, unknown>)))).size).toBe(1);
    for (const res of responses) {
      expect(res.body).toMatchObject({
        statusCode: 401,
        code: 'UNAUTHENTICATED',
        message: message('ingestUnauthorized'),
        path: '/v1/notes/ingest',
      });
      expect(res.body.details).toBeUndefined();
    }
    expect(await prisma.note.count({ where: { ownerId: userId } })).toBe(before);
    expect(await notesFor(`auth-${nonce}`)).toBe(0);
  });

  it('refuses a body over 1 MiB with its own 413, before any row exists', async () => {
    const before = await prisma.note.count({ where: { ownerId: userId } });
    const jobs = await jobCount();
    // A valid DTO plus a huge unknown field: `whitelist` strips `padding` without an error, so the request reaches
    // the controller's first line — a huge `transcript` would fail validation in the pipe and prove the wrong cap.
    const body = {
      title: 'Big',
      source: 'zoom',
      externalId: `big-${nonce}`,
      transcript: [{ i: 0, start: 0, end: 1, text: 'x' }],
      padding: 'a'.repeat(1_100_000),
    };
    // The ceiling the app was built with, and the size it will quote back: the 1 MiB the brief pins, not a copy.
    const limit = config.get('NOTE_INGEST_MAX_BYTES', { infer: true });
    expect(limit).toBe(1_048_576);
    const sent = Buffer.byteLength(JSON.stringify(body));

    const res = await deliver(body).expect(ok(413));
    expect(res.body.message).toBe(message('ingestTooLarge', { size: formatBytes(sent), limit: formatBytes(limit) }));
    expect(await prisma.note.count({ where: { ownerId: userId } })).toBe(before);
    expect(await notesFor(`big-${nonce}`)).toBe(0);
    expect(await jobCount()).toBe(jobs);
  });

  it('refuses a private audioUrl before a row, a job or a fetch exists', async () => {
    const before = await prisma.note.count({ where: { ownerId: userId } });
    const jobs = await jobCount();
    const res = await deliver({ title: `Private ${nonce}`, source: 'zoom', externalId: `private-${nonce}`, audioUrl: 'https://127.0.0.1/x.mp3' }).expect(
      ok(400),
    );
    // The message, not only the status: `urlNotHttps` answers 400 too, and only one of them is the address rule.
    expect(res.body.message).toBe(message('urlPrivate', { address: '127.0.0.1' }));
    expect(await prisma.note.count({ where: { ownerId: userId } })).toBe(before);
    expect(await notesFor(`private-${nonce}`)).toBe(0);
    expect(await jobCount()).toBe(jobs);
  });

  it('rate-limits a key that keeps delivering the wrong source, and writes nothing while it does', async () => {
    // The limiter is a fixed one-minute window: a loop that started in the last second of one would need 60 more
    // deliveries than the cap allows. Wait for a fresh window, which costs at most the window's remainder.
    const intoWindow = Date.now() % 60_000;
    if (intoWindow > 40_000) await new Promise((resolve) => setTimeout(resolve, 60_000 - intoWindow + 50));

    const before = await prisma.note.count({ where: { ownerId: userId } });
    // A `slack` key delivering `zoom` bodies: the signature verifies and the delivery counts a hit *before* the source
    // is compared, so this burns the limiter without writing notes — and it is `slack`'s own counter, so the zoom
    // key's budget is untouched for the cases after it.
    const body = { title: `Wrong ${nonce}`, source: 'zoom', externalId: `wrong-${nonce}`, transcript: SEGMENTS };
    let limited: request.Response | undefined;
    for (let attempt = 0; attempt < 70 && !limited; attempt += 1) {
      const res = await deliver(body, { key: slackKey });
      if (res.status === 429) {
        limited = res;
        break;
      }
      expect(res.status).toBe(400);
      expect(res.body.message).toBe(message('ingestSource', { source: 'slack', given: 'zoom' }));
    }

    expect(limited, '70 signed deliveries should exhaust a 60-a-minute window').toBeDefined();
    // The header is promised, not only the status: a client that retries on a 429 with no delay retries immediately.
    expect(limited!.headers['retry-after']).toBe('60');
    expect(limited!.body).toMatchObject({ statusCode: 429, code: 'RATE_LIMITED', message: message('ingestRateLimited') });
    expect(await prisma.note.count({ where: { ownerId: userId } })).toBe(before);
    expect(await notesFor(`wrong-${nonce}`)).toBe(0);
    // A minute of deliveries plus the wait for a fresh window is well past the default 5 s; the cap is the window.
  }, 60_000);

  it('accepts an audioUrl delivery and fails its fetch at `fetching`, with one failed job and no audit', async () => {
    const externalId = `link-${nonce}`;
    // `https://example.com/` passes the create-time guard (a public address), answers 200 `text/html` and has no
    // extension in its path, so the worker refuses it at `fetching`. The message is deliberately not asserted: an
    // offline runner fails at the same stage with a network error, and the stage is the criterion.
    const res = await deliver({ title: `Link ${nonce}`, source: 'zoom', externalId, audioUrl: 'https://example.com/' }).expect(ok(202));
    const noteId = (res.body as NoteIngestResponse).noteId;
    expect(res.headers.location).toBe(`/v1/notes/${noteId}`);
    // The answer is the note id alone: the fetch is the worker's, never the request's.
    expect(res.body).toEqual({ noteId });

    const failed = await until(
      async () => {
        const note = await detail(noteId);
        if (note.status === 'ready') throw new Error(`note ${noteId} is ready, not a failed fetch`);
        return note.status === 'failed' ? note : undefined;
      },
      `note ${noteId} to fail its fetch`,
    );
    expect(failed).toMatchObject({ status: 'failed', stage: 'fetching', transcript: null });
    expect(failed.error).toBeTruthy();

    // One job, and it is the failed fetch's: an `audioUrl` create is claimed by its transcription settle, never by
    // the signed route, so no audit row exists for it.
    const jobs = await prisma.noteJob.findMany({ where: { noteId }, select: { type: true, status: true } });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ type: 'transcribe', status: 'failed' });

    // A `fetching` failure has no bytes to resume, so retry is the shipped 409 — not an endless second attempt.
    const retried = await http().post(`/v1/notes/${noteId}/retry`).set(auth()).expect(ok(409));
    expect(retried.body.message).toBe(message('notRetryable'));
    // The fetch runs in the worker and the poll above allows 30 s, so the case may not be judged by 5 s.
  }, 60_000);

  /**
   * #1507 — the idempotent audio-shaped delivery (docs/features/88 § Ingestion, "Idempotency"): a delivery the
   * worker has to transcribe owns exactly one `note_jobs` row, and the replay answers the first note without
   * writing a second note, a second job or a second object. The transcript-shaped replay is the case above;
   * this one is the shape that queues work.
   *
   * The link is the shipped case's public URL, not a local server: `NotesService.create` refuses any address
   * that is not the public internet (`safe-url.ts`, `urlNotHttps`/`urlPrivate`), so a `node:http` server on
   * 127.0.0.1 could never reach this route. What this case asserts is the rows, and they are written by the
   * create before any byte moves; the link answers 200 `text/html` with no extension notes take, so the
   * worker refuses it at `fetching` and the note never settles `ready` — the same idempotency holds either
   * way, and the case waits for that failure before it asserts an absence.
   */
  it('queues one transcribe job for an audio-shaped delivery, and the replay duplicates neither note nor job', async () => {
    const externalId = `audio-replay-${nonce}`;
    const body = { title: `Audio ${nonce}`, source: 'zoom', externalId, audioUrl: 'https://example.com/' };

    const first = await deliver(body).expect(ok(202));
    const noteId = (first.body as NoteIngestResponse).noteId;
    expect(first.headers.location).toBe(`/v1/notes/${noteId}`);
    expect(first.body).toEqual({ noteId });

    // The create wrote one note and one `transcribe` job, and the signed route claimed no audit: an
    // `audioUrl` note is audited by its transcription settle, which this link never reaches.
    const notes = await prisma.note.findMany({ where: { ownerId: userId, source: 'zoom', externalId }, select: { id: true, audioKey: true } });
    expect(notes).toHaveLength(1);
    expect(notes[0]!.id).toBe(noteId);
    const jobsAfterFirst = await prisma.noteJob.findMany({ where: { noteId }, select: { type: true } });
    expect(jobsAfterFirst.map((job) => job.type)).toEqual(['transcribe']);
    expect(await prisma.noteJob.count({ where: { noteId, type: 'audit' } })).toBe(0);

    // The replay: the same source record again, answered with the first delivery's note and writing nothing.
    const second = await deliver(body).expect(ok(202));
    expect(second.headers.location).toBe(first.headers.location);
    expect(second.body).toEqual(first.body);

    expect(await prisma.note.count({ where: { ownerId: userId, source: 'zoom', externalId } })).toBe(1);
    // The attempt settles before the absence checks: a 200 `text/html` answer with no extension notes take is
    // refused at `fetching`, so the worker is done and a late audit claim or object write cannot hide.
    const settled = await until(
      async () => {
        const note = await detail(noteId);
        return note.status === 'failed' ? note : undefined;
      },
      `note ${noteId} to settle its refused fetch`,
    );
    expect(settled).toMatchObject({ status: 'failed', stage: 'fetching' });
    // Still exactly one job, of either status: the replay queued no second transcription.
    expect(await prisma.noteJob.count({ where: { noteId } })).toBe(1);
    // And no audit was claimed when the attempt ended, because it never transcribed.
    expect(await prisma.noteJob.count({ where: { noteId, type: 'audit' } })).toBe(0);
    // No second audio object either: the note names none, and the key a fetched recording would land on is empty.
    const row = await prisma.note.findUniqueOrThrow({ where: { id: noteId }, select: { audioKey: true } });
    expect(row.audioKey).toBeNull();
    expect(await storage.headObject(storage.noteObjectKey(userId, noteId, 'source.mp3'))).toBeNull();
  }, 60_000);
});
