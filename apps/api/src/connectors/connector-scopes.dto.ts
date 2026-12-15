import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import {
  CONNECTOR_ACL_MODES,
  CONNECTOR_PIPELINE_SOURCES,
  CONNECTOR_SCOPE_KINDS,
  CONNECTOR_SCOPE_TYPES,
  CONNECTOR_SYNC_MODES,
  DOCUMENT_CATEGORIES,
  UUID_RE,
  type ConnectorAclMode,
  type ConnectorConflictPolicy,
  type ConnectorPipelineSource,
  type ConnectorScopeKind,
  type ConnectorScopeType,
  type ConnectorSyncMode,
  type DocumentCategory,
} from '@knowledge/contracts';
import { vmsg } from '../common/validation.js';
import { SCOPE_MAX_EXTERNAL_ID, SCOPE_MAX_GLOB_LENGTH, SCOPE_MAX_GLOBS } from './connector-scopes.constants.js';

const CONFLICTS = ['manual', 'external-wins', 'local-wins'];

/**
 * `null` clears and absent keeps, so nullable fields use ValidateIf rather than
 * IsOptional alone. Nullable Swagger properties also need an explicit `type:`
 * or openapi-typescript emits `Record<string, never>` and the web typecheck
 * breaks at every call site.
 */
const NULLABLE = <T extends object>(field: keyof T) => ValidateIf((o: T) => o[field] !== null);

/** The child's inherited settings. Every field is optional; the service fills the rest. */
export class ConnectorScopeSettingsDto {
  @ApiPropertyOptional({ enum: CONNECTOR_SYNC_MODES, description: "Defaults to 'auto'" })
  @IsOptional()
  @IsIn(CONNECTOR_SYNC_MODES as unknown as string[])
  syncMode?: ConnectorSyncMode;

  @ApiPropertyOptional({ enum: CONFLICTS, description: "Defaults to 'manual' — a child's conflict opens a merge request" })
  @IsOptional()
  @IsIn(CONFLICTS)
  conflict?: ConnectorConflictPolicy;

  @ApiPropertyOptional({ type: Number, nullable: true, minimum: 5, maximum: 10080, description: 'null = children sync manually' })
  @IsOptional()
  @NULLABLE<ConnectorScopeSettingsDto>('syncIntervalMinutes')
  @IsInt()
  @Min(5, { message: vmsg('min') })
  @Max(10080, { message: vmsg('max') })
  syncIntervalMinutes?: number | null;

  @ApiPropertyOptional({ enum: CONNECTOR_ACL_MODES, description: "Defaults to 'off'" })
  @IsOptional()
  @IsIn(CONNECTOR_ACL_MODES as unknown as string[])
  aclMode?: ConnectorAclMode;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    maxLength: SCOPE_MAX_GLOB_LENGTH,
    description: "The child's config.subdir; `{repo}` expands to the repository's short name",
  })
  @IsOptional()
  @NULLABLE<ConnectorScopeSettingsDto>('subdir')
  @IsString()
  @MaxLength(SCOPE_MAX_GLOB_LENGTH, { message: vmsg('maxLength') })
  subdir?: string | null;

  @ApiPropertyOptional({
    enum: CONNECTOR_PIPELINE_SOURCES,
    description: "Which side may choose a plugin for the scope's children (#1736); defaults to 'connector'",
  })
  @IsOptional()
  @IsIn(CONNECTOR_PIPELINE_SOURCES as unknown as string[])
  pipelineSource?: ConnectorPipelineSource;
}

/**
 * What a preview lists. Workspace and connection come from the `:id` path, so
 * they are deliberately absent — the ACL resolves them from the row.
 */
export class PreviewConnectorScopeDto {
  @ApiProperty({ enum: CONNECTOR_SCOPE_KINDS })
  @IsIn(CONNECTOR_SCOPE_KINDS as unknown as string[])
  kind!: ConnectorScopeKind;

  @ApiProperty({ enum: CONNECTOR_SCOPE_TYPES, description: 'GitLab: group. GitHub: org or user' })
  @IsIn(CONNECTOR_SCOPE_TYPES as unknown as string[])
  scopeType!: ConnectorScopeType;

  @ApiProperty({ description: 'A namespace id from GET /v1/connections/:id/namespaces: a GitLab full path, a GitHub login' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(SCOPE_MAX_EXTERNAL_ID, { message: vmsg('maxLength') })
  externalId!: string;

  @ApiPropertyOptional({ description: 'GitLab: walk subgroups. A no-op on a GitHub org. Defaults to true' })
  @IsOptional()
  @IsBoolean()
  recursive?: boolean;

  @ApiPropertyOptional({
    type: [String],
    description: 'Globs over the full repository path; a whitelist when non-empty',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(SCOPE_MAX_GLOBS, { message: vmsg('arrayMaxSize') })
  @IsString({ each: true })
  @MaxLength(SCOPE_MAX_GLOB_LENGTH, { each: true, message: vmsg('maxLength') })
  include?: string[];

  @ApiPropertyOptional({ type: [String], description: 'Globs over the full repository path; always removed' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(SCOPE_MAX_GLOBS, { message: vmsg('arrayMaxSize') })
  @IsString({ each: true })
  @MaxLength(SCOPE_MAX_GLOB_LENGTH, { each: true, message: vmsg('maxLength') })
  exclude?: string[];

  @ApiPropertyOptional({ description: 'Defaults to false: an archived repository is not linked unless asked for' })
  @IsOptional()
  @IsBoolean()
  includeArchived?: boolean;

  @ApiPropertyOptional({ description: 'Defaults to true: a fork is a repository like any other' })
  @IsOptional()
  @IsBoolean()
  includeForks?: boolean;
}

export class CreateConnectorScopeDto extends PreviewConnectorScopeDto {
  @ApiProperty({ format: 'uuid', description: 'Where the scope links its children' })
  @IsUUID()
  projectId!: string;

  @ApiPropertyOptional({ type: String, format: 'uuid', nullable: true, description: 'Create the children under this page' })
  @IsOptional()
  @NULLABLE<CreateConnectorScopeDto>('parentId')
  @Matches(UUID_RE)
  parentId?: string | null;

  @ApiPropertyOptional({ enum: DOCUMENT_CATEGORIES, description: "Defaults to 'other'" })
  @IsOptional()
  @IsIn(DOCUMENT_CATEGORIES as unknown as string[])
  category?: DocumentCategory;

  @ApiPropertyOptional({ type: ConnectorScopeSettingsDto, description: 'Inherited by every child; absent fields take the defaults' })
  @IsOptional()
  @ValidateNested()
  @Type(() => ConnectorScopeSettingsDto)
  settings?: ConnectorScopeSettingsDto;

  @ApiPropertyOptional({ description: 'Defaults to true' })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional({ type: Number, nullable: true, minimum: 5, maximum: 10080, description: 'The scope schedule; null = manual only' })
  @IsOptional()
  @NULLABLE<CreateConnectorScopeDto>('syncIntervalMinutes')
  @IsInt()
  @Min(5, { message: vmsg('min') })
  @Max(10080, { message: vmsg('max') })
  syncIntervalMinutes?: number | null;
}

/**
 * The mutable half of a scope: its filters and its own switches. Its namespace,
 * its connection and its project are not fields — a move is a recreate
 * (docs/features/91, § Reconciliation).
 */
export class UpdateConnectorScopeDto {
  @ApiPropertyOptional({ type: [String], description: 'Globs over the full repository path; a whitelist when non-empty' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(SCOPE_MAX_GLOBS, { message: vmsg('arrayMaxSize') })
  @IsString({ each: true })
  @MaxLength(SCOPE_MAX_GLOB_LENGTH, { each: true, message: vmsg('maxLength') })
  include?: string[];

  @ApiPropertyOptional({ type: [String], description: 'Globs over the full repository path; always removed' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(SCOPE_MAX_GLOBS, { message: vmsg('arrayMaxSize') })
  @IsString({ each: true })
  @MaxLength(SCOPE_MAX_GLOB_LENGTH, { each: true, message: vmsg('maxLength') })
  exclude?: string[];

  @ApiPropertyOptional({ description: 'GitLab: walk subgroups. A no-op on a GitHub org' })
  @IsOptional()
  @IsBoolean()
  recursive?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  includeArchived?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  includeForks?: boolean;

  @ApiPropertyOptional({ type: ConnectorScopeSettingsDto, description: 'Merged over the stored settings; affects children created from now on' })
  @IsOptional()
  @ValidateNested()
  @Type(() => ConnectorScopeSettingsDto)
  settings?: ConnectorScopeSettingsDto;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional({ type: Number, nullable: true, minimum: 5, maximum: 10080, description: 'null = manual only' })
  @IsOptional()
  @NULLABLE<UpdateConnectorScopeDto>('syncIntervalMinutes')
  @IsInt()
  @Min(5, { message: vmsg('min') })
  @Max(10080, { message: vmsg('max') })
  syncIntervalMinutes?: number | null;
}
