import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsNotEmpty, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
import { API_KEY_MAX_PROJECTS, API_KEY_SCOPES, MCP_TOOLSET_KEYS, type ApiKeyScope, type McpToolset } from '@knowledge/contracts';
import { vmsg } from '../common/validation.js';

export class CreateApiKeyDto {
  @ApiProperty({ description: 'What the key is for — "Claude Code on my laptop". Shown in the key list.' })
  @IsString()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsNotEmpty()
  @MaxLength(80, { message: vmsg('maxLength') })
  name!: string;

  @ApiPropertyOptional({
    enum: API_KEY_SCOPES,
    description:
      "'read' caps every workspace at the viewer role. 'capture' reads like 'read' and may also propose agent-session " +
      "captures as merge requests, never write or merge. Omitted means 'write' (the owner's own role).",
  })
  @IsOptional()
  @IsIn(API_KEY_SCOPES as readonly string[], { message: vmsg('isIn') })
  scope?: ApiKeyScope;

  @ApiPropertyOptional({ type: String, format: 'uuid', description: 'Pin the key to one workspace; omit for all of yours.' })
  @IsOptional()
  @IsUUID()
  workspaceId?: string;

  @ApiPropertyOptional({
    type: [String],
    format: 'uuid',
    description: "Pin a 'capture' key to these projects (at most 20); omit for every project. Refused on any other scope.",
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(API_KEY_MAX_PROJECTS)
  @IsUUID(undefined, { each: true })
  projectIds?: string[];

  @ApiPropertyOptional({
    type: [String],
    enum: MCP_TOOLSET_KEYS,
    description:
      "Limit the key to these MCP toolsets ('core' is always added); omit for standard toolsets. Private session history requires explicit selection. A key with a list works " +
      'over MCP only: it is refused on REST routes, the git remote and plain-markdown URLs.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MCP_TOOLSET_KEYS.length)
  @IsIn(MCP_TOOLSET_KEYS, { each: true, message: vmsg('isIn') })
  toolsets?: McpToolset[];

  @ApiPropertyOptional({ type: Number, description: 'Days until the key stops working (1–365); omit for no expiry.' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  expiresInDays?: number;

  @ApiPropertyOptional({
    type: Boolean,
    description:
      'A setup key (#1371): accepted only by the skill and capture-kit installer routes, and only for an hour ' +
      '(INSTALL_KEY_TTL_MINUTES). The Connect wizard mints one for a client that signs in through the browser. ' +
      'Refused together with expiresInDays.',
  })
  @IsOptional()
  @IsBoolean()
  install?: boolean;
}
