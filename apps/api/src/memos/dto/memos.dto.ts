import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsObject,
  IsOptional,
  IsPositive,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { MEMO_TYPE_KEY_RE } from '@knowledge/contracts';
import { blankToNull } from '@knowledge/utils/blank-to-null';
import { vmsg } from '../../common/validation.js';

export class RenameMemoDto {
  @ApiPropertyOptional({ description: 'Shown in the list and on the memo; a Plaud memo keeps Plaud\'s own name as its filename' })
  @IsOptional()
  @IsString()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsNotEmpty()
  @MaxLength(300, { message: vmsg('maxLength') })
  title?: string;

  @ApiPropertyOptional({ type: String, nullable: true, description: 'A memo type\'s key from GET /v1/memos/types, or null for none' })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Matches(MEMO_TYPE_KEY_RE)
  type?: string | null;

  @ApiPropertyOptional({ type: [String], description: 'Topic tags: trimmed, lower-cased, at most five kept' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @MaxLength(60, { each: true })
  tags?: string[];
}

export class ConfirmMemoDto {
  @ApiProperty({ type: String, nullable: true, description: 'A memo type\'s key, or null for none' })
  @ValidateIf((_, value) => value !== null)
  @Matches(MEMO_TYPE_KEY_RE)
  type!: string | null;

  @ApiProperty({ format: 'uuid', description: 'The project the memo is filed into and analysed against' })
  @IsUUID()
  projectId!: string;

  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @MaxLength(60, { each: true })
  tags!: string[];
}

export class MemoTypesQueryDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  workspaceId!: string;
}

export class SaveMemoTypeDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  workspaceId!: string;

  @ApiPropertyOptional({ type: String, nullable: true, description: 'Null or empty = the built-in name; required for a type of your own' })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MaxLength(80, { message: vmsg('maxLength') })
  name?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, description: 'How the agent treats a recording of this kind. Null or empty = the built-in guidance' })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MaxLength(4000, { message: vmsg('maxLength') })
  guidance?: string | null;

  @ApiPropertyOptional({ description: 'Hidden types are not offered; memos already of the type keep it' })
  @IsOptional()
  @IsBoolean()
  hidden?: boolean;

  @ApiPropertyOptional({ type: String, format: 'uuid', nullable: true, description: 'Where a memo detected as this type goes; null = the project it arrived in' })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsUUID()
  projectId?: string | null;

  @ApiPropertyOptional({ description: 'A memo detected as this type is analysed without waiting for its owner\'s confirm' })
  @IsOptional()
  @IsBoolean()
  auto?: boolean;
}

export class MatchMemoSpeakerDto {
  @ApiProperty({ description: 'A speaker label exactly as the transcript has it' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(300, { message: vmsg('maxLength') })
  label!: string;

  @ApiProperty({ type: String, format: 'uuid', nullable: true, description: 'A member of the workspace, or null for nobody here' })
  @ValidateIf((_, value) => value !== null)
  @IsUUID()
  userId!: string | null;
}

/**
 * One person on the uploader's manual roster (#1414, docs/features/89 §
 * Participants). Only what a list can state: `userId`, `external`, `source`
 * and `trackKey` are server-owned, so a body that carries them is stripped
 * rather than trusted.
 */
export class SaveMemoParticipantDto {
  @ApiProperty({ description: 'As the list or the recording has it; trimmed, 1–200 characters' })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(200, { message: vmsg('maxLength') })
  name!: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'The address the list gave; trimmed, a blank value means none. A verified member of this workspace becomes `userId`',
  })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? blankToNull(value) : value))
  @IsOptional()
  @IsEmail()
  email?: string | null;
}

/**
 * The whole list, not a delta: `PUT` replaces it, and `[]` clears it (#1414).
 * `@IsObject({ each: true })` is load-bearing — `@ValidateNested` alone runs
 * its child checks against no metadata for a non-object element, so `['x']`
 * would pass.
 */
export class SaveMemoParticipantsDto {
  @ApiProperty({ type: [SaveMemoParticipantDto], description: 'The whole list, up to 100 people; an empty list clears it' })
  @IsArray()
  @ArrayMaxSize(100, { message: vmsg('arrayMaxSize') })
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => SaveMemoParticipantDto)
  participants!: SaveMemoParticipantDto[];
}

/**
 * One track of a per-speaker recording (#1415, docs/features/89 § Separate
 * tracks). Only what the caller can know: the object key is the server's,
 * derived under the memo's prefix once the memo id exists.
 */
export class MemoTrackDto {
  @ApiProperty({ description: 'Unique within the memo; the speaker label when no participant matches' })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(80, { message: vmsg('maxLength') })
  key!: string;

  @ApiProperty({ description: 'The participant this track belongs to, as the source names them; 1–200 characters' })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(200, { message: vmsg('maxLength') })
  participantExternalId!: string;

  @ApiProperty({ description: 'The track file’s name — its extension decides the format, as the memo’s own filename does' })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(255, { message: vmsg('maxLength') })
  filename!: string;

  @ApiProperty({ description: 'Claimed size; re-checked against the bucket at finalize' })
  @IsInt()
  @IsPositive()
  sizeBytes!: number;
}

export class CreateMemoDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  workspaceId!: string;

  @ApiProperty({ format: 'uuid', description: 'The project the memo belongs to; its proposals are filed there' })
  @IsUUID()
  projectId!: string;

  @ApiPropertyOptional({
    type: [MemoTrackDto],
    description: 'Per-speaker tracks, an alternative to the single file: a memo is one or the other, never both. Up to 50',
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => MemoTrackDto)
  tracks?: MemoTrackDto[];

  @ApiProperty({ description: 'Original filename — its extension decides the format' })
  @ValidateIf((o: CreateMemoDto) => !o.tracks?.length)
  @IsString()
  @IsNotEmpty()
  @MaxLength(255, { message: vmsg('maxLength') })
  filename?: string;

  @ApiProperty()
  @ValidateIf((o: CreateMemoDto) => !o.tracks?.length)
  @IsString()
  contentType?: string;

  @ApiProperty({ description: 'Claimed size; re-checked against the bucket at finalize' })
  @ValidateIf((o: CreateMemoDto) => !o.tracks?.length)
  @IsInt()
  @IsPositive()
  sizeBytes?: number;

  @ApiPropertyOptional({ description: 'Shown in the list; defaults to the filename without its extension' })
  @IsOptional()
  @IsString()
  @MaxLength(300, { message: vmsg('maxLength') })
  title?: string;

  @ApiPropertyOptional({ description: 'Length the browser read from the file, refused early when over the ceiling' })
  @IsOptional()
  @IsNumber()
  @IsPositive()
  durationSeconds?: number;
}

export class ListMemosQueryDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  workspaceId!: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  projectId?: string;

  @ApiPropertyOptional({ description: 'Only memos of this type' })
  @IsOptional()
  @Matches(MEMO_TYPE_KEY_RE)
  type?: string;

  @ApiPropertyOptional({ description: 'Only memos carrying this tag' })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  tag?: string;
}

export class ImportPlaudMemoDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  workspaceId!: string;

  @ApiProperty({ format: 'uuid', description: 'The project the memo belongs to; its proposals are filed there' })
  @IsUUID()
  projectId!: string;

  @ApiProperty({ description: 'The recording\'s id in the caller\'s Plaud account' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(200, { message: vmsg('maxLength') })
  fileId!: string;
}
