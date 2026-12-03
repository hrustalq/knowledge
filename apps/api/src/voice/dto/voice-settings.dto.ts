import { ApiProperty } from '@nestjs/swagger';
import { IsIn, ValidateIf } from 'class-validator';
import type { VoiceProfilesPolicy } from '@knowledge/contracts';

/**
 * The one-field PUT body (#1403, docs/features/89 § Consent): `'allow'` turns
 * recognition on for the workspace, `null` turns it off.
 *
 * Both are values, so the field is required and a missing one is a 400 — but
 * `null` is not an absent field, and class-validator skips every check on a
 * null value it is not told to keep, so `ValidateIf` is what lets `null` reach
 * the handler. The enum is what makes a typo (`'on'`, `'yes'`) a 400 rather
 * than a write that silently stores nothing anybody reads.
 */
export class UpdateVoiceSettingsDto {
  @ApiProperty({
    enum: ['allow'],
    nullable: true,
    description: "`'allow'` turns voice recognition on for this workspace; `null` turns it off.",
  })
  @ValidateIf((dto: UpdateVoiceSettingsDto) => dto.voiceProfiles !== null)
  @IsIn(['allow'])
  voiceProfiles!: VoiceProfilesPolicy;
}
