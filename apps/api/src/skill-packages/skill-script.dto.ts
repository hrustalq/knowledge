import { ApiProperty, IntersectionType, PickType } from '@nestjs/swagger';
import { IsBoolean, IsObject, IsUUID, MaxLength, IsString, Matches, ValidateIf } from 'class-validator';
import { UUID_RE } from '@knowledge/contracts';
import type { SkillScriptAudience, SkillScriptRecipient } from '@knowledge/contracts/ai/skills';
import { z } from 'zod';
import { FinalizeSkillImportDto, SelectSkillPackageDto } from './skill-imports.dto.js';

export class AgentScriptRequestDto {
  @ApiProperty({ format: 'uuid', description: 'One deliberate invocation. Keep this UUID on all retries and reconnects.' })
  @IsUUID()
  requestId!: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  installationId!: string;

  @ApiProperty({ description: 'Literal entrypoint in the loaded package.' })
  @IsString()
  @MaxLength(1024)
  path!: string;
}

export class ScriptEditDto {
  @ApiProperty({ type: String, format: 'uuid', nullable: true, description: 'Exact policy revision, including null before the first change.' })
  @ValidateIf((_object, value) => value !== null)
  @Matches(UUID_RE)
  expectedRevision!: string | null;

  @ApiProperty()
  @IsBoolean()
  enabled!: boolean;
}

export class ScriptPolicyDto extends IntersectionType(FinalizeSkillImportDto, ScriptEditDto) {}

export class ScriptInspectionDto extends PickType(SelectSkillPackageDto, ['workspaceId', 'projectId', 'activeVersionId', 'activatedAt']) {
  @ApiProperty({ description: 'Exact digest of the selected activation.' })
  @Matches(/^[a-f0-9]{64}$/)
  activeDigest!: string;
}

export class ScriptPathDto extends ScriptInspectionDto {
  @ApiProperty({ description: 'Literal raw path beneath scripts/.' })
  @IsString()
  path!: string;
}

const id = z.string().regex(UUID_RE).toLowerCase();
export const recipient = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('agent'), agentId: id }),
  z.strictObject({ kind: z.literal('mcp'), connectionId: id }),
]);
export const audience = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('private') }),
  z.strictObject({ kind: z.literal('workspace') }),
  z.strictObject({ kind: z.literal('document'), documentId: id }),
]);

// Zod also types boolean JSON schemas, but the OpenAPI target emits only objects here.
function variants(schema: z.ZodObject[]) {
  return schema.map(option => z.toJSONSchema(option, { target: 'openapi-3.0' }) as { type: 'object' });
}

export class ScriptConsentDto extends ScriptPathDto {
  @ApiProperty({ oneOf: variants(recipient.options) })
  @IsObject()
  grantee!: SkillScriptRecipient;

  @ApiProperty({ oneOf: variants(audience.options) })
  @IsObject()
  audience!: SkillScriptAudience;
}

export class ScriptEntryEditDto extends IntersectionType(ScriptPathDto, ScriptEditDto) {}
export class ScriptGrantEditDto extends IntersectionType(ScriptConsentDto, ScriptEditDto) {}
