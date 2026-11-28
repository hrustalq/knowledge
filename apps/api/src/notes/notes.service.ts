import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type Note } from '@prisma/client';
import type {
  NoteAuditScope,
  NoteDetail,
  NoteDetailResponse,
  NoteInfo,
  NoteListResponse,
  NoteSegment,
  NoteSource,
  NoteStatus,
} from '@knowledge/contracts';
import { PrismaService } from '../prisma/prisma.service.js';
import type { Principal } from '../auth/principal.js';
import { AccessService } from '../auth/access.service.js';
import { createMasker } from '../common/mask.js';
import { NoteAccessService } from './note-access.service.js';
import { NoteSettingsService } from './note-settings.service.js';
import { assertWorkspaceAllowed, filedWorkspace, noteFilterFor, noteScopeFor, pinOf } from './note-scope.js';
import type { CreateNoteDto, ListNotesQueryDto } from './dto/notes.dto.js';

/** A row as the list reads it: every column but the transcript. */
type NoteRow = Omit<Note, 'transcript'>;

/** `<ISO createdAt>|<uuid>`, the list's opaque keyset cursor. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Notes (#1390, docs/features/88), the controller-free half: the REST
 * controller here and the MCP tools of #1410 read through the same service.
 *
 * A note is its owner's alone. Every read and write goes through
 * `NoteAccessService.require`, and a note that is not the caller's is a 404
 * that names nothing — for a stranger, for a platform admin and for a pinned
 * key looking outside its workspace alike. Availability is asked on execution
 * (`assertEnabled`), because a request outlives a settings change.
 */
@Injectable()
export class NotesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: NoteAccessService,
    private readonly settings: NoteSettingsService,
    private readonly roles: AccessService,
  ) {}

  /**
   * Throws the same bare 404 the notes routes use; called first in every notes
   * handler (#1390). With either switch off — `NOTES_ENABLED` or the person's
   * own row — a notes route does not exist for this caller, and the URL is not
   * confirmed to anyone else.
   */
  async assertEnabled(principal: Principal): Promise<void> {
    if (!(await this.settings.availableFor(principal))) throw new NotFoundException();
  }

  /**
   * Create a note from a transcript in one write: `manual`, `ready`, the
   * caller's language frozen into `locale`. The text is masked here, before the
   * row exists — one masker over the segments in order, so a value said twice
   * keeps one placeholder and nothing raw ever reaches the DB or the response.
   * Speaker labels are not masked: they are labels, not speech.
   *
   * A pinned key files the note to its workspace when the DTO names none, and
   * naming another workspace is a 403 rather than a rewrite. Naming a
   * workspace at all is a claim the caller can read it, so it takes
   * `requireRole(viewer)` (docs/features/88 § Refs): the reference must point
   * somewhere the person can open, or it is a workspace id leaking into their
   * own data. `projectId` is stored as a plain reference, unchecked — the
   * project check and the PATCH that files a note are #1409's, and filing
   * grants nothing in the meantime.
   */
  async create(principal: Principal, dto: CreateNoteDto): Promise<NoteDetailResponse> {
    const pin = pinOf(principal);
    assertWorkspaceAllowed(pin, dto.workspaceId);
    if (dto.workspaceId) await this.roles.requireRole(principal, dto.workspaceId, 'viewer');
    const mask = createMasker();
    const transcript: NoteSegment[] = dto.transcript.map((segment) => ({
      i: segment.i,
      start: segment.start,
      end: segment.end,
      text: mask(segment.text),
      ...(segment.speaker !== undefined ? { speaker: segment.speaker } : {}),
    }));
    const row = await this.prisma.note.create({
      data: {
        ownerId: principal.userId,
        source: 'manual',
        status: 'ready',
        locale: principal.savedLocale ?? principal.locale,
        title: dto.title.trim(),
        transcript: transcript as unknown as Prisma.InputJsonValue,
        ...(dto.occurredAt ? { occurredAt: new Date(dto.occurredAt) } : {}),
        ...(dto.language ? { language: dto.language } : {}),
        ...(dto.projectId ? { projectId: dto.projectId } : {}),
        workspaceId: filedWorkspace(pin, dto.workspaceId),
      },
    });
    return { note: toDetail(row) };
  }

  /**
   * The owner's library, newest first, cursor-paged. The list never selects the
   * transcript — a page of notes is a list, not a read — and `summary` is
   * selected: it is null until the auditor writes it (#1394).
   *
   * The cursor is the last returned row's `createdAt|id`, keyset-ordered on
   * `(createdAt, id)` descending. One caveat the stored type forces:
   * `created_at` holds microseconds while a JS Date carries milliseconds, so a
   * note created in the same millisecond as the page's boundary row can be
   * skipped (it is neither `< boundary` nor `= boundary`). Reaching that takes
   * two notes in one millisecond through an API that writes one row per
   * request; see the `ponytail:` mark below. A cursor that does not parse is a
   * 400: a silent restart would answer the first page to a client that asked
   * for the next one and could loop forever.
   */
  // ponytail: millisecond cursor over a microsecond column; swap to Prisma's
  // native `cursor` (it reads the boundary row's exact timestamp) when #1396's
  // library needs a strict guarantee, and keep this `<ISO>|<id>` wire format.
  async list(principal: Principal, query: ListNotesQueryDto): Promise<NoteListResponse> {
    const pin = pinOf(principal);
    assertWorkspaceAllowed(pin, query.workspaceId);
    const scope = noteScopeFor(principal);
    const limit = query.limit ?? 50;
    const where: Prisma.NoteWhereInput = {
      ...noteFilterFor(scope),
      // A pinned key naming its own pin is already the scope's filter; adding it
      // again would only overwrite the scope entry, never widen it.
      ...(query.workspaceId && !scope.workspaces ? { workspaceId: query.workspaceId } : {}),
      ...(query.projectId ? { projectId: query.projectId } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...cursorWhere(query.cursor),
    };
    const rows = await this.prisma.note.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      // One extra row is the only honest way to know there is another page.
      take: limit + 1,
      omit: { transcript: true },
    });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      notes: page.map(toInfo),
      nextCursor: rows.length > limit && last ? `${last.createdAt.toISOString()}|${last.id}` : null,
    };
  }

  /** The note with its transcript, for its owner only; anyone else gets `require`'s bare 404. */
  async get(principal: Principal, id: string): Promise<NoteDetailResponse> {
    const row = await this.access.require(principal, id);
    return { note: toDetail(row) };
  }

  /**
   * Delete the note row. The row goes after `require`, so a second DELETE is a
   * 404 because the row it would find is gone — not a 200 that deleted nothing.
   * Children, vectors and audio are later phases (#1393–#1395) and are not
   * stubbed here.
   */
  async remove(principal: Principal, id: string): Promise<{ deleted: true }> {
    const row = await this.access.require(principal, id);
    await this.prisma.note.delete({ where: { id: row.id } });
    return { deleted: true };
  }
}

/** The keyset predicate of one page: strictly older, or same instant and a smaller id. */
function cursorWhere(cursor: string | undefined): Prisma.NoteWhereInput {
  if (!cursor) return {};
  const at = cursor.lastIndexOf('|');
  const createdAt = at > 0 ? new Date(cursor.slice(0, at)) : null;
  const id = at > 0 ? cursor.slice(at + 1) : '';
  if (!createdAt || Number.isNaN(createdAt.getTime()) || !UUID_RE.test(id)) throw new BadRequestException();
  return { OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: id } }] };
}

function toInfo(row: NoteRow): NoteInfo {
  return {
    noteId: row.id,
    title: row.title,
    source: row.source as NoteSource,
    externalId: row.externalId,
    status: row.status as NoteStatus,
    stage: row.stage,
    error: row.error,
    occurredAt: row.occurredAt?.toISOString() ?? null,
    language: row.language,
    summary: row.summary,
    workspaceId: row.workspaceId,
    projectId: row.projectId,
    auditScope: auditScopeOf(row.auditScope),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** The detail carries the transcript; `locale` stays off the wire (docs/features/88). */
function toDetail(row: Note): NoteDetail {
  return { ...toInfo(row), transcript: transcriptOf(row.transcript) };
}

/**
 * The stored `audit_scope`, or null. Nothing in this phase writes it (#1409
 * does), so a shape that is not a `NoteAuditScope` is null rather than a guess:
 * a malformed row must not become a permission the auditor reads.
 */
function auditScopeOf(value: unknown): NoteAuditScope | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { mode, projectIds } = value as { mode?: unknown; projectIds?: unknown };
  if (mode !== 'all' && mode !== 'projects' && mode !== 'none') return null;
  if (projectIds !== undefined) {
    if (!Array.isArray(projectIds) || projectIds.some((id) => typeof id !== 'string')) return null;
    return { mode, projectIds: projectIds as string[] };
  }
  return { mode };
}

/** The stored transcript, or null; a row that is not a `NoteSegment[]` reads as no transcript, never as a partial one. */
function transcriptOf(value: unknown): NoteSegment[] | null {
  if (!Array.isArray(value)) return null;
  const segments: NoteSegment[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const { i, start, end, text, speaker } = item as Record<string, unknown>;
    if (typeof i !== 'number' || typeof start !== 'number' || typeof end !== 'number' || typeof text !== 'string') return null;
    if (speaker !== undefined && typeof speaker !== 'string') return null;
    segments.push({ i, start, end, text, ...(typeof speaker === 'string' ? { speaker } : {}) });
  }
  return segments;
}
