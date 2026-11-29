import { Module } from '@nestjs/common';
import { AiCoreModule } from '../ai/ai-core.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { SpeechModule } from '../speech/speech.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { NoteRetentionSweeper } from './note-retention.sweeper.js';
import { NotesOutboxSweeper } from './notes-outbox.sweeper.js';
import { NotesProcessor } from './notes.processor.js';
import { NotesQueueModule } from './notes-queue.module.js';

/**
 * Consumer side (#1426) — imported ONLY by worker.module.ts. `NotesCoreModule`
 * is loaded by the API and the MCP processes, so registering these providers
 * there would make whichever process serves a request transcribe notes; the
 * queue module it imports stays the producer half. The speech steps come from
 * `SpeechModule` (#1424); the relay, the processor and the retention sweeper
 * stay here.
 */
@Module({
  imports: [PrismaModule, StorageModule, AiCoreModule, NotesQueueModule, SpeechModule],
  providers: [NotesProcessor, NotesOutboxSweeper, NoteRetentionSweeper],
})
export class NotesWorkerModule {}
