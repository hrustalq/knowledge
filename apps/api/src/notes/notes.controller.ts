import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { NoteDetailResponse, NoteListResponse } from '@knowledge/contracts';
import { CurrentPrincipal } from '../auth/access.decorator.js';
import type { Principal } from '../auth/principal.js';
import { Returns } from '../common/returns.decorator.js';
import { ParseUuidPipe as ParseUUIDPipe } from '../common/validation.js';
import { CreateNoteDto, ListNotesQueryDto, UpdateNoteDto } from './dto/notes.dto.js';
import { NotesService } from './notes.service.js';

/**
 * Notes (#1390, docs/features/88 § Auth). No `@Access`, no `@Feature` and no
 * `@Public`: there is no workspace to resolve, so the global `AuthGuard` is the
 * whole door (a missing or revoked bearer, a disabled account, an install key
 * and an MCP-only key are refused there) and `AclGuard` refuses a read or
 * capture key on every non-GET route that has no `@Access`. Whether notes exist
 * for this caller at all is `NotesService.assertEnabled`, asked first in every
 * handler because it is a setting, not a route shape.
 */
@ApiTags('notes')
@Controller('v1/notes')
export class NotesController {
  constructor(private readonly notes: NotesService) {}

  @Post()
  @Returns('NoteDetailResponse')
  @ApiOperation({ summary: 'Create a note from a transcript: masked, filed and ready to read' })
  async create(@Body() dto: CreateNoteDto, @CurrentPrincipal() principal: Principal): Promise<NoteDetailResponse> {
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

  @Get(':id')
  @Returns('NoteDetailResponse')
  @ApiOperation({ summary: 'A note with its transcript; another person’s id is a bare 404' })
  async get(@Param('id', ParseUUIDPipe) id: string, @CurrentPrincipal() principal: Principal): Promise<NoteDetailResponse> {
    await this.notes.assertEnabled(principal);
    return this.notes.get(principal, id);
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

  @Delete(':id')
  @ApiOperation({ summary: 'Delete a note; a second delete is a 404' })
  async remove(@Param('id', ParseUUIDPipe) id: string, @CurrentPrincipal() principal: Principal): Promise<{ deleted: true }> {
    await this.notes.assertEnabled(principal);
    return this.notes.remove(principal, id);
  }
}
