import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpException } from '@nestjs/common';
import type { Principal } from '../src/auth/principal.js';
import { envSchema } from '../src/config/env.js';
import { NoteAccessService } from '../src/notes/note-access.service.js';
import { NoteSettingsService } from '../src/notes/note-settings.service.js';
import { NotesProcessor } from '../src/notes/notes.processor.js';
import { NotesService } from '../src/notes/notes.service.js';
import {
  NOTE_AUDITOR_AGENT_KEY,
  NOTE_QUOTA_DAY_MS,
  NOTE_QUOTA_MONTH_MS,
  retryAfterSecOf,
  truncateAuditTargets,
} from '../src/notes/note-quota.js';

/**
 * Per-owner quotas (#1504, docs/features/88 § Auth): what one person may spend
 * through notes, and what a refusal leaves behind.
 *
 * The windows are counted over the rows themselves, so the fakes here hold the
 * rows and apply every predicate the code passes — a fake that answered its
 * fixtures regardless would make a window or an owner filter pass for the wrong
 * reason. No Nest, no Postgres, no Redis: `notes-processor.spec.ts`'s shape.
 */

/** The clock the fixtures sit on: the quotas read `new Date()`, so this must be the real one. */
const NOW = new Date();
const session = { userId: 'u1', locale: 'en', savedLocale: 'en', mode: 'session', isAdmin: false } as Principal;
/** The MCP door's principal: a personal write key, unpinned, on the same person. */
const mcp = { ...session, apiKey: { id: 'k1', scope: 'write', workspaceId: null } } as unknown as Principal;

const quota = (overrides: Partial<Record<'notesPerDay' | 'audioMinutesPerMonth' | 'auditRunsPerDay', number>> = {}) => ({
  notesPerDay: 50,
  audioMinutesPerMonth: 600,
  auditRunsPerDay: 300,
  ...overrides,
});

/** A `notes` row as the service reads it back — every column `toDetail` touches. */
function rowOf(data: Record<string, unknown>, id: string, createdAt: Date): Row {
  return {
    id,
    ownerId: data.ownerId as string,
    workspaceId: data.workspaceId ?? null,
    projectId: data.projectId ?? null,
    occurredAt: data.occurredAt ?? null,
    title: data.title,
    source: data.source,
    externalId: data.externalId ?? null,
    status: data.status,
    stage: data.stage ?? null,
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
    durationSeconds: (data.durationSeconds ?? null) as number | null,
    createdAt,
    updatedAt: createdAt,
  };
}

interface Row {
  id: string;
  /** `notes.owner_id`. A run row has none: `agent_runs` has no owner column, its person is `createdBy`. */
  ownerId?: string;
  /** `agent_runs.created_by` — the column the audit bucket counts by. */
  createdBy?: string;
  createdAt: Date;
  durationSeconds: number | null;
  [key: string]: unknown;
}

/** Every predicate the fakes implement; a where naming anything else fails loudly, never passes. */
const MODELLED = new Set(['id', 'ownerId', 'createdBy', 'createdAt', 'durationSeconds', 'agentKey', 'source', 'externalId']);

/** The comparison operators modelled inside a `createdAt`/`durationSeconds` predicate. */
const OPERATORS = new Set(['gt', 'gte', 'lt', 'lte']);

/**
 * A nested predicate the fake cannot honour is an error, never a silent pass: a
 * bare value (a `Date` included) has no operator to apply and would otherwise
 * match every row, and an operator this helper does not compare would be
 * dropped the same way.
 */
function operatorsOf(key: string, value: unknown): { gt?: Date | number; gte?: Date | number; lt?: Date | number; lte?: Date | number } {
  if (value === null || typeof value !== 'object' || value instanceof Date || Array.isArray(value)) {
    throw new Error(`note-quota.spec: ${key} is a bare value the fake does not model`);
  }
  const operators = Object.keys(value);
  if (operators.length === 0) throw new Error(`note-quota.spec: ${key} has no operator the fake models`);
  for (const operator of operators) {
    if (!OPERATORS.has(operator)) throw new Error(`note-quota.spec: the fake does not model the "${key}.${operator}" operator`);
  }
  return value as { gt?: Date; gte?: Date; lt?: Date; lte?: Date };
}

const ms = (value: Date | number | undefined) => (value instanceof Date ? value.getTime() : value);

/**
 * The window predicates the quota and the owner guard pass, applied rather than
 * assumed. A predicate the fake does not model — a new column, an operator this
 * helper does not compare — throws: a drifted query must fail the case, not pass
 * it because the fake answered its fixtures regardless.
 */
function matches(row: Row, where: Record<string, unknown>): boolean {
  for (const key of Object.keys(where)) {
    if (!MODELLED.has(key)) throw new Error(`note-quota.spec: the fake does not model the "${key}" predicate`);
  }
  if (where.id !== undefined && row.id !== where.id) return false;
  if (where.ownerId !== undefined && row.ownerId !== where.ownerId) return false;
  if (where.createdBy !== undefined && row.createdBy !== where.createdBy) return false;
  if (where.agentKey !== undefined && row.agentKey !== where.agentKey) return false;
  if (where.source !== undefined && row.source !== where.source) return false;
  if (where.externalId !== undefined && row.externalId !== where.externalId) return false;
  if (where.createdAt !== undefined) {
    const at = row.createdAt.getTime();
    const range = operatorsOf('createdAt', where.createdAt);
    if (range.gt !== undefined && !(at > ms(range.gt)!)) return false;
    if (range.gte !== undefined && !(at >= ms(range.gte)!)) return false;
    if (range.lt !== undefined && !(at < ms(range.lt)!)) return false;
    if (range.lte !== undefined && !(at <= ms(range.lte)!)) return false;
  }
  if (where.durationSeconds !== undefined) {
    // The predicate is validated first: a drifted operator must throw even when
    // every row it would be applied to has no measured length.
    const range = operatorsOf('durationSeconds', where.durationSeconds);
    // SQL NULL is in no range, and neither is a note whose length was never measured.
    if (row.durationSeconds === null) return false;
    const seconds = row.durationSeconds;
    if (range.gt !== undefined && !(seconds > ms(range.gt)!)) return false;
    if (range.gte !== undefined && !(seconds >= ms(range.gte)!)) return false;
    if (range.lt !== undefined && !(seconds < ms(range.lt)!)) return false;
    if (range.lte !== undefined && !(seconds <= ms(range.lte)!)) return false;
  }
  return true;
}

/** The service with the rows it counts, so a refused call leaves the table as it was. */
function service(options: { limits?: ReturnType<typeof quota>; rows?: Row[] } = {}) {
  const rows: Row[] = options.rows ?? [];
  let seq = 0;
  const prisma = {
    note: {
      count: vi.fn(async (args: { where: Record<string, unknown> }) => rows.filter((row) => matches(row, args.where)).length),
      findFirst: vi.fn(async (args: { where: Record<string, unknown>; orderBy?: { createdAt?: 'asc' | 'desc' } }) => {
        const found = rows.filter((row) => matches(row, args.where));
        if (args.orderBy?.createdAt === 'asc') found.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
        return found[0] ?? null;
      }),
      findMany: vi.fn(async () => []),
      aggregate: vi.fn(async (args: { where: Record<string, unknown> }) => ({
        _sum: { durationSeconds: rows.filter((row) => matches(row, args.where)).reduce((sum, row) => sum + (row.durationSeconds ?? 0), 0) },
      })),
      create: vi.fn(async (args: { data: Record<string, unknown> }) => {
        const row = rowOf(args.data, `new${++seq}`, new Date(NOW));
        rows.push(row as unknown as Row);
        return row;
      }),
      update: vi.fn(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = rows.find((entry) => entry.id === args.where.id);
        if (row) Object.assign(row, args.data);
        return row;
      }),
      updateMany: vi.fn(async () => ({ count: 1 })),
      delete: vi.fn(async () => ({})),
    },
    noteJob: {
      create: vi.fn(async (args: { data: Record<string, unknown> }) => ({ id: 'job-1', ...args.data })),
      findFirst: vi.fn(async () => null),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    user: { findUnique: vi.fn(async () => ({ locale: 'en' })) },
    noteFinding: { findMany: vi.fn(async () => []) },
    noteReference: {
      findMany: vi.fn(async () => []),
      deleteMany: vi.fn(async () => ({ count: 0 })),
      createMany: vi.fn(async () => ({ count: 0 })),
    },
    noteSettings: { findUnique: vi.fn(async () => ({ enabled: true })), upsert: vi.fn() },
    project: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
    workspaceMember: { findMany: vi.fn(async () => []) },
    document: { findMany: vi.fn(async () => []) },
    documentBranch: { findMany: vi.fn(async () => []) },
    agentRun: {
      count: vi.fn(async (args: { where: Record<string, unknown> }) => rows.filter((row) => row.kind === 'run' && matches(row, args.where)).length),
      findFirst: vi.fn(async (args: { where: Record<string, unknown> }) => {
        const found = rows.filter((row) => row.kind === 'run' && matches(row, args.where));
        found.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
        return found[0] ?? null;
      }),
      create: vi.fn(async (args: { data: Record<string, unknown> }) => ({ id: 'run-1', ...args.data })),
    },
    aiUsage: { create: vi.fn(async () => ({})) },
    $transaction: vi.fn(),
  };
  prisma.$transaction.mockImplementation(async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma));
  const values: Record<string, unknown> = {
    NOTES_ENABLED: true,
    MEMO_MAX_BYTES: 1_000_000,
    MEMO_MAX_MINUTES: 120,
    WEB_BASE_URL: 'https://kb.test',
    NOTE_QUOTA_NOTES_PER_DAY: options.limits?.notesPerDay,
    NOTE_QUOTA_AUDIO_MINUTES_PER_MONTH: options.limits?.audioMinutesPerMonth,
    NOTE_QUOTA_AUDIT_RUNS_PER_DAY: options.limits?.auditRunsPerDay,
  };
  const config = { get: (key: string) => values[key] };
  const access = new NoteAccessService(prisma as never);
  const settings = new NoteSettingsService(prisma as never, config as never);
  const roles = {
    requireRole: vi.fn(async () => undefined),
    // The ingest route's door: the same person, resolved as background work is.
    principalFor: vi.fn(async (userId: string, locale: 'en' | 'ru') => ({ ...session, userId, locale })),
  };
  const permissions = { scopeFor: vi.fn(async () => ({ bypass: true, guest: false, denied: new Set<string>() })) };
  const storage = {
    noteObjectKey: (ownerId: string, noteId: string, name: string) => `users/${ownerId}/notes/${noteId}/${name}`,
    presignPut: vi.fn(async () => 'https://bucket.test/put'),
    presignGet: vi.fn(async () => 'https://bucket.test/get'),
    headObject: vi.fn(async () => null),
    deleteObject: vi.fn(async () => undefined),
    purgeObjectVersions: vi.fn(async () => undefined),
  };
  const producer = { enqueue: vi.fn(async () => undefined) };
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
  return { notes, prisma, rows, roles, producer, storage, indexer };
}

const segments = (text: string) => [{ i: 0, start: 0, end: 1, text }];
const transcript = (title: string) => ({ title, transcript: segments('a thought') });
const audio = (durationSeconds?: number) => ({
  title: 'A recording',
  audio: { filename: 'a.mp3', contentType: 'audio/mpeg', sizeBytes: 10, durationSeconds },
});

/** The 429 a refusal is, as the wire sees it. */
async function refusalOf(call: Promise<unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const error = await call.then(
    () => null,
    (thrown: unknown) => thrown,
  );
  expect(error, 'the call was expected to refuse').toBeInstanceOf(HttpException);
  const http = error as HttpException;
  return { status: http.getStatus(), body: http.getResponse() as Record<string, unknown> };
}

/* -------------------------------------------------------------------------- */
/* The arithmetic, on its own                                                  */
/* -------------------------------------------------------------------------- */

describe('the quota windows (#1504)', () => {
  it('counts to when the oldest counted row leaves, never to zero', () => {
    const now = NOW.getTime();
    // A note created 23 hours ago leaves in one hour — one more call could pass then.
    expect(retryAfterSecOf(new Date(now - 23 * 3_600_000), NOTE_QUOTA_DAY_MS, now)).toBe(3_600);
    // One that has just been written holds the whole window.
    expect(retryAfterSecOf(new Date(now), NOTE_QUOTA_DAY_MS, now)).toBe(86_400);
    // The month's window is the month's.
    expect(retryAfterSecOf(new Date(now - NOTE_QUOTA_MONTH_MS + 60_000), NOTE_QUOTA_MONTH_MS, now)).toBe(60);
    // A row already at the edge, and no row at all, still ask for a second:
    // `Retry-After: 0` invites the same refused call straight back.
    expect(retryAfterSecOf(new Date(now - NOTE_QUOTA_DAY_MS), NOTE_QUOTA_DAY_MS, now)).toBe(1);
    expect(retryAfterSecOf(null, NOTE_QUOTA_DAY_MS, now)).toBe(86_400);
    // A part-second left rounds UP — floor would answer 1 s for a window that
    // has 1.5 s to run, and the caller would be refused again.
    expect(retryAfterSecOf(new Date(now - NOTE_QUOTA_DAY_MS + 1_500), NOTE_QUOTA_DAY_MS, now)).toBe(2);
    // The window with no row is the window it was given, never a hardcoded day.
    expect(retryAfterSecOf(null, NOTE_QUOTA_MONTH_MS, now)).toBe(2_592_000);
  });

  it('truncates a fan-out at the budget, keeping the plan order and naming the rest', () => {
    const targets = [{ workspaceId: 'ws1' }, { workspaceId: 'ws2' }, { workspaceId: 'ws3' }];
    expect(truncateAuditTargets(targets, [], 2)).toEqual({
      targets: [{ workspaceId: 'ws1' }, { workspaceId: 'ws2' }],
      skipped: ['ws3'],
    });
    // The plan's own skips come first and keep their place; the overflow joins them.
    expect(truncateAuditTargets(targets, ['ws9'], 1)).toEqual({
      targets: [{ workspaceId: 'ws1' }],
      skipped: ['ws9', 'ws2', 'ws3'],
    });
    expect(truncateAuditTargets(targets, [], 0)).toEqual({ targets: [], skipped: ['ws1', 'ws2', 'ws3'] });
    // An off bucket is unbounded, not a large number.
    expect(truncateAuditTargets(targets, [], Number.POSITIVE_INFINITY)).toEqual({ targets, skipped: [] });
  });

  it('defaults the three env constants, and 0 still parses as the off switch', () => {
    expect(envSchema.shape.NOTE_QUOTA_NOTES_PER_DAY.parse(undefined)).toBe(50);
    expect(envSchema.shape.NOTE_QUOTA_AUDIO_MINUTES_PER_MONTH.parse(undefined)).toBe(600);
    expect(envSchema.shape.NOTE_QUOTA_AUDIT_RUNS_PER_DAY.parse(undefined)).toBe(300);
    expect(envSchema.shape.NOTE_QUOTA_NOTES_PER_DAY.parse('0')).toBe(0);
  });
});

/* -------------------------------------------------------------------------- */
/* Notes per rolling day                                                       */
/* -------------------------------------------------------------------------- */

/** Fifty notes written in the last day, one per person, on the clock of `NOW`. */
function fiftyNotes(ownerId = 'u1'): Row[] {
  return Array.from({ length: 50 }, (_, i) => ({
    ...rowOf({ ownerId, title: `n${i}`, source: 'manual', status: 'ready', locale: 'en' }, `n${i + 1}`, new Date(NOW.getTime() - 3_600_000)),
    kind: 'note',
  }));
}

describe('the notes/day bucket', () => {
  it('refuses the 51st create, writes nothing, and lets the same call through once the window opens', async () => {
    const rows = fiftyNotes();
    const { notes, prisma, storage } = service({ limits: quota(), rows });

    const refused = await refusalOf(notes.create(session, transcript('one more') as never));
    expect(refused.status).toBe(429);
    expect(refused.body).toMatchObject({ statusCode: 429, reason: 'note-quota-notes', limit: 50 });
    // The oldest of the fifty leaves in 23 hours.
    expect(refused.body.retryAfterSec).toBe(82_800);
    // The refusal bills nothing: no note row, no job, no usage row, no object.
    expect(prisma.note.create).not.toHaveBeenCalled();
    expect(prisma.noteJob.create).not.toHaveBeenCalled();
    expect(prisma.aiUsage.create).not.toHaveBeenCalled();
    expect(storage.presignPut).not.toHaveBeenCalled();
    expect(rows).toHaveLength(50);

    // The oldest note ages out of the rolling day: the same call now succeeds.
    rows[0]!.createdAt = new Date(NOW.getTime() - NOTE_QUOTA_DAY_MS - 1);
    const created = await notes.create(session, transcript('one more') as never);
    expect(created.note.title).toBe('one more');
    expect(rows).toHaveLength(51);
  });

  it('answers the MCP tool and the signed ingest route with the same body, through the create they share', async () => {
    const rows = fiftyNotes();
    const { notes } = service({ limits: quota(), rows });

    // `knowledge_create_note` hands the service a write key's principal...
    const viaMcp = await refusalOf(notes.create(mcp, transcript('from mcp') as never));
    // ...and the signed route hands it the owner, resolved as background work is.
    const owner = await notes.ownerPrincipal('u1');
    const viaIngest = await refusalOf(notes.create(owner, transcript('from ingest') as never));

    expect(viaMcp.status).toBe(429);
    expect(viaMcp.body).toEqual(viaIngest.body);
    expect(viaMcp.body).toMatchObject({ reason: 'note-quota-notes', limit: 50, message: 'error.note.quotaNotes' });
  });

  it('0 disables the bucket: a hundred notes create nothing but a note', async () => {
    const seed = () => Array.from({ length: 100 }, (_, i) => ({ ...fiftyNotes()[0]!, id: `old${i}`, createdAt: new Date(NOW.getTime() - i) }));
    // The same fixture under the default 50 refuses — so the case below proves
    // the switch, not a fixture that could never trip the guard.
    const control = service({ limits: quota(), rows: seed() });
    const refused = await refusalOf(control.notes.create(session, transcript('over') as never));
    expect(refused.status).toBe(429);

    const { notes, prisma } = service({ limits: quota({ notesPerDay: 0 }), rows: seed() });
    await notes.create(session, transcript('still counts') as never);
    expect(prisma.note.count).not.toHaveBeenCalled();
    expect(prisma.note.create).toHaveBeenCalledTimes(1);
  });
});

/* -------------------------------------------------------------------------- */
/* Audio minutes per rolling month                                             */
/* -------------------------------------------------------------------------- */

describe('the audio/month bucket', () => {
  it('refuses a declared length that pushes the month over, with no row and no reservation', async () => {
    // 599 minutes of measured recordings this month: two minutes more is over.
    const rows: Row[] = [{ ...rowOf({ ownerId: 'u1', title: 'long', source: 'audio', status: 'ready', locale: 'en' }, 'n1', new Date(NOW.getTime() - 86_400_000)), durationSeconds: 599 * 60, kind: 'note' }];
    const { notes, prisma, storage } = service({ limits: quota(), rows });

    const refused = await refusalOf(notes.create(session, { ...audio(120), title: 'over' } as never));
    expect(refused.status).toBe(429);
    expect(refused.body).toMatchObject({ statusCode: 429, reason: 'note-quota-audio', limit: 600 });
    expect(refused.body.retryAfterSec).toBeGreaterThan(NOTE_QUOTA_MONTH_MS / 1_000 - 86_400 - 5);
    expect(prisma.note.create).not.toHaveBeenCalled();
    expect(storage.presignPut).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
  });

  it('refuses a re-reservation the same way, leaving the note’s key untouched', async () => {
    const draft = { ...rowOf({ ownerId: 'u1', title: 'draft', source: 'audio', status: 'draft', locale: 'en' }, 'n1', new Date(NOW.getTime() - 86_400_000)), audioKey: 'users/u1/notes/n1/source.mp3', durationSeconds: 599 * 60, kind: 'note' };
    const { notes, prisma, storage } = service({ limits: quota(), rows: [draft as Row] });

    const refused = await refusalOf(notes.reserveAudio(session, 'n1', { filename: 'a.m4a', contentType: 'audio/mp4', sizeBytes: 10, durationSeconds: 120 } as never));
    expect(refused.status).toBe(429);
    expect(refused.body).toMatchObject({ reason: 'note-quota-audio', limit: 600 });
    // The note keeps the key it had: no rewrite, no roof over the old object.
    expect(prisma.note.updateMany).not.toHaveBeenCalled();
    expect(storage.presignPut).not.toHaveBeenCalled();
    expect(draft.audioKey).toBe('users/u1/notes/n1/source.mp3');
  });

  it('counts a larger actual length on the next request and never fails the note it belongs to', async () => {
    // Declared short, measured at 599 minutes: the note stands as transcribed —
    // it is already billed — and the month carries the larger total from now on.
    const completed: Row = {
      ...rowOf({ ownerId: 'u1', title: 'measured', source: 'audio', status: 'ready', locale: 'en' }, 'n1', new Date(NOW.getTime() - 86_400_000)),
      durationSeconds: 599 * 60,
      kind: 'note',
    };
    const { notes, prisma, rows } = service({ limits: quota(), rows: [completed] });

    // A request that lands exactly on the cap fits — 599 + 1 minute.
    const fitted = await notes.create(session, { ...audio(60), title: 'exactly at the cap' } as never);
    expect(fitted.note.title).toBe('exactly at the cap');
    // The note the processor settled is untouched: nothing re-reads or re-bills it.
    expect(rows.find((row) => row.id === 'n1')).toMatchObject({ status: 'ready', durationSeconds: 599 * 60 });
    expect(prisma.note.delete).not.toHaveBeenCalled();
    expect(prisma.note.updateMany).not.toHaveBeenCalled();

    // A minute past it refuses: the measured length, not a stored declaration,
    // is what the refusal is made of.
    const refused = await refusalOf(notes.create(session, { ...audio(120), title: 'too big' } as never));
    expect(refused.status).toBe(429);
    expect(refused.body).toMatchObject({ reason: 'note-quota-audio', limit: 600 });
  });

  it('0 disables the bucket: a full month still takes a recording', async () => {
    const seed = (): Row[] => [{ ...rowOf({ ownerId: 'u1', title: 'long', source: 'audio', status: 'ready', locale: 'en' }, 'n1', NOW), durationSeconds: 10 * 3600, kind: 'note' }];
    // Ten hours is already past the default 600 minutes, so the control refuses.
    const control = service({ limits: quota(), rows: seed() });
    const refused = await refusalOf(control.notes.create(session, { ...audio(3_600), title: 'over' } as never));
    expect(refused.status).toBe(429);

    const { notes, prisma } = service({ limits: quota({ audioMinutesPerMonth: 0 }), rows: seed() });
    await notes.create(session, { ...audio(3_600), title: 'more' } as never);
    expect(prisma.note.aggregate).not.toHaveBeenCalled();
    expect(prisma.note.create).toHaveBeenCalledTimes(1);
  });
});

/* -------------------------------------------------------------------------- */
/* Auditor runs per rolling day — the re-audit and the truncated pass          */
/* -------------------------------------------------------------------------- */

const READY = {
  ...rowOf({ ownerId: 'u1', title: 'audited', source: 'manual', status: 'ready', locale: 'en' }, 'n1', NOW),
  transcript: segments('the deploy migrates first'),
  auditClaimedAt: null,
};

/**
 * `count` auditor runs started by `createdBy`. The creator is a column of its
 * own, not the note's owner: a count that lost its `createdBy` predicate would
 * pick up another person's runs, so the cases seed a stranger's.
 */
function runs(count: number, createdBy = 'u1'): Row[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `run-${createdBy}-${i}`,
    createdBy,
    // The key and the window the bucket counts by, so a count that ignored
    // either would not find these rows.
    agentKey: NOTE_AUDITOR_AGENT_KEY,
    createdAt: new Date(NOW.getTime() - i * 1_000),
    durationSeconds: null,
    kind: 'run',
  }));
}

describe('the auditor-run bucket', () => {
  it('refuses a re-audit with the day spent, and touches neither the lease nor a job', async () => {
    const { notes, prisma, producer } = service({ limits: quota(), rows: [READY as unknown as Row, ...runs(300)] });

    const refused = await refusalOf(notes.reaudit(session, 'n1'));
    expect(refused.status).toBe(429);
    expect(refused.body).toMatchObject({ statusCode: 429, reason: 'note-quota-audit', limit: 300 });
    expect(refused.body.retryAfterSec).toBeGreaterThanOrEqual(1);
    // No lease, no job, no enqueue: the refusal bills nothing.
    expect(prisma.note.updateMany).not.toHaveBeenCalled();
    expect(prisma.noteJob.create).not.toHaveBeenCalled();
    expect(producer.enqueue).not.toHaveBeenCalled();
  });

  it('lets the re-audit through while one run is left', async () => {
    // Neither another person's 100 runs, nor yesterday's, nor another agent's is
    // this person's day: a count blind to the owner, the window or the key would
    // read 301 and refuse, so the case pins all three predicates.
    const rows: Row[] = [
      READY as unknown as Row,
      ...runs(299),
      ...runs(100, 'u2'),
      { ...runs(1)[0]!, id: 'yesterday', createdAt: new Date(NOW.getTime() - 25 * 3_600_000) },
      { ...runs(1)[0]!, id: 'summarizer', agentKey: 'note-summarizer' },
    ];
    const { notes, prisma, producer } = service({ limits: quota(), rows });

    await notes.reaudit(session, 'n1');
    // The pass claims its lease and queues its job: a route that enqueued
    // without leasing would let a second re-audit start the same pass twice.
    expect(prisma.note.updateMany).toHaveBeenCalledWith({
      where: { id: 'n1', OR: expect.any(Array) },
      data: { auditClaimedAt: expect.any(Date) },
    });
    expect(prisma.noteJob.create).toHaveBeenCalledTimes(1);
    expect(producer.enqueue).toHaveBeenCalledTimes(1);
  });

  it('0 disables the bucket: a spent day still re-audits', async () => {
    // The same 300 runs refuse under the default limit, in the case above; this
    // one proves the switch is what lets the call through.
    const control = await refusalOf(service({ limits: quota(), rows: [READY as unknown as Row, ...runs(300)] }).notes.reaudit(session, 'n1'));
    expect(control.status).toBe(429);

    const { notes, prisma } = service({ limits: quota({ auditRunsPerDay: 0 }), rows: [READY as unknown as Row, ...runs(300)] });

    await notes.reaudit(session, 'n1');
    expect(prisma.agentRun.count).not.toHaveBeenCalled();
    expect(prisma.noteJob.create).toHaveBeenCalledTimes(1);
  });
});

/* -------------------------------------------------------------------------- */
/* The automatic pass: truncated, never refused                                */
/* -------------------------------------------------------------------------- */

interface Member {
  workspaceId: string;
  userId: string;
  role: string;
  createdAt: Date;
}

/**
 * `NotesProcessor` with the audit branch's collaborators. The membership read
 * applies the predicate the planner passes — owner, non-guest — so the fan-out
 * is the plan the shipped code would build, not a fixture of it.
 */
function processor(options: { note?: Record<string, unknown> | null; used?: number; limit?: number; members?: Member[] } = {}) {
  const note = options.note === undefined ? { ...READY, auditClaimedAt: new Date(NOW.getTime() - 120_000) } : options.note;
  const members =
    options.members ??
    [
      { workspaceId: 'ws2', userId: 'u1', role: 'viewer', createdAt: new Date('2026-11-01T00:00:00Z') },
      { workspaceId: 'ws1', userId: 'u1', role: 'editor', createdAt: new Date('2026-11-02T00:00:00Z') },
      { workspaceId: 'ws3', userId: 'u1', role: 'guest', createdAt: new Date('2026-11-03T00:00:00Z') },
    ];
  const prisma = {
    note: {
      findUnique: vi.fn(async () => note),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    noteJob: {
      updateMany: vi.fn(async () => ({ count: 1 })),
      update: vi.fn(async () => ({})),
      create: vi.fn(),
      findUnique: vi.fn(),
    },
    workspaceMember: {
      findMany: vi.fn(async (args: { where: { userId: string; role: { not: string }; workspace: { deletedAt: null } } }) =>
        members
          .filter((member) => member.userId === args.where.userId && member.role !== args.where.role.not)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
      ),
    },
    project: { findMany: vi.fn(async () => []) },
    aiAgent: { findUnique: vi.fn(async () => null) },
    agentRun: {
      count: vi.fn(async () => options.used ?? 0),
      create: vi.fn(async (args: { data: Record<string, unknown> }) => ({ id: `run-${args.data.workspaceId}`, ...args.data })),
    },
    $transaction: vi.fn(),
  };
  prisma.$transaction.mockImplementation(async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma));
  const config = {
    get: (key: string) =>
      ({
        MEMO_MAX_BYTES: 1_000,
        MEMO_MAX_MINUTES: 120,
        NOTE_AUDIT_MAX_WORKSPACES: 10,
        NOTE_AUDIT_MAX_PAGES: 60,
        NOTE_AUDIT_MAX_FINDINGS: 20,
        NOTE_QUOTA_AUDIT_RUNS_PER_DAY: options.limit ?? 300,
      })[key],
  };
  const access = { principalFor: vi.fn(async (userId: string, locale: 'en' | 'ru') => ({ ...session, userId, locale })) };
  const permissions = { scopeFor: vi.fn(async (_principal: unknown, workspaceId: string) => ({ workspaceId, bypass: true, guest: false, denied: new Set<string>() })) };
  const agents = { enqueue: vi.fn(async () => undefined) };
  const built = new NotesProcessor(
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    config as never,
    permissions as never,
    access as never,
    agents as never,
    { enqueue: vi.fn() } as never,
    {} as never,
    // Only `audit` jobs reach this spec: no settle, so no matcher call.
    { matches: vi.fn() } as never,
  );
  return { processor: built, prisma, agents };
}

const AUDIT_JOB = { id: 'aj1', name: 'audit', data: { noteId: 'n1' } };

describe('the automatic pass over the run cap', () => {
  it('creates only what fits, names the rest as skipped, and starts no run for them', async () => {
    const { processor: run, prisma, agents } = processor({ used: 299 });

    await run.process(AUDIT_JOB as never);

    // One run left: the filed workspace, first in the plan's order.
    expect(prisma.agentRun.create).toHaveBeenCalledTimes(1);
    expect(prisma.agentRun.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        workspaceId: 'ws1',
        agentKey: NOTE_AUDITOR_AGENT_KEY,
        createdBy: 'u1',
        subjectKey: 'note:n1',
      }),
    });
    // The workspace the budget did not cover is named in the payload — the
    // sweeper stamps `notes.audit_skipped` from it — and no run was made for it.
    expect(prisma.noteJob.update).toHaveBeenCalledWith({
      where: { id: 'aj1' },
      data: {
        status: 'done',
        completedAt: expect.any(Date),
        payload: { runs: 1, skipped: 1, skippedWorkspaces: ['ws2'], runIds: ['run-ws1'] },
      },
    });
    expect(agents.enqueue).toHaveBeenCalledWith('run-ws1');
  });

  it('reads nothing at all when the day is spent, and still says which workspaces it skipped', async () => {
    const { processor: run, prisma, agents } = processor({ used: 300 });

    await run.process(AUDIT_JOB as never);

    expect(prisma.agentRun.create).not.toHaveBeenCalled();
    expect(agents.enqueue).not.toHaveBeenCalled();
    // The note keeps the partial answer's record (#1439), on the column its
    // reader already reports, and the lease it held is cleared.
    expect(prisma.note.updateMany).toHaveBeenCalledWith({
      where: { id: 'n1', auditClaimedAt: expect.any(Date) },
      data: { auditClaimedAt: null, auditSkipped: ['ws1', 'ws2'] },
    });
    expect(prisma.noteJob.update).toHaveBeenCalledWith({
      where: { id: 'aj1' },
      data: {
        status: 'done',
        completedAt: expect.any(Date),
        payload: { planned: 0, skipped: 2, skippedWorkspaces: ['ws1', 'ws2'] },
      },
    });
  });

  it('0 disables the bucket: a spent day fans the whole plan out', async () => {
    const { processor: run, prisma } = processor({ used: 300, limit: 0 });

    await run.process(AUDIT_JOB as never);

    expect(prisma.agentRun.count).not.toHaveBeenCalled();
    expect(prisma.agentRun.create).toHaveBeenCalledTimes(2);
    expect(prisma.noteJob.update).toHaveBeenCalledWith({
      where: { id: 'aj1' },
      data: {
        status: 'done',
        completedAt: expect.any(Date),
        payload: { runs: 2, skipped: 0, skippedWorkspaces: [], runIds: ['run-ws1', 'run-ws2'] },
      },
    });
  });

  it('leaves the note untouched when there was never anything to audit', async () => {
    const { processor: run, prisma } = processor({ note: { ...READY, transcript: null, auditClaimedAt: new Date(NOW.getTime() - 120_000) } });

    await run.process(AUDIT_JOB as never);

    expect(prisma.agentRun.create).not.toHaveBeenCalled();
    // No plan means no budget read, and no skipped list to record.
    expect(prisma.agentRun.count).not.toHaveBeenCalled();
    expect(prisma.note.updateMany).toHaveBeenCalledWith({
      where: { id: 'n1', auditClaimedAt: expect.any(Date) },
      data: { auditClaimedAt: null },
    });
    expect(prisma.noteJob.update).toHaveBeenCalledWith({
      where: { id: 'aj1' },
      data: { status: 'done', completedAt: expect.any(Date), payload: { planned: 0 } },
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Both catalogues                                                             */
/* -------------------------------------------------------------------------- */

describe('the quota messages', () => {
  const catalogue = (lang: string) =>
    (JSON.parse(readFileSync(join(import.meta.dirname, `../src/i18n/${lang}/error.json`), 'utf8')) as { note: Record<string, string> }).note;
  const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();

  it('names the limit and the wait in en and ru, with the same placeholders', () => {
    const en = catalogue('en');
    const ru = catalogue('ru');
    for (const key of ['quotaNotes', 'quotaAudio', 'quotaAudit']) {
      expect(en[key], `en: ${key}`).toBeTypeOf('string');
      expect(ru[key], `ru: ${key}`).toBeTypeOf('string');
      expect(placeholders(en[key]!)).toEqual(['limit', 'retryAfterSec']);
      expect(placeholders(ru[key]!)).toEqual(placeholders(en[key]!));
      // The wait is a unit of seconds in both languages, as the field is.
      expect(en[key]).toContain('{retryAfterSec}');
    }
  });
});
