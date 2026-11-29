import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module.js';
import { AuthCoreModule } from '../auth/auth-core.module.js';
import { PermissionsCoreModule } from '../permissions/permissions-core.module.js';
import { NoteProposalSweeper } from './note-audit.propose.js';
import { NotesCoreModule } from './notes-core.module.js';
import { NotesController } from './notes.controller.js';

/**
 * Notes (#1390), API side. Controller-bearing, so never imported by the worker
 * or the MCP process. `NoteProposalSweeper` lives here because opening a merge
 * request needs `AgentFindingsService`, as `MemoPublishSweeper` does — and not
 * in `NotesCoreModule`, which the API *and* the MCP process load: a sweeper
 * there would tick twice.
 */
@Module({
  imports: [NotesCoreModule, AiModule, AuthCoreModule, PermissionsCoreModule],
  controllers: [NotesController],
  providers: [NoteProposalSweeper],
})
export class NotesModule {}
