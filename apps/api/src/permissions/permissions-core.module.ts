import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { AuthTokensModule } from '../auth/auth-tokens.module.js';
import { AuthCoreModule } from '../auth/auth-core.module.js';
import { GroupsService } from './groups.service.js';
import { PermissionService } from './permission.service.js';
import { ResourceAccessService } from './resource-access.service.js';
import { AclEventsService } from './acl-events.service.js';
import { AccessRequestsService } from './access-requests.service.js';
import { PermissionsResolver } from './permissions.resolver.js';
import { AccessPolicyRegistry } from './access-policy.js';
import { AccessPoliciesService } from './access-policies.service.js';
import { EventsModule } from '../events/events.module.js';
import { EventsSubscriberModule } from '../events/events-subscriber.module.js';
import { NotificationsCoreModule } from '../notifications/notifications-core.module.js';
import { AccessCacheInvalidator } from './access-cache-invalidator.js';

/**
 * Controller-free half of page permissions (#76), loadable by every process.
 *
 * The visibility predicate (`PermissionService`) lives here rather than beside
 * the controllers because the worker (agents, ACL sync) and the MCP process
 * must ask the very same question an HTTP request does — a weakened copy in
 * either is a leak.
 */
@Module({
  // EventsModule and NotificationsCoreModule: an ACL change is announced
  // (`acl.changed`), and access requests notify managers and requesters. No
  // cycle — the notifications side reads permissions through the plain
  // functions in acl-read.ts, never through this module.
  //
  // EventsSubscriberModule (#1652): the access cache is process-local, so every
  // process that checks ACLs must hear `acl.changed` / `permissions.changed` to
  // drop its entries. Riding this module is what puts the invalidator in the
  // API's, the worker's, the MCP's and the git process's graph without touching
  // five entrypoints. The learner is the documented exception: it loads no
  // PermissionsCoreModule and no Redis.
  imports: [PrismaModule, AuthCoreModule, AuthTokensModule, EventsModule, EventsSubscriberModule, NotificationsCoreModule],
  providers: [
    GroupsService,
    PermissionService,
    ResourceAccessService,
    AclEventsService,
    AccessRequestsService,
    PermissionsResolver,
    // The route-declared conditional checks (#1651): the registry `AclGuard`
    // runs, and the request-shaped policies. The two that need a domain
    // resolver register themselves from the module that owns it, which is what
    // keeps this module from importing Projects* or Connectors*.
    AccessPolicyRegistry,
    AccessPoliciesService,
    // The cross-process half of the access cache's invalidation (#1652).
    AccessCacheInvalidator,
  ],
  exports: [
    GroupsService,
    PermissionService,
    ResourceAccessService,
    AclEventsService,
    AccessRequestsService,
    PermissionsResolver,
    AccessPolicyRegistry,
    AccessPoliciesService,
    AccessCacheInvalidator,
  ],
})
export class PermissionsCoreModule {}
