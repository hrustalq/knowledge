import { Module } from '@nestjs/common';
import { AuthCoreModule } from '../auth/auth-core.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { NoteAccessService } from './note-access.service.js';
import { NoteSettingsService } from './note-settings.service.js';
import { NotesService } from './notes.service.js';

/**
 * Notes (#1390), controller-free: the REST controller of #1408, the MCP tools
 * of #1410 and the `/me` switch all read through here. `AuthCoreModule` is
 * `AccessService` alone (it imports only `PrismaModule`), which a create needs
 * to check that a named workspace is one the person can read; importing this
 * from `AuthModule` still closes no cycle.
 */
@Module({
  imports: [PrismaModule, AuthCoreModule],
  providers: [NotesService, NoteAccessService, NoteSettingsService],
  exports: [NotesService, NoteAccessService, NoteSettingsService],
})
export class NotesCoreModule {}
