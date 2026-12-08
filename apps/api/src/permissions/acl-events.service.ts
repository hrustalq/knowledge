import { Injectable } from '@nestjs/common';
import type { AccessPolicyCache } from '@knowledge/contracts';
import { EventsPublisher } from '../events/events.publisher.js';
import { NotificationsService, type DirectNotifyInput } from '../notifications/notifications.service.js';
import { deferUntilCommit } from '../prisma/transaction.js';
import { AccessCacheService } from './access-cache.service.js';
import type { AccessResource } from './acl-read.js';

/**
 * What a change to who-sees-what tells the rest of the system (#76, phase 5).
 *
 * `acl.changed` carries no page, no title and no names: a live client that
 * receives it drops what it cached and refetches, and every API process's
 * live gateway forgets the visibility it cached for that workspace. It goes
 * on the shared bus, so the event itself must leak nothing.
 *
 * One place rather than a publish at each writer, so a writer added later
 * (connector ACL sync, phase 6) has one call to make.
 */
@Injectable()
export class AclEventsService {
  constructor(
    private readonly events: EventsPublisher,
    private readonly notifications: NotificationsService,
    private readonly cache: AccessCacheService,
  ) {}

  async changed(workspaceId: string, actor?: string): Promise<void> {
    // This process's entries first (#1652): the writer's own next read is fresh
    // even when the bus — Redis down, a lost frame — never delivers `acl.changed`
    // back to it. The frame is what tells every *other* process.
    this.cache.dropWorkspace(workspaceId);
    await this.events.publish({ type: 'acl.changed', workspaceId, ...(actor ? { actor } : {}) });
  }

  /**
   * Tell people their own standing in a workspace moved (#1297): role,
   * capabilities, operator flag, membership itself, or the platform-admin flag.
   * One frame per person, addressed by `userId` (both transports deliver it to
   * that person only) and carrying nothing else, so their open tabs re-read
   * /v1/me and their grants. The API reads the role from PG on every request;
   * this only stops the UI lagging behind it.
   *
   * Deferred to the outermost commit, so a tab never re-reads the old row; with
   * no transaction open it publishes at once. Best-effort, like every frame.
   */
  permissionsChanged(workspaceId: string, userIds: readonly string[]): void {
    const ids = [...new Set(userIds)];
    if (!ids.length) return;
    // Those people's entries go before the frame is scheduled (#1652), the same
    // order `changed` keeps: this process never waits for its own event, and a
    // commit that rolls back has already cost only freshness it can re-read.
    this.cache.dropUsers(workspaceId, ids);
    deferUntilCommit(() => Promise.all(ids.map((userId) => this.events.publish({ type: 'permissions.changed', workspaceId, userId }))));
  }

  /**
   * The platform-admin flag is person-wide (#1652): drop this process's entries
   * for that person in every workspace. `permissions.changed` carries a
   * workspace and can only name a membership, so a workspace they visit as
   * admin alone has no frame to send; every other process is bounded there by
   * `ACCESS_CACHE_TTL_MS`, as it is for any frame it does not hear.
   */
  platformAdminChanged(userId: string): void {
    this.cache.dropUser(userId);
  }

  /**
   * Tell every other process that one of a workspace's policy caches moved
   * (#1653, docs/features/90 phase 3): the section switches, the sign-in
   * policy, or the editing policy. `policy` names which of the three
   * `ACCESS_POLICY_CACHES` the frame retires; nothing else about the change
   * rides along — no page, no title, nobody's name.
   *
   * **Publish only.** The writing process's own entry is dropped by the
   * service that wrote it (`FeaturesService.set` / `setPurpose`,
   * `AuthPolicyService.put`, `EditingPolicyService.set`) — the drop is the
   * writer's, the frame is this method's. That is why the three services are
   * not dependencies here: it would close a cycle for no behavioural gain.
   *
   * Awaited, because `EventsPublisher.publish` swallows a Redis failure and
   * is non-fatal, so a caller can publish after its write and before it
   * answers without the frame being able to fail the request.
   */
  async policyChanged(workspaceId: string, policy: AccessPolicyCache): Promise<void> {
    await this.events.publish({ type: 'access.policy_changed', workspaceId, policy });
  }

  /**
   * Tell people they can now open something. `title` is the node's name, which
   * they may read from now on; the row links to the page itself.
   */
  async granted(input: {
    workspaceId: string;
    resource: AccessResource;
    title: string | null;
    userIds: string[];
    actor: string;
    level: string;
  }): Promise<void> {
    if (input.userIds.length === 0) return;
    await this.notify({
      workspaceId: input.workspaceId,
      userIds: input.userIds,
      type: 'access.granted',
      reason: 'participant',
      actor: input.actor,
      ...resourceTarget(input.resource),
      title: input.title,
      metadata: { resourceType: input.resource.type, resourceId: input.resource.id, level: input.level },
    });
  }

  /** A direct notification about access, with its live frame. */
  async notify(input: DirectNotifyInput): Promise<void> {
    await this.events.announce(input.workspaceId, await this.notifications.notify(input));
  }
}

/** Where an access notification points: the page, or the project. */
export function resourceTarget(resource: AccessResource): Pick<DirectNotifyInput, 'documentId' | 'subjectType' | 'subjectId'> {
  return resource.type === 'document'
    ? { documentId: resource.id, subjectType: 'document', subjectId: resource.id }
    : { documentId: null, subjectType: 'project', subjectId: resource.id };
}
