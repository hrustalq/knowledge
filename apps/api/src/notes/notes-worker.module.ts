import { Module } from '@nestjs/common';
import { AgentQueueModule } from '../agents/agent-queue.module.js';
import { AiCoreModule } from '../ai/ai-core.module.js';
import { AuthCoreModule } from '../auth/auth-core.module.js';
import { PermissionsCoreModule } from '../permissions/permissions-core.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { SpeechModule } from '../speech/speech.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { NoteAuditSweeper } from './note-audit.sweeper.js';
import { NoteRetentionSweeper } from './note-retention.sweeper.js';
import { NotesOutboxSweeper } from './notes-outbox.sweeper.js';
import { NotesProcessor } from './notes.processor.js';
import { NotesQueueModule } from './notes-queue.module.js';

/**
 * Consumer side (#1426) — imported ONLY by worker.module.ts. `NotesCoreModule`
 * is loaded by the API and the MCP processes, so registering these providers
 * there would make whichever process serves a request transcribe notes; the
 * queue module it imports stays the producer half. The speech steps come from
 * `SpeechModule` (#1424); the relay, the processor and the sweeper stay here.
 *
 * The audit fan-out (#1438) adds three: `PermissionsCoreModule` for the
 * per-workspace scope 3.2's plan builds, `AuthCoreModule` for the owner the
 * passes run as (`principalFor` refuses a disabled account rather than
 * escalating it), and `AgentQueueModule` to start each pass on the agent queue.
 * All three are controller-free halves the worker already loads elsewhere, so
 * none closes a cycle.
 */
@Module({
  imports: [
    PrismaModule,
    StorageModule,
    AiCoreModule,
    NotesQueueModule,
    SpeechModule,
    PermissionsCoreModule,
    AuthCoreModule,
    AgentQueueModule,
  ],
  providers: [NotesProcessor, NotesOutboxSweeper, NoteRetentionSweeper, NoteAuditSweeper],
})
export class NotesWorkerModule {}
