import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  Injectable,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, type Note } from '@prisma/client';
import {
  NOTE_FORMATS,
  noteExtensionFor,
  type NoteAudioInput,
  type NoteAudioResponse,
  type NoteAuditInfo,
  type NoteAuditScope,
  type CreateNoteResponse,
  type NoteDetail,
  type NoteDetailResponse,
  type NoteInfo,
  type NoteListResponse,
  type NoteParticipant,
  type NoteSegment,
  type NoteSource,
  type NoteStatus,
  type NoteUpload,
} from '@knowledge/contracts';
import { PrismaService } from '../prisma/prisma.service.js';
import type { Env } from '../config/env.js';
import type { Principal } from '../auth/principal.js';
import { AccessService } from '../auth/access.service.js';
import { formatBytes } from '../common/format-bytes.js';
import { createMasker } from '../common/mask.js';
import { storedParticipants, type ParticipantInput, type ParticipantRow } from '../common/participants.js';
import { assertSafeExternalUrl } from '../common/safe-url.js';
import { memberNames, readSpeakerMatches, resolveSpeakers, speakerLabels, speakerRoster, type SpeakerThresholds } from '../common/speakers.js';
import { t } from '../i18n/t.js';
import { asLocale } from '../i18n/locale.js';
import { canSeeProject } from '../permissions/access-scope.js';
import { PermissionService } from '../permissions/permission.service.js';
import { StorageService } from '../storage/storage.service.js';
import { NoteAccessService } from './note-access.service.js';
import { NoteSettingsService } from './note-settings.service.js';
import { auditModeFor } from './note-audit.scope.js';
import { assertAudioMinutes, assertAuditRuns, assertNotesPerDay, readNoteQuotaLimits, type NoteQuotaDeps } from './note-quota.js';
import { attachProjectNames } from './note-project-names.js';
import { auditInfoOf, readNoteReadings } from './note-readings.js';
import { NoteIndexWriter } from './note-index.writer.js';
import { transcriptOf } from './note-transcript.js';
import { extractMentionedReferences, resolveMentionedReferences } from './note-references.js';
import { replaceMentionedReferences } from './note-references.writer.js';
import { AUDIT_LEASE_MS, NOTE_AUDIT_JOB, noteContentTypeOf } from './notes.constants.js';
import { NotesProducer } from './notes.producer.js';
import { assertWorkspaceAllowed, filedWorkspace, noteFilterFor, noteScopeFor, pinOf } from './note-scope.js';
import type { CreateNoteDto, ListNotesQueryDto, NoteAuditScopeDto, UpdateNoteDto } from './dto/notes.dto.js';

/** A row as the list reads it: every column but the transcript. */
type NoteRow = Omit<Note, 'transcript'>;

/** `<ISO createdAt>|<uuid>`, the list's opaque keyset cursor. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * `(owner, source, externalId)` already names a note (#1473). The REST create
 * answers 409; the signed ingest route recognizes exactly this class and
 * answers the replay with the note the first delivery wrote. Its own class, so
 * a conflict another writer grows later is never mistaken for a replay.
 */
export class NoteExternalIdTakenException extends ConflictException {
  constructor() {
    super(t('error.note.externalIdExists'));
  }
}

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
  private readonly logger = new Logger(NotesService.name);
  private readonly maxBytes: number;
  private readonly maxMinutes: number;
  /** The owner's three buckets (#1504): the count is over the rows themselves. */
  private readonly quota: NoteQuotaDeps;
  /** `WEB_BASE_URL` without its trailing slashes: a finding's link is joined to it. */
  private readonly webBaseUrl: string;
  /** The two `SPEAKER_AUTO_*` lines, read once: `resolveSpeakers` stays pure. */
  private readonly speakerThresholds: SpeakerThresholds;

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: NoteAccessService,
    private readonly settings: NoteSettingsService,
    private readonly roles: AccessService,
    private readonly permissions: PermissionService,
    private readonly storage: StorageService,
    private readonly producer: NotesProducer,
    config: ConfigService<Env, true>,
    private readonly indexer: NoteIndexWriter,
  ) {
    // The memo block's ceilings, reused: one speech pipeline, one ceiling
    // (docs/features/88 § Operations).
    this.maxBytes = config.get('MEMO_MAX_BYTES', { infer: true });
    this.maxMinutes = config.get('MEMO_MAX_MINUTES', { infer: true });
    this.quota = { prisma, limits: readNoteQuotaLimits(config) };
    // Stored trimmed rather than trimmed per finding: one join, one shape.
    this.webBaseUrl = config.get('WEB_BASE_URL', { infer: true }).replace(/\/+$/, '');
    this.speakerThresholds = {
      auto: config.get('SPEAKER_AUTO_THRESHOLD', { infer: true }),
      margin: config.get('SPEAKER_AUTO_MARGIN', { infer: true }),
    };
  }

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
   * The principal a signed delivery acts as (#1473): the key's owner, with the
   * language their account stored — a webhook has no `Accept-Language` to ask,
   * and the note's `locale` is frozen from the principal. `principalFor`
   * refuses a disabled person; whether notes exist for them at all is still
   * `assertEnabled`'s to answer, so a switched-off owner meets the same bare
   * 404 a person does.
   */
  async ownerPrincipal(ownerId: string): Promise<Principal> {
    const owner = await this.prisma.user.findUnique({ where: { id: ownerId }, select: { locale: true } });
    return this.roles.principalFor(ownerId, asLocale(owner?.locale));
  }

  /**
   * The note a replayed delivery already wrote (#1473), or null. Owner-scoped
   * by the same predicate every read uses; a row deleted between the conflict
   * and this read is an honest null, and the caller rethrows the conflict.
   */
  async findByExternalId(principal: Principal, source: string, externalId: string): Promise<string | null> {
    const row = await this.prisma.note.findFirst({
      where: { ...noteFilterFor(noteScopeFor(principal)), source, externalId },
      select: { id: true },
    });
    return row?.id ?? null;
  }

  /**
   * Create a note in one write, from exactly one source.
   *
   * A **transcript create** is `manual` (or the caller's own `source`, #1473),
   * with the caller's language frozen into `locale`, and it answers `ready` —
   * but it is inserted `indexing`, and the
   * flip follows the note's own index in the same call (#1395). The vectors are
   * an enhancement: the lexical leg needs nothing but the stored transcript, so
   * a failed embed is logged and the note still becomes `ready`. A row stranded
   * in `indexing` is a crashed process, which phase 8's observability owns. The
   * text is masked here, before the row exists — one masker
   * over the segments in order, so a value said twice keeps one placeholder and
   * nothing raw ever reaches the DB or the response. Speaker labels are not
   * masked: they are labels, not speech. The transcript's mentions are then
   * extracted from that masked text and resolved against the pages the caller
   * can open (#1446), and the note's insert and its `note_references` rows are
   * one transaction: a note whose transcript names a page but carries no
   * reference is a note whose mentions nobody wrote. It answers `{ note }` and
   * no `upload`.
   *
   * An **audio create** reserves a recording instead: `source: 'audio'` (or
   * the caller's own `source`, #1473), `status: 'draft'`, no transcript, and
   * the answer carries the presigned PUT.
   * The format, the claimed size and the claimed length are refused up front —
   * a two-hour file told it is the wrong type once it has finished uploading is
   * the rudest thing a form can do. The row is written first and its key second,
   * because a note's key carries the id the insert mints. `language` is not
   * written: it is the transcript's own, and 2.3's probe decides it.
   *
   * A **recording link** create is the audio shape without a reservation: the
   * row starts `draft` with no key, and one `NoteJob` carries the `https` URL
   * for the worker to fetch while the note is still draft (#1427). The link's
   * refusals — `urlInvalid`, `urlNotHttps`, `urlUnresolved`, `urlPrivate` — are
   * answered here, synchronously, before any workspace is read or a byte is
   * fetched. The URL lives only in the job's payload and is never a column: the
   * processor replaces it on success and clears it on failure, so a link
   * outlives nothing but the attempt that used it.
   *
   * A body naming more than one source is refused (400 `oneSource`):
   * `@ValidateIf` can skip a rule but never forbid a second one, and a DTO that
   * silently preferred one would be the bug this path is least able to see
   * later.
   *
   * A pinned key files the note to its workspace when the DTO names none, and
   * naming another workspace is a 403 rather than a rewrite. Naming a
   * workspace at all is a claim the caller can read it, so it takes
   * `requireReadableWorkspace` (docs/features/88 § Refs): the reference must
   * point somewhere the person can open, or it is a workspace id leaking into
   * their own data.
   *
   * A named project is accepted only when readable now (#1408 deferred this
   * check here), and it files the note where the project lives: naming a
   * project in a different workspace from the one the body names is the same
   * 400 the PATCH answers, so a create cannot produce the incoherent
   * `(workspace_id, project_id)` pair either. Filing grants nothing: the row
   * belongs to `ownerId` alone.
   *
   * An ingestion caller may name its own `source` and `externalId` (#1473):
   * both are written as given, and their unique index is the ingestion key — a
   * second note for the same source record is a 409
   * (`NoteExternalIdTakenException`), which the signed route turns into the
   * replay answer. An absent source is derived exactly as before: a transcript
   * is `manual`, a reservation or a link is `audio`.
   *
   * `participants` and `auditScope` (#1474) are this DTO's fields on purpose:
   * the signed route hands its own DTO to this create, so a field validated only
   * in the ingest DTO would have no writer. Both are written by all three
   * branches, before any row: an empty participant list stores SQL NULL, and the
   * scope goes through the PATCH's `normalizeAuditScope`, so `{ mode: 'none' }`
   * is kept and a later re-audit refuses the note.
   *
   * **The owner's quota is read before any branch writes** (#1504): every create
   * counts against the rolling day's notes, and one that carries a recording
   * against the rolling month's minutes as well. A refusal is a 429 that leaves
   * no note row, no reserved object and no job — the one place all four create
   * doors (REST, MCP, the signed ingest and the provider adapters) pass through,
   * so no door can bill past a cap the others honour.
   */
  async create(principal: Principal, dto: CreateNoteDto): Promise<CreateNoteResponse> {
    // Exactly one source, counted over three: `@ValidateIf` can skip a rule but
    // never forbid a second one, and it cannot tell a JSON `null` from an absent
    // field, so the DTO alone would let `{ title, audio: null }` write an empty
    // transcript.
    const sources = Number(Boolean(dto.transcript)) + Number(Boolean(dto.audio)) + Number(Boolean(dto.audioUrl));
    if (sources !== 1) throw new BadRequestException(t('error.note.oneSource'));
    // The audio's own refusals come before the refs, as a memo's do: the file's
    // name is the caller's, and a format or a length the pipeline cannot take is
    // answered without reading a workspace.
    const audioExt = dto.audio ? this.acceptedAudio(dto.audio) : null;
    const audioUrl = dto.audioUrl ?? null;
    // A link is a source refusal too, and the earliest one: the guard judges the
    // scheme and then every address the name resolves to, so a private target
    // never reaches a fetch, a row or a job.
    if (audioUrl) await this.assertRecordingUrl(audioUrl);
    const pin = pinOf(principal);
    if (dto.workspaceId) await this.requireReadableWorkspace(principal, dto.workspaceId);
    const project = dto.projectId ? await this.requireReadableProject(principal, dto.projectId) : null;
    if (project && dto.workspaceId && dto.workspaceId !== project.workspaceId) {
      throw new BadRequestException(t('error.project.notFound', { id: project.id }));
    }
    // #1474: both refusals happen before any branch writes. An empty list is no
    // list, so it stores NULL rather than `[]`; the scope is the PATCH's own
    // normalization, so the two writers cannot disagree about what is stored.
    const participants = dto.participants?.length ? dto.participants.map((person) => ({ name: person.name })) : null;
    const auditScope = dto.auditScope ? await this.normalizeAuditScope(principal, dto.auditScope) : null;
    const sourceFields: Pick<Prisma.NoteUncheckedCreateInput, 'participants' | 'auditScope'> = {
      ...(participants ? { participants: participants as unknown as Prisma.InputJsonValue } : {}),
      ...(auditScope ? { auditScope: auditScope as unknown as Prisma.InputJsonValue } : {}),
    };
    // #1504: the bucket comes after the request's own refusals — one refused on
    // its shape must not read as a quota answer — and before any branch writes,
    // so a 429 leaves no row, no object and no job. Notes/day counts every
    // create; the audio month only one that carries a recording, and the length
    // it declares is the projection its actual length will later replace.
    await assertNotesPerDay(this.quota, principal.userId);
    if (dto.audio || audioUrl) await assertAudioMinutes(this.quota, principal.userId, dto.audio?.durationSeconds ?? 0);
    if (dto.audio && audioExt) {
      const row = await this.insertNote(this.prisma, {
        ownerId: principal.userId,
        source: dto.source ?? 'audio',
        externalId: dto.externalId ?? null,
        status: 'draft',
        locale: principal.savedLocale ?? principal.locale,
        title: dto.title.trim(),
        // Placeholder: the key needs the id the insert just minted.
        audioKey: '',
        ...(dto.occurredAt ? { occurredAt: new Date(dto.occurredAt) } : {}),
        ...(project ? { projectId: project.id } : {}),
        workspaceId: project?.workspaceId ?? filedWorkspace(pin, dto.workspaceId),
        ...sourceFields,
      });
      const audioKey = this.storage.noteObjectKey(principal.userId, row.id, `source${audioExt}`);
      const updated = await this.prisma.note.update({ where: { id: row.id }, data: { audioKey } });
      return {
        note: await this.detail(updated),
        upload: await this.uploadFor(audioKey, noteContentTypeOf(audioExt), dto.audio.sizeBytes),
      };
    }
    if (audioUrl) {
      // One transaction: a note moved to work the outbox cannot see would be a
      // draft nothing ever fetches, and the relay re-sends from the job row, so
      // the link must be there. The enqueue follows the commit (finalize's
      // shape); a lost one is the relay's problem.
      const { note, job } = await this.prisma.$transaction(async (tx) => {
        const created = await this.insertNote(tx, {
          ownerId: principal.userId,
          source: dto.source ?? 'audio',
          externalId: dto.externalId ?? null,
          status: 'draft',
          locale: principal.savedLocale ?? principal.locale,
          title: dto.title.trim(),
          ...(dto.occurredAt ? { occurredAt: new Date(dto.occurredAt) } : {}),
          ...(project ? { projectId: project.id } : {}),
          workspaceId: project?.workspaceId ?? filedWorkspace(pin, dto.workspaceId),
          ...sourceFields,
        });
        const jobRow = await tx.noteJob.create({
          data: { noteId: created.id, type: 'transcribe', payload: { audioUrl } },
        });
        return { note: created, job: jobRow };
      });
      await this.producer.enqueue(job.id, note.id);
      return { note: await this.detail(note) };
    }
    const mask = createMasker();
    const transcript: NoteSegment[] = (dto.transcript ?? []).map((segment) => ({
      i: segment.i,
      start: segment.start,
      end: segment.end,
      text: mask(segment.text),
      ...(segment.speaker !== undefined ? { speaker: segment.speaker } : {}),
    }));
    // Extracted and resolved before the write: the membership and page reads
    // that decide a page are not part of the note's insert transaction, and a
    // transcript with no mention costs no read at all.
    const references = await resolveMentionedReferences(
      this.prisma,
      this.permissions,
      principal,
      extractMentionedReferences(transcript),
    );
    const row = await this.prisma.$transaction(async (tx) => {
      const created = await this.insertNote(tx, {
        ownerId: principal.userId,
        source: dto.source ?? 'manual',
        externalId: dto.externalId ?? null,
        // #1395: the note is searchable once its chunks exist; the flip to
        // `ready` follows the index attempt, whatever its outcome.
        status: 'indexing',
        locale: principal.savedLocale ?? principal.locale,
        title: dto.title.trim(),
        transcript: transcript as unknown as Prisma.InputJsonValue,
        ...(dto.occurredAt ? { occurredAt: new Date(dto.occurredAt) } : {}),
        ...(dto.language ? { language: dto.language } : {}),
        ...(project ? { projectId: project.id } : {}),
        workspaceId: project?.workspaceId ?? filedWorkspace(pin, dto.workspaceId),
        ...sourceFields,
      });
      // The transcript and the mentions it names are one write set.
      await replaceMentionedReferences(tx, created.id, references);
      return created;
    });
    // In this call, never a job (#1395): a plain `note.update` is enough
    // because no other settle can be racing a row this request just inserted.
    await this.index(row.id);
    const flipped = await this.prisma.note.update({ where: { id: row.id }, data: { status: 'ready' } });
    return { note: await this.detail(flipped) };
  }

  /**
   * Reserve the audio again for a note still in `draft`: the file was the wrong
   * one, or the upload was refused, and the note is the person's record to keep
   * (the memo deletes its row instead, because a memo is an upload in
   * progress).
   *
   * Only a `draft` may be re-reserved — checked on read and again on the write,
   * so a finalize that committed while this request was in flight cannot have
   * its key swapped under a queued job. The same three ceilings decide before a
   * URL is handed out. An extension that changed rewrites the key and then
   * purges every version of the old object, after the row names the new key: a
   * purge that ran first would leave the note pointing at bytes that are gone,
   * and an ordinary delete on the versioned bucket would leave the replaced
   * recording unreachable by any key the row names. Nothing writes
   * `contentType` here — that is the finalize's to write, from the format the
   * final key names.
   */
  async reserveAudio(principal: Principal, id: string, audio: NoteAudioInput): Promise<NoteAudioResponse> {
    const row = await this.access.require(principal, id);
    if (row.status !== 'draft') throw new ConflictException(t('error.note.alreadyUploaded'));
    const ext = this.acceptedAudio(audio);
    // #1504: re-reserving spends the same audio month as a create, and the
    // declared length is the only projection there is until the worker probes
    // the file. The refusals above cost nothing; this one still precedes the
    // key rewrite and the presigned PUT.
    await assertAudioMinutes(this.quota, principal.userId, audio.durationSeconds ?? 0);
    const audioKey = this.storage.noteObjectKey(principal.userId, row.id, `source${ext}`);
    if (row.audioKey !== audioKey) {
      const claimed = await this.prisma.note.updateMany({ where: { id: row.id, status: 'draft' }, data: { audioKey } });
      if (claimed.count === 0) throw new ConflictException(t('error.note.alreadyUploaded'));
      if (row.audioKey) await this.storage.purgeObjectVersions(row.audioKey).catch(() => undefined);
    }
    const updated = row.audioKey === audioKey ? row : { ...row, audioKey };
    return {
      note: await this.detail(updated),
      upload: await this.uploadFor(audioKey, noteContentTypeOf(ext), audio.sizeBytes),
    };
  }

  /**
   * Step 2 of the reservation: the bytes are up. The size is re-read from the
   * bucket rather than trusted — a presigned PUT is a capability, and one that
   * checks only the claimed size checks nothing — and the stored content type is
   * the format's own, never the client's claim.
   *
   * The status move and the outbox row are one transaction: a note moved to
   * `transcribing` without its `NoteJob` is work nobody will ever pick up, and
   * the move is guarded on `draft`, so a double finalize queues once and answers
   * 409. The enqueue happens after the commit, so a rollback never leaves a job
   * for an unmoved note; a lost enqueue is the outbox relay's problem in 2.3.
   *
   * An object over `MEMO_MAX_BYTES` is deleted and the note **stays `draft`** —
   * deliberately not the memo's answer. A memo row is a failed upload and goes
   * with it; a note is the person's record, with a title and a filing, and
   * `POST /:id/audio` exists to reserve a smaller file.
   */
  async finalizeAudio(principal: Principal, id: string): Promise<NoteDetailResponse> {
    const row = await this.access.require(principal, id);
    if (row.status !== 'draft') throw new ConflictException(t('error.note.alreadyUploaded'));
    // A note whose key was never written has no object: the same answer as an
    // upload that never arrived.
    if (!row.audioKey) throw new BadRequestException(t('error.note.uploadMissing'));
    const head = await this.storage.headObject(row.audioKey);
    if (!head) throw new BadRequestException(t('error.note.uploadMissing'));
    if (head.contentLength > this.maxBytes) {
      await this.storage.deleteObject(row.audioKey).catch(() => undefined);
      throw new PayloadTooLargeException(
        t('error.note.tooLarge', { size: formatBytes(head.contentLength), limit: formatBytes(this.maxBytes) }),
      );
    }
    const contentType = noteContentTypeOf(extensionOfKey(row.audioKey));
    const job = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.note.updateMany({
        where: { id: row.id, status: 'draft' },
        data: { status: 'transcribing', sizeBytes: head.contentLength, contentType },
      });
      if (claimed.count === 0) throw new ConflictException(t('error.note.alreadyUploaded'));
      return tx.noteJob.create({ data: { noteId: row.id, type: 'transcribe' } });
    });
    await this.producer.enqueue(job.id, row.id);
    return { note: await this.detail({ ...row, status: 'transcribing', sizeBytes: head.contentLength, contentType }) };
  }

  /**
   * Resume a transcription that failed at `transcribing` (#1427). Only that
   * state is retryable: a ready note, a draft and a note whose link could not
   * be fetched all answer 409, because none of them has bytes a second attempt
   * could read — the fetch failure keeps `stage: 'fetching'` precisely so that
   * refusal is honest (the link was never stored).
   *
   * A note whose bytes are gone is a 400 `audioMissing`: its object was purged
   * by retention (the key stays on the row after a purge, on purpose, so the
   * delete path never has to guess it) or never landed, so a job would fail on
   * the same fact and the person would learn nothing from the retry.
   *
   * The move and the new `NoteJob` are one transaction, and the move is guarded
   * on `failed` + `transcribing`, so two retries queue once and the second is a
   * 409. The enqueue follows the commit; a lost one is the outbox relay's.
   * Nothing writes a transcript here — the processor's settle guard (`status:
   * 'transcribing'`) is what keeps a retry from painting over a note settled in
   * flight.
   */
  async retry(principal: Principal, id: string): Promise<NoteDetailResponse> {
    const row = await this.access.require(principal, id);
    if (row.status !== 'failed' || row.stage !== 'transcribing') {
      throw new ConflictException(t('error.note.notRetryable'));
    }
    if (!row.audioKey || row.audioPurgedAt) throw new BadRequestException(t('error.note.audioMissing'));
    const job = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.note.updateMany({
        where: { id: row.id, status: 'failed', stage: 'transcribing' },
        data: { status: 'transcribing', stage: null, error: null },
      });
      if (claimed.count === 0) throw new ConflictException(t('error.note.notRetryable'));
      return tx.noteJob.create({ data: { noteId: row.id, type: 'transcribe' } });
    });
    await this.producer.enqueue(job.id, row.id);
    return { note: await this.detail({ ...row, status: 'transcribing', stage: null, error: null }) };
  }

  /**
   * Queue the auditor again (#1438, docs/features/88 § Auth `re-audit` and
   * § Cross-workspace audit). Only a `ready` note can be audited: a draft has
   * no transcript, a note still transcribing will be audited by its own
   * settle, and a failed one has nothing to read.
   *
   * **A pinned key is refused** (403 `apiKeyWorkspace`) before the note is
   * read. An audit reads every workspace the owner can open, and `GET
   * /v1/notes/:id` shows its findings, so a key minted for W could read W2's
   * page titles and quotes through a job started from W — a scope escape by
   * proxy. This is the one verb a personal key has and a pinned one does not.
   *
   * **A note whose audit scope is `none` is refused** (409
   * `error.note.auditDisabled`), read by `auditModeFor` — the spender's parse,
   * fail-closed, so a row nobody can parse is refused too. The ADR says such a
   * note is never audited; the shipped route answered 200 and queued a job that
   * read nothing, which #1448 corrects here, in the service, so REST and MCP
   * cannot drift. The owner check precedes it: a stranger's note with a `none`
   * scope is still the bare 404, never a 409 that confirms the note exists.
   *
   * The lease and the job commit together, so a request that answers 200 has a
   * job a relay can find, and a second request inside `AUDIT_LEASE_MS` is a
   * 409 rather than a second pass over the same note. An older lease is
   * retakeable on purpose: a worker that died mid-fan-out leaves one behind,
   * and nothing else would ever clear it.
   *
   * **A spent audit budget is a 429** (#1504, `note-quota-audit`) with
   * `retryAfterSec`: a re-audit is the one path that may not be truncated,
   * because the person asked for it — a pass would run over fewer workspaces
   * and report a partial answer as if it were the whole one. A create is not
   * refused by this bucket; its automatic pass is truncated instead.
   *
   * Nothing on the wire changes: the answer is the note as it was; the audit's
   * own state is `auditInfo`'s (#1448).
   */
  async reaudit(principal: Principal, id: string): Promise<NoteDetailResponse> {
    const pin = pinOf(principal);
    if (pin) throw new ForbiddenException(t('error.auth.apiKeyWorkspace', { workspaceId: pin }));
    const row = await this.access.require(principal, id);
    if (row.status !== 'ready') throw new ConflictException(t('error.note.notAuditable'));
    if (auditModeFor(row.auditScope) === 'none') throw new ConflictException(t('error.note.auditDisabled'));
    // #1504: the owner's rolling day of auditor runs. It sits after the note's
    // own refusals (a stranger's id is still the bare 404) and before the lease,
    // so a spent budget answers 429 and queues no job. Here, not in the
    // controller: `knowledge_reaudit_note` calls this same method, and a check
    // on the route would leave the tool unbounded.
    await assertAuditRuns(this.quota, principal.userId);
    const now = new Date();
    const queued = await this.prisma.$transaction((tx) => claimAudit(tx, row.id, now));
    if (!queued.jobId) throw new ConflictException(t('error.note.auditRunning'));
    await this.producer.enqueue(queued.jobId, row.id, NOTE_AUDIT_JOB);
    return { note: await this.detail(row) };
  }

  /**
   * The audit a just-created ingestion note owns (#1474): `reaudit`'s claim and
   * enqueue without its principal checks — the caller has already asserted the
   * owner's own switch, and the row was written for them a moment ago — and with
   * the lease and the job row committed together, as `claimAudit` writes them.
   *
   * A lost claim means a live lease of {@link AUDIT_LEASE_MS} is already on the
   * note, so nothing is enqueued: the note is being audited, and a second pass
   * would only double the spend. A failed enqueue is deliberately not caught —
   * the `queued` row stays, and `NotesOutboxSweeper` re-sends it after a minute,
   * so the request may answer 500 while the work is still owned by the outbox.
   */
  async claimIngestAudit(noteId: string): Promise<void> {
    const queued = await this.prisma.$transaction((tx) => claimAudit(tx, noteId, new Date()));
    if (!queued.jobId) return;
    await this.producer.enqueue(queued.jobId, noteId, NOTE_AUDIT_JOB);
  }

  /**
   * The audit block of one note, for a caller who has just queued a pass
   * (#1448, `knowledge_reaudit_note`): `require` + `auditInfoOf`, the same
   * status derivation `GET /v1/notes/:id` reports, and nothing else.
   *
   * Deliberately not `get`: an acknowledgement must not pay the references,
   * findings and per-workspace scope reads a detail costs, and after a claim it
   * answers `{ status: 'running', auditedAt: <previous>, skipped: <previous> }`
   * — the queue's truth, honestly.
   */
  async auditInfo(principal: Principal, id: string): Promise<NoteAuditInfo> {
    const row = await this.access.require(principal, id);
    return auditInfoOf(this.prisma, row);
  }

  /**
   * A short-lived read URL: `<audio>` cannot send an Authorization header. A
   * note with no key, or one whose bytes were purged by retention, answers 410
   * rather than 404 — the note is confirmed, its recording is not. The type
   * served is the format's own, never the client's claim.
   */
  async audioUrl(principal: Principal, id: string): Promise<string> {
    const row = await this.access.require(principal, id);
    if (!row.audioKey || row.audioPurgedAt) throw new GoneException(t('error.note.audioGone'));
    return this.storage.presignGet(row.audioKey, {
      filename: `${row.title}${extensionOfKey(row.audioKey)}`,
      contentType: row.contentType ?? noteContentTypeOf(extensionOfKey(row.audioKey)),
      disposition: 'inline',
    });
  }

  /**
   * The owner's library, newest first, cursor-paged. The list never selects the
   * transcript — a page of notes is a list, not a read — and `summary` is
   * selected: it is null until the auditor writes it (#1394).
   *
   * `unfiled` narrows to the notes filed nowhere (`workspaceId: null`), and it
   * **contradicts** a filing filter: a note cannot be filed nowhere and to a
   * named workspace or project at once, so naming both is a 400
   * (`error.note.unfiledConflict`) rather than a silent preference of one.
   *
   * Under a pinned key `unfiled` composes to an **empty page**, answered before
   * the query: `where.workspaceId = null` written after `noteFilterFor(scope)`
   * would overwrite the pin, and that is the one way this filter could become a
   * scope escape. A pin sees only its workspace, so “unfiled” within it is
   * genuinely nothing — not an error, and never a wider read.
   *
   * Each row carries its project's name when the caller may still open it
   * (`attachProjectNames`); the row's own refs are unchanged.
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
    const unfiled = query.unfiled === true;
    if (unfiled && (query.workspaceId !== undefined || query.projectId !== undefined)) {
      throw new BadRequestException(t('error.note.unfiledConflict'));
    }
    // Before the query, because a pin plus `workspaceId: null` is a contradiction
    // the `where` cannot express without dropping one of the two predicates.
    if (unfiled && scope.workspaces) return { notes: [], nextCursor: null };
    const where: Prisma.NoteWhereInput = {
      ...noteFilterFor(scope),
      // A pinned key naming its own pin is already the scope's filter; adding it
      // again would only overwrite the scope entry, never widen it.
      ...(query.workspaceId && !scope.workspaces ? { workspaceId: query.workspaceId } : {}),
      ...(query.projectId ? { projectId: query.projectId } : {}),
      ...(unfiled ? { workspaceId: null } : {}),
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
      notes: await attachProjectNames(this.prisma, principal, page.map(toInfo)),
      nextCursor: rows.length > limit && last ? `${last.createdAt.toISOString()}|${last.id}` : null,
    };
  }

  /**
   * The note with its transcript, for its owner only; anyone else gets
   * `require`'s bare 404. The detail also carries the references as stored, the
   * findings grouped by workspace and the audit block (#1439) — the only route
   * that fills the three, because a create, a patch and a re-audit answer the
   * note as it was written.
   *
   * Every finding is re-authorized here, against one scope per workspace for
   * this request (`note-readings.ts`): a page the owner can no longer open
   * reads `withheld` with no id, title, quote or link, and a scope that refuses
   * the workspace outright (they left it) withholds that workspace's findings
   * instead of failing the note.
   */
  async get(principal: Principal, id: string): Promise<NoteDetailResponse> {
    const row = await this.access.require(principal, id);
    const readings = await readNoteReadings(
      { prisma: this.prisma, permissions: this.permissions, webBaseUrl: this.webBaseUrl },
      principal,
      row,
    );
    return { note: { ...(await this.detail(row)), ...readings } };
  }

  /**
   * Rename, file or unfile a note, and store its audit narrow (#1390 § Route
   * sketch). Another owner's id never reaches here: `require` 404s first, and a
   * pinned key can only patch a note filed to its workspace.
   *
   * The two refs stay coherent: `projectId` is null or a project inside
   * `workspaceId`. Filing a project sets the workspace to the project's;
   * moving the workspace drops a project that no longer belongs; unfiling the
   * workspace (`workspaceId: null`) drops the project too, because a project
   * reference without its workspace cannot be read by a pinned key and breaks
   * the teardown's `reference` rule, which nulls both. A body naming both
   * incompatibly is a 400 `error.project.notFound` — filing must not confirm a
   * project the caller cannot open there. `projectId: null` clears the project
   * only; the workspace filing stays.
   *
   * A pinned key's explicit `null` is honoured rather than rewritten — the pin
   * is a scope, not a default — while naming another workspace is a 403. Only
   * what changed is written, and a patch that changes nothing answers the row
   * as it is without a write (so `updatedAt` does not move for nothing).
   */
  async patch(principal: Principal, id: string, dto: UpdateNoteDto): Promise<NoteDetailResponse> {
    const row = await this.access.require(principal, id);
    const data: Prisma.NoteUpdateInput = {};
    if (dto.title !== undefined) {
      const title = dto.title.trim();
      if (title !== row.title) data.title = title;
    }

    let workspaceId = row.workspaceId;
    let projectId = row.projectId;
    if (dto.workspaceId !== undefined) {
      if (dto.workspaceId === null) {
        workspaceId = null;
        projectId = null;
      } else {
        await this.requireReadableWorkspace(principal, dto.workspaceId);
        workspaceId = dto.workspaceId;
        if (projectId !== null) {
          // A project filed in another workspace (or since deleted) does not
          // follow the move: keeping it would leave `(workspace_id, project_id)`
          // incoherent, and a pinned key could not resolve it.
          const filed = await this.prisma.project.findUnique({ where: { id: projectId }, select: { workspaceId: true } });
          if (filed?.workspaceId !== workspaceId) projectId = null;
        }
      }
    }
    if (dto.projectId !== undefined) {
      if (dto.projectId === null) {
        projectId = null;
      } else {
        const project = await this.requireReadableProject(principal, dto.projectId);
        // Both fields named, and the project does not live in the workspace the
        // body asked for: that project does not exist there. A `workspaceId:
        // null` is not a contradiction — the project is the specific
        // instruction and wins.
        if (dto.workspaceId && dto.workspaceId !== project.workspaceId) {
          throw new BadRequestException(t('error.project.notFound', { id: dto.projectId }));
        }
        workspaceId = project.workspaceId;
        projectId = project.id;
      }
    }
    if (workspaceId !== row.workspaceId) data.workspaceId = workspaceId;
    if (projectId !== row.projectId) data.projectId = projectId;

    if (dto.auditScope !== undefined) {
      const scope = dto.auditScope === null ? null : await this.normalizeAuditScope(principal, dto.auditScope);
      if (!sameAuditScope(scope, auditScopeOf(row.auditScope))) {
        // A nullable JSON column refuses a plain `null`; `DbNull` is SQL NULL,
        // which the ADR reads as `all` (the assistant-threads precedent).
        data.auditScope = scope === null ? Prisma.DbNull : (scope as unknown as Prisma.InputJsonValue);
      }
    }

    if (Object.keys(data).length === 0) return { note: await this.detail(row) };
    const updated = await this.prisma.note.update({ where: { id: row.id }, data });
    return { note: await this.detail(updated) };
  }

  /**
   * The owner states the note's whole roster (#1551, docs/features/89 §
   * Participants). `PUT` replaces the list — `[]` clears it — so a metadata
   * adapter merges in its own session rather than rewriting through a
   * read-modify-write. An address that is a verified `users.email` of a member
   * of the note's workspace becomes `userId`; an unfiled note maps nobody,
   * because there is no workspace to ask. The answer is the read, not the
   * request: `external` is derived there and a link this workspace no longer
   * holds is dropped, so the write cannot make a stale link true.
   *
   * Nothing else is written: no `speaker_matches`, no transcript, no `source`.
   * Phase 3 owns the note's voice rung, and a participant is detail — it never
   * grants access to the note.
   */
  async saveParticipants(principal: Principal, id: string, list: readonly ParticipantInput[]): Promise<NoteDetailResponse> {
    const row = await this.access.require(principal, id);
    const stored = await storedParticipants(this.prisma, { workspaceId: row.workspaceId, list, source: 'manual' });
    const updated = await this.prisma.note.update({
      where: { id: row.id },
      // An empty list is no list: the column is nullable JSONB, so it clears to
      // SQL NULL (`DbNull`, never `JsonNull`, which would store a JSON null).
      data: { participants: stored.length ? (stored as unknown as Prisma.InputJsonValue) : Prisma.DbNull },
    });
    return { note: await this.detail(updated) };
  }

  /**
   * Delete the note and everything the row owns (#1427, docs/features/88
   * § Deletion 4): its `NoteJob` rows, the `NoteFinding`s whose quotes its audit
   * copied and the `NoteReference`s its transcript named, then the row —
   * children before the parent, in one transaction. None of them carries an FK
   * (house policy), so nothing else would ever delete them with it, and a
   * deleted note would leave its findings' verbatim quotes of pages behind for
   * good. The purge follows the commit. A purge that ran first and then failed
   * would leave a live row pointing at bytes nobody can read; a delete first
   * can at worst leave versions no row names, and those are logged. A failed
   * purge is therefore not thrown: the caller's delete did happen.
   *
   * `purgeObjectVersions`, never `deleteObject`: on the versioned bucket a
   * plain delete is a marker, and the recording would stay readable to anyone
   * holding an old version id.
   *
   * The note's vectors are removed here, after the row (#1395) — an orphan is
   * unreachable through PG's final say, so the delete must not fail over the
   * store.
   */
  async remove(principal: Principal, id: string): Promise<{ deleted: true }> {
    const row = await this.access.require(principal, id);
    await this.prisma.$transaction(async (tx) => {
      await tx.noteFinding.deleteMany({ where: { noteId: row.id } });
      await tx.noteReference.deleteMany({ where: { noteId: row.id } });
      await tx.noteJob.deleteMany({ where: { noteId: row.id } });
      await tx.note.delete({ where: { id: row.id } });
    });
    // The vectors follow the row (#1395). Best-effort on purpose: an orphan is
    // unreachable through PG's final say, so a store that is down must not keep
    // the person's own note alive — the failure is logged, and the delete stands.
    await this.indexer.deleteNote(row.id).catch((error: unknown) =>
      this.logger.warn(`note ${row.id}: vector delete failed: ${(error as Error)?.message ?? String(error)}`),
    );
    if (row.audioKey) {
      await this.storage.purgeObjectVersions(row.audioKey).catch((error: unknown) =>
        this.logger.warn(`note ${row.id}: audio purge failed: ${(error as Error).message}`),
      );
    }
    return { deleted: true };
  }

  /**
   * The detail every detail-shaped answer returns (#1551, #1573): `toDetail`'s
   * base fields plus the stored roster with its live membership re-check, and
   * the speaker rows with their machine answers. Async because both reads are
   * queries, so `toDetail` stays the pure base mapping and no synchronous caller
   * can set `participants` afterwards.
   */
  private async detail(row: Note): Promise<NoteDetail> {
    const [participants, speakers] = await Promise.all([this.readParticipants(row), this.readSpeakers(row)]);
    return { ...toDetail(row), participants, ...speakers };
  }

  /**
   * The speaker rows and their machine answers (#1573, docs/features/89 §
   * Matches). A note has no choices and no project memory, so `chosen` is `{}`
   * and `earlier` is `[]`; `resolveSpeakers` still applies the one precedence.
   * `matches` is filtered to current members exactly as the memo read does, the
   * roster (#1576) is read from `row.participants` against that same map — one
   * membership query, not `readParticipants`' second one — and an unfiled note
   * (no workspace) resolves nobody without a membership query.
   */
  private async readSpeakers(row: Note): Promise<Pick<NoteDetail, 'speakers' | 'matches'>> {
    const labels = speakerLabels(transcriptOf(row.transcript) ?? []);
    const stored = readSpeakerMatches(row.speakerMatches);
    if (!labels.length || !stored.length) return { speakers: [], matches: [] };
    const members = row.workspaceId ? await memberNames(this.prisma, row.workspaceId) : new Map<string, string>();
    const matches = stored.filter((match) => members.has(match.userId));
    return {
      speakers: resolveSpeakers({
        labels,
        chosen: {},
        earlier: [],
        members,
        matches,
        roster: speakerRoster(row.participants, members),
        thresholds: this.speakerThresholds,
      }),
      matches,
    };
  }

  /**
   * The stored roster with its membership re-check (#1551). Every stored
   * `userId` is asked of `workspace_members` for the note's workspace in one
   * read; an id the workspace no longer holds is dropped here while the stored
   * row keeps it. A note with no workspace asks nothing and drops every link —
   * there is no membership to prove, and `workspaceId: undefined` would match
   * every membership this person holds. `external` is derived here, never
   * stored, so a guest who joins or a member who leaves needs no rewrite.
   */
  private async readParticipants(row: Note): Promise<NoteParticipant[] | null> {
    const people = parseParticipants(row.participants, row.source as NoteSource);
    if (!people) return null;
    const ids = [...new Set(people.flatMap((person) => (person.userId ? [person.userId] : [])))];
    const members = ids.length && row.workspaceId
      ? new Set(
          (
            await this.prisma.workspaceMember.findMany({
              where: { workspaceId: row.workspaceId, userId: { in: ids } },
              select: { userId: true },
            })
          ).map((member) => member.userId),
        )
      : new Set<string>();
    return people.map((person) => {
      const userId = person.userId && members.has(person.userId) ? person.userId : null;
      return { ...person, userId, external: userId === null };
    });
  }

  /**
   * The one insert every create branch makes, and the ingestion key's own
   * refusal (#1473): `notes` has a single unique constraint,
   * `(owner_id, source, external_id)`, so a P2002 from this insert is a second
   * note for the same source record — a 409 `error.note.externalIdExists` on
   * REST and MCP. A caller that is replaying a signed delivery catches exactly
   * this class and answers the note the first delivery wrote.
   */
  private async insertNote(client: Prisma.TransactionClient, data: Prisma.NoteUncheckedCreateInput): Promise<Note> {
    try {
      return await client.note.create({ data });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new NoteExternalIdTakenException();
      }
      throw error;
    }
  }

  /**
   * The vector half of a transcript create (#1395), best-effort: a failure is
   * logged with the note id and the note still becomes `ready`. The lexical leg
   * needs nothing but the stored transcript, so a missing vector costs recall,
   * never the note.
   */
  private async index(noteId: string): Promise<void> {
    await this.indexer.indexNote(noteId).catch((error: unknown) =>
      this.logger.warn(`note ${noteId}: index failed: ${(error as Error)?.message ?? String(error)}`),
    );
  }

  /**
   * The pin check and the viewer membership a workspace filing needs
   * (docs/features/88 § Refs are references), reused by create and patch. A
   * named workspace outside the key's pin is a 403 `apiKeyWorkspace` before the
   * membership is read; a workspace the person cannot view is a 403 too.
   */
  private async requireReadableWorkspace(principal: Principal, workspaceId: string): Promise<void> {
    assertWorkspaceAllowed(pinOf(principal), workspaceId);
    await this.roles.requireRole(principal, workspaceId, 'viewer');
  }

  /**
   * A project the owner can read right now: it exists, is inside the key's pin,
   * its workspace is at least viewer, and `canSeeProject` admits a restricted
   * one. The absent and the restricted-away cases answer the same
   * `error.project.notFound`, so filing a note never confirms a project the
   * caller cannot open.
   */
  private async requireReadableProject(principal: Principal, projectId: string): Promise<{ id: string; workspaceId: string }> {
    const project = await this.prisma.project.findUnique({
      where: { id: projectId },
      select: { id: true, workspaceId: true, restricted: true },
    });
    if (!project) throw new BadRequestException(t('error.project.notFound', { id: projectId }));
    await this.requireReadableWorkspace(principal, project.workspaceId);
    if (project.restricted && !canSeeProject(await this.permissions.scopeFor(principal, project.workspaceId), project)) {
      throw new BadRequestException(t('error.project.notFound', { id: projectId }));
    }
    return { id: project.id, workspaceId: project.workspaceId };
  }

  /**
   * The extension an audio claim is stored under, after the three refusals a
   * claim can be answered with before any bytes move: a format notes do not
   * take (415, naming the accepted list), a claimed size over `MEMO_MAX_BYTES`
   * and a claimed length over `MEMO_MAX_MINUTES` (both 413). The extension
   * decides; the content type is only the fallback when the name has no usable
   * one.
   */
  private acceptedAudio(audio: NoteAudioInput): string {
    const ext = noteExtensionFor(audio.filename, audio.contentType);
    if (!ext) {
      throw new UnsupportedMediaTypeException(
        t('error.note.unsupportedFormat', {
          filename: audio.filename,
          accepted: NOTE_FORMATS.map((f) => f.extension).join(', '),
        }),
      );
    }
    if (audio.sizeBytes > this.maxBytes) {
      throw new PayloadTooLargeException(
        t('error.note.tooLarge', { size: formatBytes(audio.sizeBytes), limit: formatBytes(this.maxBytes) }),
      );
    }
    if (audio.durationSeconds !== undefined && audio.durationSeconds > this.maxMinutes * 60) {
      throw new PayloadTooLargeException(
        t('error.note.tooLong', { minutes: Math.ceil(audio.durationSeconds / 60), limit: this.maxMinutes }),
      );
    }
    return ext;
  }

  /**
   * Acceptance 2's synchronous half: an `https` link whose every resolved
   * address is on the public internet, refused before a row, a job or a byte
   * exists. The guard judges the scheme first, so `http://127.0.0.1/…` is
   * `urlNotHttps` rather than a private address; the address rule is proven by
   * an `https` name that resolves private.
   *
   * The runtime half is the worker's: `safeFetch` dials through a connector
   * that checks the address the socket actually resolves, on every redirect hop
   * — this check cannot close a rebinding window and does not pretend to. There
   * is no allow-private door: a recording link is a third party's URL, and the
   * phase's env list adds none.
   */
  private async assertRecordingUrl(url: string): Promise<void> {
    await assertSafeExternalUrl(url, false, {
      invalid: 'error.note.urlInvalid',
      notHttps: 'error.note.urlNotHttps',
      unresolved: 'error.note.urlUnresolved',
      private: 'error.note.urlPrivate',
    });
  }

  /** The presigned PUT a reservation answers with: the format's own type, with the length and the type signed so a PUT cannot store a larger file or relabel it. */
  private async uploadFor(key: string, contentType: string, sizeBytes: number): Promise<NoteUpload> {
    return {
      url: await this.storage.presignPut(key, contentType, 900, { bindContentType: true, contentLength: sizeBytes }),
      method: 'PUT',
      headers: { 'Content-Type': contentType },
      expiresAt: new Date(Date.now() + 900_000).toISOString(),
    };
  }

  /**
   * The validated scope to store: `{ mode }` unless `projects`, where each id
   * must be readable now (`canSeeProject` at write, and again at each pass in
   * #1394) and duplicates collapse in first-seen order. The writer refuses an
   * unreadable id rather than storing one the auditor would silently drop —
   * `viewer` is the auditor's own rule, which enumerates `role != 'guest'`.
   */
  private async normalizeAuditScope(principal: Principal, scope: NoteAuditScopeDto): Promise<NoteAuditScope> {
    if (scope.mode !== 'projects') return { mode: scope.mode };
    const projectIds = [...new Set(scope.projectIds ?? [])];
    for (const projectId of projectIds) await this.requireReadableProject(principal, projectId);
    return { mode: 'projects', projectIds };
  }
}

/**
 * Claim the audit lease and queue its job, in the caller's transaction.
 *
 * Two callers start an audit — a re-audit request and the settle of a
 * transcription — and the predicate is written once because they must agree on
 * what “already being audited” means: a lease inside {@link AUDIT_LEASE_MS} is
 * live and the claim loses, an older one is a dead worker's and may be taken.
 * It answers rather than throws because a lost claim means different things on
 * the two sides: a 409 to the route, and the note simply staying `ready` at the
 * settle — no job, no error, because the note became what the person recorded.
 *
 * The lease and the job row are written together, so a committed claim always
 * has a job the outbox relay can find.
 */
export async function claimAudit(
  tx: Prisma.TransactionClient,
  noteId: string,
  now: Date,
): Promise<{ jobId: string | null }> {
  const claimed = await tx.note.updateMany({
    where: {
      id: noteId,
      OR: [{ auditClaimedAt: null }, { auditClaimedAt: { lt: new Date(now.getTime() - AUDIT_LEASE_MS) } }],
    },
    data: { auditClaimedAt: now },
  });
  if (claimed.count === 0) return { jobId: null };
  const job = await tx.noteJob.create({ data: { noteId, type: NOTE_AUDIT_JOB } });
  return { jobId: job.id };
}

/** The extension a stored key ends in (`.mp3`), or '' for a key that has none. */
function extensionOfKey(key: string): string {
  const dot = key.lastIndexOf('.');
  return dot < 0 ? '' : key.slice(dot);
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

/**
 * A row as the wire's list type: every column a reader may see, never the
 * transcript. Exported for `NoteSearchService` (#1395), whose hits are a
 * `NoteInfo` plus the citing segment — one mapping, so a field added to
 * `NoteInfo` cannot arrive on the list and be missing from a search hit.
 */
export function toInfo(row: NoteRow): NoteInfo {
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
    // #1453: the player's condition. An `audioUrl` note stores no key, a purged
    // upload has none, and a draft has no bytes yet — three bars, one field.
    audioAvailable: Boolean(row.audioKey) && row.audioPurgedAt === null && row.status !== 'draft',
    auditScope: auditScopeOf(row.auditScope),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * The detail's base fields: the row plus its transcript. `participants` is the
 * async `detail`'s (#1551) — it costs a membership read, so a synchronous
 * mapping must not pretend to answer it.
 */
function toDetail(row: Note): NoteDetail {
  return { ...toInfo(row), transcript: transcriptOf(row.transcript) };
}

/**
 * The stored `participants`, or null (#1551). The list is real only when every
 * entry is an object with a non-empty string `name` and a `source` that is
 * absent or one of the two known values; anything else reads as no
 * participants, never as a partial list — a stored jsonb nobody can parse must
 * not become a claim on the wire, the same refuse-not-guess rule `auditScopeOf`
 * follows.
 *
 * Absent optional fields read null; an absent `source` is derived from the
 * note's own, so a row written before the widening (`{ name }` only) reads as
 * one external person of this note's provenance — `manual` for a typed note,
 * `metadata` for anything a source system pushed. An unknown `source` refuses
 * the list. An empty array is the note's one empty state and reads null, as a
 * cleared list stores SQL NULL.
 */
function parseParticipants(value: unknown, noteSource: NoteSource): ParticipantRow[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const people: ParticipantRow[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const { name, email, userId, source, trackKey } = entry as Record<string, unknown>;
    if (typeof name !== 'string' || !name.trim()) return null;
    // Absent is the one hand-written-row default; a value that is neither of
    // the two would be a claim the code cannot check, so it refuses the list.
    const kind = source === 'manual' || source === 'metadata' ? source : source === undefined ? (noteSource === 'manual' ? 'manual' : 'metadata') : null;
    if (!kind) return null;
    people.push({
      name,
      email: typeof email === 'string' ? email : null,
      userId: typeof userId === 'string' && userId ? userId : null,
      source: kind,
      trackKey: typeof trackKey === 'string' && trackKey ? trackKey : null,
    });
  }
  return people;
}

/**
 * The stored `audit_scope`, or null. A shape that is not a `NoteAuditScope` is
 * null rather than a guess: a malformed row must not become a permission the
 * auditor reads.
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

/**
 * Whether an incoming scope equals the stored one — same mode and the same
 * project ids in the same order — so a patch that re-states the stored scope
 * writes nothing. Both sides are built with `mode` first and `projectIds` only
 * when present, so a JSON comparison is faithful.
 */
function sameAuditScope(incoming: NoteAuditScope | null, stored: NoteAuditScope | null): boolean {
  return JSON.stringify(incoming) === JSON.stringify(stored);
}

/**
 * The stored transcript, or null; a row that is not a `NoteSegment[]` reads as
 * no transcript, never as a partial one. Re-exported from `note-transcript.ts`
 * because the index writer reads a transcript without going through this
 * service — a service↔writer value import would be a runtime cycle — while
 * every existing caller keeps one import path.
 */
export { transcriptOf };
