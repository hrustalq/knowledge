import type { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * The two workspace gates that decide whether voice enrollment exists at all
 * (#1403, docs/features/89 § Consent), in order: the platform ceiling
 * `VOICE_PROFILES_ENABLED` (default false) and then the workspace's own
 * `workspace_settings.voiceProfiles` (`'allow'` is the only value that opens
 * it; a missing row is off).
 *
 * One rule, two callers: the route's `assertOpen` throws 404 when this is
 * false, and the processor voids the enrollment when it is false at execution.
 * The person's own opt-in is the third gate and belongs to whoever holds the
 * consent version — this predicate never sees a user.
 *
 * **Read on execution, never cached.** A workspace can switch recognition off
 * between the POST that queued a job and the job that runs, and the answer must
 * be the state at execution or the switch means nothing.
 */
export async function voiceGateOpen(prisma: PrismaService, config: ConfigService<Env, true>, workspaceId: string): Promise<boolean> {
  if (!config.get('VOICE_PROFILES_ENABLED', { infer: true })) return false;
  const settings = await prisma.workspaceSettings.findUnique({
    where: { workspaceId },
    select: { voiceProfiles: true },
  });
  return settings?.voiceProfiles === 'allow';
}
