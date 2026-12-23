import { createHash } from 'node:crypto';
import type { SkillPackageSelection } from '@knowledge/contracts/ai/skills';
import type { SkillPackageContext } from '../skill-packages/skill-package-resolver.service.js';
import type { SharedRedis } from '../redis/shared-redis.js';

// HTTP rebuilds the server per request. Only counters live in Redis. Changing
// any authority field, role or activation addresses a different (absent) key.
export function skillReads(
  redis: SharedRedis,
  { principal, workspaceId, projectId, includePersonal }: SkillPackageContext,
  { installationId, activeVersionId, activatedAt, taskRole }: SkillPackageSelection & { installationId: string },
  readId: string,
) {
  const binding = JSON.stringify([
    readId, principal.mode, principal.userId, principal.sessionId, principal.apiKey?.id,
    workspaceId, projectId, includePersonal, installationId, activeVersionId, activatedAt, taskRole,
  ]);
  const key = 'mcp:skill:' + createHash('sha256').update(binding).digest('hex');
  return {
    // Prove the exact authorized load without consuming a file read or extending its lifetime.
    live: async () => await redis.client.exists(key) === 1,
    open: () => redis.client.set(key, '[0,0]', 'EX', 900, 'NX'),
    reserve: async (size: number, bytes: number, reads: number) => await redis.client.eval(`
      local value = redis.call('GET', KEYS[1])
      if not value then return 0 end
      local used = cjson.decode(value)
      used[1] = used[1] + tonumber(ARGV[1])
      used[2] = used[2] + 1
      if used[1] > tonumber(ARGV[2]) or used[2] > tonumber(ARGV[3]) then return 0 end
      redis.call('SET', KEYS[1], cjson.encode(used), 'KEEPTTL')
      return 1
    `, 1, key, size, bytes, reads) === 1,
  };
}
