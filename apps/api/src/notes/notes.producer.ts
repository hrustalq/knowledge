import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { NOTES_QUEUE } from './notes.constants.js';

@Injectable()
export class NotesProducer {
  constructor(@InjectQueue(NOTES_QUEUE) private readonly queue: Queue) {}

  /**
   * jobId = the NoteJob row's id, not the note's: a lost enqueue is re-sent by
   * the worker's outbox relay in 2.3 and BullMQ collapses the two into one job.
   * Removed on either outcome, so a retry can carry the same id again.
   * `attempts: 1`: a failed transcription is the file or the server, and the
   * row says which — BullMQ retrying it would pay for the same failure twice.
   */
  async enqueue(jobId: string, noteId: string): Promise<void> {
    await this.queue.add(
      'transcribe',
      { noteId },
      { jobId, attempts: 1, removeOnComplete: true, removeOnFail: true },
    );
  }
}
