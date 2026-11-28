import { describe, expect, it, vi } from 'vitest';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { NoteSegment } from '@knowledge/contracts';
import type { Principal } from '../src/auth/principal.js';
import { toMeResponse } from '../src/auth/me-response.js';
import { SESSION_ONLY_META } from '../src/auth/access.decorator.js';
import { NoteAccessService } from '../src/notes/note-access.service.js';
import { NoteSettingsService } from '../src/notes/note-settings.service.js';
import { NotesService } from '../src/notes/notes.service.js';
import { NotesController } from '../src/notes/notes.controller.js';
import { noteFilterFor, noteScopeFor } from '../src/notes/note-scope.js';
import { MeController } from '../src/auth/me.controller.js';

/**
 * Notes (#1408, docs/features/88): what is pinned here is the owner model, not
 * the plumbing — the scope is built from the principal and never from a DTO, a
 * pinned key cannot see beyond its workspace, another person (or a platform
 * admin) gets the same bare 404, the transcript is masked before the single
 * write, and a switch that is off makes the routes not exist.
 */
const session = { userId: 'u1', locale: 'en', savedLocale: 'ru', mode: 'session', isAdmin: false } as Principal;
const pinned = { ...session, apiKey: { id: 'k', scope: 'write', workspaceId: 'w1' } } as Principal;

/** A fake PrismaService, the `memos.spec.ts` shape: only the calls the services make. */
function fakePrisma() {
  return {
    note: {
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
      delete: vi.fn(),
    },
    noteSettings: {
      findUnique: vi.fn().mockResolvedValue(null),
      upsert: vi.fn(),
    },
  };
}

function harness(env: Record<string, unknown> = {}) {
  const prisma = fakePrisma();
  const values: Record<string, unknown> = { NOTES_ENABLED: true, ...env };
  const config = { get: (key: string) => values[key] };
  const access = new NoteAccessService(prisma as never);
  const settings = new NoteSettingsService(prisma as never, config as never);
  const roles = { requireRole: vi.fn().mockResolvedValue(undefined) };
  const notes = new NotesService(prisma as never, access, settings, roles as never);
  return { prisma, access, settings, roles, notes };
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
    summary: null,
    auditScope: null,
    locale: data.locale,
    createdAt: at,
    updatedAt: at,
  };
}

const segments = (...texts: string[]) => texts.map((text, i) => ({ i, start: i, end: i + 1, text }));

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
    prisma.note.create.mockImplementation(({ data }: { data: Record<string, unknown> }) => rowOf(data));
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
    prisma.note.create.mockImplementation(({ data }: { data: Record<string, unknown> }) => rowOf(data));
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

  it('writes manual and ready, freezes the person’s language, and only the fields it was given', async () => {
    const { prisma, notes, roles } = harness();
    prisma.note.create.mockImplementation(({ data }: { data: Record<string, unknown> }) => rowOf(data));
    await notes.create(session, { title: 'A thought', transcript: segments('hello') });
    const data = prisma.note.create.mock.calls[0]![0].data;
    expect(data).toMatchObject({ ownerId: 'u1', source: 'manual', status: 'ready', locale: 'ru', title: 'A thought' });
    expect(data).not.toHaveProperty('occurredAt');
    expect(data).not.toHaveProperty('language');
    expect(data).not.toHaveProperty('projectId');
    expect(data.workspaceId).toBeNull();
    // Nothing is filed, so there is no workspace to read a role in.
    expect(roles.requireRole).not.toHaveBeenCalled();
  });

  it('files a pinned key’s note to its workspace, and refuses a different one instead of rewriting it', async () => {
    const { prisma, notes, roles } = harness();
    prisma.note.create.mockImplementation(({ data }: { data: Record<string, unknown> }) => rowOf(data));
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

describe('NotesService.get and remove', () => {
  it('the detail carries the transcript', async () => {
    const { prisma, notes } = harness();
    const row = rowOf({ ownerId: 'u1', title: 't', source: 'manual', status: 'ready', locale: 'en', transcript: segments('[EMAIL_1]') });
    prisma.note.findFirst.mockResolvedValue(row);
    const result = await notes.get(session, 'n1');
    expect(result.note.transcript).toEqual([{ i: 0, start: 0, end: 1, text: '[EMAIL_1]' }]);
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
      remove: vi.fn(),
    };
    const controller = new NotesController(notes as never);
    await expect(controller.create({ title: 'x', transcript: [] } as never, session)).rejects.toBeInstanceOf(NotFoundException);
    await expect(controller.list({}, session)).rejects.toBeInstanceOf(NotFoundException);
    await expect(controller.get('n1', session)).rejects.toBeInstanceOf(NotFoundException);
    await expect(controller.remove('n1', session)).rejects.toBeInstanceOf(NotFoundException);
    expect(notes.assertEnabled).toHaveBeenCalledTimes(4);
    expect(notes.create).not.toHaveBeenCalled();
    expect(notes.list).not.toHaveBeenCalled();
    expect(notes.get).not.toHaveBeenCalled();
    expect(notes.remove).not.toHaveBeenCalled();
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
    expect(toMeResponse(session, [], false, false, true).notesEnabled).toBe(true);
    expect(toMeResponse(session, [], false, false, false).notesEnabled).toBe(false);
  });

  it('PATCH /v1/me/notes is a session route', () => {
    expect(Reflect.getMetadata(SESSION_ONLY_META, MeController.prototype.setNotes)).toBe(true);
    expect(Reflect.getMetadata('path', MeController.prototype.setNotes)).toBe('notes');
  });
});
