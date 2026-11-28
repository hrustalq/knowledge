import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { NOTE_STATUSES, type NoteStatus } from '@knowledge/contracts';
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
 * A transcript-first create: `manual` by definition, so `source` and
 * `externalId` are not fields here — they arrive with ingestion (#1397).
 */
export class CreateNoteDto {
  @ApiProperty({ description: 'The note’s own title; trimmed, never a page’s title' })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(300, { message: vmsg('maxLength') })
  title!: string;

  @ApiProperty({ type: [NoteSegmentDto], description: 'The transcript in order; 1–2000 segments' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(2000)
  @ValidateNested({ each: true })
  @Type(() => NoteSegmentDto)
  transcript!: NoteSegmentDto[];

  @ApiPropertyOptional({ description: 'When the thing happened (ISO 8601), not when the row was made' })
  @IsOptional()
  @IsISO8601()
  occurredAt?: string;

  @ApiPropertyOptional({ description: 'The transcript’s language, as the caller read it' })
  @IsOptional()
  @IsString()
  @MaxLength(16, { message: vmsg('maxLength') })
  language?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'Optional filing; a pinned key files to its own workspace' })
  @IsOptional()
  @IsUUID()
  workspaceId?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'Optional project reference; grants nothing and is not checked until #1409' })
  @IsOptional()
  @IsUUID()
  projectId?: string;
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
