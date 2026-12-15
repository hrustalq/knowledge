import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateBy,
  ValidateIf,
} from 'class-validator';
import type { ValidationArguments } from 'class-validator';
import {
  CONNECTOR_ACL_MODES,
  CONNECTOR_ITEM_AI_OPS,
  CONNECTOR_ITEM_EVENTS,
  CONNECTOR_KINDS,
  CONNECTOR_PIPELINE_SOURCES,
  CONNECTOR_RUN_EVENTS,
  CONNECTOR_SYNC_MODES,
  DOCUMENT_CATEGORIES,
  validateConnectorPipeline,
  WIKI_SECTIONS,
  WORK_ITEM_SOURCE_KINDS,
} from '@knowledge/contracts';
import type {
  WorkItemSourceKind,
  WikiSection,
  ConnectorAclMode,
  ConnectorConflictPolicy,
  ConnectorDirection,
  ConnectorItemAiOp,
  ConnectorItemEventType,
  ConnectorKind,
  ConnectorPipeline,
  ConnectorPipelineSource,
  ConnectorRunDirection,
  ConnectorRunEventType,
  ConnectorSyncMode,
  DocumentCategory,
  PutConnectorPipelineRequest,
} from '@knowledge/contracts';
import { vmsg } from '../common/validation.js';
import { UUID_RE } from '@knowledge/contracts';

const DIRECTIONS = ['pull', 'push', 'both'];
const CONFLICTS = ['manual', 'external-wins', 'local-wins'];

/**
 * `null` clears and absent keeps, so nullable fields use ValidateIf rather than
 * IsOptional alone (the UpdateMergeRequestDto.assigneeId precedent). Nullable
 * Swagger properties also need an explicit `type:` or openapi-typescript emits
 * `Record<string, never>` and the web typecheck breaks at every call site.
 */
const NULLABLE = <T extends object>(field: keyof T) => ValidateIf((o: T) => o[field] !== null);

export class CreateConnectorDto {
  // Field name must stay `workspaceId`: @Access('admin','body') resolves it.
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  workspaceId!: string;

  @ApiProperty({ enum: CONNECTOR_KINDS })
  @IsIn(CONNECTOR_KINDS as unknown as string[])
  kind!: ConnectorKind;

  @ApiProperty({ example: 'Product wiki' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(120, { message: vmsg('maxLength') })
  name!: string;

  @ApiProperty({ format: 'uuid', description: 'Where pulled pages land; must belong to workspaceId' })
  @IsUUID()
  projectId!: string;

  // A typeless object schema makes openapi-typescript emit Record<string, never>,
  // which breaks the web typecheck at every call site; the value type is declared.
  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: { type: 'string' },
    description: 'Kind-specific settings; see CONNECTOR_KIND_INFO',
  })
  @IsOptional()
  @IsObject()
  config?: Record<string, string>;

  @ApiPropertyOptional({ description: 'Write-only. Encrypted at rest; never returned.' })
  @IsOptional()
  @IsString()
  // A Google service account JSON key (#338) is ~2.4 KB; a token is far less.
  @MaxLength(8000, { message: vmsg('maxLength') })
  credential?: string;

  @ApiPropertyOptional({ type: String, format: 'uuid', nullable: true, description: 'Create pulled pages under this page' })
  @IsOptional()
  @NULLABLE<CreateConnectorDto>('parentId')
  @Matches(UUID_RE)
  parentId?: string | null;

  @ApiPropertyOptional({ enum: DOCUMENT_CATEGORIES, description: "Defaults to 'other'" })
  @IsOptional()
  @IsIn(DOCUMENT_CATEGORIES as unknown as string[])
  category?: DocumentCategory;

  @ApiPropertyOptional({ enum: DIRECTIONS, description: "Defaults to 'pull'" })
  @IsOptional()
  @IsIn(DIRECTIONS)
  direction?: ConnectorDirection;

  @ApiPropertyOptional({ enum: CONFLICTS, description: "Defaults to 'manual' — opens a merge request" })
  @IsOptional()
  @IsIn(CONFLICTS)
  conflict?: ConnectorConflictPolicy;

  @ApiPropertyOptional({ description: 'Defaults to false' })
  @IsOptional()
  @IsBoolean()
  pushOnPublish?: boolean;

  @ApiPropertyOptional({
    enum: CONNECTOR_SYNC_MODES,
    description:
      "How much of a run happens unattended. 'auto' applies as it goes and is the default; " +
      "'review' stages everything for approval; 'step' releases one page at a time.",
  })
  @IsOptional()
  @IsIn(CONNECTOR_SYNC_MODES)
  syncMode?: ConnectorSyncMode;

  @ApiPropertyOptional({
    description:
      'Recreate the source hierarchy under the destination page. Defaults to false; ' +
      'turning it on never moves pages already imported.',
  })
  @IsOptional()
  @IsBoolean()
  preserveHierarchy?: boolean;

  @ApiPropertyOptional({ type: Number, nullable: true, minimum: 5, maximum: 10080, description: 'null = manual only' })
  @IsOptional()
  @NULLABLE<CreateConnectorDto>('syncIntervalMinutes')
  @IsInt()
  @Min(5, { message: vmsg('min') })
  @Max(10080, { message: vmsg('max') })
  syncIntervalMinutes?: number | null;

  @ApiPropertyOptional({ type: String, nullable: true, description: 'Write-only. Enables the inbound webhook.' })
  @IsOptional()
  @NULLABLE<CreateConnectorDto>('webhookSecret')
  @IsString()
  @MaxLength(500, { message: vmsg('maxLength') })
  webhookSecret?: string | null;

  @ApiPropertyOptional({ description: 'Defaults to true' })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional({
    enum: CONNECTOR_PIPELINE_SOURCES,
    description:
      "Which side may choose a plugin: 'connector' (default) — the connector's own pipeline — " +
      "or 'repo' — `.knowledge/pipeline.yml` may name approved plugins too.",
  })
  @IsOptional()
  @IsIn(CONNECTOR_PIPELINE_SOURCES as unknown as string[])
  pipelineSource?: ConnectorPipelineSource;
}

/** Workspace comes from the `:id` path entity, so it is deliberately absent here. */
export class UpdateConnectorDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120, { message: vmsg('maxLength') })
  name?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  projectId?: string;

  @ApiPropertyOptional({ type: 'object', additionalProperties: { type: 'string' } })
  @IsOptional()
  @IsObject()
  config?: Record<string, string>;

  @ApiPropertyOptional({ type: String, nullable: true, description: 'Write-only. null clears the stored credential.' })
  @IsOptional()
  @NULLABLE<UpdateConnectorDto>('credential')
  @IsString()
  // A Google service account JSON key (#338) is ~2.4 KB; a token is far less.
  @MaxLength(8000, { message: vmsg('maxLength') })
  credential?: string | null;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Dial through this workspace connection (#564); its provider and site must match the connector',
  })
  @IsOptional()
  @IsUUID()
  connectionId?: string;

  @ApiPropertyOptional({ type: String, format: 'uuid', nullable: true })
  @IsOptional()
  @NULLABLE<UpdateConnectorDto>('parentId')
  @Matches(UUID_RE)
  parentId?: string | null;

  @ApiPropertyOptional({ enum: DOCUMENT_CATEGORIES })
  @IsOptional()
  @IsIn(DOCUMENT_CATEGORIES as unknown as string[])
  category?: DocumentCategory;

  @ApiPropertyOptional({ enum: DIRECTIONS })
  @IsOptional()
  @IsIn(DIRECTIONS)
  direction?: ConnectorDirection;

  @ApiPropertyOptional({ enum: CONFLICTS })
  @IsOptional()
  @IsIn(CONFLICTS)
  conflict?: ConnectorConflictPolicy;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  pushOnPublish?: boolean;

  @ApiPropertyOptional({ enum: CONNECTOR_SYNC_MODES })
  @IsOptional()
  @IsIn(CONNECTOR_SYNC_MODES)
  syncMode?: ConnectorSyncMode;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  preserveHierarchy?: boolean;

  @ApiPropertyOptional({ type: Number, nullable: true, minimum: 5, maximum: 10080 })
  @IsOptional()
  @NULLABLE<UpdateConnectorDto>('syncIntervalMinutes')
  @IsInt()
  @Min(5, { message: vmsg('min') })
  @Max(10080, { message: vmsg('max') })
  syncIntervalMinutes?: number | null;

  @ApiPropertyOptional({ type: String, nullable: true, description: 'Write-only. null disables the inbound webhook.' })
  @IsOptional()
  @NULLABLE<UpdateConnectorDto>('webhookSecret')
  @IsString()
  @MaxLength(500, { message: vmsg('maxLength') })
  webhookSecret?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional({ enum: CONNECTOR_PIPELINE_SOURCES })
  @IsOptional()
  @IsIn(CONNECTOR_PIPELINE_SOURCES as unknown as string[])
  pipelineSource?: ConnectorPipelineSource;
}

/**
 * PUT /v1/connectors/:id/pipeline (#1694).
 *
 * `ValidateBy` calls the one contract validator rather than restating the shape
 * here, and the 400 carries its stable reason verbatim (`pipeline-unknown-parser:…`),
 * so a client can tell a bad id from a bad version. `null` is legal and clears to
 * the legacy pipeline; an absent key is refused, because "clear it" and "the
 * field is missing" must not look alike.
 */
export class PutConnectorPipelineDto implements PutConnectorPipelineRequest {
  @ApiProperty({
    type: 'object',
    nullable: true,
    additionalProperties: true,
    description:
      'The whole pipeline, or null to fall back to the legacy pipeline derived from config. ' +
      'Validated against CONNECTOR_PARSERS, CONNECTOR_BUILDERS and plugin refs (a plugin id with a strict major.minor.patch version); unknown ids, versions and keys are refused with a stable reason.',
  })
  @ValidateBy({
    name: 'connectorPipeline',
    validator: {
      // Null is the documented "clear" value; everything else is the catalogue's
      // call, and `undefined` fails there as `pipeline-not-object`.
      validate: (value: unknown) => value === null || validateConnectorPipeline(value).ok,
      defaultMessage: (args?: ValidationArguments) => {
        const check = validateConnectorPipeline(args?.value);
        return check.ok ? args?.property ?? 'pipeline' : check.reason;
      },
    },
  })
  pipeline!: ConnectorPipeline | null;
}

/** Access mirroring settings (#76, phase 6). Absent keeps, null clears. */
export class UpdateConnectorAclDto {
  @ApiProperty({ enum: CONNECTOR_ACL_MODES })
  @IsIn(CONNECTOR_ACL_MODES)
  mode!: ConnectorAclMode;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    minimum: 5,
    maximum: 10080,
    description: 'Minutes between ACL-only refreshes; null = CONNECTOR_ACL_SYNC_DEFAULT_MIN.',
  })
  @IsOptional()
  @NULLABLE<UpdateConnectorAclDto>('syncIntervalMinutes')
  @IsInt()
  @Min(5, { message: vmsg('min') })
  @Max(10080, { message: vmsg('max') })
  syncIntervalMinutes?: number | null;

  @ApiPropertyOptional({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'A workspace group every page is restricted to; required for kinds without per-item ACLs.',
  })
  @IsOptional()
  @NULLABLE<UpdateConnectorAclDto>('audienceGroupId')
  @Matches(UUID_RE)
  audienceGroupId?: string | null;
}

export class MapExternalIdentityDto {
  @ApiProperty({ type: String, format: 'uuid', nullable: true, description: 'null clears a manual mapping.' })
  @NULLABLE<MapExternalIdentityDto>('userId')
  @Matches(UUID_RE)
  userId!: string | null;
}

export class StartConnectorSyncDto {
  @ApiPropertyOptional({ enum: ['pull', 'push'], description: "Defaults to 'pull'" })
  @IsOptional()
  @IsIn(['pull', 'push'])
  direction?: ConnectorRunDirection;

  @ApiPropertyOptional({ type: [String], description: 'Limit the run to these external items' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500, { message: vmsg('arrayMaxSize') })
  @IsString({ each: true })
  externalIds?: string[];

  @ApiPropertyOptional({
    enum: CONNECTOR_SYNC_MODES,
    description: "Override the connector's own mode for this run only. Defaults to the connector's setting.",
  })
  @IsOptional()
  @IsIn(CONNECTOR_SYNC_MODES)
  mode?: ConnectorSyncMode;
}

// --- repo wiki (docs/features/46) ---

export class RegenerateWikiDto {
  @ApiPropertyOptional({
    enum: WIKI_SECTIONS,
    isArray: true,
    description: 'Only these sections. Omit to regenerate the whole wiki.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(WIKI_SECTIONS.length, { message: vmsg('arrayMaxSize') })
  @IsIn(WIKI_SECTIONS, { each: true })
  sections?: WikiSection[];

  @ApiPropertyOptional({
    type: Boolean,
    description: 'Re-derive even pages whose inputs did not change (a new prompt or model). Defaults to false.',
  })
  @IsOptional()
  @IsBoolean()
  force?: boolean;
}

// --- staged items (docs/features/26) ---

export class UpdateConnectorRunItemDto {
  @ApiPropertyOptional({ description: 'The title the page will be created with' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  title?: string;

  @ApiPropertyOptional({ description: 'The prepared document, corrected' })
  @IsOptional()
  @IsString()
  @MaxLength(2_000_000)
  markdown?: string;
}

export class ConnectorItemAiDto {
  @ApiProperty({
    enum: CONNECTOR_ITEM_AI_OPS,
    description: "'cleanup' repairs the conversion; 'merge' reconciles it with the current page (conflicts only)",
  })
  @IsIn(CONNECTOR_ITEM_AI_OPS)
  op!: ConnectorItemAiOp;
}

export class ConnectorItemEventDto {
  @ApiProperty({ enum: CONNECTOR_ITEM_EVENTS })
  @IsIn(CONNECTOR_ITEM_EVENTS)
  type!: ConnectorItemEventType;

  @ApiPropertyOptional({
    description: 'Apply to every item below this one as well. Defaults to false.',
  })
  @IsOptional()
  @IsBoolean()
  subtree?: boolean;
}

export class ConnectorRunEventDto {
  @ApiProperty({ enum: CONNECTOR_RUN_EVENTS })
  @IsIn(CONNECTOR_RUN_EVENTS)
  type!: ConnectorRunEventType;
}

/** POST /v1/connectors/:id/work-items (docs/features/32). */
export class CreateConnectorWorkItemDto {
  @ApiProperty({ description: 'Issue title as it will read on the far side' })
  @IsString()
  @IsNotEmpty({ message: vmsg('isNotEmpty') })
  @MaxLength(400, { message: vmsg('maxLength') })
  title!: string;

  @ApiPropertyOptional({ description: 'Issue body, markdown as the host renders it' })
  @IsOptional()
  @IsString()
  @MaxLength(60_000, { message: vmsg('maxLength') })
  body?: string;

  @ApiPropertyOptional({ type: [String], description: 'Label names; unknown ones are created by the host' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  labels?: string[];

  @ApiPropertyOptional({ type: [String], description: 'Host logins to assign; silently ignored if they lack access' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  assignees?: string[];

  @ApiPropertyOptional({
    description: 'Attach the new issue to this page, so events on it can reach a workflow',
  })
  @IsOptional()
  @IsUUID()
  documentId?: string;
}

/** PUT /v1/connectors/:id/status-map (#424): sparse, validated by the service. */
export class PutStatusMapDto {
  @ApiPropertyOptional({ type: 'object', additionalProperties: { type: 'string' }, description: 'Raw tracker status → open | in_progress | done | wont_do' })
  @IsOptional()
  @IsObject()
  inbound?: Record<string, string>;

  @ApiPropertyOptional({ type: 'object', additionalProperties: { type: 'string' }, description: 'open | in_progress | done | wont_do → raw tracker status' })
  @IsOptional()
  @IsObject()
  outbound?: Record<string, string>;
}

/**
 * POST /v1/connectors/:id/work-items/:workItemId/link: a page (feature 32), or
 * an anchor (#424) — one of the two.
 */
export class LinkConnectorWorkItemDto {
  @ApiPropertyOptional({ description: 'The page this work item is about' })
  @IsOptional()
  @IsUUID()
  documentId?: string;

  @ApiPropertyOptional({ enum: WORK_ITEM_SOURCE_KINDS, description: 'Anchor kind, with sourceId: status then syncs both ways' })
  @IsOptional()
  @IsIn(WORK_ITEM_SOURCE_KINDS as unknown as string[])
  sourceKind?: WorkItemSourceKind;

  @ApiPropertyOptional({ description: 'The anchored object id' })
  @ValidateIf((o: LinkConnectorWorkItemDto) => o.sourceKind !== undefined)
  @IsUUID()
  sourceId?: string;
}

/**
 * GET /v1/connectors/:id/runs and /links — keyset pages, the cursor being the
 * last row's id.
 */
export class ConnectorPageQueryDto {
  @ApiPropertyOptional({ description: '`nextCursor` from the previous page' })
  @IsOptional()
  @IsUUID()
  cursor?: string;

  @ApiPropertyOptional({ description: 'Page size, 1–100. Defaults to 30 for runs, 50 for links' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1, { message: vmsg('min') })
  @Max(100, { message: vmsg('max') })
  limit?: number;
}

/** GET /v1/connectors/:id/work-items — offset pages (see ConnectorWorkItemsService.page). */
export class ConnectorWorkItemsQueryDto {
  @ApiPropertyOptional({ description: '`nextCursor` from the previous page' })
  @IsOptional()
  @Matches(/^\d{1,6}$/)
  cursor?: string;

  @ApiPropertyOptional({ description: 'Page size, 1–100. Defaults to 50' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1, { message: vmsg('min') })
  @Max(100, { message: vmsg('max') })
  limit?: number;
}
