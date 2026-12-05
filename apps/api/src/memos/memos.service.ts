import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  GoneException,
  Injectable,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, type Memo } from '@prisma/client';
import {
  MEMO_FORMATS,
  memoExtensionFor,
  memoProgressFor,
  type AgentFinding,
  type CreateMemoResponse,
  type MemoDetailResponse,
  type MemoDropped,
  type MemoInfo,
  type MemoListResponse,
  type MemoParticipant,
  type MemoSegment,
  type MemoSource,
  type MemoSpeaker,
  type MemoTriage,
  type MemoTrack,
  type MemoType,
  type MemoStatus,
  type MemoTranscriptionState,
} from '@knowledge/contracts';
import type { Env } from '../config/env.js';
import type { Principal } from '../auth/principal.js';
import { AiUsageService } from '../ai/ai-usage.service.js';
import { PermissionService } from '../permissions/permission.service.js';
import { PlaudError } from '../plaud/plaud.client.js';
import { effectiveMemoTypes, shippedMemoType } from './memo-types.js';
import { cleanTags } from './triage.js';
import { loadSpeakers, memberNames, readChoices, readSpeakerMatches, speakerLabels, type SpeakerThresholds } from './speakers.js';
import { speakerMatches } from './participants.js';
import type { StoredParticipant } from './participants.js';
import { storedParticipants, type ParticipantInput } from '../common/participants.js';
import { PlaudService } from '../plaud/plaud.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';
import { MemosProducer } from './memos.producer.js';
import { stitchTranscript } from '../speech/transcript.js';
import { formatBytes } from '../common/format-bytes.js';
import { currentLocale, t } from '../i18n/t.js';
import type { MemoTrackDto } from './dto/memos.dto.js';
import { readTracks } from './transcript.js';

export interface CreateMemoInput {
  workspaceId: string;
  projectId: string;
  /** The single file's original name; absent when the memo arrives as tracks. */
  filename?: string;
  contentType?: string;
  sizeBytes?: number;
  /** Per-speaker tracks, an alternative to the single file (#1415). */
  tracks?: MemoTrackDto[];
  title?: string;
  /** What the browser read from the file's metadata; the worker's ffprobe has the last word. */
  durationSeconds?: number;
}

/**
 * Memos (#551, docs/features/68), the controller-free half: the REST
 * controller and the MCP tools both read through here.
 *
 * A memo is its uploader's alone. Every read goes through `require`, which
 * matches `created_by` unless the caller is a platform admin, and a memo that
 * is not yours is a 404 that names nothing — not a 403, which would confirm
 * it exists. The route's `@Access` has already checked the workspace role.
 */
@Injectable()
export class MemosService {
  private readonly maxBytes: number;
  private readonly maxMinutes: number;
  private readonly plaudTranscribeSeconds: number;
  private readonly transcription: MemoTranscriptionState;
  /** Mirrors `TranscriptionClient.speakers`, which lives in the worker's module. */
  private readonly speakers: boolean;
  /** The two `SPEAKER_AUTO_*` lines, read once: `resolveSpeakers` stays pure. */
  private readonly speakerThresholds: SpeakerThresholds;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly permissions: PermissionService,
    private readonly usage: AiUsageService,
    private readonly producer: MemosProducer,
    config: ConfigService<Env, true>,
    private readonly plaud: PlaudService,
  ) {
    this.maxBytes = config.get('MEMO_MAX_BYTES', { infer: true });
    this.maxMinutes = config.get('MEMO_MAX_MINUTES', { infer: true });
    this.plaudTranscribeSeconds = config.get('PLAUD_TRANSCRIBE_MINUTES_PER_MONTH', { infer: true }) * 60;
    this.transcription = transcriptionState(
      config.get('TRANSCRIPTION_PROVIDER', { infer: true }),
      config.get('TRANSCRIPTION_BASE_URL', { infer: true }),
      config.get('TRANSCRIPTION_API_KEY', { infer: true }),
    );
    this.speakers = config.get('TRANSCRIPTION_PROVIDER', { infer: true }) === 'gen-api' && config.get('TRANSCRIPTION_SPEAKERS', { infer: true });
    this.speakerThresholds = {
      auto: config.get('SPEAKER_AUTO_THRESHOLD', { infer: true }),
      margin: config.get('SPEAKER_AUTO_MARGIN', { infer: true }),
    };
  }

  async list(principal: Principal, workspaceId: string, projectId?: string, type?: string, tag?: string): Promise<MemoListResponse> {
    const rows = await this.prisma.memo.findMany({
      where: { workspaceId, createdBy: principal.userId, ...(projectId ? { projectId } : {}), ...(type ? { type } : {}), ...(tag ? { tags: { array_contains: [tag] } } : {}) },
      orderBy: { createdAt: 'desc' },
      take: 200,
      omit: { transcript: true, dropped: true, summary: true },
    });
    return {
      memos: rows.map(toInfo),
      transcription: this.transcription,
      limits: { maxBytes: this.maxBytes, maxMinutes: this.maxMinutes },
    };
  }

  /**
   * Step 1: the row and a presigned PUT. Every refusal that can be known
   * before the upload is made here — a two-hour file told it is the wrong
   * type once it has finished uploading is the rudest thing a form can do.
   *
   * A recording arrives as one file or as a manifest of per-speaker tracks,
   * never both and never neither (#1415): a tracks memo's row describes the
   * manifest (the first track's name and format, the declared sum), and the
   * response carries one presigned PUT per track beside the single-file
   * `upload`, which a tracks caller ignores.
   */
  async create(principal: Principal, input: CreateMemoInput): Promise<CreateMemoResponse> {
    this.assertTranscription();
    const tracks = input.tracks ?? [];
    const hasTracks = tracks.length > 0;
    // The notes precedent (`notes.service.ts`'s `sources !== 1`): one source.
    if (hasTracks === (input.filename !== undefined)) throw new BadRequestException(t('error.memo.oneSource'));
    const filename = hasTracks ? tracks[0]!.filename : input.filename!;
    // A tracks memo has no file of its own: its format is the first track's.
    const ext = memoExtensionFor(filename, hasTracks ? '' : (input.contentType ?? ''));
    if (!ext) {
      throw new UnsupportedMediaTypeException(
        t('error.memo.unsupportedFormat', {
          filename,
          accepted: MEMO_FORMATS.map((f) => f.extension).join(', '),
        }),
      );
    }
    const sizeBytes = hasTracks ? tracks.reduce((sum, track) => sum + track.sizeBytes, 0) : input.sizeBytes!;
    if (sizeBytes > this.maxBytes) {
      throw new PayloadTooLargeException(
        t('error.memo.tooLarge', { size: formatBytes(sizeBytes), limit: formatBytes(this.maxBytes) }),
      );
    }
    if (input.durationSeconds !== undefined && input.durationSeconds > this.maxMinutes * 60) {
      throw new PayloadTooLargeException(
        t('error.memo.tooLong', { minutes: Math.ceil(input.durationSeconds / 60), limit: this.maxMinutes }),
      );
    }
    // Each track is a recording of its own: its extension decides the format,
    // and its `key` names one speaker once, so a manifest cannot be ambiguous.
    const trackExtensions = tracks.map((track) => {
      const trackExt = memoExtensionFor(track.filename, '');
      if (!trackExt) {
        throw new UnsupportedMediaTypeException(
          t('error.memo.unsupportedFormat', {
            filename: track.filename,
            accepted: MEMO_FORMATS.map((f) => f.extension).join(', '),
          }),
        );
      }
      return trackExt;
    });
    if (hasTracks && new Set(tracks.map((track) => track.key)).size !== tracks.length) {
      throw new BadRequestException(t('error.memo.tracksInvalid'));
    }
    const project = await this.projectFor(principal, input.workspaceId, input.projectId);

    // The stored type is the format's own, never the client's: the audio
    // route serves it inline, and a claimed `text/html` must not render.
    const contentType = MEMO_FORMATS.find((f) => f.extension === ext)!.contentTypes[0]!;
    const row = await this.prisma.memo.create({
      data: {
        workspaceId: input.workspaceId,
        projectId: project.id,
        createdBy: principal.userId,
        title: (input.title?.trim() || filename.replace(/\.[^.]+$/, '')).slice(0, 300),
        filename,
        contentType,
        sizeBytes,
        durationSeconds: input.durationSeconds === undefined ? null : Math.round(input.durationSeconds),
        // Placeholder: the key needs the id the insert just minted.
        audioKey: '',
        // Frozen here: the worker and the sweeper run with no request to read it from.
        locale: currentLocale(),
      },
    });
    const audioKey = this.storage.memoObjectKey(row.workspaceId, row.id, `source${ext}`);
    // The caller names a track's `key`; the object key is ours, because the
    // memo id does not exist when the request is made — `track-<i><ext>` is
    // unique by construction and sits under the memo's own prefix.
    const manifest: MemoTrack[] | undefined = hasTracks
      ? tracks.map((track, i) => ({
          key: track.key,
          participantExternalId: track.participantExternalId,
          audioKey: this.storage.memoObjectKey(row.workspaceId, row.id, `track-${i}${trackExtensions[i]!}`),
        }))
      : undefined;
    const updated = await this.prisma.memo.update({
      where: { id: row.id },
      data: { audioKey, ...(manifest ? { tracks: manifest as unknown as Prisma.InputJsonValue } : {}) },
    });
    const expiresAt = new Date(Date.now() + 900_000).toISOString();
    const uploads = manifest
      ? await Promise.all(
          manifest.map(async (track, i) => {
            const type = MEMO_FORMATS.find((f) => f.extension === trackExtensions[i])!.contentTypes[0]!;
            return {
              key: track.key,
              url: await this.storage.presignPut(track.audioKey, type, 900, { contentLength: tracks[i]!.sizeBytes }),
              method: 'PUT' as const,
              headers: { 'Content-Type': type },
              expiresAt,
            };
          }),
        )
      : undefined;
    return {
      memo: toInfo(updated),
      upload: {
        url: await this.storage.presignPut(audioKey, contentType, 900, { contentLength: sizeBytes }),
        method: 'PUT',
        headers: { 'Content-Type': contentType },
        expiresAt,
      },
      ...(uploads ? { tracks: uploads } : {}),
    };
  }

  /**
   * Step 2: the bytes are up. The size is re-read from the bucket rather than
   * trusted — a presigned PUT is a capability, and one that checks only the
   * claimed size checks nothing.
   *
   * A tracks memo HEADs every track, refuses the manifest it cannot act on and
   * applies the byte ceiling to the sum: the row's `sizeBytes` is the whole
   * recording, and every track is part of it.
   */
  async finalize(principal: Principal, memoId: string): Promise<MemoInfo> {
    const row = await this.require(principal, memoId);
    if (row.status !== 'pending') throw new ConflictException(t('error.memo.alreadyUploaded'));
    const tracks = readTracks(row.tracks, { workspaceId: row.workspaceId, memoId: row.id });
    // Refused, not guessed (#1415): an unreadable manifest never falls back to
    // the single file, where the nominal `audioKey` has no object.
    if (tracks.kind === 'invalid') throw new BadRequestException(t('error.memo.tracksInvalid'));
    if (tracks.kind === 'tracks') return this.finalizeTracks(row, tracks.tracks);
    const head = await this.storage.headObject(row.audioKey);
    if (!head) throw new BadRequestException(t('error.memo.uploadMissing'));
    if (head.contentLength > this.maxBytes) {
      await this.storage.deleteObject(row.audioKey).catch(() => undefined);
      await this.prisma.memo.delete({ where: { id: row.id } });
      throw new PayloadTooLargeException(
        t('error.memo.tooLarge', { size: formatBytes(head.contentLength), limit: formatBytes(this.maxBytes) }),
      );
    }
    // Guarded on `pending`, so a double finalize moves the row once.
    const claimed = await this.prisma.memo.updateMany({
      where: { id: row.id, status: 'pending' },
      data: { status: 'uploaded', sizeBytes: head.contentLength },
    });
    if (claimed.count === 0) throw new ConflictException(t('error.memo.alreadyUploaded'));
    await this.producer.enqueue(row.id);
    return toInfo({ ...row, status: 'uploaded', sizeBytes: head.contentLength });
  }

  /** The tracks half of `finalize`: every object must exist, and the ceiling is the sum of what they weigh. */
  private async finalizeTracks(row: Memo, tracks: readonly MemoTrack[]): Promise<MemoInfo> {
    let total = 0;
    for (const track of tracks) {
      const head = await this.storage.headObject(track.audioKey);
      if (!head) throw new BadRequestException(t('error.memo.uploadMissing'));
      total += head.contentLength;
    }
    if (total > this.maxBytes) {
      // Every version, not just a delete marker: the bucket is versioned, and
      // the row is about to go with nothing left to purge it by (#1415). The
      // nominal key was presigned too, so a caller that PUT it leaks nothing.
      for (const track of tracks) await this.storage.purgeObjectVersions(track.audioKey).catch(() => undefined);
      if (row.audioKey) await this.storage.purgeObjectVersions(row.audioKey).catch(() => undefined);
      await this.prisma.memo.delete({ where: { id: row.id } });
      throw new PayloadTooLargeException(
        t('error.memo.tooLarge', { size: formatBytes(total), limit: formatBytes(this.maxBytes) }),
      );
    }
    const claimed = await this.prisma.memo.updateMany({
      where: { id: row.id, status: 'pending' },
      data: { status: 'uploaded', sizeBytes: total },
    });
    if (claimed.count === 0) throw new ConflictException(t('error.memo.alreadyUploaded'));
    await this.producer.enqueue(row.id);
    return toInfo({ ...row, status: 'uploaded', sizeBytes: total });
  }

  /**
   * A Plaud recording as a memo (#864), built from Plaud's own transcript: no
   * audio is copied and our speech-to-text never runs, so this works with
   * transcription off. The recording is read as the caller, from their own
   * Plaud sign-in. Importing one twice is one memo — the unique index decides,
   * so two racing imports cannot both insert.
   *
   * The transcript is masked by `stitchTranscript` before the one write, like
   * a transcribed memo's. The memo's title is ours, never Plaud's: the title
   * reaches the secretary outside the untrusted wrapper, and a Plaud name can
   * be text Plaud's model wrote from the recording. Plaud's name is kept as
   * the filename, which is only ever displayed.
   */
  async importPlaud(principal: Principal, input: { workspaceId: string; projectId: string; fileId: string }): Promise<MemoInfo> {
    const project = await this.projectFor(principal, input.workspaceId, input.projectId);
    const same = { workspaceId: input.workspaceId, createdBy: principal.userId, source: 'plaud', externalId: input.fileId };
    const existing = await this.prisma.memo.findFirst({ where: same });
    if (existing) return toInfo(existing);

    let recording, utterances;
    try {
      recording = await this.plaud.recording(principal.userId, input.fileId);
      utterances = recording && (await this.plaud.transcript(principal.userId, input.fileId));
    } catch (err) {
      if (!(err instanceof PlaudError)) throw err;
      throw new BadGatewayException({ statusCode: 502, message: t('error.memo.plaudFailed'), reason: 'plaud-failed' });
    }
    if (!recording || !utterances) {
      throw new ConflictException({ statusCode: 409, message: t('error.memo.plaudNotLinked'), reason: 'plaud-not-linked' });
    }
    if (recording.durationSeconds > this.maxMinutes * 60) {
      throw new PayloadTooLargeException(
        t('error.memo.tooLong', { minutes: Math.ceil(recording.durationSeconds / 60), limit: this.maxMinutes }),
      );
    }
    const { segments } = stitchTranscript([
      { offset: 0, duration: recording.durationSeconds, language: null, segments: utterances, text: '' },
    ]);
    // Plaud transcribes when the person asks it to. Until then there is nothing to import.
    if (!segments.length) {
      throw new ConflictException({ statusCode: 409, message: t('error.memo.plaudNotTranscribed'), reason: 'plaud-not-transcribed' });
    }
    // Plaud's transcript is the named transcript this phase has (#1416), and at
    // import there is no roster yet: the member map is the only candidate
    // source. The rows are written in the same insert as the transcript.
    const labels = speakerLabels(segments);
    const matches = labels.length
      ? speakerMatches({ labels, participants: [], members: await memberNames(this.prisma, input.workspaceId), decidedAt: new Date().toISOString() })
      : [];

    let row: Memo;
    try {
      row = await this.prisma.memo.create({
        data: {
          ...same,
          projectId: project.id,
          title: plaudTitle(recording.startAt),
          filename: recording.name.slice(0, 255),
          contentType: '',
          durationSeconds: recording.durationSeconds,
          // No audio: the same state retention leaves a memo in.
          audioKey: '',
          audioPurgedAt: new Date(),
          status: 'transcribed',
          transcript: segments as unknown as Prisma.InputJsonValue,
          speakerMatches: matches as unknown as Prisma.InputJsonValue,
          locale: currentLocale(),
        },
      });
    } catch (err) {
      if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') throw err;
      return toInfo((await this.prisma.memo.findFirst({ where: same }))!);
    }
    // The memo job sends a transcribed memo straight to its analysis.
    await this.producer.enqueue(row.id);
    return toInfo(row);
  }

  async get(principal: Principal, memoId: string): Promise<MemoDetailResponse> {
    const row = await this.require(principal, memoId);
    // The kept proposals are the run's findings — the one copy the publisher
    // writes merge request ids into.
    const run = row.agentRunId
      ? await this.prisma.agentRun.findFirst({ where: { id: row.agentRunId, workspaceId: row.workspaceId }, select: { findings: true, status: true, createdAt: true, startedAt: true, finishedAt: true } })
      : null;
    const findings = Array.isArray(run?.findings) ? (run.findings as unknown as AgentFinding[]) : [];
    const memo = toInfo(row);
    // One read feeds both halves (#1569): the speakers the page shows and the
    // member map its chips' evidence is filtered by, so a chip cannot name
    // someone `resolveSpeakers` already dropped.
    const { speakers, members } = await loadSpeakers(this.prisma, row, this.speakerThresholds);
    return {
      memo,
      speakers,
      participants: await this.readParticipants(row),
      matches: readSpeakerMatches(row.speakerMatches).filter((match) => members.has(match.userId)),
      triage: row.triage && typeof row.triage === 'object' ? (row.triage as unknown as MemoTriage) : null,
      progress: memoProgressFor(
        memo,
        run && {
          status: run.status,
          createdAt: run.createdAt.toISOString(),
          startedAt: run.startedAt?.toISOString() ?? null,
          finishedAt: run.finishedAt?.toISOString() ?? null,
        },
      ),
      transcript: Array.isArray(row.transcript) ? (row.transcript as unknown as MemoSegment[]) : [],
      summary: row.summary,
      proposals: findings.map((f) => ({
        action: f.memo?.action ?? (f.documentIds[0] ? 'update' : 'create'),
        title: f.title,
        detail: f.detail,
        documentId: f.documentIds[0] ?? null,
        documentTitle: f.documentTitles[0] ?? null,
        segments: f.memo?.segments ?? [],
        mergeRequestId: f.mergeRequestId ?? null,
      })),
      dropped: Array.isArray(row.dropped) ? (row.dropped as unknown as MemoDropped[]) : [],
    };
  }

  /**
   * Resume a failed memo from the step it failed in: one with a transcript
   * is read again (a new `secretary` run), one without is transcribed again.
   * Guarded on `failed`, so a double press queues once.
   */
  async retry(principal: Principal, memoId: string): Promise<MemoInfo> {
    const row = await this.require(principal, memoId);
    const transcribed = Array.isArray(row.transcript);
    if (!transcribed && !this.transcription.enabled) {
      throw new ServiceUnavailableException({
        statusCode: 503,
        message: t('error.memo.disabled', { variable: this.transcription.missing }),
        reason: 'transcription-disabled',
        missing: this.transcription.missing,
      });
    }
    const status = transcribed ? 'transcribed' : 'uploaded';
    const claimed = await this.prisma.memo.updateMany({
      where: { id: row.id, status: 'failed' },
      data: { status, stage: null, error: null, publishedAt: null },
    });
    if (claimed.count === 0) throw new ConflictException(t('error.memo.notRetryable'));
    await this.producer.enqueue(row.id);
    return toInfo({ ...row, status, stage: null, error: null });
  }

  /**
   * The uploader's own name for it (#875) and what kind of recording it is
   * (#879). Anyone else gets the same bare 404 as on a read. A type must be
   * one the workspace offers; null takes it away.
   */
  async update(principal: Principal, memoId: string, input: { title?: string; type?: string | null; tags?: string[] }): Promise<MemoInfo> {
    const row = await this.require(principal, memoId);
    if (input.type) {
      const offered = (await this.types(row.workspaceId)).some((t) => t.key === input.type && !t.hidden);
      if (!offered) throw new BadRequestException(t('error.memo.typeUnknown'));
    }
    const data = {
      ...(input.title ? { title: input.title } : {}),
      ...(input.type !== undefined ? { type: input.type } : {}),
      ...(input.tags ? { tags: cleanTags(input.tags) } : {}),
    };
    return toInfo(await this.prisma.memo.update({ where: { id: row.id }, data }));
  }

  /**
   * The owner's answer to a memo waiting in `review` (#879): what it is, where
   * it goes and its tags, theirs to change from what triage suggested. Then
   * on to the secretary. Guarded on `review`, so a double press queues once.
   * The project is checked like any memo's (`projectFor`): theirs to file into.
   */
  async confirm(principal: Principal, memoId: string, input: { type: string | null; projectId: string; tags: string[] }): Promise<MemoInfo> {
    const row = await this.require(principal, memoId);
    if (input.type) {
      const offered = (await this.types(row.workspaceId)).some((t) => t.key === input.type && !t.hidden);
      if (!offered) throw new BadRequestException(t('error.memo.typeUnknown'));
    }
    const project = await this.projectFor(principal, row.workspaceId, input.projectId);
    const data = { status: 'transcribed', type: input.type, projectId: project.id, tags: cleanTags(input.tags) };
    const claimed = await this.prisma.memo.updateMany({ where: { id: row.id, status: 'review' }, data });
    if (claimed.count === 0) throw new ConflictException(t('error.memo.notInReview'));
    await this.producer.enqueue(row.id);
    return toInfo({ ...row, ...data });
  }

  /** The workspace's catalogue of memo types (#879): built-ins as its rows left them, then its own. */
  async types(workspaceId: string): Promise<MemoType[]> {
    return effectiveMemoTypes(await this.prisma.memoType.findMany({ where: { workspaceId } }));
  }

  /**
   * An admin's edit to one type: a built-in's override, or a type of the
   * workspace's own, which needs a name. Guidance written here becomes part
   * of the secretary's instructions for every member's memos of that type.
   */
  async saveType(
    principal: Principal,
    workspaceId: string,
    key: string,
    input: { name?: string | null; guidance?: string | null; hidden?: boolean; projectId?: string | null; auto?: boolean },
  ): Promise<MemoType[]> {
    const shipped = shippedMemoType(key);
    const builtIn = Boolean(shipped);
    // Sent back as shipped is "inherit", not an override: the row stays sparse and follows a later change to the built-in.
    const own = (value: string | null | undefined, original: string | undefined) => (value?.trim() && value.trim() !== original ? value.trim() : null);
    const existing = await this.prisma.memoType.findUnique({ where: { workspaceId_key: { workspaceId, key } } });
    const name = input.name === undefined ? existing?.name : own(input.name, shipped?.name);
    if (!builtIn && !name) throw new BadRequestException(t('error.memo.typeNeedsName'));
    const data = {
      name: name ?? null,
      ...(input.guidance !== undefined ? { guidance: own(input.guidance, shipped?.guidance) } : {}),
      ...(input.hidden !== undefined ? { hidden: input.hidden } : {}),
      ...(input.auto !== undefined ? { auto: input.auto } : {}),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    };
    if (input.projectId) {
      const project = await this.prisma.project.findFirst({ where: { id: input.projectId, workspaceId }, select: { id: true } });
      if (!project) throw new BadRequestException(t('error.project.notFound', { id: input.projectId }));
    }
    await this.prisma.memoType.upsert({
      where: { workspaceId_key: { workspaceId, key } },
      create: { workspaceId, key, createdBy: principal.userId, ...data },
      update: data,
    });
    return this.types(workspaceId);
  }

  /** Back to the built-in, or gone if it was the workspace's own. Memos keep the key; an unknown key reads as no type. */
  async removeType(workspaceId: string, key: string): Promise<MemoType[]> {
    await this.prisma.memoType.deleteMany({ where: { workspaceId, key } });
    return this.types(workspaceId);
  }

  /**
   * The uploader says who a speaker is, or that it is nobody here (#880).
   * The label must be one the transcript uses and the person a member of the
   * memo's workspace: a match names someone to the secretary, so neither is
   * taken on trust. Matching gives that person no access to the memo.
   */
  async matchSpeaker(principal: Principal, memoId: string, label: string, userId: string | null): Promise<MemoSpeaker[]> {
    const row = await this.require(principal, memoId);
    const labels = speakerLabels(Array.isArray(row.transcript) ? (row.transcript as unknown as MemoSegment[]) : []);
    if (!labels.includes(label)) throw new BadRequestException(t('error.memo.speakerUnknown'));
    if (userId) {
      const member = await this.prisma.workspaceMember.findFirst({ where: { workspaceId: row.workspaceId, userId }, select: { userId: true } });
      if (!member) throw new BadRequestException(t('error.memo.speakerNotMember'));
    }
    const speakers = { ...readChoices(row.speakers), [label]: userId };
    await this.prisma.memo.update({ where: { id: row.id }, data: { speakers } });
    return (await loadSpeakers(this.prisma, { ...row, speakers }, this.speakerThresholds)).speakers;
  }

  /**
   * The uploader states the memo's whole roster (#1414, docs/features/89 §
   * Participants). PUT replaces the list — `[]` clears it — so a future
   * metadata adapter merges in its own session rather than making this route
   * read-modify-write. An address that is a verified `users.email` of a member
   * of this memo's workspace becomes `userId`; anything else stays external.
   * The answer is the read, not the request: `external` is derived there and a
   * link this workspace no longer holds is dropped, so the write cannot make a
   * stale link true.
   *
   * The roster is also the exact rung's input (#1416) and normally arrives
   * after the transcript, so this write re-runs the rung from the stored
   * labels and the new list and stores `speakerMatches` in the same update.
   * It replaces the rows it owns — `track`/`metadata` — and keeps `voice`
   * rows, which phase 3 wrote and this write did not decide.
   */
  async saveParticipants(principal: Principal, memoId: string, list: readonly ParticipantInput[]): Promise<MemoParticipant[]> {
    const row = await this.require(principal, memoId);
    const stored = await storedParticipants(this.prisma, { workspaceId: row.workspaceId, list, source: 'manual' });
    const labels = speakerLabels(Array.isArray(row.transcript) ? (row.transcript as unknown as MemoSegment[]) : []);
    const tracks = readTracks(row.tracks, { workspaceId: row.workspaceId, memoId: row.id });
    const matches = labels.length
      ? speakerMatches({
          labels,
          participants: stored,
          members: await memberNames(this.prisma, row.workspaceId),
          tracks: tracks.kind === 'tracks' ? tracks.tracks : [],
          decidedAt: new Date().toISOString(),
        })
      : [];
    const kept = readSpeakerMatches(row.speakerMatches).filter((match) => match.evidence === 'voice');
    await this.prisma.memo.update({
      where: { id: row.id },
      data: {
        participants: stored as unknown as Prisma.InputJsonValue,
        speakerMatches: [...kept, ...matches] as unknown as Prisma.InputJsonValue,
      },
    });
    return this.readParticipants({ workspaceId: row.workspaceId, participants: stored as unknown as Prisma.JsonValue });
  }

  /**
   * The audio — every version of it, since the bucket is versioned — and the
   * row with its transcript. Merge requests it opened are ordinary merge
   * requests and stay; their links to the memo then 404 like any other.
   *
   * A tracks memo's manifest holds every object under the memo's prefix, so
   * the delete purges each track as well as the nominal key (#1415).
   */
  async remove(principal: Principal, memoId: string): Promise<{ deleted: true }> {
    const row = await this.require(principal, memoId);
    const tracks = readTracks(row.tracks, { workspaceId: row.workspaceId, memoId: row.id });
    await this.prisma.memo.delete({ where: { id: row.id } });
    if (row.audioKey) await this.storage.purgeObjectVersions(row.audioKey).catch(() => undefined);
    if (tracks.kind === 'tracks') {
      for (const track of tracks.tracks) await this.storage.purgeObjectVersions(track.audioKey).catch(() => undefined);
    }
    return { deleted: true };
  }

  /** A short-lived read URL: `<audio>` cannot send an Authorization header. */
  async audioUrl(principal: Principal, memoId: string): Promise<string> {
    const row = await this.require(principal, memoId);
    // A tracks memo has no single stream (#1415): its audio is N objects, and
    // nothing in this phase plays them.
    const tracks = readTracks(row.tracks, { workspaceId: row.workspaceId, memoId: row.id });
    if (tracks.kind === 'tracks' || row.audioPurgedAt || row.status === 'pending') {
      throw new GoneException(t('error.memo.audioGone'));
    }
    return this.storage.presignGet(row.audioKey, {
      filename: `${row.title}${row.audioKey.slice(row.audioKey.lastIndexOf('.'))}`,
      contentType: row.contentType,
      disposition: 'inline',
    });
  }

  /**
   * "Transcribe here" (#864): our speech-to-text on a Plaud recording Plaud
   * has not transcribed. It is the one way that spend happens for a Plaud
   * recording, always the person's explicit act and never the sweeper's, and
   * everything that can refuse it is checked now: transcription on, the
   * project, the model budget, the length, and the person's allowance.
   *
   * The memo is queued like an upload with no copy of the audio; the worker
   * reads it from Plaud as the person. It has no speaker names.
   */
  async transcribePlaud(principal: Principal, input: { workspaceId: string; projectId: string; fileId: string }): Promise<MemoInfo> {
    this.assertTranscription();
    const project = await this.projectFor(principal, input.workspaceId, input.projectId);
    const same = { workspaceId: input.workspaceId, createdBy: principal.userId, source: 'plaud', externalId: input.fileId };
    const existing = await this.prisma.memo.findFirst({ where: same });
    if (existing) return toInfo(existing);

    let recording;
    try {
      recording = await this.plaud.recording(principal.userId, input.fileId);
    } catch (err) {
      if (!(err instanceof PlaudError)) throw err;
      throw new BadGatewayException({ statusCode: 502, message: t('error.memo.plaudFailed'), reason: 'plaud-failed' });
    }
    if (!recording) throw new ConflictException({ statusCode: 409, message: t('error.memo.plaudNotLinked'), reason: 'plaud-not-linked' });
    if (recording.durationSeconds > this.maxMinutes * 60) {
      throw new PayloadTooLargeException(
        t('error.memo.tooLong', { minutes: Math.ceil(recording.durationSeconds / 60), limit: this.maxMinutes }),
      );
    }
    const { remainingSeconds } = await this.plaudTranscribeAllowance(principal.userId, input.workspaceId);
    if (recording.durationSeconds > remainingSeconds) {
      throw new ConflictException({
        statusCode: 409,
        message: t('error.memo.plaudAllowance', { minutes: Math.floor(remainingSeconds / 60), needed: Math.ceil(recording.durationSeconds / 60) }),
        reason: 'plaud-transcribe-allowance',
        remainingSeconds,
      });
    }

    let row: Memo;
    try {
      row = await this.prisma.memo.create({
        data: {
          ...same,
          projectId: project.id,
          title: plaudTitle(recording.startAt),
          filename: recording.name.slice(0, 255),
          contentType: 'audio/mpeg',
          durationSeconds: recording.durationSeconds,
          audioKey: '',
          audioPurgedAt: new Date(),
          status: 'uploaded',
          locale: currentLocale(),
        },
      });
    } catch (err) {
      if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') throw err;
      return toInfo((await this.prisma.memo.findFirst({ where: same }))!);
    }
    await this.producer.enqueue(row.id);
    return toInfo(row);
  }

  /**
   * What is left of a person's allowance for "Transcribe here": the ceiling
   * less every second of speech transcribed for them in this workspace over
   * the last 30 days, uploads included. Read from `ai_usage`, not a counter.
   */
  // ponytail: a memo still being transcribed is not in ai_usage yet, so two quick presses can overshoot by one recording; count queued memos if that matters.
  async plaudTranscribeAllowance(userId: string, workspaceId: string): Promise<{ enabled: boolean; limitSeconds: number; remainingSeconds: number; speakers: boolean }> {
    const used = await this.prisma.aiUsage.aggregate({
      where: { workspaceId, userId, operation: 'transcription', createdAt: { gte: new Date(Date.now() - 30 * 86_400_000) } },
      _sum: { audioSeconds: true },
    });
    const limitSeconds = this.plaudTranscribeSeconds;
    return {
      enabled: this.transcription.enabled && limitSeconds > 0,
      limitSeconds,
      remainingSeconds: Math.max(0, limitSeconds - (used._sum.audioSeconds ?? 0)),
      speakers: this.speakers,
    };
  }

  private assertTranscription(): void {
    if (this.transcription.enabled) return;
    throw new ServiceUnavailableException({
      statusCode: 503,
      message: t('error.memo.disabled', { variable: this.transcription.missing }),
      reason: 'transcription-disabled',
      missing: this.transcription.missing,
    });
  }

  /** The project a memo goes into: in this workspace, visible to the caller, and within the model budget. */
  private async projectFor(principal: Principal, workspaceId: string, projectId: string): Promise<{ id: string }> {
    const project = await this.prisma.project.findFirst({ where: { id: projectId, workspaceId }, select: { id: true } });
    if (!project) throw new BadRequestException(t('error.project.notFound', { id: projectId }));
    const scope = await this.permissions.scopeFor(principal, workspaceId);
    await this.permissions.requireLevel(scope, { type: 'project', id: project.id }, 'view');
    await this.usage.assertWithinBudget(workspaceId, principal.userId);
    return project;
  }

  /**
   * Who the recording says was in the room (#1413, docs/features/89 §
   * Participants), read from the memo's own `participants`. It is not
   * `loadSpeakers`' answer: that helper resolves a transcript's labels and its
   * `members` map is empty for a memo with no transcript (`speakers.ts:96`), so
   * a roster listed before transcription would lose every link. This is its own
   * membership read — one question, one read — and an id the workspace no
   * longer holds is dropped here while the stored row stays as it is.
   */
  private async readParticipants(row: Pick<Memo, 'workspaceId' | 'participants'>): Promise<MemoParticipant[]> {
    const people = this.parseParticipants(row.participants);
    const ids = [...new Set(people.flatMap((person) => (person.userId ? [person.userId] : [])))];
    const members = ids.length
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
      // Derived here, never stored: a guest who joins or a member who leaves
      // needs no rewrite of the row.
      return { ...person, userId, external: userId === null };
    });
  }

  /**
   * The stored `participants`, or `[]`. The list is real only when every entry
   * is an object with a non-empty string `name` and a `source` of the two known
   * values; anything else reads as nobody was named, never as a partial list —
   * the refuse-not-guess rule `notes.service.ts`'s `participantsOf` follows.
   * Unknown keys are dropped and every absent optional reads `null`, so a
   * client never has to tell absent from null.
   */
  private parseParticipants(value: unknown): StoredParticipant[] {
    if (!Array.isArray(value)) return [];
    const people: StoredParticipant[] = [];
    for (const entry of value) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
      const { name, email, userId, source, trackKey } = entry as Record<string, unknown>;
      if (typeof name !== 'string' || !name.trim()) return [];
      // Absent is the one hand-edited-row default; a value that is neither of
      // the two would be a claim the code cannot check, so it refuses the list.
      const kind = source === 'manual' || source === 'metadata' ? source : source === undefined ? 'manual' : null;
      if (!kind) return [];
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

  private async require(principal: Principal, memoId: string): Promise<Memo> {
    const row = await this.prisma.memo.findFirst({
      where: { id: memoId, ...(principal.isAdmin ? {} : { createdBy: principal.userId }) },
    });
    if (!row) throw new NotFoundException(t('error.memo.notFound'));
    return row;
  }
}

/** Ours, never Plaud's name: the title reaches the secretary outside the untrusted wrapper. */
function plaudTitle(startAt: string | null): string {
  return `Plaud · ${(startAt ?? new Date().toISOString()).slice(0, 16).replace('T', ' ')}`;
}

export function transcriptionState(provider: string, baseUrl: string, apiKey: string): MemoTranscriptionState {
  if (provider === 'none') return { enabled: false, missing: 'TRANSCRIPTION_PROVIDER' };
  // gen-api's URL is fixed (#584); only the key is the operator's.
  if (provider === 'gen-api') return apiKey.trim() ? { enabled: true, missing: null } : { enabled: false, missing: 'TRANSCRIPTION_API_KEY' };
  if (!baseUrl.trim()) return { enabled: false, missing: 'TRANSCRIPTION_BASE_URL' };
  return { enabled: true, missing: null };
}

function toInfo(row: Omit<Memo, 'transcript' | 'dropped' | 'summary'>): MemoInfo {
  // A tracks memo has no single stream to offer (#1415); the transcript is its
  // only playback. `readTracks` is the same guard `audioUrl` and the worker use.
  const tracks = readTracks(row.tracks, { workspaceId: row.workspaceId, memoId: row.id });
  return {
    memoId: row.id,
    workspaceId: row.workspaceId,
    projectId: row.projectId,
    title: row.title,
    filename: row.filename,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    durationSeconds: row.durationSeconds,
    language: row.language,
    status: row.status as MemoStatus,
    stage: row.stage,
    error: row.error,
    audioAvailable: !row.audioPurgedAt && row.status !== 'pending' && tracks.kind !== 'tracks',
    source: row.source as MemoSource,
    type: row.type,
    tags: Array.isArray(row.tags) ? (row.tags as string[]) : [],
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
