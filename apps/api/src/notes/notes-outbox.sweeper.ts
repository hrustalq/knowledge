import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Ticker } from '../common/ticker.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { NOTE_JOB_TYPES, type NoteJobType } from './notes.constants.js';
import { NotesProducer } from './notes.producer.js';

/**
 * The note outbox's relay (#1426): `NoteJob` rows are committed with the
 * status move that creates the work, so a lost post-commit enqueue is
 * recovered by re-sending stale `queued` rows. It changes no status — the
 * processor owns the claim — and BullMQ's jobId dedupe makes a double enqueue
 * harmless; a job that ran is `running`/`done`/`failed`, never `queued`.
 */
@Injectable()
export class NotesOutboxSweeper implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NotesOutboxSweeper.name);
  private readonly ticker = new Ticker(this.logger);

  constructor(
    private readonly prisma: PrismaService,
    private readonly producer: NotesProducer,
  ) {}

  onModuleInit() {
    this.ticker.every(30_000, () => this.sweep());
  }

  onModuleDestroy() {
    this.ticker.stop();
  }

  async sweep(): Promise<void> {
    return this.ticker.exclusive(async () => {
      // A minute is longer than any enqueue the producer makes in-line, so a
      // job handed over by a live finalize is never doubled by the relay.
      const stale = await this.prisma.noteJob.findMany({
        where: { status: 'queued', createdAt: { lt: new Date(Date.now() - 60_000) } },
        take: 20,
        orderBy: { createdAt: 'asc' },
      });
      for (const job of stale) {
        // The job's name is its type; a row whose type this build does not know
        // is not re-sent under a name no processor handles.
        const type = jobTypeOf(job.type);
        if (!type) {
          this.logger.warn(`Note job ${job.id} has an unknown type ${JSON.stringify(job.type)}; not re-enqueued`);
          continue;
        }
        this.logger.log(`Re-enqueueing stale note job ${job.id}`);
        await this.producer.enqueue(job.id, job.noteId, type);
      }
    });
  }
}

/** The stored type as a job name this build can run, or null. */
function jobTypeOf(value: string): NoteJobType | null {
  return (NOTE_JOB_TYPES as readonly string[]).includes(value) ? (value as NoteJobType) : null;
}
