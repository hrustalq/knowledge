import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import type { Job } from 'bullmq';
import { AuditService } from '../auth/audit.service.js';
import type { Env } from '../config/env.js';
import { GraphService } from '../graph/graph.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';
import { VOICE_QUEUE, VOICE_SINGLE_VOICE_MIN } from './voice.constants.js';
import { cosineSimilarity, splitHalves, VoiceEmbeddingService } from './voice.embedding.js';
import { voiceGateOpen } from './voice-gate.js';
import { oneVoiceRefusal, sampleExtension } from './voice-quality.js';

/** The enrollment route's hand-off (#1557): the row, and the sample object it just wrote. */
export interface VoiceJob {
  profileId: string;
  key: string;
}

/**
 * One enrollment, from the stored sample to a vector (#1403, docs/features/89 §
 * Vector store and § Consent): gate → decode → one-voice → embed → write →
 * purge → audit.
 *
 * **A refusal leaves nothing; a failure leaves both.** A sample whose halves
 * disagree is a decision — the row and the sample are removed, no vector is
 * written, and nobody reads as enrolled. A storage hiccup or a missing artifact
 * throws, so BullMQ retries and the row and sample stay for another attempt: a
 * person who consented must not lose the consent record to a transient fault.
 *
 * The gates are read **again** here, on execution: an admin can switch
 * recognition off between the POST and the job, and then the enrollment never
 * happened — the row, the sample and any vector go. The vector is written
 * before the sample is purged and the row is never touched on the success path:
 * PG is the truth, the vector follows it.
 */
@Processor(VOICE_QUEUE)
export class VoiceProcessor extends WorkerHost {
  private readonly logger = new Logger(VoiceProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly storage: StorageService,
    private readonly graph: GraphService,
    private readonly embedding: VoiceEmbeddingService,
    private readonly audit: AuditService,
  ) {
    super();
  }

  async process(job: Job<VoiceJob>): Promise<void> {
    const { profileId, key } = job.data;
    // A withdrawn or deleted profile has nothing to embed: the row is the
    // consent record, and a revoked consent is no consent.
    const row = await this.prisma.voiceProfile.findUnique({
      where: { id: profileId },
      select: { workspaceId: true, userId: true, consentVersion: true, revokedAt: true },
    });
    if (!row || row.revokedAt !== null) return;
    const { workspaceId, userId } = row;

    if (!(await voiceGateOpen(this.prisma, this.config, workspaceId))) {
      this.logger.warn(`Voice enrollment ${profileId} voided: the workspace gate closed before the job ran.`);
      await this.voidEnrollment(profileId, workspaceId, userId);
      return;
    }
    if (!this.embedding.available()) {
      // Retried, then removed by the producer's `removeOnFail`: the row and the
      // sample stay, and a re-enroll once the artifact is on disk is all that is
      // owed. Nothing is written that pretends to be enrolled-but-embedded.
      throw new Error('the voice embedding artifact is not available');
    }

    const pcm = await this.decode(key);
    const [first, second] = splitHalves(pcm);
    const score = cosineSimilarity(await this.embedding.embed(first), await this.embedding.embed(second));
    if (oneVoiceRefusal(score)) {
      this.logger.warn(
        `Voice enrollment ${profileId} refused: its halves disagree (cosine ${score.toFixed(3)} below ${VOICE_SINGLE_VOICE_MIN}).`,
      );
      await this.voidEnrollment(profileId, workspaceId, userId);
      return;
    }

    const embedding = await this.embedding.embed(pcm);
    // The type and its 192-d index before the first write: `ensureSchema` runs on
    // the worker's boot, and an enrollment that lands before any ingestion job
    // would otherwise write into a type nobody built.
    await this.graph.ensureVoiceProfiles();
    await this.graph.writeVoiceProfile(workspaceId, profileId, userId, Array.from(embedding));
    // Every version, and the whole prefix: a re-enroll that changed the
    // extension leaves the older object beside the newer one.
    await this.storage.purgePrefix(this.storage.voiceSamplePrefix(workspaceId, userId, profileId));
    // The person, the workspace and the version — never the embedding, the
    // vector, the sample or the file name.
    await this.audit.record({
      workspaceId,
      actor: userId,
      action: 'voice.enrolled',
      params: { consentVersion: row.consentVersion },
      target: userId,
      ok: true,
    });
  }

  /**
   * The sample's bytes as a file `ffmpeg` can read, decoded, and the file gone
   * whatever happens. The extension comes from the object key, which is the
   * only place it exists — the row deliberately does not carry one.
   */
  private async decode(key: string): Promise<Float32Array> {
    const dir = await mkdtemp(join(tmpdir(), 'voice-sample-'));
    const path = join(dir, `sample.${sampleExtension(key)}`);
    try {
      await writeFile(path, await this.storage.getObjectBytes(key));
      return await this.embedding.decode(path);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /**
   * Delete every trace of an enrollment that must not have happened: the vector
   * first (so a crash leaves a profile that can never match), then every version
   * of the sample, then the row. `voice.consent` stays in the audit trail — the
   * opt-in did happen; its embedding did not.
   */
  private async voidEnrollment(profileId: string, workspaceId: string, userId: string): Promise<void> {
    await this.graph.deleteVoiceProfile(profileId, workspaceId);
    await this.storage.purgePrefix(this.storage.voiceSamplePrefix(workspaceId, userId, profileId));
    await this.prisma.voiceProfile.delete({ where: { id: profileId } }).catch(() => undefined);
  }
}
