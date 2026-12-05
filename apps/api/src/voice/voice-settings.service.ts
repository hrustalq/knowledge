import { ConflictException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { VoiceProfilesPolicy, VoiceSettingsResponse } from '@knowledge/contracts';
import { AuditService } from '../auth/audit.service.js';
import type { Env } from '../config/env.js';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * The workspace's voice policy (#1403, docs/features/89 § Consent), the admin
 * half: what is stored, whether the deployment allows it at all, and how many
 * members hold an active consent.
 *
 * The **read works with the ceiling off**, where the person's routes answer a
 * bare 404: an admin screen that hid the switch could not say *why* it is
 * unavailable, and § Fallback asks it to say so rather than pretend. The write
 * refuses with 409 `ceiling-off` instead — an admin cannot turn on what the env
 * left off.
 *
 * The count is this workspace's `revokedAt: null` rows: a row is a consent
 * whether or not its vector landed yet, and a withdrawn one is not enrolled.
 * No query here selects a user id, a vector or a sample key; the answer is a
 * number.
 */
@Injectable()
export class VoiceSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly audit: AuditService,
  ) {}

  /** The stored policy, the deployment's ceiling, the effective state and the count — all four, so none is guessed. */
  async get(workspaceId: string): Promise<VoiceSettingsResponse> {
    const [row, enrolledCount] = await Promise.all([
      this.prisma.workspaceSettings.findUnique({ where: { workspaceId }, select: { voiceProfiles: true } }),
      this.prisma.voiceProfile.count({ where: { workspaceId, revokedAt: null } }),
    ]);
    const ceilingEnabled = this.ceilingEnabled();
    const voiceProfiles = policyOf(row?.voiceProfiles);
    return {
      workspaceId,
      voiceProfiles,
      ceilingEnabled,
      enabled: ceilingEnabled && voiceProfiles === 'allow',
      enrolledCount,
    };
  }

  /**
   * Store the policy and answer the same shape as `get()`.
   *
   * A write that did not move the value records nothing: the audit row is about
   * a change, and a trail claiming one that never happened is worse than a gap.
   */
  async set(workspaceId: string, voiceProfiles: VoiceProfilesPolicy, actorId: string): Promise<VoiceSettingsResponse> {
    if (!this.ceilingEnabled()) {
      throw new ConflictException({ statusCode: 409, message: t('error.voice.ceilingOff'), reason: 'ceiling-off' });
    }
    const row = await this.prisma.workspaceSettings.findUnique({ where: { workspaceId }, select: { voiceProfiles: true } });
    const from = policyOf(row?.voiceProfiles);
    if (from !== voiceProfiles) {
      const data = { voiceProfiles, updatedBy: actorId };
      await this.prisma.workspaceSettings.upsert({ where: { workspaceId }, create: { workspaceId, ...data }, update: data });
      void this.audit.record({
        workspaceId,
        actor: actorId,
        action: 'workspace.voice_profiles_updated',
        params: { from, to: voiceProfiles },
        target: workspaceId,
        ok: true,
      });
    }
    return this.get(workspaceId);
  }

  /** The deployment's ceiling, read on execution: a restart is what changes it. */
  private ceilingEnabled(): boolean {
    return this.config.get('VOICE_PROFILES_ENABLED', { infer: true });
  }
}

/** Stored `workspace_settings.voice_profiles`: `'allow'` is the only value that turns it on; anything else is off. */
function policyOf(stored: string | null | undefined): VoiceProfilesPolicy {
  return stored === 'allow' ? 'allow' : null;
}
