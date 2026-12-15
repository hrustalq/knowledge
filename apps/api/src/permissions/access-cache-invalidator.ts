import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { Subscription } from 'rxjs';
import { ACCESS_POLICY_CACHES, type AccessPolicyCache, type KnowledgeEvent } from '@knowledge/contracts';
import { errorText } from '@knowledge/utils/error-text';
import { EventsSubscriber } from '../events/events.subscriber.js';
import { AccessCacheService } from './access-cache.service.js';
import { FeaturesService } from '../auth/features.service.js';
import { AuthPolicyService } from '../auth/auth-policy.service.js';
import { EditingPolicyService } from '../auth/editing-policy.service.js';

/**
 * The cross-process half of the access cache's invalidation (#1652,
 * docs/features/90 phase 2), and of the three policy caches (#1653, phase 3).
 *
 * `AccessCacheService` and the three policy caches live in one process's
 * memory, so the process that wrote a grant, moved a role or saved a policy can
 * only drop its own entries. This subscribes the shared bus and applies the
 * same rules to every other process: `acl.changed` drops the workspace's access
 * entries, `permissions.changed` drops that person's, and
 * `access.policy_changed` drops the one policy cache its `policy` names —
 * `features` → `FeaturesService`, `auth` → `AuthPolicyService`, `editing` →
 * `EditingPolicyService`.
 *
 * The publishing write also drops synchronously (`AclEventsService`, or the
 * policy service that wrote), so this is the second layer in every case, and
 * each cache's 30 s TTL is the third — the backstop when a frame is missed.
 *
 * Nothing here may throw into the subscriber: an exception would tear down the
 * subscription and silence every later invalidation in this process. A frame
 * missing what it needs is logged and skipped, and a drop of absent keys is a
 * no-op, so a repeated frame is harmless.
 */
@Injectable()
export class AccessCacheInvalidator implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AccessCacheInvalidator.name);
  private subscription?: Subscription;

  constructor(
    private readonly events: EventsSubscriber,
    private readonly cache: AccessCacheService,
    private readonly features: FeaturesService,
    private readonly authPolicy: AuthPolicyService,
    private readonly editing: EditingPolicyService,
  ) {}

  onModuleInit(): void {
    this.subscription = this.events.all().subscribe((event) => this.apply(event));
  }

  onModuleDestroy(): void {
    this.subscription?.unsubscribe();
  }

  private apply(event: KnowledgeEvent): void {
    try {
      if (event.type === 'acl.changed') {
        if (!event.workspaceId) {
          this.logger.warn('Skipped an acl.changed frame with no workspace id; the access cache keeps its entries');
          return;
        }
        this.cache.dropWorkspace(event.workspaceId);
        return;
      }
      if (event.type === 'permissions.changed') {
        if (!event.workspaceId || !event.userId) {
          this.logger.warn('Skipped a permissions.changed frame with no workspace or user id; the access cache keeps its entries');
          return;
        }
        this.cache.dropUsers(event.workspaceId, [event.userId]);
        return;
      }
      if (event.type === 'access.policy_changed') {
        if (!event.workspaceId) {
          this.logger.warn('Skipped an access.policy_changed frame with no workspace id; every policy cache keeps its entries');
          return;
        }
        // A frame from JSON is untyped: the cast is the runtime check, and a
        // name outside the closed tuple is skipped rather than guessed at.
        const policy = event.policy as string | undefined;
        if (!policy || !(ACCESS_POLICY_CACHES as readonly string[]).includes(policy)) {
          this.logger.warn(`Skipped an access.policy_changed frame naming no known policy cache (${policy ?? 'none'})`);
          return;
        }
        this.dropPolicy(event.workspaceId, policy as AccessPolicyCache);
      }
      // Every other frame says nothing about who may read what.
    } catch (error) {
      this.logger.warn(`Access cache invalidation failed: ${errorText(error)}`);
    }
  }

  /**
   * The one mapping from a frame's `policy` to the service holding that cache.
   * Exhaustive by construction: `AccessPolicyCache` is derived from
   * `ACCESS_POLICY_CACHES`, so a fourth cache added there fails to compile
   * until it has a branch here.
   */
  private dropPolicy(workspaceId: string, policy: AccessPolicyCache): void {
    switch (policy) {
      case 'features':
        this.features.invalidate(workspaceId);
        return;
      case 'auth':
        // With the id: the no-arg form clears every workspace, which is the
        // local "a provider changed" clear, not what a frame means.
        this.authPolicy.invalidate(workspaceId);
        return;
      case 'editing':
        this.editing.invalidate(workspaceId);
    }
  }
}
