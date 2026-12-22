// ---------------------------------------------------------------------------
// Manual skill import request DTOs (#1908, milestone 17 "Install and reuse
// Agent Skills across Knowledge agents", Phase 2 "Source adapters").
//
// The wire shape of the two manual-import routes. Coarse structural
// validation lives here (uuid, enum, array/string types) so Swagger and the
// global ValidationPipe carry the shape; the domain rules — target keys, role
// normalization, declared file paths and byte caps, form-specific fields —
// live in SkillImportsService so the HTTP route and any direct caller get the
// same localized refusal.
// ---------------------------------------------------------------------------
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsIn, IsObject, IsOptional, IsString, Matches } from 'class-validator';
import { UUID_RE } from '@knowledge/contracts';
import {
  SKILL_MANUAL_IMPORT_FORMS,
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
    description: 'Installation-level task roles: a non-empty subset of documentation, handoff-backend, handoff-frontend, handoff-ui.',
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
