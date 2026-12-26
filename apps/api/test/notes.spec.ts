import { FRESH_PLATFORM_ACCESS_POLICY as fresh } from '../src/auth/platform-access-policy.js';
import { describe, expect, it, vi } from 'vitest';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  NotFoundException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { NoteSegment } from '@knowledge/contracts';
import type { Principal } from '../src/auth/principal.js';
import { toMeResponse } from '../src/auth/me-response.js';
import { SESSION_ONLY_META } from '../src/auth/access.decorator.js';
import { NoteAccessService } from '../src/notes/note-access.service.js';
import { NoteSettingsService } from '../src/notes/note-settings.service.js';
import { NotesService } from '../src/notes/notes.service.js';
import { NotesController } from '../src/notes/notes.controller.js';
import { CreateNoteDto, ListNotesQueryDto, SaveNoteParticipantDto, SaveNoteParticipantsDto, UpdateNoteDto } from '../src/notes/dto/notes.dto.js';
import { noteFilterFor, noteScopeFor } from '../src/notes/note-scope.js';
import { StorageService } from '../src/storage/storage.service.js';
import { MeController } from '../src/auth/me.controller.js';

// The link guard's own lookup: `cdn.test` is public, `internal.test` resolves
// inside, `nowhere.test` does not resolve at all. Keyed by name, so no spec
// touches the network.
vi.mock('node:dns/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:dns/promises')>();
  const answers: Record<string, string | null> = {
    'cdn.test': '93.184.216.34',
    'internal.test': '10.0.0.5',
    'nowhere.test': null,
  };
  const lookup = async (host: string, opts?: { all?: boolean }) => {
    const answer = host in answers ? answers[host]! : '93.184.216.34';
    if (answer === null) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
    return opts?.all ? [{ address: answer, family: 4 }] : { address: answer, family: 4 };
  };
  return { ...real, lookup, default: { ...real, lookup } };
});

/**
 * Notes (#1408, #1409, docs/features/88): what is pinned here is the owner
 * model, not the plumbing — the scope is built from the principal and never
 * from a DTO, a pinned key cannot see beyond its workspace, another person (or
 * a platform admin) gets the same bare 404, the transcript is masked before the
 * single write, and a switch that is off makes the routes not exist. The PATCH
 * adds the other half: filing a note never grants anything, the project and the
 * workspace refs stay coherent, and an unreadable project is never confirmed.
 */
const session = { userId: 'u1', locale: 'en', savedLocale: 'ru', mode: 'session', isAdmin: false } as Principal;
const pinned = { ...session, apiKey: { id: 'k', scope: 'write', workspaceId: 'w1' } } as Principal;

/** A fake PrismaService, the `memos.spec.ts` shape: only the calls the services make. */
function fakePrisma() {
  const prisma = {
    note: {
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
      update: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      delete: vi.fn(),
    },
    noteJob: {
      create: vi.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) => ({ id: 'job-1', ...data })),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      // The audit's latest job, read for `GET :id`'s status derivation (#1439).
      findFirst: vi.fn().mockResolvedValue(null),
    },
    // The read-only extras of `GET /v1/notes/:id` (#1439): the stored findings,
    // the references, and the pages they point at. The writers are #1446's —
    // every transcript create replaces its mention set, empty or not — and
    // `deleteMany` is the note delete's (#1505).
    noteFinding: { findMany: vi.fn().mockResolvedValue([]), deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    noteReference: {
      findMany: vi.fn().mockResolvedValue([]),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    agentRun: { findFirst: vi.fn().mockResolvedValue(null) },
    document: { findMany: vi.fn().mockResolvedValue([]) },
    documentBranch: { findMany: vi.fn().mockResolvedValue([]) },
    // The workspaces a mention may resolve in (#1446): none by default, so a
    // transcript naming a path writes a `file` row. Also the participant read's
    // membership re-check (#1551), modelled by its own predicates.
    workspaceMember: { findMany: fakeMemberships([]) as unknown as ReturnType<typeof vi.fn> },
    // The participant write's one mapping query (#1551): a verified address of
    // a member of the resource's workspace. `create` is a spy so a case can
    // prove a guest is never created.
    user: { findMany: fakeUsers([]), create: vi.fn() },
    noteSettings: {
      findUnique: vi.fn().mockResolvedValue(null),
      upsert: vi.fn(),
    },
    project: {
      findUnique: vi.fn().mockResolvedValue(null),
      // The library's batched name read (#1452): empty until a case gives it
      // fixtures, and every case that does gives it a predicate-applying fake.
      findMany: vi.fn().mockResolvedValue([]),
    },
  };
  // One transaction boundary: the callback gets the same fakes, so a spec can
  // assert that the status move and the job row went through it together.
  return { ...prisma, $transaction: vi.fn(async (fn: (tx: typeof prisma) => unknown) => fn(prisma)) };
}

function harness(env: Record<string, unknown> = {}) {
  const prisma = fakePrisma();
  const values: Record<string, unknown> = {
    NOTES_ENABLED: true,
    MEMO_MAX_BYTES: 1_000,
    MEMO_MAX_MINUTES: 1,
    // The shipped defaults (auto off); the speaker cases lower them per harness.
    SPEAKER_AUTO_THRESHOLD: 1,
    SPEAKER_AUTO_MARGIN: 1,
    // The trailing slash is deliberate: a finding's link is joined to a trimmed base.
    WEB_BASE_URL: 'https://kb.test/',
    ...env,
  };
  const config = { get: (key: string) => values[key] };
  const access = new NoteAccessService(prisma as never);
  const settings = new NoteSettingsService(prisma as never, config as never);
  const roles = { requireRole: vi.fn().mockResolvedValue(undefined) };
  const permissions = { scopeFor: vi.fn().mockResolvedValue({ bypass: true, guest: false, denied: new Set() }) };
  const storage = {
    // The real key builder, so the specs assert the `users/` prefix rather than a fake's guess.
    noteObjectKey: StorageService.prototype.noteObjectKey,
    presignPut: vi.fn().mockResolvedValue('https://bucket.test/put'),
    presignGet: vi.fn().mockResolvedValue('https://bucket.test/get'),
    headObject: vi.fn().mockResolvedValue(null),
    deleteObject: vi.fn().mockResolvedValue(undefined),
    purgeObjectVersions: vi.fn().mockResolvedValue(undefined),
  };
  const producer = { enqueue: vi.fn().mockResolvedValue(undefined) };
  // The note index (#1395): the create writes chunks and flips to `ready`, the
  // delete removes them. A fake, so no spec touches ArcadeDB or an embedding.
  const indexer = {
    indexNote: vi.fn(async (_noteId: string) => undefined),
    deleteNote: vi.fn(async (_noteId: string) => undefined),
  };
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
  return { prisma, access, settings, roles, permissions, storage, producer, notes, indexer };
}

/**
 * A transcript create's two writes (#1395): the insert as the create built it,
 * and the flip that follows — `ready` written onto the row the insert wrote, so
 * the response is the row after the flip. The fake applies the id it is handed:
 * a flip aimed at another row answers nothing, and `toDetail` fails on it.
 */
function createsAndFlips(prisma: ReturnType<typeof fakePrisma>) {
  let inserted: Record<string, unknown> | null = null;
  prisma.note.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
    inserted = rowOf(data);
    return inserted;
  });
  prisma.note.update.mockImplementation(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
    if (!inserted || args.where.id !== inserted.id) return null;
    inserted = { ...inserted, ...args.data };
    return inserted;
  });
  /** The row the create wrote, as a later read would see it — after the flip. */
  return { row: () => inserted };
}

/** A `notes` row as Postgres would return it, built from the create's data. */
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
    externalId: null,
    status: data.status,
    stage: null,
    error: null,
    transcript: data.transcript ?? null,
    language: data.language ?? null,
    participants: data.participants ?? null,
    // The machine answers phase 3 writes (#1404); the detail read resolves them (#1573).
    // `speaker_matches` is NOT NULL with a `[]` default, so an absent value is an empty array.
    speakerMatches: data.speakerMatches ?? [],
    summary: null,
    // The auditor's error analysis (#1448) — filled only by the detail's read.
    errorAnalysis: data.errorAnalysis ?? null,
    auditScope: data.auditScope ?? null,
    // The audit's lease and last successful pass (#1439) — the status derivation reads all three.
    auditClaimedAt: data.auditClaimedAt ?? null,
    auditedAt: data.auditedAt ?? null,
    auditSkipped: data.auditSkipped ?? null,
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

const segments = (...texts: string[]) => texts.map((text, i) => ({ i, start: i, end: i + 1, text }));

/**
 * The predicates `list` hands `findMany`, applied rather than assumed: a fake
 * that answered its fixtures regardless would make the `unfiled` cases pass for
 * the wrong reason. `workspaceId: null` is Prisma's “is null”, so it is the one
 * predicate the filter is.
 */
function matchesListWhere(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  if (where.ownerId !== undefined && row.ownerId !== where.ownerId) return false;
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
  if (where.projectId !== undefined && row.projectId !== where.projectId) return false;
  if (where.status !== undefined && row.status !== where.status) return false;
  return true;
}

interface ProjectFixture {
  id: string;
  name: string;
  workspaceId: string;
  restricted?: boolean;
}

/** `project.findMany` with its `id`/`workspaceId` predicates applied, as PostgreSQL's would be. */
function fakeProjects(projects: ProjectFixture[]) {
  return vi.fn(async (args: { where: { id?: { in: string[] }; workspaceId?: { in: string[] } } }) => {
    const ids = args.where.id?.in;
    const workspaces = args.where.workspaceId?.in;
    return projects
      .filter((project) => (ids ? ids.includes(project.id) : true))
      .filter((project) => (workspaces ? workspaces.includes(project.workspaceId) : true))
      .map((project) => ({ ...project, restricted: project.restricted ?? false }));
  });
}

/**
 * `workspaceMember.findMany`, narrowed by both predicates the production reads
 * send: the caller's own `userId` (`attachProjectNames`, a string) or a
 * workspace plus a set of ids (the participant re-check, #1551). A fake that
 * answered every fixture would prove neither question was asked.
 */
function fakeMemberships(members: Array<{ userId: string; workspaceId: string; role?: string }>) {
  return vi.fn(async (args: { where: { userId?: string | { in: string[] }; workspaceId?: string } }) =>
    members
      .filter((member) => {
        const wanted = args.where.userId;
        if (typeof wanted === 'string') return member.userId === wanted;
        if (wanted && !wanted.in.includes(member.userId)) return false;
        return args.where.workspaceId === undefined || member.workspaceId === args.where.workspaceId;
      })
      .map((member) => ({ userId: member.userId, workspaceId: member.workspaceId, role: member.role ?? 'viewer' })),
  );
}

/**
 * `user.findMany`, both shapes the production sends: the participant mapping
 * (#1551) — the folded addresses, a proven address and membership of the
 * resource's workspace — and `memberNames` (#1573) — the ids of a workspace's
 * members, read for their display names. Every predicate the query carries is
 * applied rather than assumed, so an unverified, non-member or unknown fixture
 * is excluded only for the reason the query itself gives.
 */
function fakeUsers(
  users: Array<{ id: string; email: string; emailVerifiedAt: Date | null; memberships: string[]; displayName: string }>,
) {
  return vi.fn(
    async (args: {
      where: {
        id?: { in: string[] };
        email?: { in: string[] };
        emailVerifiedAt?: { not: null };
        memberships?: { some: { workspaceId: string } };
      };
    }) => {
      if (args.where.id) {
        return users
          .filter((user) => args.where.id!.in.includes(user.id))
          .map((user) => ({ id: user.id, displayName: user.displayName }));
      }
      return users
        .filter((user) => args.where.email!.in.includes(user.email))
        .filter((user) => (args.where.emailVerifiedAt!.not === null ? user.emailVerifiedAt !== null : true))
        .filter((user) => user.memberships.includes(args.where.memberships!.some.workspaceId))
        .map(({ id, email }) => ({ id, email }));
    },
  );
}

/**
 * `note.findFirst` as `NoteAccessService.require` asks it (#1551): the id, the
 * owner and the key's pin applied rather than assumed. A fake that returned its
 * row for any caller would make “a stranger gets the bare 404” and “a pinned key
 * cannot touch an unfiled note” unfalsifiable.
 */
function fakeNoteAccess(row: Record<string, unknown>) {
  return vi.fn(async ({ where }: { where: { id: string; ownerId?: string; workspaceId?: { in: string[] } } }) => {
    if (where.id !== row.id) return null;
    if (where.ownerId !== undefined && row.ownerId !== where.ownerId) return null;
    const pinned = where.workspaceId?.in;
    if (pinned && !pinned.includes(row.workspaceId as string)) return null;
    return row;
  });
}

describe('noteScopeFor / noteFilterFor', () => {
  it('a session sees every note of the owner, unfiled included', () => {
    expect(noteScopeFor(session)).toEqual({ ownerId: 'u1', workspaces: null });
    expect(noteFilterFor(noteScopeFor(session))).toEqual({ ownerId: 'u1' });
  });

  it('a pinned key sees exactly its workspace, so no unfiled note', () => {
    expect(noteScopeFor(pinned)).toEqual({ ownerId: 'u1', workspaces: ['w1'] });
    expect(noteFilterFor(noteScopeFor(pinned))).toEqual({ ownerId: 'u1', workspaceId: { in: ['w1'] } });
  });
});

describe('NoteAccessService.require', () => {
  it('filters by the owner (and the pin), and answers a missing row with a bare 404', async () => {
    const { prisma, access } = harness();
    await expect(access.require(session, 'n1')).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.note.findFirst).toHaveBeenLastCalledWith({ where: { id: 'n1', ownerId: 'u1' } });

    await access.require(pinned, 'n1').catch(() => undefined);
    expect(prisma.note.findFirst).toHaveBeenLastCalledWith({
      where: { id: 'n1', ownerId: 'u1', workspaceId: { in: ['w1'] } },
    });
  });

  it('gives an admin the same 404 a stranger gets: there is no isAdmin branch', async () => {
    const { prisma, access } = harness();
    const admin = { ...session, userId: 'admin', isAdmin: true } as Principal;
    await expect(access.require(admin, 'someone-elses')).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.note.findFirst).toHaveBeenLastCalledWith({ where: { id: 'someone-elses', ownerId: 'admin' } });
  });
});

describe('NotesService.create', () => {
  it('masks a spoken password, an email and a phone before the single write, and answers masked', async () => {
    const { prisma, notes } = harness();
    createsAndFlips(prisma);
    const result = await notes.create(session, {
      title: '  Walk with Anna  ',
      transcript: segments(
        'Привет. Мой пароль Qwerty123, запиши.',
        'Пиши на anna@example.com или звони +7 999 123-45-67.',
      ),
    });
    const data = prisma.note.create.mock.calls[0]![0].data;
    const stored = (data.transcript as NoteSegment[]).map((s) => s.text);
    expect(stored).toEqual([
      'Привет. Мой пароль [SECRET_1], запиши.',
      'Пиши на [EMAIL_1] или звони [PHONE_1].',
    ]);
    // The response is the stored row, so it carries placeholders too.
    expect(result.note.transcript!.map((s) => s.text)).toEqual(stored);
    expect(prisma.note.create).toHaveBeenCalledTimes(1);
  });

  it('keeps one placeholder for a value said twice, and leaves speaker labels as written', async () => {
    const { prisma, notes } = harness();
    createsAndFlips(prisma);
    await notes.create(session, {
      title: 'Call',
      transcript: [
        { i: 0, start: 0, end: 2, text: 'Почта anna@example.com', speaker: 'Nina' },
        { i: 1, start: 2, end: 4, text: 'Да, anna@example.com верная', speaker: 'Oleg' },
      ],
    });
    const stored = (prisma.note.create.mock.calls[0]![0].data.transcript as NoteSegment[]);
    expect(stored.map((s) => s.text)).toEqual(['Почта [EMAIL_1]', 'Да, [EMAIL_1] верная']);
    expect(stored.map((s) => s.speaker)).toEqual(['Nina', 'Oleg']);
  });

  it('extracts and resolves its transcript’s mentions inside the insert transaction (#1446)', async () => {
    const { prisma, notes } = harness();
    const PAGE = { id: 'd1', workspaceId: 'w1', projectId: 'p1', path: 'docs/features/88-notes.md', restrictedBy: [] };
    // Every write the transaction receives is recorded by the client it was
    // handed: a replace that escaped the transaction has no entry here.
    const written: string[] = [];
    createsAndFlips(prisma);
    // The reads apply the predicates the resolution asks with, so a page in
    // another workspace, or on another path, cannot resolve from a fixture.
    prisma.workspaceMember.findMany.mockImplementation(async (args: { where: { userId: string; role?: { not: string } } }) =>
      [{ workspaceId: 'w1', userId: 'u1', role: 'viewer' }].filter(
        (row) => row.userId === args.where.userId && (args.where.role?.not === undefined || row.role !== args.where.role.not),
      ),
    );
    prisma.document.findMany.mockImplementation(
      async (args: { where: { workspaceId: { in: string[] }; path: { in: string[] } } }) =>
        [PAGE, { ...PAGE, id: 'd2', workspaceId: 'w2' }].filter(
          (row) => args.where.workspaceId.in.includes(row.workspaceId) && args.where.path.in.includes(row.path),
        ),
    );
    prisma.$transaction.mockImplementationOnce((async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        ...prisma,
        note: {
          ...prisma.note,
          // The marker is pushed by the transaction's own client, not by the
          // shared fake: an insert issued on the plain client records nothing.
          create: vi.fn(async (args: never) => {
            written.push('insert@tx');
            return prisma.note.create(args);
          }),
        },
        noteReference: {
          deleteMany: vi.fn(async (args: never) => {
            written.push('delete@tx');
            return prisma.noteReference.deleteMany(args);
          }),
          createMany: vi.fn(async (args: never) => {
            written.push('create@tx');
            return prisma.noteReference.createMany(args);
          }),
        },
      })) as never);

    await notes.create(session, {
      title: 'Call',
      transcript: segments('see https://example.test/runbook and docs/features/88-notes.md'),
    });

    // The insert, then the delete, then the replace — on the transaction's own
    // client, in that order.
    expect(written).toEqual(['insert@tx', 'delete@tx', 'create@tx']);
    expect(prisma.noteReference.deleteMany).toHaveBeenCalledWith({ where: { noteId: 'n1', origin: 'mentioned' } });
    expect(prisma.noteReference.createMany).toHaveBeenCalledWith({
      data: [
        {
          noteId: 'n1',
          origin: 'mentioned',
          kind: 'url',
          label: 'https://example.test/runbook',
          segmentIndex: 0,
          documentId: null,
          revisionId: null,
          url: 'https://example.test/runbook',
        },
        {
          noteId: 'n1',
          origin: 'mentioned',
          kind: 'page',
          label: 'docs/features/88-notes.md',
          segmentIndex: 0,
          documentId: 'd1',
          revisionId: null,
          url: null,
        },
      ],
    });
  });

  it('writes manual and indexing, freezes the person’s language, and only the fields it was given', async () => {
    const { prisma, notes, roles } = harness();
    createsAndFlips(prisma);
    const result = await notes.create(session, { title: 'A thought', transcript: segments('hello') });
    const data = prisma.note.create.mock.calls[0]![0].data;
    // The insert is `indexing`; the flip after the index is what makes it ready.
    expect(data).toMatchObject({ ownerId: 'u1', source: 'manual', status: 'indexing', locale: 'ru', title: 'A thought' });
    expect(prisma.note.update).toHaveBeenCalledWith({ where: { id: 'n1' }, data: { status: 'ready' } });
    expect(result.note.status).toBe('ready');
    expect(data).not.toHaveProperty('occurredAt');
    expect(data).not.toHaveProperty('language');
    expect(data).not.toHaveProperty('projectId');
    expect(data.workspaceId).toBeNull();
    // Nothing is filed, so there is no workspace to read a role in.
    expect(roles.requireRole).not.toHaveBeenCalled();
  });

  it('answers ready even when the index fails: the vectors are an enhancement', async () => {
    const { prisma, notes, indexer } = harness();
    createsAndFlips(prisma);
    indexer.indexNote.mockRejectedValueOnce(new Error('embedding down'));

    const result = await notes.create(session, { title: 'Walk', transcript: segments('the quarterly runbook') });

    expect(indexer.indexNote).toHaveBeenCalledWith('n1');
    // The flip still ran: the lexical leg needs the transcript, not the vectors.
    expect(prisma.note.update).toHaveBeenCalledWith({ where: { id: 'n1' }, data: { status: 'ready' } });
    expect(result.note.status).toBe('ready');
  });

  it('files a pinned key’s note to its workspace, and refuses a different one instead of rewriting it', async () => {
    const { prisma, notes, roles } = harness();
    createsAndFlips(prisma);
    await notes.create(pinned, { title: 'Filed', transcript: segments('x') });
    expect(prisma.note.create.mock.calls[0]![0].data.workspaceId).toBe('w1');
    // An unnamed workspace is filled from the pin: a key can only be minted to a
    // workspace its owner belongs to, so there is no new claim to check.
    expect(roles.requireRole).not.toHaveBeenCalled();

    await expect(notes.create(pinned, { title: 'Elsewhere', transcript: segments('x'), workspaceId: 'w2' })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(prisma.note.create).toHaveBeenCalledTimes(1);
  });

  it('checks a named workspace with requireRole, and refuses one the owner cannot read', async () => {
    const { prisma, notes, roles } = harness();
    roles.requireRole.mockRejectedValueOnce(new ForbiddenException());
    await expect(notes.create(session, { title: 'Away', transcript: segments('x'), workspaceId: 'w9' })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(roles.requireRole).toHaveBeenCalledWith(session, 'w9', 'viewer');
    expect(prisma.note.create).not.toHaveBeenCalled();
  });

  it('stores a project only when readable now, and files the note where the project lives', async () => {
    const { prisma, notes, roles } = harness();
    prisma.project.findUnique.mockResolvedValue({ id: 'p9', workspaceId: 'w9', restricted: false });
    createsAndFlips(prisma);
    const result = await notes.create(session, { title: 'Call', transcript: segments('x'), projectId: 'p9' });
    expect(roles.requireRole).toHaveBeenCalledWith(session, 'w9', 'viewer');
    const data = prisma.note.create.mock.calls[0]![0].data;
    expect(data.projectId).toBe('p9');
    expect(data.workspaceId).toBe('w9');
    expect(result.note.workspaceId).toBe('w9');
  });

  it('refuses a create with an unreadable project, another workspace’s project under a pin, or an incoherent pair', async () => {
    const { prisma, notes } = harness();
    await expect(notes.create(session, { title: 'x', transcript: segments('x'), projectId: 'p9' })).rejects.toBeInstanceOf(
      BadRequestException,
    );

    prisma.project.findUnique.mockResolvedValue({ id: 'p9', workspaceId: 'w9', restricted: false });
    await expect(notes.create(pinned, { title: 'x', transcript: segments('x'), projectId: 'p9' })).rejects.toBeInstanceOf(
      ForbiddenException,
    );

    await expect(
      notes.create(session, { title: 'x', transcript: segments('x'), workspaceId: 'w1', projectId: 'p9' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.note.create).not.toHaveBeenCalled();
  });
});

/**
 * #1474 (docs/features/88 § Model): the two fields the ingestion payload
 * brought, written by the shared create so both doors store them the same way —
 * the participants as the source named them, and the audit narrow through the
 * PATCH's own normalization.
 */
describe('#1474 — participants and the audit scope on a create', () => {
  it('writes the participants and the normalized scope into the transcript create, and answers them', async () => {
    const { prisma, notes } = harness();
    prisma.project.findUnique.mockResolvedValue({ id: 'p9', workspaceId: 'w9', restricted: false });
    createsAndFlips(prisma);

    const result = await notes.create(session, {
      title: 'Call',
      transcript: segments('x'),
      participants: [{ name: 'Ada' }, { name: 'Boris' }],
      // The same id twice: the shipped normalization collapses it, so this is
      // the PATCH's parser rather than a second one.
      auditScope: { mode: 'projects', projectIds: ['p9', 'p9'] },
    });

    const data = prisma.note.create.mock.calls[0]![0].data;
    expect(data.participants).toEqual([{ name: 'Ada' }, { name: 'Boris' }]);
    expect(data.auditScope).toEqual({ mode: 'projects', projectIds: ['p9'] });
    // The answer is the detail read (#1551): the stored name-only rows become
    // the full memo shape, external because this note is unfiled.
    expect(result.note.participants).toEqual([
      { name: 'Ada', email: null, userId: null, external: true, source: 'manual', trackKey: null },
      { name: 'Boris', email: null, userId: null, external: true, source: 'manual', trackKey: null },
    ]);
    expect(result.note.auditScope).toEqual({ mode: 'projects', projectIds: ['p9'] });
  });

  it('stores an empty list as no participants, and no scope as none — never an empty array or `{ mode }`', async () => {
    const { prisma, notes } = harness();
    createsAndFlips(prisma);

    const result = await notes.create(session, { title: 'x', transcript: segments('x'), participants: [] });

    const data = prisma.note.create.mock.calls[0]![0].data;
    // Absent from the insert is the column's NULL; `[]` is no list.
    expect(data).not.toHaveProperty('participants');
    expect(data).not.toHaveProperty('auditScope');
    expect(result.note.participants).toBeNull();
  });

  it('keeps `{ mode: none }` rather than clearing it, so the re-audit gate can refuse the note', async () => {
    const { prisma, notes } = harness();
    createsAndFlips(prisma);

    await notes.create(session, { title: 'x', transcript: segments('x'), auditScope: { mode: 'none' } });

    expect(prisma.note.create.mock.calls[0]![0].data.auditScope).toEqual({ mode: 'none' });
  });

  it('writes them on the audio reservation and on a recording link too, not only the transcript create', async () => {
    const reserved = harness();
    const draft = rowOf({ ownerId: 'u1', title: 'Walk', source: 'audio', status: 'draft', locale: 'ru', audioKey: '' });
    reserved.prisma.note.create.mockResolvedValue(draft);
    reserved.prisma.note.update.mockResolvedValue(draft);

    await reserved.notes.create(session, {
      title: 'Walk',
      audio: { filename: 'a.mp3', contentType: 'audio/mpeg', sizeBytes: 10 },
      participants: [{ name: 'Ada' }],
      auditScope: { mode: 'none' },
    });

    const reservedData = reserved.prisma.note.create.mock.calls[0]![0].data;
    expect(reservedData.participants).toEqual([{ name: 'Ada' }]);
    expect(reservedData.auditScope).toEqual({ mode: 'none' });

    const linked = harness();
    linked.prisma.note.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => rowOf(data));

    await linked.notes.create(session, {
      title: 'Link',
      audioUrl: 'https://cdn.test/a.mp3',
      participants: [{ name: 'Boris' }],
      auditScope: { mode: 'none' },
    });

    const linkedData = linked.prisma.note.create.mock.calls[0]![0].data;
    expect(linkedData.participants).toEqual([{ name: 'Boris' }]);
    expect(linkedData.auditScope).toEqual({ mode: 'none' });
  });

  it('a malformed stored value reads as no participants, never as a partial list', async () => {
    const { prisma, notes } = harness();
    const row = rowOf({ ownerId: 'u1', title: 't', source: 'manual', status: 'ready', locale: 'en', transcript: segments('x') });

    // Every shape a hand-edited or older row could hold: not an array, an
    // element that is not an object, an entry whose name is not a string, and
    // one good entry beside a bad one — which must not survive as a prefix.
    for (const malformed of ['Ada', { name: 'Ada' }, [{ name: 'Ada' }, 'Boris'], [['Ada']], [null], [{ name: 'Ada' }, { name: 42 }]]) {
      prisma.note.findFirst.mockResolvedValue({ ...row, participants: malformed });
      expect((await notes.get(session, 'n1')).note.participants).toBeNull();
    }

    // The positive control: the same read returns a well-formed list whole.
    prisma.note.findFirst.mockResolvedValue({ ...row, participants: [{ name: 'Ada' }, { name: 'Boris' }] });
    expect((await notes.get(session, 'n1')).note.participants).toEqual([
      { name: 'Ada', email: null, userId: null, external: true, source: 'manual', trackKey: null },
      { name: 'Boris', email: null, userId: null, external: true, source: 'manual', trackKey: null },
    ]);
  });

  it('a note created with a projectId is listed with its project’s name, and the list row carries no participants', async () => {
    const { prisma, notes } = harness();
    prisma.project.findUnique.mockResolvedValue({ id: 'p9', workspaceId: 'w9', restricted: false });
    const created = createsAndFlips(prisma);

    await notes.create(session, {
      title: 'Call',
      transcript: segments('x'),
      projectId: 'p9',
      participants: [{ name: 'Ada' }],
    });

    // The list reads the row the create wrote: filing is a reference, and the
    // name comes from the library's own batch, not from the create's answer.
    prisma.note.findMany.mockResolvedValue([created.row()!]);
    prisma.project.findMany = fakeProjects([{ id: 'p9', name: 'Platform', workspaceId: 'w9' }]);
    prisma.workspaceMember.findMany = fakeMemberships([{ userId: 'u1', workspaceId: 'w9', role: 'viewer' }]);

    const page = await notes.list(session, {});

    expect(page.notes[0]!.projectName).toBe('Platform');
    expect(page.notes[0]!.projectId).toBe('p9');
    // `toInfo` stays free of it: the detail is the only read that parses the list.
    expect(page.notes[0]).not.toHaveProperty('participants');
  });
});

/**
 * #1551 (docs/features/89 § Participants): the note half of 1.2 — the owner
 * replaces the roster through `PUT /v1/notes/:id/participants`, a verified
 * member's address maps to a `userId`, and every detail answer re-checks the
 * membership so a link the workspace no longer holds reads external.
 */
describe('note participants (#1551)', () => {
  /** A `ready` note filed to `w1` unless a case says otherwise. */
  function noteRow(over: Record<string, unknown> = {}) {
    return rowOf({ ownerId: 'u1', title: 'Call', source: 'manual', status: 'ready', locale: 'en', workspaceId: 'w1', ...over });
  }

  /**
   * The write on a fake that holds the row, applies `require`'s predicate and
   * writes through to it — so the answer's membership re-check reads what the
   * write actually stored, not a fixture written by hand.
   */
  function writer(
    over: {
      row?: Record<string, unknown>;
      users?: Array<{ id: string; email: string; emailVerifiedAt: Date | null; memberships: string[]; displayName: string }>;
      members?: Array<{ userId: string; workspaceId: string; role?: string }>;
    } = {},
  ) {
    const row = noteRow(over.row);
    const { prisma, notes } = harness();
    prisma.note.findFirst = fakeNoteAccess(row);
    prisma.user.findMany = fakeUsers(over.users ?? []);
    prisma.workspaceMember.findMany = fakeMemberships(over.members ?? []) as never;
    prisma.note.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
      Object.assign(row, data);
      return row;
    });
    return { row, prisma, notes };
  }

  const verified = { id: 'u1', email: 'ada@example.com', emailVerifiedAt: new Date('2026-01-02T00:00:00.000Z'), memberships: ['w1'], displayName: 'Ada' };

  it('the owner writes the list, the verified member maps, and the detail answers the checked shape', async () => {
    const { prisma, notes, row } = writer({ users: [verified], members: [{ userId: 'u1', workspaceId: 'w1' }] });

    const answer = await notes.saveParticipants(session, 'n1', [{ name: ' Ada ', email: ' ADA@EXAMPLE.COM ' }]);

    // The stored row: the address as the caller wrote it (trimmed), the id the
    // verified membership proved, the manual source, no track and no `external`.
    const stored = [{ name: 'Ada', email: 'ADA@EXAMPLE.COM', userId: 'u1', source: 'manual', trackKey: null }];
    expect(prisma.note.update).toHaveBeenCalledTimes(1);
    expect(prisma.note.update).toHaveBeenCalledWith({ where: { id: 'n1' }, data: { participants: stored } });
    expect(row.participants).toEqual(stored);
    // One mapping read, on the folded address, proven, inside this note's workspace.
    expect(prisma.user.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.user.findMany).toHaveBeenCalledWith({
      where: {
        email: { in: ['ada@example.com'] },
        emailVerifiedAt: { not: null },
        memberships: { some: { workspaceId: 'w1' } },
      },
      select: { id: true, email: true },
    });
    // The answer is the detail read, membership re-check included.
    expect(prisma.workspaceMember.findMany).toHaveBeenCalledWith({
      where: { workspaceId: 'w1', userId: { in: ['u1'] } },
      select: { userId: true },
    });
    expect(answer.note.participants).toEqual([
      { name: 'Ada', email: 'ADA@EXAMPLE.COM', userId: 'u1', external: false, source: 'manual', trackKey: null },
    ]);
  });

  it('a stranger and a platform admin get the same bare 404, and nothing is written', async () => {
    const { prisma, notes } = writer({ users: [verified], members: [{ userId: 'u1', workspaceId: 'w1' }] });

    const refused = async (principal: Principal) => {
      const error = await notes.saveParticipants(principal, 'n1', [{ name: 'Ada', email: 'ada@example.com' }]).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(NotFoundException);
      // Indistinguishable by design: no body names the note or its owner.
      expect((error as NotFoundException).getResponse()).toEqual({ statusCode: 404, message: 'Not Found' });
    };
    await refused({ ...session, userId: 'u2' });
    await refused({ ...session, userId: 'admin', isAdmin: true });

    expect(prisma.note.update).not.toHaveBeenCalled();
    expect(prisma.user.findMany).not.toHaveBeenCalled();
  });

  it('a pinned key cannot write an unfiled or another workspace’s note, and gets the same bare 404', async () => {
    for (const workspaceId of [null, 'w2']) {
      // The fake holds the row and applies the pin: the refusal is the
      // predicate's, not a row the fixture never had.
      const { prisma, notes } = writer({ row: { workspaceId } });

      const error = await notes.saveParticipants(pinned, 'n1', [{ name: 'Ada' }]).catch((e: unknown) => e);

      expect(error, String(workspaceId)).toBeInstanceOf(NotFoundException);
      expect((error as NotFoundException).getResponse()).toEqual({ statusCode: 404, message: 'Not Found' });
      expect(prisma.note.findFirst).toHaveBeenCalledWith({ where: { id: 'n1', ownerId: 'u1', workspaceId: { in: ['w1'] } } });
      expect(prisma.note.update).not.toHaveBeenCalled();
      expect(prisma.user.findMany).not.toHaveBeenCalled();
    }
  });

  it('maps only a verified member of this workspace; an unverified, unknown or non-member address stays external, and no guest is created', async () => {
    const { prisma, notes } = writer({
      users: [
        verified,
        { id: 'u2', email: 'bob@example.com', emailVerifiedAt: null, memberships: ['w1'], displayName: 'Bob' },
        { id: 'u3', email: 'cleo@example.com', emailVerifiedAt: new Date('2026-01-02T00:00:00.000Z'), memberships: ['w2'], displayName: 'Cleo' },
      ],
      members: [{ userId: 'u1', workspaceId: 'w1' }],
    });

    const answer = await notes.saveParticipants(session, 'n1', [
      { name: 'Ada', email: 'ada@example.com' },
      { name: 'Bob', email: 'bob@example.com' },
      { name: 'Cleo', email: 'cleo@example.com' },
      { name: 'Dan', email: 'dan@example.com' },
    ]);

    expect(answer.note.participants!.map((person) => [person.name, person.userId, person.external])).toEqual([
      ['Ada', 'u1', false],
      ['Bob', null, true],
      ['Cleo', null, true],
      ['Dan', null, true],
    ]);
    // The stored rows keep only the id the mapping proved; `external` is never stored.
    expect(prisma.note.update.mock.calls[0]![0].data.participants).toEqual([
      { name: 'Ada', email: 'ada@example.com', userId: 'u1', source: 'manual', trackKey: null },
      { name: 'Bob', email: 'bob@example.com', userId: null, source: 'manual', trackKey: null },
      { name: 'Cleo', email: 'cleo@example.com', userId: null, source: 'manual', trackKey: null },
      { name: 'Dan', email: 'dan@example.com', userId: null, source: 'manual', trackKey: null },
    ]);
    // A guest is never auto-created.
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it('an unfiled note maps nobody and runs no address query', async () => {
    const { prisma, notes } = writer({ row: { workspaceId: null }, users: [verified] });

    const answer = await notes.saveParticipants(session, 'n1', [{ name: 'Ada', email: 'ada@example.com' }]);

    // The trap this guards: `memberships: { some: { workspaceId: undefined } }`
    // would match every membership, so the null workspace must short-circuit.
    expect(prisma.user.findMany).not.toHaveBeenCalled();
    expect(prisma.workspaceMember.findMany).not.toHaveBeenCalled();
    expect(prisma.note.update.mock.calls[0]![0].data.participants).toEqual([
      { name: 'Ada', email: 'ada@example.com', userId: null, source: 'manual', trackKey: null },
    ]);
    expect(answer.note.participants).toEqual([
      { name: 'Ada', email: 'ada@example.com', userId: null, external: true, source: 'manual', trackKey: null },
    ]);
  });

  it('a member who left loses userId on the next detail read while the stored row keeps the id', async () => {
    const stored = [{ name: 'Ada', email: 'ada@example.com', userId: 'u1', source: 'manual', trackKey: null }];
    const row = noteRow({ participants: stored });
    const { prisma, notes } = harness();
    prisma.note.findFirst.mockResolvedValue(row);
    // The membership row is gone: the stored id stays, the answer drops it.

    const { note } = await notes.get(session, 'n1');

    expect(note.participants).toEqual([
      { name: 'Ada', email: 'ada@example.com', userId: null, external: true, source: 'manual', trackKey: null },
    ]);
    // The expected value is written out rather than reusing the fixture array,
    // so an in-place mutation of the stored entry fails here instead of
    // matching through a shared reference.
    expect(row.participants).toEqual([
      { name: 'Ada', email: 'ada@example.com', userId: 'u1', source: 'manual', trackKey: null },
    ]);
  });

  it('a note with no workspace drops every link and asks no membership question', async () => {
    const row = noteRow({ workspaceId: null, participants: [{ name: 'Ada', userId: 'u1', source: 'manual' }] });
    const { prisma, notes } = harness();
    prisma.note.findFirst.mockResolvedValue(row);

    const { note } = await notes.get(session, 'n1');

    expect(note.participants).toEqual([
      { name: 'Ada', email: null, userId: null, external: true, source: 'manual', trackKey: null },
    ]);
    // The row keeps its link; only the read withheld it, and it asked nobody.
    expect(row.participants).toEqual([{ name: 'Ada', userId: 'u1', source: 'manual' }]);
    expect(prisma.workspaceMember.findMany).not.toHaveBeenCalled();
  });

  it('an old { name } row reads the memo shape with the note’s own source, and a malformed or empty array reads null', async () => {
    const row = noteRow({ participants: [{ name: 'Ada' }] });
    const { prisma, notes } = harness();
    prisma.note.findFirst.mockResolvedValue(row);

    for (const [source, expected] of [
      ['manual', 'manual'],
      ['zoom', 'metadata'],
      ['audio', 'metadata'],
    ] as const) {
      prisma.note.findFirst.mockResolvedValue({ ...row, source });
      expect((await notes.get(session, 'n1')).note.participants, source).toEqual([
        { name: 'Ada', email: null, userId: null, external: true, source: expected, trackKey: null },
      ]);
    }

    // A malformed entry — or an unknown `source` — refuses the whole list,
    // never a partial one; `[]` is the note's one empty state and reads null.
    for (const malformed of [
      'Ada',
      { name: 'Ada' },
      [{ name: 'Ada' }, 'Boris'],
      [['Ada']],
      [null],
      [{ name: 42 }],
      [{ name: '   ' }],
      [{ name: 'Ada', source: 'zoom' }],
      [],
    ]) {
      prisma.note.findFirst.mockResolvedValue({ ...row, participants: malformed });
      expect((await notes.get(session, 'n1')).note.participants, JSON.stringify(malformed)).toBeNull();
    }
    expect(prisma.workspaceMember.findMany).not.toHaveBeenCalled();
  });

  it('[] clears to SQL NULL and the detail reads null; a second PUT replaces rather than appends', async () => {
    const { prisma, notes, row } = writer({
      users: [verified],
      members: [{ userId: 'u1', workspaceId: 'w1' }],
    });

    await notes.saveParticipants(session, 'n1', [{ name: 'Ada', email: 'ada@example.com' }]);
    await notes.saveParticipants(session, 'n1', [{ name: 'Boris', email: 'guest@example.com' }]);

    // The second PUT is the whole list: Ada is gone, not appended to.
    expect(prisma.note.update.mock.calls[1]![0].data.participants).toEqual([
      { name: 'Boris', email: 'guest@example.com', userId: null, source: 'manual', trackKey: null },
    ]);

    const reads = { users: prisma.user.findMany.mock.calls.length, members: prisma.workspaceMember.findMany.mock.calls.length };
    const answer = await notes.saveParticipants(session, 'n1', []);

    // The column is nullable JSONB: SQL NULL, never the JSON literal null.
    expect(prisma.note.update).toHaveBeenLastCalledWith({ where: { id: 'n1' }, data: { participants: Prisma.DbNull } });
    expect(prisma.note.update.mock.calls[2]![0].data.participants).not.toBe(Prisma.JsonNull);
    expect(row.participants).toBe(Prisma.DbNull);
    expect(answer.note.participants).toBeNull();
    // Nobody was named: no address to resolve and no link to re-check.
    expect(prisma.user.findMany).toHaveBeenCalledTimes(reads.users);
    expect(prisma.workspaceMember.findMany).toHaveBeenCalledTimes(reads.members);
  });

  it('dedupes by address, then folded name, keeping the first occurrence in input order', async () => {
    const { prisma, notes } = writer({ users: [verified], members: [{ userId: 'u1', workspaceId: 'w1' }] });

    // Same address in different case and whitespace: one row, the first name;
    // the guest after it proves the survivors keep input order.
    await notes.saveParticipants(session, 'n1', [
      { name: 'Ada', email: 'ada@example.com' },
      { name: 'ADA LOVELACE', email: ' ADA@EXAMPLE.COM ' },
      { name: 'Guest', email: 'guest@example.com' },
    ]);
    expect(prisma.note.update.mock.calls[0]![0].data.participants).toEqual([
      { name: 'Ada', email: 'ada@example.com', userId: 'u1', source: 'manual', trackKey: null },
      { name: 'Guest', email: 'guest@example.com', userId: null, source: 'manual', trackKey: null },
    ]);

    // The name pass over the survivors: one 'Ada Lovelace', the first spelling, trimmed.
    const named = await notes.saveParticipants(session, 'n1', [{ name: ' Ada  Lovelace ' }, { name: 'ada lovelace' }]);
    expect(prisma.note.update.mock.calls[1]![0].data.participants).toEqual([
      { name: 'Ada  Lovelace', email: null, userId: null, source: 'manual', trackKey: null },
    ]);
    expect(named.note.participants).toEqual([
      { name: 'Ada  Lovelace', email: null, userId: null, external: true, source: 'manual', trackKey: null },
    ]);
  });

  it('answers the detail with the checked list: a link the workspace no longer holds is dropped, the row keeps it', async () => {
    // u1 is a verified member when the mapping asks (`users`), and the
    // membership row is gone by the answer's re-check — the deletion between
    // the two reads the read-back exists to catch.
    const { prisma, notes } = writer({ users: [verified], members: [] });

    const answer = await notes.saveParticipants(session, 'n1', [{ name: 'Ada', email: 'ada@example.com' }]);

    // The row keeps the id the mapping proved at write time; only the derived
    // answer withheld it.
    expect(prisma.note.update.mock.calls[0]![0].data.participants).toEqual([
      { name: 'Ada', email: 'ada@example.com', userId: 'u1', source: 'manual', trackKey: null },
    ]);
    expect(answer.note.participants).toEqual([
      { name: 'Ada', email: 'ada@example.com', userId: null, external: true, source: 'manual', trackKey: null },
    ]);
  });

  it('the DTO caps the list at 40, refuses a malformed address and turns a blank one into null', async () => {
    const errors = async (body: Record<string, unknown>) => (await validate(plainToInstance(SaveNoteParticipantsDto, body))).length;

    expect(await errors({ participants: [{ name: 'Ada', email: 'ada@example.com' }] })).toBe(0);
    expect(await errors({ participants: Array.from({ length: 41 }, (_, i) => ({ name: `Person ${i}` })) })).toBeGreaterThan(0);
    expect(await errors({ participants: Array.from({ length: 40 }, (_, i) => ({ name: `Person ${i}` })) })).toBe(0);
    expect(await errors({ participants: [{ name: 'Ada', email: 'nope' }] })).toBeGreaterThan(0);
    // A blank address means none, not a malformed one; a bare string is not an
    // object and must not slip through `@ValidateNested` alone.
    expect(await errors({ participants: [{ name: 'Ada', email: '   ' }] })).toBe(0);
    expect(plainToInstance(SaveNoteParticipantDto, { name: 'Ada', email: '   ' }).email).toBeNull();
    expect(await errors({ participants: ['x'] })).toBeGreaterThan(0);
    expect(await errors({ participants: [{ name: '   ' }] })).toBeGreaterThan(0);
  });

  it('declares PUT :id/participants answering NoteDetailResponse', () => {
    expect(Reflect.getMetadata('path', NotesController.prototype.saveParticipants)).toBe(':id/participants');
    expect(Reflect.getMetadata('swagger/apiExtension', NotesController.prototype.saveParticipants)?.['x-returns']).toBe(
      'NoteDetailResponse',
    );
  });
});

describe('NotesService.create — the audio reservation', () => {
  const audio = { filename: 'Walk with Anna.mp3', contentType: 'audio/mpeg', sizeBytes: 500, durationSeconds: 60 };

  /** A reserved `draft` row as Postgres would return it, keyless until the second write. */
  const draft = (overrides: Record<string, unknown> = {}) => ({
    ...rowOf({ ownerId: 'u1', title: 'Walk', source: 'audio', status: 'draft', locale: 'ru', audioKey: '' }),
    ...overrides,
  });

  it('writes the draft, its key and a presigned PUT under the format’s own type', async () => {
    const { prisma, notes, storage } = harness();
    const row = draft();
    prisma.note.create.mockResolvedValue(row);
    prisma.note.update.mockResolvedValue({ ...row, audioKey: 'users/u1/notes/n1/source.mp3' });

    const result = await notes.create(session, { title: '  Walk  ', audio });

    const data = prisma.note.create.mock.calls[0]![0].data;
    expect(data).toMatchObject({ ownerId: 'u1', source: 'audio', status: 'draft', title: 'Walk', audioKey: '', locale: 'ru' });
    // `language` is the transcript's own: an audio create leaves it for 2.3's probe.
    expect(data).not.toHaveProperty('language');
    expect(data).not.toHaveProperty('transcript');
    expect(prisma.note.update).toHaveBeenCalledWith({ where: { id: 'n1' }, data: { audioKey: 'users/u1/notes/n1/source.mp3' } });
    expect(storage.presignPut).toHaveBeenCalledWith('users/u1/notes/n1/source.mp3', 'audio/mpeg', 900, {
      bindContentType: true,
      contentLength: 500,
    });
    expect(result.upload).toMatchObject({ url: 'https://bucket.test/put', method: 'PUT', headers: { 'Content-Type': 'audio/mpeg' } });
    expect(result.note).toMatchObject({ noteId: 'n1', source: 'audio', status: 'draft' });
  });

  it('files an audio note exactly as a transcript one, and checks the same refs', async () => {
    const { prisma, notes, roles } = harness();
    prisma.project.findUnique.mockResolvedValue({ id: 'p9', workspaceId: 'w9', restricted: false });
    prisma.note.create.mockResolvedValue(draft({ projectId: 'p9', workspaceId: 'w9' }));
    prisma.note.update.mockResolvedValue(draft({ projectId: 'p9', workspaceId: 'w9', audioKey: 'users/u1/notes/n1/source.mp3' }));

    await notes.create(session, { title: 'Walk', audio, projectId: 'p9' });
    expect(roles.requireRole).toHaveBeenCalledWith(session, 'w9', 'viewer');
    const data = prisma.note.create.mock.calls[0]![0].data;
    expect(data).toMatchObject({ projectId: 'p9', workspaceId: 'w9' });
  });

  it('refuses a body naming both sources, a body naming neither, and a JSON null audio, with no write', async () => {
    const { prisma, notes } = harness();
    await expect(notes.create(session, { title: 'x', transcript: segments('hi'), audio })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(notes.create(session, { title: 'x' })).rejects.toBeInstanceOf(BadRequestException);
    // `@IsOptional()` treats null as absent, so the service is where a null
    // `audio` is told apart from an empty transcript.
    await expect(notes.create(session, { title: 'x', audio: null as never })).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.note.create).not.toHaveBeenCalled();
  });

  it('refuses a format notes do not take with 415, naming the accepted extensions', async () => {
    const { prisma, notes } = harness();
    const refused = await notes.create(session, { title: 'x', audio: { ...audio, filename: 'talk.mp4', contentType: 'video/mp4' } }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(UnsupportedMediaTypeException);
    // `t()` returns the key with no i18n context, so this pins the message chosen.
    expect((refused as Error).message).toBe('error.note.unsupportedFormat');
    expect(prisma.note.create).not.toHaveBeenCalled();
  });

  it('refuses a claimed size or duration over the memo ceilings with 413, before any write', async () => {
    const { prisma, notes } = harness();
    await expect(notes.create(session, { title: 'x', audio: { ...audio, sizeBytes: 1_001 } })).rejects.toBeInstanceOf(PayloadTooLargeException);
    await expect(notes.create(session, { title: 'x', audio: { ...audio, durationSeconds: 61 } })).rejects.toBeInstanceOf(PayloadTooLargeException);
    expect(prisma.note.create).not.toHaveBeenCalled();
  });
});

describe('NotesService.create — the recording link', () => {
  const LINK = 'https://cdn.test/walk.mp3';

  it('writes the draft note and its job together, enqueues after the commit, and answers no upload', async () => {
    const { prisma, notes, producer } = harness();
    prisma.note.create.mockImplementation(({ data }: { data: Record<string, unknown> }) => rowOf(data));

    const result = await notes.create(session, { title: '  Walk  ', audioUrl: LINK });

    // The row and the job are one write: a note without its job is work nobody
    // will pick up, and a job without its note names nothing.
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    const data = prisma.note.create.mock.calls[0]![0].data;
    expect(data).toMatchObject({ ownerId: 'u1', source: 'audio', status: 'draft', title: 'Walk', locale: 'ru' });
    // The link lives on the job, never on the note, and the key arrives with
    // the worker's fetch (#1427).
    expect(data).not.toHaveProperty('audioUrl');
    expect(data).not.toHaveProperty('audioKey');
    expect(data).not.toHaveProperty('transcript');
    expect(prisma.noteJob.create).toHaveBeenCalledWith({
      data: { noteId: 'n1', type: 'transcribe', payload: { audioUrl: LINK } },
    });
    expect(prisma.$transaction.mock.invocationCallOrder[0]).toBeLessThan(
      producer.enqueue.mock.invocationCallOrder[0]!,
    );
    expect(producer.enqueue).toHaveBeenCalledWith('job-1', 'n1');
    expect(result).not.toHaveProperty('upload');
    expect(result.note).toMatchObject({ noteId: 'n1', source: 'audio', status: 'draft' });
  });

  it('files a link note exactly as a transcript one', async () => {
    const { prisma, notes, roles } = harness();
    prisma.project.findUnique.mockResolvedValue({ id: 'p9', workspaceId: 'w9', restricted: false });
    prisma.note.create.mockImplementation(({ data }: { data: Record<string, unknown> }) => rowOf(data));

    await notes.create(session, { title: 'Walk', audioUrl: LINK, projectId: 'p9' });

    expect(roles.requireRole).toHaveBeenCalledWith(session, 'w9', 'viewer');
    expect(prisma.note.create.mock.calls[0]![0].data).toMatchObject({ projectId: 'p9', workspaceId: 'w9' });
  });

  it('refuses a second source with oneSource, and writes nothing', async () => {
    const { prisma, notes } = harness();
    const audio = { filename: 'walk.mp3', contentType: 'audio/mpeg', sizeBytes: 10 };
    const bodies = [
      { title: 'x', audioUrl: LINK, transcript: segments('hi') },
      { title: 'x', audioUrl: LINK, audio },
    ];
    for (const body of bodies) {
      const refused = await notes.create(session, body).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(BadRequestException);
      expect((refused as Error).message).toBe('error.note.oneSource');
    }
    expect(prisma.note.create).not.toHaveBeenCalled();
    expect(prisma.noteJob.create).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuses an http link, a private address, an unresolvable host and a non-URL before any write', async () => {
    const { prisma, notes } = harness();
    // The guard judges the scheme first, so a loopback `http` link is
    // `urlNotHttps`; the address rule is proven by an `https` name that
    // resolves inside. Both refuse before a fetch, a row or a job.
    const cases: Array<[string, string]> = [
      ['http://127.0.0.1/x.mp3', 'error.note.urlNotHttps'],
      // The address rule itself, on a scheme the guard already accepted: an IP
      // literal and a name that resolves inside.
      ['https://127.0.0.1/x.mp3', 'error.note.urlPrivate'],
      ['https://internal.test/x.mp3', 'error.note.urlPrivate'],
      ['https://nowhere.test/x.mp3', 'error.note.urlUnresolved'],
      ['not a url', 'error.note.urlInvalid'],
    ];
    for (const [url, key] of cases) {
      const refused = await notes.create(session, { title: 'x', audioUrl: url }).catch((e: unknown) => e);
      expect(refused, url).toBeInstanceOf(BadRequestException);
      expect((refused as Error).message, url).toBe(key);
    }
    expect(prisma.note.create).not.toHaveBeenCalled();
    expect(prisma.noteJob.create).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('NotesService.reserveAudio', () => {
  const draft = (overrides: Record<string, unknown> = {}) => ({
    ...rowOf({ ownerId: 'u1', title: 'Walk', source: 'audio', status: 'draft', locale: 'ru' }),
    audioKey: 'users/u1/notes/n1/source.mp3',
    ...overrides,
  });

  it('re-reserves only a note still in draft', async () => {
    const { prisma, notes } = harness();
    prisma.note.findFirst.mockResolvedValue(draft({ status: 'transcribing' }));
    await expect(notes.reserveAudio(session, 'n1', { filename: 'walk.mp3', contentType: 'audio/mpeg', sizeBytes: 10 })).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.note.update).not.toHaveBeenCalled();
  });

  it('the same extension writes nothing, purges nothing and deletes nothing', async () => {
    const { prisma, notes, storage } = harness();
    prisma.note.findFirst.mockResolvedValue(draft());
    const result = await notes.reserveAudio(session, 'n1', { filename: 'walk.mp3', contentType: 'audio/mpeg', sizeBytes: 10 });
    expect(result.upload).toBeDefined();
    expect(prisma.note.updateMany).not.toHaveBeenCalled();
    expect(storage.purgeObjectVersions).not.toHaveBeenCalled();
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });

  it('an extension change rewrites the key and then purges every version of the old object', async () => {
    const { prisma, notes, storage } = harness();
    prisma.note.findFirst.mockResolvedValue(draft());

    const result = await notes.reserveAudio(session, 'n1', { filename: 'walk.m4a', contentType: 'audio/mp4', sizeBytes: 700 });

    expect(prisma.note.updateMany).toHaveBeenCalledWith({
      where: { id: 'n1', status: 'draft' },
      data: { audioKey: 'users/u1/notes/n1/source.m4a' },
    });
    // A DeleteObject on the versioned bucket would leave the replaced recording
    // unreachable by any key the row names, so every version goes.
    expect(storage.purgeObjectVersions).toHaveBeenCalledWith('users/u1/notes/n1/source.mp3');
    expect(storage.presignPut).toHaveBeenCalledWith('users/u1/notes/n1/source.m4a', 'audio/mp4', 900, {
      bindContentType: true,
      contentLength: 700,
    });
    expect(result.note.noteId).toBe('n1');
  });

  it('a finalize that commits under the re-reserve answers 409 and purges nothing', async () => {
    const { prisma, notes, storage } = harness();
    prisma.note.findFirst.mockResolvedValue(draft());
    prisma.note.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      notes.reserveAudio(session, 'n1', { filename: 'walk.m4a', contentType: 'audio/mp4', sizeBytes: 700 }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(storage.purgeObjectVersions).not.toHaveBeenCalled();
    expect(storage.presignPut).not.toHaveBeenCalled();
  });

  it('refuses the same three claims a create does', async () => {
    const { prisma, notes } = harness();
    prisma.note.findFirst.mockResolvedValue(draft());
    await expect(notes.reserveAudio(session, 'n1', { filename: 'x.txt', contentType: 'text/plain', sizeBytes: 10 })).rejects.toBeInstanceOf(UnsupportedMediaTypeException);
    await expect(notes.reserveAudio(session, 'n1', { filename: 'walk.mp3', contentType: 'audio/mpeg', sizeBytes: 5_000 })).rejects.toBeInstanceOf(PayloadTooLargeException);
    await expect(notes.reserveAudio(session, 'n1', { filename: 'walk.mp3', contentType: 'audio/mpeg', sizeBytes: 10, durationSeconds: 120 })).rejects.toBeInstanceOf(PayloadTooLargeException);
    expect(prisma.note.updateMany).not.toHaveBeenCalled();
  });
});

describe('NotesService.finalizeAudio', () => {
  const draft = (overrides: Record<string, unknown> = {}) => ({
    ...rowOf({ ownerId: 'u1', title: 'Walk', source: 'audio', status: 'draft', locale: 'ru' }),
    audioKey: 'users/u1/notes/n1/source.mp3',
    ...overrides,
  });
  const head = (contentLength: number) => ({ contentLength, versionId: 'v1', contentType: 'audio/x-whatever' });

  it('takes the bucket’s size, the format’s type, and writes one status move and one queued job in one transaction', async () => {
    const { prisma, notes, storage, producer } = harness();
    prisma.note.findFirst.mockResolvedValue(draft());
    storage.headObject.mockResolvedValue(head(640));

    const result = await notes.finalizeAudio(session, 'n1');

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.note.updateMany).toHaveBeenCalledWith({
      where: { id: 'n1', status: 'draft' },
      data: { status: 'transcribing', sizeBytes: 640, contentType: 'audio/mpeg' },
    });
    expect(prisma.noteJob.create).toHaveBeenCalledWith({ data: { noteId: 'n1', type: 'transcribe' } });
    // The enqueue is after the commit, with the job row's own id.
    expect(producer.enqueue).toHaveBeenCalledWith('job-1', 'n1');
    expect(result.note).toMatchObject({ noteId: 'n1', status: 'transcribing' });
  });

  it('a double finalize answers 409 and queues nothing more', async () => {
    const { prisma, notes, storage, producer } = harness();
    prisma.note.findFirst.mockResolvedValue(draft());
    storage.headObject.mockResolvedValue(head(10));
    await notes.finalizeAudio(session, 'n1');

    prisma.note.findFirst.mockResolvedValue(draft({ status: 'transcribing' }));
    await expect(notes.finalizeAudio(session, 'n1')).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.noteJob.create).toHaveBeenCalledTimes(1);
    expect(producer.enqueue).toHaveBeenCalledTimes(1);
  });

  it('loses the race inside the transaction too: a second updateMany claiming nothing is a 409 and no job', async () => {
    const { prisma, notes, storage } = harness();
    prisma.note.findFirst.mockResolvedValue(draft());
    storage.headObject.mockResolvedValue(head(10));
    prisma.note.updateMany.mockResolvedValue({ count: 0 });

    await expect(notes.finalizeAudio(session, 'n1')).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.noteJob.create).not.toHaveBeenCalled();
  });

  it('an oversize object is deleted and the row stays draft, so the person can reserve again', async () => {
    const { prisma, notes, storage } = harness();
    prisma.note.findFirst.mockResolvedValue(draft());
    storage.headObject.mockResolvedValue(head(1_001));

    await expect(notes.finalizeAudio(session, 'n1')).rejects.toBeInstanceOf(PayloadTooLargeException);
    expect(storage.deleteObject).toHaveBeenCalledWith('users/u1/notes/n1/source.mp3');
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.note.updateMany).not.toHaveBeenCalled();
    expect(prisma.noteJob.create).not.toHaveBeenCalled();
  });

  it('an upload that never arrived is a 400 uploadMissing', async () => {
    const { prisma, notes, storage } = harness();
    prisma.note.findFirst.mockResolvedValue(draft());
    storage.headObject.mockResolvedValue(null);
    await expect(notes.finalizeAudio(session, 'n1')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('a key that was never written has no object, so it is the same 400', async () => {
    const { prisma, notes, storage } = harness();
    prisma.note.findFirst.mockResolvedValue(draft({ audioKey: '' }));
    await expect(notes.finalizeAudio(session, 'n1')).rejects.toBeInstanceOf(BadRequestException);
    expect(storage.headObject).not.toHaveBeenCalled();
  });
});

describe('NotesService.audioUrl', () => {
  const stored = (overrides: Record<string, unknown> = {}) => ({
    ...rowOf({ ownerId: 'u1', title: 'Walk', source: 'audio', status: 'transcribing', locale: 'ru' }),
    audioKey: 'users/u1/notes/n1/source.mp3',
    contentType: 'audio/mpeg',
    ...overrides,
  });

  it('answers a presigned read URL under the stored type', async () => {
    const { prisma, notes, storage } = harness();
    prisma.note.findFirst.mockResolvedValue(stored());
    await expect(notes.audioUrl(session, 'n1')).resolves.toBe('https://bucket.test/get');
    expect(storage.presignGet).toHaveBeenCalledWith('users/u1/notes/n1/source.mp3', {
      filename: 'Walk.mp3',
      contentType: 'audio/mpeg',
      disposition: 'inline',
    });
  });

  it('a purged or key-less note is 410 audioGone, never a 404', async () => {
    const { prisma, notes } = harness();
    prisma.note.findFirst.mockResolvedValue(stored({ audioPurgedAt: new Date() }));
    await expect(notes.audioUrl(session, 'n1')).rejects.toBeInstanceOf(GoneException);

    prisma.note.findFirst.mockResolvedValue(stored({ audioKey: null }));
    await expect(notes.audioUrl(session, 'n1')).rejects.toBeInstanceOf(GoneException);
  });
});

describe('the audio routes’ door', () => {
  it('a stranger’s id, and a pinned key’s id outside its pin, are a bare 404 on every route that names one', async () => {
    const { prisma, notes } = harness();
    const claim = { filename: 'walk.mp3', contentType: 'audio/mpeg', sizeBytes: 10 };

    await expect(notes.reserveAudio(session, 'n1', claim)).rejects.toBeInstanceOf(NotFoundException);
    await expect(notes.finalizeAudio(session, 'n1')).rejects.toBeInstanceOf(NotFoundException);
    await expect(notes.audioUrl(session, 'n1')).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.note.findFirst).toHaveBeenLastCalledWith({ where: { id: 'n1', ownerId: 'u1' } });

    await expect(notes.reserveAudio(pinned, 'n1', claim)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.note.findFirst).toHaveBeenLastCalledWith({
      where: { id: 'n1', ownerId: 'u1', workspaceId: { in: ['w1'] } },
    });
    expect(prisma.note.create).not.toHaveBeenCalled();
  });
});

describe('NotesService.retry', () => {
  const failed = (overrides: Record<string, unknown> = {}) => ({
    ...rowOf({ ownerId: 'u1', title: 'Walk', source: 'audio', status: 'failed', locale: 'ru' }),
    audioKey: 'users/u1/notes/n1/source.mp3',
    stage: 'transcribing',
    error: 'speech server refused',
    ...overrides,
  });

  it('moves a failed transcription back to transcribing in one transaction with a new job, and enqueues after it', async () => {
    const { prisma, notes, producer } = harness();
    prisma.note.findFirst.mockResolvedValue(failed());

    const result = await notes.retry(session, 'n1');

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.note.updateMany).toHaveBeenCalledWith({
      where: { id: 'n1', status: 'failed', stage: 'transcribing' },
      data: { status: 'transcribing', stage: null, error: null },
    });
    expect(prisma.noteJob.create).toHaveBeenCalledWith({ data: { noteId: 'n1', type: 'transcribe' } });
    expect(prisma.$transaction.mock.invocationCallOrder[0]).toBeLessThan(producer.enqueue.mock.invocationCallOrder[0]!);
    expect(producer.enqueue).toHaveBeenCalledWith('job-1', 'n1');
    // No transcript is written here: the answer clears what the failure left.
    expect(result.note).toMatchObject({ noteId: 'n1', status: 'transcribing', stage: null, error: null });
  });

  it.each([
    ['a ready note', { status: 'ready', stage: null }],
    ['a draft', { status: 'draft' }],
    ['a failed fetch', { stage: 'fetching' }],
  ])('refuses %s with a 409 and writes nothing', async (_label, overrides) => {
    const { prisma, notes, producer } = harness();
    prisma.note.findFirst.mockResolvedValue(failed(overrides));

    const refused = await notes.retry(session, 'n1').catch((e: unknown) => e);

    expect(refused).toBeInstanceOf(ConflictException);
    expect((refused as Error).message).toBe('error.note.notRetryable');
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.noteJob.create).not.toHaveBeenCalled();
    expect(producer.enqueue).not.toHaveBeenCalled();
  });

  it('refuses a retry whose bytes are gone with a 400 audioMissing', async () => {
    const { prisma, notes } = harness();
    // Two shapes of "gone": never written, and purged by retention — the key
    // stays on the row after a purge, so the stamp is what says so.
    for (const row of [failed({ audioKey: null }), failed({ audioPurgedAt: new Date() })]) {
      prisma.note.findFirst.mockResolvedValue(row);
      const refused = await notes.retry(session, 'n1').catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(BadRequestException);
      expect((refused as Error).message).toBe('error.note.audioMissing');
    }
    expect(prisma.noteJob.create).not.toHaveBeenCalled();
  });

  it('a claim that loses the race is a 409, with no job and no enqueue', async () => {
    const { prisma, notes, producer } = harness();
    prisma.note.findFirst.mockResolvedValue(failed());
    prisma.note.updateMany.mockResolvedValue({ count: 0 });

    await expect(notes.retry(session, 'n1')).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.noteJob.create).not.toHaveBeenCalled();
    expect(producer.enqueue).not.toHaveBeenCalled();
  });

  it('another owner is the bare 404 and writes nothing', async () => {
    const { prisma, notes } = harness();
    prisma.note.findFirst.mockResolvedValue(null);

    await expect(notes.retry({ ...session, userId: 'u2' } as Principal, 'n1')).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.note.updateMany).not.toHaveBeenCalled();
    expect(prisma.noteJob.create).not.toHaveBeenCalled();
  });
});

describe('CreateNoteDto — one source', () => {
  const errors = async (body: Record<string, unknown>) => (await validate(plainToInstance(CreateNoteDto, body))).length;
  const audio = { filename: 'walk.mp3', contentType: 'audio/mpeg', sizeBytes: 10 };

  it('requires a transcript when no audio is reserved, and accepts audio alone', async () => {
    expect(await errors({ title: 'x' })).toBeGreaterThan(0);
    expect(await errors({ title: 'x', transcript: [] })).toBeGreaterThan(0);
    expect(await errors({ title: 'x', transcript: segments('hi') })).toBe(0);
    expect(await errors({ title: 'x', audio })).toBe(0);
  });

  it('accepts a recording link as the only source; its shape is the guard’s, not the DTO’s', async () => {
    expect(await errors({ title: 'x', audioUrl: 'https://cdn.test/walk.mp3' })).toBe(0);
    // No `@IsUrl` here on purpose: the guard owns the message keys, and a
    // non-string is the only thing the DTO can refuse without duplicating it.
    expect(await errors({ title: 'x', audioUrl: 42 })).toBeGreaterThan(0);
  });

  it('treats a JSON null audio as no audio, so the transcript rule runs', async () => {
    expect(await errors({ title: 'x', audio: null })).toBeGreaterThan(0);
    expect(await errors({ title: 'x', audio: null, transcript: segments('hi') })).toBe(0);
  });

  it('lets a body naming both through the DTO, and the service refuses it: a DTO can skip a rule, never forbid one', async () => {
    const dto = plainToInstance(CreateNoteDto, { title: 'x', transcript: segments('hi'), audio });
    await expect(validate(dto)).resolves.toEqual([]);
    const { notes } = harness();
    await expect(notes.create(session, dto)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses an audio claim without a size or with a blank filename', async () => {
    expect(await errors({ title: 'x', audio: { filename: '  ', contentType: 'audio/mpeg', sizeBytes: 10 } })).toBeGreaterThan(0);
    expect(await errors({ title: 'x', audio: { filename: 'walk.mp3', contentType: 'audio/mpeg' } })).toBeGreaterThan(0);
  });
});

describe('StorageService.noteObjectKey', () => {
  it('puts a note’s audio under users/, outside every workspace prefix, and cannot be climbed out of', () => {
    const storage = Object.create(StorageService.prototype) as StorageService;
    expect(storage.noteObjectKey('u1', 'n1', 'source.mp3')).toBe('users/u1/notes/n1/source.mp3');
    // One safe segment: a name with separators is folded, never a path.
    expect(storage.noteObjectKey('u1', 'n1', '../../etc/passwd')).toBe('users/u1/notes/n1/.._.._etc_passwd');
  });
});

describe('NotesService.list', () => {
  const listed = (id: string, at: string) => ({ ...rowOf({ ownerId: 'u1', title: id, source: 'manual', status: 'ready', locale: 'en' }, id), createdAt: new Date(at) });

  it('never selects the transcript, orders by the keyset, and asks for one row more than it returns', async () => {
    const { prisma, notes } = harness();
    prisma.note.findMany.mockResolvedValue([listed('a', '2026-11-29T10:00:02Z'), listed('b', '2026-11-29T10:00:01Z')]);
    await notes.list(session, { limit: 1 });
    const call = prisma.note.findMany.mock.calls[0]![0];
    expect(call.omit).toEqual({ transcript: true });
    expect(call.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
    expect(call.take).toBe(2);
  });

  it('returns the last returned row as the cursor only when another row exists', async () => {
    const { prisma, notes } = harness();
    const rows = [listed('a', '2026-11-29T10:00:03Z'), listed('b', '2026-11-29T10:00:02Z')];
    prisma.note.findMany.mockResolvedValue(rows);
    const page = await notes.list(session, { limit: 1 });
    expect(page.notes.map((n) => n.noteId)).toEqual(['a']);
    expect(page.nextCursor).toBe('2026-11-29T10:00:03.000Z|a');

    prisma.note.findMany.mockResolvedValue([rows[0]]);
    expect((await notes.list(session, { limit: 1 })).nextCursor).toBeNull();
  });

  it('carries the filters, the pin and the cursor predicate into the where', async () => {
    const { prisma, notes } = harness();
    await notes.list(pinned, { workspaceId: 'w1', projectId: 'p1', status: 'ready', limit: 50 });
    expect(prisma.note.findMany.mock.calls[0]![0].where).toEqual({
      ownerId: 'u1',
      workspaceId: { in: ['w1'] },
      projectId: 'p1',
      status: 'ready',
    });

    await notes.list(session, { cursor: '2026-11-29T10:00:03.000Z|a0b1c2d3-0000-4000-8000-000000000000' });
    expect(prisma.note.findMany.mock.calls[1]![0].where).toEqual({
      ownerId: 'u1',
      OR: [
        { createdAt: { lt: new Date('2026-11-29T10:00:03.000Z') } },
        { createdAt: new Date('2026-11-29T10:00:03.000Z'), id: { lt: 'a0b1c2d3-0000-4000-8000-000000000000' } },
      ],
    });
  });

  it('refuses a workspace outside a pinned key, and a cursor that does not parse', async () => {
    const { prisma, notes } = harness();
    await expect(notes.list(pinned, { workspaceId: 'w2' })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(notes.list(session, { cursor: 'yesterday' })).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.note.findMany).not.toHaveBeenCalled();
  });
});

/**
 * `unfiled` (#1452, decision 4): a chip over the owner's whole library, never a
 * scope of its own. The three things worth pinning are the transform, the
 * contradiction with a filing filter, and the pin — which composes to nothing
 * rather than overwriting the scope.
 */
describe('ListNotesQueryDto.unfiled', () => {
  const parse = (value: unknown) => plainToInstance(ListNotesQueryDto, { unfiled: value });
  const errorsFor = async (value: unknown) => validate(parse(value));

  it("reads the query string 'false' as false — the trap `@Type(() => Boolean)` falls into", () => {
    // A non-empty string is truthy, so `@Type(() => Boolean)` would answer true
    // here and turn the filter into a lie. The transform is explicit for this.
    expect(parse('false').unfiled).toBe(false);
    expect(parse('true').unfiled).toBe(true);
  });

  it('leaves an absent filter absent, and refuses a value that is neither true nor false', async () => {
    expect(parse(undefined).unfiled).toBeUndefined();
    expect(await errorsFor('yes')).not.toEqual([]);
  });
});

describe('NotesService.list — unfiled', () => {
  const filedRow = (id: string) =>
    rowOf({ ownerId: 'u1', title: id, source: 'manual', status: 'ready', locale: 'en', workspaceId: 'w1' }, id);
  const unfiledRow = (id: string) => rowOf({ ownerId: 'u1', title: id, source: 'manual', status: 'ready', locale: 'en' }, id);

  /** The owner's two notes, behind a fake that applies the `where` it is handed. */
  function given() {
    const h = harness();
    const rows = [unfiledRow('n-unfiled'), filedRow('n-filed')];
    h.prisma.note.findMany.mockImplementation(async (args: { where: Record<string, unknown> }) =>
      rows.filter((row) => matchesListWhere(row, args.where)),
    );
    return { ...h, rows };
  }

  it('returns only the note filed nowhere, of the owner’s two, and asks PostgreSQL for `workspaceId: null`', async () => {
    const { notes, prisma } = given();

    const page = await notes.list(session, { unfiled: true });

    expect(page.notes.map((note) => note.noteId)).toEqual(['n-unfiled']);
    expect(prisma.note.findMany.mock.calls[0]![0].where).toMatchObject({ ownerId: 'u1', workspaceId: null });
  });

  it('refuses `unfiled` with a workspace or a project, before any read', async () => {
    const { notes, prisma } = harness();

    for (const query of [{ unfiled: true, workspaceId: 'w1' }, { unfiled: true, projectId: 'p1' }]) {
      const refused = await notes.list(session, query).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(BadRequestException);
      // The key, not the class alone: both refusals must be the same one.
      expect((refused as Error).message).toBe('error.note.unfiledConflict');
    }
    expect(prisma.note.findMany).not.toHaveBeenCalled();
  });

  it('composes to an empty page under a pinned key, never the owner’s unfiled notes', async () => {
    // A pin is a scope: `workspaceId: null` written after `noteFilterFor(scope)`
    // would overwrite it, which is the one way this filter could escape.
    const { notes, prisma } = given();

    await expect(notes.list(pinned, { unfiled: true })).resolves.toEqual({ notes: [], nextCursor: null });
    expect(prisma.note.findMany).not.toHaveBeenCalled();
  });

  it("reads 'false' from the query string as false, so `unfiled=false` is the plain library", async () => {
    const dto = plainToInstance(ListNotesQueryDto, { unfiled: 'false' });
    const { notes, prisma } = given();

    const page = await notes.list(session, dto);

    expect(page.notes.map((note) => note.noteId)).toEqual(['n-unfiled', 'n-filed']);
    expect(prisma.note.findMany.mock.calls[0]![0].where).not.toHaveProperty('workspaceId');
  });
});

/**
 * `projectName` (#1452, decision 5): the name is resolved for a project the
 * caller can still open — and the withholding is part of the rule, not a gap.
 * Every project fake here applies the `id`/`workspaceId` predicates, so “the
 * workspace they left is not returned” is the code's doing and not the fixture's.
 */
describe('NotesService.list — the resolved project name', () => {
  const PROJECTS: ProjectFixture[] = [
    { id: 'p-open', name: 'Platform', workspaceId: 'w1' },
    { id: 'p-secret', name: 'Hiring', workspaceId: 'w1', restricted: true },
    { id: 'p-left', name: 'Elsewhere', workspaceId: 'w2' },
  ];

  const filedRow = (id: string, projectId: string) =>
    rowOf(
      {
        ownerId: 'u1',
        title: id,
        source: 'manual',
        status: 'ready',
        locale: 'en',
        workspaceId: PROJECTS.find((project) => project.id === projectId)?.workspaceId ?? 'w1',
        projectId,
      },
      id,
    );
  const unfiledRow = (id: string) => rowOf({ ownerId: 'u1', title: id, source: 'manual', status: 'ready', locale: 'en' }, id);

  function given(
    rows: Array<Record<string, unknown>>,
    memberships: Array<{ userId: string; workspaceId: string; role: string }> = [
      { userId: 'u1', workspaceId: 'w1', role: 'viewer' },
    ],
  ) {
    const h = harness();
    h.prisma.note.findMany.mockResolvedValue(rows);
    h.prisma.project.findMany = fakeProjects(PROJECTS);
    h.prisma.workspaceMember.findMany = fakeMemberships(memberships);
    return h;
  }

  it('names a filed note’s project for a plain member', async () => {
    const { notes } = given([filedRow('n1', 'p-open')]);

    const page = await notes.list(session, {});

    expect(page.notes[0]!.projectName).toBe('Platform');
  });

  it('reads the memberships once and the page’s distinct projects once, not once per row', async () => {
    const { notes, prisma } = given([filedRow('n1', 'p-open'), filedRow('n2', 'p-open'), filedRow('n3', 'p-secret')]);

    await notes.list(session, {});

    expect(prisma.workspaceMember.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.project.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.project.findMany.mock.calls[0]![0].where.id.in.sort()).toEqual(['p-open', 'p-secret']);
  });

  it('an unfiled row reads null, and a page with no project ids pays no project read', async () => {
    const mixed = given([unfiledRow('n0'), filedRow('n1', 'p-open')]);

    const page = await mixed.notes.list(session, {});

    expect(page.notes.map((note) => note.projectName)).toEqual([null, 'Platform']);

    // The resolver answers the rows unchanged when the page names no project at
    // all — the contract reads an absent `projectName` as null, and there is
    // nothing to read.
    const onlyUnfiled = given([unfiledRow('n0')]);
    const unfiledPage = await onlyUnfiled.notes.list(session, {});
    expect(unfiledPage.notes[0]!.projectName ?? null).toBeNull();
    expect(onlyUnfiled.prisma.project.findMany).not.toHaveBeenCalled();
  });

  it('withholds a restricted project from a member and names it for its workspace’s admin', async () => {
    const member = given([filedRow('n1', 'p-secret')], [{ userId: 'u1', workspaceId: 'w1', role: 'editor' }]);
    expect((await member.notes.list(session, {})).notes[0]!.projectName).toBeNull();

    const admin = given([filedRow('n1', 'p-secret')], [{ userId: 'u1', workspaceId: 'w1', role: 'admin' }]);
    expect((await admin.notes.list(session, {})).notes[0]!.projectName).toBe('Hiring');
  });

  it('reads null for a project in a workspace the caller left, though the fake holds the row', async () => {
    // The fixture carries `p-left` in `w2`; only the membership predicate keeps
    // it out, so dropping that predicate makes this case go red.
    const { notes, prisma } = given([filedRow('n1', 'p-left')], [{ userId: 'u1', workspaceId: 'w1', role: 'viewer' }]);

    const page = await notes.list(session, {});

    expect(page.notes[0]!.projectName).toBeNull();
    expect(prisma.project.findMany.mock.calls[0]![0].where).toEqual({ id: { in: ['p-left'] }, workspaceId: { in: ['w1'] } });
  });

  it('reads null for a project that no longer exists', async () => {
    const { notes } = given([filedRow('n1', 'p-gone')]);

    expect((await notes.list(session, {})).notes[0]!.projectName).toBeNull();
  });

  it('names every project for the dev principal, whose read is not narrowed to memberships', async () => {
    const dev = { userId: 'dev', locale: 'en', mode: 'dev', isAdmin: false } as Principal;
    const { notes, prisma } = given([filedRow('n1', 'p-left')], []);

    const page = await notes.list(dev, {});

    expect(page.notes[0]!.projectName).toBe('Elsewhere');
    expect(prisma.workspaceMember.findMany).not.toHaveBeenCalled();
    expect(prisma.project.findMany.mock.calls[0]![0].where).toEqual({ id: { in: ['p-left'] } });
  });
});

describe('NotesService.get and remove', () => {
  it('the detail carries the transcript', async () => {
    const { prisma, notes } = harness();
    const row = rowOf({ ownerId: 'u1', title: 't', source: 'manual', status: 'ready', locale: 'en', transcript: segments('[EMAIL_1]') });
    prisma.note.findFirst.mockResolvedValue(row);
    const result = await notes.get(session, 'n1');
    expect(result.note.transcript).toEqual([{ i: 0, start: 0, end: 1, text: '[EMAIL_1]' }]);
  });

  it('the detail carries the references, the findings grouped by workspace and the derived audit (#1439)', async () => {
    const { prisma, notes } = harness();
    const at = new Date('2026-11-29T13:00:00.000Z');
    const row = rowOf({
      ownerId: 'u1',
      title: 't',
      source: 'manual',
      status: 'ready',
      locale: 'en',
      transcript: segments('the deploy migrates first'),
      auditedAt: at,
      auditSkipped: ['w9'],
      // The auditor's stored analysis (#1448): its id is the finding below, so
      // the detail returns it as stored.
      errorAnalysis: {
        wentWrong: 'the deploy failed at the migration',
        cause: 'the release job runs the migration first',
        fix: 'run the rollback, then the migration',
        findingIds: ['f1'],
      },
    });
    prisma.note.findFirst.mockResolvedValue(row);
    prisma.noteFinding.findMany.mockResolvedValue([
      {
        id: 'f1',
        noteId: 'n1',
        workspaceId: 'w1',
        projectId: 'p1',
        documentId: 'd1',
        revisionId: 'r1',
        kind: 'relevant',
        quote: 'migrate before the deploy',
        segmentIndex: 0,
        createdAt: new Date('2026-11-29T10:00:00.000Z'),
      },
    ]);
    prisma.noteReference.findMany.mockResolvedValue([
      {
        id: 'ref1',
        noteId: 'n1',
        origin: 'mentioned',
        kind: 'page',
        label: 'the runbook',
        segmentIndex: 0,
        documentId: 'd1',
        revisionId: null,
        url: null,
        createdAt: new Date('2026-11-29T10:00:00.000Z'),
      },
    ]);
    prisma.document.findMany.mockResolvedValue([
      {
        id: 'd1',
        workspaceId: 'w1',
        projectId: 'p1',
        path: '/d1/',
        restrictedBy: [],
        archivedAt: null,
        defaultBranch: 'main',
        title: 'Deploy runbook',
      },
    ]);
    prisma.documentBranch.findMany.mockResolvedValue([{ documentId: 'd1', name: 'main', headRevisionId: 'r1' }]);
    prisma.agentRun.findFirst.mockResolvedValue({ status: 'succeeded' });

    const result = await notes.get(session, 'n1');

    // The three fields the wire gained, filled only here — and the link is
    // joined to a `WEB_BASE_URL` stripped of its trailing slash.
    expect(result.note.findings).toEqual([
      {
        workspaceId: 'w1',
        findings: [
          {
            findingId: 'f1',
            workspaceId: 'w1',
            projectId: 'p1',
            documentId: 'd1',
            revisionId: 'r1',
            kind: 'relevant',
            segmentIndex: 0,
            state: 'current',
            title: 'Deploy runbook',
            url: 'https://kb.test/documents/d1',
            quote: 'migrate before the deploy',
          },
        ],
      },
    ]);
    // #1446: the page reference is re-authorized on this read, so an open page
    // carries its derived link even though the row stores none.
    expect(result.note.references).toEqual([
      {
        referenceId: 'ref1',
        noteId: 'n1',
        origin: 'mentioned',
        kind: 'page',
        label: 'the runbook',
        segmentIndex: 0,
        documentId: 'd1',
        revisionId: null,
        url: 'https://kb.test/documents/d1',
        createdAt: '2026-11-29T10:00:00.000Z',
      },
    ]);
    expect(result.note.audit).toEqual({ status: 'ready', auditedAt: at.toISOString(), skipped: ['w9'] });
    // #1448: the analysis rides on the same detail, its citation the finding this
    // read returned un-withheld.
    expect(result.note.errorAnalysis).toEqual({
      wentWrong: 'the deploy failed at the migration',
      cause: 'the release job runs the migration first',
      fix: 'run the rollback, then the migration',
      findingIds: ['f1'],
    });
  });

  it('a note with no audit reads errorAnalysis null, and a create still answers without the field (#1448)', async () => {
    const { prisma, notes } = harness();
    const row = rowOf({ ownerId: 'u1', title: 't', source: 'manual', status: 'ready', locale: 'en', transcript: segments('x') });
    prisma.note.findFirst.mockResolvedValue(row);

    const result = await notes.get(session, 'n1');

    expect(result.note.errorAnalysis).toBeNull();
  });

  it('create, patch and re-audit answer the note alone: the read-only fields stay undefined', async () => {
    const { prisma, notes } = harness();
    const row = rowOf({ ownerId: 'u1', title: 't', source: 'manual', status: 'ready', locale: 'en', transcript: segments('x') });
    prisma.note.create.mockResolvedValue(row);
    prisma.note.findFirst.mockResolvedValue(row);
    prisma.note.update.mockResolvedValue({ ...row, title: 'renamed' });

    const created = await notes.create(session, { title: 't', transcript: segments('x') });
    const patched = await notes.patch(session, 'n1', { title: 'renamed' });
    const reaudited = await notes.reaudit(session, 'n1');

    for (const answer of [created, patched, reaudited]) {
      expect(answer.note).not.toHaveProperty('references');
      expect(answer.note).not.toHaveProperty('findings');
      expect(answer.note).not.toHaveProperty('audit');
      // #1448's fourth: the API always sends it on a detail read, and these
      // three answer the note as it was written — absent, which reads as null.
      expect(answer.note).not.toHaveProperty('errorAnalysis');
    }
    // The write paths never read them, either: a create costs no audit read.
    expect(prisma.noteFinding.findMany).not.toHaveBeenCalled();
    expect(prisma.noteReference.findMany).not.toHaveBeenCalled();
  });

  it('a stranger’s note is a bare 404 before any reference is read (#1446)', async () => {
    const { prisma, notes } = harness();
    const row = rowOf({ ownerId: 'u1', title: 't', source: 'manual', status: 'ready', locale: 'en' });
    // The fake applies the owner predicate: the row exists, for u1 only, so a
    // read that dropped the filter would hand it to u2 and this case would fail.
    prisma.note.findFirst.mockImplementation(async (args: { where: { id: string; ownerId: string } }) =>
      args.where.id === 'n1' && args.where.ownerId === 'u1' ? row : null,
    );

    await expect(notes.get({ ...session, userId: 'u2' } as Principal, 'n1')).rejects.toBeInstanceOf(NotFoundException);

    expect(prisma.note.findFirst).toHaveBeenLastCalledWith({ where: { id: 'n1', ownerId: 'u2' } });
    expect(prisma.noteReference.findMany).not.toHaveBeenCalled();
    expect(prisma.document.findMany).not.toHaveBeenCalled();
  });

  it('a second owner gets 404, and a second delete does too', async () => {
    const { prisma, notes } = harness();
    const row = rowOf({ ownerId: 'u1', title: 't', source: 'manual', status: 'ready', locale: 'en' });
    prisma.note.findFirst.mockResolvedValueOnce(row).mockResolvedValueOnce(null);
    await expect(notes.get(session, 'n1')).resolves.toBeDefined();
    await expect(notes.get({ ...session, userId: 'u2' } as Principal, 'n1')).rejects.toBeInstanceOf(NotFoundException);

    prisma.note.findFirst.mockResolvedValueOnce(row).mockResolvedValueOnce(null);
    await expect(notes.remove(session, 'n1')).resolves.toEqual({ deleted: true });
    expect(prisma.note.delete).toHaveBeenLastCalledWith({ where: { id: 'n1' } });
    await expect(notes.remove(session, 'n1')).rejects.toBeInstanceOf(NotFoundException);
  });
});

/**
 * `audioAvailable` (#1453, decision 2): the player's condition, computed from
 * the row rather than stored. Each bar gets its own case — an `audioUrl` note
 * stores no key, a purged upload keeps its key but has no bytes, and a draft
 * has not received any yet — plus the transcript-only note, which never had a
 * recording. Both library reads must carry it: a list that dropped the field
 * would hide the player on a page it opens.
 */
describe('NoteInfo.audioAvailable (#1453)', () => {
  const stored = (overrides: Record<string, unknown>) =>
    rowOf({ ownerId: 'u1', title: 't', source: 'audio', status: 'ready', locale: 'en', ...overrides });

  it('is true for a ready upload whose bytes are stored', async () => {
    const { prisma, notes } = harness();
    prisma.note.findFirst.mockResolvedValue(stored({ audioKey: 'users/u1/notes/n1/source.mp3' }));
    const result = await notes.get(session, 'n1');
    expect(result.note.audioAvailable).toBe(true);
  });

  it('is false for a purged upload, which keeps its key so the delete path need not guess it', async () => {
    const { prisma, notes } = harness();
    prisma.note.findFirst.mockResolvedValue(
      stored({ audioKey: 'users/u1/notes/n1/source.mp3', audioPurgedAt: new Date('2026-11-29T12:00:00.000Z') }),
    );
    const result = await notes.get(session, 'n1');
    expect(result.note.audioAvailable).toBe(false);
  });

  it('is false for an audioUrl note, which never stores a key', async () => {
    const { prisma, notes } = harness();
    prisma.note.findFirst.mockResolvedValue(stored({ audioKey: null }));
    const result = await notes.get(session, 'n1');
    expect(result.note.audioAvailable).toBe(false);
  });

  it('is false for a draft, whose bytes have not arrived', async () => {
    const { prisma, notes } = harness();
    prisma.note.findFirst.mockResolvedValue(
      stored({ status: 'draft', audioKey: 'users/u1/notes/n1/source.mp3' }),
    );
    const result = await notes.get(session, 'n1');
    expect(result.note.audioAvailable).toBe(false);
  });

  it('is false for a transcript-only note, though it is ready', async () => {
    const { prisma, notes } = harness();
    prisma.note.findFirst.mockResolvedValue(stored({ source: 'manual', audioKey: null }));
    const result = await notes.get(session, 'n1');
    expect(result.note.audioAvailable).toBe(false);
  });

  it('the list and the detail both carry it', async () => {
    const { prisma, notes } = harness();
    const row = stored({ audioKey: 'users/u1/notes/n1/source.mp3' });
    prisma.note.findMany.mockResolvedValue([row]);
    prisma.note.findFirst.mockResolvedValue(row);

    expect((await notes.list(session, {})).notes[0]?.audioAvailable).toBe(true);
    expect((await notes.get(session, 'n1')).note.audioAvailable).toBe(true);
  });
});

describe('NotesService.auditInfo (#1448)', () => {
  it('answers the audit block after a claim, without reading the detail', async () => {
    const { prisma, notes } = harness();
    const at = new Date('2026-11-29T12:00:00.000Z');
    const row = rowOf({ ownerId: 'u1', title: 't', source: 'manual', status: 'ready', locale: 'en', auditedAt: at, auditSkipped: ['w9'] });
    prisma.note.findFirst.mockResolvedValue(row);
    // The claim writes the lease onto the row the fake answers.
    prisma.note.updateMany.mockImplementation(async () => {
      row.auditClaimedAt = new Date('2026-11-29T13:00:00.000Z');
      return { count: 1 };
    });

    // The re-audit claims the lease, then the acknowledgement reads the queue's truth.
    await notes.reaudit(session, 'n1');
    const info = await notes.auditInfo(session, 'n1');

    expect(info).toEqual({ status: 'running', auditedAt: at.toISOString(), skipped: ['w9'] });
    // The acknowledgement costs no references, no findings, no scope.
    expect(prisma.noteFinding.findMany).not.toHaveBeenCalled();
    expect(prisma.noteReference.findMany).not.toHaveBeenCalled();
    expect(prisma.document.findMany).not.toHaveBeenCalled();
    expect(prisma.documentBranch.findMany).not.toHaveBeenCalled();
  });

  it("another owner's note is the same bare 404 the detail answers", async () => {
    const { prisma, notes } = harness();

    await expect(notes.auditInfo({ ...session, userId: 'u2' } as Principal, 'n1')).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.note.findFirst).toHaveBeenLastCalledWith({ where: { id: 'n1', ownerId: 'u2' } });
  });
});

describe('NotesService.remove — jobs and audio', () => {
  const stored = (overrides: Record<string, unknown> = {}) => ({
    ...rowOf({ ownerId: 'u1', title: 'Walk', source: 'audio', status: 'ready', locale: 'ru' }),
    audioKey: 'users/u1/notes/n1/source.mp3',
    ...overrides,
  });

  it('deletes the children and the row in one transaction, then purges every audio version', async () => {
    const { prisma, notes, storage, indexer } = harness();
    prisma.note.findFirst.mockResolvedValue(stored());

    await expect(notes.remove(session, 'n1')).resolves.toEqual({ deleted: true });

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.noteFinding.deleteMany).toHaveBeenCalledWith({ where: { noteId: 'n1' } });
    expect(prisma.noteReference.deleteMany).toHaveBeenCalledWith({ where: { noteId: 'n1' } });
    expect(prisma.noteJob.deleteMany).toHaveBeenCalledWith({ where: { noteId: 'n1' } });
    expect(prisma.note.delete).toHaveBeenCalledWith({ where: { id: 'n1' } });
    // The row goes first (the ADR's order): a purge that ran before it would
    // leave a live row pointing at bytes that are gone.
    expect(prisma.$transaction.mock.invocationCallOrder[0]).toBeLessThan(
      storage.purgeObjectVersions.mock.invocationCallOrder[0]!,
    );
    // The note's vectors follow the row (#1395), never precede it: the row's own
    // delete is the write the vector delete must come after, not the transaction
    // that merely opened.
    expect(indexer.deleteNote).toHaveBeenCalledWith('n1');
    expect(prisma.note.delete.mock.invocationCallOrder[0]).toBeLessThan(indexer.deleteNote.mock.invocationCallOrder[0]!);
    // A `DeleteObject` on the versioned bucket is a marker, not a deletion.
    expect(storage.purgeObjectVersions).toHaveBeenCalledWith('users/u1/notes/n1/source.mp3');
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });

  it('issues every delete on the transaction’s own client, children before the row', async () => {
    const { prisma, notes } = harness();
    prisma.note.findFirst.mockResolvedValue(stored());
    // Only writes issued on the client the callback was handed record a
    // marker: a delete that escaped the transaction still reaches the shared
    // fakes, so the sequence is what proves they ran together.
    const written: string[] = [];
    prisma.$transaction.mockImplementationOnce((async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        ...prisma,
        noteFinding: {
          ...prisma.noteFinding,
          deleteMany: vi.fn(async (args: never) => {
            written.push('findings@tx');
            return prisma.noteFinding.deleteMany(args);
          }),
        },
        noteReference: {
          ...prisma.noteReference,
          deleteMany: vi.fn(async (args: never) => {
            written.push('references@tx');
            return prisma.noteReference.deleteMany(args);
          }),
        },
        noteJob: {
          ...prisma.noteJob,
          deleteMany: vi.fn(async (args: never) => {
            written.push('jobs@tx');
            return prisma.noteJob.deleteMany(args);
          }),
        },
        note: {
          ...prisma.note,
          delete: vi.fn(async (args: never) => {
            written.push('row@tx');
            return prisma.note.delete(args);
          }),
        },
      })) as never);

    await notes.remove(session, 'n1');

    // The findings and references are the row's own children with no FK: none
    // of them is deleted by a cascade, so all four writes are one transaction.
    expect(written).toEqual(['findings@tx', 'references@tx', 'jobs@tx', 'row@tx']);
  });

  it('a note without audio purges nothing, and a failed purge does not fail the delete', async () => {
    const { prisma, notes, storage } = harness();
    prisma.note.findFirst.mockResolvedValue(stored({ audioKey: null }));
    await notes.remove(session, 'n1');
    expect(storage.purgeObjectVersions).not.toHaveBeenCalled();

    prisma.note.findFirst.mockResolvedValue(stored());
    storage.purgeObjectVersions.mockRejectedValueOnce(new Error('bucket down'));
    await expect(notes.remove(session, 'n1')).resolves.toEqual({ deleted: true });
  });

  it('a failed vector delete does not fail the delete: an orphan is unreachable, the row is not', async () => {
    const { prisma, notes, indexer } = harness();
    prisma.note.findFirst.mockResolvedValue(stored({ audioKey: null }));
    indexer.deleteNote.mockRejectedValueOnce(new Error('graph down'));

    await expect(notes.remove(session, 'n1')).resolves.toEqual({ deleted: true });
    expect(prisma.note.delete).toHaveBeenCalledWith({ where: { id: 'n1' } });
  });
});

describe('NotesService.patch', () => {
  /** The row `require` answers with; the fields `patch` reads and the response echoes. */
  const stored = (overrides: Record<string, unknown> = {}) => ({
    ...rowOf({ ownerId: 'u1', title: 'Old title', source: 'manual', status: 'ready', locale: 'en' }),
    ...overrides,
  });

  /** Answer the owner guard with one row and echo every update back as the row. */
  function given(row: Record<string, unknown>) {
    const h = harness();
    h.prisma.note.findFirst.mockResolvedValue(row);
    h.prisma.note.update.mockImplementation(({ data }: { data: Record<string, unknown> }) => ({ ...row, ...data }));
    return h;
  }

  /** `project.findUnique` answering as one readable project per id. */
  const projects = (...ids: string[]) => (id: string) => {
    if (!ids.includes(id)) return null;
    return { id, workspaceId: 'w9', restricted: false };
  };

  it('renames: the trimmed title is the only thing written', async () => {
    const { prisma, notes } = given(stored());
    const result = await notes.patch(session, 'n1', { title: '  Walk with Anna  ' });
    expect(prisma.note.update).toHaveBeenCalledWith({ where: { id: 'n1' }, data: { title: 'Walk with Anna' } });
    expect(result.note.title).toBe('Walk with Anna');
  });

  it('files to a readable project: its workspace comes along, and ownerId is never written', async () => {
    const { prisma, notes, roles } = given(stored());
    prisma.project.findUnique.mockResolvedValue({ id: 'p9', workspaceId: 'w9', restricted: false });
    const result = await notes.patch(session, 'n1', { projectId: 'p9' });
    expect(roles.requireRole).toHaveBeenCalledWith(session, 'w9', 'viewer');
    const data = prisma.note.update.mock.calls[0]![0].data;
    expect(data).toEqual({ workspaceId: 'w9', projectId: 'p9' });
    expect(data).not.toHaveProperty('ownerId');
    expect(result.note.workspaceId).toBe('w9');
    expect(result.note.projectId).toBe('p9');
  });

  it('projectId: null clears the project only and leaves the workspace filing', async () => {
    const { prisma, notes } = given(stored({ workspaceId: 'w9', projectId: 'p9' }));
    await notes.patch(session, 'n1', { projectId: null });
    expect(prisma.note.update).toHaveBeenCalledWith({ where: { id: 'n1' }, data: { projectId: null } });
  });

  it('workspaceId: null unfiles the note and its project together', async () => {
    const { prisma, notes } = given(stored({ workspaceId: 'w9', projectId: 'p9' }));
    await notes.patch(session, 'n1', { workspaceId: null });
    expect(prisma.note.update).toHaveBeenCalledWith({ where: { id: 'n1' }, data: { workspaceId: null, projectId: null } });
  });

  it('refuses a project that is missing or restricted away with the same 400', async () => {
    const { prisma, notes, permissions } = given(stored());
    const missing = await notes.patch(session, 'n1', { projectId: 'p9' }).catch((e: unknown) => e);
    expect(missing).toBeInstanceOf(BadRequestException);

    prisma.project.findUnique.mockResolvedValue({ id: 'p9', workspaceId: 'w9', restricted: true });
    permissions.scopeFor.mockResolvedValue({ bypass: false, guest: false, denied: new Set(['p9']) });
    const restricted = await notes.patch(session, 'n1', { projectId: 'p9' }).catch((e: unknown) => e);
    expect(restricted).toBeInstanceOf(BadRequestException);
    expect((restricted as Error).message).toBe((missing as Error).message);
    expect(prisma.note.update).not.toHaveBeenCalled();
  });

  it('refuses a project in a workspace the owner is not a member of through requireRole’s own 403', async () => {
    const { prisma, notes, roles } = given(stored());
    prisma.project.findUnique.mockResolvedValue({ id: 'p9', workspaceId: 'w9', restricted: false });
    roles.requireRole.mockRejectedValueOnce(new ForbiddenException());
    await expect(notes.patch(session, 'n1', { projectId: 'p9' })).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.note.update).not.toHaveBeenCalled();
  });

  it('refuses a pinned key naming another workspace’s project with a 403, never a rewrite', async () => {
    const { prisma, notes } = given(stored({ workspaceId: 'w1' }));
    prisma.project.findUnique.mockResolvedValue({ id: 'p9', workspaceId: 'w9', restricted: false });
    await expect(notes.patch(pinned, 'n1', { projectId: 'p9' })).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.note.update).not.toHaveBeenCalled();
  });

  it('refuses a body naming a workspace and a project outside it, and writes nothing', async () => {
    const { prisma, notes, roles } = given(stored());
    prisma.project.findUnique.mockResolvedValue({ id: 'p9', workspaceId: 'w9', restricted: false });
    await expect(notes.patch(session, 'n1', { workspaceId: 'w1', projectId: 'p9' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(roles.requireRole).toHaveBeenCalledWith(session, 'w1', 'viewer');
    expect(prisma.note.update).not.toHaveBeenCalled();
  });

  it('moving the workspace drops a project filed in the old one', async () => {
    const { prisma, notes } = given(stored({ workspaceId: 'w1', projectId: 'p1' }));
    prisma.project.findUnique.mockResolvedValue({ workspaceId: 'w9' });
    await notes.patch(session, 'n1', { workspaceId: 'w2' });
    expect(prisma.note.update).toHaveBeenCalledWith({ where: { id: 'n1' }, data: { workspaceId: 'w2', projectId: null } });
  });

  it('stores all and none as { mode } alone, dropping ids only projects may use', async () => {
    const { prisma, notes } = given(stored());
    await notes.patch(session, 'n1', { auditScope: { mode: 'all', projectIds: ['p9'] } });
    expect(prisma.note.update.mock.calls[0]![0].data.auditScope).toEqual({ mode: 'all' });
    await notes.patch(session, 'n1', { auditScope: { mode: 'none' } });
    expect(prisma.note.update.mock.calls[1]![0].data.auditScope).toEqual({ mode: 'none' });
  });

  it('checks each projects id at write and stores the de-duplicated list', async () => {
    const { prisma, notes, roles } = given(stored());
    const lookup = projects('p1', 'p9');
    prisma.project.findUnique.mockImplementation(({ where }: { where: { id: string } }) => Promise.resolve(lookup(where.id)));
    await notes.patch(session, 'n1', { auditScope: { mode: 'projects', projectIds: ['p1', 'p1', 'p9'] } });
    expect(prisma.project.findUnique).toHaveBeenCalledTimes(2);
    expect(roles.requireRole).toHaveBeenCalledTimes(2);
    expect(prisma.note.update.mock.calls[0]![0].data.auditScope).toEqual({
      mode: 'projects',
      projectIds: ['p1', 'p9'],
    });
  });

  it('refuses the whole patch when one auditScope project is unreadable', async () => {
    const { prisma, notes } = given(stored());
    const lookup = projects('p8');
    prisma.project.findUnique.mockImplementation(({ where }: { where: { id: string } }) => Promise.resolve(lookup(where.id)));
    await expect(
      notes.patch(session, 'n1', { auditScope: { mode: 'projects', projectIds: ['p8', 'p7'] } }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.note.update).not.toHaveBeenCalled();
  });

  it('auditScope: null clears the column to SQL NULL, and re-stating the stored scope writes nothing', async () => {
    const { prisma, notes } = given(stored({ auditScope: { mode: 'all' } }));
    await notes.patch(session, 'n1', { auditScope: { mode: 'all' } });
    expect(prisma.note.update).not.toHaveBeenCalled();

    await notes.patch(session, 'n1', { auditScope: null });
    expect(prisma.note.update.mock.calls[0]![0].data.auditScope).toBe(Prisma.DbNull);
  });

  it('another owner’s note is a bare 404 and no write', async () => {
    const { prisma, notes } = harness();
    prisma.note.findFirst.mockResolvedValue(null);
    await expect(notes.patch(session, 'n1', { title: 'x' })).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.note.update).not.toHaveBeenCalled();
  });

  it('a patch with no fields answers the row as it is and writes nothing', async () => {
    const { prisma, notes } = given(stored({ workspaceId: 'w9', projectId: 'p9' }));
    const result = await notes.patch(session, 'n1', {});
    expect(prisma.note.update).not.toHaveBeenCalled();
    expect(result.note.noteId).toBe('n1');
    expect(result.note.workspaceId).toBe('w9');
  });

  it('a pinned key patches a note in its workspace, and only what the pin reaches', async () => {
    const { prisma, notes } = given(stored({ workspaceId: 'w1' }));
    await notes.patch(pinned, 'n1', { title: 'Filed' });
    expect(prisma.note.findFirst).toHaveBeenCalledWith({
      where: { id: 'n1', ownerId: 'u1', workspaceId: { in: ['w1'] } },
    });
    expect(prisma.note.update).toHaveBeenCalledWith({ where: { id: 'n1' }, data: { title: 'Filed' } });

    await expect(notes.patch(pinned, 'n1', { workspaceId: 'w2' })).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('UpdateNoteDto', () => {
  const errors = async (body: Record<string, unknown>) => (await validate(plainToInstance(UpdateNoteDto, body))).length;

  it('trims the title and accepts null filings and a null scope', async () => {
    const dto = plainToInstance(UpdateNoteDto, { title: '  Walk  ', workspaceId: null, projectId: null, auditScope: null });
    await expect(validate(dto)).resolves.toEqual([]);
    expect(dto.title).toBe('Walk');
  });

  it('rejects an empty or null title and a malformed filing id', async () => {
    expect(await errors({ title: '' })).toBeGreaterThan(0);
    expect(await errors({ title: null })).toBeGreaterThan(0);
    expect(await errors({ workspaceId: 'not-a-uuid' })).toBeGreaterThan(0);
  });

  it('requires 1–100 ids for mode=projects, ignores them for the other modes, and rejects an unknown mode', async () => {
    expect(await errors({ auditScope: { mode: 'projects' } })).toBeGreaterThan(0);
    expect(await errors({ auditScope: { mode: 'projects', projectIds: [] } })).toBeGreaterThan(0);
    expect(await errors({ auditScope: { mode: 'projects', projectIds: ['not-a-uuid'] } })).toBeGreaterThan(0);
    expect(await errors({ auditScope: { mode: 'all', projectIds: ['not-a-uuid'] } })).toBe(0);
    expect(await errors({ auditScope: { mode: 'sometimes' } })).toBeGreaterThan(0);
    expect(await errors({ auditScope: 'all' })).toBeGreaterThan(0);
    // A nested DTO validates only objects: an array would reach the service with no `mode`.
    expect(await errors({ auditScope: [] })).toBeGreaterThan(0);
    expect(await errors({ auditScope: [{ mode: 'none' }] })).toBeGreaterThan(0);
  });
});

describe('availability — the two switches', () => {
  it('is off when the server ceiling is off, whatever the person chose', async () => {
    const { prisma, notes } = harness({ NOTES_ENABLED: false });
    prisma.noteSettings.findUnique.mockResolvedValue({ enabled: true });
    await expect(notes.assertEnabled(session)).rejects.toBeInstanceOf(NotFoundException);
    // The person's row is not even read when the ceiling says no.
    expect(prisma.noteSettings.findUnique).not.toHaveBeenCalled();
  });

  it('is off when the person has not opted in, and absent means off', async () => {
    const { notes } = harness();
    await expect(notes.assertEnabled(session)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('resolves only when both are on', async () => {
    const { prisma, notes } = harness();
    prisma.noteSettings.findUnique.mockResolvedValue({ enabled: true });
    await expect(notes.assertEnabled(session)).resolves.toBeUndefined();
  });

  it('every handler asks first, so a disabled note is a 404 and touches nothing else', async () => {
    const notes = {
      assertEnabled: vi.fn().mockRejectedValue(new NotFoundException()),
      create: vi.fn(),
      list: vi.fn(),
      get: vi.fn(),
      reserveAudio: vi.fn(),
      finalizeAudio: vi.fn(),
      retry: vi.fn(),
      audioUrl: vi.fn(),
      patch: vi.fn(),
      saveParticipants: vi.fn(),
      remove: vi.fn(),
    };
    const controller = new NotesController(notes as never);
    await expect(controller.create({ title: 'x', transcript: [] } as never, session)).rejects.toBeInstanceOf(NotFoundException);
    await expect(controller.list({}, session)).rejects.toBeInstanceOf(NotFoundException);
    await expect(controller.get('n1', session)).rejects.toBeInstanceOf(NotFoundException);
    await expect(controller.reserveAudio('n1', {} as never, session)).rejects.toBeInstanceOf(NotFoundException);
    await expect(controller.finalizeAudio('n1', session)).rejects.toBeInstanceOf(NotFoundException);
    await expect(controller.retry('n1', session)).rejects.toBeInstanceOf(NotFoundException);
    await expect(controller.audio('n1', session)).rejects.toBeInstanceOf(NotFoundException);
    await expect(controller.patch('n1', {}, session)).rejects.toBeInstanceOf(NotFoundException);
    await expect(controller.saveParticipants('n1', { participants: [] }, session)).rejects.toBeInstanceOf(NotFoundException);
    await expect(controller.remove('n1', session)).rejects.toBeInstanceOf(NotFoundException);
    expect(notes.assertEnabled).toHaveBeenCalledTimes(10);
    expect(notes.create).not.toHaveBeenCalled();
    expect(notes.list).not.toHaveBeenCalled();
    expect(notes.get).not.toHaveBeenCalled();
    expect(notes.reserveAudio).not.toHaveBeenCalled();
    expect(notes.finalizeAudio).not.toHaveBeenCalled();
    expect(notes.retry).not.toHaveBeenCalled();
    expect(notes.audioUrl).not.toHaveBeenCalled();
    expect(notes.patch).not.toHaveBeenCalled();
    expect(notes.saveParticipants).not.toHaveBeenCalled();
    expect(notes.remove).not.toHaveBeenCalled();
  });

  it('declares the audio routes with their own paths and contract types, so `:id` never swallows them', () => {
    const returns = (fn: unknown) => Reflect.getMetadata('swagger/apiExtension', fn as never)?.['x-returns'];
    expect(Reflect.getMetadata('path', NotesController.prototype.reserveAudio)).toBe(':id/audio');
    expect(Reflect.getMetadata('path', NotesController.prototype.finalizeAudio)).toBe(':id/audio/finalize');
    expect(Reflect.getMetadata('path', NotesController.prototype.audio)).toBe(':id/audio');
    expect(returns(NotesController.prototype.create)).toBe('CreateNoteResponse');
    expect(returns(NotesController.prototype.reserveAudio)).toBe('NoteAudioResponse');
    expect(returns(NotesController.prototype.finalizeAudio)).toBe('NoteDetailResponse');
  });

  it('declares the retry route beside the audio ones, answering the note’s detail', () => {
    expect(Reflect.getMetadata('path', NotesController.prototype.retry)).toBe(':id/retry');
    expect(Reflect.getMetadata('swagger/apiExtension', NotesController.prototype.retry)?.['x-returns']).toBe(
      'NoteDetailResponse',
    );
  });

  it('PATCH /:id answers NoteDetailResponse, which the generated @Returns map already carries', () => {
    const extensions = Reflect.getMetadata('swagger/apiExtension', NotesController.prototype.patch);
    expect(extensions?.['x-returns']).toBe('NoteDetailResponse');
    expect(Reflect.getMetadata('path', NotesController.prototype.patch)).toBe(':id');
  });
});

describe('NoteSettingsService', () => {
  it('reads the stored switch; an absent row is off', async () => {
    const { prisma, settings } = harness();
    await expect(settings.enabledFor('u1')).resolves.toBe(false);
    expect(prisma.noteSettings.findUnique).toHaveBeenLastCalledWith({ where: { userId: 'u1' }, select: { enabled: true } });
    prisma.noteSettings.findUnique.mockResolvedValue({ enabled: true });
    await expect(settings.enabledFor('u1')).resolves.toBe(true);
  });

  it('upserts the person’s choice, so the dev principal’s missing users row is irrelevant', async () => {
    const { prisma, settings } = harness();
    await settings.setEnabled('u1', true);
    expect(prisma.noteSettings.upsert).toHaveBeenCalledWith({
      where: { userId: 'u1' },
      create: { userId: 'u1', enabled: true },
      update: { enabled: true },
    });
  });
});

describe('the /me wiring', () => {
  it('MeResponse carries the effective availability', () => {
    expect(toMeResponse(session, [], fresh, true).notesEnabled).toBe(true);
    expect(toMeResponse(session, [], fresh, false).notesEnabled).toBe(false);
  });

  it('PATCH /v1/me/notes is a session route', () => {
    expect(Reflect.getMetadata(SESSION_ONLY_META, MeController.prototype.setNotes)).toBe(true);
    expect(Reflect.getMetadata('path', MeController.prototype.setNotes)).toBe('notes');
  });
});

/**
 * #1573 (docs/features/89 § Matches): a note's detail carries one row per
 * transcript label, resolved by the one `resolveSpeakers` ladder from
 * `notes.speaker_matches`, and the stored answers beside them — filtered to
 * current members, the way the memo read does. A note has no choices and no
 * project memory, so the ladder's `confirmed`/`remembered` rungs cannot fire;
 * the voice rung is compared with the two auto lines, read once by the service.
 */
describe('note speakers (#1573)', () => {
  /** The gate's own lines, so a 0.91/0.30 row is `auto` and a 0.72/0.04 row is not. */
  const THRESHOLDS = { SPEAKER_AUTO_THRESHOLD: 0.85, SPEAKER_AUTO_MARGIN: 0.1 };
  const VOICE = 'speechbrain/spkrec-ecapa-voxceleb';
  const AT = new Date('2026-01-02T00:00:00.000Z');
  const match = (label: string, userId: string, confidence: number, margin: number | null) => ({
    label,
    userId,
    confidence,
    margin,
    model: VOICE,
    evidence: 'voice' as const,
    decidedAt: '2026-12-04T09:00:00.000Z',
  });
  const TRANSCRIPT: NoteSegment[] = [
    { i: 0, start: 0, end: 2, text: 'Anna opens the call.', speaker: 'Anna Petrova' },
    // A numbered voice: `byName` never resolves it, so only the voice row can.
    { i: 1, start: 2, end: 4, text: 'Ivan answers.', speaker: 'Speaker 2' },
    { i: 2, start: 4, end: 6, text: 'A third, unknown voice.', speaker: 'Speaker 3' },
  ];
  const anna = { id: 'u1', email: 'anna@example.com', emailVerifiedAt: AT, memberships: ['w1'], displayName: 'Anna Petrova' };
  const ivan = { id: 'u2', email: 'ivan@example.com', emailVerifiedAt: AT, memberships: ['w1'], displayName: 'Ivan Orlov' };

  /** A `ready` note of `w1` with the three-label transcript, its answers and the workspace's roster. */
  function reader(
    over: {
      row?: Record<string, unknown>;
      env?: Record<string, unknown>;
      members?: Array<{ userId: string; workspaceId: string; role?: string }>;
      users?: Array<{ id: string; email: string; emailVerifiedAt: Date | null; memberships: string[]; displayName: string }>;
    } = {},
  ) {
    const row = rowOf({
      ownerId: 'u1',
      title: 'Call',
      source: 'manual',
      status: 'ready',
      locale: 'en',
      workspaceId: 'w1',
      transcript: TRANSCRIPT,
      ...over.row,
    });
    const { prisma, notes } = harness({ ...THRESHOLDS, ...over.env });
    prisma.note.findFirst.mockResolvedValue(row);
    prisma.note.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
      Object.assign(row, data);
      return row;
    });
    prisma.workspaceMember.findMany = fakeMemberships(
      over.members ?? [
        { userId: 'u1', workspaceId: 'w1' },
        { userId: 'u2', workspaceId: 'w1' },
      ],
    ) as never;
    prisma.user.findMany = fakeUsers(over.users ?? [anna, ivan]);
    return { prisma, notes, row };
  }

  it('a voice row above both lines reads auto, below them a suggestion, and the stored matches travel beside the rows', async () => {
    const stored = [match('Anna Petrova', 'u1', 0.91, 0.3), match('Speaker 2', 'u2', 0.72, 0.04)];
    const { prisma, notes } = reader({ row: { speakerMatches: stored } });

    const { note } = await notes.get(session, 'n1');

    expect(note.speakers).toEqual([
      { label: 'Anna Petrova', userId: 'u1', source: 'auto', suggestedUserId: null },
      // A numbered label, so the suggestion is the stored row's and not `byName`'s.
      { label: 'Speaker 2', userId: null, source: null, suggestedUserId: 'u2' },
      { label: 'Speaker 3', userId: null, source: null, suggestedUserId: null },
    ]);
    // The confidence a chip prints comes from here; both rows name current members.
    expect(note.matches).toEqual(stored);
    // `memberNames`' two reads, with their own predicates — not a fixture invented beside the code.
    expect(prisma.workspaceMember.findMany).toHaveBeenCalledWith({
      where: { workspaceId: 'w1' },
      select: { userId: true },
      take: 2000,
    });
    expect(prisma.user.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['u1', 'u2'] } },
      select: { id: true, displayName: true },
    });
  });

  it('the confidence line decides: the same label and margin is doubt at 0.80 and auto at 0.91', async () => {
    const at = (confidence: number) => reader({ row: { speakerMatches: [match('Anna Petrova', 'u1', confidence, 0.3)] } });

    const below = await at(0.8).notes.get(session, 'n1');
    expect(below.note.speakers![0]).toEqual({ label: 'Anna Petrova', userId: null, source: null, suggestedUserId: 'u1' });

    const above = await at(0.91).notes.get(session, 'n1');
    expect(above.note.speakers![0]).toEqual({ label: 'Anna Petrova', userId: 'u1', source: 'auto', suggestedUserId: null });
  });

  it('the margin line decides: the same 0.91 row is doubt at a 0.05 lead and auto at 0.30', async () => {
    const at = (margin: number | null) => reader({ row: { speakerMatches: [match('Anna Petrova', 'u1', 0.91, margin)] } });

    const thin = await at(0.05).notes.get(session, 'n1');
    expect(thin.note.speakers![0]).toEqual({ label: 'Anna Petrova', userId: null, source: null, suggestedUserId: 'u1' });

    // A row with no margin at all is never auto: one candidate measures no lead.
    const unmeasured = await at(null).notes.get(session, 'n1');
    expect(unmeasured.note.speakers![0]).toEqual({ label: 'Anna Petrova', userId: null, source: null, suggestedUserId: 'u1' });

    const clear = await at(0.3).notes.get(session, 'n1');
    expect(clear.note.speakers![0]).toEqual({ label: 'Anna Petrova', userId: 'u1', source: 'auto', suggestedUserId: null });
  });

  it('the shipped 1.0/1.0 turns the same row into a question', async () => {
    // `.env.example`'s defaults: the identical 0.91/0.30 row is only a suggestion.
    const shipped = await reader({
      row: { speakerMatches: [match('Anna Petrova', 'u1', 0.91, 0.3)] },
      env: { SPEAKER_AUTO_THRESHOLD: 1, SPEAKER_AUTO_MARGIN: 1 },
    }).notes.get(session, 'n1');
    expect(shipped.note.speakers![0]).toEqual({ label: 'Anna Petrova', userId: null, source: null, suggestedUserId: 'u1' });
  });

  it('a match naming someone who is no longer a member is dropped from both the rows and matches', async () => {
    const { notes } = reader({
      row: { speakerMatches: [match('Anna Petrova', 'u1', 0.91, 0.3), match('Speaker 2', 'u2', 0.91, 0.3)] },
      members: [{ userId: 'u1', workspaceId: 'w1' }],
      users: [anna],
    });

    const { note } = await notes.get(session, 'n1');

    expect(note.matches!.map((row) => row.userId)).toEqual(['u1']);
    // The label keeps its voice and no suggestion: a numbered voice is never read as a name.
    expect(note.speakers!.find((speaker) => speaker.label === 'Speaker 2')).toEqual({
      label: 'Speaker 2',
      userId: null,
      source: null,
      suggestedUserId: null,
    });
  });

  it('a malformed stored array is silence — no rows, and no membership query to resolve them against', async () => {
    const { prisma, notes } = reader({ row: { speakerMatches: [{ label: 'Anna Petrova', confidence: 0.91 }] } });

    const { note } = await notes.get(session, 'n1');

    expect(note.speakers).toEqual([]);
    expect(note.matches).toEqual([]);
    expect(prisma.workspaceMember.findMany).not.toHaveBeenCalled();
    expect(prisma.user.findMany).not.toHaveBeenCalled();
  });

  it('an unfiled note resolves nobody — every label stays unknown — and asks no membership question', async () => {
    const { prisma, notes } = reader({
      row: { workspaceId: null, speakerMatches: [match('Anna Petrova', 'u1', 0.91, 0.3)] },
    });

    const { note } = await notes.get(session, 'n1');

    // The trap this guards: `memberNames(prisma, null)` would ask every workspace
    // this person holds, so the null workspace must short-circuit. The labels
    // themselves are the transcript's, and they stay: nobody is resolved.
    expect(note.speakers!.map((speaker) => [speaker.label, speaker.userId, speaker.suggestedUserId])).toEqual([
      ['Anna Petrova', null, null],
      ['Speaker 2', null, null],
      ['Speaker 3', null, null],
    ]);
    expect(note.matches).toEqual([]);
    expect(prisma.workspaceMember.findMany).not.toHaveBeenCalled();
  });

  it('no labels or no stored answer costs no membership query either', async () => {
    for (const row of [
      { transcript: [{ i: 0, start: 0, end: 1, text: 'Nobody is labelled here.' }], speakerMatches: [match('Anna Petrova', 'u1', 0.91, 0.3)] },
      { speakerMatches: [] },
      { speakerMatches: null },
    ]) {
      const { prisma, notes } = reader({ row });
      const { note } = await notes.get(session, 'n1');
      expect(note.speakers, JSON.stringify(row)).toEqual([]);
      expect(note.matches, JSON.stringify(row)).toEqual([]);
      expect(prisma.workspaceMember.findMany).not.toHaveBeenCalled();
      expect(prisma.user.findMany).not.toHaveBeenCalled();
    }
  });

  it('a write that answers the note carries the pair too — every detail-shaped answer goes through one `detail()`', async () => {
    // The participants PUT is the cheapest other door; `speakers` and `matches`
    // must not be a detail GET's private luxury.
    const { row, notes } = reader({
      row: { speakerMatches: [match('Anna Petrova', 'u1', 0.91, 0.3)] },
      members: [{ userId: 'u1', workspaceId: 'w1' }],
      users: [anna],
    });

    const answer = await notes.saveParticipants(session, 'n1', [{ name: 'Anna', email: 'anna@example.com' }]);

    // One row per label, the first resolved from the stored answer — the same
    // three rows a detail GET returns. The saved roster names one person against
    // a three-label transcript, so #1576's disagreement rule answers the same
    // above-line row as a question here; what this case pins is that the write
    // answer carries the rows at all.
    expect(answer.note.speakers).toHaveLength(3);
    expect(answer.note.speakers![0]).toEqual({ label: 'Anna Petrova', userId: null, source: null, suggestedUserId: 'u1' });
    expect(answer.note.matches).toHaveLength(1);
    // The stored row is untouched by the read: only the participants column moved.
    expect(row.speakerMatches).toHaveLength(1);
  });

  it('a roster guest is never auto-labelled and gets no suggestion (#1576)', async () => {
    const { notes } = reader({
      row: {
        transcript: [{ i: 0, start: 0, end: 2, text: 'A guest speaks.', speaker: 'Grigory' }],
        participants: [{ name: 'Grigory', source: 'metadata' }],
        speakerMatches: [match('Grigory', 'u1', 0.91, 0.3)],
      },
    });

    const { note } = await notes.get(session, 'n1');

    // The roster already names the guest; a 0.91 row naming a member is the false identification the rule removes.
    expect(note.speakers).toEqual([{ label: 'Grigory', userId: null, source: null, suggestedUserId: null }]);
  });

  it('a roster that names 2 people and a transcript of 4 labels makes every above-line row a suggestion (#1576)', async () => {
    const transcript: NoteSegment[] = ['Anna Petrova', 'Ivan Orlov', 'Speaker 3', 'Speaker 4'].map((speaker, i) => ({
      i,
      start: i * 2,
      end: i * 2 + 2,
      text: `Turn ${i}.`,
      speaker,
    }));
    const { notes } = reader({
      row: {
        transcript,
        participants: [
          { name: 'Anna Petrova', userId: 'u1', source: 'manual' },
          { name: 'Ivan Orlov', userId: 'u2', source: 'manual' },
        ],
        speakerMatches: [match('Anna Petrova', 'u1', 0.91, 0.3), match('Ivan Orlov', 'u2', 0.91, 0.3)],
      },
    });

    const { note } = await notes.get(session, 'n1');

    expect(note.speakers).toEqual([
      { label: 'Anna Petrova', userId: null, source: null, suggestedUserId: 'u1' },
      { label: 'Ivan Orlov', userId: null, source: null, suggestedUserId: 'u2' },
      { label: 'Speaker 3', userId: null, source: null, suggestedUserId: null },
      { label: 'Speaker 4', userId: null, source: null, suggestedUserId: null },
    ]);
  });

  it("a note with no roster keeps today's answers: four labels and an above-line row still read auto (#1576)", async () => {
    const transcript: NoteSegment[] = ['Anna Petrova', 'Speaker 2', 'Speaker 3', 'Speaker 4'].map((speaker, i) => ({
      i,
      start: i * 2,
      end: i * 2 + 2,
      text: `Turn ${i}.`,
      speaker,
    }));
    const { notes } = reader({ row: { transcript, speakerMatches: [match('Anna Petrova', 'u1', 0.91, 0.3)] } });

    const { note } = await notes.get(session, 'n1');

    // `participants` is null: an empty roster is no statement and suppresses nothing.
    expect(note.speakers![0]).toEqual({ label: 'Anna Petrova', userId: 'u1', source: 'auto', suggestedUserId: null });
  });
});
