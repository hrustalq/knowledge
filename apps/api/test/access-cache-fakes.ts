import { AccessCacheService } from '../src/permissions/access-cache.service.js';

/**
 * The access cache with `ACCESS_CACHE_TTL_MS=0`, for every spec that builds
 * `AccessService`, `PermissionService` or `AclEventsService` by hand.
 *
 * `0` is the documented off switch: each `get` calls its loader and stores
 * nothing, so a spec written before phase 2 (#1652) behaves exactly as it did —
 * its read counters are unchanged and no assertion depends on the cache.
 */
export function noAccessCache(): AccessCacheService {
  return new AccessCacheService({ get: () => 0 } as never);
}
