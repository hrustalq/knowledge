import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, MaxLength, Min,
} from 'class-validator';
import { BOARD_KINDS, BOARD_STATUSES, type BoardStatus, type BoardTaskInfo } from '@knowledge/contracts';
import type { BoardFilter } from './board-tools.js';

// Explicit on purpose: `@Type(() => Boolean)` reads the query string 'false' as true.
function flag({ value }: { value: unknown }) {
  if (value === 'true' || value === 'false') return value === 'true';
  return value;
}
const list = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.split(',').map(s => s.trim()) : value);

/** The board filters of the MCP and chat tools, as query parameters. */
export class BoardFilterQuery implements BoardFilter {
  @ApiPropertyOptional({ enum: BOARD_STATUSES, isArray: true, description: 'Any of these lanes; repeat the parameter or separate with commas' })
  @Transform(list)
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(BOARD_STATUSES.length)
  @IsIn(BOARD_STATUSES, { each: true })
  status?: BoardStatus[];

  @ApiPropertyOptional({ description: 'true: waits on an unfinished blockedBy task. false: nothing blocks it' })
  @Transform(flag)
  @IsOptional()
  @IsBoolean()
  blocked?: boolean;

  @ApiPropertyOptional({ format: 'uuid', description: 'Linked to this page' })
  @IsOptional()
  @IsUUID()
  documentId?: string;

  @ApiPropertyOptional({ description: 'true: has a source page the reader may open. false: has none' })
  @Transform(flag)
  @IsOptional()
  @IsBoolean()
  hasDocuments?: boolean;

  @ApiPropertyOptional({ description: 'Exact area, case-insensitive. Empty: tasks without an area' })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  area?: string;

  @ApiPropertyOptional({ description: 'Carries this tag' })
  @IsOptional()
  @IsString()
  @Matches(/\S/)
  @MaxLength(48)
  tag?: string;
}

export class WorkspaceBoardQuery extends BoardFilterQuery {
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  projectId?: string;
}

export class BoardTaskDto {
  @ApiProperty()
  @IsString()
  @Matches(/\S/)
  @MaxLength(240)
  title!: string;

  @ApiProperty()
  @IsString()
  @MaxLength(16000)
  description!: string;

  @ApiProperty({ enum: BOARD_KINDS })
  @IsIn(BOARD_KINDS)
  kind!: BoardTaskInfo['kind'];

  @ApiProperty({ enum: BOARD_STATUSES })
  @IsIn(BOARD_STATUSES)
  status!: BoardStatus;

  @ApiPropertyOptional({ type: Number, nullable: true })
  @IsOptional()
  @IsInt()
  @Min(1)
  parentId?: number | null;

  @ApiProperty({ type: [Number] })
  @IsArray()
  @IsInt({ each: true })
  @ArrayUnique()
  @ArrayMaxSize(100)
  blockedBy!: number[];

  @ApiProperty({ type: [Number] })
  @IsArray()
  @IsInt({ each: true })
  @ArrayUnique()
  @ArrayMaxSize(100)
  related!: number[];

  @ApiProperty({ type: [String] })
  @IsArray()
  @IsUUID('all', { each: true })
  @ArrayUnique()
  @ArrayMaxSize(100)
  documentIds!: string[];

  @ApiProperty()
  @IsString()
  @MaxLength(80)
  area!: string;

  @ApiProperty({ type: [String] })
  @IsArray()
  @IsString({ each: true })
  @MaxLength(48, { each: true })
  @ArrayMaxSize(32)
  tags!: string[];

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @IsUUID()
  releaseId?: string | null;

  @ApiPropertyOptional({ type: [String], description: 'New child tasks, created in the same transaction.' })
  @IsOptional()
  @IsArray()
  @Matches(/\S/, { each: true })
  @MaxLength(240, { each: true })
  @ArrayMaxSize(50)
  children?: string[];
}

export class EditBoardTaskDto extends BoardTaskDto {
  @ApiPropertyOptional({ type: [String], description: 'Visible source links to remove. Omitted links are preserved.' })
  @IsOptional()
  @IsArray()
  @IsUUID('all', { each: true })
  @ArrayUnique()
  @ArrayMaxSize(100)
  unlinkDocumentIds?: string[];


  @ApiProperty()
  @IsInt()
  @Min(1)
  version!: number;
}

export class CheckpointQuery {
  @ApiProperty({ enum: ['private', 'project'] })
  @IsIn(['private', 'project'])
  audience!: 'private' | 'project';
}

/** Validated again by checkpointSave so REST and MCP accept the same note. */
export class EditCheckpointDto extends CheckpointQuery {
  @ApiProperty() @IsInt() @Min(0) expectedVersion!: number;
  @ApiProperty() @IsInt() @Min(1) taskVersion!: number;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() delete?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(800) progress?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(360) nextAction?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(400) tests?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(400) ruledOut?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(64) headSha?: string;
  @ApiPropertyOptional({ type: [String] }) @IsOptional() @IsArray() @ArrayMaxSize(8)
  @IsString({ each: true }) @MaxLength(240, { each: true }) files?: string[];
  @ApiPropertyOptional({ type: [String] }) @IsOptional() @IsArray() @ArrayMaxSize(2)
  @IsUUID('all', { each: true }) documentIds?: string[];
  @ApiPropertyOptional() @IsOptional() @IsUUID() proposalId?: string;
}
