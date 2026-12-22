import { ApiProperty, ApiPropertyOptional, PickType } from '@nestjs/swagger';
import { IsArray, IsIn, IsObject, IsOptional, IsString, Matches, MaxLength, ValidateIf } from 'class-validator';
import { UUID_RE } from '@knowledge/contracts';
import {
  SKILL_MANUAL_IMPORT_FORMS,
  type ConfirmSkillInstallationRequest,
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

export class ConfirmSkillInstallationDto extends PickType(ReserveManualSkillImportDto, [
  'workspaceId', 'target', 'taskRoles',
]) implements ConfirmSkillInstallationRequest {
  @ApiProperty({ format: 'uuid' })
  @Matches(UUID_RE)
  versionId!: string;

  @ApiProperty({ description: 'Exact reviewed tree digest.' })
  @Matches(/^[0-9a-f]{64}$/)
  digest!: string;

  @ApiProperty({ type: String, format: 'uuid', nullable: true, description: 'Send null for a first install.' })
  @ValidateIf((_object, value) => value !== null)
  @Matches(UUID_RE)
  expectedActiveVersionId!: string | null;
}

export class SkillLibraryQueryDto extends FinalizeSkillImportDto {
  @ApiPropertyOptional({ enum: ['active', 'management'], description: 'Defaults to active, eligible installations.' })
  @IsOptional()
  @IsIn(['active', 'management'])
  view?: 'active' | 'management';
}
