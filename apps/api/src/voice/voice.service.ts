import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { VoiceProfileResponse, VoiceProfileState } from '@knowledge/contracts';
import { AuditService } from '../auth/audit.service.js';
import type { Env } from '../config/env.js';
import { GraphService } from '../graph/graph.service.js';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';
import { VOICE_CONSENT_VERSION, VOICE_EMBEDDING_DIM, VOICE_EMBEDDING_MODEL } from './voice.constants.js';
import { VoiceEmbeddingService } from './voice.embedding.js';
import { voiceGateOpen } from './voice-gate.js';
import { sampleExtension, VoiceQualityService, type VoiceRefusalReason } from './voice-quality.js';
import { VoiceProducer } from './voice.producer.js';

/** What the multipart interceptor hands the route: the bytes, the client's type and its filename. */
export interface VoiceSampleFile {
  buffer: Buffer;
  size: number;
  originalname: string;
  mimetype: string;
}

/** The columns every answer is built from; the embedding is not in PG at all. */
type StoredProfile = { id: string; sampleCount: number; consentedAt: Date; revokedAt: Date | null };

/** One key per refusal reason, so a new reason cannot ship without its copy. */
const REFUSAL_MESSAGE: Record<VoiceRefusalReason, string> = {
  'sample-too-short': 'error.voice.sampleTooShort',
  'sample-too-long': 'error.voice.sampleTooLong',
  'sample-silent': 'error.voice.sampleSilent',
  'sample-clipped': 'error.voice.sampleClipped',
  'sample-unreadable': 'error.voice.sampleUnreadable',
};

/**
 * The person's own voice profile in one workspace (#1403, docs/features/89 §
 * Consent).
 *
 * Three gates, read on execution and in this order: `VOICE_PROFILES_ENABLED`
 * (the platform ceiling) → `workspace_settings.voiceProfiles` (`'allow'` is
 * the only value that turns it on) → the person's own act, which is the
 * `consentVersion` the POST echoes. Either of the first two closes the route
 * with a bare 404, the notes routes' rule — a workspace with recognition off
 * must not even confirm that the feature exists.
 *
 * The row **is** the consent record and this service writes it: `voice.consent`
 * after the upsert, `voice.revoked` on either delete shape. The embedding and
 * `voice.enrolled` are the worker's (#1557): a row is a consent whose vector has
 * not landed yet, which is exactly what `enrolled` distinguishes once the job
 * writes it.
 *
 * Every method takes the person's id from the principal and never from a
 * request field, so there is no id to point at somebody else — the admin
 * boundary (docs/features/89 § Consent) is the absence of that parameter.
 */
@Injectable()
export class VoiceProfileService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly graph: GraphService,
    private readonly storage: StorageService,
    private readonly producer: VoiceProducer,
    private readonly quality: VoiceQualityService,
    private readonly audit: AuditService,
    private readonly embedding: VoiceEmbeddingService,
  ) {}

  /** The person's own profile, or the not-enrolled state; a withdrawn row keeps its dates. */
  async state(workspaceId: string, userId: string): Promise<VoiceProfileResponse> {
    await this.assertOpen(workspaceId);
    return { profile: stateOf(await this.find(workspaceId, userId)) };
  }

  /**
   * Enroll, or re-enroll in place: gates → consent version → the model → the
   * file → quality → upsert → object → job.
   *
   * Anything before the upsert writes nothing at all, which is why the gates, the
   * consent version, the missing artifact, the missing file and both quality
   * checks all answer before the row exists. The model gate sits before the
   * file and the quality pass on purpose: probing 30 s of audio for a model that
   * cannot run wastes the request and would end in a stored sample no vector can
   * come from (docs/features/89 § Fallback). The upsert, the object and the job
   * are one act from the reader's side: if the object or the queue fails, the row
   * is removed again — a profile nobody will embed must not read as enrolled.
   */
  async enroll(
    workspaceId: string,
    userId: string,
    file: VoiceSampleFile | undefined,
    consentVersion: string | undefined,
  ): Promise<VoiceProfileResponse> {
    await this.assertOpen(workspaceId);
    if (consentVersion !== VOICE_CONSENT_VERSION) {
      throw new ConflictException({
        statusCode: 409,
        message: t('error.voice.consentVersion'),
        reason: 'consent-version',
      });
    }
    if (!this.embedding.available()) {
      throw new ServiceUnavailableException({
        statusCode: 503,
        message: t('error.voice.unavailable'),
        reason: 'model-unavailable',
      });
    }
    if (!file) {
      throw new BadRequestException({ statusCode: 400, message: t('error.voice.sampleMissing'), reason: 'sample-missing' });
    }
    const refusal = await this.quality.inspect({ buffer: file.buffer, filename: file.originalname });
    if (refusal) {
      throw new UnprocessableEntityException({
        statusCode: 422,
        message: t(REFUSAL_MESSAGE[refusal]),
        reason: refusal,
      });
    }

    // The unique (workspaceId, userId) pair is the key: a stale or withdrawn row
    // is updated in place, never joined by a second one.
    const row = await this.prisma.voiceProfile.upsert({
      where: { workspaceId_userId: { workspaceId, userId } },
      create: {
        workspaceId,
        userId,
        model: VOICE_EMBEDDING_MODEL,
        dimension: VOICE_EMBEDDING_DIM,
        sampleCount: 1,
        consentVersion,
        consentedAt: new Date(),
      },
      update: {
        model: VOICE_EMBEDDING_MODEL,
        dimension: VOICE_EMBEDDING_DIM,
        sampleCount: 1,
        consentVersion,
        consentedAt: new Date(),
        revokedAt: null,
      },
      select: { id: true, sampleCount: true, consentedAt: true, revokedAt: true },
    });

    try {
      // One key, used for the write and for the job: the extension is the
      // client's, the prefix purge is what makes a re-enroll lose the older
      // object, and the processor reads the key rather than guessing it.
      const key = this.storage.voiceSampleKey(workspaceId, userId, row.id, sampleExtension(file.originalname));
      await this.storage.putObjectBytes(key, file.buffer, file.mimetype || 'application/octet-stream');
      await this.producer.enqueue(row.id, key);
    } catch (error) {
      // The one act half-applied: a row whose sample or job never landed would
      // read as enrolled and never be embedded.
      await this.prisma.voiceProfile.delete({ where: { id: row.id } }).catch(() => undefined);
      throw error;
    }

    void this.audit.record({
      workspaceId,
      actor: userId,
      action: 'voice.consent',
      params: { consentVersion },
      target: userId,
      ok: true,
    });
    return { profile: stateOf(row) };
  }

  /**
   * Withdraw (keep the revoked row as the consent record) or delete it. Both
   * remove the vector first and then every version of the sample: the vector
   * before the row, so a crash leaves a profile that can never match rather
   * than a vector nobody owns; the sample by prefix, because a versioned bucket
   * keeps every byte of an overwritten object.
   */
  async revoke(workspaceId: string, userId: string, mode: 'withdraw' | 'delete'): Promise<void> {
    await this.assertOpen(workspaceId);
    const row = await this.find(workspaceId, userId);
    if (!row) throw new NotFoundException();
    await this.purgeSampleAndVector(row.id, workspaceId, userId);
    if (mode === 'withdraw') {
      await this.prisma.voiceProfile.update({ where: { id: row.id }, data: { revokedAt: new Date() } });
    } else {
      await this.prisma.voiceProfile.delete({ where: { id: row.id } });
    }
    void this.audit.record({
      workspaceId,
      actor: userId,
      action: 'voice.revoked',
      params: { mode },
      target: userId,
      ok: true,
    });
  }

  /**
   * Leaving a workspace takes that workspace's profile with it (docs/features/89
   * § Deletion matrix, "leaving a workspace"). The unique pair is per workspace,
   * so only this workspace's row is in scope and a profile of the same person
   * elsewhere is untouched.
   *
   * Called by `WorkspacesService.removeMember` **after** the guarded membership
   * removal, not before: the guard refuses a last admin, and a profile deleted
   * ahead of a refused removal would be a bigger loss than the window the doc
   * already tolerates ("matching skips a profile whose owner is no longer a
   * member even before that delete runs").
   */
  async removeForMember(workspaceId: string, userId: string): Promise<boolean> {
    const row = await this.find(workspaceId, userId);
    if (!row) return false;
    await this.purgeSampleAndVector(row.id, workspaceId, userId);
    await this.prisma.voiceProfile.delete({ where: { id: row.id } });
    return true;
  }

  private find(workspaceId: string, userId: string): Promise<StoredProfile | null> {
    return this.prisma.voiceProfile.findUnique({
      where: { workspaceId_userId: { workspaceId, userId } },
      select: { id: true, sampleCount: true, consentedAt: true, revokedAt: true },
    });
  }

  /** The two gates that close the route, read on execution — a settings change must reach a request in flight. */
  private async assertOpen(workspaceId: string): Promise<void> {
    if (!(await voiceGateOpen(this.prisma, this.config, workspaceId))) throw new NotFoundException();
  }

  /**
   * The vector first, then the sample's every version. The prefix is the
   * profile's own (`…/{profileId}.`), because the extension the client's name
   * gave is not stored anywhere — and a profile's key is its id, so the prefix
   * can only match that one object. `DELETE VERTEX` does not parse on the
   * pinned ArcadeDB; `deleteVoiceProfile` carries both predicates.
   */
  private async purgeSampleAndVector(profileId: string, workspaceId: string, userId: string): Promise<void> {
    await this.graph.deleteVoiceProfile(profileId, workspaceId);
    await this.storage.purgePrefix(this.storage.voiceSamplePrefix(workspaceId, userId, profileId));
  }
}

/** The wire shape of a row — or of nothing, which is the not-enrolled state. */
function stateOf(row: StoredProfile | null): VoiceProfileState {
  return {
    enrolled: Boolean(row && row.revokedAt === null),
    consentVersion: VOICE_CONSENT_VERSION,
    sampleCount: row?.sampleCount ?? 0,
    consentedAt: row?.consentedAt.toISOString() ?? null,
    revokedAt: row?.revokedAt?.toISOString() ?? null,
  };
}
