import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { VOICE_QUEUE } from './voice.constants.js';

/**
 * The enrollment's hand-off to the embedding worker (#1403, docs/features/89 §
 * Vector store). `VOICE_PROFILES_ENABLED` defaults false and the workspace gate
 * is read again by the processor, so a deployment with the feature off queues
 * nothing and voids anything a settings change overtakes.
 *
 * The payload carries the sample's object key because the row deliberately does
 * not: the client's filename decides the object's extension, and the only copy
 * of it is the key the route just wrote. `/v1/me/voice-profile` is the one key
 * shape, so the processor can derive the extension from it.
 *
 * `jobId` is the profile id: a re-enroll before the job ran replaces nothing
 * (BullMQ keeps one job per id) and a re-enroll after it finished adds a fresh
 * one, because both outcomes are removed. One profile, one pending job, never
 * two. When a pending job is folded like that, it embeds the sample *its* key
 * names — the object a re-enroll overwrites under the same extension — and its
 * prefix purge then removes whatever the newer enrollment wrote; the newer
 * sample was never needed for the vector.
 *
 * `attempts: 3` with exponential backoff: a model load that races the first
 * job, or a storage hiccup, must not cost a consent record — the retry finds
 * the row and the sample and tries again. A refusal (a multi-voice sample, a
 * gate closed mid-flight) is not a failure: the row and the sample are gone
 * before the retry would run, so it finds nothing and returns.
 */
@Injectable()
export class VoiceProducer {
  constructor(@InjectQueue(VOICE_QUEUE) private readonly queue: Queue) {}

  async enqueue(profileId: string, key: string): Promise<void> {
    await this.queue.add(
      'embed',
      { profileId, key },
      { jobId: profileId, attempts: 3, backoff: { type: 'exponential', delay: 2000 }, removeOnComplete: true, removeOnFail: true },
    );
  }
}
