import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  PayloadTooLargeException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { NoteIngestSource } from '@knowledge/contracts';
import { PUBLIC_META, SESSION_ONLY_META } from '../src/auth/access.decorator.js';
import { NoteAccessService } from '../src/notes/note-access.service.js';
import { NoteSettingsService } from '../src/notes/note-settings.service.js';
import { NotesService } from '../src/notes/notes.service.js';
import { NoteIngestController } from '../src/notes/note-ingest.controller.js';
import { NoteIngestKeysController } from '../src/notes/note-ingest-keys.controller.js';
import { NoteIngestKeysService, INGEST_HEADERS, INGEST_TOLERANCE_SECONDS } from '../src/notes/note-ingest-keys.service.js';
import { CreateNoteIngestKeyDto, NoteIngestDto } from '../src/notes/dto/note-ingest.dto.js';
import { StorageService } from '../src/storage/storage.service.js';
import { decryptSecret, encryptSecret, parseKey, secretSlot } from '../src/ai/secret-box.js';
import { RateLimitedException } from '../src/public/public-rate-limit.js';
import { NOTE_AUDIT_JOB } from '../src/notes/notes.constants.js';
import type { Principal } from '../src/auth/principal.js';
import { WORKSPACE_TEARDOWN } from '../src/workspaces/workspace-teardown.inventory.js';
import { USER_TEARDOWN } from '../src/users/user-teardown.inventory.js';

// The recording-link guard's own lookup, keyed by name in three states: a
// public address, a private one and a name that does not resolve. A blanket
// "public" answer would make the guard's private and unresolved refusals
// unprovable from this file — and the spec drives all three below.
//
// The counter is hoisted with the factory (`chat-mattermost.spec.ts`'s
// pattern): `vi.mock` is lifted above this module's body, so a plain
// module-level array would not be visible inside it, and every case would
// read zero lookups whether or not the guard resolved the name.
const dns = vi.hoisted(() => ({ lookups: [] as string[] }));

vi.mock('node:dns/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:dns/promises')>();
  const answers: Record<string, string | null> = {
    'cdn.test': '93.184.216.34',
    'internal.test': '10.0.0.5',
    'nowhere.test': null,
  };
  const lookup = async (host: string, opts?: { all?: boolean }) => {
    dns.lookups.push(host);
    const answer: string | null = host in answers ? (answers[host] ?? null) : '93.184.216.34';
    if (answer === null) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
    return opts?.all ? [{ address: answer, family: 4 }] : { address: answer, family: 4 };
  };
  return { ...real, lookup, default: { ...real, lookup } };
});

// Each case counts its own delivery: a counter that survived between cases
// would make "zero lookups" true only for whichever case ran first.
beforeEach(() => {
  dns.lookups.length = 0;
});

/**
 * #1473 (docs/features/88 § Auth and § Route sketch): the signed public
 * delivery, the per-owner/per-source key and the idempotent create.
 *
 * What is pinned here is the trust path, not the plumbing: every refusal is the
 * *same* 401 with the *same* body (unknown id, revoked key, bad signature, a
 * stale stamp — stated identically, so a status-only assertion cannot pass over
 * a leak); the size is refused before any row is read; the source in the body
 * must be the key's; the counters are asked per key and per owner + source; the
 * plaintext secret exists only in the mint/rotate answer; and a replayed
 * `(source, externalId)` answers the first delivery's note without a second row
 * or queued work. The REST duplicate is the 409 the same service answers.
 */

const TEST_KEY = Buffer.alloc(32, 7).toString('base64');
const KEY_SECRET = 'ingest-secret-0123456789abcdef0123456789abcdef';
const KEY_ID = '11111111-1111-4111-8111-111111111111';
const OWNER = '22222222-2222-4222-8222-222222222222';

const session = { userId: OWNER, locale: 'en', savedLocale: 'en', mode: 'session', isAdmin: false } as Principal;

/** The one slot every fixture seals into: the table, the column, no workspace and the row id. */
const seal = (id: string, secret: string) => encryptSecret(secret, parseKey(TEST_KEY), secretSlot('note_ingest_keys', 'secret_cipher', null, id));

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** A `notes` row as Postgres would return it, built from a create's data. */
function rowOf(data: Record<string, unknown>, id = 'n1') {
  const at = new Date('2026-11-29T10:00:00.000Z');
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
  } as Record<string, unknown>;
}

/** The predicate a note read applies: the fixture is only returned when the `where` admits it. */
function matchesNote(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  if (where.id !== undefined && row.id !== where.id) return false;
  if (where.ownerId !== undefined && row.ownerId !== where.ownerId) return false;
  if (where.source !== undefined && row.source !== where.source) return false;
  if (where.externalId !== undefined && row.externalId !== where.externalId) return false;
  const workspace = where.workspaceId;
  if (workspace !== undefined) {
    if (workspace === null) {
      if (row.workspaceId !== null) return false;
    } else if (typeof workspace === 'string') {
      if (row.workspaceId !== workspace) return false;
    } else if (!(workspace as { in: string[] }).in.includes(row.workspaceId as string)) {
      return false;
    }
  }
  return true;
}

/** A P2002 as Prisma raises it on this table's one unique constraint. */
const duplicate = () =>
  new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the fields: (`owner_id`,`source`,`external_id`)', {
    code: 'P2002',
    clientVersion: 'test',
    meta: { target: 'notes_owner_id_source_external_id_key' },
  });

function fakePrisma() {
  const notes: Array<Record<string, unknown>> = [];
  const keys: Array<Record<string, unknown>> = [];
  const jobs: Array<Record<string, unknown>> = [];
  let inserted: Record<string, unknown> | null = null;
  const prisma = {
    note: {
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => notes.find((row) => matchesNote(row, where)) ?? null),
      findMany: vi.fn(async () => notes),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        // The table's one unique constraint: a second note for the same source
        // record. Modelled here rather than hand-mocked, so the replay case is
        // driven by the constraint the code translates.
        const clash =
          data.externalId != null &&
          notes.some((row) => row.ownerId === data.ownerId && row.source === data.source && row.externalId === data.externalId);
        if (clash) throw duplicate();
        const row = rowOf(data);
        inserted = row;
        notes.push(row);
        return row;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        if (!inserted || where.id !== inserted.id) throw new Error(`update for an unknown row ${where.id}`);
        inserted = { ...inserted, ...data };
        // The write lands in the table too, so a later read (`get`, `reaudit`)
        // sees what the create wrote — a fake that only answered the update
        // would make every post-create read look at the pre-flip row.
        const at = notes.findIndex((row) => row.id === where.id);
        if (at >= 0) notes[at] = inserted;
        return inserted;
      }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      delete: vi.fn().mockResolvedValue(undefined),
    },
    noteJob: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        // The row lands in the table: "the job row stays after a failed
        // enqueue" is a claim about the table, not about the call count.
        const row = { id: `job-${jobs.length + 1}`, status: 'queued', ...data };
        jobs.push(row);
        return row;
      }),
      findFirst: vi.fn().mockResolvedValue(null),
      // A delete removes rows from the table, so a compensating delete on a
      // failure path cannot pass the "the queued row stays" case.
      deleteMany: vi.fn(async (args: { where?: { noteId?: string } } = {}) => {
        const doomed = args.where?.noteId ? jobs.filter((job) => job.noteId === args.where!.noteId) : [...jobs];
        const kept = jobs.filter((job) => !doomed.includes(job));
        jobs.length = 0;
        jobs.push(...kept);
        return { count: doomed.length };
      }),
    },
    noteFinding: { findMany: vi.fn().mockResolvedValue([]) },
    noteReference: {
      findMany: vi.fn().mockResolvedValue([]),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    agentRun: { findFirst: vi.fn().mockResolvedValue(null) },
    document: { findMany: vi.fn().mockResolvedValue([]) },
    documentBranch: { findMany: vi.fn().mockResolvedValue([]) },
    workspaceMember: { findMany: vi.fn().mockResolvedValue([]) },
    noteSettings: {
      findUnique: vi.fn().mockResolvedValue({ enabled: true }),
      upsert: vi.fn(),
    },
    project: { findUnique: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]) },
    user: { findUnique: vi.fn().mockResolvedValue({ locale: 'ru' }) },
    noteIngestKey: {
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        keys.find(
          (row) =>
            (where.id === undefined || row.id === where.id) &&
            (where.ownerId === undefined || row.ownerId === where.ownerId) &&
            (where.revokedAt === undefined || row.revokedAt === where.revokedAt),
        ) ?? null,
      ),
      findMany: vi.fn(async ({ where }: { where: { ownerId?: string } }) => keys.filter((row) => !where.ownerId || row.ownerId === where.ownerId)),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { lastUsedAt: null, revokedAt: null, createdAt: new Date('2026-12-01T00:00:00.000Z'), ...data };
        keys.push(row);
        return row;
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const matched = keys.filter((row) => {
          if (where.id !== undefined && row.id !== where.id) return false;
          if (where.ownerId !== undefined && row.ownerId !== where.ownerId) return false;
          if ('revokedAt' in where && where.revokedAt === null && row.revokedAt !== null) return false;
          return true;
        });
        for (const row of matched) Object.assign(row, data);
        return { count: matched.length };
      }),
    },
  };
  // One transaction boundary: the callback gets the same fakes, so a write that
  // escapes the transaction is still a write this spec can count.
  return {
    ...prisma,
    $transaction: vi.fn(async (fn: (tx: typeof prisma) => unknown) => fn(prisma)),
    __notes: notes,
    __keys: keys,
    __jobs: jobs,
  };
}

function keyRow(over: Record<string, unknown> = {}) {
  return {
    id: KEY_ID,
    ownerId: OWNER,
    source: 'zoom',
    label: 'Zoom meetings',
    prefix: KEY_SECRET.slice(0, 8),
    secretCipher: seal(KEY_ID, KEY_SECRET),
    createdAt: new Date('2026-11-01T00:00:00.000Z'),
    lastUsedAt: null,
    revokedAt: null,
    ...over,
  };
}

function harness(env: Record<string, unknown> = {}) {
  const prisma = fakePrisma();
  prisma.__keys.push(keyRow());
  const values: Record<string, unknown> = {
    NOTES_ENABLED: true,
    MEMO_MAX_BYTES: 1_000,
    MEMO_MAX_MINUTES: 1,
    WEB_BASE_URL: 'https://kb.test/',
    SETTINGS_ENCRYPTION_KEY: TEST_KEY,
    NOTE_INGEST_MAX_BYTES: 1_048_576,
    NOTE_INGEST_RATE_PER_MIN: 60,
    ...env,
  };
  const config = { get: (key: string) => values[key] };
  const access = new NoteAccessService(prisma as never);
  const settings = new NoteSettingsService(prisma as never, config as never);
  const roles = {
    requireRole: vi.fn().mockResolvedValue(undefined),
    principalFor: vi.fn(async (userId: string, locale: string) => ({ userId, locale, mode: 'api-key', isAdmin: false, email: 'u@test', displayName: 'U', avatarUrl: null }) as Principal),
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
  const keys = new NoteIngestKeysService(prisma as never, config as never);
  const limiter = { hit: vi.fn().mockResolvedValue(true) };
  const controller = new NoteIngestController(notes, keys, limiter as never, config as never);
  const keysController = new NoteIngestKeysController(keys);
  return { prisma, notes, keys, keysController, controller, limiter, indexer, producer, roles, permissions };
}

const segments = (...texts: string[]) => texts.map((text, i) => ({ i, start: i, end: i + 1, text }));

/** A signed delivery's headers, from `secret` and the raw body's own text. */
function signed(secret: string, body: string, timestamp = nowSeconds()) {
  return {
    [INGEST_HEADERS.keyId]: KEY_ID,
    [INGEST_HEADERS.timestamp]: String(timestamp),
    [INGEST_HEADERS.signature]: `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`,
  };
}

type Harness = ReturnType<typeof harness>;

/** One delivery through the real controller, with a response object a spec can read. */
async function deliver(
  h: Harness,
  body: Record<string, unknown>,
  opts: { secret?: string; timestamp?: number; headers?: Record<string, string>; rawBody?: string; maxBytes?: number } = {},
) {
  const text = JSON.stringify(body);
  const timestamp = opts.timestamp ?? nowSeconds();
  const headers = { ...signed(opts.secret ?? KEY_SECRET, opts.rawBody ?? text, timestamp), ...opts.headers };
  const res = { setHeader: vi.fn() };
  const req = { rawBody: Buffer.from(opts.rawBody ?? text) };
  const result = await h.controller.ingest(plainToInstance(NoteIngestDto, body), headers, req as never, res as never);
  return { result, res, headers };
}

/** The one 401 this route answers, compared body and status — never class alone. */
async function unauthorized(call: () => Promise<unknown>): Promise<{ status: number; body: unknown }> {
  const error = await call().catch((e: unknown) => e);
  expect(error).toBeInstanceOf(UnauthorizedException);
  const refused = error as UnauthorizedException;
  return { status: refused.getStatus(), body: refused.getResponse() };
}

/** The translated message of a Nest refusal; `t()` answers its own key in a unit spec, so the key is what is pinned. */
const messageOf = (error: unknown) => ((error as { getResponse(): { message?: string } }).getResponse().message ?? '');

const transcriptBody = (over: Record<string, unknown> = {}) => ({
  title: 'Weekly sync',
  source: 'zoom' as NoteIngestSource,
  externalId: 'zoom-rec-1',
  transcript: segments('We agreed on the launch date.'),
  ...over,
});

describe('signed note ingestion (#1473)', () => {
  it('a valid delivery creates one note with the key’s source and the body’s externalId, and answers 202 + Location', async () => {
    const h = harness();
    const { result, res } = await deliver(h, transcriptBody());

    expect(result).toEqual({ noteId: 'n1' });
    expect(res.setHeader).toHaveBeenCalledWith('Location', '/v1/notes/n1');

    const data = h.prisma.note.create.mock.calls[0]![0].data as Record<string, unknown>;
    expect(data).toMatchObject({ ownerId: OWNER, source: 'zoom', externalId: 'zoom-rec-1', status: 'indexing', title: 'Weekly sync' });
    // The owner's stored language, not the delivery's: a webhook has no Accept-Language.
    expect(data.locale).toBe('ru');
    expect(h.prisma.note.create).toHaveBeenCalledTimes(1);
    // The positive control for the replay's "no index work": a first delivery does index.
    expect(h.indexer.indexNote).toHaveBeenCalledWith('n1');
    await vi.waitFor(() => expect(h.prisma.noteIngestKey.updateMany).toHaveBeenCalled());
  });

  it('the same delivery again answers the first note’s id and writes no second row', async () => {
    const h = harness();
    // The first delivery's row exists; the unique constraint refuses a second.
    h.prisma.__notes.push({ id: 'n-existing', ownerId: OWNER, source: 'zoom', externalId: 'zoom-rec-1', workspaceId: null });
    // A stranger's note with the same source record, first in the table: the
    // owner predicate is what must keep it out of the answer.
    h.prisma.__notes.unshift({ id: 'n-theirs', ownerId: 'u-other', source: 'zoom', externalId: 'zoom-rec-1', workspaceId: null });

    const { result, res } = await deliver(h, transcriptBody());

    expect(result).toEqual({ noteId: 'n-existing' });
    expect(res.setHeader).toHaveBeenCalledWith('Location', '/v1/notes/n-existing');
    expect(h.prisma.note.create).toHaveBeenCalledTimes(1);
    // No second row, no index work, no job, and no audit claimed (#1474).
    expect(h.indexer.indexNote).not.toHaveBeenCalled();
    expect(h.prisma.noteJob.create).not.toHaveBeenCalled();
    expect(h.producer.enqueue).not.toHaveBeenCalled();
  });

  it('an unknown id, a revoked key, a bad signature and a stale stamp are one 401 with one body', async () => {
    const unknown = harness();
    const unknownAnswer = await unauthorized(() =>
      deliver(unknown, transcriptBody(), { headers: { [INGEST_HEADERS.keyId]: '33333333-3333-4333-8333-333333333333' } }),
    );

    const revoked = harness();
    revoked.prisma.__keys[0]!.revokedAt = new Date('2026-11-30T00:00:00.000Z');
    const revokedAnswer = await unauthorized(() => deliver(revoked, transcriptBody()));

    const bad = harness();
    const badAnswer = await unauthorized(() =>
      deliver(bad, transcriptBody(), { headers: { [INGEST_HEADERS.signature]: `sha256=${'0'.repeat(64)}` } }),
    );

    const stale = harness();
    const staleAnswer = await unauthorized(() => deliver(stale, transcriptBody(), { timestamp: nowSeconds() - INGEST_TOLERANCE_SECONDS - 1 }));

    const tooNew = harness();
    const tooNewAnswer = await unauthorized(() => deliver(tooNew, transcriptBody(), { timestamp: nowSeconds() + INGEST_TOLERANCE_SECONDS + 1 }));

    // Same status and the same body: a distinct message would tell a stranger
    // which of the four happened.
    expect(new Set([unknown, revoked, bad, stale, tooNew].map((h) => h.prisma.note.create.mock.calls.length))).toEqual(new Set([0]));
    for (const answer of [revokedAnswer, badAnswer, staleAnswer, tooNewAnswer]) expect(answer).toEqual(unknownAnswer);
    expect(unknownAnswer.status).toBe(401);
  });

  it('a body over NOTE_INGEST_MAX_BYTES is a 413 before any row is read', async () => {
    const h = harness({ NOTE_INGEST_MAX_BYTES: 1_024 });
    const body = transcriptBody();
    const oversized = 'x'.repeat(1_025);

    const error = await deliver(h, body, { rawBody: oversized }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PayloadTooLargeException);
    expect(h.prisma.noteIngestKey.findFirst).not.toHaveBeenCalled();
    expect(h.prisma.note.create).not.toHaveBeenCalled();
  });

  it('the 61st delivery is a 429 with Retry-After, asked per key and per owner + source', async () => {
    const h = harness({ NOTE_INGEST_RATE_PER_MIN: 60 });
    h.limiter.hit.mockResolvedValue(false);
    const body = transcriptBody();
    const text = JSON.stringify(body);
    const res = { setHeader: vi.fn() };

    const error = await h.controller
      .ingest(plainToInstance(NoteIngestDto, body), signed(KEY_SECRET, text), { rawBody: Buffer.from(text) } as never, res as never)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(RateLimitedException);
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '60');
    expect((error as RateLimitedException).getStatus()).toBe(429);
    expect(h.limiter.hit.mock.calls.map((call) => call[0])).toEqual([
      `ingest:key:${KEY_ID}`,
      `ingest:owner:${OWNER}:zoom`,
    ]);
    for (const call of h.limiter.hit.mock.calls) expect(call.slice(1)).toEqual([60, 60_000, false]);
    expect(h.prisma.note.create).not.toHaveBeenCalled();
  });

  it('a key minted for zoom sending source slack is a 400 and writes nothing', async () => {
    const h = harness();
    const error = await deliver(h, transcriptBody({ source: 'slack' })).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BadRequestException);
    expect(messageOf(error)).toBe('error.note.ingestSource');
    expect(h.prisma.note.create).not.toHaveBeenCalled();
  });

  it('the notes switch off for the owner is the notes rule’s bare 404', async () => {
    const h = harness();
    h.prisma.noteSettings.findUnique.mockResolvedValue({ enabled: false });

    const error = await deliver(h, transcriptBody()).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(NotFoundException);
    expect(h.prisma.note.create).not.toHaveBeenCalled();
  });

  it('the REST create answers a duplicate (owner, source, externalId) with 409', async () => {
    const h = harness();
    h.prisma.__notes.push({ id: 'n-existing', ownerId: OWNER, source: 'zoom', externalId: 'zoom-rec-1', workspaceId: null });

    const error = await h.notes.create(session, { ...transcriptBody(), transcript: segments('x') } as never).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getStatus()).toBe(409);
    expect(messageOf(error)).toBe('error.note.externalIdExists');
  });

  it('mint returns the secret once, sealed for its own row and never listed', async () => {
    const h = harness();
    const minted = await h.keysController.mint({ source: 'slack', label: 'Slack huddles' }, session);

    expect(minted.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(minted.prefix).toBe(minted.secret.slice(0, 8));
    const data = h.prisma.noteIngestKey.create.mock.calls[0]![0].data as Record<string, unknown>;
    // The row carries the envelope, not the secret; the envelope is this row's slot.
    expect(data.secretCipher).not.toContain(minted.secret);
    expect(decryptSecret(data.secretCipher as string, parseKey(TEST_KEY), secretSlot('note_ingest_keys', 'secret_cipher', null, minted.keyId))).toBe(
      minted.secret,
    );
    expect(JSON.stringify(data)).not.toContain(minted.secret);

    const listed = await h.keysController.list(session);
    expect(listed.keys.map((key) => key.keyId)).toContain(minted.keyId);
    expect(JSON.stringify(listed)).not.toContain(minted.secret);
    expect(JSON.stringify(listed)).not.toContain('secretCipher');
    expect(listed.keys.find((key) => key.keyId === minted.keyId)!.prefix).toBe(minted.prefix);
  });

  it('rotate writes a new secret on the same row, and the previous one stops verifying at once', async () => {
    const h = harness();
    const rotated = await h.keysController.rotate(KEY_ID, session);

    expect(rotated.keyId).toBe(KEY_ID);
    expect(rotated.source).toBe('zoom');
    expect(rotated.secret).not.toBe(KEY_SECRET);
    expect(h.prisma.__keys[0]!.prefix).toBe(rotated.secret.slice(0, 8));

    const body = transcriptBody();
    const text = JSON.stringify(body);
    const timestamp = nowSeconds();
    // The old secret still has the key id and a fresh stamp — only the row's
    // envelope changed, and that is what the check must read.
    const oldSignature = signed(KEY_SECRET, text, timestamp);
    const old = await h.keys.verifyDelivery(KEY_ID, oldSignature[INGEST_HEADERS.timestamp]!, oldSignature[INGEST_HEADERS.signature]!, text);
    expect(old).toBeNull();
    const fresh = signed(rotated.secret, text, timestamp);
    expect(await h.keys.verifyDelivery(KEY_ID, fresh[INGEST_HEADERS.timestamp]!, fresh[INGEST_HEADERS.signature]!, text)).toMatchObject({
      keyId: KEY_ID,
      ownerId: OWNER,
      source: 'zoom',
    });
  });

  it('a revoked key is never rotated, and another person’s key id is a bare 404', async () => {
    const revoked = harness();
    revoked.prisma.__keys[0]!.revokedAt = new Date('2026-11-30T00:00:00.000Z');
    await expect(revoked.keysController.rotate(KEY_ID, session)).rejects.toBeInstanceOf(ConflictException);

    const other = harness();
    other.prisma.__keys[0]!.ownerId = 'u-someone-else';
    await expect(other.keysController.rotate(KEY_ID, session)).rejects.toBeInstanceOf(NotFoundException);
    await expect(other.keysController.revoke(KEY_ID, session)).resolves.toBeUndefined();
    expect(other.prisma.__keys[0]!.revokedAt).toBeNull();
  });

  it('the ingest body needs one source and a source record id', async () => {
    const errors = async (body: Record<string, unknown>) => (await validate(plainToInstance(NoteIngestDto, body))).length;

    expect(await errors(transcriptBody())).toBe(0);
    expect(await errors(transcriptBody({ externalId: undefined }))).toBeGreaterThan(0);
    expect(await errors(transcriptBody({ externalId: 'x'.repeat(201) }))).toBeGreaterThan(0);
    expect(await errors(transcriptBody({ title: '   ' }))).toBeGreaterThan(0);
    expect(await errors(transcriptBody({ source: 'manual' }))).toBeGreaterThan(0);
    // Neither source: the DTO refuses a body the service would otherwise read as empty.
    expect(await errors({ title: 'x', source: 'zoom', externalId: 'e' })).toBeGreaterThan(0);
    // A link alone is one source.
    expect(await errors({ title: 'x', source: 'zoom', externalId: 'e', audioUrl: 'https://cdn.test/a.mp3' })).toBe(0);
    // Both sources pass the DTO; the service is the only place a second one can
    // be forbidden, so this body reaches it and is refused there.
    expect(await errors({ ...transcriptBody(), audioUrl: 'https://cdn.test/a.mp3' })).toBe(0);
  });

  it('a body with both a transcript and a link is the create’s one-source 400', async () => {
    const h = harness();
    const error = await deliver(h, { ...transcriptBody(), audioUrl: 'https://cdn.test/a.mp3' }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BadRequestException);
    expect(messageOf(error)).toBe('error.note.oneSource');
    expect(h.prisma.note.create).not.toHaveBeenCalled();
  });

  it('the key routes are session routes and the key table is filed in both teardowns', () => {
    for (const method of ['list', 'mint', 'rotate', 'revoke']) {
      expect(Reflect.getMetadata(SESSION_ONLY_META, (NoteIngestKeysController.prototype as unknown as Record<string, unknown>)[method]), method).toBe(true);
    }
    expect(WORKSPACE_TEARDOWN.NoteIngestKey).toBe('platform');
    expect(USER_TEARDOWN.NoteIngestKey).toBe('delete');
  });

  it('the ingest route is public, answers 202, and ignores a bearer it was not asked for', async () => {
    expect(Reflect.getMetadata(PUBLIC_META, NoteIngestController.prototype.ingest)).toBe(true);
    expect(Reflect.getMetadata('__httpCode__', NoteIngestController.prototype.ingest)).toBe(202);
    // A signed caller holds no bearer: an Authorization header authenticates nothing.
    const h = harness();
    const answer = await unauthorized(() =>
      deliver(h, transcriptBody(), {
        headers: { authorization: 'Bearer kn_whatever', [INGEST_HEADERS.signature]: 'sha256=deadbeef' },
      }),
    );
    expect(answer.status).toBe(401);
    expect(h.prisma.note.create).not.toHaveBeenCalled();
  });

  it('a label already used for the source is a 409, not a second row', async () => {
    const h = harness();
    h.prisma.noteIngestKey.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the fields: (`owner_id`,`source`,`label`)', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: 'note_ingest_keys_owner_id_source_label_key' },
      }),
    );

    const error = await h.keys.mint(session, { source: 'zoom', label: 'Zoom meetings' }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getStatus()).toBe(409);
    expect(messageOf(error)).toBe('error.note.ingestKeyExists');
  });

  it('the mint body names a source a key can write and a label', async () => {
    const errors = async (body: Record<string, unknown>) => (await validate(plainToInstance(CreateNoteIngestKeyDto, body))).length;
    expect(await errors({ source: 'plaud', label: 'Plaud' })).toBe(0);
    expect(await errors({ source: 'audio', label: 'Plaud' })).toBeGreaterThan(0);
    expect(await errors({ source: 'plaud', label: '   ' })).toBeGreaterThan(0);
    expect(await errors({ source: 'plaud', label: 'x'.repeat(101) })).toBeGreaterThan(0);
  });
});

/**
 * #1474 (docs/features/88 § Model, § Route sketch): the delivery's full payload
 * and the one audit. What is pinned here is the trust path's new half — a
 * transcript delivery owns exactly one audit and a replay owns none, `none`
 * claims nothing and stays refused by the re-audit gate, the participants list
 * is bounded at the door, and a `projectId` files the note or answers the same
 * 400 a missing project does, before any row.
 */
describe('#1474 — the ingest payload and the one audit', () => {
  it('a transcript delivery stores the participants and claims exactly one audit', async () => {
    const h = harness();

    const { result } = await deliver(h, transcriptBody({ participants: [{ name: 'Ada' }, { name: 'Boris' }] }));

    expect(result).toEqual({ noteId: 'n1' });
    const data = h.prisma.note.create.mock.calls[0]![0].data as Record<string, unknown>;
    expect(data.participants).toEqual([{ name: 'Ada' }, { name: 'Boris' }]);

    // The detail reads them back with the full memo shape: the note is a `zoom`
    // one, so an unstamped row's source derives to `metadata` (#1551).
    const detail = await h.notes.get(session, 'n1');
    expect(detail.note.participants).toEqual([
      { name: 'Ada', email: null, userId: null, external: true, source: 'metadata', trackKey: null },
      { name: 'Boris', email: null, userId: null, external: true, source: 'metadata', trackKey: null },
    ]);

    // One audit job and one enqueue, both of the audit type: a transcript create
    // queues no transcription, so this row is the audit's own.
    expect(h.prisma.noteJob.create).toHaveBeenCalledTimes(1);
    expect(h.prisma.noteJob.create.mock.calls[0]![0].data).toEqual({ noteId: 'n1', type: NOTE_AUDIT_JOB });
    expect(h.producer.enqueue).toHaveBeenCalledTimes(1);
    expect(h.producer.enqueue).toHaveBeenCalledWith('job-1', 'n1', NOTE_AUDIT_JOB);
  });

  it('a delivery naming nobody reads participants null, and the list row has no such key', async () => {
    const h = harness();

    await deliver(h, transcriptBody());

    const detail = await h.notes.get(session, 'n1');
    expect(detail.note.participants).toBeNull();
    const page = await h.notes.list(session, {});
    expect(page.notes[0]).not.toHaveProperty('participants');
  });

  it('an empty participants list stores SQL NULL rather than an empty array', async () => {
    const h = harness();

    await deliver(h, transcriptBody({ participants: [] }));

    // Absent from the insert's data is the column's NULL: `[]` is no list.
    const data = h.prisma.note.create.mock.calls[0]![0].data as Record<string, unknown>;
    expect(data).not.toHaveProperty('participants');
    const detail = await h.notes.get(session, 'n1');
    expect(detail.note.participants).toBeNull();
  });

  it('auditScope none is stored as given, claims nothing, and a later re-audit is the shipped 409', async () => {
    const h = harness();

    await deliver(h, transcriptBody({ auditScope: { mode: 'none' } }));

    const data = h.prisma.note.create.mock.calls[0]![0].data as Record<string, unknown>;
    expect(data.auditScope).toEqual({ mode: 'none' });
    expect(h.prisma.noteJob.create).not.toHaveBeenCalled();
    expect(h.producer.enqueue).not.toHaveBeenCalled();

    // #1448's gate reads the same stored row: `none` is never audited, so the
    // route that would spend is a 409 rather than a pass.
    const error = await h.notes.reaudit(session, 'n1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect(messageOf(error)).toBe('error.note.auditDisabled');
  });

  it('auditScope projects is stored normalized, and the one audit is claimed', async () => {
    const h = harness();
    h.prisma.project.findUnique.mockResolvedValue({ id: 'p9', workspaceId: 'w9', restricted: false });

    await deliver(h, transcriptBody({ auditScope: { mode: 'projects', projectIds: ['p9', 'p9'] } }));

    const data = h.prisma.note.create.mock.calls[0]![0].data as Record<string, unknown>;
    // The same normalization the PATCH runs: duplicates collapse, the readable
    // id survives.
    expect(data.auditScope).toEqual({ mode: 'projects', projectIds: ['p9'] });
    expect(h.prisma.noteJob.create).toHaveBeenCalledTimes(1);
    expect(h.producer.enqueue).toHaveBeenCalledWith('job-1', 'n1', NOTE_AUDIT_JOB);
  });

  it('a lost lease enqueues nothing: the note is already being audited', async () => {
    const h = harness();
    h.prisma.note.updateMany.mockResolvedValue({ count: 0 });

    await deliver(h, transcriptBody());

    // The claim was attempted and lost — never skipped: an early return before
    // the lease would make the two assertions below pass for the wrong reason.
    expect(h.prisma.note.updateMany).toHaveBeenCalledTimes(1);
    expect(h.prisma.noteJob.create).not.toHaveBeenCalled();
    expect(h.producer.enqueue).not.toHaveBeenCalled();
    expect(h.prisma.__jobs).toHaveLength(0);
  });

  it('a failed enqueue is not swallowed: the queued row stays and the request fails', async () => {
    const h = harness();
    h.producer.enqueue.mockRejectedValueOnce(new Error('queue down'));

    const error = await deliver(h, transcriptBody()).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('queue down');
    // The lease and the job row committed before the enqueue, and nothing
    // rolled them back: the outbox relay owns the work even though this
    // request answered 500.
    expect(h.prisma.noteJob.create).toHaveBeenCalledTimes(1);
    expect(h.prisma.__jobs).toHaveLength(1);
    expect(h.prisma.__jobs[0]).toMatchObject({ noteId: 'n1', type: 'audit', status: 'queued' });
  });

  it('the participants list is bounded at the door', async () => {
    const errors = async (body: Record<string, unknown>) => (await validate(plainToInstance(NoteIngestDto, body))).length;

    expect(await errors(transcriptBody({ participants: [{ name: 'Ada' }] }))).toBe(0);
    // An empty list is a valid body; it stores NULL (the case above).
    expect(await errors(transcriptBody({ participants: [] }))).toBe(0);
    // The caps are boundaries, not approximations: 40 names of 200 characters
    // are accepted, or a stricter cap would pass the refusals below unseen.
    expect(await errors(transcriptBody({ participants: Array.from({ length: 40 }, (_, i) => ({ name: `P${i}` })) }))).toBe(0);
    expect(await errors(transcriptBody({ participants: [{ name: 'x'.repeat(200) }] }))).toBe(0);
    expect(await errors(transcriptBody({ participants: Array.from({ length: 41 }, (_, i) => ({ name: `P${i}` })) }))).toBeGreaterThan(0);
    expect(await errors(transcriptBody({ participants: [{ name: 'x'.repeat(201) }] }))).toBeGreaterThan(0);
    expect(await errors(transcriptBody({ participants: [{ name: '   ' }] }))).toBeGreaterThan(0);
    // `@ValidateNested()` alone lets these through — it runs the child checks
    // against no metadata — so `@IsObject({ each: true })` is what refuses them.
    expect(await errors(transcriptBody({ participants: ['x'] }))).toBeGreaterThan(0);
    expect(await errors(transcriptBody({ participants: [null] }))).toBeGreaterThan(0);
    // A 400 from the global ValidationPipe answers before the handler runs, so
    // there is no row to assert absent: this DTO is the only door, and the
    // valid shapes above are the positive control for the write.
  });

  it('projectId files the note to the project’s workspace, and an unreadable one is 400 with no row', async () => {
    const h = harness();
    h.prisma.project.findUnique.mockResolvedValue({ id: 'p9', workspaceId: 'w9', restricted: false });

    const { result } = await deliver(h, transcriptBody({ projectId: 'p9' }));

    expect(result).toEqual({ noteId: 'n1' });
    const data = h.prisma.note.create.mock.calls[0]![0].data as Record<string, unknown>;
    expect(data).toMatchObject({ projectId: 'p9', workspaceId: 'w9' });
    expect(h.roles.requireRole).toHaveBeenCalledWith(expect.objectContaining({ userId: OWNER }), 'w9', 'viewer');

    // A project that does not exist and one the owner cannot open answer the
    // same 400, before a note or a job.
    const missing = harness();
    const missingError = await deliver(missing, transcriptBody({ projectId: 'p-missing' })).catch((e: unknown) => e);
    expect(missingError).toBeInstanceOf(BadRequestException);
    expect(messageOf(missingError)).toBe('error.project.notFound');
    expect(missing.prisma.note.create).not.toHaveBeenCalled();
    expect(missing.prisma.noteJob.create).not.toHaveBeenCalled();

    const restricted = harness();
    restricted.prisma.project.findUnique.mockResolvedValue({ id: 'p9', workspaceId: 'w9', restricted: true });
    restricted.permissions.scopeFor.mockResolvedValue({ bypass: false, guest: false, denied: new Set(['p9']), granted: new Set() });
    const restrictedError = await deliver(restricted, transcriptBody({ projectId: 'p9' })).catch((e: unknown) => e);
    expect(restrictedError).toBeInstanceOf(BadRequestException);
    expect(messageOf(restrictedError)).toBe('error.project.notFound');
    // Nothing at all: a job enqueued before the scope check would be work on a
    // note that was never written.
    expect(restricted.prisma.note.create).not.toHaveBeenCalled();
    expect(restricted.prisma.noteJob.create).not.toHaveBeenCalled();
    expect(restricted.prisma.__jobs).toHaveLength(0);
    expect(restricted.producer.enqueue).not.toHaveBeenCalled();
  });
});

/**
 * #1475 (docs/features/88 § Model — the status paragraph): the recording link
 * at the signed door, and what the guard costs before it refuses.
 *
 * The guard is the phase-2 one (`assertRecordingUrl` → `assertSafeExternalUrl`),
 * called by the same `create` both doors run, so what is pinned here is its
 * *ordering and its price*: the scheme is judged before any resolver is asked,
 * an address literal never reaches one, a hostname costs exactly one lookup,
 * and every refusal happens before a note, a job or a queue entry exists.
 *
 * "No HTTP call" is proven by those three absent writes, not by a fetch spy:
 * the ingest route imports no HTTP client at all, so a spy over one would
 * count calls to a function nothing on this path can reach.
 */
describe('#1475 — the recording link’s guard at the signed door', () => {
  const linkBody = (audioUrl: string) => ({
    title: 'Call',
    source: 'zoom' as NoteIngestSource,
    externalId: 'zoom-link-1',
    audioUrl,
  });

  /** One delivery the guard must refuse: the message's own key, and nothing written. */
  async function refusal(audioUrl: string): Promise<string> {
    const h = harness();
    const error = await deliver(h, linkBody(audioUrl)).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BadRequestException);
    expect(h.prisma.note.create).not.toHaveBeenCalled();
    expect(h.prisma.noteJob.create).not.toHaveBeenCalled();
    expect(h.producer.enqueue).not.toHaveBeenCalled();
    // The audit claim is the third write a delivery can cause; a refusal has
    // no note id to claim.
    expect(h.prisma.note.updateMany).not.toHaveBeenCalled();
    return messageOf(error);
  }

  it('a non-https scheme is refused without a DNS lookup, whatever the host', async () => {
    // A loopback literal and a name the mock would resolve private: the scheme
    // is judged before any resolver is asked, so neither can pass on the
    // address rule instead — `urlNotHttps` is a message the address rule cannot
    // produce, which is what makes the ordering the proof rather than the 400.
    for (const url of ['http://127.0.0.1/x.mp3', 'http://internal.test/x.mp3']) {
      expect(await refusal(url)).toBe('error.note.urlNotHttps');
    }
    expect(dns.lookups).toEqual([]);
  });

  it('a loopback literal and the cloud metadata address are refused as addresses, not resolved', async () => {
    // `169.254.169.254` is link-local — the address cloud metadata lives on —
    // and both are private by the guard's own table.
    for (const url of ['https://127.0.0.1/x.mp3', 'https://169.254.169.254/latest/meta-data/x.mp3']) {
      dns.lookups.length = 0;
      expect(await refusal(url)).toBe('error.note.urlPrivate');
      // An IP literal never reaches a resolver: the guard checks it in place.
      expect(dns.lookups).toEqual([]);
    }
  });

  it('a hostname costs exactly one lookup, whether it resolves private or not at all', async () => {
    for (const [url, key] of [
      ['https://internal.test/x.mp3', 'error.note.urlPrivate'],
      ['https://nowhere.test/x.mp3', 'error.note.urlUnresolved'],
    ] as const) {
      dns.lookups.length = 0;
      expect(await refusal(url)).toBe(key);
      // One name, one lookup: the guard resolves before it decides, and the
      // private answer is what refuses it rather than the name's shape.
      expect(dns.lookups).toEqual([new URL(url).hostname]);
    }
  });

  it('a public https delivery answers 202 + Location and queues one transcribe job with the link', async () => {
    const h = harness();
    const { result, res } = await deliver(h, linkBody('https://cdn.test/a.mp3'));

    expect(result).toEqual({ noteId: 'n1' });
    // The door's own status, read from the handler this case drives: a unit
    // spec calls the method directly, so the decorator is the only place a 202
    // exists — and a 201/200 would otherwise pass with the Location alone.
    expect(Reflect.getMetadata('__httpCode__', NoteIngestController.prototype.ingest)).toBe(202);
    expect(res.setHeader).toHaveBeenCalledWith('Location', '/v1/notes/n1');
    // The name was looked up once and the answer is public, so the delivery
    // proceeds; the link lives on the job alone, never on the note.
    expect(dns.lookups).toEqual(['cdn.test']);
    const data = h.prisma.note.create.mock.calls[0]![0].data as Record<string, unknown>;
    expect(data).toMatchObject({ status: 'draft', source: 'zoom', externalId: 'zoom-link-1' });
    expect(data).not.toHaveProperty('audioUrl');

    expect(h.prisma.noteJob.create).toHaveBeenCalledTimes(1);
    expect(h.prisma.noteJob.create.mock.calls[0]![0].data).toEqual({
      noteId: 'n1',
      type: 'transcribe',
      payload: { audioUrl: 'https://cdn.test/a.mp3' },
    });
    expect(h.producer.enqueue).toHaveBeenCalledTimes(1);
    expect(h.producer.enqueue).toHaveBeenCalledWith('job-1', 'n1');
    // A link delivery claims no audit here: its transcription settle owns the
    // note then (#1474), and a draft has no transcript to audit.
    expect(h.prisma.note.updateMany).not.toHaveBeenCalled();
  });
});
