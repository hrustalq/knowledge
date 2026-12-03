import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, Redirect } from '@nestjs/common';
import { ApiExcludeEndpoint, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { CreateNoteResponse, NoteAudioResponse, NoteDetailResponse, NoteListResponse, NoteSearchResponse } from '@knowledge/contracts';
import { CurrentPrincipal } from '../auth/access.decorator.js';
import type { Principal } from '../auth/principal.js';
import { Returns } from '../common/returns.decorator.js';
import { ParseUuidPipe as ParseUUIDPipe } from '../common/validation.js';
import { CreateNoteDto, ListNotesQueryDto, ReserveNoteAudioDto, SaveNoteParticipantsDto, SearchNotesQueryDto, UpdateNoteDto } from './dto/notes.dto.js';
import { NoteSearchService } from './note-search.service.js';
import { NotesService } from './notes.service.js';

/**
 * Notes (#1390, docs/features/88 § Auth). No `@Access`, no `@Feature` and no
 * `@Public`: there is no workspace to resolve, so the global `AuthGuard` is the
 * whole door (a missing or revoked bearer, a disabled account, an install key
 * and an MCP-only key are refused there) and `AclGuard` refuses a read or
 * capture key on every non-GET route that has no `@Access`. Whether notes exist
 * for this caller at all is `NotesService.assertEnabled`, asked first in every
 * handler because it is a setting, not a route shape.
 *
 * The audio routes are the memo reserve → presigned PUT → finalize shape
 * (#1425). `GET :id/audio` is the memo one too: authorize, then 302 to a signed
 * URL, because `<audio>` cannot send an Authorization header.
 */
@ApiTags('notes')
@Controller('v1/notes')
export class NotesController {
  constructor(
    private readonly notes: NotesService,
    private readonly noteSearch: NoteSearchService,
  ) {}

  @Post()
  @Returns('CreateNoteResponse')
  @ApiOperation({ summary: 'Create a note from a transcript, or reserve a recording and get its presigned upload URL' })
  async create(@Body() dto: CreateNoteDto, @CurrentPrincipal() principal: Principal): Promise<CreateNoteResponse> {
    await this.notes.assertEnabled(principal);
    return this.notes.create(principal, dto);
  }

  @Get()
  @Returns('NoteListResponse')
  @ApiOperation({ summary: 'My notes, newest first, cursor-paged; never the transcript' })
  async list(@Query() query: ListNotesQueryDto, @CurrentPrincipal() principal: Principal): Promise<NoteListResponse> {
    await this.notes.assertEnabled(principal);
    return this.notes.list(principal, query);
  }

  /**
   * Declared before `@Get(':id')`: `search` is a literal segment, and Nest
   * matches in declaration order — after `:id` the UUID pipe would answer 400
   * for it (#1395).
   */
  @Get('search')
  @Returns('NoteSearchResponse')
  @ApiOperation({ summary: 'Search your own notes by their own words; every hit cites the transcript segment it matched' })
  async search(@Query() query: SearchNotesQueryDto, @CurrentPrincipal() principal: Principal): Promise<NoteSearchResponse> {
    await this.notes.assertEnabled(principal);
    return this.noteSearch.search(principal, query);
  }

  @Get(':id')
  @Returns('NoteDetailResponse')
  @ApiOperation({
    summary: 'A note with its transcript, references, findings and audit; another person’s id is a bare 404',
  })
  async get(@Param('id', ParseUUIDPipe) id: string, @CurrentPrincipal() principal: Principal): Promise<NoteDetailResponse> {
    await this.notes.assertEnabled(principal);
    return this.notes.get(principal, id);
  }

  @Post(':id/audio')
  @Returns('NoteAudioResponse')
  @ApiOperation({ summary: 'Reserve a recording again for a note still in draft, and get its presigned upload URL' })
  async reserveAudio(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReserveNoteAudioDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<NoteAudioResponse> {
    await this.notes.assertEnabled(principal);
    return this.notes.reserveAudio(principal, id, dto);
  }

  @Post(':id/audio/finalize')
  @Returns('NoteDetailResponse')
  @ApiOperation({ summary: 'Confirm the recording landed: the note becomes transcribing and its transcription is queued' })
  async finalizeAudio(@Param('id', ParseUUIDPipe) id: string, @CurrentPrincipal() principal: Principal): Promise<NoteDetailResponse> {
    await this.notes.assertEnabled(principal);
    return this.notes.finalizeAudio(principal, id);
  }

  @Post(':id/retry')
  @Returns('NoteDetailResponse')
  @ApiOperation({ summary: 'Retry a note whose transcription failed; any other state is a 409' })
  async retry(@Param('id', ParseUUIDPipe) id: string, @CurrentPrincipal() principal: Principal): Promise<NoteDetailResponse> {
    await this.notes.assertEnabled(principal);
    return this.notes.retry(principal, id);
  }

  @Post(':id/re-audit')
  @Returns('NoteDetailResponse')
  @ApiOperation({ summary: 'Queue the note-auditor again; a pinned key is a 403 and a live audit a 409' })
  async reaudit(@Param('id', ParseUUIDPipe) id: string, @CurrentPrincipal() principal: Principal): Promise<NoteDetailResponse> {
    await this.notes.assertEnabled(principal);
    return this.notes.reaudit(principal, id);
  }

  @Get(':id/audio')
  @Redirect(undefined, 302)
  @ApiExcludeEndpoint() // binary redirect; not useful in the generated client
  async audio(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<{ url: string; statusCode: number }> {
    await this.notes.assertEnabled(principal);
    return { url: await this.notes.audioUrl(principal, id), statusCode: 302 };
  }

  @Patch(':id')
  @Returns('NoteDetailResponse')
  @ApiOperation({ summary: 'Rename, file or unfile a note, and narrow its audit; another person’s id is a bare 404' })
  async patch(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateNoteDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<NoteDetailResponse> {
    await this.notes.assertEnabled(principal);
    return this.notes.patch(principal, id, dto);
  }

  @Put(':id/participants')
  @Returns('NoteDetailResponse')
  @ApiOperation({ summary: 'Set who was in the room on this note; replaces the whole list, `[]` clears it, and the answer is the detail with the checked list' })
  async saveParticipants(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SaveNoteParticipantsDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<NoteDetailResponse> {
    await this.notes.assertEnabled(principal);
    return this.notes.saveParticipants(principal, id, dto.participants);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete a note; a second delete is a 404' })
  async remove(@Param('id', ParseUUIDPipe) id: string, @CurrentPrincipal() principal: Principal): Promise<{ deleted: true }> {
    await this.notes.assertEnabled(principal);
    return this.notes.remove(principal, id);
  }
}
