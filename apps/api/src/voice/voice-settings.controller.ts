import { Body, Controller, Get, Param, Put } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { VoiceSettingsResponse } from '@knowledge/contracts';
import { Access, CurrentPrincipal } from '../auth/access.decorator.js';
import type { Principal } from '../auth/principal.js';
import { ParseUuidPipe } from '../common/validation.js';
import { Returns } from '../common/returns.decorator.js';
import { UpdateVoiceSettingsDto } from './dto/voice-settings.dto.js';
import { VoiceSettingsService } from './voice-settings.service.js';

/**
 * The workspace's voice switch (#1403, docs/features/89 § Consent), admin-only.
 *
 * It sits under `v1/workspaces` as its own controller beside `HomeController`,
 * the house shape for a second admin surface on the same base: the workspace is
 * the `:id` param, so `@Access(…, 'workspace')` resolves and existence-checks it
 * before any handler runs.
 *
 * The read answers with the ceiling off, unlike the person's routes' 404: it
 * carries `ceilingEnabled` so the screen can name the cause instead of
 * pretending the switch does not exist. The write is the one that refuses.
 *
 * No `@Feature('memos')` and no workspace feature toggle: voice enrollment's
 * gates are its own — `VOICE_PROFILES_ENABLED` and
 * `workspace_settings.voiceProfiles` — exactly as the person's routes have none.
 */
@ApiTags('voice')
@Controller('v1/workspaces')
export class VoiceSettingsController {
  constructor(private readonly settings: VoiceSettingsService) {}

  @Get(':id/voice-settings')
  @Returns('VoiceSettingsResponse')
  @Access('admin', 'workspace')
  @ApiOperation({ summary: "The workspace's voice switch, the deployment's ceiling and the enrolled count" })
  get(@Param('id', ParseUuidPipe) id: string): Promise<VoiceSettingsResponse> {
    return this.settings.get(id);
  }

  @Put(':id/voice-settings')
  @Returns('VoiceSettingsResponse')
  @Access('admin', 'workspace')
  @ApiOperation({ summary: "Turn voice enrollment on or off for the workspace; refused while the env ceiling is off" })
  set(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUuidPipe) id: string,
    @Body() dto: UpdateVoiceSettingsDto,
  ): Promise<VoiceSettingsResponse> {
    return this.settings.set(id, dto.voiceProfiles, principal.userId);
  }
}
