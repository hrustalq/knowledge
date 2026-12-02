import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { NOTES_QUEUE, type NoteJobType } from './notes.constants.js';

@Injectable()
export class NotesProducer {
  constructor(@InjectQueue(NOTES_QUEUE) private readonly queue: Queue) {}

  /**
   * jobId = the NoteJob row's id, not the note's: a lost enqueue is re-sent by
   * the worker's outbox relay and BullMQ collapses the two into one job.
   * Removed on either outcome, so a retry can carry the same id again.
   * `attempts: 1`: a failed transcription is the file or the server, and the
   * row says which — BullMQ retrying it would pay for the same failure twice.
   *
   * The job's **name** is its type, and the processor branches on it: a
   * `transcribe` and an `audit` row carry the same `{ noteId }` and would
   * otherwise be indistinguishable. The relay passes `job.type` back through,
   * so a re-sent job keeps meaning what it was created for.
   */
  async enqueue(jobId: string, noteId: string, type: NoteJobType = 'transcribe'): Promise<void> {
    await this.queue.add(type, { noteId }, { jobId, attempts: 1, removeOnComplete: true, removeOnFail: true });
  }
}
