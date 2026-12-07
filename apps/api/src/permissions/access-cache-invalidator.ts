import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { Subscription } from 'rxjs';
import type { KnowledgeEvent } from '@knowledge/contracts';
import { EventsSubscriber } from '../events/events.subscriber.js';
import { AccessCacheService } from './access-cache.service.js';

/**
 * The cross-process half of the access cache's invalidation (#1652,
 * docs/features/90 phase 2).
 *
 * `AccessCacheService` lives in one process's memory, so the process that wrote
 * a grant or moved a role can only drop its own entries. This subscribes the
 * shared bus and applies the same two rules to every other process:
 * `acl.changed` drops the workspace, `permissions.changed` drops that person.
 * The publishing write also drops synchronously (`AclEventsService`), so this
 * is the second, and the TTL is the third.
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
      }
      // Every other frame says nothing about who may read what.
    } catch (error) {
      this.logger.warn(`Access cache invalidation failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
