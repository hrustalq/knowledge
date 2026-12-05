import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, IsUUID } from 'class-validator';

/**
 * `?workspaceId=` on all three routes (#1403, docs/features/89 § Consent). The
 * query is the only place the workspace can ride: a multipart body is parsed by
 * an interceptor, which runs after `AclGuard`, so `@Access(…, 'body')` would
 * resolve nothing on the POST (`memory-upload.guard.ts` exists for the same
 * reason). The guard resolves it in PG before the handler runs, so a workspace
 * the caller is not a member of never reaches the service.
 */
export class VoiceWorkspaceQueryDto {
  @ApiProperty({ format: 'uuid', description: 'The workspace whose profile this is; never a body field' })
  @IsUUID()
  workspaceId!: string;
}

/**
 * The one text field of the enrollment POST, beside the `file` part.
 *
 * `@ApiProperty` because it is required by the contract, `@IsOptional()`
 * because a missing or stale value is not a malformed request: the service
 * answers **409** with `reason: 'consent-version'` so the screen can show the
 * consent text again, and a class-validator 400 would bury that. A value that
 * is present must be a string.
 */
export class EnrollVoiceDto {
  @ApiProperty({
    description: "The consent text's version the person agreed to; must equal the deployed VOICE_CONSENT_VERSION",
    example: 'v1',
  })
  @IsOptional()
  @IsString()
  consentVersion?: string;
}

/**
 * `?mode=withdraw` keeps the row as the consent record; the bare route deletes
 * it. Only `withdraw` is a value: a typo must answer 400 rather than fall
 * through to the branch that removes a biometric row for good.
 */
export class DeleteVoiceQueryDto extends VoiceWorkspaceQueryDto {
  @ApiPropertyOptional({ enum: ['withdraw'], description: 'Keep the revoked row as the consent record; omit to delete it' })
  @IsOptional()
  @IsIn(['withdraw'])
  mode?: 'withdraw';
}
