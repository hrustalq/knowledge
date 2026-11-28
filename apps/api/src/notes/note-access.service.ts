import { Injectable, NotFoundException } from '@nestjs/common';
import type { Note } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import type { Principal } from '../auth/principal.js';
import { noteFilterFor, noteScopeFor } from './note-scope.js';

/**
 * The owner guard of a note (#1390, docs/features/88 § The rule), the one read
 * every notes route and MCP tool goes through. The repo's route shape has no
 * workspace to resolve here, so this is the explicit assertion `@Access` would
 * otherwise perform.
 */
@Injectable()
export class NoteAccessService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The note if this caller may read it; a bare 404 otherwise.
   *
   * Another person's id, an unknown id and an id outside a pinned key's scope
   * are the same answer, because confirming existence is a leak. There is no
   * admin bypass: the filter is by `ownerId`, so a platform admin gets the 404 a
   * stranger gets — `principal.isAdmin` buys nothing over someone's notes.
   */
  async require(principal: Principal, id: string): Promise<Note> {
    const row = await this.prisma.note.findFirst({
      where: { id, ...noteFilterFor(noteScopeFor(principal)) },
    });
    if (!row) throw new NotFoundException();
    return row;
  }
}
