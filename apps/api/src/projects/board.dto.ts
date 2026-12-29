import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayUnique, IsArray, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, MaxLength, Min } from 'class-validator';
import { BOARD_KINDS, BOARD_STATUSES, type BoardStatus, type BoardTaskInfo } from '@knowledge/contracts';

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
