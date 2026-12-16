import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import {
  MEMORY_REFERENCE_BUDGETS,
  MEMORY_TAGS_MATCH,
  MEMORY_UNIT_KINDS,
  type MemoryModelTriggerMode,
  type MemoryReferenceBudget,
  type MemoryTagsMatch,
  type MemoryUnitKind,
} from '@knowledge/contracts';
import { ASCII_CONTROLS } from '../common/ascii-controls.js';
import { vmsg } from '../common/validation.js';

/**
 * Request bodies of the native memory API (#1763), `/v1/memory/banks…`:
 * camelCase and this platform's shapes. The Hindsight wire's snake_case bodies
 * stay in `memory.dto.ts` and never reach the generated client.
 */

/** A query parameter sent once arrives as a string, sent twice as a list. */
function asList({ value }: { value: unknown }) {
  if (value == null) return undefined;
  return Array.isArray(value) ? value : [value];
}

const asBoolean = ({ value }: { value: unknown }) =>
  value == null ? undefined : value === true || value === 'true';

// A bank id is the client's free text, so it travels in URLs and logs: bounded, and printable.
const BANK_ID = new RegExp(`^[^${ASCII_CONTROLS}]{1,200}$`);

/** How a bank's memory model reads what it is told: 1–5 on each trait. */
export class MemoryDispositionDto {
  @ApiProperty({ minimum: 1, maximum: 5, description: 'Treat memories as claims, not facts' })
  @IsInt()
  @Min(1)
  @Max(5)
  skepticism!: number;

  @ApiProperty({ minimum: 1, maximum: 5 })
  @IsInt()
  @Min(1)
  @Max(5)
  literalism!: number;

  @ApiProperty({ minimum: 1, maximum: 5 })
  @IsInt()
  @Min(1)
  @Max(5)
  empathy!: number;
}

export class CreateMemoryBankDto {
  @ApiProperty({ format: 'uuid', description: 'The workspace the bank belongs to' })
  @IsUUID()
  workspaceId!: string;

  @ApiProperty({ description: 'The client\'s name for the bank, as it appears in paths and the MCP URL' })
  @IsString()
  @Matches(BANK_ID, { message: vmsg('maxLength') })
  bankId!: string;

  @ApiPropertyOptional({ description: 'A display name; the bank id when left out' })
  @IsOptional()
  @IsString()
  @MaxLength(200, { message: vmsg('maxLength') })
  name?: string;

  @ApiPropertyOptional({ description: 'What this bank is for; consolidation and reflect read it' })
  @IsOptional()
  @IsString()
  @MaxLength(4000, { message: vmsg('maxLength') })
  mission?: string;

  @ApiPropertyOptional({ type: String, format: 'uuid', nullable: true, description: 'The project whose restriction the bank follows, or null for the whole workspace' })
  @IsOptional()
  @IsUUID()
  projectId?: string | null;
}

/** `PATCH /v1/memory/banks/:id`: rebind the bank to a project or the workspace, and/or update its profile. */
export class UpdateMemoryBankDto {
  @ApiPropertyOptional({ type: String, format: 'uuid', nullable: true, description: 'The project whose restriction the bank follows, or null for the whole workspace' })
  @IsOptional()
  @IsUUID()
  projectId?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(200, { message: vmsg('maxLength') })
  name?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, description: 'What this bank is for' })
  @IsOptional()
  @IsString()
  @MaxLength(4000, { message: vmsg('maxLength') })
  mission?: string | null;

  @ApiPropertyOptional({ type: MemoryDispositionDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => MemoryDispositionDto)
  disposition?: MemoryDispositionDto;
}

/** `PUT /v1/memory/banks/:id/profile`. */
export class MemoryBankProfileDto {
  @ApiPropertyOptional({ type: String, nullable: true, description: 'What this bank is for' })
  @IsOptional()
  @IsString()
  @MaxLength(4000, { message: vmsg('maxLength') })
  mission?: string | null;

  @ApiPropertyOptional({ type: MemoryDispositionDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => MemoryDispositionDto)
  disposition?: MemoryDispositionDto;
}

/** One tag rule of a consolidation strategy: the memories whose tags it matches. */
export class MemoryConsolidationScopeRuleDto {
  @ApiPropertyOptional({ type: [String], description: 'Tag patterns; `*` matches any run of characters' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  tags?: string[];

  @ApiPropertyOptional({ enum: ['all', 'exact'], description: '`all` (the default) wants every pattern matched, `exact` a one-to-one pairing' })
  @IsOptional()
  @IsIn(['all', 'exact'])
  tagsMatch?: 'all' | 'exact';
}

/** One tag-scoped observation strategy (#1157): first match wins whole; an unset field inherits the bank's own. */
export class MemoryConsolidationStrategyDto {
  @ApiPropertyOptional({ type: [MemoryConsolidationScopeRuleDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => MemoryConsolidationScopeRuleDto)
  scopes?: MemoryConsolidationScopeRuleDto[];

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(4000, { message: vmsg('maxLength') })
  observationsMission?: string | null;

  @ApiPropertyOptional({ type: Number, nullable: true, description: '-1 = no cap' })
  @IsOptional()
  @IsInt()
  @Min(-1)
  maxObservationsPerScope?: number | null;

  @ApiPropertyOptional({ type: Number, nullable: true, description: '-1 = no cap' })
  @IsOptional()
  @IsInt()
  @Min(-1)
  consolidationSourceFactsMaxTokens?: number | null;

  @ApiPropertyOptional({ type: Number, nullable: true, description: '-1 = no cap' })
  @IsOptional()
  @IsInt()
  @Min(-1)
  consolidationSourceFactsMaxTokensPerObservation?: number | null;
}

/** `PATCH /v1/memory/banks/:id/settings`: a field left out is left as it is; null resets it. */
export class UpdateMemoryBankSettingsDto {
  @ApiPropertyOptional({ type: Boolean, nullable: true, description: 'Whether consolidation builds observations at all; null = the platform default' })
  @IsOptional()
  @IsBoolean()
  enableObservations?: boolean | null;

  @ApiPropertyOptional({ type: String, nullable: true, description: 'The bank\'s mission as reflect reads it (4000 characters at most)' })
  @IsOptional()
  @IsString()
  @MaxLength(4000, { message: vmsg('maxLength') })
  reflectMission?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, description: 'The mission consolidation reads; null = the reflect mission' })
  @IsOptional()
  @IsString()
  @MaxLength(4000, { message: vmsg('maxLength') })
  observationsMission?: string | null;

  @ApiPropertyOptional({ type: Number, nullable: true, description: '-1 = no cap; null = the platform default' })
  @IsOptional()
  @IsInt()
  @Min(-1)
  maxObservationsPerScope?: number | null;

  @ApiPropertyOptional({ type: Number, nullable: true, description: '-1 = no cap; null = the platform default' })
  @IsOptional()
  @IsInt()
  @Min(-1)
  consolidationSourceFactsMaxTokens?: number | null;

  @ApiPropertyOptional({ type: Number, nullable: true, description: '-1 = no cap; null = the platform default' })
  @IsOptional()
  @IsInt()
  @Min(-1)
  consolidationSourceFactsMaxTokensPerObservation?: number | null;

  @ApiPropertyOptional({ type: [MemoryConsolidationStrategyDto], nullable: true, description: 'At most 20 strategies; null clears them' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => MemoryConsolidationStrategyDto)
  consolidationStrategies?: MemoryConsolidationStrategyDto[] | null;

  @ApiPropertyOptional({ type: MemoryDispositionDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => MemoryDispositionDto)
  disposition?: MemoryDispositionDto;
}

/** One entity a retain item names, as the client wrote it. */
export class MemoryRetainEntityDto {
  @ApiProperty({ description: 'The entity\'s name as written' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(120, { message: vmsg('maxLength') })
  text!: string;

  @ApiPropertyOptional({ description: 'The entity\'s type, e.g. `person`, `service`' })
  @IsOptional()
  @IsString()
  @MaxLength(40, { message: vmsg('maxLength') })
  type?: string;
}

/** One thing to remember. Agent input: masked and stored as written. */
export class MemoryRetainItemDto {
  @ApiProperty({ description: 'The text to retain' })
  @IsString()
  @IsNotEmpty()
  content!: string;

  @ApiPropertyOptional({ description: 'When or where it was said, as context for consolidation' })
  @IsOptional()
  @IsString()
  @MaxLength(2000, { message: vmsg('maxLength') })
  context?: string;

  @ApiPropertyOptional({ description: 'Re-retaining the same documentId replaces it, and appends with updateMode `append`' })
  @IsOptional()
  @IsString()
  @MaxLength(500, { message: vmsg('maxLength') })
  documentId?: string;

  @ApiPropertyOptional({ description: 'ISO date, or `unset` for a timeless item' })
  @IsOptional()
  @IsString()
  timestamp?: string;

  @ApiPropertyOptional({ type: 'object', additionalProperties: true, description: 'Client metadata, kept as strings' })
  @IsOptional()
  @IsObject()
  metadata?: Record<string, unknown>;

  @ApiPropertyOptional({ type: [MemoryRetainEntityDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => MemoryRetainEntityDto)
  entities?: MemoryRetainEntityDto[];

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  tags?: string[];

  @ApiPropertyOptional({ description: 'How this item\'s observations are scoped: combined | shared | per_tag | all_combinations, or a list of tag lists', oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'array', items: { type: 'string' } } }] })
  @IsOptional()
  observationScopes?: unknown;

  @ApiPropertyOptional({ enum: ['replace', 'append'], description: 'What a repeated documentId does with what is already stored' })
  @IsOptional()
  @IsIn(['replace', 'append'])
  updateMode?: 'replace' | 'append';
}

/** `POST /v1/memory/banks/:id/retain`. An editor\'s call; a capture key retains too. */
export class MemoryRetainDto {
  @ApiProperty({ type: [MemoryRetainItemDto], description: 'What to remember' })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => MemoryRetainItemDto)
  items!: MemoryRetainItemDto[];

  @ApiPropertyOptional({ type: [String], description: 'Tags given to every item' })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  documentTags?: string[];

  @ApiPropertyOptional({ description: 'Store an operation for the worker and answer its id at once' })
  @IsOptional()
  @IsBoolean()
  async?: boolean;

  @ApiPropertyOptional({ format: 'uuid', description: 'A client-chosen operation id, so sending the same request twice makes one operation' })
  @IsOptional()
  @IsUUID()
  operationId?: string;
}

export class MemoryTimeWindowDto {
  @ApiProperty({ format: 'date-time' })
  @IsString()
  start!: string;

  @ApiProperty({ format: 'date-time' })
  @IsString()
  end!: string;
}

export class MemoryRecallMinScoresDto {
  @ApiPropertyOptional({ type: Number, nullable: true, description: 'Floor on the semantic leg\'s score' })
  @IsOptional()
  @IsNumber()
  semantic?: number | null;

  @ApiPropertyOptional({ type: Number, nullable: true, description: 'Floor on the keyword leg\'s score' })
  @IsOptional()
  @IsNumber()
  keyword?: number | null;

  @ApiPropertyOptional({ type: Number, nullable: true, description: 'Floor on the reranker\'s score' })
  @IsOptional()
  @IsNumber()
  reranker?: number | null;

  @ApiPropertyOptional({ type: Number, nullable: true, description: 'Floor on the fused score' })
  @IsOptional()
  @IsNumber()
  final?: number | null;
}

export class MemorySourceFactsBudgetDto {
  @ApiPropertyOptional({ type: Number, description: 'Tokens for the whole map; 4096 when left out, -1 for no cap' })
  @IsOptional()
  @IsInt()
  @Min(-1)
  maxTokens?: number;

  @ApiPropertyOptional({ type: Number, description: 'Tokens per observation; -1 (the default) for no cap' })
  @IsOptional()
  @IsInt()
  @Min(-1)
  perObservation?: number;
}

/** `POST /v1/memory/banks/:id/recall`. A viewer\'s call. */
export class MemoryRecallDto {
  @ApiProperty({ description: 'What to look for', maxLength: 4000 })
  @IsString()
  @MinLength(1)
  @MaxLength(4000, { message: vmsg('maxLength') })
  query!: string;

  @ApiPropertyOptional({ type: [String], enum: MEMORY_UNIT_KINDS, description: 'Only these kinds' })
  @IsOptional()
  @IsArray()
  @IsIn([...MEMORY_UNIT_KINDS], { each: true })
  types?: MemoryUnitKind[];

  @ApiPropertyOptional({ type: [String], description: 'Only memories carrying these tags' })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  tags?: string[];

  @ApiPropertyOptional({ enum: MEMORY_TAGS_MATCH, description: 'How `tags` must match; `any` when left out' })
  @IsOptional()
  @IsIn(MEMORY_TAGS_MATCH)
  tagsMatch?: MemoryTagsMatch;

  @ApiPropertyOptional({ enum: MEMORY_REFERENCE_BUDGETS, description: 'How many candidates each leg fetches' })
  @IsOptional()
  @IsIn(MEMORY_REFERENCE_BUDGETS)
  budget?: MemoryReferenceBudget;

  @ApiPropertyOptional({ description: 'Token budget for the returned memories; 4096 when left out, -1 for no cap' })
  @IsOptional()
  @IsInt()
  @Min(-1)
  @Max(200_000)
  maxTokens?: number;

  @ApiPropertyOptional({ type: MemoryTimeWindowDto, description: 'Only memories whose event date falls in this window' })
  @IsOptional()
  @ValidateNested()
  @Type(() => MemoryTimeWindowDto)
  temporalWindow?: MemoryTimeWindowDto;

  @ApiPropertyOptional({ type: MemoryRecallMinScoresDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => MemoryRecallMinScoresDto)
  minScores?: MemoryRecallMinScoresDto;

  @ApiPropertyOptional({ description: 'Let the reranker drop candidates it scores below its floor' })
  @IsOptional()
  @IsBoolean()
  prune?: boolean;

  @ApiPropertyOptional({ description: 'Drop a raw fact a returned observation stands on, and backfill' })
  @IsOptional()
  @IsBoolean()
  preferObservations?: boolean;

  @ApiPropertyOptional({ type: MemorySourceFactsBudgetDto, description: 'Include the facts the returned observations stand on' })
  @IsOptional()
  @ValidateNested()
  @Type(() => MemorySourceFactsBudgetDto)
  sourceFacts?: MemorySourceFactsBudgetDto;
}

/** `POST /v1/memory/banks/:id/reflect`. A viewer\'s call, like the recall it starts with. */
export class MemoryReflectDto {
  @ApiProperty({ description: 'The question to answer from memory', maxLength: 4000 })
  @IsString()
  @MinLength(1)
  @MaxLength(4000, { message: vmsg('maxLength') })
  query!: string;

  @ApiPropertyOptional({ description: 'Extra context, appended to the query' })
  @IsOptional()
  @IsString()
  @MaxLength(4000, { message: vmsg('maxLength') })
  context?: string;

  @ApiPropertyOptional({ enum: MEMORY_REFERENCE_BUDGETS })
  @IsOptional()
  @IsIn(MEMORY_REFERENCE_BUDGETS)
  budget?: MemoryReferenceBudget;

  @ApiPropertyOptional({ description: 'Token budget for the memories the first recall reads' })
  @IsOptional()
  @IsInt()
  @Min(-1)
  @Max(200_000)
  maxTokens?: number;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  tags?: string[];

  @ApiPropertyOptional({ enum: MEMORY_TAGS_MATCH })
  @IsOptional()
  @IsIn(MEMORY_TAGS_MATCH)
  tagsMatch?: MemoryTagsMatch;

  @ApiPropertyOptional({ type: [String], enum: MEMORY_UNIT_KINDS, description: 'Only these kinds of memory' })
  @IsOptional()
  @IsArray()
  @IsIn([...MEMORY_UNIT_KINDS], { each: true })
  factTypes?: MemoryUnitKind[];

  @ApiPropertyOptional({ description: 'Apply every active directive of the bank, ignoring tag scope' })
  @IsOptional()
  @IsBoolean()
  applyAllDirectives?: boolean;

  @ApiPropertyOptional({ description: 'Answer without the bank\'s mental models' })
  @IsOptional()
  @IsBoolean()
  excludeMentalModels?: boolean;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  excludeMentalModelIds?: string[];

  @ApiPropertyOptional({ type: 'object', additionalProperties: true, description: 'A JSON Schema the answer is also returned as' })
  @IsOptional()
  @IsObject()
  responseSchema?: Record<string, unknown>;

  @ApiPropertyOptional({ description: 'List the memories, models and directives the answer was written from' })
  @IsOptional()
  @IsBoolean()
  includeFacts?: boolean;
}

/** When a mental model refreshes itself, and what it reads when it does. */
export class MemoryModelTriggerDto {
  @ApiPropertyOptional({ enum: ['full', 'delta'], description: 'Rebuild from scratch, or edit the stored document' })
  @IsOptional()
  @IsIn(['full', 'delta'])
  mode?: MemoryModelTriggerMode;

  @ApiPropertyOptional({ description: 'Refresh after a consolidation pass writes observations' })
  @IsOptional()
  @IsBoolean()
  refreshAfterConsolidation?: boolean;

  @ApiPropertyOptional({ type: String, nullable: true, description: 'Five-field UTC cron expression' })
  @IsOptional()
  @IsString()
  @MaxLength(100, { message: vmsg('maxLength') })
  refreshCron?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, description: 'Five-field UTC cron expression for a full rebuild' })
  @IsOptional()
  @IsString()
  @MaxLength(100, { message: vmsg('maxLength') })
  fullRefreshCron?: string | null;

  @ApiPropertyOptional({ type: Number, nullable: true, description: 'Automatic refreshes wait at least this many seconds apart' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(31_536_000)
  minRefreshIntervalSeconds?: number | null;

  @ApiPropertyOptional({ type: [String], enum: MEMORY_UNIT_KINDS, nullable: true })
  @IsOptional()
  @IsArray()
  @IsIn([...MEMORY_UNIT_KINDS], { each: true })
  factTypes?: MemoryUnitKind[] | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  excludeMentalModels?: boolean;

  @ApiPropertyOptional({ type: [String], nullable: true })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  excludeMentalModelIds?: string[] | null;

  @ApiPropertyOptional({ enum: MEMORY_TAGS_MATCH, nullable: true })
  @IsOptional()
  @IsIn(MEMORY_TAGS_MATCH)
  tagsMatch?: MemoryTagsMatch | null;

  @ApiPropertyOptional({ type: Boolean, nullable: true })
  @IsOptional()
  @IsBoolean()
  includeChunks?: boolean | null;

  @ApiPropertyOptional({ type: Number, nullable: true })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(200_000)
  recallMaxTokens?: number | null;

  @ApiPropertyOptional({ type: Number, nullable: true })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(200_000)
  recallChunksMaxTokens?: number | null;

  @ApiPropertyOptional({ type: Number, nullable: true })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(200_000)
  reflectSearchObservationsMaxTokens?: number | null;

  @ApiPropertyOptional({ type: Boolean, nullable: true })
  @IsOptional()
  @IsBoolean()
  reflectSearchObservationsIncludeEntities?: boolean | null;

  @ApiPropertyOptional({ enum: MEMORY_REFERENCE_BUDGETS, nullable: true })
  @IsOptional()
  @IsIn(MEMORY_REFERENCE_BUDGETS)
  budget?: MemoryReferenceBudget | null;

  @ApiPropertyOptional({ type: 'object', additionalProperties: true, nullable: true, description: 'A JSON Schema the model\'s answer also fills' })
  @IsOptional()
  @IsObject()
  responseSchema?: Record<string, unknown> | null;

  @ApiPropertyOptional({ description: 'Keep the reflect trace on the model' })
  @IsOptional()
  @IsBoolean()
  keepTrace?: boolean;
}

/** `POST /v1/memory/banks/:id/mental-models`. */
export class CreateMemoryModelDto {
  @ApiPropertyOptional({ description: 'The model\'s id: lowercase letters, digits and hyphens; generated when left out', maxLength: 192 })
  @IsOptional()
  @IsString()
  @Matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  @MaxLength(192, { message: vmsg('maxLength') })
  id?: string;

  @ApiProperty()
  @IsString()
  @Matches(/\S/)
  @MaxLength(200, { message: vmsg('maxLength') })
  name!: string;

  @ApiProperty({ description: 'The question the model answers from this bank' })
  @IsString()
  @Matches(/\S/)
  @MaxLength(4000, { message: vmsg('maxLength') })
  sourceQuery!: string;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  tags?: string[];

  @ApiPropertyOptional({ description: 'Token budget for the answer; 4096 when left out' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(200_000)
  maxTokens?: number;

  @ApiPropertyOptional({ type: MemoryModelTriggerDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => MemoryModelTriggerDto)
  trigger?: MemoryModelTriggerDto;
}

/** `PATCH /v1/memory/banks/:id/mental-models/:mentalModelId`. */
export class UpdateMemoryModelDto {
  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @IsString()
  @Matches(/\S/)
  @MaxLength(200, { message: vmsg('maxLength') })
  name?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @IsString()
  @Matches(/\S/)
  @MaxLength(4000, { message: vmsg('maxLength') })
  sourceQuery?: string | null;

  @ApiPropertyOptional({ type: [String], nullable: true })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  tags?: string[] | null;

  @ApiPropertyOptional({ type: Number, nullable: true })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(200_000)
  maxTokens?: number | null;

  @ApiPropertyOptional({ type: MemoryModelTriggerDto, nullable: true })
  @IsOptional()
  @ValidateNested()
  @Type(() => MemoryModelTriggerDto)
  trigger?: MemoryModelTriggerDto | null;
}

const MODEL_DETAIL = ['metadata', 'content', 'full'] as const;

export class ListMemoryModelsQueryDto {
  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @Transform(asList)
  @IsArray()
  @IsString({ each: true })
  tags?: string[];

  @ApiPropertyOptional({ enum: ['any', 'all', 'exact'] })
  @IsOptional()
  @IsIn(['any', 'all', 'exact'])
  tagsMatch?: 'any' | 'all' | 'exact';

  @ApiPropertyOptional({ enum: MODEL_DETAIL, description: '`metadata` (the default), `content` or `full`' })
  @IsOptional()
  @IsIn(MODEL_DETAIL)
  detail?: 'metadata' | 'content' | 'full';

  @ApiPropertyOptional({ type: Number })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  limit?: number;

  @ApiPropertyOptional({ type: Number })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;
}

export class MemoryModelQueryDto {
  @ApiPropertyOptional({ enum: MODEL_DETAIL, description: '`full` when left out' })
  @IsOptional()
  @IsIn(MODEL_DETAIL)
  detail?: 'metadata' | 'content' | 'full';
}

/** `POST /v1/memory/banks/:id/mental-models/:mentalModelId/refresh`. */
export class RefreshMemoryModelDto {
  @ApiPropertyOptional({ enum: ['full'], description: 'Rebuild from scratch instead of the delta' })
  @IsOptional()
  @IsIn(['full'])
  mode?: 'full';
}

/** `POST /v1/memory/banks/:id/directives`. A standing rule a reflect applies. */
export class CreateMemoryDirectiveDto {
  @ApiProperty()
  @IsString()
  @Matches(/\S/)
  @MaxLength(200, { message: vmsg('maxLength') })
  name!: string;

  @ApiProperty({ description: 'The rule itself, at most 100 lines', maxLength: 20_000 })
  @IsString()
  @Matches(/\S/)
  @MaxLength(20_000, { message: vmsg('maxLength') })
  @Matches(/^([^\n]*\n){0,99}[^\n]*$/)
  content!: string;

  @ApiPropertyOptional({ description: 'Higher priorities are applied first; 0 when left out' })
  @IsOptional()
  @IsInt()
  @Min(-1_000_000)
  @Max(1_000_000)
  priority?: number;

  @ApiPropertyOptional({ description: 'An inactive directive is stored but never applied; true when left out' })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({ type: [String], description: 'Applies only to reflects matching these tags; empty applies always' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MinLength(1, { each: true })
  @MaxLength(100, { each: true })
  tags?: string[];
}

export class UpdateMemoryDirectiveDto {
  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @IsString()
  @Matches(/\S/)
  @MaxLength(200, { message: vmsg('maxLength') })
  name?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @IsString()
  @Matches(/\S/)
  @MaxLength(20_000, { message: vmsg('maxLength') })
  @Matches(/^([^\n]*\n){0,99}[^\n]*$/)
  content?: string | null;

  @ApiPropertyOptional({ type: Number, nullable: true })
  @IsOptional()
  @IsInt()
  @Min(-1_000_000)
  @Max(1_000_000)
  priority?: number | null;

  @ApiPropertyOptional({ type: Boolean, nullable: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean | null;

  @ApiPropertyOptional({ type: [String], nullable: true })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MinLength(1, { each: true })
  @MaxLength(100, { each: true })
  tags?: string[] | null;
}

export class ListMemoryDirectivesQueryDto {
  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @Transform(asList)
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  tags?: string[];

  @ApiPropertyOptional({ enum: ['any', 'all', 'exact'] })
  @IsOptional()
  @IsIn(['any', 'all', 'exact'])
  tagsMatch?: 'any' | 'all' | 'exact';

  @ApiPropertyOptional({ description: 'Only the directives a reflect would apply' })
  @IsOptional()
  @Transform(asBoolean)
  @IsBoolean()
  activeOnly?: boolean;

  @ApiPropertyOptional({ type: Number })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  limit?: number;

  @ApiPropertyOptional({ type: Number })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;
}

export class ListMemoryOperationsQueryDto {
  @ApiPropertyOptional({ description: 'Only operations in this state' })
  @IsOptional()
  @IsString()
  @MaxLength(40, { message: vmsg('maxLength') })
  status?: string;

  @ApiPropertyOptional({ description: 'Only operations of this type, e.g. `retain`' })
  @IsOptional()
  @IsString()
  @MaxLength(40, { message: vmsg('maxLength') })
  type?: string;

  @ApiPropertyOptional({ type: Number })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  limit?: number;

  @ApiPropertyOptional({ type: Number })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;
}

/** `POST /v1/memory/banks/:id/consolidate`: one consolidation pass. */
export class MemoryConsolidateDto {
  @ApiPropertyOptional({ type: 'array', items: { type: 'array', items: { type: 'string' } }, description: 'Only consolidate memories matching this tag scope' })
  @IsOptional()
  @IsArray({ each: true })
  observationScopes?: string[][];
}

export class MemoryObservationScopesQueryDto {
  @ApiPropertyOptional({ type: Number })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  limit?: number;

  @ApiPropertyOptional({ type: Number })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;
}

/** `GET /v1/memory/banks/:id/observations`. */
export class MemoryObservationsQueryDto {
  @ApiPropertyOptional({ description: 'Words the text contains' })
  @IsOptional()
  @IsString()
  @MaxLength(200, { message: vmsg('maxLength') })
  q?: string;

  @ApiPropertyOptional({ type: Number })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;

  @ApiPropertyOptional({ type: Number })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;
}
