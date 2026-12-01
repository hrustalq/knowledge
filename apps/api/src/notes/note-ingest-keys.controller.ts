import { Body, Controller, Delete, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { ListNoteIngestKeysResponse, NoteIngestKeyMintResponse } from '@knowledge/contracts';
import { CurrentPrincipal, SessionOnly } from '../auth/access.decorator.js';
import type { Principal } from '../auth/principal.js';
import { Returns } from '../common/returns.decorator.js';
import { ParseUuidPipe as ParseUUIDPipe } from '../common/validation.js';
import { CreateNoteIngestKeyDto } from './dto/note-ingest.dto.js';
import { NoteIngestKeysService } from './note-ingest-keys.service.js';

/**
 * The ingestion credentials a person mints for an external system (#1473,
 * docs/features/88 § Auth). Session routes, the `/v1/me` shape: a leaked `kn_`
 * key must not mint or rotate an ingestion key, which would survive revoking
 * the key that created it. Every route acts on `principal.userId` and takes no
 * owner id, so there is no parameter to point at somebody else.
 *
 * The mint and rotate answers carry the plaintext secret once; the list carries
 * prefixes. No route ever returns the envelope.
 */
@ApiTags('notes')
@Controller('v1/me/notes/ingest-keys')
export class NoteIngestKeysController {
  constructor(private readonly keys: NoteIngestKeysService) {}

  @Get()
  @Returns('ListNoteIngestKeysResponse')
  @SessionOnly()
  @ApiOperation({ summary: 'My ingestion keys — source, label, prefix and last use; never a secret' })
  list(@CurrentPrincipal() principal: Principal): Promise<ListNoteIngestKeysResponse> {
    return this.keys.list(principal);
  }

  @Post()
  @Returns('NoteIngestKeyMintResponse')
  @SessionOnly()
  @ApiOperation({ summary: 'Mint an ingestion key for one source; the secret is shown once' })
  mint(@Body() dto: CreateNoteIngestKeyDto, @CurrentPrincipal() principal: Principal): Promise<NoteIngestKeyMintResponse> {
    return this.keys.mint(principal, dto);
  }

  @Post(':id/rotate')
  @Returns('NoteIngestKeyMintResponse')
  @SessionOnly()
  @ApiOperation({ summary: 'Replace a live key’s secret; the old one stops verifying at once and the new one is shown once' })
  rotate(@Param('id', ParseUUIDPipe) id: string, @CurrentPrincipal() principal: Principal): Promise<NoteIngestKeyMintResponse> {
    return this.keys.rotate(principal, id);
  }

  @Delete(':id')
  @HttpCode(204)
  @SessionOnly()
  @ApiOperation({ summary: 'Revoke an ingestion key; its next delivery is a 401' })
  async revoke(@Param('id', ParseUUIDPipe) id: string, @CurrentPrincipal() principal: Principal): Promise<void> {
    await this.keys.revoke(principal, id);
  }
}
