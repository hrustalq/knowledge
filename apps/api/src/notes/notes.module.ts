import { Module } from '@nestjs/common';
import { NotesCoreModule } from './notes-core.module.js';
import { NotesController } from './notes.controller.js';

/** Notes (#1390), API side. Controller-bearing, so never imported by the worker or the MCP process. */
@Module({
  imports: [NotesCoreModule],
  controllers: [NotesController],
})
export class NotesModule {}
