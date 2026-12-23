import { ApiProperty, ApiPropertyOptional, PickType } from '@nestjs/swagger';
import { IsArray, IsDateString, IsIn, IsObject, IsOptional, IsString, Matches, MaxLength, ValidateIf } from 'class-validator';
import { UUID_RE } from '@knowledge/contracts';
import {
  SKILL_MANUAL_IMPORT_FORMS,
  SKILL_TASK_ROLES,
  type SkillPackageSelection,
  type SkillTaskRole,
  type ChangeSkillRolesRequest,
  type ConfirmSkillInstallationRequest,
  type SkillInstallationGuard,
  type SkillVersionSelection,
  type SkillManualImportForm,
  type SkillTargetInput,
} from '@knowledge/contracts/ai/skills';

/**
 * Body of `POST /v1/skills/imports/manual`: reserve a manual skill package at
 * a target and get the presigned uploads (none for pasted text). The field
 * name `workspaceId` is fixed — `@Access('viewer', 'body')` resolves the
 * caller's workspace role through it. UUID fields follow the shared
 * `UUID_RE` (the repository convention), not `@IsUUID()`: the route and the
 * service accept the same spellings, case-insensitive.
 */
export class ReserveManualSkillImportDto {
  @ApiProperty({ format: 'uuid' })
  @IsString()
  @Matches(UUID_RE)
  workspaceId!: string;

  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    description:
      'Install scope the installer picked: `{ kind: "workspace" }`, `{ kind: "project", projectId }` or ' +
      '`{ kind: "personal" }`. The server derives every other scope id (an owner is the caller); unknown ' +
      'keys such as `ownerId` or `workspaceId` inside the target are refused.',
  })
  @IsObject()
  target!: SkillTargetInput;

  @ApiProperty({
    type: [String],
    description:
      'Installation-level task roles: a non-empty subset of documentation, handoff-backend, handoff-frontend, handoff-ui.',
  })
  @IsArray()
  @IsString({ each: true })
  taskRoles!: string[];

  @ApiProperty({
    enum: SKILL_MANUAL_IMPORT_FORMS,
    description: 'text = pasted SKILL.md; file = one SKILL.md; folder = its files; zip = one .zip archive.',
  })
  @IsIn(SKILL_MANUAL_IMPORT_FORMS)
  form!: SkillManualImportForm;

  @ApiPropertyOptional({
    type: String,
    description: 'Form `text` only: the pasted SKILL.md, at most 262144 UTF-8 bytes. Forbidden for every other form.',
  })
  @IsOptional()
  @IsString()
  text?: string;

  @ApiPropertyOptional({
    type: 'array',
    items: {
      type: 'object',
      properties: { path: { type: 'string' }, sizeBytes: { type: 'number' } },
      required: ['path', 'sizeBytes'],
    },
    description:
      'Forms `file`/`folder`: every package file (path relative to the package root and its exact byte size), ' +
      'which must include SKILL.md. Form `zip`: exactly one entry, the `.zip` archive itself.',
  })
  @IsOptional()
  @IsArray()
  @IsObject({ each: true })
  files?: { path: string; sizeBytes: number }[];
}

/**
 * Body of `POST /v1/skills/imports/:importId/finalize`: names the workspace
 * the reservation was made in (a different workspace answers like a missing
 * handle). The field name is the `@Access('viewer', 'body')` source.
 */
export class FinalizeSkillImportDto {
  @ApiProperty({ format: 'uuid' })
  @IsString()
  @Matches(UUID_RE)
  workspaceId!: string;
}

export class PreviewSkillImportDto extends PickType(ReserveManualSkillImportDto, [
  'workspaceId',
  'target',
  'taskRoles',
]) {
  @ApiProperty({ enum: ['github', 'skills-sh', 'skills-hub'] })
  @IsIn(['github', 'skills-sh', 'skills-hub'])
  source!: 'github' | 'skills-sh' | 'skills-hub';

  @ApiProperty({
    description: 'GitHub repository or URL, skills.sh listing or owner/repo with skill, or Skills Hub listing or slug.',
  })
  @IsString()
  @MaxLength(2048)
  locator!: string;

  @ApiPropertyOptional({ description: 'Named skill for a skills.sh owner/repo.' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  skill?: string;

  @ApiPropertyOptional({ description: 'GitHub ref.' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  ref?: string;

  @ApiPropertyOptional({ description: 'GitHub package directory.' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  path?: string;
}

export class SelectSkillImportDto extends FinalizeSkillImportDto {
  @ApiProperty({ description: 'Exact root from choices, including the empty string for the repository root.' })
  @IsString()
  @MaxLength(2048)
  root!: string;
}

export class StageSkillImportDto extends PickType(ReserveManualSkillImportDto, ['workspaceId', 'taskRoles']) {
  @ApiProperty({ format: 'uuid', description: 'Unique per actor. Reuse for retries of this exact selection.' })
  @IsString()
  @Matches(UUID_RE)
  idempotencyKey!: string;

  @ApiProperty({ description: 'Tree digest returned by preview.' })
  @Matches(/^[0-9a-f]{64}$/)
  digest!: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Required to deliberately stage changed content for an existing installation.',
  })
  @IsOptional()
  @Matches(UUID_RE)
  updateInstallationId?: string;
}

export class FinalizeManualSkillImportDto extends PickType(StageSkillImportDto, ['workspaceId', 'updateInstallationId']) {}

export class SkillInstallationGuardDto extends PickType(ReserveManualSkillImportDto, [
  'workspaceId', 'target',
]) implements SkillInstallationGuard {
  @ApiProperty({ type: String, format: 'uuid', nullable: true, description: 'Send null for a first install.' })
  @ValidateIf((_object, value) => value !== null)
  @Matches(UUID_RE)
  expectedActiveVersionId!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true, description: 'Exact activatedAt from the library. Send null before first activation.' })
  @ValidateIf((_object, value) => value !== null)
  @IsDateString()
  expectedActivatedAt!: string | null;
}

export class SkillVersionSelectionDto extends SkillInstallationGuardDto implements SkillVersionSelection {
  @ApiProperty({ format: 'uuid' })
  @Matches(UUID_RE)
  versionId!: string;

  @ApiProperty({ description: 'Exact reviewed tree digest.' })
  @Matches(/^[0-9a-f]{64}$/)
  digest!: string;
}

export class ConfirmSkillInstallationDto extends SkillVersionSelectionDto implements ConfirmSkillInstallationRequest {
  @ApiProperty({ type: [String], description: 'Assign on first install. Upgrades preserve current roles.' })
  @IsArray()
  @IsString({ each: true })
  taskRoles!: string[];
}

export class ChangeSkillRolesDto extends SkillInstallationGuardDto implements ChangeSkillRolesRequest {
  @ApiProperty({ type: Boolean, description: 'Explicitly confirm this role change.' })
  @IsIn([true])
  confirmed!: true;

  @ApiProperty({ type: [String] })
  @IsArray()
  @IsString({ each: true })
  taskRoles!: string[];
}

export class SkillDiffQueryDto extends FinalizeSkillImportDto {
  @ApiProperty({ format: 'uuid' })
  @Matches(UUID_RE)
  fromVersionId!: string;

  @ApiProperty({ format: 'uuid' })
  @Matches(UUID_RE)
  toVersionId!: string;

  @ApiPropertyOptional({ description: 'Zero-based offset into the changed paths.' })
  @IsOptional()
  @Matches(/^\d{1,4}$/)
  offset?: string;
}

export class SkillPackageContextDto extends FinalizeSkillImportDto {
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @Matches(UUID_RE)
  projectId?: string;
}

export class SelectSkillPackageDto extends SkillPackageContextDto implements SkillPackageSelection {
  @ApiProperty({ format: 'uuid' })
  @Matches(UUID_RE)
  activeVersionId!: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true, description: 'Exact library stamp, null for built-ins.' })
  @ValidateIf((_object, value) => value !== null)
  @IsDateString()
  activatedAt!: string | null;

  @ApiProperty({ enum: SKILL_TASK_ROLES })
  @IsIn(SKILL_TASK_ROLES)
  taskRole!: SkillTaskRole;
}

class SkillBrowseDto extends SkillPackageContextDto {
  @ApiPropertyOptional({ enum: SKILL_TASK_ROLES })
  @IsOptional()
  @IsIn(SKILL_TASK_ROLES)
  taskRole?: SkillTaskRole;
}

export class SkillActivePreviewDto extends SkillBrowseDto {
  @ApiProperty({ format: 'uuid' })
  @Matches(UUID_RE)
  activeVersionId!: string;

  @ApiPropertyOptional({ format: 'date-time', description: 'Exact library stamp. Omit only for built-ins.' })
  @IsOptional()
  @IsDateString()
  activatedAt?: string;
}

export class SkillLibraryQueryDto extends SkillBrowseDto {
  @ApiPropertyOptional({ enum: ['active', 'management'], description: 'Defaults to active, eligible installations.' })
  @IsOptional()
  @IsIn(['active', 'management'])
  view?: 'active' | 'management';
}

export class SkillLibraryDetailQueryDto extends SkillLibraryQueryDto {
  @ApiPropertyOptional({ enum: ['files'], description: 'Include the eligible active file tree, provenance and manifest labels.' })
  @IsOptional()
  @IsIn(['files'])
  expand?: 'files';
}

export class SkillLibraryListQueryDto extends SkillLibraryQueryDto {
  @ApiPropertyOptional({ description: 'Active view only. Pass nextOffset for the next 100 eligible results. Built-ins appear first.' })
  @IsOptional()
  @Matches(/^\d{1,9}$/)
  offset?: string;
}

export class AgentPinQueryDto extends PickType(SkillLibraryListQueryDto, ['workspaceId', 'offset']) {}

export class AssistantSkillQueryDto extends AgentPinQueryDto {
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @Matches(UUID_RE)
  threadId?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @Matches(UUID_RE)
  documentId?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @Matches(UUID_RE)
  skillProjectId?: string;
}
