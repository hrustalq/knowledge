import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { CreateNoteResponse, NoteDetail, NoteDetailResponse, NoteSearchResponse, NoteStatus } from '@knowledge/contracts';
import request from 'supertest';
import type { NoteRetentionSweeper } from '../src/notes/note-retention.sweeper.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import type { StorageService } from '../src/storage/storage.service.js';

/**
 * #1428 — phase 2's acceptance (docs/features/88, #1393) end to end against
 * live infra and a fake speech server: a reserved recording becomes a note
 * through the real worker module, a speech server that is down leaves the note
 * `failed` at `transcribing` and a retry finishes it, retention purges the
 * audio while the transcript stays, and a private `audioUrl` is refused before
 * any fetch.
 *
 * Like `analytics-flow.e2e-spec.ts` it forces `AUTH_MODE=api-key` and acts as a
 * person of its own (not the shared dev principal), so every row this run
 * writes belongs to it and `afterAll` deletes it. The speech server is a local
 * `node:http` fake: an `openai-compatible` answer carries segments and no
 * speakers, because only the gen-api branch reads `TRANSCRIPTION_SPEAKERS`.
 * The speaker path is pinned in `speech.spec.ts`; the live 29-minute run #1393's
 * first criterion wants is blocked by the gen-api network's 1200 s request cap
 * (#1433), not by this code.
 *
 * Needs `make infra-up` and a migrated database; not part of `make verify`:
 * `pnpm --filter @knowledge/api exec vitest run --config ./vitest.config.e2e.ts test/notes-audio.e2e-spec.ts`
 */

const run = promisify(execFile);

/** The two segments the fake server answers with: a phone and an email, so masking is proven at the HTTP edge. */
const ANSWER = {
  text: 'Позвони на +7 999 123-45-67 и напиши anna@example.com сегодня.',
  language: 'ru',
  segments: [
    { start: 0, end: 1.5, text: 'Позвони на +7 999 123-45-67' },
    { start: 1.5, end: 3, text: 'и напиши anna@example.com сегодня.' },
  ],
};

const MASKED = ['Позвони на [PHONE_1]', 'и напиши [EMAIL_1] сегодня.'];

/** The English catalogue, so a refusal is asserted by the message its key renders rather than by the exception class. */
const CATALOGUE = JSON.parse(readFileSync(join(import.meta.dirname, '../src/i18n/en/error.json'), 'utf8')) as Record<
  'note' | 'memo',
  Record<string, string>
>;

/** One `error.*` message as the en catalogue spells it, with its `{placeholders}` filled. */
function message(namespace: 'note' | 'memo', key: string, args: Record<string, string | number> = {}): string {
  const text = CATALOGUE[namespace][key];
  if (text === undefined) throw new Error(`the en catalogue has no ${namespace}.${key}`);
  return Object.entries(args).reduce((filled, [name, value]) => filled.replaceAll(`{${name}}`, String(value)), text);
}

/**
 * The fake speech server's one route. It drains the multipart body before
 * answering — a server that replied before reading it would race the client's
 * upload — and counts the requests, which is how a case proves the whisper path
 * was (or was not) reached.
 */
function speechHandler(count: { requests: number }) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'POST' || req.url !== '/audio/transcriptions') {
      res.writeHead(404).end();
      return;
    }
    count.requests += 1;
    for await (const _chunk of req) {
      // Drained on purpose: the answer stands for what the file said.
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(ANSWER));
  };
}

/** Starts a server on `port` (0 = ephemeral, the port given back) — the same object is re-listened to heal the fake. */
async function listen(server: Server, port = 0): Promise<number> {
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

/** Closes the server and every open connection, so the next fetch is a real `ECONNREFUSED`, not a hung socket. */
async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

/** Polls `read` until it answers, the analytics spec's helper: a note settles in seconds, but a fake server plus ffmpeg is not free. */
async function until<T>(read: () => Promise<T | null | undefined>, what: string, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

describe('a recorded note, end to end (e2e, #1428)', () => {
  const nonce = randomBytes(4).toString('hex');
  const requests = { requests: 0 };
  const noteIds: string[] = [];
  let app: INestApplication;
  let prisma: PrismaService;
  let config: ConfigService;
  /** The person's own address, unique per run: two runs against one database must not share usage rows, notes or a switch. */
  const email = `notes-audio-e2e-${nonce}@example.test`;

  let storage: StorageService;
  let sweeper: NoteRetentionSweeper;
  let session: string;
  let sessionId: string;
  let userId: string;
  let speech: Server;
  let speechPort: number;
  let fixtureDir: string;
  let audio: Buffer;
  /** The 30-minute recording the milestone case reserves: 1800 s at 32 kbps mono is ~7 MB, and the worker cuts it in three. */
  let longAudio: Buffer;

  const http = () => request(app.getHttpServer());
  const auth = () => ({ Authorization: `Bearer ${session}` });
  const ok = (code: number) => (res: request.Response) => {
    if (res.status !== code) throw new Error(`${res.status} (wanted ${code}): ${JSON.stringify(res.body)}`);
  };

  /** The presigned PUT of a reservation: two headers, the bucket's own, no bearer token involved. */
  async function upload(url: string, headers: Record<string, string>, body: Buffer): Promise<void> {
    // A copy into its own view: `fetch` types a Node Buffer out of `BodyInit`, and the length must stay the signed one.
    const res = await fetch(url, { method: 'PUT', headers, body: new Uint8Array(body) });
    if (res.status !== 200) throw new Error(`PUT ${res.status}: ${await res.text()}`);
  }

  /**
   * Create an audio note and put its bytes up: the two steps every recording case starts with.
   * `durationSeconds` is the claim the create checks against `MEMO_MAX_MINUTES`; the probe later
   * replaces it with the file's own length.
   */
  async function reserveRecording(bytes: Buffer, durationSeconds: number, filename = 'walk.mp3', title = `Walk ${nonce}`): Promise<string> {
    const created = await http()
      .post('/v1/notes')
      .set(auth())
      .send({ title, audio: { filename, contentType: 'audio/mpeg', sizeBytes: bytes.length, durationSeconds } })
      .expect(ok(201));
    const { note, upload: ticket } = created.body as CreateNoteResponse;
    noteIds.push(note.noteId);
    expect(note).toMatchObject({ source: 'audio', status: 'draft', transcript: null });
    expect(ticket).toMatchObject({ method: 'PUT', headers: { 'Content-Type': 'audio/mpeg' } });
    await upload(ticket!.url, ticket!.headers, bytes);
    return note.noteId;
  }

  /** The three-second case's reservation, kept by name so the earlier cases read as they always did. */
  async function reserve(): Promise<string> {
    return reserveRecording(audio, 3);
  }

  /** Confirm the bytes landed: the answer is `transcribing`, and the `NoteJob` that will do the work is queued. */
  async function finalize(id: string): Promise<void> {
    const res = await http().post(`/v1/notes/${id}/audio/finalize`).set(auth()).expect(ok(201));
    expect((res.body as NoteDetailResponse).note.status).toBe('transcribing');
  }

  /**
   * The note once it reaches `status`. A note that settles the other way fails
   * the case with its stage and message, so a broken run reports why instead of
   * hanging until the timeout.
   */
  async function waitFor(id: string, status: Extract<NoteStatus, 'ready' | 'failed'>, ms = 120_000): Promise<NoteDetail> {
    return until(
      async () => {
        const { note } = (await http().get(`/v1/notes/${id}`).set(auth()).expect(ok(200))).body as NoteDetailResponse;
        if (note.status === status) return note;
        if (note.status === 'ready' || note.status === 'failed') {
          throw new Error(`note ${id} is ${note.status} at ${note.stage}, not ${status}: ${note.error}`);
        }
        return undefined;
      },
      `note ${id} to be ${status}`,
      ms,
    );
  }

  /** The `transcription` rows this person wrote since `since`: one per attempt that reached ffprobe. */
  const usageRows = (since: number) =>
    prisma.aiUsage.findMany({
      where: { userId, operation: 'transcription', createdAt: { gte: new Date(since) } },
      orderBy: { createdAt: 'asc' },
    });

  beforeAll(async () => {
    fixtureDir = await mkdtemp(join(tmpdir(), 'notes-audio-e2e-'));
    const source = join(fixtureDir, 'source.mp3');
    // A real recording, because the worker's ffprobe/ffmpeg are the pipeline under test; three seconds of silence is one chunk.
    await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '3', '-c:a', 'libmp3lame', '-b:a', '32k', source]);
    audio = await readFile(source);
    // The milestone's 30-minute recording (#1507): same recipe, 1800 seconds, so the 600 s chunking is the
    // real one — and its size stays inside MEMO_MAX_BYTES, which a two-hour WAV would not.
    const longSource = join(fixtureDir, 'long.mp3');
    await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '1800', '-c:a', 'libmp3lame', '-b:a', '32k', longSource]);
    longAudio = await readFile(longSource);

    // The fake server first: its port is the env the app validates once, below.
    speech = createServer(speechHandler(requests));
    speechPort = await listen(speech);

    // Before the app module is imported: ConfigModule validates the env once, and a top-level import would beat this.
    process.env.AUTH_MODE = 'api-key';
    process.env.NOTES_ENABLED = 'true';
    process.env.TRANSCRIPTION_PROVIDER = 'openai-compatible';
    process.env.TRANSCRIPTION_MODEL = 'whisper-1';
    process.env.TRANSCRIPTION_BASE_URL = `http://127.0.0.1:${speechPort}`;
    process.env.TRANSCRIPTION_SPEAKERS = 'false';

    // Sequential, never one `Promise.all` (#1516): `NotesWorkerModule` pulls `@nestjs/bullmq` →
    // `@nestjs/bull-shared`, whose CJS `require('@nestjs/core')` raced `./e2e-app.js`'s ESM load of
    // the same module — "Cannot require() ES Module … because it is not yet fully loaded".
    const { createE2eApp } = await import('./e2e-app.js');
    const { NotesWorkerModule } = await import('../src/notes/notes-worker.module.js');
    const { PrismaService } = await import('../src/prisma/prisma.service.js');
    const { SessionsService } = await import('../src/auth/sessions.service.js');
    const { NoteSettingsService } = await import('../src/notes/note-settings.service.js');
    const { NoteRetentionSweeper } = await import('../src/notes/note-retention.sweeper.js');
    const { StorageService } = await import('../src/storage/storage.service.js');
    app = await createE2eApp([NotesWorkerModule]);
    prisma = app.get(PrismaService);
    config = app.get(ConfigService);
    storage = app.get(StorageService);
    sweeper = app.get(NoteRetentionSweeper);

    const user = await prisma.user.upsert({
      where: { email },
      update: { isAdmin: false, emailVerifiedAt: new Date() },
      create: { email, displayName: 'Notes audio e2e', isAdmin: false, emailVerifiedAt: new Date() },
    });
    userId = user.id;
    // The person's switch defaults off; an absent row reads as off, so the run turns it on for its own person only.
    await app.get(NoteSettingsService).setEnabled(userId, true);
    const created = await app.get(SessionsService).create(userId);
    session = created.token;
    sessionId = created.session.id;
  }, 180_000);

  afterAll(async () => {
    if (app) {
      if (userId) {
        // Every object this run wrote goes before its row, and the rows the run owns go with it: the analytics spec's rule.
        const rows = await prisma.note.findMany({ where: { id: { in: noteIds } }, select: { audioKey: true } });
        for (const row of rows) if (row.audioKey) await storage.purgeObjectVersions(row.audioKey).catch(() => undefined);
        await prisma.noteJob.deleteMany({ where: { noteId: { in: noteIds } } });
        await prisma.note.deleteMany({ where: { id: { in: noteIds } } });
        await prisma.aiUsage.deleteMany({ where: { userId } });
        await prisma.noteSettings.deleteMany({ where: { userId } });
        if (sessionId) await prisma.session.deleteMany({ where: { id: sessionId } });
        // The run's person is its own (a per-run address), so it goes too: keeping it would leave one orphan account
        // per run. No FK on a user column, so this cannot strand anything the deletes above did not already take.
        await prisma.user.deleteMany({ where: { id: userId } });
      }
      await app.close();
    }
    if (speech) await close(speech).catch(() => undefined);
    if (fixtureDir) await rm(fixtureDir, { recursive: true, force: true });
  });

  it('transcribes a reserved recording into masked segments, one call and one usage row', async () => {
    const started = Date.now();
    const before = requests.requests;
    const id = await reserve();
    await finalize(id);

    const note = await waitFor(id, 'ready');
    expect(note).toMatchObject({ status: 'ready', stage: null, error: null, language: 'ru', source: 'audio' });
    // Offsets on the recording's own clock, one per segment the server answered, masked before the write.
    expect(note.transcript).toHaveLength(2);
    expect(note.transcript!.map((segment) => segment.i)).toEqual([0, 1]);
    expect(note.transcript!.map((segment) => [segment.start, segment.end])).toEqual([
      [0, 1.5],
      [1.5, 3],
    ]);
    expect(note.transcript!.map((segment) => segment.text)).toEqual(MASKED);
    // The length is a column, not a wire field: the probe's rounded seconds, and the same number the usage row bills.
    const stored = await prisma.note.findUniqueOrThrow({ where: { id }, select: { durationSeconds: true } });
    expect(stored.durationSeconds).toBeGreaterThanOrEqual(3);
    expect(stored.durationSeconds).toBeLessThanOrEqual(4);

    // One request and one row, counted against this case's own start: the file is one chunk and the server reports no
    // cost, so the row records none rather than a made-up zero ruble.
    expect(requests.requests).toBe(before + 1);
    const rows = await until(
      async () => {
        const found = await usageRows(started);
        return found.length ? found : undefined;
      },
      'the transcription usage row',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ provider: 'openai-compatible', model: 'whisper-1', ok: true, costMicros: null });
    expect(rows[0]!.audioSeconds).toBe(stored.durationSeconds);
  });

  it('a speech server that is down fails the note at transcribing, and retry finishes it whole', async () => {
    const before = requests.requests;
    await close(speech);
    const id = await reserve();
    const started = Date.now();
    await finalize(id);

    const failed = await waitFor(id, 'failed');
    // A refused connection, not a 500: the client cannot reach the server and says so. No partial transcript either.
    expect(failed).toMatchObject({ status: 'failed', stage: 'transcribing', transcript: null, error: message('memo', 'speechServerDown') });
    // Nothing reached a handler: the server was closed, so the counter cannot have moved.
    expect(requests.requests).toBe(before);
    // The attempt reached ffprobe, so it is billed once — a failed transcription still cost the probe.
    const failedRows = await until(
      async () => {
        const found = await usageRows(started);
        return found.length ? found : undefined;
      },
      'the failed attempt’s usage row',
    );
    expect(failedRows).toHaveLength(1);
    expect(failedRows[0]).toMatchObject({ ok: false, error: message('memo', 'speechServerDown') });

    // The server comes back on the same port — the app's client reads its URL once, so that is where it must return.
    await listen(speech, speechPort);
    const retried = await http().post(`/v1/notes/${id}/retry`).set(auth()).expect(ok(201));
    expect((retried.body as NoteDetailResponse).note).toMatchObject({ status: 'transcribing', stage: null, error: null });

    const note = await waitFor(id, 'ready');
    // The whole transcript, not a fragment: both segments, both masked, and no failure left on the note.
    expect(note).toMatchObject({ status: 'ready', stage: null, error: null });
    expect(note.transcript!.map((segment) => segment.text)).toEqual(MASKED);
    // Exactly one handler call for the retry: the down attempt never reached one.
    expect(requests.requests).toBe(before + 1);
  });

  it('retention purges every version of the audio and keeps the note readable', async () => {
    const id = noteIds[0]!;
    const row = await prisma.note.findUniqueOrThrow({ where: { id }, select: { audioKey: true } });
    expect(row.audioKey).toBeTruthy();
    // The version the upload wrote: after the sweep this exact version must be gone, not merely hidden behind a marker.
    const head = await storage.headObject(row.audioKey!);
    expect(head?.versionId).toBeTruthy();
    const days = config.get('NOTE_AUDIO_RETENTION_DAYS', { infer: true });
    expect(days).toBeGreaterThan(0);
    // One clock for the note's age and the sweep, so the guard below judges exactly the rows the sweep will select.
    const now = new Date();
    const cutoff = new Date(now.getTime() - days * 86_400_000);
    // The window is the row's own age, so this run ages its own note instead of moving the sweeper's clock: a future
    // `now` would expire every other note on a shared database at once, and purged versions cannot be restored.
    await prisma.note.update({ where: { id }, data: { createdAt: new Date(cutoff.getTime() - 86_400_000) } });
    // `sweep` is whole-database by design, so this case refuses to run beside another note that is already due — its
    // audio would be purged for good. The predicate is the sweeper's own, and it is checked before the sweep runs: a
    // shared database is refused, not damaged.
    const due = await prisma.note.findMany({
      where: { status: { in: ['ready', 'failed'] }, audioPurgedAt: null, audioKey: { not: null }, createdAt: { lt: cutoff } },
      select: { id: true },
    });
    expect(
      due.map((row) => row.id),
      'the retention case needs a database where its own note is the only one past the window — run it against a migrated throwaway database',
    ).toEqual([id]);
    await sweeper.sweep(now);

    const stamped = await prisma.note.findUniqueOrThrow({ where: { id }, select: { status: true, audioPurgedAt: true } });
    expect(stamped.status).toBe('ready');
    expect(stamped.audioPurgedAt).toBeInstanceOf(Date);
    // The versioned bucket: the key must stop resolving *and* the version must be unreadable by its own id, which a
    // delete marker alone would not achieve.
    expect(await storage.headObject(row.audioKey!)).toBeNull();
    await expect(storage.getObjectBytes(row.audioKey!, head!.versionId)).rejects.toThrow();

    const after = (await http().get(`/v1/notes/${id}`).set(auth()).expect(ok(200))).body as NoteDetailResponse;
    expect(after.note).toMatchObject({ status: 'ready' });
    expect(after.note.transcript!.map((segment) => segment.text)).toEqual(MASKED);

    // A note without audio is still a note; its recording is confirmed gone, not missing.
    const audio = await http().get(`/v1/notes/${id}/audio`).set(auth()).expect(ok(410));
    expect(audio.body.message).toBe(message('note', 'audioGone'));
  });

  it('an audioUrl note whose fetch fails is visible at failed/fetching, not retryable, and a replay does not fetch again', async () => {
    const noteCount = await prisma.note.count({ where: { ownerId: userId } });
    const body = {
      title: `Link ${nonce}`,
      source: 'zoom',
      externalId: `link-${nonce}`,
      // `https://example.com/` passes the create-time guard (a public address),
      // answers 200 `text/html` and has no extension in its path, so the worker
      // refuses it as `unsupportedFormat` at `fetching`. The case does not
      // assert that message: an offline runner fails at the same stage with a
      // network error, and the stage is the criterion.
      audioUrl: 'https://example.com/',
    };

    const created = await http().post('/v1/notes').set(auth()).send(body).expect(ok(201));
    const { note } = created.body as CreateNoteResponse;
    noteIds.push(note.noteId);
    expect(note).toMatchObject({ status: 'draft', stage: null, source: 'zoom', externalId: `link-${nonce}`, transcript: null });

    const failed = await waitFor(note.noteId, 'failed');
    expect(failed).toMatchObject({ status: 'failed', stage: 'fetching', transcript: null });
    expect(failed.error).toBeTruthy();
    expect(failed.error!.length).toBeGreaterThan(0);

    // Exactly one job, and it is the failed fetch's: the failure queues no
    // second attempt, and the link it carried is gone with it.
    const jobs = await prisma.noteJob.findMany({
      where: { noteId: note.noteId },
      select: { type: true, status: true, payload: true, error: true },
    });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ type: 'transcribe', status: 'failed', payload: null });
    expect(jobs[0]!.error).toMatchObject({ message: failed.error });

    // A `fetching` failure has no bytes to resume, so retry is the shipped 409.
    const retried = await http().post(`/v1/notes/${note.noteId}/retry`).set(auth()).expect(ok(409));
    expect(retried.body.message).toBe(message('note', 'notRetryable'));

    // The same source record delivered again is the REST duplicate: one note and
    // one failed job remain. A second fetch would rewrite the row's failure and
    // move its `updatedAt`, so the replay must leave both where the failed
    // attempt left them — the speech counter cannot see this host.
    const replay = await http().post('/v1/notes').set(auth()).send(body).expect(ok(409));
    expect(replay.body.message).toBe(message('note', 'externalIdExists'));
    expect(await prisma.note.count({ where: { ownerId: userId } })).toBe(noteCount + 1);
    expect(await prisma.noteJob.count({ where: { noteId: note.noteId } })).toBe(1);
    const after = (await http().get(`/v1/notes/${note.noteId}`).set(auth()).expect(ok(200))).body as NoteDetailResponse;
    expect(after.note.updatedAt).toBe(failed.updatedAt);
  });

  it('refuses a private audioUrl with the guard’s own message, writing no row and calling no server', async () => {
    const notes = await prisma.note.count({ where: { ownerId: userId } });
    const before = requests.requests;
    const res = await http()
      .post('/v1/notes')
      .set(auth())
      .send({ title: `Walk ${nonce}`, audioUrl: 'https://127.0.0.1/x.mp3' })
      .expect(ok(400));
    // The message, not only the class: `urlNotHttps` answers 400 too. The guard's ordering — scheme, then every
    // resolved address, before a row, a job or a byte — is what `notes.spec.ts` pins; here it is the HTTP edge.
    expect(res.body.message).toBe(message('note', 'urlPrivate', { address: '127.0.0.1' }));

    expect(await prisma.note.count({ where: { ownerId: userId } })).toBe(notes);
    expect(requests.requests).toBe(before);
  });

  /**
   * The milestone's long recording (#1507, phase 8.4): thirty minutes through the same fake speech server,
   * the same chunking and the same retention sweep — at the real clock, on this case's own aged row.
   */
  it('takes a 30-minute recording through the speech path, bills it once and purges it on retention', async () => {
    const started = Date.now();
    const before = requests.requests;
    // The create checks the *claim* against `MEMO_MAX_MINUTES`, and the worker's probe replaces it with the
    // file's real length. Claiming 3 s for a 1800 s file is what makes the stored value prove the probe ran:
    // a create that echoed the claim back would store 3.
    const id = await reserveRecording(longAudio, 3, 'long.mp3', `Long walk ${nonce}`);
    await finalize(id);

    const note = await waitFor(id, 'ready', 240_000);
    expect(note).toMatchObject({ status: 'ready', stage: null, error: null, language: 'ru', source: 'audio' });
    // 1800 s is cut every 600 s: three chunks, each answered with the same two lines, each shifted by its own offset.
    const segments = note.transcript!;
    expect(segments).toHaveLength(6);
    expect(segments.map((segment) => segment.text)).toEqual([...MASKED, ...MASKED, ...MASKED]);
    expect(segments.map((segment) => [segment.start, segment.end])).toEqual([
      [0, 1.5],
      [1.5, 3],
      [600, 601.5],
      [601.5, 603],
      [1200, 1201.5],
      [1201.5, 1203],
    ]);
    // One call per ten-minute chunk, never one for the whole file: the split is what keeps a provider's cap out of reach.
    expect(requests.requests).toBe(before + 3);

    const stored = await prisma.note.findUniqueOrThrow({ where: { id }, select: { durationSeconds: true, audioKey: true } });
    // The probe's rounded seconds, not the 1800 the create claimed.
    expect(stored.durationSeconds).toBeGreaterThanOrEqual(1799);
    expect(stored.durationSeconds).toBeLessThanOrEqual(1801);
    // One usage row for the whole recording, billed at the probed length — not one per chunk.
    const rows = await until(
      async () => {
        const found = await usageRows(started);
        return found.length ? found : undefined;
      },
      'the long transcription’s usage row',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ provider: 'openai-compatible', model: 'whisper-1', ok: true, costMicros: null });
    expect(rows[0]!.audioSeconds).toBe(stored.durationSeconds);

    // A fresh recording beside the aged one: the sweep must purge the aged row and nothing else. Its own
    // create and settle happen before the aging below, so it is not due and its audio has to survive the
    // very same call — an over-eager sweep fails here rather than passing on a single-row database.
    const survivor = await reserve();
    await finalize(survivor);
    await waitFor(survivor, 'ready');
    const survivorKey = (await prisma.note.findUniqueOrThrow({ where: { id: survivor }, select: { audioKey: true } })).audioKey;
    expect(survivorKey).toBeTruthy();

    // Retention, in the shipped case's shape: this run ages its own row, refuses a database where anything
    // else is already due (that audio would be purged for good), and sweeps at the real `now`.
    const head = await storage.headObject(stored.audioKey!);
    expect(head?.versionId).toBeTruthy();
    const days = config.get('NOTE_AUDIO_RETENTION_DAYS', { infer: true });
    const now = new Date();
    const cutoff = new Date(now.getTime() - days * 86_400_000);
    await prisma.note.update({ where: { id }, data: { createdAt: new Date(cutoff.getTime() - 86_400_000) } });
    const due = await prisma.note.findMany({
      where: { status: { in: ['ready', 'failed'] }, audioPurgedAt: null, audioKey: { not: null }, createdAt: { lt: cutoff } },
      select: { id: true },
    });
    expect(
      due.map((row) => row.id),
      'the retention case needs a database where its own note is the only one past the window — run it against a migrated throwaway database',
    ).toEqual([id]);
    await sweeper.sweep(now);

    const stamped = await prisma.note.findUniqueOrThrow({ where: { id }, select: { audioPurgedAt: true } });
    expect(stamped.audioPurgedAt).toBeInstanceOf(Date);
    // Only the aged row: the fresh note still resolves its audio, so a sweep that purged every recording
    // would fail right here.
    expect(await storage.headObject(survivorKey!)).not.toBeNull();
    const kept = await prisma.note.findUniqueOrThrow({ where: { id: survivor }, select: { audioPurgedAt: true, status: true } });
    expect(kept).toMatchObject({ audioPurgedAt: null, status: 'ready' });
    // Every version: the key stops resolving and the version the upload wrote is unreadable by its own id.
    expect(await storage.headObject(stored.audioKey!)).toBeNull();
    await expect(storage.getObjectBytes(stored.audioKey!, head!.versionId)).rejects.toThrow();

    // A note without its recording is still a note: the transcript, the findings and the index survive.
    const after = (await http().get(`/v1/notes/${id}`).set(auth()).expect(ok(200))).body as NoteDetailResponse;
    expect(after.note.transcript!.map((segment) => segment.text)).toEqual([...MASKED, ...MASKED, ...MASKED]);
    expect(after.note.findings).toEqual([]);
    const found = (await http().get('/v1/notes/search').query({ q: 'Позвони' }).set(auth()).expect(ok(200))).body as NoteSearchResponse;
    expect(found.hits.map((hit) => hit.noteId)).toContain(id);
    const gone = await http().get(`/v1/notes/${id}/audio`).set(auth()).expect(ok(410));
    expect(gone.body.message).toBe(message('note', 'audioGone'));
  }, 300_000);
});
