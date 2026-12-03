import { Body, Controller, Delete, Get, HttpCode, Post, Query, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { VoiceProfileResponse } from '@knowledge/contracts';
import { Access, CurrentPrincipal, SessionOnly } from '../auth/access.decorator.js';
import type { Principal } from '../auth/principal.js';
import { CachePolicy } from '../common/http-cache.js';
import { Returns } from '../common/returns.decorator.js';
import { DeleteVoiceQueryDto, EnrollVoiceDto, VoiceWorkspaceQueryDto } from './dto/voice.dto.js';
import { VOICE_SAMPLE_MAX_BYTES } from './voice-quality.js';
import { VoiceProfileService, type VoiceSampleFile } from './voice.service.js';

/**
 * The person's own voice profile in one workspace (#1403, docs/features/89 §
 * Consent): no id in the path, so there is nothing to point at somebody else —
 * that absence is the admin boundary.
 *
 * It lives here rather than as three more handlers on `MeController`, whose own
 * doc says it writes `users`: these routes write `voice_profiles`, an object and
 * a queue job, and they need the graph, the store and the producer.
 *
 * `@Access('viewer', 'query')` on all three, because the workspace rides the
 * query: a multipart body is parsed by an interceptor that runs *after* the
 * guards, so `'body'` could not resolve the workspace on the POST. A guest
 * fails `viewer` — only a member enrolls. `@SessionOnly()` keeps a `kn_` API key
 * out of a biometric write: enrollment is an authenticated session act
 * (docs/features/89 § Open questions), and a key is a credential that can
 * outlive the browser it was minted in.
 *
 * With either gate off every route answers 404, which is the service's call, not
 * this controller's: the gate is read on execution.
 */
@ApiTags('voice')
@CachePolicy('no-store')
@Controller('v1/me/voice-profile')
export class VoiceController {
  constructor(private readonly voice: VoiceProfileService) {}

  @Get()
  @Returns('VoiceProfileResponse')
  @Access('viewer', 'query')
  @SessionOnly()
  @ApiOperation({ summary: "My own voice profile in a workspace: enrolled or not, never the embedding" })
  get(@CurrentPrincipal() principal: Principal, @Query() query: VoiceWorkspaceQueryDto): Promise<VoiceProfileResponse> {
    return this.voice.state(query.workspaceId, principal.userId);
  }

  /**
   * Enroll, or re-enroll, in place.
   *
   * The wire is **`multipart/form-data`**: one `file` part and one `consentVersion`
   * text field, and the route is `@SessionOnly()` because a biometric write is a
   * person's act in a browser, not something a long-lived key should do.
   *
   * Deliberate omission: no `@ApiConsumes('multipart/form-data')` / `@ApiBody`
   * here, so the document describes the body as `EnrollVoiceDto` rather than as a
   * form. A `multipart/form-data` content key in `openapi.json` makes the generated
   * client's `useMutation(apiMutationOptions(…))` infer its variables as
   * `undefined` — measured on this schema: `KnowledgeHealthPage.vue` stops
   * typechecking with the key present and passes without it, and a `$ref` body
   * under that key fails the same way. Teaching the shared client a non-JSON body
   * is its own change; until then the document names the field the caller must
   * echo and the handler below is the truth about the encoding.
   */
  @Post()
  @Returns('VoiceProfileResponse')
  @Access('viewer', 'query')
  @SessionOnly()
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: VOICE_SAMPLE_MAX_BYTES, files: 1 } }))
  @ApiOperation({ summary: 'Enroll (or re-enroll) my voice: one 30–60 s sample, refused with a reason if it fails a check' })
  enroll(
    @CurrentPrincipal() principal: Principal,
    @Query() query: VoiceWorkspaceQueryDto,
    @Body() dto: EnrollVoiceDto,
    @UploadedFile() file: VoiceSampleFile | undefined,
  ): Promise<VoiceProfileResponse> {
    return this.voice.enroll(query.workspaceId, principal.userId, file, dto.consentVersion);
  }

  @Delete()
  @HttpCode(204)
  @Access('viewer', 'query')
  @SessionOnly()
  @ApiOperation({ summary: 'Withdraw consent (?mode=withdraw, the row stays) or delete my profile and its sample' })
  remove(@CurrentPrincipal() principal: Principal, @Query() query: DeleteVoiceQueryDto): Promise<void> {
    return this.voice.revoke(query.workspaceId, principal.userId, query.mode ?? 'delete');
  }
}
