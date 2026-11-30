import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { NOTE_INGEST_SOURCES, type NoteIngestSource } from '@knowledge/contracts';
import { vmsg } from '../../common/validation.js';
import { NoteSegmentDto } from './notes.dto.js';

/**
 * `POST /v1/notes/ingest` (#1473, docs/features/88 § Route sketch): what a
 * signed caller sends. Deliberately not `CreateNoteDto` — a delivery names its
 * source and the source's record id (both required, because they are the
 * idempotency key) and carries exactly one of a transcript or an `https`
 * recording link. It has no `audio` reservation and no filing: a webhook has
 * no browser, no file and no workspace.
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
