import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsUUID, Matches } from 'class-validator';
import { CONNECTOR_PLUGIN_ID_RE } from '@knowledge/contracts';

/**
 * The approval request (#1713): the exact `id@version` to read out of the
 * connector's repository at `commit`, and the SHA-256 the entry bytes must
 * carry. The bytes are not sent — the service downloads the archive and reads
 * them itself, so what the caller proves here is the checksum it saw.
 *
 * `workspaceId` is the body's because the route is `@Access('admin', 'body')`;
 * the service still requires the connector to sit in that same workspace.
 */
export class ApproveConnectorPluginDto {
  @ApiProperty({ format: 'uuid', description: 'The workspace the row belongs to; the connector must sit in it' })
  @IsUUID()
  workspaceId!: string;

  @ApiProperty({ format: 'uuid', description: 'The binding whose config.repoUrl the artifact must come from' })
  @IsUUID()
  connectorId!: string;

  @ApiProperty({ description: 'The plugin id, dotted and lowercase; `knowledge.` is reserved for built-ins' })
  @Matches(CONNECTOR_PLUGIN_ID_RE)
  pluginId!: string;

  @ApiProperty({ description: 'Strict major.minor.patch; compared against the manifest, which is the authority' })
  @IsString()
  version!: string;

  @ApiProperty({ description: 'The commit the manifest and the entry were read at' })
  @IsString()
  commit!: string;

  @ApiProperty({ description: 'SHA-256 lowercase hex of the entry bytes; a mismatch refuses the approval' })
  @Matches(/^[a-f0-9]{64}$/)
  checksum!: string;
}

/**
 * The only move a row makes (#1713): `approved` → `disabled`. `status` is
 * deliberately `@IsString()` and not `@IsIn(['disabled'])`, so a request
 * carrying any other value reaches the service and is refused with the keyed
 * `error.connectorPlugin.status` 400 — a DTO-level `@IsIn` would mask that
 * refusal behind a generic validation error.
 */
export class UpdateConnectorPluginDto {
  @ApiProperty({ description: "The only accepted value is 'disabled'; anything else is a keyed 400" })
  @IsString()
  status!: string;
}