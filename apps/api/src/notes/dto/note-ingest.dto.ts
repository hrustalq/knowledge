import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsISO8601,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { NOTE_INGEST_SOURCES, type NoteIngestSource } from '@knowledge/contracts';
import { vmsg } from '../../common/validation.js';
import { NoteAuditScopeDto, NoteParticipantDto, NoteSegmentDto } from './notes.dto.js';

/**
 * `POST /v1/notes/ingest` (#1473, docs/features/88 § Route sketch): what a
 * signed caller sends. Deliberately not `CreateNoteDto` — a delivery names its
 * source and the source's record id (both required, because they are the
 * idempotency key) and carries exactly one of a transcript or an `https`
 * recording link. It has no `audio` reservation and no `workspaceId`: a webhook
 * has no browser, no file and no workspace. A `projectId` is allowed (#1474) —
 * it is a filing hint the owner can read, and the create files the note to that
 * project's workspace.
 *
 * The key's own source is checked against `source` in the ingest flow; this
 * class only says the value is one a note can carry.
 */
export class NoteIngestDto {
  @ApiProperty({ description: 'The note’s own title; trimmed' })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(300, { message: vmsg('maxLength') })
  title!: string;

  @ApiProperty({ enum: NOTE_INGEST_SOURCES, description: 'The system pushing the note; must match the key’s own source' })
  @IsIn(NOTE_INGEST_SOURCES as readonly string[], { message: vmsg('isIn') })
  source!: NoteIngestSource;

  @ApiProperty({ description: 'The source system’s record id; (owner, source, externalId) is the idempotency key' })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(200, { message: vmsg('maxLength') })
  externalId!: string;

  @ApiPropertyOptional({ description: 'When the thing happened (ISO 8601), not when the row was made' })
  @IsOptional()
  @IsISO8601()
  occurredAt?: string;

  /**
   * Required unless `audioUrl` is sent instead. `@ValidateIf` can skip a rule
   * but never forbid a second source — a body carrying both passes this DTO
   * and is refused by `NotesService.create` (400 `oneSource`), the one place a
   * second source can be forbidden.
   */
  @ApiPropertyOptional({ type: [NoteSegmentDto], description: 'The transcript in order; 1–2000 segments. Exactly one of this and `audioUrl`' })
  @ValidateIf((o: NoteIngestDto) => !o.audioUrl)
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(2000)
  @ValidateNested({ each: true })
  @Type(() => NoteSegmentDto)
  transcript?: NoteSegmentDto[];

  @ApiPropertyOptional({ description: 'An https URL of the recording; the worker fetches it once. Exactly one of this and `transcript`' })
  @ValidateIf((o: NoteIngestDto) => !o.transcript)
  @IsString()
  @MaxLength(2048, { message: vmsg('maxLength') })
  audioUrl?: string;

  /**
   * Who was in the room (#1474): the same shape and the same limits as the REST
   * create's field, because both doors hand the same `create` the same values.
   * `@IsObject({ each: true })` keeps `['x']` and `[null]` out — nested
   * validation alone does not.
   */
  @ApiPropertyOptional({
    type: [NoteParticipantDto],
    description: 'Who was in the room, as the source system named them; up to 40 names, each 1–200 characters',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(40, { message: vmsg('arrayMaxSize') })
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => NoteParticipantDto)
  participants?: NoteParticipantDto[];

  /**
   * The project the note is filed to (#1474). Only the shape is checked here:
   * `NotesService.create` runs `requireReadableProject`, so an absent or
   * unreadable project is the same 400 `error.project.notFound` before any row,
   * and the note is filed to that project's workspace.
   */
  @ApiPropertyOptional({ format: 'uuid', description: 'File the note to a project the owner can read; it files the note to that project’s workspace' })
  @IsOptional()
  @IsUUID()
  projectId?: string;

  /**
   * The audit narrow (#1474): the same `NoteAuditScopeDto` the REST create and
   * patch take, normalized by the shipped private `normalizeAuditScope` — never
   * a second parser. `@IsOptional()` skips `null` too, which is "absent reads as
   * `all`"; `{ mode: 'none' }` is stored, so a later re-audit refuses the note.
   */
  @ApiPropertyOptional({ type: () => NoteAuditScopeDto, nullable: true, description: 'The audit narrow; absent or null reads as all, none never audits' })
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => NoteAuditScopeDto)
  auditScope?: NoteAuditScopeDto | null;
}

/**
 * `POST /v1/me/notes/ingest-keys` (#1473): the source the key may write and
 * the person's own name for it. Two keys with the same label for one source
 * are refused — the pair is the row's unique key, and a rotate is how a secret
 * is changed.
 */
export class CreateNoteIngestKeyDto {
  @ApiProperty({ enum: NOTE_INGEST_SOURCES, description: 'The system this key may push notes for; it cannot write another' })
  @IsIn(NOTE_INGEST_SOURCES as readonly string[], { message: vmsg('isIn') })
  source!: NoteIngestSource;

  @ApiProperty({ description: 'Your own name for the key, e.g. the integration it belongs to; trimmed' })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(100, { message: vmsg('maxLength') })
  label!: string;
}
