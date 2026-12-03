import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { VOICE_QUEUE } from './voice.constants.js';

/**
 * The enrollment's hand-off to the embedding worker (#1403, docs/features/89 §
 * Vector store). This task ships the producer only — the processor is #1557 —
 * and `VOICE_PROFILES_ENABLED` defaults false, so no deployment can queue one.
 *
 * `jobId` is the profile id: a re-enroll before the job ran replaces nothing
 * (BullMQ keeps one job per id) and a re-enroll after it finished adds a fresh
 * one, because both outcomes are removed. One profile, one pending job, never
 * two.
 */
@Injectable()
export class VoiceProducer {
  constructor(@InjectQueue(VOICE_QUEUE) private readonly queue: Queue) {}

  async enqueue(profileId: string): Promise<void> {
    await this.queue.add('embed', { profileId }, { jobId: profileId, attempts: 1, removeOnComplete: true, removeOnFail: true });
  }
}
