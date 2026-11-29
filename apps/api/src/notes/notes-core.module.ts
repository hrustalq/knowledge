import { Module } from '@nestjs/common';
import { AuthCoreModule } from '../auth/auth-core.module.js';
import { EmbeddingModule } from '../embedding/embedding.module.js';
import { GraphModule } from '../graph/graph.module.js';
import { PermissionsCoreModule } from '../permissions/permissions-core.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { NoteAccessService } from './note-access.service.js';
import { NoteIndexWriter } from './note-index.writer.js';
import { NoteSearchService } from './note-search.service.js';
import { NoteSettingsService } from './note-settings.service.js';
import { NotesQueueModule } from './notes-queue.module.js';
import { NotesService } from './notes.service.js';

/**
 * Notes (#1390), controller-free: the REST controller of #1408, the MCP tools
 * of #1410 and the `/me` switch all read through here. `AuthCoreModule` is
 * `AccessService` alone (it imports only `PrismaModule`), which a create needs
 * to check that a named workspace is one the person can read; `PermissionsCore`
 * adds `PermissionService`, which the PATCH asks for `canSeeProject` on a
 * restricted project. `StorageModule` is the audio's presigned PUT and GET, and
 * `NotesQueueModule` its producer; neither closes a cycle — permissions imports
 * auth, events and notifications, and the queue imports ingestion, none of
 * which imports notes.
 *
 * The note index (#1395) adds `GraphModule` and `EmbeddingModule`, both
 * controller-free: `NoteChunk` vertices are written and read through
 * `GraphService` (the only way into ArcadeDB), and the vectors are the
 * deployment's own embeddings. `MemoryCoreModule` is the precedent for a core
 * module importing both. The worker provides the writer through its own module,
 * which loads neither `NotesService` nor this one.
 */
@Module({
  imports: [
    PrismaModule,
    AuthCoreModule,
    PermissionsCoreModule,
    StorageModule,
    NotesQueueModule,
    GraphModule,
    EmbeddingModule,
  ],
  providers: [NotesService, NoteAccessService, NoteSettingsService, NoteSearchService, NoteIndexWriter],
  exports: [NotesService, NoteAccessService, NoteSettingsService, NoteSearchService, NoteIndexWriter],
})
export class NotesCoreModule {}
