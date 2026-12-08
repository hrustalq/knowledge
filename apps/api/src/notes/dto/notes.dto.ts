import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { NOTE_AUDIT_MODES, NOTE_SOURCES, NOTE_STATUSES, type NoteAuditMode, type NoteSource, type NoteStatus } from '@knowledge/contracts';
import { blankToNull } from '@knowledge/utils/blank-to-null';
import { vmsg } from '../../common/validation.js';

/** One stretch of speech as the caller sends it. Masked before it is stored; `speaker` is a label, never a person id. */
export class NoteSegmentDto {
  @ApiProperty({ description: 'Position in the transcript, from 0' })
  @IsInt()
  @Min(0)
  i!: number;

  @ApiProperty({ description: 'Seconds from the start of the recording' })
  @IsNumber()
  @Min(0)
  start!: number;

  @ApiProperty({ description: 'Seconds from the start of the recording' })
  @IsNumber()
  @Min(0)
  end!: number;

  @ApiProperty({ description: 'What was said; secrets, emails and phones become placeholders before the write' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(10_000, { message: vmsg('maxLength') })
  text!: string;

  @ApiPropertyOptional({ description: 'A speaker label as the transcript has it; left as written' })
  @IsOptional()
  @IsString()
  @MaxLength(80, { message: vmsg('maxLength') })
  speaker?: string;
}

/**
 * One person the source system named as present (#1474). A label, never a
 * `users` row: the caller's directory is not ours to match against, so the name
 * is stored as given, trimmed. The trim runs before `@IsNotEmpty`, so a
 * whitespace-only name is a 400 rather than an empty string in the row.
 */
export class NoteParticipantDto {
  @ApiProperty({ description: 'The person’s name as the source wrote it; trimmed, 1–200 characters' })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(200, { message: vmsg('maxLength') })
  name!: string;
}

/**
 * One person on a note's manual roster (#1551, docs/features/89 § Participants).
 * Only what a list can state: `userId`, `external`, `source` and `trackKey` are
 * server-owned, so a body that carries them is stripped rather than trusted.
 */
export class SaveNoteParticipantDto {
  @ApiProperty({ description: 'As the list or the recording has it; trimmed, 1–200 characters' })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(200, { message: vmsg('maxLength') })
  name!: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'The address the list gave; trimmed, a blank value means none. A verified member of this note’s workspace becomes `userId`',
  })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? blankToNull(value) : value))
  @IsOptional()
  @IsEmail()
  email?: string | null;
}

/**
 * The whole list, not a delta: `PUT` replaces it, and `[]` clears it (#1551).
 * `@IsObject({ each: true })` is load-bearing — `@ValidateNested` alone runs
 * its child checks against no metadata for a non-object element, so `['x']`
 * would pass.
 */
export class SaveNoteParticipantsDto {
  @ApiProperty({ type: [SaveNoteParticipantDto], description: 'The whole list, up to 40 people; an empty list clears it' })
  @IsArray()
  @ArrayMaxSize(40, { message: vmsg('arrayMaxSize') })
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => SaveNoteParticipantDto)
  participants!: SaveNoteParticipantDto[];
}

/**
 * What an audio reservation sends: the file's name and claimed type, its
 * claimed size, and its length when the browser read one. Every value is a
 * claim — the bucket's HEAD overrides the size at finalize, and the stored
 * content type is the format's own.
 */
export class NoteAudioDto {
  @ApiProperty({ description: 'The recording’s file name; its extension picks the stored format' })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(300, { message: vmsg('maxLength') })
  filename!: string;

  @ApiProperty({ description: 'The browser’s content type — a fallback only, the extension decides' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100, { message: vmsg('maxLength') })
  contentType!: string;

  @ApiProperty({ description: 'The claimed size in bytes; the stored size is re-read from the bucket' })
  @IsInt()
  @Min(1)
  sizeBytes!: number;

  @ApiPropertyOptional({ description: 'The claimed length in seconds, when the browser knows it' })
  @IsOptional()
  @IsNumber()
  @Min(0)
  durationSeconds?: number;
}

/** `POST /v1/notes/:id/audio` — the re-reservation body: the same claims as a create's `audio`. */
export class ReserveNoteAudioDto extends NoteAudioDto {}

/**
 * A create: a transcript-first one (`manual`, `ready`) or an audio reservation
 * (`audio`, `draft`). `source` and `externalId` came with ingestion (#1473):
 * they are optional, the doc's `POST /v1/notes` row already promised them, and
 * an absent source is derived as it always was.
 */
export class CreateNoteDto {
  @ApiProperty({ description: 'The note’s own title; trimmed, never a page’s title' })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(300, { message: vmsg('maxLength') })
  title!: string;

  @ApiPropertyOptional({ enum: NOTE_SOURCES, description: 'Where the note came from; absent derives it — transcript → manual, recording → audio' })
  @IsOptional()
  @IsIn(NOTE_SOURCES as readonly string[], { message: vmsg('isIn') })
  source?: NoteSource;

  @ApiPropertyOptional({ description: 'The source system’s record id; with the source it is the note’s ingestion key, so a duplicate is a 409' })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(200, { message: vmsg('maxLength') })
  externalId?: string;

  /**
   * Required for a transcript create, skipped when `audio` reserves the
   * recording or `audioUrl` names one instead. `@ValidateIf` can skip a rule but
   * never forbid a second source, and `@IsOptional()` on the other two treats a
   * JSON `null` as absent — so the condition is "no other source at all", and a
   * body with none fails here. A body carrying two passes this DTO and is
   * refused by the service (400 `oneSource`), which is the only place a second
   * source can be forbidden.
   */
  @ApiPropertyOptional({ type: [NoteSegmentDto], description: 'The transcript in order; 1–2000 segments. Omit only when `audio` reserves a recording or `audioUrl` names one' })
  @ValidateIf((o: CreateNoteDto) => !o.audio && !o.audioUrl)
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(2000)
  @ValidateNested({ each: true })
  @Type(() => NoteSegmentDto)
  transcript?: NoteSegmentDto[];

  @ApiPropertyOptional({ type: NoteAudioDto, description: 'Reserve the note’s audio instead of sending a transcript; the note starts at `draft`' })
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => NoteAudioDto)
  audio?: NoteAudioDto;

  @ApiPropertyOptional({ description: 'An https URL of the recording; the worker fetches it once through safeFetch and the link is never stored on the note' })
  @IsOptional()
  @IsString()
  @MaxLength(2048, { message: vmsg('maxLength') })
  audioUrl?: string;

  @ApiPropertyOptional({ description: 'When the thing happened (ISO 8601), not when the row was made' })
  @IsOptional()
  @IsISO8601()
  occurredAt?: string;

  @ApiPropertyOptional({ description: 'The transcript’s language, as the caller read it; an audio create leaves it for the transcription to decide' })
  @IsOptional()
  @IsString()
  @MaxLength(16, { message: vmsg('maxLength') })
  language?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'Optional filing; a pinned key files to its own workspace' })
  @IsOptional()
  @IsUUID()
  workspaceId?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'Optional filing; accepted only for a project you can read now, and it files the note to that project’s workspace' })
  @IsOptional()
  @IsUUID()
  projectId?: string;

  /**
   * Who was in the room (#1474). `@IsObject({ each: true })` is load-bearing:
   * `@ValidateNested()` alone runs its child checks against no metadata for a
   * non-object element, so `['x']` and `[null]` would pass and the row would
   * store a name that is not a name. `[]` is accepted and stores NULL — an
   * empty list is no list, and the column is nullable rather than empty-array.
   */
  @ApiPropertyOptional({
    type: [NoteParticipantDto],
    description: 'Who was in the room, as the caller knows it; up to 40 names, each 1–200 characters. Omitted or empty stores none',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(40, { message: vmsg('arrayMaxSize') })
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => NoteParticipantDto)
  participants?: NoteParticipantDto[];

  /**
   * The audit narrow (#1474), stored by the same `normalizeAuditScope` the
   * PATCH uses — never a second parser. `@IsOptional()` skips `null` as well as
   * `undefined`, which is exactly "absent or null reads as `all`".
   */
  @ApiPropertyOptional({ type: () => NoteAuditScopeDto, nullable: true, description: 'The audit narrow; absent or null reads as all' })
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => NoteAuditScopeDto)
  auditScope?: NoteAuditScopeDto | null;
}

/**
 * The audit narrow (#1390 § Cross-workspace audit). `all` (or null) is every
 * membership; `projects` only those listed; `none` never audits. `projectIds`
 * is validated only for `projects` — for the other modes `@ValidateIf` skips it,
 * and the service stores `{ mode }` alone, so a meaningless list is dropped
 * rather than kept as dead JSON.
 */
export class NoteAuditScopeDto {
  @ApiProperty({ enum: NOTE_AUDIT_MODES, description: 'Which memberships the auditor may read' })
  @IsIn(NOTE_AUDIT_MODES as readonly string[], { message: vmsg('isIn') })
  mode!: NoteAuditMode;

  @ApiPropertyOptional({ type: [String], format: 'uuid', description: 'Required with mode=projects; 1–100, only projects you can read now' })
  @ValidateIf((o: NoteAuditScopeDto) => o.mode === 'projects')
  @ArrayNotEmpty()
  @ArrayMaxSize(100, { message: vmsg('arrayMaxSize') })
  @IsUUID('all', { each: true, message: vmsg('isUuid') })
  projectIds?: string[];
}

/**
 * `PATCH /v1/notes/:id` — every field optional; `null` clears a filing or the
 * scope, an absent field is left alone. `title` is not nullable: the column is
 * required, so an explicit `null` is a 400 (`@ValidateIf` on absence rather than
 * `@IsOptional`, which would skip `null` too and reach `.trim()`).
 */
export class UpdateNoteDto {
  @ApiPropertyOptional({ description: 'The note’s own title; trimmed, never a page’s title' })
  @ValidateIf((o: UpdateNoteDto) => o.title !== undefined)
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(300, { message: vmsg('maxLength') })
  title?: string;

  @ApiPropertyOptional({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'File the note to a workspace you can read; null unfiles it and its project',
  })
  @IsOptional()
  @IsUUID()
  workspaceId?: string | null;

  @ApiPropertyOptional({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'File the note to a readable project (its workspace too); null clears the project only',
  })
  @IsOptional()
  @IsUUID()
  projectId?: string | null;

  @ApiPropertyOptional({ type: NoteAuditScopeDto, nullable: true, description: 'The audit narrow; null clears it, which reads as all' })
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => NoteAuditScopeDto)
  auditScope?: NoteAuditScopeDto | null;
}

/** The owner's library, newest first, cursor-paged. */
export class ListNotesQueryDto {
  @ApiPropertyOptional({ format: 'uuid', description: 'Only notes filed to this workspace' })
  @IsOptional()
  @IsUUID()
  workspaceId?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'Only notes filed to this project' })
  @IsOptional()
  @IsUUID()
  projectId?: string;

  @ApiPropertyOptional({ enum: NOTE_STATUSES, description: 'Only notes in this state' })
  @IsOptional()
  @IsIn(NOTE_STATUSES as readonly string[], { message: vmsg('isIn') })
  status?: NoteStatus;

  /**
   * Only notes filed nowhere. The transform is the explicit one on purpose:
   * `@Type(() => Boolean)` maps the query string `'false'` to `true` (a non-empty
   * string is truthy), which would make the filter a lie — so `'true'` and
   * `'false'` are read here, and anything else falls through to `@IsBoolean`.
   */
  @ApiPropertyOptional({
    description: 'Only notes filed nowhere; naming `workspaceId` or `projectId` with it is a 400 — the two contradict',
  })
  @Transform(({ value }: { value: unknown }) => (value === 'true' ? true : value === 'false' ? false : value))
  @IsOptional()
  @IsBoolean()
  unfiled?: boolean;

  @ApiPropertyOptional({ description: 'The previous page’s nextCursor; malformed is a 400, never a restart' })
  @IsOptional()
  @IsString()
  @MaxLength(80, { message: vmsg('maxLength') })
  cursor?: string;

  @ApiPropertyOptional({ description: 'Page size, 1–100; 50 when omitted' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 50;
}

/**
 * `GET /v1/notes/search` (#1395): the owner's own index, by their own words.
 *
 * `q` is trimmed, so a blank query is a 400 from `@IsNotEmpty` rather than a
 * `tsquery` built from nothing — the service never sees one. `workspaceId`
 * narrows to one filing and is held to the key's pin exactly as `list` is: a
 * pinned key naming another workspace is a 403, never a silent rewrite.
 */
export class SearchNotesQueryDto {
  @ApiProperty({ description: 'What to look for, in your own words' })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(512, { message: vmsg('maxLength') })
  q!: string;

  @ApiPropertyOptional({ description: 'Hits to return, 1–50; 20 when omitted' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number = 20;

  @ApiPropertyOptional({ format: 'uuid', description: 'Only notes filed to this workspace' })
  @IsOptional()
  @IsUUID()
  workspaceId?: string;
}
