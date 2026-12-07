import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { AccessService } from './access.service.js';
import { AuditService } from './audit.service.js';
import { AuthPolicyService } from './auth-policy.service.js';
import { FeaturesService } from './features.service.js';
import { EditingPolicyService } from './editing-policy.service.js';
import { AccessCacheService } from '../permissions/access-cache.service.js';

/**
 * Controller-free, guard-free half of the auth layer (docs/features/20).
 *
 * `AccessService` depends on `PrismaService` alone — it was API-only not for
 * any structural reason but because `AuthModule` also registers the two
 * APP_GUARDs and two controllers, which the worker has no business loading.
 * Splitting it lets a background agent run its tools through the *same*
 * `requireRole` check an HTTP request does, instead of a weakened copy.
 *
 * The same shape as `AiCoreModule` under `AiModule` and `EventsModule` under
 * `EventsApiModule`. `AuthModule` re-exports this so nothing that already
 * imported it has to change.
 */
@Module({
  imports: [PrismaModule],
  // AuditService rides along (Prisma only): PermissionService audits an
  // admin's bypass reads from whichever process asked (#76).
  // AuthPolicyService (#75): requireRole enforces a workspace's sign-in policy
  // in every process, so a background tool call meets the same rule.
  // FeaturesService (#604): the guard and the MCP tool wrapper read the same toggles.
  // EditingPolicyService (#958): the merge gate, the write path and MCP read one resolved policy.
  // AccessCacheService (#1652): the process-local membership/scope cache. It lives
  // here, not in PermissionsCoreModule, because `AccessService` is its first reader
  // and PermissionsCoreModule already imports this module — the reverse edge would
  // be a cycle. The class itself stays in permissions/, beside the scope it caches.
  providers: [AccessService, AuditService, AuthPolicyService, FeaturesService, EditingPolicyService, AccessCacheService],
  exports: [AccessService, AuditService, AuthPolicyService, FeaturesService, EditingPolicyService, AccessCacheService],
})
export class AuthCoreModule {}
